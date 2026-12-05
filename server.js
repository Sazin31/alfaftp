const express = require("express");
const cors = require("cors");
const path = require("path");
const { Readable } = require("stream");

const vidrock = require("./providers/vidrock");
const vegamovies = require("./providers/vegamovies");
const castle = require("./providers/castle");
const myflixbd = require("./providers/myflixbd");

const PROVIDERS = {
  vidrock,
  vegamovies,
  castle,
  myflixbd,
};

const TMDB_API_KEY = "11264c2b67421c4bcb7a3a0752f083dd";
const TMDB_BASE = "https://api.themoviedb.org/3";
const TMDB_IMG_BASE = "https://image.tmdb.org/t/p/w500";
const PORT = process.env.PORT || 7860;
const STREAM_TIMEOUT_MS = 11000;

const app = express();
app.use(cors());
app.use(express.static(__dirname));

app.get("/health", (_req, res) => {
  res.json({ ok: true, status: "healthy" });
});

app.get("/api/providers/search", async (req, res) => {
  const q = String(req.query.q || "").trim();
  const typeParam = String(req.query.type || "all").toLowerCase();

  if (!q) {
    return res.status(400).json({ error: "Missing query parameter 'q'" });
  }

  let endpoint = "/search/multi";
  if (typeParam === "movie") endpoint = "/search/movie";
  else if (typeParam === "series" || typeParam === "tv") endpoint = "/search/tv";

  try {
    const url = `${TMDB_BASE}${endpoint}?api_key=${TMDB_API_KEY}&query=${encodeURIComponent(q)}&include_adult=false&page=1`;
    const resp = await fetch(url);
    if (!resp.ok) {
      return res.status(resp.status).json({ error: `TMDB error: ${resp.status}` });
    }
    const data = await resp.json();
    const rawResults = Array.isArray(data.results) ? data.results : [];

    const normalized = rawResults
      .filter((item) => {
        if (endpoint === "/search/multi") {
          return item.media_type === "movie" || item.media_type === "tv";
        }
        return true;
      })
      .slice(0, 10)
      .map((item) => {
        const mediaType =
          item.media_type === "tv" || endpoint === "/search/tv" ? "tv" : "movie";
        const title = item.title || item.name || item.original_title || item.original_name || "Untitled";
        const dateStr = item.release_date || item.first_air_date || "";
        const year = dateStr ? dateStr.slice(0, 4) : "";
        return {
          tmdbId: item.id,
          title,
          year,
          mediaType,
          rating: typeof item.vote_average === "number" ? Number(item.vote_average.toFixed(1)) : null,
          overview: item.overview || "",
          poster: item.poster_path ? `${TMDB_IMG_BASE}${item.poster_path}` : "",
        };
      });

    res.json({ results: normalized });
  } catch (err) {
    res.status(500).json({ error: err.message || "TMDB search failed" });
  }
});

app.get("/api/providers/streams", async (req, res) => {
  const tmdbId = String(req.query.tmdbId || "").trim();
  const rawType = String(req.query.type || "movie").toLowerCase();
  const mediaType = rawType === "series" || rawType === "tv" ? "tv" : "movie";
  const season = req.query.season ? Number(req.query.season) : undefined;
  const episode = req.query.episode ? Number(req.query.episode) : undefined;
  const source = String(req.query.source || "").toLowerCase();

  if (!tmdbId) {
    return res.status(400).json({ error: "Missing 'tmdbId'" });
  }
  const providerMod = PROVIDERS[source];
  if (!providerMod || typeof providerMod.getStreams !== "function") {
    return res.status(400).json({ error: `Invalid source '${source}'. Expected hdhub4u, moviesdrive, or anizen.` });
  }

  try {
    const isVercel = Boolean(process.env.VERCEL);
    const effectiveTimeoutMs = source === "myflixbd" ? 25000 : isVercel ? 8000 : STREAM_TIMEOUT_MS;
    const timeoutPromise = new Promise((_, reject) =>
      setTimeout(() => reject(new Error(`Provider '${source}' timed out after ${effectiveTimeoutMs / 1000}s`)), effectiveTimeoutMs)
    );

    const rawStreams = await Promise.race([
      providerMod.getStreams(tmdbId, mediaType, season, episode),
      timeoutPromise,
    ]);

    const streams = (Array.isArray(rawStreams) ? rawStreams : [])
      .filter((s) => s && s.url)
      .map((s) => ({
        provider: source,
        server: s.name || s.server || source,
        quality: s.quality || "Unknown",
        size: s.size || "",
        filename: s.title || s.filename || "",
        url: s.url,
        headers: s.headers || {},
        ...(s.externalPageUrl ? { externalPageUrl: s.externalPageUrl } : {}),
        ...(s.isEmbed ? { isEmbed: true } : {}),
      }))
      .filter((s) => source === "myflixbd" || /\b(720p?|1080p?)\b/i.test(`${s.quality} ${s.server} ${s.filename} ${s.url}`));

    res.json({ streams });
  } catch (err) {
    res.status(504).json({ error: err.message || "Failed to fetch streams", streams: [] });
  }
});

app.get("/proxy-stream", async (req, res) => {
  const targetUrl = String(req.query.url || "").trim();
  const referer = String(req.query.referer || "").trim();

  if (!targetUrl) {
    return res.status(400).send("Missing 'url' parameter");
  }

  try {
    const headers = {
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
    };
    if (referer) {
      headers["Referer"] = referer;
      try {
        headers["Origin"] = new URL(referer).origin;
      } catch {}
    }
    if (req.headers.range) {
      headers["Range"] = req.headers.range;
    }

    const upstream = await fetch(targetUrl, { headers, redirect: "follow" });

    const contentType = upstream.headers.get("content-type") || "";
    const isM3u8 =
      contentType.toLowerCase().includes("mpegurl") ||
      targetUrl.split("?")[0].toLowerCase().endsWith(".m3u8");

    res.setHeader("Access-Control-Allow-Origin", "*");

    if (isM3u8) {
      const playlistText = await upstream.text();
      const baseUrl = upstream.url || targetUrl;
      const rewriteUri = (rawUri) => {
        try {
          const abs = new URL(rawUri, baseUrl).href;
          return `/proxy-stream?url=${encodeURIComponent(abs)}&referer=${encodeURIComponent(referer)}`;
        } catch {
          return rawUri;
        }
      };
      const rewritten = playlistText
        .split(/\r?\n/)
        .map((line) => {
          const trimmed = line.trim();
          if (!trimmed) return line;
          if (trimmed.startsWith("#")) {
            return line.replace(/URI="([^"]+)"/gi, (_, uri) => `URI="${rewriteUri(uri)}"`);
          }
          return rewriteUri(trimmed);
        })
        .join("\n");
      res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
      return res.status(200).send(rewritten);
    }

    res.status(upstream.status);
    for (const h of ["content-type", "content-length", "content-range", "accept-ranges"]) {
      const val = upstream.headers.get(h);
      if (val) res.setHeader(h, val);
    }

    if (!upstream.body) {
      return res.end();
    }
    Readable.fromWeb(upstream.body).pipe(res);
  } catch (err) {
    res.status(502).send(`Proxy error: ${err.message}`);
  }
});

if (require.main === module) {
  app.listen(PORT, "0.0.0.0", () => {
    console.log(`BDIX Media Finder backend listening on http://0.0.0.0:${PORT}`);
  });
}

module.exports = app;
