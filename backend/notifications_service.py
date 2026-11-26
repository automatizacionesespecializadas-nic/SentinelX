"""
notifications_service.py — Iter 58
Core del sistema de notificaciones SentinelX.

Colecciones Mongo:
  - notifications          : feed per-user (visible en campana)
  - notification_settings  : config per-tenant (un doc por empresa_id)
  - push_tokens            : device tokens para push (one-per-user+device)

Cargos (notification targeting):
  - "operaciones"        : encargado de operaciones
  - "monitoreo"          : centro de monitoreo / CCTV
  - "rrhh"               : recursos humanos
  - "gerencia"           : gerente general
  - "dueno"              : dueño / propietario del tenant

Tipos de notificación (tipos "evento"):
  - venc_arma, venc_capacitacion, venc_acreditacion, venc_daem, venc_portacion
  - turno_inicio, turno_fin, turno_entrega
  - panico, rondin_vencido, incidencia_critica, gps_sin_ping
"""
from __future__ import annotations

from datetime import datetime, timedelta, timezone
from typing import Any, Dict, List, Optional
import uuid
import logging

logger = logging.getLogger("notifications")

# --- Catálogo de cargos (etiquetas, no roles de sistema) ---
CARGOS_VALIDOS = {"operaciones", "monitoreo", "rrhh", "gerencia", "dueno"}

# --- Tipos y destinatarios por defecto (configurables en settings) ---
DEFAULT_TARGETS = {
    # Vencimientos
    "venc_arma":          ["operaciones", "dueno"],
    "venc_portacion":     ["operaciones", "dueno"],
    "venc_daem":          ["operaciones", "dueno"],
    "venc_capacitacion":  ["rrhh", "gerencia", "dueno"],
    "venc_acreditacion":  ["rrhh", "operaciones", "dueno"],
    # Turnos
    "turno_inicio":       ["monitoreo", "operaciones"],
    "turno_fin":          ["monitoreo", "operaciones"],
    "turno_entrega":      ["monitoreo", "operaciones"],
    # Operacionales / emergencias
    "panico":             ["monitoreo", "operaciones", "dueno"],
    "rondin_vencido":     ["monitoreo", "operaciones"],
    "incidencia_critica": ["operaciones", "dueno"],
    "gps_sin_ping":       ["monitoreo", "operaciones"],
}

# --- Config default per-tenant ---
DEFAULT_SETTINGS = {
    "enabled": True,
    "channels": {"in_app": True, "push": True, "email": False},
    # Días de anticipación del primer aviso de vencimiento
    "vencimiento_anticipacion_dias": 30,
    # Cadencia en los primeros X-10 días (cada N días)
    "vencimiento_cadencia_dias": 5,
    # Umbral final de alerta diaria (últimos N días)
    "vencimiento_final_dias": 10,
    # Min ping GPS (para alertar guardia inactivo)
    "gps_sin_ping_minutos": 15,
    # Targets por tipo (cargos que reciben)
    "targets": DEFAULT_TARGETS,
}


def _now() -> datetime:
    return datetime.now(timezone.utc)


# ==========================================================================
# SETTINGS
# ==========================================================================

async def get_settings(db, empresa_id: str) -> Dict[str, Any]:
    """Devuelve la config de notificaciones del tenant, creando el default
    si no existe (lazy init)."""
    doc = await db.notification_settings.find_one(
        {"empresa_id": empresa_id}, {"_id": 0}
    )
    if doc:
        # Mergear defaults para campos nuevos sin perder overrides del user
        merged = {**DEFAULT_SETTINGS, **doc}
        # Merge profundo para targets (completar tipos nuevos)
        targets = {**DEFAULT_TARGETS, **(doc.get("targets") or {})}
        merged["targets"] = targets
        return merged
    # Primera consulta — crear default
    default = {"empresa_id": empresa_id, **DEFAULT_SETTINGS, "created_at": _now()}
    await db.notification_settings.insert_one(default.copy())
    default.pop("_id", None)
    return default


async def update_settings(db, empresa_id: str, patch: Dict[str, Any]) -> Dict[str, Any]:
    """Actualiza el doc de settings. Solo campos permitidos."""
    allowed = {
        "enabled", "channels", "vencimiento_anticipacion_dias",
        "vencimiento_cadencia_dias", "vencimiento_final_dias",
        "gps_sin_ping_minutos", "targets",
    }
    clean = {k: v for k, v in patch.items() if k in allowed}
    clean["updated_at"] = _now()
    await db.notification_settings.update_one(
        {"empresa_id": empresa_id},
        {"$set": clean, "$setOnInsert": {"empresa_id": empresa_id, "created_at": _now()}},
        upsert=True,
    )
    return await get_settings(db, empresa_id)


# ==========================================================================
# CORE: crear notificación + distribuirla
# ==========================================================================

async def resolve_recipients(
    db, empresa_id: str, tipo: str, extra_user_ids: Optional[List[str]] = None
) -> List[str]:
    """Resuelve user_ids que deben recibir una notificación de `tipo` en
    el tenant, basándose en los cargos configurados en settings.targets
    y los usuarios activos con esos cargos.
    `extra_user_ids` se agregan al final (ej: admin del tenant siempre)."""
    settings = await get_settings(db, empresa_id)
    cargos = (settings.get("targets") or {}).get(tipo, [])

    recipients: set[str] = set(extra_user_ids or [])

    # Cargos → usuarios con ese cargo en el tenant
    if cargos:
        cursor = db.usuarios.find(
            {
                "empresa_id": empresa_id,
                "deleted_at": None,
                "is_active": True,
                "cargos_notif": {"$in": cargos},
            },
            {"id": 1, "_id": 0},
        )
        async for doc in cursor:
            uid = doc.get("id")
            if uid:
                recipients.add(uid)

    # Admin del tenant siempre recibe eventos que incluyen "dueno" o "admin"
    # (para no depender de que cada admin tenga el cargo "dueno" seteado).
    if "dueno" in cargos or tipo in ("panico", "incidencia_critica"):
        cursor = db.usuarios.find(
            {
                "empresa_id": empresa_id,
                "deleted_at": None,
                "is_active": True,
                "role": {"$in": ["admin_empresa", "super_admin"]},
            },
            {"id": 1, "_id": 0},
        )
        async for doc in cursor:
            uid = doc.get("id")
            if uid:
                recipients.add(uid)

    return list(recipients)


async def create_notification(
    db,
    empresa_id: str,
    tipo: str,
    title: str,
    message: str,
    *,
    recipients: Optional[List[str]] = None,
    extra_user_ids: Optional[List[str]] = None,
    metadata: Optional[Dict[str, Any]] = None,
    severity: str = "info",   # info | warning | critical
    action_url: Optional[str] = None,
    dedup_key: Optional[str] = None,
    send_push: bool = True,
) -> Dict[str, Any]:
    """Crea notificaciones para los destinatarios resueltos (o explícitos).
    Retorna el "evento" base. Idempotencia opcional via dedup_key."""
    # Verificar si tenant tiene notificaciones habilitadas
    settings = await get_settings(db, empresa_id)
    if not settings.get("enabled", True):
        return {"skipped": True, "reason": "notifications disabled for tenant"}

    # Dedup: si existe un evento con mismo dedup_key en ventana de 24h, salir
    if dedup_key:
        existing = await db.notifications.find_one({
            "empresa_id": empresa_id,
            "dedup_key": dedup_key,
            "created_at": {"$gte": _now() - timedelta(hours=24)},
        }, {"_id": 0, "id": 1})
        if existing:
            return {"skipped": True, "reason": "dedup", "existing_id": existing.get("id")}

    # Resolver destinatarios
    if recipients is None:
        recipients = await resolve_recipients(db, empresa_id, tipo, extra_user_ids)

    if not recipients:
        logger.info(f"[notif] skipped {tipo} empresa={empresa_id}: no recipients")
        return {"skipped": True, "reason": "no recipients"}

    event_id = str(uuid.uuid4())
    now = _now()
    channels = settings.get("channels") or {}

    # Insertar un doc por user (feed in-app)
    docs = []
    for uid in recipients:
        docs.append({
            "id": str(uuid.uuid4()),
            "event_id": event_id,
            "empresa_id": empresa_id,
            "user_id": uid,
            "tipo": tipo,
            "title": title,
            "message": message,
            "severity": severity,
            "metadata": metadata or {},
            "action_url": action_url,
            "dedup_key": dedup_key,
            "read_at": None,
            "created_at": now,
        })
    if docs:
        await db.notifications.insert_many(docs)

    # Enviar push (opcional, best-effort, no bloquea)
    if send_push and channels.get("push", True):
        try:
            from push_service import send_push as _send_push
            await _send_push(
                recipients=recipients,
                data={
                    "title": title,
                    "message": message,
                    "action_url": action_url or "/notifications",
                },
                idempotency_key=f"{event_id}",
            )
        except Exception as e:
            logger.warning(f"[notif] push failed (non-blocking): {e}")

    # TODO: Email channel (hook listo para integración Resend)
    if channels.get("email", False):
        logger.info(f"[notif] email channel enabled but not yet integrated — event_id={event_id}")

    return {
        "event_id": event_id,
        "tipo": tipo,
        "recipients_count": len(recipients),
        "created_at": now.isoformat(),
    }


# ==========================================================================
# FEED per-user
# ==========================================================================

async def list_feed(
    db, empresa_id: str, user_id: str,
    *, limit: int = 50, before: Optional[str] = None, only_unread: bool = False,
) -> List[Dict[str, Any]]:
    q: Dict[str, Any] = {"empresa_id": empresa_id, "user_id": user_id}
    if only_unread:
        q["read_at"] = None
    if before:
        try:
            q["created_at"] = {"$lt": datetime.fromisoformat(before)}
        except Exception:
            pass
    cursor = db.notifications.find(q, {"_id": 0}).sort("created_at", -1).limit(limit)
    out = []
    async for d in cursor:
        if isinstance(d.get("created_at"), datetime):
            d["created_at"] = d["created_at"].isoformat()
        if isinstance(d.get("read_at"), datetime):
            d["read_at"] = d["read_at"].isoformat()
        out.append(d)
    return out


async def unread_count(db, empresa_id: str, user_id: str) -> int:
    return await db.notifications.count_documents({
        "empresa_id": empresa_id, "user_id": user_id, "read_at": None,
    })


async def mark_read(db, empresa_id: str, user_id: str, notif_id: str) -> bool:
    res = await db.notifications.update_one(
        {"id": notif_id, "empresa_id": empresa_id, "user_id": user_id, "read_at": None},
        {"$set": {"read_at": _now()}},
    )
    return res.modified_count > 0


async def mark_all_read(db, empresa_id: str, user_id: str) -> int:
    res = await db.notifications.update_many(
        {"empresa_id": empresa_id, "user_id": user_id, "read_at": None},
        {"$set": {"read_at": _now()}},
    )
    return res.modified_count


# ==========================================================================
# CRON: evaluador de vencimientos
# ==========================================================================

def _parse_date(s: Optional[str]) -> Optional[datetime]:
    if not s:
        return None
    try:
        return datetime.fromisoformat(s[:10])
    except Exception:
        return None


def _should_notify_vencimiento(fecha_vto: datetime, settings: Dict[str, Any]) -> tuple[bool, int]:
    """Decide si hoy corresponde notificar un vencimiento.
    Returns (should_notify, dias_restantes)."""
    today = datetime.now(timezone.utc).replace(hour=0, minute=0, second=0, microsecond=0)
    fecha_vto = fecha_vto.replace(tzinfo=timezone.utc) if fecha_vto.tzinfo is None else fecha_vto
    fecha_vto = fecha_vto.replace(hour=0, minute=0, second=0, microsecond=0)
    dias = (fecha_vto - today).days

    anticipacion = int(settings.get("vencimiento_anticipacion_dias", 30))
    cadencia = int(settings.get("vencimiento_cadencia_dias", 5))
    final = int(settings.get("vencimiento_final_dias", 10))

    # Fuera de ventana
    if dias < 0 or dias > anticipacion:
        return False, dias
    # Últimos N días → diario
    if dias <= final:
        return True, dias
    # Entre anticipacion y final → cada `cadencia` días
    # Notificamos en días: anticipacion, anticipacion-cadencia, ..., final+1
    # Simple: notify si (anticipacion - dias) % cadencia == 0
    return ((anticipacion - dias) % cadencia == 0), dias


async def evaluar_vencimientos(db, empresa_id: Optional[str] = None) -> Dict[str, int]:
    """Barre usuarios y detecta vencimientos próximos de DAEM, acreditación,
    armas (via asignaciones) y portaciones. Capacitaciones si existe.

    Genera notificaciones con dedup_key para no duplicar en el mismo día.
    Retorna conteos por tipo."""
    counts = {
        "venc_arma": 0, "venc_portacion": 0, "venc_daem": 0,
        "venc_acreditacion": 0, "venc_capacitacion": 0,
    }
    empresas_q: Dict[str, Any] = {"deleted_at": None}
    if empresa_id:
        empresas_q["id"] = empresa_id

    async for emp in db.empresas.find(empresas_q, {"id": 1, "_id": 0}):
        eid = emp["id"]
        settings = await get_settings(db, eid)
        if not settings.get("enabled", True):
            continue

        # ---- DAEM + ACREDITACIÓN (en usuarios) ----
        async for u in db.usuarios.find(
            {"empresa_id": eid, "deleted_at": None, "is_active": True},
            {"id": 1, "nombre": 1, "daem": 1, "daem_fecha_vencimiento": 1,
             "acreditacion": 1, "acreditacion_fecha_vencimiento": 1, "_id": 0}
        ):
            # DAEM
            if u.get("daem") and u.get("daem_fecha_vencimiento"):
                fv = _parse_date(u["daem_fecha_vencimiento"])
                if fv:
                    should, dias = _should_notify_vencimiento(fv, settings)
                    if should:
                        await create_notification(
                            db, eid, "venc_daem",
                            title=f"DAEM por vencer: {u['nombre']}",
                            message=f"El DAEM de {u['nombre']} vence en {dias} día(s) ({u['daem_fecha_vencimiento']}).",
                            severity="warning" if dias > 5 else "critical",
                            metadata={"user_id": u["id"], "dias": dias, "fecha_vto": u["daem_fecha_vencimiento"]},
                            action_url=f"/users/{u['id']}",
                            dedup_key=f"venc_daem:{u['id']}:{u['daem_fecha_vencimiento']}:{dias}",
                        )
                        counts["venc_daem"] += 1
            # ACREDITACIÓN
            if u.get("acreditacion") and u.get("acreditacion_fecha_vencimiento"):
                fv = _parse_date(u["acreditacion_fecha_vencimiento"])
                if fv:
                    should, dias = _should_notify_vencimiento(fv, settings)
                    if should:
                        await create_notification(
                            db, eid, "venc_acreditacion",
                            title=f"Acreditación por vencer: {u['nombre']}",
                            message=f"La acreditación de {u['nombre']} vence en {dias} día(s).",
                            severity="warning" if dias > 5 else "critical",
                            metadata={"user_id": u["id"], "dias": dias, "fecha_vto": u["acreditacion_fecha_vencimiento"]},
                            action_url=f"/users/{u['id']}",
                            dedup_key=f"venc_acreditacion:{u['id']}:{u['acreditacion_fecha_vencimiento']}:{dias}",
                        )
                        counts["venc_acreditacion"] += 1

        # ---- ARMAS (campo fecha_vencimiento_portacion y/o fecha_vencimiento_licencia) ----
        async for a in db.armas.find(
            {"empresa_id": eid, "deleted_at": None},
            {"id": 1, "codigo": 1, "modelo": 1, "fecha_vencimiento_licencia": 1,
             "fecha_vencimiento_portacion": 1, "_id": 0}
        ):
            codigo_display = a.get("codigo") or a.get("modelo") or "Arma"
            # Licencia del arma → tipo venc_arma
            if a.get("fecha_vencimiento_licencia"):
                fv = _parse_date(a["fecha_vencimiento_licencia"])
                if fv:
                    should, dias = _should_notify_vencimiento(fv, settings)
                    if should:
                        await create_notification(
                            db, eid, "venc_arma",
                            title=f"Licencia de arma por vencer: {codigo_display}",
                            message=f"La licencia del arma {codigo_display} vence en {dias} día(s).",
                            severity="warning" if dias > 5 else "critical",
                            metadata={"arma_id": a["id"], "dias": dias},
                            action_url=f"/armas/{a['id']}",
                            dedup_key=f"venc_arma:{a['id']}:{a['fecha_vencimiento_licencia']}:{dias}",
                        )
                        counts["venc_arma"] += 1
            # Portación → tipo venc_portacion
            if a.get("fecha_vencimiento_portacion"):
                fv = _parse_date(a["fecha_vencimiento_portacion"])
                if fv:
                    should, dias = _should_notify_vencimiento(fv, settings)
                    if should:
                        await create_notification(
                            db, eid, "venc_portacion",
                            title=f"Portación por vencer: {codigo_display}",
                            message=f"La portación del arma {codigo_display} vence en {dias} día(s).",
                            severity="warning" if dias > 5 else "critical",
                            metadata={"arma_id": a["id"], "dias": dias},
                            action_url=f"/armas/{a['id']}",
                            dedup_key=f"venc_portacion:{a['id']}:{a['fecha_vencimiento_portacion']}:{dias}",
                        )
                        counts["venc_portacion"] += 1

        # ---- CAPACITACIONES (si la colección existe) ----
        try:
            async for c in db.capacitaciones.find(
                {"empresa_id": eid, "deleted_at": None},
                {"id": 1, "nombre": 1, "usuario_id": 1, "fecha_vencimiento": 1, "_id": 0}
            ):
                if not c.get("fecha_vencimiento"):
                    continue
                fv = _parse_date(c["fecha_vencimiento"])
                if not fv:
                    continue
                should, dias = _should_notify_vencimiento(fv, settings)
                if should:
                    await create_notification(
                        db, eid, "venc_capacitacion",
                        title=f"Capacitación por vencer: {c.get('nombre','(sin nombre)')}",
                        message=f"La capacitación vence en {dias} día(s).",
                        severity="warning" if dias > 5 else "critical",
                        metadata={"capacitacion_id": c["id"], "dias": dias},
                        action_url="/capacitaciones",
                        dedup_key=f"venc_capacitacion:{c['id']}:{c['fecha_vencimiento']}:{dias}",
                    )
                    counts["venc_capacitacion"] += 1
        except Exception:
            # Si no existe la colección capacitaciones, ignorar silenciosamente.
            pass

    return counts


# ==========================================================================
# CRON: Detectar guardias sin ping GPS
# ==========================================================================

async def evaluar_gps_sin_ping(db) -> int:
    """Detecta guardias con turno activo pero sin ping GPS reciente.
    Genera notif tipo 'gps_sin_ping'."""
    cnt = 0
    async for emp in db.empresas.find({"deleted_at": None}, {"id": 1, "_id": 0}):
        eid = emp["id"]
        settings = await get_settings(db, eid)
        if not settings.get("enabled", True):
            continue
        umbral_min = int(settings.get("gps_sin_ping_minutos", 15))
        cutoff = _now() - timedelta(minutes=umbral_min)

        # Asignaciones efectivas activas hoy (modelo simplificado: usamos gps_pings
        # para saber último ping por usuario).
        async for a in db.asignaciones.find(
            {"empresa_id": eid, "deleted_at": None, "estado": {"$in": ["activa", "en_curso"]}},
            {"usuario_id": 1, "_id": 0}
        ):
            uid = a.get("usuario_id")
            if not uid:
                continue
            last = await db.gps_pings.find_one(
                {"usuario_id": uid}, {"created_at": 1, "_id": 0}, sort=[("created_at", -1)]
            )
            if not last:
                continue
            last_ts = last.get("created_at")
            if isinstance(last_ts, str):
                try:
                    last_ts = datetime.fromisoformat(last_ts.replace("Z", "+00:00"))
                except Exception:
                    continue
            if not last_ts:
                continue
            if last_ts.tzinfo is None:
                last_ts = last_ts.replace(tzinfo=timezone.utc)
            if last_ts < cutoff:
                # Snapshot de nombre
                user = await db.usuarios.find_one({"id": uid}, {"nombre": 1, "_id": 0})
                nombre = (user or {}).get("nombre", uid[:8])
                mins = int((_now() - last_ts).total_seconds() / 60)
                await create_notification(
                    db, eid, "gps_sin_ping",
                    title=f"Guardia sin ping GPS: {nombre}",
                    message=f"{nombre} no reporta ubicación hace {mins} min (umbral {umbral_min} min).",
                    severity="warning",
                    metadata={"user_id": uid, "minutos": mins},
                    action_url=f"/monitoreo",
                    # dedup por ventana de 30 min para evitar spam
                    dedup_key=f"gps_sin_ping:{uid}:{int(cutoff.timestamp() // 1800)}",
                )
                cnt += 1
    return cnt


# ==========================================================================
# CRON: Detectar rondines vencidos
# ==========================================================================

async def evaluar_rondines_vencidos(db) -> int:
    """Detecta sesiones de rondín con horario esperado terminado y no completadas."""
    cnt = 0
    now = _now()
    # Modelo simplificado: rondines con `estado=en_curso` y `hora_fin_esperada` pasada.
    try:
        cursor = db.rondines.find(
            {"deleted_at": None, "estado": {"$in": ["en_curso", "pendiente"]},
             "hora_fin_esperada": {"$lt": now.isoformat()}},
            {"id": 1, "empresa_id": 1, "usuario_id": 1, "puesto_id": 1,
             "hora_fin_esperada": 1, "_id": 0}
        )
    except Exception:
        return 0
    async for r in cursor:
        eid = r.get("empresa_id")
        if not eid:
            continue
        settings = await get_settings(db, eid)
        if not settings.get("enabled", True):
            continue
        user = await db.usuarios.find_one({"id": r.get("usuario_id")}, {"nombre": 1, "_id": 0})
        nombre = (user or {}).get("nombre", "Guardia")
        await create_notification(
            db, eid, "rondin_vencido",
            title=f"Rondín vencido: {nombre}",
            message=f"{nombre} no completó el rondín esperado para las {r.get('hora_fin_esperada','')[:16]}.",
            severity="warning",
            metadata={"rondin_id": r["id"], "user_id": r.get("usuario_id")},
            action_url="/rondines",
            dedup_key=f"rondin_vencido:{r['id']}",
        )
        cnt += 1
    return cnt


# ==========================================================================
# INDICES
# ==========================================================================

async def ensure_indexes(db) -> None:
    await db.notifications.create_index([("empresa_id", 1), ("user_id", 1), ("created_at", -1)])
    await db.notifications.create_index([("empresa_id", 1), ("user_id", 1), ("read_at", 1)])
    await db.notifications.create_index([("empresa_id", 1), ("dedup_key", 1), ("created_at", -1)])
    await db.notifications.create_index([("created_at", -1)])
    await db.notification_settings.create_index("empresa_id", unique=True)
    await db.push_tokens.create_index([("user_id", 1), ("device_token", 1)], unique=True)
    await db.push_tokens.create_index("user_id")
