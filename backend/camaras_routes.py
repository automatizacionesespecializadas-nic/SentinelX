"""Camera failure reports — multi-tenant, with auto-archive 24h after repair."""
from __future__ import annotations
from datetime import datetime, timezone, timedelta
from typing import Any, Dict, Optional
from uuid import uuid4

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel

from auth import CurrentUser, require_roles, get_current_user
from permisos_routes import enforce_perm

router = APIRouter(prefix="/camaras", tags=["camaras"])

ADMIN_ROLES = ("super_admin", "admin_empresa", "supervisor", "monitoreo",
               "jefe", "gerente", "rrhh")


def _now() -> datetime:
    return datetime.now(timezone.utc)


class CamaraIn(BaseModel):
    cliente_id: str
    objetivo_id: Optional[str] = None
    marca: str
    modelo: str
    ubicacion_fisica: str
    status: str = "danada"  # danada | reparada


@router.get("")
async def list_camaras(
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    """Returns all cameras with status=danada OR reparada<24h.

    Older repaired entries are archived (still in DB, hidden from view).
    """
    db = request.app.state.db
    cutoff = _now() - timedelta(hours=24)
    q: Dict[str, Any] = {
        "empresa_id": user.empresa_id,
        "deleted_at": None,
        "$or": [
            {"status": "danada"},
            {"status": "reparada", "fecha_reparacion": {"$gte": cutoff}},
        ],
    }
    if user.role == "cliente" and user.cliente_id:
        q["cliente_id"] = user.cliente_id
    rows = await db.camaras.find(q, {"_id": 0}).sort("created_at", -1).to_list(500)
    return rows


@router.post("")
async def create_camara(
    payload: CamaraIn,
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    await enforce_perm(request.app.state.db, user, "camaras", "create")
    db = request.app.state.db
    now = _now()
    doc = {
        "id": str(uuid4()),
        "empresa_id": user.empresa_id,
        "cliente_id": payload.cliente_id,
        "objetivo_id": payload.objetivo_id,
        "marca": payload.marca,
        "modelo": payload.modelo,
        "ubicacion_fisica": payload.ubicacion_fisica,
        "status": "danada" if payload.status != "reparada" else "reparada",
        "fecha_reporte": now,
        "fecha_reparacion": now if payload.status == "reparada" else None,
        "created_at": now,
        "updated_at": now,
        "deleted_at": None,
        "habilitado": True,
        "is_active": True,
    }
    await db.camaras.insert_one(dict(doc))
    return doc


@router.put("/{item_id}")
async def update_camara(
    item_id: str,
    payload: Dict[str, Any],
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    await enforce_perm(request.app.state.db, user, "camaras", "edit")
    await enforce_perm(request.app.state.db, user, "camaras", "edit")
    db = request.app.state.db
    doc = await db.camaras.find_one({"id": item_id, "empresa_id": user.empresa_id}, {"_id": 0})
    if not doc:
        raise HTTPException(status_code=404, detail="Cámara no encontrada")
    updates: Dict[str, Any] = {"updated_at": _now()}
    for k in ("cliente_id", "objetivo_id", "marca", "modelo", "ubicacion_fisica"):
        if k in payload:
            updates[k] = payload[k]
    if "status" in payload:
        new_status = "reparada" if payload["status"] == "reparada" else "danada"
        updates["status"] = new_status
        # When transitioning to reparada, stamp the repair time so the
        # 24-hour grace window starts from now.
        if new_status == "reparada" and doc.get("status") != "reparada":
            updates["fecha_reparacion"] = _now()
        elif new_status == "danada":
            updates["fecha_reparacion"] = None
    await db.camaras.update_one({"id": item_id, "empresa_id": user.empresa_id}, {"$set": updates})
    return {**doc, **updates}


@router.patch("/{item_id}/reparar")
async def marcar_reparada(
    item_id: str,
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    await enforce_perm(request.app.state.db, user, "camaras", "edit")
    await enforce_perm(request.app.state.db, user, "camaras", "edit")
    db = request.app.state.db
    r = await db.camaras.update_one(
        {"id": item_id, "empresa_id": user.empresa_id},
        {"$set": {"status": "reparada", "fecha_reparacion": _now(), "updated_at": _now()}},
    )
    if r.matched_count == 0:
        raise HTTPException(status_code=404, detail="Cámara no encontrada")
    return {"ok": True}


@router.delete("/{item_id}")
async def delete_camara(
    item_id: str,
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    await enforce_perm(request.app.state.db, user, "camaras", "delete")
    await enforce_perm(request.app.state.db, user, "camaras", "delete")
    db = request.app.state.db
    r = await db.camaras.update_one(
        {"id": item_id, "empresa_id": user.empresa_id},
        {"$set": {"deleted_at": _now()}},
    )
    if r.matched_count == 0:
        raise HTTPException(status_code=404, detail="Cámara no encontrada")
    return {"ok": True}


async def count_camaras_danadas(db, empresa_id: str, cliente_id: Optional[str] = None) -> int:
    """Helper used by /dashboard/notifications & /dashboard/stats."""
    q: Dict[str, Any] = {"empresa_id": empresa_id, "status": "danada", "deleted_at": None}
    if cliente_id:
        q["cliente_id"] = cliente_id
    return await db.camaras.count_documents(q)
