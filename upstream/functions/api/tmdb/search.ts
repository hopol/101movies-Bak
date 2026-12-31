import {
  buildApiCacheHeaders,
  NO_STORE_CACHE_HEADERS,
} from "../../_shared/cacheHeaders";
import { isPersonExpandedSearch } from "../../_shared/tmdbPersonSearch";
import {
  computeSearchRelevance,
  getTmdbKey,
  searchTmdbWithVodAvailability,
} from "../../_shared/tmdbSearch";
import { configureVodSitesFromEnv } from "../../_shared/tvboxService";

export { computeSearchRelevance };

export const onRequestGet: PagesFunction = async (context) => {
  configureVodSitesFromEnv(context.env as Record<string, any>);
  const url = new URL(context.request.url);
  const query = url.searchParams.get("q")?.trim() || "";
  if (query.length > 80) {
    return Response.json(
      { error: "Query too long" },
      { status: 400, headers: NO_STORE_CACHE_HEADERS }
    );
  }
  const apiKey = getTmdbKey(context.env);

  if (!query || !apiKey) {
    return Response.json(
      { results: [] },
      { headers: buildApiCacheHeaders({ browser: 0, edge: 60, swr: 0, sie: 0 }) }
    );
  }

  try {
    const verified = await searchTmdbWithVodAvailability(
      query,
      apiKey,
      (context.env as any)?.CATALOG_DB
    );
    const hasResults = Array.isArray(verified) && verified.length > 0;
    return Response.json(
      { page: 1, results: verified },
      {
        headers: hasResults
          ? isPersonExpandedSearch(verified)
            ? buildApiCacheHeaders({
                browser: 3600,
                edge: 86400,
                swr: 86400,
                sie: 86400,
              })
            : buildApiCacheHeaders({
                browser: 1800,
                edge: 43200,
                swr: 86400,
                sie: 86400,
              })
          : buildApiCacheHeaders({ browser: 0, edge: 300, swr: 0, sie: 0 }),
      }
    );
  } catch (err: any) {
    console.error(err);
    return Response.json(
      { error: "Failed to fetch from TMDB" },
      { status: 500, headers: NO_STORE_CACHE_HEADERS }
    );
  }
};
