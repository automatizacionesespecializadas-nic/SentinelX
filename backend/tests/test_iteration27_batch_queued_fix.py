"""Iteration 27 — Validate the P0 fix on /api/v1/gps/ping/batch.

Fix under test (backend/realtime_routes.py line ~265):
    is_backfilled = ts_dt is not None and (_now_dt - ts_dt).total_seconds() > 30

I.e. `queued=True` ONLY when the ping is >30s old vs. server clock.
Previously the batch endpoint forced `queued=True` on every ping.

Coverage:
  Test A — Batch ping w/ RECENT ts (now)   → historial `queued=False`
  Test B — Batch ping w/ OLD ts (5 min ago)→ historial `queued=True`
  Test C — Singular /gps/ping regression (recent → False, old → True)
  Test D — Basic regression: /health, /auth/me, /gps/ping singular 200
"""
import os
import time
from datetime import datetime, timezone, timedelta
from typing import Optional

import pytest
import requests

BASE_URL = os.environ.get("EXPO_PUBLIC_BACKEND_URL", "").rstrip("/") or \
    "https://sentinel-mobile-1.preview.emergentagent.com"
API = f"{BASE_URL}/api/v1"

ADMIN_TENANT = "sentinelx-app"
ADMIN_EMAIL = "hnavarro@sentinelx-app.com"
ADMIN_PASS = "Admin123"


# ── Helpers ──────────────────────────────────────────────────────────
def _admin_login() -> str:
    r = requests.post(
        f"{API}/auth/admin-login",
        json={"tenant_code": ADMIN_TENANT, "email": ADMIN_EMAIL, "password": ADMIN_PASS},
        timeout=30,
    )
    assert r.status_code == 200, f"admin-login failed: {r.status_code} {r.text[:300]}"
    body = r.json()
    assert "access_token" in body, f"no token: {body}"
    return body["access_token"]


def _me(token: str) -> dict:
    r = requests.get(f"{API}/auth/me", headers={"Authorization": f"Bearer {token}"}, timeout=15)
    assert r.status_code == 200, f"/auth/me failed: {r.status_code} {r.text[:300]}"
    return r.json()


def _make_ping(ts_ms: int, lat: float = 12.079734, lng: float = -86.219176) -> dict:
    return {
        "lat": lat,
        "lng": lng,
        "precision": 15.0,
        "velocidad": 0.5,
        "heading": 90,
        "altitude": 100,
        "altitude_accuracy": 5,
        "mocked": False,
        "provider": "fused-native-static",
        "regime": "static",
        "heading_source": "gnss",
        "ts": ts_ms,
    }


def _find_ping_by_ts(items: list, target_ts_ms: int, tol_ms: int = 2000) -> Optional[dict]:
    """Find a historial item whose fecha_hora is within tol_ms of target_ts_ms."""
    target_dt = datetime.fromtimestamp(target_ts_ms / 1000.0, tz=timezone.utc)
    best = None
    best_delta = None
    for it in items:
        fh = it.get("fecha_hora")
        if not fh:
            continue
        try:
            dt = datetime.fromisoformat(fh.replace("Z", "+00:00"))
        except Exception:
            continue
        delta_ms = abs((dt - target_dt).total_seconds() * 1000)
        if delta_ms <= tol_ms and (best_delta is None or delta_ms < best_delta):
            best = it
            best_delta = delta_ms
    return best


def _get_historial(token: str, user_id: str, since: datetime, until: datetime) -> list:
    r = requests.get(
        f"{API}/historial-gps/{user_id}",
        params={
            "desde": since.isoformat().replace("+00:00", "Z"),
            "hasta": until.isoformat().replace("+00:00", "Z"),
            "limit": 500,
        },
        headers={"Authorization": f"Bearer {token}"},
        timeout=20,
    )
    assert r.status_code == 200, f"historial-gps failed: {r.status_code} {r.text[:300]}"
    body = r.json()
    return body.get("items", [])


# ── Fixtures ──────────────────────────────────────────────────────────
@pytest.fixture(scope="module")
def admin_token():
    return _admin_login()


@pytest.fixture(scope="module")
def admin_user_id(admin_token):
    me = _me(admin_token)
    # /auth/me returns {access_token, user: {id, ...}, empresa: {...}, ...}
    uid = None
    if isinstance(me.get("user"), dict):
        uid = me["user"].get("id") or me["user"].get("user_id")
    uid = uid or me.get("user_id") or me.get("id")
    assert uid, f"no user id in /auth/me: keys={list(me.keys())}"
    return uid


# ── Test D — basic regression (run first, cheap sanity) ─────────────
class TestBasicRegression:
    def test_health(self):
        r = requests.get(f"{API}/health", timeout=15)
        assert r.status_code == 200, f"/health failed: {r.status_code} {r.text[:200]}"

    def test_auth_me(self, admin_token):
        me = _me(admin_token)
        user = me.get("user") or {}
        assert user.get("id"), f"no id: keys={list(me.keys())}"
        assert user.get("role") in {"super_admin", "admin_empresa"}, f"unexpected role: {user.get('role')}"

    def test_singular_ping_returns_200(self, admin_token):
        r = requests.post(
            f"{API}/gps/ping",
            json=_make_ping(int(time.time() * 1000)),
            headers={"Authorization": f"Bearer {admin_token}"},
            timeout=15,
        )
        assert r.status_code == 200, f"/gps/ping singular failed: {r.status_code} {r.text[:300]}"
        body = r.json()
        assert body.get("ok") is True
        assert body.get("id")


# ── Test A — Batch RECENT ts → queued=False ──────────────────────────
class TestBatchRecentPing:
    """FIX validation: recent ts (age < 30s) must yield queued=False."""

    def test_batch_recent_ping_is_not_queued(self, admin_token, admin_user_id):
        # ts = now in ms
        ts_ms = int(time.time() * 1000)
        # Use a slightly distinctive coordinate to reliably identify the ping
        lat = 12.079734 + 0.00001
        lng = -86.219176 + 0.00001

        r = requests.post(
            f"{API}/gps/ping/batch",
            json={"pings": [_make_ping(ts_ms, lat=lat, lng=lng)]},
            headers={"Authorization": f"Bearer {admin_token}"},
            timeout=20,
        )
        assert r.status_code == 200, f"batch failed: {r.status_code} {r.text[:300]}"
        body = r.json()
        assert body.get("ok") is True, f"body: {body}"
        assert body.get("inserted") == 1, f"expected inserted=1, got {body}"
        assert body.get("skipped") == 0, f"expected skipped=0, got {body}"

        # Query historial to verify queued=False persisted
        now = datetime.now(timezone.utc)
        items = _get_historial(admin_token, admin_user_id,
                               since=now - timedelta(minutes=1),
                               until=now + timedelta(minutes=1))
        found = _find_ping_by_ts(items, ts_ms, tol_ms=3000)
        assert found is not None, (
            f"recent batch ping not found in historial around ts={ts_ms}. "
            f"items count={len(items)}"
        )
        assert found.get("queued") is False, (
            f"FIX FAILED: recent batch ping should have queued=False, got "
            f"queued={found.get('queued')!r}. item={found}"
        )


# ── Test B — Batch OLD ts → queued=True ──────────────────────────────
class TestBatchOldPing:
    """FIX validation: old ts (>30s) must yield queued=True (backfill)."""

    def test_batch_old_ping_is_queued(self, admin_token, admin_user_id):
        # 5 minutes ago
        ts_ms = int(time.time() * 1000) - 5 * 60 * 1000
        lat = 12.079734 + 0.00002
        lng = -86.219176 + 0.00002

        r = requests.post(
            f"{API}/gps/ping/batch",
            json={"pings": [_make_ping(ts_ms, lat=lat, lng=lng)]},
            headers={"Authorization": f"Bearer {admin_token}"},
            timeout=20,
        )
        assert r.status_code == 200, f"batch failed: {r.status_code} {r.text[:300]}"
        body = r.json()
        assert body.get("inserted") == 1, f"body: {body}"

        # Historial: search range covering ts (5 min ago)
        now = datetime.now(timezone.utc)
        items = _get_historial(admin_token, admin_user_id,
                               since=now - timedelta(minutes=10),
                               until=now + timedelta(minutes=1))
        found = _find_ping_by_ts(items, ts_ms, tol_ms=3000)
        assert found is not None, (
            f"old batch ping not found in historial around ts={ts_ms}. "
            f"items count={len(items)}"
        )
        assert found.get("queued") is True, (
            f"FIX FAILED: old batch ping (>30s) should have queued=True, got "
            f"queued={found.get('queued')!r}. item={found}"
        )


# ── Test C — Singular /gps/ping regression ───────────────────────────
class TestSingularPingRegression:
    """Endpoint /gps/ping wasn't modified — verify it still behaves correctly."""

    def test_singular_recent_ping_not_queued(self, admin_token, admin_user_id):
        ts_ms = int(time.time() * 1000)
        lat = 12.079734 + 0.00003
        lng = -86.219176 + 0.00003

        r = requests.post(
            f"{API}/gps/ping",
            json=_make_ping(ts_ms, lat=lat, lng=lng),
            headers={"Authorization": f"Bearer {admin_token}"},
            timeout=15,
        )
        assert r.status_code == 200, f"singular ping failed: {r.status_code} {r.text[:300]}"

        now = datetime.now(timezone.utc)
        items = _get_historial(admin_token, admin_user_id,
                               since=now - timedelta(minutes=1),
                               until=now + timedelta(minutes=1))
        found = _find_ping_by_ts(items, ts_ms, tol_ms=3000)
        assert found is not None, f"singular recent ping not found. items={len(items)}"
        assert found.get("queued") is False, (
            f"singular recent ping should have queued=False, got {found.get('queued')!r}"
        )

    def test_singular_old_ping_is_queued(self, admin_token, admin_user_id):
        ts_ms = int(time.time() * 1000) - 5 * 60 * 1000
        lat = 12.079734 + 0.00004
        lng = -86.219176 + 0.00004

        r = requests.post(
            f"{API}/gps/ping",
            json=_make_ping(ts_ms, lat=lat, lng=lng),
            headers={"Authorization": f"Bearer {admin_token}"},
            timeout=15,
        )
        assert r.status_code == 200, f"singular ping failed: {r.status_code} {r.text[:300]}"

        now = datetime.now(timezone.utc)
        items = _get_historial(admin_token, admin_user_id,
                               since=now - timedelta(minutes=10),
                               until=now + timedelta(minutes=1))
        found = _find_ping_by_ts(items, ts_ms, tol_ms=3000)
        assert found is not None, f"singular old ping not found. items={len(items)}"
        assert found.get("queued") is True, (
            f"singular old ping (>30s) should have queued=True, got {found.get('queued')!r}"
        )
