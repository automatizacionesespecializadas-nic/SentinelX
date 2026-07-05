"""Iteration 23 — Diagnostics sessions: list synth + DELETE endpoint.

Covers:
  - B1: list_sessions synthesizes ACTIVE sessions without flushed events.
  - B2: DELETE /gps/diagnostics/sessions/{sid} — super_admin only, 409 if active.
  - B4: api.delete<T>(path) generic method (frontend contract — verified via grep).
"""
import os
import pytest
import requests

BASE_URL = os.environ.get("EXPO_PUBLIC_BACKEND_URL", "").rstrip("/") or \
    "https://sentinel-mobile-1.preview.emergentagent.com"
API = f"{BASE_URL}/api/v1"


# ────────────── fixtures ──────────────
@pytest.fixture(scope="module")
def super_token():
    r = requests.post(
        f"{API}/auth/admin-login",
        json={
            "tenant_code": "sentinelx-app",
            "email": "hnavarro@sentinelx-app.com",
            "password": "Admin123",
        },
        timeout=15,
    )
    assert r.status_code == 200, r.text
    return r.json()["access_token"]


@pytest.fixture(scope="module")
def admin_token():
    r = requests.post(
        f"{API}/auth/admin-login",
        json={
            "tenant_code": "ultraseguridad",
            "email": "admin@ultraseguridad.com",
            "password": "Admin123",
        },
        timeout=15,
    )
    assert r.status_code == 200, r.text
    return r.json()["access_token"]


@pytest.fixture(scope="module")
def target_empleado(super_token):
    """Use super_admin doc itself as target (always exists, no side-effects)."""
    h = {"Authorization": f"Bearer {super_token}"}
    me = requests.get(f"{API}/auth/me", headers=h, timeout=15).json()
    return me["user"]["id"]


# ────────────── Regression: existing diagnostics endpoints ──────────────
class TestDiagnosticsRegression:
    def test_list_sessions_ok(self, super_token):
        h = {"Authorization": f"Bearer {super_token}"}
        r = requests.get(f"{API}/gps/diagnostics/sessions", headers=h, timeout=15)
        assert r.status_code == 200
        body = r.json()
        assert "items" in body and "count" in body
        assert isinstance(body["items"], list)

    def test_list_sessions_forbidden_non_super(self, admin_token):
        h = {"Authorization": f"Bearer {admin_token}"}
        r = requests.get(f"{API}/gps/diagnostics/sessions", headers=h, timeout=15)
        assert r.status_code == 403

    def test_my_status_any_role(self, admin_token):
        h = {"Authorization": f"Bearer {admin_token}"}
        r = requests.get(f"{API}/gps/diagnostics/my-status", headers=h, timeout=15)
        assert r.status_code == 200
        assert "is_active" in r.json()


# ────────────── B1: synth of active-without-events ──────────────
class TestActiveSessionSynth:
    def test_enable_creates_synthetic_session_entry(self, super_token, target_empleado):
        h = {"Authorization": f"Bearer {super_token}"}
        # Enable diagnostics for 1h
        r = requests.post(
            f"{API}/gps/diagnostics/enable",
            headers=h,
            json={"empleado_id": target_empleado, "duration_hours": 1},
            timeout=15,
        )
        assert r.status_code == 200, r.text
        sid = r.json()["session_id"]
        assert sid

        # List sessions — active-without-events must appear synthesized
        r = requests.get(
            f"{API}/gps/diagnostics/sessions?empleado_id={target_empleado}",
            headers=h,
            timeout=15,
        )
        assert r.status_code == 200
        items = r.json()["items"]
        match = next((i for i in items if i.get("session_id") == sid), None)
        assert match is not None, f"Synth session {sid} not in list: {items}"
        # Contract: start_ts=None, event_count=0, is_active=True
        assert match["is_active"] is True
        assert match["event_count"] == 0
        assert match["start_ts"] is None

        # Store for next tests via module attr
        TestActiveSessionSynth._sid = sid
        TestActiveSessionSynth._empleado = target_empleado

    def test_delete_active_returns_409(self, super_token):
        sid = getattr(TestActiveSessionSynth, "_sid", None)
        assert sid, "prev test must run first"
        h = {"Authorization": f"Bearer {super_token}"}
        r = requests.delete(f"{API}/gps/diagnostics/sessions/{sid}", headers=h, timeout=15)
        assert r.status_code == 409, r.text

    def test_delete_non_super_returns_403(self, admin_token):
        sid = getattr(TestActiveSessionSynth, "_sid", None)
        assert sid
        h = {"Authorization": f"Bearer {admin_token}"}
        r = requests.delete(f"{API}/gps/diagnostics/sessions/{sid}", headers=h, timeout=15)
        assert r.status_code == 403

    def test_disable_then_delete_ok(self, super_token):
        sid = getattr(TestActiveSessionSynth, "_sid", None)
        empleado = getattr(TestActiveSessionSynth, "_empleado", None)
        assert sid and empleado
        h = {"Authorization": f"Bearer {super_token}"}
        # Disable first
        r = requests.post(
            f"{API}/gps/diagnostics/disable",
            headers=h,
            json={"empleado_id": empleado},
            timeout=15,
        )
        assert r.status_code == 200
        # Now DELETE should succeed
        r = requests.delete(f"{API}/gps/diagnostics/sessions/{sid}", headers=h, timeout=15)
        assert r.status_code == 200, r.text
        body = r.json()
        assert body["ok"] is True
        assert body["session_id"] == sid
        assert isinstance(body["deleted"], int)
        assert body["deleted"] >= 0

    def test_delete_bad_session_id_400(self, super_token):
        h = {"Authorization": f"Bearer {super_token}"}
        r = requests.delete(f"{API}/gps/diagnostics/sessions/short", headers=h, timeout=15)
        assert r.status_code == 400


# ────────────── DELETE requires auth ──────────────
class TestDeleteAuth:
    def test_delete_no_auth_401(self):
        r = requests.delete(f"{API}/gps/diagnostics/sessions/abcdefghij", timeout=15)
        assert r.status_code in (401, 403)
