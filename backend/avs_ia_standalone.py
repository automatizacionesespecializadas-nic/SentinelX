"""
AVS IA Standalone — servicio dedicado al protocolo JT/T 808-2013.

Pensado para correr como SERVICIO SEPARADO en Railway (segundo contenedor,
mismo repo). SOLO expone el puerto TCP 6015 para que las cámaras JT808
(DMS/ADAS/FR) se conecten y envíen telemetría + alertas. NO expone HTTP
ni endpoints REST → Railway no hace healthcheck HTTP que podría matar
el proceso.

Comparte MongoDB con el backend principal — usa EXACTAMENTE el mismo
``mongo_config.py`` (resolución de MONGO_URL con override
MONGO_PUBLIC_URL y DB_NAME con override RAILWAY_DB_NAME). Esto garantiza
que los dos procesos leen/escriben la MISMA base de datos sin importar
qué overrides haya en Railway.

El backend principal lee ``avs_ia_server_health`` para saber si este
servicio TCP está vivo, lee ``avs_ia_terminals`` / ``avs_ia_alertas`` /
telemetría para el panel, y escribe comandos pendientes
(``avs_ia_commands_pending``) que este standalone despacha.

Variables de entorno:
  - MONGO_URL              (REQ)     Igual que backend principal.
  - MONGO_PUBLIC_URL       (opc.)    Override Railway → preview Emergent.
  - DB_NAME                (REQ)     Igual que backend principal.
  - RAILWAY_DB_NAME        (opc.)    Override preview Emergent.
  - AVS_IA_TCP_PORT        (opc.)    Default 6015.
  - AVS_IA_TCP_HOST        (opc.)    Default "0.0.0.0".
  - AVS_IA_CMD_POLL_SEC    (opc.)    Default 0.25.

Uso en Railway:
  - Root Directory: ``backend``
  - Start Command:  ``python avs_ia_standalone.py``
  - Networking → TCP Proxy → Puerto 6015
"""
from __future__ import annotations

import asyncio
import ftplib
import logging
import os
import re
import signal
import sys
import secrets
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

from dotenv import load_dotenv

load_dotenv()

# Usamos EL MISMO resolver que el backend HTTP. Garantiza que ambos
# procesos (HTTP y TCP) acaban hablando con la MISMA base de datos
# aunque Railway tenga MONGO_PUBLIC_URL / RAILWAY_DB_NAME configurados.
from mongo_config import (  # noqa: E402
    get_db_name,
    get_primary_mongo_url,
    resolve_mongo_client,
)

from avs_ia_server import (  # noqa: E402
    active_connections,
    _streamax_ftp_path,
    send_stream_start_cmd,
    send_text_tts_cmd,
    send_media_resource_query_cmd,
    send_camera_capture_cmd,
    send_media_file_upload_cmd,
    send_subiao_attachment_request,
    decrypt_ftp_password,
    encrypt_ftp_password,
    _event_clip_window,
    _event_time_utc,
    hash_secret,
    start_avs_ia_server,
    stop_avs_ia_server,
    TerminalNotConnectedError,
)

# Railway puede iniciar Python con stdout/stderr en GBK. Los logs del protocolo
# contienen texto UTF-8 (incluidos mensajes en espanol); una codificacion de
# consola incompatible no debe abortar el dispatcher ni alterar comandos JT808.
for _stream in (sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(encoding="utf-8", errors="backslashreplace")
    except (AttributeError, OSError, ValueError):
        pass

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s - %(name)s - %(levelname)s - %(message)s",
)
log = logging.getLogger("avs-ia-standalone")


def _utcnow():
    return datetime.now(timezone.utc)


def _prepare_ftp_directory(host: str, port: int, username: str, password: str, remote_path: str) -> None:
    """Create the remote directory tree before asking the camera to STOR into it."""
    ftp = ftplib.FTP()
    # Railway exposes FTP control and passive data through distinct TCP proxies.
    # Honor the PASV IPv4 address returned by the gateway, not the control host.
    ftp.trust_server_pasv_ipv4_address = True
    ftp.connect(host, int(port), timeout=15)
    try:
        ftp.login(username, password)
        ftp.cwd("/")
        for segment in [p for p in remote_path.replace("\\", "/").split("/") if p]:
            try:
                ftp.mkd(segment)
            except ftplib.error_perm as exc:
                # FTP 550 is also returned when a directory already exists.
                if not str(exc).startswith("550"):
                    raise
            ftp.cwd(segment)
    finally:
        try:
            ftp.quit()
        except Exception:
            ftp.close()


async def _queue_stale_media_fallbacks(db) -> int:
    """Si el DVR no responde 0x9205/0x1205, solicita el clip por tiempo con 0x9206.

    Algunos firmwares Streamax no devuelven el inventario histórico aunque sí
    aceptan la descarga directa. No dejamos la evidencia bloqueada esperando
    indefinidamente una respuesta 0x1205.
    """
    if not str(os.environ.get("AVS_IA_FTP_HOST", "")).strip():
        return 0

    now = _utcnow()
    timeout_sec = max(20, int(os.environ.get("AVS_IA_MEDIA_QUERY_TIMEOUT_SEC", "35")))
    cutoff = now - timedelta(seconds=timeout_sec)
    commands = db["avs_ia_commands_pending"]
    cursor = commands.find({
        "cmd": "query_media",
        "status": "sent",
        "sent_at": {"$lte": cutoff},
        "fallback_queued_at": {"$exists": False},
    }).sort("sent_at", 1).limit(50)

    queued = 0
    async for query in cursor:
        params = query.get("params") or {}
        alert_id = str(params.get("alert_id") or "").strip()
        terminal_id = str(query.get("terminal_id") or "").strip()
        if not alert_id or not terminal_id or terminal_id not in active_connections:
            continue

        terminal = await db["avs_ia_terminals"].find_one({
            "terminal_id": terminal_id,
            "assignment_status": "assigned",
            "superseded_by": {"$exists": False},
        })
        media_uuid = str((terminal or {}).get("internal_device_id") or "").strip()
        if not terminal or not media_uuid or not terminal.get("tenant_id") or not terminal.get("empresa_id"):
            await commands.update_one(
                {"_id": query["_id"]},
                {"$set": {"fallback_queued_at": now, "fallback_skip_reason": "assignment_identity_missing"}},
            )
            continue

        existing = await commands.find_one({
            "terminal_id": terminal_id,
            "internal_device_id": media_uuid,
            "cmd": "download_video",
            "params.alert_id": alert_id,
            "status": {"$in": ["pending", "sent", "completed"]},
        })
        if existing:
            await commands.update_one(
                {"_id": query["_id"]},
                {"$set": {"fallback_queued_at": now, "fallback_skip_reason": "download_already_exists"}},
            )
            continue

        from bson import ObjectId
        try:
            alert_oid = ObjectId(alert_id)
        except Exception:
            await commands.update_one(
                {"_id": query["_id"]},
                {"$set": {"fallback_queued_at": now, "fallback_skip_reason": "invalid_alert_id"}},
            )
            continue

        alert = await db["avs_ia_alertas"].find_one({"_id": alert_oid})
        if not alert:
            await commands.update_one(
                {"_id": query["_id"]},
                {"$set": {"fallback_queued_at": now, "fallback_skip_reason": "alert_missing"}},
            )
            continue
        event_time = (
            _event_time_utc(alert.get("started_at"))
            or _event_time_utc(alert.get("device_time"))
            or _event_time_utc(alert.get("received_at"))
            or now
        )
        window = _event_clip_window(
            alert.get("started_at") or alert.get("device_time"),
            alert.get("ended_at"),
            default_duration_seconds=6,
        )
        if not window:
            await commands.update_one({"_id": query["_id"]}, {
                "$set": {"fallback_queued_at": now, "fallback_skip_reason": "invalid_event_window"}
            })
            continue
        clip_start = window["clip_start"]
        clip_end = window["clip_end"]
        safe_part = lambda value: re.sub(r"[^A-Za-z0-9_.-]+", "-", str(value or "x")).strip("-") or "x"
        ftp_path = _streamax_ftp_path(
            terminal["tenant_id"], terminal["empresa_id"], safe_part(terminal_id),
            event_time.strftime("%Y-%m-%d"), safe_part(alert_id),
        )

        await commands.insert_one({
            "terminal_id": terminal_id,
            "internal_device_id": media_uuid,
            "cmd": "download_video",
            "params": {
                "alert_id": alert_id,
                "channel": int(params.get("channel", alert.get("evidence_channel", 2))),
                "file_path": ftp_path,
                "start_time": clip_start.isoformat(),
                "end_time": clip_end.isoformat(),
                "event_start": window["event_start"].isoformat(),
                "event_end": window["event_end"].isoformat(),
                "event_duration_seconds": window["duration_seconds"],
                "pre_event_seconds": 2,
                "post_event_seconds": 2,
                "resource_type": 2,
                "stream_type": 0,
                "storage_location": 0,
                "task_execution_condition": 4,
            },
            "status": "pending",
            "created_at": now,
            "created_by": "avs_ia_media_query_timeout_fallback",
        })
        await db["avs_ia_alertas"].update_one(
            {"_id": alert_oid},
            {"$set": {
                "video_status": "download_queued",
                "video_request_mode": "direct_after_inventory_timeout",
                "video_requested_start": clip_start,
                "video_requested_end": clip_end,
                "video_pre_event_seconds": 2,
                "video_post_event_seconds": 2,
                "video_event_duration_seconds": window["duration_seconds"],
                "video_event_start": window["event_start"],
                "video_event_end": window["event_end"],
                "video_ftp_path": ftp_path,
            }},
        )
        await commands.update_one(
            {"_id": query["_id"]},
            {"$set": {"status": "fallback_queued", "fallback_queued_at": now}},
        )
        queued += 1
        log.warning(
            "0x9205 inventory timeout; queued direct 0x9206 FTP clip terminal=%s alert=%s channel=%s",
            terminal_id, alert_id, params.get("channel", 2),
        )
    return queued


async def _queue_rejected_clip_retries(db) -> int:
    """Retry inventory once when a known 0x9205 resource was rejected by a bad clip request."""
    now = _utcnow()
    cutoff = now - timedelta(minutes=20)
    commands = db["avs_ia_commands_pending"]
    cursor = commands.find({
        "cmd": "download_video",
        "ack_status": "rejected",
        "created_at": {"$gte": cutoff},
        "params.retry_attempt": {"$ne": 1},
    }).sort("created_at", 1).limit(20)
    queued = 0
    async for failed in cursor:
        params = failed.get("params") or {}
        alert_id = str(params.get("alert_id") or "").strip()
        terminal_id = str(failed.get("terminal_id") or "").strip()
        if not alert_id or not terminal_id:
            continue

        # Retry only when the original inventory actually advertised a file.
        known_resource = await commands.find_one({
            "terminal_id": terminal_id,
            "cmd": "query_media",
            "params.alert_id": alert_id,
            "resources_total": {"$gt": 0},
        })
        if not known_resource:
            await commands.update_one({"_id": failed["_id"]}, {
                "$set": {"params.retry_inventory_queued": True,
                         "retry_skip_reason": "original_inventory_had_no_resource"}
            })
            continue

        active_query = await commands.find_one({
            "terminal_id": terminal_id, "cmd": "query_media",
            "params.alert_id": alert_id, "status": {"$in": ["pending", "sent"]},
        })
        active_download = await commands.find_one({
            "terminal_id": terminal_id, "cmd": "download_video",
            "params.alert_id": alert_id, "status": {"$in": ["pending", "sent"]},
            "ack_status": {"$ne": "rejected"},
        })
        if active_query or active_download:
            continue

        from bson import ObjectId
        try:
            alert = await db["avs_ia_alertas"].find_one({"_id": ObjectId(alert_id)})
        except Exception:
            alert = None
        if not alert:
            await commands.update_one({"_id": failed["_id"]}, {
                "$set": {"params.retry_inventory_queued": True,
                         "retry_skip_reason": "alert_not_found"}
            })
            continue

        event_time = (
            _event_time_utc(alert.get("started_at"))
            or _event_time_utc(alert.get("device_time"))
            or _event_time_utc(alert.get("received_at"))
            or now
        )
        window = _event_clip_window(
            alert.get("started_at") or alert.get("device_time"),
            alert.get("ended_at"),
            default_duration_seconds=6,
        )
        if not window:
            await commands.update_one({"_id": failed["_id"]}, {
                "$set": {"params.retry_inventory_queued": True, "retry_skip_reason": "invalid_event_window"}
            })
            continue

        channel = int(params.get("channel", alert.get("evidence_channel", 2)))
        await commands.insert_one({
            "terminal_id": terminal_id,
            "cmd": "query_media",
            "params": {
                "alert_id": alert_id,
                "channel": channel,
                "start_time": window["clip_start"].isoformat(),
                "end_time": window["clip_end"].isoformat(),
                "event_start": window["event_start"].isoformat(),
                "event_end": window["event_end"].isoformat(),
                "event_duration_seconds": window["duration_seconds"],
                "pre_event_seconds": 2,
                "post_event_seconds": 2,
                "retry_attempt": 1,
            },
            "status": "pending",
            "created_at": now,
            "not_before": now + timedelta(seconds=3),
            "created_by": "avs_ia_recover_rejected_clip_once",
        })
        await commands.update_one({"_id": failed["_id"]}, {
            "$set": {"params.retry_inventory_queued": True, "params.retry_attempt": 1,
                     "retry_queued_at": now}
        })
        await db["avs_ia_alertas"].update_one({"_id": ObjectId(alert_id)}, {
            "$set": {"video_status": "query_pending", "video_retry_count": 1,
                     "video_retry_reason": "retry_inventory_after_9206_rejection",
                     "video_requested_start": window["clip_start"],
                     "video_requested_end": window["clip_end"],
                     "video_pre_event_seconds": 2,
                     "video_post_event_seconds": 2,
                     "video_event_duration_seconds": window["duration_seconds"]}
        })
        queued += 1
        log.warning("Re-querying known media inventory after rejected 0x9206 terminal=%s alert=%s",
                    terminal_id, alert_id)
    return queued


async def _dispatch_pending_commands(db) -> None:
    """Polling loop: lee `avs_ia_commands_pending` y despacha a cámaras
    conectadas localmente. El backend principal inserta documentos tipo:

        {
            "terminal_id": "123456789012",
            "cmd": "start_stream",
            "params": {"server_ip": "...", "tcp_port": 1935,
                       "udp_port": 0, "channel": 1, "data_type": 0,
                       "stream_type": 0},
            "status": "pending",
            "created_at": <datetime>,
        }

    Marca "sent"/"error"/"no_connection" según resultado.
    """
    # Los cambios de canal dependen de que 0x9102/0x9101 salgan rápido.
    # Un poll entero de 3 s añade latencia visible a cada transición.
    try:
        poll_sec = float(os.environ.get("AVS_IA_CMD_POLL_SEC", "0.25"))
    except (TypeError, ValueError):
        poll_sec = 0.25
    poll_sec = max(0.1, min(poll_sec, 0.5))
    coll = db["avs_ia_commands_pending"]
    log.info(f"🔄 Dispatcher de comandos iniciado (poll={poll_sec:.2f}s)")

    while True:
        try:
            eligible = {
                "status": "pending",
                "$or": [
                    {"not_before": {"$exists": False}},
                    {"not_before": {"$lte": _utcnow()}},
                ],
            }
            # Prioridad estricta para el ciclo de video en vivo. Descargas FTP,
            # fotos y tareas históricas no deben quedar delante de un cambio CH1/CH2.
            priority_cursor = coll.find({
                **eligible,
                "cmd": {"$in": ["stop_stream", "start_stream"]},
            }).sort("created_at", 1).limit(32)
            async for doc in priority_cursor:
                try:
                    await _process_pending_doc(coll, doc)
                except Exception as e:
                    try:
                        await coll.update_one(
                            {"_id": doc["_id"]},
                            {"$set": {
                                "status": "error",
                                "error": f"{type(e).__name__}: {e}",
                                "errored_at": _utcnow(),
                            }},
                        )
                    except Exception:
                        pass
                    log.exception(f"Excepción procesando cmd prioritario {doc.get('_id')} — marcado error")
        except Exception:
            log.exception("Error en dispatcher loop, sigo iterando")

        await asyncio.sleep(poll_sec)


async def _dispatch_background_commands(db) -> None:
    """Procesa tareas no interactivas sin bloquear el envío de 0x9101/0x9102."""
    try:
        poll_sec = float(os.environ.get("AVS_IA_BACKGROUND_POLL_SEC", "1.0"))
    except (TypeError, ValueError):
        poll_sec = 1.0
    poll_sec = max(0.5, min(poll_sec, 10.0))
    coll = db["avs_ia_commands_pending"]
    log.info("Dispatcher de tareas secundarias iniciado (poll=%.1fs)", poll_sec)
    while True:
        try:
            # Estas rutinas consultan/encolan evidencias históricas; mantenerlas
            # fuera del bucle de baja latencia de 0x9101/0x9102.
            await _queue_rejected_clip_retries(db)
            await _queue_stale_media_fallbacks(db)
            cursor = coll.find({
                "status": "pending",
                "cmd": {"$nin": ["stop_stream", "start_stream"]},
                "$or": [
                    {"not_before": {"$exists": False}},
                    {"not_before": {"$lte": _utcnow()}},
                ],
            }).sort("created_at", 1).limit(16)
            async for doc in cursor:
                try:
                    await _process_pending_doc(coll, doc)
                except Exception as exc:
                    try:
                        await coll.update_one(
                            {"_id": doc["_id"]},
                            {"$set": {
                                "status": "error",
                                "error": f"{type(exc).__name__}: {exc}",
                                "errored_at": _utcnow(),
                            }},
                        )
                    except Exception:
                        pass
                    log.exception("Excepción procesando tarea secundaria %s", doc.get("_id"))
        except Exception:
            log.exception("Error en dispatcher secundario; se reintentará")
        await asyncio.sleep(poll_sec)


async def _process_pending_doc(coll, doc) -> None:
    """Procesa un documento pending del dispatcher. Separado para que
    el envoltorio try/except del loop pueda marcarlo como error si algo
    tira una excepción no capturada (evita loops eternos)."""
    tid = str(doc.get("terminal_id", ""))
    cmd = str(doc.get("cmd", ""))
    params = doc.get("params", {}) or {}

    # ---------- Protección de ciclo de vida por UUID ----------
    # terminal_id identifica el canal JT808, no la vida del DVR. Antes de
    # enviar cualquier comando verificamos que siga perteneciendo al mismo
    # internal_device_id. Los documentos históricos sin UUID solo se
    # recuperan si fueron creados después de la asignación vigente.
    if cmd != "kick_all":
        db = coll.database
        terminal = await db["avs_ia_terminals"].find_one(
            {"terminal_id": tid},
            {"_id": 0, "internal_device_id": 1, "first_assigned_at": 1,
             "deleted_at": 1, "assignment_status": 1, "tenant_id": 1,
             "empresa_id": 1, "assignment_updated_at": 1},
        )
        current_uuid = str((terminal or {}).get("internal_device_id") or "").strip()
        reject_reason = None
        if not terminal or not current_uuid:
            reject_reason = "terminal_identity_missing"
        elif (terminal.get("deleted_at") is not None
              or terminal.get("assignment_status") != "assigned"
              or not terminal.get("tenant_id") or not terminal.get("empresa_id")):
            reject_reason = "terminal_not_actively_assigned"
        else:
            command_uuid = str(doc.get("internal_device_id") or "").strip()
            if not command_uuid:
                reject_reason = "command_missing_internal_device_id"
            elif command_uuid != current_uuid:
                reject_reason = "stale_internal_device_id"

        # Si el comando pertenece a una alerta, ambas identidades deben
        # coincidir. Nunca reasociamos evidencia histórica a la vida actual.
        alert_id = str(params.get("alert_id") or "").strip()
        if not reject_reason and alert_id:
            try:
                from bson import ObjectId
                alert = await db["avs_ia_alertas"].find_one(
                    {"_id": ObjectId(alert_id)},
                    {"_id": 0, "internal_device_id": 1, "tenant_id": 1, "empresa_id": 1},
                )
            except Exception:
                alert = None
            alert_uuid = str((alert or {}).get("internal_device_id") or "").strip()
            if not alert:
                reject_reason = "linked_alert_missing"
            elif not alert_uuid:
                reject_reason = "linked_alert_identity_unverified"
            elif alert_uuid != current_uuid:
                reject_reason = "linked_alert_belongs_to_previous_identity"
            elif alert and (
                str(alert.get("tenant_id") or "") != str(terminal.get("tenant_id") or "")
                or str(alert.get("empresa_id") or "") != str(terminal.get("empresa_id") or "")
            ):
                reject_reason = "linked_alert_tenant_mismatch"

        if reject_reason:
            await coll.update_one(
                {"_id": doc["_id"], "status": "pending"},
                {"$set": {"status": "cancelled", "cancelled_at": _utcnow(),
                          "cancel_reason": reject_reason}},
            )
            log.error("Command blocked by immutable DVR identity guard terminal=%s cmd=%s id=%s reason=%s",
                      tid, cmd, doc.get("_id"), reject_reason)
            return

    # ---------- Comando de debug: kick_all ----------
    if cmd == "kick_all":
        # Reuse the module-level active_connections imported from avs_ia_server.
        # A local import here would make the name local to this whole function
        # and break the identity guard before any pending command is dispatched.
        kicked = 0
        # `active_connections` map es {terminal_id -> StreamWriter}
        # (NO tuplas). Iteramos sobre writers directamente.
        for _k, w in list(active_connections.items()):
            try:
                w.close()
                kicked += 1
            except Exception:
                pass
        await coll.update_one(
            {"_id": doc["_id"]},
            {"$set": {
                "status": "sent",
                "sent_at": _utcnow(),
                "result": {"kicked": kicked},
            }},
        )
        log.warning(f"🔌 KICK_ALL ejecutado — sockets cerrados={kicked}")
        return

    if cmd == "capture_photo":
        try:
            capture_terminal = await coll.database["avs_ia_terminals"].find_one(
                {"terminal_id": tid}, {"_id": 0, "model": 1, "manufacturer": 1}
            ) or {}
            capture_model = str(capture_terminal.get("model") or "").strip().upper()
            is_n9_capture = "N9" in capture_model
            # N9 Pro stores the image first; 0x0805 returns its media ID and
            # the receiver requests the file with 0x8805. Streamax keeps 0.
            save_flag = 1 if is_n9_capture else 0
            res = await send_camera_capture_cmd(
                terminal_id=tid,
                channel=int(params.get("channel", 2)),
                save_flag=save_flag,
            )
            await coll.update_one({"_id": doc["_id"]}, {"$set": {
                "status": "sent", "sent_at": _utcnow(), "result": res,
                "jt_msg_id": "0x8801", "jt_seq": int(res["seq"]),
                "ack_status": "pending", "ack_deadline_at": _utcnow(),
            }})
            log.info("JT808 0x8801 photo capture sent terminal=%s alert_id=%s seq=%s save_flag=%s model=%s",
                     tid, params.get("alert_id"), res.get("seq"), save_flag, capture_model)
        except TerminalNotConnectedError:
            retry_at = _utcnow() + timedelta(seconds=30)
            await coll.update_one({"_id": doc["_id"]}, {"$set": {
                "last_try_no_conn_at": _utcnow(), "not_before": retry_at,
            }})
        except Exception as e:
            await coll.update_one({"_id": doc["_id"]}, {"$set": {"status": "error", "error": str(e), "errored_at": _utcnow()}})
            log.exception("Error sending 0x8801 photo capture to %s", tid)
        return

    if cmd == "welcome_tts":
        try:
            message = str(params.get("text") or "").strip()
            if not message:
                raise ValueError("El mensaje de bienvenida está vacío")
            res = await send_text_tts_cmd(
                terminal_id=tid,
                text=message,
                flag=int(params.get("flag", 0x08)),
            )
            await coll.update_one({"_id": doc["_id"]}, {"$set": {
                "status": "sent", "sent_at": _utcnow(), "result": res,
                "jt_msg_id": "0x8300", "jt_seq": int(res["seq"]),
                "ack_status": "pending", "ack_deadline_at": _utcnow(),
            }})
            log.info("[avs-ia][welcome] 0x8300 TTS enviado terminal=%s driver=%s seq=%s",
                     tid, params.get("driver_name"), res.get("seq"))
        except TerminalNotConnectedError:
            # Se conserva pending; se enviará al reconectar el DVR.
            await coll.update_one({"_id": doc["_id"]}, {"$set": {"last_try_no_conn_at": _utcnow()}})
        except Exception as e:
            await coll.update_one({"_id": doc["_id"]}, {"$set": {
                "status": "error", "error": str(e), "errored_at": _utcnow(),
            }})
            log.exception("[avs-ia][welcome] Error enviando saludo a %s", tid)
        return

    if cmd == "request_subiao_upload":
        try:
            host = str(os.environ.get("AVS_IA_SUBIAO_HOST", "")).strip()
            port = int(os.environ.get("AVS_IA_SUBIAO_PORT", "6016"))
            if not host:
                raise ValueError("AVS_IA_SUBIAO_HOST is not configured on AVS-IA-TCP")
            res = await send_subiao_attachment_request(
                terminal_id=tid,
                server_host=host,
                server_port=port,
                sign_hex=str(params["sign_hex"]),
                alarm_id=str(params["alert_id"]),
            )
            await coll.update_one({"_id": doc["_id"]}, {"$set": {
                "status": "sent", "sent_at": _utcnow(), "result": res,
                "jt_msg_id": "0x9208", "jt_seq": int(res["seq"]),
                "ack_status": "pending", "ack_deadline_at": _utcnow(),
            }})
            log.info("[avs-ia][subiao] 0x9208 sent terminal=%s alert_id=%s seq=%s",
                     tid, params.get("alert_id"), res.get("seq"))
        except TerminalNotConnectedError:
            await coll.update_one({"_id": doc["_id"]}, {"$set": {"last_try_no_conn_at": _utcnow()}})
        except Exception as e:
            await coll.update_one({"_id": doc["_id"]}, {"$set": {
                "status": "error", "error": str(e), "errored_at": _utcnow(),
            }})
            log.exception("[avs-ia][subiao] Error sending 0x9208 to %s", tid)
        return

    if cmd == "download_video":
        try:
            # Do not open FTP sessions for stale terminal aliases. Check the
            # live JT808 socket first and back off so old offline commands
            # cannot occupy the dispatcher's 32-command batch.
            if tid not in active_connections:
                retry_at = _utcnow() + timedelta(seconds=30)
                await coll.update_one({"_id": doc["_id"]}, {"$set": {
                    "last_try_no_conn_at": _utcnow(),
                    "not_before": retry_at,
                }})
                return
            ftp_host = str(os.environ.get("AVS_IA_FTP_HOST", "")).strip()
            ftp_port = int(os.environ.get("AVS_IA_FTP_PORT", "21"))
            if not ftp_host:
                raise ValueError("AVS_IA_FTP_HOST is not configured on AVS-IA-TCP")
            terminal_doc = await coll.database["avs_ia_terminals"].find_one({
                "terminal_id": tid, "assignment_status": "assigned",
                "superseded_by": {"$exists": False},
            })
            if not terminal_doc or not terminal_doc.get("tenant_id") or not terminal_doc.get("empresa_id"):
                raise ValueError("Terminal has no tenant/company assignment")
            tenant_id = str(terminal_doc["tenant_id"])
            ftp_coll = coll.database["avs_ia_tenant_ftp"]
            tenant_ftp = await ftp_coll.find_one({"tenant_id": tenant_id})
            # Provisionamiento automático: el FTP Gateway autentica contra esta
            # misma colección mediante /ftp-auth. No dependemos de que un operador
            # haya generado manualmente las credenciales del tenant.
            if not tenant_ftp or not tenant_ftp.get("password_encrypted"):
                ftp_password = secrets.token_urlsafe(15)
                now = _utcnow()
                await ftp_coll.update_one(
                    {"tenant_id": tenant_id},
                    {"$set": {
                        "tenant_id": tenant_id,
                        "password_hash": hash_secret(ftp_password),
                        "password_encrypted": encrypt_ftp_password(ftp_password),
                        "enabled": True,
                        "updated_at": now,
                        "updated_by": "avs_ia_tcp_auto_provision",
                    }, "$setOnInsert": {"created_at": now}},
                    upsert=True,
                )
                tenant_ftp = await ftp_coll.find_one({"tenant_id": tenant_id})
                log.info("[avs-ia] FTP credentials auto-provisioned tenant=%s", tenant_id)
            elif not tenant_ftp.get("enabled", False):
                await ftp_coll.update_one(
                    {"tenant_id": tenant_id},
                    {"$set": {"enabled": True, "updated_at": _utcnow()}},
                )
            ftp_password = decrypt_ftp_password(tenant_ftp["password_encrypted"])
            ftp_username = tenant_id
            model_text = str(terminal_doc.get("model") or "").strip().upper()
            if "N9" in model_text:
                # The N9 Pro FTP client truncates 32-character UUID usernames
                # to 31 bytes. Use a stable 26-character alias, persisted on
                # the tenant FTP record and resolved by /ftp-auth. The actual
                # storage path and tenant/company isolation remain unchanged.
                import hashlib
                ftp_username = "N9" + hashlib.sha256(tenant_id.encode("utf-8")).hexdigest()[:24]
                await ftp_coll.update_one(
                    {"tenant_id": tenant_id},
                    {"$set": {"ftp_username_alias": ftp_username, "updated_at": _utcnow()}},
                )
                log.info("[avs-ia] N9 FTP short login selected terminal=%s username_len=%s",
                         tid, len(ftp_username))
                # Retry each earlier N9 clip once now that its FTP login is
                # compatible. Streamax and unrelated FTP failures are untouched.
                retry_n9 = await coll.update_many(
                    {
                        "terminal_id": tid, "cmd": "download_video", "status": "error",
                        "error": "DVR reported FTP upload failure",
                        "n9_ftp_alias_retry_at": {"$exists": False},
                    },
                    {"$set": {
                        "status": "pending",
                        "n9_ftp_alias_retry_at": _utcnow(),
                        "retried_at": _utcnow(),
                    }, "$unset": {
                        "error": "", "errored_at": "", "ftp_status": "",
                        "ftp_result_code": "", "ftp_result_text": "",
                        "ftp_result_received_at": "",
                    }},
                )
                if retry_n9.modified_count:
                    log.info("[avs-ia] N9 FTP alias fix requeued failed clips terminal=%s count=%s",
                             tid, retry_n9.modified_count)
            # Streamax AD Plus firmware accepts at most 22 ASCII bytes in
            # the FTP password field. Rotate legacy 43-char credentials in
            # the shared tenant collection so Gateway and DVR use one secret.
            if len(ftp_password.encode("ascii", errors="ignore")) != len(ftp_password) or len(ftp_password.encode("ascii")) > 22:
                ftp_password = secrets.token_urlsafe(15)
                now = _utcnow()
                await ftp_coll.update_one(
                    {"tenant_id": tenant_id},
                    {"$set": {
                        "password_hash": hash_secret(ftp_password),
                        "password_encrypted": encrypt_ftp_password(ftp_password),
                        "enabled": True,
                        "updated_at": now,
                        "updated_by": "avs_ia_tcp_ftp_compat_rotation",
                    }},
                )
                log.warning("[avs-ia] rotated legacy FTP credential to Streamax-compatible length tenant=%s password_bytes=%s",
                            tenant_id, len(ftp_password.encode("ascii")))
            # Reencolar descargas anteriores que fallaron únicamente por la
            # ausencia de credenciales; así no se pierde la prueba ya enviada.
            retry_result = await coll.database["avs_ia_commands_pending"].update_many(
                {
                    "terminal_id": tid,
                    "cmd": "download_video",
                    "status": "error",
                    "error": "Tenant FTP credentials are not configured",
                },
                {"$set": {"status": "pending", "retried_at": _utcnow()},
                 "$unset": {"error": "", "errored_at": ""}},
            )
            if retry_result.modified_count:
                log.info("[avs-ia] requeued FTP downloads after credential provisioning terminal=%s count=%s",
                         tid, retry_result.modified_count)
            remote_path = str(params["file_path"])
            # Prepare the folder over Railway's private network to avoid
            # depending on the public TCP proxy for the server-side preflight.
            # The DVR still receives the public FTP endpoint below.
            ftp_internal_host = str(os.environ.get("AVS_IA_FTP_INTERNAL_HOST", "")).strip() or ftp_host
            ftp_internal_port = int(os.environ.get("AVS_IA_FTP_INTERNAL_PORT", str(ftp_port)))
            await asyncio.to_thread(
                _prepare_ftp_directory, ftp_internal_host, ftp_internal_port,
                tenant_id, ftp_password, remote_path
            )
            res = await send_media_file_upload_cmd(
                terminal_id=tid,
                server_host=ftp_host,
                server_port=ftp_port,
                username=ftp_username,
                password=ftp_password,
                file_path=remote_path,
                channel=int(params.get("channel", 2)),
                start_time=str(params["start_time"]),
                end_time=str(params["end_time"]),
                alarm_flag=int(params.get("alarm_flag", 0)),
                resource_type=int(params.get("resource_type", 2)),
                stream_type=int(params.get("stream_type", 1)),
                storage_location=int(params.get("storage_location", 1)),
                task_execution_condition=int(params.get("task_execution_condition", 4)),
            )
            await coll.update_one({"_id": doc["_id"]}, {"$set": {
                "status": "sent", "sent_at": _utcnow(), "result": res,
                "jt_msg_id": "0x9206", "jt_seq": int(res["seq"]),
                "ack_status": "pending", "ack_deadline_at": _utcnow(),
            }})
            alert_id = str(params.get("alert_id") or "").strip()
            if alert_id:
                try:
                    from bson import ObjectId
                    await coll.database["avs_ia_alertas"].update_one(
                        {"_id": ObjectId(alert_id), "terminal_id": tid},
                        {"$set": {
                            "video_status": "download_sent",
                            "video_download_sent_at": _utcnow(),
                            "video_download_seq": int(res["seq"]),
                        }},
                    )
                except Exception:
                    log.exception("Could not update alert download stage alert=%s", alert_id)
            log.info("JT1078 0x9206 sent terminal=%s alert_id=%s seq=%s",
                     tid, params.get("alert_id"), res.get("seq"))
        except TerminalNotConnectedError:
            await coll.update_one({"_id": doc["_id"]}, {"$set": {"last_try_no_conn_at": _utcnow()}})
        except Exception as e:
            await coll.update_one({"_id": doc["_id"]}, {"$set": {
                "status": "error", "error": str(e), "errored_at": _utcnow(),
            }})
            alert_id = str(params.get("alert_id") or "").strip()
            if alert_id:
                try:
                    from bson import ObjectId
                    await coll.database["avs_ia_alertas"].update_one(
                        {"_id": ObjectId(alert_id), "terminal_id": tid},
                        {"$set": {
                            "video_status": "download_failed",
                            "video_download_error": str(e)[:500],
                            "video_download_failed_at": _utcnow(),
                        }},
                    )
                except Exception:
                    log.exception("Could not update failed download stage alert=%s", alert_id)
            log.exception("Error sending JT1078 0x9206 to %s", tid)
        return
    if cmd == "query_media":
        try:
            res = await send_media_resource_query_cmd(
                terminal_id=tid,
                channel=int(params.get("channel", 2)),
                start_time=str(params["start_time"]),
                end_time=str(params["end_time"]),
            )
            await coll.update_one({"_id": doc["_id"]}, {"$set": {
                "status": "sent", "sent_at": _utcnow(), "result": res,
                "jt_msg_id": "0x9205", "jt_seq": int(res["seq"]),
                "ack_status": "pending", "ack_deadline_at": _utcnow(),
            }})
            log.info("JT1078 0x9205 sent terminal=%s command_id=%s seq=%s", tid, doc["_id"], res.get("seq"))
        except TerminalNotConnectedError:
            await coll.update_one({"_id": doc["_id"]}, {"$set": {"last_try_no_conn_at": _utcnow()}})
        except Exception as e:
            await coll.update_one({"_id": doc["_id"]}, {"$set": {"status": "error", "error": str(e), "errored_at": _utcnow()}})
            log.exception("Error sending 0x9205 media query to %s", tid)
        return
    if cmd not in ("start_stream", "stop_stream"):
        await coll.update_one(
            {"_id": doc["_id"]},
            {"$set": {"status": "unknown_cmd", "errored_at": _utcnow()}},
        )
        log.warning(f"Comando desconocido '{cmd}' en doc {doc['_id']}")
        return

    params = doc.get("params", {}) or {}

    # ---------- stop_stream (0x9102) ----------
    # Necesario para que el DVR cambie de main→sub (o viceversa). Según
    # JT/T 1078 el DVR no renegocia stream_type si recibe otro 0x9101
    # sobre un canal ya activo; hay que cerrar primero.
    if cmd == "stop_stream":
        try:
            from avs_ia_server import send_stream_stop_cmd  # type: ignore
            res = await send_stream_stop_cmd(
                terminal_id=tid,
                channel=int(params.get("channel", 2)),
                close_type=int(params.get("close_type", 0)),
                stream_type=int(params.get("stream_type", 0)),
                data_type=int(params.get("data_type", 0)),
            )
            ack_fields = {
                "jt_msg_id": "0x9102",
                "jt_seq": int(res.get("seq")) if res.get("seq") is not None else None,
                "channel": int(params.get("channel", 2)),
                "data_type": int(params.get("data_type", 0)),
                "close_type": int(params.get("close_type", 0)),
                "stream_type": int(params.get("stream_type", 0)),
                "ack_status": "pending",
                "ack_deadline_at": _utcnow(),
            }
            await coll.update_one(
                {"_id": doc["_id"]},
                {"$set": {"status": "sent", "sent_at": _utcnow(), "result": res, **ack_fields}},
            )
            log.info(
                f"→ 0x9102 enviado terminal={tid} command_id={doc['_id']} "
                f"seq={res.get('seq')} ch={ack_fields['channel']} "
                f"dt={ack_fields['data_type']} close={ack_fields['close_type']} "
                f"st={ack_fields['stream_type']} ack_status=pending"
            )
        except TerminalNotConnectedError:
            await coll.update_one(
                {"_id": doc["_id"]},
                {"$set": {"last_try_no_conn_at": _utcnow()}},
            )
        except Exception as e:
            await coll.update_one(
                {"_id": doc["_id"]},
                {"$set": {"status": "error", "error": str(e), "errored_at": _utcnow()}},
            )
            log.exception(f"Error enviando 0x9102 a {tid}")
        return

    # ---------- start_stream (0x9101) ----------
    try:
        res = await send_stream_start_cmd(
            terminal_id=tid,
            server_ip=params.get("server_ip"),
            tcp_port=params.get("tcp_port"),
            udp_port=int(params.get("udp_port", 0)),
            channel=int(params.get("channel", 2)),
            data_type=int(params.get("data_type", 0)),
            stream_type=int(params.get("stream_type", 0)),
        )
        ack_fields = {
            "jt_msg_id": "0x9101",
            "jt_seq": int(res.get("seq")) if res.get("seq") is not None else None,
            "channel": int(params.get("channel", 2)),
            "data_type": int(params.get("data_type", 0)),
            "close_type": None,
            "stream_type": int(params.get("stream_type", 0)),
            "ack_status": "pending",
            "ack_deadline_at": _utcnow(),
        }
        await coll.update_one(
            {"_id": doc["_id"]},
            {"$set": {
                "status": "sent",
                "sent_at": _utcnow(),
                "result": res,
                **ack_fields,
            }},
        )
        log.info(
            f"→ 0x9101 enviado terminal={tid} command_id={doc['_id']} "
            f"seq={res.get('seq')} ch={ack_fields['channel']} "
            f"dt={ack_fields['data_type']} st={ack_fields['stream_type']} "
            f"ack_status=pending"
        )
    except TerminalNotConnectedError:
        await coll.update_one(
            {"_id": doc["_id"]},
            {"$set": {"last_try_no_conn_at": _utcnow()}},
        )
    except ValueError as e:
        await coll.update_one(
            {"_id": doc["_id"]},
            {"$set": {
                "status": "error",
                "error": str(e),
                "errored_at": _utcnow(),
            }},
        )
        log.warning(f"Comando inválido para {tid}: {e}")
    except Exception as e:
        await coll.update_one(
            {"_id": doc["_id"]},
            {"$set": {
                "status": "error",
                "error": str(e),
                "errored_at": _utcnow(),
            }},
        )
        log.exception(f"Error enviando 0x9101 a {tid}")


async def _heartbeat_loop(db) -> None:
    """Escribe un heartbeat en Mongo cada 15 s. El backend principal
    lo lee en `/api/avs-ia/status` para saber si este servicio TCP
    está vivo (modo distribuido).
    """
    coll = db["avs_ia_server_health"]
    import os as _os, subprocess as _sp, pathlib as _pl
    pid = _os.getpid()

    # Capturar versión del código: commit git + fallback flags del handler
    try:
        from avs_ia_server import _handle_frame as _hf, HANDLER_VERSION as _HV
        has_fallback_var = "all_canonical" in _hf.__code__.co_varnames
        has_peer_cache = "_peer_ip_to_canonical" in _hf.__code__.co_names
        has_new_handler = has_fallback_var or has_peer_cache
        handler_version = _HV
    except Exception:
        has_new_handler = False
        handler_version = "unknown"
    try:
        _commit = _sp.check_output(
            ["git", "rev-parse", "--short", "HEAD"],
            cwd=_os.path.dirname(__file__),
            stderr=_sp.DEVNULL,
            timeout=2,
        ).decode().strip()
    except Exception:
        _commit = "?"
    try:
        _mtime = datetime.fromtimestamp(
            _pl.Path(__file__).stat().st_mtime, tz=timezone.utc,
        ).isoformat()
    except Exception:
        _mtime = "?"
    log.info(
        f"💓 Heartbeat loop iniciado (cada 15s) — "
        f"commit={_commit} has_new_handler={has_new_handler} mtime={_mtime}"
    )
    while True:
        try:
            await coll.update_one(
                {"service": "avs_ia_tcp"},
                {"$set": {
                    "service": "avs_ia_tcp",
                    "last_seen_at": _utcnow(),
                    "pid": pid,
                    "count": len(active_connections),
                    "active_terminals": list(active_connections.keys()),
                    "version_info": {
                        "handler_version": handler_version,
                        "git_commit_short": _commit,
                        "handler_has_fallback": has_new_handler,
                        "standalone_file_mtime_utc": _mtime,
                    },
                    # Env vars del standalone — crítico para detectar
                    # mismatch con el backend HTTP (ambos servicios deben
                    # tener los mismos ZLM_TCP_HOST/PORT).
                    "zlm_env": {
                        "ZLM_TCP_HOST": os.environ.get("ZLM_TCP_HOST"),
                        "ZLM_TCP_PORT": os.environ.get("ZLM_TCP_PORT"),
                        "ZLM_PUBLIC_URL": os.environ.get("ZLM_PUBLIC_URL"),
                        "ZLM_APP": os.environ.get("ZLM_APP"),
                    },
                }},
                upsert=True,
            )
        except Exception:
            log.exception("Error escribiendo heartbeat")
        await asyncio.sleep(15)


async def main() -> int:
    # Usamos el MISMO resolver que el backend HTTP. Esto garantiza que
    # ambos procesos acaban en la misma DB aunque Railway tenga overrides
    # (MONGO_PUBLIC_URL / RAILWAY_DB_NAME).
    primary = get_primary_mongo_url()
    if not primary:
        log.error("❌ No hay MONGO_URL ni MONGO_PUBLIC_URL definidas. Saliendo.")
        return 1

    db_name = get_db_name()
    if not db_name:
        log.error("❌ No hay DB_NAME ni RAILWAY_DB_NAME definidas. Saliendo.")
        return 1

    try:
        client, uri_used = await resolve_mongo_client()
    except Exception as e:
        log.exception(f"❌ No se pudo conectar a MongoDB: {e}")
        return 2
    db = client[db_name]
    try:
        await db.command("ping")
    except Exception as e:
        log.exception(f"❌ Ping a db='{db_name}' falló: {e}")
        return 3

    # Log de verificación cruzada: debe coincidir con el backend HTTP.
    try:
        from urllib.parse import urlparse
        p = urlparse(uri_used)
        host_port = p.hostname or "?"
        if p.port:
            host_port += f":{p.port}"
    except Exception:
        host_port = "?"
    log.warning(
        "🔗 Mongo resuelto → host=%s db='%s'. DEBE COINCIDIR con el backend HTTP.",
        host_port, db_name,
    )

    fake_app = SimpleNamespace()
    fake_app.state = SimpleNamespace()
    fake_app.state.db = db

    await start_avs_ia_server(fake_app, db)
    log.info("🚀 AVS IA Standalone arriba — cámaras JT808 pueden conectarse.")

    dispatcher_task = asyncio.create_task(_dispatch_pending_commands(db))
    background_dispatcher_task = asyncio.create_task(_dispatch_background_commands(db))
    heartbeat_task = asyncio.create_task(_heartbeat_loop(db))

    stop_event = asyncio.Event()

    def _on_signal(sig_name: str):
        log.info(f"📡 Recibida {sig_name} — iniciando shutdown…")
        stop_event.set()

    loop = asyncio.get_running_loop()
    for sig, name in ((signal.SIGTERM, "SIGTERM"), (signal.SIGINT, "SIGINT")):
        try:
            loop.add_signal_handler(sig, _on_signal, name)
        except (NotImplementedError, RuntimeError):
            pass

    await stop_event.wait()

    log.info("Cerrando dispatcher y TCP server…")
    dispatcher_task.cancel()
    background_dispatcher_task.cancel()
    heartbeat_task.cancel()
    try:
        await dispatcher_task
    except asyncio.CancelledError:
        pass
    try:
        await background_dispatcher_task
    except asyncio.CancelledError:
        pass
    try:
        await heartbeat_task
    except asyncio.CancelledError:
        pass
    try:
        await stop_avs_ia_server(fake_app)
    except Exception:
        log.exception("Error cerrando TCP server")
    client.close()
    log.info("👋 Adiós.")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(asyncio.run(main()))
    except KeyboardInterrupt:
        sys.exit(0)
