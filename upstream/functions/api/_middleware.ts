import {
  applyApiCorsHeaders,
  buildForbiddenResponse,
  evaluateApiTokenGuard,
  evaluateSameOriginGuard,
  isAllowedOrigin,
  isBackupOrPreviewHost,
  isLocalDevHost,
  isOgApiPath,
  isVodProxyApiPath,
} from "../_shared/apiGuard";
import { configureVodSitesFromEnv } from "../_shared/tvboxService";
import {
  canFallbackToVodProxySignature,
  getVodProxySecretFingerprint,
  getVodProxySigningSecret,
  verifyVodProxySignatureDetailed,
} from "../_shared/vodProxySign";

const EDGE_CACHE_VERSION = "v10";
const REVALIDATION_LOCK_TTL_MS = 20_000;
const inflightRevalidations = new Map<string, number>();

function normalizeCacheKeyUrl(
  url: URL,
  resolveSecretFingerprint = ""
): string {
  const normalized = new URL(
    `https://api-cache.101movies.internal${url.pathname}`
  );
  normalized.searchParams.set("__ecv", EDGE_CACHE_VERSION);
  if (isBackupOrPreviewHost(url)) {
    normalized.searchParams.set("__host", url.hostname.toLowerCase());
  }
  if (resolveSecretFingerprint && url.pathname.includes("/vod/resolve")) {
    normalized.searchParams.set("__ps", resolveSecretFingerprint);
  }
  const sortedParams = Array.from(url.searchParams.entries())
    .filter(([k]) => k !== "_r" && k !== "tk")
    .sort((a, b) =>
      a[0] === b[0]
        ? a[1] < b[1]
          ? -1
          : a[1] > b[1]
          ? 1
          : 0
        : a[0] < b[0]
        ? -1
        : 1
    );
  for (const [k, v] of sortedParams) {
    normalized.searchParams.append(k, v);
  }
  return normalized.toString();
}

function parseCacheControlTtl(cc: string): {
  freshSec: number;
  swrSec: number;
} {
  const sMaxMatch = cc.match(/(?:^|,)\s*s-maxage=(\d+)/i);
  const maxMatch = cc.match(/(?:^|,)\s*max-age=(\d+)/i);
  const swrMatch = cc.match(/(?:^|,)\s*stale-while-revalidate=(\d+)/i);
  const freshSec = sMaxMatch
    ? Number(sMaxMatch[1])
    : maxMatch
    ? Number(maxMatch[1])
    : 0;
  const swrSec = swrMatch ? Number(swrMatch[1]) : 0;
  return {
    freshSec: Number.isFinite(freshSec) ? freshSec : 0,
    swrSec: Number.isFinite(swrSec) ? swrSec : 0,
  };
}

function clampClientCacheControlForHit(
  clientCc: string,
  cachedAtMs: number,
  freshTtlSec: number
): string {
  const ageSec = Math.max(0, Math.floor((Date.now() - cachedAtMs) / 1000));
  const remainingFresh = Math.max(0, freshTtlSec - ageSec);
  if (remainingFresh < 60) {
    return "public, max-age=0, s-maxage=0";
  }
  return clientCc
    .replace(/\bs-maxage=\d+/gi, `s-maxage=${remainingFresh}`)
    .replace(/\bmax-age=(\d+)/gi, (_, raw) => {
      const cur = Number(raw);
      return `max-age=${Number.isFinite(cur) ? Math.min(cur, remainingFresh) : remainingFresh}`;
    });
}

function applyDefaultCacheControl(headers: Headers, pathname: string): void {
  if (headers.get("Cache-Control")) return;
  if (pathname.includes("/tmdb/")) {
    headers.set(
      "Cache-Control",
      "public, max-age=1800, s-maxage=3600, stale-while-revalidate=86400"
    );
  } else if (pathname.includes("/vod/resolve")) {
    headers.set(
      "Cache-Control",
      "public, max-age=1800, s-maxage=3600, stale-while-revalidate=43200"
    );
  } else if (pathname.includes("/danmu")) {
    headers.set(
      "Cache-Control",
      "public, max-age=3600, s-maxage=604800, stale-while-revalidate=86400"
    );
  }
}

function buildEdgeCacheResponse(
  baseResponse: Response,
  outgoingHeaders: Headers
): Response | null {
  const clientCc = outgoingHeaders.get("Cache-Control") || "";
  const lowerCc = clientCc.toLowerCase();
  if (lowerCc.includes("no-store") || lowerCc.includes("private")) {
    return null;
  }

  const { freshSec, swrSec } = parseCacheControlTtl(clientCc);
  const storeHeaders = new Headers(outgoingHeaders);
  storeHeaders.delete("X-Cache-Status");
  storeHeaders.delete("Access-Control-Allow-Origin");
  storeHeaders.delete("Vary");

  // Store extended SWR entries cleanly so stale reads trigger async waitUntil revalidation
  // instead of a synchronous cold miss on Cloudflare's Cache API (which lacks native SWR).
  if (freshSec >= 300 && swrSec > 0) {
    storeHeaders.set("Cache-Control", `public, max-age=${freshSec + swrSec}`);
    storeHeaders.set("X-Cached-At", String(Date.now()));
    storeHeaders.set("X-Fresh-Ttl", String(freshSec));
    storeHeaders.set("X-Client-Cache-Control", clientCc);
  }

  return new Response(baseResponse.body, {
    status: baseResponse.status,
    statusText: baseResponse.statusText,
    headers: storeHeaders,
  });
}

export const onRequest: PagesFunction = async (context) => {
  const url = new URL(context.request.url);
  const isOg = isOgApiPath(url.pathname);
  const isVodProxy = isVodProxyApiPath(url.pathname);

  const signingSecret = getVodProxySigningSecret(
    context.env as Record<string, any>
  );

  let allowedCorsOrigin = url.origin;
  if (!isOg) {
    const requireSignal = isVodProxy || !isLocalDevHost(url);
    const guard = evaluateSameOriginGuard(context.request, url, requireSignal);
    if (!guard.allowed) {
      let fallbackOriginAllowed = false;
      if (isVodProxy && context.request.method === "GET") {
        fallbackOriginAllowed = canFallbackToVodProxySignature(
          context.request,
          url,
          isAllowedOrigin
        );
      }
      if (!fallbackOriginAllowed) {
        return buildForbiddenResponse(
          url,
          isVodProxy ? "origin-forbidden" : undefined
        );
      }
    } else {
      allowedCorsOrigin = guard.corsOrigin;
    }

    if (isVodProxy && context.request.method === "GET") {
      const fetchDest = (context.request.headers.get("Sec-Fetch-Dest") || "").toLowerCase();
      const fetchMode = (context.request.headers.get("Sec-Fetch-Mode") || "").toLowerCase();
      if (fetchDest === "document" || fetchMode === "navigate") {
        const navErr = buildForbiddenResponse(
          url,
          "document-navigation-forbidden",
          allowedCorsOrigin
        );
        navErr.headers.set("X-Content-Type-Options", "nosniff");
        navErr.headers.set("Content-Security-Policy", "default-src 'none'; sandbox");
        return navErr;
      }
      if (signingSecret) {
        const sigCheck = await verifyVodProxySignatureDetailed(
          url,
          signingSecret,
          true
        );
        if (!sigCheck.ok) {
          return buildForbiddenResponse(
            url,
            sigCheck.reason || "sig-invalid",
            allowedCorsOrigin
          );
        }
      } else if (!guard.allowed) {
        return buildForbiddenResponse(url, "origin-forbidden", allowedCorsOrigin);
      }
      ((context.data as Record<string, unknown>) ||= {}).vodProxyAuth = {
        allowedCorsOrigin,
        verified: true,
      };
    }
  }

  configureVodSitesFromEnv(context.env as Record<string, any>);

  if (context.request.method === "OPTIONS") {
    const optHeaders = new Headers({
      "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization, Range",
      "Access-Control-Max-Age": "86400",
      "X-Robots-Tag": "noindex, nofollow, noarchive",
    });
    applyApiCorsHeaders(optHeaders, isOg, allowedCorsOrigin);
    return new Response(null, {
      status: 204,
      headers: optHeaders,
    });
  }

  if (!isOg && !isVodProxy && !isLocalDevHost(url)) {
    const tokenGuard = evaluateApiTokenGuard(
      url,
      context.env as Record<string, any>
    );
    if (tokenGuard.enforced && !tokenGuard.allowed) {
      return buildForbiddenResponse(url, undefined, allowedCorsOrigin, true);
    }
  }

  const isGet = context.request.method === "GET";
  const isCacheableApiGet =
    isGet &&
    !isVodProxy &&
    !isOg &&
    !url.pathname.includes("/sync/") &&
    !url.pathname.includes("/party/");

  const bypassCacheRead = url.searchParams.has("_r");
  const cache = typeof caches !== "undefined" ? (caches as any).default : null;
  const resolveSecretFingerprint =
    isCacheableApiGet && url.pathname.includes("/vod/resolve") && signingSecret
      ? getVodProxySecretFingerprint(signingSecret)
      : "";
  const cacheUrl = isCacheableApiGet
    ? normalizeCacheKeyUrl(url, resolveSecretFingerprint)
    : "";
  const cacheKey = isCacheableApiGet
    ? new Request(cacheUrl, { method: "GET" })
    : null;

  if (cache && cacheKey && !bypassCacheRead) {
    try {
      const cached: Response | undefined = await cache.match(cacheKey);
      if (cached) {
        const cachedAt = Number(cached.headers.get("X-Cached-At") || 0);
        const freshTtl = Number(cached.headers.get("X-Fresh-Ttl") || 0);
        const clientCc = cached.headers.get("X-Client-Cache-Control");
        const isStale =
          freshTtl > 0 &&
          cachedAt > 0 &&
          (Date.now() - cachedAt) / 1000 > freshTtl;

        const outHeaders = new Headers(cached.headers);
        if (isStale) {
          outHeaders.set("Cache-Control", "public, max-age=0, s-maxage=0");
        } else if (clientCc) {
          outHeaders.set(
            "Cache-Control",
            cachedAt > 0 && freshTtl > 0
              ? clampClientCacheControlForHit(clientCc, cachedAt, freshTtl)
              : clientCc
          );
        }
        outHeaders.delete("X-Cached-At");
        outHeaders.delete("X-Fresh-Ttl");
        outHeaders.delete("X-Client-Cache-Control");
        outHeaders.set("X-Cache-Status", isStale ? "STALE" : "HIT");
        outHeaders.set("X-Robots-Tag", "noindex, nofollow, noarchive");
        applyApiCorsHeaders(outHeaders, isOg, allowedCorsOrigin);

        const now = Date.now();
        const lockUntil = inflightRevalidations.get(cacheUrl) || 0;
        if (isStale && context.waitUntil && lockUntil <= now) {
          if (inflightRevalidations.size > 200) {
            for (const [k, exp] of inflightRevalidations) {
              if (exp <= now) inflightRevalidations.delete(k);
            }
          }
          inflightRevalidations.set(cacheUrl, now + REVALIDATION_LOCK_TTL_MS);
          const revalidatePromise = (async () => {
            try {
              const freshRes = await context.next();
              if (freshRes.status !== 200) {
                await freshRes.body?.cancel().catch(() => {});
                return;
              }
              const freshHeaders = new Headers(freshRes.headers);
              applyApiCorsHeaders(freshHeaders, isOg, url.origin);
              applyDefaultCacheControl(freshHeaders, url.pathname);
              const { freshSec } = parseCacheControlTtl(
                freshHeaders.get("Cache-Control") || ""
              );
              // Do not overwrite good stale cache with short s-maxage=60 empty-result fallback responses
              if (freshSec < 300) {
                await freshRes.body?.cancel().catch(() => {});
                return;
              }
              const toStore = buildEdgeCacheResponse(freshRes, freshHeaders);
              if (toStore) {
                await cache.put(cacheKey, toStore);
              }
            } catch {
              // Keep stale cache intact on background refresh errors
            } finally {
              inflightRevalidations.delete(cacheUrl);
            }
          })();
          try {
            context.waitUntil(revalidatePromise);
          } catch {
            inflightRevalidations.delete(cacheUrl);
          }
        }

        return new Response(cached.body, {
          status: cached.status,
          statusText: cached.statusText,
          headers: outHeaders,
        });
      }
    } catch {}
  }

  if (!isCacheableApiGet) {
    const response = await context.next();
    const headers = new Headers(response.headers);
    headers.set("X-Robots-Tag", "noindex, nofollow, noarchive");
    applyApiCorsHeaders(headers, isOg, allowedCorsOrigin);
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }

  // Execute per-request without cross-request Promise sharing (workerd client aborts can strand shared Promises)
  const response = await context.next();
  const headers = new Headers(response.headers);
  headers.set("X-Robots-Tag", "noindex, nofollow, noarchive");
  applyApiCorsHeaders(headers, isOg, allowedCorsOrigin);

  if (response.status === 200) {
    headers.set("X-Cache-Status", "MISS");
    applyDefaultCacheControl(headers, url.pathname);
  }

  const body = await response.arrayBuffer();

  if (response.status === 200 && cache && cacheKey) {
    const { freshSec } = parseCacheControlTtl(
      headers.get("Cache-Control") || ""
    );
    // Do not let a ?_r= retry returning a short s-maxage=60 empty fallback overwrite good cache
    if (!(bypassCacheRead && freshSec < 300)) {
      const toStore = buildEdgeCacheResponse(
        new Response(body, {
          status: response.status,
          statusText: response.statusText,
        }),
        headers
      );
      if (toStore) {
        if (context.waitUntil) {
          try {
            context.waitUntil(cache.put(cacheKey, toStore));
          } catch {}
        } else {
          cache.put(cacheKey, toStore).catch(() => {});
        }
      }
    }
  }

  if (bypassCacheRead && response.status === 200) {
    headers.set("Cache-Control", "no-store");
  }

  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
};
