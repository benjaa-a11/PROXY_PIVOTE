# Pivote Vix Proxy

Proxy profesional para **Vix** (lura.live / nxs) desplegable en **Cloudflare Workers**.

Extrae el stream real desde una URL de Vix y lo expone bajo tu propio dominio, reescribiendo manifiestos para que **playlists, subtítulos y segmentos** pasen por tu proxy.

## Ejemplo

Entrada (Vix):

```text
https://vix.com/es-es/video/video-4732133
```

Salida (tu dominio):

```text
https://midominio.com/proxy/video-4732133.m3u8
https://midominio.com/proxy/video-4732133.mpd
```

## Características

- **Scraper de Vix**: obtiene `videoId` + `videoToken` desde la página.
- **Resolución real via NXS** (`nxs.mp.lura.live`): obtiene HLS y DASH reales (firmados).
- **Reescritura de HLS + DASH**: variantes, subtítulos, keys y segmentos pasan por tu dominio.
- **Soporta HLS (`.m3u8`) y DASH (`.mpd`)** (Vix entrega ambos; sin DRM detectado en este flujo).
- **Proxy de segmentos** con soporte de `Range` (seek).
- **Fallback anti-530**: si `vix.com` bloquea desde Workers, usa mirrors de lectura (r.jina.ai / cache) para obtener el token y luego resuelve por NXS.
- **Cache** best-effort (Cache API) con TTLs configurables; `?fresh=1` fuerza re-resolución.
- **CORS** configurable + protección opcional por API key (`PROXY_KEY`).
- **Allowlist de upstreams** para evitar uso como proxy abierto.
- Sin dependencias externas en runtime (ideal para Workers).

## Endpoints

### 1) Reproducible (HLS) - recomendado para players web
```http
GET /proxy/video-4732133.m3u8
```
Devuelve el **master playlist** reescrito para reproducirse desde tu dominio.

También funciona:
```http
GET /video-4732133.m3u8
GET /proxy/video/4732133.m3u8
```

### 2) Reproducible (DASH/MPD) - alternativa
```http
GET /proxy/video-4732133.mpd
```
Devuelve el **MPD** reescrito (BaseURLs/URLs proxificadas). Útil cuando prefieras DASH.

### 3) Metadata / resolución
```http
GET /proxy/video-4732133.json
GET /extract?url=https://vix.com/es-es/video/video-4732133
GET /extract?id=4732133
```
Respuesta incluye:
- datos del video (título, descripción, thumbnail)
- streams originales (`hls`/`dash`)
- URLs proxificadas bajo tu dominio

### 4) Resolver por URL directa
```http
GET /proxy/stream?url=https://vix.com/es-es/video/video-4732133&format=m3u8
GET /proxy/stream?url=https://vix.com/es-es/video/video-4732133&format=mpd
GET /proxy/stream?url=https://vix.com/es-es/video/video-4732133&format=json
```

### 5) Health
```http
GET /health
```

## Despliegue en Cloudflare Workers

### Requisitos
- Node.js 18+
- Cuenta de Cloudflare
- `wrangler`

### Instalar
```bash
npm install
```

### Desarrollo local
```bash
npm run dev
```
Prueba:
```text
http://127.0.0.1:8787/proxy/video-4732133.m3u8
http://127.0.0.1:8787/proxy/video-4732133.mpd
http://127.0.0.1:8787/extract?url=https://vix.com/es-es/video/video-4732133
```

### Deploy
```bash
npx wrangler login
npm run deploy
```

### Conectar tu dominio
En Cloudflare Dashboard:
1. Workers & Pages -> tu worker -> **Settings** -> **Domains & Routes**
2. Agrega ruta/dominio, por ejemplo: `midominio.com/*`

Luego quedará:
```text
https://midominio.com/proxy/video-4732133.m3u8
https://midominio.com/proxy/video-4732133.mpd
```

## Configuración (wrangler.toml / Variables)

Variables en `[vars]`:

- `CORS_ORIGINS` (default `*`): orígenes permitidos, separados por coma.
- `PROXY_KEY` (opcional): si se define, exige `?key=...` o header `x-proxy-key`.
- `MANIFEST_TTL` (default `60`): cache de manifests m3u8/mpd (segundos).
- `SEGMENT_TTL` (default `3600`): cache de segmentos/keys (segundos).
- `META_TTL` (default `300`): cache interno de metadata/resolución (se limita automáticamente).
- `UPSTREAM_TIMEOUT_MS` (default `15000`): timeout de fetch upstream.

Ejemplo con key:
```http
https://midominio.com/proxy/video-4732133.m3u8?key=TU_CLAVE
```

## Notas importantes

- Los tokens/URLs de Vix (`lura.live`) son temporales. Por eso la resolución se cachea poco tiempo.
- Si un stream expira, vuelve a pedir `/proxy/video-{id}.m3u8` o `/extract` (el worker re-resuelve).
- Usa `?fresh=1` para forzar re-resolución (omite cache).
- Este proyecto está pensado para uso con contenido al que tengas derecho de acceso/distribución según corresponda.

## Estructura

```text
src/
  index.js              # Router Worker + proxy HLS/MPD/segmentos
  extractors/vix.js     # Scraper Vix + resolución NXS
  utils/m3u8.js         # Rewriter de manifiestos HLS
  utils/mpd.js          # Rewriter de manifiestos DASH
  utils/http.js         # fetch/upstream + CORS + helpers
  utils/cache.js        # Cache API helper
wrangler.toml
```
