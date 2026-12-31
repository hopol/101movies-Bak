import type { DanmakuResponse, DanmakuTuple } from "../../src/types.js";

const DEFAULT_COLOR = "#ffffff";
const MAX_COMMENT_LENGTH = 80;
const MAX_COMMENT_TIME_SEC = 36_000;

export interface FetchDanmuParams {
  type: "movie" | "tv";
  title?: string;
  enTitle?: string;
  year?: string;
  seriesYear?: string;
  season?: number;
  episode?: number;
  danmuApiUrl: string;
}

export function getDanmuApiUrl(env?: Record<string, any>): string {
  const raw =
    typeof env?.DANMU_API_URL === "string"
      ? env.DANMU_API_URL
      : typeof process !== "undefined" && typeof process.env?.DANMU_API_URL === "string"
      ? process.env.DANMU_API_URL
      : "";
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  if (!/^https?:\/\/[^/\s]+/i.test(trimmed)) return "";
  return trimmed;
}

function pad2(n: number): string {
  const v = Math.max(1, Math.floor(n));
  return v < 10 ? `0${v}` : String(v);
}

function cleanTitleToken(raw?: string): string {
  return String(raw || "")
    .replace(/\s+/g, " ")
    .trim();
}

export function buildDanmuMatchFileNames(params: {
  type: "movie" | "tv";
  title?: string;
  enTitle?: string;
  year?: string;
  season?: number;
  episode?: number;
}): string[] {
  const candidates: string[] = [];
  const add = (value: string) => {
    const clean = value.replace(/\s+/g, " ").trim();
    if (clean && !candidates.includes(clean)) {
      candidates.push(clean);
    }
  };

  const title = cleanTitleToken(params.title);
  const enTitle = cleanTitleToken(params.enTitle);
  const yearMatch = String(params.year || "").match(/(19|20)\d{2}/);
  const year = yearMatch ? yearMatch[0] : "";

  if (params.type === "tv") {
    const season =
      typeof params.season === "number" && Number.isFinite(params.season) && params.season >= 1
        ? Math.floor(params.season)
        : 1;
    const episode =
      typeof params.episode === "number" && Number.isFinite(params.episode) && params.episode >= 1
        ? Math.floor(params.episode)
        : 1;
    const epTag = `S${pad2(season)}E${pad2(episode)}`;
    if (title) add(`${title} ${epTag}`);
    if (enTitle && enTitle.toLowerCase() !== title.toLowerCase()) {
      add(`${enTitle} ${epTag}`);
    }
    if (title && year) add(`${title} (${year}) ${epTag}`);
  } else {
    const hasDistinctEn = Boolean(
      enTitle && enTitle.toLowerCase() !== title.toLowerCase()
    );
    if (title) {
      add(year && !title.includes(".") ? `${title}.${year}` : title);
    }
    if (hasDistinctEn) {
      add(year && !enTitle.includes(".") ? `${enTitle}.${year}` : enTitle);
    }
    if (title) add(title);
    if (hasDistinctEn) add(enTitle);
  }

  return candidates;
}

const NEEDS_TEXT_CLEAN_RE =
  /[\u0000-\u001f\u007f\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]|^ | $|  /;
const EARLY_SAMPLE_THRESHOLD = 6000;

export function parseDanmuColor(rawColor: unknown): string {
  if (
    rawColor === "16777215" ||
    rawColor === "#ffffff" ||
    rawColor === "#FFFFFF"
  ) {
    return DEFAULT_COLOR;
  }
  if (typeof rawColor === "string") {
    const trimmed = rawColor.trim();
    if (/^#[0-9a-f]{6}$/i.test(trimmed)) {
      return trimmed.toLowerCase();
    }
  }
  const num = Number(rawColor);
  if (!Number.isFinite(num) || num < 0 || num > 0xffffff) {
    return DEFAULT_COLOR;
  }
  const hex = Math.floor(num).toString(16).padStart(6, "0");
  return `#${hex}`;
}

function sanitizeDanmuText(raw: unknown): string {
  if (
    typeof raw === "string" &&
    raw.length > 0 &&
    raw.length <= MAX_COMMENT_LENGTH &&
    !NEEDS_TEXT_CLEAN_RE.test(raw)
  ) {
    return raw;
  }
  return String(raw ?? "")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function downsampleEvenly<T>(items: T[], limit: number): T[] {
  if (items.length <= limit) return items;
  if (limit <= 0) return [];
  if (limit === 1) return [items[0]];
  const out: T[] = [];
  const step = (items.length - 1) / (limit - 1);
  let lastIdx = -1;
  for (let i = 0; i < limit; i++) {
    const idx = Math.min(items.length - 1, Math.round(i * step));
    if (idx !== lastIdx) {
      out.push(items[idx]);
      lastIdx = idx;
    }
  }
  return out;
}

function buildDanmuTupleAtIndex(
  rawComments: unknown[],
  i: number
): DanmakuTuple | null {
  const item = rawComments[i] as { p?: unknown; m?: unknown } | null;
  if (!item || typeof item !== "object") return null;

  const rawText = sanitizeDanmuText(item.m);
  if (!rawText || rawText.length > MAX_COMMENT_LENGTH) return null;

  const pVal = item.p;
  const pStr = typeof pVal === "string" ? pVal : String(pVal ?? "");
  const c1 = pStr.indexOf(",");
  const timeStr = c1 >= 0 ? pStr.slice(0, c1) : pStr;
  const timeSec = Number(timeStr);
  if (
    !Number.isFinite(timeSec) ||
    timeSec < 0 ||
    timeSec > MAX_COMMENT_TIME_SEC
  ) {
    return null;
  }

  let mode = 1;
  let color = DEFAULT_COLOR;
  if (c1 >= 0) {
    const c2 = pStr.indexOf(",", c1 + 1);
    const modeStr = c2 >= 0 ? pStr.slice(c1 + 1, c2) : pStr.slice(c1 + 1);
    // Keep only top-fixed (5) and scrolling (1); remap bottom-fixed (4) to scrolling
    // so bottom video controls and future English subtitles remain clear.
    mode = modeStr === "5" || Number(modeStr) === 5 ? 5 : 1;
    if (c2 >= 0) {
      const c3 = pStr.indexOf(",", c2 + 1);
      const colorStr = c3 >= 0 ? pStr.slice(c2 + 1, c3) : pStr.slice(c2 + 1);
      color = parseDanmuColor(colorStr);
    }
  }

  return [Math.round(timeSec * 100) / 100, mode, color, rawText];
}

export function normalizeDanmuComments(
  rawComments: unknown,
  maxPerSec = 5,
  maxTotal = 3000
): DanmakuTuple[] {
  if (
    !Array.isArray(rawComments) ||
    rawComments.length === 0 ||
    maxPerSec <= 0 ||
    maxTotal <= 0
  ) {
    return [];
  }

  const useEarlySampling = rawComments.length > EARLY_SAMPLE_THRESHOLD;
  const perSecCap = Math.max(
    maxPerSec + 2,
    Math.min(maxPerSec * 2, maxPerSec + 3)
  );
  const secBuckets = new Map<number, { n: number; idx: number[] }>();

  // Stage 1: cheap single pass parsing only timestamp so unsorted heavy payloads
  // can be evenly sampled per second before regex/color/string allocations.
  for (let i = 0; i < rawComments.length; i++) {
    const item = rawComments[i] as { p?: unknown; m?: unknown } | null;
    if (!item || typeof item !== "object") continue;
    const m = item.m;
    if (m === null || m === undefined || m === "") continue;

    const pVal = item.p;
    const pStr = typeof pVal === "string" ? pVal : String(pVal ?? "");
    const c1 = pStr.indexOf(",");
    const timeStr = c1 >= 0 ? pStr.slice(0, c1) : pStr;
    const timeSec = Number(timeStr);
    if (
      !Number.isFinite(timeSec) ||
      timeSec < 0 ||
      timeSec > MAX_COMMENT_TIME_SEC
    ) {
      continue;
    }

    const roundedTime = Math.round(timeSec * 100) / 100;
    const sec = Math.floor(roundedTime);
    let bucket = secBuckets.get(sec);
    if (!bucket) {
      bucket = { n: 1, idx: [i] };
      secBuckets.set(sec, bucket);
      continue;
    }

    bucket.n++;
    if (!useEarlySampling || bucket.idx.length < perSecCap) {
      bucket.idx.push(i);
    } else {
      // Deterministic Murmur3 fmix32 reservoir sampling across the entire second
      let h = (bucket.n ^ Math.imul(sec + 1, 0x9e3779b1)) >>> 0;
      h = Math.imul(h ^ (h >>> 16), 0x85ebca6b) >>> 0;
      h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35) >>> 0;
      const slot = ((h ^ (h >>> 16)) >>> 0) % bucket.n;
      if (slot < perSecCap) {
        bucket.idx[slot] = i;
      }
    }
  }

  if (secBuckets.size === 0) return [];

  // Stage 2: sort integer seconds and early-cap across timeline when still large.
  const secs = Array.from(secBuckets.keys()).sort((a, b) => a - b);
  const bucketed: DanmakuTuple[] = [];

  if (useEarlySampling) {
    let totalKept = 0;
    for (let s = 0; s < secs.length; s++) {
      totalKept += secBuckets.get(secs[s])!.idx.length;
    }
    if (totalKept > Math.ceil(maxTotal * 1.25)) {
      const flat: number[] = [];
      for (let s = 0; s < secs.length; s++) {
        const b = secBuckets.get(secs[s])!;
        const picked =
          b.idx.length > maxPerSec ? downsampleEvenly(b.idx, maxPerSec) : b.idx;
        for (let j = 0; j < picked.length; j++) {
          flat.push(picked[j]);
        }
      }
      const sampledIndices = downsampleEvenly(flat, Math.ceil(maxTotal * 1.15));
      let curSec = -1;
      let curGroup: DanmakuTuple[] = [];
      const flushGroup = () => {
        if (curGroup.length === 0) return;
        if (curGroup.length > 1) {
          curGroup.sort((a, b) => a[0] - b[0]);
        }
        const picked =
          curGroup.length > maxPerSec
            ? downsampleEvenly(curGroup, maxPerSec)
            : curGroup;
        for (let j = 0; j < picked.length; j++) {
          bucketed.push(picked[j]);
        }
        curGroup = [];
      };
      for (let j = 0; j < sampledIndices.length; j++) {
        const tuple = buildDanmuTupleAtIndex(rawComments, sampledIndices[j]);
        if (!tuple) continue;
        const sec = Math.floor(tuple[0]);
        if (sec !== curSec) {
          flushGroup();
          curSec = sec;
        }
        curGroup.push(tuple);
      }
      flushGroup();
      return bucketed.length > maxTotal
        ? downsampleEvenly(bucketed, maxTotal)
        : bucketed;
    }
  }

  for (let s = 0; s < secs.length; s++) {
    const idxList = secBuckets.get(secs[s])!.idx;
    const tuples: DanmakuTuple[] = [];
    for (let j = 0; j < idxList.length; j++) {
      const tuple = buildDanmuTupleAtIndex(rawComments, idxList[j]);
      if (tuple) tuples.push(tuple);
    }
    if (tuples.length === 0) continue;
    if (tuples.length > 1) {
      tuples.sort((a, b) => a[0] - b[0]);
    }
    const picked =
      tuples.length > maxPerSec ? downsampleEvenly(tuples, maxPerSec) : tuples;
    for (let j = 0; j < picked.length; j++) {
      bucketed.push(picked[j]);
    }
  }

  // Stage 3: final cap to maxTotal while preserving even timeline distribution.
  return bucketed.length > maxTotal
    ? downsampleEvenly(bucketed, maxTotal)
    : bucketed;
}

const DANDAN_SEARCH_MIRROR_URL =
  "https://api.danmaku.weeblify.app/ddp/v1";

export interface DandanSearchAnimeEntry {
  animeId?: number;
  animeTitle?: string;
  type?: string;
  episodeCount?: number;
  startDate?: string;
}

function stripDanmuSourceTags(rawTitle: string): {
  coreTitle: string;
  matchedYear: string;
} {
  let clean = String(rawTitle || "")
    .replace(/(?:【[^】]*】)?\s*from\s+.+$/i, "")
    .replace(/【[^】]*】$/g, "")
    .trim();
  let matchedYear = "";
  const yearMatch = clean.match(/[（(]((?:19|20)\d{2})[)）]\s*$/);
  if (yearMatch) {
    matchedYear = yearMatch[1];
    clean = clean.slice(0, yearMatch.index).trim();
  }
  return { coreTitle: clean, matchedYear };
}

function normalizeTitleToken(raw: string): string {
  return String(raw || "")
    .toLowerCase()
    .replace(/[\s:：·・\-—～~!\?！？()（）「」『』【】,.，。]+/g, "");
}

function parseCnOrAsciiNumber(raw: string): number | null {
  const s = String(raw || "").trim();
  if (!s) return null;
  if (/^\d+$/.test(s)) {
    const n = parseInt(s, 10);
    return Number.isFinite(n) && n > 0 ? n : null;
  }
  const map: Record<string, number> = {
    一: 1,
    二: 2,
    两: 2,
    三: 3,
    四: 4,
    五: 5,
    六: 6,
    七: 7,
    八: 8,
    九: 9,
    十: 10,
  };
  if (s in map) return map[s];
  if (s.startsWith("十") && s.length === 2 && s[1] in map) {
    return 10 + map[s[1]];
  }
  return null;
}

export function parseMatchedEpisodeNumber(episodeTitle: unknown): number | null {
  if (typeof episodeTitle !== "string" || !episodeTitle.trim()) return null;
  const clean = episodeTitle.replace(/【[^】]*】/g, " ").trim();
  const zh = clean.match(/第\s*0*(\d+)\s*[话集期回]/);
  if (zh) return parseInt(zh[1], 10);
  const en = clean.match(/(?:EP?|Episode)\s*0*(\d+)\b/i);
  if (en) return parseInt(en[1], 10);
  const numOnly = clean.match(/^0*(\d+)(?:\s|$)/);
  if (numOnly) return parseInt(numOnly[1], 10);
  return null;
}

export function isSuspiciousSeasonFallback(
  animeTitle: unknown,
  requestedSeason: number,
  seriesYear?: string,
  queryTitle?: string
): boolean {
  if (!Number.isFinite(requestedSeason) || requestedSeason < 2) return false;
  if (typeof animeTitle !== "string" || !animeTitle.trim()) return false;

  const { coreTitle, matchedYear } = stripDanmuSourceTags(animeTitle);
  if (!coreTitle) return false;

  const strippedFirstSeason = coreTitle
    .replace(/第\s*[1一]\s*[季期]/g, " ")
    .replace(/\b(?:Season|S)\s*0*1\b/gi, " ");

  const hasSequelHint =
    /(?:第\s*(?:[2-9]|\d{2,}|[二两三四五六七八九十]+)\s*[季期部]|\b(?:Season|S)\s*0*(?:[2-9]|\d{2,})\b|[ⅡⅢⅣⅤ]|\b(?:II|III|IV|V)\b|最终季|\bFinal\b|Part\s*\.?\s*[2-9]|第\s*(?:[2-9]|[二三四五六七八九十]+)\s*部分|后篇|后半|完结篇|[\u4e00-\u9fff]篇|\s+[2-9]$)/i.test(
      strippedFirstSeason
    );
  if (hasSequelHint) return false;

  const seriesYearMatch = String(seriesYear || "").match(/(19|20)\d{2}/);
  if (seriesYearMatch && matchedYear && matchedYear === seriesYearMatch[0]) {
    return true;
  }

  if (queryTitle) {
    const normCore = normalizeTitleToken(strippedFirstSeason);
    const normQuery = normalizeTitleToken(queryTitle);
    if (normCore && normQuery && normCore === normQuery) {
      return true;
    }
  }
  return false;
}

function matchesSeriesBaseTitle(coreTitle: string, queryTitle: string): boolean {
  const normQuery = normalizeTitleToken(queryTitle);
  const normCore = normalizeTitleToken(coreTitle);
  if (!normQuery || !normCore || !normCore.startsWith(normQuery)) {
    return false;
  }
  if (normCore.length === normQuery.length) {
    return true;
  }

  // Locate where the normalized query ends inside coreTitle to enforce word/clause boundary.
  const qChars = [...normQuery];
  let qi = 0;
  let cutIdx = 0;
  for (let i = 0; i < coreTitle.length && qi < qChars.length; i++) {
    const nch = normalizeTitleToken(coreTitle[i]);
    if (!nch) {
      cutIdx = i + 1;
      continue;
    }
    if (nch === qChars[qi]) {
      qi++;
      cutIdx = i + 1;
    } else if (nch.length > 1 && normQuery.slice(qi).startsWith(nch)) {
      qi += nch.length;
      cutIdx = i + 1;
    } else {
      break;
    }
  }
  const rest = coreTitle.slice(cutIdx);
  if (
    /^(?:$|[\s:：·・\-—～~!\?！？()（）「」『』【】第前中后完最ⅡⅢⅣⅤ0-9]|Part\b|Season\b|Final\b)/i.test(
      rest
    )
  ) {
    return true;
  }
  const prevChar = cutIdx > 0 ? coreTitle[cutIdx - 1] : "";
  return (
    Boolean(prevChar) &&
    !/[a-z0-9_]/i.test(prevChar) &&
    /^S\s*0*\d+\b/i.test(rest)
  );
}

function parseAnimeEntrySeason(coreTitle: string): {
  season: number;
  isFinal: boolean;
  isExplicit: boolean;
} {
  const zhMatch = coreTitle.match(
    /第\s*([0-9]+|[一二两三四五六七八九十]+)\s*[季期]/
  );
  if (zhMatch) {
    const n = parseCnOrAsciiNumber(zhMatch[1]);
    if (n) return { season: n, isFinal: false, isExplicit: true };
  }
  const enMatch = coreTitle.match(/\b(?:Season|S)\s*0*(\d+)\b/i);
  if (enMatch) {
    const n = parseInt(enMatch[1], 10);
    if (Number.isFinite(n) && n > 0) {
      return { season: n, isFinal: false, isExplicit: true };
    }
  }
  const romanMap: Record<string, number> = {
    "Ⅱ": 2,
    "Ⅲ": 3,
    "Ⅳ": 4,
    "Ⅴ": 5,
    II: 2,
    III: 3,
    IV: 4,
    V: 5,
  };
  const uniRoman = coreTitle.match(/[ⅡⅢⅣⅤ]/);
  if (uniRoman && uniRoman[0] in romanMap) {
    return { season: romanMap[uniRoman[0]], isFinal: false, isExplicit: true };
  }
  const asciiRoman = coreTitle.match(/\b(II|III|IV|V)\b/);
  if (asciiRoman && asciiRoman[1].toUpperCase() in romanMap) {
    return {
      season: romanMap[asciiRoman[1].toUpperCase()],
      isFinal: false,
      isExplicit: true,
    };
  }
  if (/最终季|Final\s*Season/i.test(coreTitle)) {
    return { season: 0, isFinal: true, isExplicit: false };
  }
  return { season: 1, isFinal: false, isExplicit: false };
}

function parseSubPartOrder(coreTitle: string): number {
  if (/完结篇/.test(coreTitle)) return 4;
  const partNum = coreTitle.match(/Part\s*\.?\s*([1-9])/i);
  if (partNum) return parseInt(partNum[1], 10);
  const zhPart = coreTitle.match(/第\s*([0-9一二三四五六七八九]+)\s*部分/);
  if (zhPart) return parseCnOrAsciiNumber(zhPart[1]) || 1;
  if (/后篇|后半|下篇|下卷/.test(coreTitle)) return 2;
  if (/中篇/.test(coreTitle)) return 1.5;
  if (/前篇|前半|上篇|上卷/.test(coreTitle)) return 1;
  return 1;
}

export function selectSplitCourMatchFromList(
  animes: DandanSearchAnimeEntry[],
  queryTitle: string,
  requestedSeason: number,
  requestedEpisode: number
): { animeTitle: string; localEpisode: number; fileName: string } | null {
  if (
    !Array.isArray(animes) ||
    animes.length === 0 ||
    !queryTitle.trim() ||
    !Number.isFinite(requestedSeason) ||
    requestedSeason < 1 ||
    !Number.isFinite(requestedEpisode) ||
    requestedEpisode < 1
  ) {
    return null;
  }

  const allowedTypes = new Set(["tvseries", "tvspecial", "web"]);
  const filtered: {
    coreTitle: string;
    episodeCount: number;
    startDate: string;
    seasonInfo: { season: number; isFinal: boolean; isExplicit: boolean };
    subOrder: number;
  }[] = [];

  for (const item of animes) {
    if (!item || typeof item.animeTitle !== "string") continue;
    const t = String(item.type || "").toLowerCase();
    if (!allowedTypes.has(t)) continue;
    const epCount = Number(item.episodeCount || 0);
    if (!Number.isFinite(epCount) || epCount <= 0) continue;

    const { coreTitle } = stripDanmuSourceTags(item.animeTitle);
    if (
      !coreTitle ||
      /中学校|学园|Q版|小剧场|总集篇|CHRONICLE|\bOVA\b|\bOAD\b|剧场版/i.test(
        coreTitle
      )
    ) {
      continue;
    }
    if (!matchesSeriesBaseTitle(coreTitle, queryTitle)) continue;

    filtered.push({
      coreTitle,
      episodeCount: Math.floor(epCount),
      startDate: String(item.startDate || ""),
      seasonInfo: parseAnimeEntrySeason(coreTitle),
      subOrder: parseSubPartOrder(coreTitle),
    });
  }

  if (filtered.length < 2) return null;

  let maxExplicitSeason = 1;
  for (const entry of filtered) {
    if (entry.seasonInfo.isExplicit && entry.seasonInfo.season > maxExplicitSeason) {
      maxExplicitSeason = entry.seasonInfo.season;
    }
  }

  const resolvedEntries = filtered.map((entry) => ({
    ...entry,
    season: entry.seasonInfo.isFinal
      ? maxExplicitSeason + 1
      : entry.seasonInfo.season,
  }));

  const byDateAndPart = (
    a: (typeof resolvedEntries)[number],
    b: (typeof resolvedEntries)[number]
  ) => {
    if (a.startDate && b.startDate && a.startDate !== b.startDate) {
      return a.startDate < b.startDate ? -1 : 1;
    }
    return a.subOrder - b.subOrder;
  };

  let targetList = resolvedEntries
    .filter((e) => e.season === requestedSeason)
    .sort(byDateAndPart);

  // Handle split-cour anime listed as "第二季" in DanDanPlay when TMDB groups all cours into Season 1
  if (
    requestedSeason === 1 &&
    targetList.length === 1 &&
    requestedEpisode > targetList[0].episodeCount
  ) {
    const allSorted = [...resolvedEntries].sort(byDateAndPart);
    const totalAll = allSorted.reduce((s, e) => s + e.episodeCount, 0);
    if (totalAll >= requestedEpisode) {
      targetList = allSorted;
    }
  }

  if (targetList.length === 0) return null;

  let remaining = Math.floor(requestedEpisode);
  for (const entry of targetList) {
    if (remaining <= entry.episodeCount) {
      const tagSeason = entry.seasonInfo.isExplicit
        ? entry.seasonInfo.season
        : 1;
      return {
        animeTitle: entry.coreTitle,
        localEpisode: remaining,
        fileName: `${entry.coreTitle} S${pad2(tagSeason)}E${pad2(remaining)}`,
      };
    }
    remaining -= entry.episodeCount;
  }

  return null;
}

async function resolveSplitCourCandidate(
  title: string,
  season: number,
  episode: number,
  deadline: number
): Promise<string | null> {
  const remaining = deadline - Date.now();
  if (remaining < 2_500) return null;

  try {
    const timeoutMs = Math.min(2_500, Math.max(1_200, remaining - 1_500));
    const searchUrl = `${DANDAN_SEARCH_MIRROR_URL}?path=${encodeURIComponent(
      `/v2/search/anime?keyword=${encodeURIComponent(title)}`
    )}`;
    const res = await fetch(searchUrl, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return null;
    }
    const json: any = await res.json();
    const animes = Array.isArray(json?.animes)
      ? (json.animes as DandanSearchAnimeEntry[])
      : [];
    const selected = selectSplitCourMatchFromList(animes, title, season, episode);
    return selected ? selected.fileName : null;
  } catch {
    return null;
  }
}

export async function fetchDanmuForMedia(
  params: FetchDanmuParams
): Promise<{ data: DanmakuResponse; hadError: boolean }> {
  const baseUrl = params.danmuApiUrl.trim().replace(/\/+$/, "");
  if (!baseUrl) {
    return { data: { comments: [] }, hadError: false };
  }

  const candidates = buildDanmuMatchFileNames(params).slice(0, 2);
  if (candidates.length === 0) {
    return { data: { comments: [] }, hadError: false };
  }

  const seasonNum =
    typeof params.season === "number" && Number.isFinite(params.season) && params.season >= 1
      ? Math.floor(params.season)
      : 1;
  const episodeNum =
    typeof params.episode === "number" && Number.isFinite(params.episode) && params.episode >= 1
      ? Math.floor(params.episode)
      : 1;

  const fetchMatchAndComments = async (
    fileName: string,
    deadline: number,
    allowSuspiciousHold: boolean
  ): Promise<{
    result?: { data: DanmakuResponse; hadError: boolean };
    heldBest?: any;
    suspiciousMismatch?: boolean;
    transientError?: boolean;
  }> => {
    const remainingForMatch = deadline - Date.now();
    if (remainingForMatch < 1_800) return {};

    const matchTimeout = Math.min(7_500, Math.max(2_000, remainingForMatch));
    const matchRes = await fetch(`${baseUrl}/api/v2/match`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({ fileName }),
      signal: AbortSignal.timeout(matchTimeout),
    });

    if (!matchRes.ok) {
      await matchRes.body?.cancel().catch(() => {});
      return {
        transientError:
          matchRes.status >= 500 ||
          matchRes.status === 429 ||
          matchRes.status === 402 ||
          matchRes.status === 403,
      };
    }

    const matchData: any = await matchRes.json();
    const matches = Array.isArray(matchData?.matches) ? matchData.matches : [];
    const best = matches.find(
      (m: any) =>
        m &&
        m.episodeId !== undefined &&
        m.episodeId !== null &&
        String(m.episodeId).trim() !== ""
    );
    if (!best) return {};

    if (allowSuspiciousHold && params.type === "tv") {
      const matchedEp = parseMatchedEpisodeNumber(best.episodeTitle);
      const confirmedWrongEpisode =
        matchedEp !== null &&
        ((seasonNum === 1 && matchedEp !== episodeNum) ||
          (episodeNum >= 2 && matchedEp < episodeNum));
      const episodeWrappedMismatch =
        matchedEp !== null && episodeNum >= 2 && matchedEp !== episodeNum;
      const suspiciousSeason = isSuspiciousSeasonFallback(
        best.animeTitle,
        seasonNum,
        params.seriesYear || params.year,
        params.title
      );
      if (
        confirmedWrongEpisode ||
        episodeWrappedMismatch ||
        suspiciousSeason
      ) {
        return {
          suspiciousMismatch: true,
          ...(confirmedWrongEpisode ? {} : { heldBest: best }),
        };
      }
    }

    return await fetchCommentsForMatch(best, deadline);
  };

  const fetchCommentsForMatch = async (
    best: any,
    deadline: number
  ): Promise<{
    result?: { data: DanmakuResponse; hadError: boolean };
    transientError?: boolean;
  }> => {
    const remainingForComment = deadline - Date.now();
    if (remainingForComment < 1_500) {
      return { transientError: true };
    }

    const episodeId = String(best.episodeId).trim();
    const matchedUrl = typeof best.url === "string" ? best.url.trim() : "";
    const commentEndpoint = /^https?:\/\//i.test(matchedUrl)
      ? `${baseUrl}/api/v2/comment?url=${encodeURIComponent(
          matchedUrl
        )}&format=json`
      : `${baseUrl}/api/v2/comment/${encodeURIComponent(
          episodeId
        )}?format=json`;
    const commentTimeout = Math.min(
      5_000,
      Math.max(2_000, remainingForComment)
    );
    const commentRes = await fetch(commentEndpoint, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(commentTimeout),
    });

    if (!commentRes.ok) {
      await commentRes.body?.cancel().catch(() => {});
      return {
        transientError:
          commentRes.status >= 500 ||
          commentRes.status === 429 ||
          commentRes.status === 404 ||
          commentRes.status === 402 ||
          commentRes.status === 403,
      };
    }

    const commentData: any = await commentRes.json();
    const rawComments = Array.isArray(commentData?.comments)
      ? commentData.comments
      : [];
    const normalized = normalizeDanmuComments(rawComments);

    const matchedTitle = [best.animeTitle, best.episodeTitle]
      .filter((part) => typeof part === "string" && part.trim())
      .join(" - ");

    return {
      result: {
        data: {
          comments: normalized,
          ...(matchedTitle ? { matchedTitle } : {}),
          totalRaw: rawComments.length,
        },
        hadError: false,
      },
    };
  };

  let hadError = false;
  let heldFallback: any = null;
  let sawSuspiciousMismatch = false;
  const deadline = Date.now() + 13_000;

  for (let i = 0; i < candidates.length; i++) {
    const remainingForCandidate = deadline - Date.now();
    if (i > 0 && remainingForCandidate < 3_000) {
      break;
    }
    try {
      const outcome = await fetchMatchAndComments(candidates[i], deadline, true);
      if (outcome.result) return outcome.result;
      if (outcome.suspiciousMismatch) {
        sawSuspiciousMismatch = true;
      }
      if (outcome.heldBest && !heldFallback) {
        heldFallback = outcome.heldBest;
      }
      if (outcome.transientError) {
        hadError = true;
        if (i === 0 && !sawSuspiciousMismatch) break;
      }
    } catch {
      hadError = true;
      if (i === 0) break;
    }
  }

  // Generic split-cour anime recovery (e.g. AoT S4 Part 2 / Final Chapters, Spy x Family Part 2)
  const cleanTitle = cleanTitleToken(params.title);
  if (
    params.type === "tv" &&
    cleanTitle &&
    !(hadError && !sawSuspiciousMismatch) &&
    (sawSuspiciousMismatch || episodeNum >= 10 || seasonNum >= 2)
  ) {
    try {
      const splitFileName = await resolveSplitCourCandidate(
        cleanTitle,
        seasonNum,
        episodeNum,
        deadline
      );
      if (splitFileName) {
        const splitOutcome = await fetchMatchAndComments(
          splitFileName,
          deadline,
          false
        );
        if (splitOutcome.result) return splitOutcome.result;
        if (splitOutcome.transientError) hadError = true;
      }
    } catch {
      hadError = true;
    }
  }

  if (heldFallback) {
    try {
      const fallbackOutcome = await fetchCommentsForMatch(heldFallback, deadline);
      if (fallbackOutcome.result) return fallbackOutcome.result;
      if (fallbackOutcome.transientError) hadError = true;
    } catch {
      hadError = true;
    }
  }

  return {
    data: { comments: [] },
    hadError,
  };
}
