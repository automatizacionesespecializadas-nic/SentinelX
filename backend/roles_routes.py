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
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, Depends, HTTPException, Query, Request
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
TRUE_SYSTEM_ROLES: List[Dict[str, Any]] = [
    {"numero": 1, "key": "super_admin",   "nombre": "Super Admin",   "descripcion": "Administrador de plataforma con acceso cross-tenant."},
    {"numero": 2, "key": "admin_empresa", "nombre": "Admin Empresa", "descripcion": "Dueño del tenant con acceso completo a la empresa."},
]

DEFAULT_ROLES: List[Dict[str, Any]] = [
    {"numero": 3, "key": "gerente",           "nombre": "Gerente",     "descripcion": "Acceso completo a nivel operativo del tenant."},
    {"numero": 4, "key": "supervisor",        "nombre": "Supervisor",  "descripcion": "Gestión operativa: bitácora, incidencias, asignaciones."},
    {"numero": 5, "key": "monitoreo",         "nombre": "Monitoreo",   "descripcion": "Vista de operaciones en vivo y GPS."},
    {"numero": 6, "key": "rrhh",              "nombre": "RRHH",        "descripcion": "Gestión de empleados, turnos y capacitaciones."},
    {"numero": 7, "key": "jefe",              "nombre": "Jefe",        "descripcion": "Vista ejecutiva de operaciones."},
    {"numero": 8, "key": "cliente",           "nombre": "Cliente",     "descripcion": "Vista scoped al propio cliente."},
    {"numero": 9, "key": "agente_seguridad",  "nombre": "Oficial",     "descripcion": "Guardia operativo: bitácora, incidencias, pánico."},
]

# Kept for retro-compat with existing imports (equivalent to union).
SYSTEM_ROLES: List[Dict[str, Any]] = TRUE_SYSTEM_ROLES + DEFAULT_ROLES

# Reserved seed slots (numero + key). Users cannot create roles here.
RESERVED_KEYS: set = {r["key"] for r in SYSTEM_ROLES}
RESERVED_NUMEROS: set = {r["numero"] for r in SYSTEM_ROLES}
_MIN_CUSTOM_NUMERO: int = max(RESERVED_NUMEROS) + 1  # = 10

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
                {"_id": 0, "key": 1, "numero": 1, "es_sistema": 1, "es_predeterminado": 1, "deleted_at": 1},
            )
        ]
        existing_any = {r["key"]: r for r in all_roles}
        active_keys = {r["key"] for r in all_roles if r.get("deleted_at") is None}
        # Brand-new empresa = no active roles at all yet.
        is_brand_new = len(active_keys) == 0

        # ---- Insert TRUE_SYSTEM_ROLES ALWAYS (mandatory infra) ----
        for spec in TRUE_SYSTEM_ROLES:
            if spec["key"] in active_keys:
                # Already active — ensure canonical flags AND numero.
                doc = existing_any.get(spec["key"]) or {}
                if (
                    doc.get("es_sistema") is not True
                    or doc.get("es_predeterminado") is not False
                    or doc.get("numero") != spec["numero"]
                ):
                    await db.roles.update_one(
                        {"empresa_id": eid, "key": spec["key"]},
                        {"$set": {
                            "numero": spec["numero"],
                            "es_sistema": True,
                            "es_predeterminado": False,
                            "updated_at": _now(),
                        }},
                    )
                    migrated += 1
                continue
            # If soft-deleted somehow, resurrect it — these two roles are
            # infrastructure and cannot be permanently removed.
            if spec["key"] in existing_any:
                await db.roles.update_one(
                    {"empresa_id": eid, "key": spec["key"]},
                    {"$set": {
                        "numero": spec["numero"],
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
                "numero": spec["numero"],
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
                    "numero": spec["numero"],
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
                    "numero": spec["numero"],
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
            expected_numero = next((r["numero"] for r in DEFAULT_ROLES if r["key"] == k), None)
            needs_update = (
                doc.get("es_sistema") is not False
                or doc.get("es_predeterminado") is not True
                or doc.get("numero") != expected_numero
            )
            if needs_update:
                await db.roles.update_one(
                    {"empresa_id": eid, "key": k},
                    {"$set": {
                        "numero": expected_numero,
                        "es_sistema": False,
                        "es_predeterminado": True,
                        "updated_at": _now(),
                    }},
                )
                migrated += 1

        # ---- Backfill numero for CUSTOM roles created before Iter 34.3 ----
        # Any custom role with numero missing/None gets a fresh autonumeric
        # >= _MIN_CUSTOM_NUMERO. Reserved keys are handled above.
        cursor = db.roles.find(
            {
                "empresa_id": eid,
                "deleted_at": None,
                "key": {"$nin": list(RESERVED_KEYS)},
                "$or": [
                    {"numero": {"$exists": False}},
                    {"numero": None},
                    {"numero": ""},
                ],
            },
            {"_id": 0, "id": 1, "key": 1},
        ).sort([("created_at", 1)])
        pending = [r async for r in cursor]
        if pending:
            next_n = await _next_numero(db, eid)
            for r in pending:
                await db.roles.update_one(
                    {"empresa_id": eid, "id": r["id"]},
                    {"$set": {"numero": next_n, "updated_at": _now()}},
                )
                next_n += 1
                migrated += 1

    return {"seeded": seeded, "migrated": migrated, "empresas": len(empresas_ids)}


async def _next_numero(db, empresa_id: str) -> int:
    """Returns the next autonumeric per tenant. Custom roles start at
    _MIN_CUSTOM_NUMERO (= 10) to leave slots 1-9 for the canonical set."""
    doc = await db.roles.find_one(
        {"empresa_id": empresa_id, "numero": {"$type": "number"}},
        sort=[("numero", -1)],
        projection={"_id": 0, "numero": 1},
    )
    current = int((doc or {}).get("numero") or 0)
    return max(current + 1, _MIN_CUSTOM_NUMERO)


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


def _escape_regex(raw: str) -> str:
    """Escape a string for safe use inside a Mongo regex literal."""
    import re
    return re.escape(raw)


# ============================================================================
# Pydantic models
# ============================================================================
class RoleCreate(BaseModel):
    """SIX SIGMA Iter 34.3 — el `key` técnico ya no lo provee el usuario.

    Se auto-genera server-side como ``custom_{numero}`` para que la única
    identidad expuesta al humano sea el número autonumérico. Todo el
    RBAC/matriz de permisos sigue usando `key` internamente sin cambios.
    """
    nombre: str = Field(..., min_length=2, max_length=60)
    descripcion: str = Field("", max_length=300)


class RoleUpdate(BaseModel):
    nombre: str | None = Field(None, min_length=2, max_length=60)
    descripcion: str | None = Field(None, max_length=300)


# ============================================================================
# Endpoints
# ============================================================================
@router.get("")
async def list_roles(
    request: Request,
    tenant_code: Optional[str] = Query(
        None,
        description=(
            "Solo para super_admin: filtra los roles por el `dominio_empresa` "
            "del tenant activo (ej. subdominio en la PWA). Los demás roles "
            "ignoran este parámetro y se scopea automáticamente por token."
        ),
    ),
    user: CurrentUser = Depends(get_current_user),
):
    """List roles visible to the caller ordenados por `numero` ascendente."""
    db = request.app.state.db
    await enforce_perm(db, user, "roles", "view")
    q = _visible_filter(user)
    # Iter 48 (Fix vista super_admin) — La PWA multi-tenant sirve el mismo
    # backend desde varios subdominios. Sin este filtro, un super_admin en
    # `ultraseguridad.sentinelx-app.com` ve los 36 roles de los 4 tenants
    # mezclados (Super Admin ×4, Admin Empresa ×4, Oficial ×4, etc.). Con
    # `?tenant_code=ultraseguridad` acotamos al tenant activo — el mismo
    # scope que ve el admin_empresa nativo de ese tenant.
    if user.role == "super_admin" and tenant_code:
        emp = await db.empresas.find_one(
            {"dominio_empresa": tenant_code.lower().strip(), "deleted_at": None},
            {"_id": 0, "id": 1},
        )
        if emp:
            q["empresa_id"] = emp["id"]
            # Cuando el super_admin está actuando dentro del contexto de un
            # tenant específico, también ocultamos los roles auténticamente
            # cross-tenant (super_admin/admin_empresa "sistema") ya que
            # tampoco los ve un admin_empresa nativo.
            q["key"] = {"$nin": list(HIDDEN_FROM_TENANT)}
    items = [
        r async for r in db.roles.find(q, {"_id": 0}).sort([("numero", 1), ("nombre", 1)])
    ]
    return {"items": items}


@router.post("")
async def create_role(
    payload: RoleCreate,
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    """Create a new tenant-scoped custom role.

    - `key` técnico se genera server-side como ``custom_{numero}`` (opaco).
    - `numero` es el próximo autonumérico del tenant (>=10; 1-9 reservados).
    - `es_sistema` / `es_predeterminado` siempre False para roles custom.
    """
    db = request.app.state.db
    await enforce_perm(db, user, "roles", "create")

    nombre = payload.nombre.strip()
    if len(nombre) < 2:
        raise HTTPException(status_code=400, detail="Nombre inválido.")

    # Duplicate check on `nombre` (case-insensitive) — la UI ya no expone
    # `key`, así que la unicidad amigable ahora es sobre el nombre.
    dup_name = await db.roles.find_one(
        {
            "empresa_id": user.empresa_id,
            "deleted_at": None,
            "nombre": {"$regex": f"^{_escape_regex(nombre)}$", "$options": "i"},
        },
        {"_id": 0, "id": 1},
    )
    if dup_name:
        raise HTTPException(status_code=409, detail=f"Ya existe un rol con el nombre '{nombre}'.")

    # Autonumeric key & display number. Retry up to 3 times in the unlikely
    # event of a race condition (two admins creating simultaneously).
    for attempt in range(3):
        numero = await _next_numero(db, user.empresa_id)
        key = f"custom_{numero}"
        if key in RESERVED_KEYS or numero in RESERVED_NUMEROS:
            # Extremely defensive — should never happen because _next_numero
            # already guarantees numero >= _MIN_CUSTOM_NUMERO.
            continue
        dup = await db.roles.find_one(
            {"empresa_id": user.empresa_id, "$or": [{"key": key}, {"numero": numero}]},
            {"_id": 0, "id": 1},
        )
        if not dup:
            break
    else:
        raise HTTPException(status_code=500, detail="No se pudo generar un número único para el rol.")

    doc = {
        "id": _uuid(),
        "empresa_id": user.empresa_id,
        "numero": numero,
        "key": key,
        "nombre": nombre,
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
    # Iter 48 — Los roles PREDETERMINADOS del tenant (Oficial, Supervisor,
    # Monitoreo, Cliente, etc.) son inmutables para el admin_empresa para
    # proteger la integridad operativa. El super_admin sí puede editarlos
    # como bypass (ej. corregir un nombre para una vertical específica).
    if role.get("es_predeterminado") and user.role != "super_admin":
        raise HTTPException(
            status_code=403,
            detail=(
                "Rol predeterminado: no se puede editar. Duplícalo para "
                "crear una versión personalizada."
            ),
        )

    updates: Dict[str, Any] = {"updated_at": _now()}
    new_nombre: str | None = None
    if payload.nombre is not None:
        new_nombre = payload.nombre.strip()
        if len(new_nombre) < 2:
            raise HTTPException(status_code=400, detail="Nombre inválido.")
        # If the name changed, ensure no OTHER role in the tenant already
        # uses it (case-insensitive). Excluye el propio doc para permitir
        # tocar sólo casing.
        if new_nombre.lower() != (role.get("nombre") or "").lower():
            dup = await db.roles.find_one(
                {
                    "empresa_id": role["empresa_id"],
                    "deleted_at": None,
                    "id": {"$ne": role_id},
                    "nombre": {"$regex": f"^{_escape_regex(new_nombre)}$", "$options": "i"},
                },
                {"_id": 0, "id": 1},
            )
            if dup:
                raise HTTPException(
                    status_code=409,
                    detail=f"Ya existe otro rol con el nombre '{new_nombre}'.",
                )
        updates["nombre"] = new_nombre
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
    # Iter 48 — Predeterminados protegidos igual que en PUT.
    if role.get("es_predeterminado") and user.role != "super_admin":
        raise HTTPException(
            status_code=403,
            detail=(
                "Rol predeterminado: no se puede eliminar. Duplícalo para "
                "crear una versión personalizada."
            ),
        )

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


# ═══════════════════════════════════════════════════════════════════════════
# Iter 48 — Duplicar rol (super_admin / admin_empresa)
# ═══════════════════════════════════════════════════════════════════════════
@router.post("/{role_id}/duplicate")
async def duplicate_role(
    role_id: str,
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    """Duplica un rol existente creando una copia editable en el mismo tenant.

    - Preserva `nombre` (con sufijo "(Copia)"), `descripcion` y matriz de
      permisos del rol origen.
    - Genera un nuevo `numero`/`key` propio (>= _MIN_CUSTOM_NUMERO).
    - La copia SIEMPRE es `es_sistema=False` y `es_predeterminado=False`
      (editable/eliminable por el admin_empresa).
    - Permitido para super_admin y para cualquier usuario con permiso
      `roles.create` (típicamente admin_empresa por defecto).
    """
    db = request.app.state.db
    await enforce_perm(db, user, "roles", "create")

    q = _visible_filter(user)
    q["id"] = role_id
    src = await db.roles.find_one(q, {"_id": 0})
    if not src:
        raise HTTPException(status_code=404, detail="Rol origen no encontrado.")

    # ✅ FIX crítico — Cuando super_admin duplica un rol de un tenant que
    # NO es el suyo, la copia debe crearse en el MISMO tenant del rol
    # origen (no en el tenant del super_admin). Para admin_empresa,
    # `src["empresa_id"] === user.empresa_id` así que es equivalente.
    target_empresa_id = src.get("empresa_id") or user.empresa_id

    # Generar nombre único con sufijo (Copia), (Copia 2), (Copia 3)…
    base_name = (src.get("nombre") or "Rol").strip()
    candidate = f"{base_name} (Copia)"
    for suffix in range(2, 50):
        exists = await db.roles.find_one(
            {
                "empresa_id": target_empresa_id,
                "deleted_at": None,
                "nombre": {"$regex": f"^{_escape_regex(candidate)}$", "$options": "i"},
            },
            {"_id": 0, "id": 1},
        )
        if not exists:
            break
        candidate = f"{base_name} (Copia {suffix})"
    else:
        raise HTTPException(status_code=500, detail="No se pudo generar un nombre único para el duplicado.")

    # Autonumérico key/numero — mismo patrón que create_role, scoped al
    # tenant destino (importante para super_admin cross-tenant).
    numero = None
    key = None
    for _attempt in range(3):
        numero = await _next_numero(db, target_empresa_id)
        key = f"custom_{numero}"
        if key in RESERVED_KEYS or numero in RESERVED_NUMEROS:
            continue
        dup_num = await db.roles.find_one(
            {"empresa_id": target_empresa_id, "$or": [{"key": key}, {"numero": numero}]},
            {"_id": 0, "id": 1},
        )
        if not dup_num:
            break
    else:
        raise HTTPException(status_code=500, detail="No se pudo generar un número único para el rol.")

    doc = {
        "id": _uuid(),
        "empresa_id": target_empresa_id,
        "numero": numero,
        "key": key,
        "nombre": candidate,
        "descripcion": (src.get("descripcion") or "").strip(),
        "es_sistema": False,
        "es_predeterminado": False,
        "created_at": _now(),
        "updated_at": _now(),
        "deleted_at": None,
    }
    await db.roles.insert_one(dict(doc))

    # Copiar la matriz de permisos del rol origen al nuevo key (mismo tenant).
    try:
        matrix_doc = await db.permisos_rol.find_one(
            {"empresa_id": target_empresa_id}, {"_id": 0, "permisos": 1}
        )
        src_perms = {}
        if matrix_doc and isinstance(matrix_doc.get("permisos"), dict):
            src_perms = matrix_doc["permisos"].get(src.get("key") or "", {}) or {}
        await db.permisos_rol.update_one(
            {"empresa_id": target_empresa_id},
            {"$set": {f"permisos.{key}": dict(src_perms), "updated_at": datetime.now(timezone.utc)}},
            upsert=True,
        )
    except Exception:
        # No romper la creación por un fallo en la matriz — la UI la
        # inicializará con ceros la próxima vez que se abra el editor.
        pass
    return doc
