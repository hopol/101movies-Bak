import {
  DANMU_EMPTY_TTL_MS,
  DANMU_HIT_TTL_MS,
  DANMU_SPARSE_THRESHOLD,
  DANMU_SPARSE_TTL_MS,
  buildDanmuCacheKey,
  readDanmuCache,
  writeDanmuCache,
} from "../_shared/danmuCache";
import { fetchDanmuForMedia, getDanmuApiUrl } from "../_shared/danmuService";
import { getTmdbKey } from "../_shared/tmdb";
import { getTmdbCandidateMetadata } from "../_shared/tvboxService";

const HIT_CACHE_CONTROL =
  "public, max-age=3600, s-maxage=604800, stale-while-revalidate=86400";
const EMPTY_CACHE_CONTROL =
  "public, max-age=1800, s-maxage=86400, stale-while-revalidate=86400";
const ERROR_CACHE_CONTROL = "public, max-age=30, s-maxage=60";
const STALE_CACHE_CONTROL = "public, max-age=600, s-maxage=3600";

function parsePositiveInt(raw: string | null): number | undefined {
  if (!raw) return undefined;
  const n = parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

function jsonPayloadResponse(
  payload: string,
  cacheControl: string,
  cacheTag: string
): Response {
  return new Response(payload, {
    status: 200,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": cacheControl,
      "X-Danmu-Cache": cacheTag,
    },
  });
}

export const onRequestGet: PagesFunction = async (context) => {
  const url = new URL(context.request.url);
  const id = url.searchParams.get("id")?.trim() || undefined;
  const type: "movie" | "tv" =
    url.searchParams.get("type") === "tv" ? "tv" : "movie";
  const clientTitle = url.searchParams.get("title")?.trim() || undefined;
  const clientEnTitle = url.searchParams.get("enTitle")?.trim() || undefined;
  const clientYear = url.searchParams.get("year")?.trim() || undefined;
  const season = parsePositiveInt(url.searchParams.get("season"));
  const episode = parsePositiveInt(url.searchParams.get("episode"));

  const env = context.env as Record<string, any>;
  const hasNumericId = Boolean(id && /^\d+$/.test(id));
  const cacheKey =
    hasNumericId || clientTitle || clientEnTitle
      ? buildDanmuCacheKey({
          id,
          type,
          title: clientTitle,
          enTitle: clientEnTitle,
          year: clientYear,
          season,
          episode,
        })
      : "";

  const cached = cacheKey ? await readDanmuCache(env, cacheKey) : null;
  if (cached && cached.isFresh) {
    return jsonPayloadResponse(
      cached.payload,
      cached.commentCount >= DANMU_SPARSE_THRESHOLD
        ? HIT_CACHE_CONTROL
        : EMPTY_CACHE_CONTROL,
      "D1-HIT"
    );
  }

  let title = clientTitle;
  let enTitle = clientEnTitle;
  let year = clientYear;
  let allowCacheWrite = Boolean(cacheKey);

  if (hasNumericId && id) {
    const tmdbKey = getTmdbKey(env);
    let resolvedCanonical = false;
    if (tmdbKey) {
      try {
        const meta = await getTmdbCandidateMetadata(type, id, tmdbKey);
        const canonicalEn =
          meta.primaryEnTitle ||
          meta.candidateTitles.find(
            (t) => /[a-z]/i.test(t) && !/[\u4e00-\u9fff]/.test(t)
          );
        const canonicalTitle =
          meta.primaryZhTitle || meta.primaryTitles?.[0] || canonicalEn;
        if (canonicalTitle || canonicalEn) {
          title = canonicalTitle;
          enTitle = canonicalEn;
          const seasonYear =
            type === "tv" && season
              ? meta.seasons?.find((s) => s.seasonNumber === season)?.airYear
              : undefined;
          year =
            (seasonYear ? String(seasonYear) : undefined) ||
            meta.releaseYear ||
            clientYear;
          resolvedCanonical = true;
        }
      } catch {}
    }
    if (!resolvedCanonical) {
      // Never persist unverified client-supplied titles under a shared numeric TMDB key
      allowCacheWrite = false;
    }
  }

  const canLookup = Boolean(title || enTitle);
  const danmuApiUrl = getDanmuApiUrl(env);
  if (!danmuApiUrl || !canLookup) {
    if (cached && cached.commentCount > 0) {
      return jsonPayloadResponse(cached.payload, STALE_CACHE_CONTROL, "D1-STALE");
    }
    return Response.json(
      { comments: [] },
      { headers: { "Cache-Control": "public, max-age=120, s-maxage=300" } }
    );
  }

  try {
    const { data, hadError } = await fetchDanmuForMedia({
      type,
      title,
      enTitle,
      year,
      season,
      episode,
      danmuApiUrl,
    });

    if (data.comments.length === 0) {
      if (cached && cached.commentCount > 0) {
        return jsonPayloadResponse(cached.payload, STALE_CACHE_CONTROL, "D1-STALE");
      }
      if (hadError) {
        return jsonPayloadResponse(
          JSON.stringify({ comments: [] }),
          ERROR_CACHE_CONTROL,
          "ERR-FALLBACK"
        );
      }
    }

    const payload = JSON.stringify(data);
    if (!hadError && allowCacheWrite && cacheKey) {
      const ttlMs =
        data.comments.length >= DANMU_SPARSE_THRESHOLD
          ? DANMU_HIT_TTL_MS
          : data.comments.length > 0
          ? DANMU_SPARSE_TTL_MS
          : DANMU_EMPTY_TTL_MS;
      const writePromise = writeDanmuCache(
        env,
        cacheKey,
        payload,
        data.comments.length,
        ttlMs
      );
      if (context.waitUntil) {
        try {
          context.waitUntil(writePromise);
        } catch {}
      } else {
        void writePromise;
      }
    }

    return jsonPayloadResponse(
      payload,
      data.comments.length >= DANMU_SPARSE_THRESHOLD
        ? HIT_CACHE_CONTROL
        : EMPTY_CACHE_CONTROL,
      "MISS"
    );
  } catch (err) {
    console.error("Failed to fetch danmu:", err);
    if (cached && cached.commentCount > 0) {
      return jsonPayloadResponse(cached.payload, STALE_CACHE_CONTROL, "D1-STALE");
    }
    return jsonPayloadResponse(
      JSON.stringify({ comments: [] }),
      ERROR_CACHE_CONTROL,
      "ERR-FALLBACK"
    );
  }
};
