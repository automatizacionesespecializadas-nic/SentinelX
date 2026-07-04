"""Iteration 21 — GPS active session_started_at aggregate.

Contracts under test (backend only):
  1. GET /api/v1/gps/active returns the pre-iter21 structure (list of
     objects with user_id/nombre/codigo_empleado/lat/lng/timestamp), plus
     a NEW optional field `session_started_at` (ISO string) for users
     with at least 1 ping in the last 24h.
  2. Session detection: given 5 synthetic pings with timestamps
     [now-40m, now-30m, now-25m, now-5m, now-1m] (gap of 20 min between
     the 3rd and 4th, > SESSION_MAX_GAP=15min), `session_started_at`
     must equal the timestamp at now-5m (start of the CURRENT continuous
     session).
  3. Edge case: single ping in 24h → session_started_at equals that ping.
  4. Regression: `identidad_base64` (iter16) is still exposed when a
     matching "Inicia turno" bitácora exists.
"""
import os
import time
import uuid
from datetime import datetime, timedelta, timezone

import pytest
import requests
from pymongo import MongoClient

BASE_URL = os.environ["EXPO_PUBLIC_BACKEND_URL"].rstrip("/")
API = f"{BASE_URL}/api/v1"

SUPER_TENANT = "sentinelx-app"
SUPER_EMAIL = "hnavarro@sentinelx-app.com"
SUPER_PASS = "Admin123"

ADMIN_TENANT = "ultraseguridad"
ADMIN_EMAIL = "admin@ultraseguridad.com"
ADMIN_PASS = "Admin123"
GUARD_CODIGO = "269"

MONGO_URL = os.environ["MONGO_URL"]
DB_NAME = os.environ["DB_NAME"]

TEST_TAG = "iter21-session"


# ── helpers ──────────────────────────────────────────────────────────
def _login(tenant, email, password):
    r = requests.post(
        f"{API}/auth/admin-login",
        json={"tenant_code": tenant, "email": email, "password": password},
        timeout=30,
    )
    assert r.status_code == 200, f"login {email}: {r.status_code} {r.text[:200]}"
    return r.json()["access_token"]


def _find_guard(admin_tok):
    r = requests.get(
        f"{API}/empleados?role=agente_seguridad&limit=200",
        headers={"Authorization": f"Bearer {admin_tok}"},
        timeout=20,
    )
    assert r.status_code == 200
    body = r.json()
    items = body if isinstance(body, list) else body.get("items", [])
    for u in items:
        if u.get("codigo_empleado") == GUARD_CODIGO:
            return u
    return None


def _get_active(super_tok):
    r = requests.get(
        f"{API}/gps/active",
        headers={"Authorization": f"Bearer {super_tok}"},
        timeout=15,
    )
    assert r.status_code == 200, r.text[:300]
    return r.json()


# ── fixtures ─────────────────────────────────────────────────────────
@pytest.fixture(scope="module")
def super_token():
    return _login(SUPER_TENANT, SUPER_EMAIL, SUPER_PASS)


@pytest.fixture(scope="module")
def admin_token():
    return _login(ADMIN_TENANT, ADMIN_EMAIL, ADMIN_PASS)


@pytest.fixture(scope="module")
def mongo_db():
    c = MongoClient(MONGO_URL)
    try:
        yield c[DB_NAME]
    finally:
        c.close()


@pytest.fixture(scope="module")
def guard(admin_token):
    g = _find_guard(admin_token)
    if not g:
        pytest.skip("guard 269 not found in ultraseguridad")
    return g


def _cleanup(mongo_db, user_id):
    """Remove test pings we seeded (tagged via `note` field)."""
    mongo_db.gps_pings.delete_many({"user_id": user_id, "note": TEST_TAG})


# ── Feature 1: response structure + optional session_started_at ─────
class TestGpsActiveSessionSchema:
    def test_active_list_has_expected_keys_and_session_started_at(
        self, super_token, admin_token, guard, mongo_db
    ):
        _cleanup(mongo_db, guard["id"])
        now = datetime.now(timezone.utc)
        # Single ping via HTTP so all backend-side timestamp handling
        # (including possible ms→dt coercion) matches production path.
        # Because we don't have the guard's mobile token here, we insert
        # directly to mongo — matches how live pings are stored.
        mongo_db.gps_pings.insert_one({
            "id": str(uuid.uuid4()),
            "user_id": guard["id"],
            "empresa_id": guard["empresa_id"],
            "lat": 14.08,
            "lng": -87.20,
            "precision": 12.0,
            "regime": "pedestrian",
            "timestamp": now - timedelta(minutes=1),
            "note": TEST_TAG,
        })

        data = _get_active(super_token)
        assert isinstance(data, list) and len(data) > 0
        me = next((x for x in data if x.get("user_id") == guard["id"]), None)
        assert me, "seeded guard must appear as active"

        # Legacy contract (pre-iter21)
        for k in ("user_id", "nombre", "codigo_empleado", "lat", "lng", "timestamp"):
            assert k in me, f"missing key {k}"
        assert isinstance(me["timestamp"], str) and "T" in me["timestamp"]

        # iter21: new optional field
        assert "session_started_at" in me, "session_started_at must appear with >=1 ping in 24h"
        assert isinstance(me["session_started_at"], str) and "T" in me["session_started_at"]

        _cleanup(mongo_db, guard["id"])


# ── Feature 2: session detection with a gap > 15 min ────────────────
class TestSessionGapDetection:
    def test_session_started_at_starts_after_gap(
        self, super_token, guard, mongo_db
    ):
        _cleanup(mongo_db, guard["id"])
        now = datetime.now(timezone.utc)
        offsets_min = [40, 30, 25, 5, 1]  # desc-time
        expected_start = now - timedelta(minutes=5)
        docs = []
        for m in offsets_min:
            docs.append({
                "id": str(uuid.uuid4()),
                "user_id": guard["id"],
                "empresa_id": guard["empresa_id"],
                "lat": 14.08,
                "lng": -87.20,
                "precision": 12.0,
                "regime": "pedestrian",
                "timestamp": now - timedelta(minutes=m),
                "note": TEST_TAG,
            })
        mongo_db.gps_pings.insert_many(docs)

        data = _get_active(super_token)
        me = next((x for x in data if x.get("user_id") == guard["id"]), None)
        assert me, "guard must be in active list"
        assert "session_started_at" in me

        got = datetime.fromisoformat(me["session_started_at"].replace("Z", "+00:00"))
        if got.tzinfo is None:
            got = got.replace(tzinfo=timezone.utc)
        drift = abs((got - expected_start).total_seconds())
        assert drift < 2.0, (
            f"expected session_started_at ≈ {expected_start.isoformat()} "
            f"(ping at now-5m), got {got.isoformat()} (drift {drift:.1f}s)"
        )
        # Sanity: must NOT be the oldest ping (now-40m)
        oldest = now - timedelta(minutes=40)
        assert abs((got - oldest).total_seconds()) > 60, (
            "session_started_at should not equal the pre-gap oldest ping"
        )

        _cleanup(mongo_db, guard["id"])


# ── Feature 3: edge case — single ping ──────────────────────────────
class TestSingleSessionPing:
    def test_single_ping_session_equals_that_ping(
        self, super_token, guard, mongo_db
    ):
        _cleanup(mongo_db, guard["id"])
        now = datetime.now(timezone.utc)
        the_ts = now - timedelta(minutes=2)
        mongo_db.gps_pings.insert_one({
            "id": str(uuid.uuid4()),
            "user_id": guard["id"],
            "empresa_id": guard["empresa_id"],
            "lat": 14.08,
            "lng": -87.20,
            "precision": 12.0,
            "regime": "pedestrian",
            "timestamp": the_ts,
            "note": TEST_TAG,
        })

        data = _get_active(super_token)
        me = next((x for x in data if x.get("user_id") == guard["id"]), None)
        assert me
        assert "session_started_at" in me
        got = datetime.fromisoformat(me["session_started_at"].replace("Z", "+00:00"))
        if got.tzinfo is None:
            got = got.replace(tzinfo=timezone.utc)
        drift = abs((got - the_ts).total_seconds())
        assert drift < 2.0, f"expected {the_ts.isoformat()}, got {got.isoformat()}"

        _cleanup(mongo_db, guard["id"])


# ── Feature 4: identidad_base64 (iter16) still exposed ──────────────
FAKE_SELFIE = "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wgARCAABAAEDASIA"


class TestIdentidadBase64Regression:
    def test_identidad_base64_still_in_response(
        self, super_token, guard, mongo_db
    ):
        _cleanup(mongo_db, guard["id"])
        now = datetime.now(timezone.utc)
        mongo_db.gps_pings.insert_one({
            "id": str(uuid.uuid4()),
            "user_id": guard["id"],
            "empresa_id": guard["empresa_id"],
            "lat": 14.08,
            "lng": -87.20,
            "precision": 12.0,
            "regime": "pedestrian",
            "timestamp": now - timedelta(minutes=1),
            "note": TEST_TAG,
        })
        bit_id = str(uuid.uuid4())
        mongo_db.bitacora.insert_one({
            "id": bit_id,
            "empresa_id": guard["empresa_id"],
            "oficial_id": guard["id"],
            "fecha_operativa": now.strftime("%Y-%m-%d"),
            "descripcion": "Inicia turno TEST-21 - pytest fixture",
            "origen": "sistema",
            "evidencia_base64": FAKE_SELFIE,
            "created_at": now,
            "deleted_at": None,
        })
        try:
            data = _get_active(super_token)
            me = next((x for x in data if x.get("user_id") == guard["id"]), None)
            assert me
            assert me.get("identidad_base64") == FAKE_SELFIE, (
                "identidad_base64 must still be exposed by backend (iter16 contract)"
            )
        finally:
            mongo_db.bitacora.delete_one({"id": bit_id})
            _cleanup(mongo_db, guard["id"])
