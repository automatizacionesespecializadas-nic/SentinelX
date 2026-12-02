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
    # FASE 4+ — Guardia en vehículo supera umbral configurable (km/h).
    "gps_exceso_velocidad": ["monitoreo", "operaciones"],
    # Iter 60 — Guardia sin desplazamiento durante X horas (posible
    # incidente de salud, dormido, teléfono abandonado, etc.)
    "inactividad_prolongada": ["monitoreo", "operaciones", "dueno"],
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
    # Iter 60 — Inactividad prolongada
    "inactividad_minutos": 120,         # ventana de análisis (default 2h)
    "inactividad_radio_metros": 50,     # radio máximo considerado "sin movimiento"
    # Iter 60 — Roles autorizados a usar "Compartir ubicación" (además del guardia).
    # Admin del tenant edita esta lista desde Settings de Notificaciones.
    # Los roles listados reciben el toggle en su dashboard y entran al barrido
    # de los crons de gps_sin_ping + inactividad_prolongada.
    "gps_roles_permitidos": ["agente_seguridad"],
    # Fase Offline — TTL del cache de credenciales offline del guardia
    "offline_cache_dias": 3,
    # FASE 4+ — Alerta de exceso de velocidad (opt-in por empresa).
    # Cuando el guardia manda un ping con velocidad > `velocidad_max_kmh`,
    # el server emite notificación a sus supervisores con cooldown de 5 min
    # (ver realtime_routes.py). Default deshabilitado para no generar
    # alertas sorpresa en empresas que no usan vehículos.
    "velocidad_max_habilitado": False,
    "velocidad_max_kmh": 80,
    # Iter 75 — Margen de tolerancia (compensa latencia del chip GPS que
    # suele reportar 2-3 km/h menos que el real). Default 2: una alarma
    # configurada a 60 km/h dispara a los 58 reportados por el GNSS.
    "velocidad_max_margen_kmh": 2,
    # Iter 75 — Duración mínima del exceso para disparar. Previene falsos
    # por spikes puntuales del GNSS. El código busca que el exceso se vea
    # en al menos 2 pings separados por >= N segundos.
    "velocidad_max_duracion_s": 5,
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
        "gps_sin_ping_minutos", "inactividad_minutos", "inactividad_radio_metros",
        "gps_roles_permitidos", "offline_cache_dias",
        "velocidad_max_habilitado", "velocidad_max_kmh",
        "velocidad_max_margen_kmh", "velocidad_max_duracion_s",
        "targets",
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
    initial_count = len(recipients)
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

    # ──────────────────────────────────────────────────────────────────
    # Iter 67 — Fallback automático por `role` cuando NADIE del tenant
    # tiene `cargos_notif` poblado para el target.
    #
    # Problema UX: muchos admins nunca abren el formulario de Usuarios y
    # no marcan los checkboxes de "Funciones de notificación". Resultado:
    # cargos_notif=[] para todos y ninguna notificación llega a nadie,
    # ni siquiera a los supervisores con rol="monitoreo". La config del
    # toggle (velocidad/pánico/vencimientos) aparece como funcionando
    # pero en el fondo se descarta todo.
    #
    # Fallback: si el match por cargos_notif no agregó NINGÚN destinatario
    # nuevo, intentamos un match por `role` usando este mapeo:
    #   monitoreo    → role in {monitoreo, supervisor}
    #   operaciones  → role in {operaciones}
    #   gerencia     → role in {gerente}
    #   rrhh         → role in {rrhh}
    #   supervisor   → role in {supervisor}
    # Mantiene retrocompatibilidad: si el admin SÍ configuró cargos_notif,
    # ese match tiene prioridad y el fallback no corre.
    # ──────────────────────────────────────────────────────────────────
    if cargos and len(recipients) == initial_count:
        role_map = {
            "monitoreo":   ["monitoreo", "supervisor"],
            "operaciones": ["operaciones"],
            "gerencia":    ["gerente"],
            "rrhh":        ["rrhh"],
            "supervisor":  ["supervisor"],
            # "dueno" se agrega abajo vía rama admin_empresa/super_admin.
        }
        roles_expand: set[str] = set()
        for c in cargos:
            for r in role_map.get(c, []):
                roles_expand.add(r)
        if roles_expand:
            cursor = db.usuarios.find(
                {
                    "empresa_id": empresa_id,
                    "deleted_at": None,
                    "is_active": True,
                    "role": {"$in": list(roles_expand)},
                },
                {"id": 1, "_id": 0},
            )
            async for doc in cursor:
                uid = doc.get("id")
                if uid:
                    recipients.add(uid)
            if len(recipients) > initial_count:
                logging.getLogger("notifications").info(
                    "resolve_recipients fallback-by-role: tipo=%s empresa=%s cargos=%s roles=%s → %d dest.",
                    tipo, empresa_id, cargos, sorted(roles_expand), len(recipients) - initial_count,
                )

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
    """Detecta usuarios habilitados a compartir ubicación (guardias con
    asignación + otros roles permitidos por tenant) sin ping GPS reciente.
    Genera notif tipo 'gps_sin_ping'."""
    cnt = 0
    async for emp in db.empresas.find({"deleted_at": None}, {"id": 1, "_id": 0}):
        eid = emp["id"]
        settings = await get_settings(db, eid)
        if not settings.get("enabled", True):
            continue
        umbral_min = int(settings.get("gps_sin_ping_minutos", 15))
        cutoff = _now() - timedelta(minutes=umbral_min)

        # Iter 60 — Recolectamos uids elegibles por 2 vías:
        #   A) Asignaciones activas (guardias con turno)
        #   B) Usuarios en roles permitidos del tenant (supervisores, etc.)
        #      que NO necesitan turno. Vemos su último ping y alertamos si
        #      hace mucho que no envían. Se evita falso positivo con la
        #      heurística: si NUNCA hubo ping, no alertamos (no activaron).
        uids_elegibles: set = set()
        async for a in db.asignaciones.find(
            {"empresa_id": eid, "deleted_at": None, "estado": {"$in": ["activa", "en_curso"]}},
            {"usuario_id": 1, "_id": 0}
        ):
            if a.get("usuario_id"):
                uids_elegibles.add(a["usuario_id"])

        roles_extra = [r for r in settings.get("gps_roles_permitidos", ["agente_seguridad"]) if r != "agente_seguridad"]
        if roles_extra:
            async for u in db.usuarios.find(
                {"empresa_id": eid, "deleted_at": None, "role": {"$in": roles_extra}},
                {"id": 1, "_id": 0}
            ):
                uids_elegibles.add(u["id"])

        for uid in uids_elegibles:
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
                user = await db.usuarios.find_one({"id": uid}, {"nombre": 1, "_id": 0})
                nombre = (user or {}).get("nombre", uid[:8])
                mins = int((_now() - last_ts).total_seconds() / 60)
                await create_notification(
                    db, eid, "gps_sin_ping",
                    title=f"Usuario sin ping GPS: {nombre}",
                    message=f"{nombre} no reporta ubicación hace {mins} min (umbral {umbral_min} min).",
                    severity="warning",
                    metadata={"user_id": uid, "minutos": mins},
                    action_url=f"/monitoreo",
                    dedup_key=f"gps_sin_ping:{uid}:{int(cutoff.timestamp() // 1800)}",
                )
                cnt += 1
    return cnt


# ==========================================================================
# CRON: Detectar inactividad prolongada (guardia sin desplazamiento)
# Iter 60 — Si el guardia tiene asignación activa + pings llegando pero
# NO se ha movido más de `inactividad_radio_metros` en los últimos
# `inactividad_minutos`, alertamos al supervisor. Posibles causas:
# teléfono abandonado, guardia dormido, incidente de salud, etc.
# ==========================================================================

def _haversine_m(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    """Distancia en metros entre 2 pares lat/lng."""
    import math
    R = 6371000.0
    phi1 = math.radians(lat1); phi2 = math.radians(lat2)
    dphi = math.radians(lat2 - lat1)
    dlam = math.radians(lon2 - lon1)
    a = math.sin(dphi/2)**2 + math.cos(phi1)*math.cos(phi2)*math.sin(dlam/2)**2
    return 2 * R * math.asin(math.sqrt(a))


async def evaluar_inactividad_prolongada(db) -> int:
    """Detecta guardias con asignación activa cuyos pings de las últimas
    `inactividad_minutos` caen dentro de un radio de `inactividad_radio_metros`.
    Genera notif tipo 'inactividad_prolongada'. Dedup por ventana de 4h
    para evitar alertar cada 15min por el mismo guardia dormido."""
    cnt = 0
    async for emp in db.empresas.find({"deleted_at": None}, {"id": 1, "_id": 0}):
        eid = emp["id"]
        settings = await get_settings(db, eid)
        if not settings.get("enabled", True):
            continue
        ventana_min = int(settings.get("inactividad_minutos", 120))
        radio_m = float(settings.get("inactividad_radio_metros", 50))
        cutoff = _now() - timedelta(minutes=ventana_min)

        # Iter 60 — Misma lógica dual de uids_elegibles que gps_sin_ping:
        # asignaciones activas + usuarios en roles permitidos sin turno.
        uids_elegibles: set = set()
        async for a in db.asignaciones.find(
            {"empresa_id": eid, "deleted_at": None, "estado": {"$in": ["activa", "en_curso"]}},
            {"usuario_id": 1, "_id": 0}
        ):
            if a.get("usuario_id"):
                uids_elegibles.add(a["usuario_id"])

        roles_extra = [r for r in settings.get("gps_roles_permitidos", ["agente_seguridad"]) if r != "agente_seguridad"]
        if roles_extra:
            async for u in db.usuarios.find(
                {"empresa_id": eid, "deleted_at": None, "role": {"$in": roles_extra}},
                {"id": 1, "_id": 0}
            ):
                uids_elegibles.add(u["id"])

        for uid in uids_elegibles:
            # Traer pings del guardia dentro de la ventana, ordenados por tiempo.
            # Limitamos a 300 (equivale a ~2.5h a 30s por ping) — suficiente
            # para calcular bounding box sin matar la DB.
            pings_cursor = db.gps_pings.find(
                {"usuario_id": uid, "created_at": {"$gte": cutoff}},
                {"lat": 1, "lng": 1, "created_at": 1, "_id": 0}
            ).sort("created_at", 1).limit(300)

            lats, lngs = [], []
            async for p in pings_cursor:
                lat, lng = p.get("lat"), p.get("lng")
                if lat is None or lng is None:
                    continue
                # Filtrar pings "offline" (lat=lng=0) que mete el stop del cliente.
                if lat == 0 and lng == 0:
                    continue
                lats.append(float(lat)); lngs.append(float(lng))

            # Necesitamos al menos 10 pings para considerar "inactividad"
            # (filtra guardias que apenas acaban de llegar a un puesto estático).
            if len(lats) < 10:
                continue

            # Max desplazamiento = distancia entre bounding box corners.
            # Es una aproximación conservadora (sobreestima vs promedio real),
            # lo cual nos hace MENOS propensos a falsos positivos.
            min_lat, max_lat = min(lats), max(lats)
            min_lng, max_lng = min(lngs), max(lngs)
            diag_m = _haversine_m(min_lat, min_lng, max_lat, max_lng)

            if diag_m <= radio_m:
                user = await db.usuarios.find_one({"id": uid}, {"nombre": 1, "_id": 0})
                nombre = (user or {}).get("nombre", uid[:8])
                horas = ventana_min / 60.0
                hrs_label = f"{horas:.1f}h" if horas != int(horas) else f"{int(horas)}h"
                await create_notification(
                    db, eid, "inactividad_prolongada",
                    title=f"⚠️ Posible inactividad: {nombre}",
                    message=(
                        f"{nombre} lleva {hrs_label} sin moverse más de {int(radio_m)} m "
                        f"(desplazamiento medido: {int(diag_m)} m). "
                        "Revisá por posible incidente o teléfono abandonado."
                    ),
                    severity="warning",
                    metadata={
                        "user_id": uid,
                        "ventana_minutos": ventana_min,
                        "radio_metros": int(radio_m),
                        "desplazamiento_metros": int(diag_m),
                        "pings_analizados": len(lats),
                    },
                    action_url=f"/monitoreo",
                    # Dedup por ventana de 4h — una misma inactividad genera
                    # UNA alerta cada 4 horas, no cada tick del cron.
                    dedup_key=f"inactividad:{uid}:{int(_now().timestamp() // (4*3600))}",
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
