"""Sentinel X — Exports · Rondines (.pdf + .xlsx)."""
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, Depends, Query, Request
from openpyxl import Workbook
from reportlab.lib.styles import getSampleStyleSheet
from reportlab.lib.units import mm
from reportlab.platypus import Paragraph

from auth import CurrentUser, get_current_user, require_roles
from permisos_routes import enforce_perm
from tz_utils import get_tenant_tz, now_in_tenant

from ._common import (
    ADMIN_ROLES, _scope, _resolve_range, _fmt_dt,
    _xlsx_response, _style_header, _autosize,
)
from ._pdf import _build_pdf
from ._query import _resolve_branding, _personal_assigned, _resolve_jornada

router = APIRouter()


@router.get("/rondines.pdf")
async def export_rondines_pdf(
    request: Request,
    days: int = Query(30, ge=1, le=180),
    desde: Optional[str] = Query(None),
    hasta: Optional[str] = Query(None),
    cliente_id: Optional[str] = Query(None),
    objetivo_id: Optional[str] = Query(None),
    user: CurrentUser = Depends(get_current_user),
):
    await enforce_perm(request.app.state.db, user, "bitacora", "export")
    db = request.app.state.db
    tz = await get_tenant_tz(db, user.empresa_id) if user.empresa_id else None
    start, end = _resolve_range(desde, hasta, days)
    q = _scope(user, {"fecha_operativa": {"$gte": start, "$lte": end}})
    if cliente_id:
        q["cliente_id"] = cliente_id
    if objetivo_id:
        q["objetivo_id"] = objetivo_id
    sesiones = [d async for d in db.rondines_sesiones.find(q, {"_id": 0}).sort("fecha_inicio", -1).limit(500)]

    obj_ids = list({s.get("objetivo_id") for s in sesiones if s.get("objetivo_id")})
    emp_ids = list({s.get("empleado_id") for s in sesiones if s.get("empleado_id")})
    pue_ids = list({s.get("puesto_id") for s in sesiones if s.get("puesto_id")})
    objetivos = {d["id"]: d["nombre"] async for d in db.objetivos.find({"id": {"$in": obj_ids}}, {"_id": 0, "id": 1, "nombre": 1})}
    oficiales = {d["id"]: d["nombre"] async for d in db.usuarios.find({"id": {"$in": emp_ids}}, {"_id": 0, "id": 1, "nombre": 1})}
    puestos = {d["id"]: d for d in [doc async for doc in db.puestos.find({"id": {"$in": pue_ids}, "deleted_at": None}, {"_id": 0})]}
    expected_per_puesto: Dict[str, int] = {}
    if pue_ids:
        async for p in db.puntos_control.aggregate([
            {"$match": {"puesto_id": {"$in": pue_ids}, "habilitado": True, "deleted_at": None}},
            {"$group": {"_id": "$puesto_id", "n": {"$sum": 1}}},
        ]):
            expected_per_puesto[p["_id"]] = int(p["n"])

    empresa_nombre, empresa_logo, cliente_nombre, cliente_logo, objetivo_nombre = await _resolve_branding(db, user, cliente_id, objetivo_id)
    personal_rows = await _personal_assigned(db, user, cliente_id, objetivo_id, start, end)
    jornada = await _resolve_jornada(db, user, cliente_id, objetivo_id, start, end)
    tz_name = str(tz) if tz else "UTC"
    gen_ts = (now_in_tenant(tz) if tz else datetime.now(timezone.utc)).strftime("%d/%m/%Y %H:%M:%S")
    styles = getSampleStyleSheet()

    rows_data: List[List[Any]] = []
    photo_blocks: List[Dict[str, Any]] = []
    for s in sesiones:
        fi_d, fi_t = _fmt_dt(s.get("fecha_inicio"), tz)
        if s.get("fecha_fin"):
            ff_d, ff_t = _fmt_dt(s.get("fecha_fin"), tz)
            fin_str = f"{ff_d} {ff_t}"
        else:
            fin_str = "En curso"
        puesto_doc = puestos.get(s.get("puesto_id") or "")
        puesto_name = puesto_doc.get("nombre") if puesto_doc else "—"
        oficial_name = oficiales.get(s.get("empleado_id"), "—")
        objetivo_name = objetivos.get(s.get("objetivo_id"), "—")
        leidos = s.get("puntos_leidos") or []
        total_leidos = len(leidos)
        expected = expected_per_puesto.get(s.get("puesto_id") or "", 0)
        progreso = f"{total_leidos}/{expected}" if expected else str(total_leidos)
        dur = s.get("duracion_min")
        dur_txt = f"{dur:g} min" if isinstance(dur, (int, float)) else "—"
        if leidos:
            lines = []
            for p in leidos[:8]:
                p_d, p_t = _fmt_dt(p.get("leido_at"), tz)
                lines.append(f"• {p.get('nombre_punto') or 'QR'} — {p_t}")
            if len(leidos) > 8:
                lines.append(f"…y {len(leidos) - 8} más")
            detalle = "<br/>".join(lines)
        else:
            detalle = "<i>Sin puntos leídos</i>"
        rows_data.append([
            f"{fi_d} {fi_t}", fin_str, oficial_name,
            f"{puesto_name} · {objetivo_name}",
            progreso, str(len(s.get("fotos") or [])), dur_txt,
            Paragraph(detalle, styles["Normal"]),
        ])
        fotos = s.get("fotos") or []
        photo_b64s: List[str] = []
        for f in fotos[:4]:
            b = f.get("foto_base64") if isinstance(f, dict) else None
            if b:
                photo_b64s.append(b)
        if photo_b64s:
            header = f"{fi_d} {fi_t} · {oficial_name} · {puesto_name}"
            photo_blocks.append({"header": header, "photos": photo_b64s})

    return _build_pdf(
        title="Reporte de Rondines",
        empresa_nombre=empresa_nombre, empresa_logo=empresa_logo,
        cliente_nombre=cliente_nombre, cliente_logo=cliente_logo,
        objetivo_nombre=objetivo_nombre,
        personal_rows=personal_rows,
        jornada=jornada,
        start=start, end=end, tz_name=tz_name, gen_ts=gen_ts,
        headers=["Inicio", "Fin", "Oficial", "Puesto · Objetivo", "Puntos", "Fotos", "Duración", "Detalle de puntos leídos"],
        rows_data=rows_data,
        col_widths=[26 * mm, 26 * mm, 36 * mm, 56 * mm, 16 * mm, 14 * mm, 20 * mm, 84 * mm],
        photo_blocks=photo_blocks,
        filename=f"rondines_{start}_{end}.pdf",
    )


@router.get("/rondines.xlsx")
async def export_rondines_xlsx(
    request: Request,
    days: int = Query(30, ge=1, le=365),
    desde: Optional[str] = Query(None),
    hasta: Optional[str] = Query(None),
    cliente_id: Optional[str] = Query(None),
    objetivo_id: Optional[str] = Query(None),
    user: CurrentUser = Depends(get_current_user),
):
    db = request.app.state.db
    await enforce_perm(db, user, "bitacora", "export")
    tz = await get_tenant_tz(db, user.empresa_id) if user.empresa_id else None
    start, end = _resolve_range(desde, hasta, days)
    q = _scope(user, {"fecha_operativa": {"$gte": start, "$lte": end}})
    if cliente_id:
        q["cliente_id"] = cliente_id
    if objetivo_id:
        q["objetivo_id"] = objetivo_id

    cursor = db.rondines.find(q, {"_id": 0}).sort("created_at", -1)
    rows = [doc async for doc in cursor]

    obj_ids = list({r.get("objetivo_id") for r in rows if r.get("objetivo_id")})
    cli_ids = list({r.get("cliente_id") for r in rows if r.get("cliente_id")})
    off_ids = list({r.get("oficial_id") for r in rows if r.get("oficial_id")})
    objetivos = {d["id"]: d["nombre"] async for d in db.objetivos.find({"id": {"$in": obj_ids}}, {"_id": 0, "id": 1, "nombre": 1})}
    clientes = {d["id"]: d["nombre"] async for d in db.clientes.find({"id": {"$in": cli_ids}}, {"_id": 0, "id": 1, "nombre": 1})}
    oficiales = {d["id"]: d["nombre"] async for d in db.usuarios.find({"id": {"$in": off_ids}}, {"_id": 0, "id": 1, "nombre": 1})}

    wb = Workbook()
    ws = wb.active
    ws.title = "Rondines"
    headers = ["Fecha", "Hora", "Cliente", "Objetivo", "Oficial", "QR contenido", "GPS Lat", "GPS Lon"]
    ws.append(headers)
    for r in rows:
        fecha, hora = _fmt_dt(r.get("created_at"), tz)
        if not fecha:
            fecha = r.get("fecha_operativa") or ""
        ws.append([
            fecha, hora,
            clientes.get(r.get("cliente_id"), "—"),
            objetivos.get(r.get("objetivo_id"), "—"),
            oficiales.get(r.get("oficial_id"), "—"),
            (r.get("qr_contenido") or "")[:200],
            r.get("lat") or "",
            r.get("lng") or r.get("lon") or "",
        ])
    _style_header(ws, len(headers))
    _autosize(ws, headers)
    return _xlsx_response(wb, f"rondines_{start}_{end}.xlsx")
