import type { MediaItem, WatchProgress } from "../../src/types";
import {
  createRemoteD1Database,
  getRemoteD1Config,
  RemoteD1Error,
  SyncStorageUnavailableError,
} from "./remoteD1";

export const PAIRING_CODE_TTL_MS = 5 * 60 * 1000;
const UNPAIRED_GROUP_TTL_MS = 24 * 60 * 60 * 1000;
const CLEANUP_INTERVAL_MS = 5 * 60 * 1000;
const GROUP_ID_RE = /^[a-zA-Z0-9_-]{8,64}$/;
const MAX_HISTORY_ITEMS = 20;
const MAX_SAVED_ITEMS = 60;

let lastSyncCleanupAt = 0;

export interface D1PreparedStatementLike {
  bind(...values: unknown[]): D1PreparedStatementLike;
  first<T = Record<string, unknown>>(colName?: string): Promise<T | null>;
  run(): Promise<{ success: boolean; meta?: unknown }>;
  all<T = Record<string, unknown>>(): Promise<{ results?: T[] }>;
}

export interface D1DatabaseLike {
  prepare(query: string): D1PreparedStatementLike;
  withSession?: (constraint?: string) => Pick<D1DatabaseLike, "prepare">;
}

export interface SyncEnv {
  DB?: D1DatabaseLike;
  REMOTE_D1_ACCOUNT_ID?: string;
  REMOTE_D1_DATABASE_ID?: string;
  REMOTE_D1_API_TOKEN?: string;
  allowMemoryFallback?: boolean;
}

export function getSyncErrorStatus(err: unknown): number {
  if (
    err instanceof SyncStorageUnavailableError ||
    err instanceof RemoteD1Error
  ) {
    return err.status;
  }
  return 500;
}

function getReadDb(
  env: SyncEnv
): Pick<D1DatabaseLike, "prepare"> | null {
  if (!env?.DB) return null;
  if (typeof env.DB.withSession === "function") {
    try {
      return env.DB.withSession("first-unconstrained");
    } catch {}
  }
  return env.DB;
}

export function resolveSyncDb(
  env: SyncEnv,
  useReplica = false
): Pick<D1DatabaseLike, "prepare"> | null {
  if (env?.DB) {
    return useReplica ? getReadDb(env) : env.DB;
  }
  const remoteCfg = getRemoteD1Config(env as Record<string, unknown>);
  if (remoteCfg) {
    return createRemoteD1Database(remoteCfg);
  }
  if (env?.allowMemoryFallback === true) {
    return null;
  }
  throw new SyncStorageUnavailableError("Sync storage is not configured");
}

interface SyncGroupRow {
  group_id: string;
  history_json: string;
  saved_json: string;
  paired: number;
  updated_at: number;
}

interface SyncCodeRow {
  code: string;
  group_id: string;
  expires_at: number;
}

interface MemoryStore {
  groups: Map<string, SyncGroupRow>;
  codes: Map<string, SyncCodeRow>;
}

const MEM_KEY = "__101movies_sync_memory_store__";

function getMemoryStore(): MemoryStore {
  const g = globalThis as Record<string, unknown>;
  if (!g[MEM_KEY]) {
    g[MEM_KEY] = {
      groups: new Map<string, SyncGroupRow>(),
      codes: new Map<string, SyncCodeRow>(),
    } satisfies MemoryStore;
  }
  return g[MEM_KEY] as MemoryStore;
}

function resolveItemType(item: MediaItem): "movie" | "tv" {
  return item.media_type === "tv" || (!item.media_type && !item.title && Boolean(item.name))
    ? "tv"
    : "movie";
}

function getItemKey(item: MediaItem): string {
  return `${resolveItemType(item)}_${String(item.id)}`;
}

const TMDB_IMAGE_PATH_RE = /^\/[A-Za-z0-9/_.-]{1,128}$/;

function sanitizeTmdbImagePath(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return TMDB_IMAGE_PATH_RE.test(trimmed) ? trimmed : null;
}

function sanitizeWatchProgress(raw: unknown): WatchProgress | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const wp = raw as Record<string, unknown>;
  const clean: WatchProgress = {};
  if (typeof wp.sourceId === "string" && wp.sourceId) {
    clean.sourceId = wp.sourceId.slice(0, 120);
  }
  if (typeof wp.seasonNumber === "number" && Number.isFinite(wp.seasonNumber)) {
    clean.seasonNumber = wp.seasonNumber;
  }
  if (typeof wp.seasonIndex === "number" && Number.isFinite(wp.seasonIndex)) {
    clean.seasonIndex = wp.seasonIndex;
  }
  if (typeof wp.episodeIndex === "number" && Number.isFinite(wp.episodeIndex)) {
    clean.episodeIndex = wp.episodeIndex;
  }
  if (typeof wp.episodeLabel === "string" && wp.episodeLabel) {
    clean.episodeLabel = wp.episodeLabel.slice(0, 120);
  }
  if (typeof wp.currentTime === "number" && Number.isFinite(wp.currentTime)) {
    clean.currentTime = wp.currentTime;
  }
  if (typeof wp.duration === "number" && Number.isFinite(wp.duration)) {
    clean.duration = wp.duration;
  }
  if (typeof wp.updatedAt === "number" && Number.isFinite(wp.updatedAt)) {
    clean.updatedAt = wp.updatedAt;
  }
  if (wp.manualPick && typeof wp.manualPick === "object") {
    const mp = wp.manualPick as Record<string, unknown>;
    const sourceId =
      typeof mp.sourceId === "string" ? mp.sourceId.trim().slice(0, 120) : "";
    const vodName =
      typeof mp.vodName === "string" ? mp.vodName.trim().slice(0, 200) : "";
    const keyword =
      typeof mp.keyword === "string" ? mp.keyword.trim().slice(0, 200) : "";
    if (sourceId && vodName) {
      clean.manualPick = {
        sourceId,
        vodName,
        keyword: keyword || vodName,
      };
    }
  }
  return Object.keys(clean).length > 0 ? clean : undefined;
}

function sanitizeMediaItem(raw: unknown): MediaItem | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const idNum = Number(r.id);
  if (!Number.isFinite(idNum) || idNum <= 0) return null;

  const mediaType: "movie" | "tv" =
    r.media_type === "tv" || (!r.media_type && !r.title && typeof r.name === "string")
      ? "tv"
      : "movie";

  const clean: MediaItem = {
    id: idNum,
    poster_path: sanitizeTmdbImagePath(r.poster_path),
    backdrop_path: sanitizeTmdbImagePath(r.backdrop_path),
    overview: typeof r.overview === "string" ? r.overview.slice(0, 2000) : "",
    vote_average:
      typeof r.vote_average === "number" && Number.isFinite(r.vote_average)
        ? r.vote_average
        : 0,
    media_type: mediaType,
  };

  if (typeof r.title === "string") clean.title = r.title.slice(0, 300);
  if (typeof r.name === "string") clean.name = r.name.slice(0, 300);
  if (typeof r.en_title === "string") clean.en_title = r.en_title.slice(0, 300);
  if (typeof r.zh_title === "string") clean.zh_title = r.zh_title.slice(0, 300);
  if (typeof r.is_chinese_origin === "boolean") {
    clean.is_chinese_origin = r.is_chinese_origin;
  }
  if (typeof r.release_date === "string") clean.release_date = r.release_date.slice(0, 32);
  if (typeof r.first_air_date === "string") clean.first_air_date = r.first_air_date.slice(0, 32);

  const wp = sanitizeWatchProgress(r.watchProgress);
  if (wp) clean.watchProgress = wp;
  return clean;
}

export function sanitizeMediaList(raw: unknown, limit: number): MediaItem[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: MediaItem[] = [];
  for (const entry of raw) {
    const clean = sanitizeMediaItem(entry);
    if (!clean) continue;
    const key = getItemKey(clean);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= limit) break;
  }
  return out;
}

function mergeItemMetadata(primary: MediaItem, secondary: MediaItem): MediaItem {
  return {
    ...secondary,
    ...primary,
    poster_path: primary.poster_path || secondary.poster_path || null,
    backdrop_path: primary.backdrop_path || secondary.backdrop_path || null,
    overview: primary.overview || secondary.overview || "",
    en_title: primary.en_title || secondary.en_title,
    zh_title: primary.zh_title || secondary.zh_title,
    title: primary.title || secondary.title,
    name: primary.name || secondary.name,
    vote_average: primary.vote_average || secondary.vote_average || 0,
    watchProgress: primary.watchProgress || secondary.watchProgress,
  };
}

export function mergeHistoryItems(a: MediaItem[], b: MediaItem[]): MediaItem[] {
  const map = new Map<string, { item: MediaItem; updatedAt: number; order: number }>();
  let orderCounter = 0;

  const ingest = (list: MediaItem[]) => {
    for (const rawItem of list) {
      const item = sanitizeMediaItem(rawItem);
      if (!item) continue;
      const key = getItemKey(item);
      const ts = item.watchProgress?.updatedAt ?? 0;
      const existing = map.get(key);
      if (!existing) {
        map.set(key, { item, updatedAt: ts, order: orderCounter++ });
      } else {
        const primary = ts > existing.updatedAt ? item : existing.item;
        const secondary = primary === item ? existing.item : item;
        map.set(key, {
          item: mergeItemMetadata(primary, secondary),
          updatedAt: Math.max(ts, existing.updatedAt),
          order: Math.min(existing.order, orderCounter++),
        });
      }
    }
  };

  ingest(a);
  ingest(b);

  return Array.from(map.values())
    .sort((x, y) => {
      if (y.updatedAt !== x.updatedAt) return y.updatedAt - x.updatedAt;
      return x.order - y.order;
    })
    .slice(0, MAX_HISTORY_ITEMS)
    .map((entry) => entry.item);
}

export function mergeSavedItems(a: MediaItem[], b: MediaItem[]): MediaItem[] {
  const map = new Map<string, MediaItem>();
  const maxLen = Math.max(a.length, b.length);
  const add = (rawItem: MediaItem | undefined) => {
    if (!rawItem) return;
    const item = sanitizeMediaItem(rawItem);
    if (!item) return;
    const key = getItemKey(item);
    const existing = map.get(key);
    if (!existing) {
      map.set(key, item);
    } else {
      map.set(key, mergeItemMetadata(existing, item));
    }
  };

  for (let i = 0; i < maxLen; i++) {
    add(a[i]);
    add(b[i]);
  }

  return Array.from(map.values()).slice(0, MAX_SAVED_ITEMS);
}

function parseStoredList(json: string | undefined, limit: number): MediaItem[] {
  if (!json) return [];
  try {
    return sanitizeMediaList(JSON.parse(json), limit);
  } catch {
    return [];
  }
}

function generateGroupId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function generateFourDigitCode(): string {
  const buf = new Uint32Array(1);
  crypto.getRandomValues(buf);
  return String(buf[0] % 10000).padStart(4, "0");
}

async function dbGetGroup(
  env: SyncEnv,
  groupId: string,
  useReplica = false,
  since = 0
): Promise<SyncGroupRow | null> {
  const db = resolveSyncDb(env, useReplica);
  if (!db) {
    const row = getMemoryStore().groups.get(groupId) || null;
    if (row && since > 0 && row.updated_at <= since) {
      return {
        ...row,
        history_json: "",
        saved_json: "",
      };
    }
    return row;
  }
  if (since > 0) {
    return db
      .prepare(
        `SELECT group_id,
                CASE WHEN updated_at > ? THEN history_json ELSE NULL END AS history_json,
                CASE WHEN updated_at > ? THEN saved_json ELSE NULL END AS saved_json,
                paired,
                updated_at
         FROM sync_groups
         WHERE group_id = ?`
      )
      .bind(since, since, groupId)
      .first<SyncGroupRow>();
  }
  return db
    .prepare(
      "SELECT group_id, history_json, saved_json, paired, updated_at FROM sync_groups WHERE group_id = ?"
    )
    .bind(groupId)
    .first<SyncGroupRow>();
}

async function dbUpsertGroup(env: SyncEnv, row: SyncGroupRow): Promise<void> {
  const db = resolveSyncDb(env);
  if (!db) {
    const store = getMemoryStore();
    const existing = store.groups.get(row.group_id);
    store.groups.set(row.group_id, {
      ...row,
      paired: existing ? (existing.paired || row.paired ? 1 : 0) : row.paired,
    });
    return;
  }
  await db
    .prepare(
      `INSERT INTO sync_groups (group_id, history_json, saved_json, paired, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(group_id) DO UPDATE SET
       history_json = excluded.history_json,
       saved_json = excluded.saved_json,
       paired = MAX(sync_groups.paired, excluded.paired),
       updated_at = excluded.updated_at`
    )
    .bind(row.group_id, row.history_json, row.saved_json, row.paired, row.updated_at)
    .run();
}

async function dbUpdateGroupOptimistic(
  env: SyncEnv,
  row: SyncGroupRow,
  expectedUpdatedAt: number
): Promise<boolean> {
  const db = resolveSyncDb(env);
  if (!db) {
    const store = getMemoryStore();
    const existing = store.groups.get(row.group_id);
    if (!existing || existing.updated_at !== expectedUpdatedAt) return false;
    store.groups.set(row.group_id, {
      ...row,
      paired: existing.paired || row.paired ? 1 : 0,
    });
    return true;
  }
  const updated = await db
    .prepare(
      `UPDATE sync_groups
       SET history_json = ?,
           saved_json = ?,
           paired = MAX(paired, ?),
           updated_at = ?
       WHERE group_id = ? AND updated_at = ?
       RETURNING updated_at`
    )
    .bind(
      row.history_json,
      row.saved_json,
      row.paired,
      row.updated_at,
      row.group_id,
      expectedUpdatedAt
    )
    .first<{ updated_at: number }>();
  return Boolean(updated);
}

async function dbDeleteExpiredCodes(env: SyncEnv, now: number): Promise<void> {
  const db = resolveSyncDb(env);
  if (!db) {
    const store = getMemoryStore();
    for (const [k, v] of store.codes.entries()) {
      if (v.expires_at <= now) store.codes.delete(k);
    }
    return;
  }
  await db.prepare("DELETE FROM sync_codes WHERE expires_at <= ?").bind(now).run();
}

async function dbDeleteStaleUnpairedGroups(
  env: SyncEnv,
  cutoff: number,
  now: number
): Promise<void> {
  const db = resolveSyncDb(env);
  if (!db) {
    const store = getMemoryStore();
    const activeGroupIds = new Set<string>();
    for (const codeRow of store.codes.values()) {
      if (codeRow.expires_at > now) {
        activeGroupIds.add(codeRow.group_id);
      }
    }
    for (const [k, v] of store.groups.entries()) {
      if (v.paired === 0 && v.updated_at <= cutoff && !activeGroupIds.has(k)) {
        store.groups.delete(k);
      }
    }
    return;
  }
  await db
    .prepare(
      `DELETE FROM sync_groups
       WHERE paired = 0
         AND updated_at <= ?
         AND NOT EXISTS (
           SELECT 1 FROM sync_codes
           WHERE sync_codes.group_id = sync_groups.group_id
             AND sync_codes.expires_at > ?
         )`
    )
    .bind(cutoff, now)
    .run();
}

async function dbConsumeCode(
  env: SyncEnv,
  code: string,
  now: number
): Promise<SyncCodeRow | null> {
  const db = resolveSyncDb(env);
  if (!db) {
    const store = getMemoryStore();
    const existing = store.codes.get(code) || null;
    if (!existing) return null;
    if (existing.expires_at <= now) {
      store.codes.delete(code);
      return null;
    }
    store.codes.delete(code);
    return existing;
  }
  return db
    .prepare(
      "DELETE FROM sync_codes WHERE code = ? AND expires_at > ? RETURNING code, group_id, expires_at"
    )
    .bind(code, now)
    .first<SyncCodeRow>();
}

async function dbRenewCode(
  env: SyncEnv,
  code: string,
  groupId: string,
  expiresAt: number,
  now: number
): Promise<SyncCodeRow | null> {
  const db = resolveSyncDb(env);
  if (!db) {
    const store = getMemoryStore();
    const existing = store.codes.get(code) || null;
    if (!existing || existing.group_id !== groupId || existing.expires_at <= now) {
      return null;
    }
    const updated: SyncCodeRow = {
      code,
      group_id: groupId,
      expires_at: expiresAt,
    };
    store.codes.set(code, updated);
    return updated;
  }
  return db
    .prepare(
      "UPDATE sync_codes SET expires_at = ? WHERE code = ? AND group_id = ? AND expires_at > ? RETURNING code, group_id, expires_at"
    )
    .bind(expiresAt, code, groupId, now)
    .first<SyncCodeRow>();
}

async function dbGetActiveCodeForGroup(
  env: SyncEnv,
  groupId: string,
  now: number
): Promise<SyncCodeRow | null> {
  const db = resolveSyncDb(env);
  if (!db) {
    let best: SyncCodeRow | null = null;
    for (const row of getMemoryStore().codes.values()) {
      if (row.group_id === groupId && row.expires_at > now) {
        if (!best || row.expires_at > best.expires_at) {
          best = row;
        }
      }
    }
    return best;
  }
  return db
    .prepare(
      "SELECT code, group_id, expires_at FROM sync_codes WHERE group_id = ? AND expires_at > ? ORDER BY expires_at DESC LIMIT 1"
    )
    .bind(groupId, now)
    .first<SyncCodeRow>();
}

async function dbDeleteCode(env: SyncEnv, code: string): Promise<void> {
  const db = resolveSyncDb(env);
  if (!db) {
    getMemoryStore().codes.delete(code);
    return;
  }
  await db.prepare("DELETE FROM sync_codes WHERE code = ?").bind(code).run();
}

async function dbInsertUniqueCode(
  env: SyncEnv,
  groupId: string,
  expiresAt: number,
  now: number
): Promise<string> {
  const db = resolveSyncDb(env);
  for (let attempt = 0; attempt < 15; attempt++) {
    const code = generateFourDigitCode();
    if (!db) {
      const store = getMemoryStore();
      const existing = store.codes.get(code);
      if (!existing || existing.expires_at <= now) {
        store.codes.set(code, { code, group_id: groupId, expires_at: expiresAt });
        return code;
      }
      continue;
    }

    try {
      const inserted = await db
        .prepare(
          `INSERT INTO sync_codes (code, group_id, expires_at)
         VALUES (?, ?, ?)
         ON CONFLICT(code) DO UPDATE SET
           group_id = excluded.group_id,
           expires_at = excluded.expires_at
         WHERE sync_codes.expires_at <= ?
         RETURNING code`
        )
        .bind(code, groupId, expiresAt, now)
        .first<{ code: string }>();
      if (inserted?.code === code) {
        return code;
      }
    } catch (err) {
      if (err instanceof RemoteD1Error && (err.status === 429 || err.status === 503)) {
        throw err;
      }
      // Retry if another concurrent request holds an active 4-digit code
    }
  }
  throw new Error("Unable to allocate unique 4-digit pairing code");
}

export interface SyncHandlerResult {
  status: number;
  body: Record<string, unknown>;
}

const REUSABLE_CODE_MIN_TTL_MS = 15_000;

export async function readSyncJsonBody(
  request: Request,
  maxBytes = 512_000
): Promise<
  | { ok: true; body: unknown }
  | { ok: false; status: 413; error: string }
> {
  const lenHeader = request.headers.get("Content-Length");
  if (lenHeader) {
    const declared = Number(lenHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      return { ok: false, status: 413, error: "Payload too large" };
    }
  }
  if (!request.body || typeof request.body.getReader !== "function") {
    const text = await request.text().catch(() => "");
    if (new TextEncoder().encode(text).byteLength > maxBytes) {
      return { ok: false, status: 413, error: "Payload too large" };
    }
    if (!text) return { ok: true, body: {} };
    try {
      return { ok: true, body: JSON.parse(text) };
    } catch {
      return { ok: true, body: {} };
    }
  }
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return { ok: false, status: 413, error: "Payload too large" };
      }
      chunks.push(value);
    }
  } catch {
    await reader.cancel().catch(() => {});
    return { ok: true, body: {} };
  }
  if (total === 0) return { ok: true, body: {} };
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.byteLength;
  }
  const text = new TextDecoder("utf-8").decode(merged);
  try {
    return { ok: true, body: JSON.parse(text) };
  } catch {
    return { ok: true, body: {} };
  }
}

export function extractSyncGroupIdFromHeader(
  authHeader: string | null | undefined,
  fallback?: unknown
): string {
  const raw = typeof authHeader === "string" ? authHeader : "";
  const match = raw.match(/^\s*Bearer\s+([a-zA-Z0-9_-]{8,64})\s*$/i);
  if (match) {
    return match[1];
  }
  return typeof fallback === "string" ? fallback.trim() : "";
}

export function extractSyncGroupId(
  request: Request,
  fallback?: unknown
): string {
  return extractSyncGroupIdFromHeader(
    request.headers.get("Authorization"),
    fallback
  );
}

export async function handleCreateSyncCode(
  env: SyncEnv,
  rawBody: unknown,
  waitUntil?: (promise: Promise<unknown>) => void,
  headerGroupId?: string
): Promise<SyncHandlerResult> {
  const body = (rawBody && typeof rawBody === "object" ? rawBody : {}) as {
    groupId?: unknown;
    renewCode?: unknown;
    history?: unknown;
    saved?: unknown;
  };

  const now = Date.now();
  let expiresAt = now + PAIRING_CODE_TTL_MS;
  const incomingHistory = sanitizeMediaList(body.history, MAX_HISTORY_ITEMS);
  const incomingSaved = sanitizeMediaList(body.saved, MAX_SAVED_ITEMS);
  const rawGroupId =
    headerGroupId && GROUP_ID_RE.test(headerGroupId.trim())
      ? headerGroupId.trim()
      : typeof body.groupId === "string"
      ? body.groupId.trim()
      : "";
  const requestedGroupId = GROUP_ID_RE.test(rawGroupId) ? rawGroupId : "";
  const rawRenewCode =
    typeof body.renewCode === "string"
      ? body.renewCode.replace(/\D/g, "")
      : "";
  const requestedRenewCode = /^\d{4}$/.test(rawRenewCode) ? rawRenewCode : "";

  // Fail fast if sync storage is unavailable before building cleanup work
  resolveSyncDb(env);

  if (now - lastSyncCleanupAt >= CLEANUP_INTERVAL_MS) {
    lastSyncCleanupAt = now;
    const cleanupPromise = Promise.allSettled([
      dbDeleteExpiredCodes(env, now),
      dbDeleteStaleUnpairedGroups(env, now - UNPAIRED_GROUP_TTL_MS, now),
    ]);
    if (waitUntil) {
      try {
        waitUntil(cleanupPromise);
      } catch {}
    } else {
      await cleanupPromise;
    }
  }

  const prevRow: SyncGroupRow | null = requestedGroupId
    ? await dbGetGroup(env, requestedGroupId)
    : null;

  let row: SyncGroupRow;
  let payloadUnchanged = false;

  if (prevRow) {
    const mergedHistory = mergeHistoryItems(
      parseStoredList(prevRow.history_json, MAX_HISTORY_ITEMS),
      incomingHistory
    );
    const mergedSaved = mergeSavedItems(
      parseStoredList(prevRow.saved_json, MAX_SAVED_ITEMS),
      incomingSaved
    );
    const mergedHistoryJson = JSON.stringify(mergedHistory);
    const mergedSavedJson = JSON.stringify(mergedSaved);
    payloadUnchanged =
      prevRow.history_json === mergedHistoryJson &&
      prevRow.saved_json === mergedSavedJson;
    row = {
      group_id: prevRow.group_id,
      history_json: mergedHistoryJson,
      saved_json: mergedSavedJson,
      paired: prevRow.paired,
      updated_at: now,
    };
  } else {
    row = {
      group_id: requestedGroupId || generateGroupId(),
      history_json: JSON.stringify(incomingHistory),
      saved_json: JSON.stringify(incomingSaved),
      paired: 0,
      updated_at: now,
    };
  }

  const renewedRow =
    prevRow && requestedRenewCode
      ? await dbRenewCode(env, requestedRenewCode, row.group_id, expiresAt, now)
      : null;

  const existingCode =
    !renewedRow && prevRow
      ? await dbGetActiveCodeForGroup(env, row.group_id, now)
      : null;
  const reuseExisting = Boolean(
    existingCode && existingCode.expires_at - now > REUSABLE_CODE_MIN_TTL_MS
  );

  if (
    !payloadUnchanged ||
    (!renewedRow && !reuseExisting && (!prevRow || prevRow.paired === 0))
  ) {
    if (prevRow) {
      let curPrev: SyncGroupRow | null = prevRow;
      for (let attempt = 0; attempt < 3 && curPrev; attempt++) {
        const mergedH = mergeHistoryItems(
          parseStoredList(curPrev.history_json, MAX_HISTORY_ITEMS),
          incomingHistory
        );
        const mergedS = mergeSavedItems(
          parseStoredList(curPrev.saved_json, MAX_SAVED_ITEMS),
          incomingSaved
        );
        const nextRow: SyncGroupRow = {
          group_id: curPrev.group_id,
          history_json: JSON.stringify(mergedH),
          saved_json: JSON.stringify(mergedS),
          paired: curPrev.paired,
          updated_at: Math.max(Date.now(), curPrev.updated_at + 1),
        };
        if (await dbUpdateGroupOptimistic(env, nextRow, curPrev.updated_at)) {
          row = nextRow;
          break;
        }
        curPrev = await dbGetGroup(env, curPrev.group_id);
        if (attempt === 2 && curPrev) {
          row = {
            ...nextRow,
            paired: Math.max(curPrev.paired, nextRow.paired),
            updated_at: Math.max(Date.now(), curPrev.updated_at + 1),
          };
          await dbUpsertGroup(env, row);
        }
      }
    } else {
      await dbUpsertGroup(env, row);
    }
  }

  let code: string;
  if (renewedRow) {
    code = renewedRow.code;
    expiresAt = renewedRow.expires_at;
  } else if (reuseExisting && existingCode) {
    code = existingCode.code;
    expiresAt = existingCode.expires_at;
  } else {
    code = await dbInsertUniqueCode(env, row.group_id, expiresAt, now);
  }

  return {
    status: 200,
    body: {
      ok: true,
      code,
      groupId: row.group_id,
      expiresAt,
      paired: Boolean(row.paired),
    },
  };
}

export async function handlePairSyncCode(
  env: SyncEnv,
  rawBody: unknown
): Promise<SyncHandlerResult> {
  const body = (rawBody && typeof rawBody === "object" ? rawBody : {}) as {
    code?: unknown;
    history?: unknown;
    saved?: unknown;
  };

  const code = String(body.code || "").replace(/\D/g, "");
  if (!/^\d{4}$/.test(code)) {
    return {
      status: 400,
      body: { ok: false, error: "Please enter a valid 4-digit code." },
    };
  }

  const now = Date.now();
  const codeRow = await dbConsumeCode(env, code, now);
  if (!codeRow) {
    return {
      status: 400,
      body: { ok: false, error: "Code is invalid or has expired." },
    };
  }

  const incomingHistory = sanitizeMediaList(body.history, MAX_HISTORY_ITEMS);
  const incomingSaved = sanitizeMediaList(body.saved, MAX_SAVED_ITEMS);

  let targetRow: SyncGroupRow | null = await dbGetGroup(env, codeRow.group_id);
  if (!targetRow) {
    return {
      status: 404,
      body: { ok: false, error: "Sync session not found." },
    };
  }

  let mergedHistory: MediaItem[] = [];
  let mergedSaved: MediaItem[] = [];
  let finalUpdatedAt = now;
  for (let attempt = 0; attempt < 3 && targetRow; attempt++) {
    const existingHistory = parseStoredList(targetRow.history_json, MAX_HISTORY_ITEMS);
    const existingSaved = parseStoredList(targetRow.saved_json, MAX_SAVED_ITEMS);
    mergedHistory = mergeHistoryItems(existingHistory, incomingHistory);
    mergedSaved = mergeSavedItems(existingSaved, incomingSaved);
    finalUpdatedAt = Math.max(Date.now(), targetRow.updated_at + 1);
    const updatedRow: SyncGroupRow = {
      group_id: targetRow.group_id,
      history_json: JSON.stringify(mergedHistory),
      saved_json: JSON.stringify(mergedSaved),
      paired: 1,
      updated_at: finalUpdatedAt,
    };
    if (await dbUpdateGroupOptimistic(env, updatedRow, targetRow.updated_at)) {
      break;
    }
    targetRow = await dbGetGroup(env, codeRow.group_id);
    if (attempt === 2 && targetRow) {
      await dbUpsertGroup(env, {
        ...updatedRow,
        updated_at: Math.max(Date.now(), targetRow.updated_at + 1),
      });
    }
  }

  return {
    status: 200,
    body: {
      ok: true,
      groupId: codeRow.group_id,
      paired: true,
      history: mergedHistory,
      saved: mergedSaved,
      updatedAt: finalUpdatedAt,
    },
  };
}

export async function handleGetSyncState(
  env: SyncEnv,
  groupIdRaw: string,
  sinceRaw?: string | null
): Promise<SyncHandlerResult> {
  const groupId = String(groupIdRaw || "").trim();
  if (!groupId || !GROUP_ID_RE.test(groupId)) {
    return { status: 400, body: { ok: false, error: "Invalid or missing groupId" } };
  }

  const sinceRawNum = sinceRaw ? Number(sinceRaw) : 0;
  const since =
    Number.isFinite(sinceRawNum) && sinceRawNum > 0 ? sinceRawNum : 0;

  const row = await dbGetGroup(env, groupId, true, since);
  if (!row) {
    return { status: 404, body: { ok: false, error: "Sync group not found" } };
  }

  if (since > 0 && row.updated_at <= since) {
    return {
      status: 200,
      body: {
        ok: true,
        unchanged: true,
        groupId: row.group_id,
        paired: Boolean(row.paired),
        updatedAt: row.updated_at,
      },
    };
  }

  return {
    status: 200,
    body: {
      ok: true,
      unchanged: false,
      groupId: row.group_id,
      paired: Boolean(row.paired),
      history: parseStoredList(row.history_json, MAX_HISTORY_ITEMS),
      saved: parseStoredList(row.saved_json, MAX_SAVED_ITEMS),
      updatedAt: row.updated_at,
    },
  };
}

export async function handleUpdateSyncState(
  env: SyncEnv,
  rawBody: unknown,
  headerGroupId?: string
): Promise<SyncHandlerResult> {
  const body = (rawBody && typeof rawBody === "object" ? rawBody : {}) as {
    groupId?: unknown;
    history?: unknown;
    saved?: unknown;
    historyMode?: unknown;
    savedMode?: unknown;
  };

  const groupId =
    headerGroupId && GROUP_ID_RE.test(headerGroupId.trim())
      ? headerGroupId.trim()
      : typeof body.groupId === "string"
      ? body.groupId.trim()
      : "";
  if (!groupId || !GROUP_ID_RE.test(groupId)) {
    return { status: 400, body: { ok: false, error: "Invalid or missing groupId" } };
  }

  let row = await dbGetGroup(env, groupId);
  if (!row) {
    return { status: 404, body: { ok: false, error: "Sync group not found" } };
  }

  const incomingHistory =
    body.history !== undefined
      ? sanitizeMediaList(body.history, MAX_HISTORY_ITEMS)
      : undefined;
  const incomingSaved =
    body.saved !== undefined
      ? sanitizeMediaList(body.saved, MAX_SAVED_ITEMS)
      : undefined;

  let nextHistory: MediaItem[] = [];
  let nextSaved: MediaItem[] = [];
  let finalRow: SyncGroupRow = row;

  for (let attempt = 0; attempt < 3; attempt++) {
    nextHistory = parseStoredList(row.history_json, MAX_HISTORY_ITEMS);
    nextSaved = parseStoredList(row.saved_json, MAX_SAVED_ITEMS);

    if (incomingHistory !== undefined) {
      nextHistory =
        body.historyMode === "replace"
          ? incomingHistory
          : mergeHistoryItems(nextHistory, incomingHistory);
    }

    if (incomingSaved !== undefined) {
      nextSaved =
        body.savedMode === "replace"
          ? incomingSaved
          : mergeSavedItems(incomingSaved, nextSaved);
    }

    const nextHistoryJson = JSON.stringify(nextHistory);
    const nextSavedJson = JSON.stringify(nextSaved);

    if (
      row.history_json === nextHistoryJson &&
      row.saved_json === nextSavedJson
    ) {
      return {
        status: 200,
        body: {
          ok: true,
          groupId: row.group_id,
          paired: Boolean(row.paired),
          history: nextHistory,
          saved: nextSaved,
          updatedAt: row.updated_at,
        },
      };
    }

    const updatedRow: SyncGroupRow = {
      group_id: row.group_id,
      history_json: nextHistoryJson,
      saved_json: nextSavedJson,
      paired: row.paired,
      updated_at: Math.max(Date.now(), row.updated_at + 1),
    };

    const ok = await dbUpdateGroupOptimistic(env, updatedRow, row.updated_at);
    if (ok) {
      finalRow = updatedRow;
      break;
    }

    const refreshed = await dbGetGroup(env, groupId);
    if (!refreshed) {
      return { status: 404, body: { ok: false, error: "Sync group not found" } };
    }
    row = refreshed;
    if (attempt === 2) {
      finalRow = {
        ...updatedRow,
        paired: Math.max(refreshed.paired, updatedRow.paired),
        updated_at: Math.max(Date.now(), refreshed.updated_at + 1),
      };
      await dbUpsertGroup(env, finalRow);
    }
  }

  return {
    status: 200,
    body: {
      ok: true,
      groupId: finalRow.group_id,
      paired: Boolean(finalRow.paired),
      history: nextHistory,
      saved: nextSaved,
      updatedAt: finalRow.updated_at,
    },
  };
}
