"""
storage_service.py — Cliente S3-compatible para Tigris/Railway Storage.

Diseño:
  • Cliente boto3 síncrono envuelto en asyncio.to_thread (motor-friendly)
  • Estructura de carpetas basada en jerarquía del tenant:
      SentinelX/{empresa_id}/logos/empresa.jpg
      SentinelX/{empresa_id}/{cliente_id}/logos/cliente.jpg
      SentinelX/{empresa_id}/{cliente_id}/empleados/{empleado_id}/{kind}.jpg
      SentinelX/{empresa_id}/{cliente_id}/objetivos/{objetivo_id}/{asignacion_id}/rondines/{rondin_id}/{foto_id}.jpg
      SentinelX/{empresa_id}/{cliente_id}/objetivos/{objetivo_id}/{asignacion_id}/bitacoras/{bitacora_id}/{foto_id}.jpg
      SentinelX/{empresa_id}/{cliente_id}/objetivos/{objetivo_id}/{asignacion_id}/incidencias/{incidencia_id}/{foto_id}.jpg

  • API unificada para subir bytes o base64
  • Devuelve URL pública (sin presign) + metadata para audit
  • Delete idempotente (no error si ya no existe)

Las keys cumplen la regla: sin caracteres inseguros, sin espacios, sin
tildes. IDs son UUIDs/slugs que ya son seguros.
"""
from __future__ import annotations

import asyncio
import base64
import hashlib
import io
import logging
import os
import re
import time
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import quote

import boto3
from botocore.client import BaseClient
from botocore.config import Config
from botocore.exceptions import ClientError

log = logging.getLogger("sentinelx.storage")

# ────────────────────────── Configuración ──────────────────────────

_PREFIX = "SentinelX"  # prefijo raíz dentro del bucket

_s3_client: Optional[BaseClient] = None
_bucket: Optional[str] = None
_endpoint: Optional[str] = None
_region: Optional[str] = None


def _get_client() -> BaseClient:
    """Lazy singleton del cliente boto3."""
    global _s3_client, _bucket, _endpoint, _region
    if _s3_client is not None:
        return _s3_client

    _bucket = os.environ.get("AWS_BUCKET_NAME")
    _endpoint = os.environ.get("AWS_ENDPOINT_URL")
    _region = os.environ.get("AWS_DEFAULT_REGION") or "auto"

    if not _bucket:
        raise RuntimeError("AWS_BUCKET_NAME no definida")
    if not _endpoint:
        raise RuntimeError("AWS_ENDPOINT_URL no definida")
    if not os.environ.get("AWS_ACCESS_KEY_ID"):
        raise RuntimeError("AWS_ACCESS_KEY_ID no definida")
    if not os.environ.get("AWS_SECRET_ACCESS_KEY"):
        raise RuntimeError("AWS_SECRET_ACCESS_KEY no definida")

    _s3_client = boto3.client(
        "s3",
        endpoint_url=_endpoint,
        region_name=_region,
        config=Config(
            signature_version="s3v4",
            retries={"max_attempts": 3, "mode": "standard"},
            connect_timeout=10,
            read_timeout=60,
        ),
    )
    log.info(
        "[storage] cliente boto3 inicializado: endpoint=%s region=%s bucket=%s",
        _endpoint, _region, _bucket,
    )
    return _s3_client


def get_bucket() -> str:
    _get_client()
    assert _bucket is not None
    return _bucket


def get_endpoint() -> str:
    _get_client()
    assert _endpoint is not None
    return _endpoint


# ────────────────────────── Key helpers ──────────────────────────

_SANITIZE_RE = re.compile(r"[^A-Za-z0-9_\-\.]+")


def _safe(part: str) -> str:
    """Limpia una parte de key: sin espacios, acentos, caracteres raros."""
    if part is None:
        return "null"
    s = str(part).strip()
    s = _SANITIZE_RE.sub("-", s)
    s = s.strip("-")
    return s or "x"


def key_for_empresa_logo(empresa_id: str, filename: str = "logo.jpg") -> str:
    return f"{_PREFIX}/{_safe(empresa_id)}/logos/{_safe(filename)}"


def key_for_cliente_logo(empresa_id: str, cliente_id: str, filename: str = "logo.jpg") -> str:
    return f"{_PREFIX}/{_safe(empresa_id)}/{_safe(cliente_id)}/logos/{_safe(filename)}"


def key_for_empleado_foto(
    empresa_id: str, cliente_id: str, empleado_id: str,
    kind: str = "profile", filename: Optional[str] = None,
) -> str:
    """kind: 'profile', 'daem', 'acreditacion', etc."""
    fn = filename or f"{_safe(kind)}.jpg"
    return (
        f"{_PREFIX}/{_safe(empresa_id)}/{_safe(cliente_id)}/empleados/"
        f"{_safe(empleado_id)}/{_safe(fn)}"
    )


def key_for_rondin_foto(
    empresa_id: str, cliente_id: str, objetivo_id: str,
    asignacion_id: str, rondin_id: str, foto_id: str,
    ext: str = "jpg",
) -> str:
    return (
        f"{_PREFIX}/{_safe(empresa_id)}/{_safe(cliente_id)}/objetivos/"
        f"{_safe(objetivo_id)}/{_safe(asignacion_id)}/rondines/"
        f"{_safe(rondin_id)}/{_safe(foto_id)}.{_safe(ext)}"
    )


def key_for_bitacora_foto(
    empresa_id: str, cliente_id: str, objetivo_id: str,
    asignacion_id: str, bitacora_id: str, foto_id: str,
    ext: str = "jpg",
) -> str:
    return (
        f"{_PREFIX}/{_safe(empresa_id)}/{_safe(cliente_id)}/objetivos/"
        f"{_safe(objetivo_id)}/{_safe(asignacion_id)}/bitacoras/"
        f"{_safe(bitacora_id)}/{_safe(foto_id)}.{_safe(ext)}"
    )


def key_for_incidencia_foto(
    empresa_id: str, cliente_id: str, objetivo_id: str,
    asignacion_id: str, incidencia_id: str, foto_id: str,
    ext: str = "jpg",
) -> str:
    return (
        f"{_PREFIX}/{_safe(empresa_id)}/{_safe(cliente_id)}/objetivos/"
        f"{_safe(objetivo_id)}/{_safe(asignacion_id)}/incidencias/"
        f"{_safe(incidencia_id)}/{_safe(foto_id)}.{_safe(ext)}"
    )


def key_for_attendance_selfie(
    empresa_id: str, cliente_id: str, empleado_id: str, session_id: str,
    ext: str = "jpg",
) -> str:
    """Selfies de attendance (login/logout de turno)."""
    return (
        f"{_PREFIX}/{_safe(empresa_id)}/{_safe(cliente_id)}/empleados/"
        f"{_safe(empleado_id)}/attendance/{_safe(session_id)}.{_safe(ext)}"
    )


# ─────────────────── Decode / detect image format ───────────────────

def _decode_base64(data: str) -> Tuple[bytes, str]:
    """Decodifica base64 (acepta data URI o puro). Retorna (bytes, mime).

    Ejemplos aceptados:
      • "data:image/jpeg;base64,/9j/4AA..."
      • "/9j/4AA..." (puro, asume jpeg)
    """
    mime = "image/jpeg"
    if not data:
        raise ValueError("base64 vacío")
    if data.startswith("data:"):
        try:
            header, payload = data.split(",", 1)
            # header: "data:image/jpeg;base64"
            mime = header[5:header.index(";")] if ";" in header else "image/jpeg"
        except Exception:
            payload = data
    else:
        payload = data
    # Tolerar whitespace y line breaks
    payload = "".join(payload.split())
    try:
        raw = base64.b64decode(payload, validate=False)
    except Exception as e:
        raise ValueError(f"base64 inválido: {e}") from e

    # Detectar formato por magic bytes para corregir el mime si vino errado
    detected = _detect_mime(raw)
    if detected:
        mime = detected
    return raw, mime


def _detect_mime(raw: bytes) -> Optional[str]:
    if len(raw) < 12:
        return None
    if raw[:3] == b"\xff\xd8\xff":
        return "image/jpeg"
    if raw[:8] == b"\x89PNG\r\n\x1a\n":
        return "image/png"
    if raw[:6] in (b"GIF87a", b"GIF89a"):
        return "image/gif"
    if raw[:4] == b"RIFF" and raw[8:12] == b"WEBP":
        return "image/webp"
    if raw[:4] == b"\x00\x00\x00 " and raw[4:8] == b"ftyp":
        return "image/heic"
    return None


def _ext_for_mime(mime: str) -> str:
    return {
        "image/jpeg": "jpg",
        "image/png": "png",
        "image/gif": "gif",
        "image/webp": "webp",
        "image/heic": "heic",
    }.get(mime, "jpg")


# ────────────────────────── Core ops ──────────────────────────

def _public_url_for(key: str) -> str:
    """URL pública sin firma. Tigris sirve objetos via virtual-hosted-style
    path. Si el bucket es privado, usar generate_presigned_url en su lugar.

    Formato: {endpoint}/{bucket}/{key}
    """
    bucket = get_bucket()
    endpoint = get_endpoint().rstrip("/")
    return f"{endpoint}/{bucket}/{quote(key, safe='/')}"


def _put_sync(key: str, body: bytes, content_type: str, metadata: Optional[Dict[str, str]] = None) -> Dict[str, Any]:
    """Operación síncrona de upload. Usar vía asyncio.to_thread."""
    client = _get_client()
    bucket = get_bucket()
    kwargs: Dict[str, Any] = {
        "Bucket": bucket,
        "Key": key,
        "Body": body,
        "ContentType": content_type,
    }
    if metadata:
        kwargs["Metadata"] = {k: str(v)[:1024] for k, v in metadata.items()}
    client.put_object(**kwargs)
    return {
        "bucket": bucket,
        "key": key,
        "url": _public_url_for(key),
        "size": len(body),
        "content_type": content_type,
        "etag": hashlib.md5(body).hexdigest(),
        "uploaded_at": datetime.now(timezone.utc).isoformat(),
    }


async def put_bytes(
    key: str,
    body: bytes,
    content_type: str = "application/octet-stream",
    metadata: Optional[Dict[str, str]] = None,
    dry_run: bool = False,
) -> Dict[str, Any]:
    """Sube bytes al bucket. Retorna {bucket, key, url, size, content_type, etag, uploaded_at}.

    Iter 56 — `dry_run=True` NO toca S3: retorna el mismo dict con el URL
    predicho para usar en reportes previos a una migración real.
    """
    if dry_run:
        return {
            "bucket": get_bucket(),
            "key": key,
            "url": _public_url_for(key),
            "size": len(body),
            "content_type": content_type,
            "etag": hashlib.md5(body).hexdigest(),
            "uploaded_at": datetime.now(timezone.utc).isoformat(),
            "dry_run": True,
        }
    return await asyncio.to_thread(_put_sync, key, body, content_type, metadata)


async def put_base64(
    key_prefix_fn,
    base64_data: str,
    metadata: Optional[Dict[str, str]] = None,
    key_override: Optional[str] = None,
    key_prefix_kwargs: Optional[Dict[str, Any]] = None,
    dry_run: bool = False,
) -> Dict[str, Any]:
    """Decodifica base64 y sube al bucket.

    `key_prefix_fn` es una función tipo `key_for_empleado_foto` que
    recibe kwargs y genera el key final; se le pasan `key_prefix_kwargs`.
    Si se pasa `key_override`, se usa ese key directamente y se ignora
    la función generadora.

    `dry_run=True` calcula el key y URL pero NO toca S3.
    """
    raw, mime = _decode_base64(base64_data)
    ext = _ext_for_mime(mime)
    if key_override:
        key = key_override
    else:
        kwargs = dict(key_prefix_kwargs or {})
        # Reemplazar extensión si la función la acepta
        if "ext" in key_prefix_fn.__code__.co_varnames:
            kwargs.setdefault("ext", ext)
        key = key_prefix_fn(**kwargs)
    return await put_bytes(key, raw, content_type=mime, metadata=metadata, dry_run=dry_run)


def _delete_sync(key: str) -> bool:
    client = _get_client()
    bucket = get_bucket()
    try:
        client.delete_object(Bucket=bucket, Key=key)
        return True
    except ClientError as e:
        code = (e.response or {}).get("Error", {}).get("Code", "")
        if code in ("NoSuchKey", "404"):
            return True
        log.warning("[storage] delete %s falló: %s", key, e)
        return False


async def delete(key: str) -> bool:
    """Borra un objeto. Idempotente."""
    return await asyncio.to_thread(_delete_sync, key)


def _presigned_get_sync(key: str, expires: int) -> str:
    client = _get_client()
    bucket = get_bucket()
    return client.generate_presigned_url(
        "get_object",
        Params={"Bucket": bucket, "Key": key},
        ExpiresIn=expires,
    )


async def presigned_get_url(key: str, expires: int = 3600) -> str:
    """URL firmada con TTL en segundos (default 1h)."""
    return await asyncio.to_thread(_presigned_get_sync, key, expires)


def _head_sync(key: str) -> Optional[Dict[str, Any]]:
    client = _get_client()
    bucket = get_bucket()
    try:
        r = client.head_object(Bucket=bucket, Key=key)
        return {
            "key": key,
            "size": r.get("ContentLength"),
            "content_type": r.get("ContentType"),
            "last_modified": r.get("LastModified").isoformat() if r.get("LastModified") else None,
            "etag": (r.get("ETag") or "").strip('"'),
        }
    except ClientError as e:
        code = (e.response or {}).get("Error", {}).get("Code", "")
        if code in ("404", "NoSuchKey", "NotFound"):
            return None
        raise


async def head(key: str) -> Optional[Dict[str, Any]]:
    """Metadata del objeto, None si no existe."""
    return await asyncio.to_thread(_head_sync, key)


# ═════════════ Iter 56.1 — Hidratación de URLs firmadas ═════════════
# Arquitectura preferida (contasaas-style):
#   • MongoDB guarda solo el `key` del objeto (ruta relativa en el bucket)
#   • Backend genera presigned URL con TTL al leer el doc
#   • Frontend consume la URL como si fuera cualquier URL (zero cambios)
#   • Bucket PRIVADO = mejor seguridad + egress gratis en Tigris

_PRESIGN_TTL = 3600  # 1 hora — balance entre carga y UX


def extract_key_from_url(url: str) -> Optional[str]:
    """Extrae la key del bucket desde una URL pública directa.

    Ej.:
      "https://t3.storageapi.dev/neat-holster.../SentinelX/empresa/.../x.jpg"
      → "SentinelX/empresa/.../x.jpg"
    """
    if not url or not isinstance(url, str):
        return None
    try:
        endpoint = get_endpoint().rstrip("/")
        bucket = get_bucket()
        prefix1 = f"{endpoint}/{bucket}/"
        if url.startswith(prefix1):
            from urllib.parse import unquote
            return unquote(url[len(prefix1):].split("?", 1)[0])
    except Exception:
        pass
    return None


async def _generate_presigned_url_safe(key: Optional[str]) -> Optional[str]:
    """Wrap de presigned_get_url que retorna None si key es vacío/invalido."""
    if not key or not isinstance(key, str):
        return None
    try:
        return await presigned_get_url(key, expires=_PRESIGN_TTL)
    except Exception as e:
        log.warning("[storage] presign falló para %s: %s", key, e)
        return None


async def hydrate_doc_urls(doc: Dict[str, Any], fields: List[tuple]) -> Dict[str, Any]:
    """Enriquece un doc con presigned URLs basadas en campos `_key`.

    `fields` es una lista de tuplas (key_field, url_field) o
    (key_field, url_field, is_array). Ej:
      [("evidencia_key", "evidencia_url"),
       ("evidencias_keys", "evidencias_url", True)]

    Si el doc ya tiene `url_field` seteado (migración antigua),
    se mantiene a menos que `key_field` también exista (gana el key).
    """
    if not doc:
        return doc
    for spec in fields:
        if len(spec) == 2:
            key_field, url_field = spec
            is_array = False
        else:
            key_field, url_field, is_array = spec
        key_val = doc.get(key_field)
        if not key_val:
            continue
        if is_array:
            if isinstance(key_val, list):
                urls = []
                for k in key_val:
                    u = await _generate_presigned_url_safe(k)
                    if u:
                        urls.append(u)
                doc[url_field] = urls
        else:
            u = await _generate_presigned_url_safe(key_val)
            if u:
                doc[url_field] = u
    return doc


async def hydrate_docs_urls(docs: List[Dict[str, Any]], fields: List[tuple]) -> List[Dict[str, Any]]:
    """hydrate_doc_urls para una lista de docs. Reutiliza resultados si hay
    keys repetidas en la lista (mismo logo de empresa en varios docs)."""
    if not docs:
        return docs
    # Cache de key → url para no re-firmar la misma key N veces
    cache: Dict[str, str] = {}

    async def _presign_cached(k: Optional[str]) -> Optional[str]:
        if not k or not isinstance(k, str):
            return None
        if k in cache:
            return cache[k]
        u = await _generate_presigned_url_safe(k)
        if u:
            cache[k] = u
        return u

    for doc in docs:
        for spec in fields:
            if len(spec) == 2:
                key_field, url_field = spec
                is_array = False
            else:
                key_field, url_field, is_array = spec
            key_val = doc.get(key_field)
            if not key_val:
                continue
            if is_array:
                if isinstance(key_val, list):
                    urls = []
                    for k in key_val:
                        u = await _presign_cached(k)
                        if u:
                            urls.append(u)
                    doc[url_field] = urls
            else:
                u = await _presign_cached(key_val)
                if u:
                    doc[url_field] = u
    return docs


async def hydrate_nested_array_urls(
    doc: Dict[str, Any],
    array_field: str,
    item_fields: List[tuple],
) -> Dict[str, Any]:
    """Hidra URLs dentro de un array de sub-objetos.

    Ej. rondines_sesiones.fotos[*] donde cada item tiene foto_key → foto_url.
    """
    if not doc:
        return doc
    arr = doc.get(array_field)
    if not isinstance(arr, list):
        return doc
    for item in arr:
        if isinstance(item, dict):
            await hydrate_doc_urls(item, item_fields)
    return doc



# ═════════════ Iter 54.2 — Upload helpers para payloads admin ═════════════
#
# Estos helpers reemplazan en-place campos base64 dentro de un `payload`
# por `*_key` de S3. Diseñados para interceptar en los endpoints PUT/POST
# admin donde el frontend sigue mandando data URIs (ImagePickerField en
# CrudPanel) para no tener que re-arquitecturar el cliente.
#
# Si el string NO parece base64 (p. ej. una URL firmada que el front
# devuelve del GET), se devuelve `None` y el helper ignora el campo.


def _looks_like_base64_image(value: Any) -> bool:
    """`True` si el valor es un string base64 de imagen (data URI o raw ≥ 100 chars)."""
    if not isinstance(value, str):
        return False
    if value.startswith("data:image/"):
        return True
    # Base64 raw — heurística: solo chars base64, longitud >= 100.
    if len(value) >= 100 and value.replace("+", "").replace("/", "").replace("=", "").isalnum():
        return True
    return False


async def promote_base64_to_key(
    payload: Dict[str, Any],
    base64_field: str,
    key_field: str,
    key_builder,
    metadata: Optional[Dict[str, str]] = None,
) -> Optional[str]:
    """Si `payload[base64_field]` es base64, lo sube a S3 y:
      - set `payload[key_field]` con el key del objeto subido.
      - borra `payload[base64_field]` (queda $unset implícito).
    Devuelve el key si subió, None si no había payload base64 válido.

    `key_builder` es un callable sin args que retorna el key final:
      lambda: storage.key_for_bitacora_foto(..., foto_id="evidencia")
    Esto permite al caller construir el key con contexto completo.
    """
    val = payload.get(base64_field)
    if not _looks_like_base64_image(val):
        return None
    try:
        key = key_builder()
        res = await put_base64(
            key_prefix_fn=lambda **_k: key,
            base64_data=val,
            key_override=key,
            metadata=metadata or {},
        )
        payload[key_field] = res["key"]
        payload[base64_field] = None  # el _update hace $set que colapsa a None;
                                       # para colecciones con fallback, usar unset
        return res["key"]
    except Exception as e:
        log.warning("[storage] promote_base64_to_key(%s→%s) falló: %s",
                    base64_field, key_field, e)
        return None


async def promote_base64_list_to_keys(
    payload: Dict[str, Any],
    base64_list_field: str,
    keys_list_field: str,
    key_builder_for_index,
    metadata: Optional[Dict[str, str]] = None,
) -> List[str]:
    """Versión para arrays. `payload[base64_list_field]` es List[str base64].
    Sube cada item y setea `payload[keys_list_field] = [keys...]`.
    `key_builder_for_index(i)` → key para el ítem i.

    Si la lista no tiene base64 (todos son None/vacíos), no toca nada y
    retorna [].
    """
    arr = payload.get(base64_list_field) or []
    if not isinstance(arr, list):
        return []
    uploaded: List[str] = []
    for i, item in enumerate(arr):
        if not _looks_like_base64_image(item):
            continue
        try:
            key = key_builder_for_index(i)
            res = await put_base64(
                key_prefix_fn=lambda **_k: key,
                base64_data=item,
                key_override=key,
                metadata=metadata or {},
            )
            uploaded.append(res["key"])
        except Exception as e:
            log.warning("[storage] promote list item %d (%s): %s",
                        i, base64_list_field, e)
    if uploaded:
        payload[keys_list_field] = uploaded
        payload[base64_list_field] = []
    return uploaded
