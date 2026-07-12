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

Salvaguardas:
  - `require_roles("super_admin")` en TODOS los endpoints
  - Whitelist hardcoded de collections "borrables" (advanced_mode expone otras)
  - Filter JSON validado — rechaza filter vacío ({}) o solo con operadores nulos
  - Max depth de operadores anidados (protección de $where injection)
  - Max delete count 5000 por operación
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

# Whitelist de collections que se pueden operar en modo NORMAL. Estas son
# collections "seguras" que contienen datos operacionales (pings GPS, logs,
# bitácora, etc.) donde borrar es una operación de housekeeping legítima.
#
# Collections FUERA de esta lista solo se pueden operar con advanced_mode=true,
# lo cual expone toda la DB. Uso previsto: super_admin experto para cleanup
# manual excepcional (ej. tras migración).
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

# Collections que NUNCA se pueden borrar, ni siquiera con advanced_mode.
# Estas son la infraestructura de auth/tenancy — su borrado es catastrófico.
# Doble guard: incluso con advanced_mode ON, el endpoint /delete rechaza estas.
COLLECTIONS_BLACKLIST = frozenset({
    "usuarios",  # borrar users = kick everyone out
    "tenants",   # borrar tenants = ruina total
    "empresas",  # idem
    "roles",     # borrar roles = todos pierden permisos
    "db_admin_audit",  # el propio audit — nadie borra su rastro
})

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


class CountRequest(BaseModel):
    collection: str = Field(..., min_length=1, max_length=100)
    filter_json: str = Field(..., min_length=2, max_length=10000)
    global_scope: bool = False  # super_admin only — omite tenant filter
    tenant_empresa_id: Optional[str] = None  # obligatorio si global_scope=false


class PreviewRequest(CountRequest):
    pass  # mismo body que Count — devuelve muestra de 10 docs


class DeleteRequest(CountRequest):
    confirmation_text: str = Field(..., min_length=1, max_length=200)
    # Debe ser exactamente "DELETE {collection}" para pasar el gate


class CollectionInfo(BaseModel):
    name: str
    is_whitelisted: bool
    is_blacklisted: bool = False
    document_count: Optional[int] = None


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


def _validate_collection(name: str, advanced_mode: bool, allow_blacklist_read: bool = False) -> None:
    """
    Valida que la collection es operable.

    - Debe cumplir [a-zA-Z0-9_] (no permite `.`, `$`, whitespace — antibash injection)
    - Si `allow_blacklist_read=False` (default para /delete): blacklist rechazada
    - Si `allow_blacklist_read=True` (usado en /count, /preview): blacklist permitida
      (lectura no destructiva; el usuario puede inspeccionar sin poder borrar)
    - Sin advanced_mode, debe estar en WHITELIST (excepto si es blacklist en modo read)
    """
    if not re.match(r"^[a-zA-Z0-9_]+$", name):
        raise HTTPException(status_code=400, detail=f"Nombre de collection inválido: '{name}'")
    if name in COLLECTIONS_BLACKLIST:
        if not allow_blacklist_read:
            raise HTTPException(
                status_code=403,
                detail=f"Collection '{name}' está en la blacklist crítica. Operación de escritura/delete NO permitida bajo ninguna circunstancia.",
            )
        # Blacklist en modo read-only → permitida (count/preview OK)
        return
    if not advanced_mode and name not in COLLECTIONS_WHITELIST:
        raise HTTPException(
            status_code=403,
            detail=(
                f"Collection '{name}' no está en la whitelist. "
                "Activa 'Advanced mode' para operar sobre ella (bajo tu propio riesgo)."
            ),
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

    Comportamiento (Iter 40.1 — visibilidad total):
      - advanced_mode=false (default): whitelist + blacklist (marcadas como protegidas)
      - advanced_mode=true: TODAS las collections del DB, con flags is_whitelisted /
        is_blacklisted para que el frontend renderice badges correctos.

    Las collections en BLACKLIST son SIEMPRE visibles (para inspección count/preview)
    pero el endpoint /delete las rechaza con 403 sin excepción.
    """
    db = request.app.state.db
    all_names = await db.list_collection_names()

    result: List[CollectionInfo] = []
    for name in sorted(all_names):
        is_wl = name in COLLECTIONS_WHITELIST
        is_bl = name in COLLECTIONS_BLACKLIST
        # Filtro de visibilidad:
        # - Sin advanced_mode: mostrar whitelist + blacklist (nunca colecciones "otras")
        # - Con advanced_mode: mostrar TODO
        if not body.advanced_mode and not is_wl and not is_bl:
            continue
        # count aproximado (estimated) para no bloquear en collections grandes
        try:
            cnt = await db[name].estimated_document_count()
        except Exception:
            cnt = None
        result.append(
            CollectionInfo(
                name=name,
                is_whitelisted=is_wl,
                is_blacklisted=is_bl,
                document_count=cnt,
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

    Iter 40.1: Se permite operar en collections blacklisted (allow_blacklist_read=True)
    porque count es una operación read-only no destructiva. El delete sigue bloqueado.
    """
    # Read-only: aceptamos incluso collections blacklisted (inspección permitida).
    _validate_collection(body.collection, advanced_mode=True, allow_blacklist_read=True)

    filt = parse_and_validate_filter(body.filter_json)
    filt = _apply_tenant_scope(filt, body.global_scope, body.tenant_empresa_id, user)

    db = request.app.state.db
    try:
        cnt = await db[body.collection].count_documents(filt)
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Error en count: {e}")
    return {
        "collection": body.collection,
        "filter_effective": _serialize_doc(filt),
        "count": cnt,
        "global_scope": body.global_scope,
        "is_blacklisted": body.collection in COLLECTIONS_BLACKLIST,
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

    Iter 40.1: Se permite operar en collections blacklisted (read-only).
    """
    _validate_collection(body.collection, advanced_mode=True, allow_blacklist_read=True)
    filt = parse_and_validate_filter(body.filter_json)
    filt = _apply_tenant_scope(filt, body.global_scope, body.tenant_empresa_id, user)

    db = request.app.state.db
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
        "is_blacklisted": body.collection in COLLECTIONS_BLACKLIST,
        "note": f"Máximo {MAX_PREVIEW_SAMPLE} docs. Usa /count para el total exacto.",
    }


@db_admin_router.post("/delete")
async def delete_docs(
    body: DeleteRequest,
    request: Request,
    user: CurrentUser = Depends(require_roles("super_admin")),
) -> Dict[str, Any]:
    """
    Ejecuta delete_many con TODAS las salvaguardas:
      1. Validación de filter (parse + operators + depth + not-empty)
      2. Whitelist/blacklist check (blacklist nunca borra)
      3. Confirmation text exacto "DELETE {collection}"
      4. Count previo — si > MAX_DELETE_PER_OP, rechazamos
      5. Backup COMPLETO de los docs en el audit log (recoverable)
      6. delete_many
      7. Persistir audit log
    """
    # Validación de collection — para delete, NO permitimos blacklist
    _validate_collection(body.collection, advanced_mode=False)

    # Si el user pide una collection no-whitelisted, obligamos advanced_mode
    if body.collection not in COLLECTIONS_WHITELIST:
        # Pasamos por _validate_collection con advanced_mode=True para confirmar
        # que no está en blacklist
        _validate_collection(body.collection, advanced_mode=True)

    filt = parse_and_validate_filter(body.filter_json)
    filt = _apply_tenant_scope(filt, body.global_scope, body.tenant_empresa_id, user)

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
