"""Seed initial data: super admin, demo tenant (AGSPROTECT), demo officers."""
import os
from datetime import datetime, timezone

from auth import hash_secret
from models import Empresa, Usuario


SUPER_ADMIN_EMAIL = os.environ.get("SUPER_ADMIN_EMAIL", "hnavarro@sentinelx.com")
SUPER_ADMIN_PASSWORD = os.environ.get("SUPER_ADMIN_PASSWORD", "Admin123")

GLOBAL_TENANT_DOMAIN = "sentinelx"


async def ensure_seed(db) -> None:
    # 1) Global tenant for super_admin
    global_tenant = await db.empresas.find_one(
        {"dominio_empresa": GLOBAL_TENANT_DOMAIN, "deleted_at": None}, {"_id": 0}
    )
    if not global_tenant:
        global_tenant = Empresa(
            nombre="Sentinel X (Global)",
            dominio_empresa=GLOBAL_TENANT_DOMAIN,
            email=SUPER_ADMIN_EMAIL,
        ).model_dump()
        await db.empresas.insert_one(global_tenant)

    # 2) Super admin user
    existing_super = await db.usuarios.find_one(
        {"role": "super_admin", "deleted_at": None}, {"_id": 0}
    )
    if not existing_super:
        super_user = Usuario(
            empresa_id=global_tenant["id"],
            nombre="Hector Navarro",
            role="super_admin",
            email=SUPER_ADMIN_EMAIL,
            password_hash=hash_secret(SUPER_ADMIN_PASSWORD),
        ).model_dump()
        await db.usuarios.insert_one(super_user)

    # 3) Demo tenant AGSPROTECT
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

    # 4) Demo admin for AGSPROTECT
    demo_admin = await db.usuarios.find_one(
        {"empresa_id": demo["id"], "role": "admin_empresa", "deleted_at": None},
        {"_id": 0},
    )
    if not demo_admin:
        admin = Usuario(
            empresa_id=demo["id"],
            nombre="Admin AGSPROTECT",
            role="admin_empresa",
            email="admin@agsprotect.com",
            password_hash=hash_secret("Admin123"),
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

    # 6) Demo supervisor
    sup = await db.usuarios.find_one(
        {"empresa_id": demo["id"], "role": "supervisor", "deleted_at": None}, {"_id": 0}
    )
    if not sup:
        supervisor = Usuario(
            empresa_id=demo["id"],
            nombre="Supervisor Demo",
            role="supervisor",
            email="supervisor@agsprotect.com",
            password_hash=hash_secret("Super123"),
        ).model_dump()
        await db.usuarios.insert_one(supervisor)
