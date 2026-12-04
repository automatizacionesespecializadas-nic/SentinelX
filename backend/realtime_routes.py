"""Sentinel X — Fase 5: Real-time GPS + panic + push notifications.
- POST /gps/ping (officer broadcasts location)
- GET /gps/active (admin sees recent officer locations)
- POST /panico (officer triggers alert)
- GET /panico (admin lists alerts)
- PATCH /panico/{id}/atender (admin acknowledges)
- PATCH /panico/{id}/cerrar (admin closes)
- POST /push/register (mobile registers Expo push token)
- Sends Expo Push to admins/supervisors when panic triggered.
"""
import logging
import os
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, List, Optional

import httpx
from fastapi import APIRouter, Depends, HTTPException, Query, Request

from auth import CurrentUser, get_current_user, require_roles
from permisos_routes import enforce_perm
from crud_routes import _tenant_query, ADMIN_ROLES
from models import _now, _uuid
from tenant_limits import enforce_gps_limit
from tz_utils import get_tenant_tz, now_in_tenant


rt_router = APIRouter(prefix="/api/v1")


# ═══════════════════════════════════════════════════════════════════════
# Iter 67 — Road snapping para el mapa en vivo (Waze-like).
# ═══════════════════════════════════════════════════════════════════════
# Antes: el marker del mapa en vivo se pintaba en la lat/lng cruda del
# Fused. En zonas urbanas densas, un fix con accuracy 15-30m puede caer
# "en medio de una manzana" o en el techo de un edificio. El operador
# ve al guardia dentro de un patio o cruzando una propiedad privada.
#
# Fix: cuando el guardia va EN MOVIMIENTO (velocidad > 1 m/s, excluye
# quietud donde el snap es engañoso), snapeamos la coord a la calle
# más cercana usando OSRM /nearest. Si cae a <= 25 m, pintamos la
# snapeada. Si falla / lejos / timeout: coord original.
#
# Costo: 1 request HTTP por marker activo por tick de /gps/active.
# Protecciones:
#   - timeout 1.5s por llamada (jamás ralentiza el endpoint)
#   - concurrencia asyncio.gather para N guardias en paralelo
#   - skip si el guardia está quieto (snap no aplica)
#   - OSRM público (router.project-osrm.org) — mismo que usamos en historial
#
# El cliente SIEMPRE recibe también `lat_raw`/`lng_raw` para auditoría
# forense ("qué dijo el chip realmente antes del snap").
# ═══════════════════════════════════════════════════════════════════════
_OSRM_NEAREST_URL = "https://router.project-osrm.org/nearest/v1/driving/{lng},{lat}?number=1"
# Iter 78 — OSRM Match: encuentra la trayectoria más probable que un
# conjunto de puntos GPS estaría recorriendo sobre la red vial real.
# Es lo que usan Waze/Google internamente para "pegar" el marker a la
# calle correcta en autopistas con calles paralelas o intersecciones.
# Tolerancia (radiuses): cuánto puede desviarse cada punto antes de
# considerarse outlier. 25m es razonable para GPS urbano.
_OSRM_MATCH_URL = "https://router.project-osrm.org/match/v1/driving/{coords}?radiuses={radii}&geometries=geojson&overview=false&annotations=false"
_SNAP_MAX_DIST_M = 25.0
# Iter 78 (follow-up) — Timeouts reducidos para que OSRM no bloquee el
# panel live. El público (router.project-osrm.org) puede tardar 2-5 s en
# horas pico. Si pasa de este umbral, usamos la coord raw del guardia.
# Frescura > snap perfecto.
_SNAP_TIMEOUT_S = 0.8
_MATCH_TIMEOUT_S = 1.2
# Precisión máxima aceptable para que un ping entre al mapa (fix ① — filtro
# Iter 78 (follow-up) — Umbral subido de 30 → 50 m. 30 m era muy
# conservador para GPS urbano normal (Fused reporta 10-50 m con
# frecuencia). Pings de 30-50 m son perfectamente usables y rechazarlos
# forzaba el fallback a un ping anterior, dejando el marker desfasado
# ~30-60 s visible en el panel live.
_MAX_ACCEPTABLE_PRECISION_M = 50.0
# Si el fallback a un ping anterior queda más viejo que este margen,
# preferimos el ping actual aunque su precisión sea regular. Frescura
# > precisión para el panel live.
_MAX_PRECISION_FALLBACK_AGE_S = 15.0

async def _snap_to_road(lat: float, lng: float) -> Optional[tuple[float, float, float]]:
    """Devuelve (snapped_lat, snapped_lng, distance_m) o None si falla/muy lejos.

    No levanta excepciones: todo error devuelve None y el caller usa la
    coord original. OSRM responde en el formato:
      { waypoints: [{ location: [lng, lat], distance: meters }] }
    """
    try:
        url = _OSRM_NEAREST_URL.format(lng=lng, lat=lat)
        async with httpx.AsyncClient(timeout=_SNAP_TIMEOUT_S) as client:
            r = await client.get(url)
            if r.status_code != 200:
                return None
            data = r.json()
            wps = data.get("waypoints") or []
            if not wps:
                return None
            loc = wps[0].get("location") or []
            dist = float(wps[0].get("distance") or 0.0)
            if len(loc) != 2:
                return None
            if dist > _SNAP_MAX_DIST_M:
                return None
            return (float(loc[1]), float(loc[0]), dist)
    except Exception:
        return None


async def _match_last_point(
    pings: List[Dict[str, Any]],
) -> Optional[tuple[float, float]]:
    """Fix ② — OSRM Map Matching sobre la trayectoria reciente del user.

    Toma una lista de pings (del más viejo al más nuevo, cada uno con
    `lat`, `lng` y opcionalmente `precision`) y devuelve la coord más
    probable del ÚLTIMO punto proyectada sobre la red vial real.

    A diferencia de `_snap_to_road` (que snapea 1 punto aislado y puede
    oscilar entre calles paralelas), OSRM Match considera la trayectoria
    completa y elige la ruta más coherente. Resultado: el marker ya no
    salta entre calles paralelas en autopistas.

    Devuelve None (caller usa fallback `_snap_to_road`) si:
      - hay < 3 pings (OSRM Match necesita ≥ 2; menos de 3 no da coherencia).
      - OSRM responde no-200 o timeout.
      - OSRM no encontró ruta coherente para el último punto.
    """
    if len(pings) < 3:
        return None
    try:
        # OSRM Match acepta máx ~100 puntos por request; tomamos los últimos 8.
        pings = pings[-8:]
        coords_str = ";".join(f"{p['lng']},{p['lat']}" for p in pings)
        # Radio tolerante: si el ping tiene `precision`, lo usamos (acotado
        # a [15, 50]); si no, usamos 25m default (igual que snap). OSRM
        # exige ";" entre radios.
        radii_list = []
        for p in pings:
            prec = p.get("precision")
            try:
                r_m = float(prec) if prec is not None else 25.0
            except (TypeError, ValueError):
                r_m = 25.0
            r_m = max(15.0, min(50.0, r_m))
            radii_list.append(str(round(r_m)))
        radii_str = ";".join(radii_list)
        url = _OSRM_MATCH_URL.format(coords=coords_str, radii=radii_str)
        async with httpx.AsyncClient(timeout=_MATCH_TIMEOUT_S) as client:
            r = await client.get(url)
            if r.status_code != 200:
                return None
            data = r.json()
            tracepoints = data.get("tracepoints") or []
            if not tracepoints:
                return None
            # Buscar el último tracepoint NO-null (OSRM pone null si no pudo
            # matchear ese punto específico).
            for tp in reversed(tracepoints):
                if tp and isinstance(tp, dict):
                    loc = tp.get("location") or []
                    if len(loc) == 2:
                        return (float(loc[1]), float(loc[0]))
            return None
    except Exception:
        return None



# ========================================================================
# FASE 4+ — Exceso de velocidad
# ========================================================================
# Cache en memoria de "último disparo por usuario" para cooldown de 5 min.
# Si el server se reinicia se pierde, pero la peor consecuencia es UNA
# notificación extra por guardia; costo bajo comparado con mantenerlo en
# Mongo (query extra en cada ping — camino crítico).
_EXCESO_COOLDOWN_SEC = 300  # 5 min
_exceso_last_at: Dict[str, float] = {}


def _haversine_m(lat1: float, lng1: float, lat2: float, lng2: float) -> float:
    """Distancia en metros entre dos coords. Usado como fallback de velocidad
    cuando el chip Android no reporta speed (común en Redmi/MIUI y en
    algunos builds Fused viejos).
    """
    import math
    R = 6371000.0
    rlat1 = math.radians(lat1); rlat2 = math.radians(lat2)
    dlat = math.radians(lat2 - lat1); dlng = math.radians(lng2 - lng1)
    a = math.sin(dlat/2)**2 + math.cos(rlat1) * math.cos(rlat2) * math.sin(dlng/2)**2
    return 2 * R * math.asin(math.sqrt(a))


async def _check_exceso_velocidad(db, user, doc, lat: float, lng: float) -> None:
    """Dispara notificación si velocidad del ping > umbral configurado.

    Lógica:
      1. Lee settings (usa cache interno de notifications_service).
      2. Si `velocidad_max_habilitado` es False → no-op.
      3. Si velocidad (m/s) ausente o <= 0 → intenta FALLBACK por distancia
         contra el ping anterior del mismo guardia (5-90s atrás, ≥50m).
         A 60 km/h recorre 83m en 5s — muy por encima del jitter GPS típico
         (<20m), así que el fallback es seguro.
      4. Convierte a km/h; si < umbral → no-op.
      5. Cooldown de 5 min por `user_id` para evitar spam en autopistas.
      6. Emite notificación tipo `gps_exceso_velocidad` con payload que
         identifica al guardia, la velocidad detectada y la ubicación.

    LOGs a nivel INFO describen todo rechazo cuando la alerta está habilitada,
    para diagnosticar desde Railway sin instrumentar código adicional.
    """
    import notifications_service as ns

    settings = await ns.get_settings(db, user.empresa_id)
    if not settings.get("velocidad_max_habilitado"):
        return

    umbral_kmh = int(settings.get("velocidad_max_kmh") or 80)
    # Iter 75 — Margen de tolerancia (compensa retraso típico del chip GNSS).
    margen_kmh = int(settings.get("velocidad_max_margen_kmh") or 0)
    umbral_efectivo = max(1, umbral_kmh - margen_kmh)
    # Iter 75 — Duración mínima del exceso para disparar.
    duracion_min_s = int(settings.get("velocidad_max_duracion_s") or 0)
    velocidad_ms = doc.get("velocidad")
    speed_source = "gnss"

    # Fallback: calcular velocidad por distancia si el chip no la reporta.
    # Ventana ampliada (2-120 s) y distancia mínima bajada a 30 m para
    # cazar velocidades bajas también (10 km/h ≈ 28 m en 10 s). 30 m sigue
    # muy por encima del jitter GPS típico (<20 m) así que no genera falsos.
    if velocidad_ms is None or velocidad_ms <= 0:
        try:
            cur_ts = doc.get("timestamp")
            prev = await db.gps_pings.find_one(
                {
                    "empresa_id": user.empresa_id,
                    "user_id": user.user_id,
                    "timestamp": {"$lt": cur_ts, "$gte": cur_ts - timedelta(seconds=120)},
                },
                sort=[("timestamp", -1)],
            )
            if prev:
                dt_s = (cur_ts - prev["timestamp"]).total_seconds()
                if 2.0 <= dt_s <= 120.0:
                    dist_m = _haversine_m(
                        float(prev["lat"]), float(prev["lng"]), lat, lng
                    )
                    if dist_m >= 30.0:
                        velocidad_ms = dist_m / dt_s
                        speed_source = "distance_fallback"
        except Exception:
            logging.exception("velocidad fallback por distancia falló")

    if velocidad_ms is None or velocidad_ms <= 0:
        logger = logging.getLogger("exceso_velocidad")
        logger.info(
            "ping sin velocidad utilizable (empresa=%s user=%s): descartado",
            user.empresa_id, user.user_id,
        )
        return

    kmh = velocidad_ms * 3.6
    logger = logging.getLogger("exceso_velocidad")
    if kmh < umbral_efectivo:
        logger.info(
            "velocidad %.1f km/h < umbral_efectivo %d km/h (umbral=%d margen=%d source=%s empresa=%s user=%s)",
            kmh, umbral_efectivo, umbral_kmh, margen_kmh, speed_source, user.empresa_id, user.user_id,
        )
        return

    # Iter 75 — Duración mínima: requiere que un ping anterior dentro de
    # [duracion_min_s, duracion_min_s + 30] segundos TAMBIÉN haya superado
    # el umbral efectivo. Previene falsos positivos por spikes del GNSS.
    # Si duracion_min_s = 0 → check desactivado, mantiene comportamiento
    # legacy de disparar en el primer ping que excede.
    if duracion_min_s > 0:
        try:
            cur_ts = doc.get("timestamp")
            if cur_ts is not None:
                ventana_inf = cur_ts - timedelta(seconds=duracion_min_s + 30)
                ventana_sup = cur_ts - timedelta(seconds=duracion_min_s)
                umbral_ms = umbral_efectivo / 3.6
                prev_exceso = await db.gps_pings.find_one(
                    {
                        "empresa_id": user.empresa_id,
                        "user_id": user.user_id,
                        "timestamp": {"$gte": ventana_inf, "$lte": ventana_sup},
                        "velocidad": {"$gte": umbral_ms},
                    },
                    {"_id": 0, "velocidad": 1, "timestamp": 1},
                    sort=[("timestamp", -1)],
                )
                if not prev_exceso:
                    logger.info(
                        "sostenido<%ds (user=%s): spike único a %.1f km/h, no se dispara",
                        duracion_min_s, user.user_id, kmh,
                    )
                    return
        except Exception:
            logging.exception("check de duración mínima falló — se dispara igual")

    import time as _time
    now = _time.monotonic()
    last = _exceso_last_at.get(user.user_id, 0.0)
    if (now - last) < _EXCESO_COOLDOWN_SEC:
        logger.info(
            "cooldown activo (user=%s): %.0fs restantes",
            user.user_id, _EXCESO_COOLDOWN_SEC - (now - last),
        )
        return
    _exceso_last_at[user.user_id] = now
    logger.warning(
        "EXCESO velocidad %.1f km/h >= %d km/h (umbral=%d margen=%d dur>=%ds source=%s empresa=%s user=%s)",
        kmh, umbral_efectivo, umbral_kmh, margen_kmh, duracion_min_s,
        speed_source, user.empresa_id, user.user_id,
    )

    # Datos del guardia para el mensaje — un find_one chico.
    guardia = await db.usuarios.find_one(
        {"id": user.user_id}, {"_id": 0, "nombre": 1, "codigo_empleado": 1}
    ) or {}
    nombre = guardia.get("nombre") or "Guardia"
    codigo = guardia.get("codigo_empleado") or ""

    kmh_rounded = int(round(kmh))
    try:
        await ns.create_notification(
            db,
            user.empresa_id,
            "gps_exceso_velocidad",
            f"⚠️ Exceso de velocidad: {kmh_rounded} km/h",
            (
                f"{nombre}{f' (#{codigo})' if codigo else ''} circula a {kmh_rounded} km/h "
                f"(umbral configurado: {umbral_kmh} km/h)."
            ),
            severity="warning",
            dedup_key=f"gps_exceso_velocidad:{user.user_id}:{int(now // _EXCESO_COOLDOWN_SEC)}",
            metadata={
                "user_id": user.user_id,
                "nombre": nombre,
                "codigo_empleado": codigo,
                "velocidad_kmh": kmh_rounded,
                "umbral_kmh": umbral_kmh,
                "lat": lat,
                "lng": lng,
                "speed_source": speed_source,
                "timestamp": doc.get("timestamp").isoformat() if doc.get("timestamp") else None,
            },
        )
    except Exception:
        logging.exception("create_notification gps_exceso_velocidad falló")



# ============== PUSH TOKEN REGISTRATION ==============
@rt_router.post("/push/register")
async def register_push(
    payload: Dict[str, Any],
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    token = (payload.get("expo_token") or "").strip()
    if not token:
        raise HTTPException(status_code=400, detail="expo_token requerido")
    db = request.app.state.db
    await db.push_tokens.update_one(
        {"user_id": user.user_id},
        {
            "$set": {
                "user_id": user.user_id,
                "empresa_id": user.empresa_id,
                "role": user.role,
                "expo_token": token,
                "platform": payload.get("platform", "unknown"),
                "updated_at": _now(),
            }
        },
        upsert=True,
    )
    return {"ok": True}


async def _send_expo_push(tokens: List[str], title: str, body: str, data: Optional[dict] = None):
    """Send Expo push notifications. Best-effort, errors ignored."""
    if not tokens:
        return
    messages = [{
        "to": t,
        "title": title,
        "body": body,
        "data": data or {},
        "sound": "default",
        "priority": "high",
        "channelId": "panic",
    } for t in tokens if t.startswith("ExponentPushToken")]
    if not messages:
        return
    try:
        async with httpx.AsyncClient(timeout=10) as cli:
            await cli.post(
                "https://exp.host/--/api/v2/push/send",
                json=messages,
                headers={"Accept": "application/json", "Content-Type": "application/json"},
            )
    except Exception:
        pass


# ============== GPS PING (officer location stream) ==============
# Guardrail anti-replay/anti-fraude para timestamps backfilled desde la
# cola offline del cliente. Ventana admitida: [now-24h, now+5min].
# - 24h atrás: cubre turnos largos + Doze prolongado + relojes desfasados.
# - 5min adelante: tolera skew de reloj cliente vs. server (NTP drift).
# Fuera de la ventana el server ignora el ts del cliente y usa now().
_GPS_TS_PAST_TOLERANCE_S = 24 * 60 * 60
_GPS_TS_FUTURE_TOLERANCE_S = 5 * 60


def _resolve_ping_timestamp(ts_raw: Any) -> datetime:
    """Convierte `ts` (Unix ms) del cliente a datetime UTC con validación.
    Si el ts está fuera de la ventana permitida, cae a _now() (fail-safe).
    """
    now_utc = _now()
    if not isinstance(ts_raw, (int, float)) or ts_raw <= 0:
        return now_utc
    try:
        ts_dt = datetime.fromtimestamp(ts_raw / 1000.0, tz=timezone.utc)
    except (OSError, OverflowError, ValueError):
        return now_utc
    delta_s = (now_utc - ts_dt).total_seconds()
    # delta_s > 0 → cliente en el pasado; delta_s < 0 → cliente en el futuro
    if delta_s > _GPS_TS_PAST_TOLERANCE_S:
        return now_utc  # demasiado viejo: probable replay o queue corrupta
    if delta_s < -_GPS_TS_FUTURE_TOLERANCE_S:
        return now_utc  # cliente adelantado: probable reloj mal ajustado
    return ts_dt


@rt_router.post("/gps/ping")
async def gps_ping(
    payload: Dict[str, Any],
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    """Officer broadcasts current location. Stored for live map + history.

    Acepta opcionalmente `ts` (Unix ms) del cliente para preservar el
    timestamp de CAPTURA original cuando el ping viene del fallback
    singular tras un batch fallido (backfill). Validado con guardrails
    anti-fraude/anti-replay — ver _resolve_ping_timestamp.
    """
    lat = payload.get("lat")
    lng = payload.get("lng")
    if lat is None or lng is None:
        raise HTTPException(status_code=400, detail="lat y lng requeridos")
    db = request.app.state.db
    # Cuota de GPS en vivo por tenant. Si el usuario YA está en el pool
    # activo, el helper deja pasar el ping (no se duplica la cuota).
    await enforce_gps_limit(db, user.empresa_id, user.user_id)
    ts_final = _resolve_ping_timestamp(payload.get("ts"))
    # Marcamos si el ping viene backfilled (offline queue singular flush).
    # El mapa live puede mostrar estos con visual diferenciado.
    is_backfilled = ts_final is not None and (_now() - ts_final).total_seconds() > 30
    doc = {
        "id": _uuid(),
        "empresa_id": user.empresa_id,
        "user_id": user.user_id,
        "role": user.role,
        "lat": float(lat),
        "lng": float(lng),
        "precision": payload.get("precision"),
        "velocidad": payload.get("velocidad"),
        "bateria": payload.get("bateria"),
        # Movement regime reported by the mobile app: "vehicle" |
        # "pedestrian" | "static_heartbeat". Useful for analytics and to
        # let the live map render different icons per state.
        "regime": payload.get("regime"),
        "timestamp": ts_final,
        # `queued=True` cuando el ping se envió desde la cola offline
        # con backfill (>30s de retraso vs. captura). Útil para historial.
        "queued": is_backfilled,
    }
    await db.gps_pings.insert_one(doc)
    # Audit-grade historical track for the provider/legal trail. We use a
    # GeoJSON Point so the collection supports geospatial queries
    # (within polygon, near a point, etc.) via the 2dsphere index built
    # at startup. Wrapped in try/except so an issue with the historial
    # never blocks the live-map ping.
    try:
        await db.historial_gps.insert_one({
            "usuario_id": user.user_id,
            "ubicacion": {
                "type": "Point",
                "coordinates": [float(lng), float(lat)],  # GeoJSON order: [lng, lat]
            },
            "fecha_hora": doc["timestamp"],
            # Lightweight context — keeps the document under ~250 bytes.
            "empresa_id": user.empresa_id,
            "regime": payload.get("regime"),
            # Fase 1 — telemetría GNSS completa por punto para
            # reconstrucción precisa de ruta + auditoría forense.
            # precision: accuracy horizontal (m) → radios dinámicos OSRM
            # velocidad: speed (m/s) → filtros de ruido
            # heading: rumbo 0-359° → bearings en OSRM Match (clave)
            # altitude / altitude_accuracy: altimetría auditable
            # mocked: spoofing detector (Android) → alerta de seguridad
            "precision": payload.get("precision"),
            "velocidad": payload.get("velocidad"),
            "heading": payload.get("heading"),
            "altitude": payload.get("altitude"),
            "altitude_accuracy": payload.get("altitude_accuracy"),
            "mocked": payload.get("mocked"),
            # Provider del SDK (ios-corelocation / android-fused) y origen
            # del rumbo (gnss=chip, derived=interpolado). Auditoría forense.
            "provider": payload.get("provider"),
            "heading_source": payload.get("heading_source"),
            # Marca coherente con el batch: True si el ping viene backfilled
            # desde la cola offline singular (>30s de retraso vs. captura).
            "queued": is_backfilled,
        })
    except Exception:
        logging.exception("historial_gps insert failed")
    doc.pop("_id", None)
    # ───── FASE 4+ · Detección de exceso de velocidad ─────
    # Si la empresa habilitó la alerta y este ping supera el umbral,
    # emitimos notificación al cargo "monitoreo/operaciones" con cooldown
    # de 5 min por usuario (anti-spam en autopistas). Totalmente opt-in:
    # empresas sin flota no ven ninguna notificación.
    try:
        await _check_exceso_velocidad(db, user, doc, lat, lng)
    except Exception:
        logging.exception("exceso_velocidad check falló")
    return {"ok": True, "id": doc["id"], "timestamp": doc["timestamp"].isoformat()}


# ============== BATCH PING (Offline-queue flush) ==============
#
# La app móvil acumula pings en una cola persistente cuando no hay red
# (Doze profundo, modo avión, zona muerta) y los reenvía aquí en bloque
# cuando vuelve la conexión. Beneficios vs N requests `/gps/ping`:
#   • 1 sola handshake TCP/TLS → 95% menos overhead en red lenta/Doze
#   • 1 sola validación de cuota → atómico
#   • `insert_many` en MongoDB → escritura optimizada
#   • Preserva el `ts` de captura original → línea temporal histórica
#     correcta (no se "aplastan" todos al timestamp del flush).
#
# Cap defensivo de MAX_BATCH=50 alineado con MAX_QUEUE del cliente
# (`backgroundTask.ts`). Pings sin lat/lng se descartan silenciosamente.
_MAX_GPS_BATCH = 50

@rt_router.post("/gps/ping/batch")
async def gps_ping_batch(
    payload: Dict[str, Any],
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    """Batch insertion de pings acumulados en cola offline del cliente."""
    pings = payload.get("pings")
    if not isinstance(pings, list) or len(pings) == 0:
        raise HTTPException(status_code=400, detail="pings (array) requerido")
    if len(pings) > _MAX_GPS_BATCH:
        # No fallamos hard — recortamos al cap. Cliente respeta el mismo
        # cap (MAX_QUEUE=50) así que este branch solo se gatilla en bugs.
        pings = pings[-_MAX_GPS_BATCH:]
    db = request.app.state.db
    # Cuota GPS UNA sola vez para todo el batch (no por ping).
    await enforce_gps_limit(db, user.empresa_id, user.user_id)

    live_docs: List[Dict[str, Any]] = []
    hist_docs: List[Dict[str, Any]] = []
    inserted = 0
    latest_ts: Optional[datetime] = None
    _now_dt = _now()

    for p in pings:
        if not isinstance(p, dict):
            continue
        lat = p.get("lat")
        lng = p.get("lng")
        if lat is None or lng is None:
            continue
        try:
            lat_f = float(lat)
            lng_f = float(lng)
        except (TypeError, ValueError):
            continue
        # Preservar timestamp de CAPTURA original cuando viene en el ping.
        # El cliente envía `ts` en ms epoch. Usamos el helper que aplica
        # los guardrails anti-replay/anti-fraude ([-24h, +5min]).
        ts_dt = _resolve_ping_timestamp(p.get("ts"))
        if latest_ts is None or ts_dt > latest_ts:
            latest_ts = ts_dt

        # ✅ FIX: `queued` ahora se decide POR-PING según la edad real
        # (age > 30s). Antes forzábamos `True` a todo el batch, lo que
        # etiquetaba falsamente como "offline" los pings enviados en
        # tiempo real por el pipeline nativo Kotlin (flushOfflineBatch
        # tras cada ping exitoso). El resultado eran puntos grises
        # dispersos en el mapa aunque el dispositivo tuviera red.
        is_backfilled = ts_dt is not None and (_now_dt - ts_dt).total_seconds() > 30

        live_docs.append({
            "id": _uuid(),
            "empresa_id": user.empresa_id,
            "user_id": user.user_id,
            "role": user.role,
            "lat": lat_f,
            "lng": lng_f,
            "precision": p.get("precision"),
            "velocidad": p.get("velocidad"),
            "bateria": p.get("bateria"),
            "regime": p.get("regime"),
            "timestamp": ts_dt,
            # Marcador útil para auditoría: True solo cuando el ping
            # viene realmente backfilled desde cola offline (>30s de
            # retraso vs. captura). El mapa live los pinta diferenciados.
            "queued": is_backfilled,
        })
        hist_docs.append({
            "usuario_id": user.user_id,
            "ubicacion": {"type": "Point", "coordinates": [lng_f, lat_f]},
            "fecha_hora": ts_dt,
            "empresa_id": user.empresa_id,
            "regime": p.get("regime"),
            "precision": p.get("precision"),
            "velocidad": p.get("velocidad"),
            "heading": p.get("heading"),
            "altitude": p.get("altitude"),
            "altitude_accuracy": p.get("altitude_accuracy"),
            "mocked": p.get("mocked"),
            "provider": p.get("provider"),
            "heading_source": p.get("heading_source"),
            "queued": is_backfilled,
        })
        inserted += 1

    if inserted == 0:
        raise HTTPException(status_code=400, detail="ningún ping válido (lat/lng requeridos)")

    # Inserciones bulk: 2 round-trips a Mongo en vez de 2*N. `ordered=False`
    # permite que un ping inválido no bloquee el resto (resiliencia).
    await db.gps_pings.insert_many(live_docs, ordered=False)
    try:
        await db.historial_gps.insert_many(hist_docs, ordered=False)
    except Exception:
        logging.exception("historial_gps batch insert failed")

    # ──────────────────────────────────────────────────────────────────
    # Iter 66 — Chequeo de exceso de velocidad TAMBIÉN en batch endpoint.
    # Antes el check solo corría en /gps/ping (singular). Si el guardia
    # perdía red 1-2 min en zona de mala cobertura, los pings con velocidad
    # real alta entraban por batch y nunca se disparaba la alerta al
    # supervisor. Ahora iteramos los pings "frescos" (<= 120 s de edad)
    # del batch y les corremos el mismo check. Pings viejos NO alertan
    # (evita avisos tardíos cuando un offline largo flushea de golpe).
    # ──────────────────────────────────────────────────────────────────
    # Iter 71 — Chequeo de exceso aplica a pings insertados en los últimos
    # 30 min (antes 120 s). Motivo: si el guardia venía ONLINE+OFFLINE
    # alternando (zona montañosa, saldo bajo) y viajó a 80 km/h durante
    # 5-20 min sin red, al reconectar su cola nativa flushea como batch.
    # Con la ventana vieja (120 s) esos pings se consideraban "viejos"
    # y la alerta nunca disparaba, aunque el exceso fuera REAL y fresco
    # (menos de 30 min). Con 30 min cubrimos el caso típico de "zona
    # ciega en carretera" sin backfill de días históricos. El cooldown
    # de 5 min por user_id en _check_exceso_velocidad evita spam.
    # ──────────────────────────────────────────────────────────────────
    try:
        for i, doc in enumerate(live_docs):
            if doc.get("timestamp") is None:
                continue
            age_s = (_now_dt - doc["timestamp"]).total_seconds()
            if age_s > 1800:
                continue
            await _check_exceso_velocidad(
                db, user, doc, float(doc["lat"]), float(doc["lng"])
            )
    except Exception:
        logging.exception("exceso_velocidad batch check falló")

    return {
        "ok": True,
        "inserted": inserted,
        "skipped": len(pings) - inserted,
        "latest_timestamp": (latest_ts.isoformat() if latest_ts else None),
    }


@rt_router.post("/gps/off")
async def gps_off(
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    """Officer stops sharing GPS. Inserts a marker so the live map drops
    them right away, AND persists an `authoritative` flag on the user doc
    so that late-arriving pings (heartbeat/wake de Kotlin con stop lento
    en Redmi/MIUI) no reactivan el marker.
    """
    db = request.app.state.db
    now = _now()
    await db.gps_pings.insert_one({
        "id": _uuid(),
        "empresa_id": user.empresa_id,
        "user_id": user.user_id,
        "role": user.role,
        "off": True,
        "timestamp": now,
    })
    # Iter 68 — Flag autoritativo "no está compartiendo".
    # El marker se oculta hasta que vuelva a pulsar "compartir" (que
    # hará POST /gps/on → pone gps_sharing=True + timestamp). Entre
    # ambos eventos, cualquier ping entrante se ignora en /gps/active.
    await db.usuarios.update_one(
        {"id": user.user_id, "empresa_id": user.empresa_id},
        {"$set": {"gps_sharing": False, "gps_off_at": now}},
    )
    return {"ok": True}


@rt_router.post("/gps/on")
async def gps_on(
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    """Officer resumes sharing — flips the authoritative flag so the live
    map starts honoring their pings again. Idempotent.
    
    Iter 70 — Gate por franja horaria del turno:
      Para rol `agente_seguridad`, validamos que la hora LOCAL del tenant
      esté dentro de la ventana [hora_inicio - 15 min, hora_fin + 30 min]
      del turno de su asignación vigente. Fuera de esa ventana el toggle
      "Compartir ubicación" responde 400 con un mensaje que indica
      cuándo podrá activarlo.
    
      Grace periods (sensibles, no configurables aún):
        • 15 min antes del inicio → permitir llegada temprana al puesto.
        • 30 min después del fin   → permitir cierre de bitácora/handoff.
    
      Roles no-guardia (supervisor, monitoreo, admin, etc.) pueden
      compartir SIN gate horario — su acceso está controlado por
      `gps_roles_permitidos` del tenant.
    
      Casos open (permitir aunque falle la validación):
        • Asignación sin `turno_id` (legacy).
        • `turno_id` inválido / turno borrado.
        • Horarios con formato corrupto (no parseables).
        • Falla al leer timezone del tenant.
      Preferimos fail-open para no bloquear al guardia por un bug de
      catálogo; el admin puede corregir el catálogo sin dejar a nadie
      sin poder patrullar.
    """
    db = request.app.state.db
    if (user.role or "") == "agente_seguridad":
        allowed, err = await _check_turno_horario(db, user)
        if not allowed:
            raise HTTPException(status_code=400, detail=err)
    await db.usuarios.update_one(
        {"id": user.user_id, "empresa_id": user.empresa_id},
        {"$set": {"gps_sharing": True, "gps_on_at": _now()}},
    )
    return {"ok": True}


# Grace periods del gate horario (ver _check_turno_horario).
_GPS_ON_GRACE_BEFORE_MIN = 15
_GPS_ON_GRACE_AFTER_MIN = 30


async def _turno_vigente_para_user(db, empresa_id: str, user_id: str) -> bool:
    """Iter 78 (follow-up) — ¿El guardia tiene turno operativo VIGENTE AHORA?

    Reglas:
      1. Existe una asignación habilitada con `fecha <= hoy <= fecha_fin`.
      2. HOY es día laborable según `is_working_day` (para turnos 24h
         aplica día-por-medio; para turnos <24h todo el rango es laboral).
      3. La hora LOCAL del tenant cae dentro de la ventana
         [hora_inicio - 15min, hora_fin + 5min] del turno (si es 24h o
         nocturno, considera que la ventana puede cruzar medianoche).

    Se usa desde `/gps/active` para OCULTAR markers de guardias cuyo
    turno ya terminó (día de descanso, horas fuera de franja, asignación
    vencida) pero cuyo `gps_sharing` quedó colgado porque el cliente
    nunca llegó a ejecutar `/gps/off` o `/auth/field-logout` (app matada
    por el SO, pérdida de red al momento del logout, etc.).

    Fail-open: cualquier excepción deja el marker visible (no romper por
    fallos transitorios de DB).
    """
    try:
        from asignacion_patron import is_working_day
        tz = await get_tenant_tz(db, empresa_id)
        now_local = now_in_tenant(tz)
        hoy = now_local.strftime("%Y-%m-%d")
        asign = await db.asignaciones.find_one(
            {
                "empresa_id": empresa_id,
                "oficial_id": user_id,
                "fecha": {"$lte": hoy},
                "$or": [
                    {"fecha_fin": {"$gte": hoy}},
                    {"fecha_fin": {"$in": [None, ""]}, "fecha": hoy},
                ],
                "habilitado": True,
                "deleted_at": None,
            },
            {"_id": 0, "turno_id": 1, "fecha": 1, "fecha_fin": 1},
        )
        if not asign:
            return False
        turno_id = asign.get("turno_id")
        if not turno_id:
            # Asignación legacy sin turno → fail-open (igual que /gps/on).
            return True
        turno = await db.turnos.find_one(
            {"id": turno_id, "empresa_id": empresa_id, "deleted_at": None},
            {"_id": 0, "hora_inicio": 1, "hora_fin": 1, "duracion_horas": 1,
             "cruza_medianoche": 1, "nombre": 1},
        )
        if not turno:
            return True  # fail-open
        # Gate 1 — ¿Hoy es día laborable según el patrón?
        # Turnos 24h: día-por-medio desde fecha_inicio de la asignación.
        try:
            if not is_working_day(asign, turno, hoy):
                # Para turnos 24h en día de descanso, puede que la ventana
                # del turno de AYER todavía esté cruzando medianoche hacia
                # hoy (ej. turno 24h 06:00→06:00 iniciado ayer, aún corre
                # hasta hoy 06:00 + 5min de gracia). Si AYER fue laborable
                # y now_local está antes del fin+gracia de ese bloque,
                # mantener visible.
                try:
                    from datetime import timedelta
                    ayer = (now_local.date() - timedelta(days=1)).isoformat()
                    if is_working_day(asign, turno, ayer):
                        hf = turno.get("hora_fin") or ""
                        hf_h, hf_m = [int(x) for x in hf.split(":")]
                        fin_ayer = now_local.replace(hour=hf_h, minute=hf_m, second=0, microsecond=0)
                        # Si el turno es 24h o nocturno, fin es HOY.
                        # +5 min de gracia ya ejercida en field-logout.
                        if now_local <= fin_ayer + timedelta(minutes=5):
                            return True
                except Exception:
                    pass
                return False
        except Exception:
            pass
        # Gate 2 — ¿La hora local cae dentro de la franja del turno?
        try:
            from datetime import timedelta
            hora_inicio = turno.get("hora_inicio") or ""
            hora_fin = turno.get("hora_fin") or ""
            hi_h, hi_m = [int(x) for x in hora_inicio.split(":")]
            hf_h, hf_m = [int(x) for x in hora_fin.split(":")]
            today0 = now_local.replace(hour=0, minute=0, second=0, microsecond=0)
            start_dt = today0.replace(hour=hi_h, minute=hi_m)
            end_dt = today0.replace(hour=hf_h, minute=hf_m)
            cruza = bool(turno.get("cruza_medianoche")) or (end_dt <= start_dt)
            if cruza:
                # Turno cruza medianoche o es 24h: ventana HOY hi → MAÑANA hf.
                w_start = start_dt - timedelta(minutes=15)
                w_end = (end_dt + timedelta(days=1)) + timedelta(minutes=5)
            else:
                w_start = start_dt - timedelta(minutes=15)
                w_end = end_dt + timedelta(minutes=5)
            return w_start <= now_local <= w_end
        except Exception:
            # Si falla el parseo de horas → fail-open.
            return True
    except Exception:
        return True


async def _check_turno_horario(db, user: CurrentUser) -> tuple[bool, str]:
    """Valida que la hora local del tenant caiga dentro de la ventana
    [hora_inicio - 15min, hora_fin + 30min] del turno asignado hoy.
    
    Returns (allowed, error_message). Si allowed=True, el segundo valor
    es irrelevante. Si allowed=False, es un mensaje humano para mostrar
    al guardia ("Tu turno inicia a las 06:00. Faltan 45 min.").
    
    Fail-open: cualquier excepción o dato faltante → permite compartir.
    """
    try:
        tz = await get_tenant_tz(db, user.empresa_id)
        now_local = now_in_tenant(tz)
        fecha_hoy = now_local.strftime("%Y-%m-%d")
        # Buscamos la asignación operativa del día. La misma lógica que
        # /guard/session/start pero sólo para resolver el turno.
        asign = await db.asignaciones.find_one(
            {
                "empresa_id": user.empresa_id,
                "oficial_id": user.user_id,
                "fecha": {"$lte": fecha_hoy},
                "$or": [
                    {"fecha_fin": {"$gte": fecha_hoy}},
                    {"fecha_fin": {"$in": [None, ""]}, "fecha": fecha_hoy},
                ],
                "habilitado": True,
                "deleted_at": None,
            },
            {"_id": 0, "turno_id": 1},
        )
        if not asign:
            # Sin asignación: /guard/session/start ya bloquea. Aquí
            # devolvemos un mensaje coherente aunque técnicamente el
            # error llegará al guardia desde otro endpoint primero.
            return False, (
                "No tenés una asignación operativa para hoy. "
                "Contactá a tu supervisor."
            )
        turno_id = asign.get("turno_id")
        if not turno_id:
            # Asignación legacy sin turno → fail-open (permitir).
            return True, ""
        turno = await db.turnos.find_one(
            {"id": turno_id, "empresa_id": user.empresa_id, "deleted_at": None},
            {"_id": 0, "hora_inicio": 1, "hora_fin": 1, "cruza_medianoche": 1, "nombre": 1},
        )
        if not turno:
            return True, ""  # fail-open
        hora_inicio = turno.get("hora_inicio") or ""
        hora_fin = turno.get("hora_fin") or ""
        cruza = bool(turno.get("cruza_medianoche"))
        # Parsear HH:MM. Si falla → fail-open.
        try:
            hi_h, hi_m = [int(x) for x in hora_inicio.split(":")]
            hf_h, hf_m = [int(x) for x in hora_fin.split(":")]
        except Exception:
            return True, ""
        # Construir los bordes del turno en la zona local del tenant.
        today_local = now_local.replace(hour=0, minute=0, second=0, microsecond=0)
        start_dt = today_local.replace(hour=hi_h, minute=hi_m)
        end_dt = today_local.replace(hour=hf_h, minute=hf_m)
        # Nocturno (cruza medianoche o hora_fin <= hora_inicio en HH:MM).
        if cruza or end_dt <= start_dt:
            # Dos interpretaciones posibles para "fin":
            #   (a) end_dt es MAÑANA (el turno empezó ayer y termina hoy).
            #   (b) end_dt es MAÑANA (el turno empieza hoy y termina mañana).
            # Chequeamos las DOS ventanas para cubrir ambos casos.
            # Ventana 1: start=HOY hi, end=MAÑANA hf.
            w1_start = start_dt - timedelta(minutes=_GPS_ON_GRACE_BEFORE_MIN)
            w1_end = (end_dt + timedelta(days=1)) + timedelta(minutes=_GPS_ON_GRACE_AFTER_MIN)
            # Ventana 2: start=AYER hi, end=HOY hf.
            w2_start = (start_dt - timedelta(days=1)) - timedelta(minutes=_GPS_ON_GRACE_BEFORE_MIN)
            w2_end = end_dt + timedelta(minutes=_GPS_ON_GRACE_AFTER_MIN)
            if w1_start <= now_local <= w1_end or w2_start <= now_local <= w2_end:
                return True, ""
            # Fuera de ambas → el inicio relevante es w1_start (más cercano a hoy futuro).
            delta = w1_start - now_local
            delta_min = int(delta.total_seconds() / 60)
            if delta_min < 0:
                return False, (
                    f"Tu turno '{turno.get('nombre') or ''}' terminó a las {hora_fin}. "
                    "Pedile autorización a tu supervisor si necesitás compartir fuera de horario."
                )
            if delta_min < 60:
                return False, (
                    f"Tu turno '{turno.get('nombre') or ''}' inicia a las {hora_inicio}. "
                    f"Podrás activar compartir en {delta_min} min."
                )
            h, m = divmod(delta_min, 60)
            return False, (
                f"Tu turno '{turno.get('nombre') or ''}' inicia a las {hora_inicio}. "
                f"Aún faltan {h}h {m}min."
            )
        # Diurno (no cruza medianoche).
        w_start = start_dt - timedelta(minutes=_GPS_ON_GRACE_BEFORE_MIN)
        w_end = end_dt + timedelta(minutes=_GPS_ON_GRACE_AFTER_MIN)
        if w_start <= now_local <= w_end:
            return True, ""
        if now_local < w_start:
            delta = w_start - now_local
            delta_min = int(delta.total_seconds() / 60)
            if delta_min < 60:
                return False, (
                    f"Tu turno '{turno.get('nombre') or ''}' inicia a las {hora_inicio}. "
                    f"Podrás activar compartir en {delta_min} min."
                )
            h, m = divmod(delta_min, 60)
            return False, (
                f"Tu turno '{turno.get('nombre') or ''}' inicia a las {hora_inicio}. "
                f"Aún faltan {h}h {m}min."
            )
        # Después del fin.
        return False, (
            f"Tu turno '{turno.get('nombre') or ''}' terminó a las {hora_fin}. "
            "Pedile autorización a tu supervisor si necesitás compartir fuera de horario."
        )
    except Exception:
        logging.exception("[_check_turno_horario] falla — fail-open")
        return True, ""


# ───── Iter 60 — ¿Este usuario puede usar "Compartir ubicación"? ──────
@rt_router.get("/gps/can-share")
async def gps_can_share(
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    """Devuelve si el usuario actual tiene permiso para compartir ubicación.
    Regla:
      • Guardias (agente_seguridad) SIEMPRE pueden.
      • Otros roles: solo si están listados en settings.gps_roles_permitidos.
    El frontend lee este flag para mostrar/ocultar el toggle en su dashboard.
    """
    role = user.role or ""
    if role == "agente_seguridad":
        return {"allowed": True, "role": role}
    try:
        import notifications_service as ns
        db = request.app.state.db
        settings = await ns.get_settings(db, user.empresa_id)
        permitidos = settings.get("gps_roles_permitidos", ["agente_seguridad"])
        return {"allowed": role in permitidos, "role": role}
    except Exception:
        # Fail-closed: si falla la lectura de settings, NO permitir
        # (menos invasivo que permitir por error).
        return {"allowed": False, "role": role}



@rt_router.get("/gps/active")
async def gps_active(
    request: Request,
    minutes: int = 1440,
    user: CurrentUser = Depends(get_current_user),
):
    """Admin view: latest position for each officer whose GPS está compartiendo.

    Iter 74 — El marker NO desaparece nunca mientras `gps_sharing=True`.
    Antes el default era 10 min: si un guardia quedaba estático en una zona
    con baja señal o el FGS pausaba pings, su marker se caía del aggregate.
    Ahora la autoridad final es el flag `user.gps_sharing` — mostramos el
    último ping conocido sin importar su antigüedad, y el frontend usa
    `stale_seconds` para pintar el estado "Sin señal" visual cuando el
    último ping es muy viejo. Un `/gps/off` o logout ponen el flag en false
    y el marker SÍ se oculta inmediatamente.
    """
    db = request.app.state.db
    cutoff = datetime.now(timezone.utc) - timedelta(minutes=minutes)
    match: Dict[str, Any] = {"timestamp": {"$gte": cutoff}}
    if user.role != "super_admin":
        match["empresa_id"] = user.empresa_id
    pipeline = [
        {"$match": match},
        {"$sort": {"timestamp": -1}},
        {
            "$group": {
                "_id": "$user_id",
                "last": {"$first": "$$ROOT"},
            }
        },
    ]
    items = []
    active_user_ids: List[str] = []
    async for row in db.gps_pings.aggregate(pipeline):
        last = row["last"]
        last.pop("_id", None)
        # Drop officers whose latest record is an "off" marker, or whose
        # latest ping declared `regime: "offline"` (fallback path used by
        # the mobile app when /gps/off is unreachable — see GuardScreen
        # toggle flow). Both must hide the marker immediately, without
        # waiting for the inactivity window.
        if last.get("off") is True or last.get("regime") == "offline":
            continue
        # Iter 78 — Fix ① Filtro de precisión.
        # Si el ping más reciente tiene precisión > 30m (típicamente
        # fallback a torres cuando el chip no tiene buen GPS ni WiFi
        # reciente), es la causa principal de "saltos a casas/predios".
        # Preferimos un ping anterior reciente con buena precisión y
        # substituimos SOLO lat/lng/precision, dejando timestamp intacto
        # para que el cálculo de stale/sin-señal siga siendo correcto.
        try:
            prec = last.get("precision")
            if prec is not None and float(prec) > _MAX_ACCEPTABLE_PRECISION_M:
                cur_ts = last.get("timestamp")
                if cur_ts is not None:
                    better = await db.gps_pings.find_one(
                        {
                            "user_id": last["user_id"],
                            "timestamp": {
                                "$gte": cur_ts - timedelta(seconds=_MAX_PRECISION_FALLBACK_AGE_S),
                                "$lte": cur_ts,
                            },
                            "precision": {"$lte": _MAX_ACCEPTABLE_PRECISION_M, "$gt": 0},
                        },
                        {"_id": 0, "lat": 1, "lng": 1, "precision": 1},
                        sort=[("timestamp", -1)],
                    )
                    # Iter 78 (follow-up) — Si NO hay fallback reciente
                    # dentro de los últimos 15 s, NO sustituimos: preferimos
                    # mostrar la coord fresca con precisión regular antes
                    # que una coord vieja. El marker debe seguir al vehículo
                    # en vivo, no quedarse atrás.
                    if better and better.get("lat") is not None and better.get("lng") is not None:
                        last["lat"] = better["lat"]
                        last["lng"] = better["lng"]
                        last["precision"] = better.get("precision")
                        last["precision_filtered"] = True  # auditoría
        except Exception:
            # Filtro best-effort: si falla, usamos el ping original.
            pass
        # Iter 68 — Autoridad final: user.gps_sharing.
        # Si el guardia hizo "off" explícito, SU FLAG queda en False
        # hasta un nuevo "on". Pings posteriores (heartbeats de Kotlin
        # mal muerto en Redmi/MIUI) NO reactivan el marker. Esto es la
        # única garantía 100% contra marker-zombie.
        # enrich with officer name + last known device (for super_admin UI)
        u = await db.usuarios.find_one(
            {"id": last["user_id"]},
            {"_id": 0, "nombre": 1, "codigo_empleado": 1, "last_device": 1, "role": 1, "gps_sharing": 1, "gps_off_at": 1, "gps_on_at": 1},
        )
        if u:
            # Iter 68 — Autoridad final: user.gps_sharing.
            # Si el guardia hizo "off" explícito, SU FLAG queda en False
            # hasta un nuevo "on" EXPLICITO del usuario. Pings posteriores
            # (heartbeats del FGS Kotlin tardando en morir en Redmi/MIUI)
            # NO reactivan el marker. Esto es la única garantía 100% contra
            # marker-zombie.
            #
            # Iter 70 — REVERTIDO el auto-rearme. Rompía el apagado real:
            # cuando el guardia tocaba OFF, el Kotlin FGS tardaba 30-60 s
            # en apagarse del todo y sus pings zombis tenían timestamp
            # POSTERIOR a gps_off_at → el auto-rearme los interpretaba
            # como "el usuario volvió a prender" y lo re-mostraba. Si
            # /gps/on realmente falla, el usuario verá el botón gris y
            # puede tocar on/off de nuevo. Mejor fallar visible que
            # romper el apagado explícito.
            # Iter 68/77 — Autoridad final: `gps_sharing` + comparación de
            # timestamps como safety net. El guard histórico solo ocultaba
            # si el flag era exactamente False. Caso visto en prod:
            # /gps/off perdió la respuesta de red → flag quedó True pero
            # el user SÍ tocó "Dejar de compartir" (gps_off_at se seteó
            # en un intento anterior). También legacy users sin el flag.
            # Fix: ocultar si alguna de estas evidencias de OFF existe:
            #   a) gps_sharing es explícitamente False, o
            #   b) gps_off_at es más reciente que gps_on_at
            #      (el último evento registrado del user fue un OFF).
            gps_sharing = u.get("gps_sharing")
            if gps_sharing is False:
                continue
            gps_on_at = u.get("gps_on_at")
            gps_off_at = u.get("gps_off_at")
            if gps_off_at is not None:
                if gps_on_at is None or gps_off_at > gps_on_at:
                    # Último evento conocido del user = OFF → ocultar aunque
                    # el flag esté True por algún bug de persistencia.
                    continue
            # Iter 78 (follow-up) — Si el guardia es `agente_seguridad` y
            # ya NO tiene asignación operativa vigente (turno terminó, día
            # de descanso, etc.) pero `gps_sharing` quedó colgado porque
            # nunca ejecutó /gps/off o /auth/field-logout (app matada por
            # el SO, logout sin red, APK muerto en MIUI), apagamos el flag
            # y lo sacamos del mapa. Fail-open: si _turno_vigente_para_user
            # falla, mantenemos el marker.
            if (u.get("role") or "") == "agente_seguridad":
                try:
                    if not await _turno_vigente_para_user(
                        db, last.get("empresa_id") or user.empresa_id, last["user_id"]
                    ):
                        # Persistimos el apagado para que no recomputemos
                        # cada 5s y para que /auth/field-logout + bitácora
                        # queden coherentes si el user vuelve a entrar.
                        try:
                            await db.usuarios.update_one(
                                {"id": last["user_id"]},
                                {"$set": {
                                    "gps_sharing": False,
                                    "gps_off_at": datetime.now(timezone.utc),
                                }},
                            )
                        except Exception:
                            pass
                        # Iter 78 (follow-up) — Dejar evidencia en bitácora
                        # de que el cierre fue server-side "fuera de patrón"
                        # (el guardia nunca tocó logout, la app se murió).
                        # Idempotente — `mark_shift_end` ya chequea si hay
                        # una "Finaliza turno" en el día. Sin bloquear si
                        # falla.
                        try:
                            full_user = await db.usuarios.find_one(
                                {"id": last["user_id"], "deleted_at": None},
                                {"_id": 0},
                            )
                            if full_user:
                                from attendance import mark_shift_end
                                await mark_shift_end(
                                    db, full_user, origen="sistema_fuera_patron"
                                )
                        except Exception:
                            pass
                        # Insertar ping "off" de auditoría.
                        try:
                            import uuid as _uuid_mod
                            await db.gps_pings.insert_one({
                                "id": str(_uuid_mod.uuid4()),
                                "empresa_id": last.get("empresa_id") or user.empresa_id,
                                "user_id": last["user_id"],
                                "role": u.get("role"),
                                "off": True,
                                "origen_off": "sistema_fuera_patron",
                                "timestamp": datetime.now(timezone.utc),
                            })
                        except Exception:
                            pass
                        continue
                except Exception:
                    pass
            last["nombre"] = u.get("nombre")
            last["codigo_empleado"] = u.get("codigo_empleado")
            # Rol del usuario → el frontend pinta un marker distinto para
            # supervisor / vendedor / monitoreo vs agente_seguridad. Operaciones
            # distingue a primera vista quién es guardia vs resto.
            last["role"] = u.get("role") or ""
            # last_device only surfaces to super_admin (frontend RBAC).
            # Sent to all admins to avoid extra branching; frontend gates the display.
            if u.get("last_device"):
                last["last_device"] = u["last_device"]
        # ──────────────────────────────────────────────────────────────
        # Iter 66 — Enriquecimiento de VELOCIDAD para el mapa en vivo.
        # Algunos chips GNSS (típicos de gamas medias/bajas y ciertos
        # Qualcomm viejos) NO exponen Location.hasSpeed()=true aunque
        # haya fix válido. Resultado: el marker nunca muestra velocidad
        # aunque esté corriendo. Para dar paridad entre dispositivos:
        #   1. Si el ping actual tiene velocidad > 0 → usar esa.
        #   2. Si es null o 0 → calcular por distancia vs. ping previo
        #      (ventana 5-120 s, min 25 m para evitar jitter).
        #   3. Si nada da → dejar null (el frontend lo muestra como "—").
        # ──────────────────────────────────────────────────────────────
        vel_ms = last.get("velocidad")
        if vel_ms is None or vel_ms <= 0:
            try:
                cur_ts = last.get("timestamp") if isinstance(last.get("timestamp"), datetime) else None
                if cur_ts is not None:
                    # Iter 70 — Estrategia robusta de detección de movimiento:
                    # Buscamos TODOS los pings del guardia en los últimos
                    # 120 s y elegimos el que MAXIMIZA la distancia respecto
                    # al ping actual. Así, aunque el guardia camine lento
                    # (0.5-1 m/s) y entre pings consecutivos solo haya 5 m
                    # de desplazamiento, acumulando 60-90 s obtenemos 30-60 m
                    # → detección confiable del régimen "en movimiento".
                    #
                    # Antes: solo comparábamos con el ping ANTERIOR (30 s).
                    # Con pings cada 30 s y caminata lenta, delta era ~5-10 m
                    # → bajo el umbral → marker se quedaba en "reposo" aunque
                    # el guardia caminara varias cuadras.
                    cur_lat = float(last["lat"]); cur_lng = float(last["lng"])
                    best_dist = 0.0
                    best_dt = 0.0
                    async for prev in db.gps_pings.find(
                        {
                            "empresa_id": last.get("empresa_id"),
                            "user_id": last.get("user_id"),
                            "timestamp": {"$lt": cur_ts, "$gte": cur_ts - timedelta(seconds=120)},
                        },
                        {"_id": 0, "lat": 1, "lng": 1, "timestamp": 1},
                        sort=[("timestamp", -1)],
                        limit=8,
                    ):
                        dt_s = (cur_ts - prev["timestamp"]).total_seconds()
                        if not (5.0 <= dt_s <= 120.0):
                            continue
                        d = _haversine_m(
                            float(prev["lat"]), float(prev["lng"]),
                            cur_lat, cur_lng,
                        )
                        if d > best_dist:
                            best_dist = d
                            best_dt = dt_s
                    # Umbral ajustado: 8 m en el PAR que maximiza la distancia.
                    # Con la nueva estrategia (hasta 8 pings) una caminata
                    # de 0.5 m/s por 60 s = 30 m → bien por encima del umbral.
                    if best_dist >= 8.0 and best_dt > 0:
                        vel_ms = best_dist / best_dt
                        last["velocidad"] = vel_ms
                        last["velocidad_source"] = "distance"
            except Exception:
                logging.exception("fallback velocidad live map falló")
        # ──────────────────────────────────────────────────────────────
        # Iter 71 — "Estático de verdad" con gracia de 15 min.
        # Buscamos el ping MÁS RECIENTE del guardia en los últimos 25 min
        # que esté a >= 20 m de la posición actual. Ese es el "último
        # momento de movimiento real". La diferencia entre AHORA y ese
        # momento = cuánto tiempo lleva verdaderamente estático.
        # Si nunca encontramos un ping lejano en 25 min → asumimos 25 min
        # estático (suficiente para el umbral de 15 min).
        # Si no hay pings previos (sesión recién empezada) → 0 min →
        # frontend lo tratará como "En línea" por defecto, evitando el
        # falso "Reposo" al inicio del turno.
        last["static_since_min"] = 0
        try:
            cur_ts = last.get("timestamp") if isinstance(last.get("timestamp"), datetime) else None
            if cur_ts is not None:
                cur_lat = float(last["lat"]); cur_lng = float(last["lng"])
                found_far_at = None
                oldest_near_ts = None  # ping más viejo DENTRO del radio
                async for prev in db.gps_pings.find(
                    {
                        "empresa_id": last.get("empresa_id"),
                        "user_id": last.get("user_id"),
                        "timestamp": {"$lt": cur_ts, "$gte": cur_ts - timedelta(minutes=25)},
                    },
                    {"_id": 0, "lat": 1, "lng": 1, "timestamp": 1},
                    sort=[("timestamp", -1)],  # más recientes primero
                ):
                    d = _haversine_m(
                        float(prev["lat"]), float(prev["lng"]),
                        cur_lat, cur_lng,
                    )
                    if d >= 20.0:
                        found_far_at = prev["timestamp"]
                        break
                    # ping dentro del radio — tracker del más antiguo
                    oldest_near_ts = prev["timestamp"]
                if found_far_at is not None:
                    # Hubo movimiento real → tiempo estático = tiempo desde ese ping lejano.
                    last["static_since_min"] = int(
                        (cur_ts - found_far_at).total_seconds() / 60
                    )
                elif oldest_near_ts is not None:
                    # Todos los pings previos están cerca → estático ≈ tiempo
                    # desde el ping más viejo que tenemos. Al iniciar compartir,
                    # el ping más viejo es muy reciente → ~0 min → "En línea".
                    # Solo tras llevar >15 min sin moverse llegará al umbral.
                    last["static_since_min"] = int(
                        (cur_ts - oldest_near_ts).total_seconds() / 60
                    )
                # else: no hubo pings previos — dejamos 0 (en_linea default).
        except Exception:
            logging.exception("fallback static_since_min falló")
        # Iter 66 — Bandera de EXCESO para el mapa pintar en rojo.
        # Lee el umbral de settings del tenant una sola vez (cacheado
        # en notifications_service). Pasa a false si la empresa tiene
        # la alerta deshabilitada (no queremos pins rojos arbitrarios).
        try:
            import notifications_service as ns
            settings = await ns.get_settings(db, last.get("empresa_id"))
            if settings.get("velocidad_max_habilitado") and vel_ms is not None and vel_ms > 0:
                umbral_kmh = int(settings.get("velocidad_max_kmh") or 80)
                kmh = vel_ms * 3.6
                last["exceso_velocidad"] = kmh >= umbral_kmh
                last["umbral_kmh"] = umbral_kmh
        except Exception:
            logging.exception("flag exceso_velocidad falló")
        # serialize timestamp
        if isinstance(last.get("timestamp"), datetime):
            last["timestamp"] = last["timestamp"].isoformat()
        items.append(last)
        active_user_ids.append(last["user_id"])

    # ──────────────────────────────────────────────────────────────────
    # Iter 78 — Fix ② OSRM Map Matching sobre trayectoria.
    # Para markers EN MOVIMIENTO con suficiente historial reciente,
    # usamos `/match` en lugar de `/nearest` → elimina saltos a calles
    # paralelas en autopistas. Los pines que falló (<3 pings de contexto,
    # OSRM timeout, ruta incoherente) caen al snap individual tradicional
    # abajo. 100% retrocompatible.
    # ──────────────────────────────────────────────────────────────────
    matched_indices: set = set()
    try:
        import asyncio as _asyncio
        match_targets_idx: List[int] = []
        match_coros = []
        now_ts_utc = datetime.now(timezone.utc)
        for i, it in enumerate(items):
            vel = it.get("velocidad")
            if not (isinstance(vel, (int, float)) and vel > 1.0):
                continue
            ts_str = it.get("timestamp")
            if ts_str:
                try:
                    ts_dt = datetime.fromisoformat(ts_str)
                    if (now_ts_utc - ts_dt).total_seconds() > 120:
                        continue
                except Exception:
                    pass
            user_id = it.get("user_id")
            if not user_id:
                continue
            # Traer últimos 8 pings con buena precisión (orden ASC)
            try:
                cur_ts_dt = ts_dt if 'ts_dt' in dir() else now_ts_utc
            except Exception:
                cur_ts_dt = now_ts_utc
            try:
                window_from = cur_ts_dt - timedelta(minutes=3)
                traj_cursor = db.gps_pings.find(
                    {
                        "user_id": user_id,
                        "timestamp": {"$gte": window_from, "$lte": cur_ts_dt},
                        "precision": {"$gt": 0, "$lte": _MAX_ACCEPTABLE_PRECISION_M},
                    },
                    {"_id": 0, "lat": 1, "lng": 1, "precision": 1, "timestamp": 1},
                ).sort("timestamp", 1).limit(8)
                traj = [p async for p in traj_cursor]
                if len(traj) < 3:
                    continue
                match_targets_idx.append(i)
                match_coros.append(_match_last_point(traj))
            except Exception:
                continue
        if match_coros:
            results = await _asyncio.gather(*match_coros, return_exceptions=True)
            for idx, res in zip(match_targets_idx, results):
                if isinstance(res, Exception) or res is None:
                    continue
                mlat, mlng = res
                it = items[idx]
                it["lat_raw"] = it.get("lat_raw") or it["lat"]
                it["lng_raw"] = it.get("lng_raw") or it["lng"]
                it["lat"] = mlat
                it["lng"] = mlng
                it["matched"] = True  # auditoría
                matched_indices.add(idx)
    except Exception:
        logging.exception("OSRM match /gps/active falló (non-fatal, fallback a snap)")

    # ──────────────────────────────────────────────────────────────────
    # Iter 67 — Road snapping para markers EN MOVIMIENTO (Waze-like).
    # Snapeamos la coord a la calle más cercana si:
    #   - velocidad > 1 m/s (en movimiento — snap en quietud es engañoso)
    #   - está activo (no stale): el ping es reciente y relevante
    #   - OSRM responde en <1.5s (si no, fallback a coord original)
    # Procesamos todos los markers EN PARALELO vía asyncio.gather.
    # ──────────────────────────────────────────────────────────────────
    try:
        import asyncio as _asyncio
        snap_targets_idx: List[int] = []
        snap_coros = []
        now_ts_utc = datetime.now(timezone.utc)
        for i, it in enumerate(items):
            # Iter 78 — Si OSRM Match ya procesó este marker arriba,
            # saltamos el snap individual para no doble-procesar.
            if i in matched_indices:
                continue
            vel = it.get("velocidad")
            if not (isinstance(vel, (int, float)) and vel > 1.0):
                continue
            ts_str = it.get("timestamp")
            if ts_str:
                try:
                    ts_dt = datetime.fromisoformat(ts_str)
                    if (now_ts_utc - ts_dt).total_seconds() > 120:
                        continue  # stale → sin sentido snapear
                except Exception:
                    pass
            lat_i = it.get("lat"); lng_i = it.get("lng")
            if lat_i is None or lng_i is None:
                continue
            snap_targets_idx.append(i)
            snap_coros.append(_snap_to_road(float(lat_i), float(lng_i)))
        if snap_coros:
            results = await _asyncio.gather(*snap_coros, return_exceptions=True)
            for idx, res in zip(snap_targets_idx, results):
                if isinstance(res, Exception) or res is None:
                    continue
                snapped_lat, snapped_lng, dist_m = res
                it = items[idx]
                it["lat_raw"] = it["lat"]
                it["lng_raw"] = it["lng"]
                it["lat"] = snapped_lat
                it["lng"] = snapped_lng
                it["snap_distance_m"] = round(dist_m, 1)
    except Exception:
        logging.exception("road snapping /gps/active falló (non-fatal)")

    # SIX SIGMA — Enriquecer con la selfie de "Inicia turno" (último 24h)
    # ------------------------------------------------------------------
    # El operador de PWA distingue guardias de un vistazo por su foto.
    # Buscamos, por cada oficial activo, el ÚLTIMO registro de bitácora
    # que describa "Inicia turno" y contenga `evidencia_base64` en las
    # últimas 24 horas — coincide con la ventana operativa del turno.
    # La query es indexada por oficial_id+created_at y sólo trae el
    # campo evidencia_base64 (proyección estricta) para minimizar payload.
    if active_user_ids:
        selfie_cutoff = datetime.now(timezone.utc) - timedelta(hours=24)
        # Un aggregate único agrupado por oficial_id → última selfie.
        selfie_pipeline = [
            {
                "$match": {
                    "oficial_id": {"$in": active_user_ids},
                    "created_at": {"$gte": selfie_cutoff},
                    "descripcion": {"$regex": r"^Inicia turno"},
                    "evidencia_base64": {"$ne": None},
                }
            },
            {"$sort": {"created_at": -1}},
            {
                "$group": {
                    "_id": "$oficial_id",
                    "selfie": {"$first": "$evidencia_base64"},
                }
            },
        ]
        selfie_map: Dict[str, str] = {}
        async for doc in db.bitacora.aggregate(selfie_pipeline):
            if doc.get("selfie"):
                selfie_map[doc["_id"]] = doc["selfie"]
        # Inyectar campo `identidad_base64` (nombre semántico distinto del
        # rectangular `evidencia_base64` de la bitácora — el frontend lo
        # renderiza como avatar circular pequeño 32x32).
        for it in items:
            sf = selfie_map.get(it["user_id"])
            if sf:
                it["identidad_base64"] = sf

    # SIX SIGMA — Tiempo total conectado (session_started_at)
    # ─────────────────────────────────────────────────────────
    # Para cada oficial activo, detectamos el inicio de la SESIÓN CONTINUA
    # de GPS actual: el ping más antiguo hasta el latest sin gap > 15 min
    # entre pings consecutivos. Esto es más semántico que "primer ping del
    # día" — respeta el toggle GPS off/on real del guardia.
    # Frontend (super_admin) calcula `Date.now() - session_started_at` y
    # renderiza HH:MM:SS. Aggregate único agrupado por user_id → array de
    # timestamps sorted desc, cap 400 (~7h a 1 ping/min).
    if active_user_ids:
        SESSION_MAX_GAP = timedelta(minutes=15)
        session_cutoff = datetime.now(timezone.utc) - timedelta(hours=24)
        session_pipeline = [
            {"$match": {
                "user_id": {"$in": active_user_ids},
                "timestamp": {"$gte": session_cutoff},
            }},
            {"$sort": {"timestamp": -1}},
            {"$group": {
                "_id": "$user_id",
                "timestamps": {"$push": "$timestamp"},
            }},
            {"$project": {
                "_id": 1,
                "timestamps": {"$slice": ["$timestamps", 400]},
            }},
        ]
        session_start_map: Dict[str, datetime] = {}
        async for doc in db.gps_pings.aggregate(session_pipeline):
            ts_list = doc.get("timestamps") or []
            if not ts_list:
                continue
            # Walk desc; detener al primer gap > SESSION_MAX_GAP.
            session_start = ts_list[0]
            for k in range(1, len(ts_list)):
                if not isinstance(ts_list[k], datetime) or not isinstance(ts_list[k - 1], datetime):
                    break
                gap = ts_list[k - 1] - ts_list[k]
                if gap > SESSION_MAX_GAP:
                    break
                session_start = ts_list[k]
            session_start_map[doc["_id"]] = session_start
        for it in items:
            ts = session_start_map.get(it["user_id"])
            if ts:
                it["session_started_at"] = (
                    ts.isoformat() if isinstance(ts, datetime) else ts
                )

    return items


# ============== HISTORIAL GPS (audit-grade per-user track) ==============
# Roles allowed to query the historical track. Operative roles cannot see
# the track of other employees — only admins/supervisors of the same
# empresa, and the global super_admin.
HIST_GPS_ROLES = ("super_admin", "admin_empresa", "gerente", "supervisor")


@rt_router.get("/historial-gps/{usuario_id}")
async def historial_gps(
    usuario_id: str,
    request: Request,
    desde: Optional[str] = Query(None, description="ISO-8601 inclusive (UTC). Ej: 2026-06-08T00:00:00Z"),
    hasta: Optional[str] = Query(None, description="ISO-8601 exclusive (UTC). Ej: 2026-06-09T00:00:00Z"),
    limit: int = Query(5000, ge=1, le=20000),
    user: CurrentUser = Depends(get_current_user),
):
    """Return the historical GPS track for a single user within a date range.

    Tenant isolation (CRITICAL — defense in depth):
      1) The caller must be authenticated and have an admin/supervisor role.
      2) The target `usuario_id` MUST belong to the caller's `empresa_id`
         (verified against the `usuarios` collection BEFORE any historial
         query). super_admin bypasses this since it's cross-tenant by design.
      3) The historial query itself is also scoped by `empresa_id`, so even
         if the user resolution above were skipped, no cross-tenant doc
         could ever be returned.
    Uses the compound index `ix_user_fecha` (usuario_id, fecha_hora) so the
    query is an O(log n) range scan regardless of collection size.
    """
    db = request.app.state.db
    await enforce_perm(db, user, "historial-gps", "view")

    # 1) Tenant ownership check on the target user
    target = await db.usuarios.find_one(
        {"id": usuario_id, "deleted_at": None},
        {"_id": 0, "id": 1, "empresa_id": 1, "nombre": 1, "codigo_empleado": 1},
    )
    if not target:
        raise HTTPException(status_code=404, detail="Usuario no encontrado")
    if user.role != "super_admin" and target["empresa_id"] != user.empresa_id:
        # Important: return 404 (not 403) so cross-tenant probing cannot
        # enumerate which usuario_ids exist in other empresas.
        raise HTTPException(status_code=404, detail="Usuario no encontrado")

    # 2) Parse date range (UTC). Both bounds optional; defaults: last 24 h.
    def _parse(dt: Optional[str], fallback: datetime) -> datetime:
        if not dt:
            return fallback
        try:
            # Accept "Z" suffix and naive ISO strings (assume UTC).
            s = dt.replace("Z", "+00:00")
            d = datetime.fromisoformat(s)
            if d.tzinfo is None:
                d = d.replace(tzinfo=timezone.utc)
            return d
        except Exception:
            raise HTTPException(status_code=400, detail=f"Fecha inválida: {dt}")

    now = datetime.now(timezone.utc)
    hasta_dt = _parse(hasta, now)
    desde_dt = _parse(desde, hasta_dt - timedelta(hours=24))
    if desde_dt > hasta_dt:
        raise HTTPException(status_code=400, detail="`desde` debe ser <= `hasta`")

    # 3) Query — empresa_id filter is the second layer of tenant defense.
    q: Dict[str, Any] = {
        "usuario_id": usuario_id,
        "fecha_hora": {"$gte": desde_dt, "$lte": hasta_dt},
    }
    if user.role != "super_admin":
        q["empresa_id"] = user.empresa_id

    items: List[Dict[str, Any]] = []
    cursor = db.historial_gps.find(
        q,
        {
            "_id": 0, "usuario_id": 1, "ubicacion": 1, "fecha_hora": 1, "regime": 1,
            "precision": 1, "velocidad": 1,
            # Fase 1 — telemetría GNSS adicional persistida por ping.
            "heading": 1, "altitude": 1, "altitude_accuracy": 1, "mocked": 1,
            "provider": 1, "heading_source": 1,
            # Marca puntos llegados vía batch/cola offline → la UI los
            # pinta en gris para que el cliente vea qué tramos se
            # registraron sin red (Doze Mode / sin señal celular).
            "queued": 1,
        },
    ).sort("fecha_hora", 1).limit(limit)
    async for d in cursor:
        # Serialise datetime to ISO-8601 with Z for the wire.
        fh = d.get("fecha_hora")
        if isinstance(fh, datetime):
            d["fecha_hora"] = fh.replace(tzinfo=timezone.utc).isoformat().replace("+00:00", "Z")
        items.append(d)

    return {
        "usuario_id": usuario_id,
        "nombre": target.get("nombre"),
        "codigo_empleado": target.get("codigo_empleado"),
        "desde": desde_dt.isoformat().replace("+00:00", "Z"),
        "hasta": hasta_dt.isoformat().replace("+00:00", "Z"),
        "total": len(items),
        "truncated": len(items) == limit,  # true → caller should narrow range
        "items": items,
    }


# ============== PANIC BUTTON ==============
@rt_router.post("/panico")
async def trigger_panic(
    payload: Dict[str, Any],
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    """Officer triggers panic. Creates active alert + sends push to admins."""
    db = request.app.state.db
    # SIX SIGMA — El pánico es LIFE-SAFETY. La matriz por default da
    # `panico.create=True` a agente_seguridad; roles como monitoreo/cliente
    # tienen `panico.view` (leer alertas) pero NO deben poder INYECTAR
    # falsos positivos que despertarían al equipo. Bloqueamos con matriz.
    # NOTA: admin_empresa/super_admin conservan bypass automático.
    await enforce_perm(db, user, "panico", "create")
    # try to get last GPS
    last_gps = await db.gps_pings.find_one(
        {"user_id": user.user_id}, {"_id": 0}, sort=[("timestamp", -1)]
    )
    doc = {
        "id": _uuid(),
        "empresa_id": user.empresa_id,
        "oficial_id": user.user_id,
        "objetivo_id": payload.get("objetivo_id"),
        "lat": payload.get("lat") or (last_gps or {}).get("lat"),
        "lng": payload.get("lng") or (last_gps or {}).get("lng"),
        "estado": "activa",  # activa | atendida | cerrada
        "atendida_por": None,
        "atendida_at": None,
        "cerrada_at": None,
        "observaciones": payload.get("observaciones"),
        "created_at": _now(),
    }
    await db.alertas_panico.insert_one(doc)
    doc.pop("_id", None)

    # Get push tokens for admins/supervisors of this empresa
    cursor = db.push_tokens.find(
        {"empresa_id": user.empresa_id, "role": {"$in": ["admin_empresa", "supervisor"]}},
        {"_id": 0, "expo_token": 1},
    )
    tokens = [t["expo_token"] async for t in cursor]
    oficial = await db.usuarios.find_one({"id": user.user_id}, {"_id": 0, "nombre": 1})
    nombre = (oficial or {}).get("nombre", "Oficial")
    await _send_expo_push(
        tokens,
        title="🚨 ALERTA DE PÁNICO",
        body=f"{nombre} ha activado el botón de pánico",
        data={"type": "panic", "alert_id": doc["id"], "lat": doc["lat"], "lng": doc["lng"]},
    )
    # Iter 58 — Feed in-app + push via Emergent Managed (sistema unificado).
    try:
        import notifications_service as _ns
        await _ns.create_notification(
            db, user.empresa_id, "panico",
            title="🚨 ALERTA DE PÁNICO",
            message=f"{nombre} activó el botón de pánico",
            severity="critical",
            metadata={"alert_id": doc["id"], "oficial_id": user.user_id,
                      "lat": doc.get("lat"), "lng": doc.get("lng")},
            action_url=f"/panico/{doc['id']}",
            dedup_key=f"panico:{doc['id']}",
        )
    except Exception as _e:
        logging.getLogger("panic").warning(f"notif hook failed (non-blocking): {_e}")
    if isinstance(doc.get("created_at"), datetime):
        doc["created_at"] = doc["created_at"].isoformat()
    return doc


@rt_router.get("/panico")
async def list_panic(
    request: Request,
    estado: Optional[str] = None,
    user: CurrentUser = Depends(get_current_user),
):
    db = request.app.state.db
    q: Dict[str, Any] = {}
    if user.role != "super_admin":
        q["empresa_id"] = user.empresa_id
    if user.role == "agente_seguridad":
        q["oficial_id"] = user.user_id
    if estado:
        q["estado"] = estado
    items: List[dict] = []
    async for a in db.alertas_panico.find(q, {"_id": 0}).sort("created_at", -1).limit(200):
        oficial_id = a.get("oficial_id") or a.get("empleado_id")
        if oficial_id:
            u = await db.usuarios.find_one({"id": oficial_id}, {"_id": 0, "nombre": 1, "codigo_empleado": 1})
            if u:
                a["oficial_nombre"] = u.get("nombre")
                a["oficial_codigo"] = u.get("codigo_empleado")
        for k in ("created_at", "atendida_at", "cerrada_at"):
            if isinstance(a.get(k), datetime):
                a[k] = a[k].isoformat()
        items.append(a)
    return items


@rt_router.patch("/panico/{alert_id}/atender")
async def atender_panic(
    alert_id: str,
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    await enforce_perm(request.app.state.db, user, "panico", "edit")
    db = request.app.state.db
    q = _tenant_query(user, {"id": alert_id})
    q.pop("deleted_at", None)
    result = await db.alertas_panico.update_one(
        q,
        {"$set": {"estado": "atendida", "atendida_por": user.user_id, "atendida_at": _now()}},
    )
    if result.matched_count == 0:
        raise HTTPException(status_code=404, detail="Alerta no encontrada")
    return {"ok": True}


@rt_router.patch("/panico/{alert_id}/cerrar")
async def cerrar_panic(
    alert_id: str,
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    """Cierre de alerta de pánico.

    Iter 78 (follow-up) — Ahora EXIGE un `comentario` con el relato de lo
    sucedido y cómo se evacuó/resolvió. Queda auditado junto al cierre.
    Mínimo 10 caracteres (nada de "ok", "x"); máximo 2000 para evitar
    abusos. También graba `cerrada_por` para saber qué operador cerró.
    """
    await enforce_perm(request.app.state.db, user, "panico", "edit")
    db = request.app.state.db
    try:
        body = await request.json()
    except Exception:
        body = {}
    comentario_raw = (body or {}).get("comentario")
    if not isinstance(comentario_raw, str):
        raise HTTPException(
            status_code=400,
            detail="Debes escribir un comentario de cierre describiendo lo sucedido y cómo se evacuó.",
        )
    comentario = comentario_raw.strip()
    if len(comentario) < 10:
        raise HTTPException(
            status_code=400,
            detail="El comentario de cierre debe tener al menos 10 caracteres.",
        )
    if len(comentario) > 2000:
        comentario = comentario[:2000]
    q = _tenant_query(user, {"id": alert_id})
    q.pop("deleted_at", None)
    result = await db.alertas_panico.update_one(
        q,
        {"$set": {
            "estado": "cerrada",
            "cerrada_at": _now(),
            "cerrada_por": user.user_id,
            "comentario_cierre": comentario,
        }},
    )
    if result.matched_count == 0:
        raise HTTPException(status_code=404, detail="Alerta no encontrada")
    return {"ok": True}
