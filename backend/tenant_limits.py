"""Sentinel X — Cuotas/Licencia por tenant (Empresa).

Centraliza el conteo y enforcement de los límites comerciales:
- `max_usuarios`: cantidad máxima de usuarios ACTIVOS (cualquier rol) por tenant
- `max_gps_vivo`: cantidad máxima de usuarios con sesión GPS ACTIVA en paralelo

Solo `super_admin` puede modificar estos valores (ver empresas_routes.py).
Las excepciones devuelven HTTP 403 con `detail` ESTRUCTURADO para que el
frontend pueda mostrar un modal con el mensaje del tenant correspondiente.
"""
from datetime import datetime, timezone, timedelta
from typing import Any, Optional

from fastapi import HTTPException


# Ventana para considerar una sesión GPS "activa" (último ping reciente).
# — Ventana STRICT: usada por el conteo de billing en tiempo real y por el mapa
#   live. 5 min es agresivo pero refleja el estado "aquí y ahora".
_GPS_LIVE_WINDOW_MINUTES = 5
# — Ventana EXTENDED (six-sigma): usada SOLO en `is_user_currently_active_gps`
#   para preservar el slot de un guardia que ya estaba en el pool y tuvo una
#   interrupción temporal (llamada VoIP, tunnel de tren, zona muerta, screen
#   lock prolongado). 60 min cubre el 99% de escenarios operativos sin permitir
#   que sesiones muertas retengan slots indefinidamente. El billing/UI siguen
#   usando la ventana strict de 5 min; esto SOLO evita expulsar guardias
#   activos que ya tenían un slot asignado.
_GPS_SLOT_HOLD_WINDOW_MINUTES = 60


async def _get_empresa_meta(db, empresa_id: str) -> dict:
    """Carga `nombre`, `max_usuarios` y `max_gps_vivo` del tenant. Defaults
    permisivos si por alguna razón faltan los campos (legacy)."""
    doc = await db.empresas.find_one(
        {"id": empresa_id, "deleted_at": None},
        {"_id": 0, "nombre": 1, "max_usuarios": 1, "max_gps_vivo": 1},
    ) or {}
    return {
        "nombre": doc.get("nombre") or "su empresa",
        "max_usuarios": int(doc.get("max_usuarios") or 999),
        "max_gps_vivo": int(doc.get("max_gps_vivo") or 999),
    }


def _is_unlimited(value: int) -> bool:
    """Convención: 0 o negativo = ilimitado."""
    try:
        return int(value) <= 0
    except Exception:
        return True


async def count_active_users(db, empresa_id: str) -> int:
    """Cuenta usuarios con `is_active=True` (no soft-deleted) del tenant.
    Incluye TODOS los roles (admin, supervisor, oficial, cliente, etc.)
    siguiendo la decisión del producto: la cuota es por asiento, no por rol.
    """
    return await db.usuarios.count_documents({
        "empresa_id": empresa_id,
        "is_active": True,
        "deleted_at": None,
    })


async def count_active_gps_sessions(db, empresa_id: str) -> int:
    """Cuenta usuarios con sesión GPS ACTIVA del tenant.
    Definición operativa (espejo de `GET /gps/active`):
      - último evento (timestamp) en los últimos N minutos
      - el último evento NO es un marker `off`
    Implementación en agregación para resolver "último evento por usuario"
    en un solo round-trip a Mongo.
    """
    cutoff = datetime.now(timezone.utc) - timedelta(minutes=_GPS_LIVE_WINDOW_MINUTES)
    pipeline = [
        {"$match": {"empresa_id": empresa_id, "timestamp": {"$gte": cutoff}}},
        {"$sort": {"timestamp": -1}},
        {"$group": {"_id": "$user_id", "last_off": {"$first": "$off"}}},
        {"$match": {"last_off": {"$ne": True}}},
        {"$count": "total"},
    ]
    cursor = db.gps_pings.aggregate(pipeline)
    async for row in cursor:
        return int(row.get("total") or 0)
    return 0


async def is_user_currently_active_gps(db, empresa_id: str, user_id: str) -> bool:
    """¿El usuario `user_id` cuenta ya como sesión GPS activa AHORA?

    Se usa para permitir pings sucesivos del mismo usuario sin re-validar
    el límite (solo se valida cuando un usuario NUEVO entra al pool activo).

    SIX SIGMA — Ventana extendida (60 min) para preservar el slot durante
    interrupciones temporales (VoIP WhatsApp, tunnel de tren, zona muerta,
    screen lock prolongado). Sin esta extensión, un guardia con 3+ min sin
    pings cae fuera de la ventana strict (5 min) y al reconectar recibe
    HTTP 403 GPS_LIMIT_REACHED si el pool está lleno — expulsándolo del
    servicio aunque tenga turno activo y estuviera pingueando 3 horas atrás.

    Es SEGURO porque:
      - La ventana strict (5 min) sigue usada por billing/UI/mapa live.
      - Solo un guardia que YA estaba en el pool retiene su slot.
      - Slots verdaderamente muertos (sin ping en 60 min) se liberan.
      - Un guardia que cerró sesión emite marker `off=True` y pierde el slot
        inmediatamente, sin esperar a que expire la ventana.
    """
    cutoff = datetime.now(timezone.utc) - timedelta(minutes=_GPS_SLOT_HOLD_WINDOW_MINUTES)
    last = await db.gps_pings.find_one(
        {"empresa_id": empresa_id, "user_id": user_id, "timestamp": {"$gte": cutoff}},
        sort=[("timestamp", -1)],
        # Incluimos `id` en la proyección para garantizar que el dict retornado
        # nunca sea `{}` (falsy). Sin este campo, un ping sin `off` producía
        # `{}` que hacía que `if not last: return False` retornara siempre
        # False — bug preexistente que ocultaba usuarios legítimamente activos.
        projection={"_id": 0, "off": 1, "id": 1},
    )
    if last is None:
        return False
    return last.get("off") is not True


# -------------------- Enforcers (lanzan HTTPException 403) --------------------
async def enforce_user_limit(db, empresa_id: str) -> None:
    """Llamar ANTES de crear/activar un usuario. 403 si se excede la cuota."""
    meta = await _get_empresa_meta(db, empresa_id)
    if _is_unlimited(meta["max_usuarios"]):
        return
    current = await count_active_users(db, empresa_id)
    if current >= meta["max_usuarios"]:
        raise HTTPException(
            status_code=403,
            detail={
                "code": "USER_LIMIT_REACHED",
                "limit": meta["max_usuarios"],
                "current": current,
                "tenant_nombre": meta["nombre"],
                "message": (
                    f"Límite de usuarios alcanzado ({current}/{meta['max_usuarios']}). "
                    f"Contacte al administrador de {meta['nombre']} para ampliar el cupo."
                ),
            },
        )


async def enforce_gps_limit(db, empresa_id: str, user_id: str) -> None:
    """Llamar dentro de `/gps/ping` ANTES de insertar.
    No falla si el usuario YA está activo (sigue mandando pings); solo
    bloquea cuando un usuario NUEVO intenta entrar al pool activo y este
    ya está saturado.
    """
    meta = await _get_empresa_meta(db, empresa_id)
    if _is_unlimited(meta["max_gps_vivo"]):
        return
    # Si el usuario ya estaba activo, no aumenta el pool → permitido.
    if await is_user_currently_active_gps(db, empresa_id, user_id):
        return
    current = await count_active_gps_sessions(db, empresa_id)
    if current >= meta["max_gps_vivo"]:
        raise HTTPException(
            status_code=403,
            detail={
                "code": "GPS_LIMIT_REACHED",
                "limit": meta["max_gps_vivo"],
                "current": current,
                "tenant_nombre": meta["nombre"],
                "message": (
                    f"Límite de GPS activos alcanzado ({current}/{meta['max_gps_vivo']}). "
                    f"Contacte al administrador de {meta['nombre']} para ampliar el cupo."
                ),
            },
        )
