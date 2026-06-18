"""Sentinel X — Exports · Audit log (.xlsx)."""
from datetime import datetime, timezone, timedelta
from typing import Any, Dict

from fastapi import APIRouter, Depends, Query, Request
from openpyxl import Workbook

from auth import CurrentUser, get_current_user, require_roles
from permisos_routes import enforce_perm
from tz_utils import get_tenant_tz

from ._common import (
    ADMIN_ROLES, _fmt_dt, _xlsx_response, _style_header, _autosize,
)

router = APIRouter()


@router.get("/audit.xlsx")
async def export_audit_xlsx(
    request: Request,
    days: int = Query(30, ge=1, le=180),
    user: CurrentUser = Depends(get_current_user),
):
    await enforce_perm(request.app.state.db, user, "auditoria", "export")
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
            fecha, hora,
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
