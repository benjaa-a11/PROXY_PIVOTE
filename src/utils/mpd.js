function isAbsoluteUrl(u) {
  return /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(u) || u.startsWith("//");
}

function resolveUrl(baseUrl, ref) {
  if (!ref) return ref;
  const trimmed = ref.trim();
  if (!trimmed) return ref;
  if (isAbsoluteUrl(trimmed)) return trimmed.startsWith("//") ? "https:" + trimmed : trimmed;
  try {
    return new URL(trimmed, baseUrl).toString();
  } catch {
    return ref;
  }
}

function escapeXmlAttr(value) {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

// proxyOrigin is accepted for interface consistency but intentionally unused:
// DASH BaseURLs + SegmentTemplates must resolve against the CDN origin.
// Segments go direct to the signed CDN URLs; we only ensure relative URLs are absolute.
export function rewriteMpd(mpdText, sourceUrl, _proxyOrigin) {
  let out = String(mpdText);

  // Ensure any relative BaseURL becomes absolute (rare for Vix, but safe).
  out = out.replace(/(<BaseURL[^>]*>)([^<]+)(<\/BaseURL>)/g, (m, open, url, close) => {
    const raw = url.trim();
    if (isAbsoluteUrl(raw)) return m;
    const abs = resolveUrl(sourceUrl, raw);
    if (!/^https?:/i.test(abs)) return m;
    return `${open}${escapeXmlAttr(abs)}${close}`;
  });

  // Rewrite only absolute URL attributes (e.g. rare absolute media/init). Relative templates left intact.
  const attrNames = ["media", "initialization", "sourceURL", "href"];
  for (const attr of attrNames) {
    const re = new RegExp(`(${attr}=")([^"]+)(")`, "g");
    out = out.replace(re, (m, p1, val, p3) => {
      if (!isAbsoluteUrl(val)) return m; // keep relative templates
      const abs = resolveUrl(sourceUrl, val.replace(/&amp;/g, "&"));
      if (!/^https?:/i.test(abs)) return m;
      // Keep absolute CDN URLs as-is; they are already signed and playable.
      return `${p1}${escapeXmlAttr(abs)}${p3}`;
    });
  }

  return out;
}

export function isMpdContentType(contentType, url) {
  const ct = (contentType || "").toLowerCase();
  if (ct.includes("dash+xml") || ct.includes("application/dash+xml")) return true;
  try {
    const p = new URL(url).pathname.toLowerCase();
    return p.endsWith(".mpd");
  } catch {
    return /\.mpd(\?|$)/i.test(String(url || ""));
  }
}
