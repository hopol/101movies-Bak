import type { VodResolveResponse } from "../../src/types";

export const VOD_PROXY_SIGN_TTL_SEC = 72 * 3600;
export const VOD_PROXY_MAX_FUTURE_SKEW_SEC = 300;
export type VodProxyVerifyReason = "sig-missing" | "sig-expired" | "sig-invalid";
const SIGN_DOMAIN_PREFIX = "101movies:vod-proxy:v1:";

const textEncoder = new TextEncoder();

export type VodProxyMode = "full" | "manifest";

export interface VodProxySigner {
  exp: number;
  signExactUrl: (targetUrl: string, mode: VodProxyMode) => Promise<string>;
  signExactAuthQuery: (targetUrl: string, mode: VodProxyMode) => Promise<string>;
}

export function getVodProxySigningSecret(env?: Record<string, any>): string {
  const fromEnv =
    env?.VOD_PROXY_SECRET || env?.TMDB_API_KEY || env?.VOD_SITES_JSON || "";
  if (typeof fromEnv === "string" && fromEnv.trim()) {
    return fromEnv.trim();
  }
  const fromProcess =
    typeof process !== "undefined"
      ? process.env?.VOD_PROXY_SECRET ||
        process.env?.TMDB_API_KEY ||
        process.env?.VOD_SITES_JSON ||
        ""
      : "";
  return typeof fromProcess === "string" ? fromProcess.trim() : "";
}

export function getVodProxySecretFingerprint(secret: string): string {
  const trimmed = typeof secret === "string" ? secret.trim() : "";
  if (!trimmed) return "";
  let hash = 2166136261;
  for (let i = 0; i < trimmed.length; i++) {
    hash ^= trimmed.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `k${(hash >>> 0).toString(16)}`;
}

function getWebCrypto(): Crypto | undefined {
  return typeof crypto !== "undefined" ? crypto : (globalThis as any).crypto;
}

const HMAC_KEY_CACHE_MAX = 4;
const hmacKeyCache = new Map<string, CryptoKey>();

async function importHmacKey(secret: string): Promise<CryptoKey> {
  const cached = hmacKeyCache.get(secret);
  if (cached) return cached;
  const webCrypto = getWebCrypto()!;
  const key = await webCrypto.subtle.importKey(
    "raw",
    textEncoder.encode(`${SIGN_DOMAIN_PREFIX}${secret}`),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  if (hmacKeyCache.size >= HMAC_KEY_CACHE_MAX) {
    const oldestKey = hmacKeyCache.keys().next().value;
    if (oldestKey !== undefined) {
      hmacKeyCache.delete(oldestKey);
    }
  }
  hmacKeyCache.set(secret, key);
  return key;
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

async function computeHmacToken(
  key: CryptoKey,
  payload: string
): Promise<string> {
  const webCrypto = getWebCrypto()!;
  const sigBuf = await webCrypto.subtle.sign(
    "HMAC",
    key,
    textEncoder.encode(payload)
  );
  return bytesToBase64Url(new Uint8Array(sigBuf, 0, 16));
}

function timingSafeEqualStr(a: string, b: string): boolean {
  if (a.length !== b.length || a.length === 0) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export async function createVodProxySigner(
  signingSecret: string,
  exp?: number
): Promise<VodProxySigner | null> {
  const trimmed = typeof signingSecret === "string" ? signingSecret.trim() : "";
  if (!trimmed || !getWebCrypto()?.subtle) return null;

  const key = await importHmacKey(trimmed);
  const expSec =
    typeof exp === "number" && Number.isInteger(exp)
      ? exp
      : Math.floor(Date.now() / 1000) + VOD_PROXY_SIGN_TTL_SEC;
  const authCache = new Map<string, string>();

  const signExactAuthQuery = async (
    targetUrl: string,
    mode: VodProxyMode
  ): Promise<string> => {
    const cacheKey = `${mode}\n${targetUrl}`;
    const existing = authCache.get(cacheKey);
    if (existing !== undefined) return existing;
    const sig = await computeHmacToken(key, `${mode}\n${expSec}\nu:${targetUrl}`);
    const auth = `exp=${expSec}&sig=${sig}`;
    authCache.set(cacheKey, auth);
    return auth;
  };

  const signExactUrl = async (
    targetUrl: string,
    mode: VodProxyMode
  ): Promise<string> => {
    const auth = await signExactAuthQuery(targetUrl, mode);
    return `/api/vod/proxy?mode=${mode}&url=${encodeURIComponent(
      targetUrl
    )}&${auth}`;
  };

  return {
    exp: expSec,
    signExactUrl,
    signExactAuthQuery,
  };
}

function normalizeGrantUrl(rawUrl: string): string | null {
  const trimmed = typeof rawUrl === "string" ? rawUrl.trim() : "";
  if (!trimmed || !/^https?:\/\//i.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    const pathLower = parsed.pathname.toLowerCase();
    if (
      !pathLower.includes(".m3u8") &&
      (pathLower.endsWith(".ts") ||
        pathLower.endsWith(".m4s") ||
        pathLower.endsWith(".mp4") ||
        pathLower.endsWith(".aac") ||
        pathLower.endsWith(".mkv") ||
        pathLower.endsWith(".webm"))
    ) {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

export async function authorizeVodResolveResponse(
  resolved: VodResolveResponse,
  signingSecret: string
): Promise<VodResolveResponse> {
  if (!resolved?.sources?.length || !signingSecret?.trim()) {
    return resolved;
  }
  const signer = await createVodProxySigner(signingSecret);
  if (!signer) return resolved;

  const rawToNorm = new Map<string, string | null>();
  const uniqueUrls = new Set<string>();
  const collectUrl = (rawUrl: string) => {
    if (rawToNorm.has(rawUrl)) return;
    const norm = normalizeGrantUrl(rawUrl);
    rawToNorm.set(rawUrl, norm);
    if (norm) uniqueUrls.add(norm);
  };
  for (const src of resolved.sources) {
    for (const ep of src.episodes || []) {
      collectUrl(ep.url);
    }
    for (const season of src.seasons || []) {
      for (const ep of season.episodes || []) {
        collectUrl(ep.url);
      }
    }
  }

  if (uniqueUrls.size === 0) return resolved;

  const authMap = new Map<string, string>();
  await Promise.all(
    Array.from(uniqueUrls).map(async (u) => {
      authMap.set(u, await signer.signExactAuthQuery(u, "manifest"));
    })
  );

  const attachEp = <T extends { url: string; proxyAuth?: string }>(ep: T): T => {
    const norm = rawToNorm.get(ep.url);
    const proxyAuth = norm ? authMap.get(norm) : undefined;
    return proxyAuth ? { ...ep, proxyAuth } : ep;
  };

  return {
    ...resolved,
    sources: resolved.sources.map((src) => ({
      ...src,
      episodes: (src.episodes || []).map(attachEp),
      ...(src.seasons
        ? {
            seasons: src.seasons.map((season) => ({
              ...season,
              episodes: (season.episodes || []).map(attachEp),
            })),
          }
        : {}),
    })),
  };
}

export async function verifyVodProxySignatureDetailed(
  reqUrl: URL,
  signingSecret: string,
  manifestOnlyEnforced = false
): Promise<{ ok: boolean; reason?: VodProxyVerifyReason }> {
  const trimmedSecret =
    typeof signingSecret === "string" ? signingSecret.trim() : "";
  if (!trimmedSecret || !getWebCrypto()?.subtle) {
    return { ok: false, reason: "sig-invalid" };
  }

  const targetUrl = (reqUrl.searchParams.get("url") || "").trim();
  const sig = (reqUrl.searchParams.get("sig") || "").trim();
  const expRaw = (reqUrl.searchParams.get("exp") || "").trim();

  if (!targetUrl || !sig || !/^\d+$/.test(expRaw)) {
    return { ok: false, reason: "sig-missing" };
  }

  const exp = Number(expRaw);
  const nowSec = Math.floor(Date.now() / 1000);
  if (!Number.isInteger(exp) || exp < nowSec) {
    return { ok: false, reason: "sig-expired" };
  }
  if (exp > nowSec + VOD_PROXY_SIGN_TTL_SEC + VOD_PROXY_MAX_FUTURE_SKEW_SEC) {
    return { ok: false, reason: "sig-invalid" };
  }

  let targetParsed: URL;
  try {
    targetParsed = new URL(targetUrl);
  } catch {
    return { ok: false, reason: "sig-invalid" };
  }

  const effectiveMode: VodProxyMode =
    !manifestOnlyEnforced && reqUrl.searchParams.get("mode") === "full"
      ? "full"
      : "manifest";

  const key = await importHmacKey(trimmedSecret);

  const expectedRaw = await computeHmacToken(
    key,
    `${effectiveMode}\n${exp}\nu:${targetUrl}`
  );
  if (timingSafeEqualStr(sig, expectedRaw)) return { ok: true };

  const normalizedTarget = targetParsed.toString();
  if (normalizedTarget !== targetUrl) {
    const expectedNorm = await computeHmacToken(
      key,
      `${effectiveMode}\n${exp}\nu:${normalizedTarget}`
    );
    if (timingSafeEqualStr(sig, expectedNorm)) return { ok: true };
  }

  return { ok: false, reason: "sig-invalid" };
}

export async function verifyVodProxySignature(
  reqUrl: URL,
  signingSecret: string,
  manifestOnlyEnforced = false
): Promise<boolean> {
  const res = await verifyVodProxySignatureDetailed(
    reqUrl,
    signingSecret,
    manifestOnlyEnforced
  );
  return res.ok;
}

export function canFallbackToVodProxySignature(
  request: Request,
  url: URL,
  isAllowedOriginFn: (candidate: string, url: URL) => boolean
): boolean {
  const rawOrigin = request.headers.get("Origin");
  if (rawOrigin !== null) {
    const trimmedOrigin = rawOrigin.trim();
    // Sandboxed WebViews (Android/iOS) may send Origin: null; permit ONLY into HMAC sig verification
    if (
      trimmedOrigin.toLowerCase() !== "null" &&
      !isAllowedOriginFn(trimmedOrigin, url)
    ) {
      return false;
    }
  }

  const rawReferer = request.headers.get("Referer");
  if (rawReferer !== null) {
    const referer = rawReferer.trim();
    if (!referer) return false;
    try {
      const refOrigin = new URL(referer).origin;
      if (!isAllowedOriginFn(refOrigin, url)) {
        return false;
      }
    } catch {
      return false;
    }
  }

  return true;
}
