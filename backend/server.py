"""
Sentinel X — Multi-tenant SaaS API.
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
from pydantic import BaseModel
import jwt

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
    create_refresh_token,  # ✅ NUEVO
    pin_rate_check,
    pin_rate_reset,
    get_current_user,
    CurrentUser,
    JWT_SECRET,            # ✅ NUEVO (para validar el refresh token)
    JWT_ALG,               # ✅ NUEVO
)
from seed import ensure_seed  # noqa: E402
from audit import audit, audit_anonymous  # noqa: E402
from permisos_routes import get_user_permissions  # noqa: E402


from mongo_config import (  # noqa: E402
    get_db_name, get_primary_mongo_url, resolve_mongo_client,
)


# ---------------- App setup ----------------
app = FastAPI(title="Sentinel X API", version="1.0.0")

# Iter 56 — Migración a Railway: lee MONGO_PUBLIC_URL si está presente
# (override Railway), sino MONGO_URL (Emergent/local). DB_NAME puede ser
# overridden con RAILWAY_DB_NAME.
MONGO_URL = get_primary_mongo_url()
DB_NAME = get_db_name()

api = APIRouter(prefix="/api/v1")


@app.on_event("startup")
async def startup_event():
    # Iter 78 (follow-up) — Signal diagnostic via loop.add_signal_handler.
    # Esto se instala DESPUÉS de que uvicorn arrancó el event loop, así
    # que no lo pisa como pasaría con signal.signal(). Nos permite ver
    # en los logs exactamente qué señal mata el proceso cuando Railway
    # dispara "Waiting for application shutdown" sin razón visible.
    try:
        import signal as _sig, asyncio as _aio, os as _os
        loop = _aio.get_running_loop()
        for _s, _name in ((_sig.SIGTERM, "SIGTERM"), (_sig.SIGINT, "SIGINT")):
            def _h(name=_name, s=_s):
                print(
                    f"[signal-diag] 📡 Recibida {name} — "
                    f"pid={_os.getpid()} ppid={_os.getppid()}. "
                    f"Esto va a disparar shutdown de uvicorn.",
                    flush=True,
                )
                # Re-disparar la señal con handler default para shutdown normal
                loop.remove_signal_handler(s)
                _os.kill(_os.getpid(), s)
            loop.add_signal_handler(_s, _h)
    except Exception as _e:
        print(f"[signal-diag] no se pudo instalar handler: {_e}")

    # Iter 56 — resolve_mongo_client intenta primary, luego fallback.
    # En Railway: primary=internal, fallback=public.
    # En Emergent: primary=public (vía MONGO_PUBLIC_URL), sin fallback.
    client, uri_used = await resolve_mongo_client()
    app.state.mongo = client
    app.state.db = app.state.mongo[DB_NAME]
    # Expose cual uri real se usó para diagnóstico
    app.state.mongo_uri_used = uri_used
    print(f"[startup] MongoDB conectado → db={DB_NAME!r}")
    await ensure_seed(app.state.db)
    await _ensure_indexes(app.state.db)

    # Iter 52 — Índice único parcial (empresa_id, codigo_empleado) sobre
    # usuarios activos. Normaliza códigos a UPPER+trim, resuelve duplicados
    # existentes (soft-delete de los más antiguos) y crea el índice.
    try:
        from startup_indexes import ensure_empleado_uniqueness
        result = await ensure_empleado_uniqueness(app.state.db)
        print(f"[idx-startup] empleado_uniqueness: {result}")
    except Exception as e:
        print(f"[idx-startup] failed: {e}")

    # SIX SIGMA Iter 33 — seed idempotente de roles del sistema.
    try:
        from roles_routes import seed_system_roles as _seed_roles
        metrics = await _seed_roles(app.state.db)
        print(f"[seed_system_roles] seeded={metrics['seeded']} empresas={metrics['empresas']}")
    except Exception as e:
        print(f"[seed_system_roles] failed: {e}")

    # Iter 50 — Scheduler diario de backups (23:59 America/Guatemala)
    try:
        # Bootstrap primero: asegura mongodump + migra secretos legacy + crea carpetas persistentes
        from backup_bootstrap import bootstrap_backup_system
        bootstrap_backup_system()
        # tenga tiempo de terminar (mongodump sobrevive gracias a
        # start_new_session=True) sin marcarlo prematuramente como aborted.
        from backup_service import cleanup_stuck_running
        try:
            reset_count = await cleanup_stuck_running(app.state.db, min_age_seconds=90)
            if reset_count:
                print(f"[backup_bootstrap] Reset {reset_count} zombie 'running' targets → 'aborted'")
        except Exception as _e:
            print(f"[backup_bootstrap] cleanup_stuck_running: {_e}")

        # Iter 54.2 — Cleanup de previews zombie. Si uvicorn se recargó a
        # mitad de un `run_preview` (archivo nuevo en /app/backend hace
        # reload automático), el doc queda en status=running sin nadie
        # avanzándolo. Marcamos como `failed` cualquier preview con
        # status running que lleve > 5 min sin updated_at.
        try:
            from datetime import datetime, timezone, timedelta
            threshold = datetime.now(timezone.utc) - timedelta(minutes=5)
            r = await app.state.db.backup_restore_previews.update_many(
                {
                    "status": "running",
                    "$or": [
                        {"updated_at": {"$lt": threshold}},
                        {"updated_at": None},
                        {"updated_at": {"$exists": False}},
                    ],
                },
                {"$set": {
                    "status": "failed",
                    "error": "Preview interrumpido por reinicio del servidor",
                    "updated_at": datetime.now(timezone.utc),
                }},
            )
            if r.modified_count:
                print(f"[backup_bootstrap] Reset {r.modified_count} zombie 'running' previews → 'failed'")
        except Exception as _e:
            print(f"[backup_bootstrap] cleanup_stuck_previews: {_e}")

        from backup_scheduler import start_scheduler as _start_backup_sched
        _start_backup_sched(app)
    except Exception as e:
        print(f"[backup_scheduler] failed to start: {e}")

    # Iter 58 — Notificaciones: índices + scheduler
    try:
        import notifications_service as _ns
        await _ns.ensure_indexes(app.state.db)
        print("[notif] indexes ensured")
    except Exception as e:
        print(f"[notif] ensure_indexes failed: {e}")
    try:
        import notifications_scheduler as _nsched
        _nsched.start(app)
    except Exception as e:
        print(f"[notif-cron] start failed: {e}")

    # Iter 54.1 — PRE-WARM del cliente Drive OAuth.
    # ROOT CAUSE: la primera call a Google Drive puede tardar 3-8 segundos
    # por la inicialización del OAuth flow (refresh de token), causando
    # que el primer backup del pod se "cuelgue" mientras el frontend
    # espera el estado. Al pre-warmear en startup, el token está en
    # cache cuando el user hace la primera acción.
    async def _prewarm_drive():
        try:
            import asyncio as _a
            from backup_service import test_drive_access
            await _a.to_thread(test_drive_access)
            print("[drive-prewarm] OAuth token cargado y Drive accesible")
        except Exception as e:
            print(f"[drive-prewarm] falló (no crítico): {e}")

    # Fire-and-forget: no bloqueamos el startup si Drive tarda
    import asyncio as _asyncio
    _asyncio.create_task(_prewarm_drive())

    # Iter 55.1 — PRE-DOWNLOAD del binario mongod si el pod NO lo tiene
    # instalado. Necesario para el flujo de Restore Preview (mongod
    # embebido). Sin esto, el user recibe error "mongod no está instalado
    # en /usr/bin/mongod" al intentar hacer preview. La descarga es ~85MB
    # y se cachea en /tmp/mongod-cache/mongod (persiste mientras el pod
    # esté vivo).
    async def _prewarm_mongod():
        try:
            from embedded_mongod import get_mongod_bin
            path = await get_mongod_bin()
            print(f"[mongod-prewarm] mongod disponible en {path}")
        except Exception as e:
            print(f"[mongod-prewarm] falló (no crítico, se reintentará on-demand): {e}")

    _asyncio.create_task(_prewarm_mongod())

    logging.info("Sentinel X API started. Seed completed.")


async def _ensure_indexes(db) -> None:
    """Idempotent index creation. Safe to run on every startup."""
    try:
        await db.historial_gps.create_index(
            [("usuario_id", 1), ("fecha_hora", -1)],
            name="ix_user_fecha",
        )
        await db.historial_gps.create_index(
            [("ubicacion", "2dsphere")],
            name="ix_ubicacion_2dsphere",
        )
        await db.bitacora.create_index(
            [("oficial_id", 1), ("created_at", -1)],
            name="ix_bitacora_oficial_fecha",
        )
        # Iter 50 — índices para el sistema de backups
        await db.backup_targets.create_index([("name", 1)], name="ix_bt_name", unique=False)
        await db.backup_targets.create_index([("active", 1)], name="ix_bt_active")
        await db.backup_runs.create_index(
            [("target_id", 1), ("started_at", -1)], name="ix_br_target_time"
        )
        from diagnostics_routes import ensure_diagnostics_indexes
        await ensure_diagnostics_indexes(db)
        # Índices AVS IA — críticos para que `/debug/mongo-wiring` y
        # `/frame-trace?msg_id=…` no hagan scan completo de la colección.
        try:
            await db.avs_ia_frame_trace.create_index(
                [("msg_id", 1), ("received_at", -1)], name="ix_avs_ia_frame_trace_msgid_time"
            )
            await db.avs_ia_frame_trace.create_index(
                [("received_at", -1)], name="ix_avs_ia_frame_trace_time"
            )
            # TTL: borra tramas forenses después de 7 días. Evita que la
            # colección crezca sin límite por heartbeats y 0x0200. Si ya
            # existe con otro TTL, Mongo lanza "options conflict" — lo
            # capturamos para no romper el startup.
            try:
                await db.avs_ia_frame_trace.create_index(
                    [("received_at", 1)],
                    name="ttl_avs_ia_frame_trace",
                    expireAfterSeconds=7 * 24 * 3600,
                )
            except Exception:
                pass
            await db.avs_ia_commands_pending.create_index(
                [("status", 1), ("created_at", -1)], name="ix_avs_ia_cmd_status_time"
            )
            await db.avs_ia_server_health.create_index(
                [("service", 1)], name="ix_avs_ia_health_service", unique=True
            )
            await db.avs_ia_alertas.create_index(
                [("terminal_id", 1), ("received_at", -1)],
                name="ix_avs_ia_alertas_terminal_time",
            )
            await db.avs_ia_terminals.create_index(
                [("terminal_id", 1)], name="ix_avs_ia_terminals_id", unique=True
            )
        except Exception as ex2:
            logging.warning("ensure_indexes avs_ia: %s", ex2)
    except Exception as ex:
        logging.warning("ensure_indexes: %s", ex)


@app.on_event("shutdown")
async def shutdown_event():
    app.state.mongo.close()


# ---------------- Lightweight health probes ----------------
# Iter 78 (follow-up) — Railway healthcheck fix.
# Railway permite configurar un "Healthcheck Path" en el dashboard.
# Si el path configurado responde != 2xx, Railway mata el container
# con SIGTERM tras unos segundos → "Waiting for application shutdown"
# aparece casi inmediatamente después de "Application startup
# complete" en los logs → el deploy se marca como Crashed.
#
# Para cubrir TODOS los paths que la gente suele configurar y que
# Railway usa como defaults, respondemos 200 en: "/", "/health",
# "/healthz", "/api/health", "/api/v1/health". Todos devuelven el
# mismo payload. Si tu dashboard tiene otro path (p.ej. "/ready"),
# agrégalo aquí o déjalo vacío en Railway → por defecto Railway no
# hace healthcheck HTTP y basta el TCP probe sobre $PORT.
@app.get("/")
@app.get("/health")
@app.get("/healthz")
@app.get("/api/health")
async def health_probe():
    return {"status": "ok", "service": "sentinel-x"}


# ---------------- Helpers ----------------
def _empresa_public(emp: dict) -> EmpresaPublic:
    # Iter 54 — Hidratar logo_url desde logo_key (S3 presigned).
    # Las empresas migradas a Tigris guardan la clave en `logo_key`;
    # `logo_url` ya no vive en Mongo. Si existe ambos, preferimos
    # el presigned fresco. Si no, caemos a `logo_url` (legacy).
    logo_url = emp.get("logo_url")
    key = emp.get("logo_key")
    if key:
        try:
            import storage_service as _st
            fresh = _st._presigned_get_sync(key, 3600)
            if fresh:
                logo_url = fresh
        except Exception:
            # Si falla la firma, al menos devolvemos lo que haya.
            pass

    return EmpresaPublic(
        id=emp["id"],
        nombre=emp["nombre"],
        dominio_empresa=emp["dominio_empresa"],
        logo_url=logo_url,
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

    # ✅ GENERAR AMBOS TOKENS
    token = create_access_token(user["id"], user["empresa_id"], user["role"])
    refresh_token = create_refresh_token(user["id"], user["empresa_id"])

    await audit(db, type("U", (), {"user_id": user["id"], "empresa_id": user["empresa_id"], "role": user["role"]})(),
                action="login", resource="auth",
                user_nombre=user.get("nombre"),
                ip=request.client.host if request.client else None,
                extra={"channel": "admin"})
    
    return TokenResponse(
        access_token=token,
        refresh_token=refresh_token,  # ✅ NUEVO
        user=_user_public(user),
        empresa=_empresa_public(emp),
        permisos=await get_user_permissions(db, user["empresa_id"], user["role"]),
    )


# ---------------- Officer code precheck ----------------
@api.post("/auth/field-precheck", response_model=FieldPrecheckResponse)
async def field_precheck(payload: FieldPrecheckRequest, request: Request):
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
        {"_id": 0, "id": 1, "nombre": 1, "is_active": 1, "role": 1, "pin_hash": 1},
    )
    if not user:
        raise HTTPException(status_code=404, detail="Código de empleado no encontrado en este tenant")
    if not user.get("is_active", True):
        raise HTTPException(status_code=403, detail="Usuario inactivo")
    if user.get("role") != "agente_seguridad":
        raise HTTPException(status_code=403, detail="Use el acceso web institucional")
    if not user.get("pin_hash"):
        raise HTTPException(status_code=403, detail="PIN no configurado. Contacte al administrador.")

    # Iter 78 (follow-up) — Autoridad server-side sobre "¿necesito selfie?".
    # Se toma selfie en el PRIMER login de cada turno operativo. Si ya hay
    # bitácora "Inicia turno" en la fecha operativa de hoy → es reactivación
    # dentro del mismo turno y NO pedimos selfie. Si no hay → es inicio de
    # turno y SÍ pedimos. Fail-open: si algo falla, pedimos selfie (seguro).
    #
    # CASO ADICIONAL: si la bitácora "Inicia turno" de hoy EXISTE pero
    # viene sin `evidencia_base64` (quedó en blanco por algún bug previo
    # del cliente — p.ej. login sin cámara o APK viejo), SÍ pedimos selfie
    # otra vez para que `mark_shift_start` haga BACKFILL de la evidencia
    # faltante. Sin esto, un guardia con bitácora huérfana nunca volvería
    # a tener oportunidad de completar la selfie del turno.
    needs_selfie = True
    try:
        from attendance import _today_fecha_op
        fecha_op = await _today_fecha_op(db, emp["id"])
        existing = await db.bitacora.find_one(
            {
                "empresa_id": emp["id"],
                "oficial_id": user["id"],
                "fecha_operativa": fecha_op,
                "deleted_at": None,
                "descripcion": {"$regex": "^Inicia turno", "$options": "i"},
            },
            {"_id": 0, "evidencia_base64": 1},
        )
        if existing:
            # Hay bitácora. ¿Tiene selfie real?
            ev = existing.get("evidencia_base64")
            if ev and isinstance(ev, str) and len(ev) > 100:
                needs_selfie = False  # mismo turno + evidencia OK
            # else: la bitácora quedó sin selfie → seguimos pidiéndola
            #       para que el backfill llene el campo.
    except Exception:
        import logging
        logging.getLogger("sentinelx.field_precheck").exception(
            "needs_selfie check falló — fail-open (pedimos selfie)"
        )

    return FieldPrecheckResponse(
        nombre=user.get("nombre") or codigo_input,
        needs_selfie=needs_selfie,
    )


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
    
    # ✅ GENERAR AMBOS TOKENS
    token = create_access_token(user["id"], user["empresa_id"], user["role"])
    refresh_token = create_refresh_token(user["id"], user["empresa_id"])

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
                
    try:
        from attendance import mark_shift_start
        await mark_shift_start(db, user, foto_login_base64=payload.foto_login_base64)
    except Exception:
        # Iter 76 — Antes se silenciaba completamente. Dejábamos al guardia
        # sin saber que la línea "Inicia turno" no se creó. Ahora logeamos
        # para poder diagnosticar en Railway cuando el user reporte.
        import logging
        logging.getLogger("sentinelx.field_login").exception(
            "mark_shift_start falló para user=%s empresa=%s (login sigue válido)",
            user.get("id"), user.get("empresa_id"),
        )
        
    return TokenResponse(
        access_token=token,
        refresh_token=refresh_token,  # ✅ NUEVO
        user=_user_public(user),
        empresa=_empresa_public(emp),
        permisos=await get_user_permissions(db, user["empresa_id"], user["role"]),
    )


# ---------------- Officer logout ----------------
@api.post("/auth/field-logout")
async def field_logout(request: Request, current: CurrentUser = Depends(get_current_user)):
    db = request.app.state.db
    if current.role != "agente_seguridad":
        return {"ok": True}
    user = await db.usuarios.find_one({"id": current.user_id, "deleted_at": None}, {"_id": 0})
    if not user:
        return {"ok": True}
    # Iter 78 — Permitir diferenciar cierre manual vs auto-logout del
    # sistema (tras 5 min de gracia post-turno sin acción del guardia).
    # El cliente manda `?origen=sistema` para auto-logout o nada (default
    # "guardia") para cierre manual.
    origen = request.query_params.get("origen") or "guardia"
    if origen not in ("guardia", "sistema"):
        origen = "guardia"
    try:
        from attendance import mark_shift_end
        await mark_shift_end(db, user, origen=origen)
    except Exception:
        import logging
        logging.getLogger("sentinelx.field_logout").exception(
            "mark_shift_end falló para user=%s", user.get("id"),
        )
    # Iter 78 (follow-up) — Al finalizar turno (manual o por sistema) el
    # marker debe desaparecer del mapa SÍ O SÍ. Replicamos aquí el mismo
    # efecto de `/gps/off`: bajar `gps_sharing`, grabar `gps_off_at` y
    # dejar un ping `off`. Es idempotente con el `/gps/off` que el cliente
    # suele enviar en cierre manual, y cubre el caso del auto-logout del
    # sistema cuando la app está minimizada / sin oportunidad de llamar
    # a `/gps/off` desde JS.
    try:
        from datetime import datetime, timezone
        import uuid as _uuid_mod
        now_dt = datetime.now(timezone.utc)
        await db.gps_pings.insert_one({
            "id": str(_uuid_mod.uuid4()),
            "empresa_id": current.empresa_id,
            "user_id": current.user_id,
            "role": current.role,
            "off": True,
            "timestamp": now_dt,
            "origen_off": origen,  # debug / auditoría
        })
        await db.usuarios.update_one(
            {"id": current.user_id, "empresa_id": current.empresa_id},
            {"$set": {"gps_sharing": False, "gps_off_at": now_dt}},
        )
    except Exception:
        import logging
        logging.getLogger("sentinelx.field_logout").exception(
            "gps_off en field_logout falló user=%s", current.user_id,
        )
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
        refresh_token="", # placeholder to satisfy model
        user=_user_public(user),
        empresa=_empresa_public(emp),
        permisos=await get_user_permissions(db, user["empresa_id"], user["role"]),
    )


# ---------------- Refresh Token Endpoint (NUEVO) ----------------
class RefreshRequest(BaseModel):
    refreshToken: str

class RefreshResponse(BaseModel):
    token: str

@api.post("/auth/refresh", response_model=RefreshResponse)
async def refresh_access_token(payload: RefreshRequest, request: Request):
    """
    Genera un nuevo access_token a partir de un refresh_token válido.
    El plugin Kotlin nativo busca explícitamente la clave "token" en la respuesta.
    """
    db = request.app.state.db
    refresh_token_str = payload.refreshToken
    
    if not refresh_token_str:
        raise HTTPException(status_code=400, detail="refreshToken es requerido")
    
    try:
        # 1. Validar el token
        decoded = jwt.decode(refresh_token_str, JWT_SECRET, algorithms=[JWT_ALG])
        
        # 2. Verificar que sea efectivamente un refresh token
        if decoded.get("type") != "refresh":
            raise HTTPException(status_code=401, detail="Token no es un refresh token válido")
            
        user_id = decoded.get("sub")
        empresa_id = decoded.get("empresa_id")
        
        # 3. Verificar que el usuario siga activo en la BD
        user = await db.usuarios.find_one(
            {"id": user_id, "is_active": True, "deleted_at": None},
            {"_id": 0, "role": 1}
        )
        if not user:
            raise HTTPException(status_code=401, detail="Usuario inactivo o eliminado")
            
        # 4. Generar y devolver el nuevo access token
        new_access_token = create_access_token(user_id, empresa_id, user["role"])
        
        return {"token": new_access_token}
        
    except jwt.PyJWTError:
        raise HTTPException(status_code=401, detail="Refresh token inválido o expirado")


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

from db_admin_routes import db_admin_router  # noqa: E402
app.include_router(db_admin_router)

# Iter 50 — Backups automatizados (Google Drive + retención + multi-DB)
from backup_routes import backup_router  # noqa: E402
app.include_router(backup_router)

from diagnostics_routes import diagnostics_router  # noqa: E402
app.include_router(diagnostics_router)

from roles_routes import router as roles_router, seed_system_roles  # noqa: E402
app.include_router(roles_router, prefix="/api/v1")

# Iter 56 — Storage S3-compatible (Tigris / Railway)
from storage_routes import storage_router  # noqa: E402
app.include_router(storage_router)

# Iter 58 — Notificaciones (feed + settings + cron) + Push (Emergent Managed)
from notifications_routes import notif_router  # noqa: E402
from push_service import push_router  # noqa: E402
app.include_router(notif_router)
app.include_router(push_router)

# ═══════════════════════════════════════════════════════════════════════════
# Iter 78 (follow-up) — Módulo AVS IA (JT/T 808-2013) AISLADO
# Vive en sus propios archivos (`jt808.py`, `avs_ia_server.py`) y usa
# collections Mongo dedicadas (`telemetry`, `avs_ia_terminals`,
# `avs_ia_alertas`). Nada del core de SentinelX depende de este módulo.
# El servidor TCP se arranca en startup y se detiene en shutdown.
#
# FEATURE FLAG `AVS_IA_ENABLED` (env var, default "true"):
#   Si se setea a "false"/"0", el módulo NO se importa, NO se incluye
#   el router, NO se abre el TCP 6015. El backend corre exactamente
#   como antes de agregar AVS IA. Esto permite aislar rápidamente si
#   un problema en producción viene de AVS IA o es otra cosa.
# ═══════════════════════════════════════════════════════════════════════════
_avs_ia_enabled = os.environ.get("AVS_IA_ENABLED", "true").strip().lower() not in ("false", "0", "no", "off")
# Flag separado para el TCP server JT808. Permite tener los endpoints
# /api/avs-ia/* activos (panel funcionando) SIN abrir el puerto 6015.
# Útil para aislar en producción si el TCP 6015 colisiona con algo de
# Railway (Target Port, healthcheck, watchdog, etc.).
_avs_ia_tcp_enabled = os.environ.get("AVS_IA_TCP_ENABLED", "true").strip().lower() not in ("false", "0", "no", "off")
if _avs_ia_enabled:
    from avs_ia_server import (  # noqa: E402
        avs_ia_router,
        test_zlm_router,
        start_avs_ia_server,
        stop_avs_ia_server,
        start_identity_auto_healer,
        stop_identity_auto_healer,
    )
    app.include_router(avs_ia_router)
    app.include_router(test_zlm_router)

    # Auto-healer de identidad: corre SIEMPRE en el backend HTTP, incluso
    # cuando el TCP standalone está en otro servicio Railway. Barre Mongo
    # cada 8s y re-mapea cualquier huérfano "unknown-*" a la cámara real
    # con ICCID. Esto garantiza que el panel y los datos queden correctos
    # aunque el standalone esté corriendo código viejo.
    @app.on_event("startup")
    async def _avs_ia_healer_startup():
        try:
            await start_identity_auto_healer(app.state.db)
        except Exception as e:
            print(f"[avs-ia] auto-healer startup falló: {e}")

    @app.on_event("shutdown")
    async def _avs_ia_healer_shutdown():
        try:
            await stop_identity_auto_healer()
        except Exception:
            pass

    if _avs_ia_tcp_enabled:
        @app.on_event("startup")
        async def _avs_ia_startup():
            try:
                await start_avs_ia_server(app, app.state.db)
            except Exception as e:
                print(f"[avs-ia] startup falló: {e}")


        @app.on_event("shutdown")
        async def _avs_ia_shutdown():
            try:
                await stop_avs_ia_server(app)
            except Exception:
                pass
    else:
        print("[avs-ia] ⏸ TCP server DESHABILITADO vía AVS_IA_TCP_ENABLED=false — endpoints /api/avs-ia/* siguen activos, pero NO se abre 0.0.0.0:6015")
else:
    print("[avs-ia] ⏸ Módulo DESHABILITADO vía AVS_IA_ENABLED=false — backend corre sin TCP 6015 ni endpoints /api/avs-ia/*")

# Iter 58.6 — CORS configurable via env var `ALLOW_ORIGINS` (comma-separated).
# Si no está definida, cae en `["*"]` como antes (dev / preview).
# Ejemplo: ALLOW_ORIGINS="https://app.sentinelx.com,https://admin.sentinelx.com"
_cors_env = os.environ.get("ALLOW_ORIGINS", "").strip()
_cors_origins = [o.strip() for o in _cors_env.split(",") if o.strip()] if _cors_env else ["*"]
_cors_credentials = _cors_origins != ["*"]  # browsers rechazan credentials con wildcard

app.add_middleware(
    CORSMiddleware,
    allow_credentials=_cors_credentials,
    allow_origins=_cors_origins,
    allow_methods=["*"],
    allow_headers=["*"],
)
logging.getLogger("cors").info(f"CORS origins: {_cors_origins}")

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s - %(name)s - %(levelname)s - %(message)s",
)   