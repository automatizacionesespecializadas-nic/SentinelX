"""Sentinel X — Exports · Bajas de empleados (.xlsx + .pdf)."""
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, Depends, Query, Request
from openpyxl import Workbook
from reportlab.lib.units import mm

from auth import CurrentUser, get_current_user, require_roles
from permisos_routes import enforce_perm
from tz_utils import get_tenant_tz, now_in_tenant

from ._common import (
    ADMIN_ROLES, _xlsx_response, _style_header, _autosize,
)
from ._pdf import _build_pdf
from ._query import _resolve_branding

router = APIRouter()

MOTIVO_LABELS = {
    "despido": "Despido",
    "renuncia": "Renuncia",
    "abandono": "Abandono",
    "maternidad": "Maternidad",
    "fin_de_contrato": "Fin de contrato",
    "jubilacion": "Jubilación",
    "fallecimiento": "Fallecimiento",
    "otro": "Otro",
}


async def _query_bajas(db, user, desde, hasta, motivo, incluir_reactivadas):
    q: Dict[str, Any] = {"deleted_at": None}
    if user.role != "super_admin":
        q["empresa_id"] = user.empresa_id
    if motivo:
        q["motivo"] = motivo.lower()
    if not incluir_reactivadas:
        q["reactivado_at"] = None
    if desde or hasta:
        rng: dict = {}
        if desde:
            rng["$gte"] = desde
        if hasta:
            rng["$lte"] = hasta
        q["fecha_baja"] = rng
    return [
        d async for d in db.bajas_empleados.find(q, {"_id": 0}).sort("fecha_baja", -1).limit(5000)
    ]


@router.get("/bajas.xlsx")
async def export_bajas_xlsx(
    request: Request,
    desde: Optional[str] = Query(None),
    hasta: Optional[str] = Query(None),
    motivo: Optional[str] = Query(None),
    incluir_reactivadas: bool = Query(True),
    user: CurrentUser = Depends(get_current_user),
):
    await enforce_perm(request.app.state.db, user, "empleados", "export")
    db = request.app.state.db
    rows = await _query_bajas(db, user, desde, hasta, motivo, incluir_reactivadas)

    wb = Workbook()
    ws = wb.active
    ws.title = "Bajas"
    headers = [
        "Fecha de baja", "Código", "Empleado", "Cargo", "Motivo",
        "Descripción", "Registrado por", "Reactivado", "Fecha reactivación",
        "Reactivado por", "Nota reactivación",
    ]
    ws.append(headers)
    for r in rows:
        reactivado_dt = r.get("reactivado_at")
        if isinstance(reactivado_dt, datetime):
            reactivado_dt_s = reactivado_dt.astimezone(timezone.utc).date().isoformat()
        else:
            reactivado_dt_s = ""
        ws.append([
            r.get("fecha_baja", ""),
            r.get("empleado_codigo", "") or "",
            r.get("empleado_nombre", "") or "",
            r.get("cargo_nombre", "") or "",
            MOTIVO_LABELS.get(r.get("motivo", ""), r.get("motivo", "")),
            r.get("descripcion", "") or "",
            r.get("registrado_por_nombre", "") or "",
            "Sí" if r.get("reactivado_at") else "No",
            reactivado_dt_s,
            r.get("reactivado_por_nombre", "") or "",
            r.get("reactivado_motivo", "") or "",
        ])
    _style_header(ws, len(headers))
    _autosize(ws, headers)
    fname_range = f"{desde or 'inicio'}_{hasta or 'hoy'}"
    return _xlsx_response(wb, f"bajas_{fname_range}.xlsx")


@router.get("/bajas.pdf")
async def export_bajas_pdf(
    request: Request,
    desde: Optional[str] = Query(None),
    hasta: Optional[str] = Query(None),
    motivo: Optional[str] = Query(None),
    incluir_reactivadas: bool = Query(True),
    user: CurrentUser = Depends(get_current_user),
):
    db = request.app.state.db
    await enforce_perm(db, user, "empleados", "export")
    rows = await _query_bajas(db, user, desde, hasta, motivo, incluir_reactivadas)

    empresa_nombre, empresa_logo, _, _, _ = await _resolve_branding(db, user, None, None)
    tz = await get_tenant_tz(db, user.empresa_id) if user.role != "super_admin" else timezone.utc
    tz_name = getattr(tz, "key", None) or str(tz)
    gen_local = now_in_tenant(tz)
    gen_ts = gen_local.strftime("%Y-%m-%d %H:%M:%S")

    headers = ["Fecha", "Código", "Empleado", "Cargo", "Motivo", "Descripción", "Registrado por", "Estado"]
    rows_data: List[List[Any]] = []
    for r in rows:
        reactivado = bool(r.get("reactivado_at"))
        estado = "Reactivado" if reactivado else "Baja activa"
        rows_data.append([
            r.get("fecha_baja", ""),
            r.get("empleado_codigo", "") or "—",
            r.get("empleado_nombre", "") or "—",
            r.get("cargo_nombre", "") or "—",
            MOTIVO_LABELS.get(r.get("motivo", ""), r.get("motivo", "")),
            (r.get("descripcion", "") or "—")[:200],
            r.get("registrado_por_nombre", "") or "—",
            estado,
        ])

    col_widths = [22 * mm, 16 * mm, 38 * mm, 28 * mm, 26 * mm, 60 * mm, 32 * mm, 22 * mm]
    fname_range = f"{desde or 'inicio'}_{hasta or 'hoy'}"
    return _build_pdf(
        title="Bajas de Empleados",
        empresa_nombre=empresa_nombre,
        empresa_logo=empresa_logo,
        cliente_nombre="Todos los clientes",
        cliente_logo=None,
        objetivo_nombre=None,
        personal_rows=[],
        start=desde or "—",
        end=hasta or "—",
        tz_name=tz_name,
        gen_ts=gen_ts,
        headers=headers,
        rows_data=rows_data,
        col_widths=col_widths,
        filename=f"bajas_{fname_range}.pdf",
    )
