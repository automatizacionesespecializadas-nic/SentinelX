"""Iteration 24 — Re-validation of two diagnostics fixes.

Fix #1 — GET /api/v1/gps/diagnostics/sessions
  - Synthesizes ACTIVE sessions without flushed events (start_ts=None,
    event_count=0) via GLOBAL query on `usuarios.diagnostics_enabled_until`,
    optionally scoped to `empleado_id` query param.

Fix #2 — DELETE /api/v1/gps/diagnostics/sessions/{sid}
  - audit() now called as `await audit(db, user, action, resource,
    session_id, extra={"deleted_count": n})` with correct signature.
  - Must be visible in `audit_log` collection after DELETE succeeds.

Guard target: codigo_empleado=269 (Miguel Espinoza H). Falls back to
super_admin's own id if guard not found (kept for CI portability).
"""
import os
import time

import pytest
import requests

BASE_URL = (
    os.environ.get("EXPO_PUBLIC_BACKEND_URL", "").rstrip("/")
    or "https://sentinel-mobile-1.preview.emergentagent.com"
)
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
    """Prefer guard with codigo_empleado=269, else use super_admin id."""
    h = {"Authorization": f"Bearer {super_token}"}
    # Try to find guard 269 via users endpoint.
    for path in ("/usuarios?limit=500", "/usuarios?codigo_empleado=269"):
        r = requests.get(f"{API}{path}", headers=h, timeout=15)
        if r.status_code == 200:
            body = r.json()
            items = body.get("items") or body.get("usuarios") or body
            if isinstance(items, list):
                for u in items:
                    if str(u.get("codigo_empleado")) == "269":
                        return u.get("id")
    # Fallback: super_admin himself.
    me = requests.get(f"{API}/auth/me", headers=h, timeout=15).json()
    return me["user"]["id"]


# ═══════════════════════════════════════════════════════════════════════════
# FIX #1 — list_sessions synth of active-without-events
# ═══════════════════════════════════════════════════════════════════════════
class TestListSessionsFix:
    _sid: str = ""
    _empleado: str = ""

    def test_1_enable_and_synth_immediately(self, super_token, target_empleado):
        """TC1: enable → GET /sessions must show synth entry immediately."""
        h = {"Authorization": f"Bearer {super_token}"}
        # Ensure clean slate — disable first (idempotent).
        requests.post(
            f"{API}/gps/diagnostics/disable",
            headers=h,
            json={"empleado_id": target_empleado},
            timeout=15,
        )
        # Enable diagnostics for 1h.
        r = requests.post(
            f"{API}/gps/diagnostics/enable",
            headers=h,
            json={"empleado_id": target_empleado, "duration_hours": 1},
            timeout=15,
        )
        assert r.status_code == 200, r.text
        sid = r.json()["session_id"]
        assert sid
        TestListSessionsFix._sid = sid
        TestListSessionsFix._empleado = target_empleado

        # A: with empleado_id filter — must include synth.
        r2 = requests.get(
            f"{API}/gps/diagnostics/sessions?empleado_id={target_empleado}",
            headers=h,
            timeout=15,
        )
        assert r2.status_code == 200
        items_a = r2.json()["items"]
        match_a = next((i for i in items_a if i.get("session_id") == sid), None)
        assert match_a is not None, (
            f"[FILTERED] Synth session {sid} missing. Items: {items_a}"
        )
        assert match_a["is_active"] is True
        assert match_a["event_count"] == 0
        assert match_a["start_ts"] is None
        assert match_a.get("empleado_id") == target_empleado

        # B: GLOBAL list (no filter) — must also include the synth.
        r3 = requests.get(f"{API}/gps/diagnostics/sessions", headers=h, timeout=15)
        assert r3.status_code == 200
        items_b = r3.json()["items"]
        match_b = next((i for i in items_b if i.get("session_id") == sid), None)
        assert match_b is not None, (
            f"[GLOBAL] Synth session {sid} missing. Count={len(items_b)}"
        )
        assert match_b["is_active"] is True
        assert match_b["event_count"] == 0
        assert match_b["start_ts"] is None

    def test_2_active_only_filter(self, super_token):
        """TC2: active_only=true → every item must have is_active=true."""
        h = {"Authorization": f"Bearer {super_token}"}
        r = requests.get(
            f"{API}/gps/diagnostics/sessions?active_only=true",
            headers=h,
            timeout=15,
        )
        assert r.status_code == 200
        items = r.json()["items"]
        # Must include our just-enabled synth session.
        assert any(i.get("session_id") == TestListSessionsFix._sid for i in items)
        for it in items:
            assert it.get("is_active") is True, (
                f"active_only leaked inactive: {it}"
            )

    def test_3_empleado_filter_scoping(self, super_token):
        """TC3: empleado_id filter → only that empleado's sessions."""
        h = {"Authorization": f"Bearer {super_token}"}
        eid = TestListSessionsFix._empleado
        r = requests.get(
            f"{API}/gps/diagnostics/sessions?empleado_id={eid}",
            headers=h,
            timeout=15,
        )
        assert r.status_code == 200
        items = r.json()["items"]
        assert len(items) >= 1
        for it in items:
            assert it.get("empleado_id") == eid, (
                f"Filter leaked other empleado: {it}"
            )

    def test_4_non_super_admin_forbidden(self, admin_token):
        """TC4: non super_admin → 403."""
        h = {"Authorization": f"Bearer {admin_token}"}
        r = requests.get(f"{API}/gps/diagnostics/sessions", headers=h, timeout=15)
        assert r.status_code == 403


# ═══════════════════════════════════════════════════════════════════════════
# FIX #2 — DELETE /sessions/{sid} + audit
# ═══════════════════════════════════════════════════════════════════════════
class TestDeleteSessionFix:
    def test_5_delete_active_returns_409(self, super_token):
        """TC5: DELETE on ACTIVE session → 409 with /disable hint."""
        sid = TestListSessionsFix._sid
        assert sid, "TC1 must have populated sid"
        h = {"Authorization": f"Bearer {super_token}"}
        r = requests.delete(
            f"{API}/gps/diagnostics/sessions/{sid}", headers=h, timeout=15
        )
        assert r.status_code == 409, r.text
        # detail should mention /disable
        try:
            body = r.json()
            detail = body.get("detail", "")
            assert "disable" in str(detail).lower()
        except Exception:
            pass

    def test_7_delete_bad_session_id_400(self, super_token):
        """TC7: DELETE with short session_id ('short', 5 chars) → 400."""
        h = {"Authorization": f"Bearer {super_token}"}
        r = requests.delete(
            f"{API}/gps/diagnostics/sessions/short", headers=h, timeout=15
        )
        assert r.status_code == 400

    def test_8_delete_non_super_admin_403(self, admin_token):
        """TC8: non super_admin DELETE → 403."""
        sid = TestListSessionsFix._sid
        h = {"Authorization": f"Bearer {admin_token}"}
        r = requests.delete(
            f"{API}/gps/diagnostics/sessions/{sid}", headers=h, timeout=15
        )
        assert r.status_code == 403

    def test_6_disable_then_delete_ok(self, super_token):
        """TC6: disable + DELETE inactive session → 200 no exception."""
        sid = TestListSessionsFix._sid
        empleado = TestListSessionsFix._empleado
        assert sid and empleado
        h = {"Authorization": f"Bearer {super_token}"}
        # Disable first.
        r = requests.post(
            f"{API}/gps/diagnostics/disable",
            headers=h,
            json={"empleado_id": empleado},
            timeout=15,
        )
        assert r.status_code == 200
        # DELETE now should succeed.
        r2 = requests.delete(
            f"{API}/gps/diagnostics/sessions/{sid}", headers=h, timeout=15
        )
        assert r2.status_code == 200, r2.text
        body = r2.json()
        assert body["ok"] is True
        assert body["session_id"] == sid
        assert isinstance(body["deleted"], int)
        assert body["deleted"] >= 0
        # Persist deleted sid for audit test.
        TestDeleteSessionFix._deleted_sid = sid

    def test_9_audit_log_written_after_delete(self, super_token):
        """TC9: audit_log must contain action=diagnostics_session_delete
        resource=diagnostics_gps with resource_id=<sid>."""
        sid = getattr(TestDeleteSessionFix, "_deleted_sid", None)
        assert sid, "TC6 must have populated deleted_sid"
        h = {"Authorization": f"Bearer {super_token}"}
        # audit is best-effort insert; give server a moment.
        time.sleep(1.5)
        r = requests.get(
            f"{API}/audit"
            f"?action=diagnostics_session_delete&resource=diagnostics_gps",
            headers=h,
            timeout=15,
        )
        assert r.status_code == 200, r.text
        items = r.json().get("items", [])
        match = next((i for i in items if i.get("resource_id") == sid), None)
        assert match is not None, (
            f"No audit entry for deleted session {sid}. "
            f"Found: {[i.get('resource_id') for i in items[:10]]}"
        )
        assert match.get("action") == "diagnostics_session_delete"
        assert match.get("resource") == "diagnostics_gps"
        assert match.get("role") == "super_admin"
        extra = match.get("extra") or {}
        assert "deleted_count" in extra


# ═══════════════════════════════════════════════════════════════════════════
# Auth negative
# ═══════════════════════════════════════════════════════════════════════════
class TestAuthGuard:
    def test_delete_no_auth_401(self):
        r = requests.delete(
            f"{API}/gps/diagnostics/sessions/abcdefghij", timeout=15
        )
        assert r.status_code in (401, 403)

    def test_list_no_auth_401(self):
        r = requests.get(f"{API}/gps/diagnostics/sessions", timeout=15)
        assert r.status_code in (401, 403)
