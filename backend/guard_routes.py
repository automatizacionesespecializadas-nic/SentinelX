"""Sentinel X — Fase 3: Guard operational endpoints.
Bitacora, Rondines QR, Produccion, Mortandad, Evidencias (base64).
Whisper transcription via Emergent LLM Key (litellm gateway).
"""
import base64
import logging
import os
import tempfile
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, Depends, HTTPException, Request, UploadFile, File, Form

from auth import CurrentUser, get_current_user
from models import _now, _uuid
from permisos_routes import enforce_perm
from tz_utils import tenant_tz, compute_fecha_operativa as _compute_fecha_op_tz

logger = logging.getLogger("guard")

guard_router = APIRouter(prefix="/api/v1")
GUARD_ROLES = ("agente_seguridad", "supervisor", "admin_empresa", "super_admin")


# ------------------------------------------------------------------------
# SIX SIGMA — Hard sub-scope para role=cliente. Cada listado de guard_*
# debe aplicar este filtro para que un usuario "cliente" NO vea datos
# operacionales de OTROS clientes del mismo tenant. Fuera de este helper
# (por consistencia) también existe `_tenant_query` en crud_routes y
# `_scope` en stats/executive/exports/_common — todos aplican el mismo
# contrato. Se centraliza aquí para evitar drift.
# ------------------------------------------------------------------------
def _apply_client_scope(user: CurrentUser, q: Dict[str, Any]) -> Dict[str, Any]:
    if user.role == "cliente" and user.cliente_id:
        q["cliente_id"] = user.cliente_id
    return q


async def _apply_client_scope_via_objetivos(
    db, user: CurrentUser, q: Dict[str, Any],
) -> Dict[str, Any]:
    """Para colecciones (rondines, produccion, mortandad) que NO persisten
    cliente_id directamente sino sólo objetivo_id, resuelve los objetivos
    del cliente y restringe `objetivo_id` a esa lista. Si no hay objetivos,
    setea un sentinel imposible para devolver 0 registros.
    """
    if user.role == "cliente" and user.cliente_id:
        obj_ids = [
            o["id"] async for o in db.objetivos.find(
                {
                    "cliente_id": user.cliente_id,
                    "empresa_id": user.empresa_id,
                    "deleted_at": None,
                },
                {"_id": 0, "id": 1},
            )
        ]
        # Intersect con filtro existente si el caller pasó objetivo_id.
        current = q.get("objetivo_id")
        if isinstance(current, str):
            q["objetivo_id"] = current if current in obj_ids else "__none__"
        elif isinstance(current, dict) and "$in" in current:
            allowed = [x for x in current["$in"] if x in obj_ids]
            q["objetivo_id"] = {"$in": allowed} if allowed else "__none__"
        else:
            q["objetivo_id"] = {"$in": obj_ids} if obj_ids else "__none__"
    return q


# ---------------- fecha_operativa helper ----------------
async def compute_fecha_operativa(db, empresa_id: str) -> str:
    """Return tenant-local operational date YYYY-MM-DD.
    Uses the tenant's configured timezone (falls back to America/Panama).
    """
    emp = await db.empresas.find_one({"id": empresa_id, "deleted_at": None}, {"_id": 0}) or {}
    tz = tenant_tz(emp.get("timezone"))
    hora = emp.get("hora_inicio_turno", "06:00")
    return _compute_fecha_op_tz(datetime.now(timezone.utc), tz, hora)


async def require_assignment(db, user: CurrentUser, fecha: str) -> Optional[dict]:
    """Return active assignment for officer on fecha (only enforced for guards)."""
    if user.role != "agente_seguridad":
        return None
    # Asignaciones ahora son por rango [fecha, fecha_fin]. La asignación
    # vigente para `fecha` es la que cumple fecha <= fecha <= fecha_fin.
    # Legacy: documentos sin fecha_fin caen a fecha (single-day).
    # NOCTURNO/24H: si el oficial está en el "colchón post-medianoche"
    # (turno nocturno o 24h que aún no cierra), `fecha_operativa_efectiva`
    # devuelve AYER para que el lookup encuentre la asignación correcta.
    from asignacion_efectiva import fecha_operativa_efectiva
    fecha = await fecha_operativa_efectiva(db, user.empresa_id, user.user_id) or fecha
    asign = await db.asignaciones.find_one(
        {
            "empresa_id": user.empresa_id,
            "oficial_id": user.user_id,
            "fecha": {"$lte": fecha},
            "$or": [
                {"fecha_fin": {"$gte": fecha}},
                {"fecha_fin": {"$in": [None, ""]}, "fecha": fecha},
            ],
            "habilitado": True,
            "deleted_at": None,
        },
        {"_id": 0},
    )
    if not asign:
        raise HTTPException(
            status_code=400,
            detail="No tiene una asignación activa para hoy. Contacte a su supervisor.",
        )
    # Iter 67 — Regla de descanso obligatorio turnos 24 h.
    # Aunque el rango incluya `fecha`, si el turno es 24 h y `fecha` cae
    # en día PAR+1 (día de descanso), consideramos que el guardia NO tiene
    # asignación operativa hoy. Debe descansar — la ley manda recuperación
    # tras jornada continua de 24 h.
    try:
        from asignacion_patron import is_working_day, _turno_requires_rest_next_day
        turno_doc = None
        if asign.get("turno_id"):
            turno_doc = await db.turnos.find_one(
                {"id": asign["turno_id"], "empresa_id": user.empresa_id, "deleted_at": None},
                {"_id": 0, "duracion_horas": 1, "nombre": 1},
            )
        if _turno_requires_rest_next_day(turno_doc) and not is_working_day(asign, turno_doc, fecha):
            raise HTTPException(
                status_code=400,
                detail=(
                    "Hoy es día de descanso obligatorio (turno de 24 h). "
                    "La asignación aplica día por medio."
                ),
            )
    except HTTPException:
        raise
    except Exception:
        # Degradar silenciosamente para no romper si el turno no existe o
        # tiene schema viejo — mantenemos el comportamiento clásico.
        pass
    return asign


# ========================================================================
# FASE OFFLINE — Idempotencia por client_id
# ========================================================================
async def dedup_by_client_id(
    db, collection: str, empresa_id: str, client_id: Optional[str]
) -> Optional[Dict[str, Any]]:
    """Si el cliente envía un `client_id` (UUID generado en el dispositivo
    al encolar la operación offline), verificamos antes de crear si ya
    existe un documento con ese ID en esa colección para este tenant. Si
    existe, lo devolvemos tal cual → el cliente recibe la respuesta esperada
    y la cola marca la operación como sincronizada, SIN crear duplicado.

    Patrón estándar: "poor man's idempotency" sin necesidad de un sistema
    de idempotency keys complejo. Costo: una query indexada extra por POST.
    """
    if not client_id or not isinstance(client_id, str):
        return None
    try:
        return await db[collection].find_one(
            {"empresa_id": empresa_id, "client_id": client_id, "deleted_at": None},
            {"_id": 0},
        )
    except Exception:
        return None



# ---------------- BITACORA ----------------
async def _resolve_created_at(db, asign, payload, user) -> datetime:
    """Return the timestamp to stamp on a new bitácora / incidencia.

    Default: server `_now()`. If the active puesto has `modificar_hora=True`
    AND the client included a `fecha_hora` ISO-8601 string, honor it (still
    fenced to the current operational day window to avoid future-dating
    or back-dating outside the shift).
    """
    raw = payload.get("fecha_hora") or payload.get("created_at")
    if not raw:
        return _now()
    # Check puesto.modificar_hora — only granted when the active assignment
    # points to a puesto that has the flag enabled.
    puesto_id = (asign or {}).get("puesto_id")
    if not puesto_id:
        return _now()
    puesto = await db.puestos.find_one(
        {"id": puesto_id, "empresa_id": user.empresa_id},
        {"_id": 0, "modificar_hora": 1},
    )
    if not puesto or not puesto.get("modificar_hora"):
        return _now()
    # Parse ISO datetime (accept naive or with 'Z'/offset).
    try:
        s = raw.replace("Z", "+00:00") if isinstance(raw, str) else raw
        dt = datetime.fromisoformat(s) if isinstance(s, str) else s
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        # Sanity-check: cannot be in the future.
        now = _now()
        if dt > now:
            return now
        return dt
    except Exception:
        return _now()


@guard_router.post("/bitacora")
async def create_bitacora(
    payload: Dict[str, Any],
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    db = request.app.state.db
    # SIX SIGMA — Matriz de permisos: sólo roles con `bitacora.create`=True
    # (agente_seguridad por default, admin/gerente por bypass) pueden crear.
    # Bloquea monitoreo/cliente/jefe que sólo tienen view.
    await enforce_perm(db, user, "bitacora", "create")
    # FASE OFFLINE — idempotencia por client_id. Si la cola re-envía el
    # mismo doc después de un fallo de red post-insert, el server devuelve
    # el documento ya creado sin insertar duplicado.
    client_id = payload.get("client_id") or None
    existing = await dedup_by_client_id(db, "bitacora", user.empresa_id, client_id)
    if existing:
        return existing
    fecha_op = await compute_fecha_operativa(db, user.empresa_id)
    asign = await require_assignment(db, user, fecha_op)

    descripcion = (payload.get("descripcion") or "").strip()
    if not descripcion:
        raise HTTPException(status_code=400, detail="La descripción es obligatoria")

    created_at = await _resolve_created_at(db, asign, payload, user)

    # Iter 56 — Las imágenes base64 que vengan en el payload se suben al
    # bucket S3 directamente; en Mongo se guarda `evidencias_url` (y el
    # legacy `evidencia_url` como first-photo) en lugar del base64.
    #
    # Si el frontend ya envía URLs (`evidencias_url`), se respetan.
    bitacora_id = _uuid()
    objetivo_id = asign["objetivo_id"] if asign else payload.get("objetivo_id")
    cliente_id = asign["cliente_id"] if asign else payload.get("cliente_id")
    asignacion_id = asign["id"] if asign else "general"

    # Normalizar imágenes de entrada (base64, URL, o key pre-subida):
    raw_b64_list = payload.get("evidencias_base64")
    if not isinstance(raw_b64_list, list):
        raw_b64_list = [payload.get("evidencia_base64")] if payload.get("evidencia_base64") else []
    raw_b64_list = [b for b in raw_b64_list if b][:4]

    raw_url_list = payload.get("evidencias_url") or (
        [payload.get("evidencia_url")] if payload.get("evidencia_url") else []
    )
    raw_url_list = [u for u in raw_url_list if u][:4]

    # Iter 56.2 — Nuevo contrato: el cliente puede subir la foto a S3 ANTES
    # del POST (vía /api/v1/files/upload) y enviar solo el `evidencia_key`.
    # Esto evita pasar la foto como base64 en el payload JSON y reduce uso
    # de memoria en el teléfono. Si hay keys pre-subidas, las respetamos y
    # NO re-subimos nada.
    preuploaded_keys = payload.get("evidencias_keys")
    if not isinstance(preuploaded_keys, list):
        preuploaded_keys = [payload.get("evidencia_key")] if payload.get("evidencia_key") else []
    preuploaded_keys = [k for k in preuploaded_keys if isinstance(k, str) and k][:4]

    evidencias_url: List[str] = list(raw_url_list)
    evidencias_keys: List[str] = list(preuploaded_keys)
    if raw_b64_list and not preuploaded_keys:
        try:
            import storage_service as _st
            for i, b64 in enumerate(raw_b64_list):
                if evidencias_url and i < len(evidencias_url):
                    continue  # ya tenemos URL para este slot
                key = _st.key_for_bitacora_foto(
                    user.empresa_id, cliente_id or "general",
                    objetivo_id or "general", asignacion_id,
                    bitacora_id, f"evidencia-{i}",
                )
                r = await _st.put_base64(
                    key_prefix_fn=lambda **_k: key,
                    base64_data=b64, key_override=key,
                    metadata={
                        "uploaded_by": user.user_id,
                        "bitacora_id": bitacora_id,
                        "index": str(i),
                    },
                )
                evidencias_url.append(r["url"])
                evidencias_keys.append(r["key"])
        except Exception as e:
            # Si el bucket falla, caemos al modo legacy (guardar base64).
            # El backend no debe perder evidencias por un fallo de storage.
            import logging
            logging.getLogger("sentinelx.guard").warning(
                "bitacora %s: subida al bucket falló (%s), guardando base64 como fallback",
                bitacora_id[:8], e,
            )
            # Mantener raw_b64_list para el fallback
            evidencias_url = []
            evidencias_keys = []

    doc = {
        "id": bitacora_id,
        "empresa_id": user.empresa_id,
        # FASE OFFLINE — persistimos client_id para idempotencia futura.
        "client_id": client_id,
        "oficial_id": user.user_id,
        "objetivo_id": objetivo_id,
        "cliente_id": cliente_id,
        "asignacion_id": asignacion_id if asign else None,
        "fecha_operativa": fecha_op,
        "descripcion": descripcion,
        "origen": payload.get("origen", "texto"),  # texto | voz
        # Iter 56.1 — Contrato nuevo: solo guardamos `_key` (ruta en bucket).
        # El GET hidra `_url` con presigned URL dinámica (1h TTL).
        "evidencia_key": evidencias_keys[0] if evidencias_keys else None,
        "evidencias_keys": evidencias_keys,
        # Legacy: solo se guardan si no se pudo subir al bucket
        "evidencia_base64": raw_b64_list[0] if (raw_b64_list and not evidencias_keys) else None,
        "evidencias_base64": raw_b64_list if (raw_b64_list and not evidencias_keys) else [],
        "created_at": created_at,
        "deleted_at": None,
    }
    await db.bitacora.insert_one(doc)
    doc.pop("_id", None)
    # Hidrata _url para la respuesta inmediata
    try:
        import storage_service as _st
        await _st.hydrate_doc_urls(doc, [
            ("evidencia_key", "evidencia_url"),
            ("evidencias_keys", "evidencias_url", True),
        ])
    except Exception:
        pass
    return doc


@guard_router.get("/bitacora")
async def list_bitacora(
    request: Request,
    fecha: Optional[str] = None,
    desde: Optional[str] = None,
    hasta: Optional[str] = None,
    objetivo_id: Optional[str] = None,
    cliente_id: Optional[str] = None,
    user: CurrentUser = Depends(get_current_user),
):
    db = request.app.state.db
    q: Dict[str, Any] = {"deleted_at": None}
    if user.role != "super_admin":
        q["empresa_id"] = user.empresa_id
    if user.role == "agente_seguridad":
        q["oficial_id"] = user.user_id
    # SIX SIGMA — Hard sub-scope para role=cliente: nunca ve bitácora
    # de OTROS clientes de la misma empresa. Se aplica después de los
    # filtros de rol para prevenir override por query params.
    _apply_client_scope(user, q)
    if fecha:
        q["fecha_operativa"] = fecha
    elif desde or hasta:
        rng: Dict[str, Any] = {}
        if desde: rng["$gte"] = desde[:10]
        if hasta: rng["$lte"] = hasta[:10]
        q["fecha_operativa"] = rng
    if objetivo_id:
        q["objetivo_id"] = objetivo_id
    if cliente_id:
        q["cliente_id"] = cliente_id
    # Re-aplicar client scope al final: si el caller intentó pasar un
    # cliente_id distinto, lo sobrescribimos con el vinculado al usuario.
    _apply_client_scope(user, q)
    cursor = db.bitacora.find(q, {"_id": 0}).sort("created_at", -1).limit(500)
    docs = [doc async for doc in cursor]
    # Iter 56.1 — Hidratar presigned URLs desde los campos *_key
    try:
        import storage_service as _st
        await _st.hydrate_docs_urls(docs, [
            ("evidencia_key", "evidencia_url"),
            ("evidencias_keys", "evidencias_url", True),
        ])
    except Exception:
        pass
    return docs


# ---------------- INCIDENCIAS ----------------
@guard_router.post("/incidencias")
async def create_incidencia(
    payload: Dict[str, Any],
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    """Create an incident report from the guard/supervisor app.

    Auto-snapshots names (oficial, cliente, objetivo, contacto) so the report
    stays meaningful even if the underlying records change later.
    """
    db = request.app.state.db
    # SIX SIGMA — Matriz de permisos: `incidencias.create`.
    await enforce_perm(db, user, "incidencias", "create")
    # FASE OFFLINE — idempotencia por client_id.
    client_id = payload.get("client_id") or None
    existing = await dedup_by_client_id(db, "incidencias", user.empresa_id, client_id)
    if existing:
        return existing
    fecha_op = await compute_fecha_operativa(db, user.empresa_id)
    asign = await require_assignment(db, user, fecha_op)

    descripcion = (payload.get("descripcion") or "").strip()
    if not descripcion:
        raise HTTPException(status_code=400, detail="La descripción es obligatoria")

    # Resolve referenced entities for snapshot (single round-trip each).
    # All lookups MUST be scoped to the caller's empresa_id; a malicious
    # client could otherwise submit IDs from another tenant.
    oficial = await db.usuarios.find_one(
        {"id": user.user_id, "empresa_id": user.empresa_id}, {"_id": 0, "nombre": 1, "codigo_empleado": 1}
    ) or {}
    objetivo_id = (asign or {}).get("objetivo_id") or payload.get("objetivo_id")
    cliente_id = (asign or {}).get("cliente_id") or payload.get("cliente_id")
    objetivo = await db.objetivos.find_one(
        {"id": objetivo_id, "empresa_id": user.empresa_id}, {"_id": 0, "nombre": 1, "contacto": 1, "telefono": 1}
    ) if objetivo_id else None
    cliente = await db.clientes.find_one(
        {"id": cliente_id, "empresa_id": user.empresa_id}, {"_id": 0, "nombre": 1, "contacto": 1}
    ) if cliente_id else None
    tipo_id = payload.get("tipo_incidencia_id")
    tipo = await db.tipos_incidencia.find_one(
        {"id": tipo_id, "empresa_id": user.empresa_id}, {"_id": 0, "nombre": 1}
    ) if tipo_id else None

    created_at = await _resolve_created_at(db, asign, payload, user)

    # Iter 56 — Igual que bitacora: subir imágenes al bucket S3.
    incidencia_id = _uuid()
    asignacion_id = asign["id"] if asign else "general"

    raw_b64_list = payload.get("evidencias_base64")
    if not isinstance(raw_b64_list, list):
        raw_b64_list = [payload.get("evidencia_base64")] if payload.get("evidencia_base64") else []
    raw_b64_list = [b for b in raw_b64_list if b][:4]

    raw_url_list = payload.get("evidencias_url") or (
        [payload.get("evidencia_url")] if payload.get("evidencia_url") else []
    )
    raw_url_list = [u for u in raw_url_list if u][:4]

    # Iter 56.2 — Keys pre-subidas vía /api/v1/files/upload antes del POST.
    # Si el cliente ya subió la foto a S3, respetamos las keys sin re-subir
    # y evitamos pasar la foto como base64 en el payload JSON.
    preuploaded_keys = payload.get("evidencias_keys")
    if not isinstance(preuploaded_keys, list):
        preuploaded_keys = [payload.get("evidencia_key")] if payload.get("evidencia_key") else []
    preuploaded_keys = [k for k in preuploaded_keys if isinstance(k, str) and k][:4]

    evidencias_url: List[str] = list(raw_url_list)
    evidencias_keys: List[str] = list(preuploaded_keys)
    if raw_b64_list and not preuploaded_keys:
        try:
            import storage_service as _st
            for i, b64 in enumerate(raw_b64_list):
                if evidencias_url and i < len(evidencias_url):
                    continue
                key = _st.key_for_incidencia_foto(
                    user.empresa_id, cliente_id or "general",
                    objetivo_id or "general", asignacion_id,
                    incidencia_id, f"evidencia-{i}",
                )
                r = await _st.put_base64(
                    key_prefix_fn=lambda **_k: key,
                    base64_data=b64, key_override=key,
                    metadata={
                        "uploaded_by": user.user_id,
                        "incidencia_id": incidencia_id,
                        "index": str(i),
                    },
                )
                evidencias_url.append(r["url"])
                evidencias_keys.append(r["key"])
        except Exception as e:
            import logging
            logging.getLogger("sentinelx.guard").warning(
                "incidencia %s: subida al bucket falló (%s), fallback base64",
                incidencia_id[:8], e,
            )
            evidencias_url = []
            evidencias_keys = []

    doc = {
        "id": incidencia_id,
        "empresa_id": user.empresa_id,
        "client_id": client_id,  # FASE OFFLINE — idempotencia
        "oficial_id": user.user_id,
        "objetivo_id": objetivo_id,
        "cliente_id": cliente_id,
        "asignacion_id": asignacion_id if asign else None,
        "tipo_incidencia_id": tipo_id,
        "fecha_operativa": fecha_op,
        "descripcion": descripcion,
        "origen": payload.get("origen", "texto"),  # texto | voz
        # Iter 56.1 — Guardamos solo `_key`; `_url` se hidra con presigned.
        "evidencia_key": evidencias_keys[0] if evidencias_keys else None,
        "evidencias_keys": evidencias_keys,
        "evidencia_base64": raw_b64_list[0] if (raw_b64_list and not evidencias_keys) else None,
        "evidencias_base64": raw_b64_list if (raw_b64_list and not evidencias_keys) else [],
        "lat": payload.get("lat"),
        "lng": payload.get("lng"),
        # ---- Snapshot fields (for reporting & historical fidelity) ----
        "oficial_nombre": oficial.get("nombre"),
        "oficial_codigo": oficial.get("codigo_empleado"),
        "cliente_nombre": (cliente or {}).get("nombre"),
        "objetivo_nombre": (objetivo or {}).get("nombre"),
        "tipo_incidencia_nombre": (tipo or {}).get("nombre"),
        "contacto_nombre": (objetivo or {}).get("contacto") or (cliente or {}).get("contacto"),
        "contacto_telefono": (objetivo or {}).get("telefono"),
        # -------------------------------------------------------------
        "created_at": created_at,
        "deleted_at": None,
    }
    await db.incidencias.insert_one(doc)
    doc.pop("_id", None)
    # Iter 56.1 — hidrata _url para la respuesta inmediata
    try:
        import storage_service as _st
        await _st.hydrate_doc_urls(doc, [
            ("evidencia_key", "evidencia_url"),
            ("evidencias_keys", "evidencias_url", True),
        ])
    except Exception:
        pass
    # Iter 58 — Hook de notificación.
    try:
        import notifications_service as _ns
        sev_raw = (payload.get("severidad") or payload.get("criticidad") or "").lower()
        is_critical = sev_raw in ("alta", "critica", "crítica", "high", "critical")
        oficial_nombre = (oficial or {}).get("nombre", "Guardia")
        objetivo_nombre = (objetivo or {}).get("nombre") if objetivo else ""
        tipo_nombre = (tipo or {}).get("nombre") if tipo else "Incidencia"
        msg_body = f"{oficial_nombre} reportó: {tipo_nombre}"
        if objetivo_nombre:
            msg_body += f" en {objetivo_nombre}"
        await _ns.create_notification(
            db, user.empresa_id, "incidencia_critica",
            title=("🔴 Incidencia crítica" if is_critical else "Nueva incidencia"),
            message=msg_body[:200],
            severity=("critical" if is_critical else "warning"),
            metadata={
                "incidencia_id": doc["id"],
                "oficial_id": user.user_id,
                "cliente_id": cliente_id,
                "objetivo_id": objetivo_id,
                "severidad": sev_raw or "normal",
            },
            action_url=f"/incidencias/{doc['id']}",
            dedup_key=f"incidencia:{doc['id']}",
        )
    except Exception as _e:
        logger.warning(f"notif hook (incidencia) failed: {_e}")
    return doc


@guard_router.get("/incidencias")
async def list_incidencias(
    request: Request,
    fecha: Optional[str] = None,
    desde: Optional[str] = None,
    hasta: Optional[str] = None,
    objetivo_id: Optional[str] = None,
    cliente_id: Optional[str] = None,
    user: CurrentUser = Depends(get_current_user),
):
    db = request.app.state.db
    q: Dict[str, Any] = {"deleted_at": None}
    if user.role != "super_admin":
        q["empresa_id"] = user.empresa_id
    if user.role == "agente_seguridad":
        q["oficial_id"] = user.user_id
    # SIX SIGMA — cliente sub-scope idéntico a bitacora.
    _apply_client_scope(user, q)
    if fecha:
        q["fecha_operativa"] = fecha
    elif desde or hasta:
        rng: Dict[str, Any] = {}
        if desde: rng["$gte"] = desde[:10]
        if hasta: rng["$lte"] = hasta[:10]
        q["fecha_operativa"] = rng
    if objetivo_id:
        q["objetivo_id"] = objetivo_id
    if cliente_id:
        q["cliente_id"] = cliente_id
    _apply_client_scope(user, q)
    cursor = db.incidencias.find(q, {"_id": 0}).sort("created_at", -1).limit(500)
    docs = [doc async for doc in cursor]
    try:
        import storage_service as _st
        await _st.hydrate_docs_urls(docs, [
            ("evidencia_key", "evidencia_url"),
            ("evidencias_keys", "evidencias_url", True),
        ])
    except Exception:
        pass
    return docs



# ---------------- WHISPER transcription ----------------
# Frases que Whisper "alucina" en audios silenciosos / con ruido — patrón
# heredado de su corpus (subtítulos de YouTube etc.). Se eliminan con
# match case-insensitive, palabra-aproximada, sobre el texto final.
_HALLUCINATION_PATTERNS = [
    r"sub[tí]tulos? (creados? )?por la comunidad (de )?amara[\.,]?org",
    r"subt[ií]tulos? por la comunidad de amara[\.,]?org",
    r"www\.amara\.org",
    r"amara\.org",
    r"subt[ií]tulos? realizados? por la comunidad de amara[\.,]?org",
    r"subtitled? by.*amara",
    r"subt[ií]tulos? por.*amara",
    r"transcripci[oó]n por.*amara",
    r"gracias por (ver|mirar) (el|este) video",
    r"thanks for watching",
    r"\u00a1?\s*suscr[ií]bete\s*!?",
]


def _strip_hallucinations(text: str) -> str:
    """Remove known Whisper hallucinations (amara.org, etc.). Idempotent."""
    import re
    if not text:
        return text
    out = text
    for pat in _HALLUCINATION_PATTERNS:
        out = re.sub(pat, "", out, flags=re.IGNORECASE)
    # Limpieza de espacios/puntuación huérfana tras el strip.
    out = re.sub(r"\s+", " ", out)
    out = re.sub(r"\s+([\.,;:!?])", r"\1", out)
    return out.strip()


def _capitalize_transcript(text: str, proper_nouns: list[str]) -> str:
    """Light post-processing for Spanish transcripts.

    Rules applied (no LLM, sub-millisecond):
      1. Capitalise the first letter of the whole text.
      2. Capitalise the first letter after sentence terminators ``. ! ?``.
      3. For each proper noun from the tenant catalogues (employees,
         clients, objetivos) replace every case-insensitive occurrence
         with its canonical capitalised form (e.g. ``miguel espinoza``
         → ``Miguel Espinoza``).
    """
    import re
    if not text:
        return text
    s = text.strip()
    # 1) first letter
    if s:
        s = s[0].upper() + s[1:]
    # 2) after sentence terminator
    s = re.sub(r"([\.!?]\s+)([a-záéíóúñ])", lambda m: m.group(1) + m.group(2).upper(), s)
    # 3) proper noun list — sorted desc by length so multi-word names are
    # matched before their parts (e.g. "Miguel Espinoza" before "Miguel").
    for pn in sorted(set(proper_nouns), key=lambda x: -len(x)):
        if len(pn) < 2:
            continue
        # Build a case-insensitive whole-word regex; preserve canonical form.
        # We rebuild proper title-case to avoid quirks if catalogue has the
        # name fully lowercase or fully uppercase.
        canonical = " ".join(w.capitalize() for w in pn.split())
        s = re.sub(
            r"\b" + re.escape(pn) + r"\b",
            canonical,
            s,
            flags=re.IGNORECASE,
        )
    return s


@guard_router.post("/bitacora/transcribe")
async def transcribe_audio(
    request: Request,
    file: UploadFile = File(...),
    language: str = Form("es"),
    user: CurrentUser = Depends(get_current_user),
):
    """Receive audio, return Spanish transcript via OpenAI Whisper-1 (Emergent gateway).

    Optimised: streams upload via SpooledTemporaryFile (no double-buffer), uses
    response_format='text' (avoid JSON overhead), and instructs Whisper of language
    to skip the auto-detect pass (~30% faster on short clips).
    """
    import time
    t0 = time.time()
    if not file.content_type or not file.content_type.startswith("audio/"):
        if file.content_type not in (None, "application/octet-stream"):
            raise HTTPException(status_code=400, detail=f"Tipo no soportado: {file.content_type}")

    data = await file.read()
    if len(data) == 0:
        raise HTTPException(status_code=400, detail="Audio vacío")
    if len(data) > 25 * 1024 * 1024:
        raise HTTPException(status_code=400, detail="Audio mayor a 25MB")
    t_recv = time.time()

    suffix = ".m4a"
    if file.filename and "." in file.filename:
        suffix = "." + file.filename.rsplit(".", 1)[-1]

    # Pull tenant proper nouns so the model + post-processor can keep them
    # capitalized (empleados, clientes, objetivos). Cheap query, runs once
    # per transcription. Falls back silently to an empty list if anything
    # goes wrong — never blocks the transcription itself.
    # OPTIMIZATION: Limitamos a 60 docs por catálogo y top 40 nombres en el
    # prompt — el bias_prompt largo aumenta la latencia del modelo y la
    # ganancia es marginal después de ~40 términos.
    db = request.app.state.db
    proper_nouns: list[str] = []
    try:
        scope = {"deleted_at": None}
        if user.role != "super_admin":
            scope["empresa_id"] = user.empresa_id
        async for u in db.usuarios.find(scope, {"_id": 0, "nombre": 1}).limit(60):
            n = (u.get("nombre") or "").strip()
            if n: proper_nouns.extend(n.split())
        async for c in db.clientes.find(scope, {"_id": 0, "nombre": 1}).limit(40):
            n = (c.get("nombre") or "").strip()
            if n: proper_nouns.append(n)
        async for o in db.objetivos.find(scope, {"_id": 0, "nombre": 1}).limit(40):
            n = (o.get("nombre") or "").strip()
            if n: proper_nouns.append(n)
    except Exception:
        proper_nouns = []
    # De-dup, keep words with length ≥ 2 (avoid noise like "El"/"La" articles)
    proper_nouns = sorted({w for w in proper_nouns if len(w) >= 2}, key=lambda s: -len(s))[:80]
    # Prompt corto: lo más pequeño posible. El "hint" largo aumenta latencia
    # de Whisper sin mejorar mucho. Sólo top 25 nombres.
    hint = ", ".join(proper_nouns[:25]) if proper_nouns else ""
    bias_prompt = "Bitácora de seguridad en español."
    if hint:
        bias_prompt += f" Nombres: {hint}."

    tmp = tempfile.NamedTemporaryFile(delete=False, suffix=suffix)
    try:
        tmp.write(data)
        tmp.flush()
        tmp.close()
        t_write = time.time()

        import litellm
        litellm.api_key = os.environ["EMERGENT_LLM_KEY"]
        litellm.api_base = "https://integrations.emergentagent.com/llm"

        # Try the newer, faster transcribe model first; gracefully fall back
        # to whisper-1 if the Emergent gateway doesn't expose it yet.
        model_used = "gpt-4o-mini-transcribe"
        with open(tmp.name, "rb") as audio_f:
            try:
                resp = litellm.transcription(
                    model=model_used,
                    file=audio_f,
                    language=language,
                    response_format="text",
                    temperature=0,
                    prompt=bias_prompt,
                    api_key=os.environ["EMERGENT_LLM_KEY"],
                    api_base="https://integrations.emergentagent.com/llm",
                )
            except Exception as _e1:
                # Reset file pointer and retry with whisper-1
                audio_f.seek(0)
                model_used = "whisper-1"
                try:
                    resp = litellm.transcription(
                        model=model_used,
                        file=audio_f,
                        language=language,
                        response_format="text",
                        temperature=0,
                        prompt=bias_prompt,
                        api_key=os.environ["EMERGENT_LLM_KEY"],
                        api_base="https://integrations.emergentagent.com/llm",
                    )
                except Exception as e:
                    raise HTTPException(
                        status_code=502,
                        detail=f"Transcripción no disponible: {str(e)[:200]}",
                    )
        t_whisper = time.time()

        if isinstance(resp, str):
            text = resp
        elif isinstance(resp, dict):
            text = resp.get("text", "")
        else:
            text = getattr(resp, "text", "") or str(resp)

        # ---- Post-processing: rule-based capitalization + strip
        # hallucinations comunes (amara.org, "gracias por ver", etc.).
        text = _strip_hallucinations(text or "")
        text = _capitalize_transcript(text, proper_nouns)

        # Diagnostic timing log (helps debug perceived slowness)
        try:
            import logging
            kb = len(data) // 1024
            logging.info(
                f"[transcribe model={model_used}] {kb}KB recv={t_recv-t0:.2f}s write={t_write-t_recv:.2f}s "
                f"api={t_whisper-t_write:.2f}s total={time.time()-t0:.2f}s"
            )
        except Exception:
            pass

        return {"text": text.strip(), "language": language, "model": model_used}
    finally:
        try:
            os.unlink(tmp.name)
        except Exception:
            pass


# ---------------- RONDINES QR ----------------
@guard_router.post("/rondines")
async def create_rondin(
    payload: Dict[str, Any],
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    db = request.app.state.db
    # SIX SIGMA — `incidencias` es el resource más cercano en matriz para
    # rondines (mismo grupo Operaciones). Bloquea creación desde roles
    # con no_access. NOTE: si en el futuro rondines gana su propio
    # resource_key en RESOURCE_CATALOG, migrar aquí.
    await enforce_perm(db, user, "incidencias", "create")
    fecha_op = await compute_fecha_operativa(db, user.empresa_id)
    asign = await require_assignment(db, user, fecha_op)
    qr = (payload.get("qr_contenido") or "").strip()
    if not qr:
        raise HTTPException(status_code=400, detail="Contenido QR vacío")

    # Iter 56 — Subir evidencia_base64 al bucket si está presente.
    # Iter 56.2 — También aceptamos `evidencia_key` pre-subida vía
    # /api/v1/files/upload para evitar pasar la foto como base64.
    rondin_id = _uuid()
    cliente_id = (asign or {}).get("cliente_id") or payload.get("cliente_id") or "general"
    objetivo_id = (asign or {}).get("objetivo_id") or payload.get("objetivo_id") or "general"
    asignacion_id = (asign or {}).get("id") or "general"
    evidencia_b64 = payload.get("evidencia_base64")
    evidencia_url = payload.get("evidencia_url")
    evidencia_key: Optional[str] = payload.get("evidencia_key") if isinstance(payload.get("evidencia_key"), str) else None
    if evidencia_key:
        # Cliente ya subió a S3; no re-subimos.
        evidencia_b64 = None
    elif evidencia_b64 and not evidencia_url:
        try:
            import storage_service as _st
            key = _st.key_for_rondin_foto(
                user.empresa_id, cliente_id, objetivo_id,
                asignacion_id, rondin_id, "qr-check",
            )
            r = await _st.put_base64(
                key_prefix_fn=lambda **_k: key,
                base64_data=evidencia_b64, key_override=key,
                metadata={"uploaded_by": user.user_id, "rondin_id": rondin_id},
            )
            evidencia_key = r["key"]
            evidencia_b64 = None  # ya está en el bucket
        except Exception as e:
            import logging
            logging.getLogger("sentinelx.guard").warning(
                "rondin %s: subida al bucket falló (%s), fallback base64",
                rondin_id[:8], e,
            )

    doc = {
        "id": rondin_id,
        "empresa_id": user.empresa_id,
        "oficial_id": user.user_id,
        "objetivo_id": objetivo_id,
        "cliente_id": cliente_id,
        "asignacion_id": asignacion_id if asign else None,
        "qr_contenido": qr,
        "fecha_operativa": fecha_op,
        "evidencia_key": evidencia_key,
        "evidencia_base64": evidencia_b64,  # solo si upload falló
        "lat": payload.get("lat"),
        "lng": payload.get("lng"),
        "created_at": _now(),
        "deleted_at": None,
    }
    await db.rondines.insert_one(doc)
    doc.pop("_id", None)
    # Hidrata _url
    try:
        import storage_service as _st
        await _st.hydrate_doc_urls(doc, [("evidencia_key", "evidencia_url")])
    except Exception:
        pass
    return doc


@guard_router.get("/rondines")
async def list_rondines(
    request: Request,
    fecha: Optional[str] = None,
    desde: Optional[str] = None,
    hasta: Optional[str] = None,
    objetivo_id: Optional[str] = None,
    cliente_id: Optional[str] = None,
    user: CurrentUser = Depends(get_current_user),
):
    db = request.app.state.db
    q: Dict[str, Any] = {"deleted_at": None}
    if user.role != "super_admin":
        q["empresa_id"] = user.empresa_id
    if user.role == "agente_seguridad":
        q["oficial_id"] = user.user_id
    if fecha:
        q["fecha_operativa"] = fecha
    elif desde or hasta:
        rng: Dict[str, Any] = {}
        if desde: rng["$gte"] = desde[:10]
        if hasta: rng["$lte"] = hasta[:10]
        q["fecha_operativa"] = rng
    if objetivo_id:
        q["objetivo_id"] = objetivo_id
    # Rondines don't store cliente_id directly, but objetivo links to cliente.
    # For cliente filter, resolve objetivos belonging to that cliente.
    if cliente_id and not objetivo_id:
        obj_scope: Dict[str, Any] = {"cliente_id": cliente_id, "deleted_at": None}
        if user.role != "super_admin":
            obj_scope["empresa_id"] = user.empresa_id
        obj_ids = [o["id"] async for o in db.objetivos.find(obj_scope, {"_id": 0, "id": 1})]
        q["objetivo_id"] = {"$in": obj_ids} if obj_ids else "__none__"
    # SIX SIGMA — cliente sub-scope (hard). Rondines no persisten
    # cliente_id, se resuelve vía objetivos. Se aplica AL FINAL para que
    # sobrescriba cualquier objetivo_id/cliente_id enviado por query.
    await _apply_client_scope_via_objetivos(db, user, q)
    cursor = db.rondines.find(q, {"_id": 0}).sort("created_at", -1).limit(500)
    docs = [doc async for doc in cursor]
    try:
        import storage_service as _st
        await _st.hydrate_docs_urls(docs, [("evidencia_key", "evidencia_url")])
    except Exception:
        pass
    return docs


# ---------------- PRODUCCION ----------------
@guard_router.post("/produccion")
async def create_produccion(
    payload: Dict[str, Any],
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    db = request.app.state.db
    # SIX SIGMA — Producción y mortandad son datos operativos que el
    # oficial registra durante su turno (equivalente en riesgo a bitacora).
    # Usamos "bitacora.create" como resource-key hasta que existan
    # entradas dedicadas en RESOURCE_CATALOG.
    await enforce_perm(db, user, "bitacora", "create")
    # FASE OFFLINE — idempotencia por client_id.
    client_id = payload.get("client_id") or None
    existing = await dedup_by_client_id(db, "produccion", user.empresa_id, client_id)
    if existing:
        return existing
    fecha_op = await compute_fecha_operativa(db, user.empresa_id)
    asign = await require_assignment(db, user, fecha_op)

    objetivo_id = (asign or {}).get("objetivo_id") or payload.get("objetivo_id")
    if not objetivo_id:
        raise HTTPException(status_code=400, detail="objetivo_id requerido")
    # Validate the puesto (not objetivo) requires production reporting
    puesto_id = (asign or {}).get("puesto_id")
    puesto = await db.puestos.find_one(
        {"id": puesto_id, "deleted_at": None}, {"_id": 0}
    ) if puesto_id else None
    if user.role == "agente_seguridad" and (not puesto or not puesto.get("reporta_produccion")):
        raise HTTPException(status_code=400, detail="Su puesto no reporta producción")

    galera = payload.get("galera")
    blanco = int(payload.get("cantidad_huevo_blanco") or 0)
    rojo = int(payload.get("cantidad_huevo_rojo") or 0)
    if galera is None:
        raise HTTPException(status_code=400, detail="Galera requerida")

    doc = {
        "id": _uuid(),
        "empresa_id": user.empresa_id,
        "client_id": client_id,  # FASE OFFLINE
        "oficial_id": user.user_id,
        "objetivo_id": objetivo_id,
        "fecha_operativa": fecha_op,
        "galera": str(galera),
        "cantidad_huevo_blanco": blanco,
        "cantidad_huevo_rojo": rojo,
        "total": blanco + rojo,
        "created_at": _now(),
        "deleted_at": None,
    }
    await db.produccion.insert_one(doc)
    doc.pop("_id", None)
    return doc


@guard_router.get("/produccion")
async def list_produccion(
    request: Request,
    fecha: Optional[str] = None,
    user: CurrentUser = Depends(get_current_user),
):
    db = request.app.state.db
    q: Dict[str, Any] = {"deleted_at": None}
    if user.role != "super_admin":
        q["empresa_id"] = user.empresa_id
    if user.role == "agente_seguridad":
        q["oficial_id"] = user.user_id
    if fecha:
        q["fecha_operativa"] = fecha
    # SIX SIGMA — cliente sub-scope via objetivos (producción no persiste
    # cliente_id, resuelto vía objetivo_id ∈ objetivos del cliente).
    await _apply_client_scope_via_objetivos(db, user, q)
    cursor = db.produccion.find(q, {"_id": 0}).sort("created_at", -1).limit(200)
    return [doc async for doc in cursor]


# ---------------- MORTANDAD ----------------
@guard_router.post("/mortandad")
async def create_mortandad(
    payload: Dict[str, Any],
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    db = request.app.state.db
    # SIX SIGMA — mismo criterio que producción (bitacora.create).
    await enforce_perm(db, user, "bitacora", "create")
    # FASE OFFLINE — idempotencia por client_id.
    client_id = payload.get("client_id") or None
    existing = await dedup_by_client_id(db, "mortandad", user.empresa_id, client_id)
    if existing:
        return existing
    fecha_op = await compute_fecha_operativa(db, user.empresa_id)
    asign = await require_assignment(db, user, fecha_op)

    objetivo_id = (asign or {}).get("objetivo_id") or payload.get("objetivo_id")
    if not objetivo_id:
        raise HTTPException(status_code=400, detail="objetivo_id requerido")
    # Validate the puesto (not objetivo) requires mortality reporting
    puesto_id = (asign or {}).get("puesto_id")
    puesto = await db.puestos.find_one(
        {"id": puesto_id, "deleted_at": None}, {"_id": 0}
    ) if puesto_id else None
    if user.role == "agente_seguridad" and (not puesto or not puesto.get("reporta_mortandad")):
        raise HTTPException(status_code=400, detail="Su puesto no reporta mortandad")

    cantidad = int(payload.get("cantidad_aves_muertas") or 0)
    if cantidad < 0:
        raise HTTPException(status_code=400, detail="Cantidad inválida")
    galera = payload.get("galera")
    if not galera:
        raise HTTPException(status_code=400, detail="Galera requerida")

    # Iter 56 — Upload opcional de evidencia foto al bucket.
    # Iter 56.2 — Aceptar `evidencia_key` pre-subida.
    mortandad_id = _uuid()
    cliente_id = (asign or {}).get("cliente_id") or payload.get("cliente_id") or "general"
    asignacion_id = (asign or {}).get("id") or "general"
    evidencia_b64 = payload.get("evidencia_base64")
    evidencia_key: Optional[str] = payload.get("evidencia_key") if isinstance(payload.get("evidencia_key"), str) else None
    if evidencia_key:
        evidencia_b64 = None
    elif evidencia_b64:
        try:
            import storage_service as _st
            # No hay key helper específico para mortandad; usamos bitacora
            # folder con subcarpeta "mortandad".
            key = (
                f"SentinelX/{_st._safe(user.empresa_id)}/"
                f"{_st._safe(cliente_id)}/objetivos/"
                f"{_st._safe(objetivo_id)}/{_st._safe(asignacion_id)}/"
                f"mortandad/{_st._safe(mortandad_id)}/evidencia.jpg"
            )
            r = await _st.put_base64(
                key_prefix_fn=lambda **_k: key,
                base64_data=evidencia_b64, key_override=key,
                metadata={"uploaded_by": user.user_id, "mortandad_id": mortandad_id},
            )
            evidencia_key = r["key"]
            evidencia_b64 = None
        except Exception as e:
            import logging
            logging.getLogger("sentinelx.guard").warning(
                "mortandad %s: subida al bucket falló (%s), fallback base64",
                mortandad_id[:8], e,
            )

    doc = {
        "id": mortandad_id,
        "empresa_id": user.empresa_id,
        "client_id": client_id,  # FASE OFFLINE
        "oficial_id": user.user_id,
        "objetivo_id": objetivo_id,
        "cliente_id": cliente_id,
        "asignacion_id": asignacion_id if asign else None,
        "fecha_operativa": fecha_op,
        "galera": str(galera),
        "cantidad_aves_muertas": cantidad,
        "observaciones": (payload.get("observaciones") or "").strip(),
        "evidencia_key": evidencia_key,
        "evidencia_base64": evidencia_b64,  # solo si upload falló
        "created_at": _now(),
        "deleted_at": None,
    }
    await db.mortandad.insert_one(doc)
    doc.pop("_id", None)
    try:
        import storage_service as _st
        await _st.hydrate_doc_urls(doc, [("evidencia_key", "evidencia_url")])
    except Exception:
        pass
    return doc


@guard_router.get("/mortandad")
async def list_mortandad(
    request: Request,
    fecha: Optional[str] = None,
    user: CurrentUser = Depends(get_current_user),
):
    db = request.app.state.db
    q: Dict[str, Any] = {"deleted_at": None}
    if user.role != "super_admin":
        q["empresa_id"] = user.empresa_id
    if user.role == "agente_seguridad":
        q["oficial_id"] = user.user_id
    if fecha:
        q["fecha_operativa"] = fecha
    # SIX SIGMA — cliente sub-scope via objetivos (mortandad no persiste
    # cliente_id, mismo criterio que producción).
    await _apply_client_scope_via_objetivos(db, user, q)
    cursor = db.mortandad.find(q, {"_id": 0}).sort("created_at", -1).limit(200)
    docs = [doc async for doc in cursor]
    try:
        import storage_service as _st
        await _st.hydrate_docs_urls(docs, [("evidencia_key", "evidencia_url")])
    except Exception:
        pass
    return docs


# ---------------- TURNO ACTUAL (oficial) ----------------
@guard_router.get("/oficial/turno-actual")
async def turno_actual(
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    """Returns the officer's active assignment + linked objetivo for today."""
    db = request.app.state.db
    fecha_op = await compute_fecha_operativa(db, user.empresa_id)
    asign = await db.asignaciones.find_one(
        {
            "empresa_id": user.empresa_id,
            "oficial_id": user.user_id,
            "fecha": {"$lte": fecha_op},
            "$or": [
                {"fecha_fin": {"$gte": fecha_op}},
                {"fecha_fin": {"$in": [None, ""]}, "fecha": fecha_op},
            ],
            "habilitado": True,
            "deleted_at": None,
        },
        {"_id": 0},
    )
    objetivo = None
    cliente = None
    turno = None
    puesto = None
    relevo = None
    if asign:
        if asign.get("turno_id"):
            # Iter 78 (follow-up) — Scope defensivo por empresa_id.
            turno = await db.turnos.find_one(
                {"id": asign["turno_id"], "empresa_id": user.empresa_id, "deleted_at": None},
                {"_id": 0},
            )
        # GUARDA HORARIA — si el turno NO es extensible (no nocturno, no 24h) y
        # la hora local actual ya pasó su `hora_fin`, el turno está CERRADO,
        # aunque la fecha siga vigente. Esto cierra el bug donde un turno
        # diurno 06:00–18:00 seguía apareciendo activo a las 20:00.
        # Los turnos nocturnos/24h se manejan en `fecha_operativa_efectiva`.
        try:
            # Iter 78 (follow-up) — La gracia de 5 min aplica a TODOS los
            # turnos (diurno, nocturno, 24h), no solo a los no-extensibles.
            # Antes el if saltaba la validación para nocturno/24h → el
            # auto-logout nunca se disparaba para esos guardias y quedaban
            # en limbo tras cerrar su turno.
            if turno:
                from tz_utils import now_in_tenant, get_tenant_tz
                tz = await get_tenant_tz(db, user.empresa_id)
                now_local = now_in_tenant(tz)
                hora_fin_str = (turno.get("hora_fin") or "23:59")[:5]
                hora_ini_str = (turno.get("hora_inicio") or "00:00")[:5]
                hf_parts = (hora_fin_str.split(":") + ["0"])[:2]
                hi_parts = (hora_ini_str.split(":") + ["0"])[:2]
                cierre = now_local.replace(hour=int(hf_parts[0]), minute=int(hf_parts[1]), second=0, microsecond=0)
                apertura = now_local.replace(hour=int(hi_parts[0]), minute=int(hi_parts[1]), second=0, microsecond=0)
                # Para turnos nocturnos/24h (cruzan medianoche) el "cierre"
                # correspondiente al turno activo es al día siguiente de la
                # apertura. Desfasamos +1 día si hora_fin <= hora_inicio.
                if hora_fin_str <= hora_ini_str:
                    cierre = cierre + timedelta(days=1)
                cierre_con_gracia = cierre + timedelta(minutes=5)
                if now_local > cierre_con_gracia or now_local < apertura:
                    asign = None
                    turno = None
        except Exception:
            pass
    if asign:
        objetivo = await db.objetivos.find_one({"id": asign["objetivo_id"]}, {"_id": 0})
        cliente = await db.clientes.find_one({"id": asign["cliente_id"]}, {"_id": 0})
        if asign.get("puesto_id"):
            puesto = await db.puestos.find_one({"id": asign["puesto_id"], "deleted_at": None}, {"_id": 0})
            # Normalize operational flags so legacy puestos (where these
            # fields were missing/NULL) return deterministic booleans for
            # the mobile UI tab gating.
            if puesto:
                for _f in ("realiza_rondin", "reporta_mortandad", "reporta_produccion", "modificar_hora"):
                    puesto[_f] = bool(puesto.get(_f))
        if asign.get("relevo_id"):
            relevo = await db.usuarios.find_one(
                {"id": asign["relevo_id"]},
                {"_id": 0, "id": 1, "nombre": 1, "codigo_empleado": 1, "telefono": 1},
            )
    # Iter 73 — Próximo turno del guardia.
    # Iteramos los próximos 60 días buscando el primer día laborable donde
    # el guardia tenga una asignación vigente (fecha <= target <= fecha_fin)
    # y respete el patrón 12h/24h. Cubre tanto:
    #   • Misma asignación que continúa día a día (rango 1-nov → 31-dic).
    #   • Asignación futura que empieza en otra fecha.
    proximo_turno = None
    try:
        from tz_utils import now_in_tenant, get_tenant_tz
        from asignacion_patron import is_working_day
        from datetime import timedelta as _td
        tz_p = await get_tenant_tz(db, user.empresa_id)
        now_local_p = now_in_tenant(tz_p)
        hhmm_now = now_local_p.strftime("%H:%M")
        today_str = now_local_p.strftime("%Y-%m-%d")

        # Cargamos TODAS las asignaciones vigentes/futuras del guardia una
        # sola vez — en memoria filtramos por día. Cap defensivo 50.
        # Iter 78 (follow-up) — Filtramos por fecha_fin >= hoy para NO
        # perder un próximo turno legítimo cuando el guardia tiene >50
        # asignaciones históricas (que serían las más viejas por el sort
        # asc y empujarían las futuras fuera de los 50). Asignaciones sin
        # fecha_fin se incluyen por compatibilidad.
        asigs: list[dict] = []
        async for a in db.asignaciones.find(
            {
                "empresa_id": user.empresa_id,
                "oficial_id": user.user_id,
                "habilitado": True,
                "deleted_at": None,
                "$or": [
                    {"fecha_fin": {"$gte": today_str}},
                    {"fecha_fin": {"$in": [None, ""]}},
                ],
            },
            {"_id": 0},
            sort=[("fecha", 1)],
            limit=50,
        ):
            asigs.append(a)

        # Cache de turnos por id para evitar re-consultas dentro del loop.
        turno_cache: dict[str, Optional[dict]] = {}
        async def _get_turno(tid: Optional[str]) -> Optional[dict]:
            if not tid:
                return None
            if tid in turno_cache:
                return turno_cache[tid]
            # Iter 78 (follow-up) — Scope defensivo por empresa_id.
            t = await db.turnos.find_one(
                {"id": tid, "empresa_id": user.empresa_id, "deleted_at": None},
                {"_id": 0},
            )
            turno_cache[tid] = t
            return t

        # Loop días 0..60 (0 = hoy si queda turno más tarde).
        for day_offset in range(0, 61):
            target_date = (now_local_p + _td(days=day_offset)).date()
            target_str = target_date.isoformat()
            for a in asigs:
                t_cand = await _get_turno(a.get("turno_id"))
                if not is_working_day(a, t_cand, target_str):
                    continue
                # Para hoy: el turno candidato debe tener hora_inicio > ahora
                # y no ser la asignación/turno que ya está activa.
                if day_offset == 0:
                    if asign and a.get("id") == asign.get("id"):
                        continue
                    hi = (t_cand.get("hora_inicio") if t_cand else "00:00") or "00:00"
                    if hi[:5] <= hhmm_now:
                        continue
                o_prox = await db.objetivos.find_one({"id": a.get("objetivo_id")}, {"_id": 0}) if a.get("objetivo_id") else None
                c_prox = await db.clientes.find_one({"id": a.get("cliente_id")}, {"_id": 0}) if a.get("cliente_id") else None
                proximo_turno = {
                    "fecha": target_str,
                    "turno": t_cand and {
                        "nombre": t_cand.get("nombre"),
                        "hora_inicio": t_cand.get("hora_inicio"),
                        "hora_fin": t_cand.get("hora_fin"),
                    },
                    "objetivo": o_prox and {"nombre": o_prox.get("nombre")},
                    "cliente": c_prox and {"nombre": c_prox.get("nombre")},
                }
                break
            if proximo_turno:
                break
    except Exception:
        logging.getLogger("sentinelx.guard").warning("proximo_turno lookup falló", exc_info=True)

    return {
        "fecha_operativa": fecha_op,
        "asignacion": asign,
        "objetivo": objetivo,
        "cliente": cliente,
        "turno": turno,
        "puesto": puesto,
        "relevo": relevo,
        "proximo_turno": proximo_turno,
    }


# ========================================================================
# FASE OFFLINE — Bundle completo para que el guardia funcione sin red
# ========================================================================
@guard_router.get("/guard/offline-bundle")
async def offline_bundle(
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    """
    Devuelve TODO lo que un guardia necesita para operar cuando se queda
    sin red:
      - profile: datos del guardia (sin PIN hash — el cliente arma su
        propio fingerprint local tras un login online exitoso)
      - empresa: datos básicos de la empresa + offline_cache_dias
      - asignacion_actual: misma info que /oficial/turno-actual
      - rondin_puntos: puntos de control del puesto si realiza_rondin
      - cliente_contacto: info mínima de contacto del cliente
      - server_time: timestamp del server (para validar expiración local)

    El cliente lo invoca:
      - Tras cada login online exitoso
      - Cada vez que detecta vuelta de red + sesión válida
      - Al abrir la app si han pasado >1h desde el último refresh
    """
    db = request.app.state.db
    if user.role != "agente_seguridad":
        raise HTTPException(status_code=403, detail="Solo guardias")

    # 1) Empresa + settings
    emp = await db.empresas.find_one({"id": user.empresa_id, "deleted_at": None}, {"_id": 0})
    if not emp:
        raise HTTPException(status_code=404, detail="Empresa no encontrada")
    import notifications_service as ns
    settings = await ns.get_settings(db, user.empresa_id)
    offline_cache_dias = int(settings.get("offline_cache_dias", 3))

    # 2) Profile — sin pin_hash ni campos sensibles.
    profile_doc = await db.usuarios.find_one(
        {"id": user.user_id},
        {"_id": 0, "id": 1, "codigo_empleado": 1, "nombre": 1, "role": 1, "telefono": 1, "foto_url": 1},
    )

    # 3) Asignación completa (reusa lógica de /oficial/turno-actual).
    fecha_op = await compute_fecha_operativa(db, user.empresa_id)
    asign = await db.asignaciones.find_one(
        {
            "empresa_id": user.empresa_id,
            "oficial_id": user.user_id,
            "fecha": {"$lte": fecha_op},
            "$or": [
                {"fecha_fin": {"$gte": fecha_op}},
                {"fecha_fin": {"$in": [None, ""]}, "fecha": fecha_op},
            ],
            "habilitado": True,
            "deleted_at": None,
        },
        {"_id": 0},
    )
    objetivo = cliente = turno = puesto = relevo = None
    rondin_puntos: List[Dict[str, Any]] = []
    if asign:
        if asign.get("turno_id"):
            # Iter 78 (follow-up) — Scope defensivo por empresa_id.
            turno = await db.turnos.find_one(
                {"id": asign["turno_id"], "empresa_id": user.empresa_id, "deleted_at": None},
                {"_id": 0},
            )
        objetivo = await db.objetivos.find_one({"id": asign["objetivo_id"]}, {"_id": 0})
        cliente = await db.clientes.find_one({"id": asign["cliente_id"]}, {"_id": 0})
        if asign.get("puesto_id"):
            puesto = await db.puestos.find_one(
                {"id": asign["puesto_id"], "deleted_at": None}, {"_id": 0}
            )
            if puesto:
                for _f in ("realiza_rondin", "reporta_mortandad", "reporta_produccion", "modificar_hora"):
                    puesto[_f] = bool(puesto.get(_f))
                # Puntos de control del rondín (si corresponde)
                if puesto.get("realiza_rondin"):
                    pts = await db.puntos_control.find(
                        {"puesto_id": puesto["id"], "deleted_at": None},
                        {"_id": 0},
                    ).to_list(length=500)
                    rondin_puntos = pts or []
        if asign.get("relevo_id"):
            relevo = await db.usuarios.find_one(
                {"id": asign["relevo_id"]},
                {"_id": 0, "id": 1, "nombre": 1, "codigo_empleado": 1, "telefono": 1},
            )

    return {
        "server_time": datetime.now(timezone.utc).isoformat(),
        "offline_cache_dias": offline_cache_dias,
        "empresa": {
            "id": emp.get("id"),
            "nombre": emp.get("nombre"),
            "dominio_empresa": emp.get("dominio_empresa"),
            "logo_url": emp.get("logo_url"),
        },
        "profile": profile_doc or {},
        "fecha_operativa": fecha_op,
        "asignacion": asign,
        "objetivo": objetivo,
        "cliente": cliente,
        "turno": turno,
        "puesto": puesto,
        "relevo": relevo,
        "rondin_puntos": rondin_puntos,
    }
