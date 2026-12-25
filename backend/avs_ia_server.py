"""AVS IA — módulo aislado de SentinelX.

Servidor TCP asíncrono JT/T 808-2013/2019 para cámaras cámara IA y
serie N9. NO toca nada del core de SentinelX; vive en su propia
collection Mongo (`telemetry` y `avs_ia_alertas`) y su propio router
FastAPI (`/api/avs-ia/*`).

Arquitectura:
  - `start_avs_ia_server(app, db)`: crea un asyncio.Server en 0.0.0.0:6015
    dentro del lifespan de FastAPI. Devuelve el objeto Server para parar
    en shutdown.
  - `active_connections: dict[str, asyncio.StreamWriter]`: writer vivo por
    terminal_id (12 dígitos BCD). Los endpoints REST escriben acá para
    enviar comandos server→terminal (ej. 0x9101 iniciar streaming).
  - router FastAPI con endpoints de monitoreo + control.

Env vars soportadas (opcionales):
  - AVS_IA_TCP_PORT       (default 6015)
  - AVS_IA_TCP_HOST       (default 0.0.0.0)
  - ZLM_INTERNAL_URL        (ZLMediaKit, ej. http://127.0.0.1:80)
  - ZLM_SECRET              (secret del ZLM)
  - ZLM_TCP_HOST            (host a dónde el terminal manda video)
  - ZLM_TCP_PORT            (default 1935 — RTMP de ZLM)
"""
from __future__ import annotations

import asyncio
import base64
import hashlib
import ipaddress
import logging
import os
import re
import secrets
import socket
import struct
import unicodedata
import uuid
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, Optional

from fastapi import APIRouter, Depends, HTTPException, Request, File, UploadFile, Header
from pydantic import BaseModel

# Iter 78 (follow-up) — Auth. Importamos la dependencia estándar del
# core para proteger TODOS los endpoints del módulo. Antes eran públicos
# → cualquiera podía leer GPS de las cámaras, cerrar alertas o iniciar
# streaming de video. Ahora exige JWT válido de admin_empresa o
# super_admin.
from auth import CurrentUser, get_current_user, require_roles, hash_secret, verify_secret  # type: ignore
import storage_service as avs_storage  # type: ignore

from jt808 import (
    build_general_ack,
    build_query_property,
    build_register_ack,
    build_packet,
    inspect_frame,
    parse_packet,
    parse_terminal_property,
    parse_parameter_query_response,
)

logger = logging.getLogger("sentinelx.avs_ia")
logger.setLevel(logging.INFO)


def _short_uuid_segment(value: Any) -> str:
    """Compact UUID path components for Streamax AD Plus 0x9206 (128-byte path cap)."""
    raw = str(value or "x").strip()
    try:
        return uuid.UUID(raw).hex
    except (ValueError, AttributeError):
        return re.sub(r"[^A-Za-z0-9_.-]+", "-", raw).strip("-") or "x"


def _streamax_ftp_path(tenant_id: Any, empresa_id: Any, terminal_id: Any, date_part: str, alert_id: Any) -> str:
    # Keep a generous margin below Streamax firmware's 128-byte FTP path buffer:
    # tenant/A/terminal/date/event/v. The gateway reconstructs the canonical hierarchy.
    path = f"/{_short_uuid_segment(tenant_id)}/A/{terminal_id}/{date_part}/{alert_id}/v/"
    if len(path.encode("ascii")) > 100:
        raise ValueError(f"Streamax 0x9206 FTP path exceeds safe 100-byte limit: {len(path.encode('ascii'))}")
    return path

# Iter 78 (follow-up) — Filtro defensivo sobre el logger de asyncio
# para que el mensaje "error while attempting to bind on address
# ('0.0.0.0', 6015): [errno 98] address already in use" NO aparezca
# como ERROR en los logs cuando un worker secundario intenta abrir el
# mismo puerto. Pasa a nivel DEBUG (invisible por defecto).
#
# Nuestro fix principal (socket.bind manual con detección temprana en
# start_avs_ia_server) evita que se llegue a asyncio.start_server en
# los workers que perdieron la carrera, pero este filtro es un
# cinturón de seguridad por si cualquier otro camino llamara a
# asyncio.start_server/create_server directo con el puerto ocupado.
class _SuppressBindInUse(logging.Filter):
    def filter(self, record: logging.LogRecord) -> bool:
        try:
            msg = record.getMessage()
            if "address already in use" in msg.lower() and "6015" in msg:
                return False  # suprimir completamente
        except Exception:
            pass
        return True

for _name in ("asyncio", "uvicorn.error"):
    _lg = logging.getLogger(_name)
    # Evitar agregar el mismo filtro dos veces en reloads
    if not any(isinstance(f, _SuppressBindInUse) for f in _lg.filters):
        _lg.addFilter(_SuppressBindInUse())

# ───────────────────────────────────────────────────────────────────────────
# Estado global del módulo. Scope: proceso. Intencionalmente in-memory
# (no comparte entre workers): si se escala a más de un worker, montar
# un sticky-session load balancer sobre el puerto TCP o mover a Redis.
# ───────────────────────────────────────────────────────────────────────────

# Marca de versión del handler — se incrementa en cada cambio del código
# que afecta el flujo de resolución de identidad. Se publica en el
# heartbeat y en /debug/identity-resolve-open para que pueda confirmarse
# sin ambigüedades qué versión está corriendo en Railway.
HANDLER_VERSION = "v4.16-universal-jt808-terminal-first"

# terminal_id (12 dígitos BCD en hex str) → StreamWriter
active_connections: Dict[str, asyncio.StreamWriter] = {}

# peer_ip → último terminal_id canónico visto desde esa IP. Se usa
# para re-vincular rápido cuando la cámara abre TCP corto y envía una
# alerta 0x0B12 sin pasar antes por 0x0100.
_peer_ip_to_canonical: Dict[str, str] = {}

# terminal_id → next server sequence number
_server_seq_by_terminal: Dict[str, int] = {}

# Objeto Server del asyncio para cerrar en shutdown
_tcp_server: Optional[asyncio.base_events.Server] = None


async def _get_or_create_dvr_identity(
    db, internal_device_id: str, now: datetime, preferred_dvr_id: Optional[str] = None
) -> dict:
    """Crea una identidad pública DVR-xxxxxx estable para el ciclo de vida del equipo."""
    from pymongo import ReturnDocument
    from pymongo.errors import DuplicateKeyError

    await db.avs_ia_devices.create_index(
        [("dvr_id", 1)], unique=True, name="uniq_avs_ia_devices_dvr_id"
    )
    device = await db.avs_ia_devices.find_one({"_id": internal_device_id})
    if device:
        return device

    dvr_id = str(preferred_dvr_id or "").strip()
    if not dvr_id:
        counter = await db.avs_ia_counters.find_one_and_update(
            {"_id": "dvr_id"},
            {"$inc": {"seq": 1}, "$setOnInsert": {"created_at": now}},
            upsert=True,
            return_document=ReturnDocument.AFTER,
        )
        dvr_id = f"DVR-{int((counter or {}).get('seq') or 1):06d}"

    candidate = {
        "_id": internal_device_id,
        "dvr_id": dvr_id,
        "status": "active",
        "created_at": now,
        "updated_at": now,
    }
    try:
        await db.avs_ia_devices.insert_one(candidate)
        return candidate
    except DuplicateKeyError:
        device = await db.avs_ia_devices.find_one({"_id": internal_device_id})
        if device:
            return device
        raise


async def _claim_active_iccid(db, iccid: str, internal_device_id: str, terminal_id: str, tenant_id: Optional[str], now: datetime) -> bool:
    """Claim atómico por ICCID; un registro activo no puede ser desplazado por otro UUID."""
    if not re.fullmatch(r"\d{18,22}", str(iccid or "")) or not internal_device_id:
        return False
    from pymongo.errors import DuplicateKeyError
    try:
        await db.avs_ia_iccid_claims.update_one(
            {
                "_id": iccid,
                "$or": [
                    {"status": "released"},
                    {"internal_device_id": internal_device_id},
                ],
            },
            {
                "$set": {
                    "iccid": iccid,
                    "internal_device_id": internal_device_id,
                    "terminal_id": terminal_id,
                    "tenant_id": tenant_id,
                    "status": "active",
                    "claimed_at": now,
                },
                "$setOnInsert": {"created_at": now},
            },
            upsert=True,
        )
        return True
    except DuplicateKeyError:
        return False


async def _release_iccid_claim(db, iccid: Optional[str], internal_device_id: Optional[str], now: datetime, reason: str) -> None:
    """Libera solo el claim que todavía pertenece al UUID que se está dando de baja."""
    if not iccid or not internal_device_id:
        return
    await db.avs_ia_iccid_claims.update_one(
        {"_id": iccid, "internal_device_id": internal_device_id, "status": "active"},
        {"$set": {"status": "released", "released_at": now, "release_reason": reason}},
    )


def _collapse_dvr_terminal_rows(rows: list) -> list:
    """Return one panel row per physical UUID, retaining every active SIM terminal."""
    grouped = {}
    for source in rows:
        row = dict(source)
        terminal_id = str(row.get("terminal_id") or "")
        internal_id = str(row.get("internal_device_id") or "").strip()
        key = internal_id or f"terminal:{terminal_id}"
        sim = {
            "terminal_id": terminal_id,
            "iccid": row.get("iccid"),
            "sim_display_id": row.get("sim_display_id"),
            "last_seen_at": row.get("last_seen_at"),
            "connection_status": row.get("connection_status"),
            "online": bool(row.get("online")),
            "recently_active": bool(row.get("recently_active")),
            "iccid_claim_active": bool(row.get("iccid_claim_active")),
        }
        current = grouped.get(key)
        if current is None:
            row["sim_terminals"] = [sim]
            row["sim_count"] = 1
            row["terminal_ids"] = [terminal_id] if terminal_id else []
            grouped[key] = row
            continue

        current["sim_terminals"].append(sim)
        if terminal_id and terminal_id not in current["terminal_ids"]:
            current["terminal_ids"].append(terminal_id)
        current["sim_count"] = len(current["sim_terminals"])
        current_rank = (
            bool(current.get("active_terminal_id")
                 and current.get("terminal_id") == current.get("active_terminal_id")),
            bool(current.get("online")), str(current.get("last_seen_at") or ""),
        )
        candidate_rank = (
            bool(row.get("active_terminal_id")
                 and row.get("terminal_id") == row.get("active_terminal_id")),
            bool(row.get("online")), str(row.get("last_seen_at") or ""),
        )
        if candidate_rank > current_rank:
            row["sim_terminals"] = current["sim_terminals"]
            row["sim_count"] = current["sim_count"]
            row["terminal_ids"] = current["terminal_ids"]
            grouped[key] = row

    result = list(grouped.values())
    for row in result:
        selected_terminal_id = str(row.get("active_terminal_id") or row.get("terminal_id") or "")
        for sim in row.get("sim_terminals") or []:
            sim["is_current"] = sim.get("terminal_id") == selected_terminal_id
        row["active_iccid"] = row.get("active_iccid") or row.get("iccid")
    return result


def _assert_current_dvr_alert_identity(terminal: dict, alert: dict) -> str:
    """Fail closed if evidence belongs to another DVR lifecycle or tenant."""
    terminal_uuid = str((terminal or {}).get("internal_device_id") or "").strip()
    alert_uuid = str((alert or {}).get("internal_device_id") or "").strip()
    if not terminal_uuid or not alert_uuid or terminal_uuid != alert_uuid:
        raise HTTPException(
            status_code=409,
            detail="La evidencia pertenece a otra identidad del DVR o no tiene UUID verificable",
        )
    terminal_tenant = str((terminal or {}).get("tenant_id") or "")
    alert_tenant = str((alert or {}).get("tenant_id") or "")
    terminal_company = str((terminal or {}).get("empresa_id") or "")
    alert_company = str((alert or {}).get("empresa_id") or "")
    if (not terminal_tenant or not terminal_company
            or terminal_tenant != alert_tenant
            or terminal_company != alert_company):
        raise HTTPException(
            status_code=409,
            detail="La evidencia no pertenece a la asignación vigente del DVR",
        )
    return terminal_uuid


async def _consolidate_known_test_dvr_pair(db, now: datetime) -> dict:
    """Consolida los dos terminales de prueba bajo DVR-000001, identidad canónica."""
    migration_id = "test_pair_89505039106061652316_to_89505303105485168716_v2_dvr000001"
    migrations = db["avs_ia_identity_migrations"]
    migration_marker = await migrations.find_one({"_id": migration_id})

    terminal_ids = ["89505039106061652316", "89505303105485168716"]
    terminals = await db.avs_ia_terminals.find(
        {"terminal_id": {"$in": terminal_ids}}
    ).to_list(length=5)
    by_id = {str(item.get("terminal_id")): item for item in terminals}
    if len(by_id) != 2:
        return {"merged": False, "reason": "test_pair_not_found"}

    def _tenant(doc: dict) -> tuple[str, bool]:
        tenant = str(doc.get("tenant_id") or doc.get("empresa_id") or "").strip()
        company = str(doc.get("empresa_id") or doc.get("tenant_id") or "").strip()
        consistent = not (doc.get("tenant_id") and doc.get("empresa_id")
                          and str(doc.get("tenant_id")).strip() != str(doc.get("empresa_id")).strip())
        return tenant, consistent and bool(tenant) and tenant == company

    tenant_values = []
    iccid_values = {}
    for terminal_id in terminal_ids:
        doc = by_id[terminal_id]
        tenant, valid_tenant = _tenant(doc)
        iccid = str(doc.get("iccid") or "").strip()
        if (not valid_tenant or doc.get("deleted_at") or doc.get("superseded_by")
                or not re.fullmatch(r"\d{18,22}", iccid)):
            return {"merged": False, "reason": "terminal_validation_failed"}
        tenant_values.append(tenant)
        iccid_values[terminal_id] = iccid
    if tenant_values[0] != tenant_values[1]:
        return {"merged": False, "reason": "tenant_mismatch"}
    if len(set(iccid_values.values())) != 2:
        return {"merged": False, "reason": "duplicate_test_iccid"}
    active_terminal = max(
        (by_id[terminal_id] for terminal_id in terminal_ids),
        key=lambda item: (
            str(item.get("last_seen_at") or item.get("last_register_at") or ""),
            str(item.get("terminal_id") or ""),
        ),
    )
    active_terminal_id = str(active_terminal.get("terminal_id") or "")
    active_iccid = iccid_values[active_terminal_id]
    iccid_history = [
        {
            "iccid": iccid_values[terminal_id],
            "terminal_id": terminal_id,
            "assigned_at": by_id[terminal_id].get("first_assigned_at")
                           or by_id[terminal_id].get("last_seen_at") or now,
        }
        for terminal_id in terminal_ids
    ]

    dvr1 = await db.avs_ia_devices.find_one({"dvr_id": "DVR-000001"})
    dvr2 = await db.avs_ia_devices.find_one({"dvr_id": "DVR-000002"})
    if not dvr1 or not dvr2:
        return {"merged": False, "reason": "device_identity_record_missing"}
    canonical_uuid = str(dvr1.get("_id") or "").strip()
    superseded_uuid = str(dvr2.get("_id") or "").strip()
    if not canonical_uuid or not superseded_uuid:
        return {"merged": False, "reason": "uuid_missing"}
    for device in (dvr1, dvr2):
        device_tenant = str(device.get("tenant_id") or device.get("empresa_id") or "").strip()
        if device_tenant and device_tenant != tenant_values[0]:
            return {"merged": False, "reason": "device_tenant_mismatch"}

    if migration_marker:
        if str(migration_marker.get("canonical_internal_device_id") or "") != canonical_uuid:
            return {"merged": False, "reason": "migration_marker_uuid_mismatch"}
        terminal_state_ok = all(
            str(by_id[terminal_id].get("internal_device_id") or "") == canonical_uuid
            and str(by_id[terminal_id].get("dvr_id") or "") == "DVR-000001"
            for terminal_id in terminal_ids
        )
        existing_history_iccids = {
            str(item.get("iccid") or "") for item in (dvr1.get("iccid_history") or [])
        }
        canonical_state_ok = (
            dvr1.get("status") == "active"
            and set(dvr1.get("terminal_ids") or []) == set(terminal_ids)
            and str(dvr1.get("active_terminal_id") or "") == active_terminal_id
            and str(dvr1.get("active_iccid") or "") == active_iccid
            and set(iccid_values.values()).issubset(existing_history_iccids)
        )
        superseded_state_ok = (
            dvr2.get("status") == "merged"
            and str(dvr2.get("merged_into_internal_device_id") or "") == canonical_uuid
            and str(dvr2.get("merged_into_dvr_id") or "") == "DVR-000001"
        )
        stale_alerts = await db.avs_ia_alertas.count_documents({
            "terminal_id": {"$in": terminal_ids},
            "$or": [
                {"internal_device_id": {"$ne": canonical_uuid}},
                {"dvr_id": {"$ne": "DVR-000001"}},
            ],
        })
        stale_telemetry = await db.telemetry.count_documents({
            "terminal_id": {"$in": terminal_ids},
            "$or": [
                {"internal_device_id": {"$ne": canonical_uuid}},
                {"dvr_id": {"$ne": "DVR-000001"}},
            ],
        })
        stale_claims = await db.avs_ia_iccid_claims.count_documents({
            "terminal_id": {"$in": terminal_ids},
            "internal_device_id": {"$ne": canonical_uuid},
        })
        stale_commands = await db.avs_ia_commands_pending.count_documents({
            "terminal_id": {"$in": terminal_ids},
            "status": {"$in": ["pending", "sent"]},
            "internal_device_id": {"$ne": canonical_uuid},
        })
        if (terminal_state_ok and canonical_state_ok and superseded_state_ok
                and not stale_alerts and not stale_telemetry
                and not stale_claims and not stale_commands):
            return {"merged": False, "already_applied": True, "canonical_dvr_id": "DVR-000001"}

    # Mantener trazabilidad por terminal_id, pero una sola identidad física/DVR_ID.
    for terminal_id in terminal_ids:
        await db.avs_ia_terminals.update_one(
            {"_id": by_id[terminal_id]["_id"], "terminal_id": terminal_id},
            {"$set": {
                "internal_device_id": canonical_uuid,
                "dvr_id": "DVR-000001",
                "identity_match_method": "confirmed_test_physical_dvr_pair",
                "identity_merged_at": now,
            },
             "$unset": {"merged_from_dvr_id": ""}},
        )
        evidence_filter = {"terminal_id": terminal_id}
        await db.avs_ia_alertas.update_many(
            evidence_filter,
            {"$set": {"internal_device_id": canonical_uuid, "dvr_id": "DVR-000001"}},
        )
        await db.telemetry.update_many(
            evidence_filter,
            {"$set": {"internal_device_id": canonical_uuid, "dvr_id": "DVR-000001"}},
        )
        await db.avs_ia_iccid_claims.update_many(
            {"terminal_id": terminal_id},
            {"$set": {"internal_device_id": canonical_uuid}},
        )
        await db.avs_ia_commands_pending.update_many(
            {"terminal_id": terminal_id, "status": {"$in": ["pending", "sent"]}},
            {"$set": {"internal_device_id": canonical_uuid}},
        )

    await db.avs_ia_devices.update_one(
        {"_id": canonical_uuid},
        {"$set": {
            "status": "active",
            "tenant_id": tenant_values[0],
            "empresa_id": tenant_values[0],
            "terminal_ids": terminal_ids,
            "active_terminal_id": active_terminal_id,
            "active_iccid": active_iccid,
            "iccid_updated_at": now,
            "updated_at": now,
        },
         "$addToSet": {"iccid_history": {"$each": iccid_history}},
         "$unset": {
            "merged_into_internal_device_id": "",
            "merged_into_dvr_id": "",
            "merged_at": "",
        }},
    )
    await db.avs_ia_devices.update_one(
        {"_id": superseded_uuid},
        {"$set": {
            "status": "merged",
            "merged_into_internal_device_id": canonical_uuid,
            "merged_into_dvr_id": "DVR-000001",
            "merged_at": now,
            "updated_at": now,
        }},
    )
    await migrations.update_one(
        {"_id": migration_id},
        {"$setOnInsert": {
            "terminal_ids": terminal_ids,
            "canonical_dvr_id": "DVR-000001",
            "superseded_dvr_id": "DVR-000002",
            "tenant_id": tenant_values[0],
            "canonical_internal_device_id": canonical_uuid,
            "applied_at": now,
        }},
        upsert=True,
    )
    logger.info(
        "[avs-ia][identity] confirmed test DVR pair corrected canonical=DVR-000001 superseded=DVR-000002 terminals=%s tenant=%s uuid=%s",
        terminal_ids, tenant_values[0], canonical_uuid,
    )
    return {
        "merged": True,
        "canonical_dvr_id": "DVR-000001",
        "superseded_dvr_id": "DVR-000002",
        "internal_device_id": canonical_uuid,
    }


async def ensure_internal_device_ids(db) -> dict:
    """Ejecuta la migración bajo un lock Mongo compartido entre workers."""
    from pymongo import ReturnDocument
    from pymongo.errors import DuplicateKeyError

    lock_collection = db["avs_ia_identity_migration_locks"]
    lock_id = "internal_device_id_v1"
    owner = str(uuid.uuid4())
    acquired = False
    for _attempt in range(360):
        now = datetime.now(timezone.utc)
        try:
            lock = await lock_collection.find_one_and_update(
                {
                    "_id": lock_id,
                    "$or": [
                        {"lease_expires_at": {"$lte": now}},
                        {"lease_expires_at": {"$exists": False}},
                    ],
                },
                {
                    "$set": {
                        "owner": owner,
                        "lease_expires_at": now + timedelta(minutes=30),
                        "updated_at": now,
                    },
                    "$setOnInsert": {"created_at": now},
                },
                upsert=True,
                return_document=ReturnDocument.AFTER,
            )
            if lock and lock.get("owner") == owner:
                acquired = True
                break
        except DuplicateKeyError:
            # Otro worker mantiene el lock; esperamos a que termine.
            pass
        await asyncio.sleep(0.5)

    if not acquired:
        raise RuntimeError("Timeout esperando el lock de migración de identidad AVS-IA")

    try:
        return await _ensure_internal_device_ids_locked(db)
    finally:
        await lock_collection.delete_one({"_id": lock_id, "owner": owner})


async def _ensure_internal_device_ids_locked(db) -> dict:
    """Ejecuta la migración una vez que el lock distribuido fue adquirido."""
    scanned = 0
    assigned = 0
    identity_eligible = 0
    identity_merges = 0
    tenant_conflicts = 0
    cursor = db.avs_ia_terminals.find(
        {},
        {"_id": 1, "internal_device_id": 1, "dvr_id": 1, "iccid": 1, "deleted_at": 1,
         "superseded_by": 1, "manufacturer": 1, "vendor_terminal_id": 1,
         "serial_number": 1, "terminal_id": 1, "tenant_id": 1, "empresa_id": 1,
         "vehicle_plate": 1, "placa": 1, "last_seen_at": 1, "last_register_at": 1},
    ).sort([("last_seen_at", -1), ("last_register_at", -1)])
    async for doc in cursor:
        scanned += 1
        current = str(doc.get("internal_device_id") or "").strip()
        valid_uuid = False
        try:
            parsed = uuid.UUID(current)
            valid_uuid = parsed.version == 4 and str(parsed) == current.lower()
        except (ValueError, AttributeError, TypeError):
            valid_uuid = False

        if not valid_uuid:
            new_id = str(uuid.uuid4())
            query = {"_id": doc["_id"]}
            if "internal_device_id" in doc:
                query["internal_device_id"] = doc.get("internal_device_id")
            else:
                query["internal_device_id"] = {"$exists": False}
            result = await db.avs_ia_terminals.update_one(
                query, {"$set": {"internal_device_id": new_id}}
            )
            assigned += int(result.modified_count or 0)
            current = new_id

        # Backfill público e identidad física. Solo equipos activos; las bajas
        # conservan su identidad histórica y nunca se reactivan por un serial.
        iccid_verified = bool(re.fullmatch(r"\d{18,22}", str(doc.get("iccid") or "").strip()))
        # No reservar números DVR para terminales detectados pero no asignados.
        tenant_key = str(doc.get("tenant_id") or doc.get("empresa_id") or "").strip()
        company_key = str(doc.get("empresa_id") or doc.get("tenant_id") or "").strip()
        tenant_consistent = not (doc.get("tenant_id") and doc.get("empresa_id")
                                 and str(doc.get("tenant_id")).strip() != str(doc.get("empresa_id")).strip())
        if doc.get("tenant_id") and doc.get("empresa_id") and not tenant_consistent:
            tenant_conflicts += 1
        if (not doc.get("deleted_at") and not doc.get("superseded_by")
                and tenant_key and tenant_consistent and iccid_verified):
            identity_eligible += 1
            now = datetime.now(timezone.utc)
            # JT808 terminal_id/vendor_terminal_id y serial_number no son un
            # serial físico de fábrica verificado. No se usan para fusionar DVR.
            physical = await _get_or_create_dvr_identity(
                db, current, now, str(doc.get("dvr_id") or "") or None
            )
            physical_id = str(physical.get("_id") or current)
            public_id = str(physical.get("dvr_id") or "")
            if public_id:
                await db.avs_ia_terminals.update_one(
                    {"_id": doc["_id"]},
                    {"$set": {"internal_device_id": physical_id, "dvr_id": public_id}},
                )
            if physical_id != current:
                identity_merges += 1
                logger.info(
                    "[avs-ia][identity] SIM history consolidated terminal=%s old_dvr=%s new_dvr=%s tenant=%s",
                    doc.get("terminal_id"), doc.get("dvr_id"), public_id, tenant_key,
                )
                # Reasignar la SIM histórica al UUID canónico sin alterar terminal_id,
                # tenant, timestamps ni rutas de evidencia.
                other_terminal = await db.avs_ia_terminals.find_one(
                    {"internal_device_id": current, "_id": {"$ne": doc["_id"]}},
                    {"_id": 1},
                )
                if not other_terminal:
                    await db.avs_ia_devices.update_one(
                        {"_id": current},
                        {"$set": {
                            "status": "merged",
                            "merged_into_internal_device_id": physical_id,
                            "merged_into_dvr_id": public_id,
                            "merged_at": now,
                            "updated_at": now,
                        }},
                    )
                await db.avs_ia_alertas.update_many(
                    {"terminal_id": doc.get("terminal_id"), "internal_device_id": current},
                    {"$set": {"internal_device_id": physical_id}},
                )
                await db.telemetry.update_many(
                    {"terminal_id": doc.get("terminal_id"), "internal_device_id": current},
                    {"$set": {"internal_device_id": physical_id}},
                )
                await db.avs_ia_iccid_claims.update_many(
                    {"terminal_id": doc.get("terminal_id"), "internal_device_id": current, "status": "active"},
                    {"$set": {"internal_device_id": physical_id}},
                )
                await db.avs_ia_commands_pending.update_many(
                    {"terminal_id": doc.get("terminal_id"), "internal_device_id": current,
                     "status": {"$in": ["pending", "sent"]}},
                    {"$set": {"internal_device_id": physical_id}},
                )
            await db.avs_ia_devices.update_one(
                {"_id": physical_id},
                {"$set": {"tenant_id": tenant_key, "empresa_id": company_key,
                          "updated_at": now},
                 "$addToSet": {"terminal_ids": doc.get("terminal_id")}},
            )

        iccid = str(doc.get("iccid") or "").strip()
        claim_active = bool(
            re.fullmatch(r"\d{18,22}", iccid)
            and not doc.get("deleted_at")
            and not doc.get("superseded_by")
        )
        await db.avs_ia_terminals.update_one(
            {"_id": doc["_id"], "iccid_claim_active": {"$ne": claim_active}},
            {"$set": {"iccid_claim_active": claim_active}},
        )

    # Un DVR físico puede tener varios registros terminales por cambios de SIM.
    # Se elimina el índice histórico UNIQUE y se conserva un índice de consulta normal.
    try:
        await db.avs_ia_terminals.drop_index("uniq_avs_ia_internal_device_id")
    except Exception:
        pass
    await db.avs_ia_terminals.create_index(
        [("internal_device_id", 1)], name="ix_avs_ia_internal_device_id"
    )
    duplicate_claims = await db.avs_ia_terminals.aggregate([
        {"$match": {"iccid_claim_active": True}},
        {"$group": {"_id": "$iccid", "count": {"$sum": 1}}},
        {"$match": {"count": {"$gt": 1}}},
        {"$limit": 10},
    ]).to_list(length=10)
    if duplicate_claims:
        logger.error(
            "[avs-ia][identity] ICCID duplicates prevent unique claim index: %s",
            duplicate_claims,
        )
    else:
        await db.avs_ia_terminals.create_index(
            [("iccid", 1)], unique=True,
            partialFilterExpression={"iccid_claim_active": True},
            name="uniq_active_dvr_iccid",
        )
        active_claims = db.avs_ia_terminals.find(
            {"iccid_claim_active": True},
            {"_id": 0, "iccid": 1, "internal_device_id": 1, "terminal_id": 1, "tenant_id": 1},
        )
        async for claim in active_claims:
            ok = await _claim_active_iccid(
                db, str(claim.get("iccid") or ""),
                str(claim.get("internal_device_id") or ""),
                str(claim.get("terminal_id") or ""),
                str(claim.get("tenant_id") or "") or None,
                datetime.now(timezone.utc),
            )
            if not ok:
                logger.error(
                    "[avs-ia][identity] ICCID claim registry conflict iccid=%s terminal=%s uuid=%s",
                    claim.get("iccid"), claim.get("terminal_id"), claim.get("internal_device_id"),
                )
    explicit_pair_merge = await _consolidate_known_test_dvr_pair(db, datetime.now(timezone.utc))
    logger.info(
        "[avs-ia][identity] UUID migration scanned=%s assigned=%s duplicate_iccids=%s eligible=%s consolidated=%s tenant_conflicts=%s explicit_test_pair=%s",
        scanned, assigned, len(duplicate_claims), identity_eligible, identity_merges,
        tenant_conflicts, explicit_pair_merge,
    )
    return {
        "scanned": scanned, "assigned": assigned, "duplicate_iccids": duplicate_claims,
        "eligible": identity_eligible, "consolidated": identity_merges,
        "tenant_conflicts": tenant_conflicts,
        "explicit_test_pair_merge": explicit_pair_merge,
    }


def _next_server_seq(terminal_id: str) -> int:
    n = _server_seq_by_terminal.get(terminal_id, 0)
    n = (n + 1) & 0xFFFF
    _server_seq_by_terminal[terminal_id] = n
    return n


def _ascii_clean(b: bytes) -> str:
    """Decodifica ASCII dejando solo imprimibles y sin nulls finales."""
    try:
        s = b.decode("ascii", "replace").rstrip("\x00").strip()
        return "".join(c for c in s if c.isprintable())
    except Exception:
        return ""


def _parse_register_body(body: bytes) -> Dict[str, Any]:
    """Parse standard JT808 register layouts plus vendor-neutral ASCII IDs.

    Standard 2013/legacy offsets remain first priority for Streamax. Some
    terminals (including the captured N9 Pro) append a 8..16 digit device ID
    outside those fixed fields; scan only numeric runs and never mistake an
    18..22 digit ICCID for the terminal ID.
    """
    out: Dict[str, Any] = {"raw_body_hex": body.hex()}
    if len(body) < 4:
        return out

    try:
        out["province"] = struct.unpack(">H", body[0:2])[0]
        out["city"] = struct.unpack(">H", body[2:4])[0]
    except Exception:
        pass

    manufacturer = _ascii_clean(body[4:9]) if len(body) >= 9 else ""
    if manufacturer and manufacturer.strip("0").strip():
        out["manufacturer"] = manufacturer

    cand_2013_id = _ascii_clean(body[29:36]) if len(body) >= 36 else ""
    cand_2013_model = _ascii_clean(body[9:29]) if len(body) >= 29 else ""
    cand_2011_id = _ascii_clean(body[17:24]) if len(body) >= 24 else ""
    cand_2011_model = _ascii_clean(body[9:17]) if len(body) >= 17 else ""

    def valid_vendor_id(value: str) -> bool:
        value = str(value or "").strip()
        return bool(3 <= len(value) <= 20 and re.fullmatch(r"[A-Za-z0-9_-]+", value)
                    and value.strip("0") and not re.fullmatch(r"(?i)(unknown|pro|none|null)", value))

    def valid_fixed_id(value: str, start: int, end: int) -> bool:
        if not valid_vendor_id(value) or end - start != 7:
            return False
        # Do not accept the first seven digits of a longer ICCID/serial run.
        before = body[start - 1:start] if start else b""
        after = body[end:end + 1]
        return not (before and 48 <= before[0] <= 57) and not (after and 48 <= after[0] <= 57)

    chosen_id = ""
    chosen_model = ""
    layout = None
    plate_off = 0
    if valid_fixed_id(cand_2013_id, 29, 36):
        chosen_id, chosen_model, layout, plate_off = cand_2013_id, cand_2013_model, "2013", 36
    elif valid_fixed_id(cand_2011_id, 17, 24):
        chosen_id, chosen_model, layout, plate_off = cand_2011_id, cand_2011_model, "2011", 24

    if chosen_id:
        out["layout"] = layout
        if chosen_model:
            out["model"] = chosen_model
        out["resolved_terminal_id"] = chosen_id
        out["serial_number"] = chosen_id
        try:
            if len(body) > plate_off + 1:
                out["plate_color"] = body[plate_off]
                plate = body[plate_off + 1:].decode("gbk", "replace").rstrip("\x00").strip()
                plate = "".join(c for c in plate if c.isprintable())
                if plate:
                    out["vehicle_plate"] = plate
        except Exception:
            pass
        return out

    # Vendor-neutral extension: a numeric terminal ID can appear after the
    # standard register fields. ICCIDs (18..22 digits) are intentionally excluded.
    numeric_runs = re.findall(rb"(?<![0-9])[0-9]{8,16}(?![0-9])", body)
    numeric_candidates = [item.decode("ascii") for item in numeric_runs
                          if item.strip(b"0") and len(item) <= 16]
    if numeric_candidates:
        chosen_id = numeric_candidates[-1]
        out["layout"] = "vendor_ascii_scan"
        out["resolved_terminal_id"] = chosen_id
        out["serial_number"] = chosen_id

    # Report model hints only when explicitly present in the payload.
    ascii_body = body.decode("ascii", "ignore")
    model_match = re.search(r"(?i)(AD\s*Plus(?:\s*2\.0)?|N9\s*Pro|N6|N5)", ascii_body)
    if model_match:
        out["model"] = re.sub(r"\s+", " ", model_match.group(0)).strip()
    out["cand_2013_id"] = cand_2013_id
    out["cand_2013_model"] = cand_2013_model
    out["cand_2011_id"] = cand_2011_id
    out["cand_2011_model"] = cand_2011_model
    return out




# ═══════════════════════════════════════════════════════════════════════════
# TCP server
# ═══════════════════════════════════════════════════════════════════════════


def _event_video_filename(alert: Dict[str, Any], event_time: Optional[datetime] = None) -> str:
    """Nombre legible y estable para el video de evidencia guardado en Bucket."""
    label = (alert.get("alarm_type_label") or alert.get("event_text")
             or alert.get("event_name") or "evento_ia")
    normalized = unicodedata.normalize("NFKD", str(label))
    ascii_label = normalized.encode("ascii", "ignore").decode("ascii").lower()
    slug = re.sub(r"[^a-z0-9]+", "_", ascii_label).strip("_") or "evento_ia"
    slug = slug[:48].rstrip("_") or "evento_ia"
    dt = event_time or alert.get("device_time") or alert.get("received_at")
    if not isinstance(dt, datetime):
        try:
            dt = datetime.fromisoformat(str(dt).replace("Z", "+00:00"))
        except Exception:
            dt = datetime.now(timezone.utc)
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    stamp = dt.astimezone(timezone.utc).strftime("%Y%m%d_%H%M%S")
    return f"video_{slug}_{stamp}.mp4"


def _event_evidence_channel(*, event_category: Any = None, alarm_type: Any = None) -> int:
    """Selecciona la cámara física de evidencia según la familia del evento."""
    category = str(event_category or "").strip().lower()
    try:
        at = int(alarm_type) if alarm_type is not None else None
    except (TypeError, ValueError):
        at = None
    if at == 2 or "adas" in category:
        return 1
    if at in (1, 3) or "dms" in category or "facial" in category or category == "fr":
        return 2
    return 2


def _event_time_utc(value: Any) -> Optional[datetime]:
    if value is None or value == "":
        return None
    try:
        parsed = value if isinstance(value, datetime) else datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except (TypeError, ValueError):
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed.astimezone(timezone.utc)


ALERT_CLIP_MAX_SECONDS = 15
ALERT_CLIP_PRE_SECONDS = 2
ALERT_CLIP_POST_SECONDS = 2
ALERT_CLIP_EVENT_MAX_SECONDS = ALERT_CLIP_MAX_SECONDS - ALERT_CLIP_PRE_SECONDS - ALERT_CLIP_POST_SECONDS


def _event_clip_window(
    event_start_value: Any,
    event_end_value: Any = None,
    default_duration_seconds: int = 6,
) -> Optional[dict]:
    """Return an alert-evidence clip capped at 15 s: 2 s pre-roll, up to 11 s from event start, 2 s tail."""
    event_start = _event_time_utc(event_start_value)
    if not event_start:
        return None
    event_end = _event_time_utc(event_end_value)
    if not event_end or event_end <= event_start:
        event_end = event_start + timedelta(seconds=max(1, int(default_duration_seconds)))
    duration = max(1.0, (event_end - event_start).total_seconds())
    captured_event_duration = min(duration, float(ALERT_CLIP_EVENT_MAX_SECONDS))
    clip_event_end = event_start + timedelta(seconds=captured_event_duration)
    clip_start = event_start - timedelta(seconds=ALERT_CLIP_PRE_SECONDS)
    clip_end = clip_event_end + timedelta(seconds=ALERT_CLIP_POST_SECONDS)
    clip_duration = (clip_end - clip_start).total_seconds()
    return {
        "event_start": event_start,
        "event_end": event_end,
        "duration_seconds": round(duration, 3),
        "captured_event_duration_seconds": round(captured_event_duration, 3),
        "clip_event_end": clip_event_end,
        "clip_duration_seconds": round(clip_duration, 3),
        "clip_start": clip_start,
        "clip_end": clip_end,
    }


async def _queue_event_video_query(
    db, terminal_id: str, alert_id: str, event_start_value: Any,
    event_end_value: Any = None, now: Optional[datetime] = None,
    channel: int = 2, default_duration_seconds: int = 6,
    not_before_delay_seconds: int = 3,
    created_by: str = "avs_ia_event_auto_recovery",
) -> Optional[dict]:
    from bson import ObjectId

    now = now or datetime.now(timezone.utc)
    window = _event_clip_window(event_start_value, event_end_value, default_duration_seconds)
    if not window:
        logger.error("[avs-ia] cannot queue video: invalid event timestamp terminal=%s alert=%s", terminal_id, alert_id)
        return None
    terminal_scope = await db.avs_ia_terminals.find_one(
        {"terminal_id": terminal_id},
        {"_id": 0, "internal_device_id": 1},
    ) or {}
    media_uuid = terminal_scope.get("internal_device_id")
    commands = db["avs_ia_commands_pending"]
    command_params = {
        "alert_id": str(alert_id),
        "channel": int(channel),
        "start_time": window["clip_start"].isoformat(),
        "end_time": window["clip_end"].isoformat(),
        "event_start": window["event_start"].isoformat(),
        "event_end": window["event_end"].isoformat(),
        "event_duration_seconds": window["duration_seconds"],
        "captured_event_duration_seconds": window["captured_event_duration_seconds"],
        "clip_duration_seconds": window["clip_duration_seconds"],
        "pre_event_seconds": ALERT_CLIP_PRE_SECONDS,
        "post_event_seconds": ALERT_CLIP_POST_SECONDS,
    }
    existing_query = await commands.find_one({
        "terminal_id": terminal_id,
        "internal_device_id": media_uuid,
        "cmd": "query_media",
        "params.alert_id": str(alert_id),
        "status": {"$in": ["pending", "sent"]},
    })
    existing_download = await commands.find_one({
        "terminal_id": terminal_id,
        "internal_device_id": media_uuid,
        "cmd": "download_video",
        "params.alert_id": str(alert_id),
        "status": {"$in": ["pending", "sent", "completed"]},
    })
    await db.avs_ia_alertas.update_one({"_id": ObjectId(str(alert_id))}, {"$set": {
        "video_status": "query_pending",
        "video_pre_event_seconds": ALERT_CLIP_PRE_SECONDS,
        "video_post_event_seconds": ALERT_CLIP_POST_SECONDS,
        "video_event_duration_seconds": window["duration_seconds"],
        "video_captured_event_duration_seconds": window["captured_event_duration_seconds"],
        "video_clip_duration_seconds": window["clip_duration_seconds"],
        "video_event_start": window["event_start"],
        "video_event_end": window["event_end"],
        "video_requested_start": window["clip_start"],
        "video_requested_end": window["clip_end"],
        "video_query_requested_at": now,
    }})
    if existing_download:
        if existing_download.get("status") == "pending":
            await commands.update_one(
                {"_id": existing_download["_id"], "status": "pending"},
                {"$set": {
                    "params.start_time": command_params["start_time"],
                    "params.end_time": command_params["end_time"],
                    "params.event_start": command_params["event_start"],
                    "params.event_end": command_params["event_end"],
                    "params.event_duration_seconds": command_params["event_duration_seconds"],
                    "params.captured_event_duration_seconds": command_params["captured_event_duration_seconds"],
                    "params.clip_duration_seconds": command_params["clip_duration_seconds"],
                }},
            )
            logger.info("[avs-ia] adjusted pending 0x9206 to final alert window alert=%s clip=%.3fs", alert_id, window["clip_duration_seconds"])
        else:
            logger.info("[avs-ia] event video download already sent/completed alert=%s terminal=%s", alert_id, terminal_id)
        return existing_download
    not_before = now + timedelta(seconds=max(0, int(not_before_delay_seconds)))
    if existing_query:
        if existing_query.get("status") == "pending":
            await commands.update_one(
                {"_id": existing_query["_id"], "status": "pending"},
                {"$set": {"params": command_params, "not_before": not_before, "updated_at": now}},
            )
            logger.info(
                "[avs-ia] updated pending alert clip query alert=%s terminal=%s clip=%.3fs dispatch_in=%ss",
                alert_id, terminal_id, window["clip_duration_seconds"], max(0, int(not_before_delay_seconds)),
            )
        else:
            logger.info("[avs-ia] event video query already sent alert=%s terminal=%s", alert_id, terminal_id)
        return existing_query
    await commands.insert_one({
        "terminal_id": terminal_id,
        "internal_device_id": media_uuid,
        "cmd": "query_media",
        "params": command_params,
        "status": "pending",
        "created_at": now,
        "not_before": not_before,
        "created_by": created_by,
    })
    logger.info(
        "[avs-ia] event clip queued alert=%s terminal=%s channel=%s event_duration=%.3fs captured_event=%.3fs clip=%.3fs range=%s..%s dispatch_in=%ss",
        alert_id, terminal_id, channel, window["duration_seconds"],
        window["captured_event_duration_seconds"], window["clip_duration_seconds"],
        window["clip_start"].isoformat(), window["clip_end"].isoformat(),
        max(0, int(not_before_delay_seconds)),
    )
    return command_params

async def _queue_event_evidence(db, terminal_id: str, alert_id: str, event_time_value: Any, now: datetime, channel: int = 2) -> None:
    """Queue a photo and a default six-second clip for punctual 0x0200 alarms."""
    from bson import ObjectId

    event_time = _event_time_utc(event_time_value) or now
    terminal_scope = await db.avs_ia_terminals.find_one(
        {"terminal_id": terminal_id},
        {"_id": 0, "tenant_id": 1, "empresa_id": 1, "internal_device_id": 1},
    ) or {}
    await db.avs_ia_alertas.update_one(
        {"_id": ObjectId(str(alert_id))},
        {"$set": {
            "internal_device_id": terminal_scope.get("internal_device_id"),
            "tenant_id": terminal_scope.get("tenant_id"),
            "empresa_id": terminal_scope.get("empresa_id"),
            "evidence_required": True,
            "evidence_channel": int(channel),
            "photo_status": "capture_pending",
            "video_pre_event_seconds": 2,
            "video_post_event_seconds": 2,
            "video_event_duration_seconds": 6,
        }},
    )
    await db["avs_ia_commands_pending"].insert_one({
        "terminal_id": terminal_id,
        "internal_device_id": terminal_scope.get("internal_device_id"),
        "cmd": "capture_photo",
        "params": {"alert_id": str(alert_id), "channel": int(channel)},
        "status": "pending",
        "created_at": now,
        "not_before": now,
        "created_by": "avs_ia_event_auto_capture",
    })
    await _queue_event_video_query(
        db, terminal_id, alert_id, event_time, event_time + timedelta(seconds=6),
        now=now, channel=channel, default_duration_seconds=6,
    )
    logger.info("[avs-ia] mandatory photo+dynamic video queued alert=%s terminal=%s channel=%s",
                alert_id, terminal_id, channel)


async def _handle_frame(db, writer: asyncio.StreamWriter, frame: bytes, parsed_override: Optional[dict] = None) -> None:
    """Decodifica una trama completa (ya des-enmarcada entre 0x7e) y
    responde según `msg_id`. Persiste GPS en Mongo.

    Resolución del `terminal_id` canónico:
      - El header JT808-2013 lleva 6 bytes BCD como "Terminal Phone".
      - Algunas cámaras (Streamax AD Plus confirmado) envían ese campo
        en CEROS y el ID real va en el body del 0x0100 (7 bytes ASCII).
      - Por eso mantenemos dos niveles:
          header_terminal_id : lo que llega en el header (puede ser "000000000000")
          resolved_id        : el ID "verdadero" para persistencia / panel.
      - Cuando llega 0x0100 con BCD en ceros, extraemos el ID del body
        y lo bindeamos a esta conexión (via `writer._avs_ia_resolved_id`).
      - Todos los msg siguientes de este writer reutilizan ese resolved_id.
    """
    parsed = parsed_override or parse_packet(frame)
    if not parsed:
        logger.warning("Trama inválida (checksum o tamaño)")
        return

    msg_id = parsed["msg_id"]
    header_terminal_id = parsed["terminal_id"]
    term_bcd = parsed["terminal_bcd"]
    client_seq = parsed["seq_num"]

    # Resolver terminal_id definitivo para esta conexión
    resolved_id = getattr(writer, "_avs_ia_resolved_id", None)
    if not resolved_id:
        resolved_id = header_terminal_id if header_terminal_id != "000000000000" else None

    peer = writer.get_extra_info("peername")
    # NORMALIZACIÓN CRÍTICA: Railway (y muchos proxys Linux) exponen el
    # socket TCP como IPv6 dual-stack, así que peer[0] puede llegar como
    # "::ffff:100.64.0.1" en lugar de "100.64.0.1". Si guardamos uno en
    # Mongo y matcheamos con el otro, el lookup por peer_ip nunca
    # encuentra a la cámara. Normalizamos a la forma IPv4 pura siempre
    # que sea un mapped-address.
    if peer:
        _p0 = peer[0]
        if isinstance(_p0, str) and _p0.startswith("::ffff:"):
            peer = (_p0[len("::ffff:"):],) + peer[1:]
    server_seq = _next_server_seq(resolved_id or header_terminal_id)

    # ── Registro ────────────────────────────────────────────────────────
    if msg_id == 0x0100:
        # 1) Responder al dispositivo con el term_bcd que ÉL nos envió
        resp = build_register_ack(term_bcd, server_seq, client_seq, auth_code="123456")
        writer.write(resp)
        await writer.drain()

        # 2) Extraer el terminal_id REAL del body del Register
        body = parsed.get("body", b"") or b""
        register_info = _parse_register_body(body)
        real_id = register_info.get("resolved_terminal_id")
        if real_id:
            resolved_id = real_id
        elif header_terminal_id != "000000000000":
            resolved_id = header_terminal_id
        # Si todavía no hay id, usamos un marcador "unknown-<peer>" como
        # último recurso para no mezclar con otros terminales ceros.
        if not resolved_id:
            resolved_id = f"unknown-{peer[0]}-{peer[1]}" if peer else "unknown"
        # Bindear a la conexión y al mapa global
        writer._avs_ia_resolved_id = resolved_id  # type: ignore[attr-defined]
        # IMPORTANTE: también guardamos el term_bcd ORIGINAL del header
        # del DVR. Los mensajes que le mandemos (0x9101, 0x9102, 0x8107,
        # 0x8103, etc.) deben llevar ese mismo BCD en el header, porque
        # el DVR lo usa como "su propia dirección". Con ICCID / ID de
        # 20 dígitos no podemos convertirlo a 6 bytes BCD.
        writer._avs_ia_header_bcd = term_bcd  # type: ignore[attr-defined]
        writer._avs_ia_protocol = parsed.get("protocol") or "JT808-2013"  # type: ignore[attr-defined]
        active_connections[resolved_id] = writer
        # Cache peer_ip → canonical: imprescindible para que reconexiones
        # cortas con 0x0B12 (sin pasar por 0x0100) se asocien al mismo id.
        if peer and peer[0] and not resolved_id.startswith("unknown-"):
            _peer_ip_to_canonical[peer[0]] = resolved_id

        # 3) Upsert del modelo canónico — NUNCA pisar con nulos/ceros
        set_fields: Dict[str, Any] = {
            "terminal_id": resolved_id,
            "header_terminal_bcd": header_terminal_id,
            "last_register_at": datetime.now(timezone.utc),
            "last_seen_at": datetime.now(timezone.utc),
            "last_peer": f"{peer[0]}:{peer[1]}" if peer else None,
            "peer_ip": peer[0] if peer else None,
            "manufacturer": register_info.get("manufacturer") or "Unknown",
            "model": register_info.get("model") or "Unknown",
            "protocol": parsed.get("protocol") or "JT808-2013",
            "connection_status": "online",
        }
        # Campos opcionales: solo escribir si vienen con valor
        for k_src, k_dst in (
            ("vehicle_plate", "vehicle_plate"),
            ("serial_number", "serial_number"),
            ("province", "province_code"),
            ("city", "city_code"),
        ):
            v = register_info.get(k_src)
            if v:
                set_fields[k_dst] = v

        try:
            await db.avs_ia_terminals.update_one(
                {"terminal_id": resolved_id},
                {
                    "$set": set_fields,
                    "$setOnInsert": {
                        "first_seen_at": datetime.now(timezone.utc),
                        "internal_device_id": str(uuid.uuid4()),  # UUID v4 independiente del ICCID
                    },
                },
                upsert=True,
            )
        except Exception:
            logger.exception("Mongo upsert avs_ia_terminals (0x0100) falló")

        # Si el DVR ya estaba asignado antes de habilitar el saludo,
        # la reconexión JT808 también debe crear la orden diaria pendiente.
        # Esto evita depender de volver a guardar manualmente la ficha.
        try:
            assigned = await db.avs_ia_terminals.find_one(
                {
                    "terminal_id": resolved_id,
                    "$or": [
                        {"tenant_id": {"$nin": [None, ""]}},
                        {"empresa_id": {"$nin": [None, ""]}},
                    ],
                    "driver_name": {"$nin": [None, ""]},
                    "enabled": {"$ne": False},
                    "deleted_at": None,
                    "superseded_by": {"$in": [None, ""]},
                },
                {"_id": 0, "driver_name": 1, "internal_device_id": 1},
            )
            driver_name = str((assigned or {}).get("driver_name") or "").strip()
            if not assigned:
                logger.info(
                    "[avs-ia][welcome] skip: DVR sin asignación válida terminal=%s msg_id=0x%04X",
                    resolved_id, msg_id,
                )
            elif not driver_name:
                logger.info(
                    "[avs-ia][welcome] skip: DVR asignado sin driver_name terminal=%s msg_id=0x%04X",
                    resolved_id, msg_id,
                )
            if driver_name:
                offset_hours = int(os.environ.get("AVS_IA_DEVICE_TIMEZONE_OFFSET_HOURS", "-6"))
                local_day = datetime.now(timezone.utc).astimezone(
                    timezone(timedelta(hours=offset_hours))
                ).strftime("%Y-%m-%d")
                welcome_text = (
                    f"¡Hola, {driver_name}! Vamos por un excelente y seguro día. "
                    "¡Alguien especial nos espera en casa!"
                )
                welcome_result = await db["avs_ia_commands_pending"].update_one(
                    {"terminal_id": resolved_id, "internal_device_id": assigned.get("internal_device_id"),
                     "cmd": "welcome_tts", "welcome_date": local_day},
                    {"$setOnInsert": {
                        "terminal_id": resolved_id,
                        "internal_device_id": assigned.get("internal_device_id"),
                        "cmd": "welcome_tts",
                        "welcome_date": local_day,
                        "params": {"text": welcome_text, "flag": 0x08, "driver_name": driver_name},
                        "status": "pending",
                        "created_at": datetime.now(timezone.utc),
                        "created_by": "jt808_reconnect",
                    }},
                    upsert=True,
                )
                logger.info(
                    "[avs-ia][welcome] reconnect terminal=%s driver=%s date=%s queued=%s",
                    resolved_id, driver_name, local_day, bool(welcome_result.upserted_id),
                )
        except Exception:
            logger.exception("[avs-ia][welcome] No se pudo preparar saludo en reconexión terminal=%s", resolved_id)

        print(
            f"[avs-ia] → resolved_id={resolved_id} "
            f"(header_bcd={header_terminal_id}, manuf={register_info.get('manufacturer')}, "
            f"model={register_info.get('model')}, plate={register_info.get('vehicle_plate')}) "
            f"0x8100 OK"
        )

        # 4) Pedir al terminal su Terminal Property (0x8107) para obtener
        # ICCID + IMEI + firmware/hardware real SIN que el operador haya
        # tenido que configurar Veyes. La cámara responderá con 0x0107 y
        # ahí binqueamos la identidad definitiva en `avs_ia_terminals`.
        try:
            q_seq = _next_server_seq(resolved_id or "0")
            writer.write(build_query_property(term_bcd, q_seq))
            await writer.drain()
            writer._avs_ia_queried_prop = True  # type: ignore[attr-defined]
            writer._avs_ia_prop_query_at = datetime.now(timezone.utc).timestamp()  # type: ignore[attr-defined]
            logger.info(f"[avs-ia] → 0x8107 Query Terminal Property enviado a {resolved_id}")
        except Exception:
            logger.exception(f"Error enviando 0x8107 a {resolved_id}")

        # N9 Pro low-latency tuning: query ONLY the specified JT808 parameter
        # 0x0077 using 0x8106 (0x8104 has an empty body and is query-all).
        # The 0x0104 response is used to preserve all channel values before
        # a narrowly-scoped channel-2 GOP update is considered.
        if str(resolved_id).lstrip("0") == "88127000001" and not getattr(writer, "_avs_ia_n9_gop_query_sent", False):
            try:
                q_seq = _next_server_seq(resolved_id)
                q_body = bytes([1]) + struct.pack(">I", 0x00000077)
                writer.write(build_packet(0x8106, term_bcd, q_seq, q_body))
                await writer.drain()
                writer._avs_ia_n9_gop_query_sent = True  # type: ignore[attr-defined]
                writer._avs_ia_n9_gop_query_seq = q_seq  # type: ignore[attr-defined]
                logger.info("[avs-ia][n9-gop] read-only 0x8106 specified-parameter query 0x0077 sent terminal=%s seq=%s", resolved_id, q_seq)
            except Exception:
                logger.exception("[avs-ia][n9-gop] failed sending 0x0077 parameter query terminal=%s", resolved_id)
        return

    # ── Respuesta a Query Parameters (0x0104) ─────────────────────────
    if msg_id == 0x0104:
        body = parsed.get("body", b"") or b""
        diagnostic = parse_parameter_query_response(body)
        try:
            resp = build_general_ack(term_bcd, server_seq, client_seq, msg_id)
            writer.write(resp)
            await writer.drain()
        except Exception:
            logger.exception("No se pudo enviar ACK de 0x0104")
        iccid = getattr(writer, "_avs_ia_iccid", None)
        doc = {
            "kind": "jt808_0x0104_parameter_query",
            "iccid": iccid,
            "peer": f"{peer[0]}:{peer[1]}" if peer else None,
            "received_at": datetime.now(timezone.utc),
            "raw_body_hex": body.hex(),
            "diagnostic": diagnostic,
            "query_seq": getattr(writer, "_avs_ia_8104_seq", None),
            "handler_version": HANDLER_VERSION,
        }
        try:
            await db["avs_ia_identity_diagnostics"].insert_one(doc)
        except Exception:
            logger.exception("No se pudo guardar diagnóstico JT808 0x0104")
        logger.info("[avs-ia][identity-diag] 0x0104 iccid=%s response_seq=%s params=%s errors=%s raw=%s",
                    iccid or "unknown", diagnostic.get("response_seq"),
                    diagnostic.get("parsed_count"), diagnostic.get("parse_errors"), body.hex())

        # Apply a channel-2-only GOP reduction on the verified N9 Pro.
        # JT/T 1078 table 6 defines 0x0077 as count + 21-byte entries;
        # offsets: channel=0, mode=1, resolution=2, GOP WORD=3..4,
        # real-time target FPS=5. Preserve every other byte. Target 0.5s GOP.
        expected_seq = getattr(writer, "_avs_ia_n9_gop_query_seq", None)
        response_seq = diagnostic.get("response_seq")
        if (str(getattr(writer, "_avs_ia_resolved_id", "")).lstrip("0") == "88127000001"
                and expected_seq is not None and response_seq == expected_seq
                and not getattr(writer, "_avs_ia_n9_gop_tune_sent", False)):
            param = next((p for p in diagnostic.get("parameters", []) if p.get("id") == 0x00000077), None)
            raw_hex = str((param or {}).get("raw_hex") or "")
            try:
                value = bytearray.fromhex(raw_hex)
                if not value or len(value) != 1 + int(value[0]) * 21:
                    raise ValueError("0x0077 payload length does not match channel count")
                channel_entry = None
                for entry_index in range(int(value[0])):
                    start = 1 + entry_index * 21
                    if value[start] == 2:  # logical channel 2 only
                        channel_entry = start
                        break
                if channel_entry is None:
                    raise ValueError("0x0077 response contains no logical channel 2")
                current_gop = int.from_bytes(value[channel_entry + 3:channel_entry + 5], "big")
                target_fps = int(value[channel_entry + 5])
                if not 1 <= target_fps <= 120:
                    raise ValueError(f"invalid reported real-time FPS for channel 2: {target_fps}")
                target_gop = max(1, target_fps // 2)  # approximately 0.5 second
                if current_gop <= target_gop:
                    logger.info("[avs-ia][n9-gop] channel2 GOP already <= half-second target; current=%s fps=%s target=%s",
                                current_gop, target_fps, target_gop)
                else:
                    value[channel_entry + 3:channel_entry + 5] = target_gop.to_bytes(2, "big")
                    param_body = bytes([1]) + struct.pack(">I", 0x00000077) + bytes([len(value)]) + bytes(value)
                    set_seq = _next_server_seq(getattr(writer, "_avs_ia_resolved_id", "88127000001"))
                    writer.write(build_packet(0x8103, term_bcd, set_seq, param_body))
                    await writer.drain()
                    writer._avs_ia_n9_gop_tune_sent = True  # type: ignore[attr-defined]
                    writer._avs_ia_n9_gop_tune_seq = set_seq  # type: ignore[attr-defined]
                    logger.warning("[avs-ia][n9-gop] sent channel2-only 0x8103: GOP %s -> %s frames (~0.5s at %sfps), preserved other 0x0077 fields seq=%s",
                                   current_gop, target_gop, target_fps, set_seq)
            except Exception as tune_error:
                logger.warning("[avs-ia][n9-gop] no parameter write; cannot safely preserve channel config: %s raw=%s",
                               tune_error, raw_hex)
        return

    # ── Respuesta a Query Terminal Property (0x0107) ────────────────────
    if msg_id == 0x0107:
        # ACK estándar primero para que el DVR no reintente
        try:
            resp = build_general_ack(term_bcd, server_seq, client_seq, msg_id)
            writer.write(resp)
            await writer.drain()
        except Exception:
            pass

        body = parsed.get("body", b"") or b""
        prop = parse_terminal_property(body)
        logger.info(f"[avs-ia] ← 0x0107 props={prop}")
        writer._avs_ia_iccid = prop.get("iccid") or None  # type: ignore[attr-defined]
        # Preserve exact property payload for later identity/serial analysis.
        try:
            await db["avs_ia_identity_diagnostics"].insert_one({
                "kind": "jt808_0x0107_terminal_property",
                "iccid": prop.get("iccid"),
                "peer": f"{peer[0]}:{peer[1]}" if peer else None,
                "received_at": datetime.now(timezone.utc),
                "raw_body_hex": body.hex(),
                "parsed": prop,
                "handler_version": HANDLER_VERSION,
            })
        except Exception:
            logger.exception("No se pudo guardar diagnóstico JT808 0x0107")

        iccid = str(prop.get("iccid") or "").strip()
        property_terminal_id = str(prop.get("terminal_id") or "").strip()
        old_id = getattr(writer, "_avs_ia_resolved_id", None)

        def _valid_terminal_identity(value: Any) -> bool:
            candidate = str(value or "").strip()
            return bool(3 <= len(candidate) <= 20
                        and re.fullmatch(r"[A-Za-z0-9_-]+", candidate)
                        and candidate.strip("0")
                        and not re.fullmatch(r"(?i)(unknown|pro|none|null)", candidate)
                        and not candidate.startswith("unknown-"))

        # Priority is device-supplied Terminal ID (0x0100/0x0107), then
        # ICCID only when no usable terminal identifier exists.
        new_id = property_terminal_id if _valid_terminal_identity(property_terminal_id) else None
        if not new_id and _valid_terminal_identity(old_id):
            new_id = old_id
        if not new_id and re.fullmatch(r"\d{18,22}", iccid) and iccid != "0" * len(iccid):
            new_id = iccid
        existing_terminal_identity = await db.avs_ia_terminals.find_one(
            {"terminal_id": old_id}, {"_id": 0, "internal_device_id": 1, "dvr_id": 1}
        ) if old_id else None
        fallback_internal_id = str((existing_terminal_identity or {}).get("internal_device_id") or uuid.uuid4())
        # 0x0107 solo informa ICCID/propiedades: NO crea DVR ni DVR_ID.
        # La identidad pública se genera en el alta autenticada, después de
        # validar y reclamar la ICCID.
        physical_internal_device_id = fallback_internal_id
        physical_dvr_id = str((existing_terminal_identity or {}).get("dvr_id") or "")

        if new_id:
            # Rechazar ICCID ya reclamado por otro DVR activo. Nunca fusionar
            # dos registros ni mover su historial por coincidencia de SIM.
            conflict = await db.avs_ia_terminals.find_one(
                {
                    "$or": [{"iccid": iccid}, {"terminal_id": iccid}],
                    "deleted_at": None,
                    "superseded_by": {"$exists": False},
                    "terminal_id": {"$ne": new_id},
                },
                {"_id": 0, "terminal_id": 1, "internal_device_id": 1, "tenant_id": 1},
            )
            if conflict:
                logger.error(
                    "[avs-ia][identity] ICCID REJECTED duplicate_active_iccid=%s existing_terminal=%s new_terminal=%s",
                    iccid, conflict.get("terminal_id"), new_id,
                )
                return

        if new_id and old_id and new_id != old_id:
            # Re-bindear la conexión con la identidad real
            try:
                active_connections.pop(old_id, None)
            except Exception:
                pass
            writer._avs_ia_resolved_id = new_id  # type: ignore[attr-defined]
            active_connections[new_id] = writer

            # Alimentamos el cache peer_ip → canonical para re-usar en
            # TCPs cortos (0x0B12) futuros desde la misma IP sin esperar
            # otro ciclo de register/0x8107.
            try:
                if peer and peer[0]:
                    _peer_ip_to_canonical[peer[0]] = new_id
            except Exception:
                pass

            # Migración de documentos: si había un doc "unknown-..." en
            # Mongo, lo marcamos como obsoleto y arrancamos uno nuevo
            # con la identidad real. NUNCA pisamos docs con identidad.
            try:
                if old_id.startswith("unknown-"):
                    await db.avs_ia_terminals.update_one(
                        {"terminal_id": old_id},
                        {"$set": {"superseded_by": new_id, "connection_status": "offline"}},
                    )
                    # Backfill: re-etiquetar alertas y telemetría que
                    # quedaron bajo el id provisional "unknown-..." para
                    # que aparezcan asociadas a la cámara real en el
                    # panel. Solo tocamos docs del mismo unknown-id, así
                    # nunca mezclamos entre cámaras distintas.
                    try:
                        res_al = await db.avs_ia_alertas.update_many(
                            {"terminal_id": old_id},
                            {
                                "$set": {
                                    "ignored_pre_assignment": True,
                                    "ignored_reason": "event_received_before_dvr_identity_and_assignment",
                                    "ignored_at": datetime.now(timezone.utc),
                                    "migrated_from": old_id,
                                },
                                "$unset": {"tenant_id": "", "empresa_id": "", "cliente_id": ""},
                            },
                        )
                        res_tm = await db.telemetry.update_many(
                            {"terminal_id": old_id},
                            {"$set": {
                                "ignored_pre_assignment": True,
                                "ignored_reason": "event_received_before_dvr_identity_and_assignment",
                                "ignored_at": datetime.now(timezone.utc),
                                "migrated_from": old_id,
                            }},
                        )
                        logger.info(
                            f"[avs-ia] backfill unknown→{new_id}: "
                            f"alertas={res_al.modified_count} telemetría={res_tm.modified_count}"
                        )
                    except Exception:
                        logger.exception("Backfill de unknown→canonical falló")
            except Exception:
                logger.exception("Error marcando unknown doc superseded")

        # Upsert del doc canónico con todos los metadatos de fábrica
        canonical_id = new_id or old_id or "unknown"
        existing_canonical = await db.avs_ia_terminals.find_one(
            {"terminal_id": canonical_id}, {"_id": 1, "deleted_at": 1, "superseded_by": 1}
        )
        # Un DVR dado de baja no recupera su claim automáticamente al reconectar.
        # El claim solo se reactiva mediante el flujo explícito de nueva asignación.
        claim_active_now = bool(
            iccid and re.fullmatch(r"\d{18,22}", iccid)
            and not (existing_canonical or {}).get("deleted_at")
            and not (existing_canonical or {}).get("superseded_by")
        )
        set_fields: Dict[str, Any] = {
            "terminal_id": canonical_id,
            "last_seen_at": datetime.now(timezone.utc),
            "last_peer": f"{peer[0]}:{peer[1]}" if peer else None,
            "peer_ip": peer[0] if peer else None,
            "connection_status": "online",
            "iccid_claim_active": claim_active_now,
            "internal_device_id": physical_internal_device_id,
            "dvr_id": physical_dvr_id,
        }
        for src, dst in [
            ("iccid", "iccid"),
            ("manufacturer_id", "manufacturer"),
            ("terminal_model", "model"),
            ("terminal_id", "vendor_terminal_id"),
            ("terminal_type", "terminal_type"),
            ("hardware_version", "hardware_version"),
            ("firmware_version", "firmware_version"),
            ("gnss_property", "gnss_property"),
            ("comm_property", "comm_property"),
        ]:
            v = prop.get(src)
            if v not in (None, "", 0):
                set_fields[dst] = v
        try:
            await db.avs_ia_terminals.update_one(
                {"terminal_id": canonical_id},
                {
                    "$set": set_fields,
                    "$setOnInsert": {
                        "first_seen_at": datetime.now(timezone.utc),
                        "protocol": getattr(writer, "_avs_ia_protocol", parsed.get("protocol") or "JT808-2013"),
                    },
                },
                upsert=True,
            )
        except Exception:
            logger.exception("Mongo upsert 0x0107 falló")

        if claim_active_now and iccid:
            canonical_doc = await db.avs_ia_terminals.find_one(
                {"terminal_id": canonical_id},
                {"_id": 0, "internal_device_id": 1, "tenant_id": 1},
            )
            claim_ok = bool(canonical_doc) and await _claim_active_iccid(
                db, iccid, str((canonical_doc or {}).get("internal_device_id") or ""),
                canonical_id, str((canonical_doc or {}).get("tenant_id") or "") or None,
                datetime.now(timezone.utc),
            )
            if not claim_ok:
                await db.avs_ia_terminals.update_one(
                    {"terminal_id": canonical_id},
                    {"$set": {"iccid_claim_active": False}},
                )
                logger.error("[avs-ia][identity] ICCID registry denied claim iccid=%s terminal=%s", iccid, canonical_id)
                return

        print(
            f"[avs-ia] 🔖 identidad real → iccid={iccid or '-'} "
            f"fw={prop.get('firmware_version', '-')} hw={prop.get('hardware_version', '-')} "
            f"model={prop.get('terminal_model', '-')} manuf={prop.get('manufacturer_id', '-')}"
        )
        # Query all JT808 parameters (0x8104) once per TCP connection.
        # This is read-only; no terminal configuration is changed.
        if not getattr(writer, "_avs_ia_queried_8104", False):
            try:
                q_seq = _next_server_seq(canonical_id)
                writer.write(build_packet(0x8104, term_bcd, q_seq, b""))
                await writer.drain()
                writer._avs_ia_queried_8104 = True  # type: ignore[attr-defined]
                writer._avs_ia_8104_seq = q_seq  # type: ignore[attr-defined]
                logger.info("[avs-ia][identity-diag] -> 0x8104 query-all sent terminal=%s iccid=%s seq=%s",
                            canonical_id, iccid or "unknown", q_seq)
            except Exception:
                logger.exception("No se pudo enviar consulta JT808 0x8104")
        return

    # ── Para mensajes NO-Register: si no teníamos resolved_id, usamos el header
    if not resolved_id:
        resolved_id = header_terminal_id  # puede ser "000000000000"

    # Si todavía no hay id útil (header en ceros y nunca pasó por 0x0100),
    # intentamos re-vincular por peer_ip a una identidad conocida reciente
    # — esto resuelve el caso en que la cámara abre TCP corto para enviar
    # una alerta y cierra, sin reenviar 0x0100. Si no, caemos a un marcador
    # "unknown-<peer>" para tener AL MENOS una referencia en
    # active_connections y que el panel vea la cámara.
    # Condición de activación del lookup: activa si no tenemos id útil
    # O si el id actual es un marcador unknown-* (tenemos que reintentar
    # identificar cada frame hasta que la cámara pase por 0x0100/0x0107
    # o aparezca una canónica en Mongo que podamos adoptar).
    needs_resolution = (
        resolved_id == "000000000000"
        or not resolved_id
        or (isinstance(resolved_id, str) and resolved_id.startswith("unknown-"))
    )
    if needs_resolution:
        peer_ip = peer[0] if peer else None
        cached = _peer_ip_to_canonical.get(peer_ip) if peer_ip else None

        # debug_info se publica al final en el resolution_trace
        _lookup_debug: Dict[str, Any] = {
            "lookup_ran": True,
            "cached_hit": bool(cached),
            "previous_resolved_id": resolved_id,
        }

        if not cached:
            try:
                all_canonical_raw = [
                    d async for d in db.avs_ia_terminals.find(
                        {
                            "superseded_by": {"$exists": False},
                            "terminal_id": {"$not": {"$regex": "^(unknown-|000000)"}},
                        },
                        {"terminal_id": 1, "peer_ip": 1, "last_peer": 1, "_id": 0},
                    )
                ]
                _lookup_debug["raw_count"] = len(all_canonical_raw)
                _lookup_debug["raw_ids"] = [c.get("terminal_id") for c in all_canonical_raw]
                all_canonical = [
                    c for c in all_canonical_raw
                    if c.get("terminal_id") and len(c["terminal_id"]) >= 10
                ]
                _lookup_debug["filtered_count"] = len(all_canonical)
                _lookup_debug["filtered_ids"] = [c["terminal_id"] for c in all_canonical]
                if len(all_canonical) == 1:
                    cached = all_canonical[0]["terminal_id"]
                    if peer_ip:
                        _peer_ip_to_canonical[peer_ip] = cached
                    _lookup_debug["resolved_by"] = "single_canonical_in_db"
                    logger.info(
                        f"[avs-ia] 🎯 ÚNICA canónica en DB → {cached} "
                        f"(peer_ip={peer_ip}, header={header_terminal_id})"
                    )
                elif len(all_canonical) > 1:
                    for c in all_canonical:
                        c_ip = c.get("peer_ip") or (c.get("last_peer") or "").split(":")[0]
                        if c_ip and peer_ip and c_ip == peer_ip:
                            cached = c["terminal_id"]
                            _peer_ip_to_canonical[peer_ip] = cached
                            _lookup_debug["resolved_by"] = "peer_ip_match_multi"
                            break
                    if not cached:
                        _lookup_debug["resolved_by"] = "no_peer_match_multi_cam"
                else:
                    _lookup_debug["resolved_by"] = "no_canonical_in_db"
            except Exception as _e:
                _lookup_debug["resolved_by"] = f"exception: {type(_e).__name__}: {_e}"
                logger.exception("Lookup canónica en DB falló")
        else:
            _lookup_debug["resolved_by"] = "cache_hit"

        # Guardamos para el trace final
        try:
            writer._avs_ia_lookup_debug = _lookup_debug  # type: ignore[attr-defined]
        except Exception:
            pass

        if cached:
            # Si el writer estaba bajo un "unknown-*", lo migramos al
            # ICCID canónico: remove del unknown, agregamos al canonical.
            old_id = resolved_id
            if isinstance(old_id, str) and old_id.startswith("unknown-"):
                try:
                    if active_connections.get(old_id) is writer:
                        active_connections.pop(old_id, None)
                    logger.info(
                        f"[avs-ia] 🔄 re-bind writer {old_id} → {cached}"
                    )
                except Exception:
                    pass
            resolved_id = cached
        else:
            # Solo generamos un unknown-* NUEVO si todavía no teníamos
            # ninguno. Si ya veníamos con unknown-X-Y, lo conservamos.
            if not (isinstance(resolved_id, str) and resolved_id.startswith("unknown-")):
                resolved_id = f"unknown-{peer[0]}-{peer[1]}" if peer else "unknown"
            logger.warning(
                f"[avs-ia] ⚠ sin match, queda {resolved_id} — debug={_lookup_debug}"
            )

    # Asegurar binding de la conexión también cuando la cámara saltea 0x0100
    # (reconexiones con auth guardada). Pero NUNCA pisar un resolved_id válido
    # con "000000000000".
    if resolved_id != "000000000000":
        writer._avs_ia_resolved_id = resolved_id  # type: ignore[attr-defined]
        # Si aún no habíamos capturado el term_bcd del DVR en esta
        # conexión, lo guardamos ahora. En los 0x9101/0x9102 lo usamos
        # para que el header del paquete lleve el mismo BCD que el DVR
        # usa como propio.
        if not hasattr(writer, "_avs_ia_header_bcd"):
            writer._avs_ia_header_bcd = term_bcd  # type: ignore[attr-defined]
        active_connections[resolved_id] = writer
        # Si todavía es "unknown-*", lanzamos 0x8107 UNA vez para intentar
        # resolver la identidad real (ICCID/firmware) sin esperar a que
        # el DVR vuelva a pasar por 0x0100 o 0x0102.
        # El firmware Streamax puede no contestar al primer 0x8107.
        # Reintentamos mientras la conexión siga sin identidad, sin inundar:
        # máximo una consulta cada 30 segundos por socket.
        _prop_now = datetime.now(timezone.utc).timestamp()
        _prop_last = float(getattr(writer, "_avs_ia_prop_query_at", 0) or 0)
        if resolved_id.startswith("unknown-") and (_prop_now - _prop_last >= 30):
            try:
                q_seq = _next_server_seq(resolved_id)
                writer.write(build_query_property(term_bcd, q_seq))
                await writer.drain()
                writer._avs_ia_queried_prop = True  # type: ignore[attr-defined]
                writer._avs_ia_prop_query_at = _prop_now  # type: ignore[attr-defined]
                logger.info(f"[avs-ia] → 0x8107 retry (30s) a {resolved_id}")
            except Exception:
                logger.exception("Error reintentando 0x8107")

    terminal_id = resolved_id  # alias interno para el resto del handler

    # El Streamax puede mantener la sesión enviando únicamente heartbeat/GPS
    # sin repetir 0x0100. Para DVRs ya asignados, usar esos mensajes válidos
    # como disparador del saludo diario; nunca auto-registrar ni saludar equipos
    # sin empresa y conductor asignados.
    if msg_id in (0x0002, 0x0200):
        try:
            assigned = await db.avs_ia_terminals.find_one(
                {
                    "terminal_id": terminal_id,
                    "$or": [
                        {"tenant_id": {"$nin": [None, ""]}},
                        {"empresa_id": {"$nin": [None, ""]}},
                    ],
                    "driver_name": {"$nin": [None, ""]},
                    "enabled": {"$ne": False},
                    "deleted_at": None,
                    "superseded_by": {"$in": [None, ""]},
                },
                {"_id": 0, "driver_name": 1, "tenant_id": 1, "empresa_id": 1, "internal_device_id": 1},
            )
            driver_name = str((assigned or {}).get("driver_name") or "").strip()
            if driver_name:
                offset_hours = int(os.environ.get("AVS_IA_DEVICE_TIMEZONE_OFFSET_HOURS", "-6"))
                local_day = datetime.now(timezone.utc).astimezone(
                    timezone(timedelta(hours=offset_hours))
                ).strftime("%Y-%m-%d")
                welcome_text = (
                    f"¡Hola, {driver_name}! Vamos por un excelente y seguro día. "
                    "¡Alguien especial nos espera en casa!"
                )
                queued = await db["avs_ia_commands_pending"].update_one(
                    {"terminal_id": terminal_id, "internal_device_id": assigned.get("internal_device_id"),
                     "cmd": "welcome_tts", "welcome_date": local_day},
                    {"$setOnInsert": {
                        "terminal_id": terminal_id,
                        "internal_device_id": assigned.get("internal_device_id"),
                        "cmd": "welcome_tts",
                        "welcome_date": local_day,
                        "params": {"text": welcome_text, "flag": 0x08, "driver_name": driver_name},
                        "status": "pending",
                        "created_at": datetime.now(timezone.utc),
                        "created_by": "jt808_heartbeat_or_gps",
                    }},
                    upsert=True,
                )
                if queued.upserted_id:
                    logger.info(
                        "[avs-ia][welcome] queued from msg_id=0x%04X terminal=%s driver=%s date=%s",
                        msg_id, terminal_id, driver_name, local_day,
                    )
        except Exception:
            logger.exception("[avs-ia][welcome] No se pudo encolar saludo desde msg_id=0x%04X terminal=%s",
                             msg_id, terminal_id)
    print(f"[avs-ia] ← terminal={terminal_id} msg_id=0x{msg_id:04X} seq={client_seq} from {peer}")

    # TRACE INCONDICIONAL: escribimos la decisión del handler a Mongo
    # SIEMPRE, independientemente del camino tomado. Así nunca más
    # dudamos sobre qué hizo el handler en producción.
    # La colección usa un TTL index (2h) para que no crezca sin control,
    # sin tocar hard-delete en app code.
    try:
        _lu_dbg = getattr(writer, "_avs_ia_lookup_debug", None)
        await db["avs_ia_resolution_trace"].insert_one({
            "at": datetime.now(timezone.utc),
            "msg_id": f"0x{msg_id:04X}",
            "handler_version": HANDLER_VERSION,
            "peer_raw": str(writer.get_extra_info("peername")),
            "peer_normalized": [peer[0], peer[1]] if peer else None,
            "header_terminal_bcd": header_terminal_id,
            "final_resolved_id": resolved_id,
            "was_unknown_fallback": resolved_id.startswith("unknown-") if isinstance(resolved_id, str) else False,
            "cache_in_memory_keys": list(_peer_ip_to_canonical.keys()),
            "db_name": getattr(db, "name", "?"),
            "lookup_debug": _lu_dbg,
        })
    except Exception:
        logger.exception("No pude escribir resolution_trace")

    # JT/T 808 0x0805: response to the immediate camera capture command.
    if msg_id == 0x0805:
        body = parsed.get("body", b"") or b""
        if len(body) < 5:
            logger.warning("[avs-ia] 0x0805 too short terminal=%s", terminal_id)
            return
        command_seq = int.from_bytes(body[0:2], "big")
        result_code = body[2]
        media_count = int.from_bytes(body[3:5], "big")
        ids_raw = body[5:5 + media_count * 4]
        media_ids = [int.from_bytes(ids_raw[i:i + 4], "big") for i in range(0, len(ids_raw) - 3, 4)]
        writer.write(build_general_ack(term_bcd, server_seq, client_seq, msg_id))
        await writer.drain()
        # Sequence numbers are reused by the DVR after reconnects. Match only
        # the still-unacknowledged capture and prefer the newest command so an
        # old capture with the same JT808 sequence cannot steal this media ID.
        capture_terminal = await db.avs_ia_terminals.find_one(
            {"terminal_id": terminal_id}, {"_id": 0, "internal_device_id": 1}
        ) or {}
        capture_uuid = str(capture_terminal.get("internal_device_id") or "").strip()
        capture = await db["avs_ia_commands_pending"].find_one(
            {
                "terminal_id": terminal_id, "internal_device_id": capture_uuid,
                "cmd": "capture_photo", "jt_msg_id": "0x8801",
                "jt_seq": command_seq, "ack_status": "pending",
                "status": {"$in": ["sent", "acknowledged"]},
            },
            sort=[("created_at", -1)],
        ) if capture_uuid else None
        now = datetime.now(timezone.utc)
        if capture:
            await db["avs_ia_commands_pending"].update_one({"_id": capture["_id"]}, {"$set": {
                "ack_status": "acknowledged" if result_code == 0 else "rejected",
                "ack_result_code": result_code, "media_ids": media_ids, "ack_received_at": now,
                "status": "acknowledged" if result_code == 0 else "rejected",
            }})
            capture_alert_id = (capture.get("params") or {}).get("alert_id")
            if capture_alert_id and result_code != 0:
                try:
                    from bson import ObjectId
                    await db.avs_ia_alertas.update_one(
                        {"_id": ObjectId(str(capture_alert_id))},
                        {"$set": {"photo_status": "failed", "photo_error_code": result_code}},
                    )
                except Exception:
                    logger.exception("[avs-ia] Could not mark failed photo capture for alert=%s", capture_alert_id)
            for media_id in media_ids:
                await db["avs_ia_media_pending"].update_one(
                    {"terminal_id": terminal_id, "media_id": media_id, "internal_device_id": capture_uuid},
                    {"$set": {"terminal_id": terminal_id, "internal_device_id": capture_uuid,
                              "media_id": media_id,
                              "alert_id": (capture.get("params") or {}).get("alert_id"),
                              "capture_command_id": str(capture.get("_id")),
                              "status": "awaiting_upload", "created_at": now}},
                    upsert=True,
                )
                # 0x0805 only confirms that the camera created the media ID.
                # Explicitly request that stored image with JT/T 808-2019 0x8805.
                try:
                    upload_cmd = await send_stored_media_upload_cmd(
                        terminal_id=terminal_id, media_id=media_id, delete_flag=0
                    )
                    await db["avs_ia_media_pending"].update_one(
                        {"terminal_id": terminal_id, "media_id": media_id, "internal_device_id": capture_uuid},
                        {"$set": {"upload_request_seq": upload_cmd["seq"],
                                  "upload_request_status": "sent",
                                  "upload_requested_at": now}},
                    )
                    logger.info("[avs-ia] -> JT808 0x8805 request stored media terminal=%s media_id=%s seq=%s",
                                terminal_id, media_id, upload_cmd["seq"])
                except Exception as exc:
                    await db["avs_ia_media_pending"].update_one(
                        {"terminal_id": terminal_id, "media_id": media_id, "internal_device_id": capture_uuid},
                        {"$set": {"status": "upload_request_failed",
                                  "last_error": str(exc), "last_error_at": now}},
                    )
                    logger.exception("[avs-ia] Could not request stored media terminal=%s media_id=%s",
                                     terminal_id, media_id)
        logger.info("[avs-ia] <- 0x0805 terminal=%s request_seq=%s result=%s media_ids=%s",
                    terminal_id, command_seq, result_code, media_ids)
        return

    # JT/T 808 0x0800: multimedia metadata announcement.
    if msg_id == 0x0800:
        body = parsed.get("body", b"") or b""
        if len(body) < 8:
            logger.warning("[avs-ia] 0x0800 too short terminal=%s", terminal_id)
            return
        media_id = int.from_bytes(body[0:4], "big")
        media_terminal = await db.avs_ia_terminals.find_one(
            {"terminal_id": terminal_id},
            {"_id": 0, "internal_device_id": 1},
        ) or {}
        media_uuid = str(media_terminal.get("internal_device_id") or "").strip()
        if not media_uuid:
            logger.warning("[avs-ia] 0x0800 withheld: terminal has no immutable identity terminal=%s media_id=%s",
                           terminal_id, media_id)
            writer.write(build_general_ack(term_bcd, server_seq, client_seq, msg_id))
            await writer.drain()
            return
        meta = {"media_type": body[4], "media_format": body[5],
                "event_code": body[6], "channel": body[7],
                "metadata_received_at": datetime.now(timezone.utc)}
        await db["avs_ia_media_pending"].update_one(
            {"terminal_id": terminal_id, "media_id": media_id, "internal_device_id": media_uuid},
            {"$set": {"terminal_id": terminal_id, "media_id": media_id,
                      "internal_device_id": media_uuid, **meta},
             "$setOnInsert": {"status": "metadata_received"}},
            upsert=True,
        )
        writer.write(build_general_ack(term_bcd, server_seq, client_seq, msg_id))
        await writer.drain()
        logger.info("[avs-ia] <- 0x0800 terminal=%s media_id=%s type=%s format=%s channel=%s",
                    terminal_id, media_id, body[4], body[5], body[7])
        return

    # JT/T 808 0x0801: media bytes. The connection-level reassembler runs before this handler.
    if msg_id == 0x0801:
        body = parsed.get("body", b"") or b""
        if len(body) <= 36:
            logger.warning("[avs-ia] 0x0801 has no media payload terminal=%s len=%s", terminal_id, len(body))
            return
        media_id = int.from_bytes(body[0:4], "big")
        media_type, media_format, event_code, channel = body[4:8]
        payload = body[36:]
        mime_map = {
            0: "image/jpeg", 1: "image/tiff", 2: "audio/mpeg", 3: "audio/wav",
            4: "video/x-ms-wmv", 5: "video/x-msvideo", 6: "video/mp4",
        }
        content_type = mime_map.get(media_format, "application/octet-stream")
        media_kind = "photo" if media_type == 0 else ("video" if media_type in (2, 3) else "other")
        terminal_doc = await db.avs_ia_terminals.find_one({"terminal_id": terminal_id}) or {}
        media_uuid = str(terminal_doc.get("internal_device_id") or "").strip()
        if not media_uuid:
            logger.error("[avs-ia] media withheld: terminal has no immutable identity terminal=%s media_id=%s",
                         terminal_id, media_id)
            return
        # A fragmented 0x0801 can begin before a legitimate SIM-history
        # consolidation changes the terminal's canonical internal_device_id.
        # Keep the assembled UUID as a signal, but decide only after verifying
        # that BOTH the media-pending record and linked alert belong to the
        # terminal's currently assigned immutable identity.
        assembled_uuid = str(parsed.get("internal_device_id") or "").strip()
        pending = await db["avs_ia_media_pending"].find_one(
            {"terminal_id": terminal_id, "media_id": media_id, "internal_device_id": media_uuid}
        )
        if not pending:
            recent_capture = await db["avs_ia_commands_pending"].find_one(
                {"terminal_id": terminal_id, "internal_device_id": media_uuid,
                 "cmd": "capture_photo", "status": {"$in": ["sent", "acknowledged"]},
                 "created_at": {"$gte": datetime.now(timezone.utc) - timedelta(minutes=5)}},
                sort=[("created_at", -1)],
            )
            if recent_capture:
                pending = {
                    "terminal_id": terminal_id,
                    "internal_device_id": media_uuid,
                    "media_id": media_id,
                    "alert_id": (recent_capture.get("params") or {}).get("alert_id"),
                    "capture_command_id": str(recent_capture.get("_id")),
                }
                await db["avs_ia_media_pending"].update_one(
                    {"terminal_id": terminal_id, "media_id": media_id, "internal_device_id": media_uuid},
                    {"$set": {**pending, "status": "upload_received"}},
                    upsert=True,
                )
        alert_id = (pending or {}).get("alert_id")
        alert = None
        if alert_id:
            try:
                from bson import ObjectId
                alert = await db.avs_ia_alertas.find_one({"_id": ObjectId(str(alert_id))})
            except Exception:
                alert = None
        alert_uuid = str((alert or {}).get("internal_device_id") or "").strip()
        if assembled_uuid and assembled_uuid != media_uuid:
            # Permit only the stale assembly marker case where the current
            # media_id is explicitly pending for this identity and its linked
            # alert independently confirms the same identity. Otherwise keep
            # the original cross-device evidence protection.
            pending_uuid = str((pending or {}).get("internal_device_id") or "").strip()
            if pending_uuid != media_uuid or not alert or alert_uuid != media_uuid:
                logger.error(
                    "[avs-ia] media withheld: stale fragment identity not corroborated by current pending+alert "
                    "terminal=%s media_id=%s",
                    terminal_id, media_id,
                )
                return
            logger.warning(
                "[avs-ia] accepted reassembled media after verified identity consolidation "
                "terminal=%s media_id=%s",
                terminal_id, media_id,
            )
        if alert and not alert_uuid:
            await db["avs_ia_media_pending"].update_one(
                {"terminal_id": terminal_id, "media_id": media_id, "internal_device_id": media_uuid},
                {"$set": {"status": "identity_unverified",
                          "last_error": "linked_alert_missing_internal_device_id",
                          "last_received_at": datetime.now(timezone.utc)}},
                upsert=True,
            )
            logger.error("[avs-ia] media withheld: linked alert has no immutable identity terminal=%s media_id=%s alert=%s",
                         terminal_id, media_id, alert_id)
            return
        if alert and alert_uuid != media_uuid:
            await db["avs_ia_media_pending"].update_one(
                {"terminal_id": terminal_id, "media_id": media_id, "internal_device_id": media_uuid},
                {"$set": {"status": "identity_mismatch",
                          "last_error": "alert_belongs_to_previous_dvr_identity",
                          "last_received_at": datetime.now(timezone.utc)}},
                upsert=True,
            )
            logger.error("[avs-ia] media withheld: alert identity mismatch terminal=%s media_id=%s alert=%s",
                         terminal_id, media_id, alert_id)
            return
        company_id = str((alert or {}).get("empresa_id") or terminal_doc.get("empresa_id") or "")
        tenant_id = str((alert or {}).get("tenant_id") or terminal_doc.get("tenant_id") or "")
        if not tenant_id or not company_id:
            await db["avs_ia_media_pending"].update_one(
                {"terminal_id": terminal_id, "media_id": media_id, "internal_device_id": media_uuid},
                {"$set": {"status": "awaiting_assignment",
                          "last_error": "terminal_tenant_or_company_not_assigned",
                          "last_received_at": datetime.now(timezone.utc)}},
                upsert=True,
            )
            logger.error("[avs-ia] media withheld: terminal has no tenant/company assignment terminal=%s media_id=%s", terminal_id, media_id)
            return
        if not alert_id or not alert:
            await db["avs_ia_media_pending"].update_one(
                {"terminal_id": terminal_id, "media_id": media_id, "internal_device_id": media_uuid},
                {"$set": {"status": "awaiting_alert_link",
                          "last_error": "media_not_correlated_to_an_alert",
                          "last_received_at": datetime.now(timezone.utc)}},
                upsert=True,
            )
            logger.error("[avs-ia] media withheld: no matching alert terminal=%s media_id=%s", terminal_id, media_id)
            return
        safe = lambda value: re.sub(r"[^A-Za-z0-9_.-]+", "-", str(value or "x")).strip("-") or "x"
        now = datetime.now(timezone.utc)
        try:
            device_dt = datetime.strptime("".join(f"{(b >> 4) & 15}{b & 15}" for b in body[30:36]), "%y%m%d%H%M%S").replace(tzinfo=timezone.utc)
        except Exception:
            device_dt = now
        date_part = device_dt.strftime("%Y-%m-%d")
        ext = {
            "image/jpeg": "jpg", "image/tiff": "tif", "video/x-ms-wmv": "wmv",
            "video/x-msvideo": "avi", "video/mp4": "mp4", "audio/mpeg": "mp3", "audio/wav": "wav",
        }.get(content_type, "bin")
        filename = ("foto." + ext if media_kind == "photo" else
                    _event_video_filename(alert, device_dt) if media_kind == "video" else "media_" + ext)
        alert_folder = safe(alert_id or ("unassigned-" + str(media_id)))
        key = (f"SentinelX/{safe(tenant_id)}/{safe(company_id)}/AVS_IA/{safe(terminal_id)}/"
               f"{date_part}/{alert_folder}/{filename}")
        try:
            stored = await avs_storage.put_bytes(key, payload, content_type=content_type, metadata={
                "tenant_id": tenant_id, "empresa_id": company_id, "terminal_id": terminal_id,
                "alert_id": alert_id or "", "media_id": media_id, "source": "jt808_0x0801",
            })
            evidence_entry = {"kind": media_kind, "key": stored["key"],
                              "content_type": content_type, "size": stored["size"],
                              "media_id": media_id, "uploaded_at": now, "source": "jt808_0x0801"}
            if alert_id and alert:
                update = {"evidence_status": "uploaded", "evidence_updated_at": now,
                          "tenant_id": tenant_id, "empresa_id": company_id}
                if media_kind == "photo":
                    update.update({"photo_key": stored["key"], "photo_content_type": content_type,
                                   "photo_size": stored["size"], "photo_uploaded_at": now,
                                   "photo_status": "uploaded"})
                elif media_kind == "video":
                    update.update({"video_completo_key": stored["key"], "video_completo_content_type": content_type,
                                   "video_completo_size": stored["size"], "video_completo_uploaded_at": now,
                                   "evidence_key": stored["key"], "evidence_content_type": content_type,
                                   "evidence_size": stored["size"], "evidence_uploaded_at": now,
                                   "evidence_filename": filename, "video_filename": filename,
                                   "video_status": "uploaded"})
                await db.avs_ia_alertas.update_one(
                    {"_id": alert["_id"]},
                    {"$set": update, "$push": {"evidence_files": evidence_entry}},
                )
            await db["avs_ia_media_pending"].update_one(
                {"terminal_id": terminal_id, "media_id": media_id, "internal_device_id": media_uuid},
                {"$set": {"status": "uploaded", "storage_key": stored["key"],
                          "size": stored["size"], "content_type": content_type, "uploaded_at": now}},
                upsert=True,
            )
            logger.info("[avs-ia] media stored terminal=%s media_id=%s kind=%s bytes=%s key=%s",
                        terminal_id, media_id, media_kind, len(payload), stored["key"])
        except Exception:
            logger.exception("[avs-ia] Could not store JT808 media terminal=%s media_id=%s", terminal_id, media_id)
        writer.write(build_packet(0x8800, term_bcd, server_seq, media_id.to_bytes(4, "big")))
        await writer.drain()
        return
    # JT/T 1078 0x1205: inventory of historical recordings.
    if msg_id == 0x1205:
        body = parsed.get("body", b"") or b""
        if len(body) < 6:
            logger.warning("[avs-ia] 0x1205 too short terminal=%s len=%s", terminal_id, len(body))
            return
        query_seq = int.from_bytes(body[0:2], "big")
        total = int.from_bytes(body[2:6], "big")
        available = body[6:]
        # Interoperability: some 1078 terminals append file_size (28-byte item),
        # while standard implementations return the 24-byte resource record.
        if total > 0 and len(available) % total == 0 and len(available) // total in (24, 28):
            item_size = len(available) // total
        elif len(available) % 28 == 0:
            item_size = 28
        elif len(available) % 24 == 0:
            item_size = 24
        else:
            item_size = 24
        resources = []
        for idx in range(len(available) // item_size):
            item = available[idx * item_size:(idx + 1) * item_size]
            def _bcd_dt(raw):
                digits = "".join(f"{(b >> 4) & 0x0F}{b & 0x0F}" for b in raw)
                try:
                    # Streamax DVR timestamps follow the configured camera timezone.
                    # Nicaragua default is UTC-6; normalize to UTC before comparing
                    # with server-received event timestamps and requesting FTP clips.
                    offset_hours = int(os.environ.get("AVS_IA_DEVICE_TIMEZONE_OFFSET_HOURS", "-6"))
                    device_tz = timezone(timedelta(hours=offset_hours))
                    return datetime.strptime(digits, "%y%m%d%H%M%S").replace(tzinfo=device_tz).astimezone(timezone.utc)
                except Exception:
                    return None
            resources.append({
                "channel": item[0],
                "start_time": _bcd_dt(item[1:7]),
                "end_time": _bcd_dt(item[7:13]),
                "alarm_mark": int.from_bytes(item[13:21], "big"),
                "resource_type": item[21],
                "stream_type": item[22],
                "memory_type": item[23],
                "file_size": int.from_bytes(item[24:28], "big") if item_size >= 28 else None,
            })
        if not parsed.get("fragment_ack_sent"):
            try:
                writer.write(build_general_ack(term_bcd, server_seq, client_seq, msg_id))
                await writer.drain()
            except Exception:
                logger.exception("[avs-ia] Could not ACK 0x1205 terminal=%s", terminal_id)
        now = datetime.now(timezone.utc)
        media_terminal = await db.avs_ia_terminals.find_one(
            {"terminal_id": terminal_id}, {"_id": 0, "internal_device_id": 1}
        ) or {}
        media_uuid = str(media_terminal.get("internal_device_id") or "").strip()
        if not media_uuid:
            logger.error("[avs-ia] 0x1205 withheld: no immutable DVR identity terminal=%s", terminal_id)
            return
        query = await db["avs_ia_commands_pending"].find_one({
            "terminal_id": terminal_id, "internal_device_id": media_uuid, "cmd": "query_media",
            "jt_msg_id": "0x9205",
            "$or": [
                {"jt_seq": query_seq},
                {"jt_seq": str(query_seq)},
                {"result.seq": query_seq},
                {"result.seq": str(query_seq)},
            ],
        })
        if not query:
            # Some Streamax firmware/protocol bridges rewrite the 0x9205
            # transaction sequence before returning 0x1205. Correlate only
            # with a still-sent query for this same terminal in a short window.
            # The dispatcher marks a query completed as soon as its response
            # is handled, so consecutive alerts won't reuse the same query.
            recent_cutoff = now - timedelta(seconds=120)
            query = await db["avs_ia_commands_pending"].find_one({
                "terminal_id": terminal_id, "internal_device_id": media_uuid,
                "cmd": "query_media",
                "status": "sent",
                "params.alert_id": {"$exists": True},
                "sent_at": {"$gte": recent_cutoff},
            }, sort=[("sent_at", -1)])
            if query:
                logger.warning(
                    "[avs-ia] 0x1205 sequence mismatch; correlated to latest pending query "
                    "terminal=%s response_seq=%s command_seq=%s alert=%s",
                    terminal_id, query_seq, query.get("jt_seq"),
                    (query.get("params") or {}).get("alert_id"),
                )
            else:
                logger.error(
                    "[avs-ia] 0x1205 has no matching 0x9205 query terminal=%s response_seq=%s",
                    terminal_id, query_seq,
                )
        if query:
            for resource in resources:
                resource_doc = {**resource, "terminal_id": terminal_id,
                                "internal_device_id": media_uuid,
                                "query_command_id": str(query.get("_id")),
                                "alert_id": (query.get("params") or {}).get("alert_id"),
                                "received_at": now}
                await db["avs_ia_media_resources"].update_one({
                    "terminal_id": terminal_id, "internal_device_id": media_uuid,
                    "channel": resource["channel"], "start_time": resource["start_time"], "end_time": resource["end_time"],
                    "file_size": resource["file_size"],
                }, {"$set": resource_doc}, upsert=True)
            await db["avs_ia_commands_pending"].update_one({"_id": query["_id"]}, {"$set": {
                "status": "completed", "completed_at": now, "resources_total": total,
                "resources_received": len(resources),
                "resources_truncated": len(available) % item_size != 0 or len(resources) < total,
            }})
            alert_id = (query.get("params") or {}).get("alert_id")
            if alert_id:
                try:
                    from bson import ObjectId
                    await db.avs_ia_alertas.update_one({"_id": ObjectId(str(alert_id))}, {
                        "$set": {"video_status": "resource_found" if resources else "no_recording",
                                 "video_resources_count": total, "video_resource_query_at": now},
                        "$push": {"video_resources": {"$each": resources}},
                    })
                except Exception:
                    logger.exception("[avs-ia] Could not attach media inventory to alert %s", alert_id)

                # If FTP is configured, request a short clip centered on the event.
                # 0x9205 inventories a wider window; 0x9206 asks the device for
                # the actual event window and sends it to the dedicated FTP gateway.
                ftp_host = os.environ.get("AVS_IA_FTP_HOST", "").strip()
                if ftp_host and alert_id:
                    try:
                        alert_doc = await db.avs_ia_alertas.find_one({"_id": ObjectId(str(alert_id))})
                        terminal_doc = await db.avs_ia_terminals.find_one({"terminal_id": terminal_id}) or {}
                        if alert_doc and terminal_doc.get("tenant_id") and terminal_doc.get("empresa_id"):
                            # El intervalo lo fija el evento: 2 s previos + duración real
                            # START..END (o 6 s para eventos puntuales) + 2 s posteriores.
                            event_time = (
                                _event_time_utc(alert_doc.get("started_at"))
                                or _event_time_utc(alert_doc.get("device_time"))
                                or _event_time_utc(alert_doc.get("received_at"))
                            )
                            query_params = query.get("params") or {}
                            desired_start = (
                                _event_time_utc(query_params.get("start_time"))
                                or _event_time_utc(alert_doc.get("video_requested_start"))
                            )
                            desired_end = (
                                _event_time_utc(query_params.get("end_time"))
                                or _event_time_utc(alert_doc.get("video_requested_end"))
                            )
                            if (not desired_start or not desired_end) and event_time:
                                window = _event_clip_window(
                                    alert_doc.get("started_at") or alert_doc.get("device_time"),
                                    alert_doc.get("ended_at"),
                                    default_duration_seconds=6,
                                )
                                if window:
                                    desired_start, desired_end = window["clip_start"], window["clip_end"]
                            if not event_time or not desired_start or not desired_end or desired_end <= desired_start:
                                raise ValueError("Alerta sin ventana temporal de evento válida")
                            candidates = [
                                r for r in resources
                                if r.get("start_time") and r.get("end_time")
                                and r["start_time"] <= desired_start
                                and r["end_time"] >= desired_end
                            ]
                            if candidates:
                                chosen = min(candidates, key=lambda r: (r["end_time"] - r["start_time"]).total_seconds())
                                # No recortar silenciosamente la ventana solicitada:
                                # el recurso debe cubrir el clip completo del evento.
                                clip_start = desired_start
                                clip_end = desired_end
                                safe_part = lambda v: re.sub(r"[^A-Za-z0-9_.-]+", "-", str(v or "x")).strip("-") or "x"
                                date_part = event_time.strftime("%Y-%m-%d")
                                # FTP account is jailed to the tenant root. The
                                # remote path starts at empresa_id and includes the
                                # terminal ID so hundreds of cameras share one login.
                                ftp_path = _streamax_ftp_path(
                                    terminal_doc["tenant_id"], terminal_doc["empresa_id"],
                                    safe_part(terminal_id), date_part, safe_part(alert_id),
                                )
                                existing_download = await db["avs_ia_commands_pending"].find_one({
                                    "terminal_id": terminal_id, "internal_device_id": media_uuid,
                                    "cmd": "download_video",
                                    "params.alert_id": str(alert_id),
                                    "status": {"$in": ["pending", "sent", "completed"]},
                                    "ack_status": {"$ne": "rejected"},
                                })
                                if not existing_download and clip_end > clip_start:
                                    await db["avs_ia_commands_pending"].insert_one({
                                        "terminal_id": terminal_id,
                                        "internal_device_id": media_uuid,
                                        "cmd": "download_video",
                                        "params": {
                                            "alert_id": str(alert_id), "channel": int(chosen["channel"]),
                                            "file_path": ftp_path, "start_time": clip_start.isoformat(),
                                            "end_time": clip_end.isoformat(),
                                            "event_start": query_params.get("event_start"),
                                            "event_end": query_params.get("event_end"),
                                            "event_duration_seconds": query_params.get("event_duration_seconds"),
                                            "pre_event_seconds": 2, "post_event_seconds": 2,
                                            # Preserve the exact media attributes advertised by
                                            # the DVR in its 0x1205 resource inventory.
                                            "resource_type": int(chosen.get("resource_type", 0)),
                                            "stream_type": int(chosen.get("stream_type", 0)),
                                            "storage_location": int(chosen.get("memory_type", 0)),
                                            "retry_attempt": int((query.get("params") or {}).get("retry_attempt", 0)),
                                        },
                                        "status": "pending", "created_at": now,
                                        "created_by": "avs_ia_auto_video_recovery",
                                    })
                                    await db.avs_ia_alertas.update_one(
                                        {"_id": ObjectId(str(alert_id))},
                                        {"$set": {"video_status": "download_queued",
                                                  "video_requested_start": clip_start,
                                                  "video_requested_end": clip_end,
                                                  "video_ftp_path": ftp_path}},
                                    )
                                    logger.info("[avs-ia] queued dynamic FTP clip alert=%s terminal=%s event_duration=%ss total_clip=%ss", alert_id, terminal_id, query_params.get("event_duration_seconds"), (clip_end - clip_start).total_seconds())
                            else:
                                # Some Streamax firmware returns an empty 0x1205 inventory
                                # even when it can fulfill a time-based 0x9206 request.
                                # Do not stop evidence recovery here: ask the DVR directly
                                # for the event interval and let its 0x9206/FTP result decide.
                                fallback_params = query.get("params") or {}
                                fallback_channel = int(fallback_params.get("channel", 2))
                                clip_start = desired_start
                                clip_end = desired_end
                                safe_part = lambda v: re.sub(r"[^A-Za-z0-9_.-]+", "-", str(v or "x")).strip("-") or "x"
                                date_part = event_time.strftime("%Y-%m-%d")
                                ftp_path = _streamax_ftp_path(
                                    terminal_doc["tenant_id"], terminal_doc["empresa_id"],
                                    safe_part(terminal_id), date_part, safe_part(alert_id),
                                )
                                existing_download = await db["avs_ia_commands_pending"].find_one({
                                    "terminal_id": terminal_id, "internal_device_id": media_uuid,
                                    "cmd": "download_video",
                                    "params.alert_id": str(alert_id),
                                    "status": {"$in": ["pending", "sent", "completed"]},
                                    "ack_status": {"$ne": "rejected"},
                                })
                                if not existing_download and clip_end > clip_start:
                                    await db["avs_ia_commands_pending"].insert_one({
                                        "terminal_id": terminal_id,
                                        "internal_device_id": media_uuid,
                                        "cmd": "download_video",
                                        "params": {
                                            "alert_id": str(alert_id), "channel": fallback_channel,
                                            "file_path": ftp_path, "start_time": clip_start.isoformat(),
                                            "end_time": clip_end.isoformat(),
                                            "event_start": fallback_params.get("event_start"),
                                            "event_end": fallback_params.get("event_end"),
                                            "event_duration_seconds": fallback_params.get("event_duration_seconds"),
                                            "pre_event_seconds": 2, "post_event_seconds": 2,
                                            # Match the attributes used by the 0x9205 query.
                                            "resource_type": 2, "stream_type": 0,
                                            "storage_location": 0,
                                            "retry_attempt": int(fallback_params.get("retry_attempt", 0)),
                                        },
                                        "status": "pending", "created_at": now,
                                        "created_by": "avs_ia_auto_video_recovery_direct_fallback",
                                    })
                                    await db.avs_ia_alertas.update_one(
                                        {"_id": ObjectId(str(alert_id))},
                                        {"$set": {"video_status": "download_queued",
                                                  "video_request_mode": "direct_without_inventory",
                                                  "video_requested_start": clip_start,
                                                  "video_requested_end": clip_end,
                                                  "video_ftp_path": ftp_path}},
                                    )
                                    logger.warning(
                                        "[avs-ia] 0x1205 inventory empty; queued direct 0x9206 FTP clip "
                                        "terminal=%s alert=%s channel=%s start=%s end=%s",
                                        terminal_id, alert_id, fallback_channel, clip_start, clip_end,
                                    )
                                else:
                                    logger.info(
                                        "[avs-ia] direct FTP clip already queued or interval invalid "
                                        "terminal=%s alert=%s",
                                        terminal_id, alert_id,
                                    )
                    except Exception:
                        logger.exception("[avs-ia] Could not queue 0x9206 FTP download alert=%s", alert_id)
                elif alert_id and not ftp_host:
                    await db.avs_ia_alertas.update_one(
                        {"_id": ObjectId(str(alert_id))},
                        {"$set": {"video_status": "ftp_not_configured"}},
                    )
        logger.info("[avs-ia] <- JT1078 0x1205 terminal=%s query_seq=%s total=%s parsed=%s",
                    terminal_id, query_seq, total, len(resources))
        return
    # JT/T 1078 0x1206: resultado de la subida FTP del comando 0x9206.
    # Body: upload_command_seq (WORD) + result (BYTE: 0=success, 1=failure).
    if msg_id == 0x1206:
        body = parsed.get("body", b"") or b""
        if len(body) < 3:
            logger.warning("[avs-ia] 0x1206 too short terminal=%s len=%s", terminal_id, len(body))
            return
        upload_seq = int.from_bytes(body[0:2], "big")
        result = int(body[2])
        now = datetime.now(timezone.utc)
        result_text = "success" if result == 0 else "failure" if result == 1 else f"unknown({result})"
        terminal_doc = await db.avs_ia_terminals.find_one(
            {"terminal_id": terminal_id}, {"_id": 0, "internal_device_id": 1}
        ) or {}
        media_uuid = str(terminal_doc.get("internal_device_id") or "").strip()
        upload_cmd = await db["avs_ia_commands_pending"].find_one({
            "terminal_id": terminal_id,
            "internal_device_id": media_uuid,
            "cmd": "download_video",
            "jt_msg_id": "0x9206",
            "$or": [
                {"jt_seq": upload_seq},
                {"jt_seq": str(upload_seq)},
                {"result.seq": upload_seq},
                {"result.seq": str(upload_seq)},
            ],
        }, sort=[("created_at", -1)])
        if upload_cmd:
            await db["avs_ia_commands_pending"].update_one(
                {"_id": upload_cmd["_id"]},
                {"$set": {
                    "ftp_status": "completed" if result == 0 else "failed",
                    "ftp_result_code": result,
                    "ftp_result_text": result_text,
                    "ftp_result_received_at": now,
                    "status": "completed" if result == 0 else "error",
                    **({"completed_at": now} if result == 0 else {"errored_at": now, "error": "DVR reported FTP upload failure"}),
                }},
            )
            alert_id = str((upload_cmd.get("params") or {}).get("alert_id") or "")
            if alert_id:
                try:
                    from bson import ObjectId
                    alert_update = {
                        "video_ftp_result": result,
                        "video_ftp_result_text": result_text,
                        "video_ftp_result_at": now,
                    }
                    if result != 0:
                        alert_update["video_status"] = "ftp_failed"
                    else:
                        # The FTP completion notice precedes Gateway->Bucket ingest.
                        # Do not mark the evidence uploaded until ftp-ingest confirms S3.
                        alert_update["video_status"] = "ftp_received"
                    await db.avs_ia_alertas.update_one(
                        {"_id": ObjectId(alert_id)}, {"$set": alert_update}
                    )
                except Exception:
                    logger.exception("[avs-ia] Could not update alert after 0x1206 alert=%s", alert_id)
        else:
            logger.warning(
                "[avs-ia] 0x1206 without matching 0x9206 terminal=%s seq=%s result=%s",
                terminal_id, upload_seq, result_text,
            )
        if not parsed.get("fragment_ack_sent"):
            try:
                writer.write(build_general_ack(term_bcd, server_seq, client_seq, msg_id))
                await writer.drain()
            except Exception:
                logger.exception("[avs-ia] Could not ACK 0x1206 terminal=%s", terminal_id)
        logger.info(
            "[avs-ia] <- JT1078 0x1206 terminal=%s upload_seq=%s result=%s matched=%s",
            terminal_id, upload_seq, result_text, bool(upload_cmd),
        )
        return
    # ── 0x0001 — Respuesta General del Terminal (ACK del DVR a NUESTROS
    # comandos 0x9101/0x9102/0x8107/etc.). Clave para saber si el DVR
    # recibió el comando y si lo aceptó o lo rechazó.
    # Body JT/T 808: [answer_seq(2)] [answer_msg_id(2)] [result(1)]
    #   result: 0=success, 1=failure, 2=msg_error, 3=not_supported, 4=alarm_confirm
    if msg_id == 0x0001:
        try:
            body = parsed.get("body", b"") or b""
            if len(body) >= 5:
                ans_seq = int.from_bytes(body[0:2], "big")
                ans_msg = int.from_bytes(body[2:4], "big")
                result = body[4]
                result_text = {
                    0: "success", 1: "failure", 2: "msg_error",
                    3: "not_supported", 4: "alarm_confirm",
                }.get(result, f"unknown({result})")
                logger.info(
                    f"[avs-ia] ✔ DVR ACK terminal={terminal_id} "
                    f"ack_msg=0x{ans_msg:04X} ack_seq={ans_seq} result={result_text}"
                )
                ack_at = datetime.now(timezone.utc)
                ack_terminal = await db.avs_ia_terminals.find_one(
                    {"terminal_id": terminal_id}, {"_id": 0, "internal_device_id": 1}
                ) or {}
                ack_uuid = str(ack_terminal.get("internal_device_id") or "").strip()
                try:
                    await db["avs_ia_dvr_responses"].insert_one({
                        "terminal_id": terminal_id,
                        "internal_device_id": ack_uuid or None,
                        "acked_msg_id": f"0x{ans_msg:04X}",
                        "acked_seq": ans_seq,
                        "result_code": int(result),
                        "result_text": result_text,
                        "received_at": ack_at,
                        "peer": f"{peer[0]}:{peer[1]}" if peer else None,
                    })
                    # Correlacionar el ACK con el comando exacto despachado
                    # por el servicio standalone. No inferimos éxito por HTTP 200.
                    ack_update = await db["avs_ia_commands_pending"].update_one(
                        {
                            "terminal_id": terminal_id,
                            "internal_device_id": ack_uuid,
                            "jt_msg_id": f"0x{ans_msg:04X}",
                            "jt_seq": ans_seq,
                            "ack_status": "pending",
                        },
                        {"$set": {
                            "ack_status": "acknowledged" if result == 0 else "rejected",
                            "ack_result_code": int(result),
                            "ack_result_text": result_text,
                            "ack_received_at": ack_at,
                        }},
                    )
                    if ans_msg == 0x9208:
                        subiao_cmd = await db["avs_ia_commands_pending"].find_one({
                            "terminal_id": terminal_id, "internal_device_id": ack_uuid,
                            "jt_msg_id": "0x9208",
                            "jt_seq": ans_seq,
                        }, sort=[("created_at", -1)])
                        subiao_alert_id = (subiao_cmd or {}).get("params", {}).get("alert_id")
                        if subiao_alert_id:
                            from bson import ObjectId
                            await db.avs_ia_alertas.update_one(
                                {"_id": ObjectId(str(subiao_alert_id))},
                                {"$set": {
                                    "subiao_status": "acknowledged" if result == 0 else "rejected",
                                    "subiao_ack_result_code": int(result),
                                    "subiao_ack_result_text": result_text,
                                    "subiao_ack_received_at": ack_at,
                                }},
                            )
                    if ans_msg == 0x9206 and result != 0:
                        download_cmd = await db["avs_ia_commands_pending"].find_one({
                            "terminal_id": terminal_id,
                            "internal_device_id": ack_uuid,
                            "cmd": "download_video",
                            "jt_msg_id": "0x9206",
                            "jt_seq": ans_seq,
                        }, sort=[("created_at", -1)])
                        download_alert_id = (download_cmd or {}).get("params", {}).get("alert_id")
                        if download_alert_id:
                            from bson import ObjectId
                            await db.avs_ia_alertas.update_one(
                                {"_id": ObjectId(str(download_alert_id)), "terminal_id": terminal_id},
                                {"$set": {
                                    "video_status": "download_failed",
                                    "video_download_error": f"DVR rechazó 0x9206: {result_text}",
                                    "video_download_failed_at": ack_at,
                                }},
                            )
                    logger.info(
                        f"[avs-ia] ACK correlacionado terminal={terminal_id} "
                        f"msg=0x{ans_msg:04X} seq={ans_seq} result={result_text} "
                        f"result_code={result} matched_commands={ack_update.modified_count}"
                    )
                except Exception:
                    logger.exception("No pude guardar/correlacionar avs_ia_dvr_responses")
        except Exception:
            logger.exception("Error parseando 0x0001 body")
        return

    # ── Autenticación / Heartbeat / Reporte GPS → ACK general ───────────
    if msg_id in (0x0102, 0x0002, 0x0200):
        resp = build_general_ack(term_bcd, server_seq, client_seq, msg_id)
        writer.write(resp)
        await writer.drain()

        # Si el terminal se autentica directo sin pasar por 0x0100 (ya
        # tenía auth guardada), le pedimos de una vez la Terminal
        # Property para extraer su ICCID / IMEI real. Solo lo hacemos
        # una vez por conexión para no inundar.
        if msg_id == 0x0102 and not getattr(writer, "_avs_ia_queried_prop", False):
            try:
                writer._avs_ia_queried_prop = True  # type: ignore[attr-defined]
                q_seq = _next_server_seq(terminal_id or "0")
                writer.write(build_query_property(term_bcd, q_seq))
                await writer.drain()
                logger.info(f"[avs-ia] → 0x8107 (post-0x0102) a {terminal_id}")
            except Exception:
                logger.exception("Error enviando 0x8107 post-0x0102")

        # BLOQUEO DE EVENTOS/GPS DE TERMINALES DESCONOCIDAS:
        # 0x0200 puede transportar TLV DMS/ADAS y alarm_flag. Solo se
        # procesa si el DVR ya está registrado y asignado a una empresa.
        # No crear telemetría, alertas, evidencias ni comandos pendientes
        # para terminales sin asignación. El ACK ya fue enviado arriba.
        if msg_id == 0x0200:
            assigned_terminal = await db.avs_ia_terminals.find_one(
                {
                    "terminal_id": terminal_id,
                    "$or": [
                        {"tenant_id": {"$exists": True, "$nin": [None, ""]}},
                        {"empresa_id": {"$exists": True, "$nin": [None, ""]}},
                    ],
                    "deleted_at": None,
                    "superseded_by": {"$in": [None, ""]},
                    "enabled": {"$ne": False},
                },
                {"_id": 0, "terminal_id": 1, "internal_device_id": 1},
            )
            if not assigned_terminal:
                logger.warning(
                    "[avs-ia] ALERT_IGNORED_UNREGISTERED terminal=%s source=0x0200",
                    terminal_id,
                )
                return

        # Auto-registro:        # Auto-registro: muchas cámaras se "recuerdan" autenticadas y NO
        # vuelven a mandar 0x0100 al reconectar. Para que aparezcan en
        # el panel igualmente, hacemos upsert en `avs_ia_terminals` en
        # cada mensaje válido. Si ya existía (porque hizo 0x0100 antes),
        # solo actualizamos last_seen_at + last_peer; si no, se crea con
        # un marcador `auto_registered=true` para distinguir en el panel.
        try:
            await db.avs_ia_terminals.update_one(
                {"terminal_id": terminal_id},
                {
                    "$set": {
                        "terminal_id": terminal_id,
                        "last_seen_at": datetime.now(timezone.utc),
                        "last_peer": f"{peer[0]}:{peer[1]}" if peer else None,
                        "last_msg_id": f"0x{msg_id:04X}",
                    },
                    "$setOnInsert": {
                        "first_seen_at": datetime.now(timezone.utc),
                        "internal_device_id": str(uuid.uuid4()),
                        "auto_registered": True,
                    },
                },
                upsert=True,
            )
        except Exception:
            logger.exception("Mongo upsert avs_ia_terminals (auto) falló")

        if msg_id == 0x0200 and "gps" in parsed:
            gps = parsed["gps"]
            doc = {
                "terminal_id": terminal_id,
                "internal_device_id": assigned_terminal.get("internal_device_id"),
                "lat": gps["lat"],
                "lon": gps["lon"],
                "speed_kmh": gps["speed_kmh"],
                "direction": gps["direction"],
                "alarm_flag": gps["alarm_flag"],
                "device_time": gps["timestamp"],
                "received_at": datetime.now(timezone.utc),
            }
            try:
                await db.telemetry.insert_one(doc)
            except Exception:
                logger.exception("Mongo insert telemetry falló")
            print(
                f"[avs-ia] 📍 terminal={terminal_id} "
                f"lat={gps['lat']:.6f} lon={gps['lon']:.6f} "
                f"v={gps['speed_kmh']:.1f} km/h alarm=0x{gps['alarm_flag']:08X}"
            )

            # ── Eventos Streamax DMS/DSC y ADAS en TLV 0x65/0x64 ────────
            # Independientes del alarm_flag estándar: AD Plus puede enviar alarm_flag=0.
            streamax_dms_event_labels = {
                0x01: "fatigue", 0x02: "phone_call", 0x03: "smoking",
                0x04: "distraction", 0x05: "no_driver", 0x06: "camera_blocked",
                0x07: "yawning", 0x08: "seatbelt", 0x0A: "seatbelt",
            }
            streamax_dms_event_text = {
                "fatigue": "Fatiga/somnolencia", "phone_call": "Uso de teléfono",
                "smoking": "Fumando", "distraction": "Distracción",
                "no_driver": "Conductor ausente/anormal", "camera_blocked": "Cámara obstruida",
                "yawning": "Bostezo", "seatbelt": "Cinturón desabrochado",
            }
            # Mapa de subeventos ADAS. Se conserva el código original en cada alerta;
            # los valores no documentados nunca se convierten en diagnósticos inventados.
            streamax_adas_event_labels = {
                0x01: "fcw", 0x02: "ldw", 0x03: "headway_monitoring",
                0x04: "pedestrian_collision_warning", 0x05: "adas_speeding",
                0x06: "unsafe_lane_change", 0x07: "stop_sign_violation",
                0x08: "red_light_violation",
            }
            streamax_adas_event_text = {
                "fcw": "Riesgo de colisión frontal (FCW)",
                "ldw": "Salida involuntaria de carril (LDW)",
                "headway_monitoring": "Distancia de seguimiento insuficiente",
                "pedestrian_collision_warning": "Riesgo de colisión con peatón",
                "adas_speeding": "Exceso de velocidad detectado por ADAS",
                "unsafe_lane_change": "Cambio de carril inseguro",
                "stop_sign_violation": "Señal de alto no respetada",
                "red_light_violation": "Semáforo en rojo no respetado",
            }
            for event_tlv in gps.get("additional_items", []):
                tlv_id = event_tlv.get("id")
                if tlv_id not in (0x64, 0x65) or event_tlv.get("parse_error"):
                    continue
                alarm_id = event_tlv.get("alarm_id")
                flag_status = event_tlv.get("flag_status")
                alarm_type = event_tlv.get("alarm_type")
                alarm_level = event_tlv.get("alarm_level")
                if alarm_id is None or flag_status not in (0x00, 0x01, 0x02):
                    logger.warning("[avs-ia] TLV 0x%02X inválido terminal=%s raw=%s", tlv_id, terminal_id, event_tlv.get("raw_hex"))
                    continue
                if tlv_id == 0x65:
                    event_name = streamax_dms_event_labels.get(alarm_type, f"unknown_dms_{alarm_type}")
                    event_label = streamax_dms_event_text.get(event_name, f"Evento DMS desconocido (código {alarm_type})")
                    event_category = "DMS"
                else:
                    event_name = streamax_adas_event_labels.get(alarm_type, f"unknown_adas_{alarm_type}")
                    event_label = streamax_adas_event_text.get(event_name, f"Evento ADAS desconocido (código {alarm_type})")
                    event_category = "ADAS"
                event_key = {"terminal_id": terminal_id,
                             "internal_device_id": assigned_terminal.get("internal_device_id"),
                             "tlv_id": int(tlv_id), "alarm_id": int(alarm_id)}
                now = datetime.now(timezone.utc)
                terminal_scope = await db.avs_ia_terminals.find_one(
                    {"terminal_id": terminal_id},
                    {"_id": 0, "tenant_id": 1, "empresa_id": 1, "internal_device_id": 1},
                ) or {}
                event_fields = {
                    "terminal_id": terminal_id,
                    "internal_device_id": terminal_scope.get("internal_device_id"),
                    "tenant_id": terminal_scope.get("tenant_id"),
                    "empresa_id": terminal_scope.get("empresa_id"),
                    "source": f"jt808_0x0200_tlv_0x{tlv_id:02X}",
                    "tlv_id": int(tlv_id), "alarm_id": int(alarm_id), "flag_status": int(flag_status),
                    "alarm_type": int(alarm_type), "alarm_type_code": event_name,
                    "event_category": event_category,
                    "event_code": f"TLV_0x{int(tlv_id):02X}:{int(alarm_type):02X}",
                    "notification_title": f"{event_category} · {event_label}",
                    "evidence_channel": _event_evidence_channel(event_category=event_category, alarm_type=alarm_type),
                    "alarm_type_label": event_label, "alarm_level": int(alarm_level),
                    "lat": gps["lat"], "lon": gps["lon"], "speed_kmh": gps["speed_kmh"],
                    "device_time": gps["timestamp"], "raw_tlv_hex": event_tlv.get("raw_hex"),
                    "evidence_id_hex": event_tlv.get("evidence_id_hex"),
                    "evidence_file_count": int(event_tlv.get("evidence_file_count") or 0),
                    "evidence_alarm_serial": event_tlv.get("evidence_alarm_serial"),
                }
                event_result = None
                event_device_time = _event_time_utc(event_fields.get("device_time")) or now
                event_fields["device_time"] = event_device_time
                try:
                    if flag_status == 0x02:
                        # END ajusta la consulta pendiente; nunca amplía el clip de alerta más allá de 15 s.
                        active_event = await db.avs_ia_alertas.find_one(
                            {**event_key, "estado": "activa"},
                            sort=[("received_at", -1), ("_id", -1)],
                        )
                        closed = None
                        if active_event:
                            event_start = _event_time_utc(active_event.get("started_at") or active_event.get("device_time")) or event_device_time
                            event_end = event_device_time
                            if event_end <= event_start:
                                event_end = now if now > event_start else event_start + timedelta(seconds=6)
                            duration_seconds = max(1.0, (event_end - event_start).total_seconds())
                            closed = await db.avs_ia_alertas.update_one(
                                {"_id": active_event["_id"]},
                                {"$set": {"flag_status": 0x02, "event_status": "END", "ended_at": event_end,
                                          "event_duration_seconds": round(duration_seconds, 3),
                                          "last_seen_at": now, "last_device_time": event_device_time,
                                          "lat": gps["lat"], "lon": gps["lon"], "speed_kmh": gps["speed_kmh"],
                                          "estado": "finalizada"}},
                            )
                            if closed.matched_count:
                                await _queue_event_video_query(
                                    db, terminal_id, str(active_event["_id"]), event_start, event_end,
                                    now=now, channel=int(active_event.get("evidence_channel") or event_fields["evidence_channel"]),
                                    default_duration_seconds=6,
                                )
                        logger.info("[avs-ia] DMS/DSC tlv=0x%02X alarm_id=%s flag=END tipo=%s terminal=%s closed=%s",
                                    tlv_id, alarm_id, event_name, terminal_id, bool(closed and closed.matched_count))
                    elif flag_status == 0x01:
                        # START fija el instante real; programa un clip corto sin esperar indefinidamente END.
                        event_result = await db.avs_ia_alertas.insert_one({
                            **event_fields, "event_status": "START", "last_seen_at": now,
                            "received_at": now, "started_at": event_device_time,
                            "event_duration_seconds": None, "estado": "activa", "hits": 1,
                        })
                        logger.info("[avs-ia] DMS/DSC tlv=0x%02X alarm_id=%s flag=START tipo=%s terminal=%s level=%s alert_id=%s",
                                    tlv_id, alarm_id, event_name, terminal_id, alarm_level, event_result.inserted_id)
                    else:
                        # Evento puntual: duración base de 6 s, ajustable por tipo cuando exista END explícito.
                        event_end = event_device_time + timedelta(seconds=6)
                        event_result = await db.avs_ia_alertas.insert_one({
                            **event_fields, "event_status": "PUNTUAL", "last_seen_at": now,
                            "received_at": now, "started_at": event_device_time, "ended_at": event_end,
                            "event_duration_seconds": 6, "estado": "activa", "hits": 1,
                        })
                        logger.info("[avs-ia] DMS/DSC tlv=0x%02X alarm_id=%s flag=PUNTUAL tipo=%s terminal=%s level=%s alert_id=%s",
                                    tlv_id, alarm_id, event_name, terminal_id, alarm_level, event_result.inserted_id)
                except Exception:
                    logger.exception("No pude persistir evento TLV 0x%02X alarm_id=%s terminal=%s", tlv_id, alarm_id, terminal_id)

                # La foto se captura al detectar START/PUNTUAL. El video de eventos
                # continuos se solicita tras END; los puntuales usan 6 s de duración base.
                if flag_status in (0x00, 0x01) and event_result and event_result.inserted_id:
                    try:
                        from bson import ObjectId
                        event_alert_id = str(event_result.inserted_id)
                        await db.avs_ia_alertas.update_one(
                            {"_id": ObjectId(event_alert_id)},
                            {"$set": {"subiao_status": "rejected",
                                      "subiao_ack_result_text": "DVR rejected 0x9208; using JT1078/FTP fallback"}},
                        )
                        logger.warning("[avs-ia][subiao] 0x9208 disabled after DVR rejection; using JT1078/FTP terminal=%s alert=%s",
                                       terminal_id, event_alert_id)
                        await db["avs_ia_commands_pending"].insert_one({
                            "terminal_id": terminal_id,
                            "internal_device_id": terminal_scope.get("internal_device_id"),
                            "cmd": "capture_photo",
                            "params": {"alert_id": event_alert_id, "channel": event_fields["evidence_channel"]},
                            "status": "pending",
                            "created_at": now,
                            "not_before": now,
                            "created_by": "avs_ia_event_auto_capture",
                        })
                        await db.avs_ia_alertas.update_one(
                            {"_id": ObjectId(event_alert_id)},
                            {"$set": {
                                "photo_status": "capture_pending",
                                "video_status": "waiting_event_end" if flag_status == 0x01 else "query_pending",
                                "video_pre_event_seconds": 2,
                                "video_post_event_seconds": 2,
                                **({"video_event_duration_seconds": 6} if flag_status == 0x00 else {}),
                            }},
                        )
                        if flag_status == 0x00:
                            await _queue_event_video_query(
                                db, terminal_id, event_alert_id, event_device_time,
                                event_device_time + timedelta(seconds=6), now=now,
                                channel=int(event_fields["evidence_channel"]), default_duration_seconds=6,
                            )
                        else:
                            request_at = event_device_time + timedelta(seconds=ALERT_CLIP_MAX_SECONDS - ALERT_CLIP_PRE_SECONDS)
                            dispatch_delay = max(0, int((request_at - now).total_seconds()))
                            await _queue_event_video_query(
                                db, terminal_id, event_alert_id, event_device_time,
                                event_device_time + timedelta(seconds=ALERT_CLIP_EVENT_MAX_SECONDS),
                                now=now, channel=int(event_fields["evidence_channel"]),
                                default_duration_seconds=ALERT_CLIP_EVENT_MAX_SECONDS,
                                not_before_delay_seconds=dispatch_delay,
                                created_by="avs_ia_event_start_15s_alert_clip",
                            )
                            logger.info(
                                "[avs-ia] START scheduled capped alert clip alert=%s terminal=%s dispatch_in=%ss max_clip=%ss",
                                event_alert_id, terminal_id, dispatch_delay, ALERT_CLIP_MAX_SECONDS,
                            )
                    except Exception:
                        logger.exception("[avs-ia] Could not queue recording lookup for alarm_id=%s", alarm_id)

            # ── Alerta IA / ADAS / DMS / FR ─────────────────────────────
            # Evitar duplicar la fatiga DMS: si el mismo 0x0200 trae
            # TLV 0x65 / tipo 0x01 (fatiga) activo o puntual, el bit 14
            # (0x00004000, "Fatiga warning") no se persiste como otra alerta.
            # Se conservan intactos el alarm_flag original en telemetría y
            # todos los demás bits JT/T 808.
            alarm_flag_for_alert = int(gps["alarm_flag"])
            has_dms_fatigue_event = any(
                item.get("id") == 0x65
                and item.get("alarm_type") == 0x01
                and item.get("flag_status") in (0x00, 0x01)
                and not item.get("parse_error")
                for item in gps.get("additional_items", [])
            )
            if has_dms_fatigue_event:
                alarm_flag_for_alert &= ~(1 << 14)
                if alarm_flag_for_alert != int(gps["alarm_flag"]):
                    logger.info(
                        "[avs-ia] Suprimido duplicado ALARM_FLAG Fatiga warning terminal=%s; se conserva TLV DMS 0x65:01",
                        terminal_id,
                    )

            # Las alarmas estándar restantes se procesan independientemente.
            if alarm_flag_for_alert != 0:
                try:
                    # ── Decodificar alarm_flag JT/T 808-2013 (4 bytes, bitmask)
                    # Cada bit representa una alarma estándar. Lista basada
                    # en JT/T 808-2013 Anexo A. Si un firmware Streamax usa
                    # un bit custom no documentado, cae a "alarma %d".
                    jt808_alarm_bits = {
                        0:  "SOS / Pánico",
                        1:  "Exceso de velocidad",
                        2:  "Fatiga (tiempo continuo de manejo)",
                        3:  "Alarma peligrosa de advertencia",
                        4:  "Falla GNSS",
                        5:  "Antena GNSS cortocircuitada",
                        6:  "Alimentación GNSS anómala",
                        7:  "Alimentación principal desconectada",
                        8:  "Batería principal baja",
                        9:  "Falla LCD",
                        10: "TTS module failure",
                        11: "Cámara falla",
                        12: "Error tarjeta IC",
                        13: "Exceso de velocidad warning",
                        14: "Fatiga warning",
                        18: "Horas acumuladas de manejo excedidas",
                        19: "Tiempo de parada excedido",
                        20: "Fuera de área autorizada",
                        21: "Dentro de área prohibida",
                        22: "Desvío de ruta",
                        23: "Timeout de ruta",
                        24: "VSS anormal",
                        25: "Combustible anómalo",
                        26: "Robo del vehículo",
                        27: "Encendido ilegal",
                        28: "Movimiento ilegal",
                        29: "Colisión warning",
                        30: "Vuelco warning",
                        31: "Abrir puerta ilegal",
                    }
                    af = alarm_flag_for_alert
                    labels: list = []
                    for bit, name in jt808_alarm_bits.items():
                        if af & (1 << bit):
                            labels.append(name)
                    if not labels:
                        label_str = f"alarma 0x{af:08X}"
                    elif len(labels) == 1:
                        label_str = labels[0]
                    else:
                        label_str = " + ".join(labels[:3])
                        if len(labels) > 3:
                            label_str += f" (+{len(labels) - 3})"

                    # Iter 78 (follow-up) — Deduplicación.
                    # Antes: cada 0x0200 con alarm_flag != 0 creaba una
                    # entrada nueva. Una alarma que dura 10 min a 1 ping
                    # cada 15 s = 40 alertas idénticas en Mongo + 40
                    # notificaciones al Centro de Monitoreo.
                    # Ahora: usamos upsert por (terminal_id, alarm_flag,
                    # estado=activa). Mientras siga activa, solo se
                    # actualiza `last_seen_at`, `lat`, `lon`, `speed_kmh`.
                    # Cuando el operador la cierra, un reporte posterior
                    # con el mismo alarm_flag abre una entrada nueva
                    # (distinto _id) — correcto, es un incidente nuevo.
                    alarm_now = datetime.now(timezone.utc)
                    terminal_scope = await db.avs_ia_terminals.find_one(
                        {"terminal_id": terminal_id},
                        {"_id": 0, "tenant_id": 1, "empresa_id": 1, "cliente_id": 1},
                    ) or {}
                    scope_fields = {
                        k: v for k, v in {
                            "tenant_id": terminal_scope.get("tenant_id"),
                            "empresa_id": terminal_scope.get("empresa_id"),
                            "cliente_id": terminal_scope.get("cliente_id"),
                        }.items() if v not in (None, "")
                    }
                    alarm_result = await db.avs_ia_alertas.update_one(
                        {
                            "terminal_id": terminal_id,
                            "alarm_flag": alarm_flag_for_alert,
                            "estado": "activa",
                        },
                        {
                            "$set": {
                                "lat": gps["lat"],
                                "lon": gps["lon"],
                                "speed_kmh": gps["speed_kmh"],
                                "last_device_time": gps["timestamp"],
                                "last_seen_at": alarm_now,
                                "alarm_type_label": label_str,
                                "notification_title": label_str,
                                "event_category": "JT/T 808",
                                "event_code": f"0x0200:ALARM_FLAG:0x{af:08X}",
                                "alarm_bits_decoded": labels,
                                **scope_fields,
                            },
                            "$setOnInsert": {
                                "terminal_id": terminal_id,
                                "alarm_flag": alarm_flag_for_alert,
                                "device_time": gps["timestamp"],
                                "started_at": gps["timestamp"],
                                "received_at": alarm_now,
                                "estado": "activa",
                                "source": "jt808_0x0200",
                            },
                            "$inc": {"hits": 1},
                        },
                        upsert=True,
                    )
                    if alarm_result.upserted_id:
                        try:
                            await _queue_event_evidence(
                                db, terminal_id, str(alarm_result.upserted_id),
                                gps["timestamp"], alarm_now, channel=2,
                            )
                        except Exception:
                            logger.exception("[avs-ia] No pude encolar evidencia obligatoria para alarm_flag terminal=%s", terminal_id)
                    logger.info(
                        "[avs-ia] ALERT_PERSISTED source=0x0200 terminal=%s empresa_id=%s tenant_id=%s matched=%s modified=%s upserted_id=%s flag=0x%08X",
                        terminal_id, scope_fields.get("empresa_id"), scope_fields.get("tenant_id"),
                        alarm_result.matched_count, alarm_result.modified_count,
                        str(alarm_result.upserted_id) if alarm_result.upserted_id else None,
                        alarm_flag_for_alert,
                    )
                    print(f"[avs-ia] 🚨 alerta activa terminal={terminal_id} flag=0x{gps['alarm_flag']:08X} → {label_str}")
                except Exception:
                    logger.exception("Mongo upsert avs_ia_alertas falló")
        return

    # ── 0x0B12 — Alerta de IA activa (DMS/ADAS/FR/BSD) ──────────────────
    # Mensaje de extensión usado por cámaras AVS/Streamax/HowenTech/N9
    # para reportar eventos de IA (fatiga, distracción, colisión frontal,
    # cambio de carril, reconocimiento facial, etc.). El body varía por
    # vendor; parseamos el prefijo común (tipo de alarma, nivel, GPS
    # opcional) y guardamos el body raw en Mongo para análisis forense.
    #
    # Formato típico del body (JT/T 1078 y 808-2019 extendido):
    #   bytes[0:4]    alarm_id (uint32 BE)         ← incidente único
    #   bytes[4]      alarm_state                  ← 0=inicio 1=fin
    #   bytes[5]      alarm_type                   ← 1=DMS 2=ADAS 3=FR ...
    #   bytes[6]      alarm_level                  ← 1=warning 2=danger
    #   bytes[7:11]   speed (uint32 BE, km/h)
    #   bytes[11:15]  altitude (uint32 BE, m)
    #   bytes[15:19]  lat (uint32 BE, deg*1e6)
    #   bytes[19:23]  lon (uint32 BE, deg*1e6)
    #   bytes[23:29]  BCD timestamp YYMMDDHHMMSS
    #   ...          attachments info (archivos de evidencia)
    # Como el formato tiene variaciones, decodificamos best-effort.
    if msg_id == 0x0B12:
        resp = build_general_ack(term_bcd, server_seq, client_seq, msg_id)
        writer.write(resp)
        await writer.drain()

        # Solo aceptar eventos de DVR previamente registrado y asignado.
        # Un paquete 0x0B12 nunca debe crear un DVR fantasma en el panel.
        registered_terminal = await db.avs_ia_terminals.find_one(
            {"terminal_id": terminal_id, "superseded_by": {"$in": [None, ""]}, "deleted_at": None},
            {"_id": 0, "tenant_id": 1, "empresa_id": 1, "cliente_id": 1,
             "terminal_id": 1, "alias": 1, "placa": 1, "vehicle_plate": 1,
             "vehicle_name": 1, "nombre_vehiculo": 1, "vin": 1,
             "driver_id": 1, "driver_name": 1, "driver_code": 1,
             "internal_device_id": 1},
        )
        if not registered_terminal or not (
            registered_terminal.get("empresa_id") or registered_terminal.get("tenant_id")
        ):
            logger.warning(
                "[avs-ia] ALERT_IGNORED_UNREGISTERED terminal=%s source=0x0B12",
                terminal_id,
            )
            return
        try:
            await db.avs_ia_terminals.update_one(
                {"terminal_id": terminal_id},
                {"$set": {
                    "last_seen_at": datetime.now(timezone.utc),
                    "last_peer": f"{peer[0]}:{peer[1]}" if peer else None,
                    "last_msg_id": "0x0B12",
                }},
            )
        except Exception:
            logger.exception("Mongo update avs_ia_terminals desde 0x0B12 falló")

        # Parsear body best-effort
        body = parsed.get("body", b"") if parsed else b""
        # Streamax envía paquetes mínimos como {"ES":1} para mantener
        # vivo el estado del canal IA. No representan una detección nueva:
        # no tienen AT/ET/id ni nombre de evento. No crear alertas/evidencias.
        if body[:1] == b"{":
            try:
                import json as _heartbeat_json
                _heartbeat_payload = _heartbeat_json.loads(
                    body.decode("utf-8", errors="replace").rstrip("\r\n\0")
                )
                if (
                    isinstance(_heartbeat_payload, dict)
                    and len(_heartbeat_payload) <= 2
                    and any(k in _heartbeat_payload for k in ("ES", "state", "status"))
                    and not any(k in _heartbeat_payload for k in (
                        "AT", "alarm_type", "category", "ET", "event_type",
                        "type", "TP", "id", "ID", "alarm_id", "AI",
                    ))
                ):
                    logger.info(
                        "[avs-ia] AI_HEARTBEAT_IGNORED terminal=%s payload=%s",
                        terminal_id, _heartbeat_payload,
                    )
                    return
            except Exception:
                pass
        alarm_doc: Dict[str, Any] = {
            "terminal_id": terminal_id,
            "source": "jt808_0x0B12",
            "raw_hex": body.hex(),
            "device_time": None,
            "lat": None,
            "lon": None,
            "speed_kmh": None,
            "alarm_id": None,
            "alarm_state": None,
            "alarm_type": None,
            "alarm_type_label": "desconocida",
            "alarm_level": None,
        }
        alarm_type_label_map = {
            0x01: "DMS (fatiga/distracción)",
            0x02: "ADAS (colisión/cambio carril)",
            0x03: "Reconocimiento facial",
            0x04: "BSD (punto ciego)",
            0x05: "Conductor ausente",
            0x64: "DMS extendido",
            0x65: "ADAS extendido",
        }
        # ── Mapas semánticos de Streamax ────────────────────────────────
        # Códigos vistos en firmware V3.5.8.x (AD Plus). El mismo payload
        # puede llegar como "ET" (event type), "type" o "AT" (alarm type).
        # Lista basada en la referencia pública Streamax JT1078 extension:
        # https://www.streamax.com/support/doc/JT1078-alarm-codes
        # — es best-effort. Si llega un código que no está acá, se muestra
        # el código original y el label "evento desconocido" para no
        # inventar diagnósticos falsos al operador.
        streamax_dms_labels = {
            1: "Fatiga",
            2: "Hablando por celular",
            3: "Fumando",
            4: "Distracción",
            5: "Cámara obstruida",
            6: "Conductor ausente",
            7: "Conducción anómala",
            8: "Bostezo",
            9: "Mirando hacia abajo",
            10: "Mirando a los lados",
            11: "Ojos cerrados",
            12: "Sin cinturón de seguridad",
            13: "Identificación de conductor",
            14: "Sin casco (motos)",
            15: "Manos fuera del volante",
            16: "Riesgo de colisión",
        }
        streamax_adas_labels = {
            1: "Colisión frontal (FCW)",
            2: "Salida de carril (LDW)",
            3: "Distancia insuficiente (HMW)",
            4: "Riesgo a peatón (PCW)",
            5: "Exceso de velocidad",
            6: "Cambio de carril inseguro",
            7: "Señal de stop ignorada",
            8: "Semáforo en rojo ignorado",
        }
        streamax_bsd_labels = {
            1: "Objeto en punto ciego derecho",
            2: "Objeto en punto ciego izquierdo",
        }
        # Mapa maestro: dado un AT (alarm type) seleccionamos el sub-mapa
        at_to_submap = {
            1: ("DMS", streamax_dms_labels),
            2: ("ADAS", streamax_adas_labels),
            3: ("Reconocimiento facial", {}),
            4: ("BSD", streamax_bsd_labels),
            5: ("Panel", {}),
        }
        try:
            # DETECCIÓN DE FORMATO: Streamax usa dos variantes para 0x0B12:
            #   A) Binario JT/T 1078 (como el estándar): [alarm_id(4)][state(1)]
            #      [type(1)][level(1)][speed(4)][time(4)][lat(4)][lon(4)]…
            #   B) JSON custom (descubierto en producción 2026-12): body
            #      arranca con 0x7B ('{') y contiene algo como
            #      {"ES":1}, {"type":"DMS","level":2,"id":12345,"lat":...}.
            #      Esto es lo que mandan las AD Plus con firmware nuevo.
            if body and body[0:1] == b"{":
                import json as _json
                try:
                    txt = body.decode("utf-8", errors="replace").rstrip("\r\n\0")
                    j = _json.loads(txt)
                    if isinstance(j, dict):
                        alarm_doc["raw_json"] = j
                        # ── Normalización de claves Streamax ──
                        # ID del evento
                        for k in ("id", "ID", "alarm_id", "AI"):
                            if k in j:
                                try: alarm_doc["alarm_id"] = int(j[k]); break
                                except Exception: pass
                        # Estado (0=inicio, 1=en curso, 2=fin)
                        for k in ("ES", "state", "status"):
                            if k in j:
                                try: alarm_doc["alarm_state"] = int(j[k]); break
                                except Exception: pass
                        # Alarm Type (categoría: 1=DMS 2=ADAS 3=FR 4=BSD 5=Panel)
                        at_val = None
                        for k in ("AT", "alarm_type", "category"):
                            if k in j:
                                try: at_val = int(j[k]); break
                                except Exception: pass
                        # Event Type (sub-evento dentro de la categoría)
                        et_val = None
                        for k in ("ET", "event_type", "type", "TP"):
                            v = j.get(k)
                            if isinstance(v, int):
                                et_val = v; break
                            elif isinstance(v, str):
                                try: et_val = int(v); break
                                except Exception:
                                    # viene como "fatigue" etc → uso como label
                                    alarm_doc["event_text"] = v
                                    break
                        # Nivel / severidad
                        for k in ("level", "LV", "L", "severity"):
                            if k in j:
                                try: alarm_doc["alarm_level"] = int(j[k]); break
                                except Exception: pass
                        # GPS
                        if "lat" in j or "lon" in j:
                            try:
                                alarm_doc["lat"] = float(j.get("lat")) if j.get("lat") is not None else None
                                alarm_doc["lon"] = float(j.get("lon")) if j.get("lon") is not None else None
                            except Exception: pass
                        for k in ("speed", "SP", "spd"):
                            if k in j:
                                try: alarm_doc["speed_kmh"] = float(j[k]); break
                                except Exception: pass

                        # ── Construir label legible ──
                        # Si AT+ET → buscar en sub-mapa correspondiente
                        at_category = None
                        label_event = None
                        if at_val is not None:
                            alarm_doc["alarm_type"] = at_val
                            cat_tuple = at_to_submap.get(at_val)
                            if cat_tuple:
                                at_category = cat_tuple[0]
                                if et_val is not None:
                                    label_event = cat_tuple[1].get(et_val)
                        # Si no vino AT pero vino ET, intentar matchear en los
                        # tres sub-mapas principales (muchos firmwares omiten AT)
                        elif et_val is not None:
                            for submap_name, submap in (
                                ("DMS", streamax_dms_labels),
                                ("ADAS", streamax_adas_labels),
                                ("BSD", streamax_bsd_labels),
                            ):
                                if et_val in submap:
                                    at_category = submap_name
                                    label_event = submap[et_val]
                                    break
                        # Si el DVR mandó un texto directo ("fatigue","yawning")
                        if not label_event and alarm_doc.get("event_text"):
                            label_event = alarm_doc["event_text"].strip().capitalize()
                        # Label final: "DMS · Bostezo" o "Fatiga" o fallback.
                        if label_event and at_category:
                            alarm_doc["alarm_type_label"] = f"{at_category} · {label_event}"
                        elif label_event:
                            alarm_doc["alarm_type_label"] = label_event
                        elif at_category:
                            alarm_doc["alarm_type_label"] = f"{at_category} (evento {et_val if et_val is not None else '?'})"
                        else:
                            # Fallback HONESTO: el DVR sólo mandó claves
                            # mínimas ({"ES":1}). No inventamos tipo.
                            # Mostramos las claves exactas para que el
                            # operador/dev pueda mapearlas luego.
                            es_val = alarm_doc.get("alarm_state")
                            if es_val is not None and len(j) <= 2:
                                # Probable "keepalive" del canal IA (ES
                                # solo). Streamax lo manda con frecuencia
                                # durante eventos en curso para sostener
                                # la alerta activa. Lo etiquetamos así.
                                state_map = {0: "inicio", 1: "en curso", 2: "fin"}
                                st = state_map.get(es_val, f"estado {es_val}")
                                alarm_doc["alarm_type_label"] = f"Evento IA activo ({st})"
                                alarm_doc["is_heartbeat_alarm"] = True
                            else:
                                keys_str = ",".join(sorted(j.keys()))
                                alarm_doc["alarm_type_label"] = (
                                    f"Evento Streamax [{keys_str}]"
                                )
                        if et_val is not None:
                            alarm_doc["event_type"] = et_val
                except Exception as _e:
                    logger.warning(f"0x0B12 JSON parse falló: {_e} body={body!r}")
                    alarm_doc["alarm_type_label"] = "Evento Streamax (payload inválido)"
            elif len(body) >= 7:
                # Variante binaria estándar (JT/T 1078)
                alarm_doc["alarm_id"] = struct.unpack(">I", body[0:4])[0]
                alarm_doc["alarm_state"] = body[4]
                alarm_doc["alarm_type"] = body[5]
                alarm_doc["alarm_level"] = body[6]
                alarm_doc["alarm_type_label"] = alarm_type_label_map.get(
                    body[5], f"tipo_0x{body[5]:02X}"
                )
                if len(body) >= 23:
                    alarm_doc["speed_kmh"] = struct.unpack(">I", body[7:11])[0]
                    lat_raw = struct.unpack(">I", body[15:19])[0]
                    lon_raw = struct.unpack(">I", body[19:23])[0]
                    alarm_doc["lat"] = lat_raw / 1_000_000.0
                    alarm_doc["lon"] = lon_raw / 1_000_000.0
                if len(body) >= 29:
                    bcd = body[23:29]
                    try:
                        bcd_str = "".join(f"{b:02X}" for b in bcd)
                        # El BCD del DVR representa hora local del equipo, no UTC.
                        # Normalizarlo una sola vez a UTC para que todas las rutas
                        # (consulta, descarga manual y almacenamiento) usen el evento real.
                        offset_hours = int(os.environ.get("AVS_IA_DEVICE_TIMEZONE_OFFSET_HOURS", "-6"))
                        device_tz = timezone(timedelta(hours=offset_hours))
                        device_local = datetime.strptime(bcd_str, "%y%m%d%H%M%S").replace(tzinfo=device_tz)
                        alarm_doc["device_time"] = device_local.astimezone(timezone.utc)
                    except Exception:
                        pass
        except Exception:
            logger.exception("Error parseando body 0x0B12")

        # Normalización uniforme para tarjetas y notificaciones. Se preservan
        # AT/ET originales; el nombre legible nunca sustituye al código recibido.
        _at = alarm_doc.get("alarm_type")
        _et = alarm_doc.get("event_type")
        _category_names = {1: "DMS", 2: "ADAS", 3: "Reconocimiento facial", 4: "BSD", 5: "Panel"}
        alarm_doc["event_category"] = _category_names.get(_at, "IA") if _at is not None else "IA"
        alarm_doc["event_code"] = (
            f"0x0B12:AT{int(_at):02X}:ET{int(_et):02X}" if _at is not None and _et is not None
            else f"0x0B12:AT{int(_at):02X}" if _at is not None
            else "0x0B12:EVENT_UNKNOWN"
        )
        alarm_doc["notification_title"] = alarm_doc.get("alarm_type_label") or "Evento IA desconocido"
        # Cada notificación 0x0B12 se conserva como un registro independiente.
        # No agrupar por categoría/label ni incrementar hits: eso ocultaba eventos
        # distintos (p. ej. dos bostezos) dentro de una sola alerta/evidencia.
        # Streamax puede omitir alarm_id (payload observado: {"ES":1}), por lo que
        # no existe una clave fiable para deduplicar sin perder eventos reales.
        try:
            event_now = datetime.now(timezone.utc)
            terminal_scope = await db.avs_ia_terminals.find_one(
                {"terminal_id": terminal_id},
                {"_id": 0, "tenant_id": 1, "empresa_id": 1, "cliente_id": 1},
            ) or {}
            scope_fields = {
                k: v for k, v in {
                    "tenant_id": terminal_scope.get("tenant_id"),
                    "empresa_id": terminal_scope.get("empresa_id"),
                    "cliente_id": terminal_scope.get("cliente_id"),
                }.items() if v not in (None, "")
            }
            # La identidad del evento se fija en el servidor usando el TerminalID
            # de la conexión JT808 y el registro canónico del DVR. Nunca se
            # acepta una asociación enviada por el payload del evento.
            terminal_snapshot = {
                k: registered_terminal.get(k)
                for k in ("terminal_id", "alias", "placa", "vehicle_plate",
                          "vehicle_name", "nombre_vehiculo", "vin",
                          "driver_id", "driver_name", "driver_code")
                if registered_terminal.get(k) not in (None, "")
            }
            event_record = {
                **{k: v for k, v in alarm_doc.items() if v is not None},
                "terminal_id": terminal_id,
                "internal_device_id": registered_terminal.get("internal_device_id"),
                "terminal_snapshot": terminal_snapshot,
                "received_at": event_now,
                "last_seen_at": event_now,
                "started_at": alarm_doc.get("device_time") or event_now,
                "estado": "activa",
                "event_status": (
                    "END" if alarm_doc.get("alarm_state") == 2 else
                    "START" if alarm_doc.get("alarm_state") == 0 else
                    "REPORTED"
                ),
                **scope_fields,
            }
            if alarm_doc.get("alarm_state") == 2:
                event_record["ended_at"] = event_now
            event_result = await db.avs_ia_alertas.insert_one(event_record)
            alert_id = str(event_result.inserted_id)
            try:
                await _queue_event_evidence(
                    db, terminal_id, alert_id,
                    alarm_doc.get("device_time") or event_now, event_now, channel=_event_evidence_channel(event_category=alarm_doc.get("event_category"), alarm_type=alarm_doc.get("alarm_type")),
                )
            except Exception:
                logger.exception("[avs-ia] No pude encolar evidencia obligatoria para 0x0B12 terminal=%s alert=%s", terminal_id, alert_id)
            logger.info(
                "[avs-ia] ALERT_CREATED source=0x0B12 terminal=%s empresa_id=%s tenant_id=%s alert_id=%s alarm_id=%s event_code=%s body_hex=%s",
                terminal_id, scope_fields.get("empresa_id"), scope_fields.get("tenant_id"),
                alert_id, alarm_doc.get("alarm_id"), alarm_doc.get("event_code"), body.hex(),
            )
            print(
                f"[avs-ia] 🚨 AI ALERT CREATED terminal={terminal_id} "
                f"alert_id={alert_id} tipo={alarm_doc['alarm_type_label']} "
                f"alarm_id={alarm_doc['alarm_id']} nivel={alarm_doc['alarm_level']}"
            )
        except Exception:
            logger.exception("Mongo insert avs_ia_alertas (0x0B12) falló")
        return

    # ── Otros ids: por ahora ACK general para no colgar la sesión ───────
    resp = build_general_ack(term_bcd, server_seq, client_seq, msg_id)
    writer.write(resp)
    await writer.drain()
    logger.info(f"ACK genérico a msg_id desconocido 0x{msg_id:04X} de {terminal_id}")


async def _handle_client(db, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
    """Loop por conexión. Lee bytes, extrae frames entre 0x7e..0x7e y
    despacha a `_handle_frame`.
    """
    peer = writer.get_extra_info("peername")
    peer_ip = str(peer[0]) if peer else ""
    try:
        probe_peer = True  # capture every TCP peer, not only Railway's 100.64.0.0/24 range
    except ValueError:
        probe_peer = False
    probe_started_at = datetime.now(timezone.utc)
    probe_started_monotonic = asyncio.get_running_loop().time()
    probe_sample = bytearray()
    probe_bytes_total = 0
    probe_chunks = 0
    print(f"[avs-ia] ✓ conexión de {peer}")
    if probe_peer:
        logger.info("[raw-probe-all] session_start peer=%s", peer)
    buf = bytearray()
    terminal_id_for_cleanup: Optional[str] = None
    close_reason = "peer_eof"
    try:
        while True:
            chunk = await reader.read(4096)
            if not chunk:
                close_reason = "peer_eof"
                break
            if probe_peer:
                probe_bytes_total += len(chunk)
                probe_chunks += 1
                if len(probe_sample) < 4096:
                    probe_sample.extend(chunk[: 4096 - len(probe_sample)])
            buf.extend(chunk)
            # Extraer frames completos 0x7e ... 0x7e
            while True:
                try:
                    start = buf.index(0x7e)
                except ValueError:
                    buf.clear()
                    break
                # Descartar basura antes del primer 0x7e
                if start > 0:
                    del buf[:start]
                if len(buf) < 2:
                    break
                try:
                    end = buf.index(0x7e, 1)
                except ValueError:
                    # frame aún incompleto
                    break
                frame = bytes(buf[1:end])
                del buf[: end + 1]
                if not frame:
                    continue

                # ── Trazabilidad forense (Fase 1 diagnóstico 2013 vs 2019) ──
                # Loggea la estructura EXACTA del header de los msg_ids
                # críticos + CUALQUIER msg_id custom (0xA***, 0xE***,
                # 0xF***, 0x8***) que pueda traer IMEI/serial/ICCID
                # como mensajes propietarios de Streamax.
                try:
                    insp = inspect_frame(frame)
                    _mid_str = insp.get("msg_id", "") or ""
                    # Decidimos si loggear a Mongo + stdout. Siempre los 4
                    # críticos, y CUALQUIER msg_id custom o desconocido para
                    # cazar mensajes propietarios con identidad del equipo.
                    _KNOWN_STANDARD = {
                        "0x0001",  # terminal general ack
                        "0x0002",  # heartbeat (muy frecuente, evitamos ruido)
                        "0x0100",  # register
                        "0x0102",  # auth
                        "0x0200",  # location
                        "0x0704",  # location batch
                        "0x0B12",  # Streamax AI alert (lo trataremos como crítico)
                    }
                    _CRITICAL = {"0x0100", "0x0102", "0x0200", "0x0B12"}
                    should_log = (_mid_str in _CRITICAL) or (_mid_str and _mid_str not in _KNOWN_STANDARD)
                    if should_log:
                        trace_doc = {
                            **insp,
                            "peer": f"{peer[0]}:{peer[1]}" if peer else None,
                            "received_at": datetime.now(timezone.utc),
                        }
                        reg_parsed = insp.get("register_body_parsed") or {}
                        logger.info(
                            "[forensic] msg_id=%s ver14=%s props=%s "
                            "2013_term=%s 2013_seq=%s 2019_proto=%s "
                            "2019_term=%s 2019_term_ascii=%r "
                            "2019_seq=%s cs_match=%s len=%s "
                            "body_hex=%s reg_layout=%s reg_id=%r reg_manuf=%r "
                            "reg_model=%r reg_plate=%r reg_cands=%s",
                            insp.get("msg_id"),
                            insp.get("version_bit_14"),
                            insp.get("msg_props_hex"),
                            (insp.get("if_2013") or {}).get("terminal_bcd_hex"),
                            (insp.get("if_2013") or {}).get("seq_num"),
                            (insp.get("if_2019") or {}).get("proto_version"),
                            (insp.get("if_2019") or {}).get("terminal_id_hex"),
                            (insp.get("if_2019") or {}).get("terminal_id_ascii_tentative"),
                            (insp.get("if_2019") or {}).get("seq_num"),
                            insp.get("cs_match"),
                            insp.get("length_total"),
                            insp.get("body_hex"),
                            reg_parsed.get("layout"),
                            reg_parsed.get("resolved_terminal_id"),
                            reg_parsed.get("manufacturer"),
                            reg_parsed.get("model"),
                            reg_parsed.get("vehicle_plate"),
                            {
                                "c2013_id": reg_parsed.get("cand_2013_id"),
                                "c2013_model": reg_parsed.get("cand_2013_model"),
                                "c2011_id": reg_parsed.get("cand_2011_id"),
                                "c2011_model": reg_parsed.get("cand_2011_model"),
                            } if _mid_str == "0x0100" else None,
                        )
                        try:
                            await db.avs_ia_frame_trace.insert_one(trace_doc)
                        except Exception:
                            logger.exception("Mongo insert avs_ia_frame_trace falló")
                except Exception:
                    logger.exception("Error en inspect_frame (forensic)")

                try:
                    parsed = parse_packet(frame)
                    if parsed and terminal_id_for_cleanup is None:
                        terminal_id_for_cleanup = parsed["terminal_id"]
                    if not parsed:
                        await _handle_frame(db, writer, frame)
                        continue

                    # Reassemble JT808 subpackets before passing large media payloads
                    # or multi-page 0x1205 recording inventories to the handler.
                    if parsed.get("is_fragmented"):
                        # A TCP connection can outlive an ICCID release/reuse.
                        # Include the immutable DVR lifecycle in the assembly key
                        # so fragments from different registrations never combine.
                        fragment_identity = ""
                        if parsed.get("msg_id") == 0x0801:
                            fragment_terminal = await db.avs_ia_terminals.find_one(
                                {"terminal_id": parsed["terminal_id"]},
                                {"_id": 0, "internal_device_id": 1},
                            ) or {}
                            fragment_identity = str(fragment_terminal.get("internal_device_id") or "").strip()
                            if not fragment_identity:
                                logger.warning("[avs-ia] fragmented media rejected: no internal identity terminal=%s",
                                               parsed["terminal_id"])
                                continue
                        total = int(parsed.get("package_total") or 0)
                        index = int(parsed.get("package_index") or 0)
                        if total > 4096 or index < 1 or index > total:
                            logger.warning("[avs-ia] rejected invalid fragmented message total=%s index=%s", total, index)
                            continue
                        fragments = getattr(writer, "_avs_ia_fragments", None)
                        if fragments is None:
                            fragments = {}
                            writer._avs_ia_fragments = fragments

                        # Streamax AD Plus increments the JT808 header sequence for
                        # every 0x0801 media fragment. Its package index/total are the
                        # stable transfer identity; grouping by seq_num strands every
                        # fragment in a separate incomplete assembly.
                        is_media_upload = parsed["msg_id"] == 0x0801
                        key = ((parsed["msg_id"], total, fragment_identity)
                               if is_media_upload else (parsed["msg_id"], parsed["seq_num"]))
                        now = datetime.now(timezone.utc)
                        # Bound memory if a terminal disconnects mid-transfer.
                        for stale_key, stale_entry in list(fragments.items()):
                            seen_at = stale_entry.get("last_seen_at")
                            if seen_at and (now - seen_at).total_seconds() > 120:
                                fragments.pop(stale_key, None)

                        fragment_body = parsed["body"]
                        first_media_id = (
                            int.from_bytes(fragment_body[:4], "big")
                            if is_media_upload and index == 1 and len(fragment_body) >= 4
                            else None
                        )
                        entry = fragments.get(key)
                        if entry and is_media_upload and first_media_id is not None:
                            existing_media_id = entry.get("media_id")
                            if existing_media_id is not None and existing_media_id != first_media_id:
                                # A new media ID means a new transfer reused the same
                                # fragment-count key; discard only the incomplete old one.
                                fragments.pop(key, None)
                                entry = None
                        if entry is None:
                            entry = {
                                "total": total, "parts": {}, "base": parsed,
                                "media_id": first_media_id, "internal_device_id": fragment_identity or None,
                                "last_seen_at": now,
                            }
                            fragments[key] = entry
                        if (entry["total"] != total
                                or (is_media_upload and entry.get("internal_device_id") != fragment_identity)):
                            fragments.pop(key, None)
                            logger.warning("[avs-ia] fragmented message total mismatch key=%s", key)
                            continue
                        if index == 1:
                            entry["base"] = parsed
                            if first_media_id is not None:
                                entry["media_id"] = first_media_id
                        entry["parts"][index] = fragment_body
                        entry["last_seen_at"] = now
                        if parsed["msg_id"] == 0x1205:
                            writer.write(build_general_ack(
                                parsed["terminal_bcd"],
                                _next_server_seq(getattr(writer, "_avs_ia_resolved_id", parsed["terminal_id"])),
                                parsed["seq_num"],
                                parsed["msg_id"],
                            ))
                            await writer.drain()
                        if len(entry["parts"]) < total:
                            continue
                        if any(part_no not in entry["parts"] for part_no in range(1, total + 1)):
                            continue
                        merged = dict(entry["base"])
                        merged["body"] = b"".join(entry["parts"][part_no] for part_no in range(1, total + 1))
                        merged["is_fragmented"] = False
                        if is_media_upload:
                            merged["internal_device_id"] = fragment_identity
                        merged["fragment_ack_sent"] = parsed["msg_id"] == 0x1205
                        fragments.pop(key, None)
                        if is_media_upload:
                            logger.info(
                                "[avs-ia] reassembled 0x0801 terminal=%s media_id=%s fragments=%s bytes=%s",
                                getattr(writer, "_avs_ia_resolved_id", parsed["terminal_id"]),
                                entry.get("media_id"), total, len(merged["body"]),
                            )
                        await _handle_frame(db, writer, frame, parsed_override=merged)
                    else:
                        await _handle_frame(db, writer, frame, parsed_override=parsed)
                except Exception:
                    logger.exception("Error procesando frame")
    except (asyncio.IncompleteReadError, ConnectionResetError):
        close_reason = "connection_reset"
    except Exception as exc:
        close_reason = f"error:{type(exc).__name__}"
        logger.exception(f"Error en conexión {peer}")
    finally:
        if probe_peer:
            probe_ended_at = datetime.now(timezone.utc)
            try:
                await db["avs_ia_raw_probe_10064"].insert_one({
                    "probe_scope": "all_tcp_peers",
                    "peer_source": "tcp_socket_peer_as_seen_by_service",
                    "device_identity_confirmed": False,
                    "peer_ip": peer_ip,
                    "peer_port": int(peer[1]) if peer and len(peer) > 1 else None,
                    "started_at": probe_started_at,
                    "ended_at": probe_ended_at,
                    "duration_ms": int((asyncio.get_running_loop().time() - probe_started_monotonic) * 1000),
                    "bytes_received": probe_bytes_total,
                    "chunks_received": probe_chunks,
                    "sample_bytes": len(probe_sample),
                    "sample_hex": bytes(probe_sample).hex(),
                    "sample_base64": base64.b64encode(bytes(probe_sample)).decode("ascii"),
                    "sample_truncated": probe_bytes_total > len(probe_sample),
                    "close_reason": close_reason,
                    "terminal_id_observed": getattr(writer, "_avs_ia_resolved_id", None) or terminal_id_for_cleanup,
                    "captured_at": probe_ended_at,
                })
                logger.info(
                    "[raw-probe-all] session_end peer=%s duration_ms=%s bytes=%s chunks=%s sample_bytes=%s reason=%s",
                    peer, int((asyncio.get_running_loop().time() - probe_started_monotonic) * 1000),
                    probe_bytes_total, probe_chunks, len(probe_sample), close_reason,
                )
            except Exception:
                logger.exception("[raw-probe-all] No se pudo guardar la sesión peer=%s", peer)
        # El header JT808 de Streamax puede venir en ceros; limpiar usando
        # la identidad canónica asociada al writer, nunca el BCD crudo.
        cleanup_id = getattr(writer, "_avs_ia_resolved_id", None) or terminal_id_for_cleanup
        removed_current = bool(cleanup_id and active_connections.get(cleanup_id) is writer)
        if removed_current:
            active_connections.pop(cleanup_id, None)
        print(
            f"[avs-ia] ✗ desconexión peer={peer} terminal={cleanup_id or 'unknown'} "
            f"reason={close_reason} active_writer_removed={removed_current}"
        )
        try:
            writer.close()
            await writer.wait_closed()
        except Exception:
            pass


# ═══════════════════════════════════════════════════════════════════════════
# AUTO-HEALER de identidad — corre en el backend HTTP (que SÍ se redeploya
# automáticamente). Cada N segundos barre Mongo y re-asocia docs huérfanos
# "unknown-*" a la única cámara canónica con ICCID válido. Esta función es
# IDEMPOTENTE y no requiere que el servicio TCP standalone esté con código
# nuevo — opera 100% sobre Mongo. Si en el futuro hay múltiples cámaras
# canónicas, la heurística es: unknown-<ip>-<port> matchea la cámara real
# cuya peer_ip coincide.
# ═══════════════════════════════════════════════════════════════════════════

_auto_healer_task: Optional[asyncio.Task] = None


async def _identity_auto_healer_loop(db) -> None:
    """Loop infinito: cada 8s re-mapea huérfanos a la cámara real.

    Políticas de seguridad:
      1) Nunca merge entre cámaras canónicas (no toca docs con ICCID
         válido en origen).
      2) Si hay más de una cámara canónica, usa peer_ip para elegir.
      3) Si no hay ninguna cámara canónica, no hace nada (no existe
         destino válido donde mover datos).
    """
    import re as _re
    logger.info("[avs-ia] 🩺 auto-healer de identidad arrancando (intervalo 8s)")
    while True:
        try:
            await asyncio.sleep(8)
            # 1) Buscar cámaras canónicas (ICCID válido, no superseded,
            #    no 000000...)
            canonicals = [
                c async for c in db.avs_ia_terminals.find(
                    {
                        "superseded_by": {"$exists": False},
                        "terminal_id": {"$not": {"$regex": "^(unknown-|000000)"}},
                    },
                    {"terminal_id": 1, "peer_ip": 1, "last_peer": 1, "_id": 0},
                )
            ]
            canonicals = [
                c for c in canonicals
                if c.get("terminal_id") and len(c["terminal_id"]) >= 10
            ]
            if not canonicals:
                continue

            # 2) Encontrar unknowns activos (no superseded)
            unknowns = [
                u async for u in db.avs_ia_terminals.find(
                    {
                        "terminal_id": {"$regex": "^(unknown-|000000)"},
                        "superseded_by": {"$exists": False},
                    },
                    {"terminal_id": 1, "last_peer": 1, "peer_ip": 1, "_id": 0},
                )
            ]
            if not unknowns:
                continue

            # 3) Para cada unknown, decidir a qué canonical mapear
            for u in unknowns:
                u_id = u["terminal_id"]
                u_peer_ip = u.get("peer_ip")
                if not u_peer_ip:
                    # Intentar extraer de "unknown-<ip>-<port>" o de last_peer
                    m = _re.match(r"^unknown-([^-]+)-\d+$", u_id)
                    if m:
                        u_peer_ip = m.group(1)
                    elif u.get("last_peer"):
                        u_peer_ip = u["last_peer"].split(":")[0]
                # Seleccionar canonical destino
                target = None
                if len(canonicals) == 1:
                    target = canonicals[0]["terminal_id"]
                else:
                    # Multi-cam: por peer_ip
                    for c in canonicals:
                        c_ip = c.get("peer_ip") or (c.get("last_peer") or "").split(":")[0]
                        if c_ip and c_ip == u_peer_ip:
                            target = c["terminal_id"]
                            break
                if not target:
                    continue
                # 4) Migrar: alertas, telemetría, y marcar unknown como obsoleto
                try:
                    res_al = await db.avs_ia_alertas.update_many(
                        {"terminal_id": u_id},
                        {
                            "$set": {
                                "ignored_pre_assignment": True,
                                "ignored_reason": "event_received_while_terminal_identity_was_unresolved",
                                "ignored_at": datetime.now(timezone.utc),
                                "auto_healed": True,
                            },
                            "$unset": {"tenant_id": "", "empresa_id": "", "cliente_id": ""},
                        },
                    )
                    res_tm = await db.telemetry.update_many(
                        {"terminal_id": u_id},
                        {"$set": {"terminal_id": target, "auto_healed": True}},
                    )
                    await db.avs_ia_terminals.update_one(
                        {"terminal_id": u_id},
                        {"$set": {"superseded_by": target, "connection_status": "offline"}},
                    )
                    # Además propagamos el peer_ip real a la cámara target para
                    # ayudar a futuras resoluciones por peer_ip (si el standalone
                    # llega a tener el código bueno en el futuro).
                    if u_peer_ip:
                        await db.avs_ia_terminals.update_one(
                            {"terminal_id": target},
                            {
                                "$set": {
                                    "peer_ip": u_peer_ip,
                                    "last_peer": u.get("last_peer") or f"{u_peer_ip}:0",
                                    "last_seen_at": datetime.now(timezone.utc),
                                }
                            },
                        )
                    if res_al.modified_count or res_tm.modified_count:
                        logger.info(
                            f"[avs-ia] 🩺 auto-healed {u_id} → {target} "
                            f"(alertas={res_al.modified_count} tele={res_tm.modified_count})"
                        )
                except Exception:
                    logger.exception(f"[avs-ia] auto-healer fallo mergeando {u_id} → {target}")
        except asyncio.CancelledError:
            logger.info("[avs-ia] 🩺 auto-healer cancelado")
            raise
        except Exception:
            logger.exception("[avs-ia] auto-healer loop crash (continuando)")


async def start_identity_auto_healer(db) -> None:
    """Idempotente: arranca el loop del auto-healer si aún no corre.
    Además crea un TTL index sobre avs_ia_resolution_trace para que la
    colección no crezca indefinidamente (datos expiran a las 2 horas).
    """
    global _auto_healer_task
    try:
        await db["avs_ia_resolution_trace"].create_index(
            "at", expireAfterSeconds=7200, name="at_ttl_2h"
        )
    except Exception:
        logger.exception("No pude crear TTL index en avs_ia_resolution_trace")
    # Desactivado por política de identidad: nunca reasignar alertas/telemetría
    # desde unknown-* a otro DVR usando heurísticas de IP o cantidad de cámaras.
    logger.info("[avs-ia][identity] auto-healer desactivado; historial no se fusiona")
    return


async def stop_identity_auto_healer() -> None:
    global _auto_healer_task
    if _auto_healer_task and not _auto_healer_task.done():
        _auto_healer_task.cancel()
        try:
            await _auto_healer_task
        except Exception:
            pass
    _auto_healer_task = None


async def start_avs_ia_server(app, db) -> None:
    """Lanza el asyncio.Server TCP en 0.0.0.0:AVS_IA_TCP_PORT.

    Iter 78 (follow-up) — Multi-worker safety.
    En producción el backend corre con uvicorn --workers N. Cada worker
    es un proceso independiente y el `_tcp_server` global es per-proceso
    → los N workers intentan bindear al mismo puerto y los N-1 restantes
    fallan con errno 98 "Address already in use". El `except OSError`
    capturaba la excepción, pero asyncio igual imprime su propio
    "ERROR: error while attempting to bind..." ANTES de lanzar el error,
    lo que ensucia los logs de prod.

    Solución: bindeamos el socket nosotros con `socket.bind()` (que no
    pasa por el logger de asyncio), detectamos errno 98 ANTES de llamar
    a asyncio.start_server, y en ese caso logueamos como INFO (no error)
    y salimos sin crashear. El worker que ganó el bind sirve el TCP;
    los otros responden solo HTTP (y `/api/avs-ia/status` muestra
    `tcp_server_up=false` en los que no bindearon — es esperado).

    Limitación conocida: `active_connections` es per-proceso. Si el
    operador envía `POST /avs-ia/stream/start` y la petición cae en un
    worker sin la conexión del terminal, devolverá 404. Para MVP esto
    es aceptable; si se vuelve problema movemos `active_connections` a
    Redis / IPC.
    """
    # Captura forense temporal de todos los peers TCP; conserva hasta 4 KB por conexión y TTL de 7 días.
    # Colección aislada y retención de 7 días; no interviene en el parser JT808.
    try:
        await db["avs_ia_raw_probe_10064"].create_index(
            "captured_at", expireAfterSeconds=604800, name="captured_at_ttl_7d"
        )
    except Exception:
        logger.exception("[raw-probe-all] No pude crear índice TTL")
    # Backfill idempotente antes de aceptar conexiones JT808.
    # No reescribe terminal_id ni mueve alertas/telemetría históricas.
    await ensure_internal_device_ids(db)
    import socket
    global _tcp_server
    if _tcp_server is not None:
        return
    host = os.environ.get("AVS_IA_TCP_HOST", "0.0.0.0")
    port = int(os.environ.get("AVS_IA_TCP_PORT", "6015"))

    # ── 1) Bind manual con SO_REUSEPORT (multi-worker real) ──────────
    # SO_REUSEPORT (Linux ≥ 3.9) permite que N workers bindeen el MISMO
    # puerto simultáneamente; el kernel distribuye las conexiones
    # entrantes entre ellos. Así TODOS los workers quedan sanos y
    # ninguno falla con errno 98.
    #
    # Si por kernel viejo/OS raro no está disponible SO_REUSEPORT,
    # caemos al fallback anterior: uno gana, los demás salen limpios.
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.setblocking(False)
    sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    reuseport_ok = False
    if hasattr(socket, "SO_REUSEPORT"):
        try:
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEPORT, 1)
            reuseport_ok = True
        except (AttributeError, OSError):
            reuseport_ok = False
    try:
        sock.bind((host, port))
    except OSError as e:
        sock.close()
        if e.errno in (98, 48):  # 98=Linux EADDRINUSE, 48=macOS EADDRINUSE
            # Otro worker ya tomó el puerto SIN SO_REUSEPORT (kernel
            # viejo / OS sin soporte). NO es error — es esperado en
            # multi-worker. Logueamos como info y salimos limpio.
            print(
                f"[avs-ia] ℹ Puerto {port} ya en uso (sin SO_REUSEPORT) "
                f"→ este worker NO abre TCP (OK en multi-worker)."
            )
            return
        logger.exception(f"[avs-ia] Bind inesperado {host}:{port}: {e}")
        return
    sock.listen(128)

    # ── 2) Pasarle el socket ya bindeado a asyncio.start_server ────────
    async def _conn_cb(reader, writer):
        await _handle_client(db, reader, writer)

    try:
        _tcp_server = await asyncio.start_server(_conn_cb, sock=sock)
        app.state.avs_ia_server = _tcp_server
        print(f"[avs-ia] 🚀 TCP JT808 escuchando en {host}:{port} (reuseport={reuseport_ok})")
    except Exception as e:
        logger.exception(f"[avs-ia] start_server falló: {e}")
        try:
            sock.close()
        except Exception:
            pass
        _tcp_server = None


async def stop_avs_ia_server(app) -> None:
    """Cierra el TCP server en shutdown. Idempotente."""
    global _tcp_server
    srv = _tcp_server
    if srv is None:
        return
    try:
        srv.close()
        await srv.wait_closed()
        print("[avs-ia] TCP JT808 detenido")
    except Exception:
        logger.exception("[avs-ia] Error cerrando TCP server")
    finally:
        _tcp_server = None
        for tid, w in list(active_connections.items()):
            try:
                w.close()
            except Exception:
                pass
        active_connections.clear()


# ═══════════════════════════════════════════════════════════════════════════
# REST API — namespace propio /api/avs-ia/*
# ═══════════════════════════════════════════════════════════════════════════

avs_ia_router = APIRouter(prefix="/api/avs-ia", tags=["avs_ia"])


@avs_ia_router.get("/status")
async def avs_ia_status(request: Request, user: CurrentUser = Depends(get_current_user)):
    """Estado del servidor TCP y conexiones vivas.

    MODO MONOLÍTICO: lee `_tcp_server` local.
    MODO DISTRIBUIDO: lee el heartbeat que el servicio standalone
    escribe en la colección `avs_ia_server_health` cada 15 s. Si el
    heartbeat es fresco (< 30 s), reportamos el TCP como arriba.
    """
    local_up = _tcp_server is not None
    local_terminals = list(active_connections.keys())
    local_count = len(active_connections)

    # Si el TCP local está arriba y tenemos terminales acá, es modo
    # monolítico — reportar eso directamente.
    if local_up:
        return {
            "tcp_server_up": True,
            "mode": "monolithic",
            "active_terminals": local_terminals,
            "count": local_count,
        }

    # Modo distribuido: leer heartbeat del servicio standalone.
    hb = None
    hb_error = None
    try:
        db = request.app.state.db
        hb = await db["avs_ia_server_health"].find_one(
            {"service": "avs_ia_tcp"},
            sort=[("last_seen_at", -1)],
        )
    except Exception as e:
        hb_error = f"{type(e).__name__}: {e}"

    if hb and hb.get("last_seen_at"):
        last_seen = hb["last_seen_at"]
        # Normalizar tz
        if last_seen.tzinfo is None:
            last_seen = last_seen.replace(tzinfo=timezone.utc)
        age = (datetime.now(timezone.utc) - last_seen).total_seconds()
        if age < 30:
            return {
                "tcp_server_up": True,
                "mode": "distributed",
                "standalone_last_seen_sec_ago": int(age),
                "active_terminals": hb.get("active_terminals", []),
                "count": int(hb.get("count", 0)),
            }
        # Heartbeat presente pero obsoleto → útil para diagnóstico
        return {
            "tcp_server_up": False,
            "mode": "distributed",
            "active_terminals": [],
            "count": 0,
            "offline_reason": "stale_heartbeat",
            "standalone_last_seen_sec_ago": int(age),
        }

    # Ni local ni distribuido saludable → TCP OFFLINE.
    return {
        "tcp_server_up": False,
        "mode": "monolithic" if local_up else "distributed",
        "active_terminals": [],
        "count": 0,
        "offline_reason": (
            "no_heartbeat_document_in_db"
            if hb is None and hb_error is None else
            ("db_error:" + hb_error) if hb_error else
            "heartbeat_missing_last_seen_at"
        ),
    }


@avs_ia_router.get("/terminals")
async def avs_ia_terminals(request: Request, user: CurrentUser = Depends(get_current_user)):
    """Lista de terminales registrados (histórico desde Mongo).

    online = terminal_id ∈ writers vivos. En modo distribuido los writers
    viven en el proceso standalone, así que leemos la lista de terminales
    activos del heartbeat `avs_ia_server_health`. En modo monolítico
    caemos a `active_connections` local.

    Además clasificamos como ``recently_active`` cualquier terminal que
    mandó una trama en los últimos 120 s, aunque el socket actual esté
    cerrado — muchas cámaras JT/T 808 abren TCP, envían 0x0B12 y cierran,
    así que un panel estricto de "ONLINE" sólo mostraría 0 la mayor
    parte del tiempo.
    """
    db = request.app.state.db

    # Set de terminales ONLINE según el servicio TCP real.
    online_set = set(active_connections.keys())  # modo monolítico
    # Lista completa de active_terminals del heartbeat (incluye unknown-*)
    heartbeat_active: list = []
    try:
        hb = await db["avs_ia_server_health"].find_one(
            {"service": "avs_ia_tcp"},
            sort=[("last_seen_at", -1)],
        )
        if hb and hb.get("last_seen_at"):
            last_seen = hb["last_seen_at"]
            if last_seen.tzinfo is None:
                last_seen = last_seen.replace(tzinfo=timezone.utc)
            age = (datetime.now(timezone.utc) - last_seen).total_seconds()
            # Heartbeat fresco → distribuido autoritativo.
            if age < 30:
                heartbeat_active = list(hb.get("active_terminals", []) or [])
                online_set = set(heartbeat_active)
    except Exception:
        logger.exception("No pude leer avs_ia_server_health para /terminals")

    # Filtramos terminales "superseded" (unknown-* reemplazados por ICCID
    # real) para que el panel no muestre duplicados fantasma.
    terminal_query = {"superseded_by": {"$exists": False}, "deleted_at": None}
    if user.role != "super_admin":
        company_id = str(user.empresa_id)
        terminal_query["$or"] = [{"empresa_id": company_id}, {"tenant_id": company_id}]
    # Los usuarios de una empresa cliente solo ven los DVR asignados a su cliente.
    if user.role == "cliente":
        if not user.cliente_id:
            return {"terminals": []}
        terminal_query["cliente_id"] = str(user.cliente_id)
    rows = [
        r async for r in db.avs_ia_terminals.find(
            terminal_query,
            {"_id": 0},
        ).sort("last_seen_at", -1)
    ]
    # Los datos variables pertenecen a la identidad física, no a una SIM.
    identity_ids = list({
        str(row.get("internal_device_id") or "").strip()
        for row in rows if str(row.get("internal_device_id") or "").strip()
    })
    devices_by_id = {}
    if identity_ids:
        devices_by_id = {
            str(device.get("_id")): device
            async for device in db.avs_ia_devices.find(
                {"_id": {"$in": identity_ids}},
                {"_id": 1, "dvr_id": 1, "alias": 1, "vehicle_plate": 1, "vin": 1,
                 "driver_id": 1, "driver_name": 1, "driver_code": 1,
                 "active_iccid": 1, "active_terminal_id": 1, "active_sim_display_id": 1, "iccid_history": 1},
            )
        }
        for row in rows:
            device = devices_by_id.get(str(row.get("internal_device_id") or "").strip())
            if device:
                for field in ("dvr_id", "alias", "vehicle_plate", "vin",
                              "driver_id", "driver_name", "driver_code",
                              "active_iccid", "active_terminal_id", "active_sim_display_id", "iccid_history"):
                    if field in device:
                        row[field] = device[field]
    # PROXY ONLINE: si una cámara canónica (ICCID) no está directamente en
    # active_terminals pero SÍ hay un unknown-<peer_ip>-* activo cuyo IP
    # coincide con el peer_ip canónico, consideramos a la cámara ONLINE.
    # Esto cubre el caso en que el standalone viejo registra las
    # conexiones con unknown-* pero la cámara real sigue estando conectada.
    now = datetime.now(timezone.utc)
    import re as _re
    unknown_ips = set()
    for at in heartbeat_active:
        if isinstance(at, str) and at.startswith("unknown-"):
            m = _re.match(r"^unknown-([^-]+)-\d+$", at)
            if m:
                unknown_ips.add(m.group(1))
    for r in rows:
        tid = r.get("terminal_id")
        directly_online = tid in online_set
        proxy_online = False
        if not directly_online and unknown_ips:
            cam_ip = r.get("peer_ip") or (r.get("last_peer") or "").split(":")[0]
            if cam_ip and cam_ip in unknown_ips:
                proxy_online = True
        # CRÍTICO: "online" debe exigir también haber recibido una trama
        # JT/T 808 REAL en los últimos 120 s. Las cámaras JT/T 808
        # envían heartbeat ``0x0002`` cada ~60 s; si no hay trama fresca,
        # el socket que dice el standalone está en "active_terminals" es
        # un zombie (quedó medio abierto después de cortar energía al
        # DVR) y la cámara está APAGADA. Reportar "online" en ese caso
        # engañaría al operador y comprometería las decisiones de
        # monitoreo.
        ls_raw = r.get("last_seen_at")
        ls_fresh = False
        age_s_check: Optional[float] = None
        if isinstance(ls_raw, datetime):
            _ls = ls_raw if ls_raw.tzinfo else ls_raw.replace(tzinfo=timezone.utc)
            age_s_check = (now - _ls).total_seconds()
            ls_fresh = age_s_check < 120
        candidate_online = directly_online or proxy_online
        r["online"] = bool(candidate_online and ls_fresh)
        r["online_via_proxy"] = bool(proxy_online and ls_fresh)
        # Diagnóstico para el frontend: si el socket figura abierto
        # pero no hay trama fresca, dejamos un flag explícito.
        r["socket_open_but_silent"] = bool(
            candidate_online and not ls_fresh
        )
        # recently_active: trama en los últimos 2 min aunque el socket
        # ya esté cerrado. Útil para cámaras que abren TCP corto.
        if age_s_check is not None:
            r["seconds_since_last_frame"] = int(age_s_check)
            r["recently_active"] = (age_s_check < 120) and not r["online"]
        else:
            r["seconds_since_last_frame"] = None
            r["recently_active"] = False
        # Serializar datetimes a ISO con tz UTC explícita (ver /alerts).
        for dt_field in ("last_seen_at", "last_register_at", "first_seen_at", "alias_updated_at"):
            v = r.get(dt_field)
            if isinstance(v, datetime):
                if v.tzinfo is None:
                    v = v.replace(tzinfo=timezone.utc)
                r[dt_field] = v.isoformat()
    rows = _collapse_dvr_terminal_rows(rows)
    return {"terminals": rows}


@avs_ia_router.get("/telemetry/{terminal_id}")
async def avs_ia_telemetry(
    terminal_id: str,
    request: Request,
    limit: int = 50,
    user: CurrentUser = Depends(get_current_user),
):
    """Últimos N puntos de telemetría de un terminal."""
    db = request.app.state.db
    rows = [
        r async for r in db.telemetry.find({"terminal_id": terminal_id}, {"_id": 0})
        .sort("received_at", -1)
        .limit(min(max(limit, 1), 500))
    ]
    return {"terminal_id": terminal_id, "points": rows}


@avs_ia_router.get("/live-map")
async def avs_ia_live_map(
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    """Cámaras AVS IA con su última posición GPS para el mapa en vivo.

    Combina:
      • lista de terminales (``avs_ia_terminals``, filtra superseded).
      • última fila de ``telemetry`` por terminal.

    Devuelve sólo cámaras con lat/lon válidos (no 0,0 ni NaN) y cuya
    última telemetría tenga <15 min — si una cámara dejó de reportar GPS
    por más de ese tiempo (unidad apagada, fuera de cobertura, DVR
    reiniciando) desaparece del mapa para que el operador no actúe
    sobre una posición vieja que ya no refleja dónde está el vehículo.
    """
    db = request.app.state.db
    now = datetime.now(timezone.utc)
    STALE_AFTER_S = 15 * 60  # 15 minutos sin ping GPS → cámara se oculta

    # 1) Terminales canónicos vivos (excluyendo superseded/unknown-*)
    terminal_query = {
        "superseded_by": {"$exists": False},
        "deleted_at": None,
        "enabled": {"$ne": False},
        "assignment_status": "assigned",
        "terminal_id": {"$not": {"$regex": r"^unknown-"}},
    }
    if user.role != "super_admin":
        terminal_query["tenant_id"] = str(user.empresa_id)
    terminals_cursor = db.avs_ia_terminals.find(
        terminal_query,
        {"_id": 0, "terminal_id": 1, "alias": 1, "placa": 1,
         "vehicle_plate": 1, "vin": 1, "driver_id": 1, "driver_name": 1,
         "driver_code": 1, "last_seen_at": 1},
    )
    terminals = {t["terminal_id"]: t async for t in terminals_cursor}
    if not terminals:
        return {"cameras": [], "fetched_at": now.isoformat()}

    # 2) Última telemetría por terminal (una agregación eficiente)
    pipeline = [
        {"$match": {"terminal_id": {"$in": list(terminals.keys())}}},
        {"$sort": {"received_at": -1}},
        {
            "$group": {
                "_id": "$terminal_id",
                "lat": {"$first": "$lat"},
                "lon": {"$first": "$lon"},
                "speed_kmh": {"$first": "$speed_kmh"},
                "direction": {"$first": "$direction"},
                "alarm_flag": {"$first": "$alarm_flag"},
                "device_time": {"$first": "$device_time"},
                "received_at": {"$first": "$received_at"},
            }
        },
    ]
    cameras: list = []
    async for row in db.telemetry.aggregate(pipeline):
        tid = row["_id"]
        lat = row.get("lat")
        lon = row.get("lon")
        # Filtrar GPS inválido (0,0 o fuera de rango o NaN)
        try:
            lat_f = float(lat)
            lon_f = float(lon)
        except Exception:
            continue
        if lat_f != lat_f or lon_f != lon_f:  # NaN
            continue
        if lat_f == 0 and lon_f == 0:
            continue
        if not (-90 <= lat_f <= 90 and -180 <= lon_f <= 180):
            continue
        received = row.get("received_at")
        if isinstance(received, datetime):
            if received.tzinfo is None:
                received = received.replace(tzinfo=timezone.utc)
            age_s = (now - received).total_seconds()
            # Umbral configurable arriba (15 min por default). Durante
            # ese intervalo la cámara sigue visible aunque no haya
            # llegado un ping nuevo, para absorber jitter de red LTE.
            if age_s > STALE_AFTER_S:
                continue
            received_iso = received.isoformat()
        else:
            age_s = None
            received_iso = None
        t = terminals.get(tid, {})
        cameras.append({
            "terminal_id": tid,
            "terminal_suffix": str(tid)[-6:],
            "alias": t.get("alias") or None,
            "placa": t.get("vehicle_plate") or t.get("placa") or None,
            "vehicle_plate": t.get("vehicle_plate") or t.get("placa") or None,
            "vin": t.get("vin") or None,
            "driver_id": t.get("driver_id") or None,
            "driver_name": t.get("driver_name") or None,
            "driver_code": t.get("driver_code") or None,
            "lat": lat_f,
            "lng": lon_f,  # el frontend usa lng
            "speed_kmh": row.get("speed_kmh"),
            "direction": row.get("direction"),
            "alarm_flag": row.get("alarm_flag", 0),
            "last_gps_at": received_iso,
            "seconds_since_last_gps": int(age_s) if age_s is not None else None,
        })
    return {"cameras": cameras, "fetched_at": now.isoformat()}


@avs_ia_router.get("/frame-trace")
async def avs_ia_frame_trace(
    request: Request,
    msg_id: Optional[str] = None,
    limit: int = 20,
    user: CurrentUser = Depends(get_current_user),
):
    """Devuelve las últimas trazas forenses capturadas por `inspect_frame`.

    Diagnóstico de compatibilidad JT808 2013 vs 2019. Útil para ver
    exactamente qué bytes llegan en el header de la cámara Streamax
    AD Plus y determinar por qué el `terminal_id` lega como ceros.

    Query params:
      - msg_id: filtra por tipo (ej. "0x0100", "0x0B12"). Opcional.
      - limit: máximo 100.
    """
    db = request.app.state.db
    q: Dict[str, Any] = {}
    if msg_id:
        # inspect_frame guarda msg_id con "0x" minúscula y los hex en mayúscula
        # (ej. "0x0100"). Normalizamos la entrada para matchearlo exacto sin
        # importar cómo el cliente lo escriba ("0x0100", "0X0100", "100").
        m = msg_id.strip()
        if m.lower().startswith("0x"):
            m = m[2:]
        try:
            q["msg_id"] = f"0x{int(m, 16):04X}"
        except Exception:
            q["msg_id"] = msg_id  # fallback, best effort
    limit = max(1, min(int(limit), 100))
    cursor = db.avs_ia_frame_trace.find(q).sort("received_at", -1).limit(limit)
    rows = []
    async for d in cursor:
        d["_id"] = str(d["_id"])
        if "received_at" in d and isinstance(d["received_at"], datetime):
            d["received_at"] = d["received_at"].isoformat()
        rows.append(d)
    return {"count": len(rows), "items": rows}


@avs_ia_router.post("/debug/kick-all")
async def avs_ia_debug_kick_all(
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    """Debug: encola un comando ``kick_all`` para que el servicio AVS IA
    standalone cierre TODOS los sockets activos y fuerce a cada cámara a
    reconectar — con lo que vuelven a enviar un 0x0100 Register nuevo y
    podemos capturar el body hex completo con identidad real.

    Útil únicamente durante la auditoría de identidad JT808. Operación
    reversible, no modifica configuración persistente.
    """
    db = request.app.state.db
    doc = {
        "terminal_id": "*",
        "cmd": "kick_all",
        "status": "pending",
        "created_at": datetime.now(timezone.utc),
        "created_by": getattr(user, "user_id", None),
    }
    res = await db["avs_ia_commands_pending"].insert_one(doc)
    return {
        "ok": True,
        "queued": True,
        "command_id": str(res.inserted_id),
        "note": "El standalone cerrará sockets en el próximo poll (<3s).",
    }


@avs_ia_router.get("/debug/resolution-trace")
async def avs_ia_debug_resolution_trace(
    request: Request,
    limit: int = 20,
    user: CurrentUser = Depends(get_current_user),
):
    """Devuelve las últimas N decisiones del handler sobre resolved_id.
    Cada entrada muestra peer, header, cuántas canonicals vió y por qué
    resolvió como lo hizo. Es LA herramienta definitiva para debuggear
    'por qué la cámara aparece como unknown-*'.
    """
    db = request.app.state.db
    rows = [
        r async for r in db["avs_ia_resolution_trace"].find({}, {"_id": 0})
        .sort("at", -1).limit(max(1, min(limit, 100)))
    ]
    return {"count": len(rows), "entries": rows}


@avs_ia_router.get("/debug/resolution-trace-open")
async def avs_ia_debug_resolution_trace_open(
    request: Request,
    limit: int = 20,
):
    """Versión sin auth para poder consultar desde fuera del panel."""
    db = request.app.state.db
    rows = [
        r async for r in db["avs_ia_resolution_trace"].find({}, {"_id": 0})
        .sort("at", -1).limit(max(1, min(limit, 100)))
    ]
    return {"count": len(rows), "entries": rows}


@avs_ia_router.get("/debug/video-pipeline/{terminal_id}")
async def avs_ia_debug_video_pipeline(
    terminal_id: str,
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    """Diagnóstico COMPLETO de la cadena de video de una cámara.

    Verifica eslabón por eslabón:
      1. ¿El terminal está online en el heartbeat del standalone?
      2. ¿Hay comandos 0x9101 pendientes/despachados recientes?
      3. ¿El DVR nos respondió con 0x0001 (ACK) a esos comandos?
      4. ¿ZLM es alcanzable desde el backend?
      5. ¿ZLM tiene algún stream activo que coincida con esta cámara?
      6. ¿Qué URL HLS deberíamos usar?
    """
    import httpx
    db = request.app.state.db
    now = datetime.now(timezone.utc)
    report: Dict[str, Any] = {
        "terminal_id": terminal_id,
        "generated_at": now.isoformat(),
        "steps": [],
        "verdict": "",
        "next_action": "",
    }

    # Paso 1 — heartbeat / online
    online = False
    active_list: list = []
    hb_age: Optional[float] = None
    try:
        hb = await db["avs_ia_server_health"].find_one(
            {"service": "avs_ia_tcp"}, sort=[("last_seen_at", -1)]
        )
        if hb and hb.get("last_seen_at"):
            ls = hb["last_seen_at"]
            if ls.tzinfo is None:
                ls = ls.replace(tzinfo=timezone.utc)
            hb_age = (now - ls).total_seconds()
            active_list = list(hb.get("active_terminals", []) or [])
            online = terminal_id in active_list
    except Exception as e:
        report["steps"].append({"step": 1, "name": "heartbeat", "error": str(e)})
    report["steps"].append({
        "step": 1,
        "name": "standalone_online",
        "ok": online and (hb_age is not None and hb_age < 30),
        "heartbeat_age_sec": hb_age,
        "active_terminals_sample": active_list[:10],
        "terminal_in_active": online,
    })

    # Paso 2 — últimos comandos
    cmds = [
        c async for c in db["avs_ia_commands_pending"].find(
            {"$or": [
                {"terminal_id": terminal_id},
                {"requested_terminal_id": terminal_id},
            ]},
            {"_id": 0},
        ).sort("created_at", -1).limit(5)
    ]
    for c in cmds:
        for k in ("created_at", "sent_at", "errored_at", "last_try_no_conn_at"):
            v = c.get(k)
            if isinstance(v, datetime):
                if v.tzinfo is None:
                    v = v.replace(tzinfo=timezone.utc)
                c[k] = v.isoformat()
    report["steps"].append({
        "step": 2,
        "name": "recent_commands",
        "ok": len(cmds) > 0,
        "count": len(cmds),
        "latest": cmds[0] if cmds else None,
        "all": cmds,
    })

    # Paso 3 — ACKs del DVR (0x0001)
    acks = [
        a async for a in db["avs_ia_dvr_responses"].find(
            {"terminal_id": terminal_id},
            {"_id": 0},
        ).sort("received_at", -1).limit(10)
    ]
    for a in acks:
        v = a.get("received_at")
        if isinstance(v, datetime):
            if v.tzinfo is None:
                v = v.replace(tzinfo=timezone.utc)
            a["received_at"] = v.isoformat()
    ack_9101 = next((a for a in acks if a.get("acked_msg_id") == "0x9101"), None)
    ack_9102 = next((a for a in acks if a.get("acked_msg_id") == "0x9102"), None)
    report["steps"].append({
        "step": 3,
        "name": "dvr_acks",
        "ok": ack_9101 is not None,
        "ack_9101": ack_9101,
        "ack_9102": ack_9102,
        "all_recent": acks,
        "note": "Si ack_9101 es None → el DVR no recibió/no respondió nuestro comando de video. "
                "Si result_text != 'success' → el firmware del DVR rechazó el comando.",
    })

    # Paso 3b — Frames que el DVR mandó DESPUÉS del último sent_at.
    # Clave para saber si el DVR siguió vivo (heartbeats 0x0002) pero
    # simplemente IGNORÓ nuestro 0x9101 (payload no soportado).
    post_frames_summary: Dict[str, Any] = {"available": False}
    try:
        latest_sent = None
        for c in cmds:
            if c.get("status") == "sent" and c.get("sent_at"):
                latest_sent = c["sent_at"]
                break
        if latest_sent:
            # sent_at viene ya serializado como ISO string → parsear a datetime
            from datetime import datetime as _dt
            sent_dt = _dt.fromisoformat(latest_sent.replace("Z", "+00:00"))
            post = [
                r async for r in db["avs_ia_resolution_trace"].find(
                    {
                        "final_resolved_id": terminal_id,
                        "at": {"$gt": sent_dt},
                    },
                    {"_id": 0, "msg_id": 1, "at": 1},
                ).sort("at", 1).limit(50)
            ]
            for p in post:
                v = p.get("at")
                if isinstance(v, datetime):
                    if v.tzinfo is None:
                        v = v.replace(tzinfo=timezone.utc)
                    p["at"] = v.isoformat()
            msg_counts: Dict[str, int] = {}
            for p in post:
                mid = p.get("msg_id", "?")
                msg_counts[mid] = msg_counts.get(mid, 0) + 1
            post_frames_summary = {
                "available": True,
                "sent_at": latest_sent,
                "frames_after_send": len(post),
                "msg_id_counts": msg_counts,
                "first_5": post[:5],
                "last_5": post[-5:] if len(post) > 5 else [],
            }
    except Exception as e:
        post_frames_summary = {"available": False, "error": str(e)}
    report["steps"].append({
        "step": 3.5,
        "name": "dvr_activity_after_send",
        "ok": post_frames_summary.get("frames_after_send", 0) > 0,
        **post_frames_summary,
        "interpretation": (
            "Si hay heartbeats 0x0002 después del sent_at pero ningún 0x0001 → "
            "el DVR está vivo pero IGNORÓ el 0x9101 (payload no reconocido por el firmware). "
            "Si NO hay nada después del sent_at → el socket se cerró al recibir el 0x9101."
        ),
    })

    # Paso 4 — ZLM reachable
    zlm_url = (
        os.environ.get("ZLM_INTERNAL_URL")
        or os.environ.get("ZML_INTERNAL_URL")
        or os.environ.get("ZLMEDIAKIT_INTERNAL_URL")
    )
    zlm_secret = (
        os.environ.get("ZLM_SECRET")
        or os.environ.get("ZLM_API_SECRET")
        or os.environ.get("ZML_SECRET")
        or os.environ.get("ZLMEDIAKIT_SECRET")
    )
    zlm_public = os.environ.get("ZLM_PUBLIC_URL")
    zlm_tcp_host = os.environ.get("ZLM_TCP_HOST")
    zlm_tcp_port = os.environ.get("ZLM_TCP_PORT", "1078")
    zlm_step: Dict[str, Any] = {
        "step": 4,
        "name": "zlm_api_reachable",
        "zlm_internal_url": zlm_url,
        "zlm_public_url": zlm_public,
        "zlm_tcp_host": zlm_tcp_host,
        "zlm_tcp_port": zlm_tcp_port,
        "has_secret": bool(zlm_secret),
    }
    zlm_api_ok = False
    zlm_config: Dict[str, Any] = {}
    if zlm_url and zlm_secret:
        url_norm = zlm_url.strip()
        if not (url_norm.startswith("http://") or url_norm.startswith("https://")):
            url_norm = "http://" + url_norm
        try:
            async with httpx.AsyncClient(timeout=5.0) as c:
                r = await c.get(
                    f"{url_norm.rstrip('/')}/index/api/getServerConfig",
                    params={"secret": zlm_secret},
                )
            zlm_api_ok = r.status_code == 200
            zlm_step["http_status"] = r.status_code
            try:
                cfg = r.json()
                if isinstance(cfg, dict) and cfg.get("code") == 0:
                    data = cfg.get("data") or []
                    if isinstance(data, list) and data:
                        c0 = data[0]
                        # Extraer solo los campos útiles para diagnosticar
                        # ingest de JT1078, no todo (secret, etc).
                        zlm_config = {
                            "http_port": c0.get("http.port") or c0.get("http", {}).get("port") if isinstance(c0.get("http"), dict) else c0.get("http.port"),
                            "rtsp_port": c0.get("rtsp.port"),
                            "rtmp_port": c0.get("rtmp.port"),
                            "shell_port": c0.get("shell.port"),
                            "rtp_proxy_port": c0.get("rtp_proxy.port") or c0.get("rtp_proxy", {}).get("port") if isinstance(c0.get("rtp_proxy"), dict) else None,
                        }
                        zlm_step["config_subset"] = zlm_config
            except Exception:
                zlm_step["body_preview"] = (r.text or "")[:300]
        except Exception as e:
            zlm_step["error"] = str(e)
    zlm_step["ok"] = zlm_api_ok
    report["steps"].append(zlm_step)

    # Paso 5 — stream activo en ZLM
    active_streams: list = []
    stream_present = False
    if zlm_api_ok and zlm_url and zlm_secret:
        try:
            url_norm = zlm_url.strip()
            if not (url_norm.startswith("http://") or url_norm.startswith("https://")):
                url_norm = "http://" + url_norm
            async with httpx.AsyncClient(timeout=5.0) as c:
                r = await c.get(
                    f"{url_norm.rstrip('/')}/index/api/getMediaList",
                    params={"secret": zlm_secret},
                )
            if r.status_code == 200:
                js = r.json()
                data = js.get("data") or []
                if isinstance(data, list):
                    active_streams = [
                        {
                            "app": s.get("app"),
                            "stream": s.get("stream"),
                            "vhost": s.get("vhost"),
                            "schema": s.get("schema"),
                            "online": s.get("online"),
                        } for s in data
                    ]
                    # Match por stream id que contenga el terminal
                    for s in active_streams:
                        sid = str(s.get("stream") or "")
                        if terminal_id in sid:
                            stream_present = True
                            break
        except Exception as e:
            report["steps"].append({"step": 5, "name": "zlm_media_list_error", "error": str(e)})
    report["steps"].append({
        "step": 5,
        "name": "zlm_stream_received",
        "ok": stream_present,
        "active_streams_count": len(active_streams),
        "active_streams_sample": active_streams[:10],
        "note": "Si el stream NO aparece acá pero ack_9101 fue success → ZLM no está "
                "ingestando JT/T 1078. Hay que usar un build de ZLM con soporte JT1078 "
                "(wiki ZLMediaKit/JT1078) o un gateway JT1078 externo.",
    })

    # Paso 6 — URL HLS que el panel debería intentar
    hls_url = None
    if zlm_public:
        base = zlm_public.strip().rstrip("/")
        if not (base.startswith("http://") or base.startswith("https://")):
            base = "http://" + base
        app = os.environ.get("ZLM_APP", "live")
        hls_url = f"{base}/{app}/{terminal_id}_ch1/hls.m3u8"
    report["steps"].append({
        "step": 6,
        "name": "panel_hls_url",
        "ok": hls_url is not None,
        "hls_url": hls_url,
    })

    # Veredicto final
    s1 = report["steps"][0]["ok"]
    s2 = report["steps"][1]["ok"]
    s3 = report["steps"][2]["ok"]
    s4 = report["steps"][3]["ok"]
    s5 = report["steps"][4]["ok"]

    # Sub-estado del paso 2: ¿el standalone logró enviar el 0x9101 al socket?
    latest_cmd = report["steps"][1].get("latest") or {}
    cmd_status = latest_cmd.get("status")
    cmd_had_no_conn = bool(latest_cmd.get("last_try_no_conn_at"))
    cmd_error = latest_cmd.get("error")
    report["cmd_summary"] = {
        "status": cmd_status,
        "no_connection": cmd_had_no_conn,
        "error": cmd_error,
        "sent_at": latest_cmd.get("sent_at"),
    }

    if not s1:
        report["verdict"] = "❌ Standalone no reporta esta cámara ONLINE en el heartbeat"
        report["next_action"] = "Verificar que el DVR esté enviando frames (ver /debug/resolution-trace-open)"
    elif not s2:
        report["verdict"] = "❌ No hay comandos de video encolados"
        report["next_action"] = "Presionar 'Iniciar video' en el panel para encolar un 0x9101"
    elif not s4:
        report["verdict"] = "❌ ZLMediaKit no es alcanzable o el secret es incorrecto"
        report["next_action"] = "Verificar ZLM_INTERNAL_URL y ZLM_API_SECRET en Railway"
    elif cmd_status == "pending" and cmd_had_no_conn:
        report["verdict"] = (
            "❌ El dispatcher del standalone NO encontró el writer en active_connections — "
            "el 0x9101 nunca se envió al DVR"
        )
        report["next_action"] = (
            "Causa casi seguro: el effective_terminal_id del comando no coincide con la key "
            "en active_connections del standalone. Ver `id_resolution` y `effective_terminal_id` "
            "del comando en paso 2. Posible remedio: forzar que stream/start use directamente "
            "el ICCID del heartbeat y no una traducción."
        )
    elif cmd_status == "error":
        report["verdict"] = f"❌ El dispatcher falló al enviar el 0x9101: {cmd_error}"
        report["next_action"] = "Revisar los logs del servicio AVS-IA-TCP en Railway para el stack trace"
    elif cmd_status != "sent":
        report["verdict"] = f"⚠️ Comando en estado inesperado: {cmd_status}"
        report["next_action"] = "Esperar al próximo ciclo del dispatcher (poll=3s) y repetir diagnóstico"
    elif not s3:
        # Refinar: ¿el DVR siguió vivo después del envío?
        pf = next((s for s in report["steps"] if s.get("name") == "dvr_activity_after_send"), {})
        frames_after = pf.get("frames_after_send", 0) if isinstance(pf, dict) else 0
        has_heartbeats_after = False
        if isinstance(pf, dict):
            cnt = pf.get("msg_id_counts") or {}
            has_heartbeats_after = any(
                k in ("0x0002", "0x0200", "0x0102") and v > 0
                for k, v in cnt.items()
            )
        if frames_after == 0:
            report["verdict"] = (
                "⚠️ Dispatcher envió el 0x9101 y el DVR se quedó mudo "
                "(ni ACK ni heartbeats después) — probable cierre de socket"
            )
            report["next_action"] = (
                "El DVR cerró o perdió el socket al recibir el 0x9101. "
                "Verificar en el log del standalone si hubo desconexión inmediatamente "
                "después del envío. Posible causa: payload demasiado largo o campo inválido."
            )
        elif has_heartbeats_after:
            report["verdict"] = (
                "⚠️ El DVR siguió vivo (heartbeats llegando) pero IGNORÓ el 0x9101 — "
                "payload o formato no soportado por este firmware"
            )
            report["next_action"] = (
                "El DVR recibe el comando pero no lo procesa. Próximo paso: probar variantes "
                "del payload de 0x9101. Streamax AD Plus puede requerir: channel=0 en vez de 1, "
                "o server_ip como IP numérica en vez de hostname, o el protocolo privado 0x9101 "
                "de Streamax. Capturar el packet_hex en recent_commands.latest.result y "
                "contrastar con una captura Wireshark de una AVS/Veyes funcional."
            )
        else:
            report["verdict"] = (
                "⚠️ Dispatcher SÍ envió el 0x9101 al socket, pero el DVR no respondió con 0x0001"
            )
            report["next_action"] = (
                "Causas posibles: (a) la cámara cerró el socket antes de procesarlo (JT/T 808 ADPlus a veces "
                "lo hace entre heartbeats); (b) el firmware no acepta 0x9101 con ese payload; "
                "(c) el DVR responde pero por otro socket que ya no asociamos."
            )
    elif not s5:
        report["verdict"] = "⚠️ DVR aceptó el comando pero ZLM no está recibiendo el stream JT/T 1078"
        report["next_action"] = (
            "Esto es casi seguro falta de soporte JT1078 en ZLMediaKit. El build estándar de ZLM "
            "NO acepta JT1078 por defecto; se necesita un build con el plugin JT1078 habilitado "
            "o un gateway externo (go-jt1078). Alternativa: cambiar el output del DVR a RTMP si el firmware lo soporta."
        )
    else:
        report["verdict"] = "✅ Pipeline completo; el panel debería poder reproducir el HLS"
        report["next_action"] = f"Abrir {hls_url} en el panel o en un reproductor HLS (hls.js / VLC)"

    return report


@avs_ia_router.get("/debug/video-pipeline-open/{terminal_id}")
async def avs_ia_debug_video_pipeline_open(terminal_id: str, request: Request):
    """Versión sin auth del diagnóstico de video (igual que la autenticada)."""
    # Reutilizamos la lógica llamando al handler autenticado con un user dummy.
    class _U:
        user_id = "debug"
        tenant_id = "debug"
    return await avs_ia_debug_video_pipeline(terminal_id, request, user=_U())  # type: ignore


@avs_ia_router.get("/debug/zlm-send-probe-open")
async def avs_ia_debug_zlm_send_probe_open(request: Request):
    """Abre TCP a ZLM_TCP_HOST:ZLM_TCP_PORT, manda un frame de bytes
    reconocible y mantiene el socket abierto 3s. Después, si en los logs
    del mediaserver aparece ALGUNA línea nueva (accept, handshake, etc.),
    sabemos que el Railway TCP proxy sí enruta a la app. Si no aparece
    nada → el proxy no llega al mediaserver (puerto erróneo en el proxy
    o servicio mal enlazado).
    """
    import socket as _sock
    import asyncio as _asyncio
    host = os.environ.get("ZLM_TCP_HOST")
    port = int(os.environ.get("ZLM_TCP_PORT", "1078"))
    if not host:
        raise HTTPException(status_code=400, detail="ZLM_TCP_HOST no configurado")

    # Resolver DNS
    resolved_ip = None
    try:
        resolved_ip = _sock.gethostbyname(host)
    except Exception as e:
        resolved_ip = f"ERROR: {e}"

    # Frame "firma" reconocible — no es JT1078 real, es algo que si llega
    # al mediaserver debería hacer log por "bytes raros".
    sig = b"SENTINELX-PROBE " + os.urandom(8).hex().encode() + b"\n"

    loop = _asyncio.get_event_loop()
    t0 = loop.time()
    status: Dict[str, Any] = {
        "zlm_tcp_host": host,
        "zlm_tcp_port": port,
        "resolved_ip": resolved_ip,
        "probe_hex": sig.hex(),
        "probe_len": len(sig),
        "elapsed_ms": None,
        "connect_ok": False,
        "write_ok": False,
        "read_bytes": None,
        "read_hex": None,
        "error": None,
    }
    try:
        fut = _asyncio.open_connection(host=host, port=port)
        reader, writer = await _asyncio.wait_for(fut, timeout=5.0)
        status["connect_ok"] = True
        try:
            writer.write(sig)
            await writer.drain()
            status["write_ok"] = True
        except Exception as we:
            status["error"] = f"write: {we}"
        # Esperar brevemente por respuesta
        try:
            data = await _asyncio.wait_for(reader.read(256), timeout=2.0)
            status["read_bytes"] = len(data)
            status["read_hex"] = data.hex()
        except _asyncio.TimeoutError:
            status["read_bytes"] = 0
        try:
            writer.close()
            await writer.wait_closed()
        except Exception:
            pass
    except _asyncio.TimeoutError:
        status["error"] = "connect timeout 5s"
    except Exception as e:
        status["error"] = f"{type(e).__name__}: {e}"
    status["elapsed_ms"] = int((loop.time() - t0) * 1000)

    status["instructions"] = (
        "1) Inmediatamente después de abrir este endpoint, mirá los logs "
        "del mediaserver en Railway los próximos 10 segundos. "
        "2) Si aparece CUALQUIER línea nueva distinta del on_gmap_check_timer → "
        "el Railway proxy SÍ enruta al mediaserver, pero el puerto expuesto "
        "no es el JT1078 (ej. no hay plugin JT1078 corriendo en ese puerto). "
        "3) Si NO aparece ninguna línea nueva → el Railway TCP proxy :55634 "
        "no está realmente enlazado al 7001 del mediaserver. Revisar en "
        "Railway → Mediaserver → Settings → Networking → TCP Proxy → confirmar "
        "'target port' = 7001 y que esté asociado al servicio correcto."
    )
    return status


@avs_ia_router.get("/debug/env-open")
async def avs_ia_debug_env_open(request: Request):
    """Devuelve las env vars que el backend HTTP y el standalone están
    usando actualmente. Si NO coinciden, hay que actualizar las env vars
    en AMBOS servicios de Railway (SentinelX Backend y AVS-IA-TCP).
    """
    import socket as _sock
    db = request.app.state.db
    host = os.environ.get("ZLM_TCP_HOST")
    port = os.environ.get("ZLM_TCP_PORT", "1078")
    resolved_ip = None
    if host:
        try:
            resolved_ip = _sock.gethostbyname(host)
        except Exception as e:
            resolved_ip = f"ERROR: {e}"
    backend_env = {
        "ZLM_TCP_HOST": host,
        "ZLM_TCP_PORT": port,
        "ZLM_PUBLIC_URL": os.environ.get("ZLM_PUBLIC_URL"),
        "ZLM_INTERNAL_URL": os.environ.get("ZLM_INTERNAL_URL"),
        "ZLM_SECRET_set": bool(
            os.environ.get("ZLM_SECRET") or os.environ.get("ZLM_API_SECRET")
        ),
        "ZLM_APP": os.environ.get("ZLM_APP", "live"),
        "dns_resolved_ip": resolved_ip,
    }
    # Env vars del standalone (lo que realmente le llega al DVR dentro del 0x9101)
    standalone_env: Dict[str, Any] = {"available": False}
    critical_mismatch = False
    cosmetic_mismatch_keys: list = []
    try:
        hb = await db["avs_ia_server_health"].find_one(
            {"service": "avs_ia_tcp"},
            sort=[("last_seen_at", -1)],
        )
        if hb and hb.get("zlm_env"):
            standalone_env = {"available": True, **hb.get("zlm_env", {})}
            # CRÍTICAS (afectan el 0x9101 que llega al DVR)
            for k in ("ZLM_TCP_HOST", "ZLM_TCP_PORT"):
                if standalone_env.get(k) != backend_env.get(k):
                    critical_mismatch = True
            # COSMÉTICAS (no afectan al DVR, solo a las URLs HLS que arma el backend)
            for k in ("ZLM_PUBLIC_URL", "ZLM_APP"):
                if standalone_env.get(k) != backend_env.get(k):
                    cosmetic_mismatch_keys.append(k)
    except Exception as e:
        standalone_env = {"available": False, "error": str(e)}

    verdict = ""
    if not standalone_env.get("available"):
        verdict = "⚠️ El standalone no reporta sus env vars todavía (heartbeat viejo). Después del próximo redeploy del standalone, este endpoint mostrará su config."
    elif critical_mismatch:
        verdict = (
            "❌ MISMATCH CRÍTICO: standalone y backend tienen DISTINTOS "
            f"ZLM_TCP_HOST/PORT. El DVR está recibiendo "
            f"{standalone_env.get('ZLM_TCP_HOST')}:{standalone_env.get('ZLM_TCP_PORT')} "
            f"del standalone, no {backend_env.get('ZLM_TCP_HOST')}:{backend_env.get('ZLM_TCP_PORT')} "
            "que ves en el backend HTTP. Actualizar en el servicio AVS-IA-TCP de Railway."
        )
    elif cosmetic_mismatch_keys:
        verdict = (
            "✅ Env vars críticas (ZLM_TCP_HOST/PORT) COINCIDEN — el DVR va a recibir el IP correcto. "
            f"Mismatch cosmético en {cosmetic_mismatch_keys} (no afecta funcionalidad del DVR; solo "
            "lo usa el backend para armar URLs HLS). Podés sincronizarlas cuando quieras, no urge."
        )
    else:
        verdict = "✅ Backend y standalone tienen las mismas env vars críticas."

    return {
        "backend_pid": os.getpid(),
        "verdict": verdict,
        "backend_env": backend_env,
        "standalone_env": standalone_env,
        "note": (
            "El 0x9101 que llega al DVR se construye en el STANDALONE (AVS-IA-TCP), "
            "no en el backend HTTP. Si cambiás ZLM_TCP_HOST/PORT, DEBE actualizarse "
            "en ambos servicios de Railway."
        ),
    }


@avs_ia_router.get("/debug/zlm-tcp-probe")
async def avs_ia_debug_zlm_tcp_probe(
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    return await _zlm_tcp_probe_impl()


@avs_ia_router.get("/debug/zlm-tcp-probe-open")
async def avs_ia_debug_zlm_tcp_probe_open(request: Request):
    return await _zlm_tcp_probe_impl()


async def _zlm_tcp_probe_impl():
    """Intenta abrir un TCP al ZLM_TCP_HOST:ZLM_TCP_PORT desde el backend.
    Si acá falla, también le falla al DVR → puerto no expuesto / firewall.
    Si acá funciona pero el DVR sigue sin pushear → ZLM no soporta JT1078
    y hay que desplegar un gateway (go-jt1078 u otro).
    """
    import socket as _sock
    import asyncio as _asyncio
    host = os.environ.get("ZLM_TCP_HOST")
    port = int(os.environ.get("ZLM_TCP_PORT", "1078"))
    if not host:
        raise HTTPException(status_code=400, detail="ZLM_TCP_HOST no configurado")

    # Resolver DNS
    resolved_ip = None
    dns_err = None
    try:
        resolved_ip = _sock.gethostbyname(host)
    except Exception as e:
        dns_err = str(e)

    # Probar TCP connect con timeout corto
    tcp_ok = False
    tcp_err = None
    tcp_elapsed_ms = None
    try:
        loop = _asyncio.get_event_loop()
        start_t = loop.time()
        fut = _asyncio.open_connection(host=host, port=port)
        reader, writer = await _asyncio.wait_for(fut, timeout=5.0)
        tcp_elapsed_ms = int((loop.time() - start_t) * 1000)
        tcp_ok = True
        try:
            writer.close()
            await writer.wait_closed()
        except Exception:
            pass
    except _asyncio.TimeoutError:
        tcp_err = "timeout 5s — puerto cerrado o unreachable"
    except Exception as e:
        tcp_err = f"{type(e).__name__}: {e}"

    verdict = ""
    advice = ""
    if not tcp_ok:
        verdict = "❌ El backend TAMPOCO puede conectarse al puerto JT1078 de ZLM"
        advice = (
            "El DVR tampoco va a poder. Hay que exponer el puerto en Railway (TCP proxy) "
            "o verificar que ZLMediaKit esté escuchando en ese puerto. "
            "Revisar en Railway → ZLMediaKit → Settings → Networking → TCP Proxy."
        )
    else:
        verdict = f"✅ Backend puede abrir TCP a {host}:{port} ({tcp_elapsed_ms}ms)"
        advice = (
            "El puerto es alcanzable. El DVR debería poder conectar también. "
            "Si aún así no aparecen streams en ZLM, el problema es que ZLMediaKit "
            "NO entiende el protocolo JT/T 1078 (su build estándar no lo incluye). "
            "Solución: desplegar un gateway como go-jt1078 (https://github.com/fanap-infra/jt1078) "
            "que reciba JT1078 del DVR y lo republique a ZLM como RTMP. "
            "Alternativa: usar un build de ZLM con el plugin JT1078 habilitado."
        )

    return {
        "ok": tcp_ok,
        "zlm_tcp_host": host,
        "zlm_tcp_port": port,
        "dns_resolved_ip": resolved_ip,
        "dns_error": dns_err,
        "tcp_connect_ok": tcp_ok,
        "tcp_connect_err": tcp_err,
        "tcp_elapsed_ms": tcp_elapsed_ms,
        "verdict": verdict,
        "advice": advice,
    }


@avs_ia_router.get("/stream/resolve/{terminal_id}")
async def avs_ia_stream_resolve(
    terminal_id: str,
    request: Request,
    channel: Optional[int] = None,
    user: CurrentUser = Depends(get_current_user),
):
    return await _resolve_stream_impl(terminal_id, request, desired_channel=channel)


@avs_ia_router.post("/stream/stop")
async def avs_ia_stream_stop(
    body: dict,
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    """Encola 0x9102 para cerrar el stream activo del DVR.

    Necesario antes de cambiar stream_type (main↔sub): JT/T 1078 define
    que un nuevo 0x9101 sobre un canal activo no renegocia el stream,
    hay que cerrarlo primero.

    Body: {terminal_id, channel, data_type (opcional), stream_type (opcional)}
    """
    terminal_id = (body.get("terminal_id") or "").strip()
    channel = int(body.get("channel") or 1)
    data_type = int(body.get("data_type") or 0)  # 0=A+V, 1=V, 2=A
    stream_type = int(body.get("stream_type") or 0)
    if not terminal_id:
        return {"ok": False, "error": "terminal_id requerido"}
    # BUG FIX: get_db() NO existe en este módulo (NameError → HTTP 500 en cada
    # cambio de calidad, y el frontend lo ignoraba). Usar el mismo db que
    # /stream/start.
    db = request.app.state.db
    terminal_identity = await _require_active_dvr_identity(db, terminal_id)
    # JT/T 1078 0x9102 = [canal, control, tipo A/V a cerrar, tipo de stream].
    # send_stream_stop_cmd arma [canal, close_type, stream_type, data_type],
    # así que para cerrar AUDIO+VIDEO (byte 3 = 0) ponemos stream_type=0 y
    # pasamos el stream_type pedido en la última posición. Antes, Baja→Alta
    # mandaba byte 3 = 1 ("cerrar solo audio") y el video nunca se cerraba.
    try:
        await db.avs_ia_commands_pending.insert_one({
            "terminal_id": terminal_id,
            "internal_device_id": terminal_identity["internal_device_id"],
            "cmd": "stop_stream",
            "params": {
                "channel": channel,
                "close_type": 0,   # 0=close stream
                "stream_type": 0,  # byte A/V a cerrar: 0 = audio+video
                "data_type": stream_type,  # último byte: tipo de stream
            },
            "status": "pending",
            "created_at": datetime.now(timezone.utc),
            "source": "ui-quality-switch",
        })
    except Exception as e:
        return {"ok": False, "error": f"no se pudo encolar: {e}"}
    return {"ok": True, "queued": True}


@avs_ia_router.post("/stream/audio/start")
async def avs_ia_stream_audio_start(
    body: dict,
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    """Pide al DVR que empiece a publicar AUDIO (data_type=2) para un canal.

    JT/T 1078: el DVR NO publica audio por defecto. El 0x9101 se envía
    con data_type=2 (audio solamente) para que el DVR empiece a pushear
    el stream de audio del canal pedido a LKM.

    Body: {terminal_id, channel}
    """
    terminal_id = (body.get("terminal_id") or "").strip()
    channel = int(body.get("channel") or 1)
    if not terminal_id:
        return {"ok": False, "error": "terminal_id requerido"}
    # data_type: 2 = el valor original (con el que el audio funcionaba en este
    # DVR), 3 = monitoreo según JT/T 1078, 0 = audio+video. El frontend los
    # prueba en ese orden.
    _dt = body.get("data_type")
    audio_data_type = int(_dt) if _dt is not None else 2
    audio_stream_type = int(body.get("stream_type") or 0)
    # BUG FIX: get_db() no existe (NameError → 500 → nunca se encolaba el comando).
    db = request.app.state.db
    terminal_identity = await _require_active_dvr_identity(db, terminal_id)
    # Insertamos un comando pending que el TCP standalone va a drenar
    # al próximo heartbeat 0x0002 de la cámara. data_type=2 = SOLO AUDIO.
    # IMPORTANTE: el dispatcher lee desde doc["params"], así que TODOS
    # los parámetros del 0x9101 van dentro de "params". Si se ponen en
    # top-level se ignoran y se usan los defaults (0,0) → audio nunca
    # llega.
    try:
        await db.avs_ia_commands_pending.insert_one({
            "terminal_id": terminal_id,
            "internal_device_id": terminal_identity["internal_device_id"],
            "cmd": "start_stream",
            "params": {
                "channel": channel,
                "data_type": audio_data_type,
                "stream_type": audio_stream_type,
                "udp_port": 0,
            },
            "status": "pending",
            "created_at": datetime.now(timezone.utc),
            "source": "audio-listen",
        })
    except Exception as e:
        return {"ok": False, "error": f"no se pudo encolar: {e}"}
    return {"ok": True, "queued": True, "note":
            "Comando 0x9101 data_type=2 encolado. El DVR comenzará a "
            "publicar audio en 3-10s. Pollear /stream/audio después."}


@avs_ia_router.get("/stream/resolve-open/{terminal_id}")
async def avs_ia_stream_resolve_open(
    terminal_id: str,
    request: Request,
    channel: Optional[int] = None,
):
    """Versión sin auth del resolve, para debug rápido desde browser."""
    return await _resolve_stream_impl(terminal_id, request, desired_channel=channel)


# ═══════════════════════════════════════════════════════════════════════
# Resolve AUDIO stream (modo "Escuchar")
# ═══════════════════════════════════════════════════════════════════════
# El DVR Streamax publica audio y video como streams SEPARADOS en LKM:
#   {sim_video}/{ch}  tracks=[H264]  ← el player video usa ESTE
#   {sim_audio}/{ch}  tracks=[PCMA]  ← lo que queremos para escuchar
# Ambos tienen el MISMO channel pero SIMs distintos (LKM los identifica
# por la conexión JT1078 entrante, no por un ID conjunto).
#
# Este endpoint busca específicamente streams con codec de audio puro
# (PCMA, PCMU, G711A, G711U, AAC, OPUS) para el canal pedido, y devuelve
# HLS url para reproducir en un <audio> independiente.
_AUDIO_CODECS = {"PCMA", "PCMU", "G711A", "G711U", "AAC", "OPUS", "MP3"}

def _lkm_packet_is_recent(value: Any, now: Optional[datetime] = None, max_age_seconds: float = 5.0, max_future_seconds: float = 2.0) -> bool:
    """True solo si last_packet_time acredita actividad LKM reciente y plausible."""
    if not isinstance(value, str) or not value.strip():
        return False
    try:
        packet_dt = datetime.fromisoformat(value.strip().replace("Z", "+00:00"))
        if packet_dt.year <= 1:
            return False
        if packet_dt.tzinfo is None:
            packet_dt = packet_dt.replace(tzinfo=timezone.utc)
        else:
            packet_dt = packet_dt.astimezone(timezone.utc)
        now_dt = now or datetime.now(timezone.utc)
        if now_dt.tzinfo is None:
            now_dt = now_dt.replace(tzinfo=timezone.utc)
        else:
            now_dt = now_dt.astimezone(timezone.utc)
        age_seconds = (now_dt - packet_dt).total_seconds()
        return -max_future_seconds <= age_seconds <= max_age_seconds
    except (TypeError, ValueError, OverflowError):
        return False



@avs_ia_router.get("/stream/audio/{terminal_id}")
async def avs_ia_stream_audio_resolve(
    terminal_id: str,
    request: Request,
    channel: int = 1,
    user: CurrentUser = Depends(get_current_user),
):
    """Resolve HLS del stream de AUDIO de una cámara en un canal dado.

    Retorna ``found=False`` si LKM no tiene stream de audio para ese
    canal — eso es honesto: la cámara puede no estar enviando audio
    (ej. micrófono deshabilitado en la config del DVR, o DVR sin
    soporte). El operador ve "sin audio disponible" en vez de
    silencio engañoso.
    """
    import httpx as _httpx

    lkm_public = (os.environ.get("LKM_PUBLIC_URL") or "").strip().rstrip("/")
    lkm_internal = (os.environ.get("LKM_INTERNAL_URL") or "").strip().rstrip("/")
    if not lkm_public:
        return {
            "ok": True, "terminal_id": terminal_id, "channel": channel,
            "found": False, "hls_url": None, "flv_url": None,
            "api_error": "LKM_PUBLIC_URL no configurado",
            "candidates": [],
        }
    query_base = (lkm_internal or lkm_public).rstrip("/")
    if not (query_base.startswith("http://") or query_base.startswith("https://")):
        query_base = "https://" + query_base
    public_norm = lkm_public
    if not (public_norm.startswith("http://") or public_norm.startswith("https://")):
        public_norm = "https://" + public_norm

    data: list = []
    api_error: Optional[str] = None
    try:
        async with _httpx.AsyncClient(timeout=5.0, follow_redirects=True) as c:
            r = await c.get(f"{query_base}/api/v1/source/list")
            if r.status_code == 200:
                try:
                    js = r.json()
                    if isinstance(js, dict):
                        data = js.get("data") or []
                    elif isinstance(js, list):
                        data = js
                except Exception as e:
                    api_error = f"respuesta no-JSON: {e}"
            else:
                api_error = f"HTTP {r.status_code}"
    except Exception as e:
        api_error = f"exc: {e}"

    # Filtrar: jt1078 + canal correcto + codec de AUDIO.
    # Discriminamos dos sub-tipos porque LKM puede publicar simultáneamente:
    #   - `e00e/1`         tracks=[PCMA]            audio-only (ideal)
    #   - `98c7...6020/1`  tracks=[H264, PCMA]      muxed con video
    # El decoder PCMA del navegador parsea cualquiera de los dos, pero el
    # muxed trae video H.264 intercalado que el parser tiene que saltar.
    # En throughput alto eso introduce jitter en el scheduling de Web
    # Audio y aparece "interferencia" audible. Preferimos SIEMPRE el
    # audio-only si existe.
    ch_str = str(channel)
    audio_only_streams: list = []
    muxed_audio_streams: list = []
    _VIDEO_CODECS_LOCAL = {"H264", "H265", "AVC", "HEVC"}
    for s in data:
        if not isinstance(s, dict):
            continue
        if str(s.get("protocol", "")).lower() not in ("jt1078", "1078"):
            continue
        sid = s.get("id")
        if not isinstance(sid, str) or "/" not in sid:
            continue
        parts = sid.split("/", 1)
        if len(parts) != 2 or parts[1] != ch_str:
            continue
        tracks = s.get("tracks") or []
        has_audio = any(str(t).upper() in _AUDIO_CODECS for t in tracks)
        if not has_audio:
            continue
        has_video = any(str(t).upper() in _VIDEO_CODECS_LOCAL for t in tracks)
        if has_video:
            muxed_audio_streams.append(s)
        else:
            audio_only_streams.append(s)
    # Validar frescura por separado: un grupo audio-only obsoleto no debe
    # bloquear el fallback a una fuente muxed que sí esté recibiendo paquetes.
    _now_audio = datetime.now(timezone.utc)
    _fresh_audio_only = [
        s for s in audio_only_streams
        if _lkm_packet_is_recent(s.get("last_packet_time") or s.get("lastPacketTime"), _now_audio)
    ]
    _fresh_muxed = [
        s for s in muxed_audio_streams
        if _lkm_packet_is_recent(s.get("last_packet_time") or s.get("lastPacketTime"), _now_audio)
    ]
    audio_streams = _fresh_audio_only or _fresh_muxed
    _chosen_pool = "audio-only" if _fresh_audio_only else ("muxed" if _fresh_muxed else "none")
    _discarded_audio_only = [
        s.get("id") for s in audio_only_streams if s not in _fresh_audio_only
    ]
    _discarded_muxed = [
        s.get("id") for s in muxed_audio_streams if s not in _fresh_muxed
    ]

    logger.info(
        f"[audio-resolve] terminal={terminal_id} ch={channel} "
        f"audio_only={len(audio_only_streams)} fresh_audio_only={len(_fresh_audio_only)} "
        f"muxed={len(muxed_audio_streams)} fresh_muxed={len(_fresh_muxed)} "
        f"chosen_pool={_chosen_pool} ids={[s['id'] for s in audio_streams]} "
        f"discarded_audio_only={_discarded_audio_only} discarded_muxed={_discarded_muxed}"
    )

    if not audio_streams:
        return {
            "ok": True, "terminal_id": terminal_id, "channel": channel,
            "found": False, "hls_url": None, "flv_url": None,
            "api_error": api_error,
            "note": "Esta cámara no está enviando audio en este canal. "
                    "Verificá que el DVR tenga el micrófono habilitado "
                    "para ese canal en la config de Veyes.",
            "candidates": [
                {"streamPath": s.get("id"), "tracks": s.get("tracks"),
                 "bitrate": s.get("bitrate")}
                for s in audio_streams
            ],
        }

    # Preferir el más reciente (last published)
    try:
        audio_streams.sort(key=lambda s: s.get("time") or "", reverse=True)
    except Exception:
        pass
    chosen = audio_streams[0]
    sid = chosen["id"]
    return {
        "ok": True,
        "terminal_id": terminal_id,
        "channel": channel,
        "found": True,
        "chosen_stream_path": sid,
        "chosen_tracks": chosen.get("tracks"),
        "chosen_bitrate": chosen.get("bitrate"),
        "hls_url": f"{public_norm}/{sid}.m3u8",
        "flv_url": f"{public_norm}/{sid}.flv",
        "api_error": None,
        "candidates": [
            {"streamPath": s.get("id"), "tracks": s.get("tracks"),
             "bitrate": s.get("bitrate")}
            for s in audio_streams
        ],
    }


# ═══════════════════════════════════════════════════════════════════════
# SIM mapping CRUD (producción multi-cámara)
# ═══════════════════════════════════════════════════════════════════════
# El SIM que anuncia el DVR en JT/T 1078 puede ser DIFERENTE al ICCID
# del SIM físico (depende del firmware del DVR y cómo el operador lo
# aprovisionó). Estos endpoints permiten que un operador fije de forma
# definitiva la asociación ICCID ↔ SIM JT1078, para que el resolver
# nunca dependa de fallback automáticos ambiguos.

class SimMappingReq(BaseModel):
    sim: str
    note: Optional[str] = None


@avs_ia_router.get("/terminals/{terminal_id}/sim-mapping")
async def avs_ia_sim_mapping_get(
    terminal_id: str,
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    """Lee el mapping SIM JT1078 actual de un terminal."""
    db = request.app.state.db
    doc = await db.avs_ia_jt1078_sim.find_one(
        {"terminal_id": terminal_id, "deleted_at": {"$exists": False}},
        {"_id": 0},
    )
    return {"terminal_id": terminal_id, "mapping": doc}


@avs_ia_router.put("/terminals/{terminal_id}/sim-mapping")
async def avs_ia_sim_mapping_set(
    terminal_id: str,
    req: SimMappingReq,
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    """Fija manualmente el mapping SIM JT1078 ↔ terminal.

    A partir de ese momento el resolver usa este SIM EXCLUSIVAMENTE:
    si el stream con ese SIM no está activo, devuelve ``found=false``
    en lugar de caer a ``one-dvr-fallback``. Esto es lo que necesitamos
    para operar con N cámaras sin confusiones.

    Si el SIM ya estaba asignado a otro terminal, devolvemos 409.
    """
    sim = (req.sim or "").strip()
    if not sim:
        raise HTTPException(status_code=400, detail="sim es requerido")
    db = request.app.state.db
    # Conflicto: otro terminal ya usa este SIM manualmente
    conflict = await db.avs_ia_jt1078_sim.find_one(
        {
            "sim": sim,
            "terminal_id": {"$ne": terminal_id},
            "source": "manual",
            "deleted_at": {"$exists": False},
        }
    )
    if conflict:
        raise HTTPException(
            status_code=409,
            detail=f"SIM {sim} ya está asignado manualmente al terminal {conflict['terminal_id']}",
        )
    now = datetime.now(timezone.utc)
    await db.avs_ia_jt1078_sim.update_one(
        {"terminal_id": terminal_id},
        {
            "$set": {
                "terminal_id": terminal_id,
                "sim": sim,
                "updated_at": now,
                "source": "manual",
                "needs_confirmation": False,
                "note": req.note,
                "assigned_by": getattr(user, "user_id", None),
            },
            # Si había soft-delete previo, lo "revivimos" al reasignar
            "$unset": {"deleted_at": "", "deleted_by": ""},
        },
        upsert=True,
    )
    logger.info(f"[lkm-resolve] ✍  mapping MANUAL: terminal={terminal_id} → sim={sim}")
    return {"ok": True, "terminal_id": terminal_id, "sim": sim, "source": "manual"}


@avs_ia_router.post("/terminals/{terminal_id}/sim-mapping/confirm")
async def avs_ia_sim_mapping_confirm(
    terminal_id: str,
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    """Confirma el mapping auto-detectado y lo promueve a manual.

    Útil cuando el resolver detectó el SIM por correlación temporal
    (``source="auto-temporal"``) y el operador quiere fijarlo sin
    tener que escribir el valor.
    """
    db = request.app.state.db
    doc = await db.avs_ia_jt1078_sim.find_one({"terminal_id": terminal_id})
    if not doc or not doc.get("sim"):
        raise HTTPException(status_code=404, detail="No hay mapping para confirmar")
    await db.avs_ia_jt1078_sim.update_one(
        {"terminal_id": terminal_id},
        {"$set": {
            "source": "manual",
            "needs_confirmation": False,
            "confirmed_by": getattr(user, "user_id", None),
            "confirmed_at": datetime.now(timezone.utc),
        }},
    )
    return {"ok": True, "terminal_id": terminal_id, "sim": doc["sim"], "source": "manual"}


@avs_ia_router.delete("/terminals/{terminal_id}/sim-mapping")
async def avs_ia_sim_mapping_delete(
    terminal_id: str,
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    """Soft-delete del mapping SIM (vuelve a modo autodetección).

    Marcamos ``deleted_at`` + ``deleted_by`` en vez de borrar. El
    resolver ignora docs con ``deleted_at`` seteado, pero mantenemos
    la fila por auditoría y para que, si el operador vuelve a asignar
    el mismo SIM, haya historial del cambio.
    """
    db = request.app.state.db
    now = datetime.now(timezone.utc)
    res = await db.avs_ia_jt1078_sim.update_one(
        {"terminal_id": terminal_id, "deleted_at": {"$exists": False}},
        {"$set": {
            "deleted_at": now,
            "deleted_by": getattr(user, "user_id", None),
            "needs_confirmation": False,
        }},
    )
    return {"ok": True, "soft_deleted": res.modified_count}


async def _try_lkm_resolve(
    terminal_id: str,
    needles: list,
    db,
    lkm_public: str,
    lkm_internal: Optional[str] = None,
    desired_channel: Optional[int] = None,
) -> Optional[dict]:
    """ETAPA 2 — Cliente HTTP para LKM (``lkmio/lkm``).

    LKM expone ``GET /api/v1/source/list`` con formato:
        { "code": 200, "msg": "ok",
          "data": [{ "id": "{sim}/{channel}", "protocol": "jt1078",
                     "tracks": ["H264"], "bitrate": "204KBS",
                     "sink_count": 0, "time": "...", "urls": [...] }] }

    Match por SIM/canal usando los mismos ``needles`` que el resolver
    histórico (ICCID, BCD del header, últimos N dígitos, SIM persistido
    en ``avs_ia_jt1078_sim``). Si hay UN único stream ``jt1078``, se
    adopta como fallback y se persiste el SIM mapping (igual que la
    lógica de m7s).

    Las URLs de reproducción **se construyen con ``lkm_public``**: NO se
    usan las URLs internas del campo ``urls[]`` del response (traen el
    ``public_ip`` del config.json de LKM, p.ej. 192.168.2.148).

    Retorna:
      - ``None`` si LKM está mal configurado o inalcanzable (deja que
        el caller caiga a m7s / ZLM).
      - ``dict`` con ``found=True`` y ``hls_url`` si encuentra match.
      - ``dict`` con ``found=False`` si LKM respondió pero no hubo match
        (deja que el caller caiga a m7s / ZLM también).
    """
    import httpx as _httpx

    query_base = (lkm_internal or lkm_public).rstrip("/")
    if not (query_base.startswith("http://") or query_base.startswith("https://")):
        query_base = "https://" + query_base
    public_norm = lkm_public.rstrip("/")
    if not (public_norm.startswith("http://") or public_norm.startswith("https://")):
        public_norm = "https://" + public_norm

    data: list = []
    api_error: Optional[str] = None
    try:
        async with _httpx.AsyncClient(timeout=5.0, follow_redirects=True) as c:
            r = await c.get(f"{query_base}/api/v1/source/list")
            if r.status_code != 200:
                api_error = f"HTTP {r.status_code}: {r.text[:200]}"
                logger.warning(f"[lkm-resolve] {api_error}")
                return None
            try:
                js = r.json()
            except Exception as e:
                logger.warning(f"[lkm-resolve] respuesta no-JSON: {e} body={r.text[:200]}")
                return None
            # Formato esperado {"code":200,"msg":"ok","data":[...]}
            # Aceptamos también root-array por si cambia en futuras versiones.
            if isinstance(js, dict):
                raw = js.get("data")
                if not isinstance(raw, list):
                    logger.info(
                        f"[lkm-resolve] source/list sin streams activos (code={js.get('code')}, msg={js.get('msg')})"
                    )
                    raw = []
                data = raw
            elif isinstance(js, list):
                data = js
            else:
                logger.warning(f"[lkm-resolve] formato inesperado: {type(js).__name__}")
                return None
    except _httpx.TimeoutException:
        api_error = "timeout 5s"
        logger.warning(f"[lkm-resolve] timeout consultando {query_base}/api/v1/source/list")
        return None
    except Exception as e:
        api_error = f"exc: {e}"
        logger.warning(f"[lkm-resolve] {api_error}")
        return None

    # Solo streams jt1078 activos (filtramos otros protocolos para no
    # confundirnos con RTMP/GB28181 que LKM también lista).
    jt_streams_all = [
        s for s in data
        if isinstance(s, dict)
        and str(s.get("protocol", "")).lower() in ("jt1078", "1078")
        and isinstance(s.get("id"), str)
        and "/" in s["id"]
    ]

    # CRÍTICO: filtrar streams con codec de VIDEO. El DVR Streamax publica
    # DOS streams por canal: uno de video (H264) y OTRO de audio (PCMA)
    # con SIMs diferentes. Si el matching agarraba el stream de audio por
    # "más reciente" o por canal, el <video> del browser no podía
    # decodificar y daba error. Ej. típico:
    #   20f6/1  tracks=[H264]  ← video ch1  ✅
    #   b02b/1  tracks=[PCMA]  ← audio ch1  ❌ (lo elegía por time)
    #   408a/2  tracks=[H264]  ← video ch2  ✅
    _VIDEO_CODECS = {"H264", "H265", "AVC", "HEVC"}
    def _has_video(s: dict) -> bool:
        tracks = s.get("tracks") or []
        return any(str(t).upper() in _VIDEO_CODECS for t in tracks)
    video_streams = [s for s in jt_streams_all if _has_video(s)]
    # No devolver streams de audio-only como si fueran video. Si el DVR
    # todavía no publicó H264/H265 para el canal solicitado, el resolve
    # debe esperar/reintentar y nunca entregar una URL que el reproductor
    # de video no puede decodificar.
    jt_streams = video_streams

    logger.info(
        f"[lkm-resolve] terminal={terminal_id} total_streams={len(data)} "
        f"jt1078={len(jt_streams_all)} jt1078_video={len(video_streams)} "
        f"needles={needles[:5]} desired_channel={desired_channel}"
    )

    # ── Helper: desempata entre streams del MISMO SIM eligiendo el que
    # coincide con desired_channel. Necesario porque LKM mantiene vivos
    # streams viejos (ej. al pasar de CH1 a CH2, SIM/1 sigue en la lista
    # unos segundos y el resolver lo prefería por ser el primero).
    # CRÍTICO: si desired_channel está especificado y NO existe stream
    # para ese canal, devolvemos None — nunca otro canal "por las dudas".
    # Ese era el bug de "al volver de CH3 a CH2 seguía CH3".
    def _prefer_channel(candidates_for_sim: list) -> Optional[dict]:
        if not candidates_for_sim:
            return None
        if desired_channel is not None:
            ch_str = str(desired_channel)
            for s in candidates_for_sim:
                parts = s["id"].split("/", 1)
                if len(parts) == 2 and parts[1] == ch_str:
                    return s
            # Pidieron canal X y no existe → NO servir otro canal.
            return None
        # Sin desired_channel: el más reciente por time
        try:
            return sorted(
                candidates_for_sim,
                key=lambda s: s.get("time") or "",
                reverse=True,
            )[0]
        except Exception:
            return candidates_for_sim[0]

    chosen: Optional[dict] = None
    matched_by: Optional[str] = None
    needs_confirmation: bool = False

    # ╔══════════════════════════════════════════════════════════════════╗
    # ║ JERARQUÍA DE MATCH (producción, múltiples cámaras)                ║
    # ╠══════════════════════════════════════════════════════════════════╣
    # ║ 1. MANUAL — operador fijó el SIM en avs_ia_jt1078_sim con        ║
    # ║    source="manual". Match EXCLUSIVO por ese sim. Si no está      ║
    # ║    activo en LKM, found=false (NO caemos a fallback).             ║
    # ║                                                                   ║
    # ║ 2. CORRELACIÓN TEMPORAL — el backend pidió /stream/start para    ║
    # ║    este terminal en los últimos 60s Y hay UN stream nuevo en     ║
    # ║    LKM con time >= requested_at - 5s que NO está mapeado a otro  ║
    # ║    terminal. Confianza media, needs_confirmation=true.           ║
    # ║                                                                   ║
    # ║ 3. NEEDLES — match por ICCID / BCD / últimos N dígitos.          ║
    # ║                                                                   ║
    # ║ 4. ONE-DVR FALLBACK — solo si hay UN stream jt1078 vivo Y no     ║
    # ║    hay otros terminales que lo estén esperando. Baja confianza,  ║
    # ║    needs_confirmation=true.                                      ║
    # ╚══════════════════════════════════════════════════════════════════╝

    # Buscamos el mapping persistido para saber su "source"
    existing_mapping = None
    try:
        existing_mapping = await db.avs_ia_jt1078_sim.find_one(
            {"terminal_id": terminal_id, "deleted_at": {"$exists": False}}
        )
    except Exception:
        pass
    mapping_source = (existing_mapping or {}).get("source", "")
    mapped_sim = (existing_mapping or {}).get("sim")

    # ── Paso 1: MANUAL
    if mapping_source == "manual" and mapped_sim:
        matches_same_sim = [
            s for s in jt_streams
            if s["id"].split("/", 1)[0] == str(mapped_sim)
        ]
        chosen = _prefer_channel(matches_same_sim)
        if chosen:
            matched_by = "manual-mapping"
        if not chosen:
            logger.info(
                f"[lkm-resolve] terminal={terminal_id} tiene mapping manual sim={mapped_sim} "
                f"pero NO está activo en LKM → found=false (NO caemos a otros pasos)"
            )
            # Short-circuit: respetar la decisión del operador.
            # Si fijaste manualmente SIM=X para este terminal y X no
            # está publicando, NO adoptamos otra cámara. Devolvemos
            # found=false para que el operador vea que esa cámara
            # específica está offline.
            return {
                "ok": True,
                "terminal_id": terminal_id,
                "needles_tried": needles,
                "matched_by": None,
                "found": False,
                "needs_confirmation": False,
                "mapping_source": "manual",
                "mapped_sim": mapped_sim,
                # Flag interno: dice al caller que NO caiga a fallback
                # porque la decisión es intencional del operador.
                "short_circuit_manual": True,
                "candidates_count": len(jt_streams),
                "candidates": [
                    {"streamPath": s.get("id"), "protocol": s.get("protocol"),
                     "tracks": s.get("tracks"), "bitrate": s.get("bitrate")}
                    for s in jt_streams
                ],
                "chosen_stream_path": None,
                "hls_url": None,
                "flv_url": None,
                "api_used": "lkm",
                "api_error": None,
                "note": (
                    f"La cámara tiene SIM {mapped_sim} asignado manualmente, "
                    f"pero ese stream no está activo en LKM en este momento. "
                    f"Verificá que la cámara esté encendida y que el DVR haya "
                    f"recibido el comando 0x9101."
                ),
                "all_zlm_streams_count": len(data),
                "all_zlm_streams": [
                    {"streamPath": s.get("id"), "protocol": s.get("protocol")}
                    for s in data if isinstance(s, dict)
                ],
            }

    # ── Paso 2: CORRELACIÓN TEMPORAL (solo si no hay match manual)
    if not chosen and mapping_source != "manual":
        try:
            term_doc = await db.avs_ia_terminals.find_one({"terminal_id": terminal_id})
            requested_at = (term_doc or {}).get("stream_start_requested_at")
            if requested_at and isinstance(requested_at, datetime):
                if requested_at.tzinfo is None:
                    requested_at = requested_at.replace(tzinfo=timezone.utc)
                age_s = (datetime.now(timezone.utc) - requested_at).total_seconds()
                if 0 <= age_s <= 60:
                    # SIMs que ya están mapeados a OTROS terminales (para excluir)
                    excluded_sims = set()
                    async for m in db.avs_ia_jt1078_sim.find(
                        {
                            "terminal_id": {"$ne": terminal_id},
                            "sim": {"$exists": True},
                            "deleted_at": {"$exists": False},
                        },
                        {"sim": 1, "_id": 0},
                    ):
                        if m.get("sim"):
                            excluded_sims.add(str(m["sim"]))
                    # Candidatos: streams con time posterior al requested_at - 5s
                    # y sim NO ocupado por otro terminal
                    temporal_candidates: list = []
                    threshold = requested_at - timedelta(seconds=5)
                    for s in jt_streams:
                        sim_part = s["id"].split("/", 1)[0]
                        if sim_part in excluded_sims:
                            continue
                        t_raw = s.get("time") or ""
                        try:
                            # LKM time ISO-8601 con tz: "2026-12-07T05:05:25.690904422+08:00"
                            # dateutil-compatible parse
                            from datetime import datetime as _dt
                            t_parsed = _dt.fromisoformat(t_raw.replace("Z", "+00:00"))
                            if t_parsed.tzinfo is None:
                                t_parsed = t_parsed.replace(tzinfo=timezone.utc)
                        except Exception:
                            continue
                        if t_parsed >= threshold:
                            temporal_candidates.append((t_parsed, s))
                    if len(temporal_candidates) == 1:
                        chosen = temporal_candidates[0][1]
                        matched_by = "auto-temporal"
                        needs_confirmation = True
                        logger.info(
                            f"[lkm-resolve] terminal={terminal_id} auto-correlación: "
                            f"stream={chosen['id']} apareció {age_s:.1f}s después del start → confianza media"
                        )
                    elif len(temporal_candidates) > 1:
                        # Varios streams nuevos tras el start: si el usuario
                        # pidió un canal específico, preferimos ESE canal
                        # (caso típico al cambiar CH1→CH2). Si no, el más
                        # cercano al requested_at.
                        preferred = None
                        if desired_channel is not None:
                            ch_str = str(desired_channel)
                            for _t, s in temporal_candidates:
                                parts = s["id"].split("/", 1)
                                if len(parts) == 2 and parts[1] == ch_str:
                                    preferred = s
                                    break
                        if preferred is not None:
                            chosen = preferred
                            matched_by = "auto-temporal-channel"
                            needs_confirmation = True
                            logger.info(
                                f"[lkm-resolve] terminal={terminal_id} auto-temporal canal-aware: "
                                f"stream={chosen['id']} (pedido ch={desired_channel})"
                            )
                        else:
                            temporal_candidates.sort(key=lambda x: abs((x[0] - requested_at).total_seconds()))
                            chosen = temporal_candidates[0][1]
                            matched_by = "auto-temporal-ambiguous"
                            needs_confirmation = True
                            logger.warning(
                                f"[lkm-resolve] terminal={terminal_id} AMBIGÜEDAD: {len(temporal_candidates)} "
                                f"streams aparecieron tras /stream/start → elegido más cercano {chosen['id']}"
                            )
        except Exception:
            logger.exception("[lkm-resolve] auto-temporal falló; continúo con needles")

    # Resolver reservas manuales comparando identidad JT808 normalizada.
    reserved_owner_by_sim: dict = {}
    try:
        async for m in db.avs_ia_jt1078_sim.find(
            {
                "terminal_id": {"$ne": terminal_id},
                "source": "manual",
                "deleted_at": {"$exists": False},
            },
            {"terminal_id": 1, "sim": 1, "_id": 0},
        ):
            sim_value = str(m.get("sim") or "")
            owner_value = str(m.get("terminal_id") or "")
            if sim_value:
                reserved_owner_by_sim[sim_value] = owner_value
    except Exception:
        logger.exception("[lkm-resolve] no pude leer propietarios de SIM reservados")

    def _same_jt808_identity(left: str, right: str) -> bool:
        l = "".join(ch for ch in str(left) if ch.isdigit()).lstrip("0") or "0"
        r = "".join(ch for ch in str(right) if ch.isdigit()).lstrip("0") or "0"
        return bool(l and r and l == r)

    # ── Paso 3: NEEDLES (match clásico, ESTRICTO para evitar falsos positivos)
    if not chosen:
        for n in needles:
            if not n or len(str(n)) < 4:
                # Needles muy cortos (<4 chars) rechazados: "5" matchearía
                # "f5/1" o "5089/1" con un falso positivo trivial.
                continue
            n_str = str(n)
            # Recolectar TODOS los streams del mismo SIM y luego elegir
            # el canal correcto. Antes se tomaba el primero y se ignoraba
            # el canal pedido por el usuario, por eso al cambiar de CH2 a
            # CH3 veía el mismo video del CH1.
            same_sim: list = []
            for s in jt_streams:
                sid = s["id"]
                sim_part = sid.split("/", 1)[0]
                if sim_part != n_str and n_str != sid:
                    continue
                reserved_owner = reserved_owner_by_sim.get(sim_part)
                if reserved_owner and not _same_jt808_identity(reserved_owner, terminal_id):
                    logger.warning(
                        f"[lkm-resolve] stream={sid} rechazado: reservado a terminal distinto={reserved_owner}"
                    )
                    continue
                same_sim.append(s)
            if same_sim:
                chosen = _prefer_channel(same_sim)
                matched_by = f"needle:{n}"
                break

    # ── Paso 4: ONE-DVR FALLBACK (último recurso, muy baja confianza)
    # Se aplica también cuando hay varios streams → elegimos el más
    # reciente pero descartando SIMs reservados manualmente a otros
    # terminales.
    if not chosen:
        free_streams = [
            s for s in jt_streams
            if (
                s["id"].split("/", 1)[0] not in reserved_owner_by_sim
                or _same_jt808_identity(
                    reserved_owner_by_sim[s["id"].split("/", 1)[0]],
                    terminal_id,
                )
            )
        ]
        # CRÍTICO: si el usuario pidió un canal específico, filtrar ANTES
        # de elegir "único" o "más reciente". Si no hay stream para ese
        # canal, NO servimos otro canal (ese era el bug de CH3→CH2).
        if desired_channel is not None:
            ch_str = str(desired_channel)
            free_streams = [
                s for s in free_streams
                if s["id"].split("/", 1)[-1] == ch_str
            ]
        if len(free_streams) == 1:
            chosen = free_streams[0]
            matched_by = (
                "fallback-channel" if desired_channel is not None
                else "one-dvr-fallback"
            )
            needs_confirmation = True
        elif len(free_streams) > 1:
            try:
                free_streams.sort(key=lambda s: s.get("time") or "", reverse=True)
                chosen = free_streams[0]
                matched_by = (
                    "fallback-channel" if desired_channel is not None
                    else "most-recent-jt1078"
                )
                needs_confirmation = True
            except Exception:
                pass
        elif len(jt_streams) > 0 and not free_streams:
            logger.info(
                f"[lkm-resolve] terminal={terminal_id}: todos los streams activos "
                f"({len(jt_streams)}) están reservados manualmente a otros terminales → found=false"
            )

    # Persistir SIM mapping si matcheamos por auto-detección (NO para manual
    # que ya existía, NO para one-dvr-fallback ambiguo con confianza baja
    # — solo persistimos la auto-temporal que es la más confiable de las
    # automáticas).
    if chosen and matched_by == "auto-temporal":
        try:
            sim_detected = chosen["id"].split("/", 1)[0]
            await db.avs_ia_jt1078_sim.update_one(
                {"terminal_id": terminal_id},
                {"$set": {
                    "terminal_id": terminal_id,
                    "sim": sim_detected,
                    "updated_at": datetime.now(timezone.utc),
                    "streamPath": chosen["id"],
                    "matched_by": matched_by,
                    "source": "auto-temporal",
                    "needs_confirmation": True,
                }},
                upsert=True,
            )
            logger.info(
                f"[lkm-resolve] 🔗 SIM mapping persistido (auto-temporal): terminal={terminal_id} → sim={sim_detected}"
            )
        except Exception:
            logger.exception("[lkm-resolve] no pude persistir SIM mapping")

    hls_url: Optional[str] = None
    flv_url: Optional[str] = None
    if chosen:
        sid = chosen["id"]
        # CRÍTICO: URLs públicas construidas con lkm_public, NO con
        # chosen['urls'] (ese campo trae el public_ip del config.json
        # de LKM, p.ej. 192.168.2.148, inútil desde fuera de Railway).
        # El patrón "/{source}/{stream}.ext" está confirmado en api.go
        # del repo lkmio/lkm (handlers HandleFunc del router).
        hls_url = f"{public_norm}/{sid}.m3u8"
        flv_url = f"{public_norm}/{sid}.flv"
        logger.info(
            f"[lkm-resolve] ✅ terminal={terminal_id} match={matched_by} "
            f"stream_id={sid} hls={hls_url}"
        )

    return {
        "ok": True,
        "terminal_id": terminal_id,
        "needles_tried": needles,
        "matched_by": matched_by,
        "found": chosen is not None,
        "needs_confirmation": needs_confirmation,
        "mapping_source": mapping_source or None,
        "candidates_count": len(jt_streams),
        "candidates": [
            {"streamPath": s.get("id"), "protocol": s.get("protocol"),
             "tracks": s.get("tracks"), "bitrate": s.get("bitrate"),
             "sink_count": s.get("sink_count"), "time": s.get("time")}
            for s in jt_streams
        ],
        "chosen_stream_path": chosen["id"] if chosen else None,
        "chosen_tracks": chosen.get("tracks") if chosen else None,
        "chosen_bitrate": chosen.get("bitrate") if chosen else None,
        "hls_url": hls_url,
        "flv_url": flv_url,
        "api_used": "lkm",
        "api_error": api_error,
        "all_zlm_streams_count": len(data),
        "all_zlm_streams": [
            {"streamPath": s.get("id"), "protocol": s.get("protocol")}
            for s in data if isinstance(s, dict)
        ],
    }


async def _resolve_stream_impl(terminal_id: str, request: Request, desired_channel: Optional[int] = None):
    """Consulta el media server (ZLM o Monibuca m7s) por streams activos y
    devuelve la URL HLS REAL.

    Soporta TRES APIs de media server (en orden de prioridad):
      - LKM (Etapa 2):     /api/v1/source/list       ← via LKM_PUBLIC_URL
      - Monibuca m7s:      /api/stream/list          ← fallback histórico
      - ZLMediaKit legacy: /index/api/getMediaList   ← fallback histórico

    Match multi-criterio:
      - terminal_id (ICCID)
      - header_terminal_bcd (BCD del header JT808, p.ej. "000000000000")
      - Últimos N dígitos del ICCID
      - SIM number del DVR en JT1078 (puede ser DIFERENTE a ICCID/BCD)
      - Cualquier stream `live/jt1078-*-N` si hay solo uno activo (one-DVR mode)
    """
    import httpx
    db = request.app.state.db

    # ── LKM (Etapa 2): nuevo cliente HTTP. Opt-in via LKM_PUBLIC_URL.
    # Si LKM está configurado Y encuentra el stream, retornamos directo
    # sin consultar m7s/ZLM. Si está configurado y NO encuentra, caemos
    # al fallback m7s/ZLM. Si no está configurado, se ignora por completo.
    lkm_public = (os.environ.get("LKM_PUBLIC_URL") or "").strip().rstrip("/")
    lkm_internal = (os.environ.get("LKM_INTERNAL_URL") or "").strip().rstrip("/")

    zlm_url = (
        os.environ.get("ZLM_INTERNAL_URL")
        or os.environ.get("ZML_INTERNAL_URL")
        or os.environ.get("ZLMEDIAKIT_INTERNAL_URL")
    )
    zlm_secret = (
        os.environ.get("ZLM_SECRET")
        or os.environ.get("ZLM_API_SECRET")
        or os.environ.get("ZML_SECRET")
        or os.environ.get("ZLMEDIAKIT_SECRET")
    )
    zlm_public = (os.environ.get("ZLM_PUBLIC_URL") or "").rstrip("/")
    # Reglas del chequeo "no configurado":
    #   - Sin LKM ni ZLM → error 400 (comportamiento histórico).
    #   - Con LKM pero sin ZLM → OK: LKM es suficiente.
    if not zlm_url and not lkm_public:
        raise HTTPException(
            status_code=400,
            detail="Ningún media server configurado (ni LKM_PUBLIC_URL ni ZLM_INTERNAL_URL)",
        )
    url_norm = (zlm_url or "").strip()
    if url_norm and not (url_norm.startswith("http://") or url_norm.startswith("https://")):
        url_norm = "http://" + url_norm
    public_norm = zlm_public
    if public_norm and not (public_norm.startswith("http://") or public_norm.startswith("https://")):
        public_norm = "http://" + public_norm

    header_bcd = None
    try:
        term_doc = await db.avs_ia_terminals.find_one({"terminal_id": terminal_id})
        if term_doc:
            header_bcd = term_doc.get("header_terminal_bcd")
    except Exception:
        pass

    needles: list = [terminal_id]
    # JT1078/LKM puede publicar el terminal sin el padding BCD inicial.
    terminal_unpadded = str(terminal_id).lstrip("0") or "0"
    if terminal_unpadded != str(terminal_id):
        needles.append(terminal_unpadded)
    if header_bcd:
        needles.append(header_bcd)
    if len(terminal_id) >= 10:
        needles.append(terminal_id[-10:])
    # SIM mapping (si ya se detectó antes para esta cámara, se usa primero)
    try:
        sim_map = await db.avs_ia_jt1078_sim.find_one({"terminal_id": terminal_id})
        if sim_map and sim_map.get("sim"):
            needles.insert(0, str(sim_map["sim"]))
    except Exception:
        pass

    # ── Rama LKM primero (si está configurado)
    if lkm_public:
        lkm_result = await _try_lkm_resolve(
            terminal_id, needles, db, lkm_public, lkm_internal or None,
            desired_channel=desired_channel,
        )
        if lkm_result and lkm_result.get("found"):
            # Keep-alive: pedimos HLS para que LKM empiece a cortar segmentos
            # y "cree subscriber" (mismo truco que hacíamos con m7s).
            try:
                async with httpx.AsyncClient(timeout=3.0, follow_redirects=True) as _c:
                    await _c.get(lkm_result["hls_url"])
            except Exception:
                pass
            return lkm_result
        # Short-circuit manual: si LKM tiene mapping manual configurado
        # pero ese SIM no está publicando, el operador quiere SABER que
        # está offline, no ver otra cámara por accidente. No caemos a
        # fallback.
        if lkm_result and lkm_result.get("short_circuit_manual"):
            return lkm_result
        # Si LKM está configurado pero no encontró y tampoco hay ZLM,
        # devolvemos el resultado honest (found=False) en vez de 400.
        if not zlm_url:
            if lkm_result is None:
                return {
                    "ok": True, "terminal_id": terminal_id, "found": False,
                    "api_used": "lkm", "api_error": "LKM inalcanzable",
                    "needles_tried": needles, "candidates_count": 0,
                    "candidates": [], "hls_url": None, "flv_url": None,
                    "all_zlm_streams_count": 0, "all_zlm_streams": [],
                }
            return lkm_result
        # Si ZLM está configurado, seguimos con el fallback histórico ↓
        logger.info(
            f"[lkm-resolve] terminal={terminal_id} sin match en LKM → fallback m7s/ZLM"
        )

    # Intentar varias APIs en orden: m7s v5 → m7s legacy → ZLM
    data: list = []
    api_used = None
    api_error = None
    async with httpx.AsyncClient(timeout=5.0) as c:
        # 1. m7s v5 API (Monibuca v5 — nuestro gateway actual)
        for path in ("/api/stream/list", "/api/v5/stream/list"):
            try:
                r = await c.get(f"{url_norm.rstrip('/')}{path}")
                if r.status_code == 200:
                    js = r.json()
                    if isinstance(js, dict):
                        d = js.get("data") or js.get("streams") or js.get("result") or []
                        if isinstance(d, list) and d:
                            data = d
                            api_used = f"m7s {path}"
                            break
            except Exception as e:
                api_error = f"{path}: {e}"
        # 2. ZLM legacy API
        if not data and zlm_secret:
            try:
                r = await c.get(
                    f"{url_norm.rstrip('/')}/index/api/getMediaList",
                    params={"secret": zlm_secret},
                )
                if r.status_code == 200:
                    js = r.json()
                    d = js.get("data") or []
                    if isinstance(d, list):
                        data = d
                        api_used = "zlm getMediaList"
            except Exception as e:
                api_error = f"{api_error} | zlm: {e}"

    # Filtrar streams simulados del config default de m7s-jt1078
    # (295696659617 es la simulación de video, 156987000796 la de audio)
    SIMULATION_SIMS = {"295696659617", "156987000796"}

    def _is_simulation(path: str) -> bool:
        import re as _re
        m = _re.search(r"jt107[89]-(\d+)-\d+", path)
        if m and m.group(1) in SIMULATION_SIMS:
            return True
        return False

    # Normalizar nombres: distintas versiones de m7s y ZLM usan distintos campos
    def _get_stream_path(s: dict) -> str:
        # m7s v5 formato Go: PascalCase
        for k in ("StreamPath", "streamPath", "Path", "path", "ID", "id", "Name", "name"):
            v = s.get(k)
            if v and isinstance(v, str):
                return v
        # ZLM: app + stream
        app = s.get("app") or s.get("App") or ""
        stream = s.get("stream") or s.get("Stream") or ""
        if app and stream:
            return f"{app}/{stream}"
        return stream or app or ""

    # Excluir simulaciones del conjunto activo para el matching
    real_data = [s for s in data if not _is_simulation(_get_stream_path(s))]

    all_streams_summary = [
        {
            "streamPath": _get_stream_path(s),
            "raw_keys": sorted(list(s.keys())) if isinstance(s, dict) else [],
            "is_simulation": _is_simulation(_get_stream_path(s)),
        }
        for s in data
    ]
    first_raw = data[0] if data else None

    # Candidatos: match por cualquier needle en streamPath (sobre streams reales)
    candidates = []
    matched_by = None
    for n in needles:
        if not n:
            continue
        for s in real_data:
            sp = _get_stream_path(s)
            if n in sp:
                candidates.append(s)
        if candidates:
            matched_by = f"needle:{n}"
            break

    # FALLBACK one-DVR: si no hubo match pero hay UN stream `live/jt1078-*-N`
    # vivo (REAL, no simulación), lo adoptamos y persistimos el SIM mapping.
    if not candidates:
        jt_streams = [s for s in real_data if "jt1078-" in _get_stream_path(s)]
        if len(jt_streams) == 1:
            candidates.append(jt_streams[0])
            matched_by = "one-dvr-fallback"
        elif len(jt_streams) > 1:
            jt_streams.sort(key=lambda s: s.get("startTime") or s.get("StartTime") or "", reverse=True)
            candidates.append(jt_streams[0])
            matched_by = "most-recent-jt1078"

    chosen = candidates[0] if candidates else None

    # Si matcheamos vía fallback, extraer y persistir el SIM del streamPath
    # (`live/jt1078-SIM-CHANNEL`) para esta cámara.
    if chosen and matched_by in ("one-dvr-fallback", "most-recent-jt1078"):
        sp = _get_stream_path(chosen)
        import re as _re
        m = _re.search(r"jt1078-(\d+)-\d+", sp)
        if m:
            sim_detected = m.group(1)
            try:
                await db.avs_ia_jt1078_sim.update_one(
                    {"terminal_id": terminal_id},
                    {"$set": {
                        "terminal_id": terminal_id,
                        "sim": sim_detected,
                        "updated_at": datetime.now(timezone.utc),
                        "streamPath": sp,
                        "matched_by": matched_by,
                    }},
                    upsert=True,
                )
                logger.info(f"[avs-ia] 🔗 SIM mapping persistido: terminal={terminal_id} → sim={sim_detected}")
            except Exception:
                logger.exception("No pude persistir el SIM mapping")

    hls_url = None
    flv_url = None
    if chosen and public_norm:
        sp = _get_stream_path(chosen)
        # Monibuca m7s usa /preview/{streamPath}?type={fmt} para streams.
        # https://github.com/cuteLittleDevil/m7s-jt1078 ejemplos oficiales
        hls_url = f"{public_norm}/preview/{sp}?type=m3u8"
        flv_url = f"{public_norm}/preview/{sp}?type=flv"
        # KEEP-ALIVE: muchos DVRs dejan de pushear si no hay subscriber dentro
        # de ~20s. Hacemos una request HEAD inmediata al HLS para forzar que
        # m7s empiece a generar segmentos y cree un "subscriber" lógico, lo
        # que a su vez le dice al DVR "seguí pusheando, hay audiencia".
        try:
            import httpx as _hx
            async with _hx.AsyncClient(timeout=3.0, follow_redirects=True) as _c:
                await _c.get(hls_url)  # fire-and-forget
        except Exception:
            pass  # No es crítico: el player del panel va a hacer la request real

    return {
        "ok": True,
        "terminal_id": terminal_id,
        "header_terminal_bcd": header_bcd,
        "needles_tried": needles,
        "matched_by": matched_by,
        "found": len(candidates) > 0,
        "candidates_count": len(candidates),
        "candidates": [
            {"streamPath": _get_stream_path(s), "online": s.get("online", True)}
            for s in candidates
        ],
        "chosen_stream_path": _get_stream_path(chosen) if chosen else None,
        "hls_url": hls_url,
        "flv_url": flv_url,
        "api_used": api_used,
        "api_error": api_error,
        "all_zlm_streams_count": len(all_streams_summary),
        "all_zlm_streams": all_streams_summary,
        "first_raw": first_raw,
    }


@avs_ia_router.post("/debug/stream-try/{terminal_id}")
async def avs_ia_debug_stream_try(
    terminal_id: str,
    request: Request,
    channel: int = 1,
    data_type: int = 0,
    stream_type: int = 0,
    server_ip: Optional[str] = None,
    tcp_port: Optional[int] = None,
    user: CurrentUser = Depends(get_current_user),
):
    """Encola un 0x9101 con parámetros CUSTOM para probar variantes del
    payload sin tocar código. Útil cuando el DVR ignora el default
    (channel=1, data_type=0, stream_type=0).

    Ejemplos típicos para Streamax AD Plus:
      channel=1 data_type=1 stream_type=1   → canal 1, solo video, sub stream
      channel=2 data_type=0 stream_type=0   → canal 2 (cabin DMS)
      channel=1 data_type=2 stream_type=0   → solo audio (talkback)
    """
    db = request.app.state.db
    terminal_identity = await _require_active_dvr_identity(db, terminal_id)
    effective_id, reason = await _resolve_active_terminal_id(db, terminal_id)
    doc = {
        "terminal_id": effective_id,
        "internal_device_id": terminal_identity["internal_device_id"],
        "cmd": "start_stream",
        "params": {
            "server_ip": server_ip,
            "tcp_port": tcp_port,
            "udp_port": 0,
            "channel": channel,
            "data_type": data_type,
            "stream_type": stream_type,
        },
        "status": "pending",
        "created_at": datetime.now(timezone.utc),
        "created_by": getattr(user, "user_id", None),
        "requested_terminal_id": terminal_id,
        "id_resolution": reason,
        "try_variant": True,
    }
    res = await db["avs_ia_commands_pending"].insert_one(doc)
    return {
        "ok": True,
        "queued": True,
        "command_id": str(res.inserted_id),
        "effective_terminal_id": effective_id,
        "variant": {
            "channel": channel,
            "data_type": data_type,
            "stream_type": stream_type,
        },
        "note": "Comando encolado — esperá ~5s y corré /debug/video-pipeline para ver si el DVR ahora responde 0x0001.",
    }


@avs_ia_router.post("/debug/healer-run-once")
async def avs_ia_debug_healer_run_once(
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    raise HTTPException(status_code=410, detail="Auto-healing desactivado: no se permite fusionar historiales entre DVR.")
    """Ejecuta UNA iteración del auto-healer AHORA MISMO y devuelve el
    detalle exacto de qué encontró y qué intentó hacer. Pensado para
    diagnosticar por qué el loop en background no está limpiando.
    """
    import re as _re
    db = request.app.state.db
    trace: Dict[str, Any] = {"steps": []}

    try:
        canonicals = [
            c async for c in db.avs_ia_terminals.find(
                {
                    "superseded_by": {"$exists": False},
                    "terminal_id": {"$not": {"$regex": "^(unknown-|000000)"}},
                },
                {"terminal_id": 1, "peer_ip": 1, "last_peer": 1, "_id": 0},
            )
        ]
        canonicals = [
            c for c in canonicals
            if c.get("terminal_id") and len(c["terminal_id"]) >= 10
        ]
        trace["canonicals_found"] = canonicals
        trace["steps"].append(f"canonicals: {len(canonicals)}")

        unknowns = [
            u async for u in db.avs_ia_terminals.find(
                {
                    "terminal_id": {"$regex": "^(unknown-|000000)"},
                    "superseded_by": {"$exists": False},
                },
                {"terminal_id": 1, "last_peer": 1, "peer_ip": 1, "_id": 0},
            )
        ]
        trace["unknowns_found"] = len(unknowns)
        trace["unknowns_sample"] = unknowns[:5]
        trace["steps"].append(f"unknowns: {len(unknowns)}")

        if not canonicals:
            trace["result"] = "ABORT: no canonicals"
            return trace
        if not unknowns:
            trace["result"] = "nothing to heal"
            return trace

        migrations = []
        for u in unknowns:
            u_id = u["terminal_id"]
            u_peer_ip = u.get("peer_ip")
            if not u_peer_ip:
                m = _re.match(r"^unknown-([^-]+)-\d+$", u_id)
                if m:
                    u_peer_ip = m.group(1)
                elif u.get("last_peer"):
                    u_peer_ip = u["last_peer"].split(":")[0]
            target = None
            if len(canonicals) == 1:
                target = canonicals[0]["terminal_id"]
                reason = "single_canonical"
            else:
                for c in canonicals:
                    c_ip = c.get("peer_ip") or (c.get("last_peer") or "").split(":")[0]
                    if c_ip and c_ip == u_peer_ip:
                        target = c["terminal_id"]
                        reason = "peer_ip_match"
                        break
                else:
                    reason = "no_peer_match_multi"
            if not target:
                migrations.append({"u_id": u_id, "target": None, "reason": reason})
                continue
            try:
                res_al = await db.avs_ia_alertas.update_many(
                    {"terminal_id": u_id},
                    {"$set": {"terminal_id": target, "auto_healed": True}},
                )
                res_tm = await db.telemetry.update_many(
                    {"terminal_id": u_id},
                    {"$set": {"terminal_id": target, "auto_healed": True}},
                )
                res_sup = await db.avs_ia_terminals.update_one(
                    {"terminal_id": u_id},
                    {"$set": {"superseded_by": target, "connection_status": "offline"}},
                )
                migrations.append({
                    "u_id": u_id,
                    "target": target,
                    "reason": reason,
                    "alerts": res_al.modified_count,
                    "telemetry": res_tm.modified_count,
                    "superseded_matched": res_sup.matched_count,
                    "superseded_modified": res_sup.modified_count,
                })
            except Exception as e:
                migrations.append({"u_id": u_id, "target": target, "error": str(e)})
        trace["migrations"] = migrations
        trace["result"] = f"processed {len(migrations)} unknowns"
    except Exception as e:
        trace["fatal_error"] = str(e)
        import traceback as _tb
        trace["traceback"] = _tb.format_exc().splitlines()[-10:]
    return trace


@avs_ia_router.get("/debug/db-identity")
async def avs_ia_debug_db_identity(
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    """Devuelve identidad única de la DB para confirmar que backend HTTP
    y standalone están sobre la MISMA base.
    """
    db = request.app.state.db
    srv = await db.command("buildInfo")
    stats = await db.command("dbStats")
    return {
        "db_name": db.name,
        "mongo_version": srv.get("version"),
        "collections_count": stats.get("collections"),
        "data_size_bytes": stats.get("dataSize"),
        "storage_size_bytes": stats.get("storageSize"),
        "indexes": stats.get("indexes"),
    }


@avs_ia_router.get("/debug/alert-samples")
async def avs_ia_debug_alert_samples(
    request: Request,
    limit: int = 20,
    user: CurrentUser = Depends(get_current_user),
):
    """Devuelve los últimos N raw_json de alertas 0x0B12 con las claves
    que tiene cada uno, para poder mapear códigos Streamax. Útil para
    debugear 'los registros llegan a ciegas'.
    """
    db = request.app.state.db
    rows = [
        r async for r in db.avs_ia_alertas.find(
            {},
            {"_id": 0, "received_at": 1, "terminal_id": 1, "alarm_type_label": 1, "raw_json": 1, "raw_body_hex": 1},
        ).sort("received_at", -1).limit(max(1, min(limit, 100)))
    ]
    # Agregamos distribución de "firmas" (conjunto de claves de raw_json)
    # para que sea obvio cuántos eventos únicos hay.
    sig_counts: Dict[str, int] = {}
    sig_samples: Dict[str, Any] = {}
    for r in rows:
        rj = r.get("raw_json")
        if isinstance(rj, dict):
            sig = ",".join(sorted(rj.keys()))
            sig_counts[sig] = sig_counts.get(sig, 0) + 1
            if sig not in sig_samples:
                sig_samples[sig] = rj
    return {
        "count_returned": len(rows),
        "unique_signatures": [
            {"keys": sig, "count": cnt, "sample": sig_samples.get(sig)}
            for sig, cnt in sorted(sig_counts.items(), key=lambda kv: -kv[1])
        ],
        "recent_alerts": rows,
    }


@avs_ia_router.get("/debug/identity-resolve")
async def avs_ia_debug_identity_resolve(
    request: Request,
    peer_ip: str = "100.64.0.1",
    user: CurrentUser = Depends(get_current_user),
):
    """Debug de identidad: muestra qué cámara(s) canónicas tiene Mongo
    y a cuál se resolvería una nueva conexión desde la IP indicada.

    Pensado para diagnosticar el caso "la cámara aparece como
    unknown-100.64.0.1-XXXXX aunque ya la había identificado".
    """
    db = request.app.state.db
    all_terms = [
        r async for r in db.avs_ia_terminals.find({}, {"_id": 0}).sort("last_seen_at", -1)
    ]
    canonical = [
        t for t in all_terms
        if not t.get("terminal_id", "").startswith("unknown-")
        and not t.get("superseded_by")
    ]
    unknown = [t for t in all_terms if t.get("terminal_id", "").startswith("unknown-")]
    superseded = [t for t in all_terms if t.get("superseded_by")]

    # Reproducir el lookup que hace _handle_frame para esta peer_ip
    peer_match = await db.avs_ia_terminals.find_one(
        {
            "$or": [
                {"last_peer": {"$regex": f"^{re.escape(peer_ip)}(:|$)"}},
                {"peer_ip": peer_ip},
            ],
            "superseded_by": {"$exists": False},
            "terminal_id": {"$not": {"$regex": "^unknown-"}},
        },
        sort=[("last_seen_at", -1)],
    )
    if peer_match:
        peer_match.pop("_id", None)

    would_resolve_to = None
    if peer_match:
        would_resolve_to = {"mode": "peer_ip_match", "terminal_id": peer_match["terminal_id"]}
    elif len(canonical) == 1:
        would_resolve_to = {"mode": "single_canonical_fallback", "terminal_id": canonical[0]["terminal_id"]}
    else:
        would_resolve_to = {"mode": "unknown_marker", "terminal_id": f"unknown-{peer_ip}-<port>"}

    # ¿El código del handler está actualizado? Chequear el símbolo nuevo.
    # Si el usuario está viendo esto pero el standalone corre con código
    # viejo, probablemente la respuesta sea "sin esta función".
    has_new_fallback = "all_canonical" in _handle_frame.__code__.co_names

    return {
        "peer_ip_probed": peer_ip,
        "cache_memory": dict(_peer_ip_to_canonical),
        "counts": {
            "total": len(all_terms),
            "canonical_live": len(canonical),
            "unknown_marker": len(unknown),
            "superseded": len(superseded),
        },
        "canonical_terminals": [
            {
                "terminal_id": c.get("terminal_id"),
                "alias": c.get("alias"),
                "last_peer": c.get("last_peer"),
                "peer_ip": c.get("peer_ip"),
                "last_seen_at": c.get("last_seen_at"),
            }
            for c in canonical
        ],
        "unknown_terminals_recent": [
            {
                "terminal_id": u.get("terminal_id"),
                "last_peer": u.get("last_peer"),
                "last_seen_at": u.get("last_seen_at"),
                "superseded_by": u.get("superseded_by"),
            }
            for u in unknown[:5]
        ],
        "peer_lookup_match": peer_match,
        "would_resolve_to": would_resolve_to,
        "handler_has_fallback": has_new_fallback,
        "hint": (
            None if has_new_fallback else
            "El handler cargado en este proceso NO tiene el fix nuevo. "
            "Si estás viendo logs del standalone con unknown-* que no se resuelven, "
            "es porque el servicio TCP standalone no fue redeployado con el código nuevo. "
            "En Railway tenés que redeployar AMBOS servicios: backend HTTP y avs-ia-tcp standalone."
        ),
    }


@avs_ia_router.post("/debug/force-identity")
async def avs_ia_debug_force_identity(
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    raise HTTPException(status_code=410, detail="La reasignación manual de identidad está desactivada para proteger el historial.")
    """Fuerza manualmente: toma TODAS las alertas, telemetría y terminales
    'unknown-*' y las re-etiqueta hacia la única cámara canónica si existe
    exactamente una. Equivalente a /debug/backfill-unknown pero además
    POBLA el cache en memoria para que las próximas conexiones TCP
    (incluso en el standalone separado) resuelvan correctamente al
    siguiente ciclo de lookup.

    SOLO funciona si hay exactamente una cámara canónica con ICCID real.
    """
    db = request.app.state.db
    canonical_terminals = [
        r async for r in db.avs_ia_terminals.find(
            {
                "superseded_by": {"$exists": False},
                "terminal_id": {"$not": {"$regex": "^(unknown-|000000)"}},
            },
            {"terminal_id": 1, "peer_ip": 1, "last_peer": 1, "_id": 0},
        )
    ]
    # Mismo filtro de sanidad que el handler
    canonical_terminals = [
        t for t in canonical_terminals
        if t.get("terminal_id") and len(t["terminal_id"]) >= 10
    ]
    if len(canonical_terminals) != 1:
        return {
            "ok": False,
            "error": "need_exactly_one_canonical_terminal",
            "found": [t.get("terminal_id") for t in canonical_terminals],
        }
    canonical = canonical_terminals[0]["terminal_id"]

    # Limpieza extra: marcamos como obsoletos también los docs "000000..."
    # (header en ceros) y los "unknown-*" sin superseded_by.
    res_zeros = await db.avs_ia_terminals.update_many(
        {
            "terminal_id": {"$regex": "^000000"},
            "superseded_by": {"$exists": False},
        },
        {"$set": {"superseded_by": canonical, "connection_status": "offline"}},
    )

    # Re-etiquetamos TODO lo que esté bajo cualquier unknown-* o 000000*
    res_al = await db.avs_ia_alertas.update_many(
        {"terminal_id": {"$regex": "^(unknown-|000000)"}},
        {"$set": {"terminal_id": canonical, "forced_identity": True}},
    )
    res_tm = await db.telemetry.update_many(
        {"terminal_id": {"$regex": "^(unknown-|000000)"}},
        {"$set": {"terminal_id": canonical, "forced_identity": True}},
    )
    res_sup = await db.avs_ia_terminals.update_many(
        {
            "terminal_id": {"$regex": "^(unknown-|000000)"},
            "superseded_by": {"$exists": False},
        },
        {"$set": {"superseded_by": canonical, "connection_status": "offline"}},
    )
    # Pueblo el cache en memoria. Nota: esto SOLO afecta a este proceso
    # (backend HTTP). El standalone tiene su propio proceso; para que
    # afecte al standalone hay que redeployarlo con el código nuevo.
    _peer_ip_to_canonical["100.64.0.1"] = canonical

    return {
        "ok": True,
        "canonical": canonical,
        "alertas_actualizadas": res_al.modified_count,
        "telemetria_actualizada": res_tm.modified_count,
        "terminales_marcados_obsoletos": res_sup.modified_count,
        "cache_memory_after": dict(_peer_ip_to_canonical),
        "important_note": (
            "Este cache solo vive en el proceso del backend HTTP. "
            "Para que el servicio TCP standalone resuelva correctamente al "
            "próximo deploy, redeployalo con el código actualizado — tiene el "
            "fallback 'única cámara canónica' que lo salva automáticamente."
        ),
    }


@avs_ia_router.get("/debug/identity-resolve-open")
async def avs_ia_debug_identity_resolve_open(
    request: Request,
    peer_ip: str = "100.64.0.1",
):
    """Versión SIN auth del endpoint de diagnóstico de identidad, para
    que podamos consultar desde fuera cuando el token no está a mano.
    Expone sólo lectura de agregados — no datos sensibles de usuarios.
    """
    db = request.app.state.db
    all_terms = [
        r async for r in db.avs_ia_terminals.find({}, {"_id": 0}).sort("last_seen_at", -1)
    ]
    canonical = [
        t for t in all_terms
        if not t.get("terminal_id", "").startswith("unknown-")
        and not t.get("superseded_by")
    ]
    unknown = [t for t in all_terms if t.get("terminal_id", "").startswith("unknown-")]
    peer_match = await db.avs_ia_terminals.find_one(
        {
            "$or": [
                {"last_peer": {"$regex": f"^{re.escape(peer_ip)}(:|$)"}},
                {"peer_ip": peer_ip},
            ],
            "superseded_by": {"$exists": False},
            "terminal_id": {"$not": {"$regex": "^unknown-"}},
        },
        sort=[("last_seen_at", -1)],
    )
    if peer_match:
        peer_match.pop("_id", None)
    has_new_fallback = (
        "all_canonical" in _handle_frame.__code__.co_varnames
        or "_peer_ip_to_canonical" in _handle_frame.__code__.co_names
    )
    has_auto_healer = _auto_healer_task is not None and not _auto_healer_task.done()
    # Versiones del archivo y del commit (si estamos en un repo git)
    import pathlib, subprocess, os as _os
    try:
        src = pathlib.Path(__file__)
        file_mtime = datetime.fromtimestamp(src.stat().st_mtime, tz=timezone.utc).isoformat()
    except Exception:
        file_mtime = "?"
    try:
        commit = subprocess.check_output(
            ["git", "rev-parse", "--short", "HEAD"],
            cwd=_os.path.dirname(__file__),
            stderr=subprocess.DEVNULL,
            timeout=2,
        ).decode().strip()
    except Exception:
        commit = "?"
    # Heartbeat del standalone
    try:
        hb = await db["avs_ia_server_health"].find_one(
            {"service": "avs_ia_tcp"},
            sort=[("last_seen_at", -1)],
        )
        if hb:
            hb.pop("_id", None)
    except Exception:
        hb = None
    return {
        "peer_ip_probed": peer_ip,
        "canonical_count": len(canonical),
        "unknown_count": len(unknown),
        "canonical_summary": [
            {"terminal_id": c.get("terminal_id"), "alias": c.get("alias"), "last_peer": c.get("last_peer")}
            for c in canonical
        ],
        "peer_lookup_match": peer_match.get("terminal_id") if peer_match else None,
        # DIAGNÓSTICO DE DEPLOY
        "deploy_info": {
            "handler_version": HANDLER_VERSION,
            "handler_has_fallback": has_new_fallback,
            "auto_healer_running": has_auto_healer,
            "code_file_last_modified_utc": file_mtime,
            "git_commit_short": commit,
            "service_hint": (
                "Si handler_has_fallback=false o auto_healer_running=false "
                "después de Save to GitHub + redeploy exitoso, significa que "
                "este proceso está corriendo código viejo. Revisá en Railway "
                "la pestaña Deployments: debe mostrar el SHA del último commit."
            ),
        },
        # Heartbeat del standalone TCP para saber si está vivo y qué está registrando
        "standalone_heartbeat": hb,
    }


async def _require_active_dvr_identity(db, terminal_id: str) -> dict:
    """Devuelve la identidad vigente; falla cerrado si el DVR no está asignado."""
    terminal = await db["avs_ia_terminals"].find_one(
        {"terminal_id": terminal_id, "superseded_by": {"$in": [None, ""]}},
        {"_id": 0, "terminal_id": 1, "internal_device_id": 1,
         "tenant_id": 1, "empresa_id": 1, "header_terminal_bcd": 1,
         "assignment_status": 1, "deleted_at": 1},
    )
    if not terminal:
        raise HTTPException(status_code=404, detail="DVR no encontrado")
    identity = str(terminal.get("internal_device_id") or "").strip()
    if (
        not identity or terminal.get("deleted_at") is not None
        or terminal.get("assignment_status") != "assigned"
        or not terminal.get("tenant_id") or not terminal.get("empresa_id")
    ):
        raise HTTPException(
            status_code=409,
            detail="El DVR no tiene una identidad UUID activa y asignación vigente; no se enviará el comando.",
        )
    return terminal

async def _resolve_active_terminal_id(db, requested_id: str) -> tuple[str, str]:
    """Resuelve el ID de transporte sin inferir identidad por IP/conexión.

    El terminal_id solicitado es la única clave autorizada. Nunca se sustituye
    por unknown-* aunque exista una sola conexión: eso podría enviar comandos
    a otro DVR y mezclar ciclos de vida. Si el standalone no reconoce el ID
    canónico, la operación no se redirige a otro socket.
    """
    try:
        hb = await db["avs_ia_server_health"].find_one(
            {"service": "avs_ia_tcp"},
            sort=[("last_seen_at", -1)],
        )
        if not hb:
            return (requested_id, "no_heartbeat")
        ls = hb.get("last_seen_at")
        if ls and ls.tzinfo is None:
            ls = ls.replace(tzinfo=timezone.utc)
        if ls and (datetime.now(timezone.utc) - ls).total_seconds() > 60:
            return (requested_id, "heartbeat_stale")
        active = hb.get("active_terminals") or []
        return (requested_id, "direct_match" if requested_id in active else "no_active_match")
    except Exception:
        logger.exception("_resolve_active_terminal_id falló")
        return (requested_id, "error")

@avs_ia_router.post("/terminals/{keep_id}/merge-from/{obsolete_id}")
async def avs_ia_terminal_merge(
    keep_id: str,
    obsolete_id: str,
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    raise HTTPException(status_code=410, detail="La fusión de DVR está desactivada: cada equipo conserva su UUID e historial.")
    """Fusiona dos terminales duplicados en uno. Mueve TODAS las alertas
    y telemetría del `obsolete_id` al `keep_id`, y marca el obsolete_id
    como superseded_by=keep_id. Útil cuando una cámara aparece como
    "cámara pendiente de ID" + "Kia Sorento" después de un deploy porque
    el cache peer_ip→ICCID se perdió.

    No borra NADA: solo re-etiqueta y marca obsoleto. Reversible.
    """
    if keep_id == obsolete_id:
        return {"ok": False, "error": "keep_id == obsolete_id"}
    db = request.app.state.db
    res_al = await db.avs_ia_alertas.update_many(
        {"terminal_id": obsolete_id},
        {"$set": {"terminal_id": keep_id, "merged_from": obsolete_id}},
    )
    res_tm = await db.telemetry.update_many(
        {"terminal_id": obsolete_id},
        {"$set": {"terminal_id": keep_id, "merged_from": obsolete_id}},
    )
    res_sup = await db.avs_ia_terminals.update_one(
        {"terminal_id": obsolete_id},
        {"$set": {"superseded_by": keep_id, "connection_status": "offline"}},
    )
    # También actualizamos last_seen_at del keep_id al mayor de ambos
    try:
        obs_doc = await db.avs_ia_terminals.find_one({"terminal_id": obsolete_id})
        keep_doc = await db.avs_ia_terminals.find_one({"terminal_id": keep_id})
        if obs_doc and keep_doc:
            o_ls = obs_doc.get("last_seen_at")
            k_ls = keep_doc.get("last_seen_at")
            if o_ls and (not k_ls or o_ls > k_ls):
                await db.avs_ia_terminals.update_one(
                    {"terminal_id": keep_id},
                    {"$set": {"last_seen_at": o_ls, "last_peer": obs_doc.get("last_peer")}},
                )
    except Exception:
        logger.exception("Error sincronizando last_seen tras merge")
    return {
        "ok": True,
        "keep": keep_id,
        "obsolete": obsolete_id,
        "alertas_movidas": res_al.modified_count,
        "telemetria_movida": res_tm.modified_count,
        "obsolete_marked": res_sup.modified_count,
    }




def _canonical_ftp_tenant_id(value: Any) -> str:
    """Resolve UUID compact/canonical FTP identities to the stored tenant UUID."""
    raw = str(value or "").strip()
    try:
        if re.fullmatch(r"[0-9a-fA-F]{32}", raw):
            return str(uuid.UUID(hex=raw))
        return str(uuid.UUID(raw))
    except (ValueError, AttributeError, TypeError):
        return raw


def _require_ftp_ingest_token(token: Optional[str]) -> None:
    expected = os.environ.get("AVS_IA_INGEST_TOKEN", "")
    if not expected:
        raise HTTPException(status_code=503, detail="AVS_IA_INGEST_TOKEN no está configurado")
    if not token or not secrets.compare_digest(token, expected):
        raise HTTPException(status_code=401, detail="Credencial de integración inválida")


@avs_ia_router.post("/ftp-auth")
async def avs_ia_ftp_auth(
    request: Request,
    ingest_token: Optional[str] = Header(default=None, alias="X-AVS-IA-FTP-TOKEN"),
):
    """Valida una cuenta FTP compartida por tenant, no una cuenta por cámara."""
    _require_ftp_ingest_token(ingest_token)
    try:
        payload = await request.json()
    except Exception:
        payload = {}
    # Streamax envía el UUID del tenant en formato compacto de 32 hex.
    # La base conserva el UUID canónico de 36 caracteres. Normalizamos ambos
    # formatos de forma determinista; nunca recortamos una cadena malformada.
    raw_username = str((payload or {}).get("username") or "")
    raw_password = str((payload or {}).get("password") or "")
    username_wire = raw_username.rstrip("\x00").strip()
    password = raw_password.rstrip("\x00")
    # N9 Pro firmware truncates the 32-hex tenant UUID to 31 bytes in
    # the FTP USER field. Streamax keeps the existing canonical/compact UUID
    # login unchanged; N9 receives a short, tenant-bound alias instead.
    username = None
    username_format = "invalid"
    try:
        username = str(uuid.UUID(username_wire))
        username_format = "compact" if len(username_wire) == 32 else "canonical"
    except (ValueError, AttributeError, TypeError):
        if re.fullmatch(r"N9[0-9a-fA-F]{24}", username_wire):
            username_format = "n9_alias"
    if not password:
        raise HTTPException(status_code=401, detail="Credenciales FTP inválidas")
    db = request.app.state.db
    if username:
        tenant_ftp = await db["avs_ia_tenant_ftp"].find_one(
            {"tenant_id": username, "enabled": True}
        )
    elif username_format == "n9_alias":
        tenant_ftp = await db["avs_ia_tenant_ftp"].find_one(
            {"ftp_username_alias": username_wire, "enabled": True}
        )
        username = str((tenant_ftp or {}).get("tenant_id") or "")
    else:
        tenant_ftp = None
    password_ok = bool(
        tenant_ftp
        and username
        and verify_secret(password, str(tenant_ftp.get("password_hash") or ""))
    )
    if not password_ok:
        logger.warning(
            "[avs-ia-ftp] auth rejected username_len=%s username_nul=%s "
            "password_len=%s password_nul=%s tenant_found=%s",
            len(raw_username), raw_username.endswith("\x00"),
            len(raw_password), raw_password.endswith("\x00"),
            bool(tenant_ftp),
        )
        raise HTTPException(status_code=401, detail="Credenciales FTP inválidas")
    logger.info(
        "[avs-ia-ftp] auth accepted tenant=%s username_format=%s username_nul=%s password_nul=%s",
        username, username_format,
        raw_username.endswith("\x00"), raw_password.endswith("\x00"),
    )
    return {"ok": True, "tenant_id": username}

@avs_ia_router.post("/ftp-progress")
async def avs_ia_ftp_progress(
    request: Request,
    ingest_token: Optional[str] = Header(default=None, alias="X-AVS-IA-FTP-TOKEN"),
):
    """Registra bytes reales recibidos por el FTP Gateway durante un STOR."""
    _require_ftp_ingest_token(ingest_token)
    try:
        payload = await request.json()
    except Exception:
        payload = {}
    parts = [p for p in str((payload or {}).get("remote_path") or "").replace("\\", "/").split("/") if p]
    if len(parts) != 7 or parts[1] != "A" or parts[5] != "v" or not parts[6].lower().endswith(".mp4"):
        raise HTTPException(status_code=400, detail="Ruta de progreso FTP inválida")
    tenant_id = _canonical_ftp_tenant_id(parts[0])
    terminal_id, alert_id = parts[2], parts[4]
    from bson import ObjectId
    try:
        alert_oid = ObjectId(alert_id)
        received = max(0, int((payload or {}).get("bytes_received") or 0))
        total = max(0, int((payload or {}).get("total_bytes") or 0))
    except Exception:
        raise HTTPException(status_code=400, detail="Contadores de transferencia inválidos")
    db = request.app.state.db
    terminal = await db.avs_ia_terminals.find_one({
        "terminal_id": terminal_id, "tenant_id": tenant_id,
        "assignment_status": "assigned", "superseded_by": {"$exists": False},
        "deleted_at": None,
    }, {"_id": 0, "empresa_id": 1})
    if not terminal:
        raise HTTPException(status_code=404, detail="Terminal FTP no asignado")
    alert = await db.avs_ia_alertas.find_one({
        "_id": alert_oid, "terminal_id": terminal_id,
        "tenant_id": tenant_id, "empresa_id": str(terminal.get("empresa_id") or ""),
    }, {"_id": 0, "video_status": 1})
    if not alert:
        raise HTTPException(status_code=404, detail="Alerta FTP no encontrada")
    if alert.get("video_status") == "uploaded":
        return {"ok": True, "ignored": "already_uploaded"}
    now = datetime.now(timezone.utc)
    update = {
        "$max": {"video_transfer_bytes": received},
        "$set": {"video_transfer_updated_at": now, "video_transfer_filename": parts[6]},
    }
    # FTP progress must never move a later server-confirmed state backwards.
    if alert.get("video_status") not in ("ftp_received", "uploaded"):
        update["$set"]["video_status"] = "ftp_transferring"
    if total > 0:
        update["$max"]["video_transfer_total_bytes"] = total
    await db.avs_ia_alertas.update_one({"_id": alert_oid}, update)
    return {"ok": True, "bytes_received": received, "total_bytes": total}


@avs_ia_router.post("/tenants/{tenant_id}/ftp-credentials")
async def avs_ia_tenant_ftp_credentials(
    tenant_id: str,
    request: Request,
    user: CurrentUser = Depends(require_roles("admin_empresa", "super_admin")),
):
    """Genera una cuenta FTP compartida por todas las cámaras del tenant."""
    tenant_id = str(tenant_id or "").strip()
    if not tenant_id:
        raise HTTPException(status_code=400, detail="tenant_id obligatorio")
    if user.role != "super_admin" and tenant_id != str(user.empresa_id):
        raise HTTPException(status_code=404, detail="Tenant no encontrado")
    db = request.app.state.db
    tenant = await db.empresas.find_one({"id": tenant_id, "deleted_at": None}, {"_id": 1})
    if not tenant:
        raise HTTPException(status_code=404, detail="Tenant no encontrado")
    # Streamax AD Plus compatibility: keep FTP PASS within the 22-byte field limit.
    password = secrets.token_urlsafe(15)
    now = datetime.now(timezone.utc)
    await db["avs_ia_tenant_ftp"].update_one(
        {"tenant_id": tenant_id},
        {"$set": {"tenant_id": tenant_id, "password_hash": hash_secret(password),
                  "password_encrypted": encrypt_ftp_password(password), "enabled": True,
                  "updated_at": now, "updated_by": user.user_id},
         "$setOnInsert": {"created_at": now}},
        upsert=True,
    )
    return {"ok": True, "tenant_id": tenant_id, "ftp_username": tenant_id,
            "ftp_password": password, "password_shown_once": True,
            "scope": "all_assigned_terminals_in_tenant"}


@avs_ia_router.post("/ftp-ingest")
async def avs_ia_ftp_ingest(
    request: Request,
    remote_path: str,
    file: UploadFile = File(...),
    ingest_token: Optional[str] = Header(default=None, alias="X-AVS-IA-FTP-TOKEN"),
    ftp_username: Optional[str] = Header(default=None, alias="X-AVS-IA-FTP-USER"),
):
    """Recibe del gateway FTP un archivo ya transferido y lo guarda en S3."""
    _require_ftp_ingest_token(ingest_token)
    from bson import ObjectId

    parts = [p for p in str(remote_path or "").replace("\\", "/").split("/") if p]
    if len(parts) != 7 or any(p in (".", "..") for p in parts):
        raise HTTPException(status_code=400, detail="Ruta FTP inválida")
    canonical = parts[2] == "AVS_IA"
    compact = parts[1] == "A" and parts[5] == "v"
    if not (canonical or compact):
        raise HTTPException(status_code=400, detail="Ruta FTP inválida")
    if canonical:
        tenant_wire, company_id, _, terminal_id, date_part, alert_id, filename = parts
    else:
        tenant_wire, _, terminal_id, date_part, alert_id, _, filename = parts
        company_id = ""
    tenant_id = _canonical_ftp_tenant_id(tenant_wire)
    ftp_username_id = _canonical_ftp_tenant_id(ftp_username)
    if not ftp_username_id or not secrets.compare_digest(ftp_username_id, tenant_id):
        raise HTTPException(status_code=403, detail="El usuario FTP no coincide con el tenant de la ruta")
    try:
        datetime.strptime(date_part, "%Y-%m-%d")
        alert_oid = ObjectId(alert_id)
    except Exception:
        raise HTTPException(status_code=400, detail="Fecha o alert_id inválido")

    db = request.app.state.db
    if compact:
        # The DVR FTP account is tenant-scoped. Resolve the real company from
        # the assigned terminal; never infer company_id from the compact "A" marker.
        terminal_scope = await db.avs_ia_terminals.find_one({
            "terminal_id": terminal_id, "tenant_id": tenant_id,
            "assignment_status": "assigned", "superseded_by": {"$exists": False},
            "deleted_at": None,
        }, {"_id": 0, "empresa_id": 1})
        company_id = str((terminal_scope or {}).get("empresa_id") or "").strip()
        if not company_id:
            raise HTTPException(status_code=409, detail="No se pudo resolver la empresa del terminal FTP")

    allowed = {
        "foto.jpg": ("image/jpeg", "photo"),
        "foto.tif": ("image/tiff", "photo"),
        "video_antes.mp4": ("video/mp4", "video_antes"),
        "video_despues.mp4": ("video/mp4", "video_despues"),
        "video_completo.mp4": ("video/mp4", "video_completo"),
    }
    expected_type = allowed.get(filename)
    if not expected_type:
        raise HTTPException(status_code=415, detail="Nombre de evidencia no permitido")
    content_type, slot = expected_type
    supplied_type = (file.content_type or "").lower().split(";", 1)[0].strip()
    if supplied_type not in ("", "application/octet-stream", content_type):
        raise HTTPException(status_code=415, detail="El tipo MIME no coincide con el nombre del archivo")
    max_bytes = 15 * 1024 * 1024 if slot == "photo" else 250 * 1024 * 1024
    payload = await file.read(max_bytes + 1)
    if not payload:
        raise HTTPException(status_code=400, detail="Archivo vacío")
    if len(payload) > max_bytes:
        raise HTTPException(status_code=413, detail="Archivo supera el límite permitido")
    if slot == "photo" and filename == "foto.jpg" and not payload.startswith(bytes.fromhex("ffd8ff")):
        raise HTTPException(status_code=415, detail="El archivo no parece ser JPEG")
    if slot != "photo" and b"ftyp" not in payload[:64]:
        raise HTTPException(status_code=415, detail="El archivo no parece ser MP4")

    terminal = await db.avs_ia_terminals.find_one({
        "terminal_id": terminal_id, "tenant_id": tenant_id, "empresa_id": company_id,
        "assignment_status": "assigned", "superseded_by": {"$exists": False},
    })
    if not terminal:
        raise HTTPException(status_code=409, detail="El terminal no tiene esa asignación tenant/empresa")
    alert = await db.avs_ia_alertas.find_one({
        "_id": alert_oid, "terminal_id": terminal_id,
        "tenant_id": tenant_id, "empresa_id": company_id,
    })
    if not alert:
        raise HTTPException(status_code=404, detail="Alerta no encontrada para ese terminal y empresa")
    terminal_uuid = _assert_current_dvr_alert_identity(terminal, alert)
    # Resolve the event timestamp with the same fallback order as the 0x9206
    # request path. MongoDB may return UTC datetimes without tzinfo.
    event_dt = None
    for event_stamp in (alert.get("device_time"), alert.get("received_at"), alert.get("created_at")):
        if not event_stamp:
            continue
        try:
            parsed = event_stamp if isinstance(event_stamp, datetime) else datetime.fromisoformat(str(event_stamp).replace("Z", "+00:00"))
            event_dt = parsed.replace(tzinfo=timezone.utc) if parsed.tzinfo is None else parsed.astimezone(timezone.utc)
            break
        except Exception:
            continue
    if event_dt:
        event_date = event_dt.strftime("%Y-%m-%d")
        if event_date != date_part:
            # Streamax AD Plus writes the DVR-local calendar date into the
            # MP4 filename while the FTP folder is generated in UTC. Around
            # midnight those dates can differ by exactly one day. The alert,
            # tenant, terminal and alert_id have already been matched above;
            # accept only this timezone-boundary case and keep the FTP folder
            # date as the canonical evidence location.
            try:
                route_day = datetime.strptime(date_part, "%Y-%m-%d").date()
                event_day = event_dt.date()
                day_delta = abs((route_day - event_day).days)
            except Exception:
                day_delta = 99
            if day_delta != 1:
                logger.error(
                    "[avs-ia] FTP date mismatch rejected alert=%s route_date=%s event_date=%s",
                    alert_id, date_part, event_date,
                )
                raise HTTPException(status_code=409, detail="La fecha de la ruta no coincide con la fecha de la alerta")
            logger.warning(
                "[avs-ia] FTP date boundary accepted alert=%s route_date=%s event_date=%s",
                alert_id, date_part, event_date,
            )

    stored_filename = _event_video_filename(alert) if slot == "video_completo" else filename
    key = f"SentinelX/{tenant_id}/{company_id}/AVS_IA/{terminal_id}/{date_part}/{alert_id}/{stored_filename}"
    now = datetime.now(timezone.utc)
    # S3-compatible user metadata headers must be ASCII. Event labels may
    # contain accents, so normalize the metadata value while preserving
    # the original event label in MongoDB.
    event_name_metadata = unicodedata.normalize(
        "NFKD", str(alert.get("alarm_type_label") or "Evento IA")
    ).encode("ascii", "ignore").decode("ascii")
    try:
        stored = await avs_storage.put_bytes(key, payload, content_type=content_type, metadata={
            "tenant_id": tenant_id, "empresa_id": company_id, "terminal_id": terminal_id,
            "alert_id": alert_id, "media_kind": slot, "event_name": event_name_metadata,
            "source": "avs_ia_ftp_gateway",
        })
        entry = {"kind": slot, "key": stored["key"], "content_type": content_type,
                 "size": stored["size"], "filename": stored_filename, "uploaded_at": now,
                 "source": "avs_ia_ftp_gateway"}
        update = {"evidence_status": "uploaded", "evidence_updated_at": now}
        if slot == "photo":
            update.update({"photo_key": key, "photo_content_type": content_type,
                           "photo_size": len(payload), "photo_uploaded_at": now,
                           "photo_status": "uploaded"})
        else:
            update.update({f"{slot}_key": key, f"{slot}_content_type": content_type,
                           f"{slot}_size": len(payload), f"{slot}_uploaded_at": now,
                           "video_status": "uploaded"})
            if slot == "video_completo":
                update.update({"evidence_key": key, "evidence_content_type": content_type,
                               "evidence_size": len(payload), "evidence_uploaded_at": now,
                               "evidence_filename": stored_filename, "video_filename": stored_filename})
        await db.avs_ia_alertas.update_one(
            {"_id": alert_oid}, {"$set": update, "$push": {"evidence_files": entry}},
        )
        await db["avs_ia_commands_pending"].update_one(
            {"terminal_id": terminal_id, "internal_device_id": terminal_uuid,
             "cmd": "download_video", "params.alert_id": alert_id,
             "status": {"$in": ["sent", "pending"]}},
            {"$set": {"status": "completed", "completed_at": now,
                      "uploaded_filename": filename, "uploaded_key": key}},
        )
    except Exception as exc:
        logger.exception("[avs-ia] FTP ingest failed terminal=%s alert=%s file=%s", terminal_id, alert_id, filename)
        raise HTTPException(status_code=502, detail=f"No se pudo guardar evidencia en S3: {type(exc).__name__}")
    return {"ok": True, "key": key, "size": len(payload), "filename": stored_filename, "slot": slot}


@avs_ia_router.post("/subiao-ingest")
async def avs_ia_subiao_ingest(
    request: Request,
    terminal_id: str,
    alarm_id: str,
    filename: str,
    file_type: int,
    file: UploadFile = File(...),
    ingest_token: Optional[str] = Header(default=None, alias="X-AVS-IA-FTP-TOKEN"),
):
    """Receive a complete T/JSATL12 attachment from the Railway Go receiver and persist it in MyStorage."""
    _require_ftp_ingest_token(ingest_token)
    from bson import ObjectId
    terminal_id = str(terminal_id or "").strip()
    try:
        alert_oid = ObjectId(str(alarm_id))
    except Exception:
        raise HTTPException(status_code=400, detail="alarm_id inválido")
    if file_type not in (0, 2):
        raise HTTPException(status_code=415, detail="Solo se aceptan fotos y videos de evidencia")
    safe_name = re.sub(r"[^A-Za-z0-9_.-]+", "-", str(filename or "")).strip("-.")[:120]
    if not safe_name:
        raise HTTPException(status_code=400, detail="Nombre de archivo inválido")
    payload = await file.read((250 * 1024 * 1024) + 1)
    if not payload:
        raise HTTPException(status_code=400, detail="Archivo vacío")
    if len(payload) > 250 * 1024 * 1024:
        raise HTTPException(status_code=413, detail="Adjunto supera 250 MB")
    if file_type == 0:
        if not (payload.startswith(bytes.fromhex("ffd8ff")) or payload.startswith(bytes.fromhex("89504e47"))):
            raise HTTPException(status_code=415, detail="La evidencia de imagen no es JPEG/PNG válido")
        content_type = "image/jpeg" if payload.startswith(bytes.fromhex("ffd8ff")) else "image/png"
        media_kind = "photo"
        extension = "jpg" if content_type == "image/jpeg" else "png"
    else:
        if b"ftyp" not in payload[:64] and not payload.startswith(bytes.fromhex("00000001")):
            raise HTTPException(status_code=415, detail="El adjunto de video no parece MP4/H264")
        content_type = "video/mp4" if b"ftyp" in payload[:64] else "video/h264"
        media_kind = "video"
        extension = "mp4" if content_type == "video/mp4" else "h264"
    db = request.app.state.db
    terminal = await db.avs_ia_terminals.find_one({
        "terminal_id": terminal_id, "assignment_status": "assigned",
        "superseded_by": {"$exists": False},
    })
    if not terminal:
        raise HTTPException(status_code=409, detail="Terminal sin asignación activa")
    alert = await db.avs_ia_alertas.find_one({
        "_id": alert_oid, "terminal_id": terminal_id,
    })
    if not alert:
        raise HTTPException(status_code=404, detail="Alerta no encontrada para el terminal")
    _assert_current_dvr_alert_identity(terminal, alert)
    tenant_id = str(alert.get("tenant_id") or terminal.get("tenant_id") or "")
    company_id = str(alert.get("empresa_id") or terminal.get("empresa_id") or "")
    if not tenant_id or not company_id:
        raise HTTPException(status_code=409, detail="La alerta no tiene tenant/empresa asignados")
    now = datetime.now(timezone.utc)
    stored_filename = safe_name
    if media_kind == "video" and not stored_filename.lower().endswith((".mp4", ".h264")):
        stored_filename = f"video_{alert_oid}.{extension}"
    key = (f"SentinelX/{tenant_id}/{company_id}/AVS_IA/{terminal_id}/"
           f"{now.strftime('%Y-%m-%d')}/{alert_id}/{stored_filename}")
    try:
        stored = await avs_storage.put_bytes(key, payload, content_type=content_type, metadata={
            "tenant_id": tenant_id, "empresa_id": company_id, "terminal_id": terminal_id,
            "alert_id": str(alert_oid), "source": "t_jsatl12_subiao",
            "media_kind": media_kind, "device_filename": safe_name,
        })
        entry = {"kind": media_kind, "key": stored["key"], "content_type": content_type,
                 "size": stored["size"], "filename": stored_filename,
                 "uploaded_at": now, "source": "t_jsatl12_subiao"}
        update = {"evidence_status": "uploaded", "evidence_updated_at": now,
                  "subiao_status": "uploaded"}
        if media_kind == "photo":
            update.update({"photo_key": stored["key"], "photo_content_type": content_type,
                           "photo_size": stored["size"], "photo_uploaded_at": now,
                           "photo_status": "uploaded"})
        else:
            update.update({"video_completo_key": stored["key"],
                           "video_completo_content_type": content_type,
                           "video_completo_size": stored["size"],
                           "video_completo_uploaded_at": now,
                           "evidence_key": stored["key"], "evidence_content_type": content_type,
                           "evidence_size": stored["size"], "evidence_uploaded_at": now,
                           "evidence_filename": stored_filename, "video_filename": stored_filename,
                           "video_status": "uploaded"})
        await db.avs_ia_alertas.update_one(
            {"_id": alert_oid}, {"$set": update, "$push": {"evidence_files": entry}}
        )
    except Exception as exc:
        logger.exception("[avs-ia][subiao] S3 ingest failed terminal=%s alert=%s file=%s",
                         terminal_id, alarm_id, safe_name)
        raise HTTPException(status_code=502, detail=f"No se pudo guardar adjunto en MyStorage: {type(exc).__name__}")
    logger.info("[avs-ia][subiao] stored terminal=%s alert=%s kind=%s bytes=%s key=%s",
                terminal_id, alarm_id, media_kind, len(payload), stored["key"])
    return {"ok": True, "key": stored["key"], "size": len(payload),
            "filename": stored_filename, "kind": media_kind}


@avs_ia_router.get("/terminals/resolve-by-sim")
async def avs_ia_terminal_resolve_by_sim(
    request: Request,
    digits: str,
    user: CurrentUser = Depends(require_roles("admin_empresa", "super_admin")),
):
    """Resuelve un DVR conocido por los seis dígitos visibles del SIM."""
    needle = re.sub(r"\D", "", str(digits or ""))
    if not re.fullmatch(r"\d{6}", needle):
        raise HTTPException(status_code=422, detail="Ingresá exactamente los 6 dígitos identificadores del SIM")
    db = request.app.state.db
    # La SIM muestra los seis dígitos de los últimos siete del Terminal ID,
    # omitiendo el último dígito: terminal_id[-7:-1]. El dígito final
    # se exige aparte para anclar la coincidencia al segmento correcto.
    cursor = db.avs_ia_terminals.find(
        {
            "terminal_id": {"$regex": f"{re.escape(needle)}\\d$"},
            "superseded_by": {"$in": [None, ""]},
        },
        {
            "_id": 0, "terminal_id": 1, "internal_device_id": 1, "alias": 1, "model": 1,
            "manufacturer": 1, "vehicle_plate": 1, "tenant_id": 1,
            "empresa_id": 1, "assignment_status": 1, "deleted_at": 1,
            "last_seen_at": 1, "last_register_at": 1,
        },
    ).limit(3)
    matches = await cursor.to_list(length=3)
    if not matches:
        return {"ok": False, "status": "not_found", "message": "Todavía no aparece ningún DVR con esos seis dígitos finales. Verificá que esté encendido y conectado a AVS-IA."}
    if len(matches) > 1:
        return {
            "ok": False, "status": "ambiguous", "count": len(matches),
            "message": "Hay más de un Terminal ID que termina con esos seis dígitos. No se puede elegir automáticamente.",
        }
    terminal = matches[0]
    company_id = str(user.empresa_id or "").strip()
    assigned_tenant = str(terminal.get("tenant_id") or terminal.get("empresa_id") or "").strip()
    released = bool(terminal.get("deleted_at") or terminal.get("assignment_status") in ("deleted", "released"))
    if assigned_tenant and not released:
        if assigned_tenant != company_id and user.role != "super_admin":
            return {"ok": False, "status": "assigned_elsewhere", "message": "El DVR encontrado ya está vinculado a otra empresa. Contactá a un super administrador para reasignarlo."}
        return {"ok": False, "status": "already_assigned", "message": "Este DVR ya está registrado en tu empresa. Para volver a asignarlo, primero eliminá el DVR existente; así se libera su ID de SIM."}
    return {
        "ok": True, "status": "matched", "terminal_id": terminal["terminal_id"],
        "internal_device_id": terminal.get("internal_device_id"),
        "alias": terminal.get("alias"), "model": terminal.get("model"),
        "manufacturer": terminal.get("manufacturer"),
        "vehicle_plate": terminal.get("vehicle_plate"),
        "last_seen_at": terminal.get("last_seen_at") or terminal.get("last_register_at"),
        "released_for_reassignment": released,
        "already_assigned_to_company": False,
    }


@avs_ia_router.get("/stream/channels")
async def avs_ia_stream_channels(
    request: Request,
    terminal_id: str,
    user: CurrentUser = Depends(get_current_user),
):
    """Devuelve canales por familia de DVR; no modifica el flujo de comandos JT1078."""
    db = request.app.state.db
    identity = await _require_active_dvr_identity(db, terminal_id)
    terminal = await db.avs_ia_terminals.find_one(
        {"terminal_id": terminal_id},
        {"_id": 0, "manufacturer": 1, "model": 1, "channel_count": 1, "channels": 1},
    ) or {}
    manufacturer = str(terminal.get("manufacturer") or "").strip().upper()
    model = str(terminal.get("model") or "").strip().upper()
    # El N9 Pro observado publica CH1 y CH2. Aplicar el límite solo a esta
    # familia evita alterar la distribución ya establecida de Streamax.
    is_n9 = "N9" in model or ("ULTRAVISION" in manufacturer and "N9" in model)
    configured = terminal.get("channels")
    if isinstance(configured, list):
        channels = sorted({int(ch) for ch in configured if str(ch).isdigit() and 1 <= int(ch) <= 64})
    elif is_n9:
        channels = [1, 2]
    else:
        count = terminal.get("channel_count")
        count = int(count) if isinstance(count, (int, float)) and 1 <= int(count) <= 64 else 4
        channels = list(range(1, count + 1))
    if not channels:
        channels = [1, 2] if is_n9 else [1, 2, 3, 4]
    return {
        "ok": True, "terminal_id": terminal_id, "manufacturer": manufacturer,
        "model": model, "is_n9": is_n9, "channels": channels,
        "channel_source": "n9pro_profile" if is_n9 else ("device_config" if configured else "device_profile"),
    }


@avs_ia_router.get("/terminals/resolve-by-terminal-id")
async def avs_ia_terminal_resolve_by_terminal_id(
    request: Request,
    terminal_id: str,
    user: CurrentUser = Depends(require_roles("admin_empresa", "super_admin")),
):
    """Resuelve un terminal JT808 por su identificador completo, sin exigir ICCID."""
    needle = re.sub(r"\D", "", str(terminal_id or ""))
    if not re.fullmatch(r"\d{6,20}", needle):
        raise HTTPException(status_code=422, detail="Ingresá el Terminal ID JT808 completo (6 a 20 dígitos).")
    db = request.app.state.db
    terminal = await db.avs_ia_terminals.find_one(
        {"terminal_id": needle, "superseded_by": {"$in": [None, ""]}},
        {"_id": 0, "terminal_id": 1, "internal_device_id": 1, "alias": 1, "model": 1,
         "manufacturer": 1, "vehicle_plate": 1, "tenant_id": 1, "empresa_id": 1,
         "assignment_status": 1, "deleted_at": 1, "last_seen_at": 1, "last_register_at": 1},
    )
    if not terminal:
        return {"ok": False, "status": "not_found",
                "message": "Ese Terminal ID todavía no aparece conectado a AVS-IA. Verificá que el DVR esté encendido y conectado por JT808."}
    company_id = str(user.empresa_id or "").strip()
    assigned_tenant = str(terminal.get("tenant_id") or terminal.get("empresa_id") or "").strip()
    released = bool(terminal.get("deleted_at") or terminal.get("assignment_status") in ("deleted", "released"))
    if assigned_tenant and not released:
        if assigned_tenant != company_id and user.role != "super_admin":
            return {"ok": False, "status": "assigned_elsewhere",
                    "message": "Este Terminal ID ya está vinculado a otra empresa. Contactá a un super administrador."}
        return {"ok": False, "status": "already_assigned",
                "message": "Este DVR ya está registrado en tu empresa."}
    return {
        "ok": True, "status": "matched", "terminal_id": terminal["terminal_id"],
        "internal_device_id": terminal.get("internal_device_id"),
        "alias": terminal.get("alias"), "model": terminal.get("model"),
        "manufacturer": terminal.get("manufacturer"),
        "vehicle_plate": terminal.get("vehicle_plate"),
        "last_seen_at": terminal.get("last_seen_at") or terminal.get("last_register_at"),
        "released_for_reassignment": released, "identity_method": "terminal_id",
    }


@avs_ia_router.put("/terminals/{terminal_id}/assignment")
async def avs_ia_terminal_assignment(
    terminal_id: str,
    request: Request,
    user: CurrentUser = Depends(require_roles("admin_empresa", "super_admin")),
):
    """Asigna una cámara a un tenant y una empresa operativa."""
    try:
        payload = await request.json()
    except Exception:
        payload = {}
    requested_tenant_id = str((payload or {}).get("tenant_id") or "").strip()
    tenant_id = (requested_tenant_id or str(user.empresa_id or "")) if user.role == "super_admin" else str(user.empresa_id or "")
    # empresa_id y tenant_id se derivan de la sesión autenticada; no se solicita
    # una segunda empresa propietaria. El vínculo opcional a cliente se gestiona aparte.
    client_id = ""
    vehicle_plate = str((payload or {}).get("vehicle_plate") or "").strip().upper()
    vehicle_vin = str((payload or {}).get("vin") or "").strip().upper()
    alias = str((payload or {}).get("alias") or "").strip()[:80]
    driver_id = str((payload or {}).get("driver_id") or "").strip()
    existing_dvr_id = str((payload or {}).get("existing_dvr_id") or "").strip().upper()
    if user.role != "super_admin" and requested_tenant_id and requested_tenant_id != tenant_id:
        raise HTTPException(status_code=403, detail="No puede asignar cámaras a otro tenant")
    if not tenant_id:
        raise HTTPException(status_code=400, detail="No se pudo identificar el tenant activo")
    if not re.fullmatch(r"[A-Za-z0-9_.-]{1,128}", tenant_id):
        raise HTTPException(status_code=400, detail="El identificador de la empresa activa no es válido")
    if len(vehicle_plate) > 20 or len(vehicle_vin) > 32:
        raise HTTPException(status_code=400, detail="La placa o el VIN exceden la longitud permitida")
    if not alias:
        raise HTTPException(status_code=400, detail="El nombre del DVR es obligatorio")
    if len(alias) > 80:
        raise HTTPException(status_code=400, detail="El nombre del DVR no puede superar 80 caracteres")
    db = request.app.state.db
    if not await db.empresas.find_one({"id": tenant_id, "deleted_at": None}, {"_id": 1}):
        raise HTTPException(status_code=404, detail="Tenant no encontrado")
    client_doc = None
    terminal = await db.avs_ia_terminals.find_one({
        "terminal_id": terminal_id,
        "superseded_by": {"$in": [None, ""]},
    })
    if not terminal:
        raise HTTPException(status_code=404, detail="Este ID de DVR todavía no está registrado en AVS-IA. Encienda el equipo y verifique su conexión JT808.")
    released = bool(terminal.get("deleted_at") or terminal.get("assignment_status") in ("deleted", "released"))
    assigned_tenant = str(terminal.get("tenant_id") or terminal.get("empresa_id") or "").strip()
    if assigned_tenant and not released:
        if assigned_tenant != tenant_id:
            raise HTTPException(status_code=409, detail="Este DVR ya está vinculado a otro tenant. Solicite la reasignación a un super administrador.")
        raise HTTPException(status_code=409, detail="Este DVR ya está registrado en tu empresa. Eliminá primero el registro existente para liberar su ID de SIM.")
    iccid = str(terminal.get("iccid") or "").strip()
    has_iccid = bool(re.fullmatch(r"\d{18,22}", iccid))
    # ICCID es preferente, pero no obligatorio: JT808 Terminal ID es suficiente.
    if has_iccid:
        iccid_conflict = await db.avs_ia_terminals.find_one(
            {
                "$or": [{"iccid": iccid}, {"terminal_id": iccid}],
                "deleted_at": None,
                "superseded_by": {"$exists": False},
                "terminal_id": {"$ne": terminal_id},
            },
            {"_id": 0, "terminal_id": 1, "tenant_id": 1},
        )
        if iccid_conflict:
            raise HTTPException(status_code=409, detail="Este ICCID ya está registrado en otro DVR activo. No se asignó para evitar mezclar historiales.")
    now = datetime.now(timezone.utc)
    # Reutilizar un ICCID liberado crea una identidad nueva. Archivamos el UUID
    # anterior y lo fijamos en los eventos históricos que aún no lo tenían.
    next_internal_device_id = str(terminal.get("internal_device_id") or "").strip()
    if released:
        old_internal_id = next_internal_device_id
        if not old_internal_id:
            old_internal_id = str(uuid.uuid4())
        await db.avs_ia_terminal_identity_history.create_index(
            [("internal_device_id", 1)], unique=True,
            name="uniq_terminal_identity_history_uuid",
        )
        history_snapshot = {
            "internal_device_id": old_internal_id,
            "terminal_id": terminal_id,
            "iccid": iccid if has_iccid else None,
            "tenant_id": terminal.get("tenant_id"),
            "empresa_id": terminal.get("empresa_id"),
            "vehicle_plate": terminal.get("vehicle_plate"),
            "alias": terminal.get("alias"),
            "first_seen_at": terminal.get("first_seen_at"),
            "first_assigned_at": terminal.get("first_assigned_at"),
            "deleted_at": terminal.get("deleted_at"),
            "deleted_by": terminal.get("deleted_by"),
            "archived_at": now,
            "archive_reason": "iccid_reused_after_explicit_release",
        }
        await db.avs_ia_terminal_identity_history.update_one(
            {"internal_device_id": old_internal_id},
            {"$setOnInsert": history_snapshot}, upsert=True,
        )
        await db.avs_ia_alertas.update_many(
            {"terminal_id": terminal_id, "internal_device_id": {"$exists": False}},
            {"$set": {"internal_device_id": old_internal_id}},
        )
        await db.telemetry.update_many(
            {"terminal_id": terminal_id, "internal_device_id": {"$exists": False}},
            {"$set": {"internal_device_id": old_internal_id}},
        )
        next_internal_device_id = str(uuid.uuid4())
    elif not next_internal_device_id:
        next_internal_device_id = str(uuid.uuid4())

    linked_to_existing_dvr = False
    if existing_dvr_id:
        existing_device = await db.avs_ia_devices.find_one({
            "dvr_id": existing_dvr_id, "status": "active",
        })
        if not existing_device:
            raise HTTPException(status_code=404, detail="El DVR de destino no existe o ya fue dado de baja.")
        existing_tenant = str(existing_device.get("tenant_id") or existing_device.get("empresa_id") or "").strip()
        if existing_tenant != tenant_id:
            raise HTTPException(status_code=409, detail="No se puede asociar una SIM a un DVR de otra empresa.")
        next_internal_device_id = str(existing_device["_id"])
        linked_to_existing_dvr = True

    # ICCID, placa, VIN, conductor y terminal_id JT808 son datos variables.
    # Sin una asociación física explícita, esta alta conserva su propio UUID.
    # El DVR_ID se completa después de que el claim atómico de ICCID tenga éxito.
    dvr_id = str(terminal.get("dvr_id") or "").strip()

    assignment_fields = {
        "dvr_id": dvr_id,
        "internal_device_id": next_internal_device_id,
        "iccid_claim_active": has_iccid,
        "identity_method": "iccid" if has_iccid else "terminal_id",
        "tenant_id": tenant_id, "empresa_id": tenant_id, "cliente_id": None,
        "cliente_nombre": None, "assignment_status": "assigned",
        "assignment_updated_at": now, "assignment_updated_by": user.user_id,
        "alias": alias, "enabled": True, "deleted_at": None,
    }
    if released:
        assignment_fields.update({"first_seen_at": now, "first_assigned_at": now})
    if linked_to_existing_dvr:
        assignment_fields["identity_match_method"] = "explicit_existing_dvr"
        assignment_fields["identity_linked_at"] = now
    if vehicle_plate:
        assignment_fields["vehicle_plate"] = vehicle_plate
    else:
        assignment_fields["vehicle_plate"] = None
    if vehicle_vin:
        assignment_fields["vin"] = vehicle_vin
    else:
        assignment_fields["vin"] = None
    if driver_id:
        driver = await db.usuarios.find_one(
            {"id": driver_id, "empresa_id": tenant_id, "deleted_at": None, "is_active": {"$ne": False}},
            {"_id": 0, "id": 1, "nombre": 1, "codigo_empleado": 1, "role": 1, "cargo_id": 1},
        )
        if not driver:
            raise HTTPException(status_code=404, detail="El conductor seleccionado no existe o está inactivo")
        cargo = await db.cargos.find_one(
            {"id": driver.get("cargo_id"), "empresa_id": tenant_id, "deleted_at": None},
            {"_id": 0, "nombre": 1},
        ) if driver.get("cargo_id") else None
        is_driver = "conductor" in str(driver.get("role") or "").lower() or "conductor" in str((cargo or {}).get("nombre") or "").lower()
        if not is_driver:
            raise HTTPException(status_code=422, detail="El empleado debe tener rol o cargo Conductor")
        assignment_fields.update({
            "driver_id": driver["id"], "driver_name": driver.get("nombre"),
            "driver_code": driver.get("codigo_empleado"),
        })
    else:
        assignment_fields.update({"driver_id": None, "driver_name": None, "driver_code": None})
    # En el primer registro, cualquier alerta que ya existía llegó antes
    # de que el DVR perteneciera a una empresa: se conserva para auditoría,
    # pero se excluye permanentemente del conteo y de las notificaciones.
    # En una reasignación posterior no tocamos el histórico de la empresa previa.
    if not terminal.get("first_assigned_at"):
        await db.avs_ia_alertas.update_many(
            {"terminal_id": terminal_id, "received_at": {"$lt": now}},
            {
                "$set": {
                    "ignored_pre_assignment": True,
                    "ignored_reason": "event_received_before_first_company_assignment",
                    "ignored_at": now,
                },
                "$unset": {"tenant_id": "", "empresa_id": "", "cliente_id": ""},
            },
        )
        assignment_fields["first_assigned_at"] = now

    claim_ok = True
    if has_iccid:
        claim_ok = await _claim_active_iccid(
            db, iccid, next_internal_device_id, terminal_id, tenant_id, now,
        )
    if not claim_ok:
        raise HTTPException(status_code=409, detail="El ICCID ya está reclamado por otro DVR. No se modificó la asignación.")

    # Crear DVR_ID únicamente después de validar y reclamar la ICCID.
    dvr_identity = await _get_or_create_dvr_identity(db, next_internal_device_id, now)
    dvr_id = str(dvr_identity.get("dvr_id") or "").strip()
    if not dvr_id:
        if has_iccid:
            await _release_iccid_claim(db, iccid, next_internal_device_id, now, "dvr_id_creation_failed")
        raise HTTPException(status_code=500, detail="No se pudo generar el DVR_ID permanente")
    assignment_fields["dvr_id"] = dvr_id
    assignment_update_query = {
        "terminal_id": terminal_id,
        "superseded_by": {"$in": [None, ""]},
        "internal_device_id": terminal.get("internal_device_id"),
        "tenant_id": terminal.get("tenant_id"),
        "empresa_id": terminal.get("empresa_id"),
        "deleted_at": terminal.get("deleted_at"),
        "assignment_status": terminal.get("assignment_status"),
    }
    assignment_result = await db.avs_ia_terminals.update_one(
        assignment_update_query,
        {"$set": assignment_fields, "$unset": {"deleted_by": ""}},
    )
    if not assignment_result.matched_count:
        if released:
            if has_iccid:
                await _release_iccid_claim(
                    db, iccid, next_internal_device_id, now, "assignment_compare_and_set_failed",
                )
        raise HTTPException(status_code=409, detail="El DVR cambió mientras se procesaba la asignación. Actualizá la lista e intentá nuevamente.")
    # Bienvenida automática al vincular el DVR: idempotente por terminal y
    # fecha local. El dispatcher TCP la enviará cuando el equipo esté conectado.
    welcome_queued = False
    assigned_driver_name = str(assignment_fields.get("driver_name") or "").strip()
    if assigned_driver_name:
        try:
            offset_hours = int(os.environ.get("AVS_IA_DEVICE_TIMEZONE_OFFSET_HOURS", "-6"))
            local_day = datetime.now(timezone.utc).astimezone(
                timezone(timedelta(hours=offset_hours))
            ).strftime("%Y-%m-%d")
            welcome_text = (
                f"¡Hola, {assigned_driver_name}! Vamos por un excelente y seguro día. "
                "¡Alguien especial nos espera en casa!"
            )
            welcome_result = await db["avs_ia_commands_pending"].update_one(
                {"terminal_id": terminal_id, "cmd": "welcome_tts", "welcome_date": local_day},
                {"$setOnInsert": {
                    "terminal_id": terminal_id,
                    "internal_device_id": next_internal_device_id,
                    "cmd": "welcome_tts",
                    "welcome_date": local_day,
                    "params": {"text": welcome_text, "flag": 0x08, "driver_name": assigned_driver_name},
                    "status": "pending",
                    "created_at": now,
                    "created_by": "avs_ia_terminal_assignment",
                }},
                upsert=True,
            )
            welcome_queued = bool(welcome_result.upserted_id)
            logger.info("[avs-ia][welcome] terminal=%s driver=%s date=%s queued=%s",
                        terminal_id, assigned_driver_name, local_day, welcome_queued)
        except Exception:
            logger.exception("[avs-ia][welcome] No se pudo encolar saludo terminal=%s", terminal_id)
    linked_sim_rows = await db.avs_ia_terminals.find(
        {"internal_device_id": next_internal_device_id, "iccid": {"$type": "string"}},
        {"_id": 0, "terminal_id": 1, "iccid": 1, "first_assigned_at": 1, "last_seen_at": 1},
    ).to_list(length=1000)
    iccid_history_entries = [
        {
            "iccid": str(item.get("iccid") or "").strip(),
            "terminal_id": str(item.get("terminal_id") or ""),
            "assigned_at": item.get("first_assigned_at") or item.get("last_seen_at") or now,
        }
        for item in linked_sim_rows
        if re.fullmatch(r"\d{18,22}", str(item.get("iccid") or "").strip())
    ]
    if has_iccid and not any(item.get("iccid") == iccid and item.get("terminal_id") == terminal_id
                             for item in iccid_history_entries):
        iccid_history_entries.append({
            "iccid": iccid, "terminal_id": terminal_id, "assigned_at": now,
        })
    device_set = {
        "tenant_id": tenant_id, "empresa_id": tenant_id, "alias": alias,
        "vehicle_plate": vehicle_plate or None, "vin": vehicle_vin or None,
        "driver_id": assignment_fields.get("driver_id"),
        "driver_name": assignment_fields.get("driver_name"),
        "driver_code": assignment_fields.get("driver_code"),
        "active_terminal_id": terminal_id, "status": "active", "updated_at": now,
    }
    if has_iccid:
        device_set.update({"active_iccid": iccid, "iccid_updated_at": now})
    device_update = {"$set": device_set, "$addToSet": {"terminal_ids": terminal_id}}
    if iccid_history_entries:
        device_update["$addToSet"]["iccid_history"] = {"$each": iccid_history_entries}
    await db.avs_ia_devices.update_one({"_id": next_internal_device_id}, device_update)
    return {"ok": True, "message": "DVR vinculado correctamente a la empresa", "terminal_id": terminal_id,
            "dvr_id": dvr_id,
            "internal_device_id": next_internal_device_id,
            "tenant_id": tenant_id, "empresa_id": tenant_id, "cliente_id": None,
            "cliente_nombre": None, "alias": alias,
            "vehicle_plate": vehicle_plate, "vin": vehicle_vin,
            "driver_id": driver_id or None, "assignment_status": "assigned",
            "linked_to_existing_dvr": linked_to_existing_dvr,
            "welcome_greeting_queued": welcome_queued}


@avs_ia_router.post("/terminals/{terminal_id}/ftp-credentials")
async def avs_ia_terminal_ftp_credentials(
    terminal_id: str,
    user: CurrentUser = Depends(require_roles("admin_empresa", "super_admin")),
):
    """Legacy route intentionally disabled: FTP credentials are tenant-scoped."""
    raise HTTPException(
        status_code=410,
        detail="FTP ahora se configura una sola vez por tenant: POST /api/avs-ia/tenants/{tenant_id}/ftp-credentials",
    )


@avs_ia_router.get("/drivers")
async def avs_ia_list_drivers(
    request: Request,
    tenant_id: Optional[str] = None,
    user: CurrentUser = Depends(require_roles("admin_empresa", "super_admin")),
):
    """Empleados activos cuyo rol o cargo laboral corresponde a Conductor."""
    tenant = str(tenant_id or user.empresa_id or "").strip()
    if user.role != "super_admin" and tenant != str(user.empresa_id):
        raise HTTPException(status_code=403, detail="No puede consultar conductores de otro tenant")
    if not tenant:
        raise HTTPException(status_code=400, detail="Seleccione un tenant para consultar conductores")
    db = request.app.state.db
    driver_cargos = [
        c["id"] async for c in db.cargos.find(
            {"empresa_id": tenant, "deleted_at": None, "habilitado": {"$ne": False},
             "nombre": {"$regex": "conductor", "$options": "i"}},
            {"_id": 0, "id": 1},
        )
    ]
    driver_query = {
        "empresa_id": tenant, "deleted_at": None, "is_active": {"$ne": False},
        "$or": [
            {"role": {"$regex": "conductor", "$options": "i"}},
            {"cargo_id": {"$in": driver_cargos}} if driver_cargos else {"cargo_id": "__no_matching_cargo__"},
        ],
    }
    rows = [
        e async for e in db.usuarios.find(
            driver_query,
            {"_id": 0, "id": 1, "nombre": 1, "codigo_empleado": 1, "role": 1, "cargo_id": 1},
        ).sort("nombre", 1)
    ]
    cargo_by_id = {
        c["id"]: c.get("nombre", "")
        async for c in db.cargos.find(
            {"id": {"$in": driver_cargos}}, {"_id": 0, "id": 1, "nombre": 1}
        )
    } if driver_cargos else {}
    return [{
        "id": e["id"], "nombre": e.get("nombre") or "Sin nombre",
        "codigo_empleado": e.get("codigo_empleado"),
        "role": e.get("role"), "cargo": cargo_by_id.get(e.get("cargo_id")) or "Conductor",
    } for e in rows]


@avs_ia_router.put("/terminals/{terminal_id}/details")
async def avs_ia_terminal_details(
    terminal_id: str,
    request: Request,
    user: CurrentUser = Depends(require_roles("admin_empresa", "super_admin")),
):
    """Actualiza nombre, datos del vehículo y conductor asignado al DVR."""
    try:
        body = await request.json()
    except Exception:
        body = {}
    db = request.app.state.db
    q = {"terminal_id": terminal_id, "superseded_by": {"$exists": False}, "deleted_at": None}
    if user.role != "super_admin":
        q["tenant_id"] = str(user.empresa_id)
    terminal = await db.avs_ia_terminals.find_one(
        q, {"_id": 0, "tenant_id": 1, "empresa_id": 1, "internal_device_id": 1}
    )
    if not terminal:
        raise HTTPException(status_code=404, detail="DVR no encontrado en este tenant")
    tenant = str(terminal.get("tenant_id") or "")
    alias = str((body or {}).get("alias") or "").strip()[:80]
    plate = str((body or {}).get("vehicle_plate") or "").strip().upper()[:20]
    vin = str((body or {}).get("vin") or "").strip().upper()[:32]
    driver_id = str((body or {}).get("driver_id") or "").strip()
    sim_display_id = str((body or {}).get("sim_display_id") or "").strip()
    if sim_display_id and not re.fullmatch(r"\d{6}", sim_display_id):
        raise HTTPException(status_code=400, detail="El identificador visible del SIM debe contener exactamente 6 dígitos")
    if not alias:
        raise HTTPException(status_code=400, detail="El nombre del DVR es obligatorio")
    fields = {"alias": alias, "vehicle_plate": plate or None, "vin": vin or None,
              "details_updated_at": datetime.now(timezone.utc), "details_updated_by": user.user_id}
    if driver_id:
        driver = await db.usuarios.find_one(
            {"id": driver_id, "empresa_id": tenant, "deleted_at": None, "is_active": {"$ne": False}},
            {"_id": 0, "id": 1, "nombre": 1, "codigo_empleado": 1, "role": 1, "cargo_id": 1},
        )
        if not driver:
            raise HTTPException(status_code=404, detail="El conductor seleccionado no existe o está inactivo")
        cargo = await db.cargos.find_one(
            {"id": driver.get("cargo_id"), "empresa_id": tenant, "deleted_at": None},
            {"_id": 0, "nombre": 1},
        ) if driver.get("cargo_id") else None
        if "conductor" not in str(driver.get("role") or "").lower() and "conductor" not in str((cargo or {}).get("nombre") or "").lower():
            raise HTTPException(status_code=422, detail="El empleado debe tener rol o cargo Conductor")
        fields.update({"driver_id": driver["id"], "driver_name": driver.get("nombre"),
                       "driver_code": driver.get("codigo_empleado")})
    else:
        fields.update({"driver_id": None, "driver_name": None, "driver_code": None})
    fields["sim_display_id"] = sim_display_id or None
    await db.avs_ia_terminals.update_one(q, {"$set": fields})
    internal_device_id = str(terminal.get("internal_device_id") or "").strip()
    if internal_device_id:
        device_update = {
            **fields,
            "updated_at": fields["details_updated_at"],
        }
        active_terminal = await db.avs_ia_devices.find_one(
            {"_id": internal_device_id, "active_terminal_id": terminal_id},
            {"_id": 1},
        )
        if active_terminal:
            device_update["active_sim_display_id"] = sim_display_id or None
        await db.avs_ia_devices.update_one(
            {"_id": internal_device_id},
            {"$set": device_update},
        )
    return {"ok": True, "terminal_id": terminal_id, **fields}


@avs_ia_router.patch("/terminals/{terminal_id}/status")
async def avs_ia_terminal_status(
    terminal_id: str,
    request: Request,
    user: CurrentUser = Depends(require_roles("admin_empresa", "super_admin")),
):
    """Inhabilita o rehabilita un DVR sin borrar sus datos históricos."""
    try:
        body = await request.json()
    except Exception:
        body = {}
    if not isinstance((body or {}).get("enabled"), bool):
        raise HTTPException(status_code=400, detail="enabled debe ser true o false")
    q = {"terminal_id": terminal_id, "superseded_by": {"$exists": False}, "deleted_at": None}
    if user.role != "super_admin":
        q["tenant_id"] = str(user.empresa_id)
    res = await request.app.state.db.avs_ia_terminals.update_one(
        q, {"$set": {"enabled": body["enabled"], "enabled_updated_at": datetime.now(timezone.utc),
                     "enabled_updated_by": user.user_id}},
    )
    if not res.matched_count:
        raise HTTPException(status_code=404, detail="DVR no encontrado en este tenant")
    return {"ok": True, "terminal_id": terminal_id, "enabled": body["enabled"]}


@avs_ia_router.delete("/terminals/{terminal_id}")
async def avs_ia_terminal_delete(
    terminal_id: str,
    request: Request,
    user: CurrentUser = Depends(require_roles("admin_empresa", "super_admin")),
):
    """Baja lógica: oculta el DVR, conserva telemetría y alertas para auditoría."""
    q = {"terminal_id": terminal_id, "superseded_by": {"$exists": False}, "deleted_at": None}
    if user.role != "super_admin":
        company_id = str(user.empresa_id)
        q["$or"] = [{"empresa_id": company_id}, {"tenant_id": company_id}]
    now = datetime.now(timezone.utc)
    db = request.app.state.db
    terminal_to_release = await db.avs_ia_terminals.find_one(q)
    if not terminal_to_release:
        raise HTTPException(status_code=404, detail="DVR no encontrado en este tenant")
    old_internal_id = str(terminal_to_release.get("internal_device_id") or "").strip()
    if not old_internal_id:
        old_internal_id = str(uuid.uuid4())
        await db.avs_ia_terminals.update_one(
            {"_id": terminal_to_release["_id"]},
            {"$set": {"internal_device_id": old_internal_id}},
        )
    if old_internal_id:
        await db.avs_ia_terminal_identity_history.create_index(
            [("internal_device_id", 1)], unique=True,
            name="uniq_terminal_identity_history_uuid",
        )
        await db.avs_ia_terminal_identity_history.update_one(
            {"internal_device_id": old_internal_id},
            {"$setOnInsert": {
                "internal_device_id": old_internal_id,
                "terminal_id": terminal_id,
                "iccid": terminal_to_release.get("iccid"),
                "tenant_id": terminal_to_release.get("tenant_id"),
                "empresa_id": terminal_to_release.get("empresa_id"),
                "vehicle_plate": terminal_to_release.get("vehicle_plate"),
                "alias": terminal_to_release.get("alias"),
                "first_seen_at": terminal_to_release.get("first_seen_at"),
                "first_assigned_at": terminal_to_release.get("first_assigned_at"),
                "deleted_at": now,
                "deleted_by": user.user_id,
                "archived_at": now,
                "archive_reason": "explicit_dvr_deletion",
            }},
            upsert=True,
        )
        await db.avs_ia_alertas.update_many(
            {"terminal_id": terminal_id, "internal_device_id": {"$exists": False}},
            {"$set": {"internal_device_id": old_internal_id}},
        )
        await db.telemetry.update_many(
            {"terminal_id": terminal_id, "internal_device_id": {"$exists": False}},
            {"$set": {"internal_device_id": old_internal_id}},
        )
    # Baja lógica con liberación explícita de la asignación.
    # Las alertas y la telemetría históricas no se tocan.
    res = await db.avs_ia_terminals.update_one(
        q, {
            "$set": {
                "deleted_at": now, "deleted_by": user.user_id,
                "enabled": False, "assignment_status": "released",
                "iccid_claim_active": False,
            },
            "$unset": {"tenant_id": "", "empresa_id": "", "cliente_id": "",
                       "cliente_nombre": "", "driver_id": "", "driver_name": "",
                       "driver_code": ""},
        },
    )
    if not res.matched_count:
        raise HTTPException(status_code=404, detail="DVR no encontrado en este tenant")
    remaining_terminal = await db.avs_ia_terminals.find_one(
        {"internal_device_id": old_internal_id, "terminal_id": {"$ne": terminal_id},
         "deleted_at": None, "superseded_by": {"$in": [None, ""]}},
        {"_id": 1},
    )
    if not remaining_terminal:
        await db.avs_ia_devices.update_one(
            {"_id": old_internal_id},
            {"$set": {"status": "retired", "retired_at": now,
                      "retired_by": user.user_id, "updated_at": now},
            },
        )
    await _release_iccid_claim(
        db, str(terminal_to_release.get("iccid") or terminal_id), old_internal_id,
        now, "explicit_dvr_deletion",
    )
    await db["avs_ia_commands_pending"].update_many(
        {"terminal_id": terminal_id, "status": {"$in": ["pending", "sent"]}},
        {"$set": {"status": "cancelled", "cancelled_at": now,
                  "cancel_reason": "dvr_deleted_and_iccid_released"}},
    )
    return {"ok": True, "terminal_id": terminal_id, "deleted": True, "soft_delete": True}


@avs_ia_router.post("/terminals/{terminal_id}/rename")
async def avs_ia_terminal_rename(
    terminal_id: str,
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    """Asigna/actualiza el nombre humano (alias) de una cámara para que
    el panel deje de mostrar el ICCID crudo.

    Body JSON: {"alias": "Cámara 42 - camión Toyota"}
    """
    try:
        body = await request.json()
    except Exception:
        body = {}
    alias = (body or {}).get("alias", "")
    if not isinstance(alias, str):
        return {"ok": False, "error": "alias_must_be_string"}
    alias = alias.strip()[:80]
    db = request.app.state.db
    terminal_query = {"terminal_id": terminal_id, "superseded_by": {"$exists": False}, "deleted_at": None}
    if user.role != "super_admin":
        terminal_query["tenant_id"] = str(user.empresa_id)
    res = await db.avs_ia_terminals.update_one(
        terminal_query,
        {"$set": {"alias": alias, "alias_updated_at": datetime.now(timezone.utc)}},
    )
    return {"ok": True, "matched": res.matched_count, "modified": res.modified_count, "alias": alias}


@avs_ia_router.post("/debug/backfill-unknown")
async def avs_ia_debug_backfill_unknown(
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    raise HTTPException(status_code=410, detail="Backfill por heurística desactivado: no se mueven alertas ni telemetría entre DVR.")
    """Re-etiqueta todas las alertas y telemetría que quedaron con
    ``terminal_id`` provisional ``unknown-*`` apuntando a la única cámara
    real registrada con ICCID — SOLO se ejecuta si hay exactamente UNA
    cámara real identificada, para no mezclar entre vehículos distintos.

    Pensado para el caso 'cámara anónima en todas las alertas' después de
    recuperar la identidad por 0x0107.
    """
    db = request.app.state.db
    # Terminales canónicos vivos (con ICCID resuelto, sin superseded).
    real_terminals = [
        r async for r in db.avs_ia_terminals.find(
            {
                "superseded_by": {"$exists": False},
                "terminal_id": {"$not": {"$regex": "^unknown-"}},
            },
            {"terminal_id": 1, "_id": 0},
        )
    ]
    if len(real_terminals) != 1:
        return {
            "ok": False,
            "error": "need_exactly_one_canonical_terminal",
            "found": [t["terminal_id"] for t in real_terminals],
            "hint": "si hay más de una cámara real, renombrá cada alerta manualmente o fijá alias",
        }
    canonical = real_terminals[0]["terminal_id"]
    res_al = await db.avs_ia_alertas.update_many(
        {"terminal_id": {"$regex": "^unknown-"}},
        {"$set": {"terminal_id": canonical, "migrated_from_backfill": True}},
    )
    res_tm = await db.telemetry.update_many(
        {"terminal_id": {"$regex": "^unknown-"}},
        {"$set": {"terminal_id": canonical, "migrated_from_backfill": True}},
    )
    # También marcamos como superseded cualquier avs_ia_terminals
    # "unknown-*" para que deje de aparecer en el panel.
    res_sup = await db.avs_ia_terminals.update_many(
        {"terminal_id": {"$regex": "^unknown-"}, "superseded_by": {"$exists": False}},
        {"$set": {"superseded_by": canonical, "connection_status": "offline"}},
    )
    return {
        "ok": True,
        "canonical": canonical,
        "alertas_actualizadas": res_al.modified_count,
        "telemetria_actualizada": res_tm.modified_count,
        "terminales_marcados_obsoletos": res_sup.modified_count,
    }


@avs_ia_router.get("/debug/raw-probe")
async def avs_ia_debug_raw_probe(
    request: Request,
    limit: int = 50,
    since_minutes: int = 180,
    user: CurrentUser = Depends(get_current_user),
):
    """Lectura autenticada y acotada de muestras TCP crudas del probe N9.

    Solo consulta avs_ia_raw_probe_10064; no escribe ni altera sesiones,
    parser JT808, identidades, comandos o conexiones.
    """
    db = request.app.state.db
    safe_limit = max(1, min(int(limit), 100))
    safe_minutes = max(1, min(int(since_minutes), 1440))
    cutoff = datetime.now(timezone.utc) - timedelta(minutes=safe_minutes)
    projection = {
        "_id": 0,
        "peer_ip": 1,
        "peer_port": 1,
        "started_at": 1,
        "ended_at": 1,
        "duration_ms": 1,
        "bytes_received": 1,
        "chunks_received": 1,
        "sample_bytes": 1,
        "sample_hex": 1,
        "sample_base64": 1,
        "sample_truncated": 1,
        "close_reason": 1,
        "terminal_id_observed": 1,
        "peer_source": 1,
        "device_identity_confirmed": 1,
    }
    cursor = (
        db["avs_ia_raw_probe_10064"]
        .find({"started_at": {"$gte": cutoff}}, projection)
        .sort("started_at", -1)
        .limit(safe_limit)
    )
    items = []
    async for doc in cursor:
        for key in ("started_at", "ended_at"):
            value = doc.get(key)
            if isinstance(value, datetime):
                if value.tzinfo is None:
                    value = value.replace(tzinfo=timezone.utc)
                doc[key] = value.isoformat()
        items.append(doc)
    return {
        "ok": True,
        "collection": "avs_ia_raw_probe_10064",
        "read_only": True,
        "since_minutes": safe_minutes,
        "limit": safe_limit,
        "count": len(items),
        "items": items,
    }


@avs_ia_router.get("/debug/mongo-wiring")
async def avs_ia_debug_mongo_wiring(
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    """Debug crítico: devuelve qué DB está usando ESTE backend HTTP y qué
    ve en las colecciones AVS IA. Útil para confirmar que backend y
    standalone están hablando a la MISMA base de datos.

    No expone credenciales. Solo nombre de DB, host + estado de colecciones.
    """
    from urllib.parse import urlparse
    import os as _os
    db = request.app.state.db
    uri = _os.environ.get("MONGO_PUBLIC_URL") or _os.environ.get("MONGO_URL") or ""
    try:
        p = urlparse(uri)
        host = p.hostname or "?"
        port = p.port
    except Exception:
        host, port = "?", None

    # Documento de heartbeat del standalone
    hb_info: Dict[str, Any] = {"present": False}
    try:
        hb = await db["avs_ia_server_health"].find_one({"service": "avs_ia_tcp"})
    except Exception as e:
        hb = None
        hb_info["read_error"] = f"{type(e).__name__}: {e}"
    if hb:
        hb_info["present"] = True
        hb.pop("_id", None)
        last = hb.get("last_seen_at")
        if isinstance(last, datetime):
            # Motor puede devolver datetimes sin tzinfo según bson options.
            # Normalizamos a UTC antes de restar.
            if last.tzinfo is None:
                last = last.replace(tzinfo=timezone.utc)
            try:
                delta = (datetime.now(timezone.utc) - last).total_seconds()
                hb_info["last_seen_at_iso"] = last.isoformat()
                hb_info["seconds_ago"] = int(delta)
                hb_info["fresh_lt_60s"] = delta < 60
            except Exception as e:
                hb_info["delta_error"] = f"{type(e).__name__}: {e}"
        hb_info["pid"] = hb.get("pid")
        hb_info["count"] = hb.get("count")
        hb_info["active_terminals"] = hb.get("active_terminals")

    # Comandos pendientes
    pend_total = 0
    pend_pending = 0
    last_cmd = None
    try:
        # estimated_document_count() es O(1) — usa metadatos de Mongo.
        # count_documents({}) hace scan completo y puede tardar
        # minutos en colecciones grandes → el proxy mata el request
        # con "Failed to fetch".
        pend_total = await db["avs_ia_commands_pending"].estimated_document_count()
        pend_pending = await db["avs_ia_commands_pending"].count_documents(
            {"status": "pending"}, maxTimeMS=2000,
        )
        cursor = db["avs_ia_commands_pending"].find({}).sort("created_at", -1).limit(1)
        async for d in cursor:
            d["_id"] = str(d["_id"])
            for k in ("created_at", "sent_at", "errored_at"):
                if isinstance(d.get(k), datetime):
                    v = d[k]
                    if v.tzinfo is None:
                        v = v.replace(tzinfo=timezone.utc)
                    d[k] = v.isoformat()
            last_cmd = d
    except Exception as e:
        last_cmd = {"read_error": f"{type(e).__name__}: {e}"}

    # Trazas forenses
    trace_total = 0
    trace_0100 = 0
    try:
        trace_total = await db["avs_ia_frame_trace"].estimated_document_count()
        # Con maxTimeMS cortamos el query si no hay índice
        trace_0100 = await db["avs_ia_frame_trace"].count_documents(
            {"msg_id": "0x0100"}, maxTimeMS=2000,
        )
    except Exception as e:
        # Degradamos elegantemente — no queremos trabar el diagnóstico
        trace_0100 = -1  # marker "no se pudo contar"
        logger.warning(f"count_documents(frame_trace) falló: {e}")

    return {
        "ok": True,
        "backend_mongo": {
            "host": host, "port": port,
            "db_name": db.name,
            "override_public_url_active": bool(_os.environ.get("MONGO_PUBLIC_URL")),
            "override_railway_db_name_active": bool(_os.environ.get("RAILWAY_DB_NAME")),
        },
        "standalone_heartbeat": hb_info,
        "commands_pending": {
            "total": pend_total,
            "pending": pend_pending,
            "last_command": last_cmd,
        },
        "frame_trace": {
            "total": trace_total,
            "count_0x0100": trace_0100,
        },
        "verdict": (
            "✅ backend y standalone comparten DB"
            if hb_info.get("fresh_lt_60s")
            else "⚠️ NO hay heartbeat fresco del standalone — revisar MONGO_URL/DB_NAME o que el standalone esté vivo"
        ),
    }


@avs_ia_router.post("/generate-config-xml")
async def avs_ia_generate_config_xml(
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    """Genera un ``config.xml`` listo para subir a un Streamax AD Plus
    (o cualquier MDVR Streamax compatible) por USB FAT32.

    Al insertar el USB en el DVR, éste auto-importa la configuración y
    quedan seteados: IP/puerto del servidor JT/T 808, protocolo 808,
    device number, terminal phone number y matrícula.

    Referencia oficial Streamax: mdvrfaq.com/zh/docs/118/ (VariCfgSec
    Action="DEVICE_SET" → st808CMS1 + stCarInfo).

    Body JSON esperado:
      - terminal_phone_number (str, requerido, 6-20 dígitos)
      - device_id (str, requerido)
      - vehicle_plate (str, opcional)
      - server_ip (str, requerido)
      - server_port (int, requerido)
      - plate_color (int, opcional, default 1=yellow)
      - province_id (str, opcional)
      - city_id (str, opcional)
    """
    try:
        body = await request.json()
    except Exception:
        body = {}

    phone = str(body.get("terminal_phone_number", "")).strip()
    device_id = str(body.get("device_id", "")).strip()
    plate = str(body.get("vehicle_plate", "")).strip()
    server_ip = str(body.get("server_ip", "")).strip()
    plate_color = int(body.get("plate_color", 1))
    province_id = str(body.get("province_id", "")).strip()
    city_id = str(body.get("city_id", "")).strip()
    try:
        server_port = int(body.get("server_port", 0))
    except Exception:
        server_port = 0

    # Validaciones mínimas
    if not phone or not phone.isdigit() or not (6 <= len(phone) <= 20):
        raise HTTPException(
            status_code=400,
            detail=(
                "terminal_phone_number debe ser 6-20 dígitos numéricos. "
                "Podés usar el Serial Number del DVR (solo dígitos), el IMEI del "
                "módem 4G, el ICCID del SIM, o un ID propio tipo 010001."
            ),
        )
    if not device_id:
        raise HTTPException(status_code=400, detail="device_id es requerido")
    if not server_ip:
        raise HTTPException(status_code=400, detail="server_ip es requerido")
    if not (1 <= server_port <= 65535):
        raise HTTPException(status_code=400, detail="server_port inválido")

    # Si el server_ip es un hostname (contiene letras), usamos modo domain=1
    # porque el DVR distingue IP numérica (ucFD_AddressType=0) de dominio (=1).
    is_ip = all(part.isdigit() for part in server_ip.split(".")) and server_ip.count(".") == 3
    addr_type = 0 if is_ip else 1
    ip_field = server_ip if is_ip else ""
    domain_field = "" if is_ip else server_ip

    # Escapes XML básicos (los valores pueden tener comillas/<>)
    def esc(s: str) -> str:
        return (
            s.replace("&", "&amp;")
            .replace('"', "&quot;")
            .replace("<", "&lt;")
            .replace(">", "&gt;")
        )

    xml = (
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        '<VariCfgSec Action="DEVICE_SET">\n'
        f'  <st808CMS1 ucFD_AddressType="{addr_type}" '
        f'uiFD_IP="{esc(ip_field)}" strFD_Domain="{esc(domain_field)}" '
        f'usFD_Port="{server_port}" />\n'
        f'  <stCarInfo '
        f'strFD_DeviceNum="{esc(device_id)}" '
        f'strFD_Phonenumber="{esc(phone)}" '
        f'strFD_ProvincialId="{esc(province_id)}" '
        f'strFD_CityDomainId="{esc(city_id)}" '
        f'strFD_CarColors="{plate_color}" '
        f'strFD_TerminalType="SentinelX" '
        f'strFD_TerminalID="{esc(phone)}" '   # replicamos Phone acá por compatibilidad
        f'strFD_FacturerID="SMX" '
        f'strFD_CarVIN="" '
        f'strFD_CarType="" '
        f'strFD_CarNum="{esc(plate)}" />\n'
        '</VariCfgSec>\n'
    )

    return {
        "ok": True,
        "xml": xml,
        "filename": "config.xml",
        "instructions": [
            "1. Copiá el XML a un archivo config.xml (raíz de un USB FAT32).",
            "2. Insertá el USB en el DVR encendido.",
            "3. Esperá ~30s hasta que el DVR auto-importe la config y reinicie.",
            "4. Sacá el USB. En el panel SentinelX tocá '🔌 Kick cámaras' para forzar el 0x0100 nuevo.",
            "5. Verificá en '🔍 Último 0x0100' que el terminal_id ya no sea cero.",
        ],
    }


@avs_ia_router.post("/alerts/{alert_id}/request-video")
async def avs_ia_request_alert_video(
    alert_id: str,
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    """Reintenta bajo demanda el clip histórico de una alerta vía JT1078 0x9206/FTP."""
    from bson import ObjectId

    try:
        oid = ObjectId(alert_id)
    except Exception:
        raise HTTPException(status_code=400, detail="alert_id inválido")

    db = request.app.state.db
    alert = await db.avs_ia_alertas.find_one({"_id": oid, "ignored_pre_assignment": {"$ne": True}})
    if not alert:
        raise HTTPException(status_code=404, detail="Alerta no encontrada")

    terminal_id = str(alert.get("terminal_id") or "").strip()
    if not terminal_id:
        raise HTTPException(status_code=409, detail="La alerta no tiene un DVR asociado")

    # La identidad y la asignación vigentes se resuelven desde el registro del DVR,
    # nunca desde datos enviados por el navegador ni desde una conexión desconocida.
    terminal = await _require_active_dvr_identity(db, terminal_id)
    company_id = str(getattr(user, "empresa_id", "") or "")
    if user.role != "super_admin" and company_id not in {
        str(terminal.get("tenant_id") or ""), str(terminal.get("empresa_id") or "")
    }:
        raise HTTPException(status_code=404, detail="Alerta no encontrada")

    alert_identity = str(alert.get("internal_device_id") or "").strip()
    terminal_identity = str(terminal.get("internal_device_id") or "").strip()
    if alert_identity and alert_identity != terminal_identity:
        raise HTTPException(status_code=409, detail="La identidad del DVR de esta alerta ya no coincide; no se enviará el video")

    if alert.get("video_completo_key"):
        return {"ok": True, "already_available": True, "video_status": "uploaded"}

    # Un START activo no debe bloquear indefinidamente la evidencia.
    active_start = (
        _event_time_utc(alert.get("started_at"))
        or _event_time_utc(alert.get("device_time"))
        or _event_time_utc(alert.get("received_at"))
        or _event_time_utc(alert.get("created_at"))
    )
    event_is_active = str(alert.get("event_status") or "").upper() == "START" and not alert.get("ended_at")
    now = datetime.now(timezone.utc)
    if event_is_active and not active_start:
        raise HTTPException(status_code=409, detail="La alerta activa no tiene una fecha de inicio válida")
    if event_is_active and now < active_start + timedelta(seconds=ALERT_CLIP_MAX_SECONDS - ALERT_CLIP_PRE_SECONDS):
        raise HTTPException(status_code=409, detail="La evidencia corta estará lista al completar la ventana máxima de 15 segundos")
    event_time = (
        _event_time_utc(alert.get("started_at"))
        or _event_time_utc(alert.get("device_time"))
        or _event_time_utc(alert.get("received_at"))
        or _event_time_utc(alert.get("created_at"))
    )
    if not event_time:
        raise HTTPException(status_code=409, detail="La alerta no tiene una fecha válida para recuperar el clip")
    if event_is_active:
        clip_window = _event_clip_window(
            active_start,
            active_start + timedelta(seconds=ALERT_CLIP_EVENT_MAX_SECONDS),
            default_duration_seconds=ALERT_CLIP_EVENT_MAX_SECONDS,
        )
    else:
        clip_window = _event_clip_window(event_time, alert.get("ended_at"), default_duration_seconds=6)
    if not clip_window:
        raise HTTPException(status_code=409, detail="No se pudo calcular la ventana temporal del evento")
    clip_start = clip_window["clip_start"]
    clip_end = clip_window["clip_end"]
    channel = int(alert.get("evidence_channel") or _event_evidence_channel(
        event_category=alert.get("event_category"),
        alarm_type=alert.get("alarm_type"),
    ))
    if not 1 <= channel <= 255:
        raise HTTPException(status_code=409, detail="Canal de evidencia inválido")

    safe_part = lambda value: re.sub(r"[^A-Za-z0-9_.-]+", "-", str(value or "x")).strip("-") or "x"
    tenant_id = safe_part(terminal["tenant_id"])
    empresa_id = safe_part(terminal["empresa_id"])
    date_part = event_time.strftime("%Y-%m-%d")
    ftp_path = _streamax_ftp_path(
        terminal["tenant_id"], terminal["empresa_id"],
        safe_part(terminal_id), date_part, safe_part(alert_id),
    )
    commands = db["avs_ia_commands_pending"]
    now = datetime.now(timezone.utc)
    # A sent 0x9206 that never completed is not an active duplicate forever.
    # The terminal's 0x1206 failure notification may predate this handler
    # deployment; expire stale sends so an operator can retry the same alert.
    stale_cutoff = now - timedelta(minutes=5)
    await commands.update_many({
        "terminal_id": terminal_id,
        "internal_device_id": terminal_identity,
        "cmd": "download_video",
        "params.alert_id": str(alert_id),
        "status": "sent",
        "sent_at": {"$lt": stale_cutoff},
    }, {"$set": {
        "status": "error",
        "error": "stale_9206_without_completed_ftp_upload",
        "errored_at": now,
    }})
    existing = await commands.find_one({
        "terminal_id": terminal_id,
        "internal_device_id": terminal_identity,
        "cmd": "download_video",
        "params.alert_id": str(alert_id),
        "$or": [
            {"status": "pending"},
            {"status": "sent", "sent_at": {"$gte": stale_cutoff}},
        ],
        "ack_status": {"$ne": "rejected"},
    })
    if existing:
        return {
            "ok": True,
            "queued": True,
            "already_queued": True,
            "command_id": str(existing.get("_id")),
            "video_status": "download_queued",
        }

    command = {
        "terminal_id": terminal_id,
        "internal_device_id": terminal_identity,
        "cmd": "download_video",
        "params": {
            "alert_id": str(alert_id),
            "channel": channel,
            "file_path": ftp_path,
            "start_time": clip_start.isoformat(),
            "end_time": clip_end.isoformat(),
            "event_start": clip_window["event_start"].isoformat(),
            "event_end": clip_window["event_end"].isoformat(),
            "event_duration_seconds": clip_window["duration_seconds"],
            "pre_event_seconds": 2,
            "post_event_seconds": 2,
            # Mismos valores del fallback directo 0x9206 probado en el flujo automático.
            "resource_type": 2,
            "stream_type": 0,
            "storage_location": 0,
            "task_execution_condition": 4,
            "manual_retry": True,
        },
        "status": "pending",
        "created_at": now,
        "created_by": getattr(user, "user_id", None),
        "requested_by": "operator_manual_retry",
    }
    result = await commands.insert_one(command)
    await db.avs_ia_alertas.update_one({"_id": oid}, {"$set": {
        "video_status": "download_queued",
        "video_request_mode": "manual_retry",
        "video_requested_at": now,
        "video_requested_start": clip_start,
        "video_requested_end": clip_end,
        "video_pre_event_seconds": 2,
        "video_post_event_seconds": 2,
        "video_event_duration_seconds": clip_window["duration_seconds"],
        "video_captured_event_duration_seconds": clip_window["captured_event_duration_seconds"],
        "video_clip_duration_seconds": clip_window["clip_duration_seconds"],
        "video_event_start": clip_window["event_start"],
        "video_event_end": clip_window["event_end"],
        "video_channel": channel,
        "video_ftp_path": ftp_path,
    }, "$unset": {
        "video_transfer_bytes": "", "video_transfer_total_bytes": "",
        "video_transfer_updated_at": "", "video_transfer_filename": "",
    }, "$inc": {"video_retry_count": 1}})
    logger.info(
        "[avs-ia] manual video retry queued alert=%s terminal=%s channel=%s command=%s start=%s end=%s",
        alert_id, terminal_id, channel, result.inserted_id, clip_start, clip_end,
    )
    return {
        "ok": True,
        "queued": True,
        "command_id": str(result.inserted_id),
        "terminal_id": terminal_id,
        "channel": channel,
        "start_time": clip_start.isoformat(),
        "end_time": clip_end.isoformat(),
        "video_status": "download_queued",
    }


@avs_ia_router.get("/alerts")
async def avs_ia_alerts(
    request: Request,
    estado: Optional[str] = None,
    fecha_desde: Optional[str] = None,
    fecha_hasta: Optional[str] = None,
    placa: Optional[str] = None,
    conductor: Optional[str] = None,
    limit: int = 500,
    user: CurrentUser = Depends(get_current_user),
):
    """Alertas de IA / ADAS / DMS / FR generadas por las cámaras."""
    db = request.app.state.db
    q: Dict[str, Any] = {"ignored_pre_assignment": {"$ne": True}}
    scope_terminal_ids: list = []
    if estado:
        q["estado"] = estado
    if user.role == "super_admin":
        registered_ids = await db.avs_ia_terminals.distinct(
            "terminal_id",
            {"superseded_by": {"$exists": False}, "deleted_at": None,
             "$or": [{"empresa_id": {"$nin": [None, ""]}}, {"tenant_id": {"$nin": [None, ""]}}]},
        )
        scope_terminal_ids = list(registered_ids)
        q["terminal_id"] = {"$in": scope_terminal_ids}
        q["is_heartbeat_alarm"] = {"$ne": True}
    else:
        # El JWT autentica empresa_id. Algunas alertas antiguas o eventos
        # creados antes de asignar el alcance pueden no tener empresa_id /
        # tenant_id en el propio documento. En ese caso la pertenencia segura
        # se resuelve desde el DVR: solo incluimos terminales asignados a esta
        # empresa y no superseded/eliminados.
        company_id = str(user.empresa_id)
        assigned_terminals = await db.avs_ia_terminals.distinct(
            "terminal_id",
            {
                "$or": [
                    {"empresa_id": company_id},
                    {"tenant_id": company_id},
                ],
                "superseded_by": {"$exists": False},
                "deleted_at": None,
            },
        )
        scope_terminal_ids = list(assigned_terminals)
        # El DVR registrado y asignado es la única fuente válida de alertas.
        # Excluir explícitamente los paquetes mínimos de heartbeat sin detección.
        tenant_alert_scope = [
            {"terminal_id": {"$in": assigned_terminals}},
            {"is_heartbeat_alarm": {"$ne": True}},
        ]
        if user.role == "cliente":
            client_id = str(user.cliente_id or "").strip()
            if not client_id:
                q["_id"] = {"$exists": False}
            else:
                assigned_client_terminals = await db.avs_ia_terminals.distinct(
                    "terminal_id",
                    {
                        "tenant_id": company_id,
                        "cliente_id": client_id,
                        "superseded_by": {"$exists": False},
                        "deleted_at": None,
                    },
                )
                q["$and"] = [
                    {"$or": tenant_alert_scope},
                    {"$or": [
                        {"cliente_id": client_id},
                        {"terminal_id": {"$in": assigned_client_terminals}},
                    ]},
                ]
        else:
            q["$or"] = tenant_alert_scope

    # Migración de seguridad para DVR asignados antes de esta corrección:
    # el endpoint antiguo copió el tenant actual a TODAS las alertas, incluso
    # las recibidas antes del primer registro. Marcamos esas filas como
    # ignoradas una sola vez, conservándolas para auditoría.
    if user.role != "super_admin" and scope_terminal_ids:
        legacy_assignments = [
            d async for d in db.avs_ia_terminals.find(
                {
                    "terminal_id": {"$in": scope_terminal_ids},
                    "first_assigned_at": {"$exists": False},
                    "assignment_updated_at": {"$exists": True},
                },
                {"terminal_id": 1, "assignment_updated_at": 1, "_id": 0},
            )
        ]
        for assignment in legacy_assignments:
            assigned_at = assignment.get("assignment_updated_at")
            if not isinstance(assigned_at, datetime):
                continue
            if assigned_at.tzinfo is None:
                assigned_at = assigned_at.replace(tzinfo=timezone.utc)
            await db.avs_ia_alertas.update_many(
                {
                    "terminal_id": assignment["terminal_id"],
                    "received_at": {"$lt": assigned_at},
                    "ignored_pre_assignment": {"$ne": True},
                },
                {
                    "$set": {
                        "ignored_pre_assignment": True,
                        "ignored_reason": "event_received_before_first_company_assignment",
                        "ignored_at": datetime.now(timezone.utc),
                    },
                    "$unset": {"tenant_id": "", "empresa_id": "", "cliente_id": ""},
                },
            )
            await db.avs_ia_terminals.update_one(
                {"terminal_id": assignment["terminal_id"]},
                {"$set": {"first_assigned_at": assigned_at}},
            )

    # Rango de fechas inclusivo en la zona horaria operativa del DVR/empresa.
    if fecha_desde or fecha_hasta:
        try:
            offset_hours = int(os.environ.get("AVS_IA_DEVICE_TIMEZONE_OFFSET_HOURS", "-6"))
            local_tz = timezone(timedelta(hours=offset_hours))
            date_range: Dict[str, Any] = {}
            if fecha_desde:
                start_local = datetime.strptime(fecha_desde, "%Y-%m-%d").replace(tzinfo=local_tz)
                date_range["$gte"] = start_local.astimezone(timezone.utc)
            if fecha_hasta:
                end_local = (datetime.strptime(fecha_hasta, "%Y-%m-%d") + timedelta(days=1)).replace(tzinfo=local_tz)
                date_range["$lt"] = end_local.astimezone(timezone.utc)
            if fecha_desde and fecha_hasta and fecha_desde > fecha_hasta:
                raise ValueError("fecha_desde no puede ser posterior a fecha_hasta")
            q["received_at"] = date_range
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=f"Rango de fechas inválido: {exc}")

    # Placa y conductor se resuelven contra la ficha del DVR, manteniendo
    # el alcance de empresa ya calculado arriba. Nunca se filtra fuera del tenant.
    terminal_conditions: list = []
    if placa and placa.strip():
        pattern = {"$regex": re.escape(placa.strip()), "$options": "i"}
        terminal_conditions.append({"$or": [{"vehicle_plate": pattern}, {"placa": pattern}]})
    if conductor and conductor.strip():
        pattern = {"$regex": re.escape(conductor.strip()), "$options": "i"}
        terminal_conditions.append({"driver_name": pattern})
    if terminal_conditions:
        terminal_query: Dict[str, Any] = {
            "terminal_id": {"$in": scope_terminal_ids},
            "superseded_by": {"$exists": False},
            "deleted_at": None,
        }
        if len(terminal_conditions) == 1:
            terminal_query.update(terminal_conditions[0])
        else:
            terminal_query["$and"] = terminal_conditions
        matched_terminal_ids = await db.avs_ia_terminals.distinct("terminal_id", terminal_query)
        q["terminal_id"] = {"$in": matched_terminal_ids}

    total_count = await db.avs_ia_alertas.count_documents(q)
    # Iter 78 (follow-up) — Incluimos el id string para que el frontend
    # pueda cerrar la alerta correcta. Convertimos ObjectId → str.
    # IMPORTANTE: PyMongo lee datetimes de Mongo como NAIVE (sin tz).
    # Si los serializamos con isoformat() sin tz, JavaScript los
    # interpreta como hora LOCAL del navegador en vez de UTC, y la
    # hora del tenant queda desfasada. Marcamos UTC explícitamente.
    rows = []
    async for r in db.avs_ia_alertas.find(q).sort([("received_at", -1), ("_id", -1)]).limit(min(max(limit, 1), 500)):
        r["id"] = str(r.pop("_id"))
        for dt_field in ("received_at", "last_seen_at", "device_time", "created_at", "closed_at", "evidence_uploaded_at"):
            v = r.get(dt_field)
            if isinstance(v, datetime):
                if v.tzinfo is None:
                    v = v.replace(tzinfo=timezone.utc)
                r[dt_field] = v.isoformat()
        rows.append(r)
    logger.info(
        "[avs-ia] ALERTS_LIST company=%s role=%s estado=%s assigned_terminals=%s returned=%s alert_terminal_ids=%s",
        str(user.empresa_id), user.role, estado,
        len(assigned_terminals) if user.role != "super_admin" else "all",
        len(rows), sorted({str(x.get("terminal_id") or "") for x in rows})[:20],
    )
    logger.info(
        "[avs-ia] ALERTS_FILTERS fecha_desde=%s fecha_hasta=%s placa=%s conductor=%s total=%s",
        fecha_desde, fecha_hasta, placa, conductor, total_count,
    )
    return {"alertas": rows, "total_count": total_count}



@avs_ia_router.post("/alerts/{alert_id}/evidence")
async def avs_ia_upload_alert_evidence(
    alert_id: str,
    request: Request,
    file: UploadFile = File(...),
    user: CurrentUser = Depends(get_current_user),
):
    """Guarda foto o video privado y lo asocia a una alerta AVS_IA."""
    from bson import ObjectId

    try:
        oid = ObjectId(alert_id)
    except Exception:
        raise HTTPException(status_code=400, detail="alert_id inválido")

    db = request.app.state.db
    alert = await db.avs_ia_alertas.find_one({"_id": oid})
    if not alert:
        raise HTTPException(status_code=404, detail="Alerta no encontrada")

    # Aislamiento por empresa: la alerta debe pertenecer a la empresa del JWT.
    empresa_id = str(getattr(user, "empresa_id", "") or "")
    alert_tenant = str(alert.get("tenant_id") or "")
    alert_company = str(alert.get("empresa_id") or alert.get("empresa") or "")
    if user.role != "super_admin" and (
        not empresa_id or (empresa_id != alert_company and empresa_id != alert_tenant)
    ):
        raise HTTPException(status_code=404, detail="Alerta no encontrada")

    allowed_types = {
        "image/jpeg": ("jpg", "photo"),
        "image/png": ("png", "photo"),
        "image/webp": ("webp", "photo"),
        "video/mp4": ("mp4", "video"),
        "video/webm": ("webm", "video"),
        "video/quicktime": ("mov", "video"),
        "video/x-msvideo": ("avi", "video"),
    }
    content_type = (file.content_type or "").lower().split(";", 1)[0].strip()
    if content_type not in allowed_types:
        raise HTTPException(status_code=415, detail="Formato no permitido")
    ext, media_kind = allowed_types[content_type]
    max_bytes = 12 * 1024 * 1024 if media_kind == "photo" else 150 * 1024 * 1024
    body = await file.read(max_bytes + 1)
    if not body:
        raise HTTPException(status_code=400, detail="Archivo vacío")
    if len(body) > max_bytes:
        raise HTTPException(status_code=413, detail="Archivo supera el límite permitido")

    safe = lambda value: re.sub(r"[^A-Za-z0-9_.-]+", "-", str(value or "x")).strip("-") or "x"
    tenant_id = safe(alert.get("tenant_id") or getattr(user, "tenant_id", None) or empresa_id)
    company_id = safe(alert.get("empresa_id") or empresa_id)
    terminal_id = safe(alert.get("terminal_id"))
    alarm_id = safe(alert.get("alarm_id") or alert_id)
    received = alert.get("device_time") or alert.get("received_at") or datetime.now(timezone.utc)
    if isinstance(received, datetime):
        if received.tzinfo is None:
            received = received.replace(tzinfo=timezone.utc)
        date_part = received.strftime("%Y-%m-%d")
    else:
        try:
            received = datetime.fromisoformat(str(received).replace("Z", "+00:00"))
            if received.tzinfo is None:
                received = received.replace(tzinfo=timezone.utc)
            date_part = received.strftime("%Y-%m-%d")
        except Exception:
            date_part = datetime.now(timezone.utc).strftime("%Y-%m-%d")
    canonical_filename = ("foto." if media_kind == "photo" else "video_completo.") + ext
    key = (
        f"SentinelX/{tenant_id}/{company_id}/AVS_IA/{terminal_id}/"
        f"{date_part}/{safe(alert_id)}/{canonical_filename}"
    )

    try:
        stored = await avs_storage.put_bytes(
            key,
            body,
            content_type=content_type,
            metadata={
                "alert_id": alert_id,
                "tenant_id": tenant_id,
                "empresa_id": company_id,
                "terminal_id": terminal_id,
                "alarm_id": alarm_id,
                "media_kind": media_kind,
                "source": "avs-ia-alert-evidence",
            },
        )
        now = datetime.now(timezone.utc)
        media_entry = {
            "kind": media_kind,
            "key": stored["key"],
            "content_type": content_type,
            "size": stored["size"],
            "filename": canonical_filename,
            "uploaded_at": now,
            "source": "device_or_platform",
        }
        update = {
            "evidence_status": "uploaded",
            "evidence_updated_at": now,
        }
        if media_kind == "photo":
            update.update({
                "photo_key": stored["key"],
                "photo_content_type": content_type,
                "photo_size": stored["size"],
                "photo_uploaded_at": now,
            })
        else:
            update.update({
                "video_completo_key": stored["key"],
                "video_completo_content_type": content_type,
                "video_completo_size": stored["size"],
                "video_completo_uploaded_at": now,
                "evidence_key": stored["key"],
                "evidence_content_type": content_type,
                "evidence_size": stored["size"],
                "evidence_uploaded_at": now,
                "evidence_filename": media_entry["filename"],
            })
        await db.avs_ia_alertas.update_one(
            {"_id": oid},
            {"$set": update, "$push": {"evidence_files": media_entry}},
        )
    except Exception as exc:
        logger.exception("[avs-ia] upload de evidencia falló alert_id=%s", alert_id)
        raise HTTPException(status_code=502, detail=f"No se pudo guardar evidencia: {type(exc).__name__}")

    return {
        "ok": True,
        "media_kind": media_kind,
        "evidence_status": "uploaded",
        "key": stored["key"],
        "size": stored["size"],
        "content_type": content_type,
    }


@avs_ia_router.get("/alerts/{alert_id}/evidence-url")
async def avs_ia_alert_evidence_url(
    alert_id: str,
    request: Request,
    kind: str = "video",
    slot: str = "completo",
    user: CurrentUser = Depends(get_current_user),
):
    """Entrega una URL firmada temporal para foto o video privado."""
    from bson import ObjectId

    if kind not in ("photo", "video"):
        raise HTTPException(status_code=400, detail="kind debe ser photo o video")
    if slot not in ("antes", "despues", "completo"):
        raise HTTPException(status_code=400, detail="slot debe ser antes, despues o completo")
    try:
        oid = ObjectId(alert_id)
    except Exception:
        raise HTTPException(status_code=400, detail="alert_id inválido")

    db = request.app.state.db
    projection = {
        "evidence_key": 1, "evidence_content_type": 1,
        "photo_key": 1, "photo_content_type": 1,
        "video_antes_key": 1, "video_antes_content_type": 1,
        "video_despues_key": 1, "video_despues_content_type": 1,
        "video_completo_key": 1, "video_completo_content_type": 1,
        "tenant_id": 1, "empresa_id": 1,
    }
    alert = await db.avs_ia_alertas.find_one({"_id": oid}, projection)
    if not alert:
        raise HTTPException(status_code=404, detail="Alerta no encontrada")
    alert_tenant = str(alert.get("tenant_id") or "")
    alert_company = str(alert.get("empresa_id") or "")
    if user.role != "super_admin" and str(user.empresa_id) not in (alert_tenant, alert_company):
        raise HTTPException(status_code=404, detail="Alerta no encontrada")
    if kind == "photo":
        key = alert.get("photo_key")
        content_type = alert.get("photo_content_type")
    else:
        key = alert.get(f"video_{slot}_key")
        content_type = alert.get(f"video_{slot}_content_type")
        if slot == "completo":
            key = key or alert.get("evidence_key") or alert.get("video_antes_key") or alert.get("video_despues_key")
            content_type = content_type or alert.get("evidence_content_type") or alert.get("video_antes_content_type") or alert.get("video_despues_content_type")
    if not key:
        raise HTTPException(status_code=404, detail=f"{'La foto' if kind == 'photo' else 'El video'} todavía no está disponible")
    try:
        url = await avs_storage.presigned_get_url(key, expires=900)
    except Exception:
        logger.exception("[avs-ia] presign de evidencia falló alert_id=%s", alert_id)
        raise HTTPException(status_code=502, detail="No se pudo generar el enlace de reproducción")
    return {
        "ok": True,
        "url": url,
        "kind": kind,
        "content_type": content_type or ("image/jpeg" if kind == "photo" else "video/mp4"),
        "expires_in": 900,
    }


@avs_ia_router.patch("/alerts/{alert_id}/cerrar")
async def avs_ia_close_alert(
    alert_id: str,
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    """Iter 78 (follow-up) — Cierre correcto por `_id` (ObjectId).

    Antes: buscaba por `_id: alert_id` (string) → nunca encontraba
    nada; o por `terminal_id` → cerraba una alerta cualquiera sin
    filtrar `estado:'activa'`. Ahora: convertimos a ObjectId y
    filtramos solo las activas; devuelve 404 si no existe.
    """
    db = request.app.state.db
    try:
        from bson import ObjectId
        oid = ObjectId(alert_id)
    except Exception:
        raise HTTPException(status_code=400, detail="alert_id inválido")
    close_query = {"_id": oid, "estado": "activa"}
    if user.role != "super_admin":
        close_query["$or"] = [
            {"tenant_id": str(user.empresa_id)},
            {"tenant_id": {"$in": [None, ""]}, "empresa_id": str(user.empresa_id)},
        ]
    r = await db.avs_ia_alertas.update_one(
        close_query,
        {"$set": {
            "estado": "cerrada",
            "cerrada_at": datetime.now(timezone.utc),
            "cerrada_por": user.user_id,
        }},
    )
    if r.matched_count == 0:
        raise HTTPException(status_code=404, detail="Alerta no encontrada o ya cerrada")
    return {"ok": True}


class StreamStartReq(BaseModel):
    terminal_id: str  # 12 dígitos hex-BCD
    channel: int = 1
    data_type: int = 0  # 0=A+V (Streamax AD Plus), 1=V, 2=A, 3=talkback, 4=listen, 5=broadcast, 6=pass-thru
    # Default MAIN stream (stream_type=0). Antes se había cambiado a sub
    # (=1) con la hipótesis de ahorrar bitrate en LTE, pero eso degradó
    # la calidad visual que antes funcionaba bien en HD. Volvemos al
    # comportamiento original. El selector "Alta/Baja" del player es el
    # que explícitamente manda 0 ó 1 según la elección del operador.
    stream_type: int = 0  # 0=main (HD), 1=sub (perfil liviano del DVR)
    server_ip: Optional[str] = None
    tcp_port: Optional[int] = None
    udp_port: int = 0
    server_ip: Optional[str] = None
    tcp_port: Optional[int] = None
    udp_port: int = 0


@avs_ia_router.post("/stream/start")
async def avs_ia_stream_start(
    req: StreamStartReq,
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    """Envía 0x9101 (iniciar streaming real) a un terminal conectado.

    Dos modos de operación:
      1) MONOLÍTICO (default): el TCP server corre en este mismo proceso
         y la cámara está conectada acá → mandamos 0x9101 directo.
      2) DISTRIBUIDO (`AVS_IA_USE_PENDING_QUEUE=true` o `AVS_IA_TCP_ENABLED=false`):
         el TCP corre en otro servicio (p.ej. `avs_ia_standalone.py` en
         un segundo contenedor de Railway) → encolamos el comando en
         `avs_ia_commands_pending` y el standalone lo despacha.

    Auto-detección: si no hay flag explícita PERO existe un heartbeat
    fresco (<30s) del standalone en Mongo, forzamos modo distribuido.
    Esto evita el bug que resultaba en 404 "Terminal no conectado"
    cuando las env vars no estaban correctamente configuradas.
    """
    db = request.app.state.db
    terminal_identity = await _require_active_dvr_identity(db, req.terminal_id)
    # Detectar modo
    use_queue = os.environ.get("AVS_IA_USE_PENDING_QUEUE", "").strip().lower() in ("true", "1", "yes", "on")
    tcp_enabled = os.environ.get("AVS_IA_TCP_ENABLED", "true").strip().lower() not in ("false", "0", "no", "off")
    distributed_mode = use_queue or not tcp_enabled

    # Auto-detección por heartbeat. Si el TCP local no está arriba pero
    # hay un heartbeat fresco del standalone, estamos de facto en modo
    # distribuido aunque los env vars no lo digan.
    if not distributed_mode and _tcp_server is None:
        try:
            db_probe = request.app.state.db
            hb = await db_probe["avs_ia_server_health"].find_one(
                {"service": "avs_ia_tcp"},
                sort=[("last_seen_at", -1)],
            )
            if hb and hb.get("last_seen_at"):
                ls = hb["last_seen_at"]
                if ls.tzinfo is None:
                    ls = ls.replace(tzinfo=timezone.utc)
                if (datetime.now(timezone.utc) - ls).total_seconds() < 30:
                    distributed_mode = True
                    logger.info("[avs-ia] stream/start: auto-detectado distribuido por heartbeat fresco")
        except Exception:
            logger.exception("Auto-detect distribuido falló; sigo monolítico")

    if distributed_mode:
        # MODO DISTRIBUIDO → encolar en Mongo
        # CRÍTICO: traducimos el terminal_id al que el standalone realmente
        # tiene activo (puede ser "unknown-*" si corre código viejo).
        effective_id, reason = await _resolve_active_terminal_id(db, req.terminal_id)
        logger.info(
            f"[avs-ia] stream/start: requested={req.terminal_id} effective={effective_id} reason={reason}"
        )
        doc = {
            "terminal_id": effective_id,
            "internal_device_id": terminal_identity["internal_device_id"],
            "cmd": "start_stream",
            "params": {
                "server_ip": req.server_ip,
                "tcp_port": req.tcp_port,
                "udp_port": req.udp_port,
                "channel": req.channel,
                "data_type": req.data_type,
                "stream_type": req.stream_type,
            },
            "status": "pending",
            "created_at": datetime.now(timezone.utc),
            "created_by": getattr(user, "user_id", None),
            "requested_terminal_id": req.terminal_id,
            "id_resolution": reason,
        }
        res = await db["avs_ia_commands_pending"].insert_one(doc)
        # Correlación temporal para auto-asociación de SIM JT1078.
        # Guardamos cuándo pedimos el stream para este terminal. El
        # resolver LKM usa este timestamp: si aparece un stream nuevo
        # en LKM con ``time >= requested_at - 5s``, se auto-asocia a
        # este terminal con confianza media (hasta que un operador lo
        # confirme manualmente).
        try:
            await db.avs_ia_terminals.update_one(
                {"terminal_id": req.terminal_id},
                {"$set": {
                    "stream_start_requested_at": datetime.now(timezone.utc),
                    "stream_start_channel": req.channel,
                }},
            )
        except Exception:
            logger.exception("No pude marcar stream_start_requested_at")
        # Buscar el header_bcd del terminal para construir la URL del nuevo media server
        phone_bcd = None
        try:
            term_doc = await db.avs_ia_terminals.find_one({"terminal_id": req.terminal_id})
            if term_doc:
                phone_bcd = term_doc.get("header_terminal_bcd")
        except Exception:
            pass
        return {
            "ok": True,
            "queued": True,
            "command_id": str(res.inserted_id),
            "effective_terminal_id": effective_id,
            "id_resolution": reason,
            "note": "Comando encolado — será despachado por el servicio AVS IA standalone.",
            **_build_hls_urls(req.terminal_id, req.channel, phone_bcd=phone_bcd),
        }

    # MODO MONOLÍTICO → despacho directo
    try:
        result = await send_stream_start_cmd(
            terminal_id=req.terminal_id,
            server_ip=req.server_ip,
            tcp_port=req.tcp_port,
            udp_port=req.udp_port,
            channel=req.channel,
            data_type=req.data_type,
            stream_type=req.stream_type,
        )
    except TerminalNotConnectedError:
        # Fallback: en vez de 404 inútil, encolar el comando. El
        # dispatcher lo entregará cuando la cámara abra su próximo TCP
        # (típicamente <5s en cámaras que mandan alertas en ráfaga).
        db_fb = request.app.state.db
        doc = {
            "terminal_id": req.terminal_id,
            "internal_device_id": terminal_identity["internal_device_id"],
            "cmd": "start_stream",
            "params": {
                "server_ip": req.server_ip,
                "tcp_port": req.tcp_port,
                "udp_port": req.udp_port,
                "channel": req.channel,
                "data_type": req.data_type,
                "stream_type": req.stream_type,
            },
            "status": "pending",
            "created_at": datetime.now(timezone.utc),
            "created_by": getattr(user, "user_id", None),
            "queued_fallback": True,
        }
        res_fb = await db_fb["avs_ia_commands_pending"].insert_one(doc)
        phone_bcd_fb = None
        try:
            term_doc_fb = await db_fb.avs_ia_terminals.find_one({"terminal_id": req.terminal_id})
            if term_doc_fb:
                phone_bcd_fb = term_doc_fb.get("header_terminal_bcd")
        except Exception:
            pass
        return {
            "ok": True,
            "queued": True,
            "command_id": str(res_fb.inserted_id),
            "note": "Terminal no tenía socket activo — comando encolado para delivery en la próxima conexión.",
            **_build_hls_urls(req.terminal_id, req.channel, phone_bcd=phone_bcd_fb),
        }
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except Exception:
        logger.exception("[avs-ia] Error enviando 0x9101")
        raise HTTPException(status_code=500, detail="Error enviando al terminal")

    # Resolver phone_bcd para construir correctamente la URL del nuevo mediaserver
    phone_bcd_m = None
    try:
        db_m = request.app.state.db
        term_doc_m = await db_m.avs_ia_terminals.find_one({"terminal_id": req.terminal_id})
        if term_doc_m:
            phone_bcd_m = term_doc_m.get("header_terminal_bcd")
    except Exception:
        pass
    return {**result, **_build_hls_urls(req.terminal_id, req.channel, phone_bcd=phone_bcd_m)}


# ═══════════════════════════════════════════════════════════════════════════
# Talkback (audio bidireccional server → cámara) — JT/T 1078
# ═══════════════════════════════════════════════════════════════════════════
class TalkbackReq(BaseModel):
    terminal_id: str
    channel: int = 1
    server_ip: Optional[str] = None
    tcp_port: Optional[int] = None


async def _wait_for_previous_talkback_stop(db, terminal_id: str, channel: int, timeout_seconds: float = 12.0) -> None:
    """No abrir otra sesión de intercom hasta confirmar el cierre JT1078 anterior."""
    coll = db["avs_ia_commands_pending"]
    terminal = await db.avs_ia_terminals.find_one(
        {"terminal_id": terminal_id}, {"_id": 0, "internal_device_id": 1}
    ) or {}
    current_uuid = str(terminal.get("internal_device_id") or "").strip()
    if not current_uuid:
        raise HTTPException(status_code=409, detail="El DVR no tiene UUID activo; no se puede validar el cierre anterior.")
    cutoff = datetime.now(timezone.utc) - timedelta(seconds=120)
    previous = await coll.find_one(
        {
            "terminal_id": terminal_id,
            "internal_device_id": current_uuid,
            "cmd": "stop_stream",
            "is_talkback": True,
            "params.channel": int(channel),
            "created_at": {"$gte": cutoff},
        },
        sort=[("created_at", -1)],
    )
    if not previous:
        return

    deadline = asyncio.get_running_loop().time() + timeout_seconds
    while True:
        current = await coll.find_one({"_id": previous["_id"]})
        if not current:
            return
        status = str(current.get("status", "pending"))
        ack_status = str(current.get("ack_status", ""))
        if status == "error":
            raise HTTPException(status_code=409, detail="No se puede abrir intercom: falló el cierre JT1078 anterior.")
        if ack_status == "rejected":
            raise HTTPException(status_code=409, detail="El DVR rechazó el cierre de la sesión anterior.")
        if status == "sent" and ack_status == "acknowledged":
            logger.info(
                "[talkback] cierre anterior confirmado terminal=%s channel=%s command_id=%s",
                terminal_id, channel, previous["_id"],
            )
            return
        if asyncio.get_running_loop().time() >= deadline:
            raise HTTPException(
                status_code=409,
                detail="La sesión anterior sigue pendiente: el DVR no confirmó 0x9102. No se enviará otro 0x9101 encima.",
            )
        await asyncio.sleep(0.25)


@avs_ia_router.post("/talkback/start")
async def avs_ia_talkback_start(
    req: TalkbackReq,
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    """Abre una sesión JT1078 de intercom y enlaza el talkback al stream NUEVO.

    No reutiliza un source anterior: el source debe haber aparecido después
    de emitir el 0x9101 data_type=2 para esta sesión.
    """
    db = request.app.state.db
    terminal_identity = await _require_active_dvr_identity(db, req.terminal_id)
    use_queue = os.environ.get("AVS_IA_USE_PENDING_QUEUE", "").strip().lower() in ("true", "1", "yes", "on")
    tcp_enabled = os.environ.get("AVS_IA_TCP_ENABLED", "true").strip().lower() not in ("false", "0", "no", "off")
    distributed_mode = use_queue or not tcp_enabled

    if not distributed_mode and _tcp_server is None:
        try:
            db_probe = request.app.state.db
            hb = await db_probe["avs_ia_server_health"].find_one(
                {"service": "avs_ia_tcp"}, sort=[("last_seen_at", -1)],
            )
            if hb and hb.get("last_seen_at"):
                ls = hb["last_seen_at"]
                if ls.tzinfo is None:
                    ls = ls.replace(tzinfo=timezone.utc)
                if (datetime.now(timezone.utc) - ls).total_seconds() < 30:
                    distributed_mode = True
        except Exception:
            pass

    # Tomar inventario ANTES del comando. El source que ya existía no puede
    # utilizarse como destino del downlink de esta nueva sesión.
    baseline_state = await _snapshot_lkm_jt1078_source_ids(req.channel)
    if baseline_state is None:
        raise HTTPException(
            status_code=503,
            detail="No se pudo consultar LKM antes de abrir intercom; se cancela para evitar transmitir por una sesión antigua.",
        )
    baseline_ids = set(baseline_state)

    if distributed_mode:
        effective_id, reason = await _resolve_active_terminal_id(db, req.terminal_id)
        logger.info(
            f"[avs-ia] talkback/start: requested={req.terminal_id} effective={effective_id} reason={reason} "
            f"lkm_baseline={sorted(baseline_ids)}"
        )
        await _wait_for_previous_talkback_stop(db, effective_id, req.channel)
        # CH2 conserva la reutilización de su source de audio validado.
        # CH1 permite reutilizar el mismo source muxed solo si LKM demuestra
        # paquetes posteriores al inventario inicial y actividad actual.
        active_source = await _build_talkback_ingest_url(
            req.terminal_id, req.channel, exclude_stream_ids=baseline_ids,
            baseline_last_packet_times=baseline_state,
            allow_recent_existing=(int(req.channel) != 1), wait_seconds=0.0
        )
        active_tracks = {str(track).upper() for track in (active_source.get("talkback_source_tracks") or [])}
        active_audio_only = (
            bool(active_tracks.intersection({"PCMA", "PCMU", "G711A", "G711U", "AAC", "OPUS", "MP3"}))
            and not bool(active_tracks.intersection({"H264", "H265", "AVC", "HEVC"}))
        )
        # Ambos canales pueden transportar PCMA multiplexado con H264.
        # Solo reutilizamos esa sesión si es nueva o LKM acredita paquetes
        # posteriores al inventario; nunca aceptamos un muxed antiguo/inactivo.
        active_muxed_with_audio = (
            bool(active_tracks.intersection({"H264", "H265", "AVC", "HEVC"}))
            and bool(active_tracks.intersection({"PCMA", "PCMU", "G711A", "G711U", "AAC", "OPUS", "MP3"}))
            and bool(
                active_source.get("talkback_source_is_new")
                or active_source.get("talkback_source_packets_advanced")
            )
        )
        if active_source.get("talkback_supported") and (
            active_audio_only or active_muxed_with_audio
        ):
            logger.info(
                "[talkback] reutilizando source JT1078 activo terminal=%s channel=%s source=%s tracks=%s",
                effective_id, req.channel, active_source.get("talkback_stream_id"),
                active_source.get("talkback_source_tracks"),
            )
            return {"ok": True, "reused_active_source": True, **active_source}
        doc = {
            "terminal_id": effective_id,
            "internal_device_id": terminal_identity["internal_device_id"],
            "cmd": "start_stream",
            "params": {
                "server_ip": req.server_ip,
                "tcp_port": req.tcp_port,
                "udp_port": 0,
                "channel": req.channel,
                "data_type": 2,
                "stream_type": 0,
            },
            "status": "pending",
            "created_at": datetime.now(timezone.utc),
            "created_by": getattr(user, "user_id", None),
            "is_talkback": True,
            "requested_terminal_id": req.terminal_id,
            "id_resolution": reason,
            "lkm_source_baseline": sorted(baseline_ids),
        }
        res = await db["avs_ia_commands_pending"].insert_one(doc)
        ws = await _build_talkback_ingest_url(
            req.terminal_id, req.channel, exclude_stream_ids=baseline_ids,
                baseline_last_packet_times=baseline_state, wait_seconds=25.0
        )
        if not ws.get("talkback_supported"):
            logger.error(
                f"[avs-ia] talkback source no apareció tras comando encolado "
                f"command_id={res.inserted_id} baseline={sorted(baseline_ids)} detail={ws.get('talkback_not_supported_reason')}"
            )
        return {
            "ok": True,
            "queued": True,
            "command_id": str(res.inserted_id),
            "effective_terminal_id": effective_id,
            "id_resolution": reason,
            **ws,
        }

    # En modo directo también exigimos el ACK real del 0x9102 anterior.
    # La protección distribuida por sí sola no cubre este camino.
    await _wait_for_previous_talkback_stop(
        request.app.state.db, req.terminal_id, req.channel
    )
    active_source = await _build_talkback_ingest_url(
        req.terminal_id, req.channel, exclude_stream_ids=baseline_ids,
        baseline_last_packet_times=baseline_state,
            allow_recent_existing=(int(req.channel) != 1), wait_seconds=0.0
    )
    active_tracks = {str(track).upper() for track in (active_source.get("talkback_source_tracks") or [])}
    active_audio_only = (
        bool(active_tracks.intersection({"PCMA", "PCMU", "G711A", "G711U", "AAC", "OPUS", "MP3"}))
        and not bool(active_tracks.intersection({"H264", "H265", "AVC", "HEVC"}))
    )
    # Ambos canales pueden transportar PCMA multiplexado con H264.
    # Solo reutilizamos esa sesión si es nueva o LKM acredita paquetes
    # posteriores al inventario; nunca aceptamos un muxed antiguo/inactivo.
    active_muxed_with_audio = (
        bool(active_tracks.intersection({"H264", "H265", "AVC", "HEVC"}))
        and bool(active_tracks.intersection({"PCMA", "PCMU", "G711A", "G711U", "AAC", "OPUS", "MP3"}))
        and bool(
            active_source.get("talkback_source_is_new")
            or active_source.get("talkback_source_packets_advanced")
        )
    )
    if active_source.get("talkback_supported") and (
        active_audio_only or active_muxed_with_audio
    ):
        logger.info(
            "[talkback] reutilizando source JT1078 activo terminal=%s channel=%s source=%s tracks=%s",
            req.terminal_id, req.channel, active_source.get("talkback_stream_id"),
            active_source.get("talkback_source_tracks"),
        )
        return {"ok": True, "reused_active_source": True, **active_source}

    try:
        result = await send_stream_start_cmd(
            terminal_id=req.terminal_id,
            server_ip=req.server_ip,
            tcp_port=req.tcp_port,
            udp_port=0,
            channel=req.channel,
            data_type=2,
            stream_type=0,
        )
    except TerminalNotConnectedError:
        db_fb = request.app.state.db
        doc = {
            "terminal_id": req.terminal_id,
            "internal_device_id": terminal_identity["internal_device_id"],
            "cmd": "start_stream",
            "params": {
                "server_ip": req.server_ip,
                "tcp_port": req.tcp_port,
                "udp_port": 0,
                "channel": req.channel,
                "data_type": 2,
                "stream_type": 0,
            },
            "status": "pending",
            "created_at": datetime.now(timezone.utc),
            "created_by": getattr(user, "user_id", None),
            "is_talkback": True,
            "queued_fallback": True,
            "lkm_source_baseline": sorted(baseline_ids),
        }
        res_fb = await db_fb["avs_ia_commands_pending"].insert_one(doc)
        ws = await _build_talkback_ingest_url(
            req.terminal_id, req.channel, exclude_stream_ids=baseline_ids,
            baseline_last_packet_times=baseline_state, wait_seconds=25.0
        )
        return {
            "ok": True,
            "queued": True,
            "command_id": str(res_fb.inserted_id),
            "note": "Terminal sin socket activo; comando encolado.",
            **ws,
        }
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))

    ws = await _build_talkback_ingest_url(
        req.terminal_id, req.channel, exclude_stream_ids=baseline_ids,
        baseline_last_packet_times=baseline_state, wait_seconds=25.0
    )
    return {**result, **ws}


@avs_ia_router.post("/talkback/stop")
async def avs_ia_talkback_stop(
    req: TalkbackReq,
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    """Detiene el intercom del operador sin cerrar el transporte JT1078 del DVR.

    El navegador cierra su WebSocket LKM, libera el micrófono y detiene la
    reproducción de retorno. No enviamos 0x9102: el cierre de audio en este
    Streamax puede dejar la fuente JT1078 abierta pero sin tracks y afectar
    la continuidad del video. La siguiente activación solo reutiliza un source
    que demuestre actividad de paquetes reciente.
    """
    logger.info(
        "[talkback] intercom del operador detenido; transporte JT1078 conservado "
        "para proteger video terminal=%s channel=%s",
        req.terminal_id, req.channel,
    )
    return {
        "ok": True,
        "stopped": True,
        "dvr_stream_kept": True,
        "note": "Audio del operador detenido; transporte JT1078 conservado para proteger video y permitir reactivación.",
    }


async def _snapshot_lkm_jt1078_source_ids(channel: int) -> Optional[Dict[str, Dict[str, Optional[str]]]]:
    """Captura IDs y última actividad de los sources JT1078 antes del intercom."""
    import httpx as _httpx

    base = (os.environ.get("LKM_INTERNAL_URL") or os.environ.get("LKM_PUBLIC_URL") or "").strip().rstrip("/")
    if not base:
        return None
    if not base.startswith(("http://", "https://")):
        base = "https://" + base
    try:
        async with _httpx.AsyncClient(timeout=5.0, follow_redirects=True) as client:
            response = await client.get(f"{base}/api/v1/source/list")
            response.raise_for_status()
            payload = response.json()
        if isinstance(payload, dict):
            data = payload.get("data")
            if data is None:
                data = []
        else:
            data = payload
        if not isinstance(data, list):
            logger.warning(
                "[talkback] source/list formato inesperado type=%s payload_keys=%s",
                type(data).__name__, list(payload.keys()) if isinstance(payload, dict) else "root-array"
            )
            return None
        channel_text = str(channel)
        return {
            item["id"]: {
                "last_packet_time": item.get("last_packet_time"),
                "session_id": str(item.get("session_id") or "") or None,
                "time": item.get("time"),
            }
            for item in data
            if isinstance(item, dict)
            and str(item.get("protocol", "")).lower() in ("jt1078", "1078")
            and isinstance(item.get("id"), str)
            and item["id"].split("/")[-1] == channel_text
        }
    except Exception as exc:
        logger.warning(f"[talkback] no se pudo capturar inventario previo de LKM: {exc}")
        return None


async def _build_talkback_ingest_url(
    terminal_id: str,
    channel: int,
    *,
    exclude_stream_ids: Optional[set[str]] = None,
    baseline_last_packet_times: Optional[Dict[str, Dict[str, Optional[str]]]] = None,
    allow_recent_existing: bool = False,
    wait_seconds: float = 0.0,
) -> Dict[str, Any]:
    """Resuelve un source JT1078 nuevo o uno previo cuya actividad sea verificablemente reciente.

    Un ID de source puede permanecer igual cuando el DVR mantiene el socket TCP
    abierto entre ciclos de audio. En ese caso solo se acepta si LKM confirma
    paquetes posteriores al inventario inicial, o actividad reciente explícita.
    Una fuente antigua/inactiva nunca se reutiliza.
    """
    import httpx as _httpx
    import time as _time

    lkm_public = (os.environ.get("LKM_PUBLIC_URL") or "").strip().rstrip("/")
    lkm_internal = (os.environ.get("LKM_INTERNAL_URL") or lkm_public).strip().rstrip("/")
    if lkm_public:
        query_base = lkm_internal
        if not query_base.startswith(("http://", "https://")):
            query_base = "https://" + query_base
        public_norm = lkm_public
        if not public_norm.startswith(("http://", "https://")):
            public_norm = "https://" + public_norm

        if exclude_stream_ids is None:
            return {
                "talkback_ingest_url": None,
                "talkback_ws_url": None,
                "talkback_stream_id": None,
                "talkback_supported": False,
                "talkback_not_supported_reason": "Falta inventario previo; se rechaza reutilizar un source potencialmente antiguo.",
            }

        channel_text = str(channel)
        deadline = _time.monotonic() + max(0.0, min(wait_seconds, 30.0))
        api_error: Optional[str] = None
        chosen: Optional[dict] = None
        candidates: list = []
        while True:
            try:
                async with _httpx.AsyncClient(timeout=5.0, follow_redirects=True) as client:
                    response = await client.get(f"{query_base}/api/v1/source/list")
                    response.raise_for_status()
                    payload = response.json()
                # En LKM, OnSourceList devuelve data=null cuando el slice
                # Go está vacío. Es un inventario vacío válido mientras el DVR
                # aún establece la conexión JT1078; seguir sondeando sin usar
                # ningún source anterior.
                if isinstance(payload, dict):
                    data = payload.get("data")
                    if data is None:
                        data = []
                else:
                    data = payload
                if not isinstance(data, list):
                    raise ValueError(
                        f"source/list formato inesperado: data={type(data).__name__}, "
                        f"root={type(payload).__name__}"
                    )
                audio_codecs = {"PCMA", "PCMU", "G711A", "G711U", "AAC", "OPUS", "MP3"}
                now_utc = datetime.now(timezone.utc)

                def _as_utc(value):
                    if not value:
                        return None
                    try:
                        parsed = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
                        return parsed.replace(tzinfo=timezone.utc) if parsed.tzinfo is None else parsed.astimezone(timezone.utc)
                    except Exception:
                        return None

                candidates = []
                for item in data:
                    if not (
                        isinstance(item, dict)
                        and str(item.get("protocol", "")).lower() in ("jt1078", "1078")
                        and isinstance(item.get("id"), str)
                        and item["id"].split("/")[-1] == channel_text
                    ):
                        continue
                    tracks = {str(track).upper() for track in (item.get("tracks") or [])}
                    if not tracks.intersection(audio_codecs):
                        continue
                    source_id = item["id"]
                    is_new_id = source_id not in exclude_stream_ids
                    packet_time = _as_utc(item.get("last_packet_time"))
                    baseline_record = (baseline_last_packet_times or {}).get(source_id) or {}
                    # Compatibilidad defensiva con snapshots antiguos que guardaban solo last_packet_time.
                    if isinstance(baseline_record, dict):
                        baseline_time_value = baseline_record.get("last_packet_time")
                        baseline_session_id = str(baseline_record.get("session_id") or "")
                    else:
                        baseline_time_value = baseline_record
                        baseline_session_id = ""
                    baseline_time = _as_utc(baseline_time_value)
                    packet_advanced = bool(packet_time and baseline_time and packet_time > baseline_time)
                    packet_recent = _lkm_packet_is_recent(item.get("last_packet_time"), now_utc)
                    current_session_id = str(item.get("session_id") or "")
                    # El SIM/canal puede conservar el mismo source ID entre reconexiones.
                    # Aceptamos ese ID después del 0x9101 SOLO si LKM acredita un SessionID distinto,
                    # generado por una conexión JT1078 nueva. Actividad reciente por sí sola no basta.
                    session_changed = bool(
                        baseline_session_id and current_session_id
                        and current_session_id != baseline_session_id
                    )
                    # Streamax puede mantener el mismo source ID y SessionID
                    # durante el cambio entre video e intercom. Si LKM confirma
                    # paquetes posteriores al inventario y la fuente sigue reciente,
                    # la sesión JT1078 existente está viva y sirve como transporte.
                    # No aceptamos solo packet_recent sin avance posterior al snapshot.
                    # Un ID nuevo no basta por sí solo: LKM puede conservar
                    # registros recién visibles sin paquetes útiles. Exigir siempre
                    # timestamp reciente y, además, evidencia de source/sesión nueva
                    # o avance posterior al inventario. Esto evita enlazar el retorno
                    # DVR→PC a una fuente registrada pero inactiva.
                    if (
                        packet_recent
                        and (
                            is_new_id
                            or session_changed
                            or allow_recent_existing
                            or packet_advanced
                        )
                    ):
                        item["_talkback_session_changed"] = session_changed
                        item["_talkback_packet_advanced"] = packet_advanced
                        candidates.append(item)
                if candidates:
                    # En el Streamax, la sesión intercom suele publicar un
                    # source audio-only independiente. Preferirlo; si LKM
                    # publica muxed, se acepta el nuevo muxed, nunca uno viejo.
                    video_codecs = {"H264", "H265", "AVC", "HEVC"}
                    candidates.sort(
                        key=lambda item: (
                            not any(str(track).upper() in video_codecs for track in (item.get("tracks") or [])),
                            str(item.get("time") or ""),
                        ),
                        reverse=True,
                    )
                    chosen = candidates[0]
                    break
            except Exception as exc:
                api_error = str(exc)
                logger.warning(f"[talkback] error consultando LKM source/list: {exc}")
            if _time.monotonic() >= deadline:
                break
            await asyncio.sleep(0.75)

        if not chosen:
            return {
                "talkback_ingest_url": None,
                "talkback_ws_url": None,
                "talkback_stream_id": None,
                "talkback_protocol": "lkm-ws",
                "talkback_supported": False,
                "talkback_not_supported_reason": (
                    f"No apareció un source JT1078 NUEVO para canal {channel} después del 0x9101. "
                    f"Se conservaron excluidos los sources previos: {sorted(exclude_stream_ids)}. "
                    f"api_error={api_error or 'sin error HTTP'}; nuevos_candidatos=0. "
                    "No se enviará audio por una conexión antigua."
                ),
            }

        if public_norm.startswith("https://"):
            ws_base = "wss://" + public_norm[len("https://"):]
        else:
            ws_base = "ws://" + public_norm[len("http://"):]
        from urllib.parse import quote as _urlquote
        src_encoded = _urlquote(chosen["id"], safe="")
        ws_url = f"{ws_base}/ws/v1/jt1078/talk?source={src_encoded}&format=pcm&codec=pcma"
        source_is_new = chosen["id"] not in exclude_stream_ids
        source_session_changed = bool(chosen.get("_talkback_session_changed"))
        source_packets_advanced = bool(chosen.get("_talkback_packet_advanced"))
        source_is_new_session = source_is_new or source_session_changed
        logger.info(
            f"[talkback] source seleccionado terminal={terminal_id} channel={channel} "
            f"source={chosen['id']} is_new_id={source_is_new} "
            f"session_changed={source_session_changed} "
            f"tracks={chosen.get('tracks')} baseline={sorted(exclude_stream_ids)} "
            f"candidates={len(candidates)} last_packet_time={chosen.get('last_packet_time')} "
            f"session_id={chosen.get('session_id')}"
        )
        return {
            "talkback_ingest_url": ws_url,
            "talkback_ws_url": ws_url,
            "talkback_stream_id": chosen["id"],
            "talkback_protocol": "lkm-ws",
            "talkback_codec": "pcma",
            "talkback_sample_rate": 8000,
            "talkback_source_tracks": chosen.get("tracks"),
            "talkback_source_is_new": source_is_new_session,
            "talkback_source_packets_advanced": source_packets_advanced,
            "talkback_source_is_active": not source_is_new_session and source_packets_advanced,
            "talkback_supported": True,
        }

    return {
        "talkback_ingest_url": None,
        "talkback_stream_id": None,
        "talkback_supported": False,
        "talkback_not_supported_reason": "LKM_PUBLIC_URL no está configurado; esta corrección requiere LKM.",
    }




def _build_hls_urls(terminal_id: str, channel: int, phone_bcd: Optional[str] = None) -> Dict[str, Any]:
    """Construye las URLs públicas del stream HLS/FLV/RTMP.

    Soporta tres convenciones de media server (en orden de preferencia):
      1. Monibuca + m7s-jt1078 plugin: `/live/jt1078-{phone_bcd}-{channel}.m3u8`
         (es el que usamos en producción ahora)
      2. JTT1078MediaServer (leowade) legacy: `/{phone_bcd}/{channel}/hls.m3u8`
      3. ZLMediaKit con plugin JT1078: `/{app}/{terminal}_ch{N}/hls.m3u8`

    Como no sabemos qué servidor hay enfrente con certeza, devolvemos las
    URLs para TODAS y el stream-resolve/player prueba cuál responde.
    phone_bcd debería ser el header_terminal_bcd del DVR (lo que el DVR
    usa realmente en los paquetes JT1078 como sim_number).
    """
    # ── Preview para el panel. LKM (Etapa 2) tiene prioridad total:
    # el formato real es /{sim}/{channel}.m3u8, pero como todavía NO
    # conocemos el SIM que el DVR va a anunciar en JT1078 (solo lo
    # sabremos cuando el DVR publique), devolvemos NULL y el panel debe
    # mostrar "Encolando / esperando publish…" y pollear al resolver
    # para la URL real. Devolver una URL /live/{terminal_id}_1/hls.m3u8
    # inventada es engañoso porque esa ruta NO existe en LKM.
    lkm_public = (os.environ.get("LKM_PUBLIC_URL") or "").strip().rstrip("/")
    if lkm_public:
        return {
            "stream_id": f"{terminal_id}_{channel}",
            "hls_url": None,
            "flv_url": None,
            "rtsp_url": None,
            "rtmp_url": None,
            "hls_url_alt": None,
            "flv_url_alt": None,
            "hls_url_alt2": None,
            "preview_is_guess": True,
            "preview_note": (
                "URL definitiva la devuelve /stream/resolve cuando el DVR "
                "publique en LKM (típicamente 10-30 s después del 0x9101)."
            ),
        }
    base = (os.environ.get("ZLM_PUBLIC_URL") or "").rstrip("/")
    if not base:
        return {
            "hls_url": None, "flv_url": None, "rtsp_url": None, "rtmp_url": None,
            "stream_id": None, "hls_url_alt": None, "flv_url_alt": None,
            "hls_url_alt2": None,
        }
    stream_id = f"{terminal_id}_{channel}"
    app = os.environ.get("ZLM_APP", "live")
    http_base = base if base.startswith(("http://", "https://")) else f"https://{base}"
    rtsp_host = base.replace("http://", "").replace("https://", "")

    # Convención 3 (ZLM-style, fallback remoto)
    zlm_hls = f"{http_base}/{app}/{stream_id}/hls.m3u8"
    zlm_flv = f"{http_base}/{app}/{stream_id}.live.flv"

    # Convención 2 (JTT1078MediaServer legacy)
    leo_hls = None
    leo_flv = None
    if phone_bcd:
        leo_hls = f"{http_base}/{phone_bcd}/{channel}/hls.m3u8"
        leo_flv = f"{http_base}/{phone_bcd}/{channel}/flv.live"

    # Convención 1 (Monibuca m7s-jt1078 — EL QUE ESTAMOS USANDO AHORA)
    # stream_path = "live/jt1078-{phone_bcd}-{channel}"
    m7s_hls = None
    m7s_flv = None
    if phone_bcd:
        m7s_hls = f"{http_base}/{app}/jt1078-{phone_bcd}-{channel}.m3u8"
        m7s_flv = f"{http_base}/{app}/jt1078-{phone_bcd}-{channel}.flv"

    # Primary = Monibuca (porque es lo que tenemos desplegado)
    primary_hls = m7s_hls or leo_hls or zlm_hls
    primary_flv = m7s_flv or leo_flv or zlm_flv

    return {
        "stream_id": stream_id,
        "hls_url": primary_hls,
        "flv_url": primary_flv,
        "rtsp_url": f"rtsp://{rtsp_host}/{app}/{stream_id}",
        "rtmp_url": f"rtmp://{rtsp_host}/{app}/{stream_id}",
        "hls_url_alt": leo_hls if m7s_hls else zlm_hls,
        "flv_url_alt": leo_flv if m7s_flv else zlm_flv,
        "hls_url_alt2": zlm_hls if (m7s_hls and leo_hls) else None,
        "phone_bcd_used": phone_bcd,
    }


# ─────────────────────────────────────────────────────────────────────────
# Helper reusable (lo usan el endpoint HTTP arriba y el dispatcher del
# servicio standalone en `avs_ia_standalone.py`). Mantiene el 0x9101
# en un único lugar.
# ─────────────────────────────────────────────────────────────────────────
class TerminalNotConnectedError(Exception):
    pass


async def send_stream_start_cmd(
    *,
    terminal_id: str,
    server_ip: Optional[str] = None,
    tcp_port: Optional[int] = None,
    udp_port: int = 0,
    channel: int = 1,
    data_type: int = 0,
    stream_type: int = 0,
) -> dict:
    """Envía 0x9101 al terminal conectado localmente. Levanta
    TerminalNotConnectedError si la cámara no está conectada a ESTE
    proceso (recordar que active_connections es memoria por proceso).

    IMPORTANTE: usa el `term_bcd` ORIGINAL del header del DVR, guardado
    en writer._avs_ia_header_bcd durante el 0x0100 Register. Esto permite
    usar como `terminal_id` canónico un ICCID de 20 dígitos (que no cabe
    en 6 bytes BCD) sin romper la comunicación con el DVR.
    """
    writer = active_connections.get(terminal_id)
    if not writer:
        raise TerminalNotConnectedError(terminal_id)

    ip = server_ip or os.environ.get("ZLM_TCP_HOST")
    port = tcp_port or int(os.environ.get("ZLM_TCP_PORT", "1078"))  # JT1078 default
    if not ip:
        raise ValueError("server_ip (o ZLM_TCP_HOST env) requerido")

    # CRÍTICO: muchos firmwares de DVRs chinos (Streamax, Howen, Hikvision
    # low-end) tienen el resolvedor DNS roto o deshabilitado. Si les
    # mandamos un hostname (ej. "iriguchi.proxy.rlwy.net") NO hacen DNS
    # y descartan el 0x9101 sin enviar 0x0001. Resolvemos a IPv4 ACÁ.
    ip_original = ip
    try:
        import socket as _sock
        # Si ya es una IPv4 válida, gethostbyname la devuelve tal cual.
        ip_resolved = _sock.gethostbyname(ip)
        ip = ip_resolved
    except Exception as _dns_e:
        logger.warning(f"[avs-ia] no pude resolver {ip_original} a IPv4: {_dns_e}")
        ip_resolved = None

    ip_bytes = ip.encode("ascii")
    if len(ip_bytes) > 255:
        raise ValueError("server_ip demasiado largo")
    body = (
        bytes([len(ip_bytes)])
        + ip_bytes
        + struct.pack(">HH", port, udp_port)
        + bytes([channel, data_type, stream_type])
    )

    # Preferimos el term_bcd ORIGINAL del DVR (guardado en el writer
    # durante el 0x0100). Si no lo tenemos, caemos a interpretar el
    # terminal_id como hex (compatible hacia atrás).
    term_bcd = getattr(writer, "_avs_ia_header_bcd", None)
    if term_bcd is None:
        try:
            term_bcd = bytes.fromhex(terminal_id)
        except ValueError:
            raise ValueError(
                f"terminal_id '{terminal_id}' no es hex y no tenemos "
                f"header_bcd guardado. ¿Primera conexión aún sin 0x0100?"
            )
        if len(term_bcd) != 6:
            raise ValueError("terminal_id debe ser 12 hex dígitos")

    server_seq = _next_server_seq(terminal_id)
    packet = build_packet(0x9101, term_bcd, server_seq, body)
    packet_hex = packet.hex()
    body_hex = body.hex()
    writer.write(packet)
    await writer.drain()
    logger.info(
        f"[avs-ia] → 0x9101 SENT terminal={terminal_id} seq={server_seq} "
        f"ip_original={ip_original} ip_sent={ip} port={port} ch={channel} dt={data_type} st={stream_type} "
        f"body_hex={body_hex} packet_hex={packet_hex}"
    )
    return {
        "ok": True,
        "sent_to": terminal_id,
        "server_ip": ip,
        "server_ip_original": ip_original,
        "server_ip_resolved": ip_resolved,
        "tcp_port": port,
        "channel": channel,
        "data_type": data_type,
        "stream_type": stream_type,
        "seq": server_seq,
        "body_hex": body_hex,
        "packet_hex": packet_hex,
    }


async def send_text_tts_cmd(*, terminal_id: str, text: str, flag: int = 0x08) -> dict:
    """Envía JT808 0x8300 con la bandera TTS (bit 3) al terminal conectado."""
    writer = active_connections.get(terminal_id)
    if not writer:
        raise TerminalNotConnectedError(terminal_id)
    message = str(text or "").strip()
    if not message:
        raise ValueError("El mensaje TTS está vacío")
    body_text = message.encode("gbk")
    if len(body_text) > 1024:
        raise ValueError("El mensaje TTS supera los 1024 bytes permitidos")
    term_bcd = getattr(writer, "_avs_ia_header_bcd", None)
    if term_bcd is None:
        try:
            term_bcd = bytes.fromhex(terminal_id)
        except ValueError:
            raise ValueError(f"terminal_id '{terminal_id}' no es hex y no hay header BCD guardado")
        if len(term_bcd) != 6:
            raise ValueError("terminal_id debe ser 12 hex dígitos si falta header BCD")
    server_seq = _next_server_seq(terminal_id)
    packet = build_packet(0x8300, term_bcd, server_seq, bytes([int(flag) & 0xFF]) + body_text)
    writer.write(packet)
    await writer.drain()
    logger.info("[avs-ia][welcome] JT808 0x8300 TTS enviado terminal=%s seq=%s bytes=%s flag=0x%02X",
                terminal_id, server_seq, len(body_text), int(flag) & 0xFF)
    return {"ok": True, "sent_to": terminal_id, "seq": server_seq,
            "message_id": "0x8300", "flag": int(flag) & 0xFF,
            "text_bytes": len(body_text), "packet_hex": packet.hex()}


def _ftp_credential_cipher():
    from cryptography.fernet import Fernet
    secret = os.environ.get("JWT_SECRET_KEY", "")
    if not secret:
        raise RuntimeError("JWT_SECRET_KEY is required to encrypt FTP credentials")
    key = base64.urlsafe_b64encode(hashlib.sha256(
        b"SentinelX:AVS-IA:FTP:v1:" + secret.encode("utf-8")
    ).digest())
    return Fernet(key)


def encrypt_ftp_password(password: str) -> str:
    return _ftp_credential_cipher().encrypt(password.encode("utf-8")).decode("ascii")


def decrypt_ftp_password(encrypted: str) -> str:
    return _ftp_credential_cipher().decrypt(encrypted.encode("ascii")).decode("utf-8")


def _media_time_to_bcd6(value: str) -> bytes:
    """Convert UTC ISO-8601 to the DVR's local YY-MM-DD-HH-MM-SS BCD."""
    parsed = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    offset_hours = int(os.environ.get("AVS_IA_DEVICE_TIMEZONE_OFFSET_HOURS", "-6"))
    device_tz = timezone(timedelta(hours=offset_hours))
    parsed = parsed.astimezone(device_tz)
    fields = [parsed.year % 100, parsed.month, parsed.day, parsed.hour, parsed.minute, parsed.second]
    return bytes([((v // 10) << 4) | (v % 10) for v in fields])

async def send_subiao_attachment_request(
    *, terminal_id: str, server_host: str, server_port: int, sign_hex: str, alarm_id: str
) -> dict:
    """Send T/JSATL12 0x9208 so the camera dials the dedicated attachment listener."""
    writer = active_connections.get(terminal_id)
    if not writer:
        raise TerminalNotConnectedError(terminal_id)
    host = str(server_host or "").strip()
    if not host or len(host.encode("ascii", errors="strict")) > 255:
        raise ValueError("AVS_IA_SUBIAO_HOST must be a valid DNS name or IPv4 address")
    port = int(server_port)
    if not 1 <= port <= 65535:
        raise ValueError("AVS_IA_SUBIAO_PORT must be between 1 and 65535")
    try:
        sign = bytes.fromhex(str(sign_hex))
    except ValueError as exc:
        raise ValueError("Invalid T/JSATL12 alarm Sign") from exc
    if len(sign) != 16:
        raise ValueError("T/JSATL12 alarm Sign must be exactly 16 bytes")
    alarm = str(alarm_id or "").strip()
    if not alarm or len(alarm.encode("ascii", errors="strict")) > 32:
        raise ValueError("alarm_id must be 1..32 ASCII bytes")
    term_bcd = getattr(writer, "_avs_ia_header_bcd", None)
    if term_bcd is None:
        raise ValueError("Original terminal BCD header is unavailable")
    # T/JSATL12 0x9208 defines this field as an IP address, not a DNS
    # hostname. Railway gives us a TCP proxy hostname, so resolve it here
    # and put the numeric IPv4 address on the wire for the DVR.
    try:
        resolved_ip = socket.gethostbyname(host)
    except OSError as exc:
        raise ValueError(f"Cannot resolve attachment server host {host!r}: {exc}") from exc
    host_bytes = resolved_ip.encode("ascii")
    if len(host_bytes) > 255:
        raise ValueError("Resolved attachment server IPv4 address is invalid")
    body = (bytes([len(host_bytes)]) + host_bytes + struct.pack(">HH", port, 0)
            + sign + alarm.encode("ascii").ljust(32, bytes([0])) + (bytes([0]) * 16))
    server_seq = _next_server_seq(terminal_id)
    writer.write(build_packet(0x9208, term_bcd, server_seq, body))
    await writer.drain()
    logger.info("[avs-ia][subiao] -> 0x9208 terminal=%s seq=%s alarm=%s endpoint=%s:%s (resolved_from=%s)",
                terminal_id, server_seq, alarm, resolved_ip, port, host)
    return {"ok": True, "seq": server_seq, "jt_msg_id": "0x9208", "alarm_id": alarm,
            "server_host": host, "server_port": port}

async def send_camera_capture_cmd(
    *, terminal_id: str, channel: int = 2, save_flag: int = 0
) -> dict:
    """Send JT/T 808 0x8801 for one immediate photo."""
    writer = active_connections.get(terminal_id)
    if not writer:
        raise TerminalNotConnectedError(terminal_id)
    if not 1 <= int(channel) <= 255:
        raise ValueError("channel must be between 1 and 255")
    if int(save_flag) not in (0, 1):
        raise ValueError("save_flag must be 0 (real-time) or 1 (store then retrieve)")
    term_bcd = getattr(writer, "_avs_ia_header_bcd", None)
    if term_bcd is None:
        raise ValueError("Original terminal BCD header is unavailable")
    # For stored captures, 0x0805 returns the media ID and the platform
    # retrieves it with 0x8805. N9 Pro uses this reliable stored-media path.
    body = bytes([int(channel)]) + struct.pack(
        ">HHBBBBBBB", 1, 0, int(save_flag), 0xFF, 1, 128, 64, 64, 128
    )
    server_seq = _next_server_seq(terminal_id)
    writer.write(build_packet(0x8801, term_bcd, server_seq, body))
    await writer.drain()
    logger.info(
        "[avs-ia] -> JT808 0x8801 photo capture terminal=%s seq=%s channel=%s save_flag=%s",
        terminal_id, server_seq, channel, save_flag,
    )
    return {
        "ok": True, "seq": server_seq, "jt_msg_id": "0x8801",
        "channel": int(channel), "save_flag": int(save_flag),
    }
async def send_stored_media_upload_cmd(*, terminal_id: str, media_id: int, delete_flag: int = 0) -> dict:
    """Send JT/T 808-2019 0x8805 to upload one stored multimedia item."""
    writer = active_connections.get(terminal_id)
    if not writer:
        raise TerminalNotConnectedError(terminal_id)
    if not 1 <= int(media_id) <= 0xFFFFFFFF:
        raise ValueError("media_id must be a positive DWORD")
    if int(delete_flag) not in (0, 1):
        raise ValueError("delete_flag must be 0 or 1")
    term_bcd = getattr(writer, "_avs_ia_header_bcd", None)
    if term_bcd is None:
        raise ValueError("Original terminal BCD header is unavailable")
    body = struct.pack(">IB", int(media_id), int(delete_flag))
    server_seq = _next_server_seq(terminal_id)
    writer.write(build_packet(0x8805, term_bcd, server_seq, body))
    await writer.drain()
    return {"ok": True, "seq": server_seq, "jt_msg_id": "0x8805",
            "media_id": int(media_id), "delete_flag": int(delete_flag)}


async def send_media_resource_query_cmd(*, terminal_id: str, channel: int, start_time: str, end_time: str) -> dict:
    """Send JT/T 1078 0x9205 to query historical recordings."""
    writer = active_connections.get(terminal_id)
    if not writer:
        raise TerminalNotConnectedError(terminal_id)
    if not 1 <= int(channel) <= 255:
        raise ValueError("channel must be between 1 and 255")
    start_bcd = _media_time_to_bcd6(start_time)
    end_bcd = _media_time_to_bcd6(end_time)
    if end_bcd < start_bcd:
        raise ValueError("end_time must be after start_time")
    term_bcd = getattr(writer, "_avs_ia_header_bcd", None)
    if term_bcd is None:
        raise ValueError("Original terminal BCD header is unavailable")
    body = bytes([int(channel)]) + start_bcd + end_bcd + (b"\x00" * 8) + bytes([2, 0, 0])
    server_seq = _next_server_seq(terminal_id)
    writer.write(build_packet(0x9205, term_bcd, server_seq, body))
    await writer.drain()
    logger.info("[avs-ia] -> JT1078 0x9205 terminal=%s seq=%s channel=%s", terminal_id, server_seq, channel)
    return {"ok": True, "seq": server_seq, "jt_msg_id": "0x9205", "channel": int(channel)}


async def send_media_file_upload_cmd(
    *,
    terminal_id: str,
    server_host: str,
    server_port: int,
    username: str,
    password: str,
    file_path: str,
    channel: int,
    start_time: str,
    end_time: str,
    alarm_flag: int = 0,
    resource_type: int = 2,
    stream_type: int = 1,
    storage_location: int = 1,
    task_execution_condition: int = 4,
) -> dict:
    """Send JT/T 1078 0x9206: ask terminal to FTP-upload a requested recording."""
    writer = active_connections.get(terminal_id)
    if not writer:
        raise TerminalNotConnectedError(terminal_id)
    term_bcd = getattr(writer, "_avs_ia_header_bcd", None)
    if term_bcd is None:
        raise ValueError("Original terminal BCD header is unavailable")
    if not 1 <= int(channel) <= 255:
        raise ValueError("channel must be between 1 and 255")
    if not 1 <= int(server_port) <= 65535:
        raise ValueError("FTP server port must be between 1 and 65535")
    # Streamax AD Plus firmware's FTP endpoint field is an IP address.
    # Railway TCP proxy hostnames are DNS names; resolve them at send time
    # so the DVR receives a numeric IPv4 address while Railway can still
    # rotate its anycast DNS answers without a hard-coded IP in config.
    try:
        ftp_server_ip = socket.gethostbyname(str(server_host).strip())
    except OSError as exc:
        raise ValueError(f"Could not resolve FTP server host: {server_host}") from exc
    host_b = ftp_server_ip.encode("ascii")
    # 0x9206 carries length-prefixed fields. Keep USER, PASS and PATH
    # byte-for-byte aligned to their declared lengths; do not append C NUL
    # terminators, which shift the following field on the length-prefixed parser.
    # Streamax requires the tenant UUID in compact 32-hex form.
    username_text = str(username).strip()
    try:
        import uuid as _uuid
        username_text = _uuid.UUID(username_text).hex
    except (ValueError, AttributeError):
        pass
    user_b = username_text.encode("ascii")
    pass_b = str(password).encode("ascii")
    path_b = str(file_path).encode("ascii")
    if len(pass_b) > 22:
        raise ValueError("Streamax AD Plus FTP password must be <=22 ASCII bytes")
    if any(len(v) > 255 for v in (host_b, user_b, pass_b, path_b)):
        raise ValueError("FTP host, username, password and path must each be <=255 bytes")
    start_bcd = _media_time_to_bcd6(start_time)
    end_bcd = _media_time_to_bcd6(end_time)
    if end_bcd < start_bcd:
        raise ValueError("end_time must be after start_time")
    if not 0 <= int(task_execution_condition) <= 7:
        raise ValueError("task_execution_condition must be a 3-bit mask (0..7)")
    body = (
        bytes([len(host_b)]) + host_b + struct.pack(">H", int(server_port))
        + bytes([len(user_b)]) + user_b
        + bytes([len(pass_b)]) + pass_b
        + bytes([len(path_b)]) + path_b
        + bytes([int(channel)]) + start_bcd + end_bcd
        + struct.pack(">QBBBB", int(alarm_flag), int(resource_type),
                      int(stream_type), int(storage_location),
                      int(task_execution_condition))
    )
    server_seq = _next_server_seq(terminal_id)
    writer.write(build_packet(0x9206, term_bcd, server_seq, body))
    await writer.drain()
    logger.info("[avs-ia] -> JT1078 0x9206 terminal=%s seq=%s channel=%s ftp_host_ip=%s ftp_port=%s start=%s end=%s ftp_path=%s task_condition=%s",
                terminal_id, server_seq, channel, ftp_server_ip, int(server_port), start_time, end_time,
                file_path, task_execution_condition)
    return {"ok": True, "seq": server_seq, "jt_msg_id": "0x9206",
            "channel": int(channel), "file_path": file_path}


async def send_stream_stop_cmd(
    *,
    terminal_id: str,
    channel: int = 1,
    close_type: int = 0,  # 0=close stream, 1=pause, 2=resume, 3=switch stream_type
    stream_type: int = 0,  # 0=main, 1=sub
    data_type: int = 0,    # 0=video+audio, 1=video, 2=audio
) -> dict:
    """Envía 0x9102 — Control de Streaming (JT/T 1078). Cierra el stream
    que inició el 0x9101. Usamos data_type=2 close para cortar el audio
    talkback al soltar el botón push-to-talk.
    """
    writer = active_connections.get(terminal_id)
    if not writer:
        raise TerminalNotConnectedError(terminal_id)
    term_bcd = getattr(writer, "_avs_ia_header_bcd", None)
    if term_bcd is None:
        try:
            term_bcd = bytes.fromhex(terminal_id)
        except ValueError:
            raise ValueError("terminal_id y header_bcd ambos inválidos")
    body = bytes([channel, close_type, stream_type, data_type])
    server_seq = _next_server_seq(terminal_id)
    packet = build_packet(0x9102, term_bcd, server_seq, body)
    writer.write(packet)
    await writer.drain()
    return {
        "ok": True,
        "sent_to": terminal_id,
        "channel": channel,
        "close_type": close_type,
        "data_type": data_type,
        "seq": server_seq,
    }


# ═══════════════════════════════════════════════════════════════════════════
# Endpoint global de test de ZLM (FUERA del router avs_ia, en /api/)
# ═══════════════════════════════════════════════════════════════════════════

test_zlm_router = APIRouter(prefix="/api", tags=["avs-ia-infra"])


@test_zlm_router.get("/test-zlm")
async def test_zlm(user: CurrentUser = Depends(get_current_user)):
    """Pingea `{ZLM_INTERNAL_URL}/index/api/getServerConfig?secret={ZLM_SECRET}`
    para validar que ZLMediaKit responde desde la red interna.
    """
    import httpx

    # Tolerante a typos frecuentes y variantes: aceptamos ZLM_SECRET
    # (nombre más corto), ZLM_API_SECRET (el que suele poner Railway en
    # la imagen oficial de ZLMediaKit), ZML_SECRET (typo) y
    # ZLMEDIAKIT_SECRET (nombre largo).
    zlm_url = (
        os.environ.get("ZLM_INTERNAL_URL")
        or os.environ.get("ZML_INTERNAL_URL")
        or os.environ.get("ZLMEDIAKIT_INTERNAL_URL")
    )
    zlm_secret = (
        os.environ.get("ZLM_SECRET")
        or os.environ.get("ZLM_API_SECRET")
        or os.environ.get("ZML_SECRET")
        or os.environ.get("ZLMEDIAKIT_SECRET")
    )
    if not zlm_url:
        # Mostramos qué env vars SÍ existen que empiecen con Z — ayuda a
        # debuggear typos sin exponer valores.
        seen = sorted(k for k in os.environ.keys() if k.upper().startswith("Z"))
        raise HTTPException(
            status_code=400,
            detail=f"ZLM_INTERNAL_URL no configurado. Vars Z* visibles al backend: {seen}",
        )
    if not zlm_secret:
        seen = sorted(k for k in os.environ.keys() if k.upper().startswith("Z"))
        raise HTTPException(
            status_code=400,
            detail=f"ZLM_SECRET no configurado. Vars Z* visibles al backend: {seen}",
        )

    # Iter 78 (follow-up) — Normalización defensiva. Si el operador guardó
    # el valor sin esquema (p. ej. "127.0.0.1:80", "zlm.mired.com") lo
    # anteponemos automáticamente. httpx exige http:// o https:// explícito.
    zlm_url = zlm_url.strip()
    if not (zlm_url.startswith("http://") or zlm_url.startswith("https://")):
        zlm_url = "http://" + zlm_url

    url = f"{zlm_url.rstrip('/')}/index/api/getServerConfig"
    try:
        async with httpx.AsyncClient(timeout=5.0) as c:
            r = await c.get(url, params={"secret": zlm_secret})
        return {
            "ok": r.status_code == 200,
            "status_code": r.status_code,
            "zlm_url": url,
            "body": r.json() if r.headers.get("content-type", "").startswith("application/json") else r.text[:500],
        }
    except httpx.RequestError as e:
        raise HTTPException(status_code=502, detail=f"ZLM unreachable: {e}")
