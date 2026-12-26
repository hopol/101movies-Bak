const DEFAULT_TURN_TTL_SEC = 7_200;
const TURN_FETCH_TIMEOUT_MS = 5_000;

interface NormalizedTurnServer {
  urls: string[];
  username: string;
  credential: string;
}

function normalizeTurnIceServers(raw: unknown): NormalizedTurnServer[] {
  const candidates = Array.isArray(raw) ? raw : raw ? [raw] : [];
  const out: NormalizedTurnServer[] = [];

  for (const entry of candidates) {
    if (!entry || typeof entry !== "object") continue;
    const obj = entry as Record<string, unknown>;
    const rawUrls = Array.isArray(obj.urls)
      ? obj.urls
      : typeof obj.urls === "string"
      ? [obj.urls]
      : [];
    const turnUrls = rawUrls
      .filter((u): u is string => typeof u === "string")
      .map((u) => u.trim())
      .filter((u) => /^turns?:/i.test(u));
    const username =
      typeof obj.username === "string" ? obj.username.trim() : "";
    const credential =
      typeof obj.credential === "string" ? obj.credential.trim() : "";

    if (turnUrls.length > 0 && username && credential) {
      out.push({ urls: turnUrls, username, credential });
    }
  }

  return out;
}

function jsonNoStore(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

export const onRequestGet: PagesFunction = async (context) => {
  const env = context.env as Record<string, any>;
  const keyId =
    typeof env?.CF_TURN_KEY_ID === "string" ? env.CF_TURN_KEY_ID.trim() : "";
  const apiToken =
    typeof env?.CF_TURN_API_TOKEN === "string"
      ? env.CF_TURN_API_TOKEN.trim()
      : "";

  if (!keyId || !apiToken) {
    return jsonNoStore({ iceServers: [] });
  }

  try {
    const endpoint = `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(
      keyId
    )}/credentials/generate-ice-servers`;
    const upstream = await fetch(endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ ttl: DEFAULT_TURN_TTL_SEC }),
      signal: AbortSignal.timeout(TURN_FETCH_TIMEOUT_MS),
    });
    if (!upstream.ok) {
      await upstream.body?.cancel().catch(() => {});
      console.warn(`[party/ice] TURN credential request failed: HTTP ${upstream.status}`);
      return jsonNoStore({ iceServers: [] });
    }
    const payload = (await upstream.json().catch(() => null)) as {
      iceServers?: unknown;
    } | null;
    const iceServers = normalizeTurnIceServers(payload?.iceServers);
    return jsonNoStore({ iceServers, ttl: DEFAULT_TURN_TTL_SEC });
  } catch {
    return jsonNoStore({ iceServers: [] });
  }
};
