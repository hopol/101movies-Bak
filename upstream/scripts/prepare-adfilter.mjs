import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function loadChunkedGzipSecret(prefix, fallbackB64Env) {
  const chunks = [];
  for (let i = 1; i <= 9; i++) {
    const val = process.env[`${prefix}_${i}`];
    if (typeof val === "string" && val.trim().length > 0) {
      chunks.push(val.trim());
    } else {
      if (i === 1) {
        const hasLater = Array.from({ length: 8 }, (_, idx) => process.env[`${prefix}_${idx + 2}`])
          .some((v) => typeof v === "string" && v.trim().length > 0);
        if (hasLater) {
          throw new Error(`Missing ${prefix}_1 while later chunk env var is set`);
        }
      }
      break;
    }
  }

  if (chunks.length > 0) {
    const buf = Buffer.from(chunks.join(""), "base64");
    return zlib.gunzipSync(buf).toString("utf8");
  }

  if (fallbackB64Env) {
    const rawB64 = process.env[fallbackB64Env];
    if (typeof rawB64 === "string" && rawB64.trim().length > 0) {
      return Buffer.from(rawB64.trim(), "base64").toString("utf8");
    }
  }

  return null;
}

const overlays = [
  {
    name: "m3u8Filter",
    targetRel: "src/m3u8Filter.ts",
    prefix: "M3U8_FILTER_GZ",
    fallbackEnv: "M3U8_FILTER_SOURCE_B64",
    marker: "export function stripM3u8Ads",
  },
  {
    name: "tmdbSearch",
    targetRel: "functions/_shared/tmdbSearch.ts",
    prefix: "TMDB_SEARCH_GZ",
    fallbackEnv: null,
    marker: "export async function searchTmdbWithVodAvailability",
  },
  {
    name: "vodCatalog",
    targetRel: "functions/_shared/vodCatalog.ts",
    prefix: "VOD_CATALOG_GZ",
    fallbackEnv: null,
    marker: "export async function queryCatalogForAvailability",
  },
];

for (const overlay of overlays) {
  const source = loadChunkedGzipSecret(overlay.prefix, overlay.fallbackEnv);
  if (!source) continue;
  if (!source.includes(overlay.marker)) {
    throw new Error(
      `Invalid private ${overlay.name} payload: missing "${overlay.marker}"`
    );
  }
  const targetPath = path.resolve(repoRoot, overlay.targetRel);
  fs.writeFileSync(targetPath, source, "utf8");
  console.log(`[overlay] Applied private ${overlay.name} overlay`);
}
