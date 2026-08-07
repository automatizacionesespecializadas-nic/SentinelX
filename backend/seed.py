"""Seed initial data: super admin, demo tenant (AGSPROTECT), demo officers."""
import os
from datetime import datetime, timezone

from auth import hash_secret
from models import Empresa, Usuario


SUPER_ADMIN_EMAIL = os.environ.get("SUPER_ADMIN_EMAIL", "hnavarro@sentinelx-app.com")
SUPER_ADMIN_PASSWORD = os.environ.get("SUPER_ADMIN_PASSWORD") or ""
BACKUP_ADMIN_PASSWORD = os.environ.get("BACKUP_ADMIN_PASSWORD") or SUPER_ADMIN_PASSWORD

GLOBAL_TENANT_DOMAIN = "sentinelx-app"


async def ensure_seed(db) -> None:
    # 0) One-shot rebrand migration: rename legacy "sentinelx" tenant +
    # legacy super_admin email "hnavarro@sentinelx.com" to the new
    # branding ("sentinelx-app" / "hnavarro@sentinelx-app.com"). This
    # runs on every boot but is fully idempotent — once migrated, the
    # find_one queries below return None and nothing happens.
    legacy_emp = await db.empresas.find_one(
        {"dominio_empresa": "sentinelx", "deleted_at": None}, {"_id": 0}
    )
    if legacy_emp:
        # Avoid creating a duplicate if a fresh "sentinelx-app" tenant was
        # auto-seeded earlier on the same boot. Prefer the legacy doc as
        # the canonical one (it has the super_admin attached + audit log
        # references), and drop the empty seed-created stub.
        dup = await db.empresas.find_one(
            {"dominio_empresa": "sentinelx-app", "deleted_at": None, "id": {"$ne": legacy_emp["id"]}},
            {"_id": 0, "id": 1},
        )
        if dup:
            user_n = await db.usuarios.count_documents({"empresa_id": dup["id"], "deleted_at": None})
            if user_n == 0:
                await db.empresas.delete_one({"id": dup["id"]})
        await db.empresas.update_one(
            {"id": legacy_emp["id"]},
            {"$set": {
                "dominio_empresa": GLOBAL_TENANT_DOMAIN,
                "nombre": "SentinelX (Global)",
                "email": SUPER_ADMIN_EMAIL,
            }},
        )
    legacy_user = await db.usuarios.find_one(
        {"role": "super_admin", "email": "hnavarro@sentinelx.com", "deleted_at": None},
        {"_id": 0, "id": 1},
    )
    if legacy_user:
        await db.usuarios.update_one(
            {"id": legacy_user["id"]},
            {"$set": {
                "email": SUPER_ADMIN_EMAIL,
                # Reset password to the default so the user can log back in
                # immediately after the rebrand. They will change it from
                # the UI on their next session.
                "password_hash": hash_secret(SUPER_ADMIN_PASSWORD),
                "must_change_password": False,
            }},
        )

    # 1) Global tenant for super_admin
    global_tenant = await db.empresas.find_one(
        {"dominio_empresa": GLOBAL_TENANT_DOMAIN, "deleted_at": None}, {"_id": 0}
    )
    if not global_tenant:
        global_tenant = Empresa(
            nombre="SentinelX (Global)",
            dominio_empresa=GLOBAL_TENANT_DOMAIN,
            email=SUPER_ADMIN_EMAIL,
        ).model_dump()
        await db.empresas.insert_one(global_tenant)

    # 2) Super admin user — only seed if password is provided via env
    existing_super = await db.usuarios.find_one(
        {"role": "super_admin", "deleted_at": None}, {"_id": 0}
    )
    if not existing_super and SUPER_ADMIN_PASSWORD:
        super_user = Usuario(
            empresa_id=global_tenant["id"],
            nombre="Harry Navarro",
            role="super_admin",
            email=SUPER_ADMIN_EMAIL,
            password_hash=hash_secret(SUPER_ADMIN_PASSWORD),
        ).model_dump()
        await db.usuarios.insert_one(super_user)

    # 2b) Backup super_admin — provisioned once at boot if missing so the
    # platform always has a second account capable of recovery / audit.
    # IMPORTANT: we only CREATE it; we never reset the password on
    # subsequent boots so a real human admin can change it safely from
    # the UI without it being overwritten.
    # SECURITY: We only create the backup account when a password is
    # supplied via env (BACKUP_ADMIN_PASSWORD or SUPER_ADMIN_PASSWORD).
    # This prevents shipping a source-defined credential to production.
    BACKUP_ADMIN_EMAIL = "admin@sentinelx-app.com"
    backup_exists = await db.usuarios.find_one(
        {"email": BACKUP_ADMIN_EMAIL, "deleted_at": None}, {"_id": 0, "id": 1},
    )
    if not backup_exists and BACKUP_ADMIN_PASSWORD:
        backup_user = Usuario(
            empresa_id=global_tenant["id"],
            nombre="SentinelX Admin (Backup)",
            role="super_admin",
            email=BACKUP_ADMIN_EMAIL,
            password_hash=hash_secret(BACKUP_ADMIN_PASSWORD),
            must_change_password=False,
        ).model_dump()
        await db.usuarios.insert_one(backup_user)

    # 3) Demo tenant AGSPROTECT — DISABLED (production tenants only).
    # The agsprotect tenant was a development demo. It was deleted along
    # with all its data in May 2026 once the real tenant (ultranic) was
    # provisioned. We intentionally STOP recreating it here so that
    # legacy JWT tokens still cached on user devices (Keychain on iOS,
    # localStorage on Web, etc.) cannot resolve back to a stale AGS PROTECT
    # session via /auth/me. To re-enable the demo tenant, set the env
    # variable SEED_DEMO_AGSPROTECT=1.
    if os.environ.get("SEED_DEMO_AGSPROTECT") != "1":
        return

    demo = await db.empresas.find_one(
        {"dominio_empresa": "agsprotect", "deleted_at": None}, {"_id": 0}
    )
    if not demo:
        demo = Empresa(
            nombre="AGS PROTECT",
            dominio_empresa="agsprotect",
            email="admin@agsprotect.com",
            telefono="+507 6000-0000",
            color_primario="#00E5FF",
        ).model_dump()
        await db.empresas.insert_one(demo)

    # 4) Demo admin for AGSPROTECT (only when demo password provided via env)
    demo_admin = await db.usuarios.find_one(
        {"empresa_id": demo["id"], "role": "admin_empresa", "deleted_at": None},
        {"_id": 0},
    )
    demo_admin_password = os.environ.get("SEED_DEMO_ADMIN_PASSWORD") or ""
    if not demo_admin and demo_admin_password:
        admin = Usuario(
            empresa_id=demo["id"],
            nombre="Admin AGSPROTECT",
            role="admin_empresa",
            email="admin@agsprotect.com",
            password_hash=hash_secret(demo_admin_password),
        ).model_dump()
        await db.usuarios.insert_one(admin)

    # 5) Demo officers
    officers = [
        {"nombre": "Miguel Espinoza", "codigo": "269", "cedula": "8-888-12345"},
        {"nombre": "Cristobal Ruiz", "codigo": "352", "cedula": "8-888-67890"},
        {"nombre": "Wilberth Lopez", "codigo": "110", "cedula": "8-888-54321"},
    ]
    for o in officers:
        existing = await db.usuarios.find_one(
            {"codigo_empleado": o["codigo"], "empresa_id": demo["id"], "deleted_at": None},
            {"_id": 0},
        )
        if existing:
            continue
        pin = o["cedula"].replace("-", "")[-5:]  # last 5 digits
        user = Usuario(
            empresa_id=demo["id"],
            nombre=o["nombre"],
            role="agente_seguridad",
            codigo_empleado=o["codigo"],
            cedula=o["cedula"],
            pin_hash=hash_secret(pin),
        ).model_dump()
        await db.usuarios.insert_one(user)

    # 6) Demo supervisor — only seed if password provided via env
    sup = await db.usuarios.find_one(
        {"empresa_id": demo["id"], "role": "supervisor", "deleted_at": None}, {"_id": 0}
    )
    demo_supervisor_password = os.environ.get("SEED_DEMO_SUPERVISOR_PASSWORD") or ""
    if not sup and demo_supervisor_password:
        supervisor = Usuario(
            empresa_id=demo["id"],
            nombre="Supervisor Demo",
            role="supervisor",
            email="supervisor@agsprotect.com",
            password_hash=hash_secret(demo_supervisor_password),
        ).model_dump()
        await db.usuarios.insert_one(supervisor)

    # 7) FASE 2 — Demo CRUD data for AGSPROTECT
    from models import Cargo, Vendedor, TipoIncidencia, TipoArma, TipoObjetivo, Cliente, Objetivo

    empresa_id = demo["id"]

    # Cargos
    cargos_seed = ["SUPERVISOR", "OFICIAL", "GERENTE", "DIGITADOR",
                   "COORDINADOR SEGURIDAD", "CONTADOR", "RRHH"]
    for nombre in cargos_seed:
        exists = await db.cargos.find_one(
            {"empresa_id": empresa_id, "nombre": nombre, "deleted_at": None}, {"_id": 0}
        )
        if not exists:
            await db.cargos.insert_one(
                Cargo(empresa_id=empresa_id, nombre=nombre).model_dump()
            )

    # Vendedores (placeholder)
    vendedores_seed = [{"nombre": "Vendedor Default", "cedula": "8-000-0000"}]
    for v in vendedores_seed:
        exists = await db.vendedores.find_one(
            {"empresa_id": empresa_id, "nombre": v["nombre"], "deleted_at": None}, {"_id": 0}
        )
        if not exists:
            await db.vendedores.insert_one(
                Vendedor(empresa_id=empresa_id, **v).model_dump()
            )

    # Tipos de Incidencia
    tipos_seed = ["Robo", "Intrusión", "Incendio", "Accidente", "Sospecha", "Falla técnica"]
    for nombre in tipos_seed:
        exists = await db.tipos_incidencia.find_one(
            {"empresa_id": empresa_id, "nombre": nombre, "deleted_at": None}, {"_id": 0}
        )
        if not exists:
            await db.tipos_incidencia.insert_one(
                TipoIncidencia(empresa_id=empresa_id, nombre=nombre).model_dump()
            )

    # Tipos de Arma (catálogo) — seed with the legacy hard-coded options so any
    # pre-existing armas.tipo_arma value continues to resolve to a catalog entry.
    tipos_arma_seed = ["Pistola", "Revólver", "Escopeta", "Fusil", "Subfusil"]
    for nombre in tipos_arma_seed:
        exists = await db.tipos_arma.find_one(
            {"empresa_id": empresa_id, "nombre": nombre, "deleted_at": None}, {"_id": 0}
        )
        if not exists:
            await db.tipos_arma.insert_one(
                TipoArma(empresa_id=empresa_id, nombre=nombre).model_dump()
            )

    # Tipos de Objetivo (catálogo) — replaces the previous hard-coded select.
    tipos_obj_seed = ["Avícola", "Industrial", "Residencial"]
    for nombre in tipos_obj_seed:
        exists = await db.tipos_objetivo.find_one(
            {"empresa_id": empresa_id, "nombre": nombre, "deleted_at": None}, {"_id": 0}
        )
        if not exists:
            await db.tipos_objetivo.insert_one(
                TipoObjetivo(empresa_id=empresa_id, nombre=nombre).model_dump()
            )

    # Clientes
    clientes_seed = [
        {"nombre": "AVICOLA LA BARRANCA", "contacto": "Sr. Pérez", "telefono": "+507 6111-1111"},
        {"nombre": "SERTRASA", "contacto": "Sr. Gómez", "telefono": "+507 6222-2222"},
    ]
    cliente_ids: dict = {}
    for c in clientes_seed:
        exists = await db.clientes.find_one(
            {"empresa_id": empresa_id, "nombre": c["nombre"], "deleted_at": None}, {"_id": 0}
        )
        if exists:
            cliente_ids[c["nombre"]] = exists["id"]
        else:
            obj = Cliente(empresa_id=empresa_id, **c).model_dump()
            await db.clientes.insert_one(obj)
            cliente_ids[c["nombre"]] = obj["id"]

    # Objetivos (operational flags now live on Puesto)
    objetivos_seed = [
        {
            "nombre": "PLANTEL SAN ANTONIO",
            "cliente_id": cliente_ids.get("AVICOLA LA BARRANCA", ""),
            "tipo": "avicola",
        },
        {
            "nombre": "PLANTA DE ALIMENTO",
            "cliente_id": cliente_ids.get("AVICOLA LA BARRANCA", ""),
            "tipo": "industrial",
        },
        {
            "nombre": "SERTRASA",
            "cliente_id": cliente_ids.get("SERTRASA", ""),
            "tipo": "industrial",
        },
    ]
    for o in objetivos_seed:
        if not o["cliente_id"]:
            continue
        exists = await db.objetivos.find_one(
            {"empresa_id": empresa_id, "nombre": o["nombre"], "deleted_at": None}, {"_id": 0}
        )
        if not exists:
            await db.objetivos.insert_one(
                Objetivo(empresa_id=empresa_id, **o).model_dump()
            )
