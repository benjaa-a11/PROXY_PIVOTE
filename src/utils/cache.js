import { getEnvInt } from "./http.js";

function cacheKey(kind, id) {
  // Use a stable synthetic URL as the cache key (Cache API requires a Request/URL).
  return new Request(`https://cache.pivote-proxy.local/${kind}/${encodeURIComponent(id)}`, { method: "GET" });
}

export async function cacheGet(kind, id) {
  try {
    const cache = caches.default;
    const res = await cache.match(cacheKey(kind, id));
    if (!res) return null;
    const ct = res.headers.get("content-type") || "";
    if (ct.includes("application/json")) return await res.json();
    return await res.text();
  } catch {
    return null;
  }
}

export async function cachePut(kind, id, value, ttlSeconds) {
  try {
    const cache = caches.default;
    const body = typeof value === "string" ? value : JSON.stringify(value);
    const headers = {
      "content-type": typeof value === "string" ? "text/plain; charset=utf-8" : "application/json; charset=utf-8",
      "cache-control": `public, max-age=${Math.max(1, ttlSeconds | 0)}`,
    };
    const res = new Response(body, { status: 200, headers });
    await cache.put(cacheKey(kind, id), res);
  } catch {
    // cache is best-effort
  }
}

export function ttlFor(kind, env) {
  if (kind === "manifest") return getEnvInt(env, "MANIFEST_TTL", 60);
  if (kind === "segment") return getEnvInt(env, "SEGMENT_TTL", 3600);
  if (kind === "meta") return getEnvInt(env, "META_TTL", 300);
  return 60;
}
