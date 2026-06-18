"""Sentinel X — Exports · PDF builders (ReportLab).

Mantiene la lógica de composición de PDFs reutilizable por todos los
exports que generan documentos: bitácora, incidencias, rondines, bajas.
"""
import io
import base64
import re
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional

from fastapi.responses import StreamingResponse
from reportlab.lib import colors as rl_colors
from reportlab.lib.pagesizes import A4, landscape
from reportlab.lib.styles import getSampleStyleSheet, ParagraphStyle
from reportlab.lib.units import mm
from reportlab.platypus import (
    SimpleDocTemplate, Table, TableStyle, Paragraph, Spacer, PageBreak,
    KeepTogether, Image as RLImage,
)
from reportlab.lib.enums import TA_CENTER, TA_LEFT  # noqa: F401

from ._common import _fmt_iso_date


def _decode_data_uri_logo(data_uri: Optional[str]) -> Optional[io.BytesIO]:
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
    buf = _decode_data_uri_logo(data_uri)
    if not buf:
        return None
    try:
        return RLImage(buf, width=max_w, height=max_h, kind="proportional")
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
    """Build the list of flowables for ONE report section."""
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

    # --- (4b) Photo blocks (2x2 grid per incident/sesión) ---
    if photo_blocks:
        story.append(Spacer(1, 6 * mm))
        story.append(Paragraph("Evidencia fotográfica", section_title))
        cell_w = 85 * mm
        cell_h = 60 * mm
        for block in photo_blocks:
            header = block.get("header", "")
            photos = (block.get("photos") or [])[:4]
            if not photos:
                continue
            story.append(Spacer(1, 3 * mm))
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
    """Single-section landscape PDF."""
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
    objetivo) pair separated by mandatory PageBreak."""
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
