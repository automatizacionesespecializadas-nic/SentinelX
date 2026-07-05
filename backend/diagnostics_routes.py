"""Sentinel X — Diagnostic Logs (Fase Diagnóstico GPS).

Sistema de captura de logs remotos para debugging de GPS/FGS/Watchdog en
dispositivos de campo (guardias). Solo super_admin puede habilitar/consultar.

Arquitectura:
  1. super_admin habilita → escribe `diagnostics_enabled_until` (ISODate)
     en el `usuarios` doc del guardia. Genera y devuelve un `session_id`.
  2. Móvil detecta el flag via poll (useMobileAutoRefresh) → arranca push
     de eventos capturados en su ring buffer local (200 eventos máx).
  3. Móvil hace batch POST a /diagnostics/push cada 30s o 20 eventos.
  4. Backend valida flag vigente antes de aceptar → si expiró devuelve 403
     y móvil apaga push.
  5. super_admin lee sesiones y eventos con filtros.

TTL:
  - Flag `diagnostics_enabled_until`: default 24h, ajustable (1-24h) o
    apagable manualmente antes con /disable.
  - Colección `diagnostic_logs`: TTL 30 días via índice
    `received_at` con `expireAfterSeconds`.
"""
from datetime import datetime, timezone, timedelta
from typing import Any, Dict, List, Optional
from uuid import uuid4

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from pydantic import BaseModel, Field

from auth import CurrentUser, get_current_user
from audit import audit


diagnostics_router = APIRouter(prefix="/api/v1/gps/diagnostics")


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _as_aware(dt: Optional[datetime]) -> Optional[datetime]:
    """MongoDB devuelve datetimes tz-naive. Los normalizamos a UTC-aware."""
    if dt is None:
        return None
    if dt.tzinfo is None:
        return dt.replace(tzinfo=timezone.utc)
    return dt


def _require_super_admin(user: CurrentUser) -> None:
    if user.role != "super_admin":
        raise HTTPException(status_code=403, detail="Solo super_admin.")


# ────────────────────────────────────────────────────────────────────────
# PAYLOADS
# ────────────────────────────────────────────────────────────────────────
class EnableRequest(BaseModel):
    empleado_id: str
    duration_hours: int = Field(24, ge=1, le=24)


class DisableRequest(BaseModel):
    empleado_id: str


class DiagnosticEvent(BaseModel):
    event_type: str  # WATCHDOG_RUN, ZOMBIE_DETECTED, SELF_HEAL_ATTEMPT, ...
    event_data: Dict[str, Any] = Field(default_factory=dict)
    event_ts: int  # epoch ms del móvil


class DeviceInfo(BaseModel):
    model: Optional[str] = None
    os_version: Optional[str] = None
    app_version: Optional[str] = None
    build_number: Optional[int] = None


class PushRequest(BaseModel):
    session_id: str
    device: DeviceInfo
    events: List[DiagnosticEvent] = Field(default_factory=list, max_length=100)
    is_backfill: bool = False


# ────────────────────────────────────────────────────────────────────────
# ENDPOINTS — super_admin
# ────────────────────────────────────────────────────────────────────────
@diagnostics_router.post("/enable")
async def enable_diagnostics(
    payload: EnableRequest,
    request: Request,
    user: CurrentUser = Depends(get_current_user),
) -> Dict[str, Any]:
    """Habilita captura de logs para un empleado por hasta 24h."""
    _require_super_admin(user)
    db = request.app.state.db

    empleado = await db.usuarios.find_one(
        {"id": payload.empleado_id, "deleted_at": None},
        {"_id": 0, "id": 1, "nombre": 1, "empresa_id": 1, "role": 1},
    )
    if not empleado:
        raise HTTPException(status_code=404, detail="Empleado no encontrado.")

    until = _now() + timedelta(hours=payload.duration_hours)
    session_id = str(uuid4())

    await db.usuarios.update_one(
        {"id": payload.empleado_id},
        {
            "$set": {
                "diagnostics_enabled_until": until,
                "diagnostics_session_id": session_id,
                "diagnostics_enabled_by": user.user_id,
            }
        },
    )

    await audit(
        db, user, "enable", "diagnostics_gps", payload.empleado_id,
        extra={"session_id": session_id, "duration_hours": payload.duration_hours,
               "empleado_nombre": empleado.get("nombre")},
    )

    return {
        "ok": True,
        "session_id": session_id,
        "enabled_until": until.isoformat(),
        "empleado_nombre": empleado.get("nombre"),
    }


@diagnostics_router.post("/disable")
async def disable_diagnostics(
    payload: DisableRequest,
    request: Request,
    user: CurrentUser = Depends(get_current_user),
) -> Dict[str, Any]:
    """Apaga la captura de logs antes de que expire el TTL."""
    _require_super_admin(user)
    db = request.app.state.db

    result = await db.usuarios.update_one(
        {"id": payload.empleado_id},
        {
            "$set": {
                "diagnostics_enabled_until": None,
                "diagnostics_session_id": None,
            }
        },
    )
    if result.matched_count == 0:
        raise HTTPException(status_code=404, detail="Empleado no encontrado.")

    await audit(
        db, user, "disable", "diagnostics_gps", payload.empleado_id,
    )

    return {"ok": True}


@diagnostics_router.get("/my-status")
async def get_my_status(
    request: Request,
    user: CurrentUser = Depends(get_current_user),
) -> Dict[str, Any]:
    """Estado del flag del USUARIO ACTUAL (móvil consume esto cada 60s).
    Cualquier rol autenticado puede llamarlo — solo lee su propio flag.
    Endpoint intencionalmente ligero (proyección mínima) para no impactar red."""
    db = request.app.state.db
    doc = await db.usuarios.find_one(
        {"id": user.user_id},
        {"_id": 0, "diagnostics_enabled_until": 1, "diagnostics_session_id": 1},
    )
    until = _as_aware((doc or {}).get("diagnostics_enabled_until"))
    is_active = bool(until and until > _now())
    return {
        "is_active": is_active,
        "enabled_until": until.isoformat() if until else None,
        "session_id": (doc or {}).get("diagnostics_session_id") if is_active else None,
    }


@diagnostics_router.get("/status/{empleado_id}")
async def get_diagnostics_status(
    empleado_id: str,
    request: Request,
    user: CurrentUser = Depends(get_current_user),
) -> Dict[str, Any]:
    """Estado actual del flag para un empleado (super_admin solamente)."""
    _require_super_admin(user)
    db = request.app.state.db

    doc = await db.usuarios.find_one(
        {"id": empleado_id, "deleted_at": None},
        {
            "_id": 0,
            "id": 1,
            "nombre": 1,
            "diagnostics_enabled_until": 1,
            "diagnostics_session_id": 1,
        },
    )
    if not doc:
        raise HTTPException(status_code=404, detail="Empleado no encontrado.")

    until = _as_aware(doc.get("diagnostics_enabled_until"))
    is_active = bool(until and until > _now())
    return {
        "empleado_id": doc["id"],
        "empleado_nombre": doc["nombre"],
        "is_active": is_active,
        "enabled_until": until.isoformat() if until else None,
        "session_id": doc.get("diagnostics_session_id") if is_active else None,
    }


@diagnostics_router.get("/sessions")
async def list_sessions(
    request: Request,
    empleado_id: Optional[str] = Query(None),
    active_only: bool = Query(False),
    limit: int = Query(50, ge=1, le=500),
    user: CurrentUser = Depends(get_current_user),
) -> Dict[str, Any]:
    """Lista sesiones agrupadas por session_id (super_admin)."""
    _require_super_admin(user)
    db = request.app.state.db

    match: Dict[str, Any] = {}
    if empleado_id:
        match["empleado_id"] = empleado_id

    pipeline: List[Dict[str, Any]] = [
        {"$match": match},
        {"$group": {
            "_id": "$session_id",
            "empleado_id": {"$first": "$empleado_id"},
            "empleado_nombre": {"$first": "$empleado_nombre"},
            "tenant_id": {"$first": "$tenant_id"},
            "device": {"$first": "$device"},
            "start_ts": {"$min": "$event_ts"},
            "end_ts": {"$max": "$event_ts"},
            "event_count": {"$sum": 1},
        }},
        {"$sort": {"end_ts": -1}},
        {"$limit": limit},
    ]
    items = [doc async for doc in db.diagnostic_logs.aggregate(pipeline)]

    # Enrich con is_active leyendo el flag actual del usuario.
    # SIX SIGMA BUG FIX: buscar TODAS las sesiones activas globalmente
    # (o filtradas por empleado_id si vino), NO limitadas a los ids que
    # ya tienen eventos flusheados. Antes el $in sobre empleado_ids
    # excluía a los guardias que acaban de habilitar diagnósticos y
    # aún no flushearon → B1 nunca se activaba en la práctica.
    now = _now()
    active_query: Dict[str, Any] = {"diagnostics_enabled_until": {"$gt": now}}
    if empleado_id:
        active_query["id"] = empleado_id
    active_map: Dict[str, str] = {}
    async for u in db.usuarios.find(
        active_query,
        {"_id": 0, "id": 1, "diagnostics_session_id": 1},
    ):
        if u.get("diagnostics_session_id"):
            active_map[u["id"]] = u["diagnostics_session_id"]

    for it in items:
        session_id = it["_id"]
        it["session_id"] = session_id
        it.pop("_id", None)
        it["is_active"] = active_map.get(it["empleado_id"]) == session_id

    # SIX SIGMA — Agregar sesiones ACTIVAS aún sin eventos flusheados.
    # ─────────────────────────────────────────────────────────────────
    # El pipeline anterior sólo devuelve sesiones que YA tienen ≥1 evento
    # en diagnostic_logs. Una sesión recién iniciada por el guardia puede
    # no haber flusheado eventos al server aún (buffer local, red flaky).
    # Aquí sintetizamos entradas para las session_ids activas que faltan
    # → así el super_admin ve la sesión en curso apenas se habilita, con
    # `event_count=0` y `start_ts=None` (frontend renderiza "En curso").
    already_listed = {i["session_id"] for i in items}
    missing_active_ids = [
        sid for sid in active_map.values() if sid not in already_listed
    ]
    if missing_active_ids:
        # Buscar los usuarios que tienen esas session_ids para el enrich.
        reverse_map = {sid: eid for eid, sid in active_map.items()}
        empleados_por_id: Dict[str, Any] = {}
        async for u in db.usuarios.find(
            {"id": {"$in": list(reverse_map.values())}},
            {"_id": 0, "id": 1, "nombre": 1, "codigo_empleado": 1,
             "empresa_id": 1, "last_device": 1,
             "diagnostics_enabled_until": 1},
        ):
            empleados_por_id[u["id"]] = u
        for sid in missing_active_ids:
            eid = reverse_map.get(sid)
            u = empleados_por_id.get(eid or "", {})
            nombre = u.get("nombre") or ""
            if u.get("codigo_empleado"):
                nombre = f"{nombre} · #{u['codigo_empleado']}"
            enabled_until = u.get("diagnostics_enabled_until")
            items.append({
                "session_id": sid,
                "empleado_id": eid,
                "empleado_nombre": nombre.strip() or "—",
                "tenant_id": u.get("empresa_id"),
                "device": u.get("last_device") or {},
                "start_ts": None,       # sin eventos aún → frontend muestra "En curso"
                "end_ts": (
                    int(enabled_until.timestamp() * 1000)
                    if isinstance(enabled_until, datetime) else None
                ),
                "event_count": 0,
                "is_active": True,
            })
        # Re-sort: sesiones sin start_ts van al TOPE (más recientes por semántica).
        items.sort(
            key=lambda x: (x.get("end_ts") or 0),
            reverse=True,
        )

    if active_only:
        items = [i for i in items if i["is_active"]]

    return {"count": len(items), "items": items}


@diagnostics_router.get("/logs")
async def list_logs(
    request: Request,
    session_id: Optional[str] = Query(None),
    empleado_id: Optional[str] = Query(None),
    event_type: Optional[str] = Query(None),
    from_ts: Optional[int] = Query(None, description="epoch ms"),
    to_ts: Optional[int] = Query(None, description="epoch ms"),
    limit: int = Query(500, ge=1, le=2000),
    user: CurrentUser = Depends(get_current_user),
) -> Dict[str, Any]:
    """Lee eventos de una sesión con filtros (super_admin)."""
    _require_super_admin(user)
    db = request.app.state.db

    q: Dict[str, Any] = {}
    if session_id:
        q["session_id"] = session_id
    if empleado_id:
        q["empleado_id"] = empleado_id
    if event_type:
        q["event_type"] = event_type
    if from_ts is not None or to_ts is not None:
        ts_q: Dict[str, Any] = {}
        if from_ts is not None:
            ts_q["$gte"] = from_ts
        if to_ts is not None:
            ts_q["$lte"] = to_ts
        q["event_ts"] = ts_q

    cursor = db.diagnostic_logs.find(q, {"_id": 0}).sort("event_ts", -1).limit(limit)
    items = [doc async for doc in cursor]
    return {"count": len(items), "items": items}


# ────────────────────────────────────────────────────────────────────────
# ENDPOINT — móvil (guardia autenticado)
# ────────────────────────────────────────────────────────────────────────
@diagnostics_router.post("/push")
async def push_diagnostics(
    payload: PushRequest,
    request: Request,
    user: CurrentUser = Depends(get_current_user),
) -> Dict[str, Any]:
    """Recibe batch de eventos del móvil. Rechaza si el flag expiró."""
    db = request.app.state.db

    u = await db.usuarios.find_one(
        {"id": user.user_id},
        {"_id": 0, "id": 1, "nombre": 1, "empresa_id": 1,
         "diagnostics_enabled_until": 1, "diagnostics_session_id": 1},
    )
    if not u:
        raise HTTPException(status_code=404, detail="Usuario no encontrado.")

    until = _as_aware(u.get("diagnostics_enabled_until"))
    if not until or until <= _now():
        # 403 → el móvil apaga el pusher
        raise HTTPException(status_code=403, detail="Diagnósticos no habilitados.")

    active_session = u.get("diagnostics_session_id")
    if not active_session or payload.session_id != active_session:
        # Sesión distinta → devuelve el session_id correcto
        raise HTTPException(
            status_code=409,
            detail={"error": "session_mismatch", "expected": active_session},
        )

    if not payload.events:
        return {"ok": True, "inserted": 0}

    now = _now()
    device_dict = payload.device.model_dump() if payload.device else {}
    docs = [
        {
            "tenant_id": u["empresa_id"],
            "empleado_id": u["id"],
            "empleado_nombre": u["nombre"],
            "session_id": payload.session_id,
            "device": device_dict,
            "event_type": ev.event_type,
            "event_data": ev.event_data,
            "event_ts": ev.event_ts,
            "received_at": now,
            "is_backfill": payload.is_backfill,
        }
        for ev in payload.events
    ]
    result = await db.diagnostic_logs.insert_many(docs, ordered=False)
    return {"ok": True, "inserted": len(result.inserted_ids)}


@diagnostics_router.delete("/sessions/{session_id}")
async def delete_session(
    session_id: str,
    request: Request,
    user: CurrentUser = Depends(get_current_user),
) -> Dict[str, Any]:
    """Elimina una sesión de diagnóstico completa (super_admin only).

    NO permite eliminar la sesión ACTIVA (evita que el guardia pierda su
    flag mid-turno). Para eliminar una sesión activa primero deshabilitar
    diagnósticos vía /disable, luego eliminar.
    """
    _require_super_admin(user)
    if not session_id or len(session_id) < 8:
        raise HTTPException(status_code=400, detail="session_id inválido.")

    db = request.app.state.db
    # Protección: verificar que la sesión NO esté activa en ningún usuario.
    active_user = await db.usuarios.find_one(
        {"diagnostics_session_id": session_id,
         "diagnostics_enabled_until": {"$gt": _now()}},
        {"_id": 0, "id": 1, "nombre": 1},
    )
    if active_user:
        raise HTTPException(
            status_code=409,
            detail=(
                f"Sesión ACTIVA para {active_user.get('nombre','?')}. "
                "Deshabilita diagnósticos primero (/disable)."
            ),
        )

    # Ejecutar delete masivo. Idempotente: si no había eventos, deleted=0.
    result = await db.diagnostic_logs.delete_many({"session_id": session_id})

    # Auditoría (super_admin action).
    await audit(
        db,
        user,
        "diagnostics_session_delete",
        "diagnostics_gps",
        session_id,
        extra={"deleted_count": result.deleted_count},
    )

    return {"ok": True, "session_id": session_id, "deleted": result.deleted_count}


# ────────────────────────────────────────────────────────────────────────
# ÍNDICES — llamado desde server._ensure_indexes
# ────────────────────────────────────────────────────────────────────────
async def ensure_diagnostics_indexes(db) -> None:
    """Idempotente. TTL 30 días + query rápido por sesión/empleado."""
    try:
        # TTL: auto-borra documentos 30 días tras `received_at`.
        await db.diagnostic_logs.create_index(
            [("received_at", 1)],
            name="ix_received_ttl",
            expireAfterSeconds=2_592_000,
        )
        # Query por sesión (timeline)
        await db.diagnostic_logs.create_index(
            [("session_id", 1), ("event_ts", -1)],
            name="ix_session_ts",
        )
        # Query por empleado + tiempo (histórico)
        await db.diagnostic_logs.create_index(
            [("tenant_id", 1), ("empleado_id", 1), ("event_ts", -1)],
            name="ix_tenant_empleado_ts",
        )
        # Query por tipo de evento (filtros)
        await db.diagnostic_logs.create_index(
            [("session_id", 1), ("event_type", 1)],
            name="ix_session_event_type",
        )
    except Exception as ex:
        import logging
        logging.warning("ensure_diagnostics_indexes: %s", ex)
