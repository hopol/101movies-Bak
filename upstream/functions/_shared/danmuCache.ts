import { resolveSyncDb, type D1DatabaseLike, type SyncEnv } from "./syncService";

export const DANMU_HIT_TTL_MS = 14 * 24 * 60 * 60 * 1000;
export const DANMU_EMPTY_TTL_MS = 24 * 60 * 60 * 1000;
export const DANMU_SPARSE_TTL_MS = 24 * 60 * 60 * 1000;
export const DANMU_SPARSE_THRESHOLD = 50;
export const MAX_DANMU_CACHE_BYTES = 512_000;
export const DANMU_COMPRESS_MIN_BYTES = 512;
const DANMU_CLEANUP_INTERVAL_MS = 60 * 60 * 1000;
const DANMU_CLEANUP_BATCH_LIMIT = 500;
let lastDanmuCleanupAt = 0;

export interface DanmuCacheReadResult {
  payload: string;
  commentCount: number;
  isFresh: boolean;
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

function toUint8Array(raw: unknown): Uint8Array | null {
  if (raw instanceof Uint8Array) return raw;
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw);
  if (ArrayBuffer.isView(raw)) {
    return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  }
  if (Array.isArray(raw)) {
    const out = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) {
      const v = Number(raw[i]);
      if (!Number.isInteger(v) || v < 0 || v > 255) return null;
      out[i] = v;
    }
    return out;
  }
  return null;
}

function isGzipBytes(bytes: Uint8Array): boolean {
  return bytes.byteLength >= 18 && bytes[0] === 0x1f && bytes[1] === 0x8b;
}

export async function compressDanmuPayload(
  rawBytes: Uint8Array
): Promise<Uint8Array | null> {
  if (
    rawBytes.byteLength < DANMU_COMPRESS_MIN_BYTES ||
    typeof CompressionStream !== "function"
  ) {
    return null;
  }
  try {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(rawBytes);
        controller.close();
      },
    }).pipeThrough(
      new CompressionStream("gzip") as unknown as TransformStream<
        Uint8Array,
        Uint8Array
      >
    );
    const buf = await new Response(stream).arrayBuffer();
    const compressed = new Uint8Array(buf);
    return compressed.byteLength > 0 && compressed.byteLength < rawBytes.byteLength
      ? compressed
      : null;
  } catch {
    return null;
  }
}

export async function decompressDanmuPayload(
  raw: unknown
): Promise<string | null> {
  if (typeof raw === "string") {
    return raw || null;
  }
  const bytes = toUint8Array(raw);
  if (!bytes || !isGzipBytes(bytes) || typeof DecompressionStream !== "function") {
    return null;
  }
  try {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    }).pipeThrough(
      new DecompressionStream("gzip") as unknown as TransformStream<
        Uint8Array,
        Uint8Array
      >
    );
    const buf = await new Response(stream).arrayBuffer();
    const decoded = new TextDecoder("utf-8", {
      fatal: true,
      ignoreBOM: false,
    }).decode(buf);
    if (!decoded || decoded[0] !== "{") {
      return null;
    }
    return decoded;
  } catch {
    return null;
  }
}

function normalizeKeyToken(raw?: string): string {
  return String(raw || "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

export function buildDanmuCacheKey(params: {
  id?: string;
  type: "movie" | "tv";
  title?: string;
  enTitle?: string;
  year?: string;
  season?: number;
  episode?: number;
}): string {
  const id = String(params.id || "").trim();
  const season =
    typeof params.season === "number" &&
    Number.isFinite(params.season) &&
    params.season >= 1
      ? Math.floor(params.season)
      : 1;
  const episode =
    typeof params.episode === "number" &&
    Number.isFinite(params.episode) &&
    params.episode >= 1
      ? Math.floor(params.episode)
      : 1;

  if (/^\d+$/.test(id)) {
    return params.type === "tv"
      ? `tv:${id}:s${season}:e${episode}`
      : `movie:${id}`;
  }

  const title =
    normalizeKeyToken(params.title) || normalizeKeyToken(params.enTitle);
  const yearMatch = String(params.year || "").match(/(19|20)\d{2}/);
  const year = yearMatch ? yearMatch[0] : "";
  const base = `${params.type}:${title}:${year}`;
  return params.type === "tv" ? `${base}:s${season}:e${episode}` : base;
}

function getCacheDb(
  env: Record<string, unknown> | undefined,
  useReplica: boolean
): Pick<D1DatabaseLike, "prepare"> | null {
  try {
    return resolveSyncDb(
      { ...(env as SyncEnv), allowMemoryFallback: true },
      useReplica
    );
  } catch {
    return null;
  }
}

export async function readDanmuCache(
  env: Record<string, unknown> | undefined,
  cacheKey: string
): Promise<DanmuCacheReadResult | null> {
  if (!cacheKey) return null;
  const db = getCacheDb(env, true);
  if (!db) return null;
  try {
    const row = await db
      .prepare(
        "SELECT payload, comment_count, expires_at FROM danmu_cache WHERE cache_key = ? LIMIT 1"
      )
      .bind(cacheKey)
      .first<{
        payload?: unknown;
        comment_count?: unknown;
        expires_at?: unknown;
      }>();
    if (!row || row.payload === undefined || row.payload === null) {
      return null;
    }
    const payload = await decompressDanmuPayload(row.payload);
    if (!payload) {
      return null;
    }
    const expiresAt = Number(row.expires_at || 0);
    const commentCount = Number(row.comment_count || 0);
    return {
      payload,
      commentCount: Number.isFinite(commentCount) ? commentCount : 0,
      isFresh: Number.isFinite(expiresAt) && expiresAt > Date.now(),
    };
  } catch {
    return null;
  }
}

export async function writeDanmuCache(
  env: Record<string, unknown> | undefined,
  cacheKey: string,
  payload: string,
  commentCount: number,
  ttlMs: number
): Promise<void> {
  if (!cacheKey || !payload) {
    return;
  }
  const rawBytes = new TextEncoder().encode(payload);
  if (rawBytes.byteLength > MAX_DANMU_CACHE_BYTES) {
    return;
  }
  const db = getCacheDb(env, false);
  if (!db) return;
  const now = Date.now();
  const safeCount = Number.isFinite(commentCount)
    ? Math.max(0, Math.floor(commentCount))
    : 0;
  try {
    const compressed = await compressDanmuPayload(rawBytes);
    const isNativeD1 = Boolean((env as SyncEnv | undefined)?.DB);
    if (compressed) {
      if (isNativeD1) {
        await db
          .prepare(
            "INSERT OR REPLACE INTO danmu_cache (cache_key, payload, comment_count, expires_at, updated_at) VALUES (?, ?, ?, ?, ?)"
          )
          .bind(cacheKey, compressed, safeCount, now + ttlMs, now)
          .run();
      } else {
        await db
          .prepare(
            "INSERT OR REPLACE INTO danmu_cache (cache_key, payload, comment_count, expires_at, updated_at) VALUES (?, unhex(?), ?, ?, ?)"
          )
          .bind(cacheKey, bytesToHex(compressed), safeCount, now + ttlMs, now)
          .run();
      }
    } else {
      await db
        .prepare(
          "INSERT OR REPLACE INTO danmu_cache (cache_key, payload, comment_count, expires_at, updated_at) VALUES (?, ?, ?, ?, ?)"
        )
        .bind(cacheKey, payload, safeCount, now + ttlMs, now)
        .run();
    }

    if (now - lastDanmuCleanupAt >= DANMU_CLEANUP_INTERVAL_MS) {
      lastDanmuCleanupAt = now;
      try {
        await db
          .prepare(
            `DELETE FROM danmu_cache WHERE cache_key IN (SELECT cache_key FROM danmu_cache WHERE expires_at <= ? LIMIT ${DANMU_CLEANUP_BATCH_LIMIT})`
          )
          .bind(now)
          .run();
      } catch {
        // Non-fatal cleanup error
      }
    }
  } catch {
    // Non-fatal cache write error
  }
}
