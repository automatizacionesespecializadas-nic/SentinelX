# Despliegue del nuevo media server JT/T 1078 (reemplaza ZLMediaKit)

## Por qué cambiamos
El build estándar de ZLMediaKit NO entiende JT/T 1078. El DVR Streamax AD Plus
acepta nuestro comando 0x9101 (ACK=success) pero cuando intenta pushear video,
ZLM no sabe parsear el protocolo y descarta la conexión → `all_zlm_streams: 0`.

Solución: usar `leowade/mediaserver:2.0` que es open-source y tiene JT/T 1078
nativo + salida HLS / HTTP-FLV / RTMP / WebRTC / RTSP / WebSocket.

Las alertas IA (ADAS/DMS/FR/0x0B12) siguen entrando por JT/T 808 al backend
existente — no cambia nada de eso.

---

## Pasos en Railway

### 1. Crear el servicio
- **New Service → Docker Image**
- Imagen: `leowade/mediaserver:2.0`
- Nombre sugerido: `SentinelX MediaServer`

### 2. Exponer puertos (Settings → Networking → TCP Proxy)
Necesitamos exponer **2 puertos públicos** al internet:

| Puerto interno | Para qué | Exponer como |
|---|---|---|
| `7001` | **JT/T 1078 ingest TCP** (el DVR conecta acá) | TCP Proxy público |
| `8080` | **HTTP (HLS, FLV, API)** (el panel reproduce acá) | Public Networking (HTTP) |

- Para `7001`: TCP Proxy → te da un host tipo `xxx.proxy.rlwy.net:XXXXX`. **Anotá ese host y puerto**, los vamos a usar como `ZLM_TCP_HOST` / `ZLM_TCP_PORT` en el backend.
- Para `8080`: Public Networking HTTPS → te da un dominio tipo `sentinelx-mediaserver.up.railway.app`. **Anotá esa URL**, va como `ZLM_PUBLIC_URL`.

Los otros puertos (7002, 8554, 8888, 8935, 8443, 8000/udp, 10000/udp) NO necesitan exposición pública para el flujo básico HLS — son para RTSP/WebRTC/etc. Se pueden agregar después si querés WebRTC baja-latencia.

### 3. Actualizar env vars del backend HTTP (`SentinelX Backend`)
Desde el botón "🔑 Credenciales / API Keys" del panel, o directo en Railway:

```
ZLM_TCP_HOST         = <host del TCP proxy del paso 2, ej. xxx.proxy.rlwy.net>
ZLM_TCP_PORT         = <puerto del TCP proxy, ej. 23762>
ZLM_PUBLIC_URL       = https://sentinelx-mediaserver.up.railway.app
ZLM_INTERNAL_URL     = http://<private-domain-del-mediaserver>:8080
ZLM_SECRET           = (dejar vacío o el secret que el mediaserver pida; ver docs del proyecto)
ZLM_APP              = live     # el servidor usa este path por default
```

El backend ya lee todas estas variables — no hace falta tocar código.

### 4. Apagar o eliminar el servicio ZLMediaKit viejo
Ya no se usa. Los únicos servicios activos de media serán:
- `SentinelX Backend` (HTTP FastAPI)
- `SentinelX AVS-IA-TCP` (JT/T 808 standalone, puerto 6015)
- `SentinelX MediaServer` (JT/T 1078 + HLS/FLV/RTMP)

### 5. Validación
Después de los puntos 1-4, en el panel:

1. Expandir Kia Sorento → **Ver video**. El reproductor debe cargar en 10-15s.
2. Si no carga, tocar **🎥 Diag video** — ahora deberíamos ver streams listados en `all_zlm_streams` (ej. stream_id = `000000000000` que es el header_bcd del DVR, o similar).
3. Alternativamente abrir directo en el browser:
   `https://sentinelx-mediaserver.up.railway.app/000000000000/1/hls.m3u8`

---

## Fuentes
- https://github.com/cleverdouble/JTT1078MediaServer (repo oficial)
- Docker image: `leowade/mediaserver:2.0`
- URL pattern: `http://host:8080/{phone_number}/{channel}/{hls.m3u8|flv.live|…}`
