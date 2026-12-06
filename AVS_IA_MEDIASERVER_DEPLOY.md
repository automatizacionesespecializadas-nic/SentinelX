# Despliegue del gateway m7s-jt1078 (reemplaza al LeoWade mediaserver)

## Por qué cambiamos otra vez

El `leowade/mediaserver:2.0` era ZLMediaKit estándar — no incluye JT/T 1078 (verificado mirando su `config.ini`: solo tiene `[rtp]` y `[rtp_proxy]`, no `[jt1078]`). El JT1078 open-source está solo en el plugin **m7s-jt1078** de Monibuca.

- Repo: https://github.com/cuteLittleDevil/m7s-jt1078
- Imagen: `cdcddcdc/m7s-jt1078:latest` (Docker Hub, MIT)
- Soporta: JT/T 1078 ingest (video + audio), intercom bidireccional, salida HLS/FLV/WebRTC

**Mi backend AVS-IA-TCP sigue manejando JT/T 808** (identidad, GPS, alertas, 0x0B12). El m7s-jt1078 solo recibe el canal JT/T 1078 cuando le mandamos un 0x9101 apuntándolo.

---

## Paso 1 — Apagar el servicio `mediaserver` viejo

En Railway, al servicio actual del mediaserver darle "Remove" o apagar. Ya no sirve.

---

## Paso 2 — Crear el servicio nuevo

En Railway → **New Service → Docker Image**:

- **Image**: `cdcddcdc/m7s-jt1078:latest`
- **Nombre**: `jt1078-gateway`

En **Variables**, no agregues nada todavía.

---

## Paso 3 — Mount del config.yaml

El contenedor espera `/app/config.yaml`. La forma más fácil en Railway es:

**Opción A — Variable `CONFIG_YAML` + volumen (recomendado):**

En Railway → **Settings → Volumes** → mount `/app` (si el servicio lo permite). Si no, usá **Opción B**.

**Opción B — Forkear una imagen con config embebido:**

Creá un Dockerfile mínimo en un repo GitHub tuyo:

```dockerfile
FROM cdcddcdc/m7s-jt1078:latest
COPY config.yaml /app/config.yaml
```

Y pegá al lado el `config.yaml` de abajo. Pushealo. En Railway, `New Service → GitHub Repo` apuntando a ese repo.

**config.yaml (minimal — solo JT1078 ingest):**

```yaml
# Monibuca m7s + plugin jt1078 — SOLO ingest JT/T 1078
# El JT808 lo maneja mi backend AVS-IA-TCP.

global:
  loglevel: info

http:
  listenaddr: ":8080"   # HLS/FLV/API

jt1078:
  enable: true

  realtime:
    addr: '0.0.0.0:12051'                                       # <-- el DVR conecta ACÁ (JT1078 TCP)
    prefix: "live/jt1078"                                       # stream_id = live/jt1078-<phone>-<channel>
    overtime_second: 0
    debug:
      enable: false

  # Deshabilito el on_join/leave_url porque no tengo un servidor 808 interno.
  # Opcional: podés agregar un webhook a tu backend aquí si querés recibir
  # notificaciones cuando el DVR conecta/desconecta JT1078.

  intercom:
    enable: false         # Lo activamos después, cuando el video funcione.

  playback:
    addr: '0.0.0.0:12052'
    prefix: "live/jt1079"
    overtime_second: 0
```

---

## Paso 4 — Exponer puertos en Railway

En el servicio `jt1078-gateway` → **Settings → Networking**:

1. **TCP Proxy** para el puerto interno `12051` (JT1078 ingest):
   - Te va a dar algo tipo `xxxxx.proxy.rlwy.net:NNNNN`.
   - **Anotá ese host y puerto completos.**

2. **Public Networking → Generate Domain** para el puerto interno `8080` (HLS):
   - Te va a dar `https://jt1078-gateway-production-xxxx.up.railway.app`.
   - **Anotá esa URL.**

---

## Paso 5 — Actualizar env vars del backend `SentinelX Backend`

Desde Secrets:

| Variable | Valor |
|---|---|
| `ZLM_TCP_HOST` | el host del TCP Proxy del Paso 4.1 (ej. `xxxxx.proxy.rlwy.net`) |
| `ZLM_TCP_PORT` | el puerto del TCP Proxy del Paso 4.1 |
| `ZLM_PUBLIC_URL` | la URL del Paso 4.2 (`https://jt1078-gateway-production-xxxx.up.railway.app`) |
| `ZLM_INTERNAL_URL` | la misma URL del Paso 4.2 |
| `ZLM_APP` | `live` |
| `ZLM_API_SECRET` | *(vaciar o eliminar — m7s no usa secret)* |

**Save to GitHub** (así el backend redespliega con el fix de URL que agregué para m7s).

---

## Paso 6 — Validación

1. Verificá que el gateway arrancó. En los logs del servicio nuevo debería aparecer algo tipo:
   ```
   [jt1078] realtime listening on 0.0.0.0:12051
   [http] listening on :8080
   ```

2. Abrí la URL HTTPS en el browser:
   ```
   https://jt1078-gateway-production-xxxx.up.railway.app/
   ```
   Debería responder (aunque sea una página vacía). Si da 404 raro o timeout, el puerto 8080 no está expuesto bien.

3. En el panel, tocá **Ver video** y mirá los logs del gateway en Railway. Esta vez vas a ver líneas tipo:
   ```
   accept conn from <IP del DVR>
   jt1078 stream started: phone=000000000000 channel=1
   ```

4. URL HLS directa (probala en VLC o en el panel):
   ```
   https://jt1078-gateway-production-xxxx.up.railway.app/live/jt1078-000000000000-1.m3u8
   ```
   (donde `000000000000` es el `header_terminal_bcd` del DVR — ese dato ya lo tenemos en Mongo)

Si los pasos 1-4 funcionan, el video está andando.

---

## Fuentes verificadas
- https://github.com/cuteLittleDevil/m7s-jt1078 (repo oficial)
- Docker Hub: https://hub.docker.com/r/cdcddcdc/m7s-jt1078
- License: MIT (gratis para uso comercial)
- Última release: v1.5.0 (Nov 2025) + commits hasta Agosto 2026
