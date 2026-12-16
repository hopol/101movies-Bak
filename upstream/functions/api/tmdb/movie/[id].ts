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
      { status: 400, headers: { "Cache-Control": "no-store" } }
    );
  }

  if (!apiKey) {
    return Response.json(
      { error: "TMDB API key not configured" },
      { status: 503, headers: { "Cache-Control": "no-store" } }
    );
  }

  try {
    const details = await fetchMediaDetails("movie", id, apiKey);
    if (details?.success === false) {
      return Response.json(
        { error: "Not found" },
        { status: 404, headers: { "Cache-Control": "public, max-age=60, s-maxage=300" } }
      );
    }
    if (!details?.id) {
      return Response.json(
        { error: "TMDB details unavailable" },
        { status: 503, headers: { "Cache-Control": "no-store" } }
      );
    }
    const isPartial = isPartialMediaDetails(details);
    return Response.json(details, {
      headers: {
        "Cache-Control": isPartial
          ? "public, max-age=60, s-maxage=60"
          : "public, max-age=3600, s-maxage=86400, stale-while-revalidate=86400",
      },
    });
  } catch (err: any) {
    console.error(err);
    return Response.json(
      { error: "Failed to fetch movie details from TMDB" },
      { status: 500, headers: { "Cache-Control": "no-store" } }
    );
  }
};
