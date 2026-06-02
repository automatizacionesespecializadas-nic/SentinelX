"""Sentinel X — Empresas (tenants) CRUD — super_admin ONLY (Fase 6+).
Empresas are the multi-tenant boundary itself, so they require special handling:
- No empresa_id (they ARE the empresa)
- Uniqueness on `dominio_empresa`
- Only super_admin can manage them
"""
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, Depends, HTTPException, Request

from auth import CurrentUser, require_roles
from audit import audit
from models import Empresa


empresas_router = APIRouter(prefix="/api/v1")


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _strip(doc: dict) -> dict:
    doc.pop("_id", None)
    return doc


@empresas_router.get("/empresas")
async def list_empresas(
    request: Request,
    user: CurrentUser = Depends(require_roles("super_admin")),
) -> List[dict]:
    db = request.app.state.db
    cursor = db.empresas.find({"deleted_at": None}, {"_id": 0}).sort("created_at", -1)
    items = [doc async for doc in cursor]
    # Enrich with counts
    for it in items:
        eid = it["id"]
        it["usuarios_count"] = await db.usuarios.count_documents({"empresa_id": eid, "deleted_at": None})
    return items


@empresas_router.get("/empresas/{empresa_id}")
async def get_empresa(
    empresa_id: str,
    request: Request,
    user: CurrentUser = Depends(require_roles("super_admin")),
) -> dict:
    db = request.app.state.db
    doc = await db.empresas.find_one({"id": empresa_id, "deleted_at": None}, {"_id": 0})
    if not doc:
        raise HTTPException(status_code=404, detail="Empresa no encontrada")
    return doc


@empresas_router.post("/empresas")
async def create_empresa(
    payload: Dict[str, Any],
    request: Request,
    user: CurrentUser = Depends(require_roles("super_admin")),
) -> dict:
    """Create a new tenant (empresa).

    If the caller supplies `admin_nombre`, `admin_email`, and `admin_password`,
    we ALSO provision the first `admin_empresa` user inside the new tenant in
    the same transaction-like flow. The created admin gets
    `must_change_password=True` so the platform forces a password change on
    their first login (security best practice — initial passwords are typed
    by the super_admin and could be exposed in chat/email).
    """
    db = request.app.state.db
    if not payload.get("nombre") or not payload.get("dominio_empresa"):
        raise HTTPException(status_code=400, detail="`nombre` y `dominio_empresa` son obligatorios")

    # Carve out admin fields BEFORE building the Empresa model so they don't
    # leak into the empresa document.
    admin_nombre = (payload.pop("admin_nombre", "") or "").strip()
    admin_email_raw = (payload.pop("admin_email", "") or "").strip().lower()
    admin_password = payload.pop("admin_password", "") or ""

    # Normalize domain
    payload["dominio_empresa"] = str(payload["dominio_empresa"]).strip().lower()
    # Uniqueness
    existing = await db.empresas.find_one({"dominio_empresa": payload["dominio_empresa"], "deleted_at": None})
    if existing:
        raise HTTPException(status_code=409, detail="El dominio ya existe")

    # If admin info is partially provided, require all three together.
    create_admin = any([admin_nombre, admin_email_raw, admin_password])
    if create_admin:
        if not (admin_nombre and admin_email_raw and admin_password):
            raise HTTPException(
                status_code=400,
                detail="Para crear el administrador, ingrese nombre, email y contraseña",
            )
        # Reuse the password policy used by /auth/change-password.
        from password_routes import validate_password_policy  # late import to avoid cycle
        validate_password_policy(admin_password)
        # Ensure email is not already used (globally — emails are auth identifiers).
        dup_mail = await db.usuarios.find_one({"email": admin_email_raw, "deleted_at": None}, {"_id": 0, "id": 1})
        if dup_mail:
            raise HTTPException(status_code=409, detail="El email del administrador ya está en uso")

    try:
        obj = Empresa(**payload).model_dump()
    except Exception as e:
        raise HTTPException(status_code=400, detail=f"Datos inválidos: {e}")
    await db.empresas.insert_one(obj)
    await audit(db, user, action="create", resource="empresas", resource_id=obj["id"],
                after={"nombre": obj.get("nombre"), "dominio_empresa": obj.get("dominio_empresa")})

    # Provision the initial admin user if requested.
    if create_admin:
        from auth import hash_secret  # late import
        from models import Usuario  # late import
        admin_user = Usuario(
            empresa_id=obj["id"],
            nombre=admin_nombre,
            role="admin_empresa",
            email=admin_email_raw,
            password_hash=hash_secret(admin_password),
            must_change_password=True,
        ).model_dump()
        await db.usuarios.insert_one(admin_user)
        await audit(db, user, action="create", resource="usuarios", resource_id=admin_user["id"],
                    after={"nombre": admin_nombre, "email": admin_email_raw, "role": "admin_empresa",
                           "empresa_id": obj["id"], "must_change_password": True})
        # Echo admin metadata so the UI can confirm provisioning; never echo password back.
        obj["admin_created"] = {
            "id": admin_user["id"], "nombre": admin_nombre, "email": admin_email_raw,
            "must_change_password": True,
        }

    return _strip(obj)


@empresas_router.put("/empresas/{empresa_id}")
async def update_empresa(
    empresa_id: str,
    payload: Dict[str, Any],
    request: Request,
    user: CurrentUser = Depends(require_roles("super_admin")),
) -> dict:
    db = request.app.state.db
    payload.pop("id", None)
    payload.pop("created_at", None)
    payload.pop("deleted_at", None)
    # Admin provisioning fields are only valid on CREATE — ignore on update.
    payload.pop("admin_nombre", None)
    payload.pop("admin_email", None)
    payload.pop("admin_password", None)
    payload.pop("admin_created", None)
    if "dominio_empresa" in payload:
        payload["dominio_empresa"] = str(payload["dominio_empresa"]).strip().lower()
        # Check uniqueness across other empresas
        dup = await db.empresas.find_one({
            "dominio_empresa": payload["dominio_empresa"],
            "id": {"$ne": empresa_id},
            "deleted_at": None,
        })
        if dup:
            raise HTTPException(status_code=409, detail="El dominio ya está en uso")
    before = await db.empresas.find_one({"id": empresa_id, "deleted_at": None}, {"_id": 0})
    if not before:
        raise HTTPException(status_code=404, detail="Empresa no encontrada")
    result = await db.empresas.update_one({"id": empresa_id, "deleted_at": None}, {"$set": payload})
    if result.matched_count == 0:
        raise HTTPException(status_code=404, detail="Empresa no encontrada")
    after = await db.empresas.find_one({"id": empresa_id}, {"_id": 0})
    await audit(db, user, action="update", resource="empresas", resource_id=empresa_id,
                before={k: (before or {}).get(k) for k in payload.keys()},
                after={k: (after or {}).get(k) for k in payload.keys()})
    return after  # type: ignore


@empresas_router.delete("/empresas/{empresa_id}")
async def delete_empresa(
    empresa_id: str,
    request: Request,
    user: CurrentUser = Depends(require_roles("super_admin")),
) -> dict:
    db = request.app.state.db
    result = await db.empresas.update_one(
        {"id": empresa_id, "deleted_at": None},
        {"$set": {"deleted_at": _now(), "estado": "suspendido"}},
    )
    if result.matched_count == 0:
        raise HTTPException(status_code=404, detail="Empresa no encontrada")
    await audit(db, user, action="delete", resource="empresas", resource_id=empresa_id)
    return {"ok": True}


@empresas_router.patch("/empresas/{empresa_id}/toggle")
async def toggle_empresa(
    empresa_id: str,
    request: Request,
    user: CurrentUser = Depends(require_roles("super_admin")),
) -> dict:
    db = request.app.state.db
    doc = await db.empresas.find_one({"id": empresa_id, "deleted_at": None}, {"_id": 0})
    if not doc:
        raise HTTPException(status_code=404, detail="Empresa no encontrada")
    new_estado = "suspendido" if doc.get("estado") == "activo" else "activo"
    await db.empresas.update_one({"id": empresa_id}, {"$set": {"estado": new_estado}})
    await audit(db, user, action="toggle", resource="empresas", resource_id=empresa_id,
                before={"estado": doc.get("estado")}, after={"estado": new_estado})
    doc["estado"] = new_estado
    # Add habilitado-style field for CrudPanel uniform rendering
    doc["habilitado"] = (new_estado == "activo")
    return doc
