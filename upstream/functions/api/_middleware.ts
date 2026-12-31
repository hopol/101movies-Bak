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
  resolveSiteDomain,
} from "../_shared/apiGuard";
import {
  applyApiCacheHeaders,
  buildApiCacheHeaders,
  setNoStoreCacheHeaders,
} from "../_shared/cacheHeaders";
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

function isZoneCachedCustomDomain(
  url: URL,
  env?: Record<string, any>
): boolean {
  const host = url.hostname.toLowerCase();
  const domain = resolveSiteDomain(env);
  return host === domain || host === `www.${domain}`;
}

function normalizeCacheKeyUrl(
  url: URL,
  resolveSecretFingerprint = "",
  env?: Record<string, any>
): string {
  const normalized = new URL(
    `https://api-cache.101movies.internal${url.pathname}`
  );
  normalized.searchParams.set("__ecv", EDGE_CACHE_VERSION);
  if (isBackupOrPreviewHost(url, env)) {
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
  sieSec: number;
} {
  const sMaxMatch = cc.match(/(?:^|,)\s*s-maxage=(\d+)/i);
  const maxMatch = cc.match(/(?:^|,)\s*max-age=(\d+)/i);
  const swrMatch = cc.match(/(?:^|,)\s*stale-while-revalidate=(\d+)/i);
  const sieMatch = cc.match(/(?:^|,)\s*stale-if-error=(\d+)/i);
  const freshSec = sMaxMatch
    ? Number(sMaxMatch[1])
    : maxMatch
    ? Number(maxMatch[1])
    : 0;
  const swrSec = swrMatch ? Number(swrMatch[1]) : 0;
  const sieSec = sieMatch ? Number(sieMatch[1]) : 0;
  return {
    freshSec: Number.isFinite(freshSec) ? freshSec : 0,
    swrSec: Number.isFinite(swrSec) ? swrSec : 0,
    sieSec: Number.isFinite(sieSec) ? sieSec : 0,
  };
}

function parseCacheControlTtlFromHeaders(headers: Headers): {
  freshSec: number;
  swrSec: number;
  sieSec: number;
} {
  const cdnCc =
    headers.get("Cloudflare-CDN-Cache-Control") ||
    headers.get("CDN-Cache-Control") ||
    "";
  if (cdnCc.trim()) {
    return parseCacheControlTtl(cdnCc);
  }
  return parseCacheControlTtl(headers.get("Cache-Control") || "");
}

function clampBrowserCacheControl(
  clientCc: string,
  remainingFresh: number
): string {
  const hasLegacySMax = /\bs-maxage=\d+/i.test(clientCc);
  if (!hasLegacySMax) {
    return clientCc.replace(/\bmax-age=(\d+)/gi, (_, raw) => {
      const cur = Number(raw);
      return `max-age=${Number.isFinite(cur) ? Math.min(cur, remainingFresh) : remainingFresh}`;
    });
  }
  const maxMatch = clientCc.match(/(?:^|,)\s*max-age=(\d+)/i);
  const cur = maxMatch ? Number(maxMatch[1]) : remainingFresh;
  const browser = Number.isFinite(cur) ? Math.min(cur, remainingFresh) : remainingFresh;
  return `public, max-age=${browser}`;
}

function clampEdgeCacheControl(
  clientCc: string,
  clientCdnCc: string | null,
  remainingFresh: number
): string {
  if (clientCdnCc && clientCdnCc.trim()) {
    if (/\bmax-age=\d+/i.test(clientCdnCc)) {
      return clientCdnCc.replace(/\bmax-age=\d+/gi, `max-age=${remainingFresh}`);
    }
    return `public, max-age=${remainingFresh}, stale-if-error=0`;
  }
  const parsed = parseCacheControlTtl(clientCc);
  const sie = Math.min(parsed.swrSec, 21600);
  const parts = [`public`, `max-age=${remainingFresh}`];
  if (parsed.swrSec > 0) {
    parts.push(`stale-while-revalidate=${parsed.swrSec}`);
  }
  parts.push(`stale-if-error=${sie}`);
  return parts.join(", ");
}

function applyClampedHitCacheHeaders(
  outHeaders: Headers,
  clientCc: string | null,
  clientCdnCc: string | null,
  cachedAtMs: number,
  freshTtlSec: number
): void {
  const ageSec = Math.max(0, Math.floor((Date.now() - cachedAtMs) / 1000));
  const remainingFresh = Math.max(0, freshTtlSec - ageSec);
  if (remainingFresh < 60) {
    outHeaders.set("Cache-Control", "public, max-age=0");
    outHeaders.set(
      "Cloudflare-CDN-Cache-Control",
      "public, max-age=0, stale-if-error=0"
    );
    return;
  }
  const baseClientCc = clientCc || `public, max-age=${remainingFresh}`;
  outHeaders.set(
    "Cache-Control",
    clampBrowserCacheControl(baseClientCc, remainingFresh)
  );
  outHeaders.set(
    "Cloudflare-CDN-Cache-Control",
    clampEdgeCacheControl(baseClientCc, clientCdnCc, remainingFresh)
  );
}

function applyDefaultCacheControl(headers: Headers, pathname: string): void {
  if (
    headers.get("Cache-Control") ||
    headers.get("Cloudflare-CDN-Cache-Control")
  ) {
    return;
  }
  if (pathname.includes("/tmdb/")) {
    applyApiCacheHeaders(headers, {
      browser: 1800,
      edge: 3600,
      swr: 86400,
      sie: 86400,
    });
  } else if (pathname.includes("/vod/resolve")) {
    applyApiCacheHeaders(headers, {
      browser: 1800,
      edge: 3600,
      swr: 21600,
      sie: 21600,
    });
  } else if (pathname.includes("/danmu")) {
    applyApiCacheHeaders(headers, {
      browser: 3600,
      edge: 604800,
      swr: 86400,
      sie: 86400,
    });
  }
}

function buildEdgeCacheResponse(
  baseResponse: Response,
  outgoingHeaders: Headers
): Response | null {
  const clientCc = outgoingHeaders.get("Cache-Control") || "";
  const cdnCc =
    outgoingHeaders.get("Cloudflare-CDN-Cache-Control") ||
    outgoingHeaders.get("CDN-Cache-Control") ||
    "";
  const lowerCc = clientCc.toLowerCase();
  const lowerCdnCc = cdnCc.toLowerCase();
  if (
    lowerCc.includes("no-store") ||
    lowerCc.includes("private") ||
    lowerCdnCc.includes("no-store") ||
    lowerCdnCc.includes("private")
  ) {
    return null;
  }

  const { freshSec, swrSec } = parseCacheControlTtlFromHeaders(outgoingHeaders);
  const storeHeaders = new Headers(outgoingHeaders);
  storeHeaders.delete("X-Cache-Status");
  storeHeaders.delete("Access-Control-Allow-Origin");
  storeHeaders.delete("Vary");
  // Remove CDN-specific cache headers so caches.default honors our extended SWR TTL
  // instead of evicting entries at freshSec.
  storeHeaders.delete("Cloudflare-CDN-Cache-Control");
  storeHeaders.delete("CDN-Cache-Control");

  const storedTtl = freshSec >= 300 && swrSec > 0 ? freshSec + swrSec : freshSec;
  if (storedTtl > 0) {
    storeHeaders.set("Cache-Control", `public, max-age=${storedTtl}`);
    storeHeaders.set("X-Cached-At", String(Date.now()));
    storeHeaders.set("X-Fresh-Ttl", String(freshSec));
    if (clientCc) {
      storeHeaders.set("X-Client-Cache-Control", clientCc);
    }
    if (cdnCc) {
      storeHeaders.set("X-Client-Cdn-Cache-Control", cdnCc);
    }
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

  const env = context.env as Record<string, any>;
  const signingSecret = getVodProxySigningSecret(env);

  let allowedCorsOrigin = url.origin;
  if (!isOg) {
    const requireSignal = isVodProxy || !isLocalDevHost(url);
    const guard = evaluateSameOriginGuard(
      context.request,
      url,
      requireSignal,
      env
    );
    if (!guard.allowed) {
      let fallbackOriginAllowed = false;
      if (isVodProxy && context.request.method === "GET") {
        fallbackOriginAllowed = canFallbackToVodProxySignature(
          context.request,
          url,
          (candidate, reqUrl) => isAllowedOrigin(candidate, reqUrl, env)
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
  const hasZoneSwr = isZoneCachedCustomDomain(url, env);
  let hadStaleCacheEntry = false;
  const cache = typeof caches !== "undefined" ? (caches as any).default : null;
  const resolveSecretFingerprint =
    isCacheableApiGet && url.pathname.includes("/vod/resolve") && signingSecret
      ? getVodProxySecretFingerprint(signingSecret)
      : "";
  const cacheUrl = isCacheableApiGet
    ? normalizeCacheKeyUrl(url, resolveSecretFingerprint, env)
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
        const clientCdnCc = cached.headers.get("X-Client-Cdn-Cache-Control");
        const ageSec =
          cachedAt > 0 ? Math.max(0, Math.floor((Date.now() - cachedAt) / 1000)) : 0;
        const remainingFresh =
          freshTtl > 0 && cachedAt > 0 ? Math.max(0, freshTtl - ageSec) : 0;
        const isStale =
          freshTtl > 0 &&
          cachedAt > 0 &&
          (Date.now() - cachedAt) / 1000 > freshTtl;

        // On custom domains with Zone Cache async SWR (UPDATING), refresh synchronously
        // when caches.default is stale or nearly expired so Zone Cache + Smart Tiered Cache
        // receive fresh TTLs in one Worker wakeup instead of caching max-age=0 and waking twice.
        if (
          hasZoneSwr &&
          (isStale || (freshTtl > 0 && cachedAt > 0 && remainingFresh < 60))
        ) {
          await cached.body?.cancel().catch(() => {});
          hadStaleCacheEntry = true;
        } else {
          const outHeaders = new Headers(cached.headers);
          if (isStale) {
            outHeaders.set("Cache-Control", "public, max-age=0");
            outHeaders.set(
              "Cloudflare-CDN-Cache-Control",
              "public, max-age=0, stale-if-error=0"
            );
          } else if (cachedAt > 0 && freshTtl > 0) {
            applyClampedHitCacheHeaders(
              outHeaders,
              clientCc,
              clientCdnCc,
              cachedAt,
              freshTtl
            );
          } else if (clientCc || clientCdnCc) {
            const legacyParsed = buildApiCacheHeaders({
              browser: 0,
              edge: 0,
              swr: 0,
              sie: 0,
            });
            if (clientCc) {
              outHeaders.set(
                "Cache-Control",
                /\bs-maxage=\d+/i.test(clientCc)
                  ? `public, max-age=${Math.max(
                      0,
                      Number(clientCc.match(/(?:^|,)\s*max-age=(\d+)/i)?.[1] || 0)
                    )}`
                  : clientCc
              );
            } else {
              outHeaders.set("Cache-Control", legacyParsed["Cache-Control"]);
            }
            if (clientCdnCc) {
              outHeaders.set("Cloudflare-CDN-Cache-Control", clientCdnCc);
            }
          }
          outHeaders.delete("X-Cached-At");
          outHeaders.delete("X-Fresh-Ttl");
          outHeaders.delete("X-Client-Cache-Control");
          outHeaders.delete("X-Client-Cdn-Cache-Control");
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
                const { freshSec } = parseCacheControlTtlFromHeaders(freshHeaders);
                // Do not overwrite good stale cache with short edge max-age=60 empty-result fallback responses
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
    const { freshSec } = parseCacheControlTtlFromHeaders(headers);
    // Do not let a ?_r= retry or stale Zone refresh returning a short edge max-age=60 empty fallback overwrite good cache
    if (!((bypassCacheRead || hadStaleCacheEntry) && freshSec < 300)) {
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
    setNoStoreCacheHeaders(headers);
  }

  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
};
