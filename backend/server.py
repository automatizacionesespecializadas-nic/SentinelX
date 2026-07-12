"""Sentinel X — Multi-tenant SaaS API.
All routes versioned at /api/v1.
"""
from fastapi import FastAPI, APIRouter, HTTPException, Depends, Request
from fastapi.middleware.cors import CORSMiddleware
from motor.motor_asyncio import AsyncIOMotorClient
from dotenv import load_dotenv
from pathlib import Path
import os
import logging
from datetime import datetime, timezone

ROOT = Path(__file__).parent
load_dotenv(ROOT / ".env")

from models import (  # noqa: E402
    AdminLoginRequest,
    FieldLoginRequest,
    FieldPrecheckRequest,
    FieldPrecheckResponse,
    TokenResponse,
    EmpresaPublic,
    UsuarioPublic,
)
from auth import (  # noqa: E402
    verify_secret,
    create_access_token,
    pin_rate_check,
    pin_rate_reset,
    get_current_user,
    CurrentUser,
)
from seed import ensure_seed  # noqa: E402
from audit import audit, audit_anonymous  # noqa: E402
from permisos_routes import get_user_permissions  # noqa: E402


# ---------------- App setup ----------------
app = FastAPI(title="Sentinel X API", version="1.0.0")

MONGO_URL = os.environ["MONGO_URL"]
DB_NAME = os.environ["DB_NAME"]

api = APIRouter(prefix="/api/v1")


@app.on_event("startup")
async def startup_event():
    app.state.mongo = AsyncIOMotorClient(MONGO_URL)
    app.state.db = app.state.mongo[DB_NAME]
    await ensure_seed(app.state.db)
    await _ensure_indexes(app.state.db)
    # SIX SIGMA Iter 33 — seed idempotente de roles del sistema.
    # Garantiza que los 9 roles-sistema existan en cada tenant (nuevo o
    # legacy) al arrancar. Nunca sobreescribe ediciones del usuario.
    try:
        from roles_routes import seed_system_roles as _seed_roles
        metrics = await _seed_roles(app.state.db)
        print(f"[seed_system_roles] seeded={metrics['seeded']} empresas={metrics['empresas']}")
    except Exception as e:
        print(f"[seed_system_roles] failed: {e}")
    logging.info("Sentinel X API started. Seed completed.")


async def _ensure_indexes(db) -> None:
    """Idempotent index creation. Safe to run on every startup — MongoDB
    will skip if the index already exists. Add new indexes here as the
    app grows; do NOT create them ad-hoc in route handlers."""
    try:
        # historial_gps: long-term, audit-ready GPS track for the
        # provider/legal trail. Compound index makes "track of user X
        # between dates A and B" an O(log n) range scan, and the
        # 2dsphere index lets us run geospatial queries (within a polygon,
        # near a point, etc.) without scanning the whole collection.
        await db.historial_gps.create_index(
            [("usuario_id", 1), ("fecha_hora", -1)],
            name="ix_user_fecha",
        )
        await db.historial_gps.create_index(
            [("ubicacion", "2dsphere")],
            name="ix_ubicacion_2dsphere",
        )
        # Bitácora: acelera el enriquecimiento de /gps/active (últ. selfie
        # de "Inicia turno" por oficial en ventana 24h). Compuesto por
        # (oficial_id, created_at desc) para hacer $first eficiente.
        await db.bitacora.create_index(
            [("oficial_id", 1), ("created_at", -1)],
            name="ix_bitacora_oficial_fecha",
        )
        # Diagnostic logs: TTL 30d + query indexes
        from diagnostics_routes import ensure_diagnostics_indexes
        await ensure_diagnostics_indexes(db)
    except Exception as ex:
        # Never block startup over an index issue — just log it.
        logging.warning("ensure_indexes: %s", ex)


@app.on_event("shutdown")
async def shutdown_event():
    app.state.mongo.close()


# ---------------- Lightweight health probes ----------------
# These are deliberately registered on the APP (not under /api/v1) so that
# Kubernetes liveness/readiness probes succeed immediately without depending
# on DB connectivity. Hitting `/api/health` or `/health` returns 200 even
# before MongoDB is reachable, preventing restart loops in production.
@app.get("/health")
@app.get("/api/health")
async def health_probe():
    return {"status": "ok", "service": "sentinel-x"}


# ---------------- Helpers ----------------
def _empresa_public(emp: dict) -> EmpresaPublic:
    return EmpresaPublic(
        id=emp["id"],
        nombre=emp["nombre"],
        dominio_empresa=emp["dominio_empresa"],
        logo_url=emp.get("logo_url"),
        color_primario=emp.get("color_primario"),
        qr_payload=f"sentinelx://tenant/{emp['dominio_empresa']}",
        timezone=emp.get("timezone"),
    )


def _user_public(u: dict) -> UsuarioPublic:
    return UsuarioPublic(
        id=u["id"],
        empresa_id=u["empresa_id"],
        nombre=u["nombre"],
        role=u["role"],
        email=u.get("email"),
        codigo_empleado=u.get("codigo_empleado"),
        foto_url=u.get("foto_url"),
        must_change_password=bool(u.get("must_change_password", False)),
    )


# ---------------- Health ----------------
@api.get("/health")
async def health():
    return {"status": "ok", "service": "sentinel-x"}


# ---------------- Tenant resolution (public) ----------------
@api.get("/tenants/resolve/{dominio}", response_model=EmpresaPublic)
async def resolve_tenant(dominio: str, request: Request):
    """Resolve tenant by domain. Used by QR scan or manual entry. Public endpoint."""
    db = request.app.state.db
    emp = await db.empresas.find_one(
        {"dominio_empresa": dominio.lower().strip(), "estado": "activo", "deleted_at": None},
        {"_id": 0},
    )
    if not emp:
        raise HTTPException(status_code=404, detail="Empresa no encontrada")
    return _empresa_public(emp)


# ---------------- Admin / Supervisor login ----------------
@api.post("/auth/admin-login", response_model=TokenResponse)
async def admin_login(payload: AdminLoginRequest, request: Request):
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

    if not verify_secret(payload.password, user["password_hash"]):
        raise HTTPException(status_code=400, detail="Credenciales inválidas")

    if not user.get("is_active", True):
        raise HTTPException(status_code=403, detail="Usuario inactivo")

    # PWA / Web access: only "office" roles can authenticate here.
    # Oficiales (agente_seguridad) MUST use the iOS / Android app via PIN
    # field-login. All other roles get web-first priority.
    if user["role"] == "agente_seguridad":
        raise HTTPException(
            status_code=403,
            detail="Los oficiales solo pueden acceder desde la app móvil (iOS/Android).",
        )
    if user["role"] not in (
        "super_admin", "admin_empresa", "supervisor",
        "monitoreo", "rrhh", "jefe", "gerente", "cliente",
    ):
        raise HTTPException(status_code=403, detail="Rol no autorizado para acceso web")

    token = create_access_token(user["id"], user["empresa_id"], user["role"])
    await audit(db, type("U", (), {"user_id": user["id"], "empresa_id": user["empresa_id"], "role": user["role"]})(),
                action="login", resource="auth",
                user_nombre=user.get("nombre"),
                ip=request.client.host if request.client else None,
                extra={"channel": "admin"})
    return TokenResponse(
        access_token=token,
        user=_user_public(user),
        empresa=_empresa_public(emp),
        permisos=await get_user_permissions(db, user["empresa_id"], user["role"]),
    )


# ---------------- Officer code precheck (validate código exists in tenant) ----------------
@api.post("/auth/field-precheck", response_model=FieldPrecheckResponse)
async def field_precheck(payload: FieldPrecheckRequest, request: Request):
    """Validate that `codigo_empleado` exists, is active, and belongs to an
    `agente_seguridad` inside the given tenant — BEFORE the PIN step. Lets
    the mobile UI reject typos / wrong-tenant codes immediately instead of
    forcing the user through the PIN entry just to see a generic error.

    Rate-limited by (tenant, code) to prevent enumeration. Returns the
    guard's display name on success so the UI can show "Hola, X" before
    the PIN keypad.
    """
    db = request.app.state.db
    emp = await db.empresas.find_one(
        {"dominio_empresa": payload.tenant_code.lower().strip(), "deleted_at": None},
        {"_id": 0, "id": 1},
    )
    if not emp:
        raise HTTPException(status_code=404, detail="Tenant no encontrado")

    codigo_input = (payload.codigo_empleado or "").strip()
    if not codigo_input:
        raise HTTPException(status_code=400, detail="Ingrese su código de empleado")

    rate_key = f"precheck::{emp['id']}::{codigo_input}"
    if not pin_rate_check(rate_key):
        raise HTTPException(status_code=429, detail="Demasiados intentos. Intente en 5 minutos.")

    user = await db.usuarios.find_one(
        {
            "empresa_id": emp["id"],
            "codigo_empleado": codigo_input,
            "deleted_at": None,
        },
        {"_id": 0, "nombre": 1, "is_active": 1, "role": 1, "pin_hash": 1},
    )
    if not user:
        raise HTTPException(status_code=404, detail="Código de empleado no encontrado en este tenant")
    if not user.get("is_active", True):
        raise HTTPException(status_code=403, detail="Usuario inactivo")
    if user.get("role") != "agente_seguridad":
        raise HTTPException(status_code=403, detail="Use el acceso web institucional")
    if not user.get("pin_hash"):
        raise HTTPException(status_code=403, detail="PIN no configurado. Contacte al administrador.")

    return FieldPrecheckResponse(nombre=user.get("nombre") or codigo_input)


# ---------------- Officer login (codigo + PIN) ----------------
@api.post("/auth/field-login", response_model=TokenResponse)
async def field_login(payload: FieldLoginRequest, request: Request):
    db = request.app.state.db
    emp = await db.empresas.find_one(
        {"dominio_empresa": payload.tenant_code.lower().strip(), "deleted_at": None},
        {"_id": 0},
    )
    if not emp:
        raise HTTPException(status_code=400, detail="Credenciales inválidas")

    rate_key = f"{emp['id']}::{payload.codigo_empleado}"
    if not pin_rate_check(rate_key):
        raise HTTPException(
            status_code=429, detail="Demasiados intentos. Intente en 5 minutos."
        )

    # Match codigo_empleado after trimming to be symmetric with how it's
    # stored (CRUD endpoints trim on save). Prevents login failures caused
    # by accidental leading/trailing whitespace in the input field.
    codigo_input = (payload.codigo_empleado or "").strip()
    user = await db.usuarios.find_one(
        {
            "empresa_id": emp["id"],
            "codigo_empleado": codigo_input,
            "deleted_at": None,
        },
        {"_id": 0},
    )
    if not user or not user.get("pin_hash"):
        raise HTTPException(status_code=400, detail="Credenciales inválidas")

    if not verify_secret(payload.pin, user["pin_hash"]):
        raise HTTPException(status_code=400, detail="Credenciales inválidas")

    if not user.get("is_active", True):
        raise HTTPException(status_code=403, detail="Usuario inactivo")

    if user["role"] != "agente_seguridad":
        raise HTTPException(status_code=403, detail="Use el acceso web institucional")

    pin_rate_reset(rate_key)
    token = create_access_token(user["id"], user["empresa_id"], user["role"])
    # Persist device fingerprint (super_admin will see it on the LiveGPS panel).
    # Non-blocking: never fails the login if the write bumps into an issue.
    if payload.device is not None:
        try:
            dev = payload.device.model_dump(exclude_none=True)
            if dev:
                dev["captured_at"] = datetime.now(timezone.utc)
                await db.usuarios.update_one(
                    {"id": user["id"]},
                    {"$set": {"last_device": dev}},
                )
        except Exception:
            pass
    await audit(db, type("U", (), {"user_id": user["id"], "empresa_id": user["empresa_id"], "role": user["role"]})(),
                action="login", resource="auth",
                user_nombre=user.get("nombre"),
                ip=request.client.host if request.client else None,
                extra={"channel": "field"})
    # Auto-attendance: write "Inicia turno …" once per asignación.
    # Attaches the login selfie (if provided) as evidencia_base64 so
    # admins can verify identity in the Bitácora thumbnail.
    try:
        from attendance import mark_shift_start
        await mark_shift_start(db, user, foto_login_base64=payload.foto_login_base64)
    except Exception:
        pass  # never block login on auxiliary failures
    return TokenResponse(
        access_token=token,
        user=_user_public(user),
        empresa=_empresa_public(emp),
        permisos=await get_user_permissions(db, user["empresa_id"], user["role"]),
    )


# ---------------- Officer logout (writes "Finaliza turno") ----------------
@api.post("/auth/field-logout")
async def field_logout(request: Request, current: CurrentUser = Depends(get_current_user)):
    """Called by the mobile app when the guard taps Cerrar sesión so the
    attendance line "Finaliza turno …" is recorded once per asignación."""
    db = request.app.state.db
    if current.role != "agente_seguridad":
        return {"ok": True}  # no-op for non-guards
    user = await db.usuarios.find_one({"id": current.user_id, "deleted_at": None}, {"_id": 0})
    if not user:
        return {"ok": True}
    try:
        from attendance import mark_shift_end
        await mark_shift_end(db, user)
    except Exception:
        pass
    return {"ok": True}


# ---------------- Who am I ----------------
@api.get("/auth/me", response_model=TokenResponse)
async def me(request: Request, current: CurrentUser = Depends(get_current_user)):
    db = request.app.state.db
    user = await db.usuarios.find_one({"id": current.user_id, "deleted_at": None}, {"_id": 0})
    emp = await db.empresas.find_one(
        {"id": current.empresa_id, "deleted_at": None}, {"_id": 0}
    )
    if not user or not emp:
        raise HTTPException(status_code=404, detail="Datos no encontrados")
    return TokenResponse(
        access_token="",  # not re-issued
        user=_user_public(user),
        empresa=_empresa_public(emp),
        permisos=await get_user_permissions(db, user["empresa_id"], user["role"]),
    )


# ---------------- Mount ----------------
app.include_router(api)

from crud_routes import crud_router  # noqa: E402
app.include_router(crud_router)

from guard_routes import guard_router  # noqa: E402
app.include_router(guard_router)

from assets_routes import assets_router  # noqa: E402
app.include_router(assets_router)

from realtime_routes import rt_router  # noqa: E402
app.include_router(rt_router)

from stats_routes import stats_router  # noqa: E402
app.include_router(stats_router)

from audit import audit_router  # noqa: E402
app.include_router(audit_router)

from executive_routes import exec_router  # noqa: E402
app.include_router(exec_router)

from exports import exports_router  # noqa: E402
app.include_router(exports_router)

from horas_routes import horas_router  # noqa: E402
app.include_router(horas_router)

from empresas_routes import empresas_router  # noqa: E402
app.include_router(empresas_router)

from rondines_routes import rondines_router  # noqa: E402
app.include_router(rondines_router)

from bajas_routes import bajas_router  # noqa: E402
app.include_router(bajas_router)

from password_routes import password_router  # noqa: E402
app.include_router(password_router)

from permisos_routes import router as permisos_router  # noqa: E402
app.include_router(permisos_router, prefix="/api/v1")

from camaras_routes import router as camaras_router, count_camaras_danadas  # noqa: E402
app.include_router(camaras_router, prefix="/api/v1")

# SIX SIGMA Iter 40 — DB Admin dashboard (super_admin only)
from db_admin_routes import db_admin_router  # noqa: E402
app.include_router(db_admin_router)

from diagnostics_routes import diagnostics_router  # noqa: E402
app.include_router(diagnostics_router)

# SIX SIGMA Iter 33 — Dynamic Role CRUD
from roles_routes import router as roles_router, seed_system_roles  # noqa: E402
app.include_router(roles_router, prefix="/api/v1")

app.add_middleware(
    CORSMiddleware,
    allow_credentials=True,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s - %(name)s - %(levelname)s - %(message)s",
)
