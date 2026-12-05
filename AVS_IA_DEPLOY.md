# AVS IA — Despliegue distribuido en Railway (JT808 en servicio separado)

Esta guía te explica cómo configurar el módulo AVS IA en **dos servicios de
Railway**, de modo que:

- El **backend principal** (FastAPI) deja de abrir el puerto 6015 y, por
  lo tanto, Railway ya no lo mata con SIGKILL.
- Un **segundo servicio** (`avs_ia_standalone.py`) se dedica solo al
  protocolo JT/T 808-2013 y expone el TCP 6015 para las cámaras AVS IA.
- Ambos servicios comparten la **misma base MongoDB**.
- Los comandos de video `0x9101` (iniciar streaming a ZLMediaKit) se
  despachan vía una cola Mongo (`avs_ia_commands_pending`).

---

## ✅ Paso 1 — Ajustar el backend principal

En tu proyecto de Railway, abrí el servicio **SentinelX Backend** (el que
ya tenés corriendo) → **Variables** → agregá o actualizá:

```
AVS_IA_ENABLED               = true
AVS_IA_TCP_ENABLED           = false
AVS_IA_USE_PENDING_QUEUE     = true
```

Y en **Networking** → `hayabusa.proxy.rlwy.net:31282 → :6015` → **borralo**
(ícono de basura 🗑). Este backend ya no abre 6015.

Hacé redeploy del backend principal.

**Verificación esperada:**
- El deploy queda en estado `Running` (no crashea).
- `/health` responde 200.
- El panel AVS IA en la app sigue funcionando (muestra terminales,
  alertas, telemetría — porque las lee de Mongo).
- La única diferencia: el botón "Iniciar video" encola el comando en
  Mongo en vez de enviarlo directo. El standalone (paso 2) lo despachará.

---

## ✅ Paso 2 — Crear el segundo servicio JT808

En el **mismo proyecto** de Railway:

1. Click **+ New** → **GitHub Repo** → seleccioná **el mismo repo** que
   usa el backend principal.
2. Una vez creado, al servicio nuevo nombralo **AVS IA JT808** (Settings
   → General → Service Name).
3. **Settings → Deploy → Custom Start Command**:
   ```
   python backend/avs_ia_standalone.py
   ```
   Si tu Root Directory ya está en `backend`, poné: `python avs_ia_standalone.py`.
4. **Settings → Deploy → Healthcheck Path**: dejalo **vacío**. Este
   servicio no expone HTTP, así que Railway hará solo TCP probe.
5. **Variables → Shared Variables / References** (importante — para
   compartir Mongo con el backend principal):
   - Click **"+ New Variable" → "Add Reference"** → seleccioná el
     servicio `SentinelX Backend` → variable `MONGO_URL`.
   - Opcional: `MONGO_DB_NAME = SentinelX` (si tu db tiene otro nombre).
   - Opcional: `AVS_IA_TCP_PORT = 6015` (default 6015, podés cambiarlo).
   - Opcional: `AVS_IA_CMD_POLL_SEC = 3` (frecuencia con la que revisa
     comandos pendientes en Mongo).
6. **Networking → + TCP Proxy → Puerto `6015`**. Railway te va a dar una
   URL pública tipo `hayabusa.proxy.rlwy.net:31282`. **Anotá esa URL y
   puerto** — es lo que vas a configurar en las cámaras.
7. Hacé deploy del servicio nuevo.

**Verificación esperada en los logs del servicio nuevo:**
```
✅ MongoDB conectado → db='SentinelX'
[avs-ia] 🚀 TCP JT808 escuchando en 0.0.0.0:6015 (reuseport=True)
🚀 AVS IA Standalone arriba — cámaras JT808 pueden conectarse.
🔄 Dispatcher de comandos iniciado (poll=3s)
```

Si ves eso y el servicio se queda en `Running` (no crashea), listo.

---

## ✅ Paso 3 — Configurar las cámaras

Apuntá tus cámaras JT808 (AVS IA / serie N9) al **endpoint TCP del
servicio nuevo**, no al backend principal. Usá el host/puerto que Railway
te dio en el paso 2.6.

Ejemplo (en la interfaz de la cámara, sección "Servidor / Platform"):
```
IP / Hostname:  hayabusa.proxy.rlwy.net
Puerto:         31282
Protocolo:      JT/T 808-2013 (TCP)
Terminal ID:    (12 dígitos BCD únicos, p.ej. 000000000001)
```

---

## ✅ Paso 4 — Probar el flujo completo

1. Encendé una cámara configurada. En los logs del servicio **AVS IA
   JT808** deberías ver:
   ```
   [avs-ia] 📱 Terminal 000000000001 registrado
   [avs-ia] 💗 Heartbeat de 000000000001
   [avs-ia] 📍 GPS 000000000001: lat=...
   ```
2. Abrí el panel AVS IA en la app → tabla de terminales → tiene que
   aparecer la cámara como `online`.
3. Las alertas IA (DMS/ADAS/FR) también se insertan en Mongo y aparecen
   en el panel.
4. "Iniciar video" en el panel → encola un comando → el standalone lo
   envía → la cámara abre el stream RTP hacia ZLMediaKit.

---

## 🔍 Troubleshooting

### El servicio standalone también crashea por TCP Proxy
Poco probable porque solo tiene TCP (no HTTP). Si pasara, probá en el
servicio standalone: **Networking → Healthcheck Timeout**: aumentalo a
`300`. Railway debería considerarlo saludable con solo el TCP handshake.

### "Terminal no conectado" aunque veo la cámara en el panel
Es esperado momentáneamente: los comandos se encolan y el dispatcher
hace polling cada 3 segundos. Esperá unos segundos. Si persiste, el
polling está configurado demasiado largo (`AVS_IA_CMD_POLL_SEC`).

### Las cámaras no conectan
1. Verificá en Railway que el TCP Proxy del servicio standalone esté
   activo y apuntando a `:6015`.
2. Desde una máquina externa, probá `telnet hayabusa.proxy.rlwy.net 31282`
   — tiene que conectar (handshake TCP OK).
3. Chequeá los logs del servicio standalone por mensajes de conexión.

### Quiero volver a modo monolítico (todo en un solo servicio)
En el backend principal → Variables:
```
AVS_IA_TCP_ENABLED           = true
AVS_IA_USE_PENDING_QUEUE     = false   (o borrala)
```
Y en Networking, reactivá el TCP Proxy al :6015. Parás el servicio
standalone. **Advertencia:** si Railway sigue matando el backend por
healthcheck en el TCP Proxy, volvés al problema original.

---

## Arquitectura final

```
Cámaras JT808 (Internet)
   ↓ TCP
hayabusa.proxy.rlwy.net:31282 (Railway TCP Proxy)
   ↓
Servicio: AVS IA JT808 standalone
   • python backend/avs_ia_standalone.py
   • Solo TCP 6015
   • Sin HTTP → sin healthcheck problemático
   ↓↑ MongoDB (compartida)
Servicio: SentinelX Backend (principal)
   • FastAPI (HTTP 8080)
   • Panel AVS IA lee telemetría/alertas
   • POST /api/avs-ia/stream/start → encola en avs_ia_commands_pending
   ↓
App móvil / Panel web (sentinelx-backend-prod.up.railway.app)
```
