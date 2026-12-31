import type WebSRType from "@websr/websr";
import type WebSRWebGLType from "@websr/webgl";
import type { MediaDetails } from "../types";
import { isDesktopPointerEnvironment, isIosWebKit } from "../utils";
import {
  createHdrPostProcessor,
  type HdrPostProcessorController,
  isHdrDisplaySupported,
  type PostProcessMode,
  probeExtendedHdrWebGpu,
  watchHdrDisplayChange,
} from "./HdrPostProcessor";

type UpscaleStyle = "an" | "rl";
type UpscaleEngine = WebSRType | WebSRWebGLType;
type SessionKind = "websr-webgpu" | "direct-hdr-webgpu" | "websr-webgl";

declare global {
  interface Window {
    WebSR?: typeof WebSRType;
    WebSRWebGL?: typeof WebSRWebGLType;
  }
}

export const UPSCALE_STORAGE_KEY = "upscale_enabled";

const ANDROID_TV_OR_CONSOLE_UA_RE =
  /Android TV|GoogleTV|SmartTV|SMART-TV|BRAVIA|AFT[A-Z0-9]|FireTV|MiBOX|MiTV|SHIELD|Leanback|\bTV\b|CrKey|Xbox|PlayStation|Nintendo/i;

const WEBSR_SCRIPT_URL = "/upscaler/websr.js?v=0.2.0";
const WEBSR_WEBGL_SCRIPT_URL = "/upscaler/websr-webgl.js";

const scriptPromises = new Map<string, Promise<void>>();
const weightPromises = new Map<string, Promise<unknown>>();
let androidHdrSessionEnabled = false;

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

export function readAndroidHdrSessionPreference(): boolean {
  return androidHdrSessionEnabled;
}

export function writeAndroidHdrSessionPreference(enabled: boolean): void {
  androidHdrSessionEnabled = Boolean(enabled);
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
 * Checks whether the current device is an Android mobile/tablet browser candidate
 * for HDR-only WebGPU post-processing (strictly excludes Android TV, stock `; wv)`
 * WebView APKs, iOS, and non-HDR displays).
 */
export function isAndroidHdrCandidate(): boolean {
  if (typeof window === "undefined" || typeof navigator === "undefined") {
    return false;
  }
  if (isDesktopPointerEnvironment() || isIosWebKit()) {
    return false;
  }
  const ua = navigator.userAgent || "";
  if (!/Android/i.test(ua)) {
    return false;
  }
  if (/;\s*wv\)/i.test(ua)) {
    return false;
  }
  if (ANDROID_TV_OR_CONSOLE_UA_RE.test(ua)) {
    return false;
  }
  if (!(navigator.maxTouchPoints > 0)) {
    return false;
  }
  if (typeof window.matchMedia !== "function") {
    return false;
  }
  try {
    if (!window.matchMedia("(any-pointer: coarse)").matches) {
      return false;
    }
  } catch {
    return false;
  }
  return isHdrDisplaySupported() && "gpu" in navigator;
}

export async function probeAndroidHdrEnhanceSupported(): Promise<boolean> {
  if (!isAndroidHdrCandidate()) {
    return false;
  }
  return probeExtendedHdrWebGpu();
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
  mode?: "desktop" | "android-hdr";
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
  const mode = options.mode === "android-hdr" ? "android-hdr" : "desktop";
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
  let sessionKind: SessionKind | null = null;
  let postMode: PostProcessMode | null = null;
  let sessionSeq = 0;

  let isOverlayVisible = false;
  let isStarting = false;
  let isRendering = false;
  let isSwitchingWeights = false;
  let rerenderPending = false;
  let inFlightRender: Promise<void> | null = null;
  let rvfcId: number | null = null;
  let rafId: number | null = null;
  let taintReported = false;
  let firstFrameValidated = false;
  let consecutiveDirectErrors = 0;

  const supportsRvfc =
    typeof (video as any).requestVideoFrameCallback === "function" &&
    typeof (video as any).cancelVideoFrameCallback === "function";

  const isSessionReady = (): boolean =>
    Boolean(
      canvas &&
        (engine || (sessionKind === "direct-hdr-webgpu" && hdrPost))
    );

  const resolveDesiredKind = (): "websr" | "direct-hdr" | null => {
    if (mode === "android-hdr") {
      return isHdrDisplaySupported() ? "direct-hdr" : null;
    }
    if (isAbove1080p(video)) {
      if (
        isHdrDisplaySupported() &&
        typeof navigator !== "undefined" &&
        "gpu" in navigator
      ) {
        return "direct-hdr";
      }
      return null;
    }
    return "websr";
  };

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
    isSwitchingWeights = false;
    firstFrameValidated = false;
    consecutiveDirectErrors = 0;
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
    sessionKind = null;
    postMode = null;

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

  const handleFatalSessionError = (seq: number) => {
    if (destroyed || seq !== sessionSeq) return;
    enabled = false;
    teardownSession();
    options.onDisable?.();
  };

  const renderSingleFrame = (seq: number) => {
    if (
      destroyed ||
      !enabled ||
      seq !== sessionSeq ||
      !isSessionReady() ||
      !canvas ||
      isSwitchingWeights
    ) {
      return;
    }
    if (video.readyState < 2 || video.videoWidth <= 0 || video.videoHeight <= 0) {
      return;
    }
    const desired = resolveDesiredKind();
    if (desired === null) {
      handleFatalSessionError(seq);
      return;
    }
    if (
      (desired === "direct-hdr" && sessionKind !== "direct-hdr-webgpu") ||
      (desired === "websr" && sessionKind === "direct-hdr-webgpu")
    ) {
      teardownSession();
      evaluatePlaybackState();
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
    const currentKind = sessionKind;

    let renderPromise: Promise<void>;
    if (currentKind === "direct-hdr-webgpu" && activeHdrPost) {
      if (!firstFrameValidated) {
        renderPromise = activeHdrPost
          .renderVideoFrameValidated(video, style)
          .then((ok) => {
            if (
              destroyed ||
              !enabled ||
              seq !== sessionSeq ||
              !currentCanvas.isConnected ||
              activeHdrPost !== hdrPost
            ) {
              return;
            }
            if (!ok) {
              handleFatalSessionError(seq);
              return;
            }
            firstFrameValidated = true;
            consecutiveDirectErrors = 0;
            if (!currentCanvas.classList.contains("is-ready")) {
              currentCanvas.classList.add("is-ready");
            }
            notifyActive(true);
          });
      } else {
        try {
          activeHdrPost.renderVideoFrame(video, style);
          consecutiveDirectErrors = 0;
          if (!currentCanvas.classList.contains("is-ready")) {
            currentCanvas.classList.add("is-ready");
          }
          notifyActive(true);
          renderPromise = Promise.resolve();
        } catch (err) {
          renderPromise = Promise.reject(err);
        }
      }
    } else if (currentEngine && activeHdrPost) {
      const outW = video.videoWidth * 2;
      const outH = video.videoHeight * 2;
      try {
        const upscaledTex = activeHdrPost.ensureOutputTexture(outW, outH);
        if (!upscaledTex) {
          isRendering = false;
          return;
        }
        renderPromise = (currentEngine as any)
          .render(video, { output: upscaledTex })
          .then(async () => {
            if (
              destroyed ||
              !enabled ||
              seq !== sessionSeq ||
              !currentCanvas.isConnected ||
              activeHdrPost !== hdrPost
            ) {
              return;
            }
            if (!firstFrameValidated) {
              const ok = await activeHdrPost.renderValidatedFirstFrame(
                upscaledTex,
                style
              );
              if (
                destroyed ||
                !enabled ||
                seq !== sessionSeq ||
                !currentCanvas.isConnected ||
                activeHdrPost !== hdrPost
              ) {
                return;
              }
              if (!ok) {
                handleFatalSessionError(seq);
                return;
              }
              firstFrameValidated = true;
            } else {
              activeHdrPost.render(upscaledTex, style);
            }
            if (!currentCanvas.classList.contains("is-ready")) {
              currentCanvas.classList.add("is-ready");
            }
            notifyActive(true);
          });
      } catch (err) {
        renderPromise = Promise.reject(err);
      }
    } else if (currentEngine) {
      try {
        renderPromise = currentEngine.render(video).then(() => {
          if (!destroyed && enabled && seq === sessionSeq && currentCanvas.isConnected) {
            if (!currentCanvas.classList.contains("is-ready")) {
              currentCanvas.classList.add("is-ready");
            }
            notifyActive(true);
          }
        });
      } catch (err) {
        renderPromise = Promise.reject(err);
      }
    } else {
      isRendering = false;
      return;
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
        if (
          currentKind === "direct-hdr-webgpu" &&
          /OperationError/i.test(msg) &&
          consecutiveDirectErrors < 2
        ) {
          consecutiveDirectErrors += 1;
          return;
        }
        handleFatalSessionError(seq);
      })
      .finally(() => {
        isRendering = false;
        inFlightRender = null;
        if (destroyed || !enabled || !isSessionReady()) {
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
    if (
      destroyed ||
      !enabled ||
      seq !== sessionSeq ||
      !isSessionReady() ||
      isSwitchingWeights
    ) {
      return;
    }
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
    if (destroyed || !enabled || isSessionReady() || isStarting) return;
    if (video.readyState < 2 || video.videoWidth <= 0 || video.videoHeight <= 0) {
      return;
    }
    const desired = resolveDesiredKind();
    if (desired === null) {
      enabled = false;
      teardownSession();
      options.onDisable?.();
      return;
    }

    const seq = ++sessionSeq;
    const activeStyle = style;
    let needsRestart = false;
    taintReported = false;
    firstFrameValidated = false;
    consecutiveDirectErrors = 0;
    isStarting = true;

    const cleanupLocalResources = (res: {
      engine?: UpscaleEngine | null;
      webglCtx?: WebGL2RenderingContext | null;
      hdrPost?: HdrPostProcessorController | null;
      gpu?: any;
      scratchCanvas?: HTMLCanvasElement | null;
      canvas?: HTMLCanvasElement | null;
    }) => {
      if (res.engine) {
        try {
          (res.engine as any).context?.context?.unconfigure?.();
        } catch {}
        try {
          (res.engine as any).context?.cleanup?.();
        } catch {}
        res.engine.destroy().catch(() => {});
      }
      if (res.webglCtx) {
        try {
          res.webglCtx.getExtension("WEBGL_lose_context")?.loseContext();
        } catch {}
      }
      if (res.hdrPost) {
        try {
          res.hdrPost.destroy();
        } catch {}
      }
      if (res.scratchCanvas) {
        try {
          res.scratchCanvas.width = 1;
          res.scratchCanvas.height = 1;
        } catch {}
      }
      if (res.gpu) {
        try {
          res.gpu.destroy?.();
        } catch {}
      }
      if (res.canvas) {
        try {
          res.canvas.width = 1;
          res.canvas.height = 1;
        } catch {}
      }
    };

    const onUncapturedError = () => {
      if (!destroyed && seq === sessionSeq && backend === "webgpu") {
        handleFatalSessionError(seq);
      }
    };

    try {
      let nextCanvas = document.createElement("canvas");
      nextCanvas.className = "player-upscale-canvas";
      nextCanvas.setAttribute("aria-hidden", "true");

      if (desired === "direct-hdr") {
        const gpuApi = typeof navigator !== "undefined" ? (navigator as any).gpu : null;
        if (!gpuApi || typeof gpuApi.requestAdapter !== "function") {
          handleFatalSessionError(seq);
          return;
        }
        let adapter: any = null;
        let gpu: any = null;
        try {
          adapter = await gpuApi.requestAdapter();
          if (adapter && typeof adapter.requestDevice === "function") {
            gpu = await adapter.requestDevice();
          }
        } catch {
          gpu = null;
        }
        if (destroyed || !enabled || seq !== sessionSeq) {
          try {
            gpu?.destroy?.();
          } catch {}
          return;
        }
        if (!gpu) {
          handleFatalSessionError(seq);
          return;
        }
        const nextHdrPost = await createHdrPostProcessor(gpu, nextCanvas, {
          mode: "hdr",
          onUncapturedError,
        });
        if (destroyed || !enabled || seq !== sessionSeq) {
          try {
            nextHdrPost?.destroy();
          } catch {}
          try {
            gpu.destroy?.();
          } catch {}
          return;
        }
        if (!nextHdrPost) {
          try {
            gpu.destroy?.();
          } catch {}
          handleFatalSessionError(seq);
          return;
        }
        const latestDesired = resolveDesiredKind();
        if (latestDesired !== "direct-hdr") {
          cleanupLocalResources({
            hdrPost: nextHdrPost,
            gpu,
            canvas: nextCanvas,
          });
          if (latestDesired === null) {
            handleFatalSessionError(seq);
          } else {
            needsRestart = true;
          }
          return;
        }

        gpu.lost
          ?.then(() => {
            if (!destroyed && seq === sessionSeq && backend === "webgpu") {
              handleFatalSessionError(seq);
            }
          })
          .catch(() => {});

        container.appendChild(nextCanvas);
        canvas = nextCanvas;
        scratchCanvas = null;
        hdrPost = nextHdrPost;
        engine = null;
        gpuDevice = gpu;
        webglCtx = null;
        backend = "webgpu";
        sessionKind = "direct-hdr-webgpu";
        postMode = "hdr";

        renderSingleFrame(seq);
        if (!video.paused && !video.ended) {
          scheduleNextFrame(seq);
        }
        return;
      }

      let WebSR: typeof WebSRType | null = null;
      try {
        WebSR = await loadWebSR();
      } catch {
        WebSR = null;
      }
      if (destroyed || !enabled || seq !== sessionSeq) return;

      let nextEngine: UpscaleEngine | null = null;
      let nextHdrPost: HdrPostProcessorController | null = null;
      let nextScratchCanvas: HTMLCanvasElement | null = null;
      let nextGpu: any = null;
      let nextWebglCtx: WebGL2RenderingContext | null = null;
      let nextBackend: "webgpu" | "webgl" | null = null;
      let nextSessionKind: SessionKind | null = null;
      let nextPostMode: PostProcessMode | null = null;
      let startedWantHdr = false;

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
            startedWantHdr = wantHdr;
            nextHdrPost = await createHdrPostProcessor(gpu, nextCanvas, {
              mode: wantHdr ? "hdr" : "sdr",
              onUncapturedError,
            });
            if (destroyed || !enabled || seq !== sessionSeq) {
              try {
                nextHdrPost?.destroy();
              } catch {}
              try {
                gpu.destroy();
              } catch {}
              return;
            }
            if (wantHdr && !nextHdrPost) {
              // Replace canvas in case a failed extended configure() touched its context.
              nextCanvas = document.createElement("canvas");
              nextCanvas.className = "player-upscale-canvas";
              nextCanvas.setAttribute("aria-hidden", "true");
              nextHdrPost = await createHdrPostProcessor(gpu, nextCanvas, {
                mode: "sdr",
                onUncapturedError,
              });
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
              // Detached HTMLCanvasElement keeps WebSR context valid while drawing to our post canvas.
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
              nextPostMode = nextHdrPost.getMode();
            } else {
              // Replace canvas in case a failed post configure() touched its context.
              nextCanvas = document.createElement("canvas");
              nextCanvas.className = "player-upscale-canvas";
              nextCanvas.setAttribute("aria-hidden", "true");
              // NOTE: Keep WebGPU on cnn-2x-m + tier 3 (single-tile); cnn-2x-l hitches on mid-range GPUs.
              nextEngine = new WebSR({
                canvas: nextCanvas,
                network_name: "anime4k/cnn-2x-m",
                weights,
                gpu,
                tier: { tier: 3, isMobile: false } as any,
              });
              nextPostMode = null;
            }
            nextGpu = gpu;
            nextBackend = "webgpu";
            nextSessionKind = "websr-webgpu";
            gpu.lost
              ?.then(() => {
                if (!destroyed && seq === sessionSeq && nextBackend === "webgpu") {
                  handleFatalSessionError(seq);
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
            nextPostMode = null;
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

        let WebSRWebGL: typeof WebSRWebGLType | null = null;
        try {
          WebSRWebGL = await loadWebSRWebGL();
        } catch {
          WebSRWebGL = null;
        }
        if (destroyed || !enabled || seq !== sessionSeq) return;

        if (WebSRWebGL) {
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
            nextSessionKind = "websr-webgl";
            nextPostMode = null;
          }
        }
      }

      if (!nextEngine) {
        if (seq === sessionSeq && !destroyed) {
          handleFatalSessionError(seq);
        }
        return;
      }

      if (destroyed || !enabled || seq !== sessionSeq) {
        cleanupLocalResources({
          engine: nextEngine,
          webglCtx: nextWebglCtx,
          hdrPost: nextHdrPost,
          gpu: nextGpu,
          scratchCanvas: nextScratchCanvas,
          canvas: nextCanvas,
        });
        return;
      }

      const latestDesired = resolveDesiredKind();
      const hdrChanged =
        nextSessionKind === "websr-webgpu" &&
        isHdrDisplaySupported() !== startedWantHdr;
      if (latestDesired !== "websr" || hdrChanged) {
        cleanupLocalResources({
          engine: nextEngine,
          webglCtx: nextWebglCtx,
          hdrPost: nextHdrPost,
          gpu: nextGpu,
          scratchCanvas: nextScratchCanvas,
          canvas: nextCanvas,
        });
        if (latestDesired === null) {
          handleFatalSessionError(seq);
        } else {
          needsRestart = true;
        }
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
      sessionKind = nextSessionKind;
      postMode = nextPostMode;

      renderSingleFrame(seq);
      if (!video.paused && !video.ended) {
        scheduleNextFrame(seq);
      }
      if (style !== activeStyle) {
        applyStyleWeights(style);
      }
    } catch {
      if (seq === sessionSeq && !destroyed) {
        handleFatalSessionError(seq);
      }
    } finally {
      if (seq === sessionSeq) {
        isStarting = false;
      }
      if (needsRestart && !destroyed && enabled && seq === sessionSeq) {
        evaluatePlaybackState();
      }
    }
  };

  const evaluatePlaybackState = () => {
    if (destroyed) return;
    if (!enabled) {
      if (isSessionReady() || canvas) teardownSession();
      return;
    }
    if (video.readyState < 2 || video.videoWidth <= 0 || video.videoHeight <= 0) {
      return;
    }
    const desired = resolveDesiredKind();
    if (desired === null) {
      enabled = false;
      teardownSession();
      options.onDisable?.();
      return;
    }
    if (isSessionReady()) {
      if (
        (desired === "direct-hdr" && sessionKind !== "direct-hdr-webgpu") ||
        (desired === "websr" && sessionKind === "direct-hdr-webgpu")
      ) {
        teardownSession();
      }
    }
    if (!isSessionReady()) {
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
  video.addEventListener(
    "seeked",
    () => {
      if (!destroyed && enabled && isSessionReady()) {
        renderSingleFrame(sessionSeq);
      }
    },
    { signal }
  );
  video.addEventListener(
    "pause",
    () => {
      cancelScheduledFrame();
      if (!destroyed && enabled && isSessionReady()) {
        renderSingleFrame(sessionSeq);
      }
    },
    { signal }
  );
  video.addEventListener("ended", cancelScheduledFrame, { signal });
  video.addEventListener(
    "emptied",
    () => {
      if (destroyed) return;
      cancelScheduledFrame();
      canvas?.classList.remove("is-ready");
      notifyActive(false);
    },
    { signal }
  );

  watchHdrDisplayChange((nextIsHdr) => {
    if (destroyed || !enabled) return;
    if (isStarting) {
      if (mode === "android-hdr" && !nextIsHdr) {
        enabled = false;
        teardownSession();
        options.onDisable?.();
      } else {
        teardownSession();
        evaluatePlaybackState();
      }
      return;
    }
    if (!isSessionReady() || backend !== "webgpu") return;
    if (mode === "android-hdr" || sessionKind === "direct-hdr-webgpu") {
      if (!nextIsHdr) {
        enabled = false;
        teardownSession();
        options.onDisable?.();
      }
      return;
    }
    if (sessionKind === "websr-webgpu") {
      const wantMode: PostProcessMode = nextIsHdr ? "hdr" : "sdr";
      if (postMode === wantMode) return;
      teardownSession();
      evaluatePlaybackState();
    }
  }, signal);

  const applyStyleWeights = (targetStyle: UpscaleStyle) => {
    if (!enabled || !engine || sessionKind === "direct-hdr-webgpu") return;
    const seq = sessionSeq;
    const activeBackend = backend;
    const useWebGL = activeBackend === "webgl";
    const weightsUrl = useWebGL
      ? `/upscaler/weights/cnn-2x-l-${targetStyle}.json`
      : `/upscaler/weights/cnn-2x-m-${targetStyle}.json`;

    loadWeights(weightsUrl)
      .then(async (weights) => {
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
        isSwitchingWeights = true;
        cancelScheduledFrame();
        let switched = false;
        try {
          while (inFlightRender) {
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
          try {
            if (useWebGL) {
              engine.switchNetwork("anime4k/cnn-2x-l", weights);
            } else {
              (
                engine as {
                  switchNetwork(network: "anime4k/cnn-2x-m", weights: unknown): void;
                }
              ).switchNetwork("anime4k/cnn-2x-m", weights);
            }
            switched = true;
          } catch {
            handleFatalSessionError(seq);
            return;
          }
        } finally {
          if (seq === sessionSeq) {
            isSwitchingWeights = false;
          }
        }
        if (
          switched &&
          !destroyed &&
          enabled &&
          seq === sessionSeq &&
          isSessionReady()
        ) {
          renderSingleFrame(seq);
          if (!video.paused && !video.ended && !isRendering) {
            scheduleNextFrame(seq);
          }
        }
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
