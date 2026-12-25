"""Integration tests for DVR assignment lifecycle, tenant isolation, and evidence identity isolation.

Runs against the ephemeral MongoDB service in GitHub Actions only. The actual
production endpoint functions are AST-loaded with dependency defaults removed;
no production database or application credentials are imported.
"""
import ast
import asyncio
import logging
import os
import re
import secrets
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace

from motor.motor_asyncio import AsyncIOMotorClient


SERVER_FILE = Path(__file__).resolve().parents[1] / "avs_ia_server.py"
MONGO_URL = os.environ.get("MONGO_TEST_URL", "mongodb://127.0.0.1:27017")


class EndpointError(Exception):
    def __init__(self, status_code, detail):
        super().__init__(detail)
        self.status_code = status_code
        self.detail = detail


def _load_endpoint_functions():
    tree = ast.parse(SERVER_FILE.read_text(encoding="utf-8"), filename=str(SERVER_FILE))
    wanted = {
        "_get_or_create_dvr_identity",
        "_claim_active_iccid", "_release_iccid_claim",
        "_assert_current_dvr_alert_identity",
        "avs_ia_terminal_assignment", "avs_ia_terminal_delete",
    }
    nodes = []
    for node in tree.body:
        if isinstance(node, (ast.AsyncFunctionDef, ast.FunctionDef)) and node.name in wanted:
            node.decorator_list = []
            node.returns = None
            for arg in (*node.args.posonlyargs, *node.args.args, *node.args.kwonlyargs):
                arg.annotation = None
            node.args.defaults = [ast.Constant(value=None) for _ in node.args.defaults]
            node.args.kw_defaults = [ast.Constant(value=None) if value is not None else None
                                     for value in node.args.kw_defaults]
            nodes.append(node)
    assert {node.name for node in nodes} == wanted
    namespace = {
        "asyncio": asyncio, "datetime": datetime, "timedelta": timedelta,
        "timezone": timezone, "uuid": uuid, "re": re, "os": os,
        "secrets": secrets, "logger": logging.getLogger("dvr-lifecycle-tests"),
        "HTTPException": EndpointError,
    }
    module = ast.fix_missing_locations(ast.Module(body=nodes, type_ignores=[]))
    exec(compile(module, str(SERVER_FILE), "exec"), namespace)
    return namespace


ENDPOINTS = _load_endpoint_functions()


class FakeRequest:
    def __init__(self, db, payload=None):
        self.app = SimpleNamespace(state=SimpleNamespace(db=db))
        self._payload = payload or {}

    async def json(self):
        return self._payload


def _run(coro):
    return asyncio.run(coro)


def _new_db():
    client = AsyncIOMotorClient(MONGO_URL, serverSelectionTimeoutMS=5000)
    return client, client["sentinelx_dvr_lifecycle_" + uuid.uuid4().hex]


def _user(role="admin_empresa", company="tenant-A"):
    return SimpleNamespace(role=role, empresa_id=company, user_id="test-admin")


def test_assignment_delete_and_iccid_reuse_create_new_immutable_lifecycle():
    async def scenario():
        client, db = _new_db()
        try:
            await db.command("ping")
            terminal_id = "89505303105485168716"
            iccid = terminal_id
            original_uuid = str(uuid.uuid4())
            await db.empresas.insert_one({"id": "tenant-A", "deleted_at": None})
            await db.avs_ia_terminals.insert_one({
                "terminal_id": terminal_id, "iccid": iccid,
                "internal_device_id": original_uuid, "deleted_at": None,
                "assignment_status": "unassigned", "first_seen_at": datetime.now(timezone.utc),
            })
            alert_id = (await db.avs_ia_alertas.insert_one({
                "terminal_id": terminal_id, "event_text": "fatiga",
                "received_at": datetime.now(timezone.utc),
            })).inserted_id
            await db.telemetry.insert_one({"terminal_id": terminal_id, "speed": 42})

            first = await ENDPOINTS["avs_ia_terminal_assignment"](
                terminal_id, FakeRequest(db, {"alias": "DVR de prueba", "vehicle_plate": "M123456"}),
                _user(),
            )
            assert first["internal_device_id"] == original_uuid
            assert first["dvr_id"].startswith("DVR-")
            assigned = await db.avs_ia_terminals.find_one({"terminal_id": terminal_id})
            assert assigned["tenant_id"] == "tenant-A"
            assert assigned["assignment_status"] == "assigned"
            assert (await db.avs_ia_alertas.find_one({"_id": alert_id}))["ignored_pre_assignment"] is True

            await ENDPOINTS["avs_ia_terminal_delete"](
                terminal_id, FakeRequest(db), _user(),
            )
            deleted = await db.avs_ia_terminals.find_one({"terminal_id": terminal_id})
            assert deleted["deleted_at"] is not None
            assert deleted["assignment_status"] == "released"
            assert "tenant_id" not in deleted
            old_claim = await db.avs_ia_iccid_claims.find_one({"_id": iccid})
            assert old_claim["status"] == "released"
            history_old = await db.avs_ia_terminal_identity_history.find_one(
                {"internal_device_id": original_uuid}
            )
            assert history_old["archive_reason"] == "explicit_dvr_deletion"

            # Explicitly reassigning the released ICCID must create a new UUID.
            second = await ENDPOINTS["avs_ia_terminal_assignment"](
                terminal_id, FakeRequest(db, {"alias": "DVR de prueba 2"}),
                _user(),
            )
            new_uuid = second["internal_device_id"]
            assert new_uuid != original_uuid
            assert second["dvr_id"] != first["dvr_id"]
            assert uuid.UUID(new_uuid).version == 4
            current = await db.avs_ia_terminals.find_one({"terminal_id": terminal_id})
            assert current["internal_device_id"] == new_uuid
            assert current["tenant_id"] == "tenant-A"
            assert current["assignment_status"] == "assigned"
            claim = await db.avs_ia_iccid_claims.find_one({"_id": iccid})
            assert claim["status"] == "active"
            assert claim["internal_device_id"] == new_uuid

            # Existing alert and telemetry remain attached to the old lifecycle.
            historical_alert = await db.avs_ia_alertas.find_one({"_id": alert_id})
            assert historical_alert["internal_device_id"] == original_uuid
            telemetry = await db.telemetry.find_one({"terminal_id": terminal_id})
            assert telemetry["internal_device_id"] == original_uuid
            assert await db.avs_ia_terminal_identity_history.count_documents(
                {"internal_device_id": original_uuid}
            ) == 1
        finally:
            await client.drop_database(db.name)
            client.close()
    _run(scenario())


def test_jt808_terminal_id_can_be_assigned_without_iccid():
    async def scenario():
        client, db = _new_db()
        try:
            await db.command("ping")
            terminal_id = "088127000001"
            internal_id = str(uuid.uuid4())
            await db.empresas.insert_one({"id": "tenant-A", "deleted_at": None})
            await db.avs_ia_terminals.insert_one({
                "terminal_id": terminal_id,
                "internal_device_id": internal_id,
                "manufacturer": "ULTRAVISION",
                "model": "N9 Pro",
                "deleted_at": None,
                "assignment_status": "unassigned",
                "first_seen_at": datetime.now(timezone.utc),
            })

            result = await ENDPOINTS["avs_ia_terminal_assignment"](
                terminal_id,
                FakeRequest(db, {"alias": "N9 Pro de prueba"}),
                _user(),
            )
            assert result["terminal_id"] == terminal_id
            assert result["internal_device_id"] == internal_id
            assert result["dvr_id"].startswith("DVR-")

            assigned = await db.avs_ia_terminals.find_one({"terminal_id": terminal_id})
            assert assigned["tenant_id"] == "tenant-A"
            assert assigned["assignment_status"] == "assigned"
            assert assigned["identity_method"] == "terminal_id"
            assert assigned["iccid_claim_active"] is False
            assert await db.avs_ia_iccid_claims.count_documents({}) == 0

            device = await db.avs_ia_devices.find_one({"_id": internal_id})
            assert device["active_terminal_id"] == terminal_id
            assert device["tenant_id"] == "tenant-A"
            assert "active_iccid" not in device
            assert device["terminal_ids"] == [terminal_id]
        finally:
            await client.drop_database(db.name)
            client.close()
    _run(scenario())


def test_new_sim_can_be_explicitly_linked_to_existing_physical_dvr():
    async def scenario():
        client, db = _new_db()
        try:
            await db.command("ping")
            now = datetime.now(timezone.utc)
            physical_uuid = str(uuid.uuid4())
            provisional_uuid = str(uuid.uuid4())
            old_iccid = "89505303105485168716"
            new_iccid = "89505303105485168717"
            await db.empresas.insert_one({"id": "tenant-A", "deleted_at": None})
            await db.avs_ia_devices.insert_one({
                "_id": physical_uuid, "dvr_id": "DVR-000007", "status": "active",
                "tenant_id": "tenant-A", "empresa_id": "tenant-A",
                "terminal_ids": ["OLD-SIM"],
            })
            await db.avs_ia_terminals.insert_many([
                {
                    "terminal_id": "OLD-SIM", "iccid": old_iccid,
                    "internal_device_id": physical_uuid, "dvr_id": "DVR-000007",
                    "tenant_id": "tenant-A", "empresa_id": "tenant-A",
                    "assignment_status": "assigned", "deleted_at": None,
                    "iccid_claim_active": True,
                },
                {
                    "terminal_id": new_iccid, "iccid": new_iccid,
                    "internal_device_id": provisional_uuid,
                    "assignment_status": "unassigned", "deleted_at": None,
                },
            ])
            await db.avs_ia_iccid_claims.insert_one({
                "_id": old_iccid, "iccid": old_iccid, "terminal_id": "OLD-SIM",
                "internal_device_id": physical_uuid, "tenant_id": "tenant-A",
                "status": "active",
            })

            result = await ENDPOINTS["avs_ia_terminal_assignment"](
                new_iccid,
                FakeRequest(db, {
                    "alias": "DVR principal", "vehicle_plate": "ABC-123",
                    "existing_dvr_id": "DVR-000007",
                }),
                _user(),
            )
            assert result["linked_to_existing_dvr"] is True
            assert result["dvr_id"] == "DVR-000007"
            assert result["internal_device_id"] == physical_uuid

            new_terminal = await db.avs_ia_terminals.find_one({"terminal_id": new_iccid})
            assert new_terminal["internal_device_id"] == physical_uuid
            assert new_terminal["dvr_id"] == "DVR-000007"
            old_terminal = await db.avs_ia_terminals.find_one({"terminal_id": "OLD-SIM"})
            assert old_terminal["internal_device_id"] == physical_uuid

            device = await db.avs_ia_devices.find_one({"_id": physical_uuid})
            assert device["active_iccid"] == new_iccid
            assert device["active_terminal_id"] == new_iccid
            assert set(device["terminal_ids"]) == {"OLD-SIM", new_iccid}
            assert {item["iccid"] for item in device["iccid_history"]} == {old_iccid, new_iccid}
            claim = await db.avs_ia_iccid_claims.find_one({"_id": new_iccid})
            assert claim["status"] == "active"
            assert claim["internal_device_id"] == physical_uuid
            assert await db.avs_ia_devices.count_documents({}) == 1
        finally:
            await client.drop_database(db.name)
            client.close()
    _run(scenario())


def test_assigned_dvr_cannot_be_claimed_by_another_tenant():
    async def scenario():
        client, db = _new_db()
        try:
            await db.command("ping")
            terminal_id = "89505303105485168717"
            await db.empresas.insert_one({"id": "tenant-B", "deleted_at": None})
            await db.avs_ia_terminals.insert_one({
                "terminal_id": terminal_id, "iccid": terminal_id,
                "internal_device_id": str(uuid.uuid4()), "deleted_at": None,
                "assignment_status": "assigned", "tenant_id": "tenant-A",
                "empresa_id": "tenant-A",
            })
            try:
                await ENDPOINTS["avs_ia_terminal_assignment"](
                    terminal_id, FakeRequest(db, {"alias": "Intento ajeno"}), _user(company="tenant-B"),
                )
                raise AssertionError("Expected cross-tenant assignment rejection")
            except EndpointError as exc:
                assert exc.status_code == 409
            terminal = await db.avs_ia_terminals.find_one({"terminal_id": terminal_id})
            assert terminal["tenant_id"] == "tenant-A"
            assert terminal["assignment_status"] == "assigned"
        finally:
            await client.drop_database(db.name)
            client.close()
    _run(scenario())


def test_evidence_guard_rejects_old_uuid_and_tenant_mismatch():
    guard = ENDPOINTS["_assert_current_dvr_alert_identity"]
    current = {"internal_device_id": "current-uuid", "tenant_id": "tenant-A", "empresa_id": "tenant-A"}
    with_old_uuid = {"internal_device_id": "previous-uuid", "tenant_id": "tenant-A", "empresa_id": "tenant-A"}
    try:
        guard(current, with_old_uuid)
        raise AssertionError("Expected stale lifecycle rejection")
    except EndpointError as exc:
        assert exc.status_code == 409

    other_tenant = {"internal_device_id": "current-uuid", "tenant_id": "tenant-B", "empresa_id": "tenant-B"}
    try:
        guard(current, other_tenant)
        raise AssertionError("Expected tenant mismatch rejection")
    except EndpointError as exc:
        assert exc.status_code == 409

    assert guard(current, {"internal_device_id": "current-uuid",
                           "tenant_id": "tenant-A", "empresa_id": "tenant-A"}) == "current-uuid"


def test_same_jt808_identifier_does_not_auto_merge_physical_dvrs():
    async def scenario():
        client, db = _new_db()
        try:
            await db.command("ping")
            now = datetime.now(timezone.utc)
            first_uuid, second_uuid = str(uuid.uuid4()), str(uuid.uuid4())
            await db.avs_ia_terminals.insert_many([
                {"terminal_id": "SIM-1", "internal_device_id": first_uuid,
                 "manufacturer": "STREAMAX", "vendor_terminal_id": "ABC1234",
                 "serial_number": "ABC1234", "vehicle_plate": "ABC-123"},
                {"terminal_id": "SIM-2", "internal_device_id": second_uuid,
                 "manufacturer": "STREAMAX", "vendor_terminal_id": "ABC1234",
                 "serial_number": "ABC1234", "vehicle_plate": "ABC-123"},
            ])
            first = await ENDPOINTS["_get_or_create_dvr_identity"](
                db, first_uuid, now, None,
            )
            second = await ENDPOINTS["_get_or_create_dvr_identity"](
                db, second_uuid, now, None,
            )
            assert first["_id"] != second["_id"]
            assert first["dvr_id"] != second["dvr_id"]
            assert await db.avs_ia_devices.count_documents({}) == 2
        finally:
            await client.drop_database(db.name)
            client.close()
    _run(scenario())
