import "dotenv/config";
import express from "express";
import fs from "node:fs/promises";
import { Readable } from "node:stream";
import path from "path";
import { createServer as createViteServer } from "vite";
import { Resvg } from "@cf-wasm/resvg/node";
import { buildMovieOgSvg, extractOgCardInput } from "./functions/_shared/ogCard";
import {
  fetchMediaDetails as fetchTmdbMediaDetails,
  fetchOgMediaMetadata,
  fetchTmdb as fetchSharedTmdb,
  fetchTrendingRegion,
  getRegionalCategoryConfig,
  isRegionalCategory,
  resolveTmdbGenre,
} from "./functions/_shared/tmdb";
import { searchTmdbWithVodAvailability } from "./functions/_shared/tmdbSearch";
import {
  fetchDanmuForMedia,
  getDanmuApiUrl,
} from "./functions/_shared/danmuService";
import {
  buildForbiddenResponse,
  evaluateApiTokenGuard,
  isLocalDevHost,
  isOgApiPath,
  isVodProxyApiPath,
} from "./functions/_shared/apiGuard";
import { createNodeSqliteD1 } from "./src/server/nodeSqliteD1";
import {
  extractSyncGroupIdFromHeader,
  handleCreateSyncCode,
  handleGetSyncState,
  handlePairSyncCode,
  handleUpdateSyncState,
  type SyncEnv,
} from "./functions/_shared/syncService";
import {
  handleVodProxyRequest,
} from "./functions/_shared/vodProxy";
import {
  authorizeVodResolveResponse,
  getVodProxySigningSecret,
  verifyVodProxySignature,
} from "./functions/_shared/vodProxySign";
import {
  configureVodSitesFromEnv,
  getTmdbCandidateMetadata,
  resolveStreamsForMedia,
} from "./src/server/tvboxService";

const TMDB_API_KEY = process.env.TMDB_API_KEY || "";

async function startServer() {
  if (process.env.VOD_SITES_JSON) {
    configureVodSitesFromEnv(process.env);
  } else {
    try {
      const localVodRaw = await fs.readFile(
        path.resolve(process.cwd(), ".local/vod-sources.json"),
        "utf8"
      );
      configureVodSitesFromEnv({ VOD_SITES_JSON: localVodRaw });
    } catch {}
  }

  const app = express();
  app.set("trust proxy", 1);
  const PORT = Number(process.env.PORT) || 3000;

  app.use(express.json({ limit: "512kb" }));

  app.use("/api", (req, res, next) => {
    if (req.method === "OPTIONS") return next();
    const proto = req.protocol || "http";
    const host = req.get("host") || `localhost:${PORT}`;
    const reqUrl = new URL(req.originalUrl, `${proto}://${host}`);
    if (
      isOgApiPath(reqUrl.pathname) ||
      isVodProxyApiPath(reqUrl.pathname) ||
      isLocalDevHost(reqUrl)
    ) {
      return next();
    }
    const tokenGuard = evaluateApiTokenGuard(reqUrl, process.env);
    if (tokenGuard.enforced && !tokenGuard.allowed) {
      const forbidden = buildForbiddenResponse(reqUrl, undefined, undefined, true);
      forbidden.headers.forEach((val, key) => res.setHeader(key, val));
      return forbidden.text().then((body) => res.status(403).send(body));
    }
    return next();
  });

  app.get("/api/stats", (_req, res) => {
    res.setHeader("Cache-Control", "public, max-age=60");
    return res.json({ views: 0, visitors: 0, days: 0 });
  });

  // TMDB Proxy helper delegating to shared Cloudflare/Node logic
  const fetchTmdb = async (
    endpoint: string,
    res: express.Response,
    defaultType: "movie" | "tv",
    minVotes = 3
  ) => {
    try {
      const data = await fetchSharedTmdb(
        endpoint,
        defaultType,
        TMDB_API_KEY,
        minVotes
      );
      res.json(data);
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: "Failed to fetch from TMDB" });
    }
  };

  app.get("/api/tmdb/trending/movie", async (req, res) => {
    const genre = req.query.genre ? String(req.query.genre).trim() : "";
    const genreLower = genre.toLowerCase();
    if (isRegionalCategory(genreLower)) {
      if (!TMDB_API_KEY) return res.json({ results: [] });
      try {
        const results = await fetchTrendingRegion("movie", TMDB_API_KEY, genreLower);
        return res.json({
          page: 1,
          results,
          total_pages: 1,
          total_results: results.length,
        });
      } catch (err) {
        console.error(err);
        return res
          .status(500)
          .json({ error: "Failed to fetch regional movies from TMDB" });
      }
    }
    if (genre && genre !== "all") {
      const resolvedGenre = resolveTmdbGenre("movie", genre);
      fetchTmdb(
        `/discover/movie?sort_by=popularity.desc&vote_count.gte=10&with_genres=${encodeURIComponent(resolvedGenre)}`,
        res,
        "movie"
      );
    } else {
      fetchTmdb("/trending/movie/week", res, "movie");
    }
  });
  app.get("/api/tmdb/trending/tv", async (req, res) => {
    const genre = req.query.genre ? String(req.query.genre).trim() : "";
    const genreLower = genre.toLowerCase();
    if (isRegionalCategory(genreLower)) {
      if (!TMDB_API_KEY) return res.json({ results: [] });
      try {
        const results = await fetchTrendingRegion("tv", TMDB_API_KEY, genreLower);
        return res.json({
          page: 1,
          results,
          total_pages: 1,
          total_results: results.length,
        });
      } catch (err) {
        console.error(err);
        return res
          .status(500)
          .json({ error: "Failed to fetch regional dramas from TMDB" });
      }
    }
    if (genre && genre !== "all") {
      const resolvedGenre = resolveTmdbGenre("tv", genre);
      fetchTmdb(
        `/discover/tv?sort_by=popularity.desc&vote_count.gte=10&with_genres=${encodeURIComponent(resolvedGenre)}`,
        res,
        "tv"
      );
    } else {
      fetchTmdb("/trending/tv/week", res, "tv");
    }
  });
  app.get("/api/tmdb/search", async (req, res) => {
    const query = (req.query.q as string)?.trim() || "";
    if (!query || !TMDB_API_KEY) return res.json({ results: [] });
    try {
      const verified = await searchTmdbWithVodAvailability(query, TMDB_API_KEY);
      res.json({ page: 1, results: verified });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: "Failed to fetch from TMDB" });
    }
  });
  const sendMediaDetails = async (
    type: "movie" | "tv",
    id: string,
    res: express.Response
  ) => {
    if (!/^\d+$/.test(id.trim())) {
      res.setHeader("Cache-Control", "no-store");
      return res.status(400).json({ error: "Invalid TMDB id" });
    }
    if (!TMDB_API_KEY) {
      res.setHeader("Cache-Control", "no-store");
      return res.status(503).json({ error: "TMDB API key not configured" });
    }
    try {
      const data = await fetchTmdbMediaDetails(type, id, TMDB_API_KEY);
      if (data?.success === false) {
        res.setHeader("Cache-Control", "no-store");
        return res.status(404).json({ error: "Not found" });
      }
      if (!data?.id) {
        res.setHeader("Cache-Control", "no-store");
        return res.status(503).json({ error: "TMDB unavailable" });
      }
      return res.json(data);
    } catch (err) {
      console.error(err);
      res.setHeader("Cache-Control", "no-store");
      return res.status(500).json({ error: "Failed to fetch from TMDB" });
    }
  };

  app.get("/api/tmdb/movie/:id", (req, res) => {
    sendMediaDetails("movie", req.params.id, res);
  });
  app.get("/api/tmdb/tv/:id", (req, res) => {
    sendMediaDetails("tv", req.params.id, res);
  });
  app.get("/api/tmdb/discover/:type", async (req, res) => {
    const type = req.params.type === "tv" ? "tv" : "movie";
    const year = String(req.query.year || new Date().getFullYear());
    const genre = req.query.genre ? String(req.query.genre).trim() : "";
    const yearParam =
      type === "tv"
        ? `first_air_date_year=${encodeURIComponent(year)}`
        : `primary_release_year=${encodeURIComponent(year)}`;
    const genreLower = genre.toLowerCase();
    const regionalCfg = isRegionalCategory(genreLower)
      ? getRegionalCategoryConfig(genreLower, type)
      : null;
    let genreParam = "";
    if (regionalCfg) {
      genreParam = `&with_origin_country=${regionalCfg.originCountry}&with_original_language=${regionalCfg.originalLanguageParam}`;
      if (regionalCfg.withoutGenres) {
        genreParam += `&without_genres=${encodeURIComponent(regionalCfg.withoutGenres)}`;
      }
    } else if (genre && genre !== "all") {
      const resolvedGenre = resolveTmdbGenre(type, genre);
      genreParam = `&with_genres=${encodeURIComponent(resolvedGenre)}`;
    }
    const minVotes = regionalCfg ? regionalCfg.filterMinVotes : 3;
    const discoverMinVotes = regionalCfg ? regionalCfg.discoverMinVotes : 10;
    fetchTmdb(
      `/discover/${type}?sort_by=popularity.desc&vote_count.gte=${discoverMinVotes}&${yearParam}${genreParam}`,
      res,
      type,
      minVotes
    );
  });

  let localOgFontsPromise: Promise<Uint8Array[]> | null = null;
  const loadLocalOgFonts = (): Promise<Uint8Array[]> => {
    if (localOgFontsPromise) return localOgFontsPromise;
    localOgFontsPromise = fs
      .readFile(path.resolve(process.cwd(), "public/fonts/Poppins-Bold.ttf"))
      .then((bold) => [new Uint8Array(bold)])
      .catch((err) => {
        localOgFontsPromise = null;
        throw err;
      });
    return localOgFontsPromise;
  };

  app.get("/api/og/:type/:id", async (req, res) => {
    const rawType = String(req.params.type || "").toLowerCase();
    const id = String(req.params.id || "").trim();
    const fallbackUrl = "/og-image.png?v=5";

    if ((rawType !== "movie" && rawType !== "tv") || !/^\d+$/.test(id) || !TMDB_API_KEY) {
      return res.redirect(302, fallbackUrl);
    }

    try {
      const mediaType = rawType as "movie" | "tv";
      const details = await fetchOgMediaMetadata(mediaType, id, TMDB_API_KEY, true);
      const input = extractOgCardInput(details, mediaType);
      if (!input) {
        return res.redirect(302, fallbackUrl);
      }

      const [svg, fontBuffers] = await Promise.all([
        buildMovieOgSvg(input),
        loadLocalOgFonts(),
      ]);

      const resvg = await Resvg.async(svg, {
        fitTo: { mode: "width", value: 1200 },
        font: {
          fontBuffers,
          loadSystemFonts: false,
          defaultFontFamily: "Poppins",
        },
      });
      let pngBytes: Uint8Array;
      let rendered: ReturnType<typeof resvg.render> | null = null;
      try {
        rendered = resvg.render();
        pngBytes = rendered.asPng();
      } finally {
        try {
          (rendered as any)?.free?.();
        } catch {}
        try {
          (resvg as any)?.free?.();
        } catch {}
      }

      res.setHeader("Content-Type", "image/png");
      res.setHeader("Cache-Control", "public, max-age=86400");
      return res.send(Buffer.from(pngBytes));
    } catch (err) {
      console.error("[og-image] render failed:", err);
      return res.redirect(302, fallbackUrl);
    }
  });

  // Device Sync Routes (SQLite when SYNC_SQLITE_PATH is set, in-memory fallback for local dev)
  const syncSqlitePath = (process.env.SYNC_SQLITE_PATH || "").trim();
  const sqliteSyncDb = syncSqlitePath
    ? await createNodeSqliteD1(syncSqlitePath)
    : null;
  if (sqliteSyncDb) {
    console.log(`[sync] Using SQLite storage at ${syncSqlitePath}`);
    const closeDb = () => {
      try {
        sqliteSyncDb.close();
      } catch {}
    };
    process.once("SIGTERM", closeDb);
    process.once("SIGINT", closeDb);
  }
  const localSyncEnv: SyncEnv = sqliteSyncDb
    ? { ...process.env, DB: sqliteSyncDb }
    : { ...process.env, allowMemoryFallback: true };

  app.post("/api/sync/code", async (req, res) => {
    try {
      const headerGroupId = extractSyncGroupIdFromHeader(req.get("authorization"));
      const result = await handleCreateSyncCode(
        localSyncEnv,
        req.body,
        undefined,
        headerGroupId
      );
      res.setHeader("Cache-Control", "no-store");
      return res.status(result.status).json(result.body);
    } catch (err: any) {
      console.error("Failed to create sync code:", err);
      res.setHeader("Cache-Control", "no-store");
      return res
        .status(500)
        .json({ ok: false, error: "Failed to generate pairing code" });
    }
  });

  app.post("/api/sync/pair", async (req, res) => {
    try {
      const result = await handlePairSyncCode(localSyncEnv, req.body);
      res.setHeader("Cache-Control", "no-store");
      return res.status(result.status).json(result.body);
    } catch (err: any) {
      console.error("Failed to pair sync code:", err);
      res.setHeader("Cache-Control", "no-store");
      return res
        .status(500)
        .json({ ok: false, error: "Failed to pair device" });
    }
  });

  app.get("/api/sync/state", async (req, res) => {
    try {
      const groupId = extractSyncGroupIdFromHeader(
        req.get("authorization"),
        req.query.groupId
      );
      const since = req.query.since ? String(req.query.since) : undefined;
      const result = await handleGetSyncState(localSyncEnv, groupId, since);
      res.setHeader("Cache-Control", "no-store");
      return res.status(result.status).json(result.body);
    } catch (err: any) {
      console.error("Failed to load sync state:", err);
      res.setHeader("Cache-Control", "no-store");
      return res
        .status(500)
        .json({ ok: false, error: "Failed to load sync state" });
    }
  });

  app.post("/api/sync/state", async (req, res) => {
    try {
      const headerGroupId = extractSyncGroupIdFromHeader(req.get("authorization"));
      const result = await handleUpdateSyncState(
        localSyncEnv,
        req.body,
        headerGroupId
      );
      res.setHeader("Cache-Control", "no-store");
      return res.status(result.status).json(result.body);
    } catch (err: any) {
      console.error("Failed to update sync state:", err);
      res.setHeader("Cache-Control", "no-store");
      return res
        .status(500)
        .json({ ok: false, error: "Failed to update sync state" });
    }
  });

  app.get("/api/party/ice", async (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const keyId = String(process.env.CF_TURN_KEY_ID || "").trim();
    const apiToken = String(process.env.CF_TURN_API_TOKEN || "").trim();
    if (!keyId || !apiToken) {
      return res.json({ iceServers: [] });
    }
    try {
      const ttl = 7200;
      const upstream = await fetch(
        `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(
          keyId
        )}/credentials/generate-ice-servers`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${apiToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ ttl }),
          signal: AbortSignal.timeout(5000),
        }
      );
      if (!upstream.ok) {
        await upstream.body?.cancel().catch(() => {});
        return res.json({ iceServers: [] });
      }
      const data: any = await upstream.json().catch(() => null);
      const raw = Array.isArray(data?.iceServers)
        ? data.iceServers
        : data?.iceServers
        ? [data.iceServers]
        : [];
      const iceServers = raw
        .map((entry: any) => {
          const rawUrls = Array.isArray(entry?.urls)
            ? entry.urls
            : typeof entry?.urls === "string"
            ? [entry.urls]
            : [];
          const urls = rawUrls
            .filter((u: any) => typeof u === "string")
            .map((u: string) => u.trim())
            .filter((u: string) => /^turns?:/i.test(u));
          const username =
            typeof entry?.username === "string" ? entry.username.trim() : "";
          const credential =
            typeof entry?.credential === "string" ? entry.credential.trim() : "";
          return urls.length > 0 && username && credential
            ? { urls, username, credential }
            : null;
        })
        .filter(Boolean);
      return res.json({ iceServers, ttl });
    } catch {
      return res.json({ iceServers: [] });
    }
  });

  app.get("/api/danmu", async (req, res) => {
    const id = req.query.id ? String(req.query.id).trim() : undefined;
    const type: "movie" | "tv" = req.query.type === "tv" ? "tv" : "movie";
    let title = req.query.title ? String(req.query.title).trim() : undefined;
    let enTitle = req.query.enTitle
      ? String(req.query.enTitle).trim()
      : undefined;
    let year = req.query.year ? String(req.query.year).trim() : undefined;
    const parsedSeason = parseInt(String(req.query.season || ""), 10);
    const parsedEpisode = parseInt(String(req.query.episode || ""), 10);
    const season =
      Number.isFinite(parsedSeason) && parsedSeason > 0
        ? parsedSeason
        : undefined;
    const episode =
      Number.isFinite(parsedEpisode) && parsedEpisode > 0
        ? parsedEpisode
        : undefined;

    if (id && /^\d+$/.test(id) && TMDB_API_KEY) {
      try {
        const meta = await getTmdbCandidateMetadata(type, id, TMDB_API_KEY);
        const canonicalEn =
          meta.primaryEnTitle ||
          meta.candidateTitles.find(
            (t) => /[a-z]/i.test(t) && !/[\u4e00-\u9fff]/.test(t)
          );
        const canonicalTitle =
          meta.primaryZhTitle || meta.primaryTitles?.[0] || canonicalEn;
        if (canonicalTitle || canonicalEn) {
          title = canonicalTitle;
          enTitle = canonicalEn;
          const seasonYear =
            type === "tv" && season
              ? meta.seasons?.find((s) => s.seasonNumber === season)?.airYear
              : undefined;
          year =
            (seasonYear ? String(seasonYear) : undefined) ||
            meta.releaseYear ||
            year;
        }
      } catch {}
    }

    const danmuApiUrl = getDanmuApiUrl(process.env);
    if (!danmuApiUrl) {
      return res.json({ comments: [] });
    }

    try {
      const { data } = await fetchDanmuForMedia({
        type,
        title,
        enTitle,
        year,
        season,
        episode,
        danmuApiUrl,
      });
      return res.json(data);
    } catch (err) {
      console.error("Failed to fetch danmu:", err);
      return res.json({ comments: [] });
    }
  });

  app.get("/api/vod/resolve", async (req, res) => {
    const type = req.query.type === "tv" ? "tv" : "movie";
    const tmdbId = String(req.query.id || "").trim();
    if (!/^\d+$/.test(tmdbId)) {
      return res
        .status(400)
        .set("Cache-Control", "no-store")
        .json({ error: "Invalid TMDB id" });
    }
    const customKeyword = req.query.wd ? String(req.query.wd) : undefined;
    const seasonParam = req.query.season ? String(req.query.season) : "";
    const parsedSeason = seasonParam ? parseInt(seasonParam, 10) : NaN;
    const seasonNumber =
      Number.isFinite(parsedSeason) && parsedSeason > 0 ? parsedSeason : undefined;
    const rawMode = String(req.query.raw || "") === "1";
    const bypassCache = req.query._r !== undefined;
    const disabledStr = req.query.disabled ? String(req.query.disabled) : "";
    const disabledSiteIds = disabledStr
      ? disabledStr
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : [];

    try {
      const resolved = await resolveStreamsForMedia({
        tmdbId,
        type,
        customKeyword,
        disabledSiteIds,
        tmdbApiKey: TMDB_API_KEY,
        seasonNumber,
        rawMode,
        bypassCache,
      });
      const authorized = await authorizeVodResolveResponse(
        resolved,
        getVodProxySigningSecret(process.env)
      );
      res.json(authorized);
    } catch (err) {
      console.error("Failed to resolve VOD streams:", err);
      res.status(500).json({ error: "Failed to resolve VOD streams" });
    }
  });

  // HLS M3U8 & Media Segment CORS Proxy
  app.get("/api/vod/proxy", async (req, res) => {
    const proto = req.protocol || "http";
    const host = req.get("host") || `localhost:${PORT}`;
    const reqOrigin = `${proto}://${host}`;
    const targetUrl =
      typeof req.query.url === "string" ? req.query.url.trim() : "";
    const mode = "manifest";
    const signingSecret = getVodProxySigningSecret(process.env);

    if (signingSecret) {
      const fullReqUrl = new URL(req.originalUrl, reqOrigin);
      const signedOk = await verifyVodProxySignature(
        fullReqUrl,
        signingSecret,
        true
      );
      if (!signedOk) {
        return res.status(403).set("Cache-Control", "no-store").send("Forbidden");
      }
    }

    const proxyRes = await handleVodProxyRequest({
      targetUrl,
      reqOrigin,
      rangeHeader: req.get("range") || null,
      timeoutMs: 12000,
      mode,
      manifestOnlyEnforced: true,
      signingSecret,
    });

    res.status(proxyRes.status);
    proxyRes.headers.forEach((val, key) => {
      res.setHeader(key, val);
    });

    if (!proxyRes.body) {
      return res.end();
    }

    const nodeStream = Readable.fromWeb(proxyRes.body as any);
    req.on("close", () => {
      nodeStream.destroy();
    });
    nodeStream.on("error", () => {
      if (!res.headersSent) {
        res.status(502);
      }
      res.end();
    });
    nodeStream.pipe(res);
  });

  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath));
    app.get("*", (req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on http://localhost:${PORT}`);
    // Pre-warm default Home page rows so first page load is instantaneous
    setTimeout(() => {
      fetch(`http://localhost:${PORT}/api/tmdb/trending/movie`).catch(() => {});
      fetch(`http://localhost:${PORT}/api/tmdb/trending/tv`).catch(() => {});
      fetch(`http://localhost:${PORT}/api/tmdb/trending/tv?genre=hk`).catch(() => {});
    }, 100);
  });
}

startServer();
