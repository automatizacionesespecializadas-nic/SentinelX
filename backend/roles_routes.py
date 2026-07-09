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
#
# SIX SIGMA Iter 34.2 — Split into two tiers:
#   * TRUE_SYSTEM_ROLES  (es_sistema=True, hidden from tenants, IMMUTABLE):
#       super_admin, admin_empresa
#   * DEFAULT_ROLES      (es_sistema=False, es_predeterminado=True,
#                        editable & deletable but seeded for convenience):
#       gerente, supervisor, monitoreo, rrhh, jefe, cliente, agente_seguridad
# ============================================================================
TRUE_SYSTEM_ROLES: List[Dict[str, str]] = [
    {"key": "super_admin",   "nombre": "Super Admin",   "descripcion": "Administrador de plataforma con acceso cross-tenant."},
    {"key": "admin_empresa", "nombre": "Admin Empresa", "descripcion": "Dueño del tenant con acceso completo a la empresa."},
]

DEFAULT_ROLES: List[Dict[str, str]] = [
    {"key": "gerente",           "nombre": "Gerente",     "descripcion": "Acceso completo a nivel operativo del tenant."},
    {"key": "supervisor",        "nombre": "Supervisor",  "descripcion": "Gestión operativa: bitácora, incidencias, asignaciones."},
    {"key": "monitoreo",         "nombre": "Monitoreo",   "descripcion": "Vista de operaciones en vivo y GPS."},
    {"key": "rrhh",              "nombre": "RRHH",        "descripcion": "Gestión de empleados, turnos y capacitaciones."},
    {"key": "jefe",              "nombre": "Jefe",        "descripcion": "Vista ejecutiva de operaciones."},
    {"key": "cliente",           "nombre": "Cliente",     "descripcion": "Vista scoped al propio cliente."},
    {"key": "agente_seguridad",  "nombre": "Oficial",     "descripcion": "Guardia operativo: bitácora, incidencias, pánico."},
]

# Kept for retro-compat with existing imports (equivalent to union).
SYSTEM_ROLES: List[Dict[str, str]] = TRUE_SYSTEM_ROLES + DEFAULT_ROLES

# Keys reserved by the seeder — no user can create a NEW role using any of
# these keys even if the corresponding default role was soft-deleted, because
# the next boot would re-seed and collide. These are also the keys whose
# hardcoded references live throughout the codebase (crud_routes assign
# matrix, dashboard nav gating, permisos defaults, etc.).
RESERVED_KEYS: set = {r["key"] for r in SYSTEM_ROLES}

# Roles HIDDEN for anyone except super_admin.
HIDDEN_FROM_TENANT: set = {r["key"] for r in TRUE_SYSTEM_ROLES}


# ============================================================================
# SEED — Idempotent bootstrap at backend startup.
# ============================================================================
async def seed_system_roles(db) -> Dict[str, int]:
    """Ensures the 9 canonical roles exist for every tenant AND migrates
    old documents from the (pre Iter 34.2) shape where every seeded role was
    marked as `es_sistema=True` — now only super_admin/admin_empresa keep
    that flag; the other 7 become `es_predeterminado=True` (editable).

    Idempotent: safe to call every boot.

    Returns metrics {"seeded": N, "migrated": M, "empresas": E}.
    """
    empresas_ids = [
        e["id"] async for e in db.empresas.find({"deleted_at": None}, {"_id": 0, "id": 1})
    ]
    if not empresas_ids:
        return {"seeded": 0, "migrated": 0, "empresas": 0}

    seeded = 0
    migrated = 0
    for eid in empresas_ids:
        # Query ALL roles (incl. soft-deleted) so we can decide if this is a
        # brand-new empresa vs an existing one where admins may have
        # explicitly deleted default roles.
        all_roles = [
            r async for r in db.roles.find(
                {"empresa_id": eid},
                {"_id": 0, "key": 1, "es_sistema": 1, "es_predeterminado": 1, "deleted_at": 1},
            )
        ]
        existing_any = {r["key"]: r for r in all_roles}
        active_keys = {r["key"] for r in all_roles if r.get("deleted_at") is None}
        # Brand-new empresa = no active roles at all yet.
        is_brand_new = len(active_keys) == 0

        # ---- Insert TRUE_SYSTEM_ROLES ALWAYS (mandatory infra) ----
        for spec in TRUE_SYSTEM_ROLES:
            if spec["key"] in active_keys:
                continue
            # If soft-deleted somehow, resurrect it — these two roles are
            # infrastructure and cannot be permanently removed.
            if spec["key"] in existing_any:
                await db.roles.update_one(
                    {"empresa_id": eid, "key": spec["key"]},
                    {"$set": {
                        "es_sistema": True,
                        "es_predeterminado": False,
                        "deleted_at": None,
                        "updated_at": _now(),
                    }},
                )
                migrated += 1
                continue
            await db.roles.insert_one({
                "id": _uuid(),
                "empresa_id": eid,
                "key": spec["key"],
                "nombre": spec["nombre"],
                "descripcion": spec["descripcion"],
                "es_sistema": True,
                "es_predeterminado": False,
                "created_at": _now(),
                "updated_at": _now(),
                "deleted_at": None,
            })
            seeded += 1

        # ---- Insert DEFAULT_ROLES only for brand-new empresas ----
        # If the empresa already exists and an admin deleted a default role,
        # respect that decision — do NOT resurrect it on next boot.
        if is_brand_new:
            for spec in DEFAULT_ROLES:
                if spec["key"] in active_keys:
                    continue
                await db.roles.insert_one({
                    "id": _uuid(),
                    "empresa_id": eid,
                    "key": spec["key"],
                    "nombre": spec["nombre"],
                    "descripcion": spec["descripcion"],
                    "es_sistema": False,
                    "es_predeterminado": True,
                    "created_at": _now(),
                    "updated_at": _now(),
                    "deleted_at": None,
                })
                seeded += 1
        else:
            # Existing empresa — insert any missing DEFAULT role that was
            # never seeded (pre-Iter 33 tenants) but skip those actively
            # soft-deleted by the admin.
            for spec in DEFAULT_ROLES:
                if spec["key"] in existing_any:
                    continue  # respect deletion or already present
                await db.roles.insert_one({
                    "id": _uuid(),
                    "empresa_id": eid,
                    "key": spec["key"],
                    "nombre": spec["nombre"],
                    "descripcion": spec["descripcion"],
                    "es_sistema": False,
                    "es_predeterminado": True,
                    "created_at": _now(),
                    "updated_at": _now(),
                    "deleted_at": None,
                })
                seeded += 1

        # ---- Migrate flags for documents from pre-34.2 (idempotent) ----
        default_keys = {r["key"] for r in DEFAULT_ROLES}
        for k in default_keys:
            doc = existing_any.get(k)
            if not doc or doc.get("deleted_at") is not None:
                continue
            needs_update = (
                doc.get("es_sistema") is not False
                or doc.get("es_predeterminado") is not True
            )
            if needs_update:
                await db.roles.update_one(
                    {"empresa_id": eid, "key": k},
                    {"$set": {
                        "es_sistema": False,
                        "es_predeterminado": True,
                        "updated_at": _now(),
                    }},
                )
                migrated += 1

    return {"seeded": seeded, "migrated": migrated, "empresas": len(empresas_ids)}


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
    # Seeded role keys are reserved even for super_admin — they are always
    # re-created on next boot by the seeder, so allowing user creates with
    # these keys would cause insert conflicts / silent overwrites.
    if key in RESERVED_KEYS:
        raise HTTPException(
            status_code=400,
            detail=f"'{key}' es un rol predeterminado del sistema reservado.",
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
        "es_predeterminado": False,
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
