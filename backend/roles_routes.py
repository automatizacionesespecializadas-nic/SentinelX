"""Dynamic Role CRUD — Iter 33.

Storage: collection `roles` — one document per (empresa_id, key).
System roles are seeded idempotently at startup with `es_sistema=true` and
cannot be edited/deleted. Tenants can create additional operational roles;
these appear in the permissions matrix with empty perms by default.

Visibility contract:
* `super_admin` sees ALL roles across ALL tenants (including system roles
  in the "sentinelx-app" master empresa).
* `admin_empresa` and other operational roles see only their tenant's roles
  AND cannot see `super_admin` NOR `admin_empresa` — enforced server-side.
* Only `super_admin` can CREATE roles with key = "admin_empresa"
  (auto-blocked in create endpoint).

Assignment contract:
* System roles keep the `_ROLE_ASSIGN_MATRIX` hierarchy (crud_routes.py).
* Dynamic roles are assignable by anyone with `empleados.edit` — but they
  can NEVER escalate to a system role via create/update endpoints
  (protection already in place via whitelist).
"""
from __future__ import annotations

from datetime import datetime, timezone
from typing import Any, Dict, List

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, Field

from auth import CurrentUser, get_current_user
from models import _now, _uuid
from permisos_routes import enforce_perm


router = APIRouter(prefix="/roles", tags=["roles"])


# ============================================================================
# System roles catalog — canonical source of truth.
# ============================================================================
# Every empresa gets these seeded at startup. Their `key` is IMMUTABLE and
# matches the historical hardcoded strings so ALL existing users/matrices
# keep working without data migration.
# ============================================================================
SYSTEM_ROLES: List[Dict[str, str]] = [
    {"key": "super_admin",       "nombre": "Super Admin",     "descripcion": "Administrador de plataforma con acceso cross-tenant."},
    {"key": "admin_empresa",     "nombre": "Admin Empresa",   "descripcion": "Dueño del tenant con acceso completo a la empresa."},
    {"key": "gerente",           "nombre": "Gerente",         "descripcion": "Acceso completo a nivel operativo del tenant."},
    {"key": "supervisor",        "nombre": "Supervisor",      "descripcion": "Gestión operativa: bitácora, incidencias, asignaciones."},
    {"key": "monitoreo",         "nombre": "Monitoreo",       "descripcion": "Vista de operaciones en vivo y GPS."},
    {"key": "rrhh",              "nombre": "RRHH",            "descripcion": "Gestión de empleados, turnos y capacitaciones."},
    {"key": "jefe",              "nombre": "Jefe",            "descripcion": "Vista ejecutiva de operaciones."},
    {"key": "cliente",           "nombre": "Cliente",         "descripcion": "Vista scoped al propio cliente."},
    {"key": "agente_seguridad",  "nombre": "Oficial",         "descripcion": "Guardia operativo: bitácora, incidencias, pánico."},
]

# Roles HIDDEN for anyone except super_admin.
HIDDEN_FROM_TENANT: set = {"super_admin", "admin_empresa"}


# ============================================================================
# SEED — Idempotent bootstrap at backend startup.
# ============================================================================
async def seed_system_roles(db) -> Dict[str, int]:
    """Ensures the 9 system roles exist for every existing tenant.

    Idempotent: safe to call every boot. Never overwrites user edits on
    `nombre`/`descripcion` (only inserts missing ones).

    Returns metrics {"seeded": N, "empresas": M}.
    """
    empresas_ids = [
        e["id"] async for e in db.empresas.find({"deleted_at": None}, {"_id": 0, "id": 1})
    ]
    if not empresas_ids:
        return {"seeded": 0, "empresas": 0}

    seeded = 0
    for eid in empresas_ids:
        existing = {
            r["key"] async for r in db.roles.find(
                {"empresa_id": eid, "deleted_at": None}, {"_id": 0, "key": 1}
            )
        }
        for spec in SYSTEM_ROLES:
            if spec["key"] in existing:
                continue
            await db.roles.insert_one({
                "id": _uuid(),
                "empresa_id": eid,
                "key": spec["key"],
                "nombre": spec["nombre"],
                "descripcion": spec["descripcion"],
                "es_sistema": True,
                "created_at": _now(),
                "updated_at": _now(),
                "deleted_at": None,
            })
            seeded += 1
    return {"seeded": seeded, "empresas": len(empresas_ids)}


# ============================================================================
# Helpers
# ============================================================================
def _visible_filter(user: CurrentUser) -> Dict[str, Any]:
    """Returns Mongo query filter that respects visibility contract.

    - super_admin: sees everything (no filter beyond deleted_at).
    - Others: only their empresa AND excludes hidden system roles.
    """
    q: Dict[str, Any] = {"deleted_at": None}
    if user.role != "super_admin":
        q["empresa_id"] = user.empresa_id
        q["key"] = {"$nin": list(HIDDEN_FROM_TENANT)}
    return q


def _sanitize_key(raw: str) -> str:
    """Normalize user-provided keys — lowercase, alnum + underscore only."""
    import re
    k = re.sub(r"[^a-z0-9_]", "_", raw.strip().lower())
    k = re.sub(r"_+", "_", k).strip("_")
    return k[:40]


# ============================================================================
# Pydantic models
# ============================================================================
class RoleCreate(BaseModel):
    nombre: str = Field(..., min_length=2, max_length=60)
    descripcion: str = Field("", max_length=300)
    key: str | None = None  # auto-generated from nombre if omitted


class RoleUpdate(BaseModel):
    nombre: str | None = Field(None, min_length=2, max_length=60)
    descripcion: str | None = Field(None, max_length=300)


# ============================================================================
# Endpoints
# ============================================================================
@router.get("")
async def list_roles(
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    """List roles visible to the caller.

    Response: {"items": [{id, key, nombre, descripcion, empresa_id, es_sistema}]}
    """
    db = request.app.state.db
    await enforce_perm(db, user, "roles", "view")
    q = _visible_filter(user)
    items = [
        r async for r in db.roles.find(q, {"_id": 0}).sort([("es_sistema", -1), ("nombre", 1)])
    ]
    return {"items": items}


@router.post("")
async def create_role(
    payload: RoleCreate,
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    """Create a new tenant-scoped role.

    Restrictions:
    - Only `super_admin` can create `admin_empresa` or `super_admin`.
    - Duplicate `key` per tenant is rejected.
    - `es_sistema` is always False for user-created roles.
    """
    db = request.app.state.db
    await enforce_perm(db, user, "roles", "create")

    key = _sanitize_key(payload.key or payload.nombre)
    if not key:
        raise HTTPException(status_code=400, detail="Key inválido.")
    if key in HIDDEN_FROM_TENANT and user.role != "super_admin":
        raise HTTPException(
            status_code=403,
            detail=f"Solo super_admin puede crear el rol '{key}'.",
        )
    # System role keys are reserved even for super_admin (would break seed).
    reserved_keys = {s["key"] for s in SYSTEM_ROLES}
    if key in reserved_keys:
        raise HTTPException(
            status_code=400,
            detail=f"'{key}' es un rol del sistema reservado.",
        )

    # Prevent duplicates per tenant.
    dup = await db.roles.find_one(
        {"empresa_id": user.empresa_id, "key": key, "deleted_at": None},
        {"_id": 0, "id": 1},
    )
    if dup:
        raise HTTPException(status_code=409, detail=f"Ya existe un rol con key '{key}'.")

    doc = {
        "id": _uuid(),
        "empresa_id": user.empresa_id,
        "key": key,
        "nombre": payload.nombre.strip(),
        "descripcion": (payload.descripcion or "").strip(),
        "es_sistema": False,
        "created_at": _now(),
        "updated_at": _now(),
        "deleted_at": None,
    }
    await db.roles.insert_one(dict(doc))

    # SIX SIGMA — Bootstrap empty permissions entry in matrix so the new
    # role shows up in the CrudPanel UI grid with all cells = False.
    # Uses $set with dot-notation to avoid overwriting existing matrix.
    await db.permisos_rol.update_one(
        {"empresa_id": user.empresa_id},
        {"$set": {f"permisos.{key}": {}, "updated_at": datetime.now(timezone.utc)}},
        upsert=True,
    )
    return doc


@router.put("/{role_id}")
async def update_role(
    role_id: str,
    payload: RoleUpdate,
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    """Update role name/description. `es_sistema=true` roles are read-only.

    `key` is immutable — changing it would orphan the permissions matrix
    entries. If you need a rename, delete and create a new role.
    """
    db = request.app.state.db
    await enforce_perm(db, user, "roles", "edit")

    q = _visible_filter(user)
    q["id"] = role_id
    role = await db.roles.find_one(q, {"_id": 0})
    if not role:
        raise HTTPException(status_code=404, detail="Rol no encontrado.")
    if role.get("es_sistema"):
        raise HTTPException(status_code=403, detail="Los roles del sistema no se pueden editar.")

    updates: Dict[str, Any] = {"updated_at": _now()}
    if payload.nombre is not None:
        updates["nombre"] = payload.nombre.strip()
    if payload.descripcion is not None:
        updates["descripcion"] = payload.descripcion.strip()
    await db.roles.update_one({"id": role_id, "empresa_id": role["empresa_id"]}, {"$set": updates})
    doc = await db.roles.find_one({"id": role_id}, {"_id": 0})
    return doc


@router.delete("/{role_id}")
async def delete_role(
    role_id: str,
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    """Soft-delete a role. Fails if any usuario has this role assigned."""
    db = request.app.state.db
    await enforce_perm(db, user, "roles", "delete")

    q = _visible_filter(user)
    q["id"] = role_id
    role = await db.roles.find_one(q, {"_id": 0})
    if not role:
        raise HTTPException(status_code=404, detail="Rol no encontrado.")
    if role.get("es_sistema"):
        raise HTTPException(status_code=403, detail="Los roles del sistema no se pueden eliminar.")

    # Refuse to delete if in use — prevents orphan users.
    in_use = await db.usuarios.count_documents({
        "empresa_id": role["empresa_id"],
        "role": role["key"],
        "deleted_at": None,
    })
    if in_use > 0:
        raise HTTPException(
            status_code=409,
            detail=f"No se puede eliminar: {in_use} usuario(s) tienen este rol asignado.",
        )

    await db.roles.update_one(
        {"id": role_id, "empresa_id": role["empresa_id"]},
        {"$set": {"deleted_at": _now(), "updated_at": _now()}},
    )
    # Best-effort clean permissions matrix entry.
    try:
        await db.permisos_rol.update_one(
            {"empresa_id": role["empresa_id"]},
            {"$unset": {f"permisos.{role['key']}": ""}},
        )
    except Exception:
        pass
    return {"ok": True}
