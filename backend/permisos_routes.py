"""Tenant-scoped Role × Resource permission matrix.

Storage: a single document per `empresa_id` in `permisos_rol`.

Shape:
    {
        "empresa_id": str,
        "permisos": {
            "<role>": {
                "<resource_key>": {
                    "view": bool, "create": bool, "edit": bool, "delete": bool
                },
                ...
            },
            ...
        },
        "updated_at": ISODate,
    }

Notes
-----
* Only `super_admin` and `admin_empresa` can read/write the matrix.
* `super_admin` and `admin_empresa` are NOT part of the editable matrix —
  they always have full permissions on every resource (enforced in code).
* Effective permissions are evaluated at login (returned via `/auth/me`).
  This means edits take effect for any given user on their next login.
"""

from __future__ import annotations

from datetime import datetime, timezone
from typing import Any, Dict, List

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel

from auth import CurrentUser, require_roles


router = APIRouter(prefix="/permisos", tags=["permisos"])

# --- Catalog of editable roles (rows in the matrix) -----------------------
# super_admin and admin_empresa are intentionally excluded (always full access).
EDITABLE_ROLES: List[Dict[str, str]] = [
    {"key": "agente_seguridad", "label": "Oficial"},
    {"key": "supervisor",       "label": "Supervisor"},
    {"key": "monitoreo",        "label": "Monitoreo"},
    {"key": "rrhh",             "label": "RRHH"},
    {"key": "jefe",             "label": "Jefe"},
    {"key": "gerente",          "label": "Gerente"},
    {"key": "cliente",          "label": "Cliente"},
]

# --- Catalog of resources (columns / sections of the matrix) --------------
# Grouped to keep the matrix visually organized in the UI.
RESOURCE_CATALOG: List[Dict[str, Any]] = [
    # Operaciones
    {"group": "Operaciones", "key": "live",            "label": "En Vivo"},
    {"group": "Operaciones", "key": "bitacora",        "label": "Bitácora"},
    {"group": "Operaciones", "key": "incidencias",     "label": "Incidencias"},
    {"group": "Operaciones", "key": "asignaciones",    "label": "Asignaciones"},
    {"group": "Operaciones", "key": "gps-map",         "label": "Mapa GPS"},
    {"group": "Operaciones", "key": "historial-gps",   "label": "Historial GPS"},
    {"group": "Operaciones", "key": "panico",          "label": "Pánico"},
    {"group": "Operaciones", "key": "notif_panico",    "label": "Aviso emergente Pánico"},
    {"group": "Operaciones", "key": "puestos",         "label": "Puestos"},
    {"group": "Operaciones", "key": "puntos-control",  "label": "Puntos de Control"},
    {"group": "Operaciones", "key": "tipos-incidencia","label": "Tipos Incidencia"},
    {"group": "Operaciones", "key": "tipos-arma",      "label": "Tipos de Arma"},
    # Catálogos
    {"group": "Catálogos",   "key": "clientes",        "label": "Clientes"},
    {"group": "Catálogos",   "key": "objetivos",       "label": "Objetivos"},
    {"group": "Catálogos",   "key": "tipos-objetivo",  "label": "Tipos de Objetivo"},
    {"group": "Catálogos",   "key": "empleados",       "label": "Empleados"},
    {"group": "Catálogos",   "key": "cargos",          "label": "Cargos"},
    {"group": "Catálogos",   "key": "vendedores",      "label": "Vendedores"},
    {"group": "Catálogos",   "key": "turnos",          "label": "Turnos"},
    {"group": "Catálogos",   "key": "capacitaciones",  "label": "Capacitaciones"},
    {"group": "Catálogos",   "key": "cap-empleado",    "label": "Capac. por Empleado"},
    # Roles del tenant — vive como pestaña propia bajo Catálogos (entre
    # Cargos y Vendedores). Se agrupa aquí en la matriz para que el admin
    # asigne el permiso junto al resto del catálogo maestro.
    {"group": "Catálogos",   "key": "roles",           "label": "Roles"},
    # Activos
    {"group": "Activos",     "key": "armas",           "label": "Armas"},
    {"group": "Activos",     "key": "nylon",           "label": "Nylon"},
    {"group": "Activos",     "key": "traslados",       "label": "Traslados"},
    {"group": "Activos",     "key": "camaras",         "label": "Cámaras (reportes)"},
    # Reportes
    {"group": "Reportes",    "key": "ejecutivo",         "label": "Ejecutivo"},
    {"group": "Reportes",    "key": "horas-trabajadas",  "label": "Horas Trabajadas"},
    {"group": "Reportes",    "key": "auditoria",         "label": "Auditoría"},
]

ACTIONS = ("view", "create", "edit", "delete", "export")


# Sensible defaults so the system keeps working until an admin customizes the
# matrix. Keys NOT listed below default to all-false for that role.
def _default_matrix() -> Dict[str, Dict[str, Dict[str, bool]]]:
    full = {a: True for a in ACTIONS}
    # `view_only` ahora incluye `export` = True porque quien puede ver un
    # reporte normalmente puede descargar PDF/Excel del mismo. Admins pueden
    # restringirlo manualmente en la UI si quieren.
    view_only = {"view": True, "create": False, "edit": False, "delete": False, "export": True}
    # `create_only` (caso Oficial registrando bitácora) NO debe exportar.
    create_only = {"view": True, "create": True, "edit": False, "delete": False, "export": False}
    no_access = {a: False for a in ACTIONS}

    matrix: Dict[str, Dict[str, Dict[str, bool]]] = {r["key"]: {} for r in EDITABLE_ROLES}

    def setp(role: str, resource: str, perms: Dict[str, bool]) -> None:
        matrix[role][resource] = dict(perms)

    # Oficial (agente_seguridad): solo registra Bitácora/Incidencias y consulta En Vivo
    for res in ("bitacora", "incidencias", "panico"):
        setp("agente_seguridad", res, create_only)
    setp("agente_seguridad", "live", view_only)

    # Supervisor: amplio escritura sobre operaciones + CRUD de catálogos
    # operacionales (turnos, puestos, asignaciones) que históricamente
    # estaban incluidos en ADMIN_ROLES.
    for res in ("live", "bitacora", "incidencias", "asignaciones", "gps-map",
                "historial-gps", "panico", "puestos", "puntos-control", "traslados",
                "turnos", "cargos", "vendedores", "tipos-incidencia", "tipos-arma",
                "tipos-objetivo"):
        setp("supervisor", res, full)
    setp("supervisor", "notif_panico", view_only)
    for res in ("clientes", "objetivos", "empleados", "armas", "nylon"):
        setp("supervisor", res, view_only)
    for res in ("ejecutivo", "horas-trabajadas", "auditoria"):
        setp("supervisor", res, view_only)

    # Monitoreo: lectura amplia en operación; sin escritura en catálogos
    for res in ("live", "gps-map", "historial-gps", "panico"):
        setp("monitoreo", res, view_only)
    for res in ("bitacora", "incidencias"):
        setp("monitoreo", res, view_only)
    setp("monitoreo", "notif_panico", view_only)

    # RRHH: gestión completa de empleados/cargos/capacitaciones/turnos
    for res in ("empleados", "cargos", "capacitaciones", "cap-empleado",
                "turnos", "vendedores"):
        setp("rrhh", res, full)
    # RRHH puede ver el catálogo de roles del sistema (pero no editarlo por
    # defecto — sólo super_admin/admin_empresa/gerente pueden crearlos).
    setp("rrhh", "roles", view_only)

    # Jefe: vista global de operaciones + reportes
    for res in ("live", "bitacora", "incidencias", "asignaciones", "gps-map",
                "historial-gps", "panico"):
        setp("jefe", res, view_only)
    for res in ("ejecutivo", "horas-trabajadas"):
        setp("jefe", res, view_only)
    setp("jefe", "notif_panico", view_only)

    # Gerente: full access tipo admin_empresa (era ADMIN_ROL históricamente).
    # Acceso completo a todo el catálogo operacional + reportes.
    for r in RESOURCE_CATALOG:
        matrix["gerente"][r["key"]] = dict(full)

    # Cliente: solo reportes scoped + En Vivo (scoped a su cliente_id)
    for res in ("live", "ejecutivo", "horas-trabajadas"):
        setp("cliente", res, view_only)

    # Fill in remaining cells as no_access for completeness
    for role in matrix.keys():
        for res in RESOURCE_CATALOG:
            matrix[role].setdefault(res["key"], dict(no_access))

    return matrix


def _normalize(payload: Any) -> Dict[str, Dict[str, Dict[str, bool]]]:
    """Defensively normalize payload so unknown keys are dropped and missing
    cells are filled with `no_access`.

    SIX SIGMA Iter 33 — Ahora tolera roles dinámicos (any role present in
    the payload is preserved), pero SIEMPRE bloquea keys de sistema
    (super_admin/admin_empresa) que nunca deben aparecer en la matriz
    porque ya tienen bypass en `enforce_perm`.

    Iter 56.3 — Tolera `payload` como JSON string (regresión del restore
    BSON donde `permisos_rol.permisos` quedó serializado) o como cualquier
    tipo inesperado — en esos casos lo parseamos o caemos a {} (lo que
    genera una matriz default fresca para esa empresa).
    """
    # Normalizar ANTES de usar .keys(): si viene string JSON, parsear;
    # cualquier otro tipo que no sea dict se descarta y queda default.
    if isinstance(payload, str):
        import json as _json
        try:
            parsed = _json.loads(payload)
            payload = parsed if isinstance(parsed, dict) else {}
        except Exception:
            payload = {}
    elif not isinstance(payload, dict):
        payload = {}

    static_keys = {r["key"] for r in EDITABLE_ROLES}
    hidden_keys = {"super_admin", "admin_empresa"}
    # Aceptar: (a) los roles editables canónicos, (b) cualquier rol dinámico
    # del payload que NO sea uno de los hidden (super_admin/admin_empresa).
    incoming_keys = set(payload.keys())
    valid_roles = (static_keys | incoming_keys) - hidden_keys
    valid_res = {r["key"] for r in RESOURCE_CATALOG}
    out: Dict[str, Dict[str, Dict[str, bool]]] = {}
    for role in valid_roles:
        role_block = payload.get(role) or {}
        if not isinstance(role_block, dict):
            role_block = {}
        out[role] = {}
        for res_key in valid_res:
            cell = role_block.get(res_key) or {}
            if not isinstance(cell, dict):
                cell = {}
            out[role][res_key] = {a: bool(cell.get(a)) for a in ACTIONS}
            # If anything else (create/edit/delete) is true, view should also
            # be true — write implies read. Keeps the UI sane.
            if any(out[role][res_key][a] for a in ("create", "edit", "delete")):
                out[role][res_key]["view"] = True
    return out


async def _load_or_create(db, empresa_id: str) -> Dict[str, Any]:
    doc = await db.permisos_rol.find_one({"empresa_id": empresa_id}, {"_id": 0})
    if doc:
        # Backfill any missing roles/resources defensively.
        doc["permisos"] = _normalize(doc.get("permisos") or {})
        return doc
    new_doc = {
        "empresa_id": empresa_id,
        "permisos": _default_matrix(),
        "updated_at": datetime.now(timezone.utc),
    }
    await db.permisos_rol.insert_one(dict(new_doc))
    new_doc.pop("_id", None)
    return new_doc


# -------------------- Endpoints --------------------


class PermisosPayload(BaseModel):
    permisos: Dict[str, Any]


@router.get("")
async def get_permisos(
    request: Request,
    user: CurrentUser = Depends(require_roles("super_admin", "admin_empresa")),
):
    """Returns the editable matrix for the current tenant + catalogs.

    SIX SIGMA Iter 33 — Roles editables leídos DINÁMICAMENTE de la DB.
    Combina los EDITABLE_ROLES estáticos (los históricos, mantenidos por
    retrocompatibilidad) con cualquier rol dinámico creado vía
    `POST /api/v1/roles`. Los roles del sistema `super_admin` y
    `admin_empresa` NUNCA aparecen en la matriz (siempre bypass).

    Response::

        {
          "roles":     [{"key", "label"}, ...],
          "resources": [{"key", "label", "group"}, ...],
          "actions":   ["view","create","edit","delete"],
          "permisos":  { role: { resource: { view, create, edit, delete } } },
          "updated_at": iso
        }
    """
    db = request.app.state.db
    doc = await _load_or_create(db, user.empresa_id)
    # Merge EDITABLE_ROLES (canónicos) con roles dinámicos del tenant.
    static_keys = {r["key"] for r in EDITABLE_ROLES}
    hidden_keys = {"super_admin", "admin_empresa"}
    dynamic_rows = [
        r async for r in db.roles.find(
            {
                "empresa_id": user.empresa_id,
                "deleted_at": None,
                "key": {"$nin": list(hidden_keys | static_keys)},
            },
            {"_id": 0, "key": 1, "nombre": 1},
        )
    ]
    roles_out = list(EDITABLE_ROLES) + [
        {"key": r["key"], "label": r["nombre"]} for r in dynamic_rows
    ]
    # Backfill matrix cells vacías para roles dinámicos (defense in depth).
    perms = doc["permisos"]
    for r in dynamic_rows:
        perms.setdefault(r["key"], {res["key"]: {a: False for a in ACTIONS} for res in RESOURCE_CATALOG})
    return {
        "roles": roles_out,
        "resources": RESOURCE_CATALOG,
        "actions": list(ACTIONS),
        "permisos": perms,
        "updated_at": doc.get("updated_at"),
    }


@router.put("")
async def update_permisos(
    payload: PermisosPayload,
    request: Request,
    user: CurrentUser = Depends(require_roles("super_admin", "admin_empresa")),
):
    db = request.app.state.db
    if not isinstance(payload.permisos, dict):
        raise HTTPException(status_code=400, detail="permisos debe ser un objeto.")
    normalized = _normalize(payload.permisos)
    now = datetime.now(timezone.utc)
    await db.permisos_rol.update_one(
        {"empresa_id": user.empresa_id},
        {"$set": {
            "permisos": normalized,
            "updated_at": now,
            "updated_by": user.user_id,
        },
         "$setOnInsert": {"empresa_id": user.empresa_id}},
        upsert=True,
    )
    return {
        "ok": True,
        "updated_at": now.isoformat(),
        "permisos": normalized,
    }


async def get_user_permissions(db, empresa_id: str, role: str) -> Dict[str, Dict[str, bool]]:
    """Helper consumed by /auth/me to embed permissions in the session.

    `super_admin` and `admin_empresa` always get full access on every resource.
    """
    if role in ("super_admin", "admin_empresa"):
        return {r["key"]: {a: True for a in ACTIONS} for r in RESOURCE_CATALOG}
    doc = await db.permisos_rol.find_one({"empresa_id": empresa_id}, {"_id": 0, "permisos": 1})
    defaults = _default_matrix()
    if not doc:
        return defaults.get(role, {r["key"]: {a: False for a in ACTIONS} for r in RESOURCE_CATALOG})
    perms = _normalize(doc.get("permisos") or {})
    # Si el rol NO tiene entrada en la matriz guardada O su entrada está
    # vacía, fallback a los defaults sembrados para ese rol. Esto evita
    # que un documento corrupto/parcial bloquee a roles enteros.
    role_perms = perms.get(role)
    if not role_perms:
        return defaults.get(role, {r["key"]: {a: False for a in ACTIONS} for r in RESOURCE_CATALOG})
    return role_perms


async def enforce_perm(db, user, resource: str, action: str) -> None:
    """Backend gate: raise HTTPException(403) if the user is NOT allowed to
    perform `action` on `resource`. super_admin / admin_empresa always pass.

    Resources NOT in the catalog (e.g. ad-hoc endpoints) are allowed by default
    to keep back-compat — the legacy `require_roles` guards already cover them.
    """
    role = getattr(user, "role", None)
    role_str = str(role or "").lower()
    # Bypass: cualquier variante admin/super/empresa-admin. Tolerante a casing
    # y a guiones/underscores. Cubre super_admin, admin_empresa, administrador,
    # SuperAdmin, admin-empresa, etc. para máxima back-compat.
    if (
        "super_admin" in role_str
        or "admin_empresa" in role_str
        or role_str in ("admin", "superadmin", "administrador", "owner")
    ):
        return
    valid_res = {r["key"] for r in RESOURCE_CATALOG}
    if resource not in valid_res:
        return  # unknown resource: leave it to legacy guards
    perms = await get_user_permissions(db, user.empresa_id, role)
    cell = perms.get(resource) or {}
    if not cell.get(action):
        import logging as _lg
        _lg.warning(f"[PERM-DENY] empresa={user.empresa_id} role={role} resource={resource} action={action} cell={cell}")
        raise HTTPException(
            status_code=403,
            detail=f"No tienes permiso para {action} en {resource}.",
        )
