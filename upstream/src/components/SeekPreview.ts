import type HlsType from "hls.js";
import type { Fragment } from "hls.js";
import { isDesktopPointerEnvironment } from "../utils";
import {
  buildHlsAesIv,
  canvasToPreviewUrl,
  createWebCodecsDecoderSession,
  decodePreviewFromBuffer,
  fetchAndDecodePreview,
  findTsSyncOffset,
  importAes128CbcKey,
  isWebCodecsPreviewSupported,
  isWebCryptoAesCbcSupported,
  revokePreviewBlobUrl,
} from "./SeekPreviewWebCodecs";

export interface SeekPreviewState {
  available: boolean;
  loading: boolean;
  imageUrl: string | null;
}

export interface SeekPreviewOptions {
  mainVideo: HTMLVideoElement;
  getHls: () => HlsType | null;
  isUpscaleActive?: () => boolean;
  onStateChange: (state: SeekPreviewState) => void;
}

export interface SeekPreviewController {
  isAvailable: () => boolean;
  requestPreview: (timeSec: number) => void;
  onMainFragLoaded: (frag: Fragment, payload: ArrayBuffer) => void;
  cancel: () => void;
  reset: () => void;
  destroy: () => void;
}

interface RamFragEntry {
  url: string;
  key: string;
  start: number;
  end: number;
  bytes: Uint8Array;
  truncated: boolean;
}

interface PreviewFragLoaderHooks {
  getRamEntry: (url: string) => RamFragEntry | null;
  canTruncate: (url: string) => boolean;
  markTruncated: () => void;
}

const PREVIEW_MAX_WIDTH = 448;
const PREVIEW_MAX_HEIGHT = 252;
const PREVIEW_JPEG_QUALITY = 0.72;
const MAX_CACHE_ENTRIES = 200;
const RAM_HOVER_DEBOUNCE_WEBCODECS_MS = 16;
const RAM_HOVER_DEBOUNCE_FALLBACK_MS = 40;
const NET_HOVER_DEBOUNCE_MS = 50;
const ATTEMPT_TIMEOUT_MS = 6500;
const MAX_CONSECUTIVE_INITIAL_FAILURES = 3;
const SHORT_FRAG_THRESHOLD_SEC = 3;
const SHORT_FRAG_STEP_SEC = 8;

const MAX_RAM_ENTRIES = 80;
const MAX_RAM_TOTAL_BYTES = 36 * 1024 * 1024;
const MAX_SINGLE_RAM_BYTES = 8 * 1024 * 1024;
const MAX_PREDECODE_QUEUE = 80;
const BACK_BUFFER_KEEP_SEC = 30;
const IDLE_PREDECODE_FAST_WEBCODECS_MS = 16;
const IDLE_PREDECODE_FAST_FALLBACK_MS = 120;
const IDLE_PREDECODE_UPSCALE_WEBCODECS_MS = 35;
const IDLE_PREDECODE_UPSCALE_FALLBACK_MS = 320;
const IDLE_RETRY_DELAY_MS = 500;
const TS_PACKET_SIZE = 188;
const TS_SYNC_BYTE = 0x47;
const EARLY_ABORT_MIN_BYTES = 400_000;
const MAIN_CAPTURE_TS_PREFIX_BYTES = 450_072; // 2394 * 188-byte TS packets
const MAIN_CAPTURE_WEBCODECS_TS_BYTES = 450_072; // 2394 * 188-byte TS packets
const MAIN_CAPTURE_WEBCODECS_AES_BYTES = 450_048; // 28128 * 16-byte AES blocks

function shouldPredecodeFragment(
  frag: Fragment,
  firstFrag?: Fragment | null
): boolean {
  if (
    firstFrag &&
    (frag === firstFrag ||
      (frag.url === firstFrag.url && frag.sn === firstFrag.sn))
  ) {
    return true;
  }
  if (frag.duration >= SHORT_FRAG_THRESHOLD_SEC) return true;
  const start = Number.isFinite(frag.start) ? Math.max(0, frag.start) : 0;
  const end = start + frag.duration;
  const firstSnap =
    Math.ceil(start / SHORT_FRAG_STEP_SEC) * SHORT_FRAG_STEP_SEC;
  return firstSnap < end;
}

export function isDesktopSeekPreviewSupported(): boolean {
  return (
    isDesktopPointerEnvironment() &&
    typeof HTMLCanvasElement !== "undefined" &&
    typeof URL !== "undefined" &&
    typeof URL.createObjectURL === "function" &&
    typeof Blob !== "undefined"
  );
}

function isSafeDirectUrl(rawUrl: string | undefined | null): boolean {
  const url = String(rawUrl || "").trim();
  if (!url || url.indexOf("/api/vod/proxy") !== -1) {
    return false;
  }
  const isHttpsPage =
    typeof window !== "undefined" && window.location?.protocol === "https:";
  if (isHttpsPage) {
    return /^https:\/\//i.test(url);
  }
  return /^https?:\/\//i.test(url);
}

function isFragmentEligible(frag: Fragment | null | undefined): frag is Fragment {
  if (!frag || frag.gap) return false;
  if (!Number.isFinite(frag.duration) || frag.duration <= 0) return false;
  if (frag.byteRange && frag.byteRange.length > 0) return false;
  if (frag.initSegment?.byteRange && frag.initSegment.byteRange.length > 0) {
    return false;
  }
  if (!isSafeDirectUrl(frag.url)) return false;
  if (frag.initSegment?.url && !isSafeDirectUrl(frag.initSegment.url)) {
    return false;
  }
  const key = frag.decryptdata;
  if (key && key.method && key.method !== "NONE") {
    if (key.method !== "AES-128" || !isSafeDirectUrl(key.uri)) {
      return false;
    }
  }
  return true;
}

function bytesToHex(bytes: Uint8Array): string {
  let out = "0x";
  for (let i = 0; i < bytes.length; i++) {
    const hex = bytes[i].toString(16);
    out += hex.length < 2 ? `0${hex}` : hex;
  }
  return out;
}

function buildSingleSegmentManifest(
  frag: Fragment,
  resolvedKeyUri?: string | null
): string {
  const targetDur = Math.max(1, Math.ceil(frag.duration));
  const mediaSeq = typeof frag.sn === "number" ? frag.sn : 0;
  const lines = [
    "#EXTM3U",
    "#EXT-X-VERSION:3",
    `#EXT-X-TARGETDURATION:${targetDur}`,
    `#EXT-X-MEDIA-SEQUENCE:${mediaSeq}`,
    "#EXT-X-PLAYLIST-TYPE:VOD",
  ];

  const key = frag.decryptdata;
  const keyUri = resolvedKeyUri || key?.uri;
  if (key && key.method === "AES-128" && keyUri) {
    let keyTag = `#EXT-X-KEY:METHOD=AES-128,URI="${keyUri}"`;
    if (key.iv && key.iv.length > 0) {
      keyTag += `,IV=${bytesToHex(key.iv)}`;
    }
    lines.push(keyTag);
  }

  if (frag.initSegment?.url) {
    lines.push(`#EXT-X-MAP:URI="${frag.initSegment.url}"`);
  }

  lines.push(`#EXTINF:${frag.duration.toFixed(3)},`);
  lines.push(frag.url);
  lines.push("#EXT-X-ENDLIST");
  return lines.join("\n");
}

function binarySearchFragment(
  fragments: Fragment[],
  timeSec: number
): Fragment | null {
  if (fragments.length === 0) return null;
  const first = fragments[0];
  const last = fragments[fragments.length - 1];
  const minT = Number.isFinite(first.start) ? first.start : 0;
  const maxEnd = Number.isFinite(last.end)
    ? last.end
    : last.start + (last.duration || 0);
  const clamped = Math.max(
    minT,
    Math.min(Math.max(minT, maxEnd - 0.01), timeSec)
  );

  let lo = 0;
  let hi = fragments.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const frag = fragments[mid];
    const start = frag.start;
    const end = start + Math.max(0, frag.duration);
    if (clamped < start) {
      hi = mid - 1;
    } else if (clamped >= end && mid < fragments.length - 1) {
      lo = mid + 1;
    } else {
      return frag;
    }
  }
  return fragments[Math.max(0, Math.min(fragments.length - 1, lo))];
}

function getFragmentKey(frag: Fragment): string {
  return `${frag.url}|${frag.sn}`;
}

function captureVideoFrame(
  vid: HTMLVideoElement,
  canvas: HTMLCanvasElement,
  ctx: CanvasRenderingContext2D,
  isStale?: () => boolean
): Promise<{ url: string; tainted: boolean }> {
  const vw = vid.videoWidth;
  const vh = vid.videoHeight;
  if (vw <= 0 || vh <= 0) {
    return Promise.resolve({ url: "", tainted: false });
  }
  const scale = Math.min(PREVIEW_MAX_WIDTH / vw, PREVIEW_MAX_HEIGHT / vh, 1);
  const targetW = Math.max(2, Math.round(vw * scale));
  const targetH = Math.max(2, Math.round(vh * scale));
  if (canvas.width !== targetW) canvas.width = targetW;
  if (canvas.height !== targetH) canvas.height = targetH;

  try {
    ctx.drawImage(vid, 0, 0, targetW, targetH);
    return canvasToPreviewUrl(canvas, PREVIEW_JPEG_QUALITY, isStale);
  } catch (err: any) {
    const msg = `${err?.name || ""} ${err?.message || ""}`;
    return Promise.resolve({
      url: "",
      tainted: /SecurityError|tainted|cross-origin/i.test(msg),
    });
  }
}

function buildLoaderStats(byteLength: number, t0: number, tEnd: number) {
  return {
    aborted: false,
    loaded: byteLength,
    total: byteLength,
    chunkCount: 1,
    retry: 0,
    bwEstimate: 0,
    loading: { start: t0, first: t0, end: tEnd },
    parsing: { start: 0, end: 0 },
    buffering: { start: 0, first: 0, end: 0 },
  };
}

function mergeChunks(
  chunks: Uint8Array[],
  targetLength: number
): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(targetLength));
  let offset = 0;
  for (let i = 0; i < chunks.length && offset < targetLength; i++) {
    const chunk = chunks[i];
    const remaining = targetLength - offset;
    if (chunk.byteLength <= remaining) {
      out.set(chunk, offset);
      offset += chunk.byteLength;
    } else {
      out.set(chunk.subarray(0, remaining), offset);
      offset += remaining;
    }
  }
  return out;
}

function checkTsSyncPrefix(chunks: Uint8Array[]): boolean {
  let needed = TS_PACKET_SIZE + 1;
  let b0 = -1;
  let b188 = -1;
  let offset = 0;
  for (let i = 0; i < chunks.length && offset < needed; i++) {
    const c = chunks[i];
    if (offset === 0 && c.byteLength > 0) {
      b0 = c[0];
    }
    if (offset <= TS_PACKET_SIZE && offset + c.byteLength > TS_PACKET_SIZE) {
      b188 = c[TS_PACKET_SIZE - offset];
      break;
    }
    offset += c.byteLength;
  }
  return b0 === TS_SYNC_BYTE && b188 === TS_SYNC_BYTE;
}

/**
 * ES5-safe fLoader wrapper (no `class extends`) serving buffered RAM payloads
 * immediately and streaming-aborting unencrypted plain .ts fetches around ~400 KB.
 */
function createPreviewFragLoader(
  HlsCtor: typeof HlsType,
  hooks: PreviewFragLoaderHooks
): any {
  const BaseLoader =
    (HlsCtor as any)?.DefaultConfig?.fLoader ||
    (HlsCtor as any)?.DefaultConfig?.loader;
  if (typeof BaseLoader !== "function") {
    return undefined;
  }

  function PreviewFragLoader(this: any, config: any) {
    this._inner = new BaseLoader(config);
    this._aborted = false;
    this._destroyed = false;
    this._earlyTruncated = false;
    this._fetchCtrl = null;
    this._localContext = null;
    this._localStats = null;
  }

  Object.defineProperty(PreviewFragLoader.prototype, "context", {
    get: function (this: any) {
      return this._localContext || (this._inner ? this._inner.context : null);
    },
    set: function (this: any, val: any) {
      this._localContext = val;
      if (this._inner) {
        this._inner.context = val;
      }
    },
  });

  Object.defineProperty(PreviewFragLoader.prototype, "stats", {
    get: function (this: any) {
      return this._localStats || (this._inner ? this._inner.stats : null);
    },
    set: function (this: any, val: any) {
      this._localStats = val;
      if (this._inner) {
        this._inner.stats = val;
      }
    },
  });

  PreviewFragLoader.prototype.load = function (
    this: any,
    context: any,
    config: any,
    callbacks: any
  ) {
    this._aborted = false;
    this._earlyTruncated = false;
    this._fetchCtrl = null;

    const url = context && context.url ? String(context.url) : "";
    const ramEntry = url ? hooks.getRamEntry(url) : null;
    if (ramEntry && callbacks && typeof callbacks.onSuccess === "function") {
      const ramBytes = ramEntry.bytes;
      const t0 =
        typeof performance !== "undefined" ? performance.now() : Date.now();
      const stats = buildLoaderStats(ramBytes.byteLength, t0, t0);
      this._localContext = context;
      this._localStats = stats;
      if (ramEntry.truncated) {
        hooks.markTruncated();
      }

      const copy = new Uint8Array(new ArrayBuffer(ramBytes.byteLength));
      copy.set(ramBytes);

      Promise.resolve().then(() => {
        if (this._aborted) {
          callbacks.onAbort?.(stats, context, null);
          return;
        }
        callbacks.onSuccess(
          { url, data: copy.buffer },
          stats,
          context,
          null
        );
      });
      return;
    }

    const canStreamAbort =
      Boolean(url) &&
      hooks.canTruncate(url) &&
      context &&
      !context.rangeStart &&
      !context.rangeEnd &&
      typeof fetch === "function" &&
      typeof AbortController === "function" &&
      callbacks &&
      typeof callbacks.onSuccess === "function";

    if (canStreamAbort) {
      const ctrl = new AbortController();
      this._fetchCtrl = ctrl;
      const t0 =
        typeof performance !== "undefined" ? performance.now() : Date.now();
      const stats = buildLoaderStats(0, t0, t0);
      this._localContext = context;
      this._localStats = stats;

      const runStream = async () => {
        let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
        try {
          const res = await fetch(url, { signal: ctrl.signal });
          if (this._aborted) {
            callbacks.onAbort?.(stats, context, res);
            return;
          }
          if (!res.ok) {
            callbacks.onError?.(
              { code: res.status, text: res.statusText || "HTTP error" },
              context,
              res,
              stats
            );
            return;
          }

          if (!res.body || typeof res.body.getReader !== "function") {
            const fullBuf = await res.arrayBuffer();
            if (this._aborted) {
              callbacks.onAbort?.(stats, context, res);
              return;
            }
            const tEnd =
              typeof performance !== "undefined"
                ? performance.now()
                : Date.now();
            stats.loaded = fullBuf.byteLength;
            stats.total = fullBuf.byteLength;
            stats.loading.end = tEnd;
            callbacks.onSuccess(
              { url: res.url || url, data: fullBuf },
              stats,
              context,
              res
            );
            return;
          }

          reader = res.body.getReader();
          const chunks: Uint8Array[] = [];
          let totalLen = 0;
          let tsChecked = false;
          let isRawTs = false;

          while (true) {
            const step = await reader.read();
            if (this._aborted) {
              reader.cancel().catch(() => {});
              callbacks.onAbort?.(stats, context, res);
              return;
            }
            if (step.value && step.value.byteLength > 0) {
              chunks.push(step.value);
              totalLen += step.value.byteLength;

              if (!tsChecked && totalLen >= TS_PACKET_SIZE + 1) {
                tsChecked = true;
                isRawTs = checkTsSyncPrefix(chunks);
              }
              if (tsChecked && isRawTs && totalLen >= EARLY_ABORT_MIN_BYTES) {
                const alignedLen =
                  Math.floor(totalLen / TS_PACKET_SIZE) * TS_PACKET_SIZE;
                if (alignedLen >= TS_PACKET_SIZE) {
                  this._earlyTruncated = true;
                  reader.cancel().catch(() => {});
                  try {
                    ctrl.abort();
                  } catch {}
                  const out = mergeChunks(chunks, alignedLen);
                  const tEnd =
                    typeof performance !== "undefined"
                      ? performance.now()
                      : Date.now();
                  stats.loaded = out.byteLength;
                  stats.total = out.byteLength;
                  stats.loading.end = tEnd;
                  hooks.markTruncated();
                  callbacks.onSuccess(
                    { url: res.url || url, data: out.buffer },
                    stats,
                    context,
                    res
                  );
                  return;
                }
              }
            }
            if (step.done) break;
          }

          const full = mergeChunks(chunks, totalLen);
          const tEnd =
            typeof performance !== "undefined" ? performance.now() : Date.now();
          stats.loaded = full.byteLength;
          stats.total = full.byteLength;
          stats.loading.end = tEnd;
          callbacks.onSuccess(
            { url: res.url || url, data: full.buffer },
            stats,
            context,
            res
          );
        } catch (err: any) {
          if (this._earlyTruncated || this._destroyed) return;
          if (this._aborted || err?.name === "AbortError") {
            callbacks.onAbort?.(stats, context, null);
            return;
          }
          callbacks.onError?.(
            { code: 0, text: err?.message || "Preview fetch failed" },
            context,
            null,
            stats
          );
        } finally {
          if (this._fetchCtrl === ctrl) {
            this._fetchCtrl = null;
          }
        }
      };

      void runStream();
      return;
    }

    this._localContext = null;
    this._localStats = null;
    return this._inner.load(context, config, callbacks);
  };

  PreviewFragLoader.prototype.abort = function (this: any) {
    if (this._aborted) return;
    this._aborted = true;
    if (this._localStats) {
      this._localStats.aborted = true;
    }
    if (this._fetchCtrl) {
      try {
        this._fetchCtrl.abort();
      } catch {}
      this._fetchCtrl = null;
    }
    if (
      !this._destroyed &&
      this._inner &&
      typeof this._inner.abort === "function"
    ) {
      this._inner.abort();
    }
  };

  PreviewFragLoader.prototype.destroy = function (this: any) {
    if (this._destroyed) return;
    this._destroyed = true;
    this._aborted = true;
    if (this._localStats) {
      this._localStats.aborted = true;
    }
    if (this._fetchCtrl) {
      try {
        this._fetchCtrl.abort();
      } catch {}
      this._fetchCtrl = null;
    }
    this._localContext = null;
    this._localStats = null;
    const inner = this._inner;
    this._inner = null;
    if (inner && typeof inner.destroy === "function") {
      inner.destroy();
    }
  };

  PreviewFragLoader.prototype.getCacheAge = function (this: any) {
    if (
      !this._localContext &&
      this._inner &&
      typeof this._inner.getCacheAge === "function"
    ) {
      return this._inner.getCacheAge();
    }
    return null;
  };

  PreviewFragLoader.prototype.getResponseHeader = function (
    this: any,
    name: string
  ) {
    if (
      !this._localContext &&
      this._inner &&
      typeof this._inner.getResponseHeader === "function"
    ) {
      return this._inner.getResponseHeader(name);
    }
    return null;
  };

  return PreviewFragLoader;
}

export function createSeekPreview(
  options: SeekPreviewOptions
): SeekPreviewController {
  const { mainVideo, getHls, onStateChange } = options;

  let destroyed = false;
  let tripped = false;
  let harvestDisabled = false;
  let harvestInFlight = false;
  let harvestSeq = 0;
  let successCount = 0;
  let consecutiveFailures = 0;
  let lastImageUrl: string | null = null;
  let deferredRevokeUrl: string | null = null;
  let lastEmittedKey = "";

  const webCodecsEnabled = isWebCodecsPreviewSupported();
  const webCryptoAesEnabled = webCodecsEnabled && isWebCryptoAesCbcSupported();
  const decoderSession = webCodecsEnabled ? createWebCodecsDecoderSession() : null;
  let streamWebCodecsUnsupported = false;

  let checkedFragmentsRef: Fragment[] | null = null;
  let checkedFragmentsEligible = false;

  let previewVideo: HTMLVideoElement | null = null;
  let previewHls: HlsType | null = null;
  let captureCanvas: HTMLCanvasElement | null = null;
  let captureCtx: CanvasRenderingContext2D | null = null;

  let harvestCanvas: HTMLCanvasElement | null = null;
  let harvestCtx: CanvasRenderingContext2D | null = null;
  let probeCanvas: HTMLCanvasElement | null = null;
  let probeCtx: CanvasRenderingContext2D | null = null;

  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let attemptTimer: ReturnType<typeof setTimeout> | null = null;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let idleCallbackId: number | null = null;
  let activeAttemptAbort: (() => void) | null = null;
  let webCodecsAbortCtrl: AbortController | null = null;
  let activeBlobUrl: string | null = null;
  let pendingKey = "";
  let inFlightKey = "";
  let inFlightIdleItem: { frag: Fragment; key: string; url: string } | null = null;
  let isHovering = false;
  let isIdleDecoding = false;
  let requestSeq = 0;

  let attemptTruncatableUrl = "";
  let attemptForceFull = false;
  let attemptUsedTruncated = false;

  const getIdlePredecodeDelayMs = (): number => {
    if (options.isUpscaleActive?.()) {
      return webCodecsEnabled
        ? IDLE_PREDECODE_UPSCALE_WEBCODECS_MS
        : IDLE_PREDECODE_UPSCALE_FALLBACK_MS;
    }
    return webCodecsEnabled
      ? IDLE_PREDECODE_FAST_WEBCODECS_MS
      : IDLE_PREDECODE_FAST_FALLBACK_MS;
  };

  const getRamHoverDebounceMs = (): number =>
    webCodecsEnabled
      ? RAM_HOVER_DEBOUNCE_WEBCODECS_MS
      : RAM_HOVER_DEBOUNCE_FALLBACK_MS;

  const cache = new Map<string, string>();
  const ramCache = new Map<string, RamFragEntry>();
  const predecodeQueue: { frag: Fragment; key: string; url: string }[] = [];
  let ramTotalBytes = 0;
  const keyBlobMap = new Map<string, string>();
  const aesKeyCache = new Map<string, CryptoKey>();
  const aesKeyRawMap = new Map<string, Uint8Array>();

  const emitState = (state: SeekPreviewState) => {
    if (destroyed) return;
    const key = `${state.available ? 1 : 0}|${state.loading ? 1 : 0}|${
      state.imageUrl || ""
    }`;
    if (key === lastEmittedKey) return;
    lastEmittedKey = key;
    onStateChange(state);
  };

  const revokeActiveBlob = () => {
    if (activeBlobUrl) {
      try {
        URL.revokeObjectURL(activeBlobUrl);
      } catch {}
      activeBlobUrl = null;
    }
  };

  const clearKeyBlobs = () => {
    keyBlobMap.forEach((blobUrl) => {
      try {
        URL.revokeObjectURL(blobUrl);
      } catch {}
    });
    keyBlobMap.clear();
    aesKeyCache.clear();
    aesKeyRawMap.clear();
  };

  const setLastImageUrl = (nextUrl: string | null) => {
    lastImageUrl = nextUrl;
    if (deferredRevokeUrl && deferredRevokeUrl !== nextUrl) {
      revokePreviewBlobUrl(deferredRevokeUrl);
      deferredRevokeUrl = null;
    }
  };

  const safeRevokeThumbnail = (url: string | null | undefined) => {
    if (!url || url.indexOf("blob:") !== 0) return;
    if (url === lastImageUrl) {
      deferredRevokeUrl = url;
      return;
    }
    revokePreviewBlobUrl(url);
  };

  const clearThumbnailCache = () => {
    cache.forEach((imgUrl) => {
      revokePreviewBlobUrl(imgUrl);
    });
    cache.clear();
    if (deferredRevokeUrl) {
      revokePreviewBlobUrl(deferredRevokeUrl);
      deferredRevokeUrl = null;
    }
    if (lastImageUrl) {
      revokePreviewBlobUrl(lastImageUrl);
      lastImageUrl = null;
    }
  };

  const cacheKeyBytes = (
    uri: string | undefined | null,
    keyBytes: Uint8Array | null | undefined
  ): string | null => {
    const cleanUri = String(uri || "").trim();
    if (!cleanUri || !keyBytes || keyBytes.byteLength !== 16) {
      return keyBlobMap.get(cleanUri) || null;
    }
    if (!aesKeyRawMap.has(cleanUri)) {
      const rawCopy = new Uint8Array(new ArrayBuffer(16));
      rawCopy.set(keyBytes);
      aesKeyRawMap.set(cleanUri, rawCopy);
    }
    const existing = keyBlobMap.get(cleanUri);
    if (existing) return existing;
    try {
      const copy = new Uint8Array(new ArrayBuffer(16));
      copy.set(keyBytes);
      const blobUrl = URL.createObjectURL(
        new Blob([copy], { type: "application/octet-stream" })
      );
      keyBlobMap.set(cleanUri, blobUrl);
      return blobUrl;
    } catch {
      return null;
    }
  };

  const resolveAesCryptoKey = async (
    frag: Fragment,
    signal: AbortSignal
  ): Promise<CryptoKey | null> => {
    const decrypt = frag.decryptdata;
    if (!decrypt || decrypt.method !== "AES-128" || !decrypt.uri) {
      return null;
    }
    if (!webCryptoAesEnabled) return null;
    const cleanUri = String(decrypt.uri).trim();
    if (!cleanUri) return null;

    const cachedKey = aesKeyCache.get(cleanUri);
    if (cachedKey) return cachedKey;

    let rawBytes: Uint8Array | null = aesKeyRawMap.get(cleanUri) || null;
    if (!rawBytes && decrypt.key && decrypt.key.byteLength === 16) {
      cacheKeyBytes(cleanUri, decrypt.key);
      rawBytes = aesKeyRawMap.get(cleanUri) || null;
    }
    if (!rawBytes) {
      const frags = getActiveFragments();
      if (frags) {
        for (let i = 0; i < frags.length; i++) {
          const d = frags[i]?.decryptdata;
          if (d && d.uri === cleanUri && d.key && d.key.byteLength === 16) {
            cacheKeyBytes(cleanUri, d.key);
            rawBytes = aesKeyRawMap.get(cleanUri) || null;
            break;
          }
        }
      }
    }
    if (!rawBytes) {
      if (!isSafeDirectUrl(cleanUri)) return null;
      try {
        const res = await fetch(cleanUri, { signal });
        if (!res.ok) return null;
        const buf = await res.arrayBuffer();
        if (signal.aborted || buf.byteLength !== 16) return null;
        const fetched = new Uint8Array(buf);
        cacheKeyBytes(cleanUri, fetched);
        rawBytes = aesKeyRawMap.get(cleanUri) || null;
      } catch {
        return null;
      }
    }
    if (!rawBytes || signal.aborted) return null;
    try {
      const imported = await importAes128CbcKey(rawBytes);
      if (!signal.aborted) {
        aesKeyCache.set(cleanUri, imported);
      }
      return imported;
    } catch {
      return null;
    }
  };

  const removeRamEntry = (url: string) => {
    const entry = ramCache.get(url);
    if (!entry) return;
    ramCache.delete(url);
    ramTotalBytes = Math.max(0, ramTotalBytes - entry.bytes.byteLength);
  };

  const trimRamCache = () => {
    const curTime = Number.isFinite(mainVideo.currentTime)
      ? mainVideo.currentTime
      : 0;
    ramCache.forEach((entry, url) => {
      if (
        cache.has(entry.key) ||
        (curTime > 0 && entry.end < curTime - BACK_BUFFER_KEEP_SEC)
      ) {
        removeRamEntry(url);
      }
    });
    while (
      (ramCache.size > MAX_RAM_ENTRIES || ramTotalBytes > MAX_RAM_TOTAL_BYTES) &&
      ramCache.size > 0
    ) {
      let victimUrl: string | undefined;
      let victimBehind = false;
      let victimDist = -1;
      ramCache.forEach((entry, url) => {
        const isBehind = curTime > 0 && entry.end < curTime;
        const dist = Math.abs(entry.start - curTime);
        if (
          victimUrl === undefined ||
          (isBehind && !victimBehind) ||
          (isBehind === victimBehind && dist > victimDist)
        ) {
          victimUrl = url;
          victimBehind = isBehind;
          victimDist = dist;
        }
      });
      if (victimUrl === undefined) break;
      removeRamEntry(victimUrl);
    }
  };

  const clearRamCache = () => {
    ramCache.clear();
    ramTotalBytes = 0;
  };

  const setCacheEntry = (key: string, imageUrl: string) => {
    if (cache.has(key)) {
      const prev = cache.get(key);
      cache.delete(key);
      if (prev && prev !== imageUrl) {
        safeRevokeThumbnail(prev);
      }
    } else if (cache.size >= MAX_CACHE_ENTRIES) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey !== undefined) {
        const oldestVal = cache.get(oldestKey);
        cache.delete(oldestKey);
        if (oldestVal && oldestVal !== imageUrl) {
          safeRevokeThumbnail(oldestVal);
        }
      }
    }
    cache.set(key, imageUrl);
    // Free any buffered TS payload matching this cached thumbnail immediately.
    ramCache.forEach((entry, url) => {
      if (entry.key === key) {
        removeRamEntry(url);
      }
    });
  };

  const clearTimers = () => {
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    if (attemptTimer !== null) {
      clearTimeout(attemptTimer);
      attemptTimer = null;
    }
  };

  const clearIdleSchedule = () => {
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    if (
      idleCallbackId !== null &&
      typeof window !== "undefined" &&
      typeof (window as any).cancelIdleCallback === "function"
    ) {
      try {
        (window as any).cancelIdleCallback(idleCallbackId);
      } catch {}
    }
    idleCallbackId = null;
  };

  const prunePredecodeQueue = () => {
    const curTime = Number.isFinite(mainVideo.currentTime)
      ? mainVideo.currentTime
      : 0;
    for (let i = predecodeQueue.length - 1; i >= 0; i--) {
      const q = predecodeQueue[i];
      const qStart = Number.isFinite(q.frag.start) ? q.frag.start : 0;
      if (
        cache.has(q.key) ||
        !ramCache.has(q.url) ||
        (curTime > 0 && qStart + q.frag.duration < curTime - BACK_BUFFER_KEEP_SEC)
      ) {
        predecodeQueue.splice(i, 1);
      }
    }
    if (predecodeQueue.length > 1) {
      predecodeQueue.sort((a, b) => {
        const aStart = Number.isFinite(a.frag.start) ? a.frag.start : 0;
        const bStart = Number.isFinite(b.frag.start) ? b.frag.start : 0;
        return Math.abs(aStart - curTime) - Math.abs(bStart - curTime);
      });
    }
    if (predecodeQueue.length > MAX_PREDECODE_QUEUE) {
      predecodeQueue.length = MAX_PREDECODE_QUEUE;
    }
  };

  const requeueInFlightIdleItem = () => {
    const item = inFlightIdleItem;
    inFlightIdleItem = null;
    if (!item || destroyed || tripped || cache.has(item.key) || !ramCache.has(item.url)) {
      return;
    }
    if (!predecodeQueue.some((entry) => entry.key === item.key)) {
      predecodeQueue.push(item);
      prunePredecodeQueue();
    }
  };

  const handleHoverFailure = () => {
    consecutiveFailures += 1;
    if (
      successCount === 0 &&
      consecutiveFailures >= MAX_CONSECUTIVE_INITIAL_FAILURES
    ) {
      tripped = true;
      teardownDecoder();
      emitState({ available: false, loading: false, imageUrl: null });
      return;
    }
    emitState({
      available: isAvailable(),
      loading: false,
      imageUrl: lastImageUrl,
    });
  };

  const runNextIdle = () => {
    if (
      destroyed ||
      tripped ||
      isHovering ||
      inFlightKey ||
      pendingKey ||
      !isAvailable()
    ) {
      return;
    }
    if (mainVideo.readyState < 3) {
      scheduleIdlePredecode(IDLE_RETRY_DELAY_MS);
      return;
    }
    prunePredecodeQueue();
    const next = predecodeQueue.shift();
    if (!next) return;
    if (cache.has(next.key) || !ramCache.has(next.url)) {
      scheduleIdlePredecode(getIdlePredecodeDelayMs());
      return;
    }
    loadFragment(next.frag, next.key, false, true);
  };

  const scheduleIdlePredecode = (delayMs = getIdlePredecodeDelayMs()) => {
    if (
      destroyed ||
      tripped ||
      isHovering ||
      inFlightKey ||
      pendingKey ||
      idleTimer !== null ||
      idleCallbackId !== null
    ) {
      return;
    }
    prunePredecodeQueue();
    if (predecodeQueue.length === 0) return;

    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (destroyed || tripped || isHovering || inFlightKey || pendingKey) {
        return;
      }
      if (
        typeof window !== "undefined" &&
        typeof (window as any).requestIdleCallback === "function"
      ) {
        idleCallbackId = (window as any).requestIdleCallback(
          () => {
            idleCallbackId = null;
            runNextIdle();
          },
          { timeout: 600 }
        );
      } else {
        runNextIdle();
      }
    }, delayMs);
  };

  const getActiveFragments = (): Fragment[] | null => {
    const hls = getHls();
    const levels = hls?.levels;
    if (!hls || !Array.isArray(levels) || levels.length === 0) {
      return null;
    }
    const preferredIdx =
      hls.currentLevel >= 0 ? hls.currentLevel : hls.loadLevel;
    const preferred =
      preferredIdx >= 0 ? levels[preferredIdx]?.details?.fragments : null;
    if (Array.isArray(preferred) && preferred.length > 0) {
      return preferred;
    }
    for (let i = 0; i < levels.length; i++) {
      const frags = levels[i]?.details?.fragments;
      if (Array.isArray(frags) && frags.length > 0) {
        return frags;
      }
    }
    return null;
  };

  const isAvailable = (): boolean => {
    if (destroyed || tripped || !window.Hls) return false;
    const HlsCtor = window.Hls;
    if (
      !HlsCtor ||
      typeof HlsCtor.isSupported !== "function" ||
      !HlsCtor.isSupported()
    ) {
      return false;
    }
    const frags = getActiveFragments();
    if (!frags || frags.length === 0) return false;
    if (frags !== checkedFragmentsRef) {
      checkedFragmentsRef = frags;
      const midIdx = frags.length >> 1;
      const sampleEnd = frags[frags.length - 1];
      checkedFragmentsEligible =
        isFragmentEligible(frags[0]) &&
        isFragmentEligible(frags[midIdx]) &&
        isFragmentEligible(sampleEnd);
    }
    return checkedFragmentsEligible;
  };

  const findFragmentAtTime = (timeSec: number): Fragment | null => {
    const frags = getActiveFragments();
    if (!frags || frags.length === 0) return null;
    let frag = binarySearchFragment(frags, timeSec);
    if (!frag) return null;
    if (frag.duration < SHORT_FRAG_THRESHOLD_SEC) {
      const snapped =
        Math.floor(Math.max(0, timeSec) / SHORT_FRAG_STEP_SEC) *
        SHORT_FRAG_STEP_SEC;
      frag = binarySearchFragment(frags, snapped) || frag;
    }
    return isFragmentEligible(frag) ? frag : null;
  };

  const resolveKeyBlobUri = (frag: Fragment): string | null => {
    const key = frag.decryptdata;
    if (!key || key.method !== "AES-128" || !key.uri) return null;
    const cached = keyBlobMap.get(key.uri);
    if (cached) return cached;
    if (key.key && key.key.byteLength === 16) {
      return cacheKeyBytes(key.uri, key.key);
    }
    const frags = getActiveFragments();
    if (frags) {
      for (let i = 0; i < frags.length; i++) {
        const d = frags[i]?.decryptdata;
        if (d && d.uri === key.uri && d.key && d.key.byteLength === 16) {
          return cacheKeyBytes(key.uri, d.key);
        }
      }
    }
    return null;
  };

  const isFrameNonBlack = (vid: HTMLVideoElement): boolean => {
    try {
      if (!probeCanvas || !probeCtx) {
        probeCanvas = document.createElement("canvas");
        probeCanvas.width = 4;
        probeCanvas.height = 4;
        probeCtx = probeCanvas.getContext("2d", { willReadFrequently: true });
      }
      if (!probeCtx) return false;
      probeCtx.drawImage(vid, 0, 0, 4, 4);
      const data = probeCtx.getImageData(0, 0, 4, 4).data;
      for (let i = 0; i < data.length; i += 4) {
        if (data[i] > 12 || data[i + 1] > 12 || data[i + 2] > 12) {
          return true;
        }
      }
    } catch {}
    return false;
  };

  const onMainTimeUpdate = () => {
    if (destroyed || tripped || !isAvailable()) return;
    const frags = getActiveFragments();
    if (!frags || frags.length === 0) return;
    const frag = binarySearchFragment(frags, mainVideo.currentTime || 0);
    if (!frag) return;
    const key = getFragmentKey(frag);

    if (
      !harvestDisabled &&
      !harvestInFlight &&
      !mainVideo.paused &&
      mainVideo.readyState >= 2 &&
      mainVideo.videoWidth > 0 &&
      mainVideo.videoHeight > 0 &&
      shouldPredecodeFragment(frag, frags[0]) &&
      !cache.has(key)
    ) {
      if (!harvestCanvas || !harvestCtx) {
        harvestCanvas = document.createElement("canvas");
        harvestCtx = harvestCanvas.getContext("2d", { alpha: false });
      }
      if (harvestCanvas && harvestCtx) {
        harvestInFlight = true;
        const seqAtHarvest = requestSeq;
        const myHarvestSeq = ++harvestSeq;
        const curFragRef = checkedFragmentsRef;
        void captureVideoFrame(
          mainVideo,
          harvestCanvas,
          harvestCtx,
          () => destroyed || curFragRef !== checkedFragmentsRef || myHarvestSeq !== harvestSeq
        ).then((res) => {
          if (myHarvestSeq === harvestSeq) {
            harvestInFlight = false;
          }
          if (destroyed || curFragRef !== checkedFragmentsRef || myHarvestSeq !== harvestSeq) {
            revokePreviewBlobUrl(res.url);
            return;
          }
          if (res.tainted) {
            harvestDisabled = true;
          } else if (res.url) {
            if (cache.has(key)) {
              revokePreviewBlobUrl(res.url);
            } else {
              setCacheEntry(key, res.url);
              if (!lastImageUrl && seqAtHarvest === requestSeq) {
                setLastImageUrl(res.url);
              }
            }
          }
        });
      }
    }

    trimRamCache();
  };

  mainVideo.addEventListener("timeupdate", onMainTimeUpdate);

  const teardownDecoder = () => {
    clearIdleSchedule();
    activeAttemptAbort?.();
    activeAttemptAbort = null;
    decoderSession?.close();
    inFlightKey = "";
    pendingKey = "";
    inFlightIdleItem = null;
    isIdleDecoding = false;
    attemptTruncatableUrl = "";
    attemptForceFull = false;
    attemptUsedTruncated = false;
    clearTimers();
    revokeActiveBlob();

    if (previewHls) {
      try {
        previewHls.stopLoad();
      } catch {}
      try {
        previewHls.detachMedia();
      } catch {}
      try {
        previewHls.destroy();
      } catch {}
      previewHls = null;
    }

    if (previewVideo) {
      try {
        previewVideo.removeAttribute("src");
        previewVideo.load();
      } catch {}
      previewVideo.remove();
      previewVideo = null;
    }

    captureCtx = null;
    captureCanvas = null;
  };

  const abortInFlight = () => {
    requestSeq += 1;
    clearTimers();
    if (webCodecsAbortCtrl) {
      try {
        webCodecsAbortCtrl.abort();
      } catch {}
      webCodecsAbortCtrl = null;
    }
    activeAttemptAbort?.();
    activeAttemptAbort = null;
    inFlightKey = "";
    pendingKey = "";
    inFlightIdleItem = null;
    isIdleDecoding = false;
    attemptTruncatableUrl = "";
    attemptForceFull = false;
    attemptUsedTruncated = false;
    if (previewHls) {
      try {
        previewHls.stopLoad();
      } catch {}
      try {
        previewHls.detachMedia();
      } catch {}
    }
    revokeActiveBlob();
  };

  const ensureCaptureCanvas = (): boolean => {
    if (captureCanvas && captureCtx) return true;
    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d", { alpha: false });
    if (!ctx) return false;
    captureCanvas = canvas;
    captureCtx = ctx;
    return true;
  };

  const ensureDecoder = (): boolean => {
    if (destroyed || tripped) return false;
    if (previewHls && previewVideo && captureCanvas && captureCtx) {
      return true;
    }
    if (!ensureCaptureCanvas()) return false;
    const HlsCtor = window.Hls;
    if (!HlsCtor || !HlsCtor.isSupported()) return false;

    const vid = document.createElement("video");
    vid.muted = true;
    vid.defaultMuted = true;
    vid.autoplay = false;
    vid.controls = false;
    vid.playsInline = true;
    vid.preload = "auto";
    vid.setAttribute("playsinline", "");
    vid.setAttribute("webkit-playsinline", "");
    vid.setAttribute("aria-hidden", "true");
    vid.tabIndex = -1;
    // Keep inside the viewport with minimal footprint so Chromium does not throttle frame decoding.
    vid.style.position = "fixed";
    vid.style.bottom = "0";
    vid.style.left = "0";
    vid.style.width = "2px";
    vid.style.height = "2px";
    vid.style.opacity = "0.001";
    vid.style.pointerEvents = "none";
    vid.style.zIndex = "-1";
    document.body.appendChild(vid);

    const fLoader = createPreviewFragLoader(HlsCtor, {
      getRamEntry: (url) => (attemptForceFull ? null : ramCache.get(url) || null),
      canTruncate: (url) =>
        Boolean(attemptTruncatableUrl) && url === attemptTruncatableUrl,
      markTruncated: () => {
        attemptUsedTruncated = true;
      },
    });

    const noRetry = {
      maxNumRetry: 0,
      retryDelayMs: 0,
      maxRetryDelayMs: 0,
    };
    const instance = new HlsCtor({
      enableWorker: false,
      lowLatencyMode: false,
      maxBufferLength: 2,
      maxMaxBufferLength: 4,
      backBufferLength: 0,
      startFragPrefetch: false,
      testBandwidth: false,
      ...(fLoader ? { fLoader } : {}),
      manifestLoadPolicy: {
        default: {
          maxTimeToFirstByteMs: 3500,
          maxLoadTimeMs: 4500,
          timeoutRetry: noRetry,
          errorRetry: noRetry,
        },
      },
      fragLoadPolicy: {
        default: {
          maxTimeToFirstByteMs: 4000,
          maxLoadTimeMs: 5500,
          timeoutRetry: noRetry,
          errorRetry: noRetry,
        },
      },
      keyLoadPolicy: {
        default: {
          maxTimeToFirstByteMs: 3500,
          maxLoadTimeMs: 4500,
          timeoutRetry: noRetry,
          errorRetry: noRetry,
        },
      },
    });

    instance.on(HlsCtor.Events.KEY_LOADED, (_event, data) => {
      const decrypt = data?.frag?.decryptdata;
      if (decrypt?.uri && decrypt?.key) {
        cacheKeyBytes(decrypt.uri, decrypt.key);
      }
    });

    previewVideo = vid;
    previewHls = instance;
    return true;
  };

  const canUseWebCodecsForFrag = (frag: Fragment): boolean => {
    if (!webCodecsEnabled || streamWebCodecsUnsupported) return false;
    if (frag.initSegment?.url) return false;
    if (/\.(?:m4s|mp4)(?:$|[?#])/i.test(frag.url)) return false;
    const method = frag.decryptdata?.method;
    if (method && method !== "NONE") {
      return method === "AES-128" && webCryptoAesEnabled;
    }
    return true;
  };

  const canAttemptTruncate = (frag: Fragment, forceFull: boolean): boolean => {
    if (forceFull || ramCache.has(frag.url)) return false;
    if (frag.initSegment?.url) return false;
    if (frag.decryptdata?.method && frag.decryptdata.method !== "NONE") {
      return false;
    }
    return !/\.(?:m4s|mp4)(?:$|[?#])/i.test(frag.url);
  };

  const loadFragmentWithHls = (
    frag: Fragment,
    key: string,
    forceFull = false,
    isIdle = false
  ) => {
    if (destroyed || tripped || !isAvailable()) return;
    if ((forceFull || !ramCache.has(frag.url)) && mainVideo.readyState < 3) {
      if (isIdle) {
        scheduleIdlePredecode(IDLE_RETRY_DELAY_MS);
      } else {
        emitState({
          available: true,
          loading: false,
          imageUrl: lastImageUrl,
        });
      }
      return;
    }
    if (
      !ensureDecoder() ||
      !previewHls ||
      !previewVideo ||
      !captureCanvas ||
      !captureCtx
    ) {
      return;
    }

    abortInFlight();
    const seq = ++requestSeq;
    inFlightKey = key;
    pendingKey = key;
    isIdleDecoding = isIdle;
    inFlightIdleItem = isIdle ? { frag, key, url: frag.url } : null;
    attemptForceFull = forceFull;
    attemptTruncatableUrl = canAttemptTruncate(frag, forceFull) ? frag.url : "";
    attemptUsedTruncated = false;

    const HlsCtor = window.Hls!;
    const vid = previewVideo;
    const hlsInstance = previewHls;
    const canvas = captureCanvas;
    const ctx = captureCtx;

    let finished = false;
    let seekTimer: ReturnType<typeof setTimeout> | null = null;
    let frameTimer: ReturnType<typeof setTimeout> | null = null;
    let rvfcHandle: number | null = null;
    let rafHandle: number | null = null;

    const clearFrameWaits = () => {
      if (seekTimer !== null) {
        clearTimeout(seekTimer);
        seekTimer = null;
      }
      if (frameTimer !== null) {
        clearTimeout(frameTimer);
        frameTimer = null;
      }
      if (
        rvfcHandle !== null &&
        typeof (vid as any).cancelVideoFrameCallback === "function"
      ) {
        try {
          (vid as any).cancelVideoFrameCallback(rvfcHandle);
        } catch {}
        rvfcHandle = null;
      }
      if (rafHandle !== null) {
        cancelAnimationFrame(rafHandle);
        rafHandle = null;
      }
    };

    const cleanupAttempt = () => {
      if (finished) return;
      finished = true;
      clearFrameWaits();
      if (attemptTimer !== null) {
        clearTimeout(attemptTimer);
        attemptTimer = null;
      }
      vid.removeEventListener("loadeddata", onLoadedData);
      vid.removeEventListener("seeked", onSeeked);
      vid.removeEventListener("error", onMediaError);
      hlsInstance.off(HlsCtor.Events.ERROR, onHlsError);
      if (activeAttemptAbort === cleanupAttempt) {
        activeAttemptAbort = null;
      }
    };

    const failAttempt = () => {
      if (destroyed || seq !== requestSeq) return;
      const wasIdle = isIdleDecoding;
      const shouldRetryFull = attemptUsedTruncated && !forceFull;
      abortInFlight();
      if (wasIdle) {
        removeRamEntry(frag.url);
        scheduleIdlePredecode(IDLE_RETRY_DELAY_MS);
        return;
      }
      if (shouldRetryFull) {
        loadFragmentWithHls(frag, key, true, false);
        return;
      }
      handleHoverFailure();
    };

    const captureFrame = () => {
      if (finished || destroyed || seq !== requestSeq) {
        cleanupAttempt();
        return;
      }
      cleanupAttempt();
      const isStale = () => destroyed || seq !== requestSeq;
      void captureVideoFrame(vid, canvas, ctx, isStale).then((res) => {
        if (isStale()) {
          revokePreviewBlobUrl(res.url);
          return;
        }
        if (!res.url) {
          failAttempt();
          return;
        }

        const wasIdle = isIdleDecoding;
        inFlightKey = "";
        pendingKey = "";
        inFlightIdleItem = null;
        isIdleDecoding = false;
        attemptTruncatableUrl = "";
        attemptUsedTruncated = false;
        try {
          hlsInstance.stopLoad();
          hlsInstance.detachMedia();
        } catch {}
        revokeActiveBlob();

        consecutiveFailures = 0;
        successCount += 1;
        setCacheEntry(key, res.url);
        if (wasIdle) {
          scheduleIdlePredecode(getIdlePredecodeDelayMs());
          return;
        }
        setLastImageUrl(res.url);
        emitState({
          available: true,
          loading: false,
          imageUrl: res.url,
        });
      });
    };

    const waitForDecodedFrame = () => {
      if (finished || destroyed || seq !== requestSeq) return;
      let captured = false;
      const done = () => {
        if (captured) return;
        captured = true;
        captureFrame();
      };
      frameTimer = setTimeout(done, 80);
      if (typeof (vid as any).requestVideoFrameCallback === "function") {
        rvfcHandle = (vid as any).requestVideoFrameCallback(() => {
          rvfcHandle = null;
          done();
        });
      } else {
        rafHandle = requestAnimationFrame(() => {
          rafHandle = requestAnimationFrame(() => {
            rafHandle = null;
            done();
          });
        });
      }
    };

    const onSeeked = () => {
      if (finished || destroyed || seq !== requestSeq) return;
      vid.removeEventListener("seeked", onSeeked);
      if (seekTimer !== null) {
        clearTimeout(seekTimer);
        seekTimer = null;
      }
      waitForDecodedFrame();
    };

    const onLoadedData = () => {
      if (finished || destroyed || seq !== requestSeq) return;
      if (vid.videoWidth <= 0 || vid.videoHeight <= 0) {
        cleanupAttempt();
        failAttempt();
        return;
      }
      vid.removeEventListener("loadeddata", onLoadedData);

      // Capture immediately if loadeddata already holds a decoded non-black frame.
      if (isFrameNonBlack(vid)) {
        captureFrame();
        return;
      }

      let start = 0;
      let end = 0;
      if (vid.seekable && vid.seekable.length > 0) {
        start = vid.seekable.start(0);
        end = vid.seekable.end(0);
      } else if (vid.buffered && vid.buffered.length > 0) {
        start = vid.buffered.start(0);
        end = vid.buffered.end(0);
      }
      const target =
        end > start + 0.12
          ? start + 0.08
          : start + Math.min(0.01, Math.max(0, (end - start) * 0.2));

      if (Math.abs(vid.currentTime - target) > 0.005) {
        vid.addEventListener("seeked", onSeeked, { once: true });
        seekTimer = setTimeout(onSeeked, 200);
        try {
          vid.currentTime = target;
          return;
        } catch {
          vid.removeEventListener("seeked", onSeeked);
          if (seekTimer !== null) {
            clearTimeout(seekTimer);
            seekTimer = null;
          }
        }
      }
      waitForDecodedFrame();
    };

    const onMediaError = () => {
      cleanupAttempt();
      failAttempt();
    };

    const onHlsError = (_event: unknown, data: { fatal?: boolean }) => {
      if (!data?.fatal) return;
      cleanupAttempt();
      failAttempt();
    };

    activeAttemptAbort = cleanupAttempt;
    vid.addEventListener("loadeddata", onLoadedData);
    vid.addEventListener("error", onMediaError);
    hlsInstance.on(HlsCtor.Events.ERROR, onHlsError);

    attemptTimer = setTimeout(() => {
      cleanupAttempt();
      failAttempt();
    }, ATTEMPT_TIMEOUT_MS);

    const resolvedKeyUri = resolveKeyBlobUri(frag);
    const manifest = buildSingleSegmentManifest(frag, resolvedKeyUri);
    const blob = new Blob([manifest], {
      type: "application/vnd.apple.mpegurl",
    });
    activeBlobUrl = URL.createObjectURL(blob);

    try {
      hlsInstance.attachMedia(vid);
      hlsInstance.loadSource(activeBlobUrl);
    } catch {
      cleanupAttempt();
      failAttempt();
    }
  };

  const loadFragment = (
    frag: Fragment,
    key: string,
    forceFull = false,
    isIdle = false
  ) => {
    if (destroyed || tripped || !isAvailable()) return;
    const ramEntry = forceFull ? null : ramCache.get(frag.url) || null;
    if (!ramEntry && mainVideo.readyState < 3) {
      if (!isIdle) {
        emitState({
          available: true,
          loading: false,
          imageUrl: lastImageUrl,
        });
      }
      return;
    }

    if (forceFull || !canUseWebCodecsForFrag(frag) || !ensureCaptureCanvas() || !captureCanvas || !captureCtx) {
      loadFragmentWithHls(frag, key, forceFull, isIdle);
      return;
    }

    abortInFlight();
    const seq = ++requestSeq;
    const ctrl = new AbortController();
    webCodecsAbortCtrl = ctrl;
    inFlightKey = key;
    pendingKey = key;
    isIdleDecoding = isIdle;
    inFlightIdleItem = isIdle ? { frag, key, url: frag.url } : null;

    const canvas = captureCanvas;
    const ctx = captureCtx;
    let timedOut = false;

    attemptTimer = setTimeout(() => {
      if (seq === requestSeq && webCodecsAbortCtrl === ctrl) {
        timedOut = true;
        try {
          ctrl.abort();
        } catch {}
      }
    }, ATTEMPT_TIMEOUT_MS);

    const finishAttempt = () => {
      if (attemptTimer !== null) {
        clearTimeout(attemptTimer);
        attemptTimer = null;
      }
      if (webCodecsAbortCtrl === ctrl) {
        webCodecsAbortCtrl = null;
      }
    };

    const run = async () => {
      const isEncrypted = frag.decryptdata?.method === "AES-128";
      let aesKey: CryptoKey | null = null;
      let aesIv: Uint8Array<ArrayBuffer> | null = null;
      if (isEncrypted) {
        aesKey = await resolveAesCryptoKey(frag, ctrl.signal);
        if (destroyed || seq !== requestSeq) {
          finishAttempt();
          return;
        }
        if (timedOut || ctrl.signal.aborted) {
          const wasIdleNow = isIdleDecoding;
          finishAttempt();
          inFlightKey = "";
          pendingKey = "";
          inFlightIdleItem = null;
          isIdleDecoding = false;
          if (timedOut) {
            if (wasIdleNow) {
              removeRamEntry(frag.url);
              scheduleIdlePredecode(IDLE_RETRY_DELAY_MS);
            } else {
              handleHoverFailure();
            }
          }
          return;
        }
        if (!aesKey) {
          const wasIdleNow = isIdleDecoding;
          finishAttempt();
          inFlightKey = "";
          pendingKey = "";
          inFlightIdleItem = null;
          isIdleDecoding = false;
          if (wasIdleNow && ramEntry?.truncated) {
            removeRamEntry(frag.url);
            scheduleIdlePredecode(IDLE_RETRY_DELAY_MS);
            return;
          }
          loadFragmentWithHls(frag, key, Boolean(ramEntry?.truncated), wasIdleNow);
          return;
        }
        aesIv = buildHlsAesIv(
          frag.decryptdata?.iv,
          typeof frag.sn === "number" ? frag.sn : 0
        );
      }

      const result = ramEntry
        ? await decodePreviewFromBuffer({
            bytes: ramEntry.bytes,
            truncated: ramEntry.truncated,
            aesKey,
            aesIv,
            canvas,
            ctx,
            maxWidth: PREVIEW_MAX_WIDTH,
            maxHeight: PREVIEW_MAX_HEIGHT,
            jpegQuality: PREVIEW_JPEG_QUALITY,
            signal: ctrl.signal,
            decoderSession,
          })
        : await fetchAndDecodePreview({
            url: frag.url,
            aesKey,
            aesIv,
            canvas,
            ctx,
            maxWidth: PREVIEW_MAX_WIDTH,
            maxHeight: PREVIEW_MAX_HEIGHT,
            jpegQuality: PREVIEW_JPEG_QUALITY,
            signal: ctrl.signal,
            decoderSession,
          });

      if (destroyed || seq !== requestSeq) {
        if (result.status === "ok") {
          revokePreviewBlobUrl(result.url);
        }
        finishAttempt();
        return;
      }

      const wasIdleNow = isIdleDecoding;
      finishAttempt();

      if (result.status === "ok") {
        inFlightKey = "";
        pendingKey = "";
        inFlightIdleItem = null;
        isIdleDecoding = false;
        consecutiveFailures = 0;
        successCount += 1;
        setCacheEntry(key, result.url);
        if (wasIdleNow) {
          scheduleIdlePredecode(getIdlePredecodeDelayMs());
          return;
        }
        setLastImageUrl(result.url);
        emitState({
          available: true,
          loading: false,
          imageUrl: result.url,
        });
        return;
      }

      if (result.status === "aborted") {
        if (timedOut) {
          inFlightKey = "";
          pendingKey = "";
          inFlightIdleItem = null;
          isIdleDecoding = false;
          if (wasIdleNow) {
            removeRamEntry(frag.url);
            scheduleIdlePredecode(IDLE_RETRY_DELAY_MS);
          } else {
            handleHoverFailure();
          }
        }
        return;
      }

      if (result.status === "fallback" || result.status === "unsupported-codec") {
        if (result.status === "unsupported-codec") {
          streamWebCodecsUnsupported = true;
        }
        inFlightKey = "";
        pendingKey = "";
        inFlightIdleItem = null;
        isIdleDecoding = false;
        const canReuseRamInHls =
          Boolean(ramEntry) &&
          (!ramEntry!.truncated ||
            (!isEncrypted &&
              ramEntry!.bytes.byteLength >= EARLY_ABORT_MIN_BYTES &&
              (wasIdleNow || result.status === "unsupported-codec")));
        if (wasIdleNow) {
          if (ramEntry?.truncated && !canReuseRamInHls) {
            removeRamEntry(frag.url);
            scheduleIdlePredecode(IDLE_RETRY_DELAY_MS);
            return;
          }
          loadFragmentWithHls(frag, key, false, true);
          return;
        }
        loadFragmentWithHls(
          frag,
          key,
          Boolean(ramEntry?.truncated) && !canReuseRamInHls,
          false
        );
        return;
      }

      // Network error or tainted source: do not double-fetch in hls.js.
      inFlightKey = "";
      pendingKey = "";
      inFlightIdleItem = null;
      isIdleDecoding = false;
      if (wasIdleNow) {
        removeRamEntry(frag.url);
        scheduleIdlePredecode(IDLE_RETRY_DELAY_MS);
        return;
      }
      handleHoverFailure();
    };

    void run();
  };

  return {
    isAvailable,
    onMainFragLoaded(frag: Fragment, payload: ArrayBuffer) {
      if (destroyed || tripped || !frag || frag.sn === "initSegment") {
        return;
      }
      if (frag.decryptdata?.uri && frag.decryptdata?.key) {
        cacheKeyBytes(frag.decryptdata.uri, frag.decryptdata.key);
      }
      if (
        !payload ||
        payload.byteLength <= 0 ||
        payload.byteLength > MAX_SINGLE_RAM_BYTES ||
        !isFragmentEligible(frag)
      ) {
        return;
      }

      const fragKey = getFragmentKey(frag);
      if (cache.has(fragKey) || ramCache.has(frag.url)) {
        return;
      }
      const fragStart = Number.isFinite(frag.start) ? frag.start : 0;
      const fragEnd = fragStart + frag.duration;
      const curTime = Number.isFinite(mainVideo.currentTime)
        ? mainVideo.currentTime
        : 0;
      if (curTime > 0 && fragEnd < curTime - BACK_BUFFER_KEEP_SEC) {
        return;
      }
      const activeFrags = getActiveFragments();
      if (!shouldPredecodeFragment(frag, activeFrags?.[0])) {
        return;
      }

      const isEncryptedAes = frag.decryptdata?.method === "AES-128";
      const isPlainTsCandidate =
        !frag.initSegment?.url &&
        (!frag.decryptdata?.method || frag.decryptdata.method === "NONE") &&
        !/\.(?:m4s|mp4)(?:$|[?#])/i.test(frag.url);

      let copy: Uint8Array;
      let truncated = false;
      if (isPlainTsCandidate) {
        const prefixTarget =
          webCodecsEnabled && !streamWebCodecsUnsupported
            ? MAIN_CAPTURE_WEBCODECS_TS_BYTES
            : MAIN_CAPTURE_TS_PREFIX_BYTES;
        if (payload.byteLength > prefixTarget) {
          const head = new Uint8Array(
            payload,
            0,
            Math.min(payload.byteLength, 4096 + TS_PACKET_SIZE * 3)
          );
          const syncOff = findTsSyncOffset(head);
          if (syncOff >= 0) {
            const sliceEnd = Math.min(payload.byteLength, syncOff + prefixTarget);
            copy = new Uint8Array(payload.slice(0, sliceEnd));
            truncated = sliceEnd < payload.byteLength;
          } else {
            copy = new Uint8Array(payload.slice(0));
          }
        } else {
          copy = new Uint8Array(payload.slice(0));
        }
      } else if (
        isEncryptedAes &&
        webCryptoAesEnabled &&
        !streamWebCodecsUnsupported &&
        !frag.initSegment?.url &&
        payload.byteLength > MAIN_CAPTURE_WEBCODECS_AES_BYTES
      ) {
        copy = new Uint8Array(payload.slice(0, MAIN_CAPTURE_WEBCODECS_AES_BYTES));
        truncated = true;
      } else {
        copy = new Uint8Array(payload.slice(0));
      }

      ramCache.set(frag.url, {
        url: frag.url,
        key: fragKey,
        start: fragStart,
        end: fragEnd,
        bytes: copy,
        truncated,
      });
      ramTotalBytes += copy.byteLength;
      trimRamCache();

      if (!predecodeQueue.some((entry) => entry.key === fragKey)) {
        predecodeQueue.push({ frag, key: fragKey, url: frag.url });
      }
      prunePredecodeQueue();
      scheduleIdlePredecode(getIdlePredecodeDelayMs());
    },
    requestPreview(timeSec: number) {
      if (destroyed || tripped || !isAvailable()) return;
      isHovering = true;
      clearIdleSchedule();
      const frag = findFragmentAtTime(timeSec);
      if (!frag) return;
      const key = getFragmentKey(frag);

      const cached = cache.get(key);
      if (cached) {
        setCacheEntry(key, cached);
        if (isIdleDecoding) {
          requeueInFlightIdleItem();
        }
        abortInFlight();
        setLastImageUrl(cached);
        emitState({ available: true, loading: false, imageUrl: cached });
        return;
      }

      if (key === inFlightKey && isIdleDecoding) {
        isIdleDecoding = false;
        emitState({
          available: true,
          loading: true,
          imageUrl: lastImageUrl,
        });
        return;
      }

      if (key === pendingKey || key === inFlightKey) {
        return;
      }

      const isRamHit = ramCache.has(frag.url);
      if (!isRamHit && mainVideo.readyState < 3) {
        if (isIdleDecoding) {
          requeueInFlightIdleItem();
          abortInFlight();
        }
        if (debounceTimer !== null) {
          clearTimeout(debounceTimer);
          debounceTimer = null;
        }
        pendingKey = "";
        emitState({
          available: true,
          loading: false,
          imageUrl: lastImageUrl,
        });
        return;
      }

      if (isIdleDecoding) {
        requeueInFlightIdleItem();
      }
      abortInFlight();
      pendingKey = key;
      emitState({
        available: true,
        loading: true,
        imageUrl: lastImageUrl,
      });

      const delayMs = isRamHit
        ? getRamHoverDebounceMs()
        : NET_HOVER_DEBOUNCE_MS;
      debounceTimer = setTimeout(() => {
        debounceTimer = null;
        if (destroyed || tripped || pendingKey !== key) return;
        loadFragment(frag, key, false, false);
      }, delayMs);
    },
    cancel() {
      if (destroyed) return;
      if (!isHovering && isIdleDecoding) {
        return;
      }
      isHovering = false;
      clearIdleSchedule();
      requeueInFlightIdleItem();
      abortInFlight();
      if (isAvailable()) {
        emitState({
          available: true,
          loading: false,
          imageUrl: lastImageUrl,
        });
        scheduleIdlePredecode(IDLE_RETRY_DELAY_MS);
      }
    },
    reset() {
      if (destroyed) return;
      isHovering = false;
      harvestSeq++;
      harvestInFlight = false;
      clearIdleSchedule();
      predecodeQueue.length = 0;
      abortInFlight();
      teardownDecoder();
      decoderSession?.close();
      streamWebCodecsUnsupported = false;
      clearThumbnailCache();
      clearRamCache();
      clearKeyBlobs();
      harvestDisabled = false;
      tripped = false;
      successCount = 0;
      consecutiveFailures = 0;
      lastEmittedKey = "";
      checkedFragmentsRef = null;
      checkedFragmentsEligible = false;
      emitState({ available: false, loading: false, imageUrl: null });
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      isHovering = false;
      harvestInFlight = false;
      clearIdleSchedule();
      predecodeQueue.length = 0;
      mainVideo.removeEventListener("timeupdate", onMainTimeUpdate);
      abortInFlight();
      teardownDecoder();
      decoderSession?.close();
      clearThumbnailCache();
      clearRamCache();
      clearKeyBlobs();
      harvestCanvas = null;
      harvestCtx = null;
      probeCanvas = null;
      probeCtx = null;
      checkedFragmentsRef = null;
    },
  };
}
