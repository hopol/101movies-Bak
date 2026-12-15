import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

const APK_URL =
  process.env.TV_APK_URL ||
  "https://github.com/dexterchock/101movies/releases/latest/download/101movies-tv.apk";
const DIST_APK = path.join(repoRoot, "dist", "downloads", "101movies-tv.apk");
const LOCAL_FALLBACK_APK = path.join(
  repoRoot,
  "android-tv",
  "build",
  "101movies-tv-release.apk"
);

function isValidApkBuffer(buf) {
  return (
    buf.length >= 10_000 &&
    buf.length <= 5_000_000 &&
    buf[0] === 0x50 &&
    buf[1] === 0x4b &&
    buf[2] === 0x03 &&
    buf[3] === 0x04
  );
}

async function main() {
  fs.mkdirSync(path.dirname(DIST_APK), { recursive: true });

  try {
    const res = await fetch(APK_URL, {
      redirect: "follow",
      signal: AbortSignal.timeout(15_000),
      headers: { "User-Agent": "101movies-build/1.0" },
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (!isValidApkBuffer(buf)) {
      throw new Error(`Invalid APK payload (${buf.length} bytes)`);
    }
    fs.writeFileSync(DIST_APK, buf);
    console.log(
      `[fetch-tv-apk] Downloaded ${APK_URL} -> dist/downloads/101movies-tv.apk (${buf.length} bytes)`
    );
    return;
  } catch (err) {
    console.warn(
      `[fetch-tv-apk] Failed to fetch ${APK_URL}: ${err?.message || err}`
    );
  }

  if (fs.existsSync(LOCAL_FALLBACK_APK)) {
    const fallbackBuf = fs.readFileSync(LOCAL_FALLBACK_APK);
    if (isValidApkBuffer(fallbackBuf)) {
      fs.writeFileSync(DIST_APK, fallbackBuf);
      console.log(
        `[fetch-tv-apk] Copied local fallback -> dist/downloads/101movies-tv.apk (${fallbackBuf.length} bytes)`
      );
      return;
    }
  }

  console.warn(
    "[fetch-tv-apk] Warning: no release APK written to dist/downloads/101movies-tv.apk"
  );
}

await main();
