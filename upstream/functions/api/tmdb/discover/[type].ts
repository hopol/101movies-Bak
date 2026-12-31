import {
  buildApiCacheHeaders,
  NO_STORE_CACHE_HEADERS,
} from "../../../_shared/cacheHeaders";
import {
  fetchTmdb,
  getRegionalCategoryConfig,
  getTmdbKey,
  isPartialTmdbList,
  isRegionalCategory,
  isValidGenreParam,
  resolveTmdbGenre,
} from "../../../_shared/tmdb";
import { configureVodSitesFromEnv } from "../../../_shared/tvboxService";

export const onRequestGet: PagesFunction = async (context) => {
  const typeParam = String(context.params.type || "");
  const type: "tv" | "movie" = typeParam === "tv" ? "tv" : "movie";
  const url = new URL(context.request.url);
  const currentYear = new Date().getUTCFullYear();
  const rawYear = url.searchParams.get("year")?.trim();
  const year = rawYear ? rawYear : String(currentYear);
  if (!/^(19|20)\d{2}$/.test(year)) {
    return Response.json(
      { error: "Invalid year" },
      { status: 400, headers: NO_STORE_CACHE_HEADERS }
    );
  }
  const genre = url.searchParams.get("genre")?.trim() || "";
  if (!isValidGenreParam(genre)) {
    return Response.json(
      { error: "Invalid genre" },
      { status: 400, headers: NO_STORE_CACHE_HEADERS }
    );
  }
  configureVodSitesFromEnv(context.env as Record<string, any>);
  const apiKey = getTmdbKey(context.env);

  const yearParam =
    type === "tv"
      ? `first_air_date_year=${encodeURIComponent(year)}`
      : `primary_release_year=${encodeURIComponent(year)}`;

  const genreLower = genre.toLowerCase();
  const regionalCfg = isRegionalCategory(genreLower)
    ? getRegionalCategoryConfig(genreLower, type)
    : null;
  let genreParam = "";
  if (regionalCfg) {
    genreParam = `&with_origin_country=${regionalCfg.originCountry}&with_original_language=${regionalCfg.originalLanguageParam}`;
    if (regionalCfg.withoutGenres) {
      genreParam += `&without_genres=${encodeURIComponent(regionalCfg.withoutGenres)}`;
    }
  } else if (genre && genre !== "all") {
    const resolvedGenre = resolveTmdbGenre(type, genre);
    genreParam = `&with_genres=${encodeURIComponent(resolvedGenre)}`;
  }

  const minVotes = regionalCfg ? regionalCfg.filterMinVotes : 3;
  const discoverMinVotes = regionalCfg ? regionalCfg.discoverMinVotes : 10;

  try {
    const data = await fetchTmdb(
      `/discover/${type}?sort_by=popularity.desc&vote_count.gte=${discoverMinVotes}&${yearParam}${genreParam}`,
      type,
      apiKey,
      minVotes,
      (context.env as any)?.CATALOG_DB
    );
    const hasResults = Array.isArray(data?.results) && data.results.length > 0;
    const isPartial = isPartialTmdbList(data);
    const isPastYear = Number(year) < currentYear;
    const cacheHeaders = !hasResults
      ? buildApiCacheHeaders({ browser: 0, edge: 60, swr: 0, sie: 0 })
      : isPartial
      ? buildApiCacheHeaders({ browser: 60, edge: 60, swr: 0, sie: 0 })
      : isPastYear
      ? buildApiCacheHeaders({
          browser: 3600,
          edge: 86400,
          swr: 86400,
          sie: 86400,
        })
      : type === "movie"
      ? buildApiCacheHeaders({
          browser: 1800,
          edge: 21600,
          swr: 86400,
          sie: 86400,
        })
      : buildApiCacheHeaders({
          browser: 1800,
          edge: 14400,
          swr: 86400,
          sie: 86400,
        });
    return Response.json(data, {
      headers: cacheHeaders,
    });
  } catch (err: any) {
    console.error(err);
    return Response.json(
      { error: "Failed to fetch from TMDB" },
      { status: 500, headers: NO_STORE_CACHE_HEADERS }
    );
  }
};
