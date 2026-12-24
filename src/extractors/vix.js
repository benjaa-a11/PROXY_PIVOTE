import { fetchUpstream, base64UrlToUtf8, pickFirst } from "../utils/http.js";

const NXS_BASE = "https://nxs.mp.lura.live/v1/play/";
const VIX_REFERER = "https://vix.com/";

export class VixError extends Error {
  constructor(message, status = 502, details) {
    super(message);
    this.name = "VixError";
    this.status = status;
    this.details = details;
  }
}

export function extractVideoId(input) {
  if (!input) return null;
  const s = String(input).trim();
  if (/^\d{4,}$/.test(s)) return s;
  const m1 = s.match(/video-(\d{4,})/i);
  if (m1) return m1[1];
  const m2 = s.match(/\/videos?\/(\d{4,})/i);
  if (m2) return m2[1];
  const m3 = s.match(/(\d{5,})/);
  if (m3) return m3[1];
  return null;
}

export function normalizeVixPageUrl(input) {
  const id = extractVideoId(input);
  if (!id) return null;
  return `https://www.vix.com/es-es/video/video-${id}`;
}

function parseVideoTokenFromHtml(html) {
  const patterns = [
    /"videoToken"\s*:\s*"([^"]+)"/,
    /\\"videoToken\\"\s*:\s*\\"([^\\"]+)\\"/,
    /videoToken&quot;:&quot;([^&]+)&quot;/,
  ];
  for (const re of patterns) {
    const m = html.match(re);
    if (m && m[1]) return m[1];
  }
  return null;
}

function parseVideoIdFromHtml(html) {
  const patterns = [
    /"videoId"\s*:\s*"(\d+)"/,
    /\\"videoId\\"\s*:\s*\\"(\d+)\\"/,
    /"mcpId"\s*:\s*"(\d+)"/,
  ];
  for (const re of patterns) {
    const m = html.match(re);
    if (m && m[1]) return m[1];
  }
  return null;
}

function parseTitleFromHtml(html) {
  const m = html.match(/<meta\s+property="og:title"\s+content="([^"]+)"/i) ||
            html.match(/<title>([^<]+)<\/title>/i);
  if (!m) return null;
  return m[1]
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .trim();
}

function parseThumbnailFromHtml(html) {
  const m = html.match(/<meta\s+property="og:image"\s+content="([^"]+)"/i);
  return m ? m[1] : null;
}

function parseDescriptionFromHtml(html) {
  const m = html.match(/<meta\s+property="og:description"\s+content="([^"]+)"/i) ||
            html.match(/<meta\s+name="description"\s+content="([^"]+)"/i);
  if (!m) return null;
  return m[1].replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'").trim();
}

export function decodeJwtPayload(token) {
  try {
    const parts = token.split(".");
    if (parts.length < 2) return null;
    return JSON.parse(base64UrlToUtf8(parts[1]));
  } catch {
    return null;
  }
}

function buildPageCandidates(videoId) {
  // Direct Vix URLs first. On Cloudflare Workers this may return 530 (CF-to-CF/origin issue).
  return [
    `https://www.vix.com/es-es/video/video-${videoId}`,
    `https://vix.com/es-es/video/video-${videoId}`,
  ];
}

function buildMirrorCandidates(videoId) {
  // Mirrors/proxies for environments where vix.com blocks Cloudflare Workers (530).
  // Ordered by reliability for server-side fetches.
  const target = `https://www.vix.com/es-es/video/video-${videoId}`;
  const enc = encodeURIComponent(target);
  return [
    // r.jina.ai returns full page HTML (use http scheme in the path for best compatibility)
    `https://r.jina.ai/http://www.vix.com/es-es/video/video-${videoId}`,
    `https://r.jina.ai/http://vix.com/es-es/video/video-${videoId}`,
    // Google web cache (may be stale but contains token payload structure when fresh)
    `https://webcache.googleusercontent.com/search?q=cache:${enc}`,
    // translate mirror (can work, but may rate-limit; keep as later fallback)
    `https://translate.google.com/translate?sl=es&tl=en&hl=en&u=${enc}&client=webapp`,
  ];
}

async function fetchHtmlCandidate(pageUrl, env) {
  const headers = {
    accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "accept-language": "es-ES,es;q=0.9,en;q=0.8",
    "cache-control": "no-cache",
    pragma: "no-cache",
  };
  // r.jina.ai: ask for raw HTML so we can parse embedded JSON/token
  if (pageUrl.includes("r.jina.ai/")) {
    headers["x-return-format"] = "html";
  }
  return fetchUpstream(pageUrl, { headers }, env, 8000);
}

function htmlHasVideoPayload(html, videoId) {
  if (!html) return false;
  return html.includes("videoToken") || (html.includes(`video-${videoId}`) && html.includes("mcpId"));
}

export async function fetchVixPage(videoId, env) {
  const attempts = [];
  const direct = buildPageCandidates(videoId);
  const mirrors = buildMirrorCandidates(videoId);

  // Try direct first; if we hit Cloudflare 530, skip remaining direct URLs.
  let saw530 = false;
  for (const pageUrl of direct) {
    if (saw530) {
      attempts.push({ url: pageUrl, skipped: "previous-530" });
      continue;
    }
    try {
      const res = await fetchHtmlCandidate(pageUrl, env);
      if (!res.ok) {
        attempts.push({ url: pageUrl, status: res.status });
        if (res.status === 530) saw530 = true;
        continue;
      }
      const html = await res.text();
      if (htmlHasVideoPayload(html, videoId)) return { html, pageUrl, attempts, source: "direct" };
      attempts.push({ url: pageUrl, status: res.status, reason: "missing-token-marker" });
    } catch (err) {
      attempts.push({ url: pageUrl, error: err?.message || String(err) });
    }
  }

  // Race all mirrors in parallel (much faster than sequential).
  try {
    return await Promise.any(
      mirrors.map(async (pageUrl) => {
        const res = await fetchHtmlCandidate(pageUrl, env);
        if (!res.ok) {
          const e = new Error(`HTTP ${res.status}`);
          e.attempt = { url: pageUrl, status: res.status, source: "mirror" };
          throw e;
        }
        const html = await res.text();
        if (!htmlHasVideoPayload(html, videoId)) {
          const e = new Error("missing-token-marker");
          e.attempt = { url: pageUrl, reason: "missing-token-marker", source: "mirror" };
          throw e;
        }
        return { html, pageUrl, attempts, source: "mirror" };
      })
    );
  } catch (aggErr) {
    if (aggErr?.errors) {
      for (const e of aggErr.errors) {
        attempts.push(e?.attempt || { error: e?.message, source: "mirror" });
      }
    }
  }

  throw new VixError(`Could not fetch Vix page (tried ${direct.length + mirrors.length} sources)`, 502, {
    videoId,
    attempts,
  });
}

function normalizeMediaItem(item) {
  if (!item || typeof item !== "object") return null;
  const url = item.url || item.src || item.uri;
  if (!url) return null;
  const type = (item.type || item.mimeType || "").toLowerCase();
  return {
    url,
    type,
    protocol: type.includes("mpegurl") || url.includes(".m3u8") ? "hls" : type.includes("dash") || url.includes(".mpd") ? "dash" : "unknown",
    bitrate: item.bitrate || item.maxBitrate || null,
    drm: item.drm || null,
  };
}

function extractNxsStreamFromHtml(html) {
  // Fallback: some page variants expose the master URL directly in embedded JSON.
  const patterns = [
    /https?:\/\/[^"'\\\s]+master\.m3u8\?[^"'\\\s]+/,
    /https?:\/\/[^"'\\\s]+\/vod\/p\/master\.m3u8\?[^"'\\\s]+/,
  ];
  for (const re of patterns) {
    const m = html.match(re);
    if (m && m[0]) return m[0].replace(/\\u0026/g, "&").replace(/\\\//g, "/");
  }
  return null;
}

function parseStreamInfoFromHtml(html) {
  return {
    title: parseTitleFromHtml(html),
    thumbnail: parseThumbnailFromHtml(html),
    description: parseDescriptionFromHtml(html),
  };
}

async function resolveViaNxs(videoId, token, env) {
  const body = new URLSearchParams({ token });
  const res = await fetchUpstream(`${NXS_BASE}${encodeURIComponent(videoId)}`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      accept: "application/json, text/plain, */*",
      origin: "https://vix.com",
      referer: "https://vix.com/",
    },
    body: body.toString(),
  }, env);

  const rawText = await res.text();
  let data;
  try { data = JSON.parse(rawText); } catch { return null; }
  if (!res.ok || !data) return null;

  const mediaRaw = Array.isArray(data?.content?.media) ? data.content.media : [];
  const media = mediaRaw.map(normalizeMediaItem).filter(Boolean);
  const hls = media.find((m) => m.protocol === "hls") || media.find((m) => m.url.includes(".m3u8"));
  const dash = media.find((m) => m.protocol === "dash") || media.find((m) => m.url.includes(".mpd"));
  if (!hls && !dash) return null;

  return { data, media, hls, dash };
}

export async function resolveStream(videoId, env) {
  // Single page fetch (tries direct vix.com, then mirror fallback for CF 530).
  const { html, pageUrl } = await fetchVixPage(videoId, env);
  const token = parseVideoTokenFromHtml(html);
  const parsedId = parseVideoIdFromHtml(html) || videoId;
  const info = parseStreamInfoFromHtml(html);
  const tokenPayload = token ? decodeJwtPayload(token) : null;

  // Primary: token -> NXS (best quality/metadata, returns HLS+MPD)
  if (token) {
    const nxs = await resolveViaNxs(String(parsedId), token, env).catch(() => null);
    if (nxs) {
      return {
        ok: true,
        provider: "vix",
        videoId: String(parsedId),
        pageUrl,
        title: pickFirst(nxs.data?.content?.title, info.title),
        description: pickFirst(nxs.data?.content?.description, info.description),
        thumbnail: info.thumbnail,
        language: nxs.data?.content?.language || null,
        token: { exp: tokenPayload?.exp || null, iat: tokenPayload?.iat || null },
        stream: { hls: nxs.hls?.url || null, dash: nxs.dash?.url || null, all: nxs.media },
        raw: { name: nxs.data?.name || null, type: nxs.data?.content?.type || null },
      };
    }
  }

  // Fallback: master.m3u8 URL embedded in HTML
  const hls = extractNxsStreamFromHtml(html);
  if (hls) {
    return {
      ok: true,
      provider: "vix",
      videoId: String(parsedId),
      pageUrl,
      title: info.title,
      description: info.description,
      thumbnail: info.thumbnail,
      language: null,
      token: { exp: tokenPayload?.exp || null, iat: tokenPayload?.iat || null },
      stream: { hls, dash: null, all: [{ url: hls, type: "application/x-mpegURL", protocol: "hls", bitrate: null, drm: null }] },
      raw: { name: null, type: "fallback-html" },
      note: "Resolved via HTML fallback",
    };
  }

  if (!token) {
    throw new VixError("Could not extract videoToken from Vix page", 502, { pageUrl, videoId: String(parsedId) });
  }
  throw new VixError("Could not resolve Vix stream (NXS failed and no embedded m3u8 found)", 502, { videoId: String(parsedId), pageUrl });
}
