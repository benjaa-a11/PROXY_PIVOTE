import { resolveStream, extractVideoId, VixError } from "./extractors/vix.js";
import { rewriteManifest, isM3u8ContentType } from "./utils/m3u8.js";
import { rewriteMpd, isMpdContentType } from "./utils/mpd.js";
import {
  json,
  withCors,
  corsHeaders,
  fetchUpstream,
  assertProxyKey,
  safeDecode,
} from "./utils/http.js";
import { cacheGet, cachePut, ttlFor } from "./utils/cache.js";

const ALLOWED_UPSTREAM_HOSTS = [
  "vix.com",
  "www.vix.com",
  "mp.lura.live",
  "lura.live",
  "dcs-vod.mp.lura.live",
  "dcs4-vod.mp.lura.live",
  "dcs4-vod-ue4.mp.lura.live",
  "dcs-vod-ue4.mp.lura.live",
  "vod-playout-01.vix.com",
  "vod-playout-02.vix.com",
  "pubads.g.doubleclick.net",
];

function isAllowedUpstream(urlStr) {
  try {
    const u = new URL(urlStr);
    if (u.protocol !== "https:" && u.protocol !== "http:") return false;
    const host = u.hostname.toLowerCase();
    // Allow known Vix/Lura CDN hosts (including dynamic dcs*-vod-* subdomains).
    if (host === "vix.com" || host.endsWith(".vix.com")) return true;
    if (host === "lura.live" || host.endsWith(".lura.live")) return true;
    if (host.endsWith(".mp.lura.live")) return true;
    return ALLOWED_UPSTREAM_HOSTS.some((allowed) => host === allowed || host.endsWith("." + allowed));
  } catch {
    return false;
  }
}

function getProxyOrigin(request, url) {
  // Respect X-Forwarded-Proto/Host when behind Cloudflare/custom domain
  const proto = request.headers.get("x-forwarded-proto") || url.protocol.replace(":", "");
  const host = request.headers.get("x-forwarded-host") || request.headers.get("host") || url.host;
  return `${proto}://${host}`;
}

function notFound(request, env) {
  return withCors(json({ ok: false, error: "Not found" }, 404), request, env);
}

function badRequest(request, env, message) {
  return withCors(json({ ok: false, error: message }, 400), request, env);
}

async function handleOptions(request, env) {
  return new Response(null, { status: 204, headers: corsHeaders(request, env) });
}

async function handleHealth(request, env) {
  return withCors(json({
    ok: true,
    service: "pivote-vix-proxy",
    version: "1.2.0",
    time: new Date().toISOString(),
    endpoints: {
      extract: "/extract?url=https://vix.com/es-es/video/video-4732133",
      hls: "/proxy/video-4732133.m3u8",
      mpd: "/proxy/video-4732133.mpd",
      streamByUrl: "/proxy/stream?url=https://vix.com/es-es/video/video-4732133&format=m3u8|mpd|json",
      info: "/proxy/video-4732133.json",
      health: "/health",
    },
    usage: "Use /proxy/video-{id}.m3u8 (HLS) or /proxy/video-{id}.mpd (DASH) on your domain.",
  }), request, env);
}

async function handleExtract(request, env, url) {
  const input = url.searchParams.get("url") || url.searchParams.get("id") || url.searchParams.get("v");
  if (!input) return badRequest(request, env, "Missing 'url' (or 'id') query parameter");

  const videoId = extractVideoId(input);
  if (!videoId) return badRequest(request, env, "Could not extract a valid Vix video ID from input");

  const fresh = url.searchParams.get("fresh") === "1";
  const data = await getResolved(videoId, env, fresh);
  const origin = getProxyOrigin(request, url);
  const payload = {
    ...data,
    proxy: {
      hls: data.stream?.hls ? `${origin}/proxy/video-${data.videoId}.m3u8` : null,
      dash: data.stream?.dash ? `${origin}/proxy/video-${data.videoId}.mpd` : null,
      info: `${origin}/proxy/video-${data.videoId}.json`,
    },
  };
  return withCors(json(payload, 200), request, env);
}

async function getResolved(videoId, env, forceFresh = false) {
  const cacheId = `resolve:${videoId}`;
  let resolved = !forceFresh ? await cacheGet("meta", cacheId) : null;
  if (!resolved || typeof resolved !== "object" || (!resolved?.stream?.hls && !resolved?.stream?.dash)) {
    resolved = await resolveStream(videoId, env);
    await cachePut("meta", cacheId, resolved, ttlFor("meta", env));
  }
  return resolved;
}

async function handleProxyVideoM3u8(request, env, url, videoId) {
  const fresh = url.searchParams.get("fresh") === "1";
  const resolved = await getResolved(videoId, env, fresh);
  const upstreamUrl = resolved?.stream?.hls;
  if (!upstreamUrl) return withCors(json({ ok: false, error: "No HLS stream available for this video", videoId }, 404), request, env);

  const res = await proxyM3u8(request, env, upstreamUrl);
  if ((res.status === 403 || res.status === 401) && !fresh) {
    const retryResolved = await getResolved(videoId, env, true);
    const retryUrl = retryResolved?.stream?.hls;
    if (retryUrl && retryUrl !== upstreamUrl) return proxyM3u8(request, env, retryUrl);
  }
  return res;
}

async function handleProxyVideoMpd(request, env, url, videoId) {
  const fresh = url.searchParams.get("fresh") === "1";
  const resolved = await getResolved(videoId, env, fresh);
  const upstreamUrl = resolved?.stream?.dash;
  if (!upstreamUrl) return withCors(json({ ok: false, error: "No DASH/MPD stream available for this video", videoId }, 404), request, env);

  const res = await proxyMpd(request, env, upstreamUrl);
  if ((res.status === 403 || res.status === 401) && !fresh) {
    const retryResolved = await getResolved(videoId, env, true);
    const retryUrl = retryResolved?.stream?.dash;
    if (retryUrl && retryUrl !== upstreamUrl) return proxyMpd(request, env, retryUrl);
  }
  return res;
}

async function handleProxyVideoJson(request, env, url, videoId) {
  const fresh = url.searchParams.get("fresh") === "1";
  const data = await getResolved(videoId, env, fresh);
  const origin = getProxyOrigin(request, url);
  const payload = {
    ...data,
    proxy: {
      hls: data.stream?.hls ? `${origin}/proxy/video-${data.videoId}.m3u8` : null,
      dash: data.stream?.dash ? `${origin}/proxy/video-${data.videoId}.mpd` : null,
      info: `${origin}/proxy/video-${data.videoId}.json`,
    },
  };
  return withCors(json(payload, 200), request, env);
}

async function proxyM3u8(request, env, upstreamUrl) {
  if (!isAllowedUpstream(upstreamUrl)) {
    return withCors(json({ ok: false, error: "Upstream host not allowed", host: (() => { try { return new URL(upstreamUrl).hostname; } catch { return null; } })() }, 403), request, env);
  }

  const upstream = await fetchUpstream(upstreamUrl, {
    headers: {
      accept: "application/vnd.apple.mpegurl, application/x-mpegurl, text/plain, */*",
      referer: "https://vix.com/",
      origin: "https://vix.com",
    },
  }, env);

  if (!upstream.ok) {
    const body = await upstream.text().catch(() => "");
    const proxyStatus = upstream.status === 401 || upstream.status === 403 ? upstream.status : 502;
    return withCors(json({ ok: false, error: "Failed to fetch upstream manifest", status: upstream.status, detail: body.slice(0, 300) }, proxyStatus), request, env);
  }

  const original = await upstream.text();
  if (!original.trimStart().startsWith("#EXTM3U")) {
    return withCors(new Response(original, { status: 200, headers: { "content-type": upstream.headers.get("content-type") || "text/plain; charset=utf-8" } }), request, env);
  }

  const origin = getProxyOrigin(request, new URL(request.url));
  const rewritten = rewriteManifest(original, upstreamUrl, origin);
  const ttl = ttlFor("manifest", env);
  return withCors(new Response(rewritten, {
    status: 200,
    headers: {
      "content-type": "application/vnd.apple.mpegurl; charset=utf-8",
      "cache-control": `public, max-age=${ttl}, s-maxage=${ttl}`,
      "x-proxy-upstream": "lura-vix",
    },
  }), request, env);
}

async function proxyMpd(request, env, upstreamUrl) {
  if (!isAllowedUpstream(upstreamUrl)) {
    return withCors(json({ ok: false, error: "Upstream host not allowed", host: (() => { try { return new URL(upstreamUrl).hostname; } catch { return null; } })() }, 403), request, env);
  }

  const upstream = await fetchUpstream(upstreamUrl, {
    headers: {
      accept: "application/dash+xml,application/xml,text/xml,*/*",
      referer: "https://vix.com/",
      origin: "https://vix.com",
    },
  }, env);

  if (!upstream.ok) {
    const body = await upstream.text().catch(() => "");
    const proxyStatus = upstream.status === 401 || upstream.status === 403 ? upstream.status : 502;
    return withCors(json({ ok: false, error: "Failed to fetch upstream MPD", status: upstream.status, detail: body.slice(0, 300) }, proxyStatus), request, env);
  }

  const original = await upstream.text();
  if (!original.includes("<MPD")) {
    return withCors(new Response(original, { status: 200, headers: { "content-type": upstream.headers.get("content-type") || "application/xml; charset=utf-8" } }), request, env);
  }

  const origin = getProxyOrigin(request, new URL(request.url));
  const rewritten = rewriteMpd(original, upstreamUrl, origin);
  const ttl = ttlFor("manifest", env);
  return withCors(new Response(rewritten, {
    status: 200,
    headers: {
      "content-type": "application/dash+xml; charset=utf-8",
      "cache-control": `public, max-age=${ttl}, s-maxage=${ttl}`,
      "x-proxy-upstream": "lura-vix",
    },
  }), request, env);
}

async function handleProxyM3u8(request, env, url) {
  const target = url.searchParams.get("url");
  if (!target) return badRequest(request, env, "Missing 'url' query parameter");
  return proxyM3u8(request, env, safeDecode(target));
}

async function handleProxyMpd(request, env, url) {
  const target = url.searchParams.get("url");
  if (!target) return badRequest(request, env, "Missing 'url' query parameter");
  return proxyMpd(request, env, safeDecode(target));
}

async function handleProxySeg(request, env, url, ctx) {
  const target = url.searchParams.get("url");
  if (!target) return badRequest(request, env, "Missing 'url' query parameter");
  const decoded = safeDecode(target);

  if (!isAllowedUpstream(decoded)) {
    return withCors(json({ ok: false, error: "Upstream host not allowed" }, 403), request, env);
  }

  const reqHeaders = new Headers();
  // Forward range requests for seeking
  const range = request.headers.get("range");
  if (range) reqHeaders.set("range", range);
  const ifRange = request.headers.get("if-range");
  if (ifRange) reqHeaders.set("if-range", ifRange);
  // Some CDNs behave better with referer/origin
  reqHeaders.set("referer", "https://vix.com/");
  reqHeaders.set("origin", "https://vix.com");
  reqHeaders.set("accept", "*/*");

  // Reuse cache for non-range segment GETs (Cloudflare cache API)
  const method = request.method.toUpperCase();
  const canCache = method === "GET" && !range;
  const cacheKey = new Request(new URL(request.url).toString(), { method: "GET" });

  if (canCache) {
    try {
      const hit = await caches.default.match(cacheKey);
      if (hit) {
        const h = new Headers(hit.headers);
        h.set("x-proxy-cache", "HIT");
        return withCors(new Response(hit.body, { status: hit.status, headers: h }), request, env);
      }
    } catch { /* ignore */ }
  }

  const upstream = await fetchUpstream(decoded, { method, headers: reqHeaders }, env);

  // Build response headers
  const respHeaders = new Headers();
  const pass = ["content-type", "content-length", "content-range", "accept-ranges", "etag", "last-modified"];
  for (const h of pass) {
    const v = upstream.headers.get(h);
    if (v) respHeaders.set(h, v);
  }
  const ttl = ttlFor("segment", env);
  respHeaders.set("cache-control", upstream.ok ? `public, max-age=${ttl}, s-maxage=${ttl}` : "no-store");
  respHeaders.set("x-proxy-upstream", "lura-vix");
  respHeaders.set("x-proxy-cache", "MISS");

  const response = new Response(upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: respHeaders,
  });

  if (canCache && upstream.status === 200 && ctx) {
    ctx.waitUntil(caches.default.put(cacheKey, response.clone()).catch(() => {}));
  }

  return withCors(response, request, env);
}

async function handleProxyStreamByUrl(request, env, url) {
  // /proxy/stream?url=<vix page url>&format=m3u8|mpd|json
  const input = url.searchParams.get("url");
  if (!input) return badRequest(request, env, "Missing 'url' query parameter");
  const videoId = extractVideoId(input);
  if (!videoId) return badRequest(request, env, "Could not extract a valid Vix video ID from input");

  const format = (url.searchParams.get("format") || "m3u8").toLowerCase();
  if (format === "json") return handleProxyVideoJson(request, env, url, videoId);
  if (format === "mpd" || format === "dash") return handleProxyVideoMpd(request, env, url, videoId);
  return handleProxyVideoM3u8(request, env, url, videoId);
}

function matchVideoPath(pathname) {
  // /proxy/video-4732133.m3u8|mpd|json  |  /proxy/video/4732133.m3u8|mpd|json
  let m = pathname.match(/^\/proxy\/video-(\d{4,})\.(m3u8|mpd|json)$/i);
  if (m) return { id: m[1], ext: m[2].toLowerCase() };
  m = pathname.match(/^\/proxy\/video\/(\d{4,})\.(m3u8|mpd|json)$/i);
  if (m) return { id: m[1], ext: m[2].toLowerCase() };
  // root aliases
  m = pathname.match(/^\/video-(\d{4,})\.(m3u8|mpd|json)$/i);
  if (m) return { id: m[1], ext: m[2].toLowerCase() };
  return null;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // CORS preflight
    if (request.method.toUpperCase() === "OPTIONS") {
      return handleOptions(request, env);
    }

    // Auth gate (optional, configured via PROXY_KEY env)
    const authErr = assertProxyKey(request, env, url);
    if (authErr) return withCors(authErr, request, env);

    try {
      const pathname = url.pathname.replace(/\/+$/, "") || "/";

      // Health / home
      if (pathname === "/" || pathname === "/health") {
        return await handleHealth(request, env);
      }

      // Extract metadata + resolved URLs
      if (pathname === "/extract" || pathname === "/api/extract") {
        return await handleExtract(request, env, url);
      }

      // Pretty URL: /proxy/video-4732133.m3u8|mpd|json
      const videoMatch = matchVideoPath(pathname);
      if (videoMatch) {
        if (videoMatch.ext === "json") return await handleProxyVideoJson(request, env, url, videoMatch.id);
        if (videoMatch.ext === "mpd") return await handleProxyVideoMpd(request, env, url, videoMatch.id);
        return await handleProxyVideoM3u8(request, env, url, videoMatch.id);
      }

      // Generic stream resolver by URL
      if (pathname === "/proxy/stream") {
        return await handleProxyStreamByUrl(request, env, url);
      }

      // Internal manifest proxies
      if (pathname === "/proxy/m3u8") return await handleProxyM3u8(request, env, url);
      if (pathname === "/proxy/mpd") return await handleProxyMpd(request, env, url);

      // Internal segment/key proxy
      if (pathname === "/proxy/seg") return await handleProxySeg(request, env, url, ctx);

      // Convenience: /proxy?url=...
      if (pathname === "/proxy") {
        const input = url.searchParams.get("url");
        if (input) {
          const id = extractVideoId(input);
          if (!id) return badRequest(request, env, "Could not extract video ID from url");
          return await handleProxyVideoM3u8(request, env, url, id);
        }
        return badRequest(request, env, "Missing 'url' query parameter");
      }

      return notFound(request, env);
    } catch (err) {
      if (err instanceof VixError) {
        return withCors(json({ ok: false, error: err.message, details: err.details || null }, err.status || 502), request, env);
      }
      const message = err?.message || String(err);
      return withCors(json({ ok: false, error: "Internal error", message }, 500), request, env);
    }
  },
};
