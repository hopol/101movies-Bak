import { stripM3u8Ads } from "../../src/m3u8Filter.js";
import {
  createVodProxySigner,
  type VodProxyMode,
} from "./vodProxySign.js";

export interface ProxyUrlValidationOk {
  ok: true;
  url: URL;
}

export interface ProxyUrlValidationErr {
  ok: false;
  reason: string;
}

export type ProxyUrlValidationResult =
  | ProxyUrlValidationOk
  | ProxyUrlValidationErr;

const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "local",
  "internal",
  "localdomain",
  "metadata.google.internal",
  "metadata.goog",
]);

const DISALLOWED_MIME_TYPES = new Set([
  "text/html",
  "application/xhtml+xml",
  "application/json",
  "text/json",
  "application/javascript",
  "text/javascript",
  "application/x-javascript",
  "text/css",
  "application/xml",
  "text/xml",
  "image/svg+xml",
  "application/pdf",
  "multipart/form-data",
]);

const ALLOWED_MEDIA_MIME_TYPES = new Set([
  "application/octet-stream",
  "binary/octet-stream",
  "application/mp4",
  "application/vnd.apple.mpegurl",
  "application/x-mpegurl",
  "audio/mpegurl",
  "audio/x-mpegurl",
  "text/vtt",
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/webp",
  "image/gif",
  "image/bmp",
]);

const MAX_PLAYLIST_BYTES = 2 * 1024 * 1024;
const MAX_KEY_BYTES = 4096;
const TRANSIENT_MANIFEST_RETRY_STATUSES = new Set([500, 502, 503]);
const MANIFEST_RETRY_DELAY_MS = 200;
const MANIFEST_FAST_FAIL_MAX_MS = 3500;

export function isBlockedSegmentPath(pathLower: string): boolean {
  if (pathLower.includes(".m3u8") || pathLower.endsWith(".key")) return false;
  return (
    pathLower.endsWith(".ts") ||
    pathLower.endsWith(".m4s") ||
    pathLower.endsWith(".mp4") ||
    pathLower.endsWith(".aac") ||
    pathLower.endsWith(".mkv") ||
    pathLower.endsWith(".webm")
  );
}

async function readResponseBytesWithLimit(
  res: Response,
  maxBytes: number
): Promise<Uint8Array | null> {
  const lenHeader = res.headers.get("Content-Length");
  if (lenHeader) {
    const declared = Number(lenHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      try {
        await res.body?.cancel();
      } catch {}
      return null;
    }
  }
  if (!res.body || typeof res.body.getReader !== "function") {
    const buf = new Uint8Array(await res.arrayBuffer());
    return buf.byteLength > maxBytes ? null : buf;
  }
  const reader = res.body.getReader();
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
        return null;
      }
      chunks.push(value);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {}
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (let i = 0; i < chunks.length; i++) {
    out.set(chunks[i], offset);
    offset += chunks[i].byteLength;
  }
  return out;
}

function isBlockedIpv4(host: string): boolean {
  const match = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!match) return false;

  const a = Number(match[1]);
  const b = Number(match[2]);
  const c = Number(match[3]);
  const d = Number(match[4]);
  if (a > 255 || b > 255 || c > 255 || d > 255) return true;

  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local / metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // 192.0.0.0/24, 192.0.2.0/24
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24
  if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved
  return false;
}

function parseIpv6Words(host: string): number[] | null {
  if (!host.includes(":") || host.includes("%")) return null;

  const doubleColonParts = host.split("::");
  if (doubleColonParts.length > 2) return null;

  const parseSegment = (segment: string): number[] | null => {
    if (!segment) return [];
    const tokens = segment.split(":");
    const words: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (!tok) return null;
      if (tok.includes(".")) {
        if (i !== tokens.length - 1) return null;
        const m = tok.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
        if (!m) return null;
        const octets = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
        if (octets.some((o) => o > 255)) return null;
        words.push((octets[0] << 8) | octets[1]);
        words.push((octets[2] << 8) | octets[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/i.test(tok)) return null;
        words.push(parseInt(tok, 16));
      }
    }
    return words;
  };

  if (doubleColonParts.length === 1) {
    const words = parseSegment(doubleColonParts[0]);
    return words && words.length === 8 ? words : null;
  }

  const head = parseSegment(doubleColonParts[0]);
  const tail = parseSegment(doubleColonParts[1]);
  if (!head || !tail) return null;
  const missing = 8 - (head.length + tail.length);
  if (missing < 1) return null;
  return [...head, ...new Array<number>(missing).fill(0), ...tail];
}

function isBlockedIpv6(host: string): boolean {
  if (!host.includes(":")) return false;
  const w = parseIpv6Words(host);
  if (!w) return true;

  const allZeroPrefix = w[0] === 0 && w[1] === 0 && w[2] === 0 && w[3] === 0 && w[4] === 0;
  // Unspecified (::) and Loopback (::1)
  if (allZeroPrefix && w[5] === 0 && w[6] === 0 && (w[7] === 0 || w[7] === 1)) {
    return true;
  }
  // IPv4-mapped (::ffff:0:0/96) or IPv4-compatible (::/96)
  if (allZeroPrefix && (w[5] === 0xffff || w[5] === 0)) {
    const ipv4 = `${(w[6] >> 8) & 0xff}.${w[6] & 0xff}.${(w[7] >> 8) & 0xff}.${w[7] & 0xff}`;
    return isBlockedIpv4(ipv4);
  }
  // IPv4-translated (::ffff:0:0:0/96)
  if (w[0] === 0 && w[1] === 0 && w[2] === 0 && w[3] === 0 && w[4] === 0xffff && w[5] === 0) {
    const ipv4 = `${(w[6] >> 8) & 0xff}.${w[6] & 0xff}.${(w[7] >> 8) & 0xff}.${w[7] & 0xff}`;
    return isBlockedIpv4(ipv4);
  }
  // NAT64 well-known prefix (64:ff9b::/96) embedding IPv4 in low 32 bits
  if (
    w[0] === 0x0064 &&
    w[1] === 0xff9b &&
    w[2] === 0 &&
    w[3] === 0 &&
    w[4] === 0 &&
    w[5] === 0
  ) {
    const ipv4 = `${(w[6] >> 8) & 0xff}.${w[6] & 0xff}.${(w[7] >> 8) & 0xff}.${w[7] & 0xff}`;
    return isBlockedIpv4(ipv4);
  }
  // NAT64 local-use prefix (64:ff9b:1::/48)
  if (w[0] === 0x0064 && w[1] === 0xff9b && w[2] === 0x0001) return true;
  // Discard-only prefix (100::/64)
  if (w[0] === 0x0100 && w[1] === 0 && w[2] === 0 && w[3] === 0) return true;
  // Teredo (2001::/32)
  if (w[0] === 0x2001 && w[1] === 0) return true;
  // 6to4 (2002::/16)
  if (w[0] === 0x2002) return true;
  // Unique local (fc00::/7)
  if ((w[0] & 0xfe00) === 0xfc00) return true;
  // Link-local (fe80::/10)
  if ((w[0] & 0xffc0) === 0xfe80) return true;
  // Site-local deprecated (fec0::/10)
  if ((w[0] & 0xffc0) === 0xfec0) return true;
  // Multicast (ff00::/8)
  if ((w[0] & 0xff00) === 0xff00) return true;

  return false;
}

export function validateProxyTargetUrl(rawUrl: string): ProxyUrlValidationResult {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) {
    return { ok: false, reason: "Invalid proxy URL" };
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { ok: false, reason: "Invalid proxy URL" };
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, reason: "Invalid proxy URL" };
  }

  if (parsed.username || parsed.password) {
    return { ok: false, reason: "Credentials in proxy URL are not allowed" };
  }

  const rawHost = parsed.hostname.toLowerCase().replace(/\.+$/, "");
  const host =
    rawHost.startsWith("[") && rawHost.endsWith("]")
      ? rawHost.slice(1, -1)
      : rawHost;

  if (!host) {
    return { ok: false, reason: "Invalid proxy hostname" };
  }

  if (
    BLOCKED_HOSTNAMES.has(host) ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".localdomain")
  ) {
    return { ok: false, reason: "Blocked proxy destination" };
  }

  if (isBlockedIpv4(host) || isBlockedIpv6(host)) {
    return { ok: false, reason: "Blocked proxy destination" };
  }

  return { ok: true, url: parsed };
}

export function buildProxyCorsHeaders(reqOrigin: string): Record<string, string> {
  return {
    "Access-Control-Allow-Origin": reqOrigin,
    Vary: "Origin",
  };
}

export function mapUpstreamErrorStatus(upstreamStatus: number): number {
  return upstreamStatus === 403 || upstreamStatus >= 500 ? 502 : upstreamStatus;
}

function buildUpstreamErrorResponse(
  upstreamStatus: number,
  corsHeaders: Record<string, string>
): Response {
  const mappedStatus = mapUpstreamErrorStatus(upstreamStatus);
  return new Response(`Upstream HTTP ${upstreamStatus}`, {
    status: mappedStatus,
    headers: {
      ...corsHeaders,
      ...(upstreamStatus === 403 || upstreamStatus >= 500
        ? { "X-Upstream-Status": String(upstreamStatus) }
        : {}),
    },
  });
}

function getNormalizedMime(contentType: string): string {
  return (contentType || "").split(";")[0].trim().toLowerCase();
}

export function isDisallowedProxyMime(contentType: string): boolean {
  const mime = getNormalizedMime(contentType);
  if (!mime) return false;
  if (DISALLOWED_MIME_TYPES.has(mime)) return true;
  if (mime.endsWith("+json") || mime.endsWith("+xml")) return true;
  return false;
}

function isAllowedMediaMime(contentType: string): boolean {
  const mime = getNormalizedMime(contentType);
  if (!mime) return true;
  if (mime.startsWith("video/") || mime.startsWith("audio/")) return true;
  if (mime.includes("mpegurl")) return true;
  return ALLOWED_MEDIA_MIME_TYPES.has(mime);
}

interface ProxyTargetRef {
  key: string;
  targetUrl: string;
  mode: VodProxyMode;
  isPlaylist: boolean;
  basePrefix: string;
}

type PendingPatch =
  | { lineIdx: number; kind: "line"; ref: ProxyTargetRef }
  | { lineIdx: number; kind: "tag"; segments: (string | ProxyTargetRef)[] };

const TAG_URI_RE = /URI="([^"]+)"/g;

function isCleanFastPathUri(uri: string): boolean {
  const len = uri.length;
  if (len === 0) return false;
  if (uri.charCodeAt(len - 1) === 63 /* '?' */) return false;
  let prev = 0;
  for (let i = 0; i < len; i++) {
    const ch = uri.charCodeAt(i);
    if (
      ch <= 0x20 ||
      ch > 0x7e ||
      ch === 34 /* '"' */ ||
      ch === 35 /* '#' */ ||
      ch === 60 /* '<' */ ||
      ch === 62 /* '>' */ ||
      ch === 92 /* '\\' */ ||
      ch === 94 /* '^' */ ||
      ch === 96 /* '`' */ ||
      ch === 123 /* '{' */ ||
      ch === 124 /* '|' */ ||
      ch === 125 /* '}' */
    ) {
      return false;
    }
    if (ch === 46 /* '.' */ && (prev === 46 /* '.' */ || prev === 47 /* '/' */)) {
      return false;
    }
    prev = ch;
  }
  return true;
}

function isCleanAbsoluteDirectSegUrl(
  rawUri: string,
  allowHttp: boolean
): boolean {
  const isHttps = rawUri.startsWith("https://");
  const isHttp = !isHttps && allowHttp && rawUri.startsWith("http://");
  if (!isHttps && !isHttp) return false;
  const schemeLen = isHttps ? 8 : 7;
  const slashIdx = rawUri.indexOf("/", schemeLen);
  if (slashIdx <= schemeLen) return false;

  let colonIdx = -1;
  let hasAlpha = false;
  let prevDot = true;
  for (let i = schemeLen; i < slashIdx; i++) {
    const ch = rawUri.charCodeAt(i);
    if (ch === 58 /* ':' */) {
      if (colonIdx !== -1 || prevDot) return false;
      colonIdx = i;
      break;
    }
    const isLower = ch >= 97 && ch <= 122;
    const isDigit = ch >= 48 && ch <= 57;
    const isHyphen = ch === 45;
    const isDot = ch === 46;
    if (!isLower && !isDigit && !isHyphen && !isDot) return false;
    if (isLower) hasAlpha = true;
    if (isDot && prevDot) return false;
    prevDot = isDot;
  }
  if (prevDot || !hasAlpha) return false;

  if (colonIdx !== -1) {
    const portStart = colonIdx + 1;
    const portLen = slashIdx - portStart;
    if (portLen === 0 || portLen > 5) return false;
    const firstPortCh = rawUri.charCodeAt(portStart);
    if (firstPortCh < 49 || firstPortCh > 57 /* 1-9 */) return false;
    let portNum = firstPortCh - 48;
    for (let i = portStart + 1; i < slashIdx; i++) {
      const ch = rawUri.charCodeAt(i);
      if (ch < 48 || ch > 57) return false;
      portNum = portNum * 10 + (ch - 48);
    }
    if (portNum > 65535 || portNum === (isHttps ? 443 : 80)) return false;
  }

  return isCleanFastPathUri(rawUri.slice(slashIdx));
}

function isNonPlaylistFastSeg(rawUri: string): boolean {
  if (
    rawUri.indexOf("?") === -1 &&
    (rawUri.endsWith(".ts") || rawUri.endsWith(".TS"))
  ) {
    return true;
  }
  return !/\.m3u8(\?|$)/i.test(rawUri);
}

function rewriteM3u8LinesCore(
  cleanedText: string,
  baseUrl: URL,
  options?: {
    manifestOnly?: boolean;
    manifestOnlyEnforced?: boolean;
    reqOrigin?: string;
    deferSigning?: boolean;
    onProxyTarget?: (
      absUrl: URL,
      mode: VodProxyMode,
      isPlaylist: boolean
    ) => string;
  }
): {
  outLines: string[];
  uniqueTargets: Map<string, { targetUrl: string; mode: VodProxyMode }>;
  pendingPatches: PendingPatch[];
} {
  const manifestOnly = options?.manifestOnly === true;
  const manifestOnlyEnforced = options?.manifestOnlyEnforced === true;
  const deferSigning = options?.deferSigning === true;
  const reqIsHttps = (options?.reqOrigin || "").startsWith("https:");
  const baseOrigin = baseUrl.origin;
  const basePathname = baseUrl.pathname || "/";
  const baseLastSlash = basePathname.lastIndexOf("/");
  const baseDirPath =
    baseLastSlash >= 0 ? basePathname.slice(0, baseLastSlash + 1) : "/";
  const baseDirUrl = baseOrigin + baseDirPath;
  const baseIsHttp = baseUrl.protocol === "http:";
  const allowDirectHttpSeg = !reqIsHttps || manifestOnlyEnforced;
  const canFastPathDirectSeg =
    manifestOnly &&
    !options?.onProxyTarget &&
    (!baseIsHttp || allowDirectHttpSeg);
  const canFastPathAbsDirectSeg = manifestOnly && !options?.onProxyTarget;
  const uriCache = new Map<string, string | ProxyTargetRef | null>();
  const uniqueTargets = new Map<
    string,
    { targetUrl: string; mode: VodProxyMode }
  >();
  const pendingPatches: PendingPatch[] = [];
  let nextUriIsPlaylist = false;

  const formatProxyPath = (
    abs: URL,
    mode: VodProxyMode,
    isPlaylist: boolean
  ): string | ProxyTargetRef => {
    if (options?.onProxyTarget) {
      return options.onProxyTarget(abs, mode, isPlaylist);
    }
    const targetUrl = abs.toString();
    const encoded = encodeURIComponent(targetUrl);
    const modeParam =
      mode === "full"
        ? "mode=full&"
        : isPlaylist
        ? "mode=manifest&"
        : "";
    const basePrefix = `/api/vod/proxy?${modeParam}url=${encoded}`;
    if (!deferSigning) {
      return basePrefix;
    }
    const key = `${mode}\n${targetUrl}`;
    if (!uniqueTargets.has(key)) {
      uniqueTargets.set(key, { targetUrl, mode });
    }
    return { key, targetUrl, mode, isPlaylist, basePrefix };
  };

  const rewriteUri = (
    rawUri: string,
    forcePlaylist: boolean,
    isKeyTag = false
  ): string | ProxyTargetRef | null => {
    if (canFastPathAbsDirectSeg && !forcePlaylist && !isKeyTag) {
      const firstCh = rawUri.charCodeAt(0);
      if (canFastPathDirectSeg) {
        if (
          firstCh !== 47 && // '/'
          firstCh !== 46 && // '.'
          firstCh !== 63 && // '?'
          rawUri.indexOf(":") === -1 &&
          isCleanFastPathUri(rawUri) &&
          isNonPlaylistFastSeg(rawUri)
        ) {
          return baseDirUrl + rawUri;
        }
        if (
          firstCh === 47 && // '/'
          rawUri.charCodeAt(1) !== 47 && // not '//'
          isCleanFastPathUri(rawUri) &&
          isNonPlaylistFastSeg(rawUri)
        ) {
          return baseOrigin + rawUri;
        }
      }
      if (
        firstCh === 104 /* 'h' */ &&
        isCleanAbsoluteDirectSegUrl(rawUri, allowDirectHttpSeg) &&
        isNonPlaylistFastSeg(rawUri)
      ) {
        return rawUri;
      }
    }

    const cacheKey = `${forcePlaylist ? 1 : 0}|${isKeyTag ? 1 : 0}|${rawUri}`;
    if (uriCache.has(cacheKey)) {
      return uriCache.get(cacheKey)!;
    }
    let out: string | ProxyTargetRef | null = null;
    try {
      const abs = new URL(rawUri, baseUrl);
      if (abs.protocol === "http:" || abs.protocol === "https:") {
        const absStr = abs.toString();
        const looksLikePlaylist =
          forcePlaylist ||
          /\.m3u8(\?|$)/i.test(abs.pathname) ||
          /\.m3u8(\?|$)/i.test(absStr);
        if (!manifestOnly) {
          const mode: VodProxyMode = looksLikePlaylist ? "full" : "manifest";
          out = formatProxyPath(abs, mode, looksLikePlaylist);
        } else if (looksLikePlaylist) {
          out = formatProxyPath(abs, "manifest", true);
        } else if (abs.protocol === "http:" && reqIsHttps) {
          out =
            manifestOnlyEnforced && !isKeyTag
              ? absStr
              : formatProxyPath(abs, "manifest", false);
        } else {
          out = absStr;
        }
      }
    } catch {
      out = null;
    }
    uriCache.set(cacheKey, out);
    return out;
  };

  const lines = cleanedText.split(/\r?\n/);
  const outLines = new Array<string>(lines.length);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed) {
      outLines[i] = line;
      continue;
    }
    if (trimmed.charCodeAt(0) === 35 /* '#' */) {
      if (trimmed.indexOf("#EXTINF:") === 0) {
        outLines[i] = trimmed;
        continue;
      }
      if (/^#EXT-X-STREAM-INF\b/i.test(trimmed)) {
        nextUriIsPlaylist = true;
      }
      if (!trimmed.includes('URI="')) {
        outLines[i] = trimmed;
        continue;
      }
      const forcePlaylistTag = /^#EXT-X-(?:I-FRAME-STREAM-INF|MEDIA)\b/i.test(
        trimmed
      );
      const isKeyTag = /^#EXT-X-KEY\b/i.test(trimmed);
      if (!deferSigning) {
        outLines[i] = trimmed.replace(TAG_URI_RE, (_, uri) => {
          const rewritten = rewriteUri(uri, forcePlaylistTag, isKeyTag);
          return typeof rewritten === "string"
            ? `URI="${rewritten}"`
            : `URI="${uri}"`;
        });
        continue;
      }
      TAG_URI_RE.lastIndex = 0;
      let match: RegExpExecArray | null;
      let lastIndex = 0;
      let hasRef = false;
      let plainBuf = "";
      let segments: (string | ProxyTargetRef)[] | null = null;
      while ((match = TAG_URI_RE.exec(trimmed)) !== null) {
        const prefix = trimmed.slice(lastIndex, match.index) + 'URI="';
        const rawUri = match[1];
        const rewritten = rewriteUri(rawUri, forcePlaylistTag, isKeyTag);
        if (rewritten !== null && typeof rewritten !== "string") {
          hasRef = true;
          if (!segments) segments = [];
          segments.push(plainBuf + prefix);
          segments.push(rewritten);
          plainBuf = '"';
        } else {
          plainBuf += prefix + (rewritten !== null ? rewritten : rawUri) + '"';
        }
        lastIndex = match.index + match[0].length;
      }
      plainBuf += trimmed.slice(lastIndex);
      if (hasRef && segments) {
        if (plainBuf) segments.push(plainBuf);
        pendingPatches.push({ lineIdx: i, kind: "tag", segments });
        outLines[i] = "";
      } else {
        outLines[i] = plainBuf;
      }
      continue;
    }

    const rewritten = rewriteUri(trimmed, nextUriIsPlaylist, false);
    nextUriIsPlaylist = false;
    if (rewritten === null) {
      outLines[i] = line;
    } else if (typeof rewritten === "string") {
      outLines[i] = rewritten;
    } else {
      pendingPatches.push({ lineIdx: i, kind: "line", ref: rewritten });
      outLines[i] = "";
    }
  }

  return { outLines, uniqueTargets, pendingPatches };
}

export function rewriteM3u8Playlist(
  text: string,
  baseUrl: URL,
  options?: {
    manifestOnly?: boolean;
    manifestOnlyEnforced?: boolean;
    reqOrigin?: string;
    signRewrittenPath?: (
      absUrl: URL,
      mode: VodProxyMode,
      isPlaylist?: boolean
    ) => string;
  }
): string {
  const cleaned = stripM3u8Ads(text, baseUrl.toString()).content;
  return rewriteM3u8LinesCore(cleaned, baseUrl, {
    manifestOnly: options?.manifestOnly,
    manifestOnlyEnforced: options?.manifestOnlyEnforced,
    reqOrigin: options?.reqOrigin,
    onProxyTarget: options?.signRewrittenPath
      ? (abs, mode, isPlaylist) =>
          options.signRewrittenPath!(abs, mode, isPlaylist)
      : undefined,
  }).outLines.join("\n");
}

export async function rewriteAndSignM3u8Playlist(
  text: string,
  baseUrl: URL,
  options?: {
    manifestOnly?: boolean;
    manifestOnlyEnforced?: boolean;
    reqOrigin?: string;
    signingSecret?: string;
  }
): Promise<string> {
  const secret = options?.signingSecret?.trim() || "";
  if (!secret) {
    return rewriteM3u8Playlist(text, baseUrl, {
      manifestOnly: options?.manifestOnly,
      manifestOnlyEnforced: options?.manifestOnlyEnforced,
      reqOrigin: options?.reqOrigin,
    });
  }

  const cleaned = stripM3u8Ads(text, baseUrl.toString()).content;
  const { outLines, uniqueTargets, pendingPatches } = rewriteM3u8LinesCore(
    cleaned,
    baseUrl,
    {
      manifestOnly: options?.manifestOnly,
      manifestOnlyEnforced: options?.manifestOnlyEnforced,
      reqOrigin: options?.reqOrigin,
      deferSigning: true,
    }
  );

  if (pendingPatches.length === 0) {
    return outLines.join("\n");
  }

  const signer = await createVodProxySigner(secret);
  const authMap = new Map<string, string>();
  if (signer) {
    await Promise.all(
      Array.from(uniqueTargets.entries()).map(async ([key, item]) => {
        authMap.set(
          key,
          await signer.signExactAuthQuery(item.targetUrl, item.mode)
        );
      })
    );
  }

  const resolveRef = (ref: ProxyTargetRef): string => {
    if (!signer) return ref.basePrefix;
    const auth = authMap.get(ref.key) || "";
    return `${ref.basePrefix}&${auth}`;
  };

  for (let i = 0; i < pendingPatches.length; i++) {
    const patch = pendingPatches[i];
    if (patch.kind === "line") {
      outLines[patch.lineIdx] = resolveRef(patch.ref);
    } else {
      let rebuilt = "";
      for (let j = 0; j < patch.segments.length; j++) {
        const seg = patch.segments[j];
        rebuilt += typeof seg === "string" ? seg : resolveRef(seg);
      }
      outLines[patch.lineIdx] = rebuilt;
    }
  }

  return outLines.join("\n");
}

function isImmutableMediaSegmentPath(pathLower: string): boolean {
  if (pathLower.includes(".m3u8")) return false;
  return (
    pathLower.endsWith(".ts") ||
    pathLower.endsWith(".m4s") ||
    pathLower.endsWith(".key") ||
    pathLower.endsWith(".aac") ||
    pathLower.endsWith(".mp4")
  );
}

function startsWithExtM3u(text: string): boolean {
  return text.replace(/^\uFEFF/, "").trimStart().startsWith("#EXTM3U");
}

export class ProxyTargetError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

export async function fetchWithSafeRedirects(
  initialUrl: URL,
  headers: Record<string, string>,
  timeoutMs: number,
  maxRedirects = 5
): Promise<{ response: Response; finalUrl: URL }> {
  let currentUrl = initialUrl;

  const deadline = Date.now() + timeoutMs;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const remainingMs = Math.max(100, deadline - Date.now());
    const res = await fetch(currentUrl.toString(), {
      headers,
      redirect: "manual",
      signal: AbortSignal.timeout(remainingMs),
    });

    if (
      res.status === 301 ||
      res.status === 302 ||
      res.status === 303 ||
      res.status === 307 ||
      res.status === 308
    ) {
      const location = res.headers.get("location");
      if (!location) {
        return { response: res, finalUrl: currentUrl };
      }

      try {
        await res.body?.cancel();
      } catch {}

      if (hop >= maxRedirects) {
        throw new ProxyTargetError("Too many redirects", 502);
      }

      let nextUrl: URL;
      try {
        nextUrl = new URL(location, currentUrl);
      } catch {
        throw new ProxyTargetError("Invalid redirect URL", 400);
      }

      const check = validateProxyTargetUrl(nextUrl.toString());
      if ("reason" in check) {
        throw new ProxyTargetError(check.reason, 400);
      }

      currentUrl = check.url;
      continue;
    }

    return { response: res, finalUrl: currentUrl };
  }

  throw new ProxyTargetError("Too many redirects", 502);
}

export interface VodProxyRequestOptions {
  targetUrl: string;
  reqOrigin: string;
  allowedCorsOrigin?: string;
  rangeHeader?: string | null;
  timeoutMs?: number;
  mode?: "full" | "manifest";
  manifestOnlyEnforced?: boolean;
  signingSecret?: string;
}

export async function handleVodProxyRequest(
  opts: VodProxyRequestOptions
): Promise<Response> {
  const corsHeaders = {
    ...buildProxyCorsHeaders(opts.allowedCorsOrigin || opts.reqOrigin),
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'; sandbox",
  };
  const effectiveMode: "full" | "manifest" =
    !opts.manifestOnlyEnforced && opts.mode === "full" ? "full" : "manifest";
  const validation = validateProxyTargetUrl(opts.targetUrl);

  if ("reason" in validation) {
    return new Response(validation.reason, {
      status: 400,
      headers: corsHeaders,
    });
  }

  try {
    const initialPathLower = validation.url.pathname.toLowerCase();
    if (opts.manifestOnlyEnforced && isBlockedSegmentPath(initialPathLower)) {
      return new Response("Segment proxying disabled", {
        status: 403,
        headers: { ...corsHeaders, "X-Proxy-Reason": "segment-disabled" },
      });
    }
    const upstreamHeaders: Record<string, string> = {
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
      Accept: "*/*",
    };
    if (
      opts.rangeHeader &&
      !opts.manifestOnlyEnforced &&
      !initialPathLower.includes(".m3u8")
    ) {
      upstreamHeaders["Range"] = opts.rangeHeader;
    }

    const timeoutMs = opts.timeoutMs ?? 10000;
    const fetchStartMs = Date.now();
    let { response: upstream, finalUrl } = await fetchWithSafeRedirects(
      validation.url,
      upstreamHeaders,
      timeoutMs
    );

    // Retry once on fast (<3.5s) 500/502/503 M3U8 manifest fetches so transient upstream blips don't push
    // iOS native HLS onto unfiltered direct playback; never retry timeouts so dead CDNs still fail over fast.
    if (
      !upstream.ok &&
      TRANSIENT_MANIFEST_RETRY_STATUSES.has(upstream.status) &&
      (initialPathLower.includes(".m3u8") ||
        finalUrl.pathname.toLowerCase().includes(".m3u8")) &&
      Date.now() - fetchStartMs < MANIFEST_FAST_FAIL_MAX_MS
    ) {
      try {
        await upstream.body?.cancel();
      } catch {}
      await new Promise<void>((resolve) =>
        setTimeout(resolve, MANIFEST_RETRY_DELAY_MS)
      );
      ({ response: upstream, finalUrl } = await fetchWithSafeRedirects(
        validation.url,
        upstreamHeaders,
        Math.min(timeoutMs, 6000)
      ));
    }

    if (!upstream.ok) {
      try {
        await upstream.body?.cancel();
      } catch {}
      return buildUpstreamErrorResponse(upstream.status, corsHeaders);
    }

    let contentType = upstream.headers.get("content-type") || "";
    let mime = getNormalizedMime(contentType);

    if (isDisallowedProxyMime(contentType)) {
      try {
        await upstream.body?.cancel();
      } catch {}
      return new Response("Unsupported proxy media type", {
        status: 415,
        headers: corsHeaders,
      });
    }

    let finalPathLower = finalUrl.pathname.toLowerCase();
    const isM3u8 =
      initialPathLower.includes(".m3u8") ||
      finalPathLower.includes(".m3u8") ||
      mime.includes("mpegurl");

    if (isM3u8 && upstream.status === 206 && upstreamHeaders["Range"]) {
      try {
        await upstream.body?.cancel();
      } catch {}
      delete upstreamHeaders["Range"];
      ({ response: upstream, finalUrl } = await fetchWithSafeRedirects(
        validation.url,
        upstreamHeaders,
        opts.timeoutMs ?? 10000
      ));
      if (!upstream.ok) {
        try {
          await upstream.body?.cancel();
        } catch {}
        return buildUpstreamErrorResponse(upstream.status, corsHeaders);
      }
      contentType = upstream.headers.get("content-type") || "";
      mime = getNormalizedMime(contentType);
      finalPathLower = finalUrl.pathname.toLowerCase();
    }

    if (isM3u8) {
      const buf = await readResponseBytesWithLimit(upstream, MAX_PLAYLIST_BYTES);
      if (!buf) {
        return new Response("Playlist too large", {
          status: 413,
          headers: corsHeaders,
        });
      }
      const text = new TextDecoder("utf-8", {
        fatal: false,
        ignoreBOM: false,
      }).decode(buf);
      if (!startsWithExtM3u(text)) {
        return new Response("Invalid M3U8 playlist", {
          status: 415,
          headers: corsHeaders,
        });
      }

      const rewritten = await rewriteAndSignM3u8Playlist(text, finalUrl, {
        manifestOnly: effectiveMode === "manifest",
        manifestOnlyEnforced: Boolean(opts.manifestOnlyEnforced),
        reqOrigin: opts.reqOrigin,
        signingSecret: opts.signingSecret,
      });
      return new Response(rewritten, {
        status: 200,
        headers: {
          ...corsHeaders,
          "Content-Type": "application/vnd.apple.mpegurl; charset=utf-8",
          "Cache-Control": "public, max-age=10",
        },
      });
    }

    if (mime === "text/plain") {
      if (upstream.status === 206 && upstreamHeaders["Range"]) {
        try {
          await upstream.body?.cancel();
        } catch {}
        delete upstreamHeaders["Range"];
        ({ response: upstream, finalUrl } = await fetchWithSafeRedirects(
          validation.url,
          upstreamHeaders,
          opts.timeoutMs ?? 10000
        ));
        if (!upstream.ok) {
          try {
            await upstream.body?.cancel();
          } catch {}
          return buildUpstreamErrorResponse(upstream.status, corsHeaders);
        }
        contentType = upstream.headers.get("content-type") || "";
        mime = getNormalizedMime(contentType);
        finalPathLower = finalUrl.pathname.toLowerCase();
      }
      const buf = await readResponseBytesWithLimit(upstream, MAX_PLAYLIST_BYTES);
      if (!buf) {
        return new Response("Playlist too large", {
          status: 413,
          headers: corsHeaders,
        });
      }
      const decoded = new TextDecoder("utf-8", {
        fatal: false,
        ignoreBOM: false,
      }).decode(buf);
      if (startsWithExtM3u(decoded)) {
        const rewritten = await rewriteAndSignM3u8Playlist(decoded, finalUrl, {
          manifestOnly: effectiveMode === "manifest",
          manifestOnlyEnforced: Boolean(opts.manifestOnlyEnforced),
          reqOrigin: opts.reqOrigin,
          signingSecret: opts.signingSecret,
        });
        return new Response(rewritten, {
          status: 200,
          headers: {
            ...corsHeaders,
            "Content-Type": "application/vnd.apple.mpegurl; charset=utf-8",
            "Cache-Control": "public, max-age=10",
          },
        });
      }

      const isKeyPath =
        initialPathLower.endsWith(".key") || finalPathLower.endsWith(".key");
      const isShortKey = buf.byteLength > 0 && buf.byteLength <= 64;
      if (
        (!isKeyPath && !isShortKey) ||
        (opts.manifestOnlyEnforced && buf.byteLength > MAX_KEY_BYTES)
      ) {
        return new Response("Unsupported text proxy payload", {
          status: 415,
          headers: corsHeaders,
        });
      }

      const responseHeaders = new Headers(corsHeaders);
      responseHeaders.set("Content-Type", "application/octet-stream");
      responseHeaders.set("Content-Length", String(buf.byteLength));
      if (
        upstream.status === 200 &&
        (isImmutableMediaSegmentPath(initialPathLower) ||
          isImmutableMediaSegmentPath(finalPathLower))
      ) {
        responseHeaders.set("Cache-Control", "public, max-age=3600");
      }
      return new Response(buf, {
        status: upstream.status,
        headers: responseHeaders,
      });
    }

    if (!isAllowedMediaMime(contentType)) {
      try {
        await upstream.body?.cancel();
      } catch {}
      return new Response("Unsupported proxy media type", {
        status: 415,
        headers: corsHeaders,
      });
    }

    if (opts.manifestOnlyEnforced) {
      if (isBlockedSegmentPath(finalPathLower)) {
        try {
          await upstream.body?.cancel();
        } catch {}
        return new Response("Segment proxying disabled", {
          status: 403,
          headers: { ...corsHeaders, "X-Proxy-Reason": "segment-redirect" },
        });
      }
      const isKeyRequest =
        initialPathLower.endsWith(".key") || finalPathLower.endsWith(".key");
      const maxAllowedBytes = isKeyRequest ? MAX_KEY_BYTES : 64;
      const contentLenHeader = upstream.headers.get("content-length");
      const contentLen = contentLenHeader ? Number(contentLenHeader) : NaN;
      if (isKeyRequest || !upstream.body || typeof upstream.body.getReader !== "function") {
        if (Number.isFinite(contentLen) && contentLen > maxAllowedBytes) {
          try {
            await upstream.body?.cancel();
          } catch {}
          return new Response("Segment proxying disabled", {
            status: 403,
            headers: { ...corsHeaders, "X-Proxy-Reason": "payload-too-large" },
          });
        }
        const keyBuf = await readResponseBytesWithLimit(upstream, maxAllowedBytes);
        if (!keyBuf || keyBuf.byteLength === 0) {
          return new Response("Segment proxying disabled", {
            status: 403,
            headers: { ...corsHeaders, "X-Proxy-Reason": "payload-too-large" },
          });
        }
        const keyHeaders = new Headers(corsHeaders);
        keyHeaders.set("Content-Type", "application/octet-stream");
        keyHeaders.set("Content-Length", String(keyBuf.byteLength));
        if (upstream.status === 200) {
          keyHeaders.set("Cache-Control", "public, max-age=3600");
        }
        return new Response(keyBuf, {
          status: upstream.status,
          headers: keyHeaders,
        });
      }

      // Extensionless binary response: peek first bytes for #EXTM3U before enforcing key byte limit
      const reader = upstream.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      let checkedPlaylistPrefix = false;
      let confirmedM3u8 = false;
      const decoder = new TextDecoder("utf-8", {
        fatal: false,
        ignoreBOM: false,
      });

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          chunks.push(value);
          total += value.byteLength;

          if (!checkedPlaylistPrefix && (total >= 16 || total > maxAllowedBytes)) {
            const headLen = Math.min(total, 64);
            const headBuf = new Uint8Array(headLen);
            let copied = 0;
            for (const c of chunks) {
              const take = Math.min(c.byteLength, headLen - copied);
              headBuf.set(c.subarray(0, take), copied);
              copied += take;
              if (copied >= headLen) break;
            }
            const headText = decoder
              .decode(headBuf)
              .replace(/^\uFEFF/, "")
              .trimStart();
            if (headText.startsWith("#EXTM3U")) {
              confirmedM3u8 = true;
              checkedPlaylistPrefix = true;
              if (Number.isFinite(contentLen) && contentLen > MAX_PLAYLIST_BYTES) {
                await reader.cancel().catch(() => {});
                return new Response("Playlist too large", {
                  status: 413,
                  headers: corsHeaders,
                });
              }
            } else if (headText.length >= 7 || total > maxAllowedBytes) {
              checkedPlaylistPrefix = true;
            }
          }

          if (!confirmedM3u8 && total > maxAllowedBytes) {
            await reader.cancel().catch(() => {});
            return new Response("Segment proxying disabled", {
              status: 403,
              headers: { ...corsHeaders, "X-Proxy-Reason": "payload-too-large" },
            });
          }
          if (confirmedM3u8 && total > MAX_PLAYLIST_BYTES) {
            await reader.cancel().catch(() => {});
            return new Response("Playlist too large", {
              status: 413,
              headers: corsHeaders,
            });
          }
        }
      } catch (readErr) {
        await reader.cancel().catch(() => {});
        throw readErr;
      }

      if (total === 0) {
        return new Response("Segment proxying disabled", {
          status: 403,
          headers: { ...corsHeaders, "X-Proxy-Reason": "payload-too-large" },
        });
      }

      const fullBuf = new Uint8Array(total);
      let offset = 0;
      for (const c of chunks) {
        fullBuf.set(c, offset);
        offset += c.byteLength;
      }

      const peekDecoded = decoder.decode(fullBuf);
      if (startsWithExtM3u(peekDecoded)) {
        const rewritten = await rewriteAndSignM3u8Playlist(peekDecoded, finalUrl, {
          manifestOnly: effectiveMode === "manifest",
          manifestOnlyEnforced: Boolean(opts.manifestOnlyEnforced),
          reqOrigin: opts.reqOrigin,
          signingSecret: opts.signingSecret,
        });
        return new Response(rewritten, {
          status: 200,
          headers: {
            ...corsHeaders,
            "Content-Type": "application/vnd.apple.mpegurl; charset=utf-8",
            "Cache-Control": "public, max-age=10",
          },
        });
      }

      if (total > maxAllowedBytes) {
        return new Response("Segment proxying disabled", {
          status: 403,
          headers: { ...corsHeaders, "X-Proxy-Reason": "payload-too-large" },
        });
      }
      const keyHeaders = new Headers(corsHeaders);
      keyHeaders.set("Content-Type", "application/octet-stream");
      keyHeaders.set("Content-Length", String(fullBuf.byteLength));
      if (upstream.status === 200) {
        keyHeaders.set("Cache-Control", "public, max-age=3600");
      }
      return new Response(fullBuf, {
        status: upstream.status,
        headers: keyHeaders,
      });
    }

    const responseHeaders = new Headers(corsHeaders);
    if (contentType) responseHeaders.set("Content-Type", contentType);
    if (
      upstream.status === 200 &&
      (isImmutableMediaSegmentPath(initialPathLower) ||
        isImmutableMediaSegmentPath(finalPathLower))
    ) {
      responseHeaders.set("Cache-Control", "public, max-age=3600");
    }

    const hasContentEncoding = Boolean(upstream.headers.get("content-encoding"));
    const passthroughHeaders = hasContentEncoding
      ? ["content-range", "accept-ranges"]
      : ["content-length", "content-range", "accept-ranges"];
    for (const h of passthroughHeaders) {
      const val = upstream.headers.get(h);
      if (val) responseHeaders.set(h, val);
    }

    return new Response(upstream.body, {
      status: upstream.status,
      headers: responseHeaders,
    });
  } catch (err: any) {
    if (err instanceof ProxyTargetError) {
      return new Response(err.message, {
        status: err.status,
        headers: corsHeaders,
      });
    }
    return new Response("Upstream proxy error", {
      status: 502,
      headers: corsHeaders,
    });
  }
}
