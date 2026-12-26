import type WebSRType from "@websr/websr";
import type WebSRWebGLType from "@websr/webgl";
import type { MediaDetails } from "../types";
import { isDesktopPointerEnvironment } from "../utils";
import {
  createHdrPostProcessor,
  type HdrPostProcessorController,
  isHdrDisplaySupported,
  watchHdrDisplayChange,
} from "./HdrPostProcessor";

type UpscaleStyle = "an" | "rl";
type UpscaleEngine = WebSRType | WebSRWebGLType;

declare global {
  interface Window {
    WebSR?: typeof WebSRType;
    WebSRWebGL?: typeof WebSRWebGLType;
  }
}

export const UPSCALE_STORAGE_KEY = "upscale_enabled";

const WEBSR_SCRIPT_URL = "/upscaler/websr.js?v=0.2.0";
const WEBSR_WEBGL_SCRIPT_URL = "/upscaler/websr-webgl.js";

const scriptPromises = new Map<string, Promise<void>>();
const weightPromises = new Map<string, Promise<unknown>>();

export function readUpscalePreference(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return window.localStorage?.getItem(UPSCALE_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

export function writeUpscalePreference(enabled: boolean): void {
  if (typeof window === "undefined") return;
  try {
    if (enabled) {
      window.localStorage?.setItem(UPSCALE_STORAGE_KEY, "1");
    } else {
      window.localStorage?.removeItem(UPSCALE_STORAGE_KEY);
    }
  } catch {}
}

/**
 * Checks whether the current browser is a capable desktop/PC environment
 * where client-side WebGPU/WebGL2 upscaling should be exposed.
 * Excludes Smart TVs, mobile/touch devices, and legacy browsers (e.g. Tizen Chrome 56).
 */
export function isDesktopUpscaleSupported(): boolean {
  if (!isDesktopPointerEnvironment()) {
    return false;
  }

  const hasWebGPU = typeof navigator !== "undefined" && "gpu" in navigator;
  const hasWebGL2 = typeof WebGL2RenderingContext !== "undefined";
  return hasWebGPU || hasWebGL2;
}

/**
 * Infers whether the title should use the anime model from TMDB genres.
 */
export function isAnimationTitle(details: MediaDetails | null | undefined): boolean {
  if (!details || !Array.isArray(details.genres)) return false;
  return details.genres.some(
    (g) =>
      g.id === 16 || /animation|anime|动画|動畫/i.test(String(g.name || ""))
  );
}

function isAbove1080p(video: HTMLVideoElement): boolean {
  const w = video.videoWidth;
  const h = video.videoHeight;
  return w > 2048 || h > 1152;
}

function loadScriptOnce(src: string): Promise<void> {
  const existing = scriptPromises.get(src);
  if (existing) return existing;

  const promise = new Promise<void>((resolve, reject) => {
    const script = document.createElement("script");
    script.src = src;
    script.async = true;
    script.onload = () => resolve();
    script.onerror = () => {
      scriptPromises.delete(src);
      script.remove();
      reject(new Error(`Failed to load ${src}`));
    };
    document.head.appendChild(script);
  });

  scriptPromises.set(src, promise);
  return promise;
}

async function loadWebSR(): Promise<typeof WebSRType | null> {
  if (window.WebSR) return window.WebSR;
  await loadScriptOnce(WEBSR_SCRIPT_URL);
  return window.WebSR ?? null;
}

async function loadWebSRWebGL(): Promise<typeof WebSRWebGLType | null> {
  if (window.WebSRWebGL) return window.WebSRWebGL;
  await loadScriptOnce(WEBSR_WEBGL_SCRIPT_URL);
  return window.WebSRWebGL ?? null;
}

function loadWeights(path: string): Promise<unknown> {
  const existing = weightPromises.get(path);
  if (existing) return existing;

  const promise = fetch(path)
    .then((res) => {
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} fetching ${path}`);
      }
      return res.json();
    })
    .catch((err) => {
      weightPromises.delete(path);
      throw err;
    });

  weightPromises.set(path, promise);
  return promise;
}

export interface VideoUpscalerOptions {
  container: HTMLElement;
  video: HTMLVideoElement;
  initialEnabled?: boolean;
  isAnimation?: boolean;
  onActiveChange?: (active: boolean) => void;
  onTaintedSource?: () => void;
  onDisable?: () => void;
}

export interface VideoUpscalerController {
  setEnabled: (enabled: boolean) => void;
  setAnimation: (isAnimation: boolean) => void;
  isActive: () => boolean;
  destroy: () => void;
}

export function createVideoUpscaler(
  options: VideoUpscalerOptions
): VideoUpscalerController {
  const { container, video } = options;
  const ac = new AbortController();
  const { signal } = ac;

  let enabled = Boolean(options.initialEnabled);
  let style: UpscaleStyle = options.isAnimation ? "an" : "rl";
  let destroyed = false;

  let canvas: HTMLCanvasElement | null = null;
  let scratchCanvas: HTMLCanvasElement | null = null;
  let hdrPost: HdrPostProcessorController | null = null;
  let engine: UpscaleEngine | null = null;
  let gpuDevice: any = null;
  let webglCtx: WebGL2RenderingContext | null = null;
  let backend: "webgpu" | "webgl" | null = null;
  let sessionSeq = 0;

  let isOverlayVisible = false;
  let isStarting = false;
  let isRendering = false;
  let rerenderPending = false;
  let inFlightRender: Promise<void> | null = null;
  let rvfcId: number | null = null;
  let rafId: number | null = null;
  let taintReported = false;

  const supportsRvfc =
    typeof (video as any).requestVideoFrameCallback === "function" &&
    typeof (video as any).cancelVideoFrameCallback === "function";

  const notifyActive = (next: boolean) => {
    if (isOverlayVisible === next) return;
    isOverlayVisible = next;
    options.onActiveChange?.(next);
  };

  const cancelScheduledFrame = () => {
    if (rvfcId !== null && supportsRvfc) {
      try {
        (video as any).cancelVideoFrameCallback(rvfcId);
      } catch {}
      rvfcId = null;
    }
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
  };

  const teardownSession = () => {
    sessionSeq += 1;
    isStarting = false;
    cancelScheduledFrame();
    rerenderPending = false;
    notifyActive(false);

    const activeEngine = engine;
    const activeHdrPost = hdrPost;
    const activeScratchCanvas = scratchCanvas;
    const activeGpu = gpuDevice;
    const activeWebglCtx = webglCtx;
    const activeCanvas = canvas;
    engine = null;
    hdrPost = null;
    scratchCanvas = null;
    gpuDevice = null;
    webglCtx = null;
    canvas = null;
    backend = null;

    const finalize = () => {
      if (activeEngine) {
        try {
          (activeEngine as any).context?.context?.unconfigure?.();
        } catch {}
        try {
          (activeEngine as any).context?.cleanup?.();
        } catch {}
        activeEngine.destroy().catch(() => {});
      }
      if (activeWebglCtx) {
        try {
          activeWebglCtx.getExtension("WEBGL_lose_context")?.loseContext();
        } catch {}
      }
      if (activeHdrPost) {
        try {
          activeHdrPost.destroy();
        } catch {}
      }
      if (activeScratchCanvas) {
        try {
          activeScratchCanvas.width = 1;
          activeScratchCanvas.height = 1;
        } catch {}
      }
      if (activeGpu) {
        try {
          activeGpu.destroy?.();
        } catch {}
      }
      if (activeCanvas) {
        try {
          activeCanvas.width = 1;
          activeCanvas.height = 1;
        } catch {}
        activeCanvas.remove();
      }
    };

    if (inFlightRender) {
      inFlightRender.finally(finalize);
    } else {
      finalize();
    }
  };

  const renderSingleFrame = (seq: number) => {
    if (
      destroyed ||
      !enabled ||
      seq !== sessionSeq ||
      !engine ||
      !canvas
    ) {
      return;
    }
    if (video.readyState < 2 || video.videoWidth <= 0 || video.videoHeight <= 0) {
      return;
    }
    if (isAbove1080p(video)) {
      // Stream exceeds 1080p (2K/4K) - keep raw video active and suspend canvas
      enabled = false;
      teardownSession();
      options.onDisable?.();
      return;
    }

    if (isRendering) {
      rerenderPending = true;
      return;
    }

    isRendering = true;
    const currentEngine = engine;
    const currentCanvas = canvas;
    const activeHdrPost = hdrPost;

    let renderPromise: Promise<void>;
    if (activeHdrPost) {
      const outW = video.videoWidth * 2;
      const outH = video.videoHeight * 2;
      const upscaledTex = activeHdrPost.ensureOutputTexture(outW, outH);
      if (!upscaledTex) {
        isRendering = false;
        return;
      }
      renderPromise = (currentEngine as any)
        .render(video, { output: upscaledTex })
        .then(() => {
          if (
            !destroyed &&
            enabled &&
            seq === sessionSeq &&
            currentCanvas.isConnected &&
            activeHdrPost === hdrPost
          ) {
            activeHdrPost.render(upscaledTex, style);
            if (!currentCanvas.classList.contains("is-ready")) {
              currentCanvas.classList.add("is-ready");
            }
            notifyActive(true);
          }
        });
    } else {
      renderPromise = currentEngine.render(video).then(() => {
        if (!destroyed && enabled && seq === sessionSeq && currentCanvas.isConnected) {
          if (!currentCanvas.classList.contains("is-ready")) {
            currentCanvas.classList.add("is-ready");
          }
          notifyActive(true);
        }
      });
    }

    inFlightRender = renderPromise
      .catch((err: any) => {
        if (destroyed || seq !== sessionSeq) return;
        const msg = String(err?.name || "") + " " + String(err?.message || "");
        if (/SecurityError|tainted|cross-origin/i.test(msg)) {
          teardownSession();
          if (!taintReported) {
            taintReported = true;
            options.onTaintedSource?.();
          }
          return;
        }
        enabled = false;
        teardownSession();
        options.onDisable?.();
      })
      .finally(() => {
        isRendering = false;
        inFlightRender = null;
        if (destroyed || !enabled || !engine || !canvas) {
          rerenderPending = false;
          return;
        }
        if (seq !== sessionSeq) {
          rerenderPending = false;
          scheduleNextFrame(sessionSeq);
          return;
        }
        if (!video.paused && !video.ended) {
          rerenderPending = false;
          scheduleNextFrame(seq);
        } else if (rerenderPending) {
          rerenderPending = false;
          renderSingleFrame(seq);
        }
      });
  };

  const scheduleNextFrame = (seq: number) => {
    if (destroyed || !enabled || seq !== sessionSeq || !engine) return;
    if (isRendering && !video.paused && !video.ended) return;
    cancelScheduledFrame();

    if (video.paused || video.ended) {
      renderSingleFrame(seq);
      return;
    }

    if (supportsRvfc) {
      rvfcId = (video as any).requestVideoFrameCallback(() => {
        rvfcId = null;
        if (destroyed || !enabled || seq !== sessionSeq) return;
        renderSingleFrame(seq);
      });
    } else {
      rafId = requestAnimationFrame(() => {
        rafId = null;
        if (destroyed || !enabled || seq !== sessionSeq) return;
        renderSingleFrame(seq);
      });
    }
  };

  const startSession = async () => {
    if (destroyed || !enabled || engine || isStarting) return;
    if (video.readyState < 2 || video.videoWidth <= 0 || video.videoHeight <= 0) {
      return;
    }
    if (isAbove1080p(video)) {
      enabled = false;
      teardownSession();
      options.onDisable?.();
      return;
    }

    const seq = ++sessionSeq;
    const activeStyle = style;
    taintReported = false;
    isStarting = true;

    try {
      let WebSR: typeof WebSRType | null = null;
      try {
        WebSR = await loadWebSR();
      } catch {
        WebSR = null;
      }
      if (destroyed || !enabled || seq !== sessionSeq) return;

      let nextCanvas = document.createElement("canvas");
      nextCanvas.className = "player-upscale-canvas";
      nextCanvas.setAttribute("aria-hidden", "true");

      let nextEngine: UpscaleEngine | null = null;
      let nextHdrPost: HdrPostProcessorController | null = null;
      let nextScratchCanvas: HTMLCanvasElement | null = null;
      let nextGpu: any = null;
      let nextWebglCtx: WebGL2RenderingContext | null = null;
      let nextBackend: "webgpu" | "webgl" | null = null;

      if (WebSR) {
        let gpu: Awaited<ReturnType<typeof WebSRType.initWebGPU>> = false;
        try {
          gpu = await WebSR.initWebGPU();
        } catch {
          gpu = false;
        }

        if (destroyed || !enabled || seq !== sessionSeq) {
          if (gpu) {
            try {
              gpu.destroy();
            } catch {}
          }
          return;
        }

        if (gpu) {
          try {
            const weights = await loadWeights(
              `/upscaler/weights/cnn-2x-m-${activeStyle}.json`
            );
            if (destroyed || !enabled || seq !== sessionSeq) {
              gpu.destroy();
              return;
            }
            const wantHdr = isHdrDisplaySupported();
            if (wantHdr) {
              nextHdrPost = await createHdrPostProcessor(gpu, nextCanvas);
              if (destroyed || !enabled || seq !== sessionSeq) {
                try {
                  nextHdrPost?.destroy();
                } catch {}
                try {
                  gpu.destroy();
                } catch {}
                return;
              }
            }
            if (nextHdrPost) {
              // Detached HTMLCanvasElement keeps WebSR context valid while drawing to our HDR canvas.
              nextScratchCanvas = document.createElement("canvas");
              // NOTE: Keep WebGPU on cnn-2x-m + tier 3 (single-tile); cnn-2x-l hitches on mid-range GPUs.
              nextEngine = new WebSR({
                canvas: nextScratchCanvas,
                network_name: "anime4k/cnn-2x-m",
                weights,
                gpu,
                outputFormat: "rgba16float",
                tier: { tier: 3, isMobile: false } as any,
              });
            } else {
              if (wantHdr) {
                // Replace canvas in case a failed extended configure() touched its context.
                nextCanvas = document.createElement("canvas");
                nextCanvas.className = "player-upscale-canvas";
                nextCanvas.setAttribute("aria-hidden", "true");
              }
              // NOTE: Keep WebGPU on cnn-2x-m + tier 3 (single-tile); cnn-2x-l hitches on mid-range GPUs.
              nextEngine = new WebSR({
                canvas: nextCanvas,
                network_name: "anime4k/cnn-2x-m",
                weights,
                gpu,
                tier: { tier: 3, isMobile: false } as any,
              });
            }
            nextGpu = gpu;
            nextBackend = "webgpu";
            gpu.lost
              ?.then(() => {
                if (!destroyed && seq === sessionSeq && nextBackend === "webgpu") {
                  enabled = false;
                  teardownSession();
                  options.onDisable?.();
                }
              })
              .catch(() => {});
          } catch {
            if (nextHdrPost) {
              try {
                nextHdrPost.destroy();
              } catch {}
              nextHdrPost = null;
            }
            nextScratchCanvas = null;
            try {
              gpu.destroy();
            } catch {}
            nextEngine = null;
            nextGpu = null;
          }
        }
      }

      if (!nextEngine) {
        // Fresh canvas required if a prior WebGPU context touched the previous element
        nextCanvas = document.createElement("canvas");
        nextCanvas.className = "player-upscale-canvas";
        nextCanvas.setAttribute("aria-hidden", "true");

        const WebSRWebGL = await loadWebSRWebGL();
        if (destroyed || !enabled || seq !== sessionSeq || !WebSRWebGL) return;

        const gl = WebSRWebGL.initWebGL(nextCanvas);
        if (!gl || !WebSRWebGL.supportsNetwork("anime4k/cnn-2x-l", gl)) {
          if (gl) {
            try {
              gl.getExtension("WEBGL_lose_context")?.loseContext();
            } catch {}
          }
        } else {
          const weights = await loadWeights(
            `/upscaler/weights/cnn-2x-l-${activeStyle}.json`
          );
          if (destroyed || !enabled || seq !== sessionSeq) {
            try {
              gl.getExtension("WEBGL_lose_context")?.loseContext();
            } catch {}
            return;
          }

          nextEngine = new WebSRWebGL({
            canvas: nextCanvas,
            gl,
            network_name: "anime4k/cnn-2x-l",
            weights,
            tier: { tier: 3, isMobile: false } as any,
          });
          nextWebglCtx = gl;
          nextBackend = "webgl";
        }
      }

      if (!nextEngine) {
        if (seq === sessionSeq && !destroyed) {
          enabled = false;
          teardownSession();
          options.onDisable?.();
        }
        return;
      }

      if (destroyed || !enabled || seq !== sessionSeq) {
        try {
          (nextEngine as any)?.context?.cleanup?.();
        } catch {}
        nextEngine?.destroy().catch(() => {});
        try {
          nextWebglCtx?.getExtension("WEBGL_lose_context")?.loseContext();
        } catch {}
        try {
          nextHdrPost?.destroy();
        } catch {}
        try {
          nextGpu?.destroy?.();
        } catch {}
        return;
      }

      container.appendChild(nextCanvas);
      canvas = nextCanvas;
      scratchCanvas = nextScratchCanvas;
      hdrPost = nextHdrPost;
      engine = nextEngine;
      gpuDevice = nextGpu;
      webglCtx = nextWebglCtx;
      backend = nextBackend;

      renderSingleFrame(seq);
      if (!video.paused && !video.ended) {
        scheduleNextFrame(seq);
      }
      if (style !== activeStyle) {
        applyStyleWeights(style);
      }
    } catch {
      if (seq === sessionSeq && !destroyed) {
        enabled = false;
        teardownSession();
        options.onDisable?.();
      }
    } finally {
      if (seq === sessionSeq) {
        isStarting = false;
      }
    }
  };

  const evaluatePlaybackState = () => {
    if (destroyed) return;
    if (!enabled) {
      if (engine || canvas) teardownSession();
      return;
    }
    if (video.readyState < 2 || video.videoWidth <= 0 || video.videoHeight <= 0) {
      return;
    }
    if (isAbove1080p(video)) {
      enabled = false;
      teardownSession();
      options.onDisable?.();
      return;
    }
    if (!engine) {
      void startSession();
    } else if (!video.paused && !video.ended) {
      scheduleNextFrame(sessionSeq);
    } else {
      renderSingleFrame(sessionSeq);
    }
  };

  video.addEventListener("loadeddata", evaluatePlaybackState, { signal });
  video.addEventListener("loadedmetadata", evaluatePlaybackState, { signal });
  video.addEventListener("resize", evaluatePlaybackState, { signal });
  video.addEventListener("playing", evaluatePlaybackState, { signal });
  video.addEventListener("play", evaluatePlaybackState, { signal });
  video.addEventListener("seeked", () => {
    if (!destroyed && enabled && engine) {
      renderSingleFrame(sessionSeq);
    }
  }, { signal });
  video.addEventListener("pause", () => {
    cancelScheduledFrame();
    if (!destroyed && enabled && engine) {
      renderSingleFrame(sessionSeq);
    }
  }, { signal });
  video.addEventListener("ended", cancelScheduledFrame, { signal });

  watchHdrDisplayChange((nextIsHdr) => {
    if (destroyed || !enabled || !engine || backend !== "webgpu") return;
    if (Boolean(hdrPost) === nextIsHdr) return;
    teardownSession();
    evaluatePlaybackState();
  }, signal);

  const applyStyleWeights = (targetStyle: UpscaleStyle) => {
    if (!enabled || !engine) return;
    const seq = sessionSeq;
    const activeBackend = backend;
    const useWebGL = activeBackend === "webgl";
    const weightsUrl = useWebGL
      ? `/upscaler/weights/cnn-2x-l-${targetStyle}.json`
      : `/upscaler/weights/cnn-2x-m-${targetStyle}.json`;

    loadWeights(weightsUrl)
      .then(async (weights) => {
        if (inFlightRender) {
          await inFlightRender.catch(() => {});
        }
        if (
          destroyed ||
          !enabled ||
          seq !== sessionSeq ||
          !engine ||
          backend !== activeBackend ||
          style !== targetStyle
        ) {
          return;
        }
        if (useWebGL) {
          engine.switchNetwork("anime4k/cnn-2x-l", weights);
        } else {
          (
            engine as {
              switchNetwork(network: "anime4k/cnn-2x-m", weights: unknown): void;
            }
          ).switchNetwork("anime4k/cnn-2x-m", weights);
        }
        renderSingleFrame(seq);
      })
      .catch(() => {});
  };

  if (enabled) {
    evaluatePlaybackState();
  }

  return {
    setEnabled(nextEnabled: boolean) {
      if (destroyed || enabled === nextEnabled) return;
      enabled = nextEnabled;
      taintReported = false;
      if (enabled) {
        evaluatePlaybackState();
      } else {
        teardownSession();
      }
    },
    setAnimation(isAnim: boolean) {
      const nextStyle: UpscaleStyle = isAnim ? "an" : "rl";
      if (style === nextStyle) return;
      style = nextStyle;
      applyStyleWeights(nextStyle);
    },
    isActive: () => isOverlayVisible,
    destroy() {
      if (destroyed) return;
      destroyed = true;
      ac.abort();
      teardownSession();
    },
  };
}
