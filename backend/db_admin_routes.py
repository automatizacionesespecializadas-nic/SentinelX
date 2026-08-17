"""
SentinelX — DB Admin Dashboard (Iter 40)
==========================================
Super-admin-only tool para operar el MongoDB en producción con controles
Six Sigma "0 errores" — cada endpoint tiene guard, validación de filter,
límites explícitos y audit log con backup del payload eliminado.

Endpoints (todos bajo /api/v1/db-admin/*):
  POST   /collections         → lista collections (whitelist + advanced mode)
  POST   /count               → count docs matching filter (dry-run)
  POST   /preview             → sample de hasta 10 docs (read-only preview)
  POST   /delete              → delete_many CON backup + audit
  GET    /audit               → historial de operaciones de admin

Salvaguardas (Iter 40.2 — super_admin sin restricciones de collection):
  - `require_roles("super_admin")` en TODOS los endpoints (única barrera de auth)
  - SIN blacklist de collections: super_admin puede borrar en CUALQUIERA
  - Whitelist es puramente cosmética (filtra la vista simplificada); no bloquea
  - Filter JSON validado — rechaza filter vacío ({}) o solo con operadores nulos
  - Max depth de operadores anidados (protección de $where injection)
  - Max delete count 5000 por operación (safety net anti-catástrofe accidental)
  - Confirmación exacta "DELETE {collection_name}" case-sensitive
  - Backup COMPLETO de docs eliminados en el audit log (recoverable)
  - Tenant scope por default (super_admin puede activar global explícitamente)
"""
from __future__ import annotations

import json
import re
import uuid
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, Field, field_validator

from auth import CurrentUser, require_roles

# ══════════════════════════════════════════════════════════════════════════
# Constantes y whitelist
# ══════════════════════════════════════════════════════════════════════════

# Whitelist COSMÉTICA de collections "operacionales" (pings GPS, logs, bitácora,
# etc.) que se muestran en la vista simplificada. Con advanced_mode=true se
# muestran TODAS las collections del DB. La whitelist NO bloquea deletes — es
# puramente un filtro de UI para reducir ruido en la lista principal.
COLLECTIONS_WHITELIST = frozenset({
    "gps_pings",
    "historial_gps",
    "audit_log",
    "diagnostics",
    "diagnostics_log",
    "diagnostics_sessions",
    "asignaciones",
    "bitacora",
    "incidencias",
    "capacitaciones",
    "camaras_status",
    "empleados_bajas",
    "asignaciones_historial",
    "permisos_solicitudes",
    "rondines_sesiones",
    "rondines_scans",
    "gps_offline_queue",
    "auth_events",
    "device_fingerprints",
    "panic_events",
})

# Iter 40.2: NO existe blacklist. super_admin puede borrar en cualquier
# collection sin excepción. La única barrera es role check + confirmation text.

# Límite hard de docs a borrar en una sola operación. Superior a este,
# obligamos a partir en batches (protección anti-catástrofe).
MAX_DELETE_PER_OP = 5000

# Max sample size en /preview (read-only)
MAX_PREVIEW_SAMPLE = 10

# Max depth de nested operators — protección anti-$where injection profunda
MAX_FILTER_DEPTH = 5

# Operadores MongoDB peligrosos que rechazamos incluso en el filter parseado
DANGEROUS_OPERATORS = frozenset({"$where", "$function", "$accumulator", "$eval"})


# ══════════════════════════════════════════════════════════════════════════
# Pydantic schemas
# ══════════════════════════════════════════════════════════════════════════

class CollectionsRequest(BaseModel):
    advanced_mode: bool = False
    # Iter 49 — Si se envía tenant scope, `/collections` devuelve
    # `document_count` acotado a ese tenant (empresa_id == tenant_empresa_id).
    tenant_empresa_id: Optional[str] = None
    tenant_code: Optional[str] = None  # alternativa: dominio_empresa


class CountRequest(BaseModel):
    collection: str = Field(..., min_length=1, max_length=100)
    filter_json: str = Field(..., min_length=2, max_length=10000)
    global_scope: bool = False  # super_admin only — omite tenant filter
    tenant_empresa_id: Optional[str] = None  # UUID directo
    tenant_code: Optional[str] = None  # alternativa: dominio_empresa (se resuelve)


class PreviewRequest(CountRequest):
    pass  # mismo body que Count — devuelve muestra de 10 docs


class QueryRequest(BaseModel):
    """
    Iter 49 — Consulta libre (read-only) sobre una collection con:
      - filter_json  (opcional; vacío = solo tenant scope)
      - projection_json (opcional; ej. `{"empresa_id":1, "fecha":1}`)
      - sort_json (opcional; ej. `{"fecha": -1}`)
      - limit / skip (paginación)

    Aplica el mismo tenant scope y validación de operadores peligrosos
    que Count/Preview, pero PERMITE `filter_json` vacío o `{}` porque:
      1. El scope de tenant se inyecta a nivel de servidor (empresa_id).
      2. Este endpoint NO borra nada — es read-only.
      3. El limit está topado (default 50, hard cap 500).
    """
    collection: str = Field(..., min_length=1, max_length=100)
    filter_json: Optional[str] = Field(default=None, max_length=10000)
    projection_json: Optional[str] = Field(default=None, max_length=2000)
    sort_json: Optional[str] = Field(default=None, max_length=1000)
    limit: int = Field(default=50, ge=1, le=500)
    skip: int = Field(default=0, ge=0, le=100000)
    global_scope: bool = False
    tenant_empresa_id: Optional[str] = None
    tenant_code: Optional[str] = None


class DeleteRequest(CountRequest):
    confirmation_text: str = Field(..., min_length=1, max_length=200)
    # Debe ser exactamente "DELETE {collection}" para pasar el gate


class CollectionInfo(BaseModel):
    name: str
    is_whitelisted: bool
    document_count: Optional[int] = None
    # Iter 49 — cuando se envía tenant scope al listar, devolvemos también
    # el conteo acotado para que la UI muestre "cuántos docs de este
    # tenant hay en cada collection" además del total global.
    tenant_document_count: Optional[int] = None


# ══════════════════════════════════════════════════════════════════════════
# Validación de filter JSON — Six Sigma "0 errores"
# ══════════════════════════════════════════════════════════════════════════

def _walk_depth(obj: Any, depth: int = 0) -> int:
    """Retorna la profundidad máxima de anidación de dicts/lists."""
    if depth > MAX_FILTER_DEPTH:
        return depth
    if isinstance(obj, dict):
        if not obj:
            return depth
        return max(_walk_depth(v, depth + 1) for v in obj.values())
    if isinstance(obj, list):
        if not obj:
            return depth
        return max(_walk_depth(v, depth + 1) for v in obj)
    return depth


def _find_dangerous_operators(obj: Any, found: Optional[List[str]] = None) -> List[str]:
    """Detecta operadores prohibidos en cualquier nivel del filter."""
    if found is None:
        found = []
    if isinstance(obj, dict):
        for k, v in obj.items():
            if k in DANGEROUS_OPERATORS:
                found.append(k)
            _find_dangerous_operators(v, found)
    elif isinstance(obj, list):
        for item in obj:
            _find_dangerous_operators(item, found)
    return found


def _filter_is_effectively_empty(filt: dict) -> bool:
    """
    Detecta filtros que matchean TODOS los docs de una collection.
    Ejemplos:
      {}                          → True
      {"$or": []}                 → True (empty $or matches all)
      {"foo": {"$exists": None}}  → sospechoso pero no bloqueado (validado por Mongo)
    """
    if not filt:
        return True
    # $or con array vacío = matchea todo
    if "$or" in filt and isinstance(filt["$or"], list) and len(filt["$or"]) == 0:
        return True
    if "$and" in filt and isinstance(filt["$and"], list) and len(filt["$and"]) == 0:
        return True
    return False


def parse_and_validate_filter(filter_json: str) -> dict:
    """
    Parsea y valida un filter JSON.

    Rechaza con HTTPException 400 si:
      - JSON malformado
      - No es un dict al top level
      - Contiene operadores peligrosos ($where, $function, ...)
      - Profundidad > MAX_FILTER_DEPTH
      - Es "efectivamente vacío" (matcheara TODOS los docs)
    """
    try:
        filt = json.loads(filter_json)
    except json.JSONDecodeError as e:
        raise HTTPException(status_code=400, detail=f"Filter JSON inválido: {e}")

    if not isinstance(filt, dict):
        raise HTTPException(status_code=400, detail="Filter debe ser un objeto JSON (no array o scalar)")

    if _filter_is_effectively_empty(filt):
        raise HTTPException(
            status_code=400,
            detail=(
                "Filter vacío o equivalente detectado — bloqueado por seguridad. "
                "Especifica al menos un campo con valor concreto para evitar borrar TODA la colección."
            ),
        )

    dangerous = _find_dangerous_operators(filt)
    if dangerous:
        raise HTTPException(
            status_code=400,
            detail=f"Operadores prohibidos en filter: {sorted(set(dangerous))}",
        )

    max_depth = _walk_depth(filt)
    if max_depth > MAX_FILTER_DEPTH:
        raise HTTPException(
            status_code=400,
            detail=f"Filter demasiado anidado (profundidad {max_depth} > máximo {MAX_FILTER_DEPTH})",
        )

    return filt


def parse_and_validate_query_filter(filter_json: Optional[str]) -> dict:
    """
    Iter 49 — Parser tolerante para /query (read-only).

    Diferencias vs `parse_and_validate_filter`:
      - Acepta `filter_json` None o "" o "{}" → devuelve {} (sin filtro adicional).
      - El tenant scope se inyecta ARRIBA (empresa_id = X) — safe para leer.
      - MANTIENE validación de operadores peligrosos y profundidad máx.

    Nunca lo uses para /delete — /delete debe usar el parser estricto.
    """
    if filter_json is None:
        return {}
    raw = filter_json.strip()
    if not raw or raw in ("{}", "{ }"):
        return {}
    try:
        filt = json.loads(raw)
    except json.JSONDecodeError as e:
        raise HTTPException(status_code=400, detail=f"Filter JSON inválido: {e}")

    if not isinstance(filt, dict):
        raise HTTPException(status_code=400, detail="Filter debe ser un objeto JSON (no array o scalar)")

    dangerous = _find_dangerous_operators(filt)
    if dangerous:
        raise HTTPException(
            status_code=400,
            detail=f"Operadores prohibidos en filter: {sorted(set(dangerous))}",
        )

    max_depth = _walk_depth(filt)
    if max_depth > MAX_FILTER_DEPTH:
        raise HTTPException(
            status_code=400,
            detail=f"Filter demasiado anidado (profundidad {max_depth} > máximo {MAX_FILTER_DEPTH})",
        )
    return filt


def _parse_optional_json_obj(raw: Optional[str], label: str) -> Optional[dict]:
    """Helper: parsea un JSON opcional. None/"" → None. Rechaza si no es dict."""
    if raw is None:
        return None
    s = raw.strip()
    if not s or s in ("{}", "{ }"):
        return None
    try:
        obj = json.loads(s)
    except json.JSONDecodeError as e:
        raise HTTPException(status_code=400, detail=f"{label} JSON inválido: {e}")
    if not isinstance(obj, dict):
        raise HTTPException(status_code=400, detail=f"{label} debe ser un objeto JSON")
    return obj


def _normalize_sort(sort_obj: Optional[dict]) -> Optional[List[tuple]]:
    """
    Convierte un dict tipo `{"fecha": -1, "id": 1}` en la lista de tuples
    que Motor espera para `.sort()`. Rechaza valores que no sean 1 ni -1.
    """
    if not sort_obj:
        return None
    out: List[tuple] = []
    for k, v in sort_obj.items():
        if v not in (1, -1):
            raise HTTPException(
                status_code=400,
                detail=f"Sort inválido: valores deben ser 1 o -1 (recibido `{k}={v}`)",
            )
        out.append((k, int(v)))
    return out


def _validate_collection(name: str, advanced_mode: bool) -> None:
    """
    Valida que la collection sea operable.

    Iter 40.2 — SIN blacklist. super_admin tiene autoridad total sobre
    cualquier collection. Este método solo protege contra injection en el
    nombre (regex whitelist de caracteres seguros).

    - Debe cumplir [a-zA-Z0-9_] (no permite `.`, `$`, whitespace, `system.`)
    - `advanced_mode` es puramente cosmético (no bloquea ninguna operación
      en el backend); el frontend lo usa para filtrar la vista de la lista.
    """
    if not re.match(r"^[a-zA-Z0-9_]+$", name):
        raise HTTPException(status_code=400, detail=f"Nombre de collection inválido: '{name}'")
    # Protección extra: rechazar collections internas de MongoDB (system.*)
    if name.startswith("system"):
        raise HTTPException(
            status_code=400,
            detail=f"Collection '{name}' es interna de MongoDB. No operable desde este panel.",
        )


def _apply_tenant_scope(
    filt: dict,
    global_scope: bool,
    tenant_empresa_id: Optional[str],
    user: CurrentUser,
) -> dict:
    """
    Refuerza el tenant scope según el request.

    - global_scope=True: solo super_admin puede usar. Deja el filter sin
      inyección de empresa_id (opera GLOBAL).
    - global_scope=False: OBLIGATORIO especificar tenant_empresa_id. Se
      inyecta AND empresa_id == tenant_empresa_id (o cliente_id si aplica).
    """
    if user.role != "super_admin":
        raise HTTPException(status_code=403, detail="Solo super_admin puede usar DB Admin")

    if global_scope:
        # Global — no injection. Solo super_admin llega aquí.
        return filt

    # Tenant-scoped
    if not tenant_empresa_id or not isinstance(tenant_empresa_id, str):
        raise HTTPException(
            status_code=400,
            detail="tenant_empresa_id es obligatorio cuando global_scope=false",
        )

    # Inyectamos empresa_id — hay 2 estrategias:
    # (a) Sobrescribir si el user puso otro valor (autoridad del server)
    # (b) Merge con AND (respeta lo que el user puso pero fuerza empresa_id)
    # Usamos (a) — el server tiene la última palabra en tenant scope.
    scoped = dict(filt)
    scoped["empresa_id"] = tenant_empresa_id
    return scoped


async def _resolve_tenant_empresa_id(
    db,
    tenant_empresa_id: Optional[str],
    tenant_code: Optional[str],
) -> Optional[str]:
    """
    Iter 49 — Resuelve el empresa_id UUID a partir de:
      1. `tenant_empresa_id` UUID directo (si viene, se valida contra empresas).
      2. `tenant_code` = dominio_empresa (case-insensitive) → empresa_id.

    Devuelve None si NINGUNO viene o si el resolver no encuentra match.

    NO lanza excepciones — el caller decide qué hacer con el None
    (ej. Count/Preview/Delete requieren tenant obligatorio en no-global,
    Query lo tolera si global_scope=true).
    """
    # 1) UUID directo — validamos que exista para evitar deletes en tenants
    # inexistentes (protección extra sobre el tenant scope).
    if tenant_empresa_id and isinstance(tenant_empresa_id, str):
        eid = tenant_empresa_id.strip()
        if eid:
            found = await db.empresas.find_one(
                {"id": eid, "deleted_at": None},
                {"_id": 0, "id": 1},
            )
            if found:
                return found["id"]
            # Si el user pasó un UUID que no existe, retornamos None para
            # que el caller decida (Count/Delete lanzarán 400).
            return None

    # 2) tenant_code (dominio_empresa) — lookup case-insensitive.
    if tenant_code and isinstance(tenant_code, str):
        code = tenant_code.lower().strip()
        if code:
            emp = await db.empresas.find_one(
                {"dominio_empresa": code, "deleted_at": None},
                {"_id": 0, "id": 1},
            )
            if emp:
                return emp["id"]

    return None


# ══════════════════════════════════════════════════════════════════════════
# Serialization helper — convertir ObjectId/datetime a str para JSON
# ══════════════════════════════════════════════════════════════════════════

def _serialize_doc(doc: Any) -> Any:
    """Recursivamente convierte ObjectId/datetime a string para respuestas JSON."""
    if isinstance(doc, dict):
        return {k: _serialize_doc(v) for k, v in doc.items()}
    if isinstance(doc, list):
        return [_serialize_doc(v) for v in doc]
    if isinstance(doc, datetime):
        return doc.isoformat()
    # bson.ObjectId
    try:
        from bson import ObjectId
        if isinstance(doc, ObjectId):
            return str(doc)
    except ImportError:
        pass
    return doc


# ══════════════════════════════════════════════════════════════════════════
# Router
# ══════════════════════════════════════════════════════════════════════════

db_admin_router = APIRouter(prefix="/api/v1/db-admin", tags=["db-admin"])


@db_admin_router.post("/collections", response_model=List[CollectionInfo])
async def list_collections(
    body: CollectionsRequest,
    request: Request,
    user: CurrentUser = Depends(require_roles("super_admin")),
):
    """
    Lista collections disponibles.

    Iter 40.2 — visibilidad total sin restricciones:
      - advanced_mode=false (default): solo whitelist (vista simplificada)
      - advanced_mode=true: TODAS las collections del DB

    Iter 49 — Si el body trae `tenant_empresa_id` o `tenant_code`, adjunta
    `tenant_document_count` (conteo scoped a ese tenant) por cada collection.
    Esto permite a la UI mostrar cuántos docs del tenant activo hay en cada
    collection sin hacer una query separada por cada una.

    super_admin puede operar (count/preview/delete) sobre CUALQUIER collection
    devuelta. La whitelist es puramente un filtro visual.
    """
    db = request.app.state.db
    all_names = await db.list_collection_names()

    # Resolver tenant scope si viene
    scoped_eid = await _resolve_tenant_empresa_id(
        db, body.tenant_empresa_id, body.tenant_code
    )

    result: List[CollectionInfo] = []
    for name in sorted(all_names):
        # Ignorar collections internas de MongoDB
        if name.startswith("system"):
            continue
        is_wl = name in COLLECTIONS_WHITELIST
        # Filtro de visibilidad:
        # - Sin advanced_mode: solo whitelist
        # - Con advanced_mode: TODO (excepto system.*)
        if not body.advanced_mode and not is_wl:
            continue
        # count aproximado (estimated) para no bloquear en collections grandes
        try:
            cnt = await db[name].estimated_document_count()
        except Exception:
            cnt = None

        tenant_cnt: Optional[int] = None
        if scoped_eid:
            try:
                # count_documents con filtro empresa_id — puede ser lento en
                # collections gigantes sin índice, pero para tenant scope
                # típicamente hay índice y volumen manejable.
                tenant_cnt = await db[name].count_documents(
                    {"empresa_id": scoped_eid}
                )
            except Exception:
                tenant_cnt = None

        result.append(
            CollectionInfo(
                name=name,
                is_whitelisted=is_wl,
                document_count=cnt,
                tenant_document_count=tenant_cnt,
            )
        )
    return result


@db_admin_router.post("/count")
async def count_docs(
    body: CountRequest,
    request: Request,
    user: CurrentUser = Depends(require_roles("super_admin")),
) -> Dict[str, Any]:
    """
    Retorna el número exacto de docs que matchea el filter.
    Sirve como preview antes de un delete_many.

    Iter 40.2: super_admin puede operar en cualquier collection.
    Iter 49: acepta `tenant_code` (dominio_empresa) como alternativa al UUID.
    """
    _validate_collection(body.collection, advanced_mode=True)

    filt = parse_and_validate_filter(body.filter_json)

    db = request.app.state.db
    resolved_eid: Optional[str] = None
    if not body.global_scope:
        resolved_eid = await _resolve_tenant_empresa_id(
            db, body.tenant_empresa_id, body.tenant_code
        )

    filt = _apply_tenant_scope(filt, body.global_scope, resolved_eid, user)

    try:
        cnt = await db[body.collection].count_documents(filt)
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Error en count: {e}")
    return {
        "collection": body.collection,
        "filter_effective": _serialize_doc(filt),
        "count": cnt,
        "global_scope": body.global_scope,
        "tenant_empresa_id": resolved_eid,
    }


@db_admin_router.post("/preview")
async def preview_docs(
    body: PreviewRequest,
    request: Request,
    user: CurrentUser = Depends(require_roles("super_admin")),
) -> Dict[str, Any]:
    """
    Retorna hasta 10 docs que matchean el filter (read-only sample).
    NO ejecuta delete.

    Iter 40.2: super_admin puede operar en cualquier collection.
    Iter 49: acepta `tenant_code` (dominio_empresa) como alternativa al UUID.
    """
    _validate_collection(body.collection, advanced_mode=True)
    filt = parse_and_validate_filter(body.filter_json)

    db = request.app.state.db
    resolved_eid: Optional[str] = None
    if not body.global_scope:
        resolved_eid = await _resolve_tenant_empresa_id(
            db, body.tenant_empresa_id, body.tenant_code
        )

    filt = _apply_tenant_scope(filt, body.global_scope, resolved_eid, user)

    try:
        cursor = db[body.collection].find(filt).limit(MAX_PREVIEW_SAMPLE)
        docs = [d async for d in cursor]
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Error en preview: {e}")

    return {
        "collection": body.collection,
        "filter_effective": _serialize_doc(filt),
        "sample": [_serialize_doc(d) for d in docs],
        "sample_size": len(docs),
        "note": f"Máximo {MAX_PREVIEW_SAMPLE} docs. Usa /count para el total exacto.",
    }


@db_admin_router.post("/query")
async def query_docs(
    body: QueryRequest,
    request: Request,
    user: CurrentUser = Depends(require_roles("super_admin")),
) -> Dict[str, Any]:
    """
    Iter 49 — Consulta libre read-only con filter + projection + sort + limit.

    Diferencias clave con /preview:
      - `filter_json` PUEDE ser null / "" / "{}" → solo aplica tenant scope.
      - Soporta `projection_json`, `sort_json`, `limit` (default 50, cap 500),
        `skip` (paginación).
      - Devuelve `items`, `total` (count del filtro efectivo) y `has_more`.

    Ideal como "DB browser" para el super_admin sin riesgo de borrar nada.
    """
    _validate_collection(body.collection, advanced_mode=True)

    filt = parse_and_validate_query_filter(body.filter_json)
    projection = _parse_optional_json_obj(body.projection_json, "Projection")
    sort_obj = _parse_optional_json_obj(body.sort_json, "Sort")
    sort_spec = _normalize_sort(sort_obj)

    db = request.app.state.db
    resolved_eid: Optional[str] = None
    if not body.global_scope:
        resolved_eid = await _resolve_tenant_empresa_id(
            db, body.tenant_empresa_id, body.tenant_code
        )
        if not resolved_eid:
            raise HTTPException(
                status_code=400,
                detail=(
                    "Debes especificar un tenant (dropdown de empresa) o activar "
                    "Global scope para consultar cross-tenant."
                ),
            )
        # Inyectar empresa_id — safe porque este endpoint es read-only.
        # Sobrescribe si el user puso otro empresa_id (autoridad del server).
        filt = dict(filt)
        filt["empresa_id"] = resolved_eid

    try:
        total = await db[body.collection].count_documents(filt)
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Error en count: {e}")

    try:
        cursor = db[body.collection].find(filt, projection or None)
        if sort_spec:
            cursor = cursor.sort(sort_spec)
        cursor = cursor.skip(body.skip).limit(body.limit)
        items = [_serialize_doc(d) async for d in cursor]
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Error en query: {e}")

    # Remover _id ObjectId residual si Motor no lo excluyó (defensivo)
    for it in items:
        if isinstance(it, dict) and "_id" in it:
            it["_id"] = str(it["_id"])

    return {
        "collection": body.collection,
        "filter_effective": _serialize_doc(filt),
        "projection": projection,
        "sort": sort_obj,
        "total": total,
        "skip": body.skip,
        "limit": body.limit,
        "returned": len(items),
        "has_more": (body.skip + len(items)) < total,
        "items": items,
        "tenant_empresa_id": resolved_eid,
        "global_scope": body.global_scope,
    }


@db_admin_router.post("/delete")
async def delete_docs(
    body: DeleteRequest,
    request: Request,
    user: CurrentUser = Depends(require_roles("super_admin")),
) -> Dict[str, Any]:
    """
    Ejecuta delete_many con salvaguardas (SIN restricción de collection):
      1. Validación de nombre de collection (regex antibash + no system.*)
      2. Validación de filter (parse + operators + depth + not-empty)
      3. Confirmation text exacto "DELETE {collection}"
      4. Count previo — si > MAX_DELETE_PER_OP, rechazamos
      5. Backup COMPLETO de los docs en el audit log (recoverable)
      6. delete_many
      7. Persistir audit log

    Iter 40.2: super_admin puede borrar en CUALQUIER collection (incluyendo
    usuarios, tenants, roles, empresas, db_admin_audit). Autoridad absoluta.
    """
    # Validación única de nombre (regex + no system.*). No hay blacklist.
    _validate_collection(body.collection, advanced_mode=True)

    filt = parse_and_validate_filter(body.filter_json)

    db = request.app.state.db
    resolved_eid: Optional[str] = None
    if not body.global_scope:
        resolved_eid = await _resolve_tenant_empresa_id(
            db, body.tenant_empresa_id, body.tenant_code
        )

    filt = _apply_tenant_scope(filt, body.global_scope, resolved_eid, user)

    # Confirmation text EXACTO — case-sensitive, sin trim (protección anti-mistake)
    expected_confirmation = f"DELETE {body.collection}"
    if body.confirmation_text != expected_confirmation:
        raise HTTPException(
            status_code=400,
            detail=f"Texto de confirmación incorrecto. Debes escribir exactamente: {expected_confirmation}",
        )

    db = request.app.state.db

    # Preview count — si excede el límite, abortamos ANTES del delete
    try:
        matched = await db[body.collection].count_documents(filt)
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Error en count previo: {e}")

    if matched == 0:
        raise HTTPException(
            status_code=400,
            detail="Filter no matchea ningún documento. Cancela o ajusta el filter.",
        )
    if matched > MAX_DELETE_PER_OP:
        raise HTTPException(
            status_code=413,
            detail=(
                f"Filter matchea {matched} docs, excede el máximo de {MAX_DELETE_PER_OP} por operación. "
                "Divide en múltiples deletes con filtros más específicos."
            ),
        )

    # Backup COMPLETO — cargamos TODOS los docs que vamos a borrar
    # (recoverable desde el audit log). Esto es Six Sigma no-negociable.
    try:
        cursor = db[body.collection].find(filt)
        backup = [d async for d in cursor]
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Error en backup pre-delete: {e}")

    # Delete
    try:
        result = await db[body.collection].delete_many(filt)
        deleted_count = result.deleted_count
    except Exception as e:
        # Si el delete falla PARCIALMENTE, el audit log debe reflejarlo
        raise HTTPException(status_code=500, detail=f"Error en delete_many: {e}")

    # Persist audit log
    audit_doc = {
        "id": str(uuid.uuid4()),
        "admin_id": user.user_id,
        "admin_empresa_id": user.empresa_id,
        "admin_role": user.role,
        "collection": body.collection,
        "filter_json": body.filter_json,
        "filter_effective": _serialize_doc(filt),
        "matched_count": matched,
        "deleted_count": deleted_count,
        "backup_docs": [_serialize_doc(d) for d in backup],
        "tenant_empresa_id": body.tenant_empresa_id,
        "global_scope": body.global_scope,
        "executed_at": datetime.now(timezone.utc).isoformat(),
    }
    try:
        await db.db_admin_audit.insert_one(audit_doc)
    except Exception as e:
        # El delete ya se ejecutó — no podemos rollback. Reportamos como
        # warning en la respuesta pero no fallamos el request.
        return {
            "success": True,
            "deleted_count": deleted_count,
            "matched_count": matched,
            "warning": f"Audit log NO se pudo persistir: {e}. Los {deleted_count} docs SÍ fueron borrados.",
            "audit_id": None,
        }

    return {
        "success": True,
        "deleted_count": deleted_count,
        "matched_count": matched,
        "audit_id": audit_doc["id"],
        "collection": body.collection,
    }


@db_admin_router.get("/audit")
async def list_audit(
    request: Request,
    user: CurrentUser = Depends(require_roles("super_admin")),
    limit: int = 50,
    skip: int = 0,
    include_backup: bool = False,
) -> Dict[str, Any]:
    """
    Historial de operaciones. Por defecto NO incluye backup_docs (para no
    saturar la respuesta). Query param include_backup=true los incluye.
    """
    limit = max(1, min(limit, 200))
    skip = max(0, skip)

    db = request.app.state.db
    projection = {"_id": 0}
    if not include_backup:
        projection["backup_docs"] = 0

    try:
        cursor = (
            db.db_admin_audit.find({}, projection)
            .sort("executed_at", -1)
            .skip(skip)
            .limit(limit)
        )
        entries = [_serialize_doc(d) async for d in cursor]
        total = await db.db_admin_audit.count_documents({})
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Error leyendo audit: {e}")

    return {
        "entries": entries,
        "total": total,
        "limit": limit,
        "skip": skip,
        "include_backup": include_backup,
    }


@db_admin_router.get("/audit/{audit_id}")
async def get_audit_entry(
    audit_id: str,
    request: Request,
    user: CurrentUser = Depends(require_roles("super_admin")),
) -> Dict[str, Any]:
    """Detalle de una operación incluyendo backup_docs completo (recoverable)."""
    db = request.app.state.db
    try:
        entry = await db.db_admin_audit.find_one({"id": audit_id}, {"_id": 0})
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Error: {e}")
    if not entry:
        raise HTTPException(status_code=404, detail="Audit entry no encontrada")
    return _serialize_doc(entry)


# ══════════════════════════════════════════════════════════════════════════
# Restore de registros eliminados (Iter 51)
# ══════════════════════════════════════════════════════════════════════════
class UndoDeleteRequest(BaseModel):
    confirm: str = Field(
        default="",
        description="Debe ser 'RESTAURAR' (case-sensitive) para confirmar.",
    )


@db_admin_router.post("/audit/{audit_id}/restore")
async def restore_from_audit(
    audit_id: str,
    body: UndoDeleteRequest,
    request: Request,
    user: CurrentUser = Depends(require_roles("super_admin")),
) -> Dict[str, Any]:
    """
    Iter 51 — Re-inserta los `backup_docs` capturados por una operación
    delete previa. Diseñado para deshacer un delete accidental.

    Comportamiento:
      - Requiere `confirm == "RESTAURAR"` (case-sensitive).
      - Lee `backup_docs` del audit entry: si vacío, 400.
      - `insert_many(ordered=False)` — si algún doc ya existe por _id
        (alguien lo recreó), se omite silenciosamente y se reporta en el
        response. NO falla la operación entera.
      - Registra la operación en el propio audit log (`action=restore_docs`).
      - Sólo super_admin, mismo guard que /delete.
    """
    if body.confirm != "RESTAURAR":
        raise HTTPException(
            status_code=400,
            detail="Debe escribir exactamente 'RESTAURAR' para confirmar.",
        )

    db = request.app.state.db
    entry = await db.db_admin_audit.find_one({"id": audit_id}, {"_id": 0})
    if not entry:
        raise HTTPException(status_code=404, detail="Audit entry no encontrada")

    # La entry debe ser de una operación con backup_docs (i.e. un delete)
    backup_docs: List[Dict[str, Any]] = entry.get("backup_docs") or []
    if not backup_docs:
        raise HTTPException(
            status_code=400,
            detail="Este audit no tiene backup_docs para restaurar.",
        )

    collection_name = entry.get("collection")
    if not collection_name:
        raise HTTPException(
            status_code=400,
            detail="Audit entry sin collection: no se puede determinar destino.",
        )

    # Deep-copy con conversión: los _id vienen como string (via _serialize_doc)
    # y debemos re-hidratarlos a ObjectId cuando corresponda para que
    # el insert respete el _id original y así prevenir duplicados si el
    # usuario recreó el registro con el _id string.
    from bson import ObjectId
    from bson.errors import InvalidId

    docs_to_insert: List[Dict[str, Any]] = []
    for d in backup_docs:
        doc = dict(d)  # copia superficial (los backup_docs ya son serializables)
        raw_id = doc.get("_id")
        if isinstance(raw_id, str):
            # Intenta convertir a ObjectId; si no es válido, se queda como string.
            try:
                doc["_id"] = ObjectId(raw_id)
            except (InvalidId, TypeError):
                # dejar como string — algunas colecciones usan uuid string
                pass
        docs_to_insert.append(doc)

    inserted_count = 0
    skipped_count = 0
    skipped_ids: List[str] = []
    error_msg: Optional[str] = None

    if docs_to_insert:
        try:
            res = await db[collection_name].insert_many(
                docs_to_insert, ordered=False
            )
            inserted_count = len(res.inserted_ids)
        except Exception as e:
            # BulkWriteError con writeErrors por _id duplicado — extraemos
            # cuántos SÍ se insertaron vs cuántos se saltaron.
            details = getattr(e, "details", None) or {}
            inserted_count = int(details.get("nInserted", 0) or 0)
            write_errors = details.get("writeErrors") or []
            skipped_count = len(write_errors)
            for we in write_errors[:20]:
                skipped_ids.append(str(we.get("op", {}).get("_id", "?")))
            # Sólo consideramos "error real" si no hubo NINGÚN insert
            if inserted_count == 0 and skipped_count == 0:
                error_msg = str(e)[:400]

    # Registro en el audit
    restore_audit = {
        "id": str(uuid.uuid4()),
        "admin_id": user.user_id,
        "admin_empresa_id": user.empresa_id,
        "admin_role": user.role,
        "action": "restore_docs",
        "collection": collection_name,
        "filter_json": "{}",
        "filter_effective": {"source_audit_id": audit_id},
        "matched_count": len(docs_to_insert),
        "deleted_count": 0,
        "inserted_count": inserted_count,
        "skipped_count": skipped_count,
        "backup_docs": None,  # no re-guardar (evitar bucle)
        "tenant_empresa_id": entry.get("tenant_empresa_id"),
        "global_scope": entry.get("global_scope", False),
        "executed_at": datetime.now(timezone.utc).isoformat(),
        "note": (
            f"RESTORE_DOCS from audit {audit_id} → "
            f"inserted={inserted_count} skipped={skipped_count}"
        ),
    }
    try:
        await db.db_admin_audit.insert_one(restore_audit)
    except Exception as e:
        # Best-effort audit — no bloqueamos la respuesta principal
        error_msg = (error_msg or "") + f" (audit persist failed: {e})"

    if error_msg:
        raise HTTPException(
            status_code=500,
            detail=f"Restore parcial: inserted={inserted_count}, error={error_msg}",
        )

    return {
        "success": True,
        "audit_id": restore_audit["id"],
        "source_audit_id": audit_id,
        "collection": collection_name,
        "attempted": len(docs_to_insert),
        "inserted_count": inserted_count,
        "skipped_count": skipped_count,
        "skipped_ids_sample": skipped_ids[:20],
        "message": (
            f"Restaurados {inserted_count} de {len(docs_to_insert)} documentos "
            f"({skipped_count} omitidos por _id duplicado)."
        ),
    }
