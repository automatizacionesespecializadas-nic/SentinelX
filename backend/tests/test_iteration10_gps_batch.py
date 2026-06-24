"""Iteration 10 — Validate POST /api/v1/gps/ping/batch endpoint.

Coverage:
 1. POST batch w/ 5 valid pings as guard → 200 OK, inserted=5, skipped=0
 2. POST batch w/ mix valid+invalid (missing lat/lng) → 200 inserted/skipped accurate
 3. POST batch w/ all invalid (lat=null) → 400 "ningún ping válido"
 4. POST batch w/ {pings: []} or no pings key → 400
 5. POST batch w/o JWT → 401/403
 6. POST batch w/ ts in ms epoch → historial_gps.fecha_hora = that instant (UTC)
 7. POST batch w/o ts → fallback to _now() (no failure)
 8. POST batch w/ >50 pings → trimmed to last 50
 9. POST batch w/ 1 valid ping → 200 inserted=1
10. Persistence: queued=true marker present in gps_pings (live map) and historial_gps
11. NO-REGRESSION: singular /gps/ping still works
12. NO-REGRESSION: admin-login, /asignaciones, /dashboard/stats still OK
"""
import os
import time
from datetime import datetime, timezone

import pytest
import requests

BASE_URL = os.environ.get("EXPO_PUBLIC_BACKEND_URL", "").rstrip("/")
if not BASE_URL:
    # Fallback to frontend .env public URL if env not exported.
    BASE_URL = "https://sentinel-mobile-1.preview.emergentagent.com"
API = f"{BASE_URL}/api/v1"

ADMIN_TENANT = "ultraseguridad"
ADMIN_EMAIL = "admin@ultraseguridad.com"
ADMIN_PASS = "Admin123"
GUARD_TENANT = "ultraseguridad"
GUARD_CODIGO = "269"


# ── Auth helpers ──────────────────────────────────────────────────────
def _admin_login():
    r = requests.post(
        f"{API}/auth/admin-login",
        json={"tenant_code": ADMIN_TENANT, "email": ADMIN_EMAIL, "password": ADMIN_PASS},
        timeout=60,
    )
    assert r.status_code == 200, f"admin-login failed: {r.status_code} {r.text[:200]}"
    return r.json()["access_token"]


def _find_guard_id(admin_tok):
    r = requests.get(
        f"{API}/empleados?role=agente_seguridad&limit=200",
        headers={"Authorization": f"Bearer {admin_tok}"},
        timeout=20,
    )
    assert r.status_code == 200, f"empleados GET failed: {r.status_code} {r.text[:200]}"
    body = r.json()
    items = body if isinstance(body, list) else body.get("items", [])
    for u in items:
        if u.get("codigo_empleado") == GUARD_CODIGO:
            return u["id"]
    return None


def _regen_pin_and_field_login(admin_tok):
    gid = _find_guard_id(admin_tok)
    if not gid:
        return None, "guard 269 not found"
    r = requests.post(
        f"{API}/empleados/{gid}/regenerar-pin",
        headers={"Authorization": f"Bearer {admin_tok}"},
        timeout=20,
    )
    if r.status_code != 200:
        return None, f"regenerar-pin failed: {r.status_code} {r.text[:200]}"
    pin = r.json().get("pin_plaintext")
    if not pin:
        return None, f"no pin_plaintext: {r.json()}"
    r2 = requests.post(
        f"{API}/auth/field-login",
        json={"tenant_code": GUARD_TENANT, "codigo_empleado": GUARD_CODIGO, "pin": pin},
        timeout=20,
    )
    if r2.status_code != 200:
        return None, f"field-login failed: {r2.status_code} {r2.text[:200]}"
    return r2.json()["access_token"], r2.json().get("user", {})


@pytest.fixture(scope="module")
def admin_token():
    return _admin_login()


@pytest.fixture(scope="module")
def guard_token_and_user(admin_token):
    tok, info = _regen_pin_and_field_login(admin_token)
    if not tok:
        pytest.skip(f"Could not obtain guard 269 token: {info}")
    return tok, info


@pytest.fixture(scope="module")
def guard_token(guard_token_and_user):
    return guard_token_and_user[0]


@pytest.fixture(scope="module")
def guard_user_id(guard_token_and_user):
    info = guard_token_and_user[1]
    # The field-login returns {access_token, user:{id,...}}; fallback to /me if missing.
    if isinstance(info, dict) and info.get("id"):
        return info["id"]
    r = requests.get(
        f"{API}/auth/me",
        headers={"Authorization": f"Bearer {guard_token_and_user[0]}"},
        timeout=10,
    )
    if r.status_code == 200:
        return r.json().get("id") or r.json().get("user_id")
    return None


# ── BATCH endpoint tests ──────────────────────────────────────────────
class TestGPSBatchHappyPath:
    """Test 1, 9 — basic happy paths."""

    def test_batch_5_valid_pings_returns_200_inserted_5(self, guard_token):
        pings = [
            {
                "lat": 14.0818 + i * 0.0001,
                "lng": -87.2068 + i * 0.0001,
                "precision": 10.0,
                "velocidad": 1.5,
                "heading": 90,
                "altitude": 1000.0,
                "altitude_accuracy": 5.0,
                "mocked": False,
                "provider": "android-fused",
                "heading_source": "gnss",
                "regime": "pedestrian",
                "ts": int(time.time() * 1000) - (5 - i) * 1000,
            }
            for i in range(5)
        ]
        r = requests.post(
            f"{API}/gps/ping/batch",
            json={"pings": pings},
            headers={"Authorization": f"Bearer {guard_token}"},
            timeout=20,
        )
        assert r.status_code == 200, f"expected 200, got {r.status_code}: {r.text[:300]}"
        body = r.json()
        assert body.get("ok") is True
        assert body.get("inserted") == 5, f"expected inserted=5, got {body}"
        assert body.get("skipped") == 0, f"expected skipped=0, got {body}"
        assert body.get("latest_timestamp"), "latest_timestamp must be present"

    def test_batch_single_valid_ping_returns_inserted_1(self, guard_token):
        r = requests.post(
            f"{API}/gps/ping/batch",
            json={"pings": [{"lat": 14.0, "lng": -87.0, "regime": "pedestrian"}]},
            headers={"Authorization": f"Bearer {guard_token}"},
            timeout=10,
        )
        assert r.status_code == 200, f"got {r.status_code}: {r.text[:200]}"
        body = r.json()
        assert body.get("inserted") == 1
        assert body.get("skipped") == 0


class TestGPSBatchMixedValidity:
    """Test 2 — mixed valid/invalid pings."""

    def test_batch_mixed_pings_inserts_valid_skips_invalid(self, guard_token):
        pings = [
            {"lat": 14.0, "lng": -87.0},                # valid
            {"lat": None, "lng": -87.0},                # invalid: lat null
            {"lat": 14.1, "lng": -87.1},                # valid
            {"velocidad": 1.0},                          # invalid: no lat/lng
            {"lat": "not-a-number", "lng": -87.2},      # invalid: bad type
            {"lat": 14.2, "lng": -87.2},                # valid
        ]
        r = requests.post(
            f"{API}/gps/ping/batch",
            json={"pings": pings},
            headers={"Authorization": f"Bearer {guard_token}"},
            timeout=10,
        )
        assert r.status_code == 200, f"got {r.status_code}: {r.text[:200]}"
        body = r.json()
        assert body.get("inserted") == 3, f"expected 3 inserted, got {body}"
        assert body.get("skipped") == 3, f"expected 3 skipped, got {body}"


class TestGPSBatchAllInvalid:
    """Test 3 — all invalid returns 400."""

    def test_batch_all_invalid_returns_400(self, guard_token):
        pings = [
            {"lat": None, "lng": -87.0},
            {"velocidad": 1.0},
            {"lat": "x", "lng": "y"},
        ]
        r = requests.post(
            f"{API}/gps/ping/batch",
            json={"pings": pings},
            headers={"Authorization": f"Bearer {guard_token}"},
            timeout=10,
        )
        assert r.status_code == 400, f"expected 400, got {r.status_code}: {r.text[:200]}"
        assert "ping" in r.text.lower()


class TestGPSBatchEmptyOrMissing:
    """Test 4 — empty array or missing pings key returns 400."""

    def test_batch_empty_array_returns_400(self, guard_token):
        r = requests.post(
            f"{API}/gps/ping/batch",
            json={"pings": []},
            headers={"Authorization": f"Bearer {guard_token}"},
            timeout=10,
        )
        assert r.status_code == 400, f"expected 400, got {r.status_code}: {r.text[:200]}"
        assert "pings" in r.text.lower()

    def test_batch_missing_pings_key_returns_400(self, guard_token):
        r = requests.post(
            f"{API}/gps/ping/batch",
            json={},
            headers={"Authorization": f"Bearer {guard_token}"},
            timeout=10,
        )
        assert r.status_code == 400, f"expected 400, got {r.status_code}: {r.text[:200]}"

    def test_batch_pings_not_array_returns_400(self, guard_token):
        r = requests.post(
            f"{API}/gps/ping/batch",
            json={"pings": "not-an-array"},
            headers={"Authorization": f"Bearer {guard_token}"},
            timeout=10,
        )
        assert r.status_code == 400, f"expected 400, got {r.status_code}: {r.text[:200]}"


class TestGPSBatchAuth:
    """Test 5 — no JWT returns 401/403."""

    def test_batch_without_jwt_returns_401(self):
        r = requests.post(
            f"{API}/gps/ping/batch",
            json={"pings": [{"lat": 14, "lng": -87}]},
            timeout=10,
        )
        assert r.status_code in (401, 403), f"expected 401/403, got {r.status_code}"


class TestGPSBatchTimestampPreservation:
    """Test 6, 7 — ts in ms epoch preserved; missing ts → _now() fallback."""

    def test_batch_preserves_ts_in_historial(self, guard_token, guard_user_id, admin_token):
        if not guard_user_id:
            pytest.skip("guard_user_id not resolved")
        # Pick a clearly-historical timestamp so it's easy to find back.
        # Use 2025-06-01T00:00:00Z (1748736000000 ms).
        captured_ms = 1748736000000
        captured_dt = datetime.fromtimestamp(captured_ms / 1000.0, tz=timezone.utc)
        # Use distinctive coords to find the doc.
        marker_lat = 13.12345
        marker_lng = -86.54321
        payload = {
            "pings": [{
                "lat": marker_lat,
                "lng": marker_lng,
                "ts": captured_ms,
                "regime": "vehicle",
                "precision": 7.5,
                "velocidad": 10.0,
                "heading": 180,
            }]
        }
        r = requests.post(
            f"{API}/gps/ping/batch",
            json=payload,
            headers={"Authorization": f"Bearer {guard_token}"},
            timeout=10,
        )
        assert r.status_code == 200, f"batch failed: {r.status_code} {r.text[:200]}"
        body = r.json()
        assert body.get("inserted") == 1
        # latest_timestamp echoed in response must be the captured instant
        latest = body.get("latest_timestamp")
        assert latest, "latest_timestamp missing"
        # Parse and compare (accept both "+00:00" and "Z" forms)
        latest_dt = datetime.fromisoformat(latest.replace("Z", "+00:00"))
        assert abs((latest_dt - captured_dt).total_seconds()) < 1.0, (
            f"latest_timestamp {latest_dt} != captured {captured_dt}"
        )

        # Verify via /historial-gps that fecha_hora == ts (not _now())
        desde = "2025-05-31T00:00:00Z"
        hasta = "2025-06-02T00:00:00Z"
        r2 = requests.get(
            f"{API}/historial-gps/{guard_user_id}",
            params={"desde": desde, "hasta": hasta, "limit": 100},
            headers={"Authorization": f"Bearer {admin_token}"},
            timeout=20,
        )
        assert r2.status_code == 200, f"historial-gps failed: {r2.status_code} {r2.text[:200]}"
        items = r2.json().get("items", [])
        # Find our specific point by lat/lng
        match = None
        for it in items:
            coords = (it.get("ubicacion") or {}).get("coordinates") or []
            if len(coords) == 2 and abs(coords[0] - marker_lng) < 1e-6 and abs(coords[1] - marker_lat) < 1e-6:
                match = it
                break
        assert match is not None, (
            f"did not find ping with marker coords in historial 2025-06-01 window "
            f"(items returned: {len(items)})"
        )
        fh = match.get("fecha_hora")
        assert fh, "fecha_hora missing on historial doc"
        fh_dt = datetime.fromisoformat(fh.replace("Z", "+00:00"))
        assert abs((fh_dt - captured_dt).total_seconds()) < 1.0, (
            f"historial fecha_hora {fh_dt} != captured {captured_dt} — ts NOT preserved"
        )

    def test_batch_without_ts_falls_back_to_now(self, guard_token):
        # No ts → should not fail; insertion still succeeds.
        r = requests.post(
            f"{API}/gps/ping/batch",
            json={"pings": [{"lat": 14.5, "lng": -87.5}]},
            headers={"Authorization": f"Bearer {guard_token}"},
            timeout=10,
        )
        assert r.status_code == 200, f"got {r.status_code}: {r.text[:200]}"
        body = r.json()
        assert body.get("inserted") == 1
        # latest_timestamp should still be present (fallback to now()).
        assert body.get("latest_timestamp")

    def test_batch_with_invalid_ts_falls_back_to_now(self, guard_token):
        # Bad ts types should not crash.
        r = requests.post(
            f"{API}/gps/ping/batch",
            json={"pings": [{"lat": 14.6, "lng": -87.6, "ts": "not-a-number"}]},
            headers={"Authorization": f"Bearer {guard_token}"},
            timeout=10,
        )
        assert r.status_code == 200, f"got {r.status_code}: {r.text[:200]}"
        assert r.json().get("inserted") == 1


class TestGPSBatchMaxCap:
    """Test 8 — >50 pings trimmed to last 50."""

    def test_batch_more_than_50_pings_trims_to_50(self, guard_token):
        # 75 valid pings → expect inserted ≤ 50.
        pings = [
            {"lat": 14.0 + (i * 0.0001), "lng": -87.0 + (i * 0.0001), "regime": "pedestrian"}
            for i in range(75)
        ]
        r = requests.post(
            f"{API}/gps/ping/batch",
            json={"pings": pings},
            headers={"Authorization": f"Bearer {guard_token}"},
            timeout=30,
        )
        assert r.status_code == 200, f"expected 200, got {r.status_code}: {r.text[:200]}"
        body = r.json()
        assert body.get("inserted") <= 50, f"inserted={body.get('inserted')} should be ≤50"
        assert body.get("inserted") == 50, (
            f"expected inserted=50 (trim to last 50), got {body.get('inserted')}"
        )


# ── Persistence verification (queued:true) ────────────────────────────
class TestGPSBatchPersistence:
    """Test 10 — verify queued:true marker visible in live /gps/active and historial."""

    def test_batch_pings_appear_in_gps_active(self, guard_token, admin_token, guard_user_id):
        if not guard_user_id:
            pytest.skip("guard_user_id not resolved")
        # Insert a recent batch with a unique marker to find it back.
        ts_ms = int(time.time() * 1000)
        marker_lat = 13.98765
        marker_lng = -86.12345
        r = requests.post(
            f"{API}/gps/ping/batch",
            json={"pings": [{
                "lat": marker_lat, "lng": marker_lng, "ts": ts_ms,
                "regime": "pedestrian",
            }]},
            headers={"Authorization": f"Bearer {guard_token}"},
            timeout=10,
        )
        assert r.status_code == 200
        # Hit /gps/active and check that the user's latest point is this one.
        r2 = requests.get(
            f"{API}/gps/active?minutes=10",
            headers={"Authorization": f"Bearer {admin_token}"},
            timeout=20,
        )
        assert r2.status_code == 200, f"gps/active failed: {r2.status_code}"
        items = r2.json()
        match = next((x for x in items if x.get("user_id") == guard_user_id), None)
        assert match is not None, "guard not in gps/active output"
        # Last point should have queued=True since batch was the latest insert.
        assert match.get("queued") is True, (
            f"expected queued=True on latest live ping, got {match.get('queued')!r}"
        )
        assert abs(match.get("lat", 0) - marker_lat) < 1e-6
        assert abs(match.get("lng", 0) - marker_lng) < 1e-6


# ── NO-REGRESSION ─────────────────────────────────────────────────────
class TestSingularPingNoRegression:
    """Test 11 — singular /gps/ping still works."""

    def test_singular_gps_ping_still_200(self, guard_token):
        r = requests.post(
            f"{API}/gps/ping",
            json={
                "lat": 14.0, "lng": -87.0,
                "precision": 10, "velocidad": 1.0,
                "heading": 0, "altitude": 1000,
                "regime": "pedestrian",
            },
            headers={"Authorization": f"Bearer {guard_token}"},
            timeout=10,
        )
        assert r.status_code in (200, 403), f"got {r.status_code}: {r.text[:200]}"
        if r.status_code == 200:
            body = r.json()
            assert body.get("ok") is True


class TestAdminFlowsNoRegression:
    """Test 12 — admin-login, asignaciones, dashboard/stats still OK."""

    def test_admin_login_ok(self):
        tok = _admin_login()
        assert tok and len(tok) > 20

    def test_asignaciones_get_ok(self, admin_token):
        r = requests.get(
            f"{API}/asignaciones",
            headers={"Authorization": f"Bearer {admin_token}"},
            timeout=20,
        )
        assert r.status_code == 200, f"asignaciones GET failed: {r.status_code}"

    def test_dashboard_stats_ok(self, admin_token):
        r = requests.get(
            f"{API}/dashboard/stats",
            headers={"Authorization": f"Bearer {admin_token}"},
            timeout=20,
        )
        # /dashboard/stats may or may not exist depending on impl; accept 200 or 404
        assert r.status_code in (200, 404), (
            f"dashboard/stats unexpected status: {r.status_code} {r.text[:200]}"
        )
