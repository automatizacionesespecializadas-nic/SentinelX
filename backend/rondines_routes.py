"""Sentinel X — Rondines sesión-based + Puntos de Control catalog.

A rondín is now a SESSION the guard opens, scans N QR control points, takes
documentation photos, then finalizes. Backward compatibility: the legacy
POST /rondines endpoint in guard_routes.py keeps working for single QR scans.

QR format: "SX:PC:<empresa_id>:<punto_id>"  — encodes tenant + point id so
guards can't scan a QR from another company.

Endpoints:
  CRUD Puntos de Control (admin):
    GET    /api/v1/puntos-control
    POST   /api/v1/puntos-control
    PUT    /api/v1/puntos-control/{id}
    DELETE /api/v1/puntos-control/{id}
    PATCH  /api/v1/puntos-control/{id}/toggle
    GET    /api/v1/puntos-control/{id}/qr-payload   (returns the QR string)

  Guard session flow:
    POST /api/v1/rondines/sesion/iniciar
    POST /api/v1/rondines/sesion/{id}/punto       (body: qr_codigo, lat, lng)
    POST /api/v1/rondines/sesion/{id}/foto        (body: foto_base64, lat, lng, nota?)
    POST /api/v1/rondines/sesion/{id}/finalizar
    GET  /api/v1/rondines/sesion/activa            (current open session for me)
    GET  /api/v1/rondines/sesiones                 (history, filterable)
    GET  /api/v1/rondines/sesion/{id}              (one full session)
"""
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, Depends, HTTPException, Request

from auth import CurrentUser, get_current_user, require_roles
from permisos_routes import enforce_perm
from models import (
    PuntoControl,
    RondinSesion,
    RondinPunto,
    RondinFoto,
    _now,
    _uuid,
)
from tz_utils import tenant_tz, compute_fecha_operativa as _compute_fecha_op_tz


rondines_router = APIRouter(prefix="/api/v1")

ADMIN_ROLES = ("super_admin", "admin_empresa", "supervisor")
GUARD_ROLES = ("agente_seguridad", "supervisor", "admin_empresa", "super_admin")


# ====================== Helpers ======================
def _scope(user: CurrentUser, base: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    """Tenant isolation: super_admin sees all, others scoped to empresa_id."""
    q: Dict[str, Any] = {"deleted_at": None}
    if base:
        q.update(base)
    if user.role != "super_admin":
        q["empresa_id"] = user.empresa_id
    if user.role == "cliente" and user.cliente_id:
        q["cliente_id"] = user.cliente_id
    return q


async def _fecha_operativa(db, empresa_id: str) -> str:
    emp = await db.empresas.find_one({"id": empresa_id, "deleted_at": None}, {"_id": 0}) or {}
    tz = tenant_tz(emp.get("timezone"))
    hora = emp.get("hora_inicio_turno", "06:00")
    return _compute_fecha_op_tz(datetime.now(timezone.utc), tz, hora)


async def _active_assignment(db, user: CurrentUser, fecha: str) -> Optional[dict]:
    """Find the officer's active assignment for fecha_operativa. Required for guards."""
    if user.role not in ("agente_seguridad", "supervisor"):
        return None
    return await db.asignaciones.find_one(
        {
            "empresa_id": user.empresa_id,
            "oficial_id": user.user_id,
            "fecha": {"$lte": fecha},
            "$or": [
                {"fecha_fin": {"$gte": fecha}},
                {"fecha_fin": {"$in": [None, ""]}, "fecha": fecha},
            ],
            "habilitado": True,
            "deleted_at": None,
        },
        {"_id": 0},
    )


# ====================== Puntos de Control (admin CRUD) ======================
@rondines_router.get("/puntos-control")
async def list_puntos_control(
    request: Request,
    puesto_id: Optional[str] = None,
    objetivo_id: Optional[str] = None,
    cliente_id: Optional[str] = None,
    user: CurrentUser = Depends(get_current_user),
):
    db = request.app.state.db
    q = _scope(user)
    if puesto_id:
        q["puesto_id"] = puesto_id
    if objetivo_id:
        q["objetivo_id"] = objetivo_id
    if cliente_id:
        q["cliente_id"] = cliente_id
    cursor = db.puntos_control.find(q, {"_id": 0}).sort("created_at", -1)
    return [doc async for doc in cursor]


@rondines_router.post("/puntos-control")
async def create_punto_control(
    payload: Dict[str, Any],
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    await enforce_perm(request.app.state.db, user, "puntos-control", "create")
    db = request.app.state.db
    for f in ("nombre", "puesto_id"):
        if not payload.get(f):
            raise HTTPException(status_code=400, detail=f"Campo requerido: {f}")
    # Validate puesto belongs to tenant and derive cliente/objetivo
    puesto = await db.puestos.find_one({"id": payload["puesto_id"], "deleted_at": None})
    if not puesto or (user.role != "super_admin" and puesto.get("empresa_id") != user.empresa_id):
        raise HTTPException(status_code=400, detail="Puesto inválido")
    objetivo = await db.objetivos.find_one({"id": puesto["objetivo_id"], "deleted_at": None}) or {}

    doc = PuntoControl(
        empresa_id=puesto["empresa_id"],
        puesto_id=puesto["id"],
        cliente_id=objetivo.get("cliente_id"),
        objetivo_id=puesto["objetivo_id"],
        nombre=payload["nombre"].strip(),
        descripcion=payload.get("descripcion"),
        ubicacion_referencia=payload.get("ubicacion_referencia"),
        lat=payload.get("lat"),
        lng=payload.get("lng"),
        habilitado=payload.get("habilitado", True),
    ).model_dump()
    await db.puntos_control.insert_one(doc)
    doc.pop("_id", None)
    return doc


@rondines_router.put("/puntos-control/{item_id}")
async def update_punto_control(
    item_id: str,
    payload: Dict[str, Any],
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    await enforce_perm(request.app.state.db, user, "puntos-control", "edit")
    db = request.app.state.db
    updates: Dict[str, Any] = {}
    for k in ("nombre", "descripcion", "ubicacion_referencia", "lat", "lng", "habilitado"):
        if k in payload:
            updates[k] = payload[k]
    # If puesto changes, re-derive cliente/objetivo
    if "puesto_id" in payload and payload["puesto_id"]:
        puesto = await db.puestos.find_one({"id": payload["puesto_id"], "deleted_at": None})
        if not puesto or (user.role != "super_admin" and puesto.get("empresa_id") != user.empresa_id):
            raise HTTPException(status_code=400, detail="Puesto inválido")
        objetivo = await db.objetivos.find_one({"id": puesto["objetivo_id"], "deleted_at": None}) or {}
        updates["puesto_id"] = puesto["id"]
        updates["objetivo_id"] = puesto["objetivo_id"]
        updates["cliente_id"] = objetivo.get("cliente_id")
    if not updates:
        raise HTTPException(status_code=400, detail="Nada que actualizar")
    updates["updated_at"] = _now()
    res = await db.puntos_control.update_one(_scope(user, {"id": item_id}), {"$set": updates})
    if res.matched_count == 0:
        raise HTTPException(status_code=404, detail="No encontrado")
    return await db.puntos_control.find_one({"id": item_id}, {"_id": 0})


@rondines_router.delete("/puntos-control/{item_id}")
async def delete_punto_control(
    item_id: str,
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    await enforce_perm(request.app.state.db, user, "puntos-control", "delete")
    db = request.app.state.db
    res = await db.puntos_control.update_one(_scope(user, {"id": item_id}), {"$set": {"deleted_at": _now()}})
    if res.matched_count == 0:
        raise HTTPException(status_code=404, detail="No encontrado")
    return {"ok": True}


@rondines_router.patch("/puntos-control/{item_id}/toggle")
async def toggle_punto_control(
    item_id: str,
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    await enforce_perm(request.app.state.db, user, "puntos-control", "edit")
    db = request.app.state.db
    doc = await db.puntos_control.find_one(_scope(user, {"id": item_id}), {"_id": 0})
    if not doc:
        raise HTTPException(status_code=404, detail="No encontrado")
    new_val = not doc.get("habilitado", True)
    await db.puntos_control.update_one(_scope(user, {"id": item_id}), {"$set": {"habilitado": new_val, "updated_at": _now()}})
    return {"id": item_id, "habilitado": new_val}


@rondines_router.get("/puntos-control/{item_id}/qr-payload")
async def get_punto_qr_payload(
    item_id: str,
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    """Returns the QR payload string that should be encoded into the printable QR.
    Format: SX:PC:<empresa_id>:<punto_id>
    """
    db = request.app.state.db
    doc = await db.puntos_control.find_one(_scope(user, {"id": item_id}), {"_id": 0})
    if not doc:
        raise HTTPException(status_code=404, detail="No encontrado")
    payload = f"SX:PC:{doc['empresa_id']}:{doc['id']}"
    return {
        "id": doc["id"],
        "nombre": doc["nombre"],
        "qr_payload": payload,
    }


# ====================== Rondín sesión (guards) ======================
@rondines_router.get("/rondines/sesion/activa")
async def get_sesion_activa(
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    """Returns the current open session for the calling user, if any."""
    db = request.app.state.db
    doc = await db.rondines_sesiones.find_one(
        {
            "empresa_id": user.empresa_id,
            "empleado_id": user.user_id,
            "estado": "en_curso",
            "deleted_at": None,
        },
        {"_id": 0},
    )
    return doc  # may be None


@rondines_router.post("/rondines/sesion/iniciar")
async def iniciar_sesion(
    payload: Dict[str, Any],
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    """Start a new rondín session. Requires an active assignment.
    Only ONE 'en_curso' session per officer is allowed at a time.
    """
    db = request.app.state.db
    fecha_op = await _fecha_operativa(db, user.empresa_id)
    asign = await _active_assignment(db, user, fecha_op)
    if user.role == "agente_seguridad" and not asign:
        raise HTTPException(status_code=400, detail="No tiene una asignación activa para hoy.")

    # Validate the assigned puesto requires rondines
    if asign and asign.get("puesto_id"):
        puesto = await db.puestos.find_one({"id": asign["puesto_id"], "deleted_at": None})
        if puesto and not puesto.get("realiza_rondin", False):
            raise HTTPException(
                status_code=400,
                detail="Este puesto no tiene rondines configurados. Contacte a su supervisor.",
            )

    # Reject if another session is open
    existing = await db.rondines_sesiones.find_one({
        "empresa_id": user.empresa_id,
        "empleado_id": user.user_id,
        "estado": "en_curso",
        "deleted_at": None,
    })
    if existing:
        raise HTTPException(status_code=409, detail="Ya tiene un rondín en curso. Finalícelo antes de iniciar otro.")

    sesion = RondinSesion(
        empresa_id=user.empresa_id,
        empleado_id=user.user_id,
        asignacion_id=(asign or {}).get("id"),
        puesto_id=(asign or {}).get("puesto_id"),
        objetivo_id=(asign or {}).get("objetivo_id") or payload.get("objetivo_id"),
        cliente_id=(asign or {}).get("cliente_id") or payload.get("cliente_id"),
        fecha_operativa=fecha_op,
        lat_inicio=payload.get("lat"),
        lng_inicio=payload.get("lng"),
    ).model_dump()
    await db.rondines_sesiones.insert_one(sesion)
    sesion.pop("_id", None)
    return sesion


@rondines_router.post("/rondines/sesion/{sesion_id}/punto")
async def registrar_punto(
    sesion_id: str,
    payload: Dict[str, Any],
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    """Register a QR scan inside the session.
    Validates the QR payload format and that it belongs to this tenant.
    """
    db = request.app.state.db
    sesion = await db.rondines_sesiones.find_one({
        "id": sesion_id,
        "empresa_id": user.empresa_id,
        "empleado_id": user.user_id,
        "estado": "en_curso",
        "deleted_at": None,
    }, {"_id": 0})
    if not sesion:
        raise HTTPException(status_code=404, detail="Sesión no encontrada o ya finalizada")

    qr_raw = (payload.get("qr_codigo") or "").strip()
    if not qr_raw:
        raise HTTPException(status_code=400, detail="QR vacío")

    punto_id: Optional[str] = None
    nombre_punto: Optional[str] = None
    # Try to parse SX:PC:<empresa_id>:<punto_id>
    parts = qr_raw.split(":")
    if len(parts) == 4 and parts[0] == "SX" and parts[1] == "PC":
        qr_empresa = parts[2]
        qr_punto = parts[3]
        if qr_empresa != user.empresa_id:
            raise HTTPException(status_code=400, detail="Este QR pertenece a otra empresa")
        pc = await db.puntos_control.find_one({
            "id": qr_punto, "empresa_id": user.empresa_id, "deleted_at": None,
        }, {"_id": 0})
        if not pc:
            raise HTTPException(status_code=404, detail="Punto de control no registrado")
        if not pc.get("habilitado", True):
            raise HTTPException(status_code=400, detail="Punto de control deshabilitado")
        # Validate the punto belongs to the puesto of this session
        if sesion.get("puesto_id") and pc.get("puesto_id") and pc["puesto_id"] != sesion["puesto_id"]:
            raise HTTPException(
                status_code=400,
                detail="Este QR no pertenece a su puesto asignado.",
            )
        punto_id = pc["id"]
        nombre_punto = pc["nombre"]

    # Detect duplicate scan within the same session: same punto_id already read.
    # Returns 409 so the mobile client can show a friendly message asking
    # the guard to move on to the next checkpoint.
    if punto_id:
        already = any(
            (p.get("punto_id") == punto_id)
            for p in (sesion.get("puntos_leidos") or [])
        )
        if already:
            raise HTTPException(
                status_code=409,
                detail=f"Este punto ya fue escaneado en esta sesión. Diríjase al siguiente punto de control.",
            )

    punto = RondinPunto(
        punto_id=punto_id,
        qr_codigo=qr_raw,
        nombre_punto=nombre_punto,
        leido_at=_now(),
        lat=payload.get("lat"),
        lng=payload.get("lng"),
    ).model_dump()

    await db.rondines_sesiones.update_one(
        {"id": sesion_id},
        {"$push": {"puntos_leidos": punto}, "$set": {"updated_at": _now()}},
    )
    return {"ok": True, "punto": punto, "total_puntos": len(sesion.get("puntos_leidos", [])) + 1}


@rondines_router.post("/rondines/sesion/{sesion_id}/foto")
async def registrar_foto(
    sesion_id: str,
    payload: Dict[str, Any],
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    """Attach a documentation photo to the open session."""
    db = request.app.state.db
    sesion = await db.rondines_sesiones.find_one({
        "id": sesion_id,
        "empresa_id": user.empresa_id,
        "empleado_id": user.user_id,
        "estado": "en_curso",
        "deleted_at": None,
    }, {"_id": 0})
    if not sesion:
        raise HTTPException(status_code=404, detail="Sesión no encontrada o ya finalizada")

    foto_b64 = payload.get("foto_base64")
    foto_url = payload.get("foto_url")
    foto_key_in: Optional[str] = payload.get("foto_key") if isinstance(payload.get("foto_key"), str) else None
    if not foto_b64 and not foto_url and not foto_key_in:
        raise HTTPException(status_code=400, detail="foto_base64, foto_url o foto_key requerido")

    # Iter 56.1 → FASE 3 OFFLINE — El cliente puede pasar `foto_key` ya
    # subida al bucket (vía /files/upload). Si llega, saltamos el upload.
    foto_id = _uuid()
    foto_key: Optional[str] = foto_key_in or None
    if foto_b64 and not foto_url and not foto_key:
        try:
            import storage_service as _st
            key = _st.key_for_rondin_foto(
                user.empresa_id,
                sesion.get("cliente_id") or "general",
                sesion.get("objetivo_id") or "general",
                sesion.get("asignacion_id") or "general",
                sesion_id, foto_id,
            )
            r = await _st.put_base64(
                key_prefix_fn=lambda **_k: key,
                base64_data=foto_b64, key_override=key,
                metadata={
                    "uploaded_by": user.user_id,
                    "sesion_id": sesion_id,
                    "foto_id": foto_id,
                },
            )
            foto_key = r["key"]
            foto_b64 = None  # ya está en el bucket
        except Exception as e:
            import logging
            logging.getLogger("sentinelx.rondines").warning(
                "rondin %s: subida al bucket falló (%s), fallback base64",
                sesion_id[:8], e,
            )

    foto = RondinFoto(
        id=foto_id,
        foto_base64=foto_b64,  # solo si upload falló
        foto_key=foto_key,
        tomada_at=_now(),
        lat=payload.get("lat"),
        lng=payload.get("lng"),
        nota=payload.get("nota"),
    ).model_dump()
    # Hidrata url para la respuesta
    try:
        import storage_service as _st
        await _st.hydrate_doc_urls(foto, [("foto_key", "foto_url")])
    except Exception:
        pass
    await db.rondines_sesiones.update_one(
        {"id": sesion_id},
        {"$push": {"fotos": foto}, "$set": {"updated_at": _now()}},
    )
    return {"ok": True, "total_fotos": len(sesion.get("fotos", [])) + 1, "foto": foto}


@rondines_router.post("/rondines/sesion/{sesion_id}/finalizar")
async def finalizar_sesion(
    sesion_id: str,
    payload: Dict[str, Any],
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    """Close the rondín session, compute duration and persist fin coords."""
    db = request.app.state.db
    sesion = await db.rondines_sesiones.find_one({
        "id": sesion_id,
        "empresa_id": user.empresa_id,
        "empleado_id": user.user_id,
        "estado": "en_curso",
        "deleted_at": None,
    }, {"_id": 0})
    if not sesion:
        raise HTTPException(status_code=404, detail="Sesión no encontrada o ya finalizada")

    fecha_fin = _now()
    fecha_inicio = sesion["fecha_inicio"]
    if isinstance(fecha_inicio, str):
        try:
            fecha_inicio = datetime.fromisoformat(fecha_inicio.replace("Z", "+00:00"))
        except Exception:
            fecha_inicio = fecha_fin
    # Motor returns datetimes as tz-naive (UTC). Normalize to tz-aware for the subtraction.
    if isinstance(fecha_inicio, datetime) and fecha_inicio.tzinfo is None:
        fecha_inicio = fecha_inicio.replace(tzinfo=timezone.utc)
    duracion_min = round((fecha_fin - fecha_inicio).total_seconds() / 60.0, 2)

    await db.rondines_sesiones.update_one(
        {"id": sesion_id},
        {"$set": {
            "estado": "finalizado",
            "fecha_fin": fecha_fin,
            "duracion_min": duracion_min,
            "lat_fin": payload.get("lat"),
            "lng_fin": payload.get("lng"),
            "updated_at": _now(),
        }},
    )
    return {"ok": True, "duracion_min": duracion_min, "puntos": len(sesion.get("puntos_leidos", [])), "fotos": len(sesion.get("fotos", []))}


@rondines_router.get("/rondines/sesiones")
async def list_sesiones(
    request: Request,
    fecha: Optional[str] = None,
    desde: Optional[str] = None,
    hasta: Optional[str] = None,
    objetivo_id: Optional[str] = None,
    estado: Optional[str] = None,
    user: CurrentUser = Depends(get_current_user),
):
    """List rondín sessions. Guards see only their own; admins see tenant-wide."""
    db = request.app.state.db
    q = _scope(user)
    if user.role == "agente_seguridad":
        q["empleado_id"] = user.user_id
    if fecha:
        q["fecha_operativa"] = fecha
    elif desde or hasta:
        rng: Dict[str, Any] = {}
        if desde:
            rng["$gte"] = desde[:10]
        if hasta:
            rng["$lte"] = hasta[:10]
        q["fecha_operativa"] = rng
    if objetivo_id:
        q["objetivo_id"] = objetivo_id
    if estado:
        q["estado"] = estado
    # Light projection — don't ship full base64 photos in the list view
    proj = {"_id": 0, "fotos.foto_base64": 0}
    cursor = db.rondines_sesiones.find(q, proj).sort("created_at", -1).limit(500)
    items: List[dict] = []
    async for doc in cursor:
        doc["total_puntos"] = len(doc.get("puntos_leidos", []))
        doc["total_fotos"] = len(doc.get("fotos", []))
        items.append(doc)
    return items


@rondines_router.get("/rondines/sesion/{sesion_id}")
async def get_sesion(
    sesion_id: str,
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    """Get full session detail (with photos)."""
    db = request.app.state.db
    q = _scope(user, {"id": sesion_id})
    if user.role == "agente_seguridad":
        q["empleado_id"] = user.user_id
    doc = await db.rondines_sesiones.find_one(q, {"_id": 0})
    if not doc:
        raise HTTPException(status_code=404, detail="No encontrada")
    # Iter 56.1 — hidratar presigned URLs en cada foto del array
    try:
        import storage_service as _st
        await _st.hydrate_nested_array_urls(
            doc, "fotos", [("foto_key", "foto_url")],
        )
    except Exception:
        pass
    return doc


@rondines_router.get("/rondines/sesion/{sesion_id}/puntos-esperados")
async def puntos_esperados_sesion(
    sesion_id: str,
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    """Returns the list of control points the guard should scan during this session,
    plus which ones are already scanned. Used by mobile to render progress (3/5).
    """
    db = request.app.state.db
    q = _scope(user, {"id": sesion_id})
    if user.role == "agente_seguridad":
        q["empleado_id"] = user.user_id
    sesion = await db.rondines_sesiones.find_one(q, {"_id": 0})
    if not sesion:
        raise HTTPException(status_code=404, detail="Sesión no encontrada")

    puesto_id = sesion.get("puesto_id")
    if not puesto_id:
        return {"esperados": [], "leidos_ids": [], "completados": 0, "total": 0}

    cursor = db.puntos_control.find(
        {"empresa_id": user.empresa_id, "puesto_id": puesto_id, "habilitado": True, "deleted_at": None},
        {"_id": 0, "id": 1, "nombre": 1, "ubicacion_referencia": 1, "descripcion": 1},
    ).sort("nombre", 1)
    esperados: List[dict] = [doc async for doc in cursor]
    leidos_ids = list({p.get("punto_id") for p in (sesion.get("puntos_leidos") or []) if p.get("punto_id")})
    return {
        "esperados": esperados,
        "leidos_ids": leidos_ids,
        "completados": sum(1 for e in esperados if e["id"] in leidos_ids),
        "total": len(esperados),
    }

