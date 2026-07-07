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
from tz_utils import get_tenant_tz, now_in_tenant


stats_router = APIRouter(prefix="/api/v1")

# 5 minutes matches the live-map window so the dashboard "GPS activos"
# tile and the Mapa GPS panel always agree.
GPS_ACTIVE_WINDOW_MIN = 5


def _scope(user: CurrentUser, base: dict | None = None) -> dict:
    q = dict(base or {})
    q.setdefault("deleted_at", None)
    if user.role != "super_admin":
        q["empresa_id"] = user.empresa_id
    if user.role == "cliente" and user.cliente_id:
        q["cliente_id"] = user.cliente_id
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
    # IMPORTANT — the operational "today" must be computed in the
    # tenant's local timezone, not UTC. Otherwise officers in Panama
    # (UTC-5) creating an asignación at 8 PM local will store
    # fecha="2026-06-10" while the dashboard, computing UTC today
    # at "2026-06-11", will not count it (and a "tomorrow" assignment
    # would falsely appear). For super_admin (cross-tenant by design)
    # we fall back to UTC since there is no single tenant tz.
    if user.role != "super_admin" and user.empresa_id:
        tz = await get_tenant_tz(db, user.empresa_id)
        today_iso = now_in_tenant(tz).date().isoformat()
    else:
        today_iso = now.date().isoformat()
    # 12-hour rolling window for "Incidencias totales" — the user only
    # wants to surface very recent incidents on the dashboard tile.
    cutoff_12h = now - timedelta(hours=12)

    # Today's window in the TENANT's local timezone, expressed as UTC
    # ISO strings so we can range-filter traslados.fecha (stored as
    # ISO-8601 UTC). 00:00:00 → 23:59:59.999 local time, converted to
    # UTC. For super_admin (cross-tenant) we fall back to UTC midnight.
    if user.role != "super_admin" and user.empresa_id:
        tz_loc = await get_tenant_tz(db, user.empresa_id)
        local_now = now_in_tenant(tz_loc)
        day_start_local = local_now.replace(hour=0, minute=0, second=0, microsecond=0)
        day_end_local = local_now.replace(hour=23, minute=59, second=59, microsecond=999000)
        day_start_iso = day_start_local.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")
        day_end_iso = day_end_local.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")
    else:
        day_start_iso = now.replace(hour=0, minute=0, second=0, microsecond=0).isoformat().replace("+00:00", "Z")
        day_end_iso = now.replace(hour=23, minute=59, second=59, microsecond=999000).isoformat().replace("+00:00", "Z")

    async def count(col: str, extra: dict | None = None) -> int:
        return await db[col].count_documents(_scope(user, extra))

    out = {
        "empresas_activas": await db.empresas.count_documents({"deleted_at": None, "estado": "activo"}),
        "clientes": await count("clientes", {"habilitado": True}),
        "objetivos": await count("objetivos", {"habilitado": True}),
        "puestos": await count("puestos", {"habilitado": True}),
        # Empleados: todos los roles del tenant excepto super_admin (que es
        # cross-tenant). Coherente con GET /api/v1/empleados.
        "empleados": await count("usuarios", {"role": {"$ne": "super_admin"}, "is_active": True}),
        # Incidencias totales (dashboard tile): rolling 12-hour window
        # only. The user wants the tile to reflect "what's happening now"
        # rather than an all-time count. Historic incidents are still
        # accessible through the Incidencias list with date filters.
        "incidencias_total": await count("incidencias", {"created_at": {"$gte": cutoff_12h}}),
        "incidencias_hoy": await count("incidencias", {"fecha_operativa": today_iso}),
        "capacitaciones": await count("capacitaciones", {"habilitado": True}),
        "oficiales_activos": await count("usuarios", {"role": "agente_seguridad", "is_active": True}),
        "supervisores": await count("usuarios", {"role": "supervisor", "is_active": True}),
        # Asignaciones vigentes hoy: rango fecha <= today <= fecha_fin.
        # Soporta legacy sin fecha_fin (cae a fecha == today).
        "asignaciones_hoy": await count("asignaciones", {
            "habilitado": True,
            "fecha": {"$lte": today_iso},
            "$or": [
                {"fecha_fin": {"$gte": today_iso}},
                {"fecha_fin": {"$in": [None, ""]}, "fecha": today_iso},
            ],
        }),
        "armas_total": await count("armas"),
        "armas_disponibles": await count("armas", {"estado": "disponible"}),
        "armas_asignadas": await count("armas", {"estado": "asignada"}),
        "nylon_total": await count("nylon"),
        # Only traslados in TODAY (tenant local 00:00:00 → 23:59:59) AND
        # in active estados (programado or en_ruta). Finalizados,
        # cancelados, incidentes, or scheduled for other days are
        # excluded from this "live operations" tile.
        "traslados_activos": await count("traslados", {
            "estado": {"$in": ["programado", "en_ruta"]},
            "fecha": {"$gte": day_start_iso, "$lte": day_end_iso},
        }),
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
    # RRHH / Catálogos básicos — habilitados para los dashboards dinámicos.
    out["cargos"] = await count("cargos", {"habilitado": True})
    out["turnos"] = await count("turnos", {"habilitado": True})
    out["vendedores"] = await count("vendedores", {"habilitado": True})
    out["nylon"] = out.get("nylon_total", 0)
    out["clientes"] = await count("clientes", {"habilitado": True})
    out["objetivos"] = await count("objetivos", {"habilitado": True})
    # Cámaras dañadas (banner + KPI; el helper aplica scope cliente_id).
    try:
        from camaras_routes import count_camaras_danadas
        cli = user.cliente_id if user.role == "cliente" else None
        out["camaras_danadas"] = await count_camaras_danadas(db, user.empresa_id, cli)
    except Exception:
        out["camaras_danadas"] = 0

    # Puestos sin asignación hoy — distinct puesto_id with an asignación
    # today; the difference vs. enabled puestos is the "uncovered" count.
    # Same logic as `/dashboard/notifications` to keep the two endpoints
    # consistent. Cliente role is auto-scoped via _scope().
    assigned_puesto_ids = await db.asignaciones.distinct(
        "puesto_id",
        _scope(user, {
            "fecha": {"$lte": today_iso},
            "$or": [
                {"fecha_fin": {"$gte": today_iso}},
                {"fecha_fin": {"$in": [None, ""]}, "fecha": today_iso},
            ],
            "habilitado": True,
            "puesto_id": {"$ne": None},
        }),
    )
    out["puestos_sin_asignacion_hoy"] = max(out["puestos"] - len(assigned_puesto_ids), 0)
    return out


# ======================================================================
# DASHBOARD NOTIFICATIONS — banners for the admin home screen.
# Thresholds (fixed): capacitaciones vencidas, ≤7 días, ≤30 días.
# Plus: pánico activo + asignaciones faltantes hoy.
# ======================================================================
@stats_router.get("/dashboard/notifications")
async def dashboard_notifications(
    request: Request,
    user: CurrentUser = Depends(get_current_user),
) -> Dict[str, Any]:
    db = request.app.state.db
    today = datetime.now(timezone.utc).date()
    today_iso = today.isoformat()
    in_7 = (today + timedelta(days=7)).isoformat()
    in_30 = (today + timedelta(days=30)).isoformat()

    # SIX SIGMA — Uso del helper canónico `_scope` (usado en todo el
    # módulo) para incluir el sub-scope cliente_id. Los counts previos
    # filtraban solo por empresa_id → un usuario cliente veía los totales
    # del tenant completo (capacitaciones, pánico, puestos, armas, DAEM,
    # acreditaciones). Ahora se limitan a su cliente_id cuando aplica.
    scope: dict = _scope(user)

    # --- Capacitaciones ---
    cap_scope = {**scope, "habilitado": True, "fecha_vencimiento": {"$ne": None}}
    cap_vencidas = await db.capacitaciones.count_documents(
        {**cap_scope, "fecha_vencimiento": {"$lt": today_iso}}
    )
    cap_7 = await db.capacitaciones.count_documents(
        {**cap_scope, "fecha_vencimiento": {"$gte": today_iso, "$lte": in_7}}
    )
    cap_30 = await db.capacitaciones.count_documents(
        {**cap_scope, "fecha_vencimiento": {"$gt": in_7, "$lte": in_30}}
    )

    # --- Alertas de pánico activas (no atendidas) ---
    panic_activas = await db.alertas_panico.count_documents({**scope, "estado": "activa"})

    # --- Asignaciones faltantes hoy: puestos habilitados sin asignación de hoy ---
    # Use DISTINCT puesto_id so the math stays correct even when multiple
    # asignaciones (different shifts) land on the same puesto on the same
    # day. Previously the simple `puestos − count(asignaciones)` would
    # produce a negative number (clamped to 0) on rotation days, masking
    # actually-uncovered puestos.
    puestos_habilitados = await db.puestos.count_documents({**scope, "habilitado": True})
    assigned_puesto_ids = await db.asignaciones.distinct(
        "puesto_id",
        {
            **scope,
            "fecha": {"$lte": today_iso},
            "$or": [
                {"fecha_fin": {"$gte": today_iso}},
                {"fecha_fin": {"$in": [None, ""]}, "fecha": today_iso},
            ],
            "habilitado": True,
            "puesto_id": {"$ne": None},
        },
    )
    puestos_sin_asignacion = max(puestos_habilitados - len(assigned_puesto_ids), 0)

    # --- Portaciones de armas por vencer ---
    arma_scope = {**scope, "habilitado": True, "fecha_vencimiento_portacion": {"$ne": None}}
    portaciones_vencidas = await db.armas.count_documents(
        {**arma_scope, "fecha_vencimiento_portacion": {"$lt": today_iso}}
    )
    portaciones_30d = await db.armas.count_documents(
        {**arma_scope, "fecha_vencimiento_portacion": {"$gte": today_iso, "$lte": in_30}}
    )

    # --- DAEM por vencer (solo empleados activos con daem=true y fecha) ---
    daem_scope = {
        **scope,
        "is_active": True,
        "daem": True,
        "daem_fecha_vencimiento": {"$ne": None},
    }
    daem_vencidas = await db.usuarios.count_documents(
        {**daem_scope, "daem_fecha_vencimiento": {"$lt": today_iso}}
    )
    daem_30d = await db.usuarios.count_documents(
        {**daem_scope, "daem_fecha_vencimiento": {"$gte": today_iso, "$lte": in_30}}
    )

    # --- Acreditación por vencer (mismo patrón que DAEM) ---
    acr_scope = {
        **scope,
        "is_active": True,
        "acreditacion": True,
        "acreditacion_fecha_vencimiento": {"$ne": None},
    }
    acreditacion_vencidas = await db.usuarios.count_documents(
        {**acr_scope, "acreditacion_fecha_vencimiento": {"$lt": today_iso}}
    )
    acreditacion_30d = await db.usuarios.count_documents(
        {**acr_scope, "acreditacion_fecha_vencimiento": {"$gte": today_iso, "$lte": in_30}}
    )

    # Cámaras dañadas — banner con borde rojo en el dashboard
    from camaras_routes import count_camaras_danadas
    cli = user.cliente_id if user.role == "cliente" else None
    camaras_danadas = await count_camaras_danadas(db, user.empresa_id, cli)

    return {
        "capacitaciones_vencidas": cap_vencidas,
        "capacitaciones_7d": cap_7,
        "capacitaciones_30d": cap_30,
        "panico_activas": panic_activas,
        "puestos_sin_asignacion_hoy": puestos_sin_asignacion,
        "portaciones_vencidas": portaciones_vencidas,
        "portaciones_30d": portaciones_30d,
        "daem_vencidas": daem_vencidas,
        "daem_30d": daem_30d,
        "acreditacion_vencidas": acreditacion_vencidas,
        "acreditacion_30d": acreditacion_30d,
        "camaras_danadas": camaras_danadas,
    }
