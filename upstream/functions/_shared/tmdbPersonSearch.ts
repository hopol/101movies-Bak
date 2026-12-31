import {
  TMDB_BASE_URL,
  filterReleasedMedia,
  hasChineseChars,
} from "./tmdb.js";
import {
  hasJapaneseOrKoreanScript,
  isChineseTitle,
  setBoundedCache,
  toSimplifiedChinese,
} from "./tvboxService.js";

const personExpandedSearchSet = new WeakSet<object>();

export function markPersonExpandedSearch(results: unknown): void {
  if (results && typeof results === "object") {
    personExpandedSearchSet.add(results);
  }
}

export function isPersonExpandedSearch(results: unknown): boolean {
  return Boolean(
    results &&
      typeof results === "object" &&
      personExpandedSearchSet.has(results)
  );
}

const KANJI_TO_SIMP_MAP: Record<string, string> = {
  宮: "宫",
  駿: "骏",
  澤: "泽",
  龍: "龙",
  國: "国",
  廣: "广",
  邊: "边",
  櫻: "樱",
  誠: "诚",
  亞: "亚",
  東: "东",
  學: "学",
  華: "华",
  偉: "伟",
  傑: "杰",
  輝: "辉",
  榮: "荣",
  發: "发",
  聰: "聪",
  凱: "凯",
  貞: "贞",
  壽: "寿",
  義: "义",
  剛: "刚",
  靜: "静",
  島: "岛",
  豐: "丰",
  齊: "齐",
  齋: "斋",
  黑: "黑",
  繪: "绘",
  緒: "绪",
  凜: "凛",
  實: "实",
  遙: "遥",
  涼: "凉",
  陽: "阳",
  隆: "隆",
  慶: "庆",
  賢: "贤",
  勝: "胜",
  讓: "让",
  徹: "彻",
  達: "达",
  健: "健",
  鶴: "鹤",
  鳥: "鸟",
};

function foldPersonText(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    out += KANJI_TO_SIMP_MAP[ch] || ch;
  }
  return toSimplifiedChinese(out)
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[:：\s\-_'"’‘“”·•.,!?！？()（）*]/g, "")
    .trim();
}

export interface PersonCandidate {
  id: number;
  name: string;
  originalName: string;
  zhName?: string;
  enName?: string;
  popularity: number;
  knownForDepartment: string;
  knownForCount: number;
  knownForMaxVotes: number;
  bestRank: number;
  fromZh: boolean;
  fromEn: boolean;
}

export function extractPersonCandidatesFromMultiResponses(
  responses: PromiseSettledResult<any>[],
  configs: { isZh: boolean; url?: string }[]
): PersonCandidate[] {
  const byId = new Map<number, PersonCandidate>();

  responses.forEach((res, i) => {
    if (res.status !== "fulfilled" || !Array.isArray(res.value?.results)) {
      return;
    }
    const cfg = configs[i];
    if (!cfg) return;
    // Only consider page=1 search hits when ranking top intent
    if (cfg.url && /[?&]page=(?!1(?:&|$))\d+/.test(cfg.url)) {
      return;
    }
    const isZh = Boolean(cfg.isZh);
    const list = res.value.results;

    for (let rank = 0; rank < list.length; rank++) {
      const item = list[rank];
      if (!item || item.media_type !== "person" || item.adult === true) {
        continue;
      }
      if (typeof item.id !== "number" || !Number.isFinite(item.id) || item.id <= 0) {
        continue;
      }
      const rawName = String(item.name || "").trim();
      const rawOrig = String(item.original_name || "").trim();
      const pop = Math.max(0, Number(item.popularity) || 0);
      const knownFor = Array.isArray(item.known_for) ? item.known_for : [];
      let maxVotes = 0;
      for (const kf of knownFor) {
        const vc = Number(kf?.vote_count) || 0;
        if (vc > maxVotes) maxVotes = vc;
      }
      const dept = String(item.known_for_department || "").trim();

      let existing = byId.get(item.id);
      if (!existing) {
        existing = {
          id: item.id,
          name: rawName || rawOrig,
          originalName: rawOrig || rawName,
          popularity: pop,
          knownForDepartment: dept,
          knownForCount: knownFor.length,
          knownForMaxVotes: maxVotes,
          bestRank: rank,
          fromZh: isZh,
          fromEn: !isZh,
        };
        byId.set(item.id, existing);
      } else {
        if (pop > existing.popularity) existing.popularity = pop;
        if (!existing.knownForDepartment && dept) {
          existing.knownForDepartment = dept;
        }
        if (knownFor.length > existing.knownForCount) {
          existing.knownForCount = knownFor.length;
        }
        if (maxVotes > existing.knownForMaxVotes) {
          existing.knownForMaxVotes = maxVotes;
        }
        if (rank < existing.bestRank) existing.bestRank = rank;
        if (isZh) existing.fromZh = true;
        else existing.fromEn = true;
      }

      if (rawName) {
        if (isChineseTitle(rawName)) {
          existing.zhName = toSimplifiedChinese(rawName);
        } else if (!existing.enName && (!isZh || !hasJapaneseOrKoreanScript(rawName))) {
          existing.enName = rawName;
        }
      }
      if (rawOrig && isChineseTitle(rawOrig) && !existing.zhName) {
        existing.zhName = toSimplifiedChinese(rawOrig);
      }
    }
  });

  return Array.from(byId.values());
}

function isExactTitleCollision(
  item: any,
  query: string,
  cleanQuery: string
): boolean {
  const qFold = foldPersonText(query);
  const cFold = foldPersonText(cleanQuery);
  if (!qFold && !cFold) return false;
  const titles = [
    item?.title,
    item?.name,
    item?.zh_title,
    item?.original_title,
    item?.original_name,
  ]
    .filter(Boolean)
    .map((t) => foldPersonText(String(t)));
  return titles.some((t) => (qFold && t === qFold) || (cFold && t === cFold));
}

export function shouldExpandPersonCandidate(
  person: PersonCandidate,
  query: string,
  cleanQuery: string,
  titleCandidates: any[]
): boolean {
  if (!person || person.id <= 0) return false;
  const qFold = foldPersonText(query);
  const cFold = foldPersonText(cleanQuery);
  if (qFold.length < 2 && cFold.length < 2) return false;

  // Credibility gate: avoid expanding obscure/random name collisions
  if (person.popularity < 2.0 && person.knownForCount < 2) {
    return false;
  }

  const candidateNames = [
    person.name,
    person.originalName,
    person.zhName,
    person.enName,
  ]
    .filter(Boolean)
    .map((n) => foldPersonText(String(n)));

  const nameExactMatch = candidateNames.some(
    (n) => (qFold && n === qFold) || (cFold && n === cFold)
  );

  const hasIconicExactTitleMatch = titleCandidates.some((item) => {
    const votes = Number(item?.vote_count) || 0;
    const genres = Array.isArray(item?.genre_ids) ? item.genre_ids : [];
    return (
      votes >= 150 &&
      !genres.includes(99) &&
      isExactTitleCollision(item, query, cleanQuery)
    );
  });

  if (nameExactMatch) {
    return !(hasIconicExactTitleMatch && person.popularity < 15);
  }

  // Chinese queries for foreign names (e.g. 宫崎骏, 汤姆克鲁斯, 诺兰) often match
  // TMDB `also_known_as` while returning English `name` at rank 0..1.
  if (person.bestRank <= 1 && !hasIconicExactTitleMatch) {
    return true;
  }

  const strongTitleCount = titleCandidates.filter(
    (item) => (Number(item?.vote_count) || 0) >= 25
  ).length;
  if (
    !hasIconicExactTitleMatch &&
    (titleCandidates.length < 3 || strongTitleCount === 0) &&
    person.bestRank <= 3 &&
    person.popularity >= 3.0
  ) {
    return true;
  }

  return false;
}

export function pickPrimaryPersonCandidate(
  personCandidates: PersonCandidate[],
  query: string,
  cleanQuery: string,
  titleCandidates: any[]
): PersonCandidate | null {
  const eligible = personCandidates.filter((p) =>
    shouldExpandPersonCandidate(p, query, cleanQuery, titleCandidates)
  );
  if (eligible.length === 0) return null;

  const qFold = foldPersonText(query);
  const cFold = foldPersonText(cleanQuery);

  eligible.sort((a, b) => {
    const exactA = [a.name, a.originalName, a.zhName, a.enName]
      .filter(Boolean)
      .some((n) => {
        const fn = foldPersonText(String(n));
        return fn === qFold || (cFold && fn === cFold);
      })
      ? 1
      : 0;
    const exactB = [b.name, b.originalName, b.zhName, b.enName]
      .filter(Boolean)
      .some((n) => {
        const fn = foldPersonText(String(n));
        return fn === qFold || (cFold && fn === cFold);
      })
      ? 1
      : 0;
    if (exactA !== exactB) return exactB - exactA;
    if (Math.abs(b.popularity - a.popularity) > 1.5) {
      return b.popularity - a.popularity;
    }
    return a.bestRank - b.bestRank;
  });

  return eligible[0];
}

export interface CompactPersonCredit {
  id: number;
  media_type: "movie" | "tv";
  title?: string;
  name?: string;
  zh_title?: string;
  original_title?: string;
  original_name?: string;
  original_language?: string;
  origin_country?: string[];
  poster_path?: string | null;
  backdrop_path?: string | null;
  release_date?: string;
  first_air_date?: string;
  vote_average: number;
  vote_count: number;
  popularity: number;
  genre_ids: number[];
  overview?: string;
  character?: string;
  order?: number;
  episode_count?: number;
  job?: string;
  department?: string;
}

export interface CompactPersonCredits {
  cast: CompactPersonCredit[];
  crew: CompactPersonCredit[];
}

const PERSON_CREDITS_MEM_TTL_MS = 15 * 60 * 1000;
const PERSON_CREDITS_EDGE_TTL_SEC = 86400;
const PERSON_CREDITS_PARTIAL_EDGE_TTL_SEC = 600;
const PERSON_CREDITS_CACHE_PREFIX =
  "https://api-cache.101movies.internal/__ecv=v10/person-credits/";
const personCreditsMemCache = new Map<
  number,
  { credits: CompactPersonCredits; expiresAt: number }
>();

function compactCreditEntry(
  raw: any,
  zhTitleMap: Map<string, string>
): CompactPersonCredit | null {
  if (!raw || typeof raw.id !== "number" || raw.adult === true) return null;
  if (raw.media_type !== "movie" && raw.media_type !== "tv") return null;
  const key = `${raw.media_type}:${raw.id}`;
  const isMovie = raw.media_type === "movie";
  const rawTitle = String(raw.title || raw.name || "").trim();
  const zhTitle =
    zhTitleMap.get(key) ||
    (isChineseTitle(rawTitle) ? toSimplifiedChinese(rawTitle) : undefined);
  const enTitle = rawTitle || String(raw.original_title || raw.original_name || "").trim();

  return {
    id: raw.id,
    media_type: raw.media_type,
    title: isMovie ? enTitle || undefined : undefined,
    name: !isMovie ? enTitle || undefined : undefined,
    zh_title: zhTitle,
    original_title: isMovie ? raw.original_title : undefined,
    original_name: !isMovie ? raw.original_name : undefined,
    original_language: raw.original_language,
    origin_country: Array.isArray(raw.origin_country)
      ? raw.origin_country.filter((c: any) => typeof c === "string")
      : undefined,
    poster_path: raw.poster_path ?? null,
    backdrop_path: raw.backdrop_path ?? null,
    release_date: isMovie ? raw.release_date : undefined,
    first_air_date: !isMovie ? raw.first_air_date : undefined,
    vote_average: Number(raw.vote_average) || 0,
    vote_count: Number(raw.vote_count) || 0,
    popularity: Number(raw.popularity) || 0,
    genre_ids: Array.isArray(raw.genre_ids)
      ? raw.genre_ids.filter((g: any) => typeof g === "number")
      : [],
    overview: typeof raw.overview === "string" ? raw.overview.slice(0, 160) : undefined,
    character: typeof raw.character === "string" ? raw.character.trim() : undefined,
    order: typeof raw.order === "number" ? raw.order : undefined,
    episode_count:
      typeof raw.episode_count === "number" ? raw.episode_count : undefined,
    job: typeof raw.job === "string" ? raw.job.trim() : undefined,
    department:
      typeof raw.department === "string" ? raw.department.trim() : undefined,
  };
}

export async function fetchPersonCombinedCredits(
  personId: number,
  apiKey: string
): Promise<{ credits: CompactPersonCredits | null; subrequestsUsed: number }> {
  if (!personId || personId <= 0 || !apiKey) {
    return { credits: null, subrequestsUsed: 0 };
  }

  const memHit = personCreditsMemCache.get(personId);
  if (memHit && memHit.expiresAt > Date.now()) {
    return { credits: memHit.credits, subrequestsUsed: 0 };
  }

  const cache = typeof caches !== "undefined" ? (caches as any).default : null;
  const cacheReq = cache
    ? new Request(`${PERSON_CREDITS_CACHE_PREFIX}${personId}`, { method: "GET" })
    : null;

  if (cache && cacheReq) {
    try {
      const hit: Response | undefined = await cache.match(cacheReq);
      if (hit) {
        const parsed = (await hit.json()) as CompactPersonCredits;
        if (parsed && Array.isArray(parsed.cast) && Array.isArray(parsed.crew)) {
          setBoundedCache(
            personCreditsMemCache,
            personId,
            { credits: parsed, expiresAt: Date.now() + PERSON_CREDITS_MEM_TTL_MS },
            150
          );
          return { credits: parsed, subrequestsUsed: 0 };
        }
      }
    } catch {}
  }

  const [enRes, zhRes] = await Promise.allSettled<any>([
    fetch(
      `${TMDB_BASE_URL}/person/${personId}/combined_credits?language=en-US&api_key=${apiKey}`,
      { signal: AbortSignal.timeout(4500) }
    ).then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`)))),
    fetch(
      `${TMDB_BASE_URL}/person/${personId}/combined_credits?language=zh-CN&api_key=${apiKey}`,
      { signal: AbortSignal.timeout(4500) }
    ).then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`)))),
  ]);

  const enData =
    enRes.status === "fulfilled" && enRes.value ? enRes.value : null;
  const zhData =
    zhRes.status === "fulfilled" && zhRes.value ? zhRes.value : null;
  if (!enData && !zhData) {
    return { credits: null, subrequestsUsed: 2 };
  }

  const zhTitleMap = new Map<string, string>();
  if (zhData) {
    for (const bucket of [zhData.cast, zhData.crew]) {
      if (!Array.isArray(bucket)) continue;
      for (const raw of bucket) {
        if (!raw || typeof raw.id !== "number") continue;
        if (raw.media_type !== "movie" && raw.media_type !== "tv") continue;
        const t = String(raw.title || raw.name || "").trim();
        if (t && isChineseTitle(t) && hasChineseChars(t)) {
          zhTitleMap.set(`${raw.media_type}:${raw.id}`, toSimplifiedChinese(t));
        }
      }
    }
  }

  const baseData = enData || zhData;
  const cast: CompactPersonCredit[] = [];
  const crew: CompactPersonCredit[] = [];

  if (Array.isArray(baseData.cast)) {
    for (const raw of baseData.cast) {
      const compact = compactCreditEntry(raw, zhTitleMap);
      if (compact) cast.push(compact);
    }
  }
  if (Array.isArray(baseData.crew)) {
    for (const raw of baseData.crew) {
      const compact = compactCreditEntry(raw, zhTitleMap);
      if (compact) crew.push(compact);
    }
  }

  const merged: CompactPersonCredits = { cast, crew };
  const isComplete = Boolean(enData && zhData);
  const edgeTtl = isComplete
    ? PERSON_CREDITS_EDGE_TTL_SEC
    : PERSON_CREDITS_PARTIAL_EDGE_TTL_SEC;

  if (isComplete) {
    setBoundedCache(
      personCreditsMemCache,
      personId,
      { credits: merged, expiresAt: Date.now() + PERSON_CREDITS_MEM_TTL_MS },
      150
    );
  }

  if (cache && cacheReq) {
    try {
      await cache.put(
        cacheReq,
        new Response(JSON.stringify(merged), {
          status: 200,
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": `public, max-age=${edgeTtl}`,
          },
        })
      );
    } catch {}
  }

  return { credits: merged, subrequestsUsed: 2 };
}

const BLOCKED_PERSON_GENRES = new Set([10767, 10763, 10764]); // Talk, News, Reality
const NOISE_CHARACTER_RE =
  /\b(self|himself|herself|themselves|archive footage|uncredited|guest|host|co-host|presenter|panelist|narrator|various|cameo|voice\s*\(uncredited\))\b/i;
const NOISE_CHARACTER_ZH_RE = /(本人|自己|嘉宾|主持|旁白|客串|档案影像|未署名)/;
const WRITER_JOBS = new Set(["Writer", "Screenplay", "Creator"]);

export function buildPersonFilmographyCandidates(
  person: PersonCandidate,
  credits: CompactPersonCredits | null,
  targetYear?: string
): any[] {
  if (!credits) return [];

  const isDirectorPerson = person.knownForDepartment === "Directing";
  const isWriterPerson = person.knownForDepartment === "Writing";

  interface MergedRole {
    item: CompactPersonCredit;
    isCast: boolean;
    isDirector: boolean;
    isWriter: boolean;
    bestOrder: number | null;
    maxEpisodes: number;
  }

  const byKey = new Map<string, MergedRole>();

  const ensureEntry = (raw: CompactPersonCredit): MergedRole => {
    const key = `${raw.media_type}:${raw.id}`;
    let existing = byKey.get(key);
    if (!existing) {
      existing = {
        item: raw,
        isCast: false,
        isDirector: false,
        isWriter: false,
        bestOrder: typeof raw.order === "number" ? raw.order : null,
        maxEpisodes: typeof raw.episode_count === "number" ? raw.episode_count : 0,
      };
      byKey.set(key, existing);
    } else {
      if (!existing.item.zh_title && raw.zh_title) {
        existing.item = { ...existing.item, zh_title: raw.zh_title };
      }
      if (!existing.item.poster_path && raw.poster_path) {
        existing.item = { ...existing.item, poster_path: raw.poster_path };
      }
    }
    return existing;
  };

  for (const c of credits.cast || []) {
    if (!c || c.genre_ids.some((g) => BLOCKED_PERSON_GENRES.has(g))) continue;
    const character = String(c.character || "").trim();
    if (
      character &&
      (NOISE_CHARACTER_RE.test(character) || NOISE_CHARACTER_ZH_RE.test(character))
    ) {
      continue;
    }
    const isDocOrMusic = c.genre_ids.includes(99) || c.genre_ids.includes(10402);
    if (isDocOrMusic && (!character || c.vote_count < 100)) {
      continue;
    }
    if (c.media_type === "movie") {
      if (typeof c.order === "number") {
        if (c.order > 14) continue;
        if (c.order > 8 && c.vote_count < 500) continue;
      }
    } else if (c.media_type === "tv") {
      if (typeof c.episode_count === "number" && c.episode_count <= 1) {
        continue;
      }
      if (
        typeof c.episode_count === "number" &&
        c.episode_count <= 2 &&
        typeof c.order === "number" &&
        c.order > 5
      ) {
        continue;
      }
    }

    const entry = ensureEntry(c);
    entry.isCast = true;
    if (
      typeof c.order === "number" &&
      (entry.bestOrder === null || c.order < entry.bestOrder)
    ) {
      entry.bestOrder = c.order;
    }
    if (typeof c.episode_count === "number" && c.episode_count > entry.maxEpisodes) {
      entry.maxEpisodes = c.episode_count;
    }
  }

  for (const c of credits.crew || []) {
    if (!c || c.genre_ids.some((g) => BLOCKED_PERSON_GENRES.has(g))) continue;
    const job = String(c.job || "").trim();
    const keepDirector = job === "Director";
    const keepWriter = isWriterPerson && WRITER_JOBS.has(job);
    if (!keepDirector && !keepWriter) continue;
    if (
      c.media_type === "tv" &&
      typeof c.episode_count === "number" &&
      c.episode_count <= 2 &&
      (keepDirector || (keepWriter && job !== "Creator"))
    ) {
      continue;
    }

    const entry = ensureEntry(c);
    if (keepDirector) entry.isDirector = true;
    if (keepWriter) entry.isWriter = true;
  }

  const dedupedRaw = Array.from(byKey.values()).map((r) => r.item);
  let released = filterReleasedMedia(dedupedRaw, 3);
  if (released.length < 8) {
    released = filterReleasedMedia(dedupedRaw, 1);
  }

  const scored = released.map((item) => {
    const key = `${item.media_type}:${item.id}`;
    const role = byKey.get(key);
    const votes = Math.max(0, Number(item.vote_count) || 0);
    const pop = Math.max(0, Number(item.popularity) || 0);
    const rating = Math.min(9, Math.max(0, Number(item.vote_average) || 0));
    const genres: number[] = Array.isArray(item.genre_ids) ? item.genre_ids : [];

    let score =
      Math.log10(votes + 1) * 180 + Math.log10(pop + 1) * 65 + rating * 12;

    const isPrimaryCreator = Boolean(
      role?.isDirector || (role?.isWriter && isWriterPerson)
    );

    if (role?.isDirector) {
      score += isDirectorPerson ? 320 : 160;
    } else if (role?.isWriter && isWriterPerson) {
      score += 180;
    }

    if (role?.isCast) {
      const ord = role.bestOrder;
      if (ord !== null) {
        if (ord <= 1) score += 240;
        else if (ord <= 3) score += 150;
        else if (ord <= 6) score += 60;
        else if (ord > 8 && !isPrimaryCreator) score -= 180;

        if (item.media_type === "tv" && role.maxEpisodes >= 6) {
          score += 80;
        }
      } else if (item.media_type === "tv") {
        if (role.maxEpisodes >= 10) score += 190;
        else if (role.maxEpisodes >= 5) score += 140;
        else if (role.maxEpisodes >= 3) score += 60;
        else if (role.maxEpisodes > 0 && role.maxEpisodes <= 2 && !isPrimaryCreator) {
          score -= 60;
        }
      }
    }

    if (genres.includes(99) && !isDirectorPerson) {
      score -= 220;
    }

    const yearStr = String(
      item.release_date || item.first_air_date || ""
    ).slice(0, 4);
    if (targetYear && yearStr === targetYear) {
      score += 900;
    }

    return { item, score };
  });

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, 28).map((s) => s.item);
}
