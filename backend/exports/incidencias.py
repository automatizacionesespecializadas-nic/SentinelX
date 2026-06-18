"""Sentinel X — Exports · Incidencias (.pdf + .xlsx)."""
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
from ._pdf import _build_pdf, _build_pdf_multi
from ._query import (
    _resolve_branding, _personal_assigned, _resolve_jornada,
    _collect_cliente_objetivo_pairs,
)

router = APIRouter()


async def _build_incidencias_section(
    db, user, cliente_id: Optional[str], objetivo_id: Optional[str],
    start: str, end: str, tz, styles,
) -> Dict[str, Any]:
    q = _scope(user, {"fecha_operativa": {"$gte": start, "$lte": end}})
    if cliente_id:
        q["cliente_id"] = cliente_id
    if objetivo_id:
        q["objetivo_id"] = objetivo_id
    rows = [d async for d in db.incidencias.find(q, {"_id": 0}).sort("created_at", -1).limit(500)]

    obj_ids = list({r.get("objetivo_id") for r in rows if r.get("objetivo_id")})
    off_ids = list({r.get("oficial_id") for r in rows if r.get("oficial_id")})
    tipo_ids = list({r.get("tipo_incidencia_id") for r in rows if r.get("tipo_incidencia_id")})
    objetivos = {d["id"]: d["nombre"] async for d in db.objetivos.find({"id": {"$in": obj_ids}}, {"_id": 0, "id": 1, "nombre": 1})}
    oficiales = {d["id"]: d async for d in db.usuarios.find({"id": {"$in": off_ids}}, {"_id": 0, "id": 1, "nombre": 1, "codigo_empleado": 1})}
    tipos = {d["id"]: d["nombre"] async for d in db.tipos_incidencia.find({"id": {"$in": tipo_ids}}, {"_id": 0, "id": 1, "nombre": 1})}
    empresa_nombre, empresa_logo, cliente_nombre, cliente_logo, objetivo_nombre = await _resolve_branding(db, user, cliente_id, objetivo_id)
    personal_rows = await _personal_assigned(db, user, cliente_id, objetivo_id, start, end)
    jornada = await _resolve_jornada(db, user, cliente_id, objetivo_id, start, end)

    rows_data: List[List[Any]] = []
    photo_blocks: List[Dict[str, Any]] = []
    for r in rows:
        fecha, hora = _fmt_dt(r.get("created_at"), tz)
        ts_str = f"{fecha} {hora}" if fecha else ""
        off = oficiales.get(r.get("oficial_id"), {}) or {}
        oficial_txt = off.get("nombre") or r.get("oficial_nombre") or "—"
        tipo_txt = tipos.get(r.get("tipo_incidencia_id")) or r.get("tipo_incidencia_nombre") or "—"
        rows_data.append([
            ts_str, tipo_txt,
            objetivos.get(r.get("objetivo_id"), "—"),
            oficial_txt,
            Paragraph((r.get("descripcion") or "")[:500], styles["Normal"]),
        ])
        ev = r.get("evidencias_base64")
        if not (isinstance(ev, list) and ev):
            single = r.get("evidencia_base64")
            ev = [single] if single else []
        ev = [p for p in ev if p][:4]
        if ev:
            header = f"{ts_str} · {tipo_txt} · {oficial_txt}"
            photo_blocks.append({"header": header, "photos": ev})

    return {
        "title": "Reporte de Incidencias",
        "empresa_nombre": empresa_nombre, "empresa_logo": empresa_logo,
        "cliente_nombre": cliente_nombre, "cliente_logo": cliente_logo,
        "objetivo_nombre": objetivo_nombre,
        "personal_rows": personal_rows, "jornada": jornada,
        "start": start, "end": end,
        "headers": ["Fecha y hora", "Tipo", "Objetivo", "Oficial", "Descripción"],
        "rows_data": rows_data,
        "col_widths": [38 * mm, 35 * mm, 40 * mm, 45 * mm, 119 * mm],
        "photo_blocks": photo_blocks,
    }


@router.get("/incidencias.pdf")
async def export_incidencias_pdf(
    request: Request,
    days: int = Query(30, ge=1, le=180),
    desde: Optional[str] = Query(None),
    hasta: Optional[str] = Query(None),
    cliente_id: Optional[str] = Query(None),
    objetivo_id: Optional[str] = Query(None),
    user: CurrentUser = Depends(get_current_user),
):
    await enforce_perm(request.app.state.db, user, "incidencias", "export")
    db = request.app.state.db
    tz = await get_tenant_tz(db, user.empresa_id) if user.empresa_id else None
    start, end = _resolve_range(desde, hasta, days)
    tz_name = str(tz) if tz else "UTC"
    gen_ts = (now_in_tenant(tz) if tz else datetime.now(timezone.utc)).strftime("%d/%m/%Y %H:%M:%S")
    styles = getSampleStyleSheet()

    if not (cliente_id and objetivo_id):
        pairs = await _collect_cliente_objetivo_pairs(
            db, user, collection="incidencias",
            start=start, end=end,
            cliente_id=cliente_id, objetivo_id=objetivo_id,
        )
        if pairs:
            sections = []
            for cid, oid in pairs:
                sections.append(await _build_incidencias_section(
                    db, user, cid, oid, start, end, tz, styles,
                ))
            return _build_pdf_multi(
                sections=sections, title="Reporte de Incidencias",
                tz_name=tz_name, gen_ts=gen_ts,
                filename=f"incidencias_{start}_{end}.pdf",
            )

    ctx = await _build_incidencias_section(
        db, user, cliente_id, objetivo_id, start, end, tz, styles,
    )
    return _build_pdf(
        tz_name=tz_name, gen_ts=gen_ts,
        filename=f"incidencias_{start}_{end}.pdf",
        **ctx,
    )


@router.get("/incidencias.xlsx")
async def export_incidencias_xlsx(
    request: Request,
    days: int = Query(30, ge=1, le=365),
    desde: Optional[str] = Query(None),
    hasta: Optional[str] = Query(None),
    cliente_id: Optional[str] = Query(None),
    objetivo_id: Optional[str] = Query(None),
    user: CurrentUser = Depends(get_current_user),
):
    db = request.app.state.db
    await enforce_perm(db, user, "incidencias", "export")
    tz = await get_tenant_tz(db, user.empresa_id) if user.empresa_id else None
    start, end = _resolve_range(desde, hasta, days)
    q = _scope(user, {"fecha_operativa": {"$gte": start, "$lte": end}})
    if cliente_id:
        q["cliente_id"] = cliente_id
    if objetivo_id:
        q["objetivo_id"] = objetivo_id

    cursor = db.incidencias.find(q, {"_id": 0}).sort("created_at", -1)
    rows = [doc async for doc in cursor]

    obj_ids = list({r.get("objetivo_id") for r in rows if r.get("objetivo_id")})
    cli_ids = list({r.get("cliente_id") for r in rows if r.get("cliente_id")})
    off_ids = list({r.get("oficial_id") for r in rows if r.get("oficial_id")})
    objetivos = {d["id"]: d["nombre"] async for d in db.objetivos.find({"id": {"$in": obj_ids}}, {"_id": 0, "id": 1, "nombre": 1})}
    clientes = {d["id"]: d["nombre"] async for d in db.clientes.find({"id": {"$in": cli_ids}}, {"_id": 0, "id": 1, "nombre": 1})}
    oficiales = {d["id"]: d["nombre"] async for d in db.usuarios.find({"id": {"$in": off_ids}}, {"_id": 0, "id": 1, "nombre": 1})}

    wb = Workbook()
    ws = wb.active
    ws.title = "Incidencias"
    headers = ["Fecha", "Hora", "Cliente", "Objetivo", "Oficial", "Tipo", "Descripción", "Observaciones"]
    ws.append(headers)
    for r in rows:
        fecha, hora = _fmt_dt(r.get("created_at"), tz)
        if not fecha:
            fecha = r.get("fecha_operativa") or ""
        ws.append([
            fecha, hora,
            clientes.get(r.get("cliente_id"), "—"),
            objetivos.get(r.get("objetivo_id"), "—"),
            oficiales.get(r.get("oficial_id"), "—") or r.get("oficial_nombre") or "—",
            r.get("tipo") or r.get("tipo_incidencia") or "—",
            (r.get("descripcion") or "")[:500],
            (r.get("observaciones") or "")[:500],
        ])
    _style_header(ws, len(headers))
    _autosize(ws, headers)
    return _xlsx_response(wb, f"incidencias_{start}_{end}.xlsx")
