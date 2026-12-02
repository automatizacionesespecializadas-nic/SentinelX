"""
storage_routes.py — Endpoints REST para subir archivos al bucket.

Endpoints:
  POST /api/v1/files/upload              — upload multipart genérico
  POST /api/v1/files/upload-base64       — upload con body JSON {data: base64}
  GET  /api/v1/files/presigned           — genera URL firmada temporal
  DELETE /api/v1/files/{key}             — borra un objeto (admin)

Los uploads específicos (foto de empleado, logo, evidencia rondín, etc.)
se manejan en sus propias rutas que internamente llaman a storage_service.
Estos endpoints son la API universal; cada feature específica puede usar
el helper correspondiente de storage_service.py directamente.

Autenticación: todos requieren auth (JWT). Se guarda audit log del upload.
"""
from __future__ import annotations

import logging
from datetime import datetime, timezone
from typing import Optional

from fastapi import APIRouter, Depends, File, Form, HTTPException, Request, UploadFile
from pydantic import BaseModel, Field

from auth import CurrentUser, get_current_user, require_roles
import storage_service as st

log = logging.getLogger("sentinelx.storage_routes")

storage_router = APIRouter(prefix="/api/v1/files", tags=["storage"])


_ALLOWED_MIMES = {
    "image/jpeg", "image/png", "image/gif", "image/webp", "image/heic",
    "image/heif", "application/pdf",
}
_MAX_SIZE = 10 * 1024 * 1024  # 10 MB


class Base64UploadRequest(BaseModel):
    kind: str = Field(..., description="Tipo semántico: 'empresa_logo', 'cliente_logo', 'empleado_foto', 'rondin_foto', 'bitacora_foto', 'incidencia_foto', 'attendance_selfie', 'generic'")
    base64_data: str = Field(..., min_length=10, description="Datos en base64 (puede incluir el prefijo data:...;base64,)")
    # IDs según el kind — todos opcionales, la ruta sabe cuáles necesita
    empresa_id: Optional[str] = None
    cliente_id: Optional[str] = None
    empleado_id: Optional[str] = None
    objetivo_id: Optional[str] = None
    asignacion_id: Optional[str] = None
    rondin_id: Optional[str] = None
    bitacora_id: Optional[str] = None
    incidencia_id: Optional[str] = None
    session_id: Optional[str] = None
    foto_id: Optional[str] = None
    # Para kind='generic' el caller puede pasar un key explícito
    key_override: Optional[str] = None
    # Para logos: nombre de archivo custom (default 'logo.jpg')
    filename: Optional[str] = None


def _resolve_key(req: Base64UploadRequest, current_empresa_id: str) -> str:
    """Decide qué función de storage_service usar según `kind`."""
    if req.key_override:
        return req.key_override
    # Tenant isolation: el empresa_id siempre viene del token, no del body.
    emp = current_empresa_id
    if req.kind == "empresa_logo":
        return st.key_for_empresa_logo(emp, filename=req.filename or "logo.jpg")
    if req.kind == "cliente_logo":
        if not req.cliente_id:
            raise HTTPException(400, "cliente_id requerido para kind=cliente_logo")
        return st.key_for_cliente_logo(emp, req.cliente_id, filename=req.filename or "logo.jpg")
    if req.kind == "empleado_foto":
        if not (req.cliente_id and req.empleado_id):
            raise HTTPException(400, "cliente_id y empleado_id requeridos")
        return st.key_for_empleado_foto(
            emp, req.cliente_id, req.empleado_id,
            kind=req.filename or "profile",
        )
    if req.kind == "rondin_foto":
        for f in ("cliente_id", "objetivo_id", "asignacion_id", "rondin_id", "foto_id"):
            if not getattr(req, f):
                raise HTTPException(400, f"{f} requerido para rondin_foto")
        return st.key_for_rondin_foto(
            emp, req.cliente_id, req.objetivo_id,
            req.asignacion_id, req.rondin_id, req.foto_id,
        )
    if req.kind == "bitacora_foto":
        for f in ("cliente_id", "objetivo_id", "asignacion_id", "bitacora_id", "foto_id"):
            if not getattr(req, f):
                raise HTTPException(400, f"{f} requerido para bitacora_foto")
        return st.key_for_bitacora_foto(
            emp, req.cliente_id, req.objetivo_id,
            req.asignacion_id, req.bitacora_id, req.foto_id,
        )
    if req.kind == "incidencia_foto":
        for f in ("cliente_id", "objetivo_id", "asignacion_id", "incidencia_id", "foto_id"):
            if not getattr(req, f):
                raise HTTPException(400, f"{f} requerido para incidencia_foto")
        return st.key_for_incidencia_foto(
            emp, req.cliente_id, req.objetivo_id,
            req.asignacion_id, req.incidencia_id, req.foto_id,
        )
    if req.kind == "attendance_selfie":
        if not (req.cliente_id and req.empleado_id and req.session_id):
            raise HTTPException(400, "cliente_id, empleado_id, session_id requeridos")
        return st.key_for_attendance_selfie(
            emp, req.cliente_id, req.empleado_id, req.session_id,
        )
    raise HTTPException(400, f"kind desconocido: {req.kind!r}")


@storage_router.post("/upload-base64")
async def upload_base64(
    req: Base64UploadRequest,
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    """Sube una imagen codificada en base64. Devuelve URL pública."""
    # Validar que el empresa_id del token coincide con el del body (si vino)
    if req.empresa_id and req.empresa_id != user.empresa_id:
        raise HTTPException(403, "No puedes subir archivos a otra empresa.")

    try:
        key = _resolve_key(req, current_empresa_id=user.empresa_id)
        result = await st.put_base64(
            # Pasamos key_override para evitar re-resolver
            key_prefix_fn=lambda **_k: key,
            base64_data=req.base64_data,
            key_override=key,
            metadata={
                "uploaded_by": user.user_id,
                "empresa_id": user.empresa_id,
                "kind": req.kind,
            },
        )
    except ValueError as e:
        raise HTTPException(400, f"Base64 inválido: {e}")
    except Exception as e:
        log.exception("upload-base64 falló")
        raise HTTPException(500, f"Upload falló: {type(e).__name__}: {e}")

    # Audit opcional
    try:
        db = request.app.state.db
        await db.storage_audit.insert_one({
            "action": "upload",
            "kind": req.kind,
            "key": result["key"],
            "size": result["size"],
            "content_type": result["content_type"],
            "uploaded_by": user.user_id,
            "empresa_id": user.empresa_id,
            "created_at": datetime.now(timezone.utc),
        })
    except Exception as e:
        log.warning("storage_audit insert falló: %s", e)

    return result


@storage_router.post("/upload")
async def upload_multipart(
    request: Request,
    kind: str = Form(...),
    file: UploadFile = File(...),
    cliente_id: Optional[str] = Form(None),
    empleado_id: Optional[str] = Form(None),
    objetivo_id: Optional[str] = Form(None),
    asignacion_id: Optional[str] = Form(None),
    rondin_id: Optional[str] = Form(None),
    bitacora_id: Optional[str] = Form(None),
    incidencia_id: Optional[str] = Form(None),
    session_id: Optional[str] = Form(None),
    foto_id: Optional[str] = Form(None),
    filename: Optional[str] = Form(None),
    user: CurrentUser = Depends(get_current_user),
):
    """Sube un archivo vía multipart/form-data."""
    body = await file.read()
    if len(body) > _MAX_SIZE:
        raise HTTPException(413, f"Archivo demasiado grande ({len(body)} > {_MAX_SIZE})")
    if len(body) == 0:
        raise HTTPException(400, "Archivo vacío")
    content_type = file.content_type or "application/octet-stream"
    # Safety net: algunos clientes móviles (expo/fetch sobre file://) mandan
    # Blobs sin type → multipart envía application/octet-stream. Si el filename
    # tiene extensión reconocible, inferimos el mime antes de rechazar 415.
    if content_type == "application/octet-stream" and file.filename:
        lower = file.filename.lower()
        if lower.endswith(".jpg") or lower.endswith(".jpeg"):
            content_type = "image/jpeg"
        elif lower.endswith(".png"):
            content_type = "image/png"
        elif lower.endswith(".webp"):
            content_type = "image/webp"
        elif lower.endswith(".heic"):
            content_type = "image/heic"
        elif lower.endswith(".heif"):
            content_type = "image/heif"
        elif lower.endswith(".pdf"):
            content_type = "application/pdf"
        elif lower.endswith(".gif"):
            content_type = "image/gif"
    if content_type not in _ALLOWED_MIMES:
        raise HTTPException(415, f"Content-type no permitido: {content_type}")

    fake_req = Base64UploadRequest(
        kind=kind, base64_data="x" * 20,  # dummy, no se usa
        cliente_id=cliente_id, empleado_id=empleado_id,
        objetivo_id=objetivo_id, asignacion_id=asignacion_id,
        rondin_id=rondin_id, bitacora_id=bitacora_id,
        incidencia_id=incidencia_id, session_id=session_id,
        foto_id=foto_id, filename=filename,
    )
    key = _resolve_key(fake_req, current_empresa_id=user.empresa_id)
    try:
        result = await st.put_bytes(
            key, body, content_type=content_type,
            metadata={
                "uploaded_by": user.user_id,
                "empresa_id": user.empresa_id,
                "kind": kind,
                "orig_filename": file.filename or "",
            },
        )
    except Exception as e:
        log.exception("upload multipart falló")
        raise HTTPException(500, f"Upload falló: {type(e).__name__}: {e}")

    try:
        db = request.app.state.db
        await db.storage_audit.insert_one({
            "action": "upload",
            "kind": kind,
            "key": result["key"],
            "size": result["size"],
            "content_type": result["content_type"],
            "uploaded_by": user.user_id,
            "empresa_id": user.empresa_id,
            "created_at": datetime.now(timezone.utc),
        })
    except Exception as e:
        log.warning("storage_audit insert falló: %s", e)

    return result


@storage_router.get("/presigned")
async def get_presigned(
    key: str,
    expires: int = 3600,
    user: CurrentUser = Depends(get_current_user),
):
    """Genera URL firmada temporal (max 24h)."""
    if expires < 60 or expires > 86400:
        raise HTTPException(400, "expires debe estar entre 60 y 86400 segundos")
    # Opcional: enforcement por prefijo — solo tu empresa
    if not key.startswith(f"SentinelX/{user.empresa_id}/") and user.role != "super_admin":
        raise HTTPException(403, "No puedes acceder a archivos de otras empresas.")
    url = await st.presigned_get_url(key, expires=expires)
    return {"key": key, "url": url, "expires_in": expires}


@storage_router.delete("/object")
async def delete_object(
    key: str,
    user: CurrentUser = Depends(require_roles("super_admin", "admin_empresa")),
):
    """Borra un objeto del bucket. Idempotente. Solo admin."""
    if not key.startswith(f"SentinelX/{user.empresa_id}/") and user.role != "super_admin":
        raise HTTPException(403, "No puedes borrar archivos de otras empresas.")
    ok = await st.delete(key)
    return {"key": key, "deleted": ok}
