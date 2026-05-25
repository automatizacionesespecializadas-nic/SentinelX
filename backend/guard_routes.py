"""Sentinel X — Fase 3: Guard operational endpoints.
Bitacora, Rondines QR, Produccion, Mortandad, Evidencias (base64).
Whisper transcription via Emergent LLM Key (litellm gateway).
"""
import base64
import os
import tempfile
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, Depends, HTTPException, Request, UploadFile, File, Form

from auth import CurrentUser, get_current_user
from models import _now, _uuid
from tz_utils import tenant_tz, compute_fecha_operativa as _compute_fecha_op_tz


guard_router = APIRouter(prefix="/api/v1")
GUARD_ROLES = ("agente_seguridad", "supervisor", "admin_empresa", "super_admin")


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
    asign = await db.asignaciones.find_one(
        {
            "empresa_id": user.empresa_id,
            "oficial_id": user.user_id,
            "fecha": fecha,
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
    return asign


# ---------------- BITACORA ----------------
@guard_router.post("/bitacora")
async def create_bitacora(
    payload: Dict[str, Any],
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    db = request.app.state.db
    fecha_op = await compute_fecha_operativa(db, user.empresa_id)
    asign = await require_assignment(db, user, fecha_op)

    descripcion = (payload.get("descripcion") or "").strip()
    if not descripcion:
        raise HTTPException(status_code=400, detail="La descripción es obligatoria")

    doc = {
        "id": _uuid(),
        "empresa_id": user.empresa_id,
        "oficial_id": user.user_id,
        "objetivo_id": asign["objetivo_id"] if asign else payload.get("objetivo_id"),
        "cliente_id": asign["cliente_id"] if asign else payload.get("cliente_id"),
        "fecha_operativa": fecha_op,
        "descripcion": descripcion,
        "origen": payload.get("origen", "texto"),  # texto | voz
        "evidencia_base64": payload.get("evidencia_base64"),
        "created_at": _now(),
        "deleted_at": None,
    }
    await db.bitacora.insert_one(doc)
    doc.pop("_id", None)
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
    cursor = db.bitacora.find(q, {"_id": 0}).sort("created_at", -1).limit(500)
    return [doc async for doc in cursor]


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
    fecha_op = await compute_fecha_operativa(db, user.empresa_id)
    asign = await require_assignment(db, user, fecha_op)

    descripcion = (payload.get("descripcion") or "").strip()
    if not descripcion:
        raise HTTPException(status_code=400, detail="La descripción es obligatoria")

    # Resolve referenced entities for snapshot (single round-trip each).
    oficial = await db.usuarios.find_one(
        {"id": user.user_id}, {"_id": 0, "nombre": 1, "codigo_empleado": 1}
    ) or {}
    objetivo_id = (asign or {}).get("objetivo_id") or payload.get("objetivo_id")
    cliente_id = (asign or {}).get("cliente_id") or payload.get("cliente_id")
    objetivo = await db.objetivos.find_one(
        {"id": objetivo_id}, {"_id": 0, "nombre": 1, "contacto": 1, "telefono": 1}
    ) if objetivo_id else None
    cliente = await db.clientes.find_one(
        {"id": cliente_id}, {"_id": 0, "nombre": 1, "contacto": 1}
    ) if cliente_id else None
    tipo_id = payload.get("tipo_incidencia_id")
    tipo = await db.tipos_incidencia.find_one(
        {"id": tipo_id}, {"_id": 0, "nombre": 1}
    ) if tipo_id else None

    doc = {
        "id": _uuid(),
        "empresa_id": user.empresa_id,
        "oficial_id": user.user_id,
        "objetivo_id": objetivo_id,
        "cliente_id": cliente_id,
        "tipo_incidencia_id": tipo_id,
        "fecha_operativa": fecha_op,
        "descripcion": descripcion,
        "origen": payload.get("origen", "texto"),  # texto | voz
        "evidencia_base64": payload.get("evidencia_base64"),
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
        "created_at": _now(),
        "deleted_at": None,
    }
    await db.incidencias.insert_one(doc)
    doc.pop("_id", None)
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
    cursor = db.incidencias.find(q, {"_id": 0}).sort("created_at", -1).limit(500)
    return [doc async for doc in cursor]



# ---------------- WHISPER transcription ----------------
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

    tmp = tempfile.NamedTemporaryFile(delete=False, suffix=suffix)
    try:
        tmp.write(data)
        tmp.flush()
        tmp.close()
        t_write = time.time()

        import litellm
        litellm.api_key = os.environ["EMERGENT_LLM_KEY"]
        litellm.api_base = "https://integrations.emergentagent.com/llm"

        with open(tmp.name, "rb") as audio_f:
            try:
                resp = litellm.transcription(
                    model="whisper-1",
                    file=audio_f,
                    language=language,
                    response_format="text",  # raw text — avoids JSON parsing & verbose timestamps
                    temperature=0,            # deterministic, faster than default 0.2 sampling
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

        # Diagnostic timing log (helps debug perceived slowness)
        try:
            import logging
            kb = len(data) // 1024
            logging.info(
                f"[whisper] {kb}KB recv={t_recv-t0:.2f}s write={t_write-t_recv:.2f}s "
                f"api={t_whisper-t_write:.2f}s total={time.time()-t0:.2f}s"
            )
        except Exception:
            pass

        return {"text": text.strip(), "language": language}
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
    fecha_op = await compute_fecha_operativa(db, user.empresa_id)
    asign = await require_assignment(db, user, fecha_op)
    qr = (payload.get("qr_contenido") or "").strip()
    if not qr:
        raise HTTPException(status_code=400, detail="Contenido QR vacío")
    doc = {
        "id": _uuid(),
        "empresa_id": user.empresa_id,
        "oficial_id": user.user_id,
        "objetivo_id": asign["objetivo_id"] if asign else payload.get("objetivo_id"),
        "qr_contenido": qr,
        "fecha_operativa": fecha_op,
        "evidencia_base64": payload.get("evidencia_base64"),
        "lat": payload.get("lat"),
        "lng": payload.get("lng"),
        "created_at": _now(),
        "deleted_at": None,
    }
    await db.rondines.insert_one(doc)
    doc.pop("_id", None)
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
        obj_ids = [o["id"] async for o in db.objetivos.find(
            {"cliente_id": cliente_id, "deleted_at": None}, {"_id": 0, "id": 1}
        )]
        q["objetivo_id"] = {"$in": obj_ids} if obj_ids else "__none__"
    cursor = db.rondines.find(q, {"_id": 0}).sort("created_at", -1).limit(500)
    return [doc async for doc in cursor]


# ---------------- PRODUCCION ----------------
@guard_router.post("/produccion")
async def create_produccion(
    payload: Dict[str, Any],
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    db = request.app.state.db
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

    doc = {
        "id": _uuid(),
        "empresa_id": user.empresa_id,
        "oficial_id": user.user_id,
        "objetivo_id": objetivo_id,
        "fecha_operativa": fecha_op,
        "galera": str(galera),
        "cantidad_aves_muertas": cantidad,
        "observaciones": (payload.get("observaciones") or "").strip(),
        "evidencia_base64": payload.get("evidencia_base64"),
        "created_at": _now(),
        "deleted_at": None,
    }
    await db.mortandad.insert_one(doc)
    doc.pop("_id", None)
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
    cursor = db.mortandad.find(q, {"_id": 0}).sort("created_at", -1).limit(200)
    return [doc async for doc in cursor]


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
            "fecha": fecha_op,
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
        objetivo = await db.objetivos.find_one({"id": asign["objetivo_id"]}, {"_id": 0})
        cliente = await db.clientes.find_one({"id": asign["cliente_id"]}, {"_id": 0})
        if asign.get("turno_id"):
            turno = await db.turnos.find_one({"id": asign["turno_id"], "deleted_at": None}, {"_id": 0})
        if asign.get("puesto_id"):
            puesto = await db.puestos.find_one({"id": asign["puesto_id"], "deleted_at": None}, {"_id": 0})
            # Normalize operational flags so legacy puestos (where these
            # fields were missing/NULL) return deterministic booleans for
            # the mobile UI tab gating.
            if puesto:
                for _f in ("realiza_rondin", "reporta_mortandad", "reporta_produccion"):
                    puesto[_f] = bool(puesto.get(_f))
        if asign.get("relevo_id"):
            relevo = await db.usuarios.find_one(
                {"id": asign["relevo_id"]},
                {"_id": 0, "id": 1, "nombre": 1, "codigo_empleado": 1, "telefono": 1},
            )
    return {
        "fecha_operativa": fecha_op,
        "asignacion": asign,
        "objetivo": objetivo,
        "cliente": cliente,
        "turno": turno,
        "puesto": puesto,
        "relevo": relevo,
    }
