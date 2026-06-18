"""Sentinel X — Exports · Asignaciones (.xlsx + plantilla + bulk import).

Reglas: cada fila crea una asignación de UN oficial a UN objetivo durante un
rango de fechas [fecha, fecha_fin]. Valida solapamiento contra asignaciones
existentes del mismo oficial a otro objetivo/cliente.
"""
import io
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from openpyxl import Workbook, load_workbook

from auth import CurrentUser, get_current_user, require_roles
from models import Asignacion
from permisos_routes import enforce_perm

from ._common import (
    ADMIN_ROLES, _scope, _fmt_iso_date,
    _xlsx_response, _style_header, _autosize,
)
from ._excel import _parse_date_cell, _parse_bool_cell

router = APIRouter()

ASIG_IMPORT_HEADERS = [
    "Código empleado", "Objetivo", "Puesto", "Turno",
    "Fecha inicio (YYYY-MM-DD)", "Fecha fin (YYYY-MM-DD)", "Habilitado",
]


@router.get("/asignaciones.xlsx")
async def export_asignaciones_xlsx(
    request: Request,
    fecha: Optional[str] = Query(None, description="YYYY-MM-DD; default = hoy"),
    user: CurrentUser = Depends(get_current_user),
):
    await enforce_perm(request.app.state.db, user, "asignaciones", "export")
    db = request.app.state.db
    fecha = fecha or datetime.now(timezone.utc).date().isoformat()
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


@router.get("/asignaciones-template.xlsx")
async def export_asignaciones_template_xlsx(
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    await enforce_perm(request.app.state.db, user, "asignaciones", "export")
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


@router.post("/asignaciones/import")
async def import_asignaciones_xlsx(
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    await enforce_perm(request.app.state.db, user, "asignaciones", "create")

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
            habilitado_val = True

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
