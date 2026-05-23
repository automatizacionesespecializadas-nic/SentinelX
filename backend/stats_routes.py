"""Sentinel X — Dashboard stats aggregator (Fase 5.5 — quick fix).
Returns real KPI counts for the dashboard overview cards.
"""
from datetime import datetime, timedelta, timezone
from typing import Dict, Any

from fastapi import APIRouter, Depends, Request

from auth import CurrentUser, get_current_user


stats_router = APIRouter(prefix="/api/v1")


def _scope(user: CurrentUser, base: dict | None = None) -> dict:
    q = dict(base or {})
    q.setdefault("deleted_at", None)
    if user.role != "super_admin":
        q["empresa_id"] = user.empresa_id
    return q


@stats_router.get("/dashboard/stats")
async def dashboard_stats(
    request: Request,
    user: CurrentUser = Depends(get_current_user),
) -> Dict[str, Any]:
    db = request.app.state.db
    now = datetime.now(timezone.utc)
    cutoff_gps = now - timedelta(minutes=15)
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
        "rondines_hoy": await count("rondines", {"fecha_operativa": today_iso}),
        "produccion_hoy": await count("produccion", {"fecha_operativa": today_iso}),
        "mortandad_hoy": await count("mortandad", {"fecha_operativa": today_iso}),
        "alertas_activas": await count("alertas_panico", {"estado": "activa"}),
        "alertas_total": await count("alertas_panico"),
    }
    # GPS activos: distinct users con ping reciente
    gps_match = {"timestamp": {"$gte": cutoff_gps}}
    if user.role != "super_admin":
        gps_match["empresa_id"] = user.empresa_id
    gps_active = await db.gps_pings.distinct("user_id", gps_match)
    out["gps_activos"] = len(gps_active)
    out["usuarios_totales"] = await count("usuarios", {"is_active": True})
    return out
