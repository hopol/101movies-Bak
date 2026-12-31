import {
  buildApiCacheHeaders,
  NO_STORE_CACHE_HEADERS,
} from "../../../_shared/cacheHeaders";
import {
  fetchTmdb,
  fetchTrendingRegion,
  getTmdbKey,
  isPartialTmdbList,
  isRegionalCategory,
  isValidGenreParam,
  resolveTmdbGenre,
} from "../../../_shared/tmdb";
import { configureVodSitesFromEnv } from "../../../_shared/tvboxService";

export const onRequestGet: PagesFunction = async (context) => {
  const url = new URL(context.request.url);
  const genre = url.searchParams.get("genre")?.trim() || "";
  if (!isValidGenreParam(genre)) {
    return Response.json(
      { error: "Invalid genre" },
      { status: 400, headers: NO_STORE_CACHE_HEADERS }
    );
  }
  const genreLower = genre.toLowerCase();
  configureVodSitesFromEnv(context.env as Record<string, any>);
  const catalogDb = (context.env as any)?.CATALOG_DB;
  const apiKey = getTmdbKey(context.env);

  if (isRegionalCategory(genreLower)) {
    if (!apiKey) {
      return Response.json(
        { results: [] },
        { headers: buildApiCacheHeaders({ browser: 0, edge: 60, swr: 0, sie: 0 }) }
      );
    }
    try {
      const results = await fetchTrendingRegion("movie", apiKey, genreLower, catalogDb);
      return Response.json(
        {
          page: 1,
          results,
          total_pages: 1,
          total_results: results.length,
        },
        {
          headers:
            results.length > 0
              ? isPartialTmdbList(results)
                ? buildApiCacheHeaders({ browser: 60, edge: 60, swr: 0, sie: 0 })
                : buildApiCacheHeaders({
                    browser: 1800,
                    edge: 21600,
                    swr: 86400,
                    sie: 86400,
                  })
              : buildApiCacheHeaders({ browser: 0, edge: 60, swr: 0, sie: 0 }),
        }
      );
    } catch (err: any) {
      console.error(err);
      return Response.json(
        { error: "Failed to fetch regional movies from TMDB" },
        { status: 500, headers: NO_STORE_CACHE_HEADERS }
      );
    }
  }

  try {
    let data;
    if (genre && genre !== "all") {
      const resolvedGenre = resolveTmdbGenre("movie", genre);
      data = await fetchTmdb(
        `/discover/movie?sort_by=popularity.desc&vote_count.gte=10&with_genres=${encodeURIComponent(
          resolvedGenre
        )}`,
        "movie",
        apiKey,
        3,
        catalogDb
      );
    } else {
      data = await fetchTmdb("/trending/movie/week", "movie", apiKey, 3, catalogDb);
    }
    const hasResults = Array.isArray(data?.results) && data.results.length > 0;
    return Response.json(data, {
      headers: hasResults
        ? isPartialTmdbList(data)
          ? buildApiCacheHeaders({ browser: 60, edge: 60, swr: 0, sie: 0 })
          : buildApiCacheHeaders({
              browser: 1800,
              edge: 21600,
              swr: 86400,
              sie: 86400,
            })
        : buildApiCacheHeaders({ browser: 0, edge: 60, swr: 0, sie: 0 }),
    });
  } catch (err: any) {
    console.error(err);
    return Response.json(
      { error: "Failed to fetch from TMDB" },
      { status: 500, headers: NO_STORE_CACHE_HEADERS }
    );
  }
};
