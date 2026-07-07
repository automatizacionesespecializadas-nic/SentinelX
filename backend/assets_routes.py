"""Sentinel X — Fase 4: Activos y Custodia.
Armas + AsignacionArma (chain of custody, NO doble asignación).
Nylon + AsignacionNylon.
Traslado de Valores (estados + tripulación).
All endpoints require admin/supervisor role (no agente_seguridad).
"""
from datetime import datetime
from typing import Any, Dict, Optional

from fastapi import APIRouter, Depends, HTTPException, Request

from auth import CurrentUser, get_current_user, require_roles
from permisos_routes import enforce_perm
from crud_routes import _list, _get, _create, _update, _delete, _toggle, _tenant_query, ADMIN_ROLES
from models import Arma, AsignacionArma, Nylon, AsignacionNylon, TipoArma, TipoObjetivo, TrasladoValor, _now, _uuid


assets_router = APIRouter(prefix="/api/v1")
VALID_ARMA_ESTADOS = {"disponible", "asignada", "mantenimiento", "inactiva"}
VALID_NYLON_ESTADOS = {"disponible", "asignado", "deteriorado", "reemplazado"}
VALID_TRASLADO_ESTADOS = {"programado", "en_ruta", "finalizado", "cancelado", "incidente"}


# ============== TIPOS DE ARMA (catalog) ==============
@assets_router.get("/tipos-arma")
async def list_tipos_arma(request: Request, user: CurrentUser = Depends(get_current_user)):
    return await _list(request.app.state.db, "tipos_arma", user)


@assets_router.post("/tipos-arma")
async def create_tipo_arma(
    payload: Dict[str, Any],
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    await enforce_perm(request.app.state.db, user, "tipos-arma", "create")
    nombre = (payload.get("nombre") or "").strip()
    if not nombre:
        raise HTTPException(status_code=400, detail="Campo requerido: nombre")
    db = request.app.state.db
    # Unique nombre per empresa (case-insensitive)
    dup = await db.tipos_arma.find_one(
        {"empresa_id": user.empresa_id, "nombre": {"$regex": f"^{nombre}$", "$options": "i"}, "deleted_at": None},
        {"_id": 0},
    )
    if dup:
        raise HTTPException(status_code=400, detail="Tipo de arma ya existe")
    payload["nombre"] = nombre
    return await _create(db, "tipos_arma", TipoArma, payload, user)


@assets_router.put("/tipos-arma/{item_id}")
async def update_tipo_arma(
    item_id: str,
    payload: Dict[str, Any],
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    await enforce_perm(request.app.state.db, user, "tipos-arma", "edit")
    if "nombre" in payload and payload["nombre"]:
        payload["nombre"] = str(payload["nombre"]).strip()
    return await _update(request.app.state.db, "tipos_arma", item_id, payload, user)


@assets_router.delete("/tipos-arma/{item_id}")
async def delete_tipo_arma(
    item_id: str,
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    await enforce_perm(request.app.state.db, user, "tipos-arma", "delete")
    # Soft-delete; we don't cascade — existing armas keep the stored display name.
    return await _delete(request.app.state.db, "tipos_arma", item_id, user)


@assets_router.patch("/tipos-arma/{item_id}/toggle")
async def toggle_tipo_arma(
    item_id: str,
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    await enforce_perm(request.app.state.db, user, "tipos-arma", "edit")
    return await _toggle(request.app.state.db, "tipos_arma", item_id, user)


# ============== TIPOS DE OBJETIVO (catalog) ==============
@assets_router.get("/tipos-objetivo")
async def list_tipos_objetivo(request: Request, user: CurrentUser = Depends(get_current_user)):
    return await _list(request.app.state.db, "tipos_objetivo", user)


@assets_router.post("/tipos-objetivo")
async def create_tipo_objetivo(
    payload: Dict[str, Any],
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    await enforce_perm(request.app.state.db, user, "tipos-objetivo", "create")
    nombre = (payload.get("nombre") or "").strip()
    if not nombre:
        raise HTTPException(status_code=400, detail="Campo requerido: nombre")
    db = request.app.state.db
    dup = await db.tipos_objetivo.find_one(
        {"empresa_id": user.empresa_id, "nombre": {"$regex": f"^{nombre}$", "$options": "i"}, "deleted_at": None},
        {"_id": 0},
    )
    if dup:
        raise HTTPException(status_code=400, detail="Tipo de objetivo ya existe")
    payload["nombre"] = nombre
    return await _create(db, "tipos_objetivo", TipoObjetivo, payload, user)


@assets_router.put("/tipos-objetivo/{item_id}")
async def update_tipo_objetivo(
    item_id: str,
    payload: Dict[str, Any],
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    await enforce_perm(request.app.state.db, user, "tipos-objetivo", "edit")
    if "nombre" in payload and payload["nombre"]:
        payload["nombre"] = str(payload["nombre"]).strip()
    return await _update(request.app.state.db, "tipos_objetivo", item_id, payload, user)


@assets_router.delete("/tipos-objetivo/{item_id}")
async def delete_tipo_objetivo(
    item_id: str,
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    await enforce_perm(request.app.state.db, user, "tipos-objetivo", "delete")
    return await _delete(request.app.state.db, "tipos_objetivo", item_id, user)


@assets_router.patch("/tipos-objetivo/{item_id}/toggle")
async def toggle_tipo_objetivo(
    item_id: str,
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    await enforce_perm(request.app.state.db, user, "tipos-objetivo", "edit")
    return await _toggle(request.app.state.db, "tipos_objetivo", item_id, user)


# ============== ARMAS ==============
@assets_router.get("/armas")
async def list_armas(request: Request, user: CurrentUser = Depends(get_current_user)):
    await enforce_perm(request.app.state.db, user, "armas", "view")
    return await _list(request.app.state.db, "armas", user)


@assets_router.post("/armas")
async def create_arma(
    payload: Dict[str, Any],
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    await enforce_perm(request.app.state.db, user, "armas", "create")
    for f in ("tipo_arma", "serie"):
        if not payload.get(f):
            raise HTTPException(status_code=400, detail=f"Campo requerido: {f}")
    estado = payload.get("estado", "disponible")
    if estado not in VALID_ARMA_ESTADOS:
        raise HTTPException(status_code=400, detail=f"Estado inválido: {estado}")
    db = request.app.state.db
    # Unique serie per empresa
    dup = await db.armas.find_one(
        {"empresa_id": user.empresa_id, "serie": payload["serie"], "deleted_at": None}, {"_id": 0}
    )
    if dup:
        raise HTTPException(status_code=400, detail="Serie ya registrada")
    return await _create(db, "armas", Arma, payload, user)


@assets_router.put("/armas/{item_id}")
async def update_arma(
    item_id: str,
    payload: Dict[str, Any],
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    await enforce_perm(request.app.state.db, user, "armas", "edit")
    if "estado" in payload and payload["estado"] not in VALID_ARMA_ESTADOS:
        raise HTTPException(status_code=400, detail="Estado inválido")
    return await _update(request.app.state.db, "armas", item_id, payload, user)


@assets_router.delete("/armas/{item_id}")
async def delete_arma(
    item_id: str,
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    await enforce_perm(request.app.state.db, user, "armas", "delete")
    return await _delete(request.app.state.db, "armas", item_id, user)


@assets_router.patch("/armas/{item_id}/toggle")
async def toggle_arma(
    item_id: str,
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    await enforce_perm(request.app.state.db, user, "armas", "edit")
    return await _toggle(request.app.state.db, "armas", item_id, user)


# ============== ASIGNACION ARMAS (chain of custody) ==============
@assets_router.get("/asignaciones-armas")
async def list_asign_armas(
    request: Request,
    activa: Optional[bool] = None,
    arma_id: Optional[str] = None,
    user: CurrentUser = Depends(get_current_user),
):
    await enforce_perm(request.app.state.db, user, "armas", "view")
    extra: Dict[str, Any] = {}
    if activa is not None:
        extra["activa"] = activa
    if arma_id:
        extra["arma_id"] = arma_id
    return await _list(request.app.state.db, "asignaciones_armas", user, extra or None)


@assets_router.post("/asignaciones-armas")
async def asignar_arma(
    payload: Dict[str, Any],
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    await enforce_perm(request.app.state.db, user, "armas", "create")
    """Create chain-of-custody assignment. CRITICAL: no doble asignación."""
    for f in ("arma_id", "empleado_id", "fecha_asignacion"):
        if not payload.get(f):
            raise HTTPException(status_code=400, detail=f"Campo requerido: {f}")
    db = request.app.state.db
    # validate arma belongs to empresa and is disponible/asignada
    arma = await db.armas.find_one(
        {"id": payload["arma_id"], "empresa_id": user.empresa_id, "deleted_at": None}, {"_id": 0}
    )
    if not arma:
        raise HTTPException(status_code=400, detail="Arma no encontrada")
    if arma.get("estado") in ("mantenimiento", "inactiva"):
        raise HTTPException(status_code=400, detail=f"Arma en estado {arma['estado']}")
    # NO doble asignación: no other active assignment for this arma
    active = await db.asignaciones_armas.find_one(
        {
            "empresa_id": user.empresa_id,
            "arma_id": payload["arma_id"],
            "activa": True,
            "deleted_at": None,
        },
        {"_id": 0},
    )
    if active:
        raise HTTPException(status_code=400, detail="El arma ya tiene una asignación activa. Devuélvala primero.")
    payload["entregado_por"] = payload.get("entregado_por") or user.user_id
    payload["activa"] = True
    asign = await _create(db, "asignaciones_armas", AsignacionArma, payload, user)
    # Update arma estado
    await db.armas.update_one(
        {"id": payload["arma_id"], "empresa_id": user.empresa_id},
        {"$set": {"estado": "asignada", "ubicacion_actual": f"asignada:{payload['empleado_id']}"}},
    )
    return asign


@assets_router.post("/asignaciones-armas/{item_id}/devolver")
async def devolver_arma(
    item_id: str,
    payload: Dict[str, Any],
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    await enforce_perm(request.app.state.db, user, "armas", "edit")
    """Mark assignment as returned. Updates arma estado back to disponible."""
    db = request.app.state.db
    asign = await db.asignaciones_armas.find_one(
        _tenant_query(user, {"id": item_id}), {"_id": 0}
    )
    if not asign:
        raise HTTPException(status_code=404, detail="No encontrada")
    if not asign.get("activa"):
        raise HTTPException(status_code=400, detail="Asignación ya devuelta")
    updates = {
        "activa": False,
        "fecha_devolucion": payload.get("fecha_devolucion") or datetime.utcnow().date().isoformat(),
        "recibido_por": payload.get("recibido_por") or user.user_id,
    }
    if payload.get("observaciones"):
        updates["observaciones"] = (asign.get("observaciones") or "") + "\n[DEV] " + payload["observaciones"]
    if payload.get("firma_base64"):
        updates["firma_base64"] = payload["firma_base64"]
    await db.asignaciones_armas.update_one(
        _tenant_query(user, {"id": item_id}), {"$set": updates}
    )
    await db.armas.update_one(
        {"id": asign["arma_id"], "empresa_id": user.empresa_id},
        {"$set": {"estado": "disponible", "ubicacion_actual": None}},
    )
    doc = await db.asignaciones_armas.find_one({"id": item_id}, {"_id": 0})
    return doc


@assets_router.delete("/asignaciones-armas/{item_id}")
async def delete_asign_arma(
    item_id: str,
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    await enforce_perm(request.app.state.db, user, "armas", "delete")
    return await _delete(request.app.state.db, "asignaciones_armas", item_id, user)


# ============== NYLON ==============
@assets_router.get("/nylon")
async def list_nylon(request: Request, user: CurrentUser = Depends(get_current_user)):
    await enforce_perm(request.app.state.db, user, "nylon", "view")
    return await _list(request.app.state.db, "nylon", user)


@assets_router.post("/nylon")
async def create_nylon(
    payload: Dict[str, Any],
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    await enforce_perm(request.app.state.db, user, "nylon", "create")
    if not payload.get("codigo"):
        raise HTTPException(status_code=400, detail="Código requerido")
    if payload.get("estado") and payload["estado"] not in VALID_NYLON_ESTADOS:
        raise HTTPException(status_code=400, detail="Estado inválido")
    db = request.app.state.db
    dup = await db.nylon.find_one(
        {"empresa_id": user.empresa_id, "codigo": payload["codigo"], "deleted_at": None}, {"_id": 0}
    )
    if dup:
        raise HTTPException(status_code=400, detail="Código ya registrado")
    return await _create(db, "nylon", Nylon, payload, user)


@assets_router.put("/nylon/{item_id}")
async def update_nylon(
    item_id: str,
    payload: Dict[str, Any],
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    await enforce_perm(request.app.state.db, user, "nylon", "edit")
    if "estado" in payload and payload["estado"] not in VALID_NYLON_ESTADOS:
        raise HTTPException(status_code=400, detail="Estado inválido")
    return await _update(request.app.state.db, "nylon", item_id, payload, user)


@assets_router.delete("/nylon/{item_id}")
async def delete_nylon(item_id: str, request: Request, user: CurrentUser = Depends(get_current_user)):
    await enforce_perm(request.app.state.db, user, "nylon", "delete")
    return await _delete(request.app.state.db, "nylon", item_id, user)


@assets_router.patch("/nylon/{item_id}/toggle")
async def toggle_nylon(item_id: str, request: Request, user: CurrentUser = Depends(get_current_user)):
    await enforce_perm(request.app.state.db, user, "nylon", "edit")
    return await _toggle(request.app.state.db, "nylon", item_id, user)


# ============== ASIGNACION NYLON ==============
@assets_router.get("/asignaciones-nylon")
async def list_asign_nylon(
    request: Request,
    activa: Optional[bool] = None,
    user: CurrentUser = Depends(get_current_user),
):
    await enforce_perm(request.app.state.db, user, "nylon", "view")
    extra = {"activa": activa} if activa is not None else None
    return await _list(request.app.state.db, "asignaciones_nylon", user, extra)


@assets_router.post("/asignaciones-nylon")
async def asignar_nylon(
    payload: Dict[str, Any],
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    await enforce_perm(request.app.state.db, user, "nylon", "create")
    for f in ("nylon_id", "empleado_id", "fecha_entrega"):
        if not payload.get(f):
            raise HTTPException(status_code=400, detail=f"Campo requerido: {f}")
    db = request.app.state.db
    payload["activa"] = True
    asign = await _create(db, "asignaciones_nylon", AsignacionNylon, payload, user)
    await db.nylon.update_one(
        {"id": payload["nylon_id"], "empresa_id": user.empresa_id},
        {"$set": {"estado": "asignado"}},
    )
    return asign


@assets_router.delete("/asignaciones-nylon/{item_id}")
async def delete_asign_nylon(item_id: str, request: Request, user: CurrentUser = Depends(get_current_user)):
    await enforce_perm(request.app.state.db, user, "nylon", "delete")
    return await _delete(request.app.state.db, "asignaciones_nylon", item_id, user)


# ============== TRASLADO VALORES ==============
@assets_router.get("/traslados")
async def list_traslados(
    request: Request,
    estado: Optional[str] = None,
    fecha: Optional[str] = None,
    user: CurrentUser = Depends(get_current_user),
):
    await enforce_perm(request.app.state.db, user, "traslados", "view")
    extra: Dict[str, Any] = {}
    if estado:
        extra["estado"] = estado
    if fecha:
        extra["fecha"] = fecha
    return await _list(request.app.state.db, "traslados", user, extra or None)


@assets_router.post("/traslados")
async def create_traslado(
    payload: Dict[str, Any],
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    await enforce_perm(request.app.state.db, user, "traslados", "create")
    for f in ("codigo_servicio", "cliente_id", "objetivo_id", "fecha"):
        if not payload.get(f):
            raise HTTPException(status_code=400, detail=f"Campo requerido: {f}")
    estado = payload.get("estado", "programado")
    if estado not in VALID_TRASLADO_ESTADOS:
        raise HTTPException(status_code=400, detail="Estado inválido")
    db = request.app.state.db
    dup = await db.traslados.find_one(
        {"empresa_id": user.empresa_id, "codigo_servicio": payload["codigo_servicio"], "deleted_at": None},
        {"_id": 0},
    )
    if dup:
        raise HTTPException(status_code=400, detail="Código de servicio ya existe")
    return await _create(db, "traslados", TrasladoValor, payload, user)


@assets_router.put("/traslados/{item_id}")
async def update_traslado(
    item_id: str,
    payload: Dict[str, Any],
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    await enforce_perm(request.app.state.db, user, "traslados", "edit")
    if "estado" in payload and payload["estado"] not in VALID_TRASLADO_ESTADOS:
        raise HTTPException(status_code=400, detail="Estado inválido")
    return await _update(request.app.state.db, "traslados", item_id, payload, user)


@assets_router.post("/traslados/{item_id}/transicion")
async def transicion_traslado(
    item_id: str,
    payload: Dict[str, Any],
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    await enforce_perm(request.app.state.db, user, "traslados", "edit")
    """State machine: programado→en_ruta→finalizado/incidente, programado→cancelado.
    Records hora_salida/hora_llegada automatically on transition.
    """
    db = request.app.state.db
    nuevo = payload.get("estado")
    if nuevo not in VALID_TRASLADO_ESTADOS:
        raise HTTPException(status_code=400, detail="Estado inválido")
    trans = {
        "programado": {"en_ruta", "cancelado"},
        "en_ruta": {"finalizado", "incidente"},
    }
    cur = await db.traslados.find_one(_tenant_query(user, {"id": item_id}), {"_id": 0})
    if not cur:
        raise HTTPException(status_code=404, detail="Traslado no encontrado")
    allowed = trans.get(cur["estado"], set())
    if nuevo not in allowed:
        raise HTTPException(
            status_code=400,
            detail=f"Transición {cur['estado']}→{nuevo} no permitida",
        )
    updates: Dict[str, Any] = {"estado": nuevo}
    now_iso = datetime.utcnow().isoformat()
    if nuevo == "en_ruta":
        updates["hora_salida"] = now_iso
    if nuevo in ("finalizado", "incidente"):
        updates["hora_llegada"] = now_iso
    if nuevo == "incidente" and payload.get("incidentes"):
        updates["incidentes"] = payload["incidentes"]
    await db.traslados.update_one(_tenant_query(user, {"id": item_id}), {"$set": updates})
    doc = await db.traslados.find_one({"id": item_id}, {"_id": 0})
    return doc


@assets_router.delete("/traslados/{item_id}")
async def delete_traslado(item_id: str, request: Request, user: CurrentUser = Depends(get_current_user)):
    await enforce_perm(request.app.state.db, user, "traslados", "delete")
    return await _delete(request.app.state.db, "traslados", item_id, user)
