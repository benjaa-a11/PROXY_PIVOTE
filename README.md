# Pivote Vix Proxy

Proxy profesional para **Vix** (lura.live / nxs) desplegable en **Cloudflare Workers**.

Extrae el stream real (HLS) desde una URL de Vix y lo expone bajo tu propio dominio, reescribiendo manifiestos (`.m3u8`) para que **playlists, subtítulos y segmentos** pasen por tu proxy.

## Ejemplo

Entrada (Vix):

```text
https://vix.com/es-es/video/video-4732133
```

Salida (tu dominio):

```text
https://midominio.com/proxy/video-4732133.m3u8
```

## Características

- **Scraper de Vix**: obtiene `videoId` + `videoToken` desde la página.
- **Resolución real via NXS** (`nxs.mp.lura.live`): obtiene HLS/DASH reales.
- **Reescritura de HLS**: variantes, subtítulos (`EXT-X-MEDIA`), keys (`EXT-X-KEY`) y segmentos pasan por tu dominio.
- **Proxy de segmentos** con soporte de `Range` (seek).
- **Cache** (best-effort) con TTLs configurables (KV-free, usa Cache API).
- **CORS** configurable.
- **Protección opcional** por API key (`PROXY_KEY`).
- **Allowlist de upstreams** para evitar uso como proxy abierto.
- Sin dependencias externas en runtime (ideal para Workers).

## Endpoints

### 1) Reproducible (HLS) — recomendado
```http
GET /proxy/video-4732133.m3u8
```
Devuelve el **master playlist** reescrito para reproducirse desde tu dominio.

También funciona:
```http
GET /video-4732133.m3u8
GET /proxy/video/4732133.m3u8
```

### 2) Metadata / resolución
```http
GET /proxy/video-4732133.json
GET /extract?url=https://vix.com/es-es/video/video-4732133
GET /extract?id=4732133
```
Respuesta incluye:
- datos del video (título, descripción, thumbnail)
- streams originales (`hls`/`dash`)
- URLs proxificadas bajo tu dominio

### 3) Resolver por URL directa
```http
GET /proxy/stream?url=https://vix.com/es-es/video/video-4732133
GET /proxy/stream?url=https://vix.com/es-es/video/video-4732133&format=json
```

### 4) Health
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
```

## Configuración (wrangler.toml / Variables)

Variables en `[vars]`:

- `CORS_ORIGINS` (default `*`): orígenes permitidos, separados por coma.
- `PROXY_KEY` (opcional): si se define, exige `?key=...` o header `x-proxy-key`.
- `MANIFEST_TTL` (default `60`): cache de manifests m3u8 (segundos).
- `SEGMENT_TTL` (default `3600`): cache de segmentos/keys (segundos).
- `META_TTL` (default `300`): cache interno de metadata/resolución (se limita automáticamente).
- `UPSTREAM_TIMEOUT_MS` (default `15000`): timeout de fetch upstream.

Ejemplo con key:
```http
GET /proxy/video-4732133.m3u8?key=TU_CLAVE
```

## Cómo funciona (flujo)

1. Cliente pide `/proxy/video-4732133.m3u8`
2. Worker extrae `videoId`
3. Scrapea la página de Vix y obtiene `videoToken`
4. Llama a `POST https://nxs.mp.lura.live/v1/play/{videoId}` con el token
5. Obtiene el `master.m3u8` real (firmado)
6. Reescribe el manifest para que todas las URLs apunten a:
   - `/proxy/m3u8?url=...` (playlists/subtítulos)
   - `/proxy/seg?url=...` (segmentos/keys)
7. El player reproduce todo desde tu dominio

## Notas importantes

- Los tokens/URLs de Vix **expiran**. Por eso la resolución se cachea poco tiempo.
- Este proyecto está pensado para uso personal/integraciones autorizadas. Respeta los términos del servicio y derechos de contenido.
- DASH está detectado en la respuesta de extracción, pero el proxy de reproducción implementado está optimizado para **HLS (m3u8)** (que es lo que piden la mayoría de players web).

## Estructura

```text
src/
  index.js              # Router Worker
  extractors/vix.js     # Scraper + resolver NXS
  utils/m3u8.js         # Rewriter HLS
  utils/http.js         # fetch/cors/helpers
  utils/cache.js        # Cache API helpers
wrangler.toml
package.json
```
