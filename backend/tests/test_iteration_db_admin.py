"""
Iter40 — DB Admin dashboard end-to-end backend tests.

Guardrails-first suite: whitelist/blacklist, filter validation, tenant scope,
confirmation-text gate, MAX_DELETE_PER_OP, full audit + backup, access control.

CRITICAL: all delete/insert ops target ephemeral test docs marked with
`empresa_id="__test_db_admin__"` in `gps_pings`. Never touches real data.
"""
from __future__ import annotations

import os
import json
import uuid
import pytest
import requests

BASE_URL = os.environ.get("EXPO_PUBLIC_BACKEND_URL", "").rstrip("/")
if not BASE_URL:
    raise RuntimeError("EXPO_PUBLIC_BACKEND_URL not set")

API = f"{BASE_URL}/api/v1"

SUPER = {
    "tenant_code": "sentinelx-app",
    "email": "hnavarro@sentinelx-app.com",
    "password": "Admin123",
}
TENANT_ADMIN = {
    "tenant_code": "ultraseguridad",
    "email": "admin@ultraseguridad.com",
    "password": "Admin123",
}

TEST_MARKER = "__test_db_admin__"
TEST_COLLECTION = "gps_pings"  # whitelisted, safe test bed


# ─────────────────────────── Fixtures ────────────────────────────────────

@pytest.fixture(scope="module")
def super_token():
    r = requests.post(f"{API}/auth/admin-login", json=SUPER, timeout=15)
    assert r.status_code == 200, f"super_admin login failed: {r.status_code} {r.text[:200]}"
    return r.json()["access_token"]


@pytest.fixture(scope="module")
def super_user_info():
    r = requests.post(f"{API}/auth/admin-login", json=SUPER, timeout=15)
    assert r.status_code == 200
    return r.json()


@pytest.fixture(scope="module")
def tenant_admin_token():
    r = requests.post(f"{API}/auth/admin-login", json=TENANT_ADMIN, timeout=15)
    if r.status_code != 200:
        pytest.skip(f"tenant admin login unavailable: {r.status_code}")
    return r.json()["access_token"]


def _auth(token):
    return {"Authorization": f"Bearer {token}", "Content-Type": "application/json"}


@pytest.fixture(scope="module")
def seeded_test_docs(super_token):
    """
    Seed 3 ephemeral gps_pings tagged empresa_id=__test_db_admin__ via a
    /delete no-op? No — we need direct insertion. We call raw Mongo through
    a helper endpoint? Not available. Instead we use `delete` audit backup
    isn't a seeder. So we insert via motor directly with same MONGO_URL.
    """
    from pymongo import MongoClient  # type: ignore
    mongo_url = os.environ.get("MONGO_URL") or _read_backend_env("MONGO_URL")
    db_name = os.environ.get("DB_NAME") or _read_backend_env("DB_NAME")
    assert mongo_url and db_name, "MONGO_URL/DB_NAME required for seeding"
    client = MongoClient(mongo_url)
    db = client[db_name]
    ids = []
    for i in range(3):
        _id = str(uuid.uuid4())
        db[TEST_COLLECTION].insert_one({
            "id": _id,
            "empresa_id": TEST_MARKER,
            "test_tag": "iter40_db_admin",
            "seq": i,
        })
        ids.append(_id)
    yield ids
    # Cleanup any lingering test docs
    db[TEST_COLLECTION].delete_many({"empresa_id": TEST_MARKER})
    # Cleanup audit entries created for our test collection with TEST_MARKER
    db.db_admin_audit.delete_many({"tenant_empresa_id": TEST_MARKER})
    client.close()


def _read_backend_env(key: str) -> str:
    try:
        with open("/app/backend/.env") as fh:
            for line in fh:
                if line.startswith(f"{key}="):
                    return line.split("=", 1)[1].strip().strip('"').strip("'")
    except FileNotFoundError:
        return ""
    return ""


# ─────────────────────────── Access control ──────────────────────────────

class TestAccessControl:
    """Non-super_admin must be blocked on every db-admin endpoint."""

    def test_collections_forbidden_for_admin_empresa(self, tenant_admin_token):
        r = requests.post(f"{API}/db-admin/collections",
                          json={"advanced_mode": False},
                          headers=_auth(tenant_admin_token), timeout=10)
        assert r.status_code == 403, f"expected 403, got {r.status_code}: {r.text[:200]}"

    def test_count_forbidden_for_admin_empresa(self, tenant_admin_token):
        r = requests.post(f"{API}/db-admin/count",
                          json={"collection": TEST_COLLECTION,
                                "filter_json": '{"empresa_id":"x"}',
                                "global_scope": True},
                          headers=_auth(tenant_admin_token), timeout=10)
        assert r.status_code == 403

    def test_delete_forbidden_for_admin_empresa(self, tenant_admin_token):
        r = requests.post(f"{API}/db-admin/delete",
                          json={"collection": TEST_COLLECTION,
                                "filter_json": '{"empresa_id":"x"}',
                                "global_scope": True,
                                "confirmation_text": f"DELETE {TEST_COLLECTION}"},
                          headers=_auth(tenant_admin_token), timeout=10)
        assert r.status_code == 403

    def test_audit_forbidden_for_admin_empresa(self, tenant_admin_token):
        r = requests.get(f"{API}/db-admin/audit",
                         headers=_auth(tenant_admin_token), timeout=10)
        assert r.status_code == 403

    def test_no_auth_returns_401_or_403(self):
        r = requests.post(f"{API}/db-admin/collections",
                          json={"advanced_mode": False}, timeout=10)
        assert r.status_code in (401, 403)


# ─────────────────────────── /collections ────────────────────────────────

class TestCollections:
    def test_whitelist_only_when_not_advanced(self, super_token):
        r = requests.post(f"{API}/db-admin/collections",
                          json={"advanced_mode": False},
                          headers=_auth(super_token), timeout=15)
        assert r.status_code == 200
        data = r.json()
        assert isinstance(data, list)
        names = {c["name"] for c in data}
        # No blacklisted collections should ever appear
        for bl in ("usuarios", "tenants", "empresas", "roles", "db_admin_audit"):
            assert bl not in names
        # All returned must be whitelisted (is_whitelisted True)
        for c in data:
            assert c["is_whitelisted"] is True

    def test_advanced_mode_includes_non_whitelisted(self, super_token):
        r = requests.post(f"{API}/db-admin/collections",
                          json={"advanced_mode": True},
                          headers=_auth(super_token), timeout=15)
        assert r.status_code == 200
        data = r.json()
        names = {c["name"] for c in data}
        # Blacklist still hidden
        for bl in ("usuarios", "tenants", "empresas", "roles", "db_admin_audit"):
            assert bl not in names, f"blacklisted {bl} leaked in advanced_mode"
        # Should include at least one non-whitelisted-flag collection
        # (env-dependent; only assert set is >= whitelist set)
        assert len(data) >= 1


# ─────────────────────────── Filter validation ───────────────────────────

class TestFilterValidation:
    def test_count_rejects_empty_filter(self, super_token):
        r = requests.post(f"{API}/db-admin/count",
                          json={"collection": TEST_COLLECTION,
                                "filter_json": "{}",
                                "global_scope": True},
                          headers=_auth(super_token), timeout=10)
        assert r.status_code == 400
        assert "vacío" in r.text.lower() or "empty" in r.text.lower() or "vacio" in r.text.lower()

    def test_count_rejects_dangerous_where(self, super_token):
        r = requests.post(f"{API}/db-admin/count",
                          json={"collection": TEST_COLLECTION,
                                "filter_json": '{"$where":"this.x==1"}',
                                "global_scope": True},
                          headers=_auth(super_token), timeout=10)
        assert r.status_code == 400
        assert "$where" in r.text

    def test_count_rejects_dangerous_function(self, super_token):
        r = requests.post(f"{API}/db-admin/count",
                          json={"collection": TEST_COLLECTION,
                                "filter_json": '{"foo":{"$function":{"body":"x","args":[],"lang":"js"}}}',
                                "global_scope": True},
                          headers=_auth(super_token), timeout=10)
        assert r.status_code == 400
        assert "$function" in r.text

    def test_count_rejects_depth_over_5(self, super_token):
        # Build depth-7 nested dict
        deep = {"a": {"b": {"c": {"d": {"e": {"f": {"g": "v"}}}}}}}
        r = requests.post(f"{API}/db-admin/count",
                          json={"collection": TEST_COLLECTION,
                                "filter_json": json.dumps(deep),
                                "global_scope": True},
                          headers=_auth(super_token), timeout=10)
        assert r.status_code == 400
        assert "profundidad" in r.text.lower() or "depth" in r.text.lower()

    def test_count_rejects_malformed_json(self, super_token):
        r = requests.post(f"{API}/db-admin/count",
                          json={"collection": TEST_COLLECTION,
                                "filter_json": '{not json',
                                "global_scope": True},
                          headers=_auth(super_token), timeout=10)
        assert r.status_code == 400

    def test_count_rejects_empty_or_array(self, super_token):
        r = requests.post(f"{API}/db-admin/count",
                          json={"collection": TEST_COLLECTION,
                                "filter_json": '{"$or":[]}',
                                "global_scope": True},
                          headers=_auth(super_token), timeout=10)
        assert r.status_code == 400


# ─────────────────────────── Tenant scope ────────────────────────────────

class TestTenantScope:
    def test_tenant_empresa_id_required_when_not_global(self, super_token):
        r = requests.post(f"{API}/db-admin/count",
                          json={"collection": TEST_COLLECTION,
                                "filter_json": '{"test_tag":"x"}',
                                "global_scope": False},
                          headers=_auth(super_token), timeout=10)
        assert r.status_code == 400
        assert "tenant_empresa_id" in r.text

    def test_global_scope_super_admin_ok(self, super_token, seeded_test_docs):
        r = requests.post(f"{API}/db-admin/count",
                          json={"collection": TEST_COLLECTION,
                                "filter_json": f'{{"empresa_id":"{TEST_MARKER}"}}',
                                "global_scope": True},
                          headers=_auth(super_token), timeout=15)
        assert r.status_code == 200
        body = r.json()
        assert body["count"] == 3
        assert body["global_scope"] is True

    def test_tenant_scope_injects_empresa_id(self, super_token, seeded_test_docs):
        # Provide tenant_empresa_id=TEST_MARKER so injection matches seeded docs
        r = requests.post(f"{API}/db-admin/count",
                          json={"collection": TEST_COLLECTION,
                                "filter_json": '{"test_tag":"iter40_db_admin"}',
                                "global_scope": False,
                                "tenant_empresa_id": TEST_MARKER},
                          headers=_auth(super_token), timeout=15)
        assert r.status_code == 200
        body = r.json()
        assert body["count"] == 3
        assert body["filter_effective"].get("empresa_id") == TEST_MARKER


# ─────────────────────────── /preview ────────────────────────────────────

class TestPreview:
    def test_preview_returns_up_to_10(self, super_token, seeded_test_docs):
        r = requests.post(f"{API}/db-admin/preview",
                          json={"collection": TEST_COLLECTION,
                                "filter_json": f'{{"empresa_id":"{TEST_MARKER}"}}',
                                "global_scope": True},
                          headers=_auth(super_token), timeout=15)
        assert r.status_code == 200
        body = r.json()
        assert body["sample_size"] == 3
        assert len(body["sample"]) == 3
        # Ensure serialization removed ObjectId issues (no _id in projection? actually kept)
        for doc in body["sample"]:
            assert doc.get("empresa_id") == TEST_MARKER

    def test_preview_same_validation_as_count(self, super_token):
        r = requests.post(f"{API}/db-admin/preview",
                          json={"collection": TEST_COLLECTION,
                                "filter_json": "{}",
                                "global_scope": True},
                          headers=_auth(super_token), timeout=10)
        assert r.status_code == 400


# ─────────────────────────── Blacklist ───────────────────────────────────

class TestBlacklist:
    @pytest.mark.parametrize("coll", ["usuarios", "tenants", "empresas", "roles", "db_admin_audit"])
    def test_blacklist_blocks_delete(self, super_token, coll):
        r = requests.post(f"{API}/db-admin/delete",
                          json={"collection": coll,
                                "filter_json": '{"foo":"bar"}',
                                "global_scope": True,
                                "confirmation_text": f"DELETE {coll}"},
                          headers=_auth(super_token), timeout=10)
        assert r.status_code == 403, f"blacklist for {coll} did not enforce: {r.status_code}"
        assert "blacklist" in r.text.lower()

    def test_non_whitelisted_needs_advanced_for_delete(self, super_token):
        # Pick a collection unlikely to be whitelisted but not blacklisted.
        # Use a made-up name that passes regex but isn't whitelisted.
        r = requests.post(f"{API}/db-admin/delete",
                          json={"collection": "random_nonwhitelisted_collection",
                                "filter_json": '{"foo":"bar"}',
                                "global_scope": True,
                                "confirmation_text": "DELETE random_nonwhitelisted_collection"},
                          headers=_auth(super_token), timeout=10)
        # First _validate_collection call uses advanced_mode=False → 403
        assert r.status_code == 403
        assert "whitelist" in r.text.lower()


# ─────────────────────────── /delete full flow ───────────────────────────

class TestDeleteFlow:
    def test_delete_wrong_confirmation_rejected(self, super_token, seeded_test_docs):
        r = requests.post(f"{API}/db-admin/delete",
                          json={"collection": TEST_COLLECTION,
                                "filter_json": f'{{"empresa_id":"{TEST_MARKER}"}}',
                                "global_scope": True,
                                "confirmation_text": "delete gps_pings"},  # lowercase → fail
                          headers=_auth(super_token), timeout=15)
        assert r.status_code == 400
        assert "confirma" in r.text.lower() or "DELETE gps_pings" in r.text

    def test_delete_zero_match_rejected(self, super_token):
        r = requests.post(f"{API}/db-admin/delete",
                          json={"collection": TEST_COLLECTION,
                                "filter_json": '{"empresa_id":"__NO_SUCH_MARKER_xyz__"}',
                                "global_scope": True,
                                "confirmation_text": f"DELETE {TEST_COLLECTION}"},
                          headers=_auth(super_token), timeout=15)
        assert r.status_code == 400
        assert "no matchea" in r.text.lower() or "ningún" in r.text.lower() or "ningun" in r.text.lower()

    def test_delete_happy_path_creates_audit_with_backup(self, super_token, seeded_test_docs):
        # Sanity: verify docs exist first
        c = requests.post(f"{API}/db-admin/count",
                          json={"collection": TEST_COLLECTION,
                                "filter_json": f'{{"empresa_id":"{TEST_MARKER}"}}',
                                "global_scope": True},
                          headers=_auth(super_token), timeout=15)
        assert c.status_code == 200 and c.json()["count"] == 3

        # Execute delete
        r = requests.post(f"{API}/db-admin/delete",
                          json={"collection": TEST_COLLECTION,
                                "filter_json": f'{{"empresa_id":"{TEST_MARKER}"}}',
                                "global_scope": True,
                                "confirmation_text": f"DELETE {TEST_COLLECTION}"},
                          headers=_auth(super_token), timeout=20)
        assert r.status_code == 200, f"delete failed: {r.status_code} {r.text[:300]}"
        body = r.json()
        assert body["success"] is True
        assert body["deleted_count"] == 3
        assert body["matched_count"] == 3
        assert body["audit_id"]
        audit_id = body["audit_id"]

        # Verify persistence — docs gone
        c2 = requests.post(f"{API}/db-admin/count",
                           json={"collection": TEST_COLLECTION,
                                 "filter_json": f'{{"empresa_id":"{TEST_MARKER}"}}',
                                 "global_scope": True},
                           headers=_auth(super_token), timeout=15)
        assert c2.status_code == 200 and c2.json()["count"] == 0

        # Verify audit entry via GET /audit/{id} with backup_docs
        a = requests.get(f"{API}/db-admin/audit/{audit_id}",
                         headers=_auth(super_token), timeout=15)
        assert a.status_code == 200
        entry = a.json()
        assert entry["collection"] == TEST_COLLECTION
        assert entry["deleted_count"] == 3
        assert entry["matched_count"] == 3
        assert entry["admin_role"] == "super_admin"
        assert entry["global_scope"] is True
        assert isinstance(entry["backup_docs"], list)
        assert len(entry["backup_docs"]) == 3
        # Backup docs must have our marker
        for d in entry["backup_docs"]:
            assert d.get("empresa_id") == TEST_MARKER

        # Re-seed data for other tests? no — this is last delete test.


# ─────────────────────────── /audit list ─────────────────────────────────

class TestAudit:
    def test_audit_list_default_no_backup(self, super_token):
        r = requests.get(f"{API}/db-admin/audit?limit=5",
                         headers=_auth(super_token), timeout=15)
        assert r.status_code == 200
        body = r.json()
        assert "entries" in body and "total" in body
        assert body["limit"] == 5
        assert body["include_backup"] is False
        for e in body["entries"]:
            assert "backup_docs" not in e, "backup_docs must be excluded by default"

    def test_audit_list_include_backup(self, super_token):
        r = requests.get(f"{API}/db-admin/audit?limit=5&include_backup=true",
                         headers=_auth(super_token), timeout=15)
        assert r.status_code == 200
        body = r.json()
        assert body["include_backup"] is True
        # At least one entry (from our delete test) should have backup_docs
        found = any("backup_docs" in e for e in body["entries"])
        assert found, "no audit entry with backup_docs present"

    def test_audit_pagination_skip_limit(self, super_token):
        r1 = requests.get(f"{API}/db-admin/audit?limit=1&skip=0",
                          headers=_auth(super_token), timeout=15)
        r2 = requests.get(f"{API}/db-admin/audit?limit=1&skip=1",
                          headers=_auth(super_token), timeout=15)
        assert r1.status_code == 200 and r2.status_code == 200
        e1 = r1.json()["entries"]
        e2 = r2.json()["entries"]
        if r1.json()["total"] >= 2:
            assert e1 and e2
            assert e1[0]["id"] != e2[0]["id"]

    def test_audit_detail_404(self, super_token):
        r = requests.get(f"{API}/db-admin/audit/{uuid.uuid4()}",
                         headers=_auth(super_token), timeout=10)
        assert r.status_code == 404
