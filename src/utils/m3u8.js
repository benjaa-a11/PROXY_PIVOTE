/**
 * Rewrites an HLS manifest so every URI points back to this proxy.
 * Handles: master playlists, media playlists, EXT-X-MEDIA URI=, EXT-X-MAP URI=,
 * EXT-X-KEY URI=, EXT-X-I-FRAME-STREAM-INF URI=, and plain segment/playlist lines.
 */

function isAbsoluteUrl(u) {
  return /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(u) || u.startsWith("//");
}

function resolveUrl(baseUrl, ref) {
  if (!ref) return ref;
  if (isAbsoluteUrl(ref)) {
    // protocol-relative
    if (ref.startsWith("//")) return "https:" + ref;
    return ref;
  }
  try {
    return new URL(ref, baseUrl).toString();
  } catch {
    return ref;
  }
}

function proxify(absoluteUrl, proxyOrigin, kind) {
  // kind: "m3u8" for playlists/manifests, "seg" for segments/keys/other resources
  const path = kind === "m3u8" ? "/proxy/m3u8" : "/proxy/seg";
  return `${proxyOrigin}${path}?url=${encodeURIComponent(absoluteUrl)}`;
}

function rewriteTagUri(line, baseUrl, proxyOrigin, kindForUri) {
  // Rewrite any URI="..." attribute within a tag line
  return line.replace(/URI="([^"]+)"/g, (_m, uri) => {
    const abs = resolveUrl(baseUrl, uri);
    return `URI="${proxify(abs, proxyOrigin, kindForUri)}"`;
  });
}

export function rewriteManifest(manifestText, sourceUrl, proxyOrigin) {
  const baseUrl = sourceUrl;
  const lines = manifestText.replace(/\r\n/g, "\n").split("\n");
  const out = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    // Empty line
    if (line === "") {
      out.push(line);
      continue;
    }

    // Tag lines
    if (line.startsWith("#")) {
      let rewritten = line;

      // EXT-X-MEDIA (subtitles/audio) -> URI points to playlist or media
      if (line.startsWith("#EXT-X-MEDIA")) {
        // Subtitles/audio playlists are m3u8; treat as manifest
        rewritten = rewriteTagUri(line, baseUrl, proxyOrigin, "m3u8");
      }
      // EXT-X-I-FRAME-STREAM-INF has URI="..."
      else if (line.startsWith("#EXT-X-I-FRAME-STREAM-INF")) {
        rewritten = rewriteTagUri(line, baseUrl, proxyOrigin, "m3u8");
      }
      // EXT-X-MAP init segment
      else if (line.startsWith("#EXT-X-MAP")) {
        rewritten = rewriteTagUri(line, baseUrl, proxyOrigin, "seg");
      }
      // EXT-X-KEY (encryption)
      else if (line.startsWith("#EXT-X-KEY")) {
        // Only rewrite URI if present (METHOD=NONE has no URI)
        if (/URI="/.test(line)) {
          rewritten = rewriteTagUri(line, baseUrl, proxyOrigin, "seg");
        }
      }
      // EXT-X-SESSION-KEY
      else if (line.startsWith("#EXT-X-SESSION-KEY")) {
        if (/URI="/.test(line)) {
          rewritten = rewriteTagUri(line, baseUrl, proxyOrigin, "seg");
        }
      }
      // EXT-X-RENDITION-REPORT
      else if (line.startsWith("#EXT-X-RENDITION-REPORT")) {
        rewritten = rewriteTagUri(line, baseUrl, proxyOrigin, "m3u8");
      }
      // LL-HLS: EXT-X-PART (partial segments)
      else if (line.startsWith("#EXT-X-PART:") && /URI="/.test(line)) {
        rewritten = rewriteTagUri(line, baseUrl, proxyOrigin, "seg");
      }
      // LL-HLS: EXT-X-PRELOAD-HINT
      else if (line.startsWith("#EXT-X-PRELOAD-HINT:") && /URI="/.test(line)) {
        rewritten = rewriteTagUri(line, baseUrl, proxyOrigin, "seg");
      }

      out.push(rewritten);
      continue;
    }

    // URI line (playlist or segment)
    const abs = resolveUrl(baseUrl, line.trim());
    const isPlaylist = /\.m3u8(\?|$)/i.test(abs) || line.trim().endsWith(".m3u8");
    out.push(proxify(abs, proxyOrigin, isPlaylist ? "m3u8" : "seg"));
  }

  return out.join("\n");
}

export function isM3u8ContentType(contentType, url) {
  const ct = (contentType || "").toLowerCase();
  if (ct.includes("mpegurl") || ct.includes("application/vnd.apple.mpegurl") || ct.includes("audio/mpegurl")) return true;
  if (ct.includes("application/x-mpegurl")) return true;
  // fallback by extension
  try {
    const p = new URL(url).pathname.toLowerCase();
    return p.endsWith(".m3u8");
  } catch {
    return /\.m3u8(\?|$)/i.test(url);
  }
}
