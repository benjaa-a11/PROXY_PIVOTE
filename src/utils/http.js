const DEFAULT_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

export function getEnvInt(env, name, fallback) {
  const v = env?.[name];
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export function getEnvStr(env, name, fallback = "") {
  const v = env?.[name];
  return typeof v === "string" && v.length > 0 ? v : fallback;
}

export function corsHeaders(request, env) {
  const allowed = getEnvStr(env, "CORS_ORIGINS", "*")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const origin = request.headers.get("Origin") || "";
  let allowOrigin = "*";
  if (!allowed.includes("*")) {
    allowOrigin = allowed.includes(origin) ? origin : allowed[0] || "null";
  } else if (origin) {
    // Reflect origin when wildcard to be friendly with credentials-less clients.
    allowOrigin = origin;
  }
  return {
    "access-control-allow-origin": allowOrigin,
    "access-control-allow-methods": "GET,HEAD,OPTIONS",
    "access-control-allow-headers": "Content-Type,Authorization,Range,x-proxy-key",
    "access-control-expose-headers": "Content-Length,Content-Range,Accept-Ranges,Content-Type,Cache-Control",
    "access-control-max-age": "86400",
    vary: "Origin",
  };
}

export function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...extraHeaders,
    },
  });
}

export function text(body, status = 200, extraHeaders = {}) {
  return new Response(body, {
    status,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store",
      ...extraHeaders,
    },
  });
}

export function withCors(response, request, env) {
  const headers = new Headers(response.headers);
  const cors = corsHeaders(request, env);
  for (const [k, v] of Object.entries(cors)) headers.set(k, v);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

export async function fetchUpstream(url, options = {}, env, timeoutOverride) {
  const timeoutMs = timeoutOverride || getEnvInt(env, "UPSTREAM_TIMEOUT_MS", 15000);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort("upstream timeout"), timeoutMs);
  const headers = new Headers(options.headers || {});
  if (!headers.has("user-agent")) headers.set("user-agent", DEFAULT_UA);
  if (!headers.has("accept")) headers.set("accept", "*/*");
  try {
    return await fetch(url, {
      redirect: "follow",
      ...options,
      headers,
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

export function assertProxyKey(request, env, url) {
  const required = getEnvStr(env, "PROXY_KEY", "");
  if (!required) return null;
  const got = request.headers.get("x-proxy-key") || url.searchParams.get("key") || "";
  if (got !== required) return json({ ok: false, error: "Unauthorized" }, 401);
  return null;
}

export function safeDecode(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function base64UrlToUtf8(input) {
  const b64 = input.replace(/-/g, "+").replace(/_/g, "/");
  const pad = b64.length % 4 === 2 ? "==" : b64.length % 4 === 3 ? "=" : "";
  const bin = atob(b64 + pad);
  const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

export function pickFirst(...vals) {
  for (const v of vals) if (v !== undefined && v !== null && v !== "") return v;
  return undefined;
}
