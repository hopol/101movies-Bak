export interface ApiCachePolicy {
  browser: number;
  edge: number;
  swr?: number;
  sie?: number;
}

export const NO_STORE_CACHE_HEADERS = {
  "Cache-Control": "no-store",
  "Cloudflare-CDN-Cache-Control": "no-store",
} as const;

function toNonNegInt(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  return Math.max(0, Math.floor(value));
}

/**
 * Emits separate browser (`Cache-Control`) and edge (`Cloudflare-CDN-Cache-Control`)
 * cache headers without `s-maxage`/`must-revalidate`/`proxy-revalidate`, because
 * RFC 9111 §4.2.4 disables Cloudflare async `stale-while-revalidate` and
 * `stale-if-error` whenever those directives are present.
 */
export function buildApiCacheHeaders(
  policy: ApiCachePolicy
): Record<string, string> {
  const browser = toNonNegInt(policy.browser);
  const edge = toNonNegInt(policy.edge);
  const swr = toNonNegInt(policy.swr);
  const sie = toNonNegInt(policy.sie);

  const edgeParts = [`public`, `max-age=${edge}`];
  if (swr > 0) {
    edgeParts.push(`stale-while-revalidate=${swr}`);
  }
  edgeParts.push(`stale-if-error=${sie}`);

  return {
    "Cache-Control": `public, max-age=${browser}`,
    "Cloudflare-CDN-Cache-Control": edgeParts.join(", "),
  };
}

export function applyApiCacheHeaders(
  headers: Headers,
  policy: ApiCachePolicy
): void {
  const built = buildApiCacheHeaders(policy);
  headers.set("Cache-Control", built["Cache-Control"]);
  headers.set(
    "Cloudflare-CDN-Cache-Control",
    built["Cloudflare-CDN-Cache-Control"]
  );
}

export function setNoStoreCacheHeaders(headers: Headers): void {
  headers.set("Cache-Control", NO_STORE_CACHE_HEADERS["Cache-Control"]);
  headers.set(
    "Cloudflare-CDN-Cache-Control",
    NO_STORE_CACHE_HEADERS["Cloudflare-CDN-Cache-Control"]
  );
}
