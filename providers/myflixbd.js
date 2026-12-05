const TMDB_API_KEY = "11264c2b67421c4bcb7a3a0752f083dd";
const TMDB_BASE = "https://api.themoviedb.org/3";
const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const RESOLVE_CACHE_TTL_MS = 30 * 60 * 1000;
const resolveCache = new Map();

function decodeHtmlEntities(str = "") {
  return str
    .replace(/&#(\d+);/g, (_, dec) => String.fromCharCode(Number(dec)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#039;|&apos;/g, "'")
    .replace(/&nbsp;/g, " ")
    .trim();
}

function stripTags(str = "") {
  return decodeHtmlEntities(str.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim());
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 11000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const headers = {
      "User-Agent": BROWSER_UA,
      Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,application/json,*/*;q=0.8",
      "Accept-Language": "en-US,en;q=0.9",
      ...(options.headers || {}),
    };
    return await fetch(url, {
      ...options,
      headers,
      signal: controller.signal,
      redirect: "follow",
    });
  } finally {
    clearTimeout(timer);
  }
}

function normalizeUrl(rawUrl, baseUrl) {
  if (!rawUrl) return null;
  let cleaned = rawUrl.trim().replace(/\\u002F/g, "/").replace(/\\\//g, "/");
  if (cleaned.startsWith("//")) cleaned = "https:" + cleaned;
  try {
    return new URL(cleaned, baseUrl).href;
  } catch {
    return null;
  }
}

function extractStreamsFromText(text, baseUrl) {
  const streams = new Set();
  const patterns = [
    /https?:\/\/[^\s"'<>\\`]+\.(?:m3u8|mp4)(?:\?[^\s"'<>\\`]*)?/gi,
    /["']([^"']+\.(?:m3u8|mp4)(?:\?[^"']*)?)["']/gi,
    /(?:file|source|src)\s*[:=]\s*["']([^"']+)["']/gi,
  ];
  for (const regex of patterns) {
    let match;
    while ((match = regex.exec(text)) !== null) {
      const candidate = match[1] || match[0];
      if (!candidate) continue;
      if (!/\.(m3u8|mp4)(\?|$)/i.test(candidate) && !candidate.includes("m3u8")) continue;
      if (/\/wp-content\/uploads\//i.test(candidate)) continue;
      const abs = normalizeUrl(candidate, baseUrl);
      if (abs && /^https?:\/\//i.test(abs)) {
        streams.add(abs);
      }
    }
  }
  return [...streams];
}

function extractIframesFromHtml(html, baseUrl) {
  const embeds = new Set();
  const iframeRegex = /<iframe\b[^>]*?(?:src|data-src|data-lazy-src)\s*=\s*["']([^"']+)["'][^>]*>/gi;
  let match;
  while ((match = iframeRegex.exec(html)) !== null) {
    const abs = normalizeUrl(match[1], baseUrl);
    if (abs && /^https?:\/\//i.test(abs)) {
      embeds.add(abs);
    }
  }
  return [...embeds];
}

function extractDooPlayOptions(html) {
  const options = [];
  const seen = new Set();
  const tagRegex = /<[^>]*\bdata-post=["']([^"']+)["'][^>]*>/gi;
  let match;
  while ((match = tagRegex.exec(html)) !== null) {
    const tag = match[0];
    const post = match[1];
    const numeMatch = tag.match(/\bdata-nume=["']([^"']+)["']/i);
    const typeMatch = tag.match(/\bdata-type=["']([^"']+)["']/i);
    const nume = numeMatch ? numeMatch[1] : "1";
    const type = typeMatch ? typeMatch[1] : "movie";
    if (nume === "trailer") continue;
    const key = `${post}:${nume}:${type}`;
    if (!seen.has(key)) {
      seen.add(key);
      options.push({ post, nume, type });
    }
  }
  return options;
}

async function getTmdbMeta(tmdbId, mediaType) {
  const endpoint = mediaType === "tv" ? "tv" : "movie";
  const url = `${TMDB_BASE}/${endpoint}/${encodeURIComponent(tmdbId)}?api_key=${TMDB_API_KEY}`;
  const res = await fetchWithTimeout(url, { headers: { Accept: "application/json" } }, 8000);
  if (!res.ok) return null;
  const data = await res.json();
  const title = data.title || data.name || data.original_title || data.original_name || "";
  const dateStr = data.release_date || data.first_air_date || "";
  const year = dateStr ? dateStr.slice(0, 4) : "";
  return { title, year };
}

async function searchMyFlixBD(query, year) {
  const encodedQuery = encodeURIComponent(query);
  const wpApiUrl = `https://myflixbd.to/wp-json/wp/v2/posts?search=${encodedQuery}&_fields=id,title,link&per_page=15`;
  let results = [];

  try {
    const wpRes = await fetchWithTimeout(wpApiUrl, { headers: { Accept: "application/json" } });
    if (wpRes.ok && (wpRes.headers.get("content-type") || "").includes("application/json")) {
      const posts = await wpRes.json();
      if (Array.isArray(posts)) {
        results = posts.map((p) => ({
          title: stripTags(p?.title?.rendered || ""),
          pageUrl: p?.link || "",
        }));
      }
    }
  } catch {
    // Fallback to HTML search
  }

  if (results.length === 0) {
    try {
      const htmlRes = await fetchWithTimeout(`https://myflixbd.to/?s=${encodedQuery}`);
      if (htmlRes.ok) {
        const html = await htmlRes.text();
        const seen = new Set();
        const linkRegex = /<a\b[^>]*href=["'](https?:\/\/myflixbd\.to\/[^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
        let m;
        while ((m = linkRegex.exec(html)) !== null) {
          const pageUrl = m[1];
          const rawText = stripTags(m[2]);
          if (
            !rawText ||
            rawText.length < 2 ||
            /\/(category|tag|author|page|wp-content|wp-json)\//i.test(pageUrl) ||
            pageUrl === "https://myflixbd.to/" ||
            pageUrl.includes("?s=") ||
            seen.has(pageUrl)
          ) {
            continue;
          }
          seen.add(pageUrl);
          results.push({ title: rawText, pageUrl });
        }
      }
    } catch {}
  }

  if (year) {
    const y = Number(year);
    const yearMatches = results.filter((r) => {
      const m = (r.title + " " + r.pageUrl).match(/\b(19\d{2}|20\d{2})\b/);
      if (!m) return false;
      const ry = Number(m[1]);
      return !Number.isNaN(y) ? Math.abs(ry - y) <= 1 : r.title.includes(year);
    });
    if (yearMatches.length > 0) return yearMatches;
  }
  return results;
}

async function resolveMyFlixPage(pageUrl) {
  const cached = resolveCache.get(pageUrl);
  if (cached && Date.now() - cached.timestamp < RESOLVE_CACHE_TTL_MS) {
    return cached.data;
  }

  const pageRes = await fetchWithTimeout(pageUrl, {
    headers: { Referer: "https://myflixbd.to/" },
  });
  if (!pageRes.ok) return { directStreams: [], embedUrls: [], referer: "https://myflixbd.to/" };

  let html = await pageRes.text();
  const embedSet = new Set(extractIframesFromHtml(html, pageUrl));
  const directStreams = new Set(extractStreamsFromText(html, pageUrl));

  const dooOptions = extractDooPlayOptions(html);
  await Promise.all(
    dooOptions.map(async ({ post, nume, type }) => {
      try {
        const body = new URLSearchParams({ action: "doo_player_ajax", post, nume, type }).toString();
        const ajaxRes = await fetchWithTimeout("https://myflixbd.to/wp-admin/admin-ajax.php", {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
            Referer: pageUrl,
            Origin: "https://myflixbd.to",
            "X-Requested-With": "XMLHttpRequest",
          },
          body,
        });
        if (!ajaxRes.ok) return;
        const text = await ajaxRes.text();
        try {
          const json = JSON.parse(text);
          if (json?.embed_url) {
            const abs = normalizeUrl(json.embed_url, pageUrl);
            if (abs) embedSet.add(abs);
          }
        } catch {}
        for (const iframeUrl of extractIframesFromHtml(text, pageUrl)) {
          embedSet.add(iframeUrl);
        }
      } catch {}
    })
  );

  if (embedSet.size === 0 && directStreams.size === 0 && process.env.CONTEXT_DEV_API_KEY) {
    console.log("[MyFlixBD] Calling Context.dev for:", pageUrl);
    try {
      const ctxRes = await fetchWithTimeout(
        "https://api.context.dev/v1/web/scrape",
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${process.env.CONTEXT_DEV_API_KEY}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ url: pageUrl, formats: { html: true } }),
        },
        20000
      );
      if (ctxRes.ok) {
        const ctxJson = await ctxRes.json();
        const renderedHtml =
          (typeof ctxJson?.html?.data === "string" && ctxJson.html.data) ||
          (typeof ctxJson?.data?.html === "string" && ctxJson.data.html) ||
          (typeof ctxJson?.html === "string" && ctxJson.html) ||
          "";
        if (renderedHtml) {
          html = renderedHtml;
          for (const iframeUrl of extractIframesFromHtml(renderedHtml, pageUrl)) embedSet.add(iframeUrl);
          for (const streamUrl of extractStreamsFromText(renderedHtml, pageUrl)) directStreams.add(streamUrl);
        }
      }
    } catch {}
  }

  // Prioritize watchcdn embeds
  const embedUrls = [...embedSet].sort((a, b) => {
    const aWatch = /watchcdn/i.test(a) ? 0 : 1;
    const bWatch = /watchcdn/i.test(b) ? 0 : 1;
    return aWatch - bWatch;
  });

  let referer = "https://myflixbd.to/";
  for (const embedUrl of embedUrls) {
    if (/abysscdn\.com|abyss\.to/i.test(embedUrl)) continue;
    try {
      const embedRes = await fetchWithTimeout(embedUrl, {
        headers: { Referer: "https://myflixbd.to/" },
      });
      if (!embedRes.ok) continue;
      const embedHtml = await embedRes.text();
      const found = extractStreamsFromText(embedHtml, embedUrl);
      if (found.length > 0) {
        referer = new URL(embedUrl).origin + "/";
        for (const s of found) directStreams.add(s);
      }
    } catch {}
  }

  const data = {
    directStreams: [...directStreams],
    embedUrls,
    referer,
  };
  if (data.directStreams.length > 0 || data.embedUrls.length > 0) {
    resolveCache.set(pageUrl, { timestamp: Date.now(), data });
  }
  return data;
}

async function getStreams(tmdbId, mediaType = "movie") {
  const meta = await getTmdbMeta(tmdbId, mediaType);
  console.log("[MyFlixBD] TMDB meta:", tmdbId, meta);
  if (!meta || !meta.title) return [];

  const posts = await searchMyFlixBD(meta.title, meta.year);
  console.log("[MyFlixBD] Search matches:", posts.length, posts[0]?.pageUrl || "none");
  if (posts.length === 0) return [];

  const target = posts[0];
  const resolved = await resolveMyFlixPage(target.pageUrl);
  console.log("[MyFlixBD] Resolved:", {
    embeds: resolved.embedUrls,
    directStreams: resolved.directStreams,
    referer: resolved.referer,
  });
  const qualityMatch = target.title.match(/\b(1080p|720p|4K|2160p|WEB-DL)\b/i);
  const quality = qualityMatch ? qualityMatch[1] : "1080p";

  const streams = [];
  for (const streamUrl of resolved.directStreams) {
    streams.push({
      name: "MyFlixBD (WatchCDN)",
      server: "MyFlixBD",
      quality,
      title: target.title,
      url: streamUrl,
      headers: { Referer: resolved.referer },
    });
  }

  if (streams.length === 0) {
    const watchcdnEmbed = resolved.embedUrls.find((u) => !/abysscdn\.com|abyss\.to/i.test(u));
    if (watchcdnEmbed) {
      streams.push({
        name: "MyFlixBD Embed",
        server: "MyFlixBD",
        quality,
        title: target.title,
        url: watchcdnEmbed,
        isEmbed: true,
        headers: { Referer: "https://myflixbd.to/" },
      });
    } else if (resolved.embedUrls.length > 0) {
      streams.push({
        name: "MyFlixBD (External)",
        server: "MyFlixBD",
        quality,
        title: target.title,
        url: target.pageUrl,
        externalPageUrl: target.pageUrl,
        headers: {},
      });
    }
  }

  return streams;
}

module.exports = { getStreams };
