"""Sentinel X — Dashboard stats aggregator.
Returns real KPI counts for the dashboard overview cards.

Notes
-----
- `rondines_hoy` reads from the **session-based** collection
  `rondines_sesiones` (the legacy `rondines` collection is stale data
  from the pre-refactor model and is no longer written to).
- `gps_activos` uses the same logic as `GET /gps/active`: latest event
  per officer in the last 5 minutes, excluding officers whose latest
  event is an `off` marker (so toggling GPS off in the mobile app
  removes them from this count immediately).
"""
from datetime import datetime, timedelta, timezone
from typing import Dict, Any

from fastapi import APIRouter, Depends, Request

from auth import CurrentUser, get_current_user


stats_router = APIRouter(prefix="/api/v1")

# 5 minutes matches the live-map window so the dashboard "GPS activos"
# tile and the Mapa GPS panel always agree.
GPS_ACTIVE_WINDOW_MIN = 5


def _scope(user: CurrentUser, base: dict | None = None) -> dict:
    q = dict(base or {})
    q.setdefault("deleted_at", None)
    if user.role != "super_admin":
        q["empresa_id"] = user.empresa_id
    return q


async def _gps_active_count(db, user: CurrentUser) -> int:
    """Latest event per officer in the last N minutes — exclude offs."""
    cutoff = datetime.now(timezone.utc) - timedelta(minutes=GPS_ACTIVE_WINDOW_MIN)
    match: Dict[str, Any] = {"timestamp": {"$gte": cutoff}}
    if user.role != "super_admin":
        match["empresa_id"] = user.empresa_id
    pipeline = [
        {"$match": match},
        {"$sort": {"timestamp": -1}},
        {"$group": {"_id": "$user_id", "last": {"$first": "$$ROOT"}}},
        {"$match": {"last.off": {"$ne": True}}},
        {"$count": "n"},
    ]
    async for row in db.gps_pings.aggregate(pipeline):
        return int(row.get("n") or 0)
    return 0


@stats_router.get("/dashboard/stats")
async def dashboard_stats(
    request: Request,
    user: CurrentUser = Depends(get_current_user),
) -> Dict[str, Any]:
    db = request.app.state.db
    now = datetime.now(timezone.utc)
    today_iso = now.date().isoformat()

    async def count(col: str, extra: dict | None = None) -> int:
        return await db[col].count_documents(_scope(user, extra))

    out = {
        "empresas_activas": await db.empresas.count_documents({"deleted_at": None, "estado": "activo"}),
        "clientes": await count("clientes", {"habilitado": True}),
        "objetivos": await count("objetivos", {"habilitado": True}),
        "puestos": await count("puestos", {"habilitado": True}),
        "empleados": await count("usuarios", {"role": {"$in": ["agente_seguridad", "supervisor"]}, "is_active": True}),
        "incidencias_total": await count("incidencias"),
        "incidencias_hoy": await count("incidencias", {"fecha_operativa": today_iso}),
        "capacitaciones": await count("capacitaciones", {"habilitado": True}),
        "oficiales_activos": await count("usuarios", {"role": "agente_seguridad", "is_active": True}),
        "supervisores": await count("usuarios", {"role": "supervisor", "is_active": True}),
        "asignaciones_hoy": await count("asignaciones", {"fecha": today_iso, "habilitado": True}),
        "armas_total": await count("armas"),
        "armas_disponibles": await count("armas", {"estado": "disponible"}),
        "armas_asignadas": await count("armas", {"estado": "asignada"}),
        "nylon_total": await count("nylon"),
        "traslados_activos": await count("traslados", {"estado": {"$in": ["programado", "en_ruta"]}}),
        "bitacora_hoy": await count("bitacora", {"fecha_operativa": today_iso}),
        # Session-based patrols (post-refactor). The legacy `rondines`
        # collection is not written to anymore — keep this in sync with
        # the Rondines module / live panel.
        "rondines_hoy": await count("rondines_sesiones", {"fecha_operativa": today_iso}),
        "produccion_hoy": await count("produccion", {"fecha_operativa": today_iso}),
        "mortandad_hoy": await count("mortandad", {"fecha_operativa": today_iso}),
        "alertas_activas": await count("alertas_panico", {"estado": "activa"}),
        "alertas_total": await count("alertas_panico"),
    }
    out["gps_activos"] = await _gps_active_count(db, user)
    out["usuarios_totales"] = await count("usuarios", {"is_active": True})
    return out
