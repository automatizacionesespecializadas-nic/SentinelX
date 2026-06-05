"""Sentinel X — Executive analytics (Fase 6).
Time-series, top-N rankings, and heat-map matrices for the executive dashboard.
All endpoints are tenant-isolated except for super_admin.

Timezone: all "today" computations and heatmap day/hour bucketing are done in
the tenant's local timezone (empresas.timezone). Falls back to America/Panama.
"""
from datetime import datetime, timedelta, timezone, date
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, Depends, HTTPException, Query, Request

from auth import CurrentUser, get_current_user
from tz_utils import get_tenant_tz, now_in_tenant


exec_router = APIRouter(prefix="/api/v1/exec")


VALID_METRICS = {
    "bitacora": ("bitacora", "fecha_operativa"),
    "rondines": ("rondines_sesiones", "fecha_operativa"),
    "incidencias": ("incidencias", "fecha_operativa"),
    "alertas": ("alertas_panico", "created_at"),
    "asignaciones": ("asignaciones", "fecha"),
    "produccion": ("produccion", "fecha_operativa"),
    "mortandad": ("mortandad", "fecha_operativa"),
    "traslados": ("traslados", "fecha"),
}


def _scope(user: CurrentUser, base: Dict[str, Any] | None = None) -> Dict[str, Any]:
    q = dict(base or {})
    q.setdefault("deleted_at", None)
    if user.role != "super_admin":
        q["empresa_id"] = user.empresa_id
    # role=cliente: hard-scope to the linked cliente_id (multi-tenant safety).
    if user.role == "cliente" and user.cliente_id:
        q["cliente_id"] = user.cliente_id
    return q


def _date_iso(d: datetime) -> str:
    return d.date().isoformat()


async def _resolve_objetivo_ids_for_cliente(db, user: CurrentUser, cliente_id: str) -> List[str]:
    """Lookup all objetivo_ids belonging to a cliente (tenant-scoped)."""
    if not cliente_id:
        return []
    cursor = db.objetivos.find(_scope(user, {"cliente_id": cliente_id}), {"_id": 0, "id": 1})
    return [d["id"] async for d in cursor]


async def _apply_dim_filters(
    db,
    user: CurrentUser,
    q: Dict[str, Any],
    cliente_id: str | None,
    objetivo_id: str | None,
) -> Dict[str, Any]:
    """Augment a Mongo query with cliente/objetivo dimensional filters.
    Cliente filter resolves to `objetivo_id $in [list]` for collections that
    don't snapshot cliente_id. Objetivo filter takes precedence.
    """
    if objetivo_id:
        q["objetivo_id"] = objetivo_id
        return q
    if cliente_id:
        # Some collections store cliente_id directly (e.g. bitacora), but we
        # filter via objetivo_id to support all collections uniformly.
        ids = await _resolve_objetivo_ids_for_cliente(db, user, cliente_id)
        if not ids:
            # No objetivos for this cliente -> force empty result set.
            q["objetivo_id"] = "__none__"
        else:
            q["objetivo_id"] = {"$in": ids}
    return q


def _resolve_window(
    desde: str | None,
    hasta: str | None,
    days: int,
    today: date,
) -> tuple[str, str, List[str]]:
    """Return (start_iso, end_iso, labels). If desde/hasta provided, use them;
    otherwise derive a `days`-long window ending today.
    labels is the list of ISO dates between start and end inclusive (capped at 90).
    """
    if desde and hasta:
        start_iso, end_iso = desde, hasta
    elif desde and not hasta:
        start_iso, end_iso = desde, today.isoformat()
    else:
        start_iso = (today - timedelta(days=days - 1)).isoformat()
        end_iso = today.isoformat()
    # Build labels (capped to 90 to keep responses small)
    try:
        d0 = datetime.fromisoformat(start_iso).date()
        d1 = datetime.fromisoformat(end_iso).date()
    except Exception:
        d0 = today - timedelta(days=days - 1)
        d1 = today
    if d1 < d0:
        d0, d1 = d1, d0
    n = min((d1 - d0).days + 1, 90)
    labels = [(d0 + timedelta(days=i)).isoformat() for i in range(n)]
    return start_iso, end_iso, labels


@exec_router.get("/timeseries")
async def timeseries(
    request: Request,
    metric: str = Query("bitacora"),
    days: int = Query(14, ge=1, le=90),
    desde: Optional[str] = Query(None, description="YYYY-MM-DD"),
    hasta: Optional[str] = Query(None, description="YYYY-MM-DD"),
    cliente_id: Optional[str] = Query(None),
    objetivo_id: Optional[str] = Query(None),
    user: CurrentUser = Depends(get_current_user),
) -> Dict[str, Any]:
    if metric not in VALID_METRICS:
        raise HTTPException(status_code=400, detail=f"métrica inválida: {metric}")
    col, date_field = VALID_METRICS[metric]
    db = request.app.state.db
    tz = await get_tenant_tz(db, user.empresa_id) if user.empresa_id else None

    # Compute "today" in tenant local time so day buckets align with what the
    # user sees on the wall clock.
    today_dt = now_in_tenant(tz) if tz else datetime.now(timezone.utc)
    today = today_dt.date()
    start_iso, end_iso, labels = _resolve_window(desde, hasta, days, today)

    # Pre-fill
    values_map: Dict[str, int] = {d: 0 for d in labels}

    if date_field == "created_at":
        # datetime field — group by date in tenant timezone
        try:
            lo_dt = datetime.fromisoformat(start_iso).replace(tzinfo=timezone.utc)
            hi_dt = datetime.fromisoformat(end_iso).replace(tzinfo=timezone.utc) + timedelta(days=1)
        except Exception:
            lo_dt = datetime.now(timezone.utc) - timedelta(days=days + 1)
            hi_dt = datetime.now(timezone.utc)
        match = _scope(user, {date_field: {"$gte": lo_dt, "$lt": hi_dt}})
        await _apply_dim_filters(db, user, match, cliente_id, objetivo_id)
        tz_str = str(tz) if tz else "UTC"
        pipeline = [
            {"$match": match},
            {"$group": {
                "_id": {
                    "$dateToString": {"format": "%Y-%m-%d", "date": f"${date_field}", "timezone": tz_str},
                },
                "count": {"$sum": 1},
            }},
        ]
    else:
        # ISO string field (YYYY-MM-DD) — already operational date
        match = _scope(user, {date_field: {"$gte": start_iso, "$lte": end_iso}})
        await _apply_dim_filters(db, user, match, cliente_id, objetivo_id)
        pipeline = [
            {"$match": match},
            {"$group": {"_id": f"${date_field}", "count": {"$sum": 1}}},
        ]

    async for doc in db[col].aggregate(pipeline):
        key = doc.get("_id")
        if key in values_map:
            values_map[key] = doc["count"]

    values = [values_map[d] for d in labels]
    total = sum(values)
    return {"metric": metric, "days": days, "desde": start_iso, "hasta": end_iso,
            "labels": labels, "values": values, "total": total}


@exec_router.get("/top")
async def top_n(
    request: Request,
    metric: str = Query("bitacora"),
    dim: str = Query("objetivo", pattern="^(objetivo|oficial|cliente)$"),
    days: int = Query(30, ge=1, le=180),
    desde: Optional[str] = Query(None),
    hasta: Optional[str] = Query(None),
    cliente_id: Optional[str] = Query(None),
    objetivo_id: Optional[str] = Query(None),
    limit: int = Query(5, ge=1, le=50),
    user: CurrentUser = Depends(get_current_user),
) -> Dict[str, Any]:
    if metric not in VALID_METRICS:
        raise HTTPException(status_code=400, detail="métrica inválida")
    col, date_field = VALID_METRICS[metric]
    db = request.app.state.db
    tz = await get_tenant_tz(db, user.empresa_id) if user.empresa_id else None

    today = (now_in_tenant(tz) if tz else datetime.now(timezone.utc)).date()
    start_iso, end_iso, _ = _resolve_window(desde, hasta, days, today)

    group_field = {
        "objetivo": "$objetivo_id",
        "oficial": "$oficial_id",
        "cliente": "$cliente_id",
    }[dim]

    if date_field == "created_at":
        try:
            lo_dt = datetime.fromisoformat(start_iso).replace(tzinfo=timezone.utc)
            hi_dt = datetime.fromisoformat(end_iso).replace(tzinfo=timezone.utc) + timedelta(days=1)
        except Exception:
            lo_dt = datetime.now(timezone.utc) - timedelta(days=days)
            hi_dt = datetime.now(timezone.utc)
        match = _scope(user, {date_field: {"$gte": lo_dt, "$lt": hi_dt}})
    else:
        match = _scope(user, {date_field: {"$gte": start_iso, "$lte": end_iso}})
    await _apply_dim_filters(db, user, match, cliente_id, objetivo_id)

    pipeline = [
        {"$match": match},
        {"$group": {"_id": group_field, "count": {"$sum": 1}}},
        {"$sort": {"count": -1}},
        {"$limit": limit},
    ]
    raw = [doc async for doc in db[col].aggregate(pipeline)]

    # Enrich names
    items = []
    target_col = {"objetivo": "objetivos", "oficial": "usuarios", "cliente": "clientes"}[dim]
    for r in raw:
        if not r["_id"]:
            continue
        ref = await db[target_col].find_one({"id": r["_id"]}, {"_id": 0, "nombre": 1})
        items.append({
            "id": r["_id"],
            "nombre": (ref or {}).get("nombre", "(sin nombre)"),
            "count": r["count"],
        })
    return {"metric": metric, "dim": dim, "days": days, "items": items}


@exec_router.get("/heatmap")
async def heatmap(
    request: Request,
    metric: str = Query("alertas"),
    days: int = Query(14, ge=1, le=60),
    desde: Optional[str] = Query(None),
    hasta: Optional[str] = Query(None),
    cliente_id: Optional[str] = Query(None),
    objetivo_id: Optional[str] = Query(None),
    user: CurrentUser = Depends(get_current_user),
) -> Dict[str, Any]:
    """Returns 7x24 matrix (day-of-week x hour). 0=Mon..6=Sun.
    Day and hour are bucketed in the tenant's local timezone so that
    "9 AM Monday" matches what the user perceives, not UTC.
    """
    if metric not in VALID_METRICS:
        raise HTTPException(status_code=400, detail="métrica inválida")
    col, date_field = VALID_METRICS[metric]
    db = request.app.state.db
    tz = await get_tenant_tz(db, user.empresa_id) if user.empresa_id else None
    today = (now_in_tenant(tz) if tz else datetime.now(timezone.utc)).date()
    start_iso, end_iso, _ = _resolve_window(desde, hasta, days, today)

    matrix = [[0 for _ in range(24)] for _ in range(7)]
    try:
        lo_dt = datetime.fromisoformat(start_iso).replace(tzinfo=timezone.utc)
        hi_dt = datetime.fromisoformat(end_iso).replace(tzinfo=timezone.utc) + timedelta(days=1)
    except Exception:
        lo_dt = datetime.now(timezone.utc) - timedelta(days=days)
        hi_dt = datetime.now(timezone.utc)

    def _bucket(dt: datetime):
        if isinstance(dt, str):
            try:
                dt = datetime.fromisoformat(dt)
            except Exception:
                return None
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        if tz:
            dt = dt.astimezone(tz)
        return dt

    # Always bucket by created_at for consistency with ISO-date-only collections.
    time_field = date_field if date_field == "created_at" else "created_at"
    match = _scope(user, {time_field: {"$gte": lo_dt, "$lt": hi_dt}})
    await _apply_dim_filters(db, user, match, cliente_id, objetivo_id)
    cursor = db[col].find(match, {"_id": 0, time_field: 1})
    async for doc in cursor:
        dt = _bucket(doc.get(time_field))
        if not dt:
            continue
        matrix[dt.weekday()][dt.hour] += 1

    days_labels = ["Lun", "Mar", "Mié", "Jue", "Vie", "Sáb", "Dom"]
    return {"metric": metric, "days": days, "days_labels": days_labels, "matrix": matrix}


@exec_router.get("/kpi-trend")
async def kpi_trend(
    request: Request,
    days: int = Query(7, ge=1, le=60),
    desde: Optional[str] = Query(None),
    hasta: Optional[str] = Query(None),
    cliente_id: Optional[str] = Query(None),
    objetivo_id: Optional[str] = Query(None),
    user: CurrentUser = Depends(get_current_user),
) -> Dict[str, Any]:
    """Compares this period vs previous period for key KPIs. Returns deltas."""
    db = request.app.state.db
    tz = await get_tenant_tz(db, user.empresa_id) if user.empresa_id else None
    today = (now_in_tenant(tz) if tz else datetime.now(timezone.utc)).date()
    period_start, period_end, _ = _resolve_window(desde, hasta, days, today)
    # Derive the previous comparable window of the same size
    try:
        d0 = datetime.fromisoformat(period_start).date()
        d1 = datetime.fromisoformat(period_end).date()
        span_days = (d1 - d0).days + 1
        prev_d1 = d0 - timedelta(days=1)
        prev_d0 = prev_d1 - timedelta(days=span_days - 1)
        prev_start = prev_d0.isoformat()
        prev_end = prev_d1.isoformat()
    except Exception:
        span_days = days
        prev_start = (today - timedelta(days=2 * days - 1)).isoformat()
        prev_end = (today - timedelta(days=days)).isoformat()

    async def cnt(col: str, field: str, lo: str, hi: str):
        q = _scope(user, {field: {"$gte": lo, "$lte": hi}})
        await _apply_dim_filters(db, user, q, cliente_id, objetivo_id)
        return await db[col].count_documents(q)

    async def cnt_dt(col: str, lo: datetime, hi: datetime):
        q = _scope(user, {"created_at": {"$gte": lo, "$lt": hi}})
        await _apply_dim_filters(db, user, q, cliente_id, objetivo_id)
        return await db[col].count_documents(q)

    # Convert ISO windows to datetimes for created_at-based metrics
    p_lo = datetime.fromisoformat(period_start).replace(tzinfo=timezone.utc)
    p_hi = datetime.fromisoformat(period_end).replace(tzinfo=timezone.utc) + timedelta(days=1)
    prev_lo = datetime.fromisoformat(prev_start).replace(tzinfo=timezone.utc)
    prev_hi = datetime.fromisoformat(prev_end).replace(tzinfo=timezone.utc) + timedelta(days=1)

    kpis = {}
    for label, col, field in [
        ("bitacora", "bitacora", "fecha_operativa"),
        ("rondines", "rondines_sesiones", "fecha_operativa"),
        ("incidencias", "incidencias", "fecha_operativa"),
        ("asignaciones", "asignaciones", "fecha"),
    ]:
        curr = await cnt(col, field, period_start, period_end)
        prev = await cnt(col, field, prev_start, prev_end)
        kpis[label] = {"current": curr, "previous": prev,
                      "delta_pct": round(((curr - prev) / prev) * 100, 1) if prev else None}

    curr_a = await cnt_dt("alertas_panico", p_lo, p_hi)
    prev_a = await cnt_dt("alertas_panico", prev_lo, prev_hi)
    kpis["alertas"] = {"current": curr_a, "previous": prev_a,
                       "delta_pct": round(((curr_a - prev_a) / prev_a) * 100, 1) if prev_a else None}
    return {"days": days, "desde": period_start, "hasta": period_end, "kpis": kpis}
