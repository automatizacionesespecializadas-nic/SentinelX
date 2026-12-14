"""Behavioral tests for the standalone command dispatch identity gate."""
import ast
import asyncio
import logging
from datetime import datetime, timezone
from pathlib import Path

import pytest
from bson import ObjectId


STANDALONE_FILE = Path(__file__).resolve().parents[1] / "avs_ia_standalone.py"


def _load_dispatcher():
    tree = ast.parse(STANDALONE_FILE.read_text(encoding="utf-8"), filename=str(STANDALONE_FILE))
    nodes = [
        node for node in tree.body
        if isinstance(node, ast.AsyncFunctionDef) and node.name == "_process_pending_doc"
    ]
    assert len(nodes) == 1
    namespace = {
        "datetime": datetime,
        "timezone": timezone,
        "log": logging.getLogger("dispatch-identity-tests"),
        "_utcnow": lambda: datetime.now(timezone.utc),
    }
    exec(compile(ast.Module(body=nodes, type_ignores=[]), str(STANDALONE_FILE), "exec"), namespace)
    return namespace["_process_pending_doc"]


PROCESS_PENDING = _load_dispatcher()


class FakeCollection:
    def __init__(self, database=None, document=None):
        self.database = database
        self.document = document
        self.updates = []

    async def find_one(self, query, projection=None):
        if self.document is None:
            return None
        if "_id" in query and str(query["_id"]) != str(self.document.get("_id")):
            return None
        return self.document

    async def update_one(self, query, update):
        self.updates.append((query, update))
        return type("Result", (), {"matched_count": 1, "modified_count": 1})()


class FakeDB:
    def __init__(self, terminal, alert=None):
        self.collections = {
            "avs_ia_terminals": FakeCollection(document=terminal),
            "avs_ia_alertas": FakeCollection(document=alert),
        }

    def __getitem__(self, name):
        return self.collections[name]


def _run_case(command_uuid, terminal_uuid, alert_uuid=None, with_alert=False):
    async def scenario():
        alert_id = ObjectId()
        terminal = {
            "internal_device_id": terminal_uuid,
            "assignment_status": "assigned",
            "tenant_id": "tenant-A",
            "empresa_id": "tenant-A",
            "deleted_at": None,
        }
        alert = None
        params = {}
        if with_alert:
            alert = {
                "_id": alert_id,
                "internal_device_id": alert_uuid,
                "tenant_id": "tenant-A",
                "empresa_id": "tenant-A",
            }
            params["alert_id"] = str(alert_id)
        db = FakeDB(terminal, alert)
        pending = FakeCollection(database=db)
        doc = {
            "_id": ObjectId(),
            "terminal_id": "89505303105485168716",
            "internal_device_id": command_uuid,
            "cmd": "capture_photo",
            "params": params,
            "status": "pending",
        }
        await PROCESS_PENDING(pending, doc)
        assert pending.updates
        update = pending.updates[-1][1]["$set"]
        assert update["status"] == "cancelled"
        return update["cancel_reason"]

    return asyncio.run(scenario())


def test_command_from_previous_dvr_uuid_is_cancelled():
    assert _run_case("old-uuid", "new-uuid") == "stale_internal_device_id"


def test_command_without_uuid_is_cancelled():
    assert _run_case(None, "current-uuid") == "command_missing_internal_device_id"


def test_command_linked_to_previous_identity_alert_is_cancelled():
    assert _run_case(
        "current-uuid", "current-uuid", alert_uuid="previous-uuid", with_alert=True
    ) == "linked_alert_belongs_to_previous_identity"


def test_command_linked_to_alert_without_uuid_is_cancelled():
    assert _run_case(
        "current-uuid", "current-uuid", alert_uuid=None, with_alert=True
    ) == "linked_alert_identity_unverified"
