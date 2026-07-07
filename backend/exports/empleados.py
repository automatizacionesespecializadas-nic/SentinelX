"""Sentinel X — Exports · Empleados (.xlsx + plantilla + bulk import)."""
import io
import secrets
from datetime import datetime
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, Depends, HTTPException, Request
from openpyxl import Workbook, load_workbook

from auth import CurrentUser, get_current_user, hash_secret, require_roles
from models import Usuario
from permisos_routes import enforce_perm

from ._common import (
    EMP_IMPORT_ROLES, _scope, _xlsx_response, _style_header, _autosize,
)
from ._excel import _fmt_date, _parse_date_cell, _parse_bool_cell

router = APIRouter()

# User-friendly role labels (used in the Excel file) <-> internal role codes.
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


@router.get("/empleados.xlsx")
async def export_empleados_xlsx(
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    """Export all employees of the current tenant (excluding super_admin
    cross-tenant users and soft-deleted ones)."""
    db = request.app.state.db
    # SIX SIGMA — Gate de exportación: bloquea el download del XLSX con
    # PII completo (cédula, DAEM, teléfono, email) a roles con
    # `empleados.export` = False según la matriz. super_admin y
    # admin_empresa hacen bypass automático dentro de enforce_perm.
    await enforce_perm(db, user, "empleados", "export")
    q = _scope(user, {"role": {"$ne": "super_admin"}})
    rows = [d async for d in db.usuarios.find(q, {"_id": 0}).sort("nombre", 1)]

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


@router.get("/empleados-template.xlsx")
async def export_empleados_template_xlsx(
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    await enforce_perm(request.app.state.db, user, "empleados", "export")
    """Empty Excel template with the importable columns + one example row
    + a small instructions sheet."""
    wb = Workbook()
    ws = wb.active
    ws.title = "Empleados"
    ws.append(EMP_IMPORT_HEADERS)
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


@router.post("/empleados/import")
async def import_empleados_xlsx(
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    """Bulk-import employees from an XLSX upload.
    Expects multipart/form-data with field `file`.
    Returns { created, skipped, errors: [{row, codigo, message}] }.
    """
    await enforce_perm(request.app.state.db, user, "empleados", "create")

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
    emp = await db.empresas.find_one(
        {"id": user.empresa_id, "deleted_at": None}, {"_id": 0, "dominio_empresa": 1}
    )
    domain = (emp.get("dominio_empresa") if emp else "") or ""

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
    pin_list: List[Dict[str, str]] = []

    rows_iter = ws.iter_rows(values_only=True)
    header = next(rows_iter, None)
    if not header:
        raise HTTPException(status_code=400, detail="El archivo no contiene cabecera")
    norm_header = [(str(h).strip().lower() if h is not None else "") for h in header]
    col_aliases = {
        "nombre":   ["nombre", "name"],
        "codigo":   ["código", "codigo", "code"],
        "cedula":   ["cédula", "cedula", "id"],
        "telefono": ["teléfono", "telefono", "phone"],
        "email":    ["correo", "email"],
        "cargo":    ["cargo", "position"],
        "rol":      ["rol", "role"],
        "fecha_ingreso":   ["fecha ingreso", "fecha de ingreso", "ingreso"],
        "seguro_social":   ["seguro social", "seguro_social", "ss"],
        "daem":            ["daem"],
        "daem_codigo":     ["código daem", "codigo daem", "daem código", "daem codigo"],
        "daem_emision":    ["emisión daem", "emision daem", "daem emisión", "daem emision"],
        "daem_venc":       ["vencimiento daem", "daem vencimiento", "venc. daem"],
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
        if key not in col_idx:
            return None
        return row[col_idx[key]] if col_idx[key] < len(row) else None

    row_num = 1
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

        if role == "cliente":
            errors.append({"row": row_num, "codigo": codigo, "message": "Rol Cliente requiere vinculación manual"})
            skipped += 1
            continue

        try:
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
        "pins": pin_list,
    }
