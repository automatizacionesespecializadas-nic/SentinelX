"""
mongo_config.py — Resolución centralizada de MONGO_URL y DB_NAME.

Permite que el mismo código funcione en:
  • Emergent preview (MONGO_URL apunta a mongo local del pod)
  • Railway production (MONGO_URL apunta a mongodb.railway.internal)
  • Emergent preview conectando a Railway (vía MONGO_PUBLIC_URL)

Reglas de override (en orden de prioridad):
  1. Si existe MONGO_PUBLIC_URL (proxy público Railway): úsala. Esto
     permite que el preview de Emergent lea los MISMOS datos que
     producción (Railway) sin depender de la red privada de Railway.
  2. Si no, usa MONGO_URL tal cual.

Para DB_NAME:
  1. Si existe RAILWAY_DB_NAME: úsala (override para apuntar a la BD
     real de Railway sin tocar DB_NAME que es gestionada por Emergent).
  2. Si no, usa DB_NAME.

Fallback automático de conexión:
  resolve_mongo_url() prueba primary primero; si falla por timeout o
  connection error, reintenta con fallback (si existe).

IMPORTANTE: Este módulo NO hace magic — SOLO lee env vars. Las decisiones
de deploy se toman en el panel de secrets de Emergent o en el panel de
variables de Railway. En Railway, simplemente defines MONGO_URL con la
URL interna (railway.internal); en Emergent, defines MONGO_PUBLIC_URL
con la URL del proxy público (nozomi.proxy.rlwy.net) para que el preview
también vea los datos de producción.
"""
from __future__ import annotations

import logging
import os
from typing import Optional
from urllib.parse import urlparse

log = logging.getLogger("sentinelx.mongo_config")


def _mask_uri(uri: Optional[str]) -> str:
    """Enmascara credenciales en un URI mongo para logs."""
    if not uri:
        return "<empty>"
    try:
        p = urlparse(uri)
        if p.password:
            netloc = f"{p.username}:•••@{p.hostname}"
            if p.port:
                netloc += f":{p.port}"
            return uri.replace(p.netloc, netloc)
    except Exception:
        pass
    return uri


def get_primary_mongo_url() -> str:
    """URL de MongoDB primaria a usar al arrancar.

    Si MONGO_PUBLIC_URL está definida (Railway via proxy público), tiene
    prioridad sobre MONGO_URL. Esto permite al preview de Emergent leer
    la BD de Railway sin tocar la variable MONGO_URL (que es gestionada
    por la plataforma Emergent).
    """
    public = (os.environ.get("MONGO_PUBLIC_URL") or "").strip()
    if public:
        log.info(
            "[mongo_config] usando MONGO_PUBLIC_URL (override Railway): %s",
            _mask_uri(public),
        )
        return public
    primary = os.environ.get("MONGO_URL") or ""
    log.info(
        "[mongo_config] usando MONGO_URL (sin override): %s",
        _mask_uri(primary),
    )
    return primary


def get_fallback_mongo_url() -> Optional[str]:
    """URL de MongoDB de fallback.

    Si la primary falla (p. ej. en Railway cuando la red interna está
    caída), probamos la pública. En Emergent, si primary=PUBLIC y falla,
    no hay fallback útil (MONGO_URL local no tiene los datos).
    """
    public = (os.environ.get("MONGO_PUBLIC_URL") or "").strip()
    primary = (os.environ.get("MONGO_URL") or "").strip()
    # Si primary fue el public, no reintentes con el mismo
    if public and primary and public != primary:
        # Si primary es interno de Railway, fallback = público
        if "railway.internal" in primary:
            return public
    return None


def get_db_name() -> str:
    """Nombre de la base de datos a usar.

    RAILWAY_DB_NAME tiene prioridad (permite preview de Emergent apuntar
    a 'SentinelX' sin tocar DB_NAME que la plataforma gestiona).
    """
    railway_db = (os.environ.get("RAILWAY_DB_NAME") or "").strip()
    if railway_db:
        return railway_db
    return os.environ.get("DB_NAME") or ""


async def resolve_mongo_client():
    """Instancia AsyncIOMotorClient con fallback automático.

    Prueba primary; si falla con timeout o connection error, reintenta
    con fallback. Retorna (client, uri_usada). Lanza si ambos fallan.
    """
    from motor.motor_asyncio import AsyncIOMotorClient
    from pymongo.errors import (
        ConnectionFailure,
        ServerSelectionTimeoutError,
        ConfigurationError,
    )

    primary = get_primary_mongo_url()
    fallback = get_fallback_mongo_url()

    async def _try(uri: str, label: str):
        client = AsyncIOMotorClient(
            uri,
            serverSelectionTimeoutMS=8000,
            socketTimeoutMS=30000,
            connectTimeoutMS=8000,
        )
        # Ping para forzar conexión real (motor es lazy)
        await client.admin.command("ping")
        log.warning(
            "[mongo_config] ✅ conectado a MongoDB (%s): %s",
            label, _mask_uri(uri),
        )
        return client

    if not primary:
        raise RuntimeError(
            "[mongo_config] No hay MONGO_URL ni MONGO_PUBLIC_URL definidas."
        )

    # Try primary first
    try:
        return (await _try(primary, "primary"), primary)
    except (
        ConnectionFailure, ServerSelectionTimeoutError,
        ConfigurationError, OSError,
    ) as e:
        log.warning(
            "[mongo_config] ❌ primary falló (%s: %s). %s",
            type(e).__name__, str(e)[:200],
            f"Reintentando con fallback: {_mask_uri(fallback)}" if fallback
            else "No hay fallback definido.",
        )
        if not fallback:
            raise
        return (await _try(fallback, "fallback"), fallback)
