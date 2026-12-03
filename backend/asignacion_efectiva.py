"""Sentinel X — Helper de "asignación operativamente efectiva".

Resuelve la regla de negocio: un oficial cuyo turno cruza medianoche
(turnos NOCTURNOS o de 24 H) sigue VIGENTE durante las horas tempranas del
día siguiente al `fecha_fin` hasta que cierre su turno.

Uso: la mayoría de queries usan `fecha = hoy_iso`. Si el oficial actualmente
está dentro del "colchón post-medianoche", esta función devuelve AYER (su
fecha operativa real), de modo que el filtro `fecha <= X <= fecha_fin`
sigue encontrando la asignación correcta SIN cambiar la estructura del query.

Definiciones (decisiones de producto):
- Un turno es "extensible" si:
    a) `duracion_horas >= 24` (24h continuo) — Ó
    b) su `nombre` contiene la palabra "nocturno" (case-insensitive).
- El "colchón" termina exactamente a `hora_fin` del turno (HH:MM, local).
"""
from datetime import datetime, timedelta
from typing import Optional

from tz_utils import now_in_tenant, get_tenant_tz


def _is_turno_extensible(turno: Optional[dict]) -> bool:
    if not turno:
        return False
    # Iter 77 — Fix defensivo: `duracion_horas` en docs legacy es string
    # ("12"/"24") y la comparación con int lanzaba TypeError. Esto rompía
    # mark_shift_start → no se creaba "Inicia turno" ni se guardaba la
    # selfie del login. Ahora coerce a float de forma segura.
    try:
        dur_raw = turno.get("duracion_horas") or 0
        dur = float(dur_raw) if not isinstance(dur_raw, (int, float)) else dur_raw
        if dur >= 24:
            return True
    except (TypeError, ValueError):
        pass
    return "nocturno" in (turno.get("nombre") or "").lower()


async def fecha_operativa_efectiva(
    db, empresa_id: str, oficial_id: str, *, now_local: Optional[datetime] = None,
) -> str:
    """Devuelve la fecha operativa real (YYYY-MM-DD) considerando colchón nocturno.

    Si el oficial tiene asignación que terminó AYER con turno extensible y la
    hora local actual aún está dentro del rango de cierre, devuelve AYER.
    Caso contrario, devuelve HOY.

    Optimizada: una sola consulta a `asignaciones` + opcional a `turnos`.
    """
    if now_local is None:
        tz = await get_tenant_tz(db, empresa_id)
        now_local = now_in_tenant(tz)
    hoy = now_local.date()
    ayer = (hoy - timedelta(days=1)).isoformat()

    # ¿Tuvo asignación AYER (fecha <= ayer <= fecha_fin) con turno extensible?
    asig = await db.asignaciones.find_one(
        {
            "empresa_id": empresa_id,
            "oficial_id": oficial_id,
            "habilitado": True,
            "deleted_at": None,
            "fecha": {"$lte": ayer},
            "$or": [
                {"fecha_fin": {"$gte": ayer}},
                {"fecha_fin": {"$in": [None, ""]}, "fecha": ayer},
            ],
        },
        {"_id": 0, "turno_id": 1},
    )
    if not asig or not asig.get("turno_id"):
        return hoy.isoformat()

    turno = await db.turnos.find_one(
        {"id": asig["turno_id"], "empresa_id": empresa_id, "deleted_at": None},
        {"_id": 0, "nombre": 1, "hora_fin": 1, "duracion_horas": 1},
    )
    if not _is_turno_extensible(turno):
        return hoy.isoformat()

    # Comparar hora actual vs hora_fin del turno
    hora_fin_str = (turno.get("hora_fin") or "06:00")[:5]
    try:
        h, m = (hora_fin_str.split(":") + ["0"])[:2]
        cierre = now_local.replace(hour=int(h), minute=int(m), second=0, microsecond=0)
    except Exception:
        cierre = now_local.replace(hour=6, minute=0, second=0, microsecond=0)

    # Si AÚN no pasamos la hora de cierre → seguimos operativamente en AYER.
    if now_local <= cierre:
        return ayer
    return hoy.isoformat()
