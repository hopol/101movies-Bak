import { appendApiToken, maybeReloadForStaleApiToken } from "./api";
import { isDesktopPointerEnvironment } from "./utils";

const VENDOR_SCRIPT_URL = "/vendor/trystero-mqtt-0.27.0.min.js";
const APP_ID = "101movies-watch-party-v1";
const PASSWORD_PREFIX = "101movies-wp-v1:";
const SESSION_KEY = "wp_session_v1";
const METRIC_SESSION_KEY = "wp_m_v1";
const METRIC_MAX_STORED_ROOMS = 4;
const METRIC_ENTRY_TTL_MS = 6 * 60 * 60 * 1000;
const DEBUG_SESSION_KEY = "wp_debug_v1";

// Zero-Worker static milestone pings (/wp-m/*.txt).
// Note: d5m / d30m / d60m fire PER PARTICIPANT (both Host and Guest) while connected
// with >= 1 peer, pairing with conn-host + conn-guest (total connected participants).
// conn-host alone counts unique 2+ person rooms; 1 + conn-guest / conn-host gives avg room size.
type WatchPartyMetricName =
  | "create"
  | "join"
  | "conn-host"
  | "conn-guest"
  | "d5m"
  | "d30m"
  | "d60m"
  | "err-timeout"
  | "err-full"
  | "err-join"
  | "err-load";

const CONNECTED_DURATION_MILESTONES: ReadonlyArray<{
  name: WatchPartyMetricName;
  ms: number;
}> = [
  { name: "d5m", ms: 5 * 60_000 },
  { name: "d30m", ms: 30 * 60_000 },
  { name: "d60m", ms: 60 * 60_000 },
];

interface StoredMetricEntry {
  fired: string[];
  connectedMs: number;
  updatedAt: number;
}

function readMetricStore(): Record<string, StoredMetricEntry> {
  const out: Record<string, StoredMetricEntry> = {};
  if (typeof window === "undefined") return out;
  try {
    const raw = window.sessionStorage?.getItem(METRIC_SESSION_KEY);
    if (!raw) return out;
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return out;
    const now = Date.now();
    for (const [code, val] of Object.entries(parsed as Record<string, unknown>)) {
      if (!/^\d{6}$/.test(code) || !val || typeof val !== "object" || Array.isArray(val)) {
        continue;
      }
      const obj = val as Record<string, unknown>;
      const updatedAt =
        typeof obj.updatedAt === "number" && Number.isFinite(obj.updatedAt)
          ? obj.updatedAt
          : 0;
      if (updatedAt <= 0 || now - updatedAt > METRIC_ENTRY_TTL_MS) {
        continue;
      }
      const fired = Array.isArray(obj.fired)
        ? obj.fired.filter((x): x is string => typeof x === "string")
        : [];
      const connectedMs =
        typeof obj.connectedMs === "number" && Number.isFinite(obj.connectedMs) && obj.connectedMs >= 0
          ? obj.connectedMs
          : 0;
      out[code] = { fired, connectedMs, updatedAt };
    }
  } catch {}
  return out;
}

function writeMetricStore(store: Record<string, StoredMetricEntry>): void {
  if (typeof window === "undefined") return;
  try {
    const now = Date.now();
    const entries = Object.entries(store)
      .filter(([code, e]) => /^\d{6}$/.test(code) && e && now - e.updatedAt <= METRIC_ENTRY_TTL_MS)
      .sort((a, b) => b[1].updatedAt - a[1].updatedAt)
      .slice(0, METRIC_MAX_STORED_ROOMS);
    const trimmed: Record<string, StoredMetricEntry> = {};
    for (const [code, e] of entries) {
      trimmed[code] = e;
    }
    window.sessionStorage?.setItem(METRIC_SESSION_KEY, JSON.stringify(trimmed));
  } catch {}
}

function sendWatchPartyMetric(name: WatchPartyMetricName): void {
  if (typeof window === "undefined" || typeof fetch !== "function") return;
  try {
    const nonce = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
    void fetch(`/wp-m/${name}.txt?_=${nonce}`, {
      method: "GET",
      cache: "no-store",
      credentials: "omit",
      keepalive: true,
    }).catch(() => {});
  } catch {}
}

function fireRoomMetricOnce(
  roomCode: string,
  name: WatchPartyMetricName,
  exclusiveWith?: WatchPartyMetricName
): void {
  if (!/^\d{6}$/.test(roomCode)) return;
  const store = readMetricStore();
  const entry: StoredMetricEntry = store[roomCode] || {
    fired: [],
    connectedMs: 0,
    updatedAt: Date.now(),
  };
  if (
    entry.fired.indexOf(name) >= 0 ||
    (exclusiveWith && entry.fired.indexOf(exclusiveWith) >= 0)
  ) {
    return;
  }
  entry.fired.push(name);
  entry.updatedAt = Date.now();
  store[roomCode] = entry;
  writeMetricStore(store);
  sendWatchPartyMetric(name);
}

function mapErrorCodeToMetric(
  errorCode: WatchPartyErrorCode
): WatchPartyMetricName | null {
  switch (errorCode) {
    case "timeout":
      return "err-timeout";
    case "room-full":
      return "err-full";
    case "join-failed":
      return "err-join";
    case "load-failed":
      return "err-load";
    default:
      return null;
  }
}
const MAX_ROOM_USERS = 8;
const GUEST_CONNECT_TIMEOUT_MS = 20_000;
const TURN_FETCH_TIMEOUT_MS = 3_500;
const MAX_TURN_CACHE_MS = 6 * 60 * 60 * 1000;
const HEARTBEAT_INTERVAL_MS = 2_500;
const SEEK_DEBOUNCE_MS = 120;
const CLOCK_SYNC_INTERVAL_MS = 15_000;
const CLOCK_WINDOW_RESET_MS = 60_000;
const POST_SEEK_COOLDOWN_MS = 600;
const DRIFT_HARD_SEEK_SEC = 1.8;
const DRIFT_EVENT_SEEK_SEC = 0.6;
const DRIFT_PAUSE_SEEK_SEC = 0.45;
const DRIFT_NUDGE_ENTER_SEC = 0.35;
const DRIFT_NUDGE_EXIT_SEC = 0.15;
const DRIFT_NUDGE_FACTOR = 0.04;
const READY_HOLD_CAP_MS = 2_800;
const HOST_HANDOFF_GRACE_MS = 8_000;
const HANDOFF_NOTICE_MS = 3_800;
const REACT_WINDOW_MS = 1_000;
const MAX_REACTIONS_PER_SEC = 4;
const HOST_LEAVE_FLUSH_MS = 90;

const RELAY_URLS = [
  "wss://broker.emqx.io:8084/mqtt",
  "wss://broker-cn.emqx.io:8084/mqtt",
  "wss://public:public@public.cloud.shiftr.io",
  "wss://broker.hivemq.com:8884/mqtt",
];

const DEFAULT_ICE_SERVERS: RTCIceServer[] = [
  { urls: "stun:stun.chat.bilibili.com:3478" },
  { urls: "stun:stun.douyucdn.cn:18000" },
  { urls: "stun:stun.cloudflare.com:3478" },
];

export interface TurnServerConfig {
  urls: string | string[];
  username?: string;
  credential?: string;
  credentialType?: string;
}

export type WatchPartyRole = "idle" | "host" | "guest";
export type WatchPartyErrorCode = "room-full" | "timeout" | "load-failed" | "join-failed" | null;
export type WatchPartyStateReason =
  | "snapshot"
  | "heartbeat"
  | "play"
  | "pause"
  | "seek"
  | "rate"
  | "buffer"
  | "media";

export interface WatchPartyManualPick {
  sourceId: string;
  vodName: string;
  keyword: string;
}

export interface WatchPartyMediaRef {
  type: "movie" | "tv";
  id: string;
  sourceId?: string;
  seasonNumber?: number;
  episodeIndex?: number;
  episodeLabel?: string;
  manualPick?: WatchPartyManualPick;
}

export interface WatchPartyHostState {
  media: WatchPartyMediaRef | null;
  playing: boolean;
  buffering: boolean;
  currentTime: number;
  playbackRate: number;
  sentAt: number;
  seq: number;
  reason: WatchPartyStateReason;
  hold?: boolean;
  holdSeq?: number;
}

export type WatchPartyHostStateDraft = Omit<
  WatchPartyHostState,
  "sentAt" | "seq" | "reason" | "hold" | "holdSeq"
>;

export type WatchPartyHandoffNotice = "promoted" | "switched" | null;

export interface WatchPartySnapshot {
  role: WatchPartyRole;
  roomCode: string;
  connecting: boolean;
  peerCount: number;
  hostConnected: boolean;
  hostDisconnected: boolean;
  errorCode: WatchPartyErrorCode;
  lastJoinCode: string;
  hostState: WatchPartyHostState | null;
  clockOffsetMs: number;
  rttMs: number | null;
  handoffNotice: WatchPartyHandoffNotice;
  syncHoldActive: boolean;
}

interface StoredSession {
  roomCode: string;
  role: "host" | "guest";
  hostToken: string;
  joinedAt: number;
  hostEpoch?: number;
}

interface HelloPayload {
  role: "host" | "guest";
  hostToken?: string;
  joinedAt: number;
  hostEpoch?: number;
}

interface ClockQueryPayload {
  t0: number;
}

interface ClockAnswerPayload {
  t0: number;
  hostNow: number;
}

interface RoomFullPayload {
  reason: "room-full";
}

interface ReactionPayload {
  id: number;
}

interface ReadyAckPayload {
  holdSeq: number;
}

interface HostLeavePayload {
  reason: "leave";
}

interface PeerMeta {
  peerId: string;
  role: "host" | "guest";
  joinedAt: number;
  hostEpoch?: number;
}

interface TrysteroPeerContext {
  peerId: string;
  userId: string;
  roles?: string[];
}

interface TrysteroMessageAction<T> {
  send: (data: T, options?: { target?: string | string[] | null }) => Promise<void>;
  onMessage: (handler: (data: T, context: TrysteroPeerContext) => unknown) => () => void;
}

interface TrysteroPeerInfo {
  userId: string;
  connection: RTCPeerConnection | null;
  direct: boolean;
  hops: number;
  roles: string[];
}

interface TrysteroRoom {
  makeAction: <T>(namespace: string) => TrysteroMessageAction<T>;
  ping: (id: string) => Promise<number>;
  leave: () => Promise<void>;
  getSelf: () => Promise<{ peerId: string; userId: string }>;
  getPeers: () => Record<string, TrysteroPeerInfo>;
  onPeerJoin: (handler: (context: TrysteroPeerContext) => unknown) => () => void;
  onPeerLeave: (handler: (context: { peerId: string; userId: string }) => unknown) => () => void;
  onError: (handler: (error: { code: string; message: string; peerId?: string; cause?: unknown }) => unknown) => () => void;
}

interface TrysteroMqttGlobal {
  joinRoom: (config: Record<string, unknown>, roomId: string) => TrysteroRoom;
  getRelaySockets: () => Record<string, WebSocket>;
  defaultRelayUrls?: string[];
}

declare global {
  interface Window {
    __TrysteroMqtt?: TrysteroMqttGlobal;
  }
}

export interface ReconcileGuestHelpers {
  markProgrammaticSeek: () => void;
  onAutoplayBlocked: (needsManualPlay: boolean) => void;
  tryMutedAutoplay?: () => void;
  isSeekingOrPending?: () => boolean;
}

type WatchPartyListener = (snap: WatchPartySnapshot, event: string) => void;

const ALLOWED_REASONS: Record<string, boolean> = {
  snapshot: true,
  heartbeat: true,
  play: true,
  pause: true,
  seek: true,
  rate: true,
  buffer: true,
  media: true,
};

let vendorLoadPromise: Promise<TrysteroMqttGlobal | null> | null = null;

// Extensible hook for future TURN servers if strict Symmetric NAT / CGNAT users need relay fallback
let customTurnConfig: TurnServerConfig[] = [];
let cachedTurnServers: TurnServerConfig[] = [];
let cachedTurnExpiresAt = 0;
let turnFetchInflight: Promise<TurnServerConfig[]> | null = null;

function sanitizeTurnServers(raw: unknown): TurnServerConfig[] {
  if (!Array.isArray(raw)) return [];
  const out: TurnServerConfig[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const rawUrls = Array.isArray(obj.urls)
      ? obj.urls
      : typeof obj.urls === "string"
      ? [obj.urls]
      : [];
    const urls = rawUrls
      .filter((u): u is string => typeof u === "string")
      .map((u) => u.trim())
      .filter((u) => /^turns?:/i.test(u));
    const username =
      typeof obj.username === "string" ? obj.username.trim() : "";
    const credential =
      typeof obj.credential === "string" ? obj.credential.trim() : "";
    if (urls.length > 0 && username && credential) {
      out.push({ urls, username, credential });
    }
  }
  return out;
}

const TURN_SESSION_CACHE_KEY = "wp_turn_cache_v1";

function readTurnSessionCache(): TurnServerConfig[] {
  try {
    const raw = window.sessionStorage?.getItem(TURN_SESSION_CACHE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as { servers?: unknown; expiresAt?: unknown };
    const expiresAt = typeof parsed?.expiresAt === "number" ? parsed.expiresAt : 0;
    if (Date.now() >= expiresAt) {
      window.sessionStorage?.removeItem(TURN_SESSION_CACHE_KEY);
      return [];
    }
    const servers = sanitizeTurnServers(parsed?.servers);
    if (servers.length > 0) {
      cachedTurnServers = servers;
      cachedTurnExpiresAt = expiresAt;
      return servers;
    }
  } catch {}
  return [];
}

function writeTurnSessionCache(servers: TurnServerConfig[], expiresAt: number): void {
  try {
    window.sessionStorage?.setItem(
      TURN_SESSION_CACHE_KEY,
      JSON.stringify({ servers, expiresAt })
    );
  } catch {}
}

function fetchWatchPartyTurnServers(): Promise<TurnServerConfig[]> {
  if (typeof window === "undefined" || typeof fetch !== "function") {
    return Promise.resolve([]);
  }
  if (cachedTurnServers.length > 0 && Date.now() < cachedTurnExpiresAt) {
    return Promise.resolve(cachedTurnServers);
  }
  const sessionCached = readTurnSessionCache();
  if (sessionCached.length > 0) {
    return Promise.resolve(sessionCached);
  }
  if (turnFetchInflight) {
    return turnFetchInflight;
  }

  const controller =
    typeof AbortController === "function" ? new AbortController() : null;
  const timer = controller
    ? setTimeout(() => {
        try {
          controller.abort();
        } catch {}
      }, TURN_FETCH_TIMEOUT_MS)
    : null;

  turnFetchInflight = fetch(
    appendApiToken("/api/party/ice"),
    controller ? { signal: controller.signal } : undefined
  )
    .then(async (res) => {
      if (res.status === 403) {
        maybeReloadForStaleApiToken(res, "/api/party/ice");
        return [];
      }
      if (!res.ok) return [];
      const data = await res.json().catch(() => null);
      const servers = sanitizeTurnServers(data?.iceServers);
      if (servers.length > 0) {
        const ttlSec =
          typeof data?.ttl === "number" && Number.isFinite(data.ttl) && data.ttl > 0
            ? data.ttl
            : 3600;
        cachedTurnServers = servers;
        cachedTurnExpiresAt =
          Date.now() + Math.min(ttlSec * 750, 5_400_000, MAX_TURN_CACHE_MS);
        writeTurnSessionCache(servers, cachedTurnExpiresAt);
      }
      return servers;
    })
    .catch(() => [])
    .finally(() => {
      if (timer !== null) clearTimeout(timer);
      turnFetchInflight = null;
    });

  return turnFetchInflight;
}

export function setWatchPartyTurnConfig(servers: TurnServerConfig[]): void {
  customTurnConfig = Array.isArray(servers) ? servers.slice() : [];
}

export function isWatchPartySupported(): boolean {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return false;
  }
  return Boolean(
    isDesktopPointerEnvironment() &&
      window.isSecureContext &&
      typeof (window as any).RTCPeerConnection === "function" &&
      typeof (window as any).crypto !== "undefined" &&
      typeof (window as any).crypto.subtle !== "undefined" &&
      typeof (window as any).crypto.randomUUID === "function" &&
      typeof (Promise as any).withResolvers === "function" &&
      typeof (Object as any).hasOwn === "function" &&
      typeof (window as any).BigInt === "function"
  );
}

export function isPartyDebug(): boolean {
  if (typeof window === "undefined") return false;
  try {
    if (window.sessionStorage?.getItem(DEBUG_SESSION_KEY) === "1") {
      return true;
    }
    const qs = new URLSearchParams(window.location.search || "");
    if (qs.get("partydebug") === "1") {
      return true;
    }
  } catch {}
  return false;
}

function debugLog(...args: unknown[]): void {
  if (!isPartyDebug()) return;
  try {
    console.log("[WatchParty]", ...args);
  } catch {}
}

export function formatRoomCodeDisplay(code: string): string {
  const clean = String(code || "").replace(/\D/g, "").slice(0, 6);
  if (clean.length <= 3) return clean;
  return `${clean.slice(0, 3)} ${clean.slice(3)}`;
}

export function generateRoomCode(): string {
  try {
    if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
      const buf = new Uint32Array(1);
      crypto.getRandomValues(buf);
      return String(buf[0] % 1_000_000).padStart(6, "0");
    }
  } catch {}
  return String(Math.floor(Math.random() * 1_000_000)).padStart(6, "0");
}

function generateHostToken(): string {
  try {
    if (typeof (window as any).crypto?.randomUUID === "function") {
      return String((window as any).crypto.randomUUID()).replace(/-/g, "");
    }
  } catch {}
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 14)}`;
}

function readStoredSession(): StoredSession | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.sessionStorage?.getItem(SESSION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (
      parsed &&
      typeof parsed === "object" &&
      typeof parsed.roomCode === "string" &&
      /^\d{6}$/.test(parsed.roomCode) &&
      (parsed.role === "host" || parsed.role === "guest") &&
      typeof parsed.hostToken === "string" &&
      parsed.hostToken.length <= 128 &&
      typeof parsed.joinedAt === "number" &&
      Number.isFinite(parsed.joinedAt)
    ) {
      const hostEpoch =
        typeof parsed.hostEpoch === "number" &&
        Number.isInteger(parsed.hostEpoch) &&
        parsed.hostEpoch >= 0 &&
        parsed.hostEpoch <= 1_000_000
          ? parsed.hostEpoch
          : 0;
      return {
        roomCode: parsed.roomCode,
        role: parsed.role,
        hostToken: parsed.hostToken,
        joinedAt: parsed.joinedAt,
        hostEpoch,
      };
    }
  } catch {}
  return null;
}

function saveStoredSession(session: StoredSession): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage?.setItem(SESSION_KEY, JSON.stringify(session));
  } catch {}
}

function clearStoredSession(): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage?.removeItem(SESSION_KEY);
  } catch {}
}

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return Boolean(val) && typeof val === "object" && !Array.isArray(val);
}

function validateOptionalShortString(val: unknown, maxLen = 160): string | undefined {
  if (val === undefined || val === null) return undefined;
  if (typeof val !== "string") return undefined;
  const trimmed = val.trim();
  if (!trimmed || trimmed.length > maxLen) return undefined;
  return trimmed;
}

function validateHelloPayload(raw: unknown): HelloPayload | null {
  if (!isPlainRecord(raw)) return null;
  if (raw.role !== "host" && raw.role !== "guest") return null;
  if (typeof raw.joinedAt !== "number" || !Number.isFinite(raw.joinedAt) || raw.joinedAt < 0) {
    return null;
  }
  const hostToken = validateOptionalShortString(raw.hostToken, 128);
  let hostEpoch: number | undefined;
  if (raw.hostEpoch !== undefined) {
    if (
      typeof raw.hostEpoch !== "number" ||
      !Number.isInteger(raw.hostEpoch) ||
      raw.hostEpoch < 0 ||
      raw.hostEpoch > 1_000_000
    ) {
      return null;
    }
    hostEpoch = raw.hostEpoch;
  }
  return {
    role: raw.role,
    ...(hostToken ? { hostToken } : {}),
    joinedAt: raw.joinedAt,
    ...(hostEpoch !== undefined ? { hostEpoch } : {}),
  };
}

function validateMediaRef(raw: unknown): WatchPartyMediaRef | null | "invalid" {
  if (raw === null) return null;
  if (!isPlainRecord(raw)) return "invalid";
  if (raw.type !== "movie" && raw.type !== "tv") return "invalid";
  if (typeof raw.id !== "string" || !/^\d{1,12}$/.test(raw.id)) return "invalid";

  const out: WatchPartyMediaRef = { type: raw.type, id: raw.id };
  const sourceId = validateOptionalShortString(raw.sourceId, 160);
  if (sourceId) out.sourceId = sourceId;

  if (raw.seasonNumber !== undefined) {
    if (
      typeof raw.seasonNumber !== "number" ||
      !Number.isInteger(raw.seasonNumber) ||
      raw.seasonNumber < 0 ||
      raw.seasonNumber > 200
    ) {
      return "invalid";
    }
    out.seasonNumber = raw.seasonNumber;
  }

  if (raw.episodeIndex !== undefined) {
    if (
      typeof raw.episodeIndex !== "number" ||
      !Number.isInteger(raw.episodeIndex) ||
      raw.episodeIndex < 0 ||
      raw.episodeIndex > 5000
    ) {
      return "invalid";
    }
    out.episodeIndex = raw.episodeIndex;
  }

  const episodeLabel = validateOptionalShortString(raw.episodeLabel, 160);
  if (episodeLabel) out.episodeLabel = episodeLabel;

  if (raw.manualPick !== undefined && raw.manualPick !== null) {
    if (!isPlainRecord(raw.manualPick)) return "invalid";
    const mpSourceId = validateOptionalShortString(raw.manualPick.sourceId, 160);
    const mpVodName = validateOptionalShortString(raw.manualPick.vodName, 200);
    const mpKeyword = validateOptionalShortString(raw.manualPick.keyword, 200);
    if (!mpSourceId || !mpVodName || !mpKeyword) return "invalid";
    out.manualPick = {
      sourceId: mpSourceId,
      vodName: mpVodName,
      keyword: mpKeyword,
    };
  }

  return out;
}

function validateHostStatePayload(raw: unknown): WatchPartyHostState | null {
  if (!isPlainRecord(raw)) return null;
  const media = validateMediaRef(raw.media);
  if (media === "invalid") return null;
  if (typeof raw.playing !== "boolean" || typeof raw.buffering !== "boolean") {
    return null;
  }
  if (
    typeof raw.currentTime !== "number" ||
    !Number.isFinite(raw.currentTime) ||
    raw.currentTime < 0 ||
    raw.currentTime >= 86400
  ) {
    return null;
  }
  if (
    typeof raw.playbackRate !== "number" ||
    !Number.isFinite(raw.playbackRate) ||
    raw.playbackRate < 0.25 ||
    raw.playbackRate > 4
  ) {
    return null;
  }
  if (typeof raw.sentAt !== "number" || !Number.isFinite(raw.sentAt) || raw.sentAt <= 0) {
    return null;
  }
  if (
    typeof raw.seq !== "number" ||
    !Number.isInteger(raw.seq) ||
    raw.seq < 0 ||
    raw.seq > 1_000_000_000
  ) {
    return null;
  }
  if (typeof raw.reason !== "string" || !ALLOWED_REASONS[raw.reason]) {
    return null;
  }

  let hold: boolean | undefined;
  if (raw.hold !== undefined) {
    if (typeof raw.hold !== "boolean") return null;
    hold = raw.hold;
  }

  let holdSeq: number | undefined;
  if (raw.holdSeq !== undefined) {
    if (
      typeof raw.holdSeq !== "number" ||
      !Number.isInteger(raw.holdSeq) ||
      raw.holdSeq < 0 ||
      raw.holdSeq > 1_000_000_000
    ) {
      return null;
    }
    holdSeq = raw.holdSeq;
  }

  return {
    media,
    playing: raw.playing,
    buffering: raw.buffering,
    currentTime: raw.currentTime,
    playbackRate: raw.playbackRate,
    sentAt: raw.sentAt,
    seq: raw.seq,
    reason: raw.reason as WatchPartyStateReason,
    ...(hold !== undefined ? { hold } : {}),
    ...(holdSeq !== undefined ? { holdSeq } : {}),
  };
}

function validateReactionPayload(raw: unknown): ReactionPayload | null {
  if (!isPlainRecord(raw)) return null;
  if (typeof raw.id !== "number" || !Number.isInteger(raw.id) || raw.id < 1 || raw.id > 6) {
    return null;
  }
  return { id: raw.id };
}

function validateReadyAckPayload(raw: unknown): ReadyAckPayload | null {
  if (!isPlainRecord(raw)) return null;
  if (
    typeof raw.holdSeq !== "number" ||
    !Number.isInteger(raw.holdSeq) ||
    raw.holdSeq <= 0 ||
    raw.holdSeq > 1_000_000_000
  ) {
    return null;
  }
  return { holdSeq: raw.holdSeq };
}

function validateClockQuery(raw: unknown): ClockQueryPayload | null {
  if (!isPlainRecord(raw)) return null;
  if (typeof raw.t0 !== "number" || !Number.isFinite(raw.t0) || raw.t0 <= 0) {
    return null;
  }
  return { t0: raw.t0 };
}

function validateClockAnswer(raw: unknown): ClockAnswerPayload | null {
  if (!isPlainRecord(raw)) return null;
  if (
    typeof raw.t0 !== "number" ||
    !Number.isFinite(raw.t0) ||
    raw.t0 <= 0 ||
    typeof raw.hostNow !== "number" ||
    !Number.isFinite(raw.hostNow) ||
    raw.hostNow <= 0
  ) {
    return null;
  }
  return { t0: raw.t0, hostNow: raw.hostNow };
}

function loadTrysteroMqtt(): Promise<TrysteroMqttGlobal | null> {
  if (typeof document === "undefined") {
    return Promise.resolve(null);
  }
  if (window.__TrysteroMqtt && typeof window.__TrysteroMqtt.joinRoom === "function") {
    return Promise.resolve(window.__TrysteroMqtt);
  }
  if (vendorLoadPromise) {
    return vendorLoadPromise;
  }

  vendorLoadPromise = new Promise<TrysteroMqttGlobal | null>((resolve) => {
    const script = document.createElement("script");
    script.src = VENDOR_SCRIPT_URL;
    script.async = true;
    script.onload = () => {
      const mod = window.__TrysteroMqtt ?? null;
      if (mod && typeof mod.joinRoom === "function") {
        resolve(mod);
      } else {
        vendorLoadPromise = null;
        script.remove();
        resolve(null);
      }
    };
    script.onerror = () => {
      vendorLoadPromise = null;
      script.remove();
      resolve(null);
    };
    document.head.appendChild(script);
  });

  return vendorLoadPromise;
}

export function preloadWatchPartyVendor(): void {
  if (!isWatchPartySupported()) return;
  void loadTrysteroMqtt();
}

export function captureInitialUrlParams(): {
  inviteCode: string | null;
  unsupportedInvite: boolean;
} {
  if (typeof window === "undefined") {
    return { inviteCode: null, unsupportedInvite: false };
  }
  try {
    const url = new URL(window.location.href);
    if (url.searchParams.get("partydebug") === "1") {
      try {
        window.sessionStorage?.setItem(DEBUG_SESSION_KEY, "1");
      } catch {}
    }

    const rawParty = url.searchParams.get("party");
    if (rawParty === null) {
      return { inviteCode: null, unsupportedInvite: false };
    }

    url.searchParams.delete("party");
    const nextUrl = `${url.pathname}${url.search}${url.hash}`;
    try {
      window.history.replaceState(window.history.state, "", nextUrl);
    } catch {}

    const trimmed = rawParty.trim();
    if (!/^\d{6}$/.test(trimmed)) {
      return { inviteCode: null, unsupportedInvite: false };
    }

    if (!isWatchPartySupported()) {
      return { inviteCode: null, unsupportedInvite: true };
    }

    return { inviteCode: trimmed, unsupportedInvite: false };
  } catch {
    return { inviteCode: null, unsupportedInvite: false };
  }
}

class WatchPartyController {
  private role: WatchPartyRole = "idle";
  private roomCode = "";
  private hostToken = "";
  private hostEpoch = 0;
  private knownHostEpoch = 0;
  private isGuestProgrammaticNav = false;
  private joinedAt = 0;
  private connecting = false;
  private errorCode: WatchPartyErrorCode = null;
  private lastJoinCode = "";
  private hostDisconnected = false;
  private inviteModalOpen = false;

  private room: TrysteroRoom | null = null;
  private trysteroMod: TrysteroMqttGlobal | null = null;
  private selfPeerId = "";
  private peerIds = new Set<string>();
  private peersMeta = new Map<string, PeerMeta>();
  private hostPeerId: string | null = null;
  private knownHostToken = "";
  private rejectedPeerIds = new Set<string>();
  private failedHandoffPeers = new Set<string>();
  private explicitHostLeavePeerId: string | null = null;
  private handoffNotice: WatchPartyHandoffNotice = null;
  private handoffNoticeTimer: ReturnType<typeof setTimeout> | null = null;
  private hostHandoffTimer: ReturnType<typeof setTimeout> | null = null;

  private helloAction: TrysteroMessageAction<HelloPayload> | null = null;
  private stateAction: TrysteroMessageAction<WatchPartyHostState> | null = null;
  private clockQueryAction: TrysteroMessageAction<ClockQueryPayload> | null = null;
  private clockAnswerAction: TrysteroMessageAction<ClockAnswerPayload> | null = null;
  private fullAction: TrysteroMessageAction<RoomFullPayload> | null = null;
  private reactAction: TrysteroMessageAction<ReactionPayload> | null = null;
  private readyAction: TrysteroMessageAction<ReadyAckPayload> | null = null;
  private hostLeaveAction: TrysteroMessageAction<HostLeavePayload> | null = null;

  private activeHoldSeq: number | null = null;
  private pendingHoldPeers = new Set<string>();
  private hostSelfReady = false;
  private holdReleaseCb: (() => void) | null = null;
  private holdCapTimer: ReturnType<typeof setTimeout> | null = null;

  private localReactTimestamps: number[] = [];
  private peerReactTimestamps = new Map<string, number[]>();
  private reactionListeners = new Set<(id: number, isSelf: boolean) => void>();
  private lastNominalHostRate = 1;

  private hostState: WatchPartyHostState | null = null;
  private hostSeq = 0;
  private hostStateProvider: (() => WatchPartyHostStateDraft) | null = null;
  private navigator: ((path: string, opts?: { replace?: boolean }) => void) | null = null;

  private connectTimeoutTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private clockTimer: ReturnType<typeof setInterval> | null = null;
  private debugTimer: ReturnType<typeof setInterval> | null = null;
  private seekDebounceTimer: ReturnType<typeof setTimeout> | null = null;

  private clockOffsetMs = 0;
  private bestRttMs: number | null = null;
  private bestRttAtMs = 0;

  private seekingCooldownUntilMs = 0;
  private lastHardSeekSeq = -1;
  private lastAppliedRateSeq = -1;
  private lastAcceptedHostSeq = -1;
  private isNudging = false;
  private lastGuestVideoEl: HTMLVideoElement | null = null;
  private detachGuestSeekedListener: (() => void) | null = null;

  private listeners = new Set<WatchPartyListener>();
  private lifecycleBound = false;
  private activeJoinGen = 0;
  private metricTimer: ReturnType<typeof setTimeout> | null = null;
  private metricConnectedSinceMs: number | null = null;

  constructor() {
    this.bindWindowLifecycle();
  }

  private bindWindowLifecycle(): void {
    if (this.lifecycleBound || typeof window === "undefined") return;
    this.lifecycleBound = true;
    const onLeavePage = () => {
      this.pauseMetricTimer();
      if (this.room) {
        try {
          void this.room.leave();
        } catch {}
        this.room = null;
      }
      // Do NOT clear sessionStorage on pagehide/beforeunload so F5 refresh can auto-rejoin
    };
    window.addEventListener("pagehide", onLeavePage);
    window.addEventListener("beforeunload", onLeavePage);
    window.addEventListener("pageshow", (ev: PageTransitionEvent) => {
      if (ev.persisted && !this.room && readStoredSession()) {
        this.resetRoomState();
        this.role = "idle";
        this.emit("role-change");
        this.maybeAutoRejoinFromSession();
      }
    });
  }

  setNavigator(nav: (path: string, opts?: { replace?: boolean }) => void): void {
    this.navigator = nav;
  }

  setInviteModalOpen(open: boolean): void {
    this.inviteModalOpen = open;
  }

  isActive(): boolean {
    return this.role !== "idle" && Boolean(this.roomCode);
  }

  isActiveOrInviteOpen(): boolean {
    return this.isActive() || this.inviteModalOpen;
  }

  isHost(): boolean {
    return this.role === "host" && Boolean(this.roomCode);
  }

  isGuest(): boolean {
    return this.role === "guest" && Boolean(this.roomCode);
  }

  getHostState(): WatchPartyHostState | null {
    return this.hostState;
  }

  getRoomCode(): string {
    return this.roomCode;
  }

  getLastNominalHostRate(): number {
    return Number.isFinite(this.lastNominalHostRate) &&
      this.lastNominalHostRate >= 0.25 &&
      this.lastNominalHostRate <= 4
      ? this.lastNominalHostRate
      : 1;
  }

  isSyncHoldActive(): boolean {
    if (this.isHost()) return this.activeHoldSeq !== null;
    if (this.isGuest()) return Boolean(this.hostState?.hold);
    return false;
  }

  getSnapshot(): WatchPartySnapshot {
    const peerCount = this.isActive() ? this.peerIds.size + 1 : 0;
    return {
      role: this.role,
      roomCode: this.roomCode,
      connecting: this.connecting,
      peerCount,
      hostConnected: this.role === "host" || this.hostPeerId !== null,
      hostDisconnected: this.hostDisconnected,
      errorCode: this.errorCode,
      lastJoinCode: this.lastJoinCode,
      hostState: this.hostState,
      clockOffsetMs: Math.round(this.clockOffsetMs),
      rttMs: this.bestRttMs !== null ? Math.round(this.bestRttMs) : null,
      handoffNotice: this.handoffNotice,
      syncHoldActive: this.isSyncHoldActive(),
    };
  }

  onReaction(
    listener: (id: number, isSelf: boolean) => void,
    signal?: AbortSignal
  ): () => void {
    this.reactionListeners.add(listener);
    const cleanup = () => {
      this.reactionListeners.delete(listener);
    };
    if (signal) {
      if (signal.aborted) {
        cleanup();
      } else {
        signal.addEventListener("abort", cleanup, { once: true });
      }
    }
    return cleanup;
  }

  private emitReaction(id: number, isSelf: boolean): void {
    this.reactionListeners.forEach((fn) => {
      try {
        fn(id, isSelf);
      } catch {}
    });
  }

  private checkRateLimit(bucket: number[]): boolean {
    const now = Date.now();
    while (bucket.length > 0 && now - bucket[0] >= REACT_WINDOW_MS) {
      bucket.shift();
    }
    if (bucket.length >= MAX_REACTIONS_PER_SEC) {
      return false;
    }
    bucket.push(now);
    return true;
  }

  sendReaction(rawId: number): boolean {
    if (!this.isActive()) return false;
    const id = Math.floor(rawId);
    if (!Number.isInteger(id) || id < 1 || id > 6) return false;
    if (!this.checkRateLimit(this.localReactTimestamps)) {
      return false;
    }
    this.emitReaction(id, true);
    if (this.reactAction && this.peerIds.size > 0) {
      const targets = Array.from(this.peerIds);
      void this.reactAction.send({ id }, { target: targets }).catch(() => {});
    }
    return true;
  }

  private setHandoffNotice(notice: WatchPartyHandoffNotice): void {
    if (this.handoffNoticeTimer !== null) {
      clearTimeout(this.handoffNoticeTimer);
      this.handoffNoticeTimer = null;
    }
    this.handoffNotice = notice;
    if (notice !== null) {
      this.handoffNoticeTimer = setTimeout(() => {
        this.handoffNoticeTimer = null;
        this.handoffNotice = null;
      }, HANDOFF_NOTICE_MS);
    }
  }

  private clearHoldState(emitChange = false): void {
    if (this.holdCapTimer !== null) {
      clearTimeout(this.holdCapTimer);
      this.holdCapTimer = null;
    }
    const hadHold = this.activeHoldSeq !== null;
    this.activeHoldSeq = null;
    this.pendingHoldPeers.clear();
    this.hostSelfReady = false;
    this.holdReleaseCb = null;
    if (emitChange && hadHold) {
      this.emit("hold-change");
    }
  }

  beginHostReadyHold(
    draft: WatchPartyHostStateDraft,
    reason: "media" | "seek",
    onRelease: () => void
  ): number | null {
    if (!this.isHost() || this.peerIds.size === 0) return null;
    this.clearHoldState(false);
    if (this.seekDebounceTimer !== null) {
      clearTimeout(this.seekDebounceTimer);
      this.seekDebounceTimer = null;
    }
    const holdSeq = ++this.hostSeq;
    this.activeHoldSeq = holdSeq;
    this.pendingHoldPeers = new Set(this.peerIds);
    this.hostSelfReady = false;
    this.holdReleaseCb = onRelease;

    const payload: WatchPartyHostState = {
      media: draft.media,
      playing: false,
      buffering: true,
      currentTime: Number.isFinite(draft.currentTime) && draft.currentTime >= 0 ? draft.currentTime : 0,
      playbackRate:
        Number.isFinite(draft.playbackRate) && draft.playbackRate >= 0.25 && draft.playbackRate <= 4
          ? draft.playbackRate
          : 1,
      sentAt: Date.now(),
      seq: holdSeq,
      reason,
      hold: true,
      holdSeq,
    };
    this.hostState = payload;
    this.lastNominalHostRate = payload.playbackRate;
    if (this.stateAction && this.peerIds.size > 0) {
      const targets = Array.from(this.peerIds);
      void this.stateAction.send(payload, { target: targets }).catch(() => {});
    }

    this.holdCapTimer = setTimeout(() => {
      if (this.activeHoldSeq === holdSeq) {
        debugLog(`Ready-Hold #${holdSeq} hit ${READY_HOLD_CAP_MS}ms cap; releasing`);
        this.releaseHostReadyHold();
      }
    }, READY_HOLD_CAP_MS);

    this.emit("hold-change");
    debugLog(`Ready-Hold #${holdSeq} started (${reason}) waiting on ${this.pendingHoldPeers.size} peer(s)`);
    return holdSeq;
  }

  markHostReadyForHold(holdSeq?: number): void {
    if (!this.isHost() || this.activeHoldSeq === null) return;
    if (holdSeq !== undefined && holdSeq !== this.activeHoldSeq) return;
    this.hostSelfReady = true;
    if (this.pendingHoldPeers.size === 0) {
      debugLog(`Ready-Hold #${this.activeHoldSeq} all peers ready; releasing`);
      this.releaseHostReadyHold();
    }
  }

  cancelHostReadyHold(): void {
    if (this.activeHoldSeq === null) return;
    debugLog(`Ready-Hold #${this.activeHoldSeq} canceled`);
    this.clearHoldState(true);
  }

  private releaseHostReadyHold(): void {
    const cb = this.holdReleaseCb;
    this.clearHoldState(true);
    if (cb) {
      try {
        cb();
      } catch {}
    }
  }

  sendGuestReady(holdSeq: number): void {
    if (!this.isGuest() || !this.hostPeerId || !this.readyAction) return;
    if (!Number.isInteger(holdSeq) || holdSeq <= 0) return;
    void this.readyAction
      .send({ holdSeq }, { target: this.hostPeerId })
      .catch(() => {});
    debugLog(`Sent wp-ready ack for holdSeq=${holdSeq}`);
  }

  subscribe(listener: WatchPartyListener, signal?: AbortSignal): () => void {
    this.listeners.add(listener);
    const cleanup = () => {
      this.listeners.delete(listener);
    };
    if (signal) {
      if (signal.aborted) {
        cleanup();
      } else {
        signal.addEventListener("abort", cleanup, { once: true });
      }
    }
    return cleanup;
  }

  private emit(event: string): void {
    const snap = this.getSnapshot();
    this.listeners.forEach((fn) => {
      try {
        fn(snap, event);
      } catch {}
    });
  }

  setHostStateProvider(provider: (() => WatchPartyHostStateDraft) | null): void {
    this.hostStateProvider = provider;
  }

  private isActivelyConnectedForMetrics(): boolean {
    if (!this.roomCode) return false;
    if (this.role === "host") return this.peerIds.size > 0;
    if (this.role === "guest") {
      return this.hostPeerId !== null && !this.hostDisconnected && this.peerIds.size > 0;
    }
    return false;
  }

  private flushConnectedMetricElapsed(): number {
    if (!/^\d{6}$/.test(this.roomCode)) return 0;
    const store = readMetricStore();
    const entry: StoredMetricEntry = store[this.roomCode] || {
      fired: [],
      connectedMs: 0,
      updatedAt: Date.now(),
    };
    if (this.metricConnectedSinceMs !== null) {
      entry.connectedMs += Math.max(0, Date.now() - this.metricConnectedSinceMs);
      this.metricConnectedSinceMs = Date.now();
    }
    entry.updatedAt = Date.now();
    store[this.roomCode] = entry;
    writeMetricStore(store);
    return entry.connectedMs;
  }

  private pauseMetricTimer(): void {
    if (this.metricTimer !== null) {
      clearTimeout(this.metricTimer);
      this.metricTimer = null;
    }
    if (this.metricConnectedSinceMs !== null && this.roomCode) {
      this.flushConnectedMetricElapsed();
    }
    this.metricConnectedSinceMs = null;
  }

  private scheduleNextDurationMilestone(gen: number): void {
    if (this.metricTimer !== null) {
      clearTimeout(this.metricTimer);
      this.metricTimer = null;
    }
    if (gen !== this.activeJoinGen || !this.isActivelyConnectedForMetrics()) {
      return;
    }
    const store = readMetricStore();
    const entry = store[this.roomCode] || {
      fired: [],
      connectedMs: 0,
      updatedAt: Date.now(),
    };
    const liveDelta =
      this.metricConnectedSinceMs !== null
        ? Math.max(0, Date.now() - this.metricConnectedSinceMs)
        : 0;
    const elapsedMs = entry.connectedMs + liveDelta;

    for (let i = 0; i < CONNECTED_DURATION_MILESTONES.length; i++) {
      const milestone = CONNECTED_DURATION_MILESTONES[i];
      if (entry.fired.indexOf(milestone.name) >= 0) continue;
      if (elapsedMs >= milestone.ms) {
        fireRoomMetricOnce(this.roomCode, milestone.name);
        continue;
      }
      const remainingMs = Math.max(250, milestone.ms - elapsedMs);
      this.metricTimer = setTimeout(() => {
        this.metricTimer = null;
        if (gen !== this.activeJoinGen || !this.isActivelyConnectedForMetrics()) {
          return;
        }
        this.flushConnectedMetricElapsed();
        this.scheduleNextDurationMilestone(gen);
      }, remainingMs);
      return;
    }
  }

  private syncMetricConnectionState(gen = this.activeJoinGen): void {
    if (gen !== this.activeJoinGen) {
      this.pauseMetricTimer();
      return;
    }
    if (this.isActivelyConnectedForMetrics()) {
      if (this.role === "host") {
        fireRoomMetricOnce(this.roomCode, "conn-host", "conn-guest");
      } else if (this.role === "guest") {
        fireRoomMetricOnce(this.roomCode, "conn-guest", "conn-host");
      }
      if (this.metricConnectedSinceMs === null) {
        this.metricConnectedSinceMs = Date.now();
      }
      this.scheduleNextDurationMilestone(gen);
    } else {
      this.pauseMetricTimer();
    }
  }

  private clearTimers(): void {
    this.pauseMetricTimer();
    if (this.connectTimeoutTimer !== null) {
      clearTimeout(this.connectTimeoutTimer);
      this.connectTimeoutTimer = null;
    }
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.clockTimer !== null) {
      clearInterval(this.clockTimer);
      this.clockTimer = null;
    }
    if (this.debugTimer !== null) {
      clearInterval(this.debugTimer);
      this.debugTimer = null;
    }
    if (this.seekDebounceTimer !== null) {
      clearTimeout(this.seekDebounceTimer);
      this.seekDebounceTimer = null;
    }
    if (this.hostHandoffTimer !== null) {
      clearTimeout(this.hostHandoffTimer);
      this.hostHandoffTimer = null;
    }
    if (this.holdCapTimer !== null) {
      clearTimeout(this.holdCapTimer);
      this.holdCapTimer = null;
    }
  }

  private detachGuestVideoTracking(): void {
    if (this.detachGuestSeekedListener) {
      this.detachGuestSeekedListener();
      this.detachGuestSeekedListener = null;
    }
    this.lastGuestVideoEl = null;
    this.isNudging = false;
    this.seekingCooldownUntilMs = 0;
  }

  private resetRoomState(): void {
    this.clearTimers();
    this.clearHoldState(false);
    this.detachGuestVideoTracking();
    if (this.room) {
      try {
        void this.room.leave();
      } catch {}
      this.room = null;
    }
    this.helloAction = null;
    this.stateAction = null;
    this.clockQueryAction = null;
    this.clockAnswerAction = null;
    this.fullAction = null;
    this.reactAction = null;
    this.readyAction = null;
    this.hostLeaveAction = null;
    this.selfPeerId = "";
    this.peerIds.clear();
    this.peersMeta.clear();
    this.peerReactTimestamps.clear();
    this.localReactTimestamps = [];
    this.rejectedPeerIds.clear();
    this.failedHandoffPeers.clear();
    this.hostPeerId = null;
    this.knownHostToken = "";
    this.hostEpoch = 0;
    this.knownHostEpoch = 0;
    this.isGuestProgrammaticNav = false;
    this.explicitHostLeavePeerId = null;
    this.hostDisconnected = false;
    this.connecting = false;
    this.clockOffsetMs = 0;
    this.bestRttMs = null;
    this.bestRttAtMs = 0;
    this.lastHardSeekSeq = -1;
    this.lastAppliedRateSeq = -1;
    this.lastAcceptedHostSeq = -1;
    this.lastNominalHostRate = 1;
  }

  async createRoom(opts?: {
    resumeCode?: string;
    resumeHostToken?: string;
    resumeJoinedAt?: number;
    resumeHostEpoch?: number;
  }): Promise<boolean> {
    if (!isWatchPartySupported()) return false;
    const code =
      opts?.resumeCode && /^\d{6}$/.test(opts.resumeCode)
        ? opts.resumeCode
        : generateRoomCode();
    const token = opts?.resumeHostToken || generateHostToken();
    const joinedAt = opts?.resumeJoinedAt || Date.now();
    const hostEpoch =
      typeof opts?.resumeHostEpoch === "number" && Number.isInteger(opts.resumeHostEpoch) && opts.resumeHostEpoch >= 0
        ? opts.resumeHostEpoch
        : 0;
    return this.enterRoom("host", code, token, joinedAt, hostEpoch, Boolean(opts?.resumeCode));
  }

  async joinRoom(rawCode: string): Promise<boolean> {
    if (!isWatchPartySupported()) return false;
    const code = String(rawCode || "").replace(/\D/g, "").slice(0, 6);
    if (!/^\d{6}$/.test(code)) return false;
    this.lastJoinCode = code;
    return this.enterRoom("guest", code, "", Date.now(), 0, false);
  }

  async retryLastJoin(): Promise<boolean> {
    if (!this.lastJoinCode) return false;
    return this.joinRoom(this.lastJoinCode);
  }

  maybeAutoRejoinFromSession(): void {
    if (!isWatchPartySupported() || this.isActive()) return;
    const saved = readStoredSession();
    if (!saved) return;
    debugLog("Auto-rejoining saved session:", saved.role, saved.roomCode);
    if (saved.role === "host") {
      void this.createRoom({
        resumeCode: saved.roomCode,
        resumeHostToken: saved.hostToken,
        resumeJoinedAt: saved.joinedAt,
        resumeHostEpoch: saved.hostEpoch ?? 0,
      });
    } else {
      this.lastJoinCode = saved.roomCode;
      void this.enterRoom("guest", saved.roomCode, "", saved.joinedAt, saved.hostEpoch ?? 0, true);
    }
  }

  leaveRoom(errorCode: WatchPartyErrorCode = null): void {
    this.activeJoinGen++;
    const prevRole = this.role;
    if (errorCode !== null) {
      const errMetric = mapErrorCodeToMetric(errorCode);
      if (errMetric) {
        sendWatchPartyMetric(errMetric);
      }
    }
    if (
      prevRole === "host" &&
      errorCode === null &&
      this.peerIds.size > 0 &&
      this.hostLeaveAction &&
      this.room
    ) {
      // Flush explicit leave notice over DataChannel before tearing down the WebRTC room
      const leavingRoom = this.room;
      const action = this.hostLeaveAction;
      const targets = Array.from(this.peerIds);
      this.room = null;
      try {
        void action.send({ reason: "leave" }, { target: targets }).catch(() => {});
      } catch {}
      setTimeout(() => {
        try {
          void leavingRoom.leave();
        } catch {}
      }, HOST_LEAVE_FLUSH_MS);
    }
    this.resetRoomState();
    this.setHandoffNotice(null);
    this.role = "idle";
    this.roomCode = "";
    this.hostToken = "";
    this.hostEpoch = 0;
    this.knownHostEpoch = 0;
    this.joinedAt = 0;
    this.hostState = null;
    this.hostSeq = 0;
    this.lastAcceptedHostSeq = -1;
    this.errorCode = errorCode;
    clearStoredSession();
    if (prevRole !== "idle" || errorCode !== null) {
      this.emit("role-change");
    }
  }

  private async enterRoom(
    role: "host" | "guest",
    code: string,
    hostToken: string,
    joinedAt: number,
    hostEpoch = 0,
    isResume = false
  ): Promise<boolean> {
    const gen = ++this.activeJoinGen;
    this.resetRoomState();
    this.role = role;
    this.roomCode = code;
    this.hostToken = hostToken;
    this.hostEpoch = hostEpoch;
    this.knownHostEpoch = hostEpoch;
    this.joinedAt = joinedAt;
    this.connecting = true;
    this.errorCode = null;
    this.hostDisconnected = false;
    this.hostState = null;
    this.hostSeq = 0;
    if (!isResume) {
      fireRoomMetricOnce(code, role === "host" ? "create" : "join");
    }
    this.emit("role-change");

    const [mod, fetchedTurnServers] = await Promise.all([
      loadTrysteroMqtt(),
      fetchWatchPartyTurnServers(),
    ]);
    if (gen !== this.activeJoinGen) return false;
    if (!mod || typeof mod.joinRoom !== "function") {
      this.leaveRoom("load-failed");
      return false;
    }
    this.trysteroMod = mod;

    const session: StoredSession = {
      roomCode: code,
      role,
      hostToken,
      joinedAt,
      hostEpoch,
    };
    saveStoredSession(session);

    // Seed Host state immediately if already mounted on /player/*
    if (role === "host") {
      this.seedInitialHostState();
    }

    const rtcConfig: RTCConfiguration = {
      iceServers: DEFAULT_ICE_SERVERS,
    };
    const mergedTurnConfig = [...fetchedTurnServers, ...customTurnConfig];
    const joinConfig: Record<string, unknown> = {
      appId: APP_ID,
      password: `${PASSWORD_PREFIX}${code}`,
      identity: "none",
      maxUsers: MAX_ROOM_USERS,
      relayConfig: {
        urls: RELAY_URLS,
        warnOnRelayFailure: isPartyDebug(),
      },
      rtcConfig,
    };
    if (mergedTurnConfig.length > 0) {
      joinConfig.turnConfig = mergedTurnConfig;
      const sanitizedUrls: string[] = [];
      for (const s of mergedTurnConfig) {
        if (Array.isArray(s.urls)) {
          for (const u of s.urls) sanitizedUrls.push(u);
        } else {
          sanitizedUrls.push(s.urls);
        }
      }
      debugLog("Loaded TURN relays:", mergedTurnConfig.length, sanitizedUrls);
    } else {
      debugLog("No TURN relays configured; using STUN-only ICE");
    }

    let room: TrysteroRoom;
    try {
      room = mod.joinRoom(joinConfig, `room-${code}`);
    } catch (err) {
      debugLog("joinRoom threw:", err);
      this.leaveRoom("join-failed");
      return false;
    }

    this.room = room;
    this.connecting = role === "guest";
    this.selfPeerId = generateHostToken().slice(0, 20);
    if (typeof room.getSelf === "function") {
      void room
        .getSelf()
        .then((selfInfo) => {
          if (gen === this.activeJoinGen && selfInfo?.peerId) {
            this.selfPeerId = selfInfo.peerId;
          }
        })
        .catch(() => {});
    }
    this.wireRoomHandlers(room, gen);
    this.startTimers(gen);

    if (role === "guest") {
      this.connectTimeoutTimer = setTimeout(() => {
        if (gen !== this.activeJoinGen) return;
        if (this.role === "guest" && this.hostPeerId === null) {
          debugLog("Guest connection timed out waiting for host");
          this.leaveRoom("timeout");
        }
      }, GUEST_CONNECT_TIMEOUT_MS);
    }

    this.emit("state-change");
    debugLog(`Joined room-${code} as ${role}`);
    return true;
  }

  private seedInitialHostState(): void {
    let draft: WatchPartyHostStateDraft;
    if (this.hostStateProvider) {
      try {
        draft = this.hostStateProvider();
      } catch {
        draft = {
          media: null,
          playing: false,
          buffering: false,
          currentTime: 0,
          playbackRate: 1,
        };
      }
    } else {
      draft = {
        media: null,
        playing: false,
        buffering: false,
        currentTime: 0,
        playbackRate: 1,
      };
    }
    this.hostSeq++;
    this.hostState = {
      ...draft,
      sentAt: Date.now(),
      seq: this.hostSeq,
      reason: "snapshot",
    };
  }

  private wireRoomHandlers(room: TrysteroRoom, gen: number): void {
    this.helloAction = room.makeAction<HelloPayload>("wp-hello");
    this.stateAction = room.makeAction<WatchPartyHostState>("wp-state");
    this.clockQueryAction = room.makeAction<ClockQueryPayload>("wp-clk-q");
    this.clockAnswerAction = room.makeAction<ClockAnswerPayload>("wp-clk-a");
    this.fullAction = room.makeAction<RoomFullPayload>("wp-full");
    this.reactAction = room.makeAction<ReactionPayload>("wp-react");
    this.readyAction = room.makeAction<ReadyAckPayload>("wp-ready");
    this.hostLeaveAction = room.makeAction<HostLeavePayload>("wp-host-leave");

    room.onError((err) => {
      if (gen !== this.activeJoinGen) return;
      debugLog("room.onError:", err.code, err.message, err.peerId || "");
      // Only tear down the room on room-full; partial relay failures are expected when some brokers fail DNS
      if (err.code === "room-full") {
        this.leaveRoom("room-full");
      }
    });

    room.onPeerJoin(({ peerId }) => {
      if (gen !== this.activeJoinGen) return;
      debugLog("onPeerJoin:", peerId);

      // Host-side cap fallback if two peers race past Trystero's maxUsers check
      if (this.role === "host" && this.peerIds.size >= MAX_ROOM_USERS - 1) {
        this.rejectedPeerIds.add(peerId);
        void this.fullAction?.send({ reason: "room-full" }, { target: peerId }).catch(() => {});
        debugLog("Rejected excess peer (Host fallback cap):", peerId);
        return;
      }

      this.peerIds.add(peerId);
      this.syncMetricConnectionState(gen);
      if (!this.peersMeta.has(peerId)) {
        this.peersMeta.set(peerId, {
          peerId,
          role: "guest",
          joinedAt: Date.now(),
        });
      }
      this.attachPeerDebugListeners(room, peerId, gen);

      const hello: HelloPayload = {
        role: this.role === "host" ? "host" : "guest",
        ...(this.role === "host" && this.hostToken ? { hostToken: this.hostToken } : {}),
        ...(this.role === "host" ? { hostEpoch: this.hostEpoch } : {}),
        joinedAt: this.joinedAt,
      };
      void this.helloAction?.send(hello, { target: peerId }).catch(() => {});

      if (this.role === "host") {
        // Pull freshest draft if player is mounted
        if (this.hostStateProvider) {
          try {
            const draft = this.hostStateProvider();
            this.hostSeq++;
            this.hostState = {
              ...draft,
              sentAt: Date.now(),
              seq: this.hostSeq,
              reason: "snapshot",
            };
          } catch {}
        }
        if (this.hostState) {
          void this.stateAction?.send(this.hostState, { target: peerId }).catch(() => {});
        }
      }

      this.emit("peers-change");
    });

    room.onPeerLeave(({ peerId }) => {
      if (gen !== this.activeJoinGen) return;
      this.rejectedPeerIds.delete(peerId);
      this.peersMeta.delete(peerId);
      this.peerReactTimestamps.delete(peerId);
      const hadPeer = this.peerIds.delete(peerId);
      debugLog("onPeerLeave:", peerId);

      if (this.role === "host" && this.activeHoldSeq !== null) {
        if (this.pendingHoldPeers.delete(peerId) && this.hostSelfReady && this.pendingHoldPeers.size === 0) {
          this.releaseHostReadyHold();
        }
      }

      if (this.explicitHostLeavePeerId === peerId) {
        this.explicitHostLeavePeerId = null;
        this.syncMetricConnectionState(gen);
        return;
      }

      if (this.role === "guest" && peerId === this.hostPeerId) {
        const droppedHostId = peerId;
        this.hostPeerId = null;
        this.hostDisconnected = true;
        this.connecting = false;
        this.syncMetricConnectionState(gen);
        this.emit("host-disconnected");
        if (this.hostHandoffTimer !== null) {
          clearTimeout(this.hostHandoffTimer);
        }
        this.hostHandoffTimer = setTimeout(() => {
          this.hostHandoffTimer = null;
          if (gen !== this.activeJoinGen) return;
          if (this.role === "guest" && this.hostDisconnected && this.hostPeerId === null) {
            this.promoteNextHost(droppedHostId, "timeout", gen);
          }
        }, HOST_HANDOFF_GRACE_MS);
      } else if (hadPeer) {
        this.syncMetricConnectionState(gen);
        this.emit("peers-change");
      }
    });

    this.helloAction.onMessage((raw, { peerId }) => {
      if (gen !== this.activeJoinGen || this.rejectedPeerIds.has(peerId)) return;
      const msg = validateHelloPayload(raw);
      if (!msg) return;
      const prevMeta = this.peersMeta.get(peerId);
      const msgEpoch = msg.hostEpoch ?? 0;
      this.peersMeta.set(peerId, {
        peerId,
        role: msg.role,
        joinedAt: msg.joinedAt,
        hostEpoch: msgEpoch,
      });
      debugLog("hello from", peerId, msg.role, `joinedAt=${msg.joinedAt}`, `epoch=${msgEpoch}`);

      // Case A: Dual-host conflict resolution (higher epoch -> earlier joinedAt -> smaller peerId)
      if (this.role === "host" && msg.role === "host") {
        const cmp = this.compareHostPriority(
          msgEpoch,
          msg.joinedAt,
          peerId,
          this.hostEpoch,
          this.joinedAt,
          this.selfPeerId
        );
        if (cmp > 0) {
          debugLog(`Dual-host conflict: yielding to ${peerId} (epoch ${msgEpoch} vs ${this.hostEpoch})`);
          this.yieldToHost(peerId, msg);
        } else {
          debugLog(`Dual-host conflict: keeping host over ${peerId} (epoch ${this.hostEpoch} vs ${msgEpoch})`);
          void this.helloAction
            ?.send(
              {
                role: "host",
                ...(this.hostToken ? { hostToken: this.hostToken } : {}),
                hostEpoch: this.hostEpoch,
                joinedAt: this.joinedAt,
              },
              { target: peerId }
            )
            .catch(() => {});
        }
        return;
      }

      // Case B: Peer stepped down from dual-host -> send fresh snapshot immediately
      if (this.role === "host" && msg.role === "guest" && prevMeta?.role === "host") {
        if (this.hostStateProvider) {
          try {
            const draft = this.hostStateProvider();
            this.hostSeq++;
            this.hostState = {
              ...draft,
              sentAt: Date.now(),
              seq: this.hostSeq,
              reason: "snapshot",
            };
          } catch {}
        }
        if (this.hostState) {
          void this.stateAction?.send(this.hostState, { target: peerId }).catch(() => {});
        }
        return;
      }

      // Case C: Guest receiving a host hello
      if (this.role === "guest" && msg.role === "host") {
        if (msgEpoch < this.knownHostEpoch) {
          debugLog(`Ignoring stale lower-epoch host ${peerId} (epoch ${msgEpoch} < ${this.knownHostEpoch})`);
          return;
        }
        const isSupersedingEpoch = msgEpoch > this.knownHostEpoch;
        const isFirstHost = !this.knownHostToken;
        const isReclaimingHost = Boolean(
          this.knownHostToken && msg.hostToken && msg.hostToken === this.knownHostToken
        );
        let beatsCurrentHost = false;
        if (!isSupersedingEpoch && this.hostPeerId && this.hostPeerId !== peerId) {
          const curHostMeta = this.peersMeta.get(this.hostPeerId);
          beatsCurrentHost =
            this.compareHostPriority(
              msgEpoch,
              msg.joinedAt,
              peerId,
              this.knownHostEpoch,
              curHostMeta ? curHostMeta.joinedAt : Number.MAX_SAFE_INTEGER,
              this.hostPeerId
            ) > 0;
        }
        if (
          isSupersedingEpoch ||
          isFirstHost ||
          isReclaimingHost ||
          this.hostPeerId === null ||
          beatsCurrentHost
        ) {
          if (this.hostHandoffTimer !== null) {
            clearTimeout(this.hostHandoffTimer);
            this.hostHandoffTimer = null;
          }
          const wasDisconnected = this.hostDisconnected;
          const prevHostPeerId = this.hostPeerId;
          if (isSupersedingEpoch) {
            this.knownHostEpoch = msgEpoch;
            this.knownHostToken = msg.hostToken || "";
            if (this.roomCode) {
              saveStoredSession({
                roomCode: this.roomCode,
                role: "guest",
                hostToken: "",
                joinedAt: this.joinedAt,
                hostEpoch: this.knownHostEpoch,
              });
            }
          } else if (msg.hostToken && (isFirstHost || isReclaimingHost || beatsCurrentHost)) {
            this.knownHostToken = msg.hostToken;
          }
          this.hostPeerId = peerId;
          this.hostDisconnected = false;
          this.failedHandoffPeers.clear();
          this.connecting = false;
          if (this.connectTimeoutTimer !== null) {
            clearTimeout(this.connectTimeoutTimer);
            this.connectTimeoutTimer = null;
          }
          if (prevHostPeerId !== peerId) {
            // Reset seq/clock window so Host F5 refresh or handoff is accepted immediately
            this.lastHardSeekSeq = -1;
            this.lastAppliedRateSeq = -1;
            this.lastAcceptedHostSeq = -1;
            this.bestRttMs = null;
            this.bestRttAtMs = 0;
          }
          this.sendClockQueryToHost();
          if (wasDisconnected) {
            debugLog("Host reclaimed room via hostToken:", peerId);
          }
          if (
            isSupersedingEpoch &&
            (prevHostPeerId !== null || wasDisconnected) &&
            prevHostPeerId !== peerId
          ) {
            this.setHandoffNotice("switched");
            this.emit("host-handoff");
          }
          this.syncMetricConnectionState(gen);
          this.emit("host-connected");
        }
      }
    });

    this.fullAction.onMessage((raw, { peerId }) => {
      if (gen !== this.activeJoinGen) return;
      if (isPlainRecord(raw) && raw.reason === "room-full") {
        debugLog("Received wp-full from", peerId);
        this.leaveRoom("room-full");
      }
    });

    this.stateAction.onMessage((raw, { peerId }) => {
      if (gen !== this.activeJoinGen || this.role !== "guest") return;
      if (this.hostPeerId !== peerId) return;
      const msg = validateHostStatePayload(raw);
      if (!msg) {
        debugLog("Dropped invalid state payload from", peerId);
        return;
      }
      if (msg.seq < this.lastAcceptedHostSeq && msg.reason !== "snapshot") {
        return;
      }
      this.lastAcceptedHostSeq = msg.seq;
      this.hostState = msg;
      this.lastNominalHostRate = msg.playbackRate;
      this.hostDisconnected = false;
      this.connecting = false;
      this.handleGuestIncomingState(msg);
      this.emit("host-state");
    });

    this.reactAction.onMessage((raw, { peerId }) => {
      if (gen !== this.activeJoinGen || this.rejectedPeerIds.has(peerId)) return;
      const msg = validateReactionPayload(raw);
      if (!msg) return;
      let bucket = this.peerReactTimestamps.get(peerId);
      if (!bucket) {
        bucket = [];
        this.peerReactTimestamps.set(peerId, bucket);
      }
      if (!this.checkRateLimit(bucket)) return;
      this.emitReaction(msg.id, false);
    });

    this.readyAction.onMessage((raw, { peerId }) => {
      if (gen !== this.activeJoinGen || this.role !== "host") return;
      if (this.rejectedPeerIds.has(peerId) || this.activeHoldSeq === null) return;
      const msg = validateReadyAckPayload(raw);
      if (!msg || msg.holdSeq !== this.activeHoldSeq) return;
      this.pendingHoldPeers.delete(peerId);
      debugLog(`Received wp-ready from ${peerId} (remaining=${this.pendingHoldPeers.size}, hostReady=${this.hostSelfReady})`);
      if (this.hostSelfReady && this.pendingHoldPeers.size === 0) {
        this.releaseHostReadyHold();
      }
    });

    this.hostLeaveAction.onMessage((raw, { peerId }) => {
      if (gen !== this.activeJoinGen || this.role !== "guest") return;
      if (peerId !== this.hostPeerId) return;
      if (!isPlainRecord(raw) || raw.reason !== "leave") return;
      debugLog("Host explicitly left room:", peerId);
      this.explicitHostLeavePeerId = peerId;
      this.peerIds.delete(peerId);
      this.peersMeta.delete(peerId);
      this.promoteNextHost(peerId, "explicit-leave", gen);
    });

    this.clockQueryAction.onMessage((raw, { peerId }) => {
      if (gen !== this.activeJoinGen || this.role !== "host") return;
      if (this.rejectedPeerIds.has(peerId)) return;
      const msg = validateClockQuery(raw);
      if (!msg) return;
      void this.clockAnswerAction
        ?.send({ t0: msg.t0, hostNow: Date.now() }, { target: peerId })
        .catch(() => {});
    });

    this.clockAnswerAction.onMessage((raw, { peerId }) => {
      if (gen !== this.activeJoinGen || this.role !== "guest") return;
      if (this.hostPeerId !== peerId) return;
      const msg = validateClockAnswer(raw);
      if (!msg) return;
      const now = Date.now();
      const rtt = now - msg.t0;
      if (rtt < 0 || rtt > 10_000) return;
      const offset = msg.hostNow - (msg.t0 + rtt / 2);
      const windowExpired = now - this.bestRttAtMs > CLOCK_WINDOW_RESET_MS;
      if (this.bestRttMs === null || windowExpired || rtt <= this.bestRttMs) {
        this.bestRttMs = rtt;
        this.bestRttAtMs = now;
        this.clockOffsetMs = offset;
        debugLog(`Clock sync: rtt=${Math.round(rtt)}ms offset=${Math.round(offset)}ms`);
      }
    });
  }

  private attachPeerDebugListeners(room: TrysteroRoom, peerId: string, gen: number): void {
    if (!isPartyDebug()) return;
    try {
      const info = room.getPeers()[peerId];
      const pc = info?.connection;
      if (!pc) return;
      debugLog(`Peer ${peerId} initial iceConnectionState=${pc.iceConnectionState}`);
      pc.addEventListener("iceconnectionstatechange", () => {
        if (gen !== this.activeJoinGen) return;
        debugLog(`Peer ${peerId} iceConnectionState=${pc.iceConnectionState}`);
        if (pc.iceConnectionState === "connected" || pc.iceConnectionState === "completed") {
          void this.logSelectedCandidatePair(peerId, pc);
        }
      });
      if (pc.iceConnectionState === "connected" || pc.iceConnectionState === "completed") {
        void this.logSelectedCandidatePair(peerId, pc);
      }
    } catch {}
  }

  private async logSelectedCandidatePair(
    peerId: string,
    pc: RTCPeerConnection
  ): Promise<void> {
    if (!isPartyDebug()) return;
    try {
      const stats = await pc.getStats();
      let selectedPair: any = null;
      stats.forEach((report: any) => {
        if (report.type === "transport" && report.selectedCandidatePairId) {
          selectedPair = stats.get(report.selectedCandidatePairId) || null;
        }
      });
      if (!selectedPair) {
        stats.forEach((report: any) => {
          if (
            report.type === "candidate-pair" &&
            (report.selected || (report.nominated && report.state === "succeeded"))
          ) {
            selectedPair = report;
          }
        });
      }
      if (!selectedPair) return;
      const local = stats.get(selectedPair.localCandidateId) as any;
      const remote = stats.get(selectedPair.remoteCandidateId) as any;
      debugLog(
        `Peer ${peerId} candidate pair: local=${local?.candidateType || "?"} (${local?.protocol || "?"}) <-> remote=${remote?.candidateType || "?"} (${remote?.protocol || "?"})`
      );
    } catch {}
  }

  private compareHostPriority(
    epochA: number,
    joinedAtA: number,
    peerIdA: string,
    epochB: number,
    joinedAtB: number,
    peerIdB: string
  ): number {
    if (epochA !== epochB) return epochA - epochB;
    if (joinedAtA !== joinedAtB) return joinedAtB - joinedAtA;
    return peerIdB.localeCompare(peerIdA);
  }

  private yieldToHost(newHostPeerId: string, msg: HelloPayload): void {
    this.clearHoldState(false);
    const nextEpoch = msg.hostEpoch ?? 0;
    this.role = "guest";
    this.hostToken = "";
    this.hostPeerId = newHostPeerId;
    this.knownHostToken = msg.hostToken || "";
    this.hostEpoch = nextEpoch;
    this.knownHostEpoch = nextEpoch;
    this.hostState = null;
    this.hostSeq = 0;
    this.lastAcceptedHostSeq = -1;
    this.lastHardSeekSeq = -1;
    this.lastAppliedRateSeq = -1;
    this.bestRttMs = null;
    this.bestRttAtMs = 0;
    this.hostDisconnected = false;
    this.failedHandoffPeers.clear();
    this.connecting = false;
    saveStoredSession({
      roomCode: this.roomCode,
      role: "guest",
      hostToken: "",
      joinedAt: this.joinedAt,
      hostEpoch: nextEpoch,
    });
    if (this.peerIds.size > 0) {
      const targets = Array.from(this.peerIds);
      void this.helloAction
        ?.send({ role: "guest", joinedAt: this.joinedAt }, { target: targets })
        .catch(() => {});
    }
    this.sendClockQueryToHost();
    this.setHandoffNotice("switched");
    this.syncMetricConnectionState(this.activeJoinGen);
    this.emit("role-change");
  }

  private promoteNextHost(
    departedHostPeerId: string,
    reason: "explicit-leave" | "timeout",
    gen = this.activeJoinGen
  ): void {
    if (this.hostHandoffTimer !== null) {
      clearTimeout(this.hostHandoffTimer);
      this.hostHandoffTimer = null;
    }
    if (departedHostPeerId) {
      this.failedHandoffPeers.add(departedHostPeerId);
    }
    const candidates: Array<{ peerId: string; joinedAt: number }> = [
      { peerId: this.selfPeerId, joinedAt: this.joinedAt },
    ];
    this.peerIds.forEach((pid) => {
      if (this.failedHandoffPeers.has(pid)) return;
      const meta = this.peersMeta.get(pid);
      candidates.push({
        peerId: pid,
        joinedAt: meta ? meta.joinedAt : Number.MAX_SAFE_INTEGER,
      });
    });
    candidates.sort((a, b) => a.joinedAt - b.joinedAt || a.peerId.localeCompare(b.peerId));
    const winner = candidates[0];
    if (!winner) return;

    debugLog(`Host handoff (${reason}): winner=${winner.peerId}, self=${this.selfPeerId}`);

    if (winner.peerId === this.selfPeerId) {
      this.role = "host";
      this.hostToken = generateHostToken();
      this.hostEpoch = Math.max(this.hostEpoch, this.knownHostEpoch) + 1;
      this.knownHostEpoch = this.hostEpoch;
      this.hostPeerId = null;
      this.knownHostToken = "";
      this.hostDisconnected = false;
      this.failedHandoffPeers.clear();
      this.connecting = false;
      this.lastAcceptedHostSeq = -1;
      this.lastHardSeekSeq = -1;
      this.lastAppliedRateSeq = -1;
      saveStoredSession({
        roomCode: this.roomCode,
        role: "host",
        hostToken: this.hostToken,
        joinedAt: this.joinedAt,
        hostEpoch: this.hostEpoch,
      });
      this.setHandoffNotice("promoted");

      if (this.hostStateProvider) {
        try {
          const draft = this.hostStateProvider();
          this.hostSeq++;
          this.hostState = {
            ...draft,
            // Preserve the clean nominal host rate instead of any temporary 1.04x/0.96x drift nudge
            playbackRate: this.lastNominalHostRate,
            sentAt: Date.now(),
            seq: this.hostSeq,
            reason: "snapshot",
          };
        } catch {}
      } else if (this.hostState) {
        this.hostSeq++;
        this.hostState = {
          media: this.hostState.media,
          playing: this.hostState.playing,
          buffering: false,
          currentTime: this.hostState.currentTime,
          playbackRate: this.lastNominalHostRate,
          sentAt: Date.now(),
          seq: this.hostSeq,
          reason: "snapshot",
        };
      }

      if (this.peerIds.size > 0) {
        const targets = Array.from(this.peerIds);
        void this.helloAction
          ?.send(
            {
              role: "host",
              hostToken: this.hostToken,
              hostEpoch: this.hostEpoch,
              joinedAt: this.joinedAt,
            },
            { target: targets }
          )
          .catch(() => {});
        if (this.hostState) {
          void this.stateAction
            ?.send(this.hostState, { target: targets })
            .catch(() => {});
        }
      }

      this.syncMetricConnectionState(gen);
      this.emit("role-change");
    } else {
      // Do not prematurely bump knownHostEpoch or lock hostPeerId before the winner's hello arrives;
      // clear current host and arm fallback timer in case the chosen winner never promotes.
      this.hostPeerId = null;
      this.hostDisconnected = true;
      this.connecting = false;
      this.bestRttMs = null;
      this.bestRttAtMs = 0;
      this.clockOffsetMs = 0;
      this.lastAcceptedHostSeq = -1;
      this.lastHardSeekSeq = -1;
      this.lastAppliedRateSeq = -1;
      this.syncMetricConnectionState(gen);
      this.hostHandoffTimer = setTimeout(() => {
        this.hostHandoffTimer = null;
        if (gen !== this.activeJoinGen) return;
        if (this.role === "guest" && this.hostDisconnected && this.hostPeerId === null) {
          this.promoteNextHost(winner.peerId, "timeout", gen);
        }
      }, HOST_HANDOFF_GRACE_MS);
      this.emit("peers-change");
    }
  }

  private sendClockQueryToHost(): void {
    if (this.role !== "guest" || !this.hostPeerId || !this.clockQueryAction) return;
    void this.clockQueryAction
      .send({ t0: Date.now() }, { target: this.hostPeerId })
      .catch(() => {});
  }

  private startTimers(gen: number): void {
    this.heartbeatTimer = setInterval(() => {
      if (gen !== this.activeJoinGen || this.role !== "host") return;
      if (this.peerIds.size === 0 || !this.hostStateProvider) return;
      try {
        const draft = this.hostStateProvider();
        if (!draft.playing && !this.hostState?.playing) return;
        this.publishHostState(draft, "heartbeat");
      } catch {}
    }, HEARTBEAT_INTERVAL_MS);

    this.clockTimer = setInterval(() => {
      if (gen !== this.activeJoinGen) return;
      if (this.role === "guest" && this.hostPeerId) {
        this.sendClockQueryToHost();
      }
    }, CLOCK_SYNC_INTERVAL_MS);

    if (isPartyDebug()) {
      this.logRelaySockets();
      this.debugTimer = setInterval(() => {
        if (gen !== this.activeJoinGen) return;
        this.logRelaySockets();
      }, 10_000);
    }
  }

  private logRelaySockets(): void {
    if (!isPartyDebug() || !this.trysteroMod) return;
    try {
      const sockets = this.trysteroMod.getRelaySockets();
      const summary: Record<string, string> = {};
      Object.keys(sockets).forEach((url) => {
        const rs = sockets[url]?.readyState;
        summary[url] =
          rs === 0 ? "CONNECTING" : rs === 1 ? "OPEN" : rs === 2 ? "CLOSING" : rs === 3 ? "CLOSED" : String(rs);
      });
      debugLog("Relay sockets:", summary, `peers=${this.peerIds.size}`, `offset=${Math.round(this.clockOffsetMs)}ms`, `rtt=${this.bestRttMs !== null ? Math.round(this.bestRttMs) : "?"}ms`);
    } catch {}
  }

  publishHostState(
    draft: WatchPartyHostStateDraft,
    reason: WatchPartyStateReason = "media"
  ): void {
    if (!this.isHost()) return;
    if (this.seekDebounceTimer !== null && reason !== "seek") {
      clearTimeout(this.seekDebounceTimer);
      this.seekDebounceTimer = null;
    }
    this.hostSeq++;
    const payload: WatchPartyHostState = {
      media: draft.media,
      playing: Boolean(draft.playing),
      buffering: Boolean(draft.buffering),
      currentTime: Number.isFinite(draft.currentTime) && draft.currentTime >= 0 ? draft.currentTime : 0,
      playbackRate:
        Number.isFinite(draft.playbackRate) && draft.playbackRate >= 0.25 && draft.playbackRate <= 4
          ? draft.playbackRate
          : 1,
      sentAt: Date.now(),
      seq: this.hostSeq,
      reason,
    };
    this.hostState = payload;
    if (this.stateAction && this.peerIds.size > 0) {
      const targets = Array.from(this.peerIds);
      void this.stateAction.send(payload, { target: targets }).catch(() => {});
    }
  }

  publishHostSeekDebounced(getDraft: () => WatchPartyHostStateDraft): void {
    if (!this.isHost()) return;
    if (this.seekDebounceTimer !== null) {
      clearTimeout(this.seekDebounceTimer);
    }
    this.seekDebounceTimer = setTimeout(() => {
      this.seekDebounceTimer = null;
      if (!this.isHost()) return;
      try {
        this.publishHostState(getDraft(), "seek");
      } catch {}
    }, SEEK_DEBOUNCE_MS);
  }

  onRouteChanged(pathname: string): void {
    if (this.role === "guest" && !this.isGuestProgrammaticNav) {
      const hm = this.hostState?.media;
      if (hm) {
        const targetPath = `/player/${hm.type}/${hm.id}`;
        if (pathname !== targetPath) {
          debugLog("Guest navigated away via browser Back/URL; leaving Watch Party:", pathname);
          this.leaveRoom();
        }
      }
      return;
    }
    if (!this.isHost()) return;
    if (!pathname.startsWith("/player/")) {
      if (this.hostState?.media !== null || this.hostState?.playing) {
        this.publishHostState(
          {
            media: null,
            playing: false,
            buffering: false,
            currentTime: 0,
            playbackRate: 1,
          },
          "media"
        );
      }
    }
  }

  private handleGuestIncomingState(state: WatchPartyHostState): void {
    if (!this.navigator || typeof window === "undefined") return;
    const curPath = window.location.pathname || "/";
    if (state.media === null) {
      if (curPath.startsWith("/player/")) {
        const fsEl =
          document.fullscreenElement || (document as any).webkitFullscreenElement;
        if (fsEl) {
          if (document.exitFullscreen) {
            document.exitFullscreen().catch(() => {});
          } else {
            try {
              (document as any).webkitExitFullscreen?.();
            } catch {}
          }
        }
        debugLog("Host returned to browse; navigating guest to /");
        this.isGuestProgrammaticNav = true;
        try {
          this.navigator("/");
        } finally {
          this.isGuestProgrammaticNav = false;
        }
      }
      return;
    }
    const targetPath = `/player/${state.media.type}/${state.media.id}`;
    if (curPath !== targetPath) {
      debugLog("Host opened media; navigating guest to", targetPath);
      this.isGuestProgrammaticNav = true;
      try {
        this.navigator(targetPath);
      } finally {
        this.isGuestProgrammaticNav = false;
      }
    }
  }

  computeTargetTime(state: WatchPartyHostState): number {
    if (!state.playing || state.buffering) {
      return Math.max(0, state.currentTime);
    }
    const rawElapsedSec =
      this.bestRttMs === null
        ? Math.min(3, Math.max(0, (Date.now() - state.sentAt) / 1000))
        : Math.max(0, (Date.now() + this.clockOffsetMs - state.sentAt) / 1000);
    return Math.max(0, state.currentTime + rawElapsedSec * state.playbackRate);
  }

  reconcileGuestVideo(
    video: HTMLVideoElement,
    state: WatchPartyHostState,
    helpers: ReconcileGuestHelpers
  ): void {
    if (!this.isGuest()) return;

    if (this.lastGuestVideoEl !== video) {
      this.detachGuestVideoTracking();
      this.lastGuestVideoEl = video;
      const onSeeked = () => {
        this.seekingCooldownUntilMs = Date.now() + POST_SEEK_COOLDOWN_MS;
      };
      video.addEventListener("seeked", onSeeked);
      this.detachGuestSeekedListener = () => {
        video.removeEventListener("seeked", onSeeked);
      };
    }

    const hostRate =
      Number.isFinite(state.playbackRate) && state.playbackRate >= 0.25 && state.playbackRate <= 4
        ? state.playbackRate
        : 1;
    const dur = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : Infinity;
    const clampTime = (t: number) =>
      Math.max(0, dur < Infinity ? Math.min(dur - 0.1, t) : t);

    if (!state.playing) {
      if (!video.paused) {
        video.pause();
      }
      if (Math.abs(video.playbackRate - hostRate) > 0.005) {
        video.playbackRate = hostRate;
      }
      this.isNudging = false;
      const targetPaused = clampTime(state.currentTime);
      const bypassPauseCooldown = Boolean(state.hold) || state.seq !== this.lastHardSeekSeq;
      if (
        !video.seeking &&
        !helpers.isSeekingOrPending?.() &&
        (bypassPauseCooldown || Date.now() >= this.seekingCooldownUntilMs) &&
        video.readyState >= 1 &&
        Math.abs(video.currentTime - targetPaused) > DRIFT_PAUSE_SEEK_SEC
      ) {
        helpers.markProgrammaticSeek();
        try {
          video.currentTime = targetPaused;
          this.lastHardSeekSeq = state.seq;
          debugLog(`Guest pause-align seek -> ${targetPaused.toFixed(2)}s`);
        } catch {}
      }
      return;
    }

    // Host is playing
    if (video.paused && video.readyState >= 1) {
      const p = video.play();
      if (p && typeof p.catch === "function") {
        p.catch((err: any) => {
          const name = String(err?.name || "");
          if (name === "AbortError") return;
          if (helpers.tryMutedAutoplay) {
            helpers.tryMutedAutoplay();
          } else {
            helpers.onAutoplayBlocked(false);
          }
        });
      }
    }

    // While Guest is buffering, hold nominal host rate and avoid spamming hard seeks
    if (video.readyState < 3) {
      if (Math.abs(video.playbackRate - hostRate) > 0.005) {
        video.playbackRate = hostRate;
      }
      this.isNudging = false;
      return;
    }

    const targetTime = clampTime(this.computeTargetTime(state));
    const drift = targetTime - video.currentTime;
    const absDrift = Math.abs(drift);
    const isDiscreteEvent =
      state.reason === "seek" || state.reason === "snapshot" || state.reason === "media";

    const shouldHardSeek =
      !video.seeking &&
      !helpers.isSeekingOrPending?.() &&
      Date.now() >= this.seekingCooldownUntilMs &&
      (absDrift > DRIFT_HARD_SEEK_SEC ||
        (isDiscreteEvent && absDrift > DRIFT_EVENT_SEEK_SEC && state.seq !== this.lastHardSeekSeq));

    if (shouldHardSeek) {
      this.isNudging = false;
      if (Math.abs(video.playbackRate - hostRate) > 0.005) {
        video.playbackRate = hostRate;
      }
      helpers.markProgrammaticSeek();
      try {
        video.currentTime = targetTime;
        this.lastHardSeekSeq = state.seq;
        debugLog(`Guest hard seek (drift=${drift.toFixed(2)}s, reason=${state.reason}) -> ${targetTime.toFixed(2)}s`);
      } catch {}
      return;
    }

    if (
      absDrift >= DRIFT_NUDGE_ENTER_SEC ||
      (this.isNudging && absDrift >= DRIFT_NUDGE_EXIT_SEC)
    ) {
      this.isNudging = true;
      const nudged = Number(
        (hostRate * (drift > 0 ? 1 + DRIFT_NUDGE_FACTOR : 1 - DRIFT_NUDGE_FACTOR)).toFixed(3)
      );
      if (Math.abs(video.playbackRate - nudged) > 0.004) {
        video.playbackRate = nudged;
        debugLog(`Guest drift nudge (drift=${drift.toFixed(2)}s) rate=${nudged}x`);
      }
    } else {
      this.isNudging = false;
      if (
        Math.abs(video.playbackRate - hostRate) > 0.005 ||
        (state.reason === "rate" && state.seq !== this.lastAppliedRateSeq)
      ) {
        video.playbackRate = hostRate;
        this.lastAppliedRateSeq = state.seq;
      }
    }
  }
}

export const watchParty = new WatchPartyController();
