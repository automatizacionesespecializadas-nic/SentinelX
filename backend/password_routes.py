"""Password change & reset endpoints for non-guard users.

Routes (mounted under /api/v1):
  - POST /auth/change-password            (public; user enters current+new)
  - POST /auth/change-password-auth       (authenticated; from inside the app)
  - POST /auth/reset-password/{user_id}   (admin only; resets to domain name)

Guards (role=agente_seguridad) never have a `password_hash`; they use PIN.
The admin uses POST /empleados/{id}/regenerar-pin for them instead.
"""
import re
from datetime import datetime, timezone

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, EmailStr

from auth import (
    CurrentUser,
    get_current_user,
    hash_secret,
    require_roles,
    verify_secret,
)
from permisos_routes import enforce_perm

password_router = APIRouter(prefix="/api/v1/auth", tags=["auth-password"])

ADMIN_ROLES = ("super_admin", "admin_empresa")


def validate_password_policy(pwd: str) -> None:
    """Enforce: ≥8 chars, ≥1 uppercase, ≥1 digit.

    This validator is ONLY applied to user-chosen passwords (change flow).
    The admin reset uses the domain name verbatim — that one bypasses this
    check by design because the user is forced to change it immediately.
    """
    if not isinstance(pwd, str) or len(pwd) < 8:
        raise HTTPException(
            status_code=400,
            detail="La contraseña debe tener al menos 8 caracteres",
        )
    if not re.search(r"[A-Z]", pwd):
        raise HTTPException(
            status_code=400,
            detail="La contraseña debe contener al menos una letra mayúscula",
        )
    if not re.search(r"[0-9]", pwd):
        raise HTTPException(
            status_code=400,
            detail="La contraseña debe contener al menos un número",
        )


# ============================== Schemas ==============================
class ChangePasswordRequest(BaseModel):
    tenant_code: str
    email: EmailStr
    current_password: str
    new_password: str


class ChangePasswordAuthRequest(BaseModel):
    current_password: str
    new_password: str


# ============================== Endpoints ==============================
@password_router.post("/change-password")
async def change_password_public(payload: ChangePasswordRequest, request: Request):
    """Change password from the login screen, without a session.
    Verifies tenant + email + current password before applying the new one.
    """
    db = request.app.state.db
    emp = await db.empresas.find_one(
        {"dominio_empresa": payload.tenant_code.lower().strip(), "deleted_at": None},
        {"_id": 0},
    )
    if not emp:
        raise HTTPException(status_code=400, detail="Credenciales inválidas")

    user = await db.usuarios.find_one(
        {
            "empresa_id": emp["id"],
            "email": payload.email.lower(),
            "deleted_at": None,
        },
        {"_id": 0},
    )
    if not user or not user.get("password_hash"):
        raise HTTPException(status_code=400, detail="Credenciales inválidas")

    if not verify_secret(payload.current_password, user["password_hash"]):
        raise HTTPException(status_code=400, detail="Contraseña actual incorrecta")
    if payload.current_password == payload.new_password:
        raise HTTPException(
            status_code=400,
            detail="La nueva contraseña debe ser distinta a la actual",
        )
    validate_password_policy(payload.new_password)

    await db.usuarios.update_one(
        {"id": user["id"]},
        {
            "$set": {
                "password_hash": hash_secret(payload.new_password),
                "must_change_password": False,
                "updated_at": datetime.now(timezone.utc),
            }
        },
    )
    return {"ok": True}


@password_router.post("/change-password-auth")
async def change_password_authenticated(
    payload: ChangePasswordAuthRequest,
    request: Request,
    current: CurrentUser = Depends(get_current_user),
):
    """Change password while logged in. Used by the force-change-password
    modal after an admin reset, and by the regular "Cambiar contraseña"
    flow from inside the app.
    """
    db = request.app.state.db
    user = await db.usuarios.find_one(
        {"id": current.user_id, "deleted_at": None}, {"_id": 0}
    )
    if not user or not user.get("password_hash"):
        raise HTTPException(status_code=400, detail="Usuario sin contraseña configurada")
    if not verify_secret(payload.current_password, user["password_hash"]):
        raise HTTPException(status_code=400, detail="Contraseña actual incorrecta")
    if payload.current_password == payload.new_password:
        raise HTTPException(
            status_code=400,
            detail="La nueva contraseña debe ser distinta a la actual",
        )
    validate_password_policy(payload.new_password)

    await db.usuarios.update_one(
        {"id": user["id"]},
        {
            "$set": {
                "password_hash": hash_secret(payload.new_password),
                "must_change_password": False,
                "updated_at": datetime.now(timezone.utc),
            }
        },
    )
    return {"ok": True}


@password_router.post("/reset-password/{user_id}")
async def reset_password_to_domain(
    user_id: str,
    request: Request,
    current: CurrentUser = Depends(get_current_user),
):
    await enforce_perm(request.app.state.db, current, "empleados", "edit")
    """Admin resets a user's password to the tenant's domain name in
    lowercase (e.g. tenant `ultraseguridad` → password `ultraseguridad`).
    Sets must_change_password=True so the user is forced to change it on
    the next login.
    """
    db = request.app.state.db
    q = {"id": user_id, "deleted_at": None}
    if current.role != "super_admin":
        q["empresa_id"] = current.empresa_id

    user = await db.usuarios.find_one(q, {"_id": 0})
    if not user:
        raise HTTPException(status_code=404, detail="Usuario no encontrado")
    if user.get("role") == "agente_seguridad":
        raise HTTPException(
            status_code=400,
            detail="Los guardas usan PIN. Utilice 'Regenerar PIN' en su lugar.",
        )

    emp = await db.empresas.find_one(
        {"id": user["empresa_id"], "deleted_at": None}, {"_id": 0}
    )
    if not emp:
        raise HTTPException(status_code=404, detail="Empresa no encontrada")
    new_pwd = (emp.get("dominio_empresa") or "").lower().strip()
    if not new_pwd:
        raise HTTPException(status_code=400, detail="Dominio de empresa inválido")

    await db.usuarios.update_one(
        {"id": user_id},
        {
            "$set": {
                "password_hash": hash_secret(new_pwd),
                "must_change_password": True,
                "updated_at": datetime.now(timezone.utc),
            }
        },
    )
    return {
        "ok": True,
        "new_password": new_pwd,
        "must_change_password": True,
    }
