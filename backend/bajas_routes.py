"""Sentinel X — Bajas de Empleados (employee deactivation records).

Tracks every deactivation event with its motivo. Reactivation does NOT
delete the record — it sets `reactivado_at` so the history is preserved.

Endpoints
---------
- POST /empleados/{id}/dar-de-baja  : create baja + set is_active=false
- POST /empleados/{id}/reactivar    : mark active baja as reactivated + set is_active=true
- GET  /bajas                       : list with filters (motivo, desde, hasta, empleado_id, incluir_reactivadas)
- GET  /bajas/{id}                  : detail
"""
from datetime import datetime, date
from typing import Optional, List
from fastapi import APIRouter, Depends, HTTPException, Request, Query
from pydantic import BaseModel, Field

from auth import CurrentUser, get_current_user, require_roles
from permisos_routes import enforce_perm
from audit import audit
from models import BajaEmpleado, _now


bajas_router = APIRouter(prefix="/api/v1")

ADMIN_ROLES = ("super_admin", "admin_empresa", "supervisor")

MOTIVOS_VALIDOS = {
    "despido",
    "renuncia",
    "abandono",
    "maternidad",
    "fin_de_contrato",
    "jubilacion",
    "fallecimiento",
    "otro",
}


def _strip(doc: Optional[dict]) -> Optional[dict]:
    if doc:
        doc.pop("_id", None)
    return doc


def _tenant_query(user: CurrentUser, extra: Optional[dict] = None) -> dict:
    q = {"deleted_at": None}
    if user.role != "super_admin":
        q["empresa_id"] = user.empresa_id
    if extra:
        q.update(extra)
    return q


# ============ REQUEST PAYLOADS ============
class DarDeBajaRequest(BaseModel):
    motivo: str
    fecha_baja: Optional[str] = None  # YYYY-MM-DD, default today
    descripcion: Optional[str] = None


class ReactivarRequest(BaseModel):
    motivo: Optional[str] = None  # optional note for the reactivation


# ============ POST /empleados/{id}/dar-de-baja ============
@bajas_router.post("/empleados/{empleado_id}/dar-de-baja")
async def dar_de_baja(
    empleado_id: str,
    payload: DarDeBajaRequest,
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    await enforce_perm(request.app.state.db, user, "empleados", "edit")
    db = request.app.state.db
    motivo = (payload.motivo or "").strip().lower()
    if motivo not in MOTIVOS_VALIDOS:
        raise HTTPException(
            status_code=400,
            detail=(
                "Motivo inválido. Permitidos: "
                + ", ".join(sorted(MOTIVOS_VALIDOS))
            ),
        )

    emp = await db.usuarios.find_one(
        _tenant_query(user, {"id": empleado_id}), {"_id": 0}
    )
    if not emp:
        raise HTTPException(status_code=404, detail="Empleado no encontrado")

    if not emp.get("is_active", True):
        raise HTTPException(
            status_code=400,
            detail="El empleado ya está dado de baja",
        )

    fecha_baja = payload.fecha_baja or date.today().isoformat()

    # snapshot cargo
    cargo_nombre = None
    if emp.get("cargo_id"):
        cargo = await db.cargos.find_one(
            {"id": emp["cargo_id"], "empresa_id": emp["empresa_id"], "deleted_at": None},
            {"_id": 0, "nombre": 1},
        )
        if cargo:
            cargo_nombre = cargo.get("nombre")

    # resolve registrante
    reg = await db.usuarios.find_one(
        {"id": user.user_id, "empresa_id": emp["empresa_id"]}, {"_id": 0, "nombre": 1}
    )

    baja = BajaEmpleado(
        empresa_id=emp["empresa_id"],
        empleado_id=empleado_id,
        empleado_nombre=emp.get("nombre"),
        empleado_codigo=emp.get("codigo_empleado"),
        cargo_id=emp.get("cargo_id"),
        cargo_nombre=cargo_nombre,
        fecha_baja=fecha_baja,
        motivo=motivo,
        descripcion=payload.descripcion,
        registrado_por_id=user.user_id,
        registrado_por_nombre=(reg or {}).get("nombre"),
    ).model_dump()
    await db.bajas_empleados.insert_one(baja)

    # Disable employee
    await db.usuarios.update_one(
        {"id": empleado_id, "empresa_id": emp["empresa_id"]},
        {"$set": {"is_active": False, "updated_at": _now()}},
    )

    # Disable any active asignaciones (so they don't appear in operational queries)
    await db.asignaciones.update_many(
        {"oficial_id": empleado_id, "empresa_id": emp["empresa_id"], "deleted_at": None, "habilitado": True},
        {"$set": {"habilitado": False, "updated_at": _now()}},
    )

    await audit(
        db, user, action="dar_de_baja", resource="empleado",
        resource_id=empleado_id, user_nombre=(reg or {}).get("nombre"),
        ip=request.client.host if request.client else None,
        extra={"motivo": motivo, "fecha_baja": fecha_baja, "baja_id": baja["id"]},
    )

    return _strip(baja)


# ============ POST /empleados/{id}/reactivar ============
@bajas_router.post("/empleados/{empleado_id}/reactivar")
async def reactivar_empleado(
    empleado_id: str,
    payload: ReactivarRequest,
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    await enforce_perm(request.app.state.db, user, "empleados", "edit")
    db = request.app.state.db
    emp = await db.usuarios.find_one(
        _tenant_query(user, {"id": empleado_id}), {"_id": 0}
    )
    if not emp:
        raise HTTPException(status_code=404, detail="Empleado no encontrado")
    if emp.get("is_active", True):
        raise HTTPException(
            status_code=400,
            detail="El empleado ya está activo",
        )

    # find most recent active (not reactivated) baja
    activa = await db.bajas_empleados.find_one(
        _tenant_query(user, {"empleado_id": empleado_id, "reactivado_at": None}),
        sort=[("created_at", -1)],
    )
    if activa:
        reg = await db.usuarios.find_one(
            {"id": user.user_id, "empresa_id": emp["empresa_id"]}, {"_id": 0, "nombre": 1}
        )
        await db.bajas_empleados.update_one(
            {"id": activa["id"], "empresa_id": emp["empresa_id"]},
            {
                "$set": {
                    "reactivado_at": _now(),
                    "reactivado_por_id": user.user_id,
                    "reactivado_por_nombre": (reg or {}).get("nombre"),
                    "reactivado_motivo": payload.motivo,
                    "updated_at": _now(),
                }
            },
        )

    await db.usuarios.update_one(
        {"id": empleado_id, "empresa_id": emp["empresa_id"]},
        {"$set": {"is_active": True, "updated_at": _now()}},
    )

    await audit(
        db, user, action="reactivar", resource="empleado",
        resource_id=empleado_id,
        ip=request.client.host if request.client else None,
        extra={
            "baja_id": (activa or {}).get("id"),
            "nota": payload.motivo,
        },
    )
    updated = await db.usuarios.find_one(
        {"id": empleado_id, "empresa_id": emp["empresa_id"]}, {"_id": 0}
    )
    return _strip(updated)


# ============ GET /bajas (list) ============
@bajas_router.get("/bajas")
async def list_bajas(
    request: Request,
    desde: Optional[str] = Query(None, description="YYYY-MM-DD"),
    hasta: Optional[str] = Query(None, description="YYYY-MM-DD"),
    motivo: Optional[str] = Query(None),
    empleado_id: Optional[str] = Query(None),
    incluir_reactivadas: bool = Query(True),
    user: CurrentUser = Depends(get_current_user),
):
    db = request.app.state.db
    # SIX SIGMA — Bajas contienen PII sensible del empleado (motivo,
    # descripción, fecha). Se enforcea con el recurso `empleados.view`
    # (unidad de acceso natural: quien puede ver empleados, puede ver
    # sus bajas). No usamos "bajas" porque no está en RESOURCE_CATALOG
    # y enforce_perm haría bypass silencioso en resources desconocidos.
    await enforce_perm(db, user, "empleados", "view")
    q = _tenant_query(user)
    if motivo:
        q["motivo"] = motivo.lower()
    if empleado_id:
        q["empleado_id"] = empleado_id
    if not incluir_reactivadas:
        q["reactivado_at"] = None
    if desde or hasta:
        rng: dict = {}
        if desde:
            rng["$gte"] = desde
        if hasta:
            rng["$lte"] = hasta
        q["fecha_baja"] = rng

    cursor = db.bajas_empleados.find(q, {"_id": 0}).sort("fecha_baja", -1).limit(2000)
    items = [doc async for doc in cursor]

    # Enrich with empresa_nombre for super_admin (non-persistent)
    if user.role == "super_admin" and items:
        emp_ids = {it.get("empresa_id") for it in items if it.get("empresa_id")}
        if emp_ids:
            empresas = {
                e["id"]: e.get("nombre", "—")
                async for e in db.empresas.find(
                    {"id": {"$in": list(emp_ids)}}, {"_id": 0, "id": 1, "nombre": 1}
                )
            }
            for it in items:
                it["empresa_nombre"] = empresas.get(it.get("empresa_id"), "—")

    return items


# ============ GET /bajas/{id} ============
@bajas_router.get("/bajas/{baja_id}")
async def get_baja(
    baja_id: str,
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    db = request.app.state.db
    await enforce_perm(db, user, "empleados", "view")
    doc = await db.bajas_empleados.find_one(
        _tenant_query(user, {"id": baja_id}), {"_id": 0}
    )
    if not doc:
        raise HTTPException(status_code=404, detail="Baja no encontrada")
    return _strip(doc)
