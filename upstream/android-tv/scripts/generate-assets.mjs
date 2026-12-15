import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Resvg } from "@cf-wasm/resvg";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const androidTvRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(androidTvRoot, "..");
const resRoot = path.join(androidTvRoot, "res");

// Exact tight-locked brutalist 101MOVIES vector glyph set from functions/_shared/ogCard.ts
const BRAND_GLYPHS = {
  "1": {
    w: 94,
    d: "M 44 0 L 94 0 L 94 160 L 44 160 L 44 52 L 2 52 L 2 20 C 22 17 35 10 44 0 Z",
  },
  "0": {
    w: 130,
    d: "M 65 -2 C 107 -2 130 22 130 64 L 130 96 C 130 138 107 162 65 162 C 23 162 0 138 0 96 L 0 64 C 0 22 23 -2 65 -2 Z M 65 38 C 50 38 45 46 45 62 L 45 98 C 45 114 50 122 65 122 C 80 122 85 114 85 98 L 85 62 C 85 46 80 38 65 38 Z",
  },
  M: {
    w: 164,
    d: "M 0 0 L 54 0 L 82 88 L 110 0 L 164 0 L 164 160 L 120 160 L 120 66 L 94 160 L 70 160 L 44 66 L 44 160 L 0 160 Z",
  },
  O: {
    w: 142,
    d: "M 71 -2 C 117 -2 142 25 142 78 L 142 82 C 142 135 117 162 71 162 C 25 162 0 135 0 82 L 0 78 C 0 25 25 -2 71 -2 Z M 71 39 C 53 39 46 49 46 76 L 46 84 C 46 111 53 121 71 121 C 89 121 96 111 96 84 L 96 76 C 96 49 89 39 71 39 Z",
  },
  V: {
    w: 136,
    d: "M 0 0 L 49 0 L 68 98 L 87 0 L 136 0 L 91 160 L 45 160 Z",
  },
  I: {
    w: 48,
    d: "M 0 0 L 48 0 L 48 160 L 0 160 Z",
  },
  E: {
    w: 110,
    d: "M 0 0 L 110 0 L 110 38 L 46 38 L 46 61 L 100 61 L 100 99 L 46 99 L 46 122 L 110 122 L 110 160 L 0 160 Z",
  },
  S: {
    w: 122,
    d: "M 116 48 L 72 48 C 71 39 67 34 58 34 C 49 34 44 38 44 45 C 44 53 51 56 72 60 C 103 66 122 79 122 110 C 122 144 98 162 60 162 C 21 162 0 144 0 109 L 45 109 C 46 120 51 126 62 126 C 72 126 78 121 78 113 C 78 104 71 101 51 97 C 20 91 2 78 2 48 C 2 14 25 -2 60 -2 C 95 -2 115 16 116 48 Z",
  },
};

const WORDMARK_GAPS = [1, 1, 2, 1, -7, -1, 2, 1, 0];

function buildWordmarkSvg(widthBox, heightBox, targetWidth) {
  const text = "101MOVIES";
  let cursorX = 0;
  const paths = [];
  for (let i = 0; i < text.length; i++) {
    const g = BRAND_GLYPHS[text[i]];
    paths.push(
      `<path d="${g.d}" transform="translate(${cursorX}, 0)" fill="#FFFFFF" fill-rule="evenodd"/>`
    );
    cursorX += g.w + (WORDMARK_GAPS[i] ?? 0);
  }
  const scale = targetWidth / cursorX;
  const renderedW = cursorX * scale;
  const renderedH = 160 * scale;
  const tx = (widthBox - renderedW) / 2;
  const ty = (heightBox - renderedH) / 2;
  return `<g transform="translate(${tx.toFixed(2)}, ${ty.toFixed(2)}) scale(${scale.toFixed(5)})">${paths.join("")}</g>`;
}

function buildTvBannerSvg(width, height) {
  const wordmark = buildWordmarkSvg(width, height, width * 0.62);
  return `
<svg width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" xmlns="http://www.w3.org/2000/svg">
  <rect width="${width}" height="${height}" fill="#000000"/>
  ${wordmark}
</svg>`.trim();
}

async function renderSvgToPng(svg, width, outFile) {
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  const resvg = await Resvg.async(svg, {
    fitTo: { mode: "width", value: width },
  });
  const pngBuffer = resvg.render().asPng();
  fs.writeFileSync(outFile, pngBuffer);
}

const faviconSvg = fs
  .readFileSync(path.join(repoRoot, "public", "favicon.svg"), "utf8")
  .replace(/#050505/gi, "#000000");

const iconTargets = [
  ["mipmap-mdpi", 48],
  ["mipmap-hdpi", 72],
  ["mipmap-xhdpi", 96],
  ["mipmap-xxhdpi", 144],
  ["mipmap-xxxhdpi", 192],
];

for (const [folder, size] of iconTargets) {
  await renderSvgToPng(faviconSvg, size, path.join(resRoot, folder, "ic_launcher.png"));
}

await renderSvgToPng(
  buildTvBannerSvg(320, 180),
  320,
  path.join(resRoot, "drawable-xhdpi", "tv_banner.png")
);
await renderSvgToPng(
  buildTvBannerSvg(640, 360),
  640,
  path.join(resRoot, "drawable-xxhdpi", "tv_banner.png")
);

console.log("Generated Android TV banners and launcher icons in", resRoot);
