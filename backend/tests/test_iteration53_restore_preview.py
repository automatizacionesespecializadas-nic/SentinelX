"""
Iter 53.5 — Backend E2E test for restore-preview pipeline.

Verifica que el flujo end-to-end del restore-preview funciona en sandbox
después de eliminar todas las llamadas a `listCollections` del pipeline
crítico (Iter 53.5). El pipeline ahora extrae la lista de colecciones
desde stderr de mongorestore.

Escenario:
  1. Login super admin.
  2. Listar backup targets → identificar 'sentinelx-local-test'.
  3. Listar backups en Drive del target.
  4. Escenario real del usuario: borrar 3 docs de audit_log en `sentinelx`.
  5. Crear preview → poll hasta status='ready' (max 3 min).
  6. Validar que audit_log tiene missing_in_prod >= 3.
  7. Apply recover_deleted sobre audit_log → totals.inserted >= 3.
  8. Verificar que los docs reaparecen en `sentinelx.audit_log`.
  9. Cleanup: DELETE del preview → colecciones prefixed desaparecen.
"""
from __future__ import annotations

import os
import time

import pytest
import requests
from pymongo import MongoClient

BASE_URL = os.environ["EXPO_PUBLIC_BACKEND_URL"].rstrip("/")
MONGO_URL = os.environ.get("MONGO_URL", "mongodb://localhost:27017")
DB_NAME = os.environ.get("DB_NAME", "sentinelx")

SUPER_TENANT = "sentinelx-app"
SUPER_EMAIL = "hnavarro@sentinelx-app.com"
SUPER_PASSWORD = "Admin123"

TARGET_SLUG = "sentinelx-local-test"


# ─────────────────────────────────────────────────────────────────────
# Shared fixtures
# ─────────────────────────────────────────────────────────────────────
@pytest.fixture(scope="module")
def api():
    s = requests.Session()
    s.headers.update({"Content-Type": "application/json"})
    return s


@pytest.fixture(scope="module")
def token(api):
    r = api.post(
        f"{BASE_URL}/api/v1/auth/admin-login",
        json={
            "tenant_code": SUPER_TENANT,
            "email": SUPER_EMAIL,
            "password": SUPER_PASSWORD,
        },
    )
    assert r.status_code == 200, f"admin-login failed: {r.status_code} {r.text}"
    data = r.json()
    tok = data.get("access_token") or data.get("token")
    assert tok, f"no token in response: {data}"
    api.headers.update({"Authorization": f"Bearer {tok}"})
    return tok


@pytest.fixture(scope="module")
def mongo():
    return MongoClient(MONGO_URL)[DB_NAME]


@pytest.fixture(scope="module")
def state():
    """Shared state across tests within the module."""
    return {}


# ─────────────────────────────────────────────────────────────────────
# Tests
# ─────────────────────────────────────────────────────────────────────
class TestRestorePreviewFlow:

    def test_01_login(self, token):
        assert token

    def test_02_list_targets(self, api, token, state):
        r = api.get(f"{BASE_URL}/api/v1/db-admin/backups/targets")
        assert r.status_code == 200, f"{r.status_code}: {r.text}"
        data = r.json()
        targets = data.get("targets") if isinstance(data, dict) else data
        assert isinstance(targets, list), f"unexpected shape: {data}"
        match = [t for t in targets if t.get("name") == TARGET_SLUG]
        assert match, f"target {TARGET_SLUG!r} not found. targets={[t.get('name') for t in targets]}"
        state["target_id"] = match[0]["id"]

    def test_03_available_restores(self, api, token, state):
        tid = state["target_id"]
        r = api.get(f"{BASE_URL}/api/v1/db-admin/backups/targets/{tid}/available-restores")
        assert r.status_code == 200, f"{r.status_code}: {r.text}"
        data = r.json()
        backups = data.get("backups", [])
        assert backups, f"no backups available in Drive for target {tid}: {data}"
        # Pick most recent (list already ordered DESC per route docstring)
        first = backups[0]
        drive_id = first.get("id") or first.get("file_id") or first.get("drive_file_id")
        assert drive_id, f"backup entry missing id: {first}"
        state["drive_file_id"] = drive_id
        state["backup_name"] = first.get("name")

    def test_04_delete_3_audit_log_docs(self, mongo, state):
        """Escenario real: borra 3 docs para verificar diff detecta missing_in_prod."""
        # Pick 3 real docs to delete (not TEST_ ones so we can validate against backup)
        docs = list(mongo.audit_log.find({}, {"_id": 1}).sort("_id", 1).limit(3))
        assert len(docs) >= 3, f"need at least 3 audit_log docs, found {len(docs)}"
        ids_to_delete = [d["_id"] for d in docs]
        # Save the full docs so we can verify restoration
        full_docs = list(mongo.audit_log.find({"_id": {"$in": ids_to_delete}}))
        state["deleted_ids"] = ids_to_delete
        state["deleted_docs_before"] = full_docs
        res = mongo.audit_log.delete_many({"_id": {"$in": ids_to_delete}})
        assert res.deleted_count == 3, f"expected to delete 3, got {res.deleted_count}"
        # Sanity: no longer present
        remaining = mongo.audit_log.count_documents({"_id": {"$in": ids_to_delete}})
        assert remaining == 0

    def test_05_create_preview(self, api, token, state):
        tid = state["target_id"]
        r = api.post(
            f"{BASE_URL}/api/v1/db-admin/backups/targets/{tid}/restore-preview",
            json={"drive_file_id": state["drive_file_id"]},
        )
        assert r.status_code == 200, f"{r.status_code}: {r.text}"
        data = r.json()
        assert data.get("started") is True
        preview_id = data.get("preview_id")
        assert preview_id
        state["preview_id"] = preview_id

    def test_06_poll_preview_ready(self, api, token, state):
        pid = state["preview_id"]
        deadline = time.time() + 180  # 3 min
        last = None
        while time.time() < deadline:
            r = api.get(f"{BASE_URL}/api/v1/db-admin/backups/restore-preview/{pid}")
            assert r.status_code == 200, f"{r.status_code}: {r.text}"
            data = r.json()
            last = data
            status = data.get("status")
            if status == "ready":
                break
            if status == "failed":
                pytest.fail(f"preview failed: {data.get('error')}")
            time.sleep(4)
        else:
            pytest.fail(f"preview not ready in 3 min. last status={last.get('status') if last else 'n/a'} err={last.get('error') if last else ''}")

        # Validate structure
        assert last["status"] == "ready"
        coll_prefix = last.get("coll_prefix")
        assert coll_prefix and coll_prefix.startswith("__sxpreview_"), f"bad coll_prefix: {coll_prefix}"
        collections = last.get("collections") or []
        assert isinstance(collections, list) and len(collections) > 0, "empty collections list"
        totals = last.get("totals") or {}
        assert "missing_in_prod" in totals
        state["preview_result"] = last
        state["coll_prefix"] = coll_prefix

    def test_07_audit_log_missing_detected(self, state):
        """Diff debe detectar los 3 docs borrados en audit_log."""
        collections = state["preview_result"]["collections"]
        audit = next((c for c in collections if c["name"] == "audit_log"), None)
        assert audit is not None, f"audit_log not in preview collections: {[c['name'] for c in collections]}"
        assert audit["missing_in_prod"] >= 3, (
            f"expected missing_in_prod>=3, got {audit['missing_in_prod']} "
            f"(backup_count={audit['backup_count']}, prod_count={audit['prod_count']})"
        )

    def test_08_apply_recover_deleted(self, api, token, state):
        pid = state["preview_id"]
        r = api.post(
            f"{BASE_URL}/api/v1/db-admin/backups/restore-preview/{pid}/apply",
            json={
                "mode": "recover_deleted",
                "collections": ["audit_log"],
                "confirm": "APLICAR",
            },
        )
        assert r.status_code == 200, f"{r.status_code}: {r.text}"
        data = r.json()
        totals = data.get("totals") or {}
        assert totals.get("inserted", 0) >= 3, f"expected inserted>=3, got {totals}: {data}"
        state["apply_result"] = data

    def test_09_verify_docs_restored(self, mongo, state):
        ids = state["deleted_ids"]
        found = mongo.audit_log.count_documents({"_id": {"$in": ids}})
        assert found == 3, f"expected 3 restored docs, found {found}"

    def test_10_cleanup_deletes_preview(self, api, token, state, mongo):
        pid = state["preview_id"]
        r = api.delete(f"{BASE_URL}/api/v1/db-admin/backups/restore-preview/{pid}")
        assert r.status_code == 200, f"{r.status_code}: {r.text}"

        # Verify prefixed collections gone
        coll_prefix = state["coll_prefix"]
        remaining = [c for c in mongo.list_collection_names() if c.startswith(coll_prefix)]
        assert not remaining, f"preview prefixed collections still present: {remaining}"
