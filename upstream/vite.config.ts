import path from "path";
import * as esbuild from "esbuild";
import ts from "typescript";
import { defineConfig, Plugin } from "vite";

const VOD_API_VERSION = "17";
const TMDB_DETAILS_VERSION = "8";
const API_TOKEN = (
  process.env.API_TOKEN_CURRENT ||
  process.env.VITE_API_TOKEN ||
  ""
).trim();
const SITE_DOMAIN =
  (
    process.env.SITE_DOMAIN ||
    process.env.VITE_SITE_DOMAIN ||
    "101movies.cc"
  )
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/\/.*$/, "") || "101movies.cc";
const SITE_ORIGIN = `https://${SITE_DOMAIN}`;
const GUIDE_URL =
  (
    process.env.GUIDE_URL ||
    process.env.VITE_GUIDE_URL ||
    "https://101go.pages.dev"
  )
    .trim()
    .replace(/\/+$/, "") || "https://101go.pages.dev";
const GUIDE_HOST = (() => {
  try {
    return new URL(GUIDE_URL).hostname || "101go.pages.dev";
  } catch {
    return "101go.pages.dev";
  }
})();
const CONTACT_EMAIL =
  (
    process.env.CONTACT_EMAIL ||
    process.env.VITE_CONTACT_EMAIL ||
    `email@${SITE_DOMAIN}`
  ).trim() || `email@${SITE_DOMAIN}`;
const DISABLE_DOMAIN_MOVE_CARD =
  String(
    process.env.DISABLE_DOMAIN_MOVE_CARD ||
      process.env.VITE_DISABLE_DOMAIN_MOVE_CARD ||
      ""
  ).trim() === "1";
const STATIC_DATA_ORIGIN = (() => {
  const raw = (
    process.env.STATIC_DATA_ORIGIN ||
    process.env.VITE_STATIC_DATA_ORIGIN ||
    ""
  )
    .trim()
    .replace(/\/+$/, "");
  if (
    /^https:\/\/[^/\s]+$/i.test(raw) ||
    /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(raw)
  ) {
    return raw;
  }
  return "";
})();

function vodApiVersionHtmlPlugin(): Plugin {
  return {
    name: "vod-api-version-html",
    transformIndexHtml(html) {
      return html
        .replace(/__VOD_API_VERSION__/g, VOD_API_VERSION)
        .replace(/__TMDB_DETAILS_VERSION__/g, TMDB_DETAILS_VERSION)
        .replace(/"__API_TOKEN__"/g, JSON.stringify(API_TOKEN))
        .replace(/"__STATIC_DATA_ORIGIN__"/g, JSON.stringify(STATIC_DATA_ORIGIN))
        .replace(/__SITE_DOMAIN__/g, SITE_DOMAIN)
        .replace(/__SITE_ORIGIN__/g, SITE_ORIGIN);
    },
  };
}

// NOTE: DO NOT remove or switch to native <script type="module">. Samsung Tizen 4.0
// (Chromium 56) rejects modern module scripts/crossorigin attributes and requires a classic deferred IIFE.
function tizenClassicBundlePlugin(): Plugin {
  return {
    name: "tizen-classic-bundle",
    apply: "build",
    enforce: "post",
    transformIndexHtml(html) {
      return html
        .replace(
          /<script\s+type="module"\s+crossorigin\s+src="([^"]+)"><\/script>/g,
          '<script defer src="$1" onerror="window.__onBundleError&&window.__onBundleError(this)"></script>'
        )
        .replace(
          /<link\s+rel="stylesheet"\s+crossorigin\s+href="([^"]+)">/g,
          '<link rel="stylesheet" href="$1">'
        );
    },
  };
}

// Downlevel the bundled IIFE to pure ES5 so Tizen 3.0 (Chromium 47) parses without ES2015 syntax errors.
const ES5_TOP_SHIM =
  'try{if(typeof Object.getOwnPropertyDescriptors!=="function"){Object.getOwnPropertyDescriptors=function(o){if(o==null)throw new TypeError("Cannot convert undefined or null to object");var t=Object(o),r={},k=Object.getOwnPropertyNames(t);if(typeof Object.getOwnPropertySymbols==="function")k=k.concat(Object.getOwnPropertySymbols(t));for(var i=0;i<k.length;i++){var p=k[i],d=Object.getOwnPropertyDescriptor(t,p);if(d!==void 0)r[p]=d}return r}}}catch(e){};';

function tizenEs5DownlevelPlugin(): Plugin {
  return {
    name: "tizen-es5-downlevel",
    apply: "build",
    renderChunk(code, chunk) {
      if (!chunk.fileName.endsWith(".js")) return null;
      const transpiled = ts.transpileModule(code, {
        compilerOptions: {
          target: ts.ScriptTarget.ES5,
          module: ts.ModuleKind.None,
          allowJs: true,
          downlevelIteration: true,
          removeComments: true,
        },
      });
      const minified = esbuild.transformSync(ES5_TOP_SHIM + transpiled.outputText, {
        minify: true,
        target: "es5",
      });
      return { code: minified.code, map: null };
    },
  };
}

export default defineConfig(() => {
  return {
    define: {
      __VOD_API_VERSION__: JSON.stringify(VOD_API_VERSION),
      __TMDB_DETAILS_VERSION__: JSON.stringify(TMDB_DETAILS_VERSION),
      __API_TOKEN__: JSON.stringify(API_TOKEN),
      __SITE_DOMAIN__: JSON.stringify(SITE_DOMAIN),
      __SITE_ORIGIN__: JSON.stringify(SITE_ORIGIN),
      __GUIDE_URL__: JSON.stringify(GUIDE_URL),
      __GUIDE_HOST__: JSON.stringify(GUIDE_HOST),
      __CONTACT_EMAIL__: JSON.stringify(CONTACT_EMAIL),
      __DISABLE_DOMAIN_MOVE_CARD__: JSON.stringify(DISABLE_DOMAIN_MOVE_CARD),
      __STATIC_DATA_ORIGIN__: JSON.stringify(STATIC_DATA_ORIGIN),
    },
    plugins: [vodApiVersionHtmlPlugin(), tizenEs5DownlevelPlugin(), tizenClassicBundlePlugin()],
    resolve: {
      alias: {
        "@": path.resolve(__dirname, "."),
      },
    },
    build: {
      // NOTE: Samsung Tizen 4.0 / Chromium 56 requires es2015/chrome56 IIFE output (no dynamic ES chunks).
      target: ["chrome56", "es2015"],
      cssTarget: "chrome56",
      modulePreload: false,
      rollupOptions: {
        output: {
          format: "iife" as const,
          inlineDynamicImports: true,
        },
      },
    },
  };
});
