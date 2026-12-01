"""Sentinel X — Fase 2 CRUD routes for all operational resources.
Tenant isolation enforced via current_user.empresa_id.
Soft delete: deleted_at field. Habilitado is a separate user-facing toggle.
"""
from datetime import datetime, date, timedelta, timezone
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, Depends, HTTPException, Request, Query

from auth import CurrentUser, get_current_user, require_roles
from audit import audit
from permisos_routes import enforce_perm
from tenant_limits import enforce_user_limit
from tz_utils import tenant_tz, compute_fecha_operativa, COMMON_TIMEZONES
from models import (
    Cargo,
    Vendedor,
    TipoIncidencia,
    Capacitacion,
    Cliente,
    Objetivo,
    Puesto,
    Turno,
    Asignacion,
    _now,
)


crud_router = APIRouter(prefix="/api/v1")

# Roles allowed to CRUD operational data.
# `gerente` is treated as a peer of `admin_empresa` (same full access at tenant scope).
ADMIN_ROLES = ("super_admin", "admin_empresa", "gerente", "supervisor")

# Roles that can READ live operational data but not necessarily edit
# (used by viewer-only dashboards). Order: most → least privileged.
VIEW_ROLES = ADMIN_ROLES + ("jefe", "monitoreo", "cliente")


# ------------------------------------------------------------------------
# SIX SIGMA — Whitelist de roles asignables (defense-in-depth contra
# escalación de privilegios). Aunque `enforce_perm("empleados","edit")`
# ya restringe QUIÉN puede editar empleados, un usuario con ese permiso
# (rrhh, gerente, admin_empresa) podría intentar promoverse a
# `super_admin` mediante `PUT /empleados/{id}` con `role="super_admin"`.
# Esta matriz enforce: un caller solo puede asignar roles ≤ jerarquía.
# ------------------------------------------------------------------------
_ROLE_ASSIGN_MATRIX: Dict[str, set] = {
    "super_admin":   {"super_admin", "admin_empresa", "gerente", "supervisor",
                      "monitoreo", "rrhh", "jefe", "cliente", "agente_seguridad"},
    # admin_empresa puede crear otro admin_empresa (dueño del tenant),
    # pero NO super_admin (rol platform-wide).
    "admin_empresa": {"admin_empresa", "gerente", "supervisor", "monitoreo",
                      "rrhh", "jefe", "cliente", "agente_seguridad"},
    # gerente NO puede escalar a admin_empresa ni super_admin.
    "gerente":       {"gerente", "supervisor", "monitoreo", "rrhh",
                      "jefe", "cliente", "agente_seguridad"},
    # rrhh restringido a personal operativo.
    "rrhh":          {"supervisor", "monitoreo", "rrhh", "jefe",
                      "cliente", "agente_seguridad"},
}


def _assignable_roles(caller_role: str) -> set:
    return _ROLE_ASSIGN_MATRIX.get(caller_role, set())


async def _assignable_roles_dynamic(db, caller: CurrentUser) -> set:
    """SIX SIGMA Iter 33 — Amplía _ROLE_ASSIGN_MATRIX con roles dinámicos
    (los creados vía POST /roles).

    Contrato:
    - Todos los roles-sistema siguen la matriz jerárquica original.
    - Los roles dinámicos (es_sistema=False) del tenant SIEMPRE son
      asignables por cualquiera cuyo rol pueda editar empleados —
      la matriz de permisos ya los restringe a rrhh/gerente/admin_empresa.
    - Los roles dinámicos NUNCA permiten escalar a un rol-sistema
      privilegiado (super_admin/admin_empresa) — la whitelist estática
      lo bloquea.
    """
    base = _assignable_roles(caller.role)
    try:
        dyn = [
            r["key"] async for r in db.roles.find(
                {
                    "empresa_id": caller.empresa_id,
                    "es_sistema": False,
                    # SIX SIGMA Iter 34.2 — Excluir explícitamente los roles
                    # PREDETERMINADOS (gerente/supervisor/etc.). Aunque ahora
                    # también tienen es_sistema=False, la jerarquía estática
                    # de _ROLE_ASSIGN_MATRIX ya rige su asignabilidad. Sin
                    # este filtro, un `rrhh` podría promover a `gerente`.
                    "es_predeterminado": {"$ne": True},
                    "deleted_at": None,
                },
                {"_id": 0, "key": 1},
            )
        ]
    except Exception:
        dyn = []
    return base | set(dyn)


def _assert_role_assignable(caller: CurrentUser, target_role: str) -> None:
    """Bloquea escalación: caller solo puede asignar roles que su matriz permite."""
    if target_role not in _assignable_roles(caller.role):
        raise HTTPException(
            status_code=403,
            detail=f"No autorizado para asignar rol '{target_role}'.",
        )


async def _assert_role_assignable_dynamic(db, caller: CurrentUser, target_role: str) -> None:
    """Variante async que consulta también roles dinámicos del tenant."""
    allowed = await _assignable_roles_dynamic(db, caller)
    if target_role not in allowed:
        raise HTTPException(
            status_code=403,
            detail=f"No autorizado para asignar rol '{target_role}'.",
        )


# ---------------- Generic helpers ----------------
def _strip(doc: dict) -> dict:
    """Mongo doc → clean dict (drop _id)."""
    if not doc:
        return doc
    doc.pop("_id", None)
    return doc


def _tenant_query(
    user: CurrentUser,
    extra: Optional[dict] = None,
    *,
    override_empresa_id: Optional[str] = None,
) -> dict:
    """Build a tenant-scoped Mongo query.

    - Non-super_admin roles are always constrained to `user.empresa_id`.
    - `role=cliente` is additionally hard-scoped by `cliente_id`.
    - `super_admin` normally sees cross-tenant (no empresa_id filter). If the
      caller (endpoint) resolved a specific `override_empresa_id` from a
      contextual `tenant_code` query-param (PWA subdomain), we scope the
      super_admin's query to that tenant — same behaviour as an admin_empresa
      nativo — to prevent visual duplication of catalog entries across the
      4 tenants in the platform.
    """
    q = {"deleted_at": None}
    if user.role != "super_admin":
        q["empresa_id"] = user.empresa_id
    elif override_empresa_id:
        q["empresa_id"] = override_empresa_id
    # Role=cliente: hard-scope every query to the cliente_id bound to the
    # user at login (cannot be bypassed by the client by sending another
    # filter — _scope/_tenant_query always overwrites cliente_id here).
    if user.role == "cliente" and user.cliente_id:
        q["cliente_id"] = user.cliente_id
    if extra:
        q.update(extra)
        # Re-assert cliente_id even if `extra` tried to override it.
        if user.role == "cliente" and user.cliente_id:
            q["cliente_id"] = user.cliente_id
    return q


async def _resolve_tenant_scope(db, user: CurrentUser, tenant_code: Optional[str]) -> Optional[str]:
    """Resolve an optional `tenant_code` (PWA subdomain) to an `empresa_id`.

    Only applies to `super_admin` — for other roles the parameter is ignored
    (the token-derived `empresa_id` already scopes them). Returns None when:
    - the caller is not super_admin,
    - `tenant_code` is empty / missing,
    - or no active empresa matches `dominio_empresa=<tenant_code>`.
    """
    if user.role != "super_admin":
        return None
    if not tenant_code:
        return None
    code = (tenant_code or "").lower().strip()
    if not code:
        return None
    emp = await db.empresas.find_one(
        {"dominio_empresa": code, "deleted_at": None},
        {"_id": 0, "id": 1},
    )
    return emp["id"] if emp else None


async def _list(
    db,
    col: str,
    user: CurrentUser,
    filters: Optional[dict] = None,
    *,
    override_empresa_id: Optional[str] = None,
) -> List[dict]:
    q = _tenant_query(user, filters, override_empresa_id=override_empresa_id)
    cursor = db[col].find(q, {"_id": 0}).sort("created_at", -1)
    items = [doc async for doc in cursor]
    # Super admin sees cross-tenant data — enrich every row with empresa_nombre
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


async def _get(db, col: str, item_id: str, user: CurrentUser) -> dict:
    doc = await db[col].find_one(_tenant_query(user, {"id": item_id}), {"_id": 0})
    if not doc:
        raise HTTPException(status_code=404, detail="No encontrado")
    return doc


async def _create(db, col: str, model_cls, payload: dict, user: CurrentUser) -> dict:
    payload["empresa_id"] = user.empresa_id
    obj = model_cls(**payload).model_dump()
    await db[col].insert_one(obj)
    await audit(db, user, action="create", resource=col, resource_id=obj.get("id"), after={k: obj.get(k) for k in ("nombre", "habilitado") if k in obj})
    return _strip(obj)


async def _update(db, col: str, item_id: str, payload: dict, user: CurrentUser) -> dict:
    payload.pop("id", None)
    payload.pop("empresa_id", None)
    payload.pop("created_at", None)
    payload.pop("updated_at", None)
    payload.pop("deleted_at", None)
    payload["updated_at"] = _now()
    before = await db[col].find_one(_tenant_query(user, {"id": item_id}), {"_id": 0})
    result = await db[col].update_one(
        _tenant_query(user, {"id": item_id}),
        {"$set": payload},
    )
    if result.matched_count == 0:
        raise HTTPException(status_code=404, detail="No encontrado")
    after = await _get(db, col, item_id, user)
    await audit(db, user, action="update", resource=col, resource_id=item_id,
                before={k: (before or {}).get(k) for k in payload.keys()},
                after={k: after.get(k) for k in payload.keys()})
    return after


async def _delete(db, col: str, item_id: str, user: CurrentUser) -> dict:
    result = await db[col].update_one(
        _tenant_query(user, {"id": item_id}),
        {"$set": {"deleted_at": _now(), "habilitado": False}},
    )
    if result.matched_count == 0:
        raise HTTPException(status_code=404, detail="No encontrado")
    await audit(db, user, action="delete", resource=col, resource_id=item_id)
    return {"ok": True}


async def _toggle(db, col: str, item_id: str, user: CurrentUser) -> dict:
    doc = await _get(db, col, item_id, user)
    new_val = not doc.get("habilitado", True)
    await db[col].update_one(
        _tenant_query(user, {"id": item_id}),
        {"$set": {"habilitado": new_val}},
    )
    await audit(db, user, action="toggle", resource=col, resource_id=item_id,
                before={"habilitado": doc.get("habilitado")}, after={"habilitado": new_val})
    return await _get(db, col, item_id, user)


def _make_routes(resource: str, model_cls, col: str, body_required: list):
    """Generate standard CRUD endpoints for a resource."""

    @crud_router.get(f"/{resource}")
    async def list_items(
        request: Request,
        tenant_code: Optional[str] = Query(
            None,
            description=(
                "Solo para super_admin: filtra por dominio_empresa del tenant "
                "activo (subdominio PWA). Otros roles: se ignora."
            ),
        ),
        user: CurrentUser = Depends(get_current_user),
    ):
        db = request.app.state.db
        override_eid = await _resolve_tenant_scope(db, user, tenant_code)
        return await _list(db, col, user, override_empresa_id=override_eid)

    list_items.__name__ = f"list_{resource}"

    @crud_router.post(f"/{resource}")
    async def create_item(
        payload: Dict[str, Any],
        request: Request,
        user: CurrentUser = Depends(get_current_user),
    ):
        await enforce_perm(request.app.state.db, user, resource, "create")
        for f in body_required:
            if not payload.get(f):
                raise HTTPException(status_code=400, detail=f"Campo requerido: {f}")
        return await _create(request.app.state.db, col, model_cls, payload, user)

    create_item.__name__ = f"create_{resource}"

    @crud_router.get(f"/{resource}/{{item_id}}")
    async def get_item(
        item_id: str,
        request: Request,
        user: CurrentUser = Depends(get_current_user),
    ):
        return await _get(request.app.state.db, col, item_id, user)

    get_item.__name__ = f"get_{resource}"

    @crud_router.put(f"/{resource}/{{item_id}}")
    async def update_item(
        item_id: str,
        payload: Dict[str, Any],
        request: Request,
        user: CurrentUser = Depends(get_current_user),
    ):
        await enforce_perm(request.app.state.db, user, resource, "edit")
        return await _update(request.app.state.db, col, item_id, payload, user)

    update_item.__name__ = f"update_{resource}"

    @crud_router.delete(f"/{resource}/{{item_id}}")
    async def delete_item(
        item_id: str,
        request: Request,
        user: CurrentUser = Depends(get_current_user),
    ):
        await enforce_perm(request.app.state.db, user, resource, "delete")
        return await _delete(request.app.state.db, col, item_id, user)

    delete_item.__name__ = f"delete_{resource}"

    @crud_router.patch(f"/{resource}/{{item_id}}/toggle")
    async def toggle_item(
        item_id: str,
        request: Request,
        user: CurrentUser = Depends(get_current_user),
    ):
        await enforce_perm(request.app.state.db, user, resource, "edit")
        return await _toggle(request.app.state.db, col, item_id, user)

    toggle_item.__name__ = f"toggle_{resource}"


# ---------------- Register CRUD resources ----------------
_make_routes("cargos", Cargo, "cargos", ["nombre"])
_make_routes("vendedores", Vendedor, "vendedores", ["nombre"])
_make_routes("tipos-incidencia", TipoIncidencia, "tipos_incidencia", ["nombre"])
_make_routes("capacitaciones", Capacitacion, "capacitaciones", ["nombre_curso"])
_make_routes("clientes", Cliente, "clientes", ["nombre"])
_make_routes("objetivos", Objetivo, "objetivos", ["nombre", "cliente_id"])


# ---------------- Empleados (uses usuarios collection) ----------------
@crud_router.get("/empleados")
async def list_empleados(
    request: Request,
    tenant_code: Optional[str] = Query(
        None,
        description=(
            "Solo para super_admin: filtra por dominio_empresa del tenant "
            "activo (subdominio PWA). Otros roles: se ignora."
        ),
    ),
    ref: Optional[int] = Query(
        0,
        description=(
            "Si =1, devuelve payload LIGERO (id/nombre/codigo/role/habilitado) "
            "sin requerir permiso empleados:view. Usado por formularios y "
            "grids que necesitan resolver `oficial_id` → nombre pero cuyo "
            "actor no tiene permiso para ver PII de empleados "
            "(monitoreo/operaciones con access a asignaciones)."
        ),
    ),
    user: CurrentUser = Depends(get_current_user),
):
    """List operational employees (all tenant roles except super_admin)."""
    db = request.app.state.db
    # Iter 70 — Si el caller pide ref=1 (lookup para formularios/grids),
    # bypass del gate de PII. Retornamos SOLO campos mínimos: id, nombre,
    # codigo_empleado, role, habilitado. Esto fija el bug "OFICIAL: —"
    # en el grid de asignaciones para roles monitoreo/operaciones que
    # pueden ver asignaciones pero NO tienen empleados:view.
    if ref:
        override_eid = await _resolve_tenant_scope(db, user, tenant_code)
        q = _tenant_query(
            user,
            {"role": {"$ne": "super_admin"}},
            override_empresa_id=override_eid,
        )
        cursor = db.usuarios.find(
            q,
            {"_id": 0, "id": 1, "nombre": 1, "codigo_empleado": 1,
             "role": 1, "habilitado": 1, "empresa_id": 1},
        ).sort("nombre", 1)
        return [doc async for doc in cursor]
    # SIX SIGMA — Gate de matriz: PII sensible (cédula, DAEM, teléfono,
    # email). Bloquea listados a roles con `no_access` en `empleados`
    # (monitoreo, cliente, agente_seguridad). super_admin/admin_empresa
    # tienen bypass automático dentro de enforce_perm.
    await enforce_perm(db, user, "empleados", "view")
    # Show every role created from the empleados form: agente_seguridad,
    # supervisor, admin_empresa, monitoreo, jefe, gerente, cliente. We
    # exclude only super_admin (cross-tenant platform users).
    override_eid = await _resolve_tenant_scope(db, user, tenant_code)
    q = _tenant_query(
        user,
        {"role": {"$ne": "super_admin"}},
        override_empresa_id=override_eid,
    )
    cursor = db.usuarios.find(
        q,
        {"_id": 0, "password_hash": 0, "pin_hash": 0},
    ).sort("created_at", -1)
    items = [doc async for doc in cursor]
    # Enrich with empresa_nombre for super_admin viewing cross-tenant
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


# ---------------- Admin PUT/DELETE for Bitácora & Incidencias ----------------
# The POST/GET endpoints live in guard_routes.py because they have specific
# field-side logic (require_assignment, snapshot enrichment). Here we expose
# ONLY the admin-side edit & soft-delete capabilities so the operations
# manager can correct typos in descripcion or remove a mistaken entry.

# Whitelisted editable fields per resource — every other field is preserved.
# `created_at` is allowed for admins ONLY (handled below); guards never edit it.
# Iter 54.2 — Aceptamos tanto los nombres legacy (`*_base64`) como los nuevos
# (`*_url`) que el CrudPanel envía al promover la foto a S3. El backend
# normaliza antes del $set.
_BITACORA_EDITABLE = {
    "descripcion", "evidencia_base64", "evidencias_base64",
    "evidencia_url", "evidencias_url", "created_at",
}
_INCIDENCIA_EDITABLE = {
    "descripcion", "evidencia_base64", "evidencias_base64",
    "evidencia_url", "evidencias_url",
    "tipo_incidencia_id", "lat", "lng",
    "contacto_nombre", "contacto_telefono", "created_at",
}


async def _admin_update(
    db, col: str, item_id: str, payload: Dict[str, Any],
    user: CurrentUser, allowed: set[str],
) -> dict:
    """Tenant-scoped update that ignores any field outside `allowed`.
    Re-derives `oficial_nombre` snapshot if descripcion changes are large
    enough? No — snapshots stay as-is because they represent the original
    author. Audit log records before/after."""
    sanitized = {k: v for k, v in payload.items() if k in allowed}
    if not sanitized:
        raise HTTPException(status_code=400, detail="Nada por actualizar")
    return await _update(db, col, item_id, sanitized, user)


async def _self_or_admin_update(
    db, col: str, item_id: str, payload: Dict[str, Any],
    user: CurrentUser, admin_allowed: set[str],
) -> dict:
    """PUT bitácora/incidencia.

    Permission model:
      - admin_empresa / super_admin / supervisor → may edit any field in
        `admin_allowed` for any record in their tenant.
      - agente_seguridad (guard) → may edit ONLY `descripcion` and ONLY on
        records they authored (`oficial_id == user.user_id`). This lets a
        guard fix a typo in their own bitácora/incidencia entry from the
        mobile app without giving them broader admin power.

    Special handling: if the admin updates `created_at`, the incoming value
    is parsed from ISO and used to RECOMPUTE `fecha_operativa` according to
    the tenant timezone + hora_inicio_turno.
    """
    # Fetch the record to check ownership (tenant-scoped).
    record = await db[col].find_one(_tenant_query(user, {"id": item_id}), {"_id": 0})
    if not record:
        raise HTTPException(status_code=404, detail="No encontrado")

    if user.role == "agente_seguridad":
        if record.get("oficial_id") != user.user_id:
            # Guards can only modify their OWN entries.
            raise HTTPException(status_code=403, detail="Solo puede editar sus propios registros")
        guard_allowed = {"descripcion"}
        sanitized = {k: v for k, v in payload.items() if k in guard_allowed}
    else:
        sanitized = {k: v for k, v in payload.items() if k in admin_allowed}

    if not sanitized:
        raise HTTPException(status_code=400, detail="Nada por actualizar")

    # ---- Handle created_at edit (admin only) ----
    new_created_at = sanitized.pop("created_at", None)
    if new_created_at is not None:
        if isinstance(new_created_at, str):
            try:
                # Frontend sends ISO 8601 (possibly with Z or +00:00 suffix).
                parsed = datetime.fromisoformat(new_created_at.replace("Z", "+00:00"))
            except Exception:
                raise HTTPException(status_code=400, detail="Fecha/hora inválida")
        elif isinstance(new_created_at, datetime):
            parsed = new_created_at
        else:
            raise HTTPException(status_code=400, detail="Fecha/hora inválida")
        # Normalize to UTC (Mongo stores naive datetimes that the rest of the
        # codebase interprets as UTC instants).
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=timezone.utc)
        parsed_utc = parsed.astimezone(timezone.utc).replace(tzinfo=None)
        # Recompute fecha_operativa using tenant tz + empresa.hora_inicio_turno
        empresa = await db.empresas.find_one(
            {"id": record.get("empresa_id")},
            {"_id": 0, "timezone": 1, "hora_inicio_turno": 1},
        ) or {}
        tz = tenant_tz(empresa.get("timezone"))
        fecha_op = compute_fecha_operativa(
            parsed.astimezone(timezone.utc),
            tz,
            empresa.get("hora_inicio_turno") or "06:00",
        )
        # Direct update bypassing _update's `pop("created_at")` guard.
        await db[col].update_one(
            _tenant_query(user, {"id": item_id}),
            {"$set": {
                "created_at": parsed_utc,
                "fecha_operativa": fecha_op,
                "updated_at": _now(),
            }},
        )
        await audit(db, user, action="update", resource=col, resource_id=item_id,
                    before={"created_at": record.get("created_at"),
                            "fecha_operativa": record.get("fecha_operativa")},
                    after={"created_at": parsed_utc.isoformat(),
                           "fecha_operativa": fecha_op})

    # ---- Apply any remaining sanitized fields via standard _update ----
    if sanitized:
        # Iter 54.2 — Si el admin cambió la evidencia desde el form (el
        # ImagePickerField emite data URI base64), promocionamos a S3 ANTES
        # del $set. Así la DB queda limpia de base64 y el GET devolverá un
        # `evidencia_url` presigned.
        #
        # El frontend puede mandar la foto en cualquiera de estos dos
        # campos (dos iteraciones distintas del CrudPanel):
        #   - `evidencia_base64`: nombre legacy
        #   - `evidencia_url`: nuevo nombre, pero el valor sigue siendo
        #                       un data URI mientras el ImagePickerField
        #                       no migre a upload directo.
        # Normalizamos AMBOS a `evidencia_key`.
        try:
            import storage_service as _st
            # Necesitamos cliente_id/objetivo_id/asignacion_id para construir
            # el key. El record ya los tiene; los que no, usan "legacy".
            cliente_id = record.get("cliente_id") or "unknown"
            objetivo_id = record.get("objetivo_id") or "unknown"
            asignacion_id = record.get("asignacion_id") or "legacy"
            empresa_id = record.get("empresa_id") or user.empresa_id

            def _key_single():
                if col == "bitacora":
                    return _st.key_for_bitacora_foto(
                        empresa_id, cliente_id, objetivo_id, asignacion_id,
                        item_id, "evidencia",
                    )
                return _st.key_for_incidencia_foto(
                    empresa_id, cliente_id, objetivo_id, asignacion_id,
                    item_id, "evidencia",
                )

            def _key_list(i: int):
                if col == "bitacora":
                    return _st.key_for_bitacora_foto(
                        empresa_id, cliente_id, objetivo_id, asignacion_id,
                        item_id, f"evidencia-{i}",
                    )
                return _st.key_for_incidencia_foto(
                    empresa_id, cliente_id, objetivo_id, asignacion_id,
                    item_id, f"evidencia-{i}",
                )

            # Normalizar: si el frontend mandó evidencia_url pero no
            # evidencia_base64, movemos el valor al slot base64 para que
            # el helper lo detecte. Si es una presigned URL http(s), la
            # removemos del payload (no quieres sobrescribir el campo con
            # una URL que expira en 1h).
            for b64_field, url_field in [
                ("evidencia_base64", "evidencia_url"),
                ("evidencias_base64", "evidencias_url"),
            ]:
                url_val = sanitized.get(url_field)
                if url_val is None:
                    continue
                if isinstance(url_val, str) and url_val.startswith(("http://", "https://")):
                    # URL presigned que el frontend hereda del GET; no la
                    # persistimos como texto en DB.
                    sanitized.pop(url_field, None)
                elif isinstance(url_val, list):
                    base64_items = [
                        v for v in url_val
                        if isinstance(v, str) and not v.startswith(("http://", "https://"))
                    ]
                    if base64_items and not sanitized.get(b64_field):
                        sanitized[b64_field] = base64_items
                    sanitized.pop(url_field, None)
                elif isinstance(url_val, str):
                    # data URI u otro base64: movemos al slot base64.
                    if not sanitized.get(b64_field):
                        sanitized[b64_field] = url_val
                    sanitized.pop(url_field, None)

            await _st.promote_base64_to_key(
                sanitized,
                base64_field="evidencia_base64",
                key_field="evidencia_key",
                key_builder=_key_single,
                metadata={"uploaded_by": user.user_id, f"{col}_id": item_id},
            )
            await _st.promote_base64_list_to_keys(
                sanitized,
                base64_list_field="evidencias_base64",
                keys_list_field="evidencias_keys",
                key_builder_for_index=_key_list,
                metadata={"uploaded_by": user.user_id, f"{col}_id": item_id},
            )
        except Exception:
            pass
        updated = await _update(db, col, item_id, sanitized, user)
        # Hidrata URL firmada en la respuesta (el _update devuelve el doc crudo
        # sin `_url`, pero el frontend espera `evidencia_url` para mostrar el
        # thumbnail inmediatamente después del guardado).
        try:
            import storage_service as _st
            await _st.hydrate_doc_urls(updated, [
                ("evidencia_key", "evidencia_url"),
                ("evidencias_keys", "evidencias_urls", True),
            ])
        except Exception:
            pass
        return updated
    return await _get(db, col, item_id, user)


@crud_router.put("/bitacora/{item_id}")
async def admin_update_bitacora(
    item_id: str,
    payload: Dict[str, Any],
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    # Permiso granular por matriz; self-edit del autor sigue permitido dentro
    # del helper interno _self_or_admin_update.
    await enforce_perm(request.app.state.db, user, "bitacora", "edit")
    return await _self_or_admin_update(
        request.app.state.db, "bitacora", item_id, payload, user, _BITACORA_EDITABLE,
    )


@crud_router.delete("/bitacora/{item_id}")
async def admin_delete_bitacora(
    item_id: str,
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    await enforce_perm(request.app.state.db, user, "bitacora", "delete")
    return await _delete(request.app.state.db, "bitacora", item_id, user)


@crud_router.put("/incidencias/{item_id}")
async def admin_update_incidencia(
    item_id: str,
    payload: Dict[str, Any],
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    await enforce_perm(request.app.state.db, user, "incidencias", "edit")
    return await _self_or_admin_update(
        request.app.state.db, "incidencias", item_id, payload, user, _INCIDENCIA_EDITABLE,
    )


@crud_router.delete("/incidencias/{item_id}")
async def admin_delete_incidencia(
    item_id: str,
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    await enforce_perm(request.app.state.db, user, "incidencias", "delete")
    return await _delete(request.app.state.db, "incidencias", item_id, user)


@crud_router.post("/empleados")
async def create_empleado(
    payload: Dict[str, Any],
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    await enforce_perm(request.app.state.db, user, "empleados", "create")
    # Cuota de licencia por tenant: bloquea ANTES de validar campos para
    # devolver un 403 estructurado (USER_LIMIT_REACHED) que el front
    # transforma en modal con el nombre del tenant.
    await enforce_user_limit(request.app.state.db, user.empresa_id)
    """Create an employee.

    PIN policy:
      - role=agente_seguridad → system generates a random 5-digit PIN.
        Returned in the response as `pin_plaintext` so the admin can hand
        it to the guard. Never logged or echoed elsewhere.
      - role=supervisor / admin_empresa → no PIN. They authenticate with
        email + password. Initial password = tenant domain in lowercase,
        and `must_change_password=True` so they are forced to change it on
        the first login. Admin can also reset it later from the UI.

    Cedula: required, up to 18 alphanumeric characters, no mask required.
    """
    import secrets
    from auth import hash_secret
    from models import Usuario

    for f in ("nombre", "codigo_empleado", "cedula"):
        if not payload.get(f):
            raise HTTPException(status_code=400, detail=f"Campo requerido: {f}")

    cedula_raw = str(payload["cedula"]).strip()
    if len(cedula_raw) > 18:
        raise HTTPException(
            status_code=400,
            detail="La cédula no puede exceder 18 caracteres",
        )

    db = request.app.state.db

    # Normalize codigo_empleado: trim whitespace + UPPERCASE (Iter 52).
    # El índice único parcial en MongoDB requiere consistencia en el casing.
    codigo_raw = str(payload["codigo_empleado"]).strip().upper()
    if not codigo_raw:
        raise HTTPException(status_code=400, detail="Código de empleado inválido")

    # check unique codigo_empleado in this empresa (active employees only;
    # codes of soft-deleted employees can be reused). Esta validación
    # app-level da un mensaje amistoso ANTES del insert. El índice único
    # parcial (Iter 52) es la garantía definitiva contra race conditions.
    existing = await db.usuarios.find_one({
        "empresa_id": user.empresa_id,
        "codigo_empleado": codigo_raw,
        "deleted_at": None,
    })
    if existing:
        raise HTTPException(
            status_code=409,
            detail=(
                f"Ya existe un empleado activo con el código '{codigo_raw}' "
                "en esta empresa."
            ),
        )

    # Check unique email if provided
    email_val = (payload.get("email") or "").strip().lower() or None
    if email_val:
        dup_email = await db.usuarios.find_one({
            "empresa_id": user.empresa_id,
            "email": email_val,
            "deleted_at": None,
        })
        if dup_email:
            raise HTTPException(status_code=400, detail="Correo ya registrado para otro usuario")

    role = payload.get("role", "agente_seguridad")
    # SIX SIGMA — Whitelist quirúrgica de roles asignables por caller.
    # Reemplaza el check previo (solo super_admin→super_admin) por la
    # matriz jerárquica _ROLE_ASSIGN_MATRIX, que bloquea también:
    #   • rrhh promoviendo a gerente/admin_empresa
    #   • gerente creando admin_empresa
    # Sin regresión: super_admin conserva capacidad total.
    # SIX SIGMA Iter 33 — Se usa la variante dinámica que también acepta
    # roles creados vía POST /roles (es_sistema=False) del mismo tenant.
    await _assert_role_assignable_dynamic(request.app.state.db, user, role)
    # For role="cliente": cliente_id is REQUIRED and must reference an active
    # cliente in the same tenant. The user's data scope will be auto-filtered
    # to this cliente_id at runtime (via _scope / _tenant_query).
    cliente_id_val: Optional[str] = None
    if role == "cliente":
        cid = (payload.get("cliente_id") or "").strip()
        if not cid:
            raise HTTPException(status_code=400, detail="Para rol Cliente, debe seleccionar un Cliente")
        cli = await db.clientes.find_one(
            {"id": cid, "empresa_id": user.empresa_id, "deleted_at": None},
            {"_id": 0, "id": 1},
        )
        if not cli:
            raise HTTPException(status_code=400, detail="Cliente seleccionado inválido")
        cliente_id_val = cid
    pin_plaintext: Optional[str] = None
    pin_hash_val: Optional[str] = None
    password_hash_val: Optional[str] = None
    must_change_pwd = False

    if role == "agente_seguridad":
        # Random 5-digit PIN, leading zeros preserved.
        pin_plaintext = f"{secrets.randbelow(100000):05d}"
        pin_hash_val = hash_secret(pin_plaintext)
    else:
        # Non-guard (supervisor / admin_empresa): if the admin provided an
        # initial password in the form, use it. Otherwise fall back to the
        # tenant domain (legacy behaviour). The user is always forced to
        # change it on first login (`must_change_password=True`).
        custom_pwd = (payload.get("password") or "").strip()
        if custom_pwd:
            if len(custom_pwd) < 4:
                raise HTTPException(status_code=400, detail="La contraseña debe tener al menos 4 caracteres")
            password_hash_val = hash_secret(custom_pwd)
        else:
            emp = await db.empresas.find_one(
                {"id": user.empresa_id, "deleted_at": None}, {"_id": 0}
            )
            domain = (emp.get("dominio_empresa") if emp else "") or ""
            if not domain:
                raise HTTPException(status_code=400, detail="Dominio de empresa inválido")
            password_hash_val = hash_secret(domain.lower())
        must_change_pwd = True

    # Optional DAEM/Acreditación on create: when admin fills these in the
    # initial form, persist them as well (otherwise they'd be lost until
    # an edit). The gating booleans control whether the dependent fields
    # are kept; if False, we clear them to keep the document consistent.
    daem_val = bool(payload.get("daem"))
    acr_val = bool(payload.get("acreditacion"))

    obj = Usuario(
        empresa_id=user.empresa_id,
        nombre=payload["nombre"],
        role=role,
        codigo_empleado=codigo_raw,
        cedula=cedula_raw,
        telefono=payload.get("telefono"),
        email=email_val,
        cargo_id=payload.get("cargo_id"),
        foto_url=payload.get("foto_url"),
        cliente_id=cliente_id_val,
        pin_hash=pin_hash_val,
        password_hash=password_hash_val,
        must_change_password=must_change_pwd,
        fecha_ingreso=payload.get("fecha_ingreso") or None,
        seguro_social=payload.get("seguro_social") or None,
        daem=daem_val,
        daem_foto_base64=payload.get("daem_foto_base64") if daem_val else None,
        daem_fecha_emision=payload.get("daem_fecha_emision") if daem_val else None,
        daem_fecha_vencimiento=payload.get("daem_fecha_vencimiento") if daem_val else None,
        daem_codigo=payload.get("daem_codigo") if daem_val else None,
        acreditacion=acr_val,
        acreditacion_foto_base64=payload.get("acreditacion_foto_base64") if acr_val else None,
        acreditacion_fecha_emision=payload.get("acreditacion_fecha_emision") if acr_val else None,
        acreditacion_fecha_vencimiento=payload.get("acreditacion_fecha_vencimiento") if acr_val else None,
        acreditacion_codigo=payload.get("acreditacion_codigo") if acr_val else None,
    ).model_dump()
    # Iter 52 — Fallback contra race conditions: si dos requests concurrentes
    # pasan la validación app-level, el índice único parcial rechaza el
    # segundo insert con DuplicateKeyError y traducimos a 409 amistoso.
    from pymongo.errors import DuplicateKeyError
    try:
        await db.usuarios.insert_one(obj)
    except DuplicateKeyError as e:
        # Determina si el duplicado es por (empresa_id, codigo_empleado)
        # inspeccionando el keyValue del error de MongoDB.
        key_val = getattr(e, "details", {}).get("keyValue") if e.details else None
        if key_val and "codigo_empleado" in key_val:
            raise HTTPException(
                status_code=409,
                detail=(
                    f"Ya existe un empleado activo con el código "
                    f"'{codigo_raw}' en esta empresa."
                ),
            )
        # Otro tipo de dupe (poco probable) — mensaje genérico
        raise HTTPException(status_code=409, detail=f"Conflicto de unicidad: {key_val}")
    obj.pop("password_hash", None)
    obj.pop("pin_hash", None)
    out = _strip(obj)
    if pin_plaintext:
        out["pin_plaintext"] = pin_plaintext
    return out


@crud_router.put("/empleados/{item_id}")
async def update_empleado(
    item_id: str,
    payload: Dict[str, Any],
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    await enforce_perm(request.app.state.db, user, "empleados", "edit")
    """Update employee. Whitelisted fields only.

    NOTE: This endpoint NEVER modifies `pin_hash`. The guard's PIN is
    immutable from this endpoint (and from any side-effect: cédula change,
    email change, role change, etc.). The PIN can ONLY be rotated by an
    explicit admin action: POST /empleados/{id}/regenerar-pin. PINs do
    not expire — they live until the admin chooses to regenerate.
    """
    from auth import hash_secret  # noqa: F401  (kept for type checker)

    db = request.app.state.db

    # SIX SIGMA — Defense-in-depth vs. escalación de privilegios:
    # 1) El caller no puede EDITAR a un target cuyo rol actual esté FUERA
    #    de su matriz de asignación (ej. rrhh no puede tocar a un gerente).
    # 2) Si el payload incluye `role`, el nuevo rol también debe estar en
    #    la matriz de asignación del caller (bloquea PUT con role=super_admin).
    # 3) Un usuario no puede promoverse a sí mismo (self-escalation guard).
    target_current = await db.usuarios.find_one(
        _tenant_query(user, {"id": item_id}),
        {"_id": 0, "role": 1, "id": 1},
    )
    if not target_current:
        raise HTTPException(status_code=404, detail="No encontrado")
    current_role = target_current.get("role") or ""
    # SIX SIGMA Iter 33 — Aceptar roles dinámicos del tenant además de los canónicos.
    allowed_roles = await _assignable_roles_dynamic(db, user)
    if current_role and current_role not in allowed_roles:
        raise HTTPException(
            status_code=403,
            detail=f"No autorizado para editar un usuario con rol '{current_role}'.",
        )
    if "role" in payload and payload["role"]:
        new_role = payload["role"]
        await _assert_role_assignable_dynamic(db, user, new_role)
        # Bloquea self-escalation: incluso super_admin evita promoverse
        # de forma tácita si intentara cambiar su propio rol vía este
        # endpoint (uso permitido solo para bajar privilegios propios).
        if target_current.get("id") == user.user_id and new_role != current_role:
            # Permite mantener el mismo rol (idempotente) pero bloquea cambio.
            if user.role != "super_admin":
                raise HTTPException(
                    status_code=403,
                    detail="No puedes cambiar tu propio rol.",
                )
    updates: Dict[str, Any] = {}
    for k in ("nombre", "telefono", "cargo_id", "foto_url", "is_active", "role",
              "cliente_id", "fecha_ingreso", "seguro_social",
              "daem", "daem_foto_base64", "daem_fecha_emision", "daem_fecha_vencimiento", "daem_codigo",
              "acreditacion", "acreditacion_foto_base64",
              "acreditacion_fecha_emision", "acreditacion_fecha_vencimiento", "acreditacion_codigo"):
        if k in payload:
            updates[k] = payload[k]
    # If DAEM was unchecked, also wipe its dependent fields to avoid stale data.
    if "daem" in payload and payload.get("daem") is False:
        updates["daem_foto_base64"] = None
        updates["daem_fecha_emision"] = None
        updates["daem_fecha_vencimiento"] = None
        updates["daem_codigo"] = None
    # Same gating for Acreditación.
    if "acreditacion" in payload and payload.get("acreditacion") is False:
        updates["acreditacion_foto_base64"] = None
        updates["acreditacion_fecha_emision"] = None
        updates["acreditacion_fecha_vencimiento"] = None
        updates["acreditacion_codigo"] = None

    # Email: normalize, validate uniqueness within tenant
    if "email" in payload:
        email_val = (payload.get("email") or "").strip().lower() or None
        if email_val:
            dup = await db.usuarios.find_one({
                "empresa_id": user.empresa_id,
                "email": email_val,
                "id": {"$ne": item_id},
                "deleted_at": None,
            })
            if dup:
                raise HTTPException(status_code=400, detail="Correo ya registrado para otro usuario")
        updates["email"] = email_val

    # codigo_empleado: trim + UPPERCASE (Iter 52) + validar uniqueness within tenant
    if "codigo_empleado" in payload and payload["codigo_empleado"]:
        codigo_raw = str(payload["codigo_empleado"]).strip().upper()
        if not codigo_raw:
            raise HTTPException(status_code=400, detail="Código de empleado inválido")
        dup_code = await db.usuarios.find_one({
            "empresa_id": user.empresa_id,
            "codigo_empleado": codigo_raw,
            "id": {"$ne": item_id},
            "deleted_at": None,
        })
        if dup_code:
            raise HTTPException(
                status_code=409,
                detail=(
                    f"Ya existe otro empleado activo con el código "
                    f"'{codigo_raw}' en esta empresa."
                ),
            )
        updates["codigo_empleado"] = codigo_raw

    if "cedula" in payload and payload["cedula"]:
        cedula_raw = str(payload["cedula"]).strip()
        if len(cedula_raw) > 18:
            raise HTTPException(
                status_code=400,
                detail="La cédula no puede exceder 18 caracteres",
            )
        updates["cedula"] = cedula_raw
        # NOTE: changing cedula no longer regenerates the PIN. PIN is
        # random and managed via POST /empleados/{id}/regenerar-pin.

    # Optional password reset (admin-driven) for non-guard users. Empty or
    # missing → password unchanged. Non-empty → re-hash + force re-login.
    if "password" in payload:
        new_pwd = (payload.get("password") or "").strip()
        if new_pwd:
            if len(new_pwd) < 4:
                raise HTTPException(status_code=400, detail="La contraseña debe tener al menos 4 caracteres")
            from auth import hash_secret  # local import to avoid cycle
            updates["password_hash"] = hash_secret(new_pwd)
            updates["must_change_password"] = True

    if not updates:
        raise HTTPException(status_code=400, detail="Nada que actualizar")

    from datetime import datetime, timezone
    updates["updated_at"] = datetime.now(timezone.utc)

    # Iter 52 — Fallback contra race conditions en updates: si otro request
    # concurrente vence la validación app-level, el índice único parcial
    # rechaza el update con DuplicateKeyError y traducimos a 409 amistoso.
    from pymongo.errors import DuplicateKeyError
    try:
        result = await db.usuarios.update_one(
            _tenant_query(user, {"id": item_id}),
            {"$set": updates},
        )
    except DuplicateKeyError as e:
        key_val = getattr(e, "details", {}).get("keyValue") if e.details else None
        if key_val and "codigo_empleado" in key_val:
            code_val = key_val.get("codigo_empleado", "?")
            raise HTTPException(
                status_code=409,
                detail=(
                    f"Ya existe otro empleado activo con el código "
                    f"'{code_val}' en esta empresa."
                ),
            )
        raise HTTPException(status_code=409, detail=f"Conflicto de unicidad: {key_val}")
    if result.matched_count == 0:
        raise HTTPException(status_code=404, detail="No encontrado")
    doc = await db.usuarios.find_one(
        _tenant_query(user, {"id": item_id}), {"_id": 0, "password_hash": 0, "pin_hash": 0}
    )
    return doc


@crud_router.delete("/empleados/{item_id}")
async def delete_empleado(
    item_id: str,
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    await enforce_perm(request.app.state.db, user, "empleados", "delete")
    return await _delete(request.app.state.db, "usuarios", item_id, user)


@crud_router.patch("/empleados/{item_id}/toggle")
async def toggle_empleado(
    item_id: str,
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    await enforce_perm(request.app.state.db, user, "empleados", "edit")
    """Toggle empleado active state.

    Deactivation must be done via POST /empleados/{id}/dar-de-baja which
    captures the motivo (despido, renuncia, abandono, etc.) so the HR
    history is preserved. This endpoint now only handles the
    deactivation→active transition (re-enabling without a recorded baja).
    """
    db = request.app.state.db
    doc = await db.usuarios.find_one(
        _tenant_query(user, {"id": item_id}), {"_id": 0}
    )
    if not doc:
        raise HTTPException(status_code=404, detail="No encontrado")
    currently_active = doc.get("is_active", True)
    if currently_active:
        raise HTTPException(
            status_code=400,
            detail=(
                "Para desactivar un empleado registre la baja indicando el motivo "
                "(POST /empleados/{id}/dar-de-baja)."
            ),
        )
    # Re-activar suma 1 al pool de usuarios activos → re-validar cuota.
    await enforce_user_limit(db, user.empresa_id)
    # Re-activate: also close any open baja record.
    await db.usuarios.update_one(
        _tenant_query(user, {"id": item_id}),
        {"$set": {"is_active": True}},
    )
    await db.bajas_empleados.update_many(
        _tenant_query(
            user,
            {"empleado_id": item_id, "reactivado_at": None},
        ),
        {
            "$set": {
                "reactivado_at": _now(),
                "reactivado_por_id": user.user_id,
                "updated_at": _now(),
            }
        },
    )
    return {"id": item_id, "is_active": True}


@crud_router.post("/empleados/{item_id}/regenerar-pin")
async def regenerar_pin_empleado(
    item_id: str,
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    """Generate a brand-new random 5-digit PIN for an `agente_seguridad`.
    Returns the plaintext PIN ONCE so the admin can deliver it to the
    guard. After this response the PIN is only stored as a bcrypt hash.
    """
    import secrets
    from auth import hash_secret

    await enforce_perm(request.app.state.db, user, "empleados", "edit")
    db = request.app.state.db
    doc = await db.usuarios.find_one(
        _tenant_query(user, {"id": item_id}), {"_id": 0}
    )
    if not doc:
        raise HTTPException(status_code=404, detail="Empleado no encontrado")
    if doc.get("role") != "agente_seguridad":
        raise HTTPException(
            status_code=400,
            detail="Solo los guardas (rol oficial) usan PIN.",
        )

    new_pin = f"{secrets.randbelow(100000):05d}"
    await db.usuarios.update_one(
        _tenant_query(user, {"id": item_id}),
        {
            "$set": {
                "pin_hash": hash_secret(new_pin),
                "updated_at": _now(),
            }
        },
    )
    return {"ok": True, "pin_plaintext": new_pin}


# ---------------- PUESTOS (catálogo per Objetivo) ----------------
_PUESTO_FLAGS = ("realiza_rondin", "reporta_mortandad", "reporta_produccion", "modificar_hora")


def _normalize_puesto_flags(doc: dict) -> dict:
    """Force the boolean operational flags to actual `True`/`False`.
    Legacy puestos (created before these fields existed in the model)
    have `None` for these keys which collides with the truthy/falsy
    coercion in the mobile UI. We coerce them here so every consumer
    receives a deterministic value.
    """
    if not doc:
        return doc
    for f in _PUESTO_FLAGS:
        doc[f] = bool(doc.get(f))
    return doc


@crud_router.get("/puestos")
async def list_puestos(
    request: Request,
    objetivo_id: Optional[str] = Query(None),
    user: CurrentUser = Depends(get_current_user),
):
    extra = {"objetivo_id": objetivo_id} if objetivo_id else None
    items = await _list(request.app.state.db, "puestos", user, extra)
    return [_normalize_puesto_flags(it) for it in items]


@crud_router.post("/puestos")
async def create_puesto(
    payload: Dict[str, Any],
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    await enforce_perm(request.app.state.db, user, "puestos", "create")
    for f in ("nombre", "objetivo_id"):
        if not payload.get(f):
            raise HTTPException(status_code=400, detail=f"Campo requerido: {f}")
    for f in _PUESTO_FLAGS:
        payload[f] = bool(payload.get(f))
    # Snapshot cliente_id from the chosen objetivo so the dependent dropdown
    # on edit can pre-select the correct cliente (and stays in sync if the
    # objetivo's cliente_id ever changes upstream).
    obj = await request.app.state.db.objetivos.find_one(
        {"id": payload["objetivo_id"], "empresa_id": user.empresa_id, "deleted_at": None},
        {"_id": 0, "cliente_id": 1},
    )
    if obj:
        payload["cliente_id"] = obj.get("cliente_id")
    doc = await _create(request.app.state.db, "puestos", Puesto, payload, user)
    return _normalize_puesto_flags(doc)


@crud_router.put("/puestos/{item_id}")
async def update_puesto(
    item_id: str,
    payload: Dict[str, Any],
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    await enforce_perm(request.app.state.db, user, "puestos", "edit")
    for f in _PUESTO_FLAGS:
        if f in payload:
            payload[f] = bool(payload[f])
    doc = await _update(request.app.state.db, "puestos", item_id, payload, user)
    return _normalize_puesto_flags(doc)


@crud_router.delete("/puestos/{item_id}")
async def delete_puesto(
    item_id: str,
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    await enforce_perm(request.app.state.db, user, "puestos", "delete")
    return await _delete(request.app.state.db, "puestos", item_id, user)


@crud_router.patch("/puestos/{item_id}/toggle")
async def toggle_puesto(
    item_id: str,
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    await enforce_perm(request.app.state.db, user, "puestos", "edit")
    return await _toggle(request.app.state.db, "puestos", item_id, user)


# ---------------- TURNOS (catálogo de horarios reutilizables) ----------------
def _compute_turno_duration(hora_inicio: str, hora_fin: str) -> tuple[float, bool]:
    """Return (duracion_horas, cruza_medianoche). Accepts HH:MM or HH:MM:SS."""
    def _to_seconds(t: str) -> int:
        parts = t.split(":")
        h = int(parts[0]) if len(parts) >= 1 and parts[0] else 0
        m = int(parts[1]) if len(parts) >= 2 and parts[1] else 0
        s = int(parts[2]) if len(parts) >= 3 and parts[2] else 0
        return h * 3600 + m * 60 + s
    try:
        start = _to_seconds(hora_inicio)
        end = _to_seconds(hora_fin)
    except Exception:
        return 0.0, False
    cruza = end <= start
    if cruza:
        end += 24 * 3600
    return round((end - start) / 3600.0, 2), cruza


@crud_router.get("/turnos")
async def list_turnos(
    request: Request,
    tenant_code: Optional[str] = Query(
        None,
        description=(
            "Solo para super_admin: filtra por dominio_empresa del tenant "
            "activo (subdominio PWA). Otros roles: se ignora."
        ),
    ),
    user: CurrentUser = Depends(get_current_user),
):
    db = request.app.state.db
    override_eid = await _resolve_tenant_scope(db, user, tenant_code)
    return await _list(db, "turnos", user, override_empresa_id=override_eid)


@crud_router.post("/turnos")
async def create_turno(
    payload: Dict[str, Any],
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    await enforce_perm(request.app.state.db, user, "turnos", "create")
    for f in ("nombre", "hora_inicio", "hora_fin"):
        if not payload.get(f):
            raise HTTPException(status_code=400, detail=f"Campo requerido: {f}")
    # Auto-compute duration & cruza_medianoche if not provided
    dur, cruza = _compute_turno_duration(payload["hora_inicio"], payload["hora_fin"])
    if not payload.get("duracion_horas"):
        payload["duracion_horas"] = dur
    payload["cruza_medianoche"] = cruza
    return await _create(request.app.state.db, "turnos", Turno, payload, user)


@crud_router.put("/turnos/{item_id}")
async def update_turno(
    item_id: str,
    payload: Dict[str, Any],
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    await enforce_perm(request.app.state.db, user, "turnos", "edit")
    # Recompute duration when hours change
    if payload.get("hora_inicio") and payload.get("hora_fin"):
        dur, cruza = _compute_turno_duration(payload["hora_inicio"], payload["hora_fin"])
        if not payload.get("duracion_horas"):
            payload["duracion_horas"] = dur
        payload["cruza_medianoche"] = cruza
    return await _update(request.app.state.db, "turnos", item_id, payload, user)


@crud_router.delete("/turnos/{item_id}")
async def delete_turno(
    item_id: str,
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    await enforce_perm(request.app.state.db, user, "turnos", "delete")
    return await _delete(request.app.state.db, "turnos", item_id, user)


@crud_router.patch("/turnos/{item_id}/toggle")
async def toggle_turno(
    item_id: str,
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    await enforce_perm(request.app.state.db, user, "turnos", "edit")
    return await _toggle(request.app.state.db, "turnos", item_id, user)


# ---------------- ASIGNACIONES (1 active per officer per day) ----------------
@crud_router.get("/asignaciones")
async def list_asignaciones(
    request: Request,
    fecha: Optional[str] = Query(None),
    oficial_id: Optional[str] = Query(None),
    user: CurrentUser = Depends(get_current_user),
):
    extra: Dict[str, Any] = {}
    if fecha:
        # Una asignación está "vigente" en la fecha si fecha <= fecha <= fecha_fin.
        # Legacy: documentos sin fecha_fin solo coinciden si fecha == param.
        extra["fecha"] = {"$lte": fecha}
        extra["$or"] = [
            {"fecha_fin": {"$gte": fecha}},
            {"fecha_fin": {"$in": [None, ""]}, "fecha": fecha},
        ]
    if oficial_id:
        extra["oficial_id"] = oficial_id
    result = await _list(request.app.state.db, "asignaciones", user, extra or None)
    # Iter 67 — Regla de descanso 24 h.
    # Cuando el admin pide `?fecha=X`, debemos excluir las asignaciones
    # cuyo turno es 24 h y X cae en día de descanso. Así "¿quién está
    # hoy?" refleja la verdad operativa. Mantenemos el flag `is_rest_day`
    # para que el frontend pueda, si quiere, pintar un badge "DESCANSO".
    if fecha and isinstance(result, list) and result:
        try:
            from asignacion_patron import is_working_day, _turno_requires_rest_next_day
            db = request.app.state.db
            # Precargar turnos involucrados en 1 query (evita N+1).
            turno_ids = list({a.get("turno_id") for a in result if a.get("turno_id")})
            turnos_map: Dict[str, Dict[str, Any]] = {}
            if turno_ids:
                async for t in db.turnos.find(
                    {"id": {"$in": turno_ids}, "empresa_id": user.empresa_id, "deleted_at": None},
                    {"_id": 0, "id": 1, "duracion_horas": 1, "nombre": 1},
                ):
                    turnos_map[t["id"]] = t
            filtered: list = []
            for a in result:
                t = turnos_map.get(a.get("turno_id") or "")
                if _turno_requires_rest_next_day(t) and not is_working_day(a, t, fecha):
                    # Día de descanso → no sale en la lista del día solicitado.
                    continue
                filtered.append(a)
            return filtered
        except Exception:
            # Degradar al comportamiento clásico ante cualquier error.
            return result
    return result


# Iter 67 — Preview endpoint: calcular los días laborables de una
# propuesta de asignación antes de crearla. La UI lo llama cuando el
# admin elige turno + rango de fechas para pintar un chip tipo
# "4 días laborables: 1, 3, 5, 7" y "3 días de descanso: 2, 4, 6".
from pydantic import BaseModel as _BaseModel


class _AsignacionPreviewReq(_BaseModel):
    turno_id: str
    fecha: str
    fecha_fin: Optional[str] = None


@crud_router.post("/asignaciones/preview-dias")
async def preview_dias_asignacion(
    body: _AsignacionPreviewReq,
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    db = request.app.state.db
    t = await db.turnos.find_one(
        {"id": body.turno_id, "empresa_id": user.empresa_id, "deleted_at": None},
        {"_id": 0, "duracion_horas": 1, "nombre": 1},
    )
    if not t:
        raise HTTPException(status_code=404, detail="Turno no encontrado")
    from asignacion_patron import working_days_in_range, _turno_requires_rest_next_day
    asign_shape = {
        "fecha": str(body.fecha)[:10],
        "fecha_fin": str(body.fecha_fin or body.fecha)[:10],
    }
    laborables = working_days_in_range(asign_shape, t)
    from datetime import timedelta, datetime as _dt
    try:
        f_ini = _dt.fromisoformat(asign_shape["fecha"]).date()
        f_fin = _dt.fromisoformat(asign_shape["fecha_fin"]).date()
    except Exception:
        raise HTTPException(status_code=400, detail="Fechas inválidas")
    all_days = []
    d = f_ini
    while d <= f_fin:
        all_days.append(d.isoformat())
        d += timedelta(days=1)
    set_lab = set(laborables)
    descanso = [x for x in all_days if x not in set_lab]
    return {
        "requires_rest": _turno_requires_rest_next_day(t),
        "dias_laborables": laborables,
        "dias_descanso": descanso,
        "total_dias_rango": len(all_days),
        "total_laborables": len(laborables),
        "total_descanso": len(descanso),
    }



@crud_router.post("/asignaciones")
async def create_asignacion(
    payload: Dict[str, Any],
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    await enforce_perm(request.app.state.db, user, "asignaciones", "create")
    for f in ("oficial_id", "cliente_id", "objetivo_id", "fecha"):
        if not payload.get(f):
            raise HTTPException(status_code=400, detail=f"Campo requerido: {f}")
    # Normalize fechas to YYYY-MM-DD. fecha_fin defaults to fecha (single-day).
    fecha_raw = str(payload["fecha"])[:10]
    payload["fecha"] = fecha_raw
    fecha_fin_raw = str(payload.get("fecha_fin") or fecha_raw)[:10]
    if fecha_fin_raw < fecha_raw:
        raise HTTPException(status_code=400, detail="fecha_fin no puede ser anterior a fecha de inicio.")
    payload["fecha_fin"] = fecha_fin_raw
    db = request.app.state.db
    # Solapamiento por rango: rechazar si hay otra asignación del mismo
    # oficial con (cliente_id distinto OR objetivo_id distinto) cuyo rango
    # [fecha, fecha_fin] se cruce con el nuevo. Misma combinación
    # cliente_id+objetivo_id está permitida (extender / dividir turnos).
    overlap = await db.asignaciones.find_one({
        "empresa_id": user.empresa_id,
        "oficial_id": payload["oficial_id"],
        "habilitado": True,
        "deleted_at": None,
        "fecha": {"$lte": fecha_fin_raw},
        "fecha_fin": {"$gte": fecha_raw},
        "$or": [
            {"cliente_id": {"$ne": payload["cliente_id"]}},
            {"objetivo_id": {"$ne": payload["objetivo_id"]}},
        ],
    })
    if overlap:
        raise HTTPException(
            status_code=409,
            detail=(
                f"El oficial ya tiene una asignación a otro objetivo/cliente "
                f"entre {overlap.get('fecha')} y {overlap.get('fecha_fin') or overlap.get('fecha')}."
            ),
        )
    # Iter 68 — Lockdown por defecto.
    # Toda asignación nace BLOQUEADA. Para editar hace falta que
    # un rol privilegiado (super_admin / admin_empresa / gerente)
    # la desbloquee explícitamente vía POST /asignaciones/{id}/unlock.
    # Audit: guardamos created_by y timestamps.
    payload["locked"] = True
    payload["created_by"] = user.user_id
    payload["locked_at"] = datetime.now(timezone.utc).isoformat()
    payload["unlocked_by"] = None
    payload["unlocked_at"] = None
    return await _create(db, "asignaciones", Asignacion, payload, user)


# ──────────────────────────────────────────────────────────────────────
# Iter 68 — UNLOCK / LOCK endpoints para asignaciones.
# Regla: la asignación nace locked=True. Para editarla hace falta que
# un rol privilegiado la desbloquee. El CREADOR no puede desbloquearla
# ni siquiera si tiene rol privilegiado (sin trampas).
#
# Roles con permiso para desbloquear:
#   - super_admin
#   - admin_empresa
#   - gerente  (asumido como "gerente de operaciones")
# ──────────────────────────────────────────────────────────────────────
_ASIGN_UNLOCK_ROLES = ("super_admin", "admin_empresa", "gerente")


@crud_router.post("/asignaciones/{item_id}/unlock")
async def unlock_asignacion(
    item_id: str,
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    if user.role not in _ASIGN_UNLOCK_ROLES:
        raise HTTPException(
            status_code=403,
            detail=(
                "Solo el gerente, el admin del tenant o super_admin pueden "
                "desbloquear una asignación para edición."
            ),
        )
    db = request.app.state.db
    doc = await db.asignaciones.find_one({"id": item_id, "empresa_id": user.empresa_id, "deleted_at": None})
    if not doc:
        raise HTTPException(status_code=404, detail="Asignación no encontrada")
    now = datetime.now(timezone.utc).isoformat()
    await db.asignaciones.update_one(
        {"id": item_id, "empresa_id": user.empresa_id},
        {"$set": {
            "locked": False,
            "unlocked_by": user.user_id,
            "unlocked_at": now,
            "updated_at": now,
        }},
    )
    return {"ok": True, "locked": False, "unlocked_by": user.user_id, "unlocked_at": now}


@crud_router.post("/asignaciones/{item_id}/lock")
async def lock_asignacion(
    item_id: str,
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    """Re-bloquea manualmente una asignación. Cualquiera con perm 'edit' puede."""
    await enforce_perm(request.app.state.db, user, "asignaciones", "edit")
    db = request.app.state.db
    doc = await db.asignaciones.find_one({"id": item_id, "empresa_id": user.empresa_id, "deleted_at": None})
    if not doc:
        raise HTTPException(status_code=404, detail="Asignación no encontrada")
    now = datetime.now(timezone.utc).isoformat()
    await db.asignaciones.update_one(
        {"id": item_id, "empresa_id": user.empresa_id},
        {"$set": {"locked": True, "locked_at": now, "updated_at": now}},
    )
    return {"ok": True, "locked": True}


@crud_router.put("/asignaciones/{item_id}")
async def update_asignacion(
    item_id: str,
    payload: Dict[str, Any],
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    await enforce_perm(request.app.state.db, user, "asignaciones", "edit")
    db = request.app.state.db
    existing = await db.asignaciones.find_one({"id": item_id, "empresa_id": user.empresa_id, "deleted_at": None})
    if not existing:
        raise HTTPException(status_code=404, detail="Asignación no encontrada")
    # ──────────────────────────────────────────────────────────────────
    # Iter 68 — Enforce lockdown + inmutabilidad de fechas.
    # ──────────────────────────────────────────────────────────────────
    # 1. Rechazar edición si está bloqueada.
    if existing.get("locked", True):
        raise HTTPException(
            status_code=403,
            detail=(
                "La asignación está bloqueada. Pedile al gerente, al admin del "
                "tenant o al super_admin que la habilite para edición (unlock)."
            ),
        )
    # 2. Fechas son inmutables — identifican la asignación. Para extender
    #    o modificar fechas hay que crear una NUEVA asignación.
    # Excepción: si la asignación legacy NO tenía fecha_fin guardada
    # (schema viejo), permitimos COMPLETARLA (null→valor) en el primer
    # edit. Esto evita que asignaciones históricas queden "atascadas".
    existing_fecha = existing.get("fecha")
    existing_fin = existing.get("fecha_fin")
    if (
        "fecha" in payload and payload["fecha"]
        and existing_fecha
        and str(payload["fecha"])[:10] != existing_fecha
    ):
        raise HTTPException(
            status_code=400,
            detail=(
                "No se puede cambiar la fecha de inicio. Las fechas identifican "
                "la asignación. Creá una nueva en vez de editar esta."
            ),
        )
    if (
        "fecha_fin" in payload and payload["fecha_fin"]
        and existing_fin  # solo validamos si ya existe un valor real; legacy null pasa.
        and str(payload["fecha_fin"])[:10] != existing_fin
    ):
        raise HTTPException(
            status_code=400,
            detail=(
                "No se puede cambiar la fecha fin. Las fechas identifican la "
                "asignación. Creá una nueva en vez de editar esta."
            ),
        )
    if "fecha" in payload:
        if payload["fecha"]:
            payload["fecha"] = str(payload["fecha"])[:10]
        else:
            # Null/empty → no permitir vaciarla; dejar la existente.
            payload.pop("fecha", None)
    if "fecha_fin" in payload:
        if payload["fecha_fin"]:
            payload["fecha_fin"] = str(payload["fecha_fin"])[:10]
        else:
            # Iter 70 — CRÍTICO: nunca convertir None/null a la string "None".
            # Si el form envía fecha_fin vacío y el documento es legacy sin
            # fecha_fin, usamos fecha como fin (asignación de 1 día).
            # Si ya había un valor, dejarlo intacto.
            if existing.get("fecha_fin"):
                payload.pop("fecha_fin", None)
            else:
                payload["fecha_fin"] = payload.get("fecha") or existing.get("fecha")
    new_fecha = payload.get("fecha", existing.get("fecha"))
    new_fin = payload.get("fecha_fin", existing.get("fecha_fin") or new_fecha)
    new_cli = payload.get("cliente_id", existing.get("cliente_id"))
    new_obj = payload.get("objetivo_id", existing.get("objetivo_id"))
    if new_fin < new_fecha:
        raise HTTPException(status_code=400, detail="fecha_fin no puede ser anterior a fecha de inicio.")
    overlap = await db.asignaciones.find_one({
        "id": {"$ne": item_id},
        "empresa_id": user.empresa_id,
        "oficial_id": existing["oficial_id"],
        "habilitado": True,
        "deleted_at": None,
        "fecha": {"$lte": new_fin},
        "fecha_fin": {"$gte": new_fecha},
        "$or": [
            {"cliente_id": {"$ne": new_cli}},
            {"objetivo_id": {"$ne": new_obj}},
        ],
    })
    if overlap:
        raise HTTPException(
            status_code=409,
            detail=(
                f"El oficial ya tiene una asignación a otro objetivo/cliente "
                f"entre {overlap.get('fecha')} y {overlap.get('fecha_fin') or overlap.get('fecha')}."
            ),
        )
    # 3. Audit: registrar última edición y RE-LOCKEAR automáticamente.
    #    El admin debe re-desbloquear si quiere editar otra vez.
    now = datetime.now(timezone.utc).isoformat()
    payload["last_edited_by"] = user.user_id
    payload["last_edited_at"] = now
    payload["locked"] = True
    payload["locked_at"] = now
    return await _update(db, "asignaciones", item_id, payload, user)


@crud_router.delete("/asignaciones/{item_id}")
async def delete_asignacion(
    item_id: str,
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    await enforce_perm(request.app.state.db, user, "asignaciones", "delete")
    db = request.app.state.db
    existing = await db.asignaciones.find_one({"id": item_id, "empresa_id": user.empresa_id, "deleted_at": None})
    if not existing:
        raise HTTPException(status_code=404, detail="Asignación no encontrada")
    # Iter 68 — Eliminar también cuenta como "modificación".
    # Si el delete estuviera libre, un creador podría borrar+crear la asignación
    # cambiando datos y saltarse el lock. Bloqueamos salvo que esté unlocked.
    if existing.get("locked", True):
        raise HTTPException(
            status_code=403,
            detail=(
                "La asignación está bloqueada. Para eliminarla, primero pedile "
                "al gerente, al admin del tenant o al super_admin que la habilite."
            ),
        )
    return await _delete(db, "asignaciones", item_id, user)


@crud_router.patch("/asignaciones/{item_id}/toggle")
async def toggle_asignacion(
    item_id: str,
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    await enforce_perm(request.app.state.db, user, "asignaciones", "edit")
    db = request.app.state.db
    existing = await db.asignaciones.find_one({"id": item_id, "empresa_id": user.empresa_id, "deleted_at": None})
    if not existing:
        raise HTTPException(status_code=404, detail="Asignación no encontrada")
    # Iter 68 — toggle también cuenta como "modificación".
    if existing.get("locked", True):
        raise HTTPException(
            status_code=403,
            detail=(
                "La asignación está bloqueada. Pedile al gerente, al admin del "
                "tenant o al super_admin que la habilite para edición (unlock)."
            ),
        )
    return await _toggle(db, "asignaciones", item_id, user)


# ---------------- FECHA OPERATIVA helper ----------------
@crud_router.get("/fecha-operativa")
async def fecha_operativa(
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    """Return the current operational date for the tenant based on hora_inicio_turno.
    Rule: if current time < hora_inicio_turno → fecha_operativa = yesterday, else today.
    """
    db = request.app.state.db
    emp = await db.empresas.find_one({"id": user.empresa_id, "deleted_at": None}, {"_id": 0})
    if not emp:
        raise HTTPException(status_code=404, detail="Empresa no encontrada")
    hora_inicio = emp.get("hora_inicio_turno", "06:00")
    tz = tenant_tz(emp.get("timezone"))
    now_utc = datetime.now(timezone.utc)
    op = compute_fecha_operativa(now_utc, tz, hora_inicio)
    return {
        "fecha_operativa": op,
        "hora_inicio_turno": hora_inicio,
        "timezone": str(tz),
        "now_utc": now_utc.isoformat(),
        "now_tenant": now_utc.astimezone(tz).isoformat(),
    }


# ---------------- Available timezones (for Empresa form select) ----------------
@crud_router.get("/timezones")
async def list_timezones(user: CurrentUser = Depends(get_current_user)) -> Dict[str, Any]:
    """Curated list of IANA timezones for Empresa selector."""
    return {"items": COMMON_TIMEZONES}
