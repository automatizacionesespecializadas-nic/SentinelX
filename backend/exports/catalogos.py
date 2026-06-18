"""Sentinel X — Exports · Catálogos (export + plantilla + import masivo) para:
  - Clientes
  - Objetivos
  - Puestos
  - Puntos de Control

Todos los endpoints usan `enforce_perm` (export → action="export", import → "create")
para que respeten la matriz dinámica de permisos como Empleados/Asignaciones.
"""
import io
from datetime import datetime
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, Depends, HTTPException, Request
from openpyxl import Workbook, load_workbook

from auth import CurrentUser, get_current_user
from models import Cliente, Objetivo, Puesto, PuntoControl
from permisos_routes import enforce_perm

from ._common import _scope, _xlsx_response, _style_header, _autosize
from ._excel import _parse_bool_cell

router = APIRouter()


# ============================================================================
# Helpers comunes
# ============================================================================
async def _build_header_index(ws, aliases: Dict[str, List[str]]) -> Dict[str, int]:
    rows_iter = ws.iter_rows(values_only=True)
    header = next(rows_iter, None)
    if not header:
        raise HTTPException(status_code=400, detail="El archivo no contiene cabecera")
    norm = [(str(h).strip().lower() if h is not None else "") for h in header]
    col_idx: Dict[str, int] = {}
    for key, alist in aliases.items():
        for i, h in enumerate(norm):
            if h in alist:
                col_idx[key] = i
                break
    return col_idx


def _cell(row, key: str, col_idx: Dict[str, int]) -> str:
    if key not in col_idx:
        return ""
    v = row[col_idx[key]] if col_idx[key] < len(row) else None
    return "" if v is None else str(v).strip()


def _load_xlsx(raw: bytes) -> Any:
    try:
        wb = load_workbook(io.BytesIO(raw), data_only=True, read_only=True)
    except Exception as ex:
        raise HTTPException(status_code=400, detail=f"Archivo Excel inválido: {ex}")
    return wb.active


def _info_sheet(wb: Workbook, rows: List[List[str]]):
    info = wb.create_sheet("Instrucciones")
    info.append(["Campo", "Obligatorio", "Notas"])
    for r in rows:
        info.append(r)
    _style_header(info, 3)
    _autosize(info, ["Campo", "Obligatorio", "Notas"])


async def _read_upload(request: Request) -> bytes:
    form = await request.form()
    upload = form.get("file")
    if upload is None or not hasattr(upload, "read"):
        raise HTTPException(status_code=400, detail="Archivo no recibido (campo 'file')")
    raw = await upload.read()
    if not raw:
        raise HTTPException(status_code=400, detail="Archivo vacío")
    return raw


# ============================================================================
# CLIENTES
# ============================================================================
CLI_HEADERS = ["Nombre", "RUC", "Contacto", "Teléfono", "Correo", "Vendedor", "Habilitado"]


@router.get("/clientes.xlsx")
async def export_clientes_xlsx(request: Request, user: CurrentUser = Depends(get_current_user)):
    db = request.app.state.db
    await enforce_perm(db, user, "clientes", "export")
    rows = [d async for d in db.clientes.find(_scope(user, {}), {"_id": 0}).sort("nombre", 1)]
    vendedores = {d["id"]: d["nombre"] async for d in db.vendedores.find(_scope(user, {}), {"_id": 0, "id": 1, "nombre": 1})}
    wb = Workbook(); ws = wb.active; ws.title = "Clientes"
    ws.append(CLI_HEADERS)
    for r in rows:
        ws.append([
            r.get("nombre", ""), r.get("ruc", "") or "", r.get("contacto", "") or "",
            r.get("telefono", "") or "", r.get("correo", "") or "",
            vendedores.get(r.get("vendedor_id"), ""),
            "Sí" if r.get("habilitado") else "No",
        ])
    _style_header(ws, len(CLI_HEADERS)); _autosize(ws, CLI_HEADERS)
    return _xlsx_response(wb, f"clientes_{datetime.now().strftime('%Y%m%d_%H%M')}.xlsx")


@router.get("/clientes-template.xlsx")
async def export_clientes_template_xlsx(request: Request, user: CurrentUser = Depends(get_current_user)):
    await enforce_perm(request.app.state.db, user, "clientes", "export")
    wb = Workbook(); ws = wb.active; ws.title = "Clientes"
    ws.append(CLI_HEADERS)
    ws.append(["Bac San Marcos", "1234567-8", "Juan Pérez", "+507 6000-0000",
               "contacto@bsm.com", "Vendedor X", "Sí"])
    _style_header(ws, len(CLI_HEADERS)); _autosize(ws, CLI_HEADERS)
    _info_sheet(wb, [
        ["Nombre", "Sí", "Único por empresa."],
        ["RUC", "No", "Identificación tributaria."],
        ["Contacto", "No", "Nombre de la persona contacto."],
        ["Teléfono", "No", "Cualquier formato."],
        ["Correo", "No", "Email del contacto."],
        ["Vendedor", "No", "Debe coincidir (case-insensitive) con el nombre de un Vendedor existente."],
        ["Habilitado", "No", "Sí / No (default: Sí)."],
    ])
    return _xlsx_response(wb, "clientes_plantilla.xlsx")


@router.post("/clientes/import")
async def import_clientes_xlsx(request: Request, user: CurrentUser = Depends(get_current_user)):
    db = request.app.state.db
    await enforce_perm(db, user, "clientes", "create")
    ws = _load_xlsx(await _read_upload(request))
    aliases = {
        "nombre": ["nombre"], "ruc": ["ruc"], "contacto": ["contacto"],
        "telefono": ["teléfono", "telefono"], "correo": ["correo", "email"],
        "vendedor": ["vendedor"], "habilitado": ["habilitado", "activo"],
    }
    col_idx = await _build_header_index(ws, aliases)
    if "nombre" not in col_idx:
        raise HTTPException(status_code=400, detail="Falta columna requerida: Nombre")

    vendedor_by_name = {(d.get("nombre") or "").strip().lower(): d["id"]
                       async for d in db.vendedores.find(_scope(user, {}), {"_id": 0, "id": 1, "nombre": 1})}
    created, skipped = 0, 0
    errors: List[Dict[str, Any]] = []
    row_num = 1
    for row in ws.iter_rows(min_row=2, values_only=True):
        row_num += 1
        if row is None or all((v is None or str(v).strip() == "") for v in row):
            continue
        nombre = _cell(row, "nombre", col_idx)
        if not nombre:
            errors.append({"row": row_num, "message": "Falta Nombre"}); skipped += 1; continue
        if await db.clientes.find_one({"empresa_id": user.empresa_id, "nombre": nombre, "deleted_at": None}):
            errors.append({"row": row_num, "codigo": nombre, "message": "Cliente ya existe"}); skipped += 1; continue
        vid: Optional[str] = None
        vendedor_name = _cell(row, "vendedor", col_idx)
        if vendedor_name:
            vid = vendedor_by_name.get(vendedor_name.lower())
            if not vid:
                errors.append({"row": row_num, "codigo": nombre, "message": f"Vendedor no encontrado: {vendedor_name}"})
                skipped += 1; continue
        habilitado_raw = _cell(row, "habilitado", col_idx)
        habilitado = _parse_bool_cell(habilitado_raw) if habilitado_raw else True
        try:
            doc = Cliente(
                empresa_id=user.empresa_id, nombre=nombre,
                ruc=_cell(row, "ruc", col_idx) or None,
                contacto=_cell(row, "contacto", col_idx) or None,
                telefono=_cell(row, "telefono", col_idx) or None,
                correo=(_cell(row, "correo", col_idx) or "").lower() or None,
                vendedor_id=vid, habilitado=habilitado,
            ).model_dump()
            await db.clientes.insert_one(doc); created += 1
        except Exception as ex:
            errors.append({"row": row_num, "codigo": nombre, "message": f"Error al guardar: {ex}"}); skipped += 1
    return {"created": created, "skipped": skipped, "errors": errors}


# ============================================================================
# OBJETIVOS
# ============================================================================
OBJ_HEADERS = ["Nombre", "Cliente", "Tipo", "Contacto", "Teléfono", "Correo", "Habilitado"]


@router.get("/objetivos.xlsx")
async def export_objetivos_xlsx(request: Request, user: CurrentUser = Depends(get_current_user)):
    db = request.app.state.db
    await enforce_perm(db, user, "objetivos", "export")
    rows = [d async for d in db.objetivos.find(_scope(user, {}), {"_id": 0}).sort("nombre", 1)]
    clientes = {d["id"]: d["nombre"] async for d in db.clientes.find(_scope(user, {}), {"_id": 0, "id": 1, "nombre": 1})}
    wb = Workbook(); ws = wb.active; ws.title = "Objetivos"
    ws.append(OBJ_HEADERS)
    for r in rows:
        ws.append([
            r.get("nombre", ""), clientes.get(r.get("cliente_id"), ""),
            r.get("tipo", "") or "", r.get("contacto", "") or "",
            r.get("telefono", "") or "", r.get("correo", "") or "",
            "Sí" if r.get("habilitado") else "No",
        ])
    _style_header(ws, len(OBJ_HEADERS)); _autosize(ws, OBJ_HEADERS)
    return _xlsx_response(wb, f"objetivos_{datetime.now().strftime('%Y%m%d_%H%M')}.xlsx")


@router.get("/objetivos-template.xlsx")
async def export_objetivos_template_xlsx(request: Request, user: CurrentUser = Depends(get_current_user)):
    await enforce_perm(request.app.state.db, user, "objetivos", "export")
    wb = Workbook(); ws = wb.active; ws.title = "Objetivos"
    ws.append(OBJ_HEADERS)
    ws.append(["Sucursal Central", "Bac San Marcos", "Sucursal",
               "Pedro Gómez", "+507 6000-1111", "pedro@bsm.com", "Sí"])
    _style_header(ws, len(OBJ_HEADERS)); _autosize(ws, OBJ_HEADERS)
    _info_sheet(wb, [
        ["Nombre", "Sí", "Nombre del objetivo."],
        ["Cliente", "Sí", "Debe coincidir (case-insensitive) con el nombre de un Cliente existente."],
        ["Tipo", "No", "Texto libre (ej: Sucursal, Bodega, Granja)."],
        ["Contacto", "No", "Persona contacto del objetivo."],
        ["Teléfono", "No", "Teléfono de contacto."],
        ["Correo", "No", "Email de contacto."],
        ["Habilitado", "No", "Sí / No (default: Sí)."],
    ])
    return _xlsx_response(wb, "objetivos_plantilla.xlsx")


@router.post("/objetivos/import")
async def import_objetivos_xlsx(request: Request, user: CurrentUser = Depends(get_current_user)):
    db = request.app.state.db
    await enforce_perm(db, user, "objetivos", "create")
    ws = _load_xlsx(await _read_upload(request))
    col_idx = await _build_header_index(ws, {
        "nombre": ["nombre"], "cliente": ["cliente"], "tipo": ["tipo"],
        "contacto": ["contacto"], "telefono": ["teléfono", "telefono"],
        "correo": ["correo", "email"], "habilitado": ["habilitado", "activo"],
    })
    for must in ("nombre", "cliente"):
        if must not in col_idx:
            raise HTTPException(status_code=400, detail=f"Falta columna requerida: {must}")
    cliente_by_name = {(d.get("nombre") or "").strip().lower(): d["id"]
                       async for d in db.clientes.find(_scope(user, {}), {"_id": 0, "id": 1, "nombre": 1})}
    created, skipped = 0, 0
    errors: List[Dict[str, Any]] = []
    row_num = 1
    for row in ws.iter_rows(min_row=2, values_only=True):
        row_num += 1
        if row is None or all((v is None or str(v).strip() == "") for v in row):
            continue
        nombre = _cell(row, "nombre", col_idx)
        cli_name = _cell(row, "cliente", col_idx)
        if not nombre or not cli_name:
            errors.append({"row": row_num, "message": "Faltan Nombre o Cliente"}); skipped += 1; continue
        cli_id = cliente_by_name.get(cli_name.lower())
        if not cli_id:
            errors.append({"row": row_num, "codigo": nombre, "message": f"Cliente no encontrado: {cli_name}"})
            skipped += 1; continue
        if await db.objetivos.find_one({"empresa_id": user.empresa_id, "cliente_id": cli_id, "nombre": nombre, "deleted_at": None}):
            errors.append({"row": row_num, "codigo": nombre, "message": "Objetivo ya existe para ese cliente"}); skipped += 1; continue
        habilitado_raw = _cell(row, "habilitado", col_idx)
        habilitado = _parse_bool_cell(habilitado_raw) if habilitado_raw else True
        try:
            doc = Objetivo(
                empresa_id=user.empresa_id, cliente_id=cli_id, nombre=nombre,
                tipo=_cell(row, "tipo", col_idx) or None,
                contacto=_cell(row, "contacto", col_idx) or None,
                telefono=_cell(row, "telefono", col_idx) or None,
                correo=(_cell(row, "correo", col_idx) or "").lower() or None,
                habilitado=habilitado,
            ).model_dump()
            await db.objetivos.insert_one(doc); created += 1
        except Exception as ex:
            errors.append({"row": row_num, "codigo": nombre, "message": f"Error al guardar: {ex}"}); skipped += 1
    return {"created": created, "skipped": skipped, "errors": errors}


# ============================================================================
# PUESTOS
# ============================================================================
PUE_HEADERS = ["Nombre", "Objetivo", "Descripción", "Realiza rondín",
               "Reporta mortandad", "Reporta producción", "Modificar hora", "Habilitado"]


@router.get("/puestos.xlsx")
async def export_puestos_xlsx(request: Request, user: CurrentUser = Depends(get_current_user)):
    db = request.app.state.db
    await enforce_perm(db, user, "puestos", "export")
    rows = [d async for d in db.puestos.find(_scope(user, {}), {"_id": 0}).sort("nombre", 1)]
    objetivos = {d["id"]: d["nombre"] async for d in db.objetivos.find(_scope(user, {}), {"_id": 0, "id": 1, "nombre": 1})}
    wb = Workbook(); ws = wb.active; ws.title = "Puestos"
    ws.append(PUE_HEADERS)
    yn = lambda b: "Sí" if b else "No"
    for r in rows:
        ws.append([
            r.get("nombre", ""), objetivos.get(r.get("objetivo_id"), ""),
            r.get("descripcion", "") or "",
            yn(r.get("realiza_rondin")), yn(r.get("reporta_mortandad")),
            yn(r.get("reporta_produccion")), yn(r.get("modificar_hora")),
            yn(r.get("habilitado")),
        ])
    _style_header(ws, len(PUE_HEADERS)); _autosize(ws, PUE_HEADERS)
    return _xlsx_response(wb, f"puestos_{datetime.now().strftime('%Y%m%d_%H%M')}.xlsx")


@router.get("/puestos-template.xlsx")
async def export_puestos_template_xlsx(request: Request, user: CurrentUser = Depends(get_current_user)):
    await enforce_perm(request.app.state.db, user, "puestos", "export")
    wb = Workbook(); ws = wb.active; ws.title = "Puestos"
    ws.append(PUE_HEADERS)
    ws.append(["Garita Norte", "Sucursal Central", "Control vehicular",
               "Sí", "No", "No", "No", "Sí"])
    _style_header(ws, len(PUE_HEADERS)); _autosize(ws, PUE_HEADERS)
    _info_sheet(wb, [
        ["Nombre", "Sí", "Nombre del puesto."],
        ["Objetivo", "Sí", "Debe coincidir con un Objetivo existente."],
        ["Descripción", "No", "Texto libre."],
        ["Realiza rondín", "No", "Sí / No (default: No)."],
        ["Reporta mortandad", "No", "Sí / No (default: No)."],
        ["Reporta producción", "No", "Sí / No (default: No)."],
        ["Modificar hora", "No", "Sí / No (default: No)."],
        ["Habilitado", "No", "Sí / No (default: Sí)."],
    ])
    return _xlsx_response(wb, "puestos_plantilla.xlsx")


@router.post("/puestos/import")
async def import_puestos_xlsx(request: Request, user: CurrentUser = Depends(get_current_user)):
    db = request.app.state.db
    await enforce_perm(db, user, "puestos", "create")
    ws = _load_xlsx(await _read_upload(request))
    col_idx = await _build_header_index(ws, {
        "nombre": ["nombre"], "objetivo": ["objetivo"], "descripcion": ["descripción", "descripcion"],
        "ronda": ["realiza rondín", "realiza rondin"], "mort": ["reporta mortandad"],
        "prod": ["reporta producción", "reporta produccion"], "hora": ["modificar hora"],
        "habilitado": ["habilitado", "activo"],
    })
    for must in ("nombre", "objetivo"):
        if must not in col_idx:
            raise HTTPException(status_code=400, detail=f"Falta columna requerida: {must}")
    objetivo_by_name = {(d.get("nombre") or "").strip().lower(): d
                       async for d in db.objetivos.find(_scope(user, {}), {"_id": 0, "id": 1, "nombre": 1, "cliente_id": 1})}
    created, skipped = 0, 0
    errors: List[Dict[str, Any]] = []
    row_num = 1
    for row in ws.iter_rows(min_row=2, values_only=True):
        row_num += 1
        if row is None or all((v is None or str(v).strip() == "") for v in row):
            continue
        nombre = _cell(row, "nombre", col_idx)
        obj_name = _cell(row, "objetivo", col_idx)
        if not nombre or not obj_name:
            errors.append({"row": row_num, "message": "Faltan Nombre u Objetivo"}); skipped += 1; continue
        obj = objetivo_by_name.get(obj_name.lower())
        if not obj:
            errors.append({"row": row_num, "codigo": nombre, "message": f"Objetivo no encontrado: {obj_name}"})
            skipped += 1; continue
        if await db.puestos.find_one({"empresa_id": user.empresa_id, "objetivo_id": obj["id"], "nombre": nombre, "deleted_at": None}):
            errors.append({"row": row_num, "codigo": nombre, "message": "Puesto ya existe en ese objetivo"}); skipped += 1; continue
        habilitado_raw = _cell(row, "habilitado", col_idx)
        habilitado = _parse_bool_cell(habilitado_raw) if habilitado_raw else True
        try:
            doc = Puesto(
                empresa_id=user.empresa_id, objetivo_id=obj["id"], cliente_id=obj.get("cliente_id"),
                nombre=nombre, descripcion=_cell(row, "descripcion", col_idx) or None,
                realiza_rondin=_parse_bool_cell(_cell(row, "ronda", col_idx)),
                reporta_mortandad=_parse_bool_cell(_cell(row, "mort", col_idx)),
                reporta_produccion=_parse_bool_cell(_cell(row, "prod", col_idx)),
                modificar_hora=_parse_bool_cell(_cell(row, "hora", col_idx)),
                habilitado=habilitado,
            ).model_dump()
            await db.puestos.insert_one(doc); created += 1
        except Exception as ex:
            errors.append({"row": row_num, "codigo": nombre, "message": f"Error al guardar: {ex}"}); skipped += 1
    return {"created": created, "skipped": skipped, "errors": errors}


# ============================================================================
# PUNTOS DE CONTROL
# ============================================================================
PC_HEADERS = ["Nombre", "Puesto", "Objetivo", "Descripción", "Ubicación", "Lat", "Lng", "Habilitado"]


@router.get("/puntos-control.xlsx")
async def export_puntos_control_xlsx(request: Request, user: CurrentUser = Depends(get_current_user)):
    db = request.app.state.db
    await enforce_perm(db, user, "puntos-control", "export")
    rows = [d async for d in db.puntos_control.find(_scope(user, {}), {"_id": 0}).sort("nombre", 1)]
    objetivos = {d["id"]: d["nombre"] async for d in db.objetivos.find(_scope(user, {}), {"_id": 0, "id": 1, "nombre": 1})}
    puestos = {d["id"]: d["nombre"] async for d in db.puestos.find(_scope(user, {}), {"_id": 0, "id": 1, "nombre": 1})}
    wb = Workbook(); ws = wb.active; ws.title = "Puntos de Control"
    ws.append(PC_HEADERS)
    for r in rows:
        ws.append([
            r.get("nombre", ""), puestos.get(r.get("puesto_id"), ""),
            objetivos.get(r.get("objetivo_id"), ""), r.get("descripcion", "") or "",
            r.get("ubicacion_referencia", "") or "",
            r.get("lat", "") or "", r.get("lng", "") or "",
            "Sí" if r.get("habilitado") else "No",
        ])
    _style_header(ws, len(PC_HEADERS)); _autosize(ws, PC_HEADERS)
    return _xlsx_response(wb, f"puntos_control_{datetime.now().strftime('%Y%m%d_%H%M')}.xlsx")


@router.get("/puntos-control-template.xlsx")
async def export_puntos_control_template_xlsx(request: Request, user: CurrentUser = Depends(get_current_user)):
    await enforce_perm(request.app.state.db, user, "puntos-control", "export")
    wb = Workbook(); ws = wb.active; ws.title = "Puntos de Control"
    ws.append(PC_HEADERS)
    ws.append(["Entrada Principal", "Garita Norte", "Sucursal Central",
               "Punto inicial del rondín", "Frente al portón", "8.9824", "-79.5199", "Sí"])
    _style_header(ws, len(PC_HEADERS)); _autosize(ws, PC_HEADERS)
    _info_sheet(wb, [
        ["Nombre", "Sí", "Nombre identificador del punto."],
        ["Puesto", "Sí", "Debe coincidir con un Puesto existente."],
        ["Objetivo", "No", "Se deduce del Puesto, no se requiere repetirlo."],
        ["Descripción", "No", "Texto libre."],
        ["Ubicación", "No", "Referencia física (ej. 'Frente al portón')."],
        ["Lat", "No", "Latitud GPS decimal (ej. 8.9824)."],
        ["Lng", "No", "Longitud GPS decimal (ej. -79.5199)."],
        ["Habilitado", "No", "Sí / No (default: Sí)."],
    ])
    return _xlsx_response(wb, "puntos_control_plantilla.xlsx")


@router.post("/puntos-control/import")
async def import_puntos_control_xlsx(request: Request, user: CurrentUser = Depends(get_current_user)):
    db = request.app.state.db
    await enforce_perm(db, user, "puntos-control", "create")
    ws = _load_xlsx(await _read_upload(request))
    col_idx = await _build_header_index(ws, {
        "nombre": ["nombre"], "puesto": ["puesto"], "objetivo": ["objetivo"],
        "descripcion": ["descripción", "descripcion"], "ubicacion": ["ubicación", "ubicacion"],
        "lat": ["lat", "latitud"], "lng": ["lng", "lon", "longitud"],
        "habilitado": ["habilitado", "activo"],
    })
    for must in ("nombre", "puesto"):
        if must not in col_idx:
            raise HTTPException(status_code=400, detail=f"Falta columna requerida: {must}")
    puesto_by_name = {(d.get("nombre") or "").strip().lower(): d
                     async for d in db.puestos.find(_scope(user, {}), {"_id": 0, "id": 1, "nombre": 1, "objetivo_id": 1, "cliente_id": 1})}
    created, skipped = 0, 0
    errors: List[Dict[str, Any]] = []
    row_num = 1
    for row in ws.iter_rows(min_row=2, values_only=True):
        row_num += 1
        if row is None or all((v is None or str(v).strip() == "") for v in row):
            continue
        nombre = _cell(row, "nombre", col_idx)
        pue_name = _cell(row, "puesto", col_idx)
        if not nombre or not pue_name:
            errors.append({"row": row_num, "message": "Faltan Nombre o Puesto"}); skipped += 1; continue
        pue = puesto_by_name.get(pue_name.lower())
        if not pue:
            errors.append({"row": row_num, "codigo": nombre, "message": f"Puesto no encontrado: {pue_name}"})
            skipped += 1; continue
        # Parse lat/lng numericamente
        lat_v: Optional[float] = None; lng_v: Optional[float] = None
        try:
            lt = _cell(row, "lat", col_idx)
            if lt: lat_v = float(lt.replace(",", "."))
            lg = _cell(row, "lng", col_idx)
            if lg: lng_v = float(lg.replace(",", "."))
        except Exception:
            errors.append({"row": row_num, "codigo": nombre, "message": "Lat/Lng inválidos (use formato decimal)"})
            skipped += 1; continue
        habilitado_raw = _cell(row, "habilitado", col_idx)
        habilitado = _parse_bool_cell(habilitado_raw) if habilitado_raw else True
        try:
            doc = PuntoControl(
                empresa_id=user.empresa_id, puesto_id=pue["id"],
                objetivo_id=pue.get("objetivo_id"), cliente_id=pue.get("cliente_id"),
                nombre=nombre, descripcion=_cell(row, "descripcion", col_idx) or None,
                ubicacion_referencia=_cell(row, "ubicacion", col_idx) or None,
                lat=lat_v, lng=lng_v, habilitado=habilitado,
            ).model_dump()
            await db.puntos_control.insert_one(doc); created += 1
        except Exception as ex:
            errors.append({"row": row_num, "codigo": nombre, "message": f"Error al guardar: {ex}"}); skipped += 1
    return {"created": created, "skipped": skipped, "errors": errors}
