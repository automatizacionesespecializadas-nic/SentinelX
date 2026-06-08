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
from fastapi import APIRouter, Depends, HTTPException, Request

from auth import CurrentUser, get_current_user, require_roles
from crud_routes import _tenant_query, ADMIN_ROLES
from models import _now, _uuid


rt_router = APIRouter(prefix="/api/v1")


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
@rt_router.post("/gps/ping")
async def gps_ping(
    payload: Dict[str, Any],
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    """Officer broadcasts current location. Stored for live map + history."""
    lat = payload.get("lat")
    lng = payload.get("lng")
    if lat is None or lng is None:
        raise HTTPException(status_code=400, detail="lat y lng requeridos")
    db = request.app.state.db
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
        "timestamp": _now(),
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
            # Lightweight context — keeps the document under ~200 bytes.
            "empresa_id": user.empresa_id,
            "regime": payload.get("regime"),
        })
    except Exception:
        logging.exception("historial_gps insert failed")
    doc.pop("_id", None)
    return {"ok": True, "id": doc["id"], "timestamp": doc["timestamp"].isoformat()}


@rt_router.post("/gps/off")
async def gps_off(
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    """Officer stops sharing GPS. Inserts a marker so the live map drops
    them right away instead of waiting for the 15-min window to expire.
    """
    db = request.app.state.db
    await db.gps_pings.insert_one({
        "id": _uuid(),
        "empresa_id": user.empresa_id,
        "user_id": user.user_id,
        "role": user.role,
        "off": True,
        "timestamp": _now(),
    })
    return {"ok": True}


@rt_router.get("/gps/active")
async def gps_active(
    request: Request,
    minutes: int = 10,
    user: CurrentUser = Depends(get_current_user),
):
    """Admin view: latest position for each officer within last N minutes.
    Officers whose *latest* event is a `gps/off` marker are excluded so the
    map updates immediately when they toggle their location off.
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
    async for row in db.gps_pings.aggregate(pipeline):
        last = row["last"]
        last.pop("_id", None)
        # Drop officers whose latest record is an "off" marker.
        if last.get("off") is True:
            continue
        # enrich with officer name
        u = await db.usuarios.find_one({"id": last["user_id"]}, {"_id": 0, "nombre": 1, "codigo_empleado": 1})
        if u:
            last["nombre"] = u.get("nombre")
            last["codigo_empleado"] = u.get("codigo_empleado")
        # serialize timestamp
        if isinstance(last.get("timestamp"), datetime):
            last["timestamp"] = last["timestamp"].isoformat()
        items.append(last)
    return items


# ============== PANIC BUTTON ==============
@rt_router.post("/panico")
async def trigger_panic(
    payload: Dict[str, Any],
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    """Officer triggers panic. Creates active alert + sends push to admins."""
    db = request.app.state.db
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
        u = await db.usuarios.find_one({"id": a["oficial_id"]}, {"_id": 0, "nombre": 1, "codigo_empleado": 1})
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
    user: CurrentUser = Depends(require_roles(*ADMIN_ROLES)),
):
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
    user: CurrentUser = Depends(require_roles(*ADMIN_ROLES)),
):
    db = request.app.state.db
    q = _tenant_query(user, {"id": alert_id})
    q.pop("deleted_at", None)
    result = await db.alertas_panico.update_one(
        q, {"$set": {"estado": "cerrada", "cerrada_at": _now()}}
    )
    if result.matched_count == 0:
        raise HTTPException(status_code=404, detail="Alerta no encontrada")
    return {"ok": True}
