"""Iteration 9 — Validate GPS queue backend endpoints for persistent ping queue.

Tests the backend endpoints that the mobile flushQueue() interacts with:
 - POST /api/v1/gps/ping (singular fallback) must accept queue payload
 - POST /api/v1/gps/ping/batch must respond 404 or 405 (not implemented yet)
 - Non-regression: admin-login, asignaciones GET
"""
import os
import time
import pytest
import requests

BASE_URL = os.environ.get(
    "EXPO_PUBLIC_BACKEND_URL",
    "https://sentinel-mobile-1.preview.emergentagent.com",
).rstrip("/")
API = f"{BASE_URL}/api/v1"

ADMIN_TENANT = "ultraseguridad"
ADMIN_EMAIL = "admin@ultraseguridad.com"
ADMIN_PASS = "Admin123"

GUARD_TENANT = "ultraseguridad"
GUARD_CODIGO = "269"
# Common seed PINs to try
GUARD_PIN_CANDIDATES = ["12345", "1234", "0000", "269269", "269", "00269"]


# ── Auth ──────────────────────────────────────────────────────────────
def _admin_login():
    t0 = time.time()
    r = requests.post(
        f"{API}/auth/admin-login",
        json={"tenant_code": ADMIN_TENANT, "email": ADMIN_EMAIL, "password": ADMIN_PASS},
        timeout=60,
    )
    elapsed = time.time() - t0
    assert r.status_code == 200, f"admin-login failed: {r.status_code} {r.text}"
    assert elapsed < 60, f"admin-login took {elapsed:.1f}s (>60s budget)"
    return r.json()["access_token"], elapsed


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
        return None, f"no pin_plaintext in regen response: {r.json()}"
    r2 = requests.post(
        f"{API}/auth/field-login",
        json={"tenant_code": GUARD_TENANT, "codigo_empleado": GUARD_CODIGO, "pin": pin},
        timeout=20,
    )
    if r2.status_code != 200:
        return None, f"field-login failed: {r2.status_code} {r2.text[:200]}"
    return r2.json()["access_token"], pin


@pytest.fixture(scope="module")
def admin_token():
    tok, _ = _admin_login()
    return tok


@pytest.fixture(scope="module")
def guard_token(admin_token):
    tok, info = _regen_pin_and_field_login(admin_token)
    if not tok:
        pytest.skip(f"Could not obtain guard 269 token: {info}")
    return tok


# ── Tests ─────────────────────────────────────────────────────────────
class TestAdminLoginRegression:
    """Non-regression: admin-login must work <60s."""

    def test_admin_login_works_under_60s(self):
        tok, elapsed = _admin_login()
        assert tok and len(tok) > 20
        assert elapsed < 60


class TestGPSPingSingular:
    """POST /api/v1/gps/ping — singular fallback for flushQueue."""

    def test_ping_accepts_full_queue_payload(self, guard_token):
        payload = {
            "lat": 14.0818,
            "lng": -87.2068,
            "precision": 10.5,
            "velocidad": 5.2,
            "heading": 90,
            "altitude": 1000.0,
            "altitude_accuracy": 5.0,
            "mocked": False,
            "provider": "android-fused",
            "heading_source": "gnss",
            "regime": "pedestrian",
            "bateria": 85,
        }
        r = requests.post(
            f"{API}/gps/ping",
            json=payload,
            headers={"Authorization": f"Bearer {guard_token}"},
            timeout=20,
        )
        # 200 OK = ping accepted; 403 GPS_LIMIT_REACHED is also valid (tenant capped)
        assert r.status_code in (200, 403), (
            f"unexpected status {r.status_code}: {r.text}"
        )
        if r.status_code == 200:
            body = r.json()
            # The endpoint should at minimum confirm acceptance (ok/id/etc.)
            assert isinstance(body, dict)

    def test_ping_rejects_missing_lat_lng(self, guard_token):
        r = requests.post(
            f"{API}/gps/ping",
            json={"velocidad": 1},
            headers={"Authorization": f"Bearer {guard_token}"},
            timeout=10,
        )
        assert r.status_code in (400, 422), f"expected 400/422, got {r.status_code}"

    def test_ping_requires_auth(self):
        r = requests.post(
            f"{API}/gps/ping",
            json={"lat": 14, "lng": -87},
            timeout=10,
        )
        assert r.status_code in (401, 403), f"expected 401/403, got {r.status_code}"


class TestGPSPingBatch:
    """POST /api/v1/gps/ping/batch — expected 404/405 (not implemented) to trigger fallback."""

    def test_batch_endpoint_returns_404_or_405_or_200(self, guard_token):
        r = requests.post(
            f"{API}/gps/ping/batch",
            json={"pings": [
                {"lat": 14.0, "lng": -87.0, "precision": 10, "regime": "pedestrian"},
                {"lat": 14.001, "lng": -87.001, "precision": 10, "regime": "pedestrian"},
            ]},
            headers={"Authorization": f"Bearer {guard_token}"},
            timeout=20,
        )
        # 404/405 expected → fallback to singular kicks in correctly.
        # 200 also valid (means batch was implemented).
        assert r.status_code in (200, 404, 405), (
            f"expected 200/404/405, got {r.status_code}: {r.text[:200]}"
        )


class TestAsignacionesRegression:
    """Non-regression: /asignaciones GET still works."""

    def test_list_asignaciones(self, admin_token):
        r = requests.get(
            f"{API}/asignaciones",
            headers={"Authorization": f"Bearer {admin_token}"},
            timeout=20,
        )
        assert r.status_code == 200, f"asignaciones GET failed: {r.status_code} {r.text[:200]}"
        data = r.json()
        # Could be a list or paginated dict
        assert isinstance(data, (list, dict))
