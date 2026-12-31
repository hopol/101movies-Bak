import {
  activateBackupApi,
  appendApiToken,
  deactivateBackupApi,
  fetchWithAbortRace,
  getBackupApiOrigin,
  isBackupApiActive,
  isQuotaOrFailOpenResponse,
  maybeReloadForStaleApiToken,
} from "./api";
import { isZh, t } from "./i18n";
import type { MediaItem } from "./types";

const WATCH_HISTORY_KEY = "watch_history";
const WATCH_LATER_KEY = "watch_later";
const SYNC_GROUP_ID_KEY = "sync_group_id";
const SYNC_UPDATED_AT_KEY = "sync_updated_at";
const PENDING_GROUP_ID_KEY = "sync_pending_group_id";
const ACTIVE_SYNC_CODE_KEY = "sync_active_code";
const SYNC_PAUSED_UNTIL_KEY = "sync_paused_until";
const SYNC_PENDING_PUSH_KEY = "sync_pending_push";
const SYNC_PAUSED_TTL_MS = 5 * 60 * 1000;
const SYNC_FETCH_TIMEOUT_MS = 8_000;
export const REUSABLE_SYNC_CODE_MIN_TTL_MS = 15_000;

const PULL_THROTTLE_MS = 15_000;
const PROGRESS_SYNC_INTERVAL_MS = 180_000;

let lastPullAt = 0;
let pullPromise: Promise<boolean> | null = null;
let pullAbort: AbortController | null = null;
let pushInflightCount = 0;
let syncEpoch = 0;
let pushQueueTail: Promise<boolean> = Promise.resolve(false);

let lastProgressPushAt = 0;
let progressDirty = false;
let progressSyncTimer: ReturnType<typeof setTimeout> | null = null;
let lifecycleListenersAttached = false;

function readJsonArray(key: string): MediaItem[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = localStorage.getItem(key);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeJsonArray(key: string, items: MediaItem[]): void {
  if (typeof window === "undefined") return;
  try {
    if (items.length > 0) {
      localStorage.setItem(key, JSON.stringify(items));
    } else {
      localStorage.removeItem(key);
    }
  } catch {}
}

function getLocalUpdatedAt(): number {
  if (typeof window === "undefined") return 0;
  try {
    const raw = localStorage.getItem(SYNC_UPDATED_AT_KEY);
    const n = raw ? Number(raw) : 0;
    return Number.isFinite(n) && n > 0 ? n : 0;
  } catch {
    return 0;
  }
}

function setLocalUpdatedAt(ts?: number): void {
  if (typeof window === "undefined" || !ts || !Number.isFinite(ts)) return;
  try {
    localStorage.setItem(SYNC_UPDATED_AT_KEY, String(ts));
  } catch {}
}

function notifySyncUpdated(): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent("sync-state-updated"));
}

export function getSyncGroupId(): string | null {
  if (typeof window === "undefined") return null;
  try {
    const val = localStorage.getItem(SYNC_GROUP_ID_KEY);
    return val && val.trim() ? val.trim() : null;
  } catch {
    return null;
  }
}

export function isDeviceSynced(): boolean {
  return Boolean(getSyncGroupId());
}

export function isSyncPaused(): boolean {
  if (typeof window === "undefined") return false;
  try {
    const raw = sessionStorage.getItem(SYNC_PAUSED_UNTIL_KEY);
    if (!raw) return false;
    const until = Number(raw);
    if (Number.isFinite(until) && until > Date.now()) {
      return true;
    }
    sessionStorage.removeItem(SYNC_PAUSED_UNTIL_KEY);
    return false;
  } catch {
    return false;
  }
}

function markSyncPaused(): void {
  if (typeof window === "undefined") return;
  const now = new Date();
  const nextResetMs =
    Date.UTC(
      now.getUTCFullYear(),
      now.getUTCMonth(),
      now.getUTCDate() + 1,
      0,
      0,
      0
    ) + 5000;
  const until = Math.min(Date.now() + SYNC_PAUSED_TTL_MS, nextResetMs);
  try {
    sessionStorage.setItem(SYNC_PAUSED_UNTIL_KEY, String(until));
  } catch {}
  notifySyncUpdated();
}

function clearSyncPaused(): void {
  if (typeof window === "undefined") return;
  try {
    if (sessionStorage.getItem(SYNC_PAUSED_UNTIL_KEY) !== null) {
      sessionStorage.removeItem(SYNC_PAUSED_UNTIL_KEY);
      notifySyncUpdated();
    }
  } catch {}
}

export function hasPendingSyncPush(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return localStorage.getItem(SYNC_PENDING_PUSH_KEY) === "1";
  } catch {
    return false;
  }
}

function setPendingSyncPush(pending: boolean): void {
  if (typeof window === "undefined") return;
  try {
    if (pending) {
      localStorage.setItem(SYNC_PENDING_PUSH_KEY, "1");
    } else {
      localStorage.removeItem(SYNC_PENDING_PUSH_KEY);
    }
  } catch {}
}

function getPendingGroupId(): string | null {
  if (typeof window === "undefined") return null;
  try {
    return sessionStorage.getItem(PENDING_GROUP_ID_KEY);
  } catch {
    return null;
  }
}

function setPendingGroupId(groupId: string | null): void {
  if (typeof window === "undefined") return;
  try {
    if (groupId) {
      sessionStorage.setItem(PENDING_GROUP_ID_KEY, groupId);
    } else {
      sessionStorage.removeItem(PENDING_GROUP_ID_KEY);
    }
  } catch {}
}

export interface SyncCodeResponse {
  code: string;
  groupId: string;
  expiresAt: number;
  paired: boolean;
}

interface CachedActiveSyncCode extends SyncCodeResponse {
  dataFingerprint: string;
}

function hashString(input: string): string {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

function computeSyncDataFingerprint(): string {
  if (typeof window === "undefined") return "0";
  try {
    const h = localStorage.getItem(WATCH_HISTORY_KEY) || "";
    const s = localStorage.getItem(WATCH_LATER_KEY) || "";
    return `${h.length}:${hashString(h)}:${s.length}:${hashString(s)}`;
  } catch {
    return "0";
  }
}

export function clearCachedActiveSyncCode(): void {
  if (typeof window === "undefined") return;
  try {
    sessionStorage.removeItem(ACTIVE_SYNC_CODE_KEY);
  } catch {}
}

export function getCachedActiveSyncCode(
  minRemainingMs = REUSABLE_SYNC_CODE_MIN_TTL_MS
): SyncCodeResponse | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = sessionStorage.getItem(ACTIVE_SYNC_CODE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<CachedActiveSyncCode> | null;
    if (
      !parsed ||
      typeof parsed.code !== "string" ||
      !/^\d{4}$/.test(parsed.code) ||
      typeof parsed.groupId !== "string" ||
      !parsed.groupId ||
      typeof parsed.expiresAt !== "number" ||
      typeof parsed.paired !== "boolean" ||
      typeof parsed.dataFingerprint !== "string"
    ) {
      sessionStorage.removeItem(ACTIVE_SYNC_CODE_KEY);
      return null;
    }

    if (parsed.expiresAt - Date.now() <= minRemainingMs) {
      sessionStorage.removeItem(ACTIVE_SYNC_CODE_KEY);
      return null;
    }

    const activeGroupId = getSyncGroupId();
    const expectedPaired = Boolean(activeGroupId);
    const expectedGroupId = activeGroupId || getPendingGroupId();
    if (
      parsed.paired !== expectedPaired ||
      !expectedGroupId ||
      parsed.groupId !== expectedGroupId
    ) {
      return null;
    }

    if (parsed.dataFingerprint !== computeSyncDataFingerprint()) {
      return null;
    }

    return {
      code: parsed.code,
      groupId: parsed.groupId,
      expiresAt: parsed.expiresAt,
      paired: parsed.paired,
    };
  } catch {
    return null;
  }
}

function setCachedActiveSyncCode(
  entry: SyncCodeResponse,
  dataFingerprint = computeSyncDataFingerprint()
): void {
  if (typeof window === "undefined") return;
  try {
    const payload: CachedActiveSyncCode = {
      code: entry.code,
      groupId: entry.groupId,
      expiresAt: entry.expiresAt,
      paired: entry.paired,
      dataFingerprint,
    };
    sessionStorage.setItem(ACTIVE_SYNC_CODE_KEY, JSON.stringify(payload));
  } catch {}
}

function localizeServerSyncError(rawError: unknown, fallback: string): string {
  if (typeof rawError !== "string" || !rawError.trim()) {
    return fallback;
  }
  if (!isZh()) {
    return rawError;
  }
  const normalized = rawError.trim();
  if (normalized === "Code is invalid or has expired.") {
    return t("sync.errInvalidCode");
  }
  if (normalized === "Sync session not found.") {
    return "同步会话不存在或已过期。";
  }
  if (
    normalized === "Please enter a valid 4-digit code." ||
    normalized === "Please enter a 4-digit pairing code."
  ) {
    return t("sync.errFourDigits");
  }
  return rawError;
}

export function formatDailyResetLocalTime(
  now = new Date(),
  zh = isZh()
): string {
  const nextReset = new Date(
    Date.UTC(
      now.getUTCFullYear(),
      now.getUTCMonth(),
      now.getUTCDate() + 1,
      0,
      0,
      0
    )
  );
  const h24 = nextReset.getHours();
  const m = nextReset.getMinutes();
  const isPm = h24 >= 12;
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  const paddedMin = `${m < 10 ? "0" : ""}${m}`;

  if (zh) {
    if (h24 === 0 && m === 0) return "凌晨12点";
    if (h24 === 12 && m === 0) return "中午12点";
    const period =
      h24 < 6
        ? "凌晨"
        : h24 < 12
        ? "上午"
        : h24 < 18
        ? "下午"
        : "晚上";
    return m > 0 ? `${period}${h12}:${paddedMin}` : `${period}${h12}点`;
  }

  const minPart = m > 0 ? `:${paddedMin}` : "";
  return `${h12}${minPart} ${isPm ? "PM" : "AM"}`;
}

function isLocalSyncHost(): boolean {
  if (typeof window === "undefined") return false;
  const host = window.location.hostname;
  return host === "localhost" || host === "127.0.0.1";
}

function isBrowserOffline(): boolean {
  return typeof navigator !== "undefined" && navigator.onLine === false;
}

function isSyncFailoverStatus(res: Response): boolean {
  return (
    res.status === 429 ||
    res.status === 502 ||
    res.status === 503 ||
    res.status === 504 ||
    isQuotaOrFailOpenResponse(res)
  );
}

async function fetchSyncOnce(
  url: string,
  init: RequestInit,
  externalSignal?: AbortSignal
): Promise<Response> {
  if (externalSignal?.aborted) {
    throw new DOMException("Aborted", "AbortError");
  }
  const wireUrl = appendApiToken(url);
  if (init.keepalive) {
    return fetch(wireUrl, init);
  }
  const ac = new AbortController();
  let callerAborted = false;
  let timedOut = false;
  const onAbort = () => {
    callerAborted = true;
    ac.abort();
  };
  externalSignal?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    ac.abort();
  }, SYNC_FETCH_TIMEOUT_MS);

  try {
    return await fetchWithAbortRace(wireUrl, init, ac.signal);
  } catch (err: any) {
    if (callerAborted || externalSignal?.aborted) {
      throw err?.name === "AbortError"
        ? err
        : new DOMException("Aborted", "AbortError");
    }
    if (timedOut) {
      throw new Error("Sync API timeout");
    }
    throw err;
  } finally {
    clearTimeout(timer);
    externalSignal?.removeEventListener("abort", onAbort);
  }
}

interface SyncFetchResult {
  res: Response | null;
  quotaOrUnavailable: boolean;
  offline: boolean;
}

async function syncFetch(
  path: string,
  init: RequestInit,
  externalSignal?: AbortSignal
): Promise<SyncFetchResult> {
  const backupOrigin = !isLocalSyncHost() ? getBackupApiOrigin() : "";

  if (!backupOrigin) {
    try {
      const res = await fetchSyncOnce(path, init, externalSignal);
      if (res.status === 403) maybeReloadForStaleApiToken(res, path);
      return {
        res,
        quotaOrUnavailable: isSyncFailoverStatus(res),
        offline: false,
      };
    } catch (err: any) {
      if (err?.name === "AbortError" || externalSignal?.aborted) {
        throw err;
      }
      const offline = isBrowserOffline();
      return { res: null, quotaOrUnavailable: !offline, offline };
    }
  }

  if (isBackupApiActive()) {
    let backupRes: Response | null = null;
    try {
      backupRes = await fetchSyncOnce(
        `${backupOrigin}${path}`,
        init,
        externalSignal
      );
      if (!isSyncFailoverStatus(backupRes)) {
        if (backupRes.status === 403) maybeReloadForStaleApiToken(backupRes, path);
        return { res: backupRes, quotaOrUnavailable: false, offline: false };
      }
    } catch (err: any) {
      if (err?.name === "AbortError" || externalSignal?.aborted) {
        throw err;
      }
    }

    // Backup failed or unavailable: probe primary once for recovery
    try {
      const primaryRes = await fetchSyncOnce(path, init, externalSignal);
      if (!isSyncFailoverStatus(primaryRes)) {
        if (primaryRes.status === 403) maybeReloadForStaleApiToken(primaryRes, path);
        deactivateBackupApi();
        clearSyncPaused();
        return { res: primaryRes, quotaOrUnavailable: false, offline: false };
      }
      return { res: primaryRes, quotaOrUnavailable: true, offline: false };
    } catch (err: any) {
      if (err?.name === "AbortError" || externalSignal?.aborted) {
        throw err;
      }
      const offline = isBrowserOffline();
      return { res: backupRes, quotaOrUnavailable: !offline, offline };
    }
  }

  let primaryRes: Response | null = null;
  try {
    primaryRes = await fetchSyncOnce(path, init, externalSignal);
    if (!isSyncFailoverStatus(primaryRes)) {
      if (primaryRes.status === 403) maybeReloadForStaleApiToken(primaryRes, path);
      return { res: primaryRes, quotaOrUnavailable: false, offline: false };
    }
  } catch (err: any) {
    if (err?.name === "AbortError" || externalSignal?.aborted) {
      throw err;
    }
    if (isBrowserOffline()) {
      return { res: null, quotaOrUnavailable: false, offline: true };
    }
  }

  // Primary failed or returned quota/fail-open: fail over to backup origin
  try {
    const backupRes = await fetchSyncOnce(
      `${backupOrigin}${path}`,
      init,
      externalSignal
    );
    if (!isSyncFailoverStatus(backupRes)) {
      if (backupRes.status === 403) maybeReloadForStaleApiToken(backupRes, path);
      activateBackupApi();
      clearSyncPaused();
      return { res: backupRes, quotaOrUnavailable: false, offline: false };
    }
    return { res: backupRes, quotaOrUnavailable: true, offline: false };
  } catch (err: any) {
    if (err?.name === "AbortError" || externalSignal?.aborted) {
      throw err;
    }
    const offline = isBrowserOffline();
    return { res: primaryRes, quotaOrUnavailable: !offline, offline };
  }
}

function getDailySyncLimitMessage(): string {
  return t("sync.errDailyLimit", { time: formatDailyResetLocalTime() });
}

export async function requestSyncCode(
  signal?: AbortSignal,
  opts?: { forceFresh?: boolean; bypassLocalCache?: boolean; renewCode?: string }
): Promise<SyncCodeResponse> {
  if (!opts?.forceFresh && !opts?.bypassLocalCache && !opts?.renewCode) {
    const cached = getCachedActiveSyncCode(REUSABLE_SYNC_CODE_MIN_TTL_MS);
    if (cached) {
      return cached;
    }
  }
  const requestFingerprint = computeSyncDataFingerprint();
  const existingGroupId = getSyncGroupId() || getPendingGroupId() || undefined;
  const history = readJsonArray(WATCH_HISTORY_KEY);
  const saved = readJsonArray(WATCH_LATER_KEY);

  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (existingGroupId) {
    headers.Authorization = `Bearer ${existingGroupId}`;
  }

  const { res, quotaOrUnavailable, offline } = await syncFetch(
    "/api/sync/code",
    {
      method: "POST",
      headers,
      body: JSON.stringify({
        ...(opts?.renewCode ? { renewCode: opts.renewCode } : {}),
        history,
        saved,
      }),
    },
    signal
  );

  if (offline || !res) {
    if (quotaOrUnavailable && !offline) {
      markSyncPaused();
      throw new Error(getDailySyncLimitMessage());
    }
    throw new Error(t("sync.errFetch"));
  }
  if (quotaOrUnavailable) {
    markSyncPaused();
    throw new Error(getDailySyncLimitMessage());
  }
  const data = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    code?: string;
    groupId?: string;
    expiresAt?: number;
    paired?: boolean;
    error?: string;
  };

  if (!res.ok || !data.ok || !data.code || !data.groupId || !data.expiresAt) {
    throw new Error(localizeServerSyncError(data.error, t("sync.errCreateFailed")));
  }

  clearSyncPaused();

  const result: SyncCodeResponse = {
    code: data.code,
    groupId: data.groupId,
    expiresAt: data.expiresAt,
    paired: Boolean(data.paired),
  };

  if (!result.paired && !getSyncGroupId()) {
    setPendingGroupId(result.groupId);
  }

  setCachedActiveSyncCode(result, requestFingerprint);
  return result;
}

export async function checkPendingGroupPaired(
  pendingGroupId: string,
  signal?: AbortSignal
): Promise<boolean> {
  if (!pendingGroupId || isDeviceSynced()) return isDeviceSynced();
  const epoch = syncEpoch;
  try {
    const { res, quotaOrUnavailable, offline } = await syncFetch(
      "/api/sync/state",
      {
        cache: "no-store",
        headers: { Authorization: `Bearer ${pendingGroupId}` },
      },
      signal
    );
    if (quotaOrUnavailable && !offline) {
      markSyncPaused();
      return false;
    }
    if (offline || !res || !res.ok) return false;
    const data = (await res.json()) as {
      ok?: boolean;
      paired?: boolean;
      history?: MediaItem[];
      saved?: MediaItem[];
      updatedAt?: number;
    };
    if (!data.ok || !data.paired) return false;
    if (epoch !== syncEpoch || isDeviceSynced()) return false;

    syncEpoch++;
    localStorage.setItem(SYNC_GROUP_ID_KEY, pendingGroupId);
    setPendingGroupId(null);
    clearCachedActiveSyncCode();
    if (Array.isArray(data.history)) writeJsonArray(WATCH_HISTORY_KEY, data.history);
    if (Array.isArray(data.saved)) writeJsonArray(WATCH_LATER_KEY, data.saved);
    setLocalUpdatedAt(data.updatedAt);
    notifySyncUpdated();
    return true;
  } catch {
    return false;
  }
}

export async function pairWithSyncCode(
  rawCode: string,
  signal?: AbortSignal
): Promise<{ ok: boolean; error?: string }> {
  const code = rawCode.replace(/\D/g, "");
  if (!/^\d{4}$/.test(code)) {
    return { ok: false, error: t("sync.errFourDigits") };
  }

  try {
    const history = readJsonArray(WATCH_HISTORY_KEY);
    const saved = readJsonArray(WATCH_LATER_KEY);

    const { res, quotaOrUnavailable, offline } = await syncFetch(
      "/api/sync/pair",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code, history, saved }),
      },
      signal
    );
    if (quotaOrUnavailable && !offline) {
      markSyncPaused();
      return { ok: false, error: getDailySyncLimitMessage() };
    }
    if (offline || !res) {
      return { ok: false, error: t("sync.errNetworkPair") };
    }
    const data = (await res.json().catch(() => ({}))) as {
      ok?: boolean;
      groupId?: string;
      history?: MediaItem[];
      saved?: MediaItem[];
      updatedAt?: number;
      error?: string;
    };

    if (!res.ok || !data.ok || !data.groupId) {
      return {
        ok: false,
        error: localizeServerSyncError(data.error, t("sync.errInvalidCode")),
      };
    }

    syncEpoch++;
    pullAbort?.abort();
    pullAbort = null;
    localStorage.setItem(SYNC_GROUP_ID_KEY, data.groupId);
    setPendingGroupId(null);
    setPendingSyncPush(false);
    clearCachedActiveSyncCode();
    clearSyncPaused();
    if (Array.isArray(data.history)) writeJsonArray(WATCH_HISTORY_KEY, data.history);
    if (Array.isArray(data.saved)) writeJsonArray(WATCH_LATER_KEY, data.saved);
    setLocalUpdatedAt(data.updatedAt);
    lastPullAt = Date.now();
    notifySyncUpdated();
    return { ok: true };
  } catch {
    return { ok: false, error: t("sync.errNetworkPair") };
  }
}

export async function pullSyncState(force = false): Promise<boolean> {
  attachSyncLifecycleListeners();
  if (isSyncPaused() || isBrowserOffline()) return false;
  const groupId = getSyncGroupId();
  if (!groupId || progressDirty || pushInflightCount > 0) return false;

  const now = Date.now();
  if (!force && now - lastPullAt < PULL_THROTTLE_MS) {
    return false;
  }
  if (pullPromise) return pullPromise;

  if (hasPendingSyncPush()) {
    pullPromise = pushSyncState({
      history: readJsonArray(WATCH_HISTORY_KEY),
      saved: readJsonArray(WATCH_LATER_KEY),
      historyMode: "merge",
      savedMode: "merge",
    }).finally(() => {
      pullPromise = null;
    });
    return pullPromise;
  }

  const epoch = syncEpoch;
  const controller = new AbortController();
  pullAbort = controller;

  pullPromise = (async () => {
    try {
      const since = getLocalUpdatedAt();
      const qs = since > 0 ? `?since=${since}` : "";
      const { res, quotaOrUnavailable, offline } = await syncFetch(
        `/api/sync/state${qs}`,
        {
          cache: "no-store",
          headers: { Authorization: `Bearer ${groupId}` },
        },
        controller.signal
      );
      lastPullAt = Date.now();
      if (quotaOrUnavailable && !offline) {
        markSyncPaused();
        return false;
      }
      if (offline || !res || !res.ok) return false;

      const data = (await res.json()) as {
        ok?: boolean;
        unchanged?: boolean;
        history?: MediaItem[];
        saved?: MediaItem[];
        updatedAt?: number;
      };
      if (!data.ok) return false;
      clearSyncPaused();
      if (data.unchanged) return false;

      if (
        epoch !== syncEpoch ||
        getSyncGroupId() !== groupId ||
        progressDirty ||
        pushInflightCount > 0 ||
        (typeof data.updatedAt === "number" && data.updatedAt < getLocalUpdatedAt())
      ) {
        return false;
      }
      if (Array.isArray(data.history)) writeJsonArray(WATCH_HISTORY_KEY, data.history);
      if (Array.isArray(data.saved)) writeJsonArray(WATCH_LATER_KEY, data.saved);
      setLocalUpdatedAt(data.updatedAt);
      notifySyncUpdated();
      return true;
    } catch {
      return false;
    } finally {
      if (pullAbort === controller) {
        pullAbort = null;
      }
      pullPromise = null;
    }
  })();

  return pullPromise;
}

export interface PushSyncOptions {
  history?: MediaItem[];
  saved?: MediaItem[];
  historyMode?: "merge" | "replace";
  savedMode?: "merge" | "replace";
  keepalive?: boolean;
  markPendingBeforeFlight?: boolean;
}

async function executePushSync(opts: PushSyncOptions): Promise<boolean> {
  const groupId = getSyncGroupId();
  if (!groupId) return false;

  if (isSyncPaused() || isBrowserOffline()) {
    setPendingSyncPush(true);
    return false;
  }

  const epoch = ++syncEpoch;
  pullAbort?.abort();
  pullAbort = null;

  const hadPendingOffline = hasPendingSyncPush();
  if (opts.markPendingBeforeFlight) {
    // Persist pending marker synchronously before pagehide keepalive flight; cleared on success
    setPendingSyncPush(true);
  }
  const effectiveHistory =
    opts.history !== undefined
      ? opts.keepalive
        ? opts.history
        : readJsonArray(WATCH_HISTORY_KEY)
      : hadPendingOffline
      ? readJsonArray(WATCH_HISTORY_KEY)
      : undefined;
  const effectiveSaved =
    opts.saved !== undefined
      ? opts.keepalive
        ? opts.saved
        : readJsonArray(WATCH_LATER_KEY)
      : hadPendingOffline
      ? readJsonArray(WATCH_LATER_KEY)
      : undefined;
  // When recovering offline edits, force merge mode so concurrent updates from other devices are never wiped,
  // but never downgrade an explicit "replace" push (Delete / Clear).
  const effectiveHistoryMode =
    opts.historyMode === "replace"
      ? "replace"
      : hadPendingOffline
      ? "merge"
      : opts.historyMode;
  const effectiveSavedMode =
    opts.savedMode === "replace"
      ? "replace"
      : hadPendingOffline
      ? "merge"
      : opts.savedMode;

  let payloadSaved = effectiveSaved;
  let bodyJson = JSON.stringify({
    history: effectiveHistory,
    saved: payloadSaved,
    historyMode: effectiveHistoryMode,
    savedMode: effectiveSavedMode,
  });
  let omittedSavedForKeepalive = false;
  if (opts.keepalive && payloadSaved !== undefined) {
    const byteLen =
      typeof TextEncoder === "function"
        ? new TextEncoder().encode(bodyJson).byteLength
        : bodyJson.length * 2;
    if (byteLen > 60_000) {
      // Chromium rejects fetch keepalive bodies > 64 KiB; send history now and keep pending flag
      // so the full Saved + History merge flushes on the next page visit.
      payloadSaved = undefined;
      omittedSavedForKeepalive = true;
      setPendingSyncPush(true);
      bodyJson = JSON.stringify({
        history: effectiveHistory,
        historyMode: effectiveHistoryMode,
        savedMode: effectiveSavedMode,
      });
    }
  }

  pushInflightCount++;
  try {
    const { res, quotaOrUnavailable, offline } = await syncFetch(
      "/api/sync/state",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${groupId}`,
        },
        keepalive: Boolean(opts.keepalive),
        body: bodyJson,
      }
    );
    if (quotaOrUnavailable && !offline) {
      if (getSyncGroupId() === groupId) setPendingSyncPush(true);
      markSyncPaused();
      return false;
    }
    if (offline || !res || !res.ok) {
      if (getSyncGroupId() === groupId) setPendingSyncPush(true);
      return false;
    }

    const data = (await res.json()) as {
      ok?: boolean;
      history?: MediaItem[];
      saved?: MediaItem[];
      updatedAt?: number;
    };
    if (!data.ok) {
      if (getSyncGroupId() === groupId) setPendingSyncPush(true);
      return false;
    }

    if (getSyncGroupId() !== groupId || epoch !== syncEpoch) {
      return false;
    }
    if (effectiveHistoryMode === "merge" && !progressDirty && Array.isArray(data.history)) {
      writeJsonArray(WATCH_HISTORY_KEY, data.history);
    }
    if (effectiveSavedMode === "merge" && Array.isArray(data.saved)) {
      writeJsonArray(WATCH_LATER_KEY, data.saved);
    }
    setLocalUpdatedAt(data.updatedAt);
    lastPullAt = Date.now();
    clearSyncPaused();
    if (
      !omittedSavedForKeepalive &&
      (hadPendingOffline || opts.keepalive || opts.markPendingBeforeFlight)
    ) {
      setPendingSyncPush(false);
      if (hadPendingOffline) {
        notifySyncUpdated();
      }
    }
    return true;
  } catch {
    if (getSyncGroupId() === groupId) setPendingSyncPush(true);
    return false;
  } finally {
    pushInflightCount = Math.max(0, pushInflightCount - 1);
  }
}

export async function pushSyncState(opts: PushSyncOptions): Promise<boolean> {
  attachSyncLifecycleListeners();
  if (!getSyncGroupId()) return false;

  if (opts.keepalive) {
    return executePushSync(opts);
  }

  const next = pushQueueTail.then(
    () => executePushSync(opts),
    () => executePushSync(opts)
  );
  pushQueueTail = next.catch(() => false);
  return next;
}

function attachSyncLifecycleListeners(): void {
  if (lifecycleListenersAttached || typeof window === "undefined") return;
  lifecycleListenersAttached = true;
  window.addEventListener("pagehide", () => {
    flushHistoryProgressSync(true);
  });
  const handleRecoverySignal = () => {
    lastPullAt = 0;
    clearSyncPaused();
    void pullSyncState(true);
  };
  window.addEventListener("online", handleRecoverySignal);
  window.addEventListener("api-primary-recovered", handleRecoverySignal);
}

export function queueHistoryProgressSync(immediate = false): void {
  if (!isDeviceSynced()) return;
  attachSyncLifecycleListeners();
  progressDirty = true;

  const now = Date.now();
  const elapsed = now - lastProgressPushAt;

  if (immediate || elapsed >= PROGRESS_SYNC_INTERVAL_MS) {
    flushHistoryProgressSync(false);
    return;
  }

  if (!progressSyncTimer) {
    const waitMs = Math.max(1000, PROGRESS_SYNC_INTERVAL_MS - elapsed);
    progressSyncTimer = setTimeout(() => {
      progressSyncTimer = null;
      if (progressDirty) {
        flushHistoryProgressSync(false);
      }
    }, waitMs);
  }
}

export function flushHistoryProgressSync(keepalive = false): void {
  if (progressSyncTimer) {
    clearTimeout(progressSyncTimer);
    progressSyncTimer = null;
  }
  if (!progressDirty || !isDeviceSynced()) {
    progressDirty = false;
    return;
  }
  progressDirty = false;
  lastProgressPushAt = Date.now();
  const history = readJsonArray(WATCH_HISTORY_KEY);
  void pushSyncState({
    history,
    historyMode: "merge",
    keepalive,
    markPendingBeforeFlight: keepalive,
  });
}

export function disconnectSync(mode: "keep" | "clear"): void {
  syncEpoch++;
  pullAbort?.abort();
  pullAbort = null;
  if (progressSyncTimer) {
    clearTimeout(progressSyncTimer);
    progressSyncTimer = null;
  }
  progressDirty = false;
  lastPullAt = 0;

  if (typeof window === "undefined") return;
  try {
    localStorage.removeItem(SYNC_GROUP_ID_KEY);
    localStorage.removeItem(SYNC_UPDATED_AT_KEY);
  } catch {}
  setPendingGroupId(null);
  setPendingSyncPush(false);
  clearCachedActiveSyncCode();
  try {
    sessionStorage.removeItem(SYNC_PAUSED_UNTIL_KEY);
  } catch {}

  if (mode === "clear") {
    try {
      localStorage.removeItem(WATCH_HISTORY_KEY);
      localStorage.removeItem(WATCH_LATER_KEY);
    } catch {}
  }

  notifySyncUpdated();
}
