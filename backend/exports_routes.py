"""Sentinel X — Exports (Fase 6).
Excel (.xlsx via openpyxl) and PDF (via reportlab) generators for:
- Bitácora
- Asignaciones
- Incidencias (alertas pánico + bitácora resaltada)
- Audit log

All exports respect tenant isolation. Streaming via StreamingResponse.
All timestamps are formatted in the tenant's local timezone.
"""
import io
import base64
import re
from datetime import datetime, timezone, timedelta
from typing import Any, Dict, List, Optional, Tuple

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from fastapi.responses import StreamingResponse

from openpyxl import Workbook
from openpyxl.styles import Font, PatternFill, Alignment, Border, Side
from openpyxl.utils import get_column_letter

from reportlab.lib import colors as rl_colors
from reportlab.lib.pagesizes import A4, landscape
from reportlab.lib.styles import getSampleStyleSheet, ParagraphStyle
from reportlab.lib.units import mm
from reportlab.platypus import (
    SimpleDocTemplate, Table, TableStyle, Paragraph, Spacer, PageBreak,
    KeepTogether, Image as RLImage,
)
from reportlab.lib.enums import TA_CENTER, TA_LEFT

from auth import CurrentUser, get_current_user, require_roles
from permisos_routes import enforce_perm
from tz_utils import get_tenant_tz, to_tenant_local, now_in_tenant


exports_router = APIRouter(prefix="/api/v1/export")

ADMIN_ROLES = (
    "super_admin", "admin_empresa", "gerente",
    "supervisor", "jefe", "cliente",
)


# ---------------- helpers ----------------
def _scope(user: CurrentUser, base: Dict[str, Any] | None = None) -> Dict[str, Any]:
    q = dict(base or {})
    q.setdefault("deleted_at", None)
    if user.role != "super_admin":
        q["empresa_id"] = user.empresa_id
    if user.role == "cliente" and user.cliente_id:
        q["cliente_id"] = user.cliente_id
    return q


def _date_range(days: int) -> tuple[str, str]:
    today = datetime.now(timezone.utc).date()
    start = (today - timedelta(days=days - 1)).isoformat()
    end = today.isoformat()
    return start, end


def _resolve_range(desde: Optional[str], hasta: Optional[str], days: int) -> tuple[str, str]:
    """If desde/hasta provided, use them; otherwise derive from `days`."""
    if desde and hasta:
        return desde, hasta
    if desde and not hasta:
        return desde, datetime.now(timezone.utc).date().isoformat()
    return _date_range(days)


def _fmt_dt(ts: Any, tz) -> tuple[str, str]:
    """Return (fecha, hora) strings in tenant local time, formatted as
    DD/MM/YYYY and HH:MM:SS. Accepts datetime or ISO str.
    """
    if ts is None:
        return "", ""
    if isinstance(ts, str):
        try:
            ts = datetime.fromisoformat(ts.replace("Z", "+00:00"))
        except Exception:
            return _fmt_iso_date(ts), ""
    if isinstance(ts, datetime):
        if ts.tzinfo is None:
            ts = ts.replace(tzinfo=timezone.utc)
        local = ts.astimezone(tz) if tz else ts
        return local.strftime("%d/%m/%Y"), local.strftime("%H:%M:%S")
    return str(ts), ""


def _fmt_iso_date(s: Any) -> str:
    """Convert an ISO date string 'YYYY-MM-DD' (or full ISO) into DD/MM/YYYY.
    Leaves the value untouched if parsing fails. Empty/None returns ''.
    """
    if not s:
        return ""
    text = str(s)
    # Strip a trailing time portion if present (e.g. 'YYYY-MM-DDTHH:MM:SS').
    head = text.split("T", 1)[0].split(" ", 1)[0]
    parts = head.split("-")
    if len(parts) == 3 and all(p.isdigit() for p in parts):
        y, m, d = parts
        if len(y) == 4 and len(m) == 2 and len(d) == 2:
            return f"{d}/{m}/{y}"
    return text


def _fmt_today(tz) -> str:
    """Return today's date in tenant timezone formatted as DD/MM/YYYY."""
    now = now_in_tenant(tz) if tz else datetime.now(timezone.utc)
    return now.strftime("%d/%m/%Y")


def _xlsx_response(wb: Workbook, filename: str) -> StreamingResponse:
    buf = io.BytesIO()
    wb.save(buf)
    buf.seek(0)
    return StreamingResponse(
        buf,
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


def _style_header(ws, n_cols: int):
    fill = PatternFill(start_color="0F0F13", end_color="0F0F13", fill_type="solid")
    font = Font(color="FFFFFF", bold=True, size=11)
    align = Alignment(horizontal="center", vertical="center")
    thin = Side(border_style="thin", color="333333")
    border = Border(left=thin, right=thin, top=thin, bottom=thin)
    for col in range(1, n_cols + 1):
        cell = ws.cell(row=1, column=col)
        cell.fill = fill
        cell.font = font
        cell.alignment = align
        cell.border = border


def _autosize(ws, headers: List[str]):
    for i, h in enumerate(headers, start=1):
        max_len = len(str(h))
        for row in ws.iter_rows(min_col=i, max_col=i, min_row=2):
            for c in row:
                if c.value is not None:
                    max_len = max(max_len, min(60, len(str(c.value))))
        ws.column_dimensions[get_column_letter(i)].width = max_len + 2


# ---------------- /export/bitacora.xlsx ----------------
@exports_router.get("/bitacora.xlsx")
async def export_bitacora_xlsx(
    request: Request,
    days: int = Query(30, ge=1, le=365),
    desde: Optional[str] = Query(None, description="YYYY-MM-DD"),
    hasta: Optional[str] = Query(None, description="YYYY-MM-DD"),
    cliente_id: Optional[str] = Query(None),
    objetivo_id: Optional[str] = Query(None),
    oficial_id: Optional[str] = Query(None),
    user: CurrentUser = Depends(require_roles(*ADMIN_ROLES)),
):
    db = request.app.state.db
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
        ws.append([
            fecha,
            hora,
            (r.get("descripcion") or "")[:500],
        ])
    _style_header(ws, len(headers))
    _autosize(ws, headers)
    return _xlsx_response(wb, f"bitacora_{start}_{end}.xlsx")


# ---------------- /export/asignaciones.xlsx ----------------
@exports_router.get("/asignaciones.xlsx")
async def export_asignaciones_xlsx(
    request: Request,
    fecha: Optional[str] = Query(None, description="YYYY-MM-DD; default = hoy"),
    user: CurrentUser = Depends(require_roles(*ADMIN_ROLES)),
):
    db = request.app.state.db
    fecha = fecha or datetime.now(timezone.utc).date().isoformat()
    # Asignaciones vigentes en `fecha`: fecha_inicio <= fecha <= fecha_fin.
    q = _scope(user, {
        "habilitado": True,
        "fecha": {"$lte": fecha},
        "$or": [
            {"fecha_fin": {"$gte": fecha}},
            {"fecha_fin": {"$in": [None, ""]}, "fecha": fecha},
        ],
    })
    rows = [d async for d in db.asignaciones.find(q, {"_id": 0})]

    objetivos = {d["id"]: d["nombre"] async for d in db.objetivos.find(_scope(user, {}), {"_id": 0, "id": 1, "nombre": 1})}
    clientes = {d["id"]: d["nombre"] async for d in db.clientes.find(_scope(user, {}), {"_id": 0, "id": 1, "nombre": 1})}
    oficiales = {d["id"]: {"nombre": d["nombre"], "codigo": d.get("codigo_empleado")}
                 async for d in db.usuarios.find(_scope(user, {"role": "agente_seguridad"}), {"_id": 0, "id": 1, "nombre": 1, "codigo_empleado": 1})}

    wb = Workbook()
    ws = wb.active
    ws.title = f"Asignaciones {fecha}"
    headers = ["Fecha", "Código", "Oficial", "Cliente", "Objetivo", "Habilitado"]
    ws.append(headers)
    for r in rows:
        o = oficiales.get(r.get("oficial_id"), {})
        ws.append([
            _fmt_iso_date(r.get("fecha")),
            o.get("codigo", "—"),
            o.get("nombre", "—"),
            clientes.get(r.get("cliente_id"), "—"),
            objetivos.get(r.get("objetivo_id"), "—"),
            "Sí" if r.get("habilitado") else "No",
        ])
    _style_header(ws, len(headers))
    _autosize(ws, headers)
    return _xlsx_response(wb, f"asignaciones_{fecha}.xlsx")


# ---------------- /export/audit.xlsx ----------------
@exports_router.get("/audit.xlsx")
async def export_audit_xlsx(
    request: Request,
    days: int = Query(30, ge=1, le=180),
    user: CurrentUser = Depends(require_roles(*ADMIN_ROLES)),
):
    db = request.app.state.db
    tz = await get_tenant_tz(db, user.empresa_id) if user.empresa_id else None
    cutoff = datetime.now(timezone.utc) - timedelta(days=days)
    q: Dict[str, Any] = {"ts": {"$gte": cutoff}}
    if user.role != "super_admin":
        q["empresa_id"] = user.empresa_id
    rows = [d async for d in db.audit_log.find(q, {"_id": 0}).sort("ts", -1).limit(5000)]

    wb = Workbook()
    ws = wb.active
    ws.title = "Auditoría"
    headers = ["Fecha", "Hora", "Usuario", "Rol", "Acción", "Recurso", "ID Recurso", "IP"]
    ws.append(headers)
    for r in rows:
        ts = r.get("ts")
        fecha, hora = _fmt_dt(ts, tz)
        ws.append([
            fecha,
            hora,
            r.get("user_nombre", "—"),
            r.get("role") or "—",
            r.get("action"),
            r.get("resource"),
            r.get("resource_id") or "—",
            r.get("ip") or "—",
        ])
    _style_header(ws, len(headers))
    _autosize(ws, headers)
    return _xlsx_response(wb, f"auditoria_{datetime.now().strftime('%Y%m%d_%H%M')}.xlsx")


# ---------------- shared PDF builder ----------------
def _decode_data_uri_logo(data_uri: Optional[str]) -> Optional[io.BytesIO]:
    """Decode a base64 data URI to a BytesIO buffer usable by reportlab.
    Returns None if the input is empty or malformed."""
    if not data_uri or not isinstance(data_uri, str):
        return None
    m = re.match(r"data:image/[^;]+;base64,(.+)", data_uri.strip(), flags=re.DOTALL)
    if not m:
        return None
    try:
        raw = base64.b64decode(m.group(1))
        return io.BytesIO(raw)
    except Exception:
        return None


def _logo_image(data_uri: Optional[str], max_w: float = 30 * mm, max_h: float = 30 * mm):
    """Return an RLImage flowable for a data URI logo, or None."""
    buf = _decode_data_uri_logo(data_uri)
    if not buf:
        return None
    try:
        img = RLImage(buf, width=max_w, height=max_h, kind="proportional")
        return img
    except Exception:
        return None


def _compose_pdf_story(
    *,
    title: str,
    empresa_nombre: str,
    empresa_logo: Optional[str],
    cliente_nombre: str,
    cliente_logo: Optional[str],
    objetivo_nombre: Optional[str],
    personal_rows: List[List[Any]],
    start: str,
    end: str,
    headers: List[str],
    rows_data: List[List[Any]],
    col_widths: List[float],
    jornada: Optional[Dict[str, Any]] = None,
    extra_sections: Optional[List[Dict[str, Any]]] = None,
    photo_blocks: Optional[List[Dict[str, Any]]] = None,
    styles=None,
) -> List[Any]:
    """Build the list of flowables for ONE report section.

    Pulled out of `_build_pdf` so multiple sections can be concatenated with
    PageBreak when the user requested "Todos los clientes / Todos los
    objetivos" — one independent report per (cliente, objetivo) pair.
    """
    if styles is None:
        styles = getSampleStyleSheet()
    h1 = ParagraphStyle("h1", parent=styles["Heading1"], fontSize=16, textColor=rl_colors.HexColor("#00538C"), spaceAfter=0)
    sub = ParagraphStyle("sub", parent=styles["Normal"], fontSize=10, textColor=rl_colors.HexColor("#444444"))
    fecha_st = ParagraphStyle("fecha", parent=styles["Normal"], fontSize=9, textColor=rl_colors.HexColor("#666666"))
    section_title = ParagraphStyle("section", parent=styles["Heading2"], fontSize=11, textColor=rl_colors.HexColor("#0F0F13"), spaceBefore=4, spaceAfter=2)
    footer_st = ParagraphStyle("footer", parent=styles["Normal"], fontSize=8, textColor=rl_colors.HexColor("#888888"), alignment=TA_CENTER)
    body_st = styles["Normal"]

    story: List[Any] = []

    # --- (1) Branding header — Empresa ---
    emp_logo = _logo_image(empresa_logo, max_w=22 * mm, max_h=22 * mm)
    if emp_logo is not None:
        header_tbl = Table([[emp_logo, [Paragraph(f"<b>{empresa_nombre}</b>", h1),
                                        Paragraph(f"Reporte: {title}", sub)]]],
                           colWidths=[26 * mm, None])
        header_tbl.setStyle(TableStyle([
            ("VALIGN", (0, 0), (-1, -1), "MIDDLE"),
            ("BOX", (0, 0), (-1, -1), 0, rl_colors.white),
        ]))
        story.append(header_tbl)
    else:
        story.append(Paragraph(f"<b>{empresa_nombre}</b>", h1))
        story.append(Paragraph(f"Reporte: {title}", sub))

    story.append(Spacer(1, 3 * mm))

    # --- (2) Cliente / Objetivo / Jornada ---
    cli_logo = _logo_image(cliente_logo, max_w=18 * mm, max_h=18 * mm)
    cliente_info_paras = [
        Paragraph(f"<b>Cliente:</b> {cliente_nombre}", sub),
        Paragraph(f"<b>Objetivo:</b> {objetivo_nombre or 'Todos los objetivos'}", sub),
    ]
    if jornada:
        dur = jornada.get("duracion_horas")
        dur_txt = f"{dur:g}h" if isinstance(dur, (int, float)) else ""
        cliente_info_paras.append(Paragraph(
            f"<b>Jornada de servicio:</b> "
            f"{_fmt_iso_date(jornada.get('fecha_inicio',''))} {jornada.get('hora_inicio','')}  →  "
            f"{_fmt_iso_date(jornada.get('fecha_fin',''))} {jornada.get('hora_fin','')}  "
            f"<font color=\"#888888\">(Turno: {jornada.get('turno_nombre','—')}{', ' + dur_txt if dur_txt else ''})</font>",
            fecha_st,
        ))
    else:
        cliente_info_paras.append(Paragraph(
            f"<b>Período:</b> {_fmt_iso_date(start)}  →  {_fmt_iso_date(end)}", fecha_st,
        ))
    if cli_logo is not None:
        cli_tbl = Table([[cli_logo, cliente_info_paras]], colWidths=[22 * mm, None])
        cli_tbl.setStyle(TableStyle([("VALIGN", (0, 0), (-1, -1), "MIDDLE")]))
        story.append(cli_tbl)
    else:
        for p in cliente_info_paras:
            story.append(p)

    story.append(Spacer(1, 4 * mm))

    # --- (3) Personal asignado ---
    if personal_rows:
        story.append(Paragraph("Personal asignado", section_title))
        ptable = Table(
            [["Oficial", "Código", "Puesto"]] + personal_rows,
            colWidths=[110 * mm, 30 * mm, 127 * mm], repeatRows=1,
        )
        ptable.setStyle(TableStyle([
            ("BACKGROUND", (0, 0), (-1, 0), rl_colors.HexColor("#0F0F13")),
            ("TEXTCOLOR", (0, 0), (-1, 0), rl_colors.white),
            ("FONTNAME", (0, 0), (-1, 0), "Helvetica-Bold"),
            ("FONTSIZE", (0, 0), (-1, 0), 9),
            ("FONTSIZE", (0, 1), (-1, -1), 8),
            ("ROWBACKGROUNDS", (0, 1), (-1, -1), [rl_colors.HexColor("#F0F4F8"), rl_colors.white]),
            ("GRID", (0, 0), (-1, -1), 0.25, rl_colors.HexColor("#CCCCCC")),
            ("VALIGN", (0, 0), (-1, -1), "MIDDLE"),
            ("BOTTOMPADDING", (0, 0), (-1, 0), 5),
        ]))
        story.append(ptable)
        story.append(Spacer(1, 5 * mm))

    # --- (4) Data table ---
    story.append(Paragraph(title, section_title))
    if not rows_data:
        story.append(Paragraph("Sin registros en el período seleccionado.", body_st))
    else:
        data = [headers] + rows_data
        tbl = Table(data, repeatRows=1, colWidths=col_widths)
        tbl.setStyle(TableStyle([
            ("BACKGROUND", (0, 0), (-1, 0), rl_colors.HexColor("#0F0F13")),
            ("TEXTCOLOR", (0, 0), (-1, 0), rl_colors.white),
            ("FONTNAME", (0, 0), (-1, 0), "Helvetica-Bold"),
            ("FONTSIZE", (0, 0), (-1, 0), 9),
            ("FONTSIZE", (0, 1), (-1, -1), 8),
            ("ROWBACKGROUNDS", (0, 1), (-1, -1), [rl_colors.HexColor("#F7F7F7"), rl_colors.white]),
            ("GRID", (0, 0), (-1, -1), 0.25, rl_colors.HexColor("#CCCCCC")),
            ("VALIGN", (0, 0), (-1, -1), "TOP"),
            ("BOTTOMPADDING", (0, 0), (-1, 0), 6),
        ]))
        story.append(tbl)

    # --- (4b) Photo blocks (incidencias 2x2 grid per incident) ---
    # Each block is `{ "header": str, "photos": [base64, ...] }`.
    # Rendered as a small bold title + a 2x2 Table of Image flowables.
    if photo_blocks:
        story.append(Spacer(1, 6 * mm))
        story.append(Paragraph("Evidencia fotográfica", section_title))
        # Each cell is half the available content width (minus a small gutter)
        # so two photos fit side-by-side on portrait A4 with comfortable
        # padding. ~80 mm wide × 60 mm tall keeps the grid compact and
        # readable even with 4 photos.
        cell_w = 85 * mm
        cell_h = 60 * mm
        for block in photo_blocks:
            header = block.get("header", "")
            photos = (block.get("photos") or [])[:4]
            if not photos:
                continue
            story.append(Spacer(1, 3 * mm))
            # Build the 2x2 image cells. Decode each base64 → BytesIO → RLImage.
            cells: List[Any] = []
            for p in photos:
                try:
                    raw = p
                    if isinstance(raw, str) and "," in raw and raw.startswith("data:"):
                        raw = raw.split(",", 1)[1]
                    buf = io.BytesIO(base64.b64decode(raw))
                    cells.append(RLImage(buf, width=cell_w, height=cell_h, kind="proportional"))
                except Exception:
                    cells.append(Paragraph("<i>(foto no válida)</i>", body_st))
            # Pad to exactly 4 so the table is always 2x2 (avoids ragged grid).
            while len(cells) < 4:
                cells.append("")
            grid = Table(
                [[cells[0], cells[1]], [cells[2], cells[3]]],
                colWidths=[cell_w, cell_w], rowHeights=[cell_h, cell_h],
            )
            grid.setStyle(TableStyle([
                ("VALIGN", (0, 0), (-1, -1), "MIDDLE"),
                ("ALIGN", (0, 0), (-1, -1), "CENTER"),
                ("BOX", (0, 0), (-1, -1), 0.25, rl_colors.HexColor("#CCCCCC")),
                ("INNERGRID", (0, 0), (-1, -1), 0.25, rl_colors.HexColor("#CCCCCC")),
                ("BACKGROUND", (0, 0), (-1, -1), rl_colors.white),
                ("PADDING", (0, 0), (-1, -1), 2),
            ]))
            # Force the entire 2x2 block to stay on one page. Without this,
            # ReportLab silently drops the bottom row whenever the table
            # straddles a page break (the row falls off the canvas because
            # rowHeights are fixed and the splitter can't subdivide image
            # cells).
            story.append(KeepTogether([
                Paragraph(f"<b>{header}</b>", body_st),
                Spacer(1, 1 * mm),
                grid,
            ]))

    # --- (5) Extra sections ---
    if extra_sections:
        for section in extra_sections:
            sec_title = section.get("title", "")
            sec_headers = section.get("headers", [])
            sec_rows = section.get("rows_data", [])
            sec_widths = section.get("col_widths")
            sec_note = section.get("note")
            story.append(Spacer(1, 5 * mm))
            story.append(Paragraph(sec_title, section_title))
            if sec_note:
                story.append(Paragraph(sec_note, body_st))
                story.append(Spacer(1, 2 * mm))
            if not sec_rows:
                story.append(Paragraph("Sin registros en el período.", body_st))
            else:
                sdata = [sec_headers] + sec_rows
                stbl = Table(sdata, repeatRows=1, colWidths=sec_widths)
                stbl.setStyle(TableStyle([
                    ("BACKGROUND", (0, 0), (-1, 0), rl_colors.HexColor("#0F0F13")),
                    ("TEXTCOLOR", (0, 0), (-1, 0), rl_colors.white),
                    ("FONTNAME", (0, 0), (-1, 0), "Helvetica-Bold"),
                    ("FONTSIZE", (0, 0), (-1, 0), 9),
                    ("FONTSIZE", (0, 1), (-1, -1), 8),
                    ("ROWBACKGROUNDS", (0, 1), (-1, -1), [rl_colors.HexColor("#F7F7F7"), rl_colors.white]),
                    ("GRID", (0, 0), (-1, -1), 0.25, rl_colors.HexColor("#CCCCCC")),
                    ("VALIGN", (0, 0), (-1, -1), "TOP"),
                    ("BOTTOMPADDING", (0, 0), (-1, 0), 6),
                ]))
                story.append(stbl)

    story.append(Spacer(1, 5 * mm))
    story.append(Paragraph(f"Total: {len(rows_data)} registro(s)", footer_st))
    return story


def _build_pdf(
    *,
    title: str,
    empresa_nombre: str,
    empresa_logo: Optional[str],
    cliente_nombre: str,
    cliente_logo: Optional[str],
    objetivo_nombre: Optional[str],
    personal_rows: List[List[Any]],
    start: str,
    end: str,
    tz_name: str,
    gen_ts: str,
    headers: List[str],
    rows_data: List[List[Any]],
    col_widths: List[float],
    filename: str,
    jornada: Optional[Dict[str, Any]] = None,
    extra_sections: Optional[List[Dict[str, Any]]] = None,
    photo_blocks: Optional[List[Dict[str, Any]]] = None,
) -> StreamingResponse:
    """Single-section landscape PDF (legacy callers)."""
    buf = io.BytesIO()
    doc = SimpleDocTemplate(
        buf, pagesize=landscape(A4),
        leftMargin=12 * mm, rightMargin=12 * mm,
        topMargin=10 * mm, bottomMargin=12 * mm,
        title=title,
    )
    styles = getSampleStyleSheet()
    footer_st = ParagraphStyle("footer", parent=styles["Normal"], fontSize=8, textColor=rl_colors.HexColor("#888888"), alignment=TA_CENTER)
    story = _compose_pdf_story(
        title=title, empresa_nombre=empresa_nombre, empresa_logo=empresa_logo,
        cliente_nombre=cliente_nombre, cliente_logo=cliente_logo,
        objetivo_nombre=objetivo_nombre, personal_rows=personal_rows,
        start=start, end=end, headers=headers, rows_data=rows_data,
        col_widths=col_widths, jornada=jornada, extra_sections=extra_sections,
        photo_blocks=photo_blocks,
        styles=styles,
    )
    story.append(Spacer(1, 6 * mm))
    story.append(Paragraph(
        f"Reporte generado el {gen_ts} ({tz_name}) por SentinelX",
        footer_st,
    ))
    doc.build(story)
    buf.seek(0)
    return StreamingResponse(
        buf,
        media_type="application/pdf",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


def _build_pdf_multi(
    *,
    sections: List[Dict[str, Any]],
    title: str,
    tz_name: str,
    gen_ts: str,
    filename: str,
) -> StreamingResponse:
    """Multi-section landscape PDF: one independent report per (cliente,
    objetivo) pair, separated by mandatory PageBreak.

    Each item in `sections` must contain the same kwargs that
    `_compose_pdf_story` expects (without tz_name/gen_ts).
    """
    buf = io.BytesIO()
    doc = SimpleDocTemplate(
        buf, pagesize=landscape(A4),
        leftMargin=12 * mm, rightMargin=12 * mm,
        topMargin=10 * mm, bottomMargin=12 * mm,
        title=title,
    )
    styles = getSampleStyleSheet()
    footer_st = ParagraphStyle("footer", parent=styles["Normal"], fontSize=8, textColor=rl_colors.HexColor("#888888"), alignment=TA_CENTER)
    full_story: List[Any] = []
    last = len(sections) - 1
    for i, ctx in enumerate(sections):
        full_story.extend(_compose_pdf_story(styles=styles, **ctx))
        full_story.append(Spacer(1, 6 * mm))
        full_story.append(Paragraph(
            f"Reporte generado el {gen_ts} ({tz_name}) por SentinelX",
            footer_st,
        ))
        if i < last:
            full_story.append(PageBreak())
    doc.build(full_story)
    buf.seek(0)
    return StreamingResponse(
        buf,
        media_type="application/pdf",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


    return StreamingResponse(
        buf,
        media_type="application/pdf",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


    return StreamingResponse(
        buf,
        media_type="application/pdf",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )



async def _resolve_branding(
    db, user, cliente_id: Optional[str], objetivo_id: Optional[str]
) -> Tuple[str, Optional[str], str, Optional[str], Optional[str]]:
    """Return (empresa_nombre, empresa_logo, cliente_nombre, cliente_logo, objetivo_nombre)."""
    if user.role != "super_admin":
        emp = await db.empresas.find_one(
            {"id": user.empresa_id}, {"_id": 0, "nombre": 1, "logo_url": 1}
        )
        empresa_nombre = emp["nombre"] if emp else "—"
        empresa_logo = (emp or {}).get("logo_url")
    else:
        empresa_nombre = "Todas las empresas"
        empresa_logo = None

    if cliente_id:
        cli = await db.clientes.find_one(
            _scope(user, {"id": cliente_id}), {"_id": 0, "nombre": 1, "logo_url": 1}
        )
        cliente_nombre = cli["nombre"] if cli else "—"
        cliente_logo = (cli or {}).get("logo_url")
    else:
        cliente_nombre = "Todos los clientes"
        cliente_logo = None

    objetivo_nombre = None
    if objetivo_id:
        obj = await db.objetivos.find_one(_scope(user, {"id": objetivo_id}), {"_id": 0, "nombre": 1})
        objetivo_nombre = obj["nombre"] if obj else None

    return empresa_nombre, empresa_logo, cliente_nombre, cliente_logo, objetivo_nombre


async def _personal_assigned(
    db, user, cliente_id: Optional[str], objetivo_id: Optional[str],
    start: str, end: str,
) -> List[List[Any]]:
    """Return [[nombre, codigo_empleado, puesto], ...] for officers assigned to
    cliente/objetivo during the report range. Falls back to a ±15-day window
    and finally to all-time when no exact match exists. Deduped by oficial+puesto.
    """
    base = _scope(user, {})
    if cliente_id:
        base["cliente_id"] = cliente_id
    if objetivo_id:
        base["objetivo_id"] = objetivo_id

    async def _fetch(extra_filter: Dict[str, Any]) -> List[Dict[str, Any]]:
        q = dict(base, **extra_filter)
        return [d async for d in db.asignaciones.find(q, {"_id": 0, "oficial_id": 1, "puesto_id": 1})]

    def _range_filter(s: str, e: str) -> Dict[str, Any]:
        # Asignación (rango fecha..fecha_fin) que intersecta [s, e].
        return {
            "fecha": {"$lte": e},
            "$or": [
                {"fecha_fin": {"$gte": s}},
                {"fecha_fin": {"$in": [None, ""]}, "fecha": {"$gte": s, "$lte": e}},
            ],
        }

    asignaciones = await _fetch(_range_filter(start, end))
    if not asignaciones:
        # Wider ±15-day window
        try:
            s_dt = datetime(*[int(x) for x in start.split("-")])
            e_dt = datetime(*[int(x) for x in end.split("-")])
            s_w = (s_dt - timedelta(days=15)).date().isoformat()
            e_w = (e_dt + timedelta(days=15)).date().isoformat()
            asignaciones = await _fetch(_range_filter(s_w, e_w))
        except Exception:
            asignaciones = []
    if not asignaciones:
        # Fallback: any asignación for this cliente/objetivo
        asignaciones = await _fetch({})

    if not asignaciones:
        return []

    off_ids = list({a.get("oficial_id") for a in asignaciones if a.get("oficial_id")})
    pue_ids = list({a.get("puesto_id") for a in asignaciones if a.get("puesto_id")})
    oficiales = {
        d["id"]: d async for d in db.usuarios.find(
            _scope(user, {"id": {"$in": off_ids}}),
            {"_id": 0, "id": 1, "nombre": 1, "codigo_empleado": 1},
        )
    }
    puestos = {
        d["id"]: d["nombre"] async for d in db.puestos.find(
            _scope(user, {"id": {"$in": pue_ids}}), {"_id": 0, "id": 1, "nombre": 1}
        )
    }

    seen: set = set()
    out: List[List[Any]] = []
    for a in asignaciones:
        off = oficiales.get(a.get("oficial_id"))
        if not off:
            continue
        key = (off["id"], a.get("puesto_id") or "")
        if key in seen:
            continue
        seen.add(key)
        out.append([
            off.get("nombre", "—"),
            off.get("codigo_empleado", "—") or "—",
            puestos.get(a.get("puesto_id"), "—"),
        ])
    out.sort(key=lambda r: (str(r[2]).lower(), str(r[0]).lower()))
    return out


async def _resolve_jornada(
    db, user, cliente_id: Optional[str], objetivo_id: Optional[str],
    start: str, end: str,
) -> Optional[Dict[str, Any]]:
    """Compute the jornada (service window) summary for the report header.
    Returns None when no asignación matches the filter.

    Match strategy (fallback):
      1) Asignación inside the requested date range [start, end]
      2) If none, asignación in a ±15-day window around the range
      3) If none, the most recent asignación matching cliente_id / objetivo_id
    """
    base = _scope(user, {})
    if cliente_id:
        base["cliente_id"] = cliente_id
    if objetivo_id:
        base["objetivo_id"] = objetivo_id

    asig = None
    # 1) Exact range (intersección rango asignación con [start, end])
    q1 = dict(base, **{
        "fecha": {"$lte": end},
        "$or": [
            {"fecha_fin": {"$gte": start}},
            {"fecha_fin": {"$in": [None, ""]}, "fecha": {"$gte": start, "$lte": end}},
        ],
    })
    asig = await db.asignaciones.find_one(q1, {"_id": 0}, sort=[("fecha", 1)])

    # 2) Wider window (±15 days)
    if not asig:
        try:
            s_dt = datetime(*[int(x) for x in start.split("-")])
            e_dt = datetime(*[int(x) for x in end.split("-")])
            s_w = (s_dt - timedelta(days=15)).date().isoformat()
            e_w = (e_dt + timedelta(days=15)).date().isoformat()
            q2 = dict(base, **{
                "fecha": {"$lte": e_w},
                "$or": [
                    {"fecha_fin": {"$gte": s_w}},
                    {"fecha_fin": {"$in": [None, ""]}, "fecha": {"$gte": s_w, "$lte": e_w}},
                ],
            })
            asig = await db.asignaciones.find_one(q2, {"_id": 0}, sort=[("fecha", -1)])
        except Exception:
            pass

    # 3) Any asignación for this cliente/objetivo (most recent)
    if not asig:
        asig = await db.asignaciones.find_one(base, {"_id": 0}, sort=[("fecha", -1)])

    if not asig:
        return None

    turno_id = asig.get("turno_id")
    turno = None
    if turno_id:
        turno = await db.turnos.find_one(_scope(user, {"id": turno_id}), {"_id": 0})

    fecha_ini = asig.get("fecha")
    hora_ini = (turno or {}).get("hora_inicio") or "00:00"
    hora_fin = (turno or {}).get("hora_fin") or hora_ini
    duracion = (turno or {}).get("duracion_horas")
    turno_nombre = (turno or {}).get("nombre") or "—"

    # Compute fecha_fin from fecha_ini + hora_ini + duracion_horas.
    fecha_fin = fecha_ini
    try:
        if duracion is not None and fecha_ini and hora_ini:
            hh, mm = (hora_ini.split(":") + ["0"])[:2]
            base_dt = datetime(
                *[int(x) for x in fecha_ini.split("-")],
                hour=int(hh), minute=int(mm),
            )
            end_dt = base_dt + timedelta(hours=float(duracion))
            fecha_fin = end_dt.date().isoformat()
            hora_fin = end_dt.strftime("%H:%M")
    except Exception:
        pass

    return {
        "fecha_inicio": fecha_ini,
        "fecha_fin": fecha_fin,
        "hora_inicio": hora_ini,
        "hora_fin": hora_fin,
        "turno_nombre": turno_nombre,
        "duracion_horas": duracion,
    }


async def _collect_cliente_objetivo_pairs(
    db, user, *, collection: str, start: str, end: str,
    cliente_id: Optional[str], objetivo_id: Optional[str],
) -> List[Tuple[str, str]]:
    """Discover distinct (cliente_id, objetivo_id) pairs that have data in
    the period — used to split a "Todos" report into independent per-pair
    reports. Returns a sorted list to keep PDF page order stable.
    """
    q = _scope(user, {"fecha_operativa": {"$gte": start, "$lte": end}})
    if cliente_id:
        q["cliente_id"] = cliente_id
    if objetivo_id:
        q["objetivo_id"] = objetivo_id
    pairs: set[Tuple[str, str]] = set()
    async for d in db[collection].find(
        q, {"_id": 0, "cliente_id": 1, "objetivo_id": 1}
    ):
        c = d.get("cliente_id") or ""
        o = d.get("objetivo_id") or ""
        if c and o:
            pairs.add((c, o))
    # Sort by cliente then objetivo names — needs a small lookup.
    cli_names = {d["id"]: d.get("nombre", "") async for d in db.clientes.find(
        _scope(user, {"id": {"$in": list({c for c, _ in pairs})}}),
        {"_id": 0, "id": 1, "nombre": 1},
    )}
    obj_names = {d["id"]: d.get("nombre", "") async for d in db.objetivos.find(
        _scope(user, {"id": {"$in": list({o for _, o in pairs})}}),
        {"_id": 0, "id": 1, "nombre": 1},
    )}
    return sorted(pairs, key=lambda p: (
        cli_names.get(p[0], "").lower(),
        obj_names.get(p[1], "").lower(),
    ))


# ---------------- /export/bitacora.pdf ----------------
async def _build_bitacora_section(
    db, user, cliente_id: Optional[str], objetivo_id: Optional[str],
    start: str, end: str, tz, styles,
) -> Dict[str, Any]:
    """Collect all per-(cliente,objetivo) data needed to render one
    bitácora report section (used by both single and multi-report flows)."""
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

    # Extra sections — Rondines / Mortandad / Producción scoped to this pair.
    # We query the actual record collections directly: if there are records in
    # the period for this (cliente, objetivo) pair, we attach the section. The
    # legacy puesto-flag gate was a fragile heuristic that hid sections when
    # the puesto's flag was off but data existed (e.g. mortandad seeded
    # without a flagged puesto).
    extra_sections: List[Dict[str, Any]] = []

    # ---- Rondines (still relies on rondines_sesiones, no flag check) ----
    rond_q = _scope(user, {"fecha_operativa": {"$gte": start, "$lte": end}})
    if objetivo_id:
        rond_q["objetivo_id"] = objetivo_id
    if cliente_id:
        rond_q["cliente_id"] = cliente_id
    sesiones = [d async for d in db.rondines_sesiones.find(
        rond_q, {"_id": 0, "fotos.foto_base64": 0}
    ).sort("fecha_inicio", -1).limit(200)]
    # Resolve puestos referenced by these sesiones (for label rendering)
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

    # ---- Mortandad — show if records exist in the period for this pair ----
    m_q = _scope(user, {"fecha_operativa": {"$gte": start, "$lte": end}})
    if objetivo_id:
        m_q["objetivo_id"] = objetivo_id
    # Mortandad records sometimes lack cliente_id (origin: guard form). Only
    # apply the cliente_id filter when the record actually carries it.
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

    # ---- Producción — show if records exist in the period for this pair ----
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


@exports_router.get("/bitacora.pdf")
async def export_bitacora_pdf(
    request: Request,
    days: int = Query(7, ge=1, le=90),
    desde: Optional[str] = Query(None),
    hasta: Optional[str] = Query(None),
    cliente_id: Optional[str] = Query(None),
    objetivo_id: Optional[str] = Query(None),
    user: CurrentUser = Depends(require_roles(*ADMIN_ROLES)),
):
    db = request.app.state.db
    tz = await get_tenant_tz(db, user.empresa_id) if user.empresa_id else None
    start, end = _resolve_range(desde, hasta, days)
    tz_name = str(tz) if tz else "UTC"
    gen_ts = (now_in_tenant(tz) if tz else datetime.now(timezone.utc)).strftime("%d/%m/%Y %H:%M:%S")
    styles = getSampleStyleSheet()

    # ----- Multi-section flow: "Todos los Clientes" and/or "Todos los Objetivos" -----
    # Generates one independent report per (cliente, objetivo) pair with a
    # mandatory PageBreak between them. If both filters are specified we
    # fall through to the single-section path below.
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

    # ----- Single-section flow (specific cliente+objetivo OR no data at all) -----
    ctx = await _build_bitacora_section(
        db, user, cliente_id, objetivo_id, start, end, tz, styles,
    )
    return _build_pdf(
        tz_name=tz_name, gen_ts=gen_ts,
        filename=f"bitacora_{start}_{end}.pdf",
        **ctx,
    )


# ---------------- /export/incidencias.pdf ----------------
async def _build_incidencias_section(
    db, user, cliente_id: Optional[str], objetivo_id: Optional[str],
    start: str, end: str, tz, styles,
) -> Dict[str, Any]:
    """Per-(cliente, objetivo) section for the incidencias PDF."""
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
        # Collect photos (new multi-photo `evidencias_base64` with fallback
        # to legacy single `evidencia_base64`) so the PDF can render a
        # 2x2 evidence grid per incidente that has photos.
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


@exports_router.get("/incidencias.pdf")
async def export_incidencias_pdf(
    request: Request,
    days: int = Query(30, ge=1, le=180),
    desde: Optional[str] = Query(None),
    hasta: Optional[str] = Query(None),
    cliente_id: Optional[str] = Query(None),
    objetivo_id: Optional[str] = Query(None),
    user: CurrentUser = Depends(require_roles(*ADMIN_ROLES)),
):
    db = request.app.state.db
    tz = await get_tenant_tz(db, user.empresa_id) if user.empresa_id else None
    start, end = _resolve_range(desde, hasta, days)
    tz_name = str(tz) if tz else "UTC"
    gen_ts = (now_in_tenant(tz) if tz else datetime.now(timezone.utc)).strftime("%d/%m/%Y %H:%M:%S")
    styles = getSampleStyleSheet()

    # Multi-section flow when "Todos los Clientes" and/or "Todos los Objetivos"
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

    # Single-section (specific filters OR no data)
    ctx = await _build_incidencias_section(
        db, user, cliente_id, objetivo_id, start, end, tz, styles,
    )
    return _build_pdf(
        tz_name=tz_name, gen_ts=gen_ts,
        filename=f"incidencias_{start}_{end}.pdf",
        **ctx,
    )


# ---------------- /export/rondines.pdf ----------------
@exports_router.get("/rondines.pdf")
async def export_rondines_pdf(
    request: Request,
    days: int = Query(30, ge=1, le=180),
    desde: Optional[str] = Query(None),
    hasta: Optional[str] = Query(None),
    cliente_id: Optional[str] = Query(None),
    objetivo_id: Optional[str] = Query(None),
    user: CurrentUser = Depends(require_roles(*ADMIN_ROLES)),
):
    db = request.app.state.db
    tz = await get_tenant_tz(db, user.empresa_id) if user.empresa_id else None
    start, end = _resolve_range(desde, hasta, days)
    # Query sessions (new model). Incluimos hasta 4 fotos por sesión para
    # poder renderizarlas como bloque de evidencia al final del reporte.
    q = _scope(user, {"fecha_operativa": {"$gte": start, "$lte": end}})
    if cliente_id:
        q["cliente_id"] = cliente_id
    if objetivo_id:
        q["objetivo_id"] = objetivo_id
    sesiones = [d async for d in db.rondines_sesiones.find(q, {"_id": 0}).sort("fecha_inicio", -1).limit(500)]

    obj_ids = list({s.get("objetivo_id") for s in sesiones if s.get("objetivo_id")})
    emp_ids = list({s.get("empleado_id") for s in sesiones if s.get("empleado_id")})
    pue_ids = list({s.get("puesto_id") for s in sesiones if s.get("puesto_id")})
    pc_ids = list({
        p.get("punto_id")
        for s in sesiones
        for p in (s.get("puntos_leidos") or [])
        if p.get("punto_id")
    })
    objetivos = {d["id"]: d["nombre"] async for d in db.objetivos.find({"id": {"$in": obj_ids}}, {"_id": 0, "id": 1, "nombre": 1})}
    oficiales = {d["id"]: d["nombre"] async for d in db.usuarios.find({"id": {"$in": emp_ids}}, {"_id": 0, "id": 1, "nombre": 1})}
    puestos = {d["id"]: d for d in [doc async for doc in db.puestos.find({"id": {"$in": pue_ids}, "deleted_at": None}, {"_id": 0})]}
    # Total expected points per puesto (for completeness column)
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
        # Build a compact list of points scanned for the Detalle column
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
            f"{fi_d} {fi_t}",
            fin_str,
            oficial_name,
            f"{puesto_name} · {objetivo_name}",
            progreso,
            str(len(s.get("fotos") or [])),
            dur_txt,
            Paragraph(detalle, styles["Normal"]),
        ])
        # Collect up to 4 photos per session to render as evidence grid.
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


# ---------------- /export/incidencias.xlsx ----------------
@exports_router.get("/incidencias.xlsx")
async def export_incidencias_xlsx(
    request: Request,
    days: int = Query(30, ge=1, le=365),
    desde: Optional[str] = Query(None),
    hasta: Optional[str] = Query(None),
    cliente_id: Optional[str] = Query(None),
    objetivo_id: Optional[str] = Query(None),
    user: CurrentUser = Depends(require_roles(*ADMIN_ROLES)),
):
    db = request.app.state.db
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
            fecha,
            hora,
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


# ---------------- /export/rondines.xlsx ----------------
@exports_router.get("/rondines.xlsx")
async def export_rondines_xlsx(
    request: Request,
    days: int = Query(30, ge=1, le=365),
    desde: Optional[str] = Query(None),
    hasta: Optional[str] = Query(None),
    cliente_id: Optional[str] = Query(None),
    objetivo_id: Optional[str] = Query(None),
    user: CurrentUser = Depends(require_roles(*ADMIN_ROLES)),
):
    db = request.app.state.db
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
            fecha,
            hora,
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


# ============================================================================
# BAJAS DE EMPLEADOS — XLSX + PDF
# ============================================================================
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
    rows = [
        d async for d in db.bajas_empleados.find(q, {"_id": 0}).sort("fecha_baja", -1).limit(5000)
    ]
    return rows


@exports_router.get("/bajas.xlsx")
async def export_bajas_xlsx(
    request: Request,
    desde: Optional[str] = Query(None),
    hasta: Optional[str] = Query(None),
    motivo: Optional[str] = Query(None),
    incluir_reactivadas: bool = Query(True),
    user: CurrentUser = Depends(require_roles(*ADMIN_ROLES)),
):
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


@exports_router.get("/bajas.pdf")
async def export_bajas_pdf(
    request: Request,
    desde: Optional[str] = Query(None),
    hasta: Optional[str] = Query(None),
    motivo: Optional[str] = Query(None),
    incluir_reactivadas: bool = Query(True),
    user: CurrentUser = Depends(require_roles(*ADMIN_ROLES)),
):
    db = request.app.state.db
    rows = await _query_bajas(db, user, desde, hasta, motivo, incluir_reactivadas)

    # Branding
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


# =====================================================================
# Empleados — Export + Template + Bulk Import (XLSX)
# =====================================================================
# Roles allowed to use these endpoints. The bulk-management features are
# admin-only: super_admin, admin_empresa, gerente.
EMP_IMPORT_ROLES = ("super_admin", "admin_empresa", "gerente")

# Mapping between the user-friendly role labels (used in the Excel file)
# and the internal role codes stored in MongoDB. Accepts both labels and
# codes case-insensitively on import.
EMP_ROLE_LABELS = {
    "agente_seguridad": "Oficial",
    "supervisor": "Supervisor",
    "monitoreo": "Monitoreo",
    "jefe": "Jefe",
    "gerente": "Gerente",
    "cliente": "Cliente",
    "admin_empresa": "Admin Empresa",
}
EMP_LABEL_TO_ROLE = {v.lower(): k for k, v in EMP_ROLE_LABELS.items()}
# Also accept the raw codes
EMP_LABEL_TO_ROLE.update({k: k for k in EMP_ROLE_LABELS.keys()})

EMP_EXPORT_HEADERS = [
    "Nombre", "Código", "Cédula", "Teléfono", "Correo", "Cargo", "Rol", "Activo",
    "Fecha ingreso", "Seguro social",
    "DAEM", "Código DAEM", "Emisión DAEM", "Vencimiento DAEM",
    "Acreditación", "Código Acreditación", "Emisión Acreditación", "Vencimiento Acreditación",
]
EMP_IMPORT_HEADERS = [
    "Nombre", "Código", "Cédula", "Teléfono", "Correo", "Cargo", "Rol",
    "Fecha ingreso", "Seguro social",
    "DAEM", "Código DAEM", "Emisión DAEM", "Vencimiento DAEM",
    "Acreditación", "Código Acreditación", "Emisión Acreditación", "Vencimiento Acreditación",
]


def _fmt_date(v: Any) -> str:
    """Best-effort date → 'YYYY-MM-DD' for Excel export."""
    if v is None or v == "":
        return ""
    try:
        if isinstance(v, str):
            # Already a string; return the leading date portion if ISO
            return v[:10]
        # datetime / date
        return v.strftime("%Y-%m-%d")
    except Exception:
        return str(v)


def _parse_date_cell(v: Any) -> Optional[str]:
    """Excel cell → 'YYYY-MM-DD' (or None if blank/invalid)."""
    if v is None:
        return None
    if isinstance(v, str):
        s = v.strip()
        if not s:
            return None
        # Accept common formats. Try ISO first, then DD/MM/YYYY.
        for fmt in ("%Y-%m-%d", "%d/%m/%Y", "%m/%d/%Y", "%Y/%m/%d"):
            try:
                return datetime.strptime(s, fmt).strftime("%Y-%m-%d")
            except Exception:
                pass
        return s[:10]  # last resort: trim
    try:
        return v.strftime("%Y-%m-%d")  # datetime/date
    except Exception:
        return None


def _parse_bool_cell(v: Any) -> bool:
    if v is None:
        return False
    if isinstance(v, bool):
        return v
    if isinstance(v, (int, float)):
        return bool(v)
    s = str(v).strip().lower()
    return s in ("sí", "si", "yes", "true", "1", "x", "verdadero")


@exports_router.get("/empleados.xlsx")
async def export_empleados_xlsx(
    request: Request,
    user: CurrentUser = Depends(require_roles(*EMP_IMPORT_ROLES)),
):
    """Export all employees of the current tenant (excluding super_admin
    cross-tenant users and soft-deleted ones)."""
    db = request.app.state.db
    q = _scope(user, {"role": {"$ne": "super_admin"}})
    rows = [d async for d in db.usuarios.find(q, {"_id": 0}).sort("nombre", 1)]

    # Resolve cargo names in a single batch query
    cargo_ids = sorted({r.get("cargo_id") for r in rows if r.get("cargo_id")})
    cargos_map: Dict[str, str] = {}
    if cargo_ids:
        async for c in db.cargos.find(
            {"id": {"$in": list(cargo_ids)}}, {"_id": 0, "id": 1, "nombre": 1}
        ):
            cargos_map[c["id"]] = c.get("nombre", "")

    wb = Workbook()
    ws = wb.active
    ws.title = "Empleados"
    ws.append(EMP_EXPORT_HEADERS)
    for r in rows:
        ws.append([
            r.get("nombre") or "",
            r.get("codigo_empleado") or "",
            r.get("cedula") or "",
            r.get("telefono") or "",
            r.get("email") or "",
            cargos_map.get(r.get("cargo_id") or "", ""),
            EMP_ROLE_LABELS.get(r.get("role") or "", r.get("role") or ""),
            "Sí" if r.get("is_active") else "No",
            _fmt_date(r.get("fecha_ingreso")),
            r.get("seguro_social") or "",
            "Sí" if r.get("daem") else "No",
            r.get("daem_codigo") or "",
            _fmt_date(r.get("daem_fecha_emision")),
            _fmt_date(r.get("daem_fecha_vencimiento")),
            "Sí" if r.get("acreditacion") else "No",
            r.get("acreditacion_codigo") or "",
            _fmt_date(r.get("acreditacion_fecha_emision")),
            _fmt_date(r.get("acreditacion_fecha_vencimiento")),
        ])
    _style_header(ws, len(EMP_EXPORT_HEADERS))
    _autosize(ws, EMP_EXPORT_HEADERS)
    fname = f"empleados_{datetime.now().strftime('%Y%m%d_%H%M')}.xlsx"
    return _xlsx_response(wb, fname)


@exports_router.get("/empleados-template.xlsx")
async def export_empleados_template_xlsx(
    user: CurrentUser = Depends(require_roles(*EMP_IMPORT_ROLES)),
):
    """Empty Excel template with the importable columns + one example row
    + a small instructions sheet."""
    wb = Workbook()
    ws = wb.active
    ws.title = "Empleados"
    ws.append(EMP_IMPORT_HEADERS)
    # Example row (clearly labeled as such; will be ignored on import if
    # Código/Cédula are missing or duplicated)
    ws.append([
        "Juan Pérez", "EMP-001", "8-123-4567",
        "+507 6000-0000", "juan.perez@example.com",
        "Oficial de Seguridad", "Oficial",
        "2025-01-15", "123-4567-89012",
        "Sí", "DAEM-001", "2024-06-01", "2027-06-01",
        "Sí", "ACR-001", "2024-05-10", "2026-05-10",
    ])
    _style_header(ws, len(EMP_IMPORT_HEADERS))
    _autosize(ws, EMP_IMPORT_HEADERS)

    # Instructions sheet
    info = wb.create_sheet("Instrucciones")
    info.append(["Campo", "Obligatorio", "Notas"])
    info.append(["Nombre", "Sí", "Texto libre."])
    info.append(["Código", "Sí", "Único por empresa. Sin espacios."])
    info.append(["Cédula", "Sí", "Hasta 18 caracteres."])
    info.append(["Teléfono", "No", "Cualquier formato."])
    info.append(["Correo", "No", "Único por empresa si se incluye."])
    info.append(["Cargo", "No", "Debe coincidir con un Cargo existente (por nombre)."])
    info.append([
        "Rol", "Sí",
        "Valores: Oficial, Supervisor, Monitoreo, RRHH, Jefe, Gerente, Cliente.",
    ])
    info.append(["Fecha ingreso", "No", "Formato: YYYY-MM-DD o DD/MM/YYYY."])
    info.append(["Seguro social", "No", "Número de seguro social. Texto libre."])
    info.append(["DAEM", "No", "Sí / No. Habilita los campos DAEM."])
    info.append(["Código DAEM", "No", "Solo si DAEM = Sí."])
    info.append(["Emisión DAEM", "No", "Fecha YYYY-MM-DD. Solo si DAEM = Sí."])
    info.append(["Vencimiento DAEM", "No", "Fecha YYYY-MM-DD. Solo si DAEM = Sí."])
    info.append(["Acreditación", "No", "Sí / No. Habilita los campos de Acreditación."])
    info.append(["Código Acreditación", "No", "Solo si Acreditación = Sí."])
    info.append(["Emisión Acreditación", "No", "Fecha YYYY-MM-DD. Solo si Acreditación = Sí."])
    info.append(["Vencimiento Acreditación", "No", "Fecha YYYY-MM-DD. Solo si Acreditación = Sí."])
    info.append([])
    info.append(["Notas:"])
    info.append(["- Los Oficiales reciben un PIN aleatorio de 5 dígitos al crearse (se muestra en pantalla)."])
    info.append(["- Los demás roles reciben como contraseña inicial el dominio de la empresa en minúsculas y deben cambiarla en su primer login."])
    info.append(["- Filas con Código o Cédula duplicados serán omitidas (reportadas en el resumen de importación)."])
    _style_header(info, 3)
    _autosize(info, ["Campo", "Obligatorio", "Notas"])

    return _xlsx_response(wb, "empleados_plantilla.xlsx")


@exports_router.post("/empleados/import")
async def import_empleados_xlsx(
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    """Bulk-import employees from an XLSX upload.
    Expects multipart/form-data with field `file`.
    Returns { created, skipped, errors: [{row, codigo, message}] }.
    """
    await enforce_perm(request.app.state.db, user, "empleados", "create")
    import secrets
    from openpyxl import load_workbook
    from auth import hash_secret
    from models import Usuario

    form = await request.form()
    upload = form.get("file")
    if upload is None or not hasattr(upload, "read"):
        raise HTTPException(status_code=400, detail="Archivo no recibido (campo 'file')")
    raw = await upload.read()
    if not raw:
        raise HTTPException(status_code=400, detail="Archivo vacío")
    try:
        wb = load_workbook(io.BytesIO(raw), data_only=True, read_only=True)
    except Exception as ex:
        raise HTTPException(status_code=400, detail=f"Archivo Excel inválido: {ex}")
    ws = wb.active

    db = request.app.state.db
    # Resolve tenant domain (used as initial password for non-guards)
    emp = await db.empresas.find_one(
        {"id": user.empresa_id, "deleted_at": None}, {"_id": 0, "dominio_empresa": 1}
    )
    domain = (emp.get("dominio_empresa") if emp else "") or ""

    # Build a (lower-name) -> cargo_id lookup within tenant scope
    cargo_lookup: Dict[str, str] = {}
    async for c in db.cargos.find(
        _scope(user, {}), {"_id": 0, "id": 1, "nombre": 1}
    ):
        nm = (c.get("nombre") or "").strip().lower()
        if nm:
            cargo_lookup[nm] = c["id"]

    created = 0
    skipped = 0
    errors: List[Dict[str, Any]] = []
    pin_list: List[Dict[str, str]] = []  # for guard PINs returned

    # Parse header row (case-insensitive label match)
    rows_iter = ws.iter_rows(values_only=True)
    header = next(rows_iter, None)
    if not header:
        raise HTTPException(status_code=400, detail="El archivo no contiene cabecera")
    norm_header = [(str(h).strip().lower() if h is not None else "") for h in header]
    # Map column index by expected header (Spanish + a few aliases)
    col_aliases = {
        "nombre":   ["nombre", "name"],
        "codigo":   ["código", "codigo", "code"],
        "cedula":   ["cédula", "cedula", "id"],
        "telefono": ["teléfono", "telefono", "phone"],
        "email":    ["correo", "email"],
        "cargo":    ["cargo", "position"],
        "rol":      ["rol", "role"],
        # RRHH
        "fecha_ingreso":   ["fecha ingreso", "fecha de ingreso", "ingreso"],
        "seguro_social":   ["seguro social", "seguro_social", "ss"],
        # DAEM
        "daem":            ["daem"],
        "daem_codigo":     ["código daem", "codigo daem", "daem código", "daem codigo"],
        "daem_emision":    ["emisión daem", "emision daem", "daem emisión", "daem emision"],
        "daem_venc":       ["vencimiento daem", "daem vencimiento", "venc. daem"],
        # Acreditación
        "acr":             ["acreditación", "acreditacion"],
        "acr_codigo":      ["código acreditación", "codigo acreditacion", "acreditación código", "acreditacion codigo"],
        "acr_emision":     ["emisión acreditación", "emision acreditacion", "acreditación emisión", "acreditacion emision"],
        "acr_venc":        ["vencimiento acreditación", "vencimiento acreditacion", "acreditación vencimiento", "acreditacion vencimiento"],
    }
    col_idx: Dict[str, int] = {}
    for key, aliases in col_aliases.items():
        for i, h in enumerate(norm_header):
            if h in aliases:
                col_idx[key] = i
                break
    for must in ("nombre", "codigo", "cedula", "rol"):
        if must not in col_idx:
            raise HTTPException(
                status_code=400,
                detail=f"Falta columna requerida en cabecera: {must}",
            )

    def _cell(row, key: str) -> str:
        if key not in col_idx:
            return ""
        v = row[col_idx[key]] if col_idx[key] < len(row) else None
        return "" if v is None else str(v).strip()

    def _cell_raw(row, key: str):
        """Returns the raw cell value (preserves datetime objects)."""
        if key not in col_idx:
            return None
        return row[col_idx[key]] if col_idx[key] < len(row) else None

    row_num = 1  # header counted
    for row in rows_iter:
        row_num += 1
        if row is None or all((v is None or str(v).strip() == "") for v in row):
            continue
        nombre = _cell(row, "nombre")
        codigo = _cell(row, "codigo")
        cedula = _cell(row, "cedula")
        telefono = _cell(row, "telefono") or None
        email = _cell(row, "email").lower() or None
        cargo_name = _cell(row, "cargo")
        rol_raw = _cell(row, "rol").lower()

        if not nombre or not codigo or not cedula:
            errors.append({"row": row_num, "codigo": codigo, "message": "Faltan Nombre/Código/Cédula"})
            skipped += 1
            continue
        if len(cedula) > 18:
            errors.append({"row": row_num, "codigo": codigo, "message": "Cédula > 18 caracteres"})
            skipped += 1
            continue

        role = EMP_LABEL_TO_ROLE.get(rol_raw)
        if not role:
            errors.append({"row": row_num, "codigo": codigo, "message": f"Rol inválido: {rol_raw or '(vacío)'}"})
            skipped += 1
            continue

        cargo_id: Optional[str] = None
        if cargo_name:
            cargo_id = cargo_lookup.get(cargo_name.lower())
            if not cargo_id:
                errors.append({"row": row_num, "codigo": codigo, "message": f"Cargo no encontrado: {cargo_name}"})
                skipped += 1
                continue

        # Uniqueness checks within tenant
        if await db.usuarios.find_one({
            "empresa_id": user.empresa_id,
            "codigo_empleado": codigo,
            "deleted_at": None,
        }):
            errors.append({"row": row_num, "codigo": codigo, "message": "Código ya existe"})
            skipped += 1
            continue
        if email and await db.usuarios.find_one({
            "empresa_id": user.empresa_id,
            "email": email,
            "deleted_at": None,
        }):
            errors.append({"row": row_num, "codigo": codigo, "message": "Correo ya registrado"})
            skipped += 1
            continue

        # Auth seed: guards → random PIN; others → tenant-domain password
        pin_hash_val: Optional[str] = None
        password_hash_val: Optional[str] = None
        pin_plain: Optional[str] = None
        if role == "agente_seguridad":
            pin_plain = f"{secrets.randbelow(100000):05d}"
            pin_hash_val = hash_secret(pin_plain)
            must_change_pwd = False
        else:
            if not domain:
                errors.append({"row": row_num, "codigo": codigo, "message": "Dominio de empresa no configurado"})
                skipped += 1
                continue
            password_hash_val = hash_secret(domain.lower())
            must_change_pwd = True

        # Note: import does not support cliente_id binding; rows with
        # role=cliente are skipped because they require a Cliente target.
        if role == "cliente":
            errors.append({"row": row_num, "codigo": codigo, "message": "Rol Cliente requiere vinculación manual"})
            skipped += 1
            continue

        try:
            # Parse new optional fields (RRHH + DAEM + Acreditación)
            fecha_ingreso_val = _parse_date_cell(_cell_raw(row, "fecha_ingreso"))
            seguro_social_val = _cell(row, "seguro_social") or None

            daem_flag = _parse_bool_cell(_cell_raw(row, "daem"))
            daem_codigo_val = (_cell(row, "daem_codigo") or None) if daem_flag else None
            daem_emision_val = _parse_date_cell(_cell_raw(row, "daem_emision")) if daem_flag else None
            daem_venc_val = _parse_date_cell(_cell_raw(row, "daem_venc")) if daem_flag else None

            acr_flag = _parse_bool_cell(_cell_raw(row, "acr"))
            acr_codigo_val = (_cell(row, "acr_codigo") or None) if acr_flag else None
            acr_emision_val = _parse_date_cell(_cell_raw(row, "acr_emision")) if acr_flag else None
            acr_venc_val = _parse_date_cell(_cell_raw(row, "acr_venc")) if acr_flag else None

            obj = Usuario(
                empresa_id=user.empresa_id,
                nombre=nombre,
                role=role,
                codigo_empleado=codigo,
                cedula=cedula,
                telefono=telefono,
                email=email,
                cargo_id=cargo_id,
                pin_hash=pin_hash_val,
                password_hash=password_hash_val,
                must_change_password=must_change_pwd,
                fecha_ingreso=fecha_ingreso_val,
                seguro_social=seguro_social_val,
                daem=daem_flag,
                daem_codigo=daem_codigo_val,
                daem_fecha_emision=daem_emision_val,
                daem_fecha_vencimiento=daem_venc_val,
                acreditacion=acr_flag,
                acreditacion_codigo=acr_codigo_val,
                acreditacion_fecha_emision=acr_emision_val,
                acreditacion_fecha_vencimiento=acr_venc_val,
            ).model_dump()
            await db.usuarios.insert_one(obj)
            created += 1
            if pin_plain:
                pin_list.append({"codigo": codigo, "nombre": nombre, "pin": pin_plain})
        except Exception as ex:
            errors.append({"row": row_num, "codigo": codigo, "message": f"Error al guardar: {ex}"})
            skipped += 1

    return {
        "created": created,
        "skipped": skipped,
        "errors": errors,
        "pins": pin_list,  # admin can copy these to deliver to guards
    }


# =====================================================================
# Asignaciones — Plantilla XLSX e Importación masiva.
# Reglas: cada fila crea una asignación de UN oficial a UN objetivo
# durante un rango de fechas [fecha, fecha_fin]. Se valida solapamiento
# contra asignaciones existentes del mismo oficial a otro objetivo/cliente
# (mismas reglas que el endpoint POST /asignaciones del CRUD).
# =====================================================================

ASIG_IMPORT_HEADERS = [
    "Código empleado", "Objetivo", "Puesto", "Turno",
    "Fecha inicio (YYYY-MM-DD)", "Fecha fin (YYYY-MM-DD)", "Habilitado",
]


@exports_router.get("/asignaciones-template.xlsx")
async def export_asignaciones_template_xlsx(
    user: CurrentUser = Depends(require_roles(*ADMIN_ROLES)),
):
    """Plantilla vacía con columnas y una fila de ejemplo + hoja de
    instrucciones para la importación masiva de asignaciones."""
    wb = Workbook()
    ws = wb.active
    ws.title = "Asignaciones"
    ws.append(ASIG_IMPORT_HEADERS)
    ws.append([
        "EMP-001", "Bac San Marcos", "Garita Norte", "Turno A",
        "2026-06-15", "2026-06-21", "Sí",
    ])
    _style_header(ws, len(ASIG_IMPORT_HEADERS))
    _autosize(ws, ASIG_IMPORT_HEADERS)

    info = wb.create_sheet("Instrucciones")
    info.append(["Campo", "Obligatorio", "Notas"])
    info.append(["Código empleado", "Sí", "Código del oficial existente en la empresa."])
    info.append(["Objetivo", "Sí", "Debe coincidir (case-insensitive) con el nombre de un Objetivo existente."])
    info.append(["Puesto", "No", "Si se incluye, debe pertenecer al Objetivo indicado."])
    info.append(["Turno", "No", "Si se incluye, debe pertenecer al Objetivo indicado."])
    info.append(["Fecha inicio", "Sí", "Formato: YYYY-MM-DD. Día del rango."])
    info.append(["Fecha fin", "Sí", "Formato: YYYY-MM-DD. Igual a inicio = un solo día."])
    info.append(["Habilitado", "No", "Sí / No (default: Sí)."])
    info.append([])
    info.append(["Notas:"])
    info.append(["- El Cliente se deduce automáticamente del Objetivo."])
    info.append(["- Se rechazará la fila si el oficial ya tiene asignación a OTRO objetivo o cliente en el mismo rango."])
    info.append(["- Filas con datos incompletos o referencias inexistentes se reportarán en el resumen."])
    _style_header(info, 3)
    _autosize(info, ["Campo", "Obligatorio", "Notas"])

    return _xlsx_response(wb, "asignaciones_plantilla.xlsx")


@exports_router.post("/asignaciones/import")
async def import_asignaciones_xlsx(
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    """Bulk import de asignaciones desde XLSX.
    Multipart/form-data con campo `file`.
    Returns { created, skipped, errors: [{row, oficial, message}] }.
    """
    await enforce_perm(request.app.state.db, user, "asignaciones", "create")
    from openpyxl import load_workbook
    from models import Asignacion

    form = await request.form()
    upload = form.get("file")
    if upload is None or not hasattr(upload, "read"):
        raise HTTPException(status_code=400, detail="Archivo no recibido (campo 'file')")
    raw = await upload.read()
    if not raw:
        raise HTTPException(status_code=400, detail="Archivo vacío")
    try:
        wb = load_workbook(io.BytesIO(raw), data_only=True, read_only=True)
    except Exception as ex:
        raise HTTPException(status_code=400, detail=f"Archivo Excel inválido: {ex}")
    ws = wb.active

    db = request.app.state.db
    scope = _scope(user, {})

    # --- Lookups por tenant ---
    oficial_by_codigo: Dict[str, Dict[str, Any]] = {}
    async for u in db.usuarios.find(
        _scope(user, {"role": "agente_seguridad", "is_active": True}),
        {"_id": 0, "id": 1, "nombre": 1, "codigo_empleado": 1},
    ):
        c = (u.get("codigo_empleado") or "").strip().lower()
        if c:
            oficial_by_codigo[c] = u

    objetivos_list = [d async for d in db.objetivos.find(scope, {"_id": 0, "id": 1, "nombre": 1, "cliente_id": 1})]
    objetivo_by_name: Dict[str, Dict[str, Any]] = {
        (o.get("nombre") or "").strip().lower(): o for o in objetivos_list
    }
    puestos_list = [d async for d in db.puestos.find(scope, {"_id": 0, "id": 1, "nombre": 1, "objetivo_id": 1})]
    turnos_list = [d async for d in db.turnos.find(scope, {"_id": 0, "id": 1, "nombre": 1, "objetivo_id": 1})]

    def _find_puesto(objetivo_id: str, nombre: str) -> Optional[str]:
        n = (nombre or "").strip().lower()
        if not n:
            return None
        for p in puestos_list:
            if p.get("objetivo_id") == objetivo_id and (p.get("nombre") or "").strip().lower() == n:
                return p["id"]
        return None

    def _find_turno(objetivo_id: str, nombre: str) -> Optional[str]:
        n = (nombre or "").strip().lower()
        if not n:
            return None
        for t in turnos_list:
            if t.get("objetivo_id") == objetivo_id and (t.get("nombre") or "").strip().lower() == n:
                return t["id"]
        return None

    created = 0
    skipped = 0
    errors: List[Dict[str, Any]] = []

    # Header detection (case-insensitive aliases)
    rows_iter = ws.iter_rows(values_only=True)
    header = next(rows_iter, None)
    if not header:
        raise HTTPException(status_code=400, detail="El archivo no contiene cabecera")
    norm_header = [(str(h).strip().lower() if h is not None else "") for h in header]
    col_aliases = {
        "codigo":     ["código empleado", "codigo empleado", "código", "codigo"],
        "objetivo":   ["objetivo"],
        "puesto":     ["puesto"],
        "turno":      ["turno"],
        "fecha":      ["fecha inicio", "fecha inicio (yyyy-mm-dd)", "fecha"],
        "fecha_fin":  ["fecha fin", "fecha fin (yyyy-mm-dd)"],
        "habilitado": ["habilitado", "activo"],
    }
    col_idx: Dict[str, int] = {}
    for key, aliases in col_aliases.items():
        for i, h in enumerate(norm_header):
            if h in aliases:
                col_idx[key] = i
                break
    for must in ("codigo", "objetivo", "fecha", "fecha_fin"):
        if must not in col_idx:
            raise HTTPException(status_code=400, detail=f"Falta columna requerida en cabecera: {must}")

    def _cell(row, key: str) -> str:
        if key not in col_idx:
            return ""
        v = row[col_idx[key]] if col_idx[key] < len(row) else None
        return "" if v is None else str(v).strip()

    def _cell_raw(row, key: str):
        if key not in col_idx:
            return None
        return row[col_idx[key]] if col_idx[key] < len(row) else None

    row_num = 1
    for row in rows_iter:
        row_num += 1
        if row is None or all((v is None or str(v).strip() == "") for v in row):
            continue
        codigo = _cell(row, "codigo").lower()
        obj_name = _cell(row, "objetivo")
        puesto_name = _cell(row, "puesto")
        turno_name = _cell(row, "turno")
        fecha_val = _parse_date_cell(_cell_raw(row, "fecha"))
        fecha_fin_val = _parse_date_cell(_cell_raw(row, "fecha_fin"))
        habilitado_val = _parse_bool_cell(_cell_raw(row, "habilitado"))
        if "habilitado" not in col_idx or _cell(row, "habilitado") == "":
            habilitado_val = True  # default true

        if not codigo:
            errors.append({"row": row_num, "oficial": "", "message": "Falta Código empleado"})
            skipped += 1
            continue
        oficial = oficial_by_codigo.get(codigo)
        if not oficial:
            errors.append({"row": row_num, "oficial": codigo, "message": "Oficial no encontrado"})
            skipped += 1
            continue
        if not obj_name:
            errors.append({"row": row_num, "oficial": codigo, "message": "Falta Objetivo"})
            skipped += 1
            continue
        obj = objetivo_by_name.get(obj_name.strip().lower())
        if not obj:
            errors.append({"row": row_num, "oficial": codigo, "message": f"Objetivo no encontrado: {obj_name}"})
            skipped += 1
            continue
        if not fecha_val or not fecha_fin_val:
            errors.append({"row": row_num, "oficial": codigo, "message": "Fechas inválidas (use YYYY-MM-DD)"})
            skipped += 1
            continue
        if fecha_fin_val < fecha_val:
            errors.append({"row": row_num, "oficial": codigo, "message": "Fecha fin debe ser >= fecha inicio"})
            skipped += 1
            continue

        puesto_id: Optional[str] = None
        if puesto_name:
            puesto_id = _find_puesto(obj["id"], puesto_name)
            if not puesto_id:
                errors.append({"row": row_num, "oficial": codigo, "message": f"Puesto '{puesto_name}' no pertenece al objetivo"})
                skipped += 1
                continue
        turno_id: Optional[str] = None
        if turno_name:
            turno_id = _find_turno(obj["id"], turno_name)
            if not turno_id:
                errors.append({"row": row_num, "oficial": codigo, "message": f"Turno '{turno_name}' no pertenece al objetivo"})
                skipped += 1
                continue

        # Overlap check (mismo oficial, otro objetivo/cliente, rango intersecta).
        overlap = await db.asignaciones.find_one({
            "empresa_id": user.empresa_id,
            "oficial_id": oficial["id"],
            "deleted_at": None,
            "habilitado": True,
            "fecha": {"$lte": fecha_fin_val},
            "$or": [
                {"fecha_fin": {"$gte": fecha_val}},
                {"fecha_fin": {"$in": [None, ""]}, "fecha": {"$gte": fecha_val, "$lte": fecha_fin_val}},
            ],
            "$nor": [{"objetivo_id": obj["id"], "cliente_id": obj.get("cliente_id")}],
        })
        if overlap:
            errors.append({
                "row": row_num, "oficial": codigo,
                "message": f"Ya asignado a otro objetivo entre {overlap.get('fecha')} y {overlap.get('fecha_fin') or overlap.get('fecha')}",
            })
            skipped += 1
            continue

        try:
            obj_payload = Asignacion(
                empresa_id=user.empresa_id,
                oficial_id=oficial["id"],
                cliente_id=obj.get("cliente_id"),
                objetivo_id=obj["id"],
                puesto_id=puesto_id,
                turno_id=turno_id,
                fecha=fecha_val,
                fecha_fin=fecha_fin_val,
                habilitado=bool(habilitado_val),
            ).model_dump()
            await db.asignaciones.insert_one(obj_payload)
            created += 1
        except Exception as ex:
            errors.append({"row": row_num, "oficial": codigo, "message": f"Error al guardar: {ex}"})
            skipped += 1

    return {"created": created, "skipped": skipped, "errors": errors}
