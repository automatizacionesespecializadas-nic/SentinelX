"""Sentinel X — Exports · Bitácora (.xlsx + .pdf)."""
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
    ADMIN_ROLES, _scope, _resolve_range, _fmt_dt, _fmt_iso_date,
    _xlsx_response, _style_header, _autosize,
)
from ._pdf import _build_pdf, _build_pdf_multi
from ._query import (
    _resolve_branding, _personal_assigned, _resolve_jornada,
    _collect_cliente_objetivo_pairs,
)

router = APIRouter()


@router.get("/bitacora.xlsx")
async def export_bitacora_xlsx(
    request: Request,
    days: int = Query(30, ge=1, le=365),
    desde: Optional[str] = Query(None, description="YYYY-MM-DD"),
    hasta: Optional[str] = Query(None, description="YYYY-MM-DD"),
    cliente_id: Optional[str] = Query(None),
    objetivo_id: Optional[str] = Query(None),
    oficial_id: Optional[str] = Query(None),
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
    if oficial_id:
        q["oficial_id"] = oficial_id

    cursor = db.bitacora.find(q, {"_id": 0}).sort("created_at", -1)
    rows = [doc async for doc in cursor]

    wb = Workbook()
    ws = wb.active
    ws.title = "Bitácora"
    headers = ["Fecha", "Hora", "Descripción"]
    ws.append(headers)
    for r in rows:
        fecha, hora = _fmt_dt(r.get("created_at"), tz)
        if not fecha:
            fecha = _fmt_iso_date(r.get("fecha_operativa"))
        ws.append([fecha, hora, (r.get("descripcion") or "")[:500]])
    _style_header(ws, len(headers))
    _autosize(ws, headers)
    return _xlsx_response(wb, f"bitacora_{start}_{end}.xlsx")


async def _build_bitacora_section(
    db, user, cliente_id: Optional[str], objetivo_id: Optional[str],
    start: str, end: str, tz, styles,
) -> Dict[str, Any]:
    """Per-(cliente, objetivo) section for the bitácora PDF."""
    q = _scope(user, {"fecha_operativa": {"$gte": start, "$lte": end}})
    if cliente_id:
        q["cliente_id"] = cliente_id
    if objetivo_id:
        q["objetivo_id"] = objetivo_id
    rows = [d async for d in db.bitacora.find(q, {"_id": 0}).sort("created_at", -1).limit(500)]

    obj_ids = list({r.get("objetivo_id") for r in rows if r.get("objetivo_id")})
    off_ids = list({r.get("oficial_id") for r in rows if r.get("oficial_id")})
    objetivos = {d["id"]: d["nombre"] async for d in db.objetivos.find(_scope(user, {"id": {"$in": obj_ids}}), {"_id": 0, "id": 1, "nombre": 1})}
    oficiales = {d["id"]: d["nombre"] async for d in db.usuarios.find(_scope(user, {"id": {"$in": off_ids}}), {"_id": 0, "id": 1, "nombre": 1})}
    empresa_nombre, empresa_logo, cliente_nombre, cliente_logo, objetivo_nombre = await _resolve_branding(db, user, cliente_id, objetivo_id)
    personal_rows = await _personal_assigned(db, user, cliente_id, objetivo_id, start, end)
    jornada = await _resolve_jornada(db, user, cliente_id, objetivo_id, start, end)

    rows_data: List[List[Any]] = []
    for r in rows:
        fecha, hora = _fmt_dt(r.get("created_at"), tz)
        if not fecha:
            fecha = _fmt_iso_date(r.get("fecha_operativa"))
        rows_data.append([
            fecha, hora,
            Paragraph((r.get("descripcion") or "")[:400], styles["Normal"]),
        ])

    extra_sections: List[Dict[str, Any]] = []

    rond_q = _scope(user, {"fecha_operativa": {"$gte": start, "$lte": end}})
    if objetivo_id:
        rond_q["objetivo_id"] = objetivo_id
    if cliente_id:
        rond_q["cliente_id"] = cliente_id
    sesiones = [d async for d in db.rondines_sesiones.find(
        rond_q, {"_id": 0, "fotos.foto_base64": 0}
    ).sort("fecha_inicio", -1).limit(200)]
    puestos_docs: Dict[str, dict] = {}
    pue_ids = list({s.get("puesto_id") for s in sesiones if s.get("puesto_id")})
    if pue_ids:
        async for p in db.puestos.find(
            {"id": {"$in": pue_ids}, "deleted_at": None}, {"_id": 0},
        ):
            puestos_docs[p["id"]] = p
    if sesiones:
        rond_rows: List[List[Any]] = []
        for s in sesiones:
            fi_d, fi_t = _fmt_dt(s.get("fecha_inicio"), tz)
            ff_d, ff_t = _fmt_dt(s.get("fecha_fin"), tz) if s.get("fecha_fin") else ("—", "—")
            officer = oficiales.get(s.get("empleado_id"), "—")
            puesto_doc = puestos_docs.get(s.get("puesto_id") or "")
            obj_name = objetivos.get(s.get("objetivo_id"), "—")
            total_pts = len(s.get("puntos_leidos") or [])
            total_fts = len(s.get("fotos") or [])
            dur = s.get("duracion_min")
            dur_txt = f"{dur:g} min" if isinstance(dur, (int, float)) else "—"
            estado = s.get("estado", "—")
            rond_rows.append([
                f"{fi_d} {fi_t}",
                f"{ff_d} {ff_t}" if s.get("fecha_fin") else "En curso",
                officer,
                f"{(puesto_doc or {}).get('nombre','—')} · {obj_name}",
                str(total_pts), str(total_fts), dur_txt, estado,
            ])
        extra_sections.append({
            "title": "Rondines",
            "headers": ["Inicio", "Fin", "Oficial", "Puesto / Objetivo", "Puntos", "Fotos", "Duración", "Estado"],
            "rows_data": rond_rows,
            "col_widths": [28*mm, 28*mm, 38*mm, 80*mm, 16*mm, 16*mm, 22*mm, 22*mm],
        })

    m_q = _scope(user, {"fecha_operativa": {"$gte": start, "$lte": end}})
    if objetivo_id:
        m_q["objetivo_id"] = objetivo_id
    if cliente_id:
        m_q["$or"] = [{"cliente_id": cliente_id}, {"cliente_id": {"$in": [None, ""]}}]
    morts = [d async for d in db.mortandad.find(m_q, {"_id": 0}).sort("created_at", -1).limit(500)]
    if morts:
        m_rows: List[List[Any]] = []
        total_aves = 0
        for m in morts:
            fecha, hora = _fmt_dt(m.get("created_at"), tz)
            cant = int(m.get("cantidad_aves_muertas") or 0)
            total_aves += cant
            m_rows.append([
                f"{fecha} {hora}",
                objetivos.get(m.get("objetivo_id"), "—"),
                oficiales.get(m.get("oficial_id"), "—"),
                str(m.get("galera") or "—"),
                str(cant),
                Paragraph((m.get("observaciones") or "")[:300], styles["Normal"]),
            ])
        extra_sections.append({
            "title": "Mortandad",
            "headers": ["Fecha y hora", "Objetivo", "Oficial", "Galera", "Aves muertas", "Observaciones"],
            "rows_data": m_rows,
            "col_widths": [30*mm, 50*mm, 40*mm, 25*mm, 25*mm, 80*mm],
            "note": f"Total de aves muertas en el período: <b>{total_aves}</b>",
        })

    p_q = _scope(user, {"fecha_operativa": {"$gte": start, "$lte": end}})
    if objetivo_id:
        p_q["objetivo_id"] = objetivo_id
    if cliente_id:
        p_q["$or"] = [{"cliente_id": cliente_id}, {"cliente_id": {"$in": [None, ""]}}]
    prods = [d async for d in db.produccion.find(p_q, {"_id": 0}).sort("created_at", -1).limit(500)]
    if prods:
        p_rows: List[List[Any]] = []
        total_blanco = 0
        total_rojo = 0
        for p in prods:
            fecha, hora = _fmt_dt(p.get("created_at"), tz)
            b = int(p.get("cantidad_huevo_blanco") or 0)
            r2 = int(p.get("cantidad_huevo_rojo") or 0)
            total_blanco += b
            total_rojo += r2
            p_rows.append([
                f"{fecha} {hora}",
                objetivos.get(p.get("objetivo_id"), "—"),
                oficiales.get(p.get("oficial_id"), "—"),
                str(p.get("galera") or "—"),
                str(b), str(r2), str(b + r2),
            ])
        extra_sections.append({
            "title": "Producción",
            "headers": ["Fecha y hora", "Objetivo", "Oficial", "Galera", "Blancos", "Rojos", "Total"],
            "rows_data": p_rows,
            "col_widths": [30*mm, 55*mm, 45*mm, 25*mm, 25*mm, 25*mm, 25*mm],
            "note": f"Total blancos: <b>{total_blanco}</b> · Total rojos: <b>{total_rojo}</b> · Total general: <b>{total_blanco + total_rojo}</b>",
        })

    return {
        "title": "Bitácora Digital",
        "empresa_nombre": empresa_nombre, "empresa_logo": empresa_logo,
        "cliente_nombre": cliente_nombre, "cliente_logo": cliente_logo,
        "objetivo_nombre": objetivo_nombre,
        "personal_rows": personal_rows, "jornada": jornada,
        "start": start, "end": end,
        "headers": ["Fecha", "Hora", "Descripción"],
        "rows_data": rows_data,
        "col_widths": [28 * mm, 22 * mm, 217 * mm],
        "extra_sections": extra_sections,
    }


@router.get("/bitacora.pdf")
async def export_bitacora_pdf(
    request: Request,
    days: int = Query(7, ge=1, le=90),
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
    tz_name = str(tz) if tz else "UTC"
    gen_ts = (now_in_tenant(tz) if tz else datetime.now(timezone.utc)).strftime("%d/%m/%Y %H:%M:%S")
    styles = getSampleStyleSheet()

    if not (cliente_id and objetivo_id):
        pairs = await _collect_cliente_objetivo_pairs(
            db, user, collection="bitacora",
            start=start, end=end,
            cliente_id=cliente_id, objetivo_id=objetivo_id,
        )
        if pairs:
            sections = []
            for cid, oid in pairs:
                sections.append(await _build_bitacora_section(
                    db, user, cid, oid, start, end, tz, styles,
                ))
            return _build_pdf_multi(
                sections=sections, title="Bitácora Digital",
                tz_name=tz_name, gen_ts=gen_ts,
                filename=f"bitacora_{start}_{end}.pdf",
            )

    ctx = await _build_bitacora_section(
        db, user, cliente_id, objetivo_id, start, end, tz, styles,
    )
    return _build_pdf(
        tz_name=tz_name, gen_ts=gen_ts,
        filename=f"bitacora_{start}_{end}.pdf",
        **ctx,
    )
