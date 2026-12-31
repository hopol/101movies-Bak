import {
  type ApiCachePolicy,
  buildApiCacheHeaders,
} from "../_shared/cacheHeaders";

interface StatsEnv {
  CF_ANALYTICS_TOKEN?: string;
  CF_API_TOKEN?: string;
  CF_ZONE_ID?: string;
}

const STATS_QUERY = `query($zoneTag: string!, $since: Date!, $until: Date!, $dtSince: Time!, $dtUntil: Time!) {
  viewer {
    zones(filter: { zoneTag: $zoneTag }) {
      uniques7d: httpRequests1dGroups(
        limit: 1,
        filter: { date_geq: $since, date_leq: $until }
      ) {
        uniq { uniques }
      }
      daysPresent: httpRequests1dGroups(
        limit: 10,
        orderBy: [date_DESC],
        filter: { date_geq: $since, date_leq: $until }
      ) {
        dimensions { date }
      }
      viewsClean: httpRequestsAdaptiveGroups(
        limit: 1,
        filter: {
          datetime_geq: $dtSince,
          datetime_lt: $dtUntil,
          requestSource: "eyeball",
          clientRequestHttpMethodName: "GET",
          edgeResponseStatus: 200,
          edgeResponseContentTypeName: "html",
          verifiedBotCategory: "",
          userAgentBrowser_notin: ["Curl", "ChromeHeadless", "GoogleBot", "TwitterBot", "Facebook", "Instagram", "BingBot", "BaiduSpider", "YandexBot", "DuckDuckBot", "AppleBot"],
          AND: [
            { clientRequestPath_notlike: "%.%" },
            { clientRequestPath_notlike: "/api/%" },
            { clientRequestPath_notlike: "/assets/%" }
          ]
        }
      ) {
        count
      }
      spaViews: httpRequestsAdaptiveGroups(
        limit: 1,
        filter: {
          datetime_geq: $dtSince,
          datetime_lt: $dtUntil,
          requestSource: "eyeball",
          clientRequestHttpMethodName: "GET",
          edgeResponseStatus: 200,
          clientRequestPath: "/s/v.txt",
          verifiedBotCategory: "",
          userAgentBrowser_notin: ["Curl", "ChromeHeadless", "GoogleBot", "TwitterBot", "Facebook", "Instagram", "BingBot", "BaiduSpider", "YandexBot", "DuckDuckBot", "AppleBot"]
        }
      ) {
        count
      }
    }
  }
}`;

const STATS_FALLBACK_POLICY: ApiCachePolicy = {
  browser: 60,
  edge: 60,
  swr: 0,
  sie: 0,
};
const STATS_HIT_POLICY: ApiCachePolicy = {
  browser: 1800,
  edge: 3600,
  swr: 86400,
  sie: 86400,
};

function jsonStatsResponse(
  payload: Record<string, unknown>,
  cachePolicy: ApiCachePolicy
): Response {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...buildApiCacheHeaders(cachePolicy),
    },
  });
}

export const onRequestGet: PagesFunction<StatsEnv> = async ({ env }) => {
  const token = (env.CF_ANALYTICS_TOKEN || env.CF_API_TOKEN || "").trim();
  const zoneId = (env.CF_ZONE_ID || "").trim();
  if (!token || !zoneId) {
    return jsonStatsResponse(
      { views: 0, visitors: 0, days: 0 },
      STATS_FALLBACK_POLICY
    );
  }

  try {
    const now = new Date();
    const until = now.toISOString().slice(0, 10);
    const since = new Date(now.getTime() - 6 * 24 * 3600 * 1000)
      .toISOString()
      .slice(0, 10);
    const dtUntil = now.toISOString().replace(/\.\d{3}Z$/, "Z");
    const dtSince = new Date(now.getTime() - 7 * 24 * 3600 * 1000)
      .toISOString()
      .replace(/\.\d{3}Z$/, "Z");

    const res = await fetch("https://api.cloudflare.com/client/v4/graphql", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        query: STATS_QUERY,
        variables: { zoneTag: zoneId, since, until, dtSince, dtUntil },
      }),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return jsonStatsResponse(
        { views: 0, visitors: 0, days: 0 },
        STATS_FALLBACK_POLICY
      );
    }

    const json: any = await res.json();
    if (Array.isArray(json?.errors) && json.errors.length > 0) {
      return jsonStatsResponse(
        { views: 0, visitors: 0, days: 0 },
        STATS_FALLBACK_POLICY
      );
    }

    const zone = json?.data?.viewer?.zones?.[0];
    const daysPresent = Array.isArray(zone?.daysPresent)
      ? zone.daysPresent.length
      : 0;
    const visitors = Number(zone?.uniques7d?.[0]?.uniq?.uniques || 0);
    const views =
      Number(zone?.viewsClean?.[0]?.count || 0) +
      Number(zone?.spaViews?.[0]?.count || 0);
    if (views <= 0 && visitors <= 0) {
      return jsonStatsResponse(
        { views: 0, visitors: 0, days: 0 },
        STATS_FALLBACK_POLICY
      );
    }

    return jsonStatsResponse(
      {
        views,
        visitors,
        days: daysPresent,
        updatedAt: dtUntil,
      },
      STATS_HIT_POLICY
    );
  } catch {
    return jsonStatsResponse(
      { views: 0, visitors: 0, days: 0 },
      STATS_FALLBACK_POLICY
    );
  }
};
