"""Isolated MongoDB tests for immutable DVR identity and ICCID claims.

The test extracts only the production helper functions, then runs them against
an ephemeral MongoDB service supplied by GitHub Actions. No production URI or
application environment file is read.
"""
import ast
import asyncio
import logging
import os
import re
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Optional

import pytest
from motor.motor_asyncio import AsyncIOMotorClient


SERVER_FILE = Path(__file__).resolve().parents[1] / "avs_ia_server.py"
MONGO_URL = os.environ.get("MONGO_TEST_URL", "mongodb://127.0.0.1:27017")


def _load_identity_helpers():
    source = SERVER_FILE.read_text(encoding="utf-8")
    tree = ast.parse(source, filename=str(SERVER_FILE))
    wanted = {"_get_or_create_dvr_identity", "_get_or_create_hardware_identity",
              "_get_or_create_plate_identity", "_claim_active_iccid", "_release_iccid_claim",
              "_consolidate_known_test_dvr_pair", "_ensure_internal_device_ids_locked",
              "ensure_internal_device_ids"}
    nodes = [node for node in tree.body if isinstance(node, ast.AsyncFunctionDef) and node.name in wanted]
    assert {node.name for node in nodes} == wanted
    module = ast.Module(body=nodes, type_ignores=[])
    namespace = {
        "asyncio": asyncio,
        "datetime": datetime,
        "timedelta": timedelta,
        "timezone": timezone,
        "Optional": Optional,
        "uuid": uuid,
        "re": re,
        "logger": logging.getLogger("identity-tests"),
    }
    exec(compile(module, str(SERVER_FILE), "exec"), namespace)
    return namespace


HELPERS = _load_identity_helpers()


def _run(coro):
    return asyncio.run(coro)


def _new_db():
    client = AsyncIOMotorClient(MONGO_URL, serverSelectionTimeoutMS=5000)
    name = "sentinelx_identity_test_" + uuid.uuid4().hex
    return client, client[name]



def test_same_tenant_and_plate_reuses_physical_dvr_identity():
    async def scenario():
        client, db = _new_db()
        try:
            await db.command("ping")
            now = datetime.now(timezone.utc)
            first = await HELPERS["_get_or_create_plate_identity"](
                db, "ABC-123", "tenant-A", str(uuid.uuid4()), None, now
            )
            second = await HELPERS["_get_or_create_plate_identity"](
                db, "abc 123", "tenant-A", str(uuid.uuid4()), None, now
            )
            other_tenant = await HELPERS["_get_or_create_plate_identity"](
                db, "ABC123", "tenant-B", str(uuid.uuid4()), None, now
            )

            assert first["_id"] == second["_id"]
            assert first["dvr_id"] == second["dvr_id"]
            assert first["_id"] != other_tenant["_id"]
            assert first["plate_key"] == "tenant-A:ABC123"
            assert other_tenant["plate_key"] == "tenant-B:ABC123"
        finally:
            await client.drop_database(db.name)
            client.close()

    _run(scenario())


def test_iccid_claim_is_atomic_and_reuse_requires_release():
    async def scenario():
        client, db = _new_db()
        try:
            await db.command("ping")
            now = datetime.now(timezone.utc)
            iccid = "89505303105485168716"
            old_uuid, new_uuid = str(uuid.uuid4()), str(uuid.uuid4())

            assert await HELPERS["_claim_active_iccid"](
                db, iccid, old_uuid, "89505303105485168716", "tenant-A", now
            )
            assert not await HELPERS["_claim_active_iccid"](
                db, iccid, new_uuid, "89505303105485168716", "tenant-B", now
            )

            await HELPERS["_release_iccid_claim"](
                db, iccid, old_uuid, now, "explicit_test_release"
            )
            assert await HELPERS["_claim_active_iccid"](
                db, iccid, new_uuid, "89505303105485168716", "tenant-B", now
            )

            # A delayed release for the previous UUID must not release the new claim.
            await HELPERS["_release_iccid_claim"](
                db, iccid, old_uuid, now, "stale_release_attempt"
            )
            claim = await db.avs_ia_iccid_claims.find_one({"_id": iccid})
            assert claim["status"] == "active"
            assert claim["internal_device_id"] == new_uuid
            assert claim["tenant_id"] == "tenant-B"
        finally:
            await client.drop_database(db.name)
            client.close()

    _run(scenario())


def test_migration_replaces_alias_with_uuid_v4_and_claims_active_iccid():
    async def scenario():
        client, db = _new_db()
        try:
            await db.command("ping")
            await db.avs_ia_terminals.insert_one({
                "terminal_id": "89505303105485168716",
                "internal_device_id": "unknown-100.64.0.2-24296",
                "iccid": "89505303105485168716",
                "tenant_id": "tenant-A",
                "empresa_id": "tenant-A",
            })
            result = await HELPERS["ensure_internal_device_ids"](db)
            terminal = await db.avs_ia_terminals.find_one(
                {"terminal_id": "89505303105485168716"}
            )
            parsed = uuid.UUID(terminal["internal_device_id"])
            assert parsed.version == 4
            assert terminal["internal_device_id"] != "unknown-100.64.0.2-24296"
            assert terminal["iccid_claim_active"] is True
            claim = await db.avs_ia_iccid_claims.find_one(
                {"_id": "89505303105485168716"}
            )
            assert claim["internal_device_id"] == terminal["internal_device_id"]
            assert claim["status"] == "active"
            assert result["scanned"] == 1
        finally:
            await client.drop_database(db.name)
            client.close()

    _run(scenario())


def test_concurrent_workers_serialize_identity_migration():
    async def scenario():
        client, db = _new_db()
        try:
            await db.command("ping")
            await db.avs_ia_terminals.insert_many([
                {
                    "terminal_id": "89505303105485168716",
                    "internal_device_id": "legacy-one",
                    "iccid": "89505303105485168716",
                    "tenant_id": "tenant-A",
                    "empresa_id": "tenant-A",
                },
                {
                    "terminal_id": "89505303105485168717",
                    "internal_device_id": "legacy-two",
                    "iccid": "89505303105485168717",
                    "tenant_id": "tenant-A",
                    "empresa_id": "tenant-A",
                },
            ])
            first, second = await asyncio.gather(
                HELPERS["ensure_internal_device_ids"](db),
                HELPERS["ensure_internal_device_ids"](db),
            )
            assert first["scanned"] == 2
            assert second["scanned"] == 2
            docs = await db.avs_ia_terminals.find({}).to_list(length=10)
            ids = [d["internal_device_id"] for d in docs]
            assert len(set(ids)) == 2
            assert all(uuid.UUID(value).version == 4 for value in ids)
            assert await db["avs_ia_identity_migration_locks"].count_documents({}) == 0
        finally:
            await client.drop_database(db.name)
            client.close()

    _run(scenario())



def test_migration_consolidates_same_tenant_plate_under_most_recent_dvr_and_keeps_history():
    async def scenario():
        client, db = _new_db()
        try:
            await db.command("ping")
            now = datetime.now(timezone.utc)
            active_uuid, historical_uuid = str(uuid.uuid4()), str(uuid.uuid4())
            await db.avs_ia_devices.insert_many([
                {
                    "_id": historical_uuid, "dvr_id": "DVR-000001",
                    "status": "active", "created_at": now,
                    "tenant_id": "tenant-A", "empresa_id": "tenant-A",
                },
                {
                    "_id": active_uuid, "dvr_id": "DVR-000002",
                    "status": "active", "created_at": now,
                    "tenant_id": "tenant-A", "empresa_id": "tenant-A",
                },
            ])
            await db.avs_ia_terminals.insert_many([
                {
                    "terminal_id": "89505303105485168716",
                    "internal_device_id": active_uuid,
                    "dvr_id": "DVR-000002",
                    "iccid": "89505303105485168716",
                    "empresa_id": "tenant-A",
                    "vehicle_plate": "ABC-123",
                    "last_seen_at": now,
                },
                {
                    "terminal_id": "89505039106061652316",
                    "internal_device_id": historical_uuid,
                    "dvr_id": "DVR-000001",
                    "iccid": "89505039106061652316",
                    "tenant_id": "tenant-A",
                    "placa": "abc 123",
                    "last_seen_at": now - timedelta(days=30),
                },
            ])
            await db.avs_ia_alertas.insert_one({
                "terminal_id": "89505039106061652316",
                "internal_device_id": historical_uuid,
                "tenant_id": "tenant-A",
                "empresa_id": "tenant-A",
            })
            await db.telemetry.insert_one({
                "terminal_id": "89505039106061652316",
                "internal_device_id": historical_uuid,
            })

            result = await HELPERS["ensure_internal_device_ids"](db)
            terminals = await db.avs_ia_terminals.find({}).to_list(length=10)
            by_terminal = {item["terminal_id"]: item for item in terminals}
            assert by_terminal["89505303105485168716"]["dvr_id"] == "DVR-000001"
            assert by_terminal["89505039106061652316"]["dvr_id"] == "DVR-000001"
            assert by_terminal["89505039106061652316"]["internal_device_id"] == historical_uuid
            assert by_terminal["89505303105485168716"]["internal_device_id"] == historical_uuid

            historical = await db.avs_ia_devices.find_one({"_id": historical_uuid})
            assert historical["dvr_id"] == "DVR-000001"
            assert historical["status"] == "active"
            superseded = await db.avs_ia_devices.find_one({"_id": active_uuid})
            assert superseded["status"] == "merged"
            assert superseded["merged_into_internal_device_id"] == historical_uuid

            alert = await db.avs_ia_alertas.find_one({})
            telemetry = await db.telemetry.find_one({})
            assert alert["terminal_id"] == "89505039106061652316"
            assert alert["internal_device_id"] == active_uuid
            assert telemetry["terminal_id"] == "89505039106061652316"
            assert telemetry["internal_device_id"] == active_uuid
            assert result["scanned"] == 2
        finally:
            await client.drop_database(db.name)
            client.close()

    _run(scenario())



def test_confirmed_test_dvr_pair_merges_to_dvr_000001_and_preserves_history():
    async def scenario():
        client, db = _new_db()
        try:
            await db.command("ping")
            now = datetime.now(timezone.utc)
            canonical_uuid, superseded_uuid = str(uuid.uuid4()), str(uuid.uuid4())
            await db.avs_ia_devices.insert_many([
                {"_id": canonical_uuid, "dvr_id": "DVR-000001", "status": "merged",
                 "tenant_id": "tenant-A", "empresa_id": "tenant-A"},
                {"_id": superseded_uuid, "dvr_id": "DVR-000002", "status": "active",
                 "tenant_id": "tenant-A", "empresa_id": "tenant-A"},
            ])
            await db.avs_ia_terminals.insert_many([
                {"terminal_id": "89505303105485168716", "internal_device_id": superseded_uuid,
                 "dvr_id": "DVR-000002", "iccid": "89505303105485168716",
                 "tenant_id": "tenant-A", "empresa_id": "tenant-A"},
                {"terminal_id": "89505039106061652316", "internal_device_id": canonical_uuid,
                 "dvr_id": "DVR-000001", "iccid": "89505039106061652316",
                 "tenant_id": "tenant-A", "empresa_id": "tenant-A"},
            ])
            for terminal_id, old_uuid in [
                ("89505039106061652316", canonical_uuid),
                ("89505303105485168716", superseded_uuid),
            ]:
                await db.avs_ia_alertas.insert_one({
                    "terminal_id": terminal_id, "internal_device_id": old_uuid,
                    "tenant_id": "tenant-A", "empresa_id": "tenant-A",
                })
                await db.telemetry.insert_one({
                    "terminal_id": terminal_id, "internal_device_id": old_uuid,
                })
                await db.avs_ia_iccid_claims.insert_one({
                    "_id": terminal_id, "terminal_id": terminal_id,
                    "internal_device_id": old_uuid, "status": "active",
                })

            result = await HELPERS["_consolidate_known_test_dvr_pair"](db, now)
            assert result["merged"] is True
            assert result["canonical_dvr_id"] == "DVR-000001"
            assert result["internal_device_id"] == canonical_uuid

            terminals = await db.avs_ia_terminals.find({}).to_list(length=5)
            assert len(terminals) == 2
            assert all(t["dvr_id"] == "DVR-000001" for t in terminals)
            assert all(t["internal_device_id"] == canonical_uuid for t in terminals)

            canonical = await db.avs_ia_devices.find_one({"_id": canonical_uuid})
            superseded = await db.avs_ia_devices.find_one({"_id": superseded_uuid})
            assert canonical["dvr_id"] == "DVR-000001"
            assert canonical["status"] == "active"
            assert set(canonical["terminal_ids"]) == {
                "89505039106061652316", "89505303105485168716"
            }
            assert superseded["dvr_id"] == "DVR-000002"
            assert superseded["status"] == "merged"
            assert superseded["merged_into_dvr_id"] == "DVR-000001"

            alerts = await db.avs_ia_alertas.find({}).to_list(length=5)
            telemetry = await db.telemetry.find({}).to_list(length=5)
            claims = await db.avs_ia_iccid_claims.find({}).to_list(length=5)
            assert len(alerts) == len(telemetry) == len(claims) == 2
            assert all(x["internal_device_id"] == canonical_uuid for x in alerts + telemetry + claims)
            assert {x["terminal_id"] for x in alerts} == {
                "89505039106061652316", "89505303105485168716"
            }

            again = await HELPERS["_consolidate_known_test_dvr_pair"](db, now)
            assert again["already_applied"] is True
        finally:
            await client.drop_database(db.name)
            client.close()

    _run(scenario())
