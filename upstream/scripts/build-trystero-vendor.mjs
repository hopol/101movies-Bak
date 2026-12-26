import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import * as esbuild from "esbuild";

const OUT_FILE = path.resolve("public/vendor/trystero-mqtt-0.27.0.min.js");

fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });

await esbuild.build({
  stdin: {
    contents: `export { joinRoom, getRelaySockets, defaultRelayUrls } from "@trystero-p2p/mqtt";\n`,
    resolveDir: process.cwd(),
    sourcefile: "trystero-mqtt-entry.js",
  },
  bundle: true,
  platform: "browser",
  conditions: ["browser", "import", "default"],
  mainFields: ["browser", "module", "main"],
  format: "iife",
  globalName: "__TrysteroMqtt",
  target: "es2020",
  minify: true,
  legalComments: "none",
  define: {
    "process.env.NODE_ENV": '"production"',
  },
  outfile: OUT_FILE,
});

const buf = fs.readFileSync(OUT_FILE);
const gz = zlib.gzipSync(buf, { level: 9 });
console.log(
  `Built ${path.relative(process.cwd(), OUT_FILE)}: ${buf.length} bytes (${(buf.length / 1024).toFixed(1)} KiB), gzip: ${gz.length} bytes (${(gz.length / 1024).toFixed(1)} KiB)`
);
