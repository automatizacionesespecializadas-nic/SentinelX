"""Sentinel X — Exports (Fase 6).
Excel (.xlsx via openpyxl) and PDF (via reportlab) generators for:
- Bitácora
- Asignaciones
- Incidencias (alertas pánico + bitácora resaltada)
- Audit log

All exports respect tenant isolation. Streaming via StreamingResponse.
"""
import io
from datetime import datetime, timezone, timedelta
from typing import Any, Dict, List, Optional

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
    SimpleDocTemplate, Table, TableStyle, Paragraph, Spacer, PageBreak
)
from reportlab.lib.enums import TA_CENTER, TA_LEFT

from auth import CurrentUser, get_current_user, require_roles


exports_router = APIRouter(prefix="/api/v1/export")

ADMIN_ROLES = ("super_admin", "admin_empresa", "supervisor")


# ---------------- helpers ----------------
def _scope(user: CurrentUser, base: Dict[str, Any] | None = None) -> Dict[str, Any]:
    q = dict(base or {})
    q.setdefault("deleted_at", None)
    if user.role != "super_admin":
        q["empresa_id"] = user.empresa_id
    return q


def _date_range(days: int) -> tuple[str, str]:
    today = datetime.now(timezone.utc).date()
    start = (today - timedelta(days=days - 1)).isoformat()
    end = today.isoformat()
    return start, end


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
    objetivo_id: Optional[str] = Query(None),
    oficial_id: Optional[str] = Query(None),
    user: CurrentUser = Depends(require_roles(*ADMIN_ROLES)),
):
    db = request.app.state.db
    start, _ = _date_range(days)
    q = _scope(user, {"fecha_operativa": {"$gte": start}})
    if objetivo_id:
        q["objetivo_id"] = objetivo_id
    if oficial_id:
        q["oficial_id"] = oficial_id

    cursor = db.bitacora.find(q, {"_id": 0}).sort("created_at", -1)
    rows = [doc async for doc in cursor]

    # Enrich
    obj_ids = {r.get("objetivo_id") for r in rows if r.get("objetivo_id")}
    off_ids = {r.get("oficial_id") for r in rows if r.get("oficial_id")}
    objetivos = {
        d["id"]: d["nombre"]
        async for d in db.objetivos.find({"id": {"$in": list(obj_ids)}}, {"_id": 0, "id": 1, "nombre": 1})
    }
    oficiales = {
        d["id"]: d["nombre"]
        async for d in db.usuarios.find({"id": {"$in": list(off_ids)}}, {"_id": 0, "id": 1, "nombre": 1})
    }

    wb = Workbook()
    ws = wb.active
    ws.title = "Bitácora"
    headers = ["Fecha", "Hora", "Oficial", "Objetivo", "Tipo", "Descripción"]
    ws.append(headers)
    for r in rows:
        ts = r.get("created_at")
        ts_str = ts.isoformat() if isinstance(ts, datetime) else str(ts or "")
        fecha = r.get("fecha_operativa") or (ts_str.split("T")[0] if ts_str else "")
        hora = ts_str.split("T")[1][:8] if "T" in ts_str else ""
        ws.append([
            fecha,
            hora,
            oficiales.get(r.get("oficial_id"), "—"),
            objetivos.get(r.get("objetivo_id"), "—"),
            r.get("tipo") or r.get("tipo_incidencia") or "—",
            (r.get("descripcion") or "")[:500],
        ])
    _style_header(ws, len(headers))
    _autosize(ws, headers)
    return _xlsx_response(wb, f"bitacora_{datetime.now().strftime('%Y%m%d_%H%M')}.xlsx")


# ---------------- /export/asignaciones.xlsx ----------------
@exports_router.get("/asignaciones.xlsx")
async def export_asignaciones_xlsx(
    request: Request,
    fecha: Optional[str] = Query(None, description="YYYY-MM-DD; default = hoy"),
    user: CurrentUser = Depends(require_roles(*ADMIN_ROLES)),
):
    db = request.app.state.db
    fecha = fecha or datetime.now(timezone.utc).date().isoformat()
    q = _scope(user, {"fecha": fecha, "habilitado": True})
    rows = [d async for d in db.asignaciones.find(q, {"_id": 0})]

    objetivos = {d["id"]: d["nombre"] async for d in db.objetivos.find({}, {"_id": 0, "id": 1, "nombre": 1})}
    clientes = {d["id"]: d["nombre"] async for d in db.clientes.find({}, {"_id": 0, "id": 1, "nombre": 1})}
    oficiales = {d["id"]: {"nombre": d["nombre"], "codigo": d.get("codigo_empleado")}
                 async for d in db.usuarios.find({"role": "agente_seguridad"}, {"_id": 0, "id": 1, "nombre": 1, "codigo_empleado": 1})}

    wb = Workbook()
    ws = wb.active
    ws.title = f"Asignaciones {fecha}"
    headers = ["Fecha", "Código", "Oficial", "Cliente", "Objetivo", "Habilitado"]
    ws.append(headers)
    for r in rows:
        o = oficiales.get(r.get("oficial_id"), {})
        ws.append([
            r.get("fecha"),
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
    cutoff = datetime.now(timezone.utc) - timedelta(days=days)
    q: Dict[str, Any] = {"ts": {"$gte": cutoff}}
    if user.role != "super_admin":
        q["empresa_id"] = user.empresa_id
    rows = [d async for d in db.audit_log.find(q, {"_id": 0}).sort("ts", -1).limit(5000)]

    wb = Workbook()
    ws = wb.active
    ws.title = "Auditoría"
    headers = ["Timestamp", "Usuario", "Rol", "Acción", "Recurso", "ID Recurso", "IP"]
    ws.append(headers)
    for r in rows:
        ts = r.get("ts")
        ws.append([
            ts.isoformat() if isinstance(ts, datetime) else str(ts or ""),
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


# ---------------- /export/incidencias.pdf ----------------
@exports_router.get("/incidencias.pdf")
async def export_incidencias_pdf(
    request: Request,
    days: int = Query(7, ge=1, le=90),
    user: CurrentUser = Depends(require_roles(*ADMIN_ROLES)),
):
    db = request.app.state.db
    cutoff = datetime.now(timezone.utc) - timedelta(days=days)
    q = _scope(user, {"created_at": {"$gte": cutoff}})
    alerts = [d async for d in db.alertas_panico.find(q, {"_id": 0}).sort("created_at", -1)]

    # Enrich
    off_ids = list({a.get("oficial_id") for a in alerts if a.get("oficial_id")})
    oficiales = {
        d["id"]: d["nombre"]
        async for d in db.usuarios.find({"id": {"$in": off_ids}}, {"_id": 0, "id": 1, "nombre": 1})
    }

    # Get empresa branding
    emp = await db.empresas.find_one({"id": user.empresa_id}, {"_id": 0}) if user.role != "super_admin" else None
    empresa_nombre = emp["nombre"] if emp else "Todas las empresas"

    buf = io.BytesIO()
    doc = SimpleDocTemplate(
        buf,
        pagesize=landscape(A4),
        leftMargin=15 * mm,
        rightMargin=15 * mm,
        topMargin=15 * mm,
        bottomMargin=15 * mm,
        title="Reporte de Incidencias — Sentinel X",
    )
    styles = getSampleStyleSheet()
    h1 = ParagraphStyle("h1", parent=styles["Heading1"], fontSize=18, textColor=rl_colors.HexColor("#00E5FF"))
    sub = ParagraphStyle("sub", parent=styles["Normal"], fontSize=10, textColor=rl_colors.HexColor("#666666"))
    story: List[Any] = []
    story.append(Paragraph(f"SENTINEL X — Reporte de Incidencias", h1))
    story.append(Paragraph(f"{empresa_nombre} · Últimos {days} días · Generado {datetime.now().strftime('%Y-%m-%d %H:%M')} UTC", sub))
    story.append(Spacer(1, 8 * mm))

    if not alerts:
        story.append(Paragraph("Sin alertas en el período seleccionado.", styles["Normal"]))
    else:
        data = [["Timestamp", "Oficial", "Estado", "Lat", "Lng", "Comentarios"]]
        for a in alerts:
            ts = a.get("created_at")
            ts_str = ts.strftime("%Y-%m-%d %H:%M") if isinstance(ts, datetime) else str(ts or "")
            data.append([
                ts_str,
                oficiales.get(a.get("oficial_id"), "—"),
                a.get("estado", "—"),
                f"{a.get('lat'):.5f}" if a.get("lat") is not None else "—",
                f"{a.get('lng'):.5f}" if a.get("lng") is not None else "—",
                (a.get("comentarios") or a.get("atendido_por_nombre") or "")[:80],
            ])
        tbl = Table(data, repeatRows=1, colWidths=[35*mm, 50*mm, 25*mm, 25*mm, 25*mm, 80*mm])
        tbl.setStyle(TableStyle([
            ("BACKGROUND", (0, 0), (-1, 0), rl_colors.HexColor("#0F0F13")),
            ("TEXTCOLOR", (0, 0), (-1, 0), rl_colors.white),
            ("FONTNAME", (0, 0), (-1, 0), "Helvetica-Bold"),
            ("FONTSIZE", (0, 0), (-1, 0), 10),
            ("FONTSIZE", (0, 1), (-1, -1), 9),
            ("ROWBACKGROUNDS", (0, 1), (-1, -1), [rl_colors.HexColor("#F7F7F7"), rl_colors.white]),
            ("GRID", (0, 0), (-1, -1), 0.25, rl_colors.HexColor("#CCCCCC")),
            ("ALIGN", (0, 0), (-1, -1), "LEFT"),
            ("VALIGN", (0, 0), (-1, -1), "MIDDLE"),
            ("BOTTOMPADDING", (0, 0), (-1, 0), 8),
            ("TOPPADDING", (0, 0), (-1, 0), 8),
        ]))
        story.append(tbl)

    story.append(Spacer(1, 10 * mm))
    story.append(Paragraph(
        f"Total: {len(alerts)} alerta(s) — Documento generado automáticamente por Sentinel X.",
        sub,
    ))

    doc.build(story)
    buf.seek(0)
    return StreamingResponse(
        buf,
        media_type="application/pdf",
        headers={"Content-Disposition": f'attachment; filename="incidencias_{datetime.now().strftime("%Y%m%d")}.pdf"'},
    )


# ---------------- /export/bitacora.pdf ----------------
@exports_router.get("/bitacora.pdf")
async def export_bitacora_pdf(
    request: Request,
    days: int = Query(7, ge=1, le=90),
    objetivo_id: Optional[str] = Query(None),
    user: CurrentUser = Depends(require_roles(*ADMIN_ROLES)),
):
    db = request.app.state.db
    start, _ = _date_range(days)
    q = _scope(user, {"fecha_operativa": {"$gte": start}})
    if objetivo_id:
        q["objetivo_id"] = objetivo_id
    rows = [d async for d in db.bitacora.find(q, {"_id": 0}).sort("created_at", -1).limit(500)]

    obj_ids = list({r.get("objetivo_id") for r in rows if r.get("objetivo_id")})
    off_ids = list({r.get("oficial_id") for r in rows if r.get("oficial_id")})
    objetivos = {d["id"]: d["nombre"] async for d in db.objetivos.find({"id": {"$in": obj_ids}}, {"_id": 0, "id": 1, "nombre": 1})}
    oficiales = {d["id"]: d["nombre"] async for d in db.usuarios.find({"id": {"$in": off_ids}}, {"_id": 0, "id": 1, "nombre": 1})}
    emp = await db.empresas.find_one({"id": user.empresa_id}, {"_id": 0}) if user.role != "super_admin" else None
    empresa_nombre = emp["nombre"] if emp else "Todas las empresas"

    buf = io.BytesIO()
    doc = SimpleDocTemplate(buf, pagesize=A4, leftMargin=12*mm, rightMargin=12*mm, topMargin=12*mm, bottomMargin=12*mm, title="Bitácora — Sentinel X")
    styles = getSampleStyleSheet()
    h1 = ParagraphStyle("h1", parent=styles["Heading1"], fontSize=16, textColor=rl_colors.HexColor("#00E5FF"))
    sub = ParagraphStyle("sub", parent=styles["Normal"], fontSize=9, textColor=rl_colors.HexColor("#555555"))
    story: List[Any] = []
    story.append(Paragraph("SENTINEL X — Bitácora Digital", h1))
    story.append(Paragraph(f"{empresa_nombre} · Últimos {days} días · Generado {datetime.now().strftime('%Y-%m-%d %H:%M')} UTC", sub))
    story.append(Spacer(1, 6 * mm))

    if not rows:
        story.append(Paragraph("Sin registros en el período seleccionado.", styles["Normal"]))
    else:
        data = [["Fecha", "Oficial", "Objetivo", "Tipo", "Descripción"]]
        for r in rows:
            ts = r.get("created_at")
            ts_str = ts.strftime("%Y-%m-%d %H:%M") if isinstance(ts, datetime) else str(ts or "")
            data.append([
                ts_str,
                oficiales.get(r.get("oficial_id"), "—"),
                objetivos.get(r.get("objetivo_id"), "—"),
                r.get("tipo") or "—",
                Paragraph((r.get("descripcion") or "")[:300], styles["Normal"]),
            ])
        tbl = Table(data, repeatRows=1, colWidths=[28*mm, 30*mm, 35*mm, 22*mm, 70*mm])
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

    story.append(Spacer(1, 8 * mm))
    story.append(Paragraph(f"Total: {len(rows)} registro(s).", sub))
    doc.build(story)
    buf.seek(0)
    return StreamingResponse(
        buf,
        media_type="application/pdf",
        headers={"Content-Disposition": f'attachment; filename="bitacora_{datetime.now().strftime("%Y%m%d")}.pdf"'},
    )
