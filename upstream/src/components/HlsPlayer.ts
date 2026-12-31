import type HlsType from "hls.js";
import {
  buildVodProxyUrl,
  getBackupVodProxyUrl,
  isBackupApiActive,
} from "../api";
import { onLangChange, t } from "../i18n";
import { stripM3u8Ads } from "../m3u8Filter";
import { IS_LEGACY_ES5_ENGINE } from "../polyfills";
import type { DanmakuTuple } from "../types";
import { safePlay } from "../utils";
import {
  createDanmakuOverlay,
  DanmakuOverlayController,
  isDesktopDanmakuSupported,
} from "./DanmakuOverlay";
import {
  createPlayerControls,
  PlayerControlsController,
} from "./PlayerControls";
import {
  createSeekPreview,
  isDesktopSeekPreviewSupported,
  SeekPreviewController,
} from "./SeekPreview";
import {
  createSkipSegmentsController,
  isDesktopSkipSupported,
  type SkipSegmentsController,
} from "./SkipSegments";
import {
  createSurroundUpmixer,
  readSurroundPreference,
  SurroundUpmixerController,
} from "./SurroundUpmixer";
import {
  createTsPtsAdDetector,
  TsPtsAdDetectorController,
} from "./TsPtsAdDetector";
import {
  createVideoUpscaler,
  isAndroidHdrCandidate,
  isDesktopUpscaleSupported,
  probeAndroidHdrEnhanceSupported,
  readAndroidHdrSessionPreference,
  readUpscalePreference,
  VideoUpscalerController,
  writeAndroidHdrSessionPreference,
  writeUpscalePreference,
} from "./VideoUpscaler";

declare global {
  interface Window {
    Hls?: typeof HlsType;
  }
}

// NOTE: DO NOT statically import hls.js into the main IIFE (~160 KiB gzip savings on browse pages).
// Keep on-demand script loading, and keep iOS Safari on native HLS via hasStandardMSE().
const HLS_SCRIPT_URL = "/vendor/hls.light-1.7.4.min.js";
const PLAYER_VOLUME_KEY = "player_volume";
const PLAYER_MUTED_KEY = "player_muted";
let hlsLoadPromise: Promise<typeof HlsType | null> | null = null;

function readSavedVolumeState(): {
  volume: number | null;
  muted: boolean | null;
} {
  if (typeof window === "undefined" || !window.localStorage) {
    return { volume: null, muted: null };
  }
  let volume: number | null = null;
  let muted: boolean | null = null;
  try {
    const rawVol = window.localStorage.getItem(PLAYER_VOLUME_KEY);
    if (rawVol !== null) {
      const parsed = parseFloat(rawVol);
      if (Number.isFinite(parsed)) {
        volume = Math.max(0, Math.min(1, parsed));
      }
    }
    const rawMuted = window.localStorage.getItem(PLAYER_MUTED_KEY);
    if (rawMuted === "1" || rawMuted === "0") {
      muted = rawMuted === "1";
    }
  } catch {}
  return { volume, muted };
}

function saveVolumeState(volume: number, muted: boolean): void {
  if (typeof window === "undefined" || !window.localStorage) return;
  try {
    if (Number.isFinite(volume)) {
      const clamped = Math.max(0, Math.min(1, volume));
      window.localStorage.setItem(PLAYER_VOLUME_KEY, clamped.toFixed(3));
    }
    window.localStorage.setItem(PLAYER_MUTED_KEY, muted ? "1" : "0");
  } catch {}
}

export function normalizeStreamUrl(rawUrl: string): string {
  const trimmed = String(rawUrl || "").trim();
  if (!trimmed) return trimmed;
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      return new URL(trimmed).toString();
    } catch {
      return trimmed;
    }
  }
  return trimmed;
}

function hasStandardMSE(): boolean {
  return (
    typeof window !== "undefined" &&
    (typeof (window as any).MediaSource === "function" ||
      typeof (window as any).WebKitMediaSource === "function")
  );
}

/**
 * Wraps Hls.js's built-in playlist loader via ES5-safe composition (no `class extends`)
 * so Samsung Tizen 4.0 / Chromium 56 works cleanly with the ES5 light bundle while
 * stripping confirmed spliced ad blocks before segments are queued.
 */
function createAdFilterPlaylistLoader(HlsCtor: typeof HlsType): any {
  const BaseLoader =
    (HlsCtor as any)?.DefaultConfig?.pLoader ||
    (HlsCtor as any)?.DefaultConfig?.loader;
  if (typeof BaseLoader !== "function") {
    return undefined;
  }

  function AdFilterPlaylistLoader(this: any, config: any) {
    this._inner = new BaseLoader(config);
    this._aborted = false;
    this._destroyed = false;
  }

  Object.defineProperty(AdFilterPlaylistLoader.prototype, "context", {
    get: function (this: any) {
      return this._inner ? this._inner.context : null;
    },
    set: function (this: any, val: any) {
      if (this._inner) {
        this._inner.context = val;
      }
    },
  });

  Object.defineProperty(AdFilterPlaylistLoader.prototype, "stats", {
    get: function (this: any) {
      return this._inner ? this._inner.stats : null;
    },
    set: function (this: any, val: any) {
      if (this._inner) {
        this._inner.stats = val;
      }
    },
  });

  AdFilterPlaylistLoader.prototype.load = function (
    this: any,
    context: any,
    config: any,
    callbacks: any
  ) {
    const inner = this._inner;
    this._aborted = false;
    const isPlaylist =
      context && (context.type === "level" || context.type === "manifest");

    const wrappedCallbacks =
      isPlaylist && callbacks && typeof callbacks.onSuccess === "function"
        ? Object.assign({}, callbacks, {
            onSuccess: (
              response: any,
              stats: any,
              ctx: any,
              networkDetails: any
            ) => {
              let nextResponse = response;
              if (nextResponse && typeof nextResponse.data === "string") {
                const baseUrl =
                  (nextResponse.url as string | undefined) ||
                  (ctx && (ctx.url as string | undefined)) ||
                  undefined;
                const alreadyFilteredByProxy =
                  typeof baseUrl === "string" &&
                  /\/api\/vod\/proxy\b/i.test(baseUrl);
                if (!alreadyFilteredByProxy) {
                  try {
                    const filtered = stripM3u8Ads(nextResponse.data, baseUrl);
                    if (filtered.removedCount > 0) {
                      nextResponse = Object.assign({}, nextResponse, {
                        data: filtered.content,
                      });
                    }
                  } catch {
                    // Fall back to unfiltered manifest on unexpected parser errors
                  }
                }
              }
              callbacks.onSuccess(nextResponse, stats, ctx, networkDetails);
            },
          })
        : callbacks;

    return inner.load(context, config, wrappedCallbacks);
  };

  AdFilterPlaylistLoader.prototype.abort = function (this: any) {
    if (this._aborted || this._destroyed) return;
    this._aborted = true;
    if (this._inner && typeof this._inner.abort === "function") {
      this._inner.abort();
    }
  };

  AdFilterPlaylistLoader.prototype.destroy = function (this: any) {
    if (this._destroyed) return;
    this._destroyed = true;
    this._aborted = true;
    if (this._inner && typeof this._inner.destroy === "function") {
      this._inner.destroy();
    }
  };

  AdFilterPlaylistLoader.prototype.getCacheAge = function (this: any) {
    if (this._inner && typeof this._inner.getCacheAge === "function") {
      return this._inner.getCacheAge();
    }
    return null;
  };

  AdFilterPlaylistLoader.prototype.getResponseHeader = function (
    this: any,
    name: string
  ) {
    if (this._inner && typeof this._inner.getResponseHeader === "function") {
      return this._inner.getResponseHeader(name);
    }
    return null;
  };

  return AdFilterPlaylistLoader;
}

/**
 * Wraps Hls.js's built-in fragment loader via ES5-safe composition so main
 * fragment bytes are captured before enableWorker: true transfers and detaches
 * the ArrayBuffer to the transmuxer worker.
 */
function createMainFragCaptureLoader(
  HlsCtor: typeof HlsType,
  onFragPayload: (frag: any, payload: ArrayBuffer) => void
): any {
  const BaseLoader =
    (HlsCtor as any)?.DefaultConfig?.fLoader ||
    (HlsCtor as any)?.DefaultConfig?.loader;
  if (typeof BaseLoader !== "function") {
    return undefined;
  }

  function MainFragCaptureLoader(this: any, config: any) {
    this._inner = new BaseLoader(config);
    this._aborted = false;
    this._destroyed = false;
  }

  Object.defineProperty(MainFragCaptureLoader.prototype, "context", {
    get: function (this: any) {
      return this._inner ? this._inner.context : null;
    },
    set: function (this: any, val: any) {
      if (this._inner) {
        this._inner.context = val;
      }
    },
  });

  Object.defineProperty(MainFragCaptureLoader.prototype, "stats", {
    get: function (this: any) {
      return this._inner ? this._inner.stats : null;
    },
    set: function (this: any, val: any) {
      if (this._inner) {
        this._inner.stats = val;
      }
    },
  });

  MainFragCaptureLoader.prototype.load = function (
    this: any,
    context: any,
    config: any,
    callbacks: any
  ) {
    const inner = this._inner;
    this._aborted = false;
    const hasFrag = Boolean(context && context.frag);
    const wrappedCallbacks =
      hasFrag && callbacks && typeof callbacks.onSuccess === "function"
        ? Object.assign({}, callbacks, {
            onSuccess: (
              response: any,
              stats: any,
              ctx: any,
              networkDetails: any
            ) => {
              const frag = (ctx && ctx.frag) || context.frag;
              const data = response && response.data;
              if (
                frag &&
                data instanceof ArrayBuffer &&
                data.byteLength > 0
              ) {
                try {
                  onFragPayload(frag, data);
                } catch {
                  // Never disrupt main fragment loading
                }
              }
              callbacks.onSuccess(response, stats, ctx, networkDetails);
            },
          })
        : callbacks;

    return inner.load(context, config, wrappedCallbacks);
  };

  MainFragCaptureLoader.prototype.abort = function (this: any) {
    if (this._aborted || this._destroyed) return;
    this._aborted = true;
    if (this._inner && typeof this._inner.abort === "function") {
      this._inner.abort();
    }
  };

  MainFragCaptureLoader.prototype.destroy = function (this: any) {
    if (this._destroyed) return;
    this._destroyed = true;
    this._aborted = true;
    if (this._inner && typeof this._inner.destroy === "function") {
      this._inner.destroy();
    }
  };

  MainFragCaptureLoader.prototype.getCacheAge = function (this: any) {
    if (this._inner && typeof this._inner.getCacheAge === "function") {
      return this._inner.getCacheAge();
    }
    return null;
  };

  MainFragCaptureLoader.prototype.getResponseHeader = function (
    this: any,
    name: string
  ) {
    if (this._inner && typeof this._inner.getResponseHeader === "function") {
      return this._inner.getResponseHeader(name);
    }
    return null;
  };

  return MainFragCaptureLoader;
}

/**
 * Lazy-loads the standalone Hls.js ES5 bundle when standard MSE playback is
 * available, skipping mobile Safari/iOS where native HLS is used.
 */
export function preloadHlsLibrary(): Promise<typeof HlsType | null> {
  if (!hasStandardMSE() || typeof document === "undefined") {
    return Promise.resolve(null);
  }
  if (window.Hls) {
    return Promise.resolve(window.Hls);
  }
  if (hlsLoadPromise) {
    return hlsLoadPromise;
  }

  hlsLoadPromise = new Promise<typeof HlsType | null>((resolve) => {
    const script = document.createElement("script");
    script.src = HLS_SCRIPT_URL;
    script.async = true;
    script.onload = () => {
      resolve(window.Hls ?? null);
    };
    script.onerror = () => {
      hlsLoadPromise = null;
      script.remove();
      resolve(null);
    };
    document.head.appendChild(script);
  });

  return hlsLoadPromise;
}

export interface HlsPlayerOptions {
  src: string;
  proxyAuth?: string;
  initialTime?: number;
  isAnimation?: boolean;
  danmakuEnabled?: boolean;
  isDanmakuAllowed?: () => boolean;
  onToggleDanmaku?: () => boolean | void;
  allowProxyFallback?: boolean;
  forceProxy?: boolean;
  onTimeUpdate?: (currentTime: number, duration: number) => void;
  onPersistProgress?: (currentTime: number, duration: number) => void;
  onEnded?: () => void;
  onError?: (info?: { established?: boolean }) => void;
  onQualityDetected?: (quality: string) => void;
  hasNextEpisode?: () => boolean;
  onNextEpisode?: () => void;
  isGuestLocked?: () => boolean;
  getDisplayPlaybackRate?: () => number;
  initialPaused?: boolean;
  isProgrammaticSeek?: () => boolean;
  onAutoplayBlocked?: (needsManualPlay: boolean) => void;
  onUserVolumeInteraction?: () => void;
  isWatchPartyActive?: () => boolean;
  onSendReaction?: (id: number) => void;
  skipContext?: { showId: string; seasonNumber: number } | null;
  onHostIntroSkip?: (targetSec: number) => boolean;
  onOutroReached?: () => { advance: boolean; pauseAndFinish: boolean };
  onClearOutroFinished?: () => void;
}

export interface HlsPlayerController {
  destroy: () => void;
  getVideoElement: () => HTMLVideoElement;
  getEffectivePlaybackTime: () => number;
  setAutoplayMutedGuard: (active: boolean) => void;
  clearAutoplayMutedAndUnmute: () => void;
  setGuestAutoplayBanner: (
    mode: "none" | "unmute" | "sync-unmute",
    onClick?: () => void
  ) => void;
  setSyncHoldBanner: (active: boolean) => void;
  spawnReaction: (id: number) => void;
  exitFullscreenIfActive: () => void;
  toggleUpscale: () => void;
  setUpscaleAnimation: (isAnimation: boolean) => void;
  setDanmakuEnabled: (enabled: boolean) => void;
  setDanmakuComments: (comments: DanmakuTuple[]) => void;
  syncControls: () => void;
}

export function createHlsPlayer(
  container: HTMLElement,
  options: HlsPlayerOptions
): HlsPlayerController {
  const ac = new AbortController();
  const { signal } = ac;

  const video = document.createElement("video");
  video.controls = false;
  video.autoplay = !options.initialPaused;
  video.playsInline = true;
  video.setAttribute("playsinline", "");
  video.setAttribute("webkit-playsinline", "");
  if ("disablePictureInPicture" in video) {
    (video as any).disablePictureInPicture = false;
  }
  const savedVolumeState = readSavedVolumeState();
  if (savedVolumeState.volume !== null) {
    try {
      video.volume = savedVolumeState.volume;
    } catch {}
  }
  if (savedVolumeState.muted !== null) {
    try {
      video.muted = savedVolumeState.muted;
    } catch {}
  }
  video.className = "player-video";
  container.replaceChildren(video);

  let upscaler: VideoUpscalerController | null = null;
  let danmaku: DanmakuOverlayController | null = null;
  let seekPreview: SeekPreviewController | null = null;
  let ptsAdDetector: TsPtsAdDetectorController | null = null;
  let skipSegments: SkipSegmentsController | null = null;
  let surround: SurroundUpmixerController | null = null;
  let controls: PlayerControlsController | null = null;
  const desktopDanmaku = isDesktopDanmakuSupported();
  const desktopUpscale = isDesktopUpscaleSupported();
  const androidHdrCandidate = !desktopUpscale && isAndroidHdrCandidate();
  const desktopSeekPreview = isDesktopSeekPreviewSupported();
  let enhanceMode: "none" | "desktop" | "android-hdr" = desktopUpscale
    ? "desktop"
    : "none";
  let danmakuActive = Boolean(options.danmakuEnabled);
  let isUpscaleMode = desktopUpscale ? readUpscalePreference() : false;
  let resumeUpscaleAfterPip = false;
  let isContainerFullscreen = false;
  let exitingAllFullscreen = false;

  let hls: HlsType | null = null;
  let destroyed = false;
  let playbackGen = 0;
  let pendingSeek = options.initialTime ?? 0;
  let initialSeekApplied = false;
  let initialSeekInFlight = false;
  let initialSeekTimer: ReturnType<typeof setTimeout> | null = null;
  const clearInitialSeekInFlight = () => {
    initialSeekInFlight = false;
    if (initialSeekTimer !== null) {
      clearTimeout(initialSeekTimer);
      initialSeekTimer = null;
    }
  };
  let autoplayMutedGuard = false;
  let guestAutoplayBannerEl: HTMLButtonElement | null = null;
  let guestAutoplayBannerMode: "none" | "unmute" | "sync-unmute" = "none";
  let syncHoldBannerEl: HTMLDivElement | null = null;
  let reactLayerEl: HTMLDivElement | null = null;
  let reactNextLane = 0;
  let playbackEstablished = false;
  let watchedProgressSec = 0;
  let lastTrackedTime = -1;
  let continuousPlayStartMs = 0;
  let networkErrorRetries = 0;
  let mediaErrorRetries = 0;
  let networkRetryTimer: ReturnType<typeof setTimeout> | null = null;

  const normalizedSrc = normalizeStreamUrl(options.src);
  const allowProxyFallback = options.allowProxyFallback !== false;
  const isHttpOnHttps =
    typeof window !== "undefined" &&
    window.location.protocol === "https:" &&
    normalizedSrc.startsWith("http://");
  const isMp4 =
    normalizedSrc.toLowerCase().includes(".mp4") &&
    !normalizedSrc.toLowerCase().includes(".m3u8");
  const alreadyProxied = normalizedSrc.startsWith("/api/vod/proxy");

  let useManifestProxy = Boolean(options.forceProxy) && !isMp4;
  const useHttpManifestProxy =
    !useManifestProxy && allowProxyFallback && isHttpOnHttps && !isMp4;
  let useBackupManifest = false;
  let useBackupProxy = false;
  let useDirectNativeHls = false;
  let triedDirectCors = false;
  let triedBackupManifest = false;
  let triedBackupProxy = false;
  let triedDirectNative = false;

  const getDistinctBackupManifestUrl = (): string | null => {
    if (isBackupApiActive()) return null;
    const backupUrl = getBackupVodProxyUrl(
      normalizedSrc,
      "manifest",
      options.proxyAuth
    );
    if (!backupUrl) return null;
    if (typeof window !== "undefined" && window.location?.origin) {
      const origin = window.location.origin.replace(/\/+$/, "");
      if (origin && backupUrl.indexOf(`${origin}/`) === 0) {
        return null;
      }
    }
    return backupUrl;
  };

  const getEffectiveSrc = () => {
    if (useBackupProxy) {
      const backupUrl = getBackupVodProxyUrl(
        normalizedSrc,
        "manifest",
        options.proxyAuth
      );
      if (backupUrl) return backupUrl;
    }
    if ((useManifestProxy || useHttpManifestProxy) && !isMp4) {
      return buildVodProxyUrl(normalizedSrc, "manifest", options.proxyAuth);
    }
    if (isHttpOnHttps) {
      return allowProxyFallback && !isMp4
        ? buildVodProxyUrl(normalizedSrc, "manifest", options.proxyAuth)
        : normalizedSrc.replace(/^http:\/\//i, "https://");
    }
    return normalizedSrc;
  };

  const getFullscreenElement = (): Element | null =>
    document.fullscreenElement ||
    (document as any).webkitFullscreenElement ||
    (document as any).mozFullScreenElement ||
    (document as any).msFullscreenElement ||
    null;

  isContainerFullscreen = getFullscreenElement() === container;

  const syncFullscreenClass = () => {
    container.classList.toggle("is-fullscreen", isContainerFullscreen);
  };
  syncFullscreenClass();

  const exitCurrentFullscreen = () => {
    if (document.exitFullscreen) {
      document.exitFullscreen().catch(() => {});
    } else if ((document as any).webkitExitFullscreen) {
      (document as any).webkitExitFullscreen();
    } else if ((document as any).mozCancelFullScreen) {
      (document as any).mozCancelFullScreen();
    } else if ((document as any).msExitFullscreen) {
      (document as any).msExitFullscreen();
    }
  };

  const requestElementFullscreen = (
    el: HTMLElement,
    onFail?: () => void
  ): boolean => {
    if (el.requestFullscreen) {
      try {
        el.requestFullscreen({ navigationUI: "hide" } as FullscreenOptions).catch(
          () => {
            onFail?.();
          }
        );
      } catch {
        el.requestFullscreen().catch(() => {
          onFail?.();
        });
      }
      return true;
    }
    if ((el as any).webkitRequestFullscreen) {
      (el as any).webkitRequestFullscreen();
      return true;
    }
    if ((el as any).mozRequestFullScreen) {
      (el as any).mozRequestFullScreen();
      return true;
    }
    if ((el as any).msRequestFullscreen) {
      (el as any).msRequestFullscreen();
      return true;
    }
    return false;
  };

  const disableUpscale = () => {
    isUpscaleMode = false;
    container.classList.remove("is-upscaling");
    upscaler?.setEnabled(false);
    controls?.syncState();
  };

  const suspendUpscaleForPip = () => {
    if (!isUpscaleMode) return;
    resumeUpscaleAfterPip = true;
    disableUpscale();
  };

  const restoreUpscaleAfterPip = () => {
    if (destroyed || !resumeUpscaleAfterPip || !upscaler || isPipActive()) return;
    resumeUpscaleAfterPip = false;
    isUpscaleMode = true;
    upscaler.setEnabled(true);
    controls?.syncState();
  };

  const toggleNormalFullscreen = () => {
    const fsEl = getFullscreenElement();
    if (fsEl) {
      exitingAllFullscreen = true;
      isContainerFullscreen = false;
      syncFullscreenClass();
      exitCurrentFullscreen();
      controls?.syncState();
      return;
    }
    if ((video as any).webkitDisplayingFullscreen) {
      try {
        (video as any).webkitExitFullscreen?.();
      } catch {}
      return;
    }
    exitingAllFullscreen = false;
    if (!requestElementFullscreen(container)) {
      if (typeof (video as any).webkitEnterFullscreen === "function") {
        try {
          (video as any).webkitEnterFullscreen();
        } catch {}
      }
    }
  };

  const isWebkitPipSupported = (): boolean => {
    const v = video as any;
    return (
      typeof v.webkitSetPresentationMode === "function" &&
      typeof v.webkitSupportsPresentationMode === "function" &&
      Boolean(v.webkitSupportsPresentationMode("picture-in-picture"))
    );
  };

  const isStandardPipSupported = (): boolean =>
    Boolean(
      typeof document !== "undefined" &&
        document.pictureInPictureEnabled &&
        !(video as any).disablePictureInPicture &&
        typeof video.requestPictureInPicture === "function"
    );

  const isPipSupported = (): boolean => {
    const v = video as any;
    if (typeof v.webkitSupportsPresentationMode === "function") {
      return isWebkitPipSupported();
    }
    return isStandardPipSupported();
  };

  const isPipActive = (): boolean =>
    document.pictureInPictureElement === video ||
    (video as any).webkitPresentationMode === "picture-in-picture";

  const exitActivePip = () => {
    const v = video as any;
    if (
      v.webkitPresentationMode === "picture-in-picture" &&
      typeof v.webkitSetPresentationMode === "function"
    ) {
      try {
        v.webkitSetPresentationMode("inline");
      } catch {}
    }
    if (
      document.pictureInPictureElement === video &&
      typeof document.exitPictureInPicture === "function"
    ) {
      document.exitPictureInPicture().catch(() => {});
    }
  };

  const togglePip = () => {
    if (destroyed) return;
    const v = video as any;
    // Prefer WebKit Presentation Mode on iOS Safari / iOS PWA / macOS Safari
    // so PiP triggers synchronously inside the tap gesture.
    if (isWebkitPipSupported()) {
      try {
        if (v.webkitPresentationMode === "picture-in-picture") {
          v.webkitSetPresentationMode("inline");
        } else {
          if (isUpscaleMode) suspendUpscaleForPip();
          if (video.paused && video.readyState >= 1) {
            safePlay(video);
          }
          v.webkitSetPresentationMode("picture-in-picture");
        }
        controls?.syncState();
        return;
      } catch {
        restoreUpscaleAfterPip();
        // Fall through to standard PiP API
      }
    }
    if (typeof v.webkitSupportsPresentationMode !== "function" && isStandardPipSupported()) {
      if (document.pictureInPictureElement === video) {
        document.exitPictureInPicture?.().catch(() => {});
      } else {
        if (isUpscaleMode) suspendUpscaleForPip();
        const fsEl = getFullscreenElement();
        if (fsEl === container) {
          exitCurrentFullscreen();
        }
        video.requestPictureInPicture().catch(() => {
          restoreUpscaleAfterPip();
        });
      }
    }
  };

  const toggleUpscale = () => {
    if (destroyed || !upscaler || isPipActive()) return;
    resumeUpscaleAfterPip = false;
    if (isUpscaleMode) {
      if (enhanceMode === "desktop") {
        writeUpscalePreference(false);
      } else if (enhanceMode === "android-hdr") {
        writeAndroidHdrSessionPreference(false);
      }
      disableUpscale();
    } else {
      isUpscaleMode = true;
      if (enhanceMode === "desktop") {
        writeUpscalePreference(true);
      } else if (enhanceMode === "android-hdr") {
        writeAndroidHdrSessionPreference(true);
      }
      upscaler.setEnabled(true);
      controls?.syncState();
    }
  };

  if (desktopDanmaku) {
    danmaku = createDanmakuOverlay({
      container,
      video,
      initialEnabled: danmakuActive,
    });
  }

  const mountUpscaler = (mode: "desktop" | "android-hdr") => {
    upscaler = createVideoUpscaler({
      container,
      video,
      mode,
      initialEnabled: isUpscaleMode,
      isAnimation: Boolean(options.isAnimation),
      onActiveChange: (active) => {
        container.classList.toggle("is-upscaling", active && isUpscaleMode);
        if (active && isUpscaleMode) {
          controls?.showControls(true);
        }
        controls?.syncState();
      },
      onTaintedSource: () => {
        if (destroyed) return;
        if (!triedDirectCors && !isHttpOnHttps && !alreadyProxied) {
          triedDirectCors = true;
          pendingSeek = video.currentTime || pendingSeek;
          video.crossOrigin = "anonymous";
          void startPlayback(playbackEstablished);
          return;
        }
        disableUpscale();
      },
      onDisable: () => {
        if (!destroyed && isUpscaleMode) {
          isUpscaleMode = false;
          if (mode === "android-hdr") {
            writeAndroidHdrSessionPreference(false);
          }
          container.classList.remove("is-upscaling");
          controls?.syncState();
        }
      },
    });
  };

  if (desktopUpscale) {
    mountUpscaler("desktop");
  } else if (androidHdrCandidate) {
    void probeAndroidHdrEnhanceSupported().then((supported) => {
      if (destroyed || !supported || upscaler) return;
      enhanceMode = "android-hdr";
      const wantEnabled = readAndroidHdrSessionPreference();
      if (wantEnabled && isPipActive()) {
        resumeUpscaleAfterPip = true;
        isUpscaleMode = false;
      } else {
        isUpscaleMode = wantEnabled;
      }
      mountUpscaler("android-hdr");
      controls?.syncState();
    });
  }

  if (desktopSeekPreview) {
    seekPreview = createSeekPreview({
      mainVideo: video,
      getHls: () => hls,
      isUpscaleActive: () => isUpscaleMode,
      onStateChange: (state) => {
        controls?.setSeekPreviewState(state);
      },
    });
  }

  ptsAdDetector = createTsPtsAdDetector({
    video,
    getHls: () => hls,
    isInitialSeekPending: () => pendingSeek > 0 && !initialSeekApplied,
    isDisabled: options.isGuestLocked,
  });

  const isAnyProgrammaticSeek = () =>
    Boolean(
      options.isProgrammaticSeek?.() ||
        ptsAdDetector?.isInternalSkip() ||
        skipSegments?.isInternalSkip() ||
        initialSeekInFlight ||
        (pendingSeek > 0 && !initialSeekApplied)
    );

  if (options.skipContext && isDesktopSkipSupported()) {
    skipSegments = createSkipSegmentsController({
      video,
      showId: options.skipContext.showId,
      seasonNumber: options.skipContext.seasonNumber,
      initialTime: options.initialTime ?? 0,
      isGuestLocked: options.isGuestLocked,
      isProgrammaticSeek: () =>
        Boolean(
          options.isProgrammaticSeek?.() ||
            ptsAdDetector?.isInternalSkip() ||
            initialSeekInFlight ||
            (pendingSeek > 0 && !initialSeekApplied)
        ),
      onIntroSkip: (targetSec) => {
        if (options.onHostIntroSkip?.(targetSec)) {
          return;
        }
        try {
          video.currentTime = targetSec;
        } catch {}
      },
      onOutroReached: () => {
        const res = options.onOutroReached?.();
        if (res?.pauseAndFinish) {
          try {
            video.pause();
          } catch {}
          controls?.syncState();
          controls?.showControls(true);
        }
      },
      onStateChange: () => {
        controls?.syncState();
      },
    });
  }

  surround = createSurroundUpmixer({
    video,
    isMseActive: () => !isMp4 && hls !== null,
    initialEnabled: readSurroundPreference(),
    onStateChange: () => {
      controls?.syncState();
    },
  });

  controls = createPlayerControls({
    container,
    video,
    signal,
    canUpscale: () => enhanceMode !== "none",
    isUpscaleActive: () => isUpscaleMode,
    onToggleUpscale: toggleUpscale,
    getSurroundChannels: () => surround?.getTargetChannels() || 0,
    isSurroundActive: () => Boolean(surround?.isEnabled()),
    onToggleSurround: () => {
      surround?.toggle();
    },
    isSkipAllowed: () => Boolean(skipSegments) && !options.isGuestLocked?.(),
    getSkipUiState: () => (skipSegments ? skipSegments.getUiState() : null),
    onToggleSkipAuto: () => {
      if (!skipSegments) return;
      skipSegments.setAutoSkip(!skipSegments.getUiState().autoSkip);
    },
    onSetSkipIntroCurrent: () => {
      skipSegments?.setIntroToCurrent();
    },
    onEditSkipIntro: (raw) =>
      skipSegments ? skipSegments.setIntroTimestamp(raw) : false,
    onClearSkipIntro: () => {
      skipSegments?.clearIntro();
    },
    onSetSkipOutroCurrent: () => {
      skipSegments?.setOutroToCurrent();
    },
    onEditSkipOutro: (raw) =>
      skipSegments ? skipSegments.setOutroTimestamp(raw) : false,
    onClearSkipOutro: () => {
      skipSegments?.clearOutro();
    },
    isDanmakuAllowed: () =>
      options.isDanmakuAllowed ? options.isDanmakuAllowed() : desktopDanmaku,
    isDanmakuActive: () => danmakuActive,
    onToggleDanmaku: options.onToggleDanmaku,
    isPipSupported,
    isPipActive,
    onTogglePip: togglePip,
    isFullscreen: () =>
      Boolean(
        getFullscreenElement() || (video as any).webkitDisplayingFullscreen
      ),
    onToggleFullscreen: toggleNormalFullscreen,
    hasNextEpisode: options.hasNextEpisode,
    onNextEpisode: options.onNextEpisode,
    isSeekPreviewAvailable: () => Boolean(seekPreview?.isAvailable()),
    onSeekPreviewHover: (timeSec) => {
      seekPreview?.requestPreview(timeSec);
    },
    onSeekPreviewCancel: () => {
      seekPreview?.cancel();
    },
    isGuestLocked: options.isGuestLocked,
    getDisplayPlaybackRate: options.getDisplayPlaybackRate,
    isWatchPartyActive: options.isWatchPartyActive,
    onSendReaction: options.onSendReaction,
  });

  let initialPausedPending = Boolean(options.initialPaused);

  const applyInitialSeekAndPlay = () => {
    if (destroyed) return;
    if (pendingSeek > 0 && !initialSeekApplied) {
      initialSeekApplied = true;
      if (Math.abs(video.currentTime - pendingSeek) > 2) {
        clearInitialSeekInFlight();
        initialSeekInFlight = true;
        initialSeekTimer = setTimeout(clearInitialSeekInFlight, 2000);
        try {
          video.currentTime = pendingSeek;
        } catch {
          clearInitialSeekInFlight();
        }
      } else {
        pendingSeek = 0;
      }
    }
    if (initialPausedPending) {
      initialPausedPending = false;
      try {
        video.pause();
      } catch {}
      return;
    }
    const p = video.play();
    if (p && typeof p.catch === "function") {
      p.catch((err: any) => {
        if (destroyed || String(err?.name || "") === "AbortError") return;
        if (options.isGuestLocked?.()) {
          autoplayMutedGuard = true;
          try {
            video.muted = true;
          } catch {}
          const mp = video.play();
          if (mp && typeof mp.then === "function") {
            mp.then(() => {
              if (!destroyed) options.onAutoplayBlocked?.(false);
            }).catch(() => {
              if (!destroyed) options.onAutoplayBlocked?.(true);
            });
          } else {
            options.onAutoplayBlocked?.(false);
          }
        }
      });
    }
  };

  const checkResolution = (w: number, h: number) => {
    if (destroyed || (w <= 0 && h <= 0)) return;
    if (w >= 3800 || h >= 2000) options.onQualityDetected?.("4K");
    else if (w >= 2400 || h >= 1400) options.onQualityDetected?.("2K");
    else if (w >= 1800 || h >= 800) options.onQualityDetected?.("1080P");
    else if (w >= 1200 || h >= 600) options.onQualityDetected?.("720P");
    else options.onQualityDetected?.("SD");
  };

  const handleVideoDims = () => {
    checkResolution(video.videoWidth, video.videoHeight);
  };

  video.addEventListener(
    "loadedmetadata",
    () => {
      handleVideoDims();
      skipSegments?.onMetadataReady();
    },
    { signal }
  );
  video.addEventListener(
    "durationchange",
    () => {
      skipSegments?.onMetadataReady();
    },
    { signal }
  );
  video.addEventListener("resize", handleVideoDims, { signal });
  onLangChange(() => {
    if (destroyed) return;
    if (guestAutoplayBannerEl && guestAutoplayBannerMode !== "none") {
      const inner = guestAutoplayBannerEl.firstElementChild as HTMLElement | null;
      if (inner) {
        inner.textContent =
          guestAutoplayBannerMode === "sync-unmute"
            ? t("wp.clickToSyncUnmute")
            : t("wp.clickToUnmute");
      }
    }
    if (syncHoldBannerEl) {
      const txt = syncHoldBannerEl.querySelector(".wp-sync-text");
      if (txt) txt.textContent = t("wp.syncing");
    }
  }, signal);
  video.addEventListener(
    "volumechange",
    () => {
      if (!destroyed) {
        if (autoplayMutedGuard) {
          if (!video.muted) {
            autoplayMutedGuard = false;
            options.onUserVolumeInteraction?.();
            saveVolumeState(video.volume, video.muted);
          }
          return;
        }
        saveVolumeState(video.volume, video.muted);
      }
    },
    { signal }
  );
  video.addEventListener(
    "play",
    () => {
      initialPausedPending = false;
    },
    { signal }
  );
  video.addEventListener(
    "seeked",
    () => {
      clearInitialSeekInFlight();
      if (initialSeekApplied && pendingSeek > 0) {
        pendingSeek = 0;
      }
    },
    { signal }
  );
  video.addEventListener(
    "timeupdate",
    () => {
      ptsAdDetector?.onTimeUpdate();
      skipSegments?.onTimeUpdate();
      if (video.currentTime > 0) {
        if (
          initialSeekApplied &&
          pendingSeek > 0 &&
          (Math.abs(video.currentTime - pendingSeek) <= 5 ||
            watchedProgressSec >= 2 ||
            (video.readyState >= 3 && video.currentTime > pendingSeek + 5))
        ) {
          pendingSeek = 0;
        }
        if (!video.paused && !video.seeking && video.readyState >= 3) {
          if (lastTrackedTime >= 0) {
            const dt = video.currentTime - lastTrackedTime;
            if (dt > 0 && dt < 2.5) {
              watchedProgressSec += dt;
            }
          }
          lastTrackedTime = video.currentTime;
          if (!playbackEstablished && watchedProgressSec >= 4) {
            playbackEstablished = true;
          }
          if (continuousPlayStartMs === 0) {
            continuousPlayStartMs = Date.now();
          } else if (Date.now() - continuousPlayStartMs >= 30_000) {
            networkErrorRetries = 0;
            mediaErrorRetries = 0;
            continuousPlayStartMs = Date.now();
          }
        }
        const awaitingInitialSeek =
          pendingSeek > 0 &&
          (!initialSeekApplied || Math.abs(video.currentTime - pendingSeek) > 5);
        if (!video.seeking && !awaitingInitialSeek) {
          options.onTimeUpdate?.(video.currentTime, video.duration || 0);
        }
      }
    },
    { signal }
  );
  const resetTrackingSegment = () => {
    lastTrackedTime = -1;
    continuousPlayStartMs = 0;
  };
  video.addEventListener(
    "pause",
    () => {
      resetTrackingSegment();
      ptsAdDetector?.onPlaybackStateChange();
    },
    { signal }
  );
  video.addEventListener(
    "waiting",
    () => {
      resetTrackingSegment();
      ptsAdDetector?.onPlaybackStateChange();
    },
    { signal }
  );
  video.addEventListener(
    "seeking",
    () => {
      resetTrackingSegment();
      ptsAdDetector?.onSeek();
      ptsAdDetector?.onPlaybackStateChange();
      if (!isAnyProgrammaticSeek()) {
        options.onClearOutroFinished?.();
      }
      skipSegments?.onSeeking();
    },
    { signal }
  );
  video.addEventListener(
    "stalled",
    () => {
      resetTrackingSegment();
      ptsAdDetector?.onPlaybackStateChange();
    },
    { signal }
  );
  video.addEventListener(
    "play",
    () => {
      ptsAdDetector?.onPlaybackStateChange();
      skipSegments?.onPlay();
      options.onClearOutroFinished?.();
    },
    { signal }
  );
  video.addEventListener(
    "ratechange",
    () => {
      ptsAdDetector?.onPlaybackStateChange();
    },
    { signal }
  );
  video.addEventListener(
    "error",
    () => {
      if (destroyed || hls !== null) return;
      if (triedDirectCors && video.crossOrigin) {
        pendingSeek = video.currentTime || pendingSeek;
        video.removeAttribute("crossorigin");
        video.crossOrigin = null;
        disableUpscale();
        void startPlayback(playbackEstablished);
        return;
      }
      const currentPlayingSrc = video.currentSrc || video.src || "";
      const isNativeHlsCapable =
        !isMp4 &&
        !alreadyProxied &&
        !isHttpOnHttps &&
        Boolean(video.canPlayType("application/vnd.apple.mpegurl"));
      const backupManifestUrl = isNativeHlsCapable
        ? getDistinctBackupManifestUrl()
        : null;
      // iOS native HLS fallback order (primary proxy -> backup filtered proxy -> direct unfiltered last resort)
      // runs intentionally even when sources.length > 1: keeps ad-stripping active when Account A hits CDN IP
      // blocks or transient 5xx while Account B succeeds, reserving unfiltered direct HLS strictly as last resort.
      if (
        isNativeHlsCapable &&
        !triedBackupManifest &&
        !useBackupManifest &&
        backupManifestUrl &&
        currentPlayingSrc.indexOf("/api/vod/proxy") !== -1
      ) {
        triedBackupManifest = true;
        pendingSeek = video.currentTime || pendingSeek;
        useBackupManifest = true;
        useDirectNativeHls = false;
        useManifestProxy = false;
        void startPlayback(playbackEstablished);
      } else if (
        isNativeHlsCapable &&
        !triedDirectNative &&
        !useDirectNativeHls &&
        currentPlayingSrc.indexOf("/api/vod/proxy") !== -1
      ) {
        triedDirectNative = true;
        pendingSeek = video.currentTime || pendingSeek;
        useDirectNativeHls = true;
        useBackupManifest = false;
        useManifestProxy = false;
        void startPlayback(playbackEstablished);
      } else {
        options.onError?.({ established: playbackEstablished });
      }
    },
    { signal }
  );

  const clearNetworkRetryTimer = () => {
    if (networkRetryTimer !== null) {
      clearTimeout(networkRetryTimer);
      networkRetryTimer = null;
    }
  };

  const destroyHlsInstance = () => {
    clearNetworkRetryTimer();
    ptsAdDetector?.reset();
    seekPreview?.reset();
    if (hls) {
      try {
        hls.stopLoad();
      } catch {}
      try {
        hls.detachMedia();
      } catch {}
      try {
        hls.destroy();
      } catch {}
      hls = null;
    }
  };

  const startPlayback = async (preserveEstablished = false) => {
    if (destroyed || !normalizedSrc) return;
    const gen = ++playbackGen;
    initialSeekApplied = false;
    if (!preserveEstablished) {
      playbackEstablished = false;
      watchedProgressSec = 0;
    }
    lastTrackedTime = -1;
    continuousPlayStartMs = 0;
    networkErrorRetries = 0;
    mediaErrorRetries = 0;
    destroyHlsInstance();
    const effectiveSrc = getEffectiveSrc();

    if (isMp4) {
      surround?.onPlaybackSourceChanged();
      if (destroyed || gen !== playbackGen) return;
      video.src = effectiveSrc;
      if (typeof video.load === "function") {
        video.load();
      }
      video.addEventListener(
        "loadedmetadata",
        () => {
          if (destroyed || gen !== playbackGen) return;
          applyInitialSeekAndPlay();
          handleVideoDims();
        },
        { once: true, signal }
      );
      return;
    }

    const Hls = hasStandardMSE()
      ? window.Hls || (await preloadHlsLibrary())
      : null;
    if (destroyed || gen !== playbackGen) return;

    if (Hls && Hls.isSupported()) {
      const pLoader = createAdFilterPlaylistLoader(Hls);
      const fLoader = createMainFragCaptureLoader(Hls, (frag, payload) => {
        if (destroyed || gen !== playbackGen) return;
        ptsAdDetector?.onFragPayload(frag, payload);
        seekPreview?.onMainFragLoaded(frag, payload);
      });
      // NOTE: DO NOT raise buffer limits; capped for low-RAM Smart TVs (Samsung Tizen 4.0) to avoid OOM crashes.
      hls = new Hls({
        enableWorker: !IS_LEGACY_ES5_ENGINE,
        lowLatencyMode: false,
        maxBufferLength: 60,
        maxBufferSize: 60000000,
        backBufferLength: 30,
        startPosition: pendingSeek > 0 ? pendingSeek : -1,
        startFragPrefetch: true,
        testBandwidth: false,
        ...(pLoader ? { pLoader } : {}),
        ...(fLoader ? { fLoader } : {}),
        manifestLoadPolicy: {
          default: {
            maxTimeToFirstByteMs: 8000,
            maxLoadTimeMs: 12000,
            timeoutRetry: {
              maxNumRetry: 1,
              retryDelayMs: 500,
              maxRetryDelayMs: 2000,
            },
            errorRetry: {
              maxNumRetry: 1,
              retryDelayMs: 500,
              maxRetryDelayMs: 2000,
            },
          },
        },
        fragLoadPolicy: {
          default: {
            maxTimeToFirstByteMs: 8000,
            maxLoadTimeMs: 15000,
            timeoutRetry: {
              maxNumRetry: 2,
              retryDelayMs: 500,
              maxRetryDelayMs: 2000,
            },
            errorRetry: {
              maxNumRetry: 2,
              retryDelayMs: 500,
              maxRetryDelayMs: 2000,
            },
          },
        },
      });

      hls.loadSource(effectiveSrc);
      hls.attachMedia(video);
      surround?.onPlaybackSourceChanged();

      hls.on(Hls.Events.FRAG_LOADED, (_, data) => {
        if (destroyed || gen !== playbackGen) return;
        if (data.payload instanceof ArrayBuffer && data.payload.byteLength > 0) {
          ptsAdDetector?.onFragPayload(data.frag, data.payload);
        }
        seekPreview?.onMainFragLoaded(data.frag, data.payload);
      });

      hls.on(Hls.Events.INIT_PTS_FOUND, (_, data) => {
        if (destroyed || gen !== playbackGen) return;
        ptsAdDetector?.onInitPtsFound(data.frag, data.initPTS, data.timescale);
      });

      hls.on(Hls.Events.FRAG_BUFFERED, () => {
        if (destroyed || gen !== playbackGen) return;
        ptsAdDetector?.onFragBuffered();
      });

      hls.on(Hls.Events.MANIFEST_PARSED, () => {
        if (destroyed || gen !== playbackGen) return;
        applyInitialSeekAndPlay();
      });

      hls.on(Hls.Events.ERROR, (_, data) => {
        if (destroyed || gen !== playbackGen || !data.fatal) return;
        continuousPlayStartMs = 0;
        lastTrackedTime = -1;
        if (
          data.type === Hls.ErrorTypes.NETWORK_ERROR &&
          data.details === Hls.ErrorDetails.MANIFEST_LOAD_ERROR &&
          !useManifestProxy &&
          !isMp4 &&
          !alreadyProxied &&
          allowProxyFallback
        ) {
          pendingSeek = video.currentTime || pendingSeek;
          destroyHlsInstance();
          useManifestProxy = true;
          void startPlayback(true);
        } else if (
          data.type === Hls.ErrorTypes.NETWORK_ERROR &&
          (data.details === Hls.ErrorDetails.MANIFEST_LOAD_ERROR ||
            data.details === Hls.ErrorDetails.LEVEL_LOAD_ERROR) &&
          (useManifestProxy || useHttpManifestProxy || effectiveSrc.includes("/api/vod/proxy")) &&
          !useBackupProxy &&
          !triedBackupProxy &&
          Boolean(getDistinctBackupManifestUrl())
        ) {
          pendingSeek = video.currentTime || pendingSeek;
          destroyHlsInstance();
          triedBackupProxy = true;
          useBackupProxy = true;
          void startPlayback(true);
        } else if (
          playbackEstablished &&
          data.type === Hls.ErrorTypes.NETWORK_ERROR &&
          (data.details === Hls.ErrorDetails.FRAG_LOAD_ERROR ||
            data.details === Hls.ErrorDetails.FRAG_LOAD_TIMEOUT ||
            data.details === Hls.ErrorDetails.LEVEL_LOAD_ERROR ||
            data.details === Hls.ErrorDetails.LEVEL_LOAD_TIMEOUT)
        ) {
          if (networkErrorRetries < 3) {
            const delays = [800, 2000, 4000];
            const delayMs = delays[networkErrorRetries] ?? 4000;
            networkErrorRetries++;
            clearNetworkRetryTimer();
            networkRetryTimer = setTimeout(() => {
              networkRetryTimer = null;
              if (!destroyed && gen === playbackGen && hls) {
                hls.startLoad();
              }
            }, delayMs);
          } else {
            destroyHlsInstance();
            options.onError?.({ established: playbackEstablished });
          }
        } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
          mediaErrorRetries++;
          if (mediaErrorRetries === 1) {
            hls?.recoverMediaError();
          } else if (mediaErrorRetries === 2) {
            if (typeof hls?.swapAudioCodec === "function") {
              hls.swapAudioCodec();
            }
            hls?.recoverMediaError();
          } else {
            destroyHlsInstance();
            options.onError?.({ established: playbackEstablished });
          }
        } else {
          destroyHlsInstance();
          options.onError?.({ established: playbackEstablished });
        }
      });
    } else if (video.canPlayType("application/vnd.apple.mpegurl")) {
      if (isHttpOnHttps && !alreadyProxied) {
        options.onError?.({ established: playbackEstablished });
        return;
      }
      surround?.onPlaybackSourceChanged();
      const backupManifestUrl = useBackupManifest
        ? getDistinctBackupManifestUrl()
        : null;
      if (useDirectNativeHls) {
        triedDirectNative = true;
      }
      const resolvedNativeSrc = useDirectNativeHls
        ? normalizedSrc
        : backupManifestUrl
        ? backupManifestUrl
        : useManifestProxy || alreadyProxied
        ? effectiveSrc
        : buildVodProxyUrl(normalizedSrc, "manifest", options.proxyAuth);
      if (destroyed || gen !== playbackGen) return;
      video.src = resolvedNativeSrc;
      if (typeof video.load === "function") {
        video.load();
      }
      video.addEventListener(
        "loadedmetadata",
        () => {
          if (destroyed || gen !== playbackGen) return;
          applyInitialSeekAndPlay();
          handleVideoDims();
        },
        { once: true, signal }
      );
    } else {
      options.onError?.({ established: playbackEstablished });
    }
  };

  video.addEventListener(
    "enterpictureinpicture",
    () => {
      if (isUpscaleMode) {
        suspendUpscaleForPip();
        const fsEl = getFullscreenElement();
        if (fsEl === container) {
          exitCurrentFullscreen();
        }
      }
      controls?.syncState();
    },
    { signal }
  );
  video.addEventListener(
    "leavepictureinpicture",
    () => {
      restoreUpscaleAfterPip();
      controls?.syncState();
      controls?.showControls(true);
    },
    { signal }
  );
  video.addEventListener(
    "webkitpresentationmodechanged",
    () => {
      if ((video as any).webkitPresentationMode === "picture-in-picture") {
        if (isUpscaleMode) {
          suspendUpscaleForPip();
        }
      } else {
        restoreUpscaleAfterPip();
      }
      controls?.syncState();
      controls?.showControls(true);
    },
    { signal }
  );

  video.addEventListener(
    "pause",
    () => {
      if (!destroyed && video.currentTime > 0 && !skipSegments?.isFinishedAtOutro()) {
        options.onPersistProgress?.(video.currentTime, video.duration || 0);
      }
    },
    { signal }
  );
  video.addEventListener(
    "seeked",
    () => {
      if (!destroyed && video.currentTime > 0 && !isAnyProgrammaticSeek()) {
        options.onPersistProgress?.(video.currentTime, video.duration || 0);
      }
    },
    { signal }
  );
  video.addEventListener(
    "ended",
    () => {
      if (!destroyed) {
        options.onEnded?.();
      }
    },
    { signal }
  );
  video.addEventListener(
    "webkitendfullscreen",
    () => {
      controls?.syncState();
      controls?.showControls(true);
    },
    { signal }
  );

  const handleFullscreenChange = () => {
    const fsEl = getFullscreenElement();
    if (exitingAllFullscreen) {
      if (!fsEl) {
        exitingAllFullscreen = false;
        isContainerFullscreen = false;
      } else {
        exitCurrentFullscreen();
      }
    } else if (fsEl === container) {
      isContainerFullscreen = true;
    } else if (!fsEl) {
      isContainerFullscreen = false;
    } else if (fsEl === video && isContainerFullscreen && desktopDanmaku) {
      exitingAllFullscreen = true;
      isContainerFullscreen = false;
      exitCurrentFullscreen();
    }
    syncFullscreenClass();
    controls?.resetPointerState();
    if (fsEl) {
      controls?.blurControls();
    }
    controls?.syncState();
    controls?.showControls(true);
  };
  document.addEventListener("fullscreenchange", handleFullscreenChange, { signal });
  document.addEventListener("webkitfullscreenchange", handleFullscreenChange, {
    signal,
  });

  window.addEventListener(
    "keydown",
    (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const activeEl = (document.activeElement || e.target) as HTMLElement | null;
      const tag = activeEl?.tagName?.toLowerCase();
      if (
        tag === "input" ||
        tag === "textarea" ||
        tag === "select" ||
        activeEl?.isContentEditable
      ) {
        return;
      }
      if (document.querySelector(".modal-backdrop")) {
        return;
      }
      const isFullscreenActive = Boolean(
        document.fullscreenElement || (document as any).webkitFullscreenElement
      );
      const isInteractiveControl =
        tag === "button" ||
        tag === "a" ||
        Boolean(
          activeEl?.closest(
            ".player-bottom-bar, .back-btn, .episodes-popover, .modal-backdrop, .pctrl-menu, .pctrl-skip-menu, .pctrl-progress"
          )
        );
      const inPlayerControls = Boolean(
        activeEl?.closest(".pctrl-menu, .pctrl-skip-menu, .pctrl-bar")
      );
      const onSeekVolOrMenu = Boolean(
        activeEl?.closest(".pctrl-progress, .pctrl-vol-slider, .pctrl-menu, .pctrl-skip-menu")
      );
      if (
        (!isFullscreenActive &&
          isInteractiveControl &&
          (e.code === "Space" || e.code === "ArrowLeft" || e.code === "ArrowRight")) ||
        (inPlayerControls &&
          (e.code === "Space" ||
            ((!isFullscreenActive || onSeekVolOrMenu) &&
              (e.code === "ArrowLeft" || e.code === "ArrowRight"))))
      ) {
        return;
      }

      const keyCode = e.keyCode || (e as any).which || 0;
      const guestLocked = Boolean(options.isGuestLocked?.());
      if (
        isFullscreenActive &&
        !inPlayerControls &&
        (e.code === "Enter" || e.key === "Enter" || keyCode === 13)
      ) {
        if (!guestLocked) {
          e.preventDefault();
          if (video.paused) safePlay(video);
          else video.pause();
        }
        controls?.showControls(true);
      } else if (e.code === "Space" || e.code === "MediaPlayPause" || keyCode === 10252) {
        if (guestLocked) return;
        e.preventDefault();
        if (video.paused) safePlay(video);
        else video.pause();
        controls?.showControls(true);
      } else if (e.code === "MediaPlay" || keyCode === 415) {
        if (guestLocked) return;
        e.preventDefault();
        safePlay(video);
        controls?.showControls(true);
      } else if (e.code === "MediaPause" || keyCode === 19) {
        if (guestLocked) return;
        e.preventDefault();
        video.pause();
        controls?.showControls(true);
      } else if (
        e.code === "ArrowRight" ||
        e.code === "MediaFastForward" ||
        keyCode === 417
      ) {
        if (guestLocked) return;
        e.preventDefault();
        const dur =
          Number.isFinite(video.duration) && video.duration > 0
            ? video.duration
            : Infinity;
        video.currentTime = Math.min(dur, video.currentTime + 10);
        controls?.syncState();
        controls?.showControls(true);
      } else if (
        e.code === "ArrowLeft" ||
        e.code === "MediaRewind" ||
        keyCode === 412
      ) {
        if (guestLocked) return;
        e.preventDefault();
        video.currentTime = Math.max(0, video.currentTime - 10);
        controls?.syncState();
        controls?.showControls(true);
      } else if (e.code === "KeyF") {
        e.preventDefault();
        toggleNormalFullscreen();
        controls?.syncState();
      } else if (e.code === "KeyM") {
        e.preventDefault();
        if (video.muted || video.volume === 0) {
          video.muted = false;
          if (video.volume === 0) {
            video.volume = 1;
          }
        } else {
          video.muted = true;
        }
        controls?.syncState();
        controls?.showControls(true);
      } else if (e.code === "KeyD" && options.onToggleDanmaku) {
        if (options.onToggleDanmaku() !== false) {
          e.preventDefault();
          controls?.syncState();
          controls?.showControls(true);
        }
      } else if (
        options.isWatchPartyActive?.() &&
        options.onSendReaction &&
        e.key >= "1" &&
        e.key <= "6" &&
        !document.querySelector(".modal-backdrop, .wp-popover:not([hidden])")
      ) {
        e.preventDefault();
        options.onSendReaction(Number(e.key));
      }
    },
    { signal }
  );

  void startPlayback();

  return {
    getVideoElement: () => video,
    getEffectivePlaybackTime() {
      if (
        pendingSeek > 0 &&
        (!initialSeekApplied || Math.abs((video.currentTime || 0) - pendingSeek) > 5)
      ) {
        return pendingSeek;
      }
      return video.currentTime || 0;
    },
    setAutoplayMutedGuard(active: boolean) {
      autoplayMutedGuard = active;
    },
    clearAutoplayMutedAndUnmute() {
      autoplayMutedGuard = false;
      try {
        if (video.volume === 0) {
          video.volume = savedVolumeState.volume && savedVolumeState.volume > 0 ? savedVolumeState.volume : 1;
        }
        video.muted = false;
      } catch {}
      controls?.syncState();
    },
    setGuestAutoplayBanner(mode, onClick) {
      if (destroyed) return;
      guestAutoplayBannerMode = mode;
      if (mode === "none") {
        if (guestAutoplayBannerEl) {
          guestAutoplayBannerEl.remove();
          guestAutoplayBannerEl = null;
        }
        return;
      }
      if (!guestAutoplayBannerEl) {
        guestAutoplayBannerEl = document.createElement("button");
        guestAutoplayBannerEl.type = "button";
        guestAutoplayBannerEl.className = "wp-unmute-pill";
        const inner = document.createElement("span");
        inner.className = "wp-action-btn-inner";
        guestAutoplayBannerEl.appendChild(inner);
        guestAutoplayBannerEl.addEventListener("pointerdown", (e) => e.stopPropagation(), { signal });
        guestAutoplayBannerEl.addEventListener("mousedown", (e) => e.stopPropagation(), { signal });
        guestAutoplayBannerEl.addEventListener("dblclick", (e) => e.stopPropagation(), { signal });
        container.appendChild(guestAutoplayBannerEl);
      }
      const btn = guestAutoplayBannerEl;
      const inner = btn.firstElementChild as HTMLElement | null;
      if (inner) {
        inner.textContent =
          mode === "sync-unmute" ? t("wp.clickToSyncUnmute") : t("wp.clickToUnmute");
      }
      btn.onclick = (e) => {
        e.stopPropagation();
        onClick?.();
      };
      btn.dataset.wpBannerMode = mode;
    },
    setSyncHoldBanner(active: boolean) {
      if (destroyed) return;
      if (!active) {
        if (syncHoldBannerEl) {
          syncHoldBannerEl.remove();
          syncHoldBannerEl = null;
        }
        return;
      }
      if (!syncHoldBannerEl) {
        syncHoldBannerEl = document.createElement("div");
        syncHoldBannerEl.className = "wp-sync-pill";
        syncHoldBannerEl.setAttribute("role", "status");
        const dot = document.createElement("span");
        dot.className = "wp-sync-dot";
        dot.setAttribute("aria-hidden", "true");
        const txt = document.createElement("span");
        txt.className = "wp-sync-text";
        txt.textContent = t("wp.syncing");
        syncHoldBannerEl.append(dot, txt);
        container.appendChild(syncHoldBannerEl);
      }
    },
    spawnReaction(id: number) {
      if (destroyed) return;
      const EMOJIS = ["😂", "🔥", "😮", "😢", "😡", "💩"];
      const emoji = EMOJIS[id - 1];
      if (!emoji) return;
      if (!reactLayerEl) {
        reactLayerEl = document.createElement("div");
        reactLayerEl.className = "wp-react-layer";
        reactLayerEl.setAttribute("aria-hidden", "true");
        container.appendChild(reactLayerEl);
      }
      // Cap simultaneous floating reactions to prevent DOM buildup under rapid bursts
      while (reactLayerEl.childElementCount >= 40) {
        const oldest = reactLayerEl.firstElementChild as
          | (HTMLElement & { __wpCleanup?: () => void })
          | null;
        if (oldest?.__wpCleanup) {
          oldest.__wpCleanup();
        } else {
          oldest?.remove();
        }
      }
      const el = document.createElement("span") as HTMLSpanElement & {
        __wpCleanup?: () => void;
      };
      el.className = "wp-react-float";
      el.textContent = emoji;
      const lane = reactNextLane % 6;
      reactNextLane++;
      el.style.top = `${6 + lane * 6.5}%`;
      let cleaned = false;
      let fallbackTimer: ReturnType<typeof setTimeout> | null = null;
      const cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        if (fallbackTimer !== null) {
          clearTimeout(fallbackTimer);
          fallbackTimer = null;
        }
        signal.removeEventListener("abort", cleanup);
        el.removeEventListener("animationend", cleanup);
        el.__wpCleanup = undefined;
        el.remove();
      };
      el.__wpCleanup = cleanup;
      el.addEventListener("animationend", cleanup, { once: true });
      fallbackTimer = setTimeout(cleanup, 5800);
      signal.addEventListener("abort", cleanup, { once: true });
      reactLayerEl.appendChild(el);
    },
    exitFullscreenIfActive() {
      if (getFullscreenElement()) {
        exitCurrentFullscreen();
      }
    },
    toggleUpscale,
    setUpscaleAnimation(isAnimation: boolean) {
      if (destroyed) return;
      upscaler?.setAnimation(isAnimation);
    },
    setDanmakuEnabled(enabled: boolean) {
      if (destroyed) return;
      danmakuActive = enabled;
      danmaku?.setEnabled(enabled);
      controls?.syncState();
    },
    setDanmakuComments(nextComments: DanmakuTuple[]) {
      if (destroyed) return;
      danmaku?.setComments(nextComments);
    },
    syncControls() {
      if (destroyed) return;
      controls?.syncState();
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      playbackGen++;
      clearInitialSeekInFlight();
      isUpscaleMode = false;
      resumeUpscaleAfterPip = false;
      isContainerFullscreen = false;
      container.classList.remove("is-fullscreen");
      ac.abort();
      controls?.destroy();
      controls = null;
      if (guestAutoplayBannerEl) {
        guestAutoplayBannerEl.remove();
        guestAutoplayBannerEl = null;
      }
      if (syncHoldBannerEl) {
        syncHoldBannerEl.remove();
        syncHoldBannerEl = null;
      }
      if (reactLayerEl) {
        reactLayerEl.remove();
        reactLayerEl = null;
      }
      danmaku?.destroy();
      danmaku = null;
      seekPreview?.destroy();
      seekPreview = null;
      ptsAdDetector?.destroy();
      ptsAdDetector = null;
      skipSegments?.destroy();
      skipSegments = null;
      surround?.destroy();
      surround = null;
      upscaler?.destroy();
      upscaler = null;
      container.classList.remove("is-upscaling", "is-controls-visible");
      exitActivePip();
      destroyHlsInstance();
      try {
        video.pause();
      } catch {}
      video.removeAttribute("src");
      try {
        video.load();
      } catch {}
      video.remove();
    },
  };
}
