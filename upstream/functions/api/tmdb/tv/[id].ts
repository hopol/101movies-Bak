import {
  buildApiCacheHeaders,
  NO_STORE_CACHE_HEADERS,
} from "../../../_shared/cacheHeaders";
import {
  fetchMediaDetails,
  getTmdbKey,
  isPartialMediaDetails,
} from "../../../_shared/tmdb";

export const onRequestGet: PagesFunction = async (context) => {
  const id = String(context.params.id || "");
  const apiKey = getTmdbKey(context.env);

  if (!id || !/^\d+$/.test(id)) {
    return Response.json(
      { error: "Invalid media ID" },
      { status: 400, headers: NO_STORE_CACHE_HEADERS }
    );
  }

  if (!apiKey) {
    return Response.json(
      { error: "TMDB API key not configured" },
      { status: 503, headers: NO_STORE_CACHE_HEADERS }
    );
  }

  try {
    const details = await fetchMediaDetails("tv", id, apiKey);
    if (details?.success === false) {
      return Response.json(
        { error: "Not found" },
        {
          status: 404,
          headers: buildApiCacheHeaders({
            browser: 60,
            edge: 300,
            swr: 0,
            sie: 0,
          }),
        }
      );
    }
    if (!details?.id) {
      return Response.json(
        { error: "TMDB details unavailable" },
        { status: 503, headers: NO_STORE_CACHE_HEADERS }
      );
    }
    const isPartial = isPartialMediaDetails(details);
    const tvStatus = String(details.status || "").trim().toLowerCase();
    const isEndedTv = tvStatus === "ended" || tvStatus === "canceled";
    return Response.json(details, {
      headers: isPartial
        ? buildApiCacheHeaders({ browser: 60, edge: 60, swr: 0, sie: 0 })
        : buildApiCacheHeaders({
            browser: 3600,
            edge: isEndedTv ? 86400 : 18000,
            swr: 86400,
            sie: 86400,
          }),
    });
  } catch (err: any) {
    console.error(err);
    return Response.json(
      { error: "Failed to fetch TV details from TMDB" },
      { status: 500, headers: NO_STORE_CACHE_HEADERS }
    );
  }
};
