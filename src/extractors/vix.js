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
  // Multiple URL shapes + hosts to avoid 530/WAF/origin quirks on Cloudflare Workers.
  return [
    `https://www.vix.com/es-es/video/video-${videoId}`,
    `https://vix.com/es-es/video/video-${videoId}`,
    `https://www.vix.com/es/video/video-${videoId}`,
    `https://vix.com/video/video-${videoId}`,
    `https://www.vix.com/amp/video/video-${videoId}`,
  ];
}

async function fetchHtmlCandidate(pageUrl, env) {
  const res = await fetchUpstream(pageUrl, {
    headers: {
      accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      "accept-language": "es-ES,es;q=0.9,en;q=0.8",
      "cache-control": "no-cache",
      pragma: "no-cache",
    },
  }, env);
  return res;
}

export async function fetchVixPage(videoId, env) {
  const attempts = [];
  for (const pageUrl of buildPageCandidates(videoId)) {
    try {
      const res = await fetchHtmlCandidate(pageUrl, env);
      if (!res.ok) {
        attempts.push({ url: pageUrl, status: res.status });
        continue;
      }
      const html = await res.text();
      // Quick sanity check: page should contain the video id/token marker
      if (html && (html.includes("videoToken") || html.includes(`video-${videoId}`) || html.includes('"mcpId"'))) {
        return { html, pageUrl, attempts };
      }
      attempts.push({ url: pageUrl, status: res.status, reason: "missing-token-marker" });
    } catch (err) {
      attempts.push({ url: pageUrl, error: err?.message || String(err) });
    }
  }

  const last = attempts[attempts.length - 1] || {};
  const status = last.status && last.status >= 400 ? last.status : 502;
  throw new VixError(`Could not fetch Vix page (tried ${attempts.length} URLs)`, status === 404 ? 404 : 502, {
    videoId,
    attempts,
  });
}

export async function getVideoToken(videoId, env) {
  const { html, pageUrl } = await fetchVixPage(videoId, env);
  const token = parseVideoTokenFromHtml(html);
  const parsedId = parseVideoIdFromHtml(html) || videoId;
  const title = parseTitleFromHtml(html);
  const thumbnail = parseThumbnailFromHtml(html);
  const description = parseDescriptionFromHtml(html);

  if (!token) {
    throw new VixError("Could not extract videoToken from Vix page", 502, { pageUrl, videoId });
  }

  const payload = decodeJwtPayload(token);
  return {
    videoId: String(parsedId),
    token,
    tokenPayload: payload,
    pageUrl,
    title,
    thumbnail,
    description,
  };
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

export async function resolveStream(videoId, env) {
  // Primary path: scrape token -> NXS (most reliable, gives both HLS and DASH)
  try {
    const meta = await getVideoToken(videoId, env);
    const body = new URLSearchParams({ token: meta.token });
    const res = await fetchUpstream(`${NXS_BASE}${encodeURIComponent(meta.videoId)}`, {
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
    try { data = JSON.parse(rawText); } catch {
      throw new VixError("NXS returned non-JSON response", 502, { status: res.status, body: rawText.slice(0, 500) });
    }
    if (!res.ok) {
      throw new VixError(`NXS request failed (${res.status})`, 502, { status: res.status, body: data });
    }

    const mediaRaw = Array.isArray(data?.content?.media) ? data.content.media : [];
    const media = mediaRaw.map(normalizeMediaItem).filter(Boolean);
    const hls = media.find((m) => m.protocol === "hls") || media.find((m) => m.url.includes(".m3u8"));
    const dash = media.find((m) => m.protocol === "dash") || media.find((m) => m.url.includes(".mpd"));
    if (!hls && !dash) throw new VixError("No playable stream found in NXS response", 502, { videoId: meta.videoId });

    return {
      ok: true,
      provider: "vix",
      videoId: meta.videoId,
      pageUrl: meta.pageUrl,
      title: pickFirst(data?.content?.title, meta.title),
      description: pickFirst(data?.content?.description, meta.description),
      thumbnail: meta.thumbnail,
      language: data?.content?.language || null,
      token: { exp: meta.tokenPayload?.exp || null, iat: meta.tokenPayload?.iat || null },
      stream: { hls: hls?.url || null, dash: dash?.url || null, all: media },
      raw: { name: data?.name || null, type: data?.content?.type || null },
    };
  } catch (err) {
    // Fallback path: scan page HTML for an embedded master.m3u8 URL.
    // This keeps the service working even if token extraction format changes.
    const { html, pageUrl, attempts } = await fetchVixPage(videoId, env).catch((e) => {
      // If we already failed fetching page above, surface original error with context
      if (err instanceof VixError) throw new VixError(err.message, err.status, { ...err.details, fallbackPageError: e?.details || e?.message });
      throw e;
    });
    const hls = extractNxsStreamFromHtml(html);
    if (!hls) {
      if (err instanceof VixError) throw err;
      throw new VixError("Could not resolve Vix stream", 502, { videoId, pageUrl, attempts });
    }
    const info = parseStreamInfoFromHtml(html);
    return {
      ok: true,
      provider: "vix",
      videoId: String(videoId),
      pageUrl,
      title: info.title,
      description: info.description,
      thumbnail: info.thumbnail,
      language: null,
      token: { exp: null, iat: null },
      stream: { hls, dash: null, all: [{ url: hls, type: "application/x-mpegURL", protocol: "hls", bitrate: null, drm: null }] },
      raw: { name: null, type: "fallback-html" },
      note: "Resolved via HTML fallback",
    };
  }
}
