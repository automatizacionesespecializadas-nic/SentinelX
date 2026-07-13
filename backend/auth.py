"""Auth utilities: bcrypt, JWT, dependencies, RBAC, rate limiting for PIN."""
import os
import time
from datetime import datetime, timedelta, timezone
from typing import Optional, Dict

import bcrypt
import jwt
from fastapi import Depends, HTTPException, Request, status
from fastapi.security import OAuth2PasswordBearer


JWT_SECRET = os.environ["JWT_SECRET_KEY"]
JWT_ALG = os.environ.get("JWT_ALGORITHM", "HS256")
# Iter 41 (13-Jul-2026) — extended 720 → 2880 min (12h → 48h).
# Root cause de "corte a las 12h" en logs GPS de guardias: JWT expiraba
# durante turnos largos y todos los pings subsiguientes eran rechazados con
# HTTP 401. Turnos de contingencia (24h) o cobertura de doble turno (24h+)
# quedaban sin tracking desde el minuto 720. Con 2880 min (48h) cubrimos
# turnos extremos con margen de seguridad. Se acompaña de:
#   - Frontend: detección explícita de 401 en el GPS pipeline (evento
#     AUTH_EXPIRED + banner UI para re-login manual).
TOKEN_EXP_MIN = int(os.environ.get("ACCESS_TOKEN_EXPIRE_MINUTES", "2880"))

oauth2_scheme = OAuth2PasswordBearer(tokenUrl="/api/v1/auth/admin-login", auto_error=False)


# ---------------- Hashing ----------------
def hash_secret(plain: str) -> str:
    return bcrypt.hashpw(plain.encode("utf-8"), bcrypt.gensalt()).decode("utf-8")


def verify_secret(plain: str, hashed: str) -> bool:
    try:
        return bcrypt.checkpw(plain.encode("utf-8"), hashed.encode("utf-8"))
    except Exception:
        return False


# ---------------- JWT ----------------
def create_access_token(user_id: str, empresa_id: str, role: str) -> str:
    payload = {
        "sub": user_id,
        "empresa_id": empresa_id,
        "role": role,
        "exp": datetime.now(timezone.utc) + timedelta(minutes=TOKEN_EXP_MIN),
        "iat": datetime.now(timezone.utc),
    }
    return jwt.encode(payload, JWT_SECRET, algorithm=JWT_ALG)


def decode_token(token: str) -> dict:
    try:
        return jwt.decode(token, JWT_SECRET, algorithms=[JWT_ALG])
    except jwt.PyJWTError as e:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail=f"Token inválido: {str(e)}",
        )


# ---------------- Rate limit (in-memory, per codigo_empleado) ----------------
_pin_attempts: Dict[str, dict] = {}
MAX_PIN_ATTEMPTS = 5
PIN_WINDOW_SEC = 300


def pin_rate_check(codigo: str) -> bool:
    now = time.time()
    rec = _pin_attempts.get(codigo)
    if not rec:
        _pin_attempts[codigo] = {"count": 1, "first": now}
        return True
    if now - rec["first"] > PIN_WINDOW_SEC:
        _pin_attempts[codigo] = {"count": 1, "first": now}
        return True
    if rec["count"] >= MAX_PIN_ATTEMPTS:
        return False
    rec["count"] += 1
    return True


def pin_rate_reset(codigo: str) -> None:
    _pin_attempts.pop(codigo, None)


# ---------------- Current user dependency ----------------
class CurrentUser:
    def __init__(self, user_id: str, empresa_id: str, role: str,
                 cliente_id: Optional[str] = None):
        self.user_id = user_id
        self.empresa_id = empresa_id
        self.role = role
        # For role="cliente": the cliente_id this user is scoped to. ALL
        # tenant-aware queries automatically add `cliente_id == this` when
        # this attribute is set (enforced via _tenant_query/_scope).
        self.cliente_id = cliente_id


async def get_current_user(
    request: Request,
    token: Optional[str] = Depends(oauth2_scheme),
) -> CurrentUser:
    # Fallback: browser-initiated downloads (e.g. opening a PDF/XLSX URL in
    # a new tab via Linking.openURL) cannot set the `Authorization` header,
    # so we also accept the JWT as a `?token=` (or `?access_token=`) query
    # parameter. This is safe because the token is short-lived JWT and the
    # URL is generated client-side from the already-authenticated session.
    if not token:
        token = request.query_params.get("token") or request.query_params.get("access_token")
    if not token:
        raise HTTPException(status_code=401, detail="No autenticado")
    payload = decode_token(token)
    user_id = payload.get("sub")
    empresa_id = payload.get("empresa_id")
    role = payload.get("role")
    if not user_id or not empresa_id or not role:
        raise HTTPException(status_code=401, detail="Token incompleto")

    # Verify user still exists and is active. Also pull cliente_id so
    # cliente-scoped users get auto-filtered on every downstream query.
    db = request.app.state.db
    # NOTE: must check `is None` (not `not user`) because the projection
    # `{"_id": 0, "cliente_id": 1}` returns an empty dict `{}` for users
    # without a `cliente_id` field (i.e. every non-cliente role), and
    # empty dicts are falsy in Python — which would incorrectly trigger
    # "Usuario inactivo" for ALL authenticated requests.
    user = await db.usuarios.find_one(
        {"id": user_id, "is_active": True, "deleted_at": None},
        {"_id": 0, "cliente_id": 1},
    )
    if user is None:
        raise HTTPException(status_code=401, detail="Usuario inactivo")
    return CurrentUser(
        user_id=user_id, empresa_id=empresa_id, role=role,
        cliente_id=user.get("cliente_id"),
    )


def require_roles(*allowed_roles: str):
    async def checker(user: CurrentUser = Depends(get_current_user)) -> CurrentUser:
        if user.role not in allowed_roles:
            raise HTTPException(status_code=403, detail="Permisos insuficientes")
        return user

    return checker


def tenant_filter(user: CurrentUser, base: Optional[dict] = None) -> dict:
    """Returns query filter enforcing tenant isolation, except for super_admin."""
    q = dict(base or {})
    if user.role != "super_admin":
        q["empresa_id"] = user.empresa_id
    q.setdefault("deleted_at", None)
    return q
