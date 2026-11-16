"""Sentinel X — Empresas (tenants) CRUD — super_admin ONLY (Fase 6+).
Empresas are the multi-tenant boundary itself, so they require special handling:
- No empresa_id (they ARE the empresa)
- Uniqueness on `dominio_empresa`
- Only super_admin can manage them
"""
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, Depends, HTTPException, Request

from auth import CurrentUser, get_current_user, require_roles
from audit import audit
from models import Empresa
from tenant_limits import (
    _get_empresa_meta, count_active_users, count_active_gps_sessions,
)


empresas_router = APIRouter(prefix="/api/v1")


@empresas_router.get("/tenant/limits")
async def get_tenant_limits(
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    """Devuelve el consumo actual de cuotas del tenant del usuario logueado.
    Usado por el header del panel admin para mostrar los contadores
    'X de Y usuarios' y 'X de Y GPS en vivo' en tiempo real.

    Cualquier usuario autenticado puede consultarlo (la info es de su propio
    tenant). `super_admin` sin empresa_id recibe ceros.
    """
    if not user.empresa_id:
        return {
            "tenant_nombre": "",
            "users": {"current": 0, "limit": 0, "percent": 0},
            "gps_live": {"current": 0, "limit": 0, "percent": 0},
        }
    db = request.app.state.db
    meta = await _get_empresa_meta(db, user.empresa_id)
    users_cur = await count_active_users(db, user.empresa_id)
    gps_cur = await count_active_gps_sessions(db, user.empresa_id)

    def _pct(cur: int, lim: int) -> int:
        if lim <= 0:
            return 0  # ilimitado
        return min(100, int(round(cur * 100 / lim)))

    return {
        "tenant_nombre": meta["nombre"],
        "users": {
            "current": users_cur,
            "limit": meta["max_usuarios"],
            "percent": _pct(users_cur, meta["max_usuarios"]),
            "unlimited": meta["max_usuarios"] <= 0,
        },
        "gps_live": {
            "current": gps_cur,
            "limit": meta["max_gps_vivo"],
            "percent": _pct(gps_cur, meta["max_gps_vivo"]),
            "unlimited": meta["max_gps_vivo"] <= 0,
        },
    }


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
    # Enrich with counts + first admin (so the EDIT form can pre-fill name/email).
    for it in items:
        eid = it["id"]
        it["usuarios_count"] = await db.usuarios.count_documents({"empresa_id": eid, "deleted_at": None})
        admin = await db.usuarios.find_one(
            {"empresa_id": eid, "role": "admin_empresa", "deleted_at": None},
            {"_id": 0, "id": 1, "nombre": 1, "email": 1},
            sort=[("created_at", 1)],
        )
        if admin:
            it["admin_id"] = admin.get("id")
            it["admin_nombre"] = admin.get("nombre", "")
            it["admin_email"] = admin.get("email", "")
    # Iter 56.1 — hidratar logo_url desde logo_key (presigned)
    try:
        import storage_service as _st
        await _st.hydrate_docs_urls(items, [("logo_key", "logo_url")])
    except Exception:
        pass
    return items


async def _first_admin(db, empresa_id: str) -> Optional[dict]:
    """Return the first (oldest) admin_empresa user of the tenant, or None.
    Used by GET /empresas/{id} to populate admin fields on edit, and by the
    PUT handler to know which user to update when admin_* fields change."""
    return await db.usuarios.find_one(
        {"empresa_id": empresa_id, "role": "admin_empresa", "deleted_at": None},
        {"_id": 0},
        sort=[("created_at", 1)],
    )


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
    # Hydrate admin info so the edit form can pre-fill name and email.
    # Password is intentionally NOT echoed (would be a hash anyway); admins
    # leave the field blank if they don't want to change it.
    admin = await _first_admin(db, empresa_id)
    if admin:
        doc["admin_nombre"] = admin.get("nombre", "")
        doc["admin_email"] = admin.get("email", "")
        doc["admin_id"] = admin.get("id")
    # Iter 56.1 — hidratar logo_url
    try:
        import storage_service as _st
        await _st.hydrate_doc_urls(doc, [("logo_key", "logo_url")])
    except Exception:
        pass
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

    # Cast de cuotas a int (vienen como string del form HTML). 0 = ilimitado.
    for k in ("max_usuarios", "max_gps_vivo"):
        if k in payload and payload[k] not in (None, ""):
            try:
                payload[k] = int(str(payload[k]).strip())
            except Exception:
                raise HTTPException(status_code=400, detail=f"`{k}` debe ser un número entero")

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

    # Iter 54.2 — Si vino logo como data URI, súbelo a Tigris ANTES del insert
    # para que la DB nunca almacene base64. `logo_key` queda en obj; `logo_url`
    # se hidrata por `_strip`/GET endpoints.
    try:
        import storage_service as _st
        if _st._looks_like_base64_image(obj.get("logo_url")):
            await _st.promote_base64_to_key(
                obj,
                base64_field="logo_url",
                key_field="logo_key",
                key_builder=lambda: _st.key_for_empresa_logo(obj["id"]),
                metadata={"uploaded_by": user.user_id, "empresa_id": obj["id"]},
            )
    except Exception:
        pass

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
    payload.pop("admin_created", None)
    payload.pop("admin_id", None)

    # Extract admin provisioning/update fields (handled separately from the
    # empresa document). Empty strings are treated as "no change".
    admin_nombre_new = (payload.pop("admin_nombre", "") or "").strip()
    admin_email_new = (payload.pop("admin_email", "") or "").strip().lower()
    admin_password_new = payload.pop("admin_password", "") or ""

    # Cast de cuotas a int (vienen como string del form HTML). 0 = ilimitado.
    for k in ("max_usuarios", "max_gps_vivo"):
        if k in payload and payload[k] not in (None, ""):
            try:
                payload[k] = int(str(payload[k]).strip())
            except Exception:
                raise HTTPException(status_code=400, detail=f"`{k}` debe ser un número entero")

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

    # Iter 54.2 — Si el admin envía un logo nuevo como data URI (el
    # ImagePickerField del CrudPanel aún emite base64), lo subimos a Tigris y
    # lo reemplazamos por `logo_key`. Esto mantiene la base limpia de base64.
    # Si viene una URL http (p. ej. el mismo presigned que el GET devolvió y
    # el frontend reenvía sin tocar), la descartamos para no sobrescribir el
    # campo con una firma que expira en 1h.
    try:
        import storage_service as _st
        if isinstance(payload.get("logo_url"), str) and payload["logo_url"].startswith(("http://", "https://")):
            payload.pop("logo_url", None)
        if _st._looks_like_base64_image(payload.get("logo_url")):
            await _st.promote_base64_to_key(
                payload,
                base64_field="logo_url",
                key_field="logo_key",
                key_builder=lambda: _st.key_for_empresa_logo(empresa_id),
                metadata={"uploaded_by": user.user_id, "empresa_id": empresa_id},
            )
            # El payload ahora tiene logo_key y logo_url=None. Dejamos logo_url=None
            # porque hidratamos la URL firmada en el GET.
    except Exception:
        pass

    result = await db.empresas.update_one({"id": empresa_id, "deleted_at": None}, {"$set": payload})
    if result.matched_count == 0:
        raise HTTPException(status_code=404, detail="Empresa no encontrada")
    after = await db.empresas.find_one({"id": empresa_id}, {"_id": 0})
    await audit(db, user, action="update", resource="empresas", resource_id=empresa_id,
                before={k: (before or {}).get(k) for k in payload.keys()},
                after={k: (after or {}).get(k) for k in payload.keys()})

    # ---- Handle admin (gerente) update on the same PUT call ----
    # Find the existing admin_empresa user. If none exists yet (e.g. legacy
    # empresa created before this feature), we can provision one now if all
    # three admin_* fields are provided.
    admin = await _first_admin(db, empresa_id)
    user_updates: Dict[str, Any] = {}

    if admin_nombre_new and (not admin or admin.get("nombre") != admin_nombre_new):
        user_updates["nombre"] = admin_nombre_new

    if admin_email_new and (not admin or (admin.get("email") or "").lower() != admin_email_new):
        # email uniqueness across all users (auth identifier)
        dup_mail = await db.usuarios.find_one(
            {"email": admin_email_new, "deleted_at": None,
             "id": {"$ne": (admin or {}).get("id", "")}},
            {"_id": 0, "id": 1},
        )
        if dup_mail:
            raise HTTPException(status_code=409, detail="El email del administrador ya está en uso")
        user_updates["email"] = admin_email_new

    if admin_password_new:
        from password_routes import validate_password_policy  # late import
        from auth import hash_secret  # late import
        validate_password_policy(admin_password_new)
        user_updates["password_hash"] = hash_secret(admin_password_new)
        # New password set by super_admin => force change on first login.
        user_updates["must_change_password"] = True

    if user_updates:
        if admin:
            user_updates["updated_at"] = datetime.now(timezone.utc).isoformat()
            await db.usuarios.update_one({"id": admin["id"]}, {"$set": user_updates})
            await audit(db, user, action="update", resource="usuarios", resource_id=admin["id"],
                        after={k: v for k, v in user_updates.items() if k != "password_hash"})
            after["admin_updated"] = {"id": admin["id"], **{k: v for k, v in user_updates.items() if k not in ("password_hash",)}}
        else:
            # No admin exists yet → provision one. Require all three fields
            # in that case (can't create a user without name+email+password).
            if not (admin_nombre_new and admin_email_new and admin_password_new):
                raise HTTPException(
                    status_code=400,
                    detail="Para crear el administrador, ingrese nombre, email y contraseña",
                )
            from auth import hash_secret  # late import
            from models import Usuario  # late import
            from password_routes import validate_password_policy  # late import
            validate_password_policy(admin_password_new)
            new_admin = Usuario(
                empresa_id=empresa_id,
                nombre=admin_nombre_new,
                role="admin_empresa",
                email=admin_email_new,
                password_hash=hash_secret(admin_password_new),
                must_change_password=True,
            ).model_dump()
            await db.usuarios.insert_one(new_admin)
            await audit(db, user, action="create", resource="usuarios", resource_id=new_admin["id"],
                        after={"nombre": admin_nombre_new, "email": admin_email_new,
                               "role": "admin_empresa", "empresa_id": empresa_id,
                               "must_change_password": True})
            after["admin_created"] = {
                "id": new_admin["id"], "nombre": admin_nombre_new, "email": admin_email_new,
                "must_change_password": True,
            }

    # Hydrate response so the form can refresh and reflect the new admin info.
    if admin and not user_updates:
        after["admin_nombre"] = admin.get("nombre", "")
        after["admin_email"] = admin.get("email", "")
        after["admin_id"] = admin.get("id")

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
