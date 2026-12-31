import {
  buildApiCacheHeaders,
  NO_STORE_CACHE_HEADERS,
} from "../../_shared/cacheHeaders";
import { getTmdbKey } from "../../_shared/tmdb";
import {
  configureVodSitesFromEnv,
  resolveStreamsForMedia,
} from "../../_shared/tvboxService";
import {
  authorizeVodResolveResponse,
  getVodProxySigningSecret,
} from "../../_shared/vodProxySign";

export const onRequestGet: PagesFunction = async (context) => {
  const url = new URL(context.request.url);
  const typeParam = url.searchParams.get("type");
  const type: "tv" | "movie" = typeParam === "tv" ? "tv" : "movie";
  const tmdbId = (url.searchParams.get("id") || "").trim();
  if (!/^\d+$/.test(tmdbId)) {
    return Response.json(
      { error: "Invalid TMDB id" },
      { status: 400, headers: NO_STORE_CACHE_HEADERS }
    );
  }
  const rawKeyword = url.searchParams.get("wd");
  const customKeyword = rawKeyword ? rawKeyword.slice(0, 80) : undefined;
  const seasonParam = url.searchParams.get("season");
  const parsedSeason = seasonParam ? parseInt(seasonParam, 10) : NaN;
  const seasonNumber =
    Number.isFinite(parsedSeason) && parsedSeason > 0 ? parsedSeason : undefined;
  const rawMode = url.searchParams.get("raw") === "1";
  const bypassCache = url.searchParams.has("_r");
  const disabledStr = (url.searchParams.get("disabled") || "").slice(0, 256);
  const disabledSiteIds = disabledStr
    ? disabledStr
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : [];

  configureVodSitesFromEnv(context.env as Record<string, any>);
  const apiKey = getTmdbKey(context.env);

  try {
    const resolved = await resolveStreamsForMedia({
      tmdbId,
      type,
      customKeyword,
      disabledSiteIds,
      tmdbApiKey: apiKey,
      seasonNumber,
      rawMode,
      bypassCache,
      catalogDb: (context.env as any)?.CATALOG_DB,
      waitUntil: (promise) => context.waitUntil(promise),
    });
    const hasSources = Array.isArray(resolved?.sources) && resolved.sources.length > 0;
    const isPastMovie =
      type === "movie" &&
      resolved?.releaseYear &&
      /^(19|20)\d{2}$/.test(resolved.releaseYear) &&
      Number(resolved.releaseYear) < new Date().getUTCFullYear();
    const cacheHeaders = rawMode
      ? resolved?.hadTransientErrors
        ? NO_STORE_CACHE_HEADERS
        : hasSources
        ? buildApiCacheHeaders({ browser: 300, edge: 600, swr: 0, sie: 0 })
        : buildApiCacheHeaders({ browser: 0, edge: 60, swr: 0, sie: 0 })
      : resolved?.hadTransientErrors
      ? NO_STORE_CACHE_HEADERS
      : !hasSources
      ? buildApiCacheHeaders({ browser: 0, edge: 60, swr: 0, sie: 0 })
      : resolved.isOngoing
      ? buildApiCacheHeaders({ browser: 600, edge: 3600, swr: 7200, sie: 7200 })
      : isPastMovie
      ? buildApiCacheHeaders({
          browser: 3600,
          edge: 64800,
          swr: 21600,
          sie: 21600,
        })
      : buildApiCacheHeaders({
          browser: 1800,
          edge: 43200,
          swr: 21600,
          sie: 21600,
        });
    const authorized = await authorizeVodResolveResponse(
      resolved,
      getVodProxySigningSecret(context.env as Record<string, any>)
    );
    return Response.json(authorized, {
      headers: cacheHeaders,
    });
  } catch (err: any) {
    console.error("Failed to resolve VOD streams:", err);
    return Response.json(
      { error: "Failed to resolve VOD streams" },
      { status: 500, headers: NO_STORE_CACHE_HEADERS }
    );
  }
};
