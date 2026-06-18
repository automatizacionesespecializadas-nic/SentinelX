"""Sentinel X — Exports · helpers comunes (tenant scope, formato fechas,
styling base de Excel). Aislados de la lógica de cada exporte para que
cualquier módulo pueda reusarlos sin acoplarse a otros."""
import io
from datetime import datetime, timezone, timedelta
from typing import Any, Dict, List, Optional

from fastapi.responses import StreamingResponse
from openpyxl import Workbook
from openpyxl.styles import Font, PatternFill, Alignment, Border, Side
from openpyxl.utils import get_column_letter

from auth import CurrentUser
from tz_utils import now_in_tenant


# Roles autorizados a consultar/descargar exports estándar. Heredado del
# archivo monolítico original — NO cambiar sin coordinar con todos los
# endpoints exportadores.
ADMIN_ROLES = (
    "super_admin", "admin_empresa", "gerente",
    "supervisor", "jefe", "cliente",
)

# Roles que pueden ejecutar la gestión masiva de empleados (export+import+template).
EMP_IMPORT_ROLES = ("super_admin", "admin_empresa", "gerente")


def _scope(user: CurrentUser, base: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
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
    if desde and hasta:
        return desde, hasta
    if desde and not hasta:
        return desde, datetime.now(timezone.utc).date().isoformat()
    return _date_range(days)


def _fmt_dt(ts: Any, tz) -> tuple[str, str]:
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
    if not s:
        return ""
    text = str(s)
    head = text.split("T", 1)[0].split(" ", 1)[0]
    parts = head.split("-")
    if len(parts) == 3 and all(p.isdigit() for p in parts):
        y, m, d = parts
        if len(y) == 4 and len(m) == 2 and len(d) == 2:
            return f"{d}/{m}/{y}"
    return text


def _fmt_today(tz) -> str:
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
