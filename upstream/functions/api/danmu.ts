import {
  type ApiCachePolicy,
  buildApiCacheHeaders,
} from "../_shared/cacheHeaders";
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

const HIT_CACHE_POLICY: ApiCachePolicy = {
  browser: 3600,
  edge: 604800,
  swr: 86400,
  sie: 86400,
};
const EMPTY_CACHE_POLICY: ApiCachePolicy = {
  browser: 1800,
  edge: 86400,
  swr: 86400,
  sie: 86400,
};
const ERROR_CACHE_POLICY: ApiCachePolicy = {
  browser: 30,
  edge: 60,
  swr: 0,
  sie: 0,
};
const STALE_CACHE_POLICY: ApiCachePolicy = {
  browser: 600,
  edge: 3600,
  swr: 0,
  sie: 0,
};

function parsePositiveInt(raw: string | null): number | undefined {
  if (!raw) return undefined;
  const n = parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

function jsonPayloadResponse(
  payload: string,
  cachePolicy: ApiCachePolicy,
  cacheTag: string
): Response {
  return new Response(payload, {
    status: 200,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...buildApiCacheHeaders(cachePolicy),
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
        ? HIT_CACHE_POLICY
        : EMPTY_CACHE_POLICY,
      "D1-HIT"
    );
  }

  let title = clientTitle;
  let enTitle = clientEnTitle;
  let year = clientYear;
  let seriesYear = clientYear;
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
          seriesYear = meta.releaseYear || clientYear;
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
      return jsonPayloadResponse(cached.payload, STALE_CACHE_POLICY, "D1-STALE");
    }
    return Response.json(
      { comments: [] },
      {
        headers: buildApiCacheHeaders({
          browser: 120,
          edge: 300,
          swr: 0,
          sie: 0,
        }),
      }
    );
  }

  try {
    const { data, hadError } = await fetchDanmuForMedia({
      type,
      title,
      enTitle,
      year,
      seriesYear,
      season,
      episode,
      danmuApiUrl,
    });

    if (data.comments.length === 0) {
      if (cached && cached.commentCount > 0) {
        return jsonPayloadResponse(cached.payload, STALE_CACHE_POLICY, "D1-STALE");
      }
      if (hadError) {
        return jsonPayloadResponse(
          JSON.stringify({ comments: [] }),
          ERROR_CACHE_POLICY,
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
        ? HIT_CACHE_POLICY
        : EMPTY_CACHE_POLICY,
      "MISS"
    );
  } catch (err) {
    console.error("Failed to fetch danmu:", err);
    if (cached && cached.commentCount > 0) {
      return jsonPayloadResponse(cached.payload, STALE_CACHE_POLICY, "D1-STALE");
    }
    return jsonPayloadResponse(
      JSON.stringify({ comments: [] }),
      ERROR_CACHE_POLICY,
      "ERR-FALLBACK"
    );
  }
};
