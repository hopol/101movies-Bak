const TS_PACKET_SIZE = 188;
const TS_SYNC_BYTE = 0x47;
const TS_MAX_SYNC_SCAN_BYTES = 4096;
const TS_STREAM_TYPE_H264 = 0x1b;
const TS_STREAM_TYPE_HEVC = 0x24;
const TS_STREAM_TYPE_MPEG2 = 0x02;
const TS_STREAM_TYPE_MPEG1 = 0x01;
const TS_STREAM_TYPE_MPEG4 = 0x10;
const TS_MAX_VIDEO_PES_SCAN = 3;
const STREAM_MAX_FETCH_BYTES = 450_072; // 2394 * 188-byte TS packets
const STREAM_MIN_EXTRACT_BYTES = 16_384;

const PKCS7_PAD_16 = new Uint8Array([
  16, 16, 16, 16, 16, 16, 16, 16, 16, 16, 16, 16, 16, 16, 16, 16,
]);

export interface ExtractedH264Idr {
  kind: "idr";
  codec: string;
  configSig: string;
  data: Uint8Array<ArrayBuffer>;
}

export type TsExtractResult =
  | ExtractedH264Idr
  | { kind: "need-more" }
  | { kind: "unsupported-codec" }
  | { kind: "unsupported" };

export type PreviewDecodeResult =
  | { status: "ok"; url: string; tainted: false }
  | { status: "aborted" }
  | { status: "fallback" }
  | { status: "unsupported-codec" }
  | { status: "tainted" }
  | { status: "network-error" };

export interface WebCodecsDecoderSession {
  decode: (extracted: ExtractedH264Idr, signal?: AbortSignal) => Promise<any | null>;
  close: () => void;
}

export interface StreamingAesDecryptor {
  push: (chunk: Uint8Array) => Promise<Uint8Array<ArrayBuffer>>;
}

export interface CanvasPreviewUrlResult {
  url: string;
  tainted: boolean;
}

export function isWebCodecsPreviewSupported(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof (window as any).VideoDecoder === "function" &&
    typeof (window as any).EncodedVideoChunk === "function"
  );
}

export function isWebCryptoAesCbcSupported(): boolean {
  return (
    typeof crypto !== "undefined" &&
    Boolean(crypto.subtle) &&
    typeof crypto.subtle.importKey === "function" &&
    typeof crypto.subtle.encrypt === "function" &&
    typeof crypto.subtle.decrypt === "function"
  );
}

export function findTsSyncOffset(
  buf: Uint8Array,
  maxScan = TS_MAX_SYNC_SCAN_BYTES
): number {
  const limit = Math.min(buf.byteLength - TS_PACKET_SIZE * 2 - 1, maxScan);
  if (limit < 0) return -1;
  for (let i = 0; i <= limit; i++) {
    if (
      buf[i] === TS_SYNC_BYTE &&
      buf[i + TS_PACKET_SIZE] === TS_SYNC_BYTE &&
      buf[i + TS_PACKET_SIZE * 2] === TS_SYNC_BYTE
    ) {
      return i;
    }
  }
  return -1;
}

function toExactArrayBufferBytes(src: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(src.byteLength));
  out.set(src);
  return out;
}

function hex2Upper(n: number): string {
  const s = (n & 0xff).toString(16).toUpperCase();
  return s.length < 2 ? `0${s}` : s;
}

function bytesToHexCompact(bytes: Uint8Array | null | undefined): string {
  if (!bytes || bytes.byteLength === 0) return "";
  let out = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    out += hex2Upper(bytes[i]);
  }
  return out;
}

function mergeByteChunks(
  chunks: Uint8Array[],
  totalLength: number
): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(totalLength));
  let offset = 0;
  for (let i = 0; i < chunks.length && offset < totalLength; i++) {
    const chunk = chunks[i];
    const remaining = totalLength - offset;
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

function isNonH264VideoStreamType(streamType: number): boolean {
  return (
    streamType === TS_STREAM_TYPE_HEVC ||
    streamType === TS_STREAM_TYPE_MPEG2 ||
    streamType === TS_STREAM_TYPE_MPEG1 ||
    streamType === TS_STREAM_TYPE_MPEG4
  );
}

function inspectH264AnnexB(data: Uint8Array): {
  sps: Uint8Array | null;
  spsNal: Uint8Array | null;
  ppsNal: Uint8Array | null;
  hasPps: boolean;
  hasIdr: boolean;
} {
  let sps: Uint8Array | null = null;
  let spsNal: Uint8Array | null = null;
  let ppsNal: Uint8Array | null = null;
  let hasPps = false;
  let hasIdr = false;
  const len = data.byteLength;
  let i = 0;

  while (i + 3 < len) {
    let scLen = 0;
    if (data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 1) {
      scLen = 3;
    } else if (
      i + 4 < len &&
      data[i] === 0 &&
      data[i + 1] === 0 &&
      data[i + 2] === 0 &&
      data[i + 3] === 1
    ) {
      scLen = 4;
    }
    if (scLen === 0) {
      i += 1;
      continue;
    }

    const nalStart = i + scLen;
    let next = nalStart;
    while (next + 3 < len) {
      if (
        data[next] === 0 &&
        data[next + 1] === 0 &&
        (data[next + 2] === 1 ||
          (data[next + 2] === 0 && data[next + 3] === 1))
      ) {
        break;
      }
      next += 1;
    }
    const nalEnd = next + 3 >= len ? len : next;
    if (nalEnd > nalStart) {
      const nalType = data[nalStart] & 0x1f;
      if (nalType === 7 && !sps && nalEnd - nalStart >= 4) {
        sps = data.subarray(nalStart, nalEnd);
        spsNal = data.subarray(i, nalEnd);
      } else if (nalType === 8) {
        hasPps = true;
        if (!ppsNal) {
          ppsNal = data.subarray(i, nalEnd);
        }
      } else if (nalType === 5) {
        hasIdr = true;
      }
    }
    i = nalEnd;
  }

  return { sps, spsNal, ppsNal, hasPps, hasIdr };
}

/**
 * Pure-JS ES5-safe MPEG-TS PAT/PMT/PES H.264 Annex-B first-IDR extractor.
 * Scans up to 4 KB for TS sync to tolerate fake image headers. Zero BigInt.
 */
export function extractFirstH264IdrFromTs(
  buf: Uint8Array,
  isFinal = false
): TsExtractResult {
  const start = findTsSyncOffset(buf);
  if (start < 0) {
    if (!isFinal && buf.byteLength < TS_MAX_SYNC_SCAN_BYTES + TS_PACKET_SIZE * 3) {
      return { kind: "need-more" };
    }
    return { kind: "unsupported" };
  }

  let pmtPid = -1;
  let videoPid = -1;
  let foundNonH264Video = false;
  let videoPesCount = 0;
  let collecting = false;
  let totalPesLen = 0;
  const pesChunks: Uint8Array[] = [];
  let cachedSps: Uint8Array | null = null;
  let cachedSpsNal: Uint8Array | null = null;
  let cachedPpsNal: Uint8Array | null = null;

  const tryBuildIdrResult = (
    merged: Uint8Array<ArrayBuffer>
  ): TsExtractResult | null => {
    const check = inspectH264AnnexB(merged);
    if (check.sps && !cachedSps) {
      cachedSps = toExactArrayBufferBytes(check.sps);
    }
    if (check.spsNal && !cachedSpsNal) {
      cachedSpsNal = toExactArrayBufferBytes(check.spsNal);
    }
    if (check.ppsNal && !cachedPpsNal) {
      cachedPpsNal = toExactArrayBufferBytes(check.ppsNal);
    }
    const effSps = check.sps || cachedSps;
    const effSpsNal = check.spsNal || cachedSpsNal;
    const effPpsNal = check.ppsNal || cachedPpsNal;
    if (check.hasIdr && effSps && (check.hasPps || cachedPpsNal)) {
      const codec = `avc1.${hex2Upper(effSps[1])}${hex2Upper(
        effSps[2]
      )}${hex2Upper(effSps[3])}`;
      const configSig = `${codec}|${bytesToHexCompact(effSpsNal)}|${bytesToHexCompact(effPpsNal)}`;
      if (check.sps && check.hasPps) {
        return { kind: "idr", codec, configSig, data: merged };
      }
      const parts: Uint8Array[] = [];
      let total = 0;
      if (!check.sps && cachedSpsNal) {
        parts.push(cachedSpsNal);
        total += cachedSpsNal.byteLength;
      }
      if (!check.hasPps && cachedPpsNal) {
        parts.push(cachedPpsNal);
        total += cachedPpsNal.byteLength;
      }
      parts.push(merged);
      total += merged.byteLength;
      return { kind: "idr", codec, configSig, data: mergeByteChunks(parts, total) };
    }
    return null;
  };

  for (let off = start; off + TS_PACKET_SIZE <= buf.byteLength; off += TS_PACKET_SIZE) {
    if (buf[off] !== TS_SYNC_BYTE) {
      break;
    }
    const pusi = (buf[off + 1] & 0x40) !== 0;
    const pid = ((buf[off + 1] & 0x1f) << 8) | buf[off + 2];
    const afc = (buf[off + 3] >> 4) & 0x03;
    if (afc === 0 || afc === 2) {
      continue;
    }
    let p = off + 4;
    if (afc === 3) {
      const afLen = buf[p];
      p += 1 + afLen;
    }
    if (p >= off + TS_PACKET_SIZE) {
      continue;
    }

    if (pid === 0 && pusi && pmtPid < 0) {
      const ptrField = buf[p];
      const s = p + 1 + ptrField;
      if (s + 8 < off + TS_PACKET_SIZE && buf[s] === 0x00) {
        const secLen = ((buf[s + 1] & 0x0f) << 8) | buf[s + 2];
        const secEnd = Math.min(off + TS_PACKET_SIZE, s + 3 + secLen - 4);
        for (let k = s + 8; k + 4 <= secEnd; k += 4) {
          const programNum = (buf[k] << 8) | buf[k + 1];
          if (programNum !== 0) {
            pmtPid = ((buf[k + 2] & 0x1f) << 8) | buf[k + 3];
            break;
          }
        }
      }
      continue;
    }

    if (pmtPid >= 0 && pid === pmtPid && pusi && videoPid < 0) {
      const ptrField = buf[p];
      const s = p + 1 + ptrField;
      if (s + 12 < off + TS_PACKET_SIZE && buf[s] === 0x02) {
        const secLen = ((buf[s + 1] & 0x0f) << 8) | buf[s + 2];
        const progInfoLen = ((buf[s + 10] & 0x0f) << 8) | buf[s + 11];
        let k = s + 12 + progInfoLen;
        const secEnd = Math.min(off + TS_PACKET_SIZE, s + 3 + secLen - 4);
        while (k + 5 <= secEnd) {
          const streamType = buf[k];
          const elemPid = ((buf[k + 1] & 0x1f) << 8) | buf[k + 2];
          const esInfoLen = ((buf[k + 3] & 0x0f) << 8) | buf[k + 4];
          if (streamType === TS_STREAM_TYPE_H264) {
            videoPid = elemPid;
            break;
          }
          if (isNonH264VideoStreamType(streamType)) {
            foundNonH264Video = true;
          }
          k += 5 + esInfoLen;
        }
        if (videoPid < 0 && foundNonH264Video) {
          return { kind: "unsupported-codec" };
        }
      }
      continue;
    }

    if (videoPid >= 0 && pid === videoPid) {
      if (pusi) {
        if (collecting && totalPesLen > 0) {
          const mergedSoFar = mergeByteChunks(pesChunks, totalPesLen);
          const idrRes = tryBuildIdrResult(mergedSoFar);
          if (idrRes) {
            return idrRes;
          }
          pesChunks.length = 0;
          totalPesLen = 0;
          if (videoPesCount >= TS_MAX_VIDEO_PES_SCAN) {
            return { kind: "unsupported" };
          }
        }
        videoPesCount += 1;
        if (
          p + 9 <= off + TS_PACKET_SIZE &&
          buf[p] === 0 &&
          buf[p + 1] === 0 &&
          buf[p + 2] === 1
        ) {
          const pesHdrLen = buf[p + 8];
          p += 9 + pesHdrLen;
          collecting = true;
        } else {
          // Malformed PES start: stop waiting for it
          return { kind: "unsupported" };
        }
      }

      if (collecting && p < off + TS_PACKET_SIZE) {
        pesChunks.push(buf.subarray(p, off + TS_PACKET_SIZE));
        totalPesLen += off + TS_PACKET_SIZE - p;
      }
    }
  }

  if (isFinal && collecting && totalPesLen > 0) {
    const merged = mergeByteChunks(pesChunks, totalPesLen);
    const idrRes = tryBuildIdrResult(merged);
    if (idrRes) {
      return idrRes;
    }
    return { kind: "unsupported" };
  }

  if (isFinal) {
    return { kind: "unsupported" };
  }
  return { kind: "need-more" };
}

export async function importAes128CbcKey(
  rawKey: Uint8Array
): Promise<CryptoKey> {
  const keyBytes = toExactArrayBufferBytes(rawKey);
  return crypto.subtle.importKey("raw", keyBytes, { name: "AES-CBC" }, false, [
    "encrypt",
    "decrypt",
  ]);
}

export function buildHlsAesIv(
  explicitIv: Uint8Array | null | undefined,
  mediaSequence: number
): Uint8Array<ArrayBuffer> {
  const iv = new Uint8Array(new ArrayBuffer(16));
  if (explicitIv && explicitIv.byteLength > 0) {
    const copyLen = Math.min(16, explicitIv.byteLength);
    iv.set(explicitIv.subarray(0, copyLen), 16 - copyLen);
    return iv;
  }
  const seq =
    typeof mediaSequence === "number" && Number.isFinite(mediaSequence)
      ? mediaSequence >>> 0
      : 0;
  iv[12] = (seq >>> 24) & 0xff;
  iv[13] = (seq >>> 16) & 0xff;
  iv[14] = (seq >>> 8) & 0xff;
  iv[15] = seq & 0xff;
  return iv;
}

/**
 * Decrypts any non-empty 16-byte-aligned AES-128-CBC ciphertext prefix using
 * hardware WebCrypto by appending a synthetic PKCS#7 [0x10 * 16] block
 * encrypted under the final ciphertext block as IV.
 */
export async function decryptAes128CbcNoPad(
  key: CryptoKey,
  iv: Uint8Array<ArrayBuffer>,
  ctAligned: Uint8Array<ArrayBuffer>
): Promise<Uint8Array<ArrayBuffer>> {
  const len = ctAligned.byteLength;
  const lastBlock = toExactArrayBufferBytes(ctAligned.subarray(len - 16, len));
  const encPadBuf = await crypto.subtle.encrypt(
    { name: "AES-CBC", iv: lastBlock },
    key,
    PKCS7_PAD_16
  );
  const encPad = new Uint8Array(encPadBuf);
  const withPad = new Uint8Array(new ArrayBuffer(len + 16));
  withPad.set(ctAligned, 0);
  withPad.set(encPad.subarray(0, 16), len);
  const plainBuf = await crypto.subtle.decrypt(
    { name: "AES-CBC", iv },
    key,
    withPad
  );
  return new Uint8Array(plainBuf);
}

export function createStreamingAesDecryptor(
  key: CryptoKey,
  initialIv: Uint8Array<ArrayBuffer>
): StreamingAesDecryptor {
  let curIv: Uint8Array<ArrayBuffer> = toExactArrayBufferBytes(initialIv);
  let carry: Uint8Array<ArrayBuffer> = new Uint8Array(new ArrayBuffer(0));

  return {
    async push(chunk: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
      const total = carry.byteLength + chunk.byteLength;
      if (total < 16) {
        const nextCarry = new Uint8Array(new ArrayBuffer(total));
        nextCarry.set(carry, 0);
        nextCarry.set(chunk, carry.byteLength);
        carry = nextCarry;
        return new Uint8Array(new ArrayBuffer(0));
      }
      const combined = new Uint8Array(new ArrayBuffer(total));
      combined.set(carry, 0);
      combined.set(chunk, carry.byteLength);
      const aligned = total & ~15;
      const ctSlice = toExactArrayBufferBytes(combined.subarray(0, aligned));
      const nextIv = toExactArrayBufferBytes(
        ctSlice.subarray(aligned - 16, aligned)
      );
      const plain = await decryptAes128CbcNoPad(key, curIv, ctSlice);
      curIv = nextIv;
      carry = toExactArrayBufferBytes(combined.subarray(aligned));
      return plain;
    },
  };
}

export function revokePreviewBlobUrl(url: string | null | undefined): void {
  if (!url || url.indexOf("blob:") !== 0) return;
  try {
    URL.revokeObjectURL(url);
  } catch {}
}

export function canvasToPreviewUrl(
  canvas: HTMLCanvasElement,
  jpegQuality: number,
  isStale?: () => boolean
): Promise<CanvasPreviewUrlResult> {
  return new Promise<CanvasPreviewUrlResult>((resolve) => {
    const fallbackToDataUrl = () => {
      if (isStale && isStale()) {
        resolve({ url: "", tainted: false });
        return;
      }
      try {
        resolve({
          url: canvas.toDataURL("image/jpeg", jpegQuality),
          tainted: false,
        });
      } catch (err: any) {
        const msg = `${err?.name || ""} ${err?.message || ""}`;
        resolve({
          url: "",
          tainted: /SecurityError|tainted|cross-origin/i.test(msg),
        });
      }
    };

    if (typeof canvas.toBlob !== "function") {
      fallbackToDataUrl();
      return;
    }

    try {
      canvas.toBlob(
        (blob) => {
          if (isStale && isStale()) {
            resolve({ url: "", tainted: false });
            return;
          }
          if (!blob) {
            fallbackToDataUrl();
            return;
          }
          try {
            const url = URL.createObjectURL(blob);
            if (isStale && isStale()) {
              revokePreviewBlobUrl(url);
              resolve({ url: "", tainted: false });
              return;
            }
            resolve({ url, tainted: false });
          } catch {
            fallbackToDataUrl();
          }
        },
        "image/jpeg",
        jpegQuality
      );
    } catch (err: any) {
      const msg = `${err?.name || ""} ${err?.message || ""}`;
      if (/SecurityError|tainted|cross-origin/i.test(msg)) {
        resolve({ url: "", tainted: true });
      } else {
        fallbackToDataUrl();
      }
    }
  });
}

async function decodeWithSingleConfig(
  extracted: ExtractedH264Idr,
  hwAccel: "prefer-hardware" | "no-preference",
  signal?: AbortSignal
): Promise<any | null> {
  if (signal?.aborted) return null;
  const VideoDecoderCtor = (window as any).VideoDecoder;
  const EncodedVideoChunkCtor = (window as any).EncodedVideoChunk;
  let capturedFrame: any = null;
  let decodeError: unknown = null;
  let decoder: any = null;
  let onAbort: (() => void) | null = null;

  try {
    decoder = new VideoDecoderCtor({
      output: (frame: any) => {
        if (!capturedFrame && !signal?.aborted) {
          capturedFrame = frame;
        } else {
          try {
            frame.close();
          } catch {}
        }
      },
      error: (err: unknown) => {
        decodeError = err;
      },
    });
    decoder.configure({
      codec: extracted.codec,
      optimizeForLatency: true,
      hardwareAcceleration: hwAccel,
    });
    decoder.decode(
      new EncodedVideoChunkCtor({
        type: "key",
        timestamp: 0,
        data: extracted.data,
      })
    );
    const flushPromise = decoder.flush();
    if (signal) {
      await new Promise<void>((resolve, reject) => {
        if (signal.aborted) {
          resolve();
          return;
        }
        onAbort = () => resolve();
        signal.addEventListener("abort", onAbort, { once: true });
        flushPromise.then(() => resolve(), reject);
      });
    } else {
      await flushPromise;
    }
    if (decodeError || signal?.aborted) {
      if (capturedFrame) {
        try {
          capturedFrame.close();
        } catch {}
        capturedFrame = null;
      }
      return null;
    }
    return capturedFrame;
  } catch {
    if (capturedFrame) {
      try {
        capturedFrame.close();
      } catch {}
      capturedFrame = null;
    }
    return null;
  } finally {
    if (signal && onAbort) {
      signal.removeEventListener("abort", onAbort);
    }
    if (decoder) {
      try {
        decoder.close();
      } catch {}
    }
  }
}

const DECODER_IDLE_CLOSE_MS = 5000;

export function createWebCodecsDecoderSession(): WebCodecsDecoderSession {
  let decoder: any = null;
  let configuredSig = "";
  let pendingOutput: ((frame: any) => void) | null = null;
  let decodeError: unknown = null;
  let idleCloseTimer: ReturnType<typeof setTimeout> | null = null;
  const hwFailedCodecs = new Set<string>();

  const clearIdleClose = () => {
    if (idleCloseTimer !== null) {
      clearTimeout(idleCloseTimer);
      idleCloseTimer = null;
    }
  };

  const closeDecoder = () => {
    clearIdleClose();
    configuredSig = "";
    pendingOutput = null;
    decodeError = null;
    const dec = decoder;
    decoder = null;
    if (dec) {
      try {
        dec.close();
      } catch {}
    }
  };

  const armIdleClose = () => {
    clearIdleClose();
    idleCloseTimer = setTimeout(() => {
      idleCloseTimer = null;
      closeDecoder();
    }, DECODER_IDLE_CLOSE_MS);
  };

  const decodeOnce = async (
    extracted: ExtractedH264Idr,
    hwAccel: "prefer-hardware" | "no-preference",
    allowReuse: boolean,
    signal?: AbortSignal
  ): Promise<any | null> => {
    if (signal?.aborted) return null;
    clearIdleClose();
    const VideoDecoderCtor = (window as any).VideoDecoder;
    const EncodedVideoChunkCtor = (window as any).EncodedVideoChunk;
    const sig = `${hwAccel}|${extracted.configSig}`;
    let capturedFrame: any = null;
    let onAbort: (() => void) | null = null;
    decodeError = null;

    try {
      if (
        !allowReuse ||
        !decoder ||
        decoder.state !== "configured" ||
        configuredSig !== sig
      ) {
        closeDecoder();
        decoder = new VideoDecoderCtor({
          output: (frame: any) => {
            if (pendingOutput) {
              pendingOutput(frame);
            } else {
              try {
                frame.close();
              } catch {}
            }
          },
          error: (err: unknown) => {
            decodeError = err;
          },
        });
        decoder.configure({
          codec: extracted.codec,
          optimizeForLatency: true,
          hardwareAcceleration: hwAccel,
        });
        configuredSig = sig;
      }

      if (signal?.aborted) {
        closeDecoder();
        return null;
      }

      pendingOutput = (frame: any) => {
        if (!capturedFrame && !signal?.aborted) {
          capturedFrame = frame;
        } else {
          try {
            frame.close();
          } catch {}
        }
      };

      decoder.decode(
        new EncodedVideoChunkCtor({
          type: "key",
          timestamp: 0,
          data: extracted.data,
        })
      );

      const flushPromise = decoder.flush();
      flushPromise.catch(() => {});

      if (signal) {
        await new Promise<void>((resolve, reject) => {
          if (signal.aborted) {
            resolve();
            return;
          }
          onAbort = () => resolve();
          signal.addEventListener("abort", onAbort, { once: true });
          flushPromise.then(() => resolve(), reject);
        });
      } else {
        await flushPromise;
      }

      pendingOutput = null;
      if (decodeError || signal?.aborted || !capturedFrame) {
        if (capturedFrame) {
          try {
            capturedFrame.close();
          } catch {}
          capturedFrame = null;
        }
        closeDecoder();
        return null;
      }

      armIdleClose();
      return capturedFrame;
    } catch {
      if (capturedFrame) {
        try {
          capturedFrame.close();
        } catch {}
        capturedFrame = null;
      }
      closeDecoder();
      return null;
    } finally {
      pendingOutput = null;
      if (signal && onAbort) {
        signal.removeEventListener("abort", onAbort);
      }
    }
  };

  return {
    async decode(
      extracted: ExtractedH264Idr,
      signal?: AbortSignal
    ): Promise<any | null> {
      if (signal?.aborted) return null;

      if (!hwFailedCodecs.has(extracted.codec)) {
        const hwSig = `prefer-hardware|${extracted.configSig}`;
        const wasReused = Boolean(
          decoder && decoder.state === "configured" && configuredSig === hwSig
        );
        let frame = await decodeOnce(extracted, "prefer-hardware", true, signal);
        if (!frame && !signal?.aborted && wasReused) {
          frame = await decodeOnce(extracted, "prefer-hardware", false, signal);
        }
        if (frame || signal?.aborted) {
          return frame;
        }
        hwFailedCodecs.add(extracted.codec);
      }

      const swSig = `no-preference|${extracted.configSig}`;
      const wasReusedSw = Boolean(
        decoder && decoder.state === "configured" && configuredSig === swSig
      );
      let frame = await decodeOnce(extracted, "no-preference", true, signal);
      if (!frame && !signal?.aborted && wasReusedSw) {
        frame = await decodeOnce(extracted, "no-preference", false, signal);
      }
      return frame;
    },
    close() {
      closeDecoder();
      hwFailedCodecs.clear();
    },
  };
}

export async function decodeIdrToPreviewUrl(
  extracted: ExtractedH264Idr,
  canvas: HTMLCanvasElement,
  ctx: CanvasRenderingContext2D,
  maxWidth: number,
  maxHeight: number,
  jpegQuality: number,
  signal?: AbortSignal,
  decoderSession?: WebCodecsDecoderSession | null
): Promise<PreviewDecodeResult> {
  if (signal?.aborted) {
    return { status: "aborted" };
  }

  let frame: any | null = null;
  if (decoderSession) {
    frame = await decoderSession.decode(extracted, signal);
  } else {
    frame = await decodeWithSingleConfig(extracted, "prefer-hardware", signal);
    if (!frame && !signal?.aborted) {
      frame = await decodeWithSingleConfig(extracted, "no-preference", signal);
    }
  }
  if (!frame) {
    return signal?.aborted ? { status: "aborted" } : { status: "fallback" };
  }

  if (signal?.aborted) {
    try {
      frame.close();
    } catch {}
    return { status: "aborted" };
  }

  let drawError: any = null;
  try {
    const fw = frame.displayWidth || frame.codedWidth || 0;
    const fh = frame.displayHeight || frame.codedHeight || 0;
    if (fw <= 0 || fh <= 0) {
      return { status: "fallback" };
    }
    const scale = Math.min(maxWidth / fw, maxHeight / fh, 1);
    const targetW = Math.max(2, Math.round(fw * scale));
    const targetH = Math.max(2, Math.round(fh * scale));
    if (canvas.width !== targetW) canvas.width = targetW;
    if (canvas.height !== targetH) canvas.height = targetH;
    ctx.drawImage(frame, 0, 0, targetW, targetH);
  } catch (err) {
    drawError = err;
  } finally {
    try {
      frame.close();
    } catch {}
  }

  if (drawError) {
    const msg = `${drawError?.name || ""} ${drawError?.message || ""}`;
    if (/SecurityError|tainted|cross-origin/i.test(msg)) {
      return { status: "tainted" };
    }
    return { status: "fallback" };
  }

  const encoded = await canvasToPreviewUrl(
    canvas,
    jpegQuality,
    signal ? () => signal.aborted : undefined
  );
  if (signal?.aborted) {
    revokePreviewBlobUrl(encoded.url);
    return { status: "aborted" };
  }
  if (encoded.tainted) {
    return { status: "tainted" };
  }
  if (!encoded.url) {
    return { status: "fallback" };
  }
  return { status: "ok", url: encoded.url, tainted: false };
}

export async function decodePreviewFromBuffer(params: {
  bytes: Uint8Array;
  truncated: boolean;
  aesKey?: CryptoKey | null;
  aesIv?: Uint8Array<ArrayBuffer> | null;
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  maxWidth: number;
  maxHeight: number;
  jpegQuality: number;
  signal?: AbortSignal;
  decoderSession?: WebCodecsDecoderSession | null;
}): Promise<PreviewDecodeResult> {
  if (params.signal?.aborted) {
    return { status: "aborted" };
  }
  let plainBytes = params.bytes;
  if (params.aesKey && params.aesIv) {
    if (!isWebCryptoAesCbcSupported()) {
      return { status: "fallback" };
    }
    const aligned = plainBytes.byteLength & ~15;
    if (aligned < 16) {
      return { status: "fallback" };
    }
    try {
      const ctAligned = toExactArrayBufferBytes(plainBytes.subarray(0, aligned));
      plainBytes = await decryptAes128CbcNoPad(
        params.aesKey,
        params.aesIv,
        ctAligned
      );
    } catch {
      return { status: "fallback" };
    }
  }
  if (params.signal?.aborted) {
    return { status: "aborted" };
  }

  const extracted = extractFirstH264IdrFromTs(plainBytes, !params.truncated);
  if (extracted.kind === "unsupported-codec") {
    return { status: "unsupported-codec" };
  }
  if (extracted.kind !== "idr") {
    return { status: "fallback" };
  }

  return decodeIdrToPreviewUrl(
    extracted,
    params.canvas,
    params.ctx,
    params.maxWidth,
    params.maxHeight,
    params.jpegQuality,
    params.signal,
    params.decoderSession
  );
}

export async function fetchAndDecodePreview(params: {
  url: string;
  aesKey?: CryptoKey | null;
  aesIv?: Uint8Array<ArrayBuffer> | null;
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  maxWidth: number;
  maxHeight: number;
  jpegQuality: number;
  signal: AbortSignal;
  decoderSession?: WebCodecsDecoderSession | null;
}): Promise<PreviewDecodeResult> {
  const { url, aesKey, aesIv, signal } = params;
  if (signal.aborted) {
    return { status: "aborted" };
  }

  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let abortedEarlyForIdr = false;
  let ctrl: AbortController | null = null;

  try {
    ctrl = new AbortController();
    const onExternalAbort = () => {
      try {
        ctrl?.abort();
      } catch {}
    };
    signal.addEventListener("abort", onExternalAbort, { once: true });

    let res: Response;
    try {
      res = await fetch(url, { signal: ctrl.signal });
    } catch (err: any) {
      signal.removeEventListener("abort", onExternalAbort);
      if (signal.aborted || err?.name === "AbortError") {
        return { status: "aborted" };
      }
      return { status: "network-error" };
    }

    if (signal.aborted) {
      signal.removeEventListener("abort", onExternalAbort);
      return { status: "aborted" };
    }
    if (!res.ok) {
      signal.removeEventListener("abort", onExternalAbort);
      return { status: "network-error" };
    }
    if (!res.body || typeof res.body.getReader !== "function") {
      signal.removeEventListener("abort", onExternalAbort);
      return { status: "fallback" };
    }

    const decryptor =
      aesKey && aesIv ? createStreamingAesDecryptor(aesKey, aesIv) : null;
    reader = res.body.getReader();
    const plainChunks: Uint8Array[] = [];
    let plainTotal = 0;
    let rawTotal = 0;
    let extracted: ExtractedH264Idr | null = null;
    let lastCheckedLen = 0;

    try {
      while (true) {
        const step = await reader.read();
        if (signal.aborted) {
          reader.cancel().catch(() => {});
          return { status: "aborted" };
        }
        if (step.value && step.value.byteLength > 0) {
          rawTotal += step.value.byteLength;
          let plainPiece: Uint8Array;
          if (decryptor) {
            plainPiece = await decryptor.push(step.value);
          } else {
            plainPiece = step.value;
          }
          if (signal.aborted) {
            reader.cancel().catch(() => {});
            return { status: "aborted" };
          }
          if (plainPiece.byteLength > 0) {
            plainChunks.push(plainPiece);
            plainTotal += plainPiece.byteLength;
          }

          if (
            plainTotal >= STREAM_MIN_EXTRACT_BYTES &&
            plainTotal - lastCheckedLen >= 8192
          ) {
            lastCheckedLen = plainTotal;
            const merged = mergeByteChunks(plainChunks, plainTotal);
            const resExtract = extractFirstH264IdrFromTs(merged, false);
            if (resExtract.kind === "idr") {
              extracted = resExtract;
              abortedEarlyForIdr = true;
              reader.cancel().catch(() => {});
              try {
                ctrl.abort();
              } catch {}
              break;
            }
            if (resExtract.kind === "unsupported-codec") {
              abortedEarlyForIdr = true;
              reader.cancel().catch(() => {});
              try {
                ctrl.abort();
              } catch {}
              return { status: "unsupported-codec" };
            }
            if (resExtract.kind === "unsupported") {
              abortedEarlyForIdr = true;
              reader.cancel().catch(() => {});
              try {
                ctrl.abort();
              } catch {}
              return { status: "fallback" };
            }
          }

          if (rawTotal >= STREAM_MAX_FETCH_BYTES) {
            abortedEarlyForIdr = true;
            reader.cancel().catch(() => {});
            try {
              ctrl.abort();
            } catch {}
            break;
          }
        }
        if (step.done) {
          break;
        }
      }
    } finally {
      signal.removeEventListener("abort", onExternalAbort);
    }

    if (signal.aborted) {
      return { status: "aborted" };
    }

    if (!extracted && plainTotal > 0) {
      const merged = mergeByteChunks(plainChunks, plainTotal);
      const finalExtract = extractFirstH264IdrFromTs(
        merged,
        rawTotal < STREAM_MAX_FETCH_BYTES
      );
      if (finalExtract.kind === "unsupported-codec") {
        return { status: "unsupported-codec" };
      }
      if (finalExtract.kind === "idr") {
        extracted = finalExtract;
      }
    }

    if (!extracted) {
      return { status: "fallback" };
    }

    return decodeIdrToPreviewUrl(
      extracted,
      params.canvas,
      params.ctx,
      params.maxWidth,
      params.maxHeight,
      params.jpegQuality,
      signal,
      params.decoderSession
    );
  } catch (err: any) {
    if (signal.aborted) {
      return { status: "aborted" };
    }
    if (err?.name === "AbortError") {
      return abortedEarlyForIdr ? { status: "fallback" } : { status: "aborted" };
    }
    return abortedEarlyForIdr ? { status: "fallback" } : { status: "network-error" };
  }
}
