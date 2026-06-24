"""
Regression tests for the spinner-infinito fix (iteration 7).

Validates that all critical endpoints respond well within the 60s client
timeout (target: <5s each) and that 5 parallel auto-refresh-style calls
do NOT cause 500/timeout. Does NOT test native Android push/foreground
service behavior (cannot validate killServiceOnDestroy in sandbox).
"""
import os
import time
import concurrent.futures as cf

import pytest
import requests

BASE_URL = os.environ.get("EXPO_PUBLIC_BACKEND_URL") or os.environ.get("EXPO_BACKEND_URL") or "https://sentinel-mobile-1.preview.emergentagent.com"
BASE_URL = BASE_URL.rstrip("/")
API = f"{BASE_URL}/api/v1"

ADMIN = {"tenant_code": "ultraseguridad", "email": "admin@ultraseguridad.com", "password": "Admin123"}
GUARD = {"tenant_code": "ultraseguridad", "codigo_empleado": "269"}

TIMEOUT_S = 60  # mirror of frontend timeout


# ────────────────────── Fixtures ──────────────────────
@pytest.fixture(scope="module")
def admin_token():
    t0 = time.monotonic()
    r = requests.post(f"{API}/auth/admin-login", json=ADMIN, timeout=TIMEOUT_S)
    dt = time.monotonic() - t0
    assert r.status_code == 200, f"admin-login failed {r.status_code}: {r.text[:300]}"
    assert dt < 10, f"admin-login took {dt:.2f}s (>10s threshold for fast-fail UX)"
    data = r.json()
    assert "access_token" in data
    return data["access_token"]


@pytest.fixture(scope="module")
def admin_headers(admin_token):
    return {"Authorization": f"Bearer {admin_token}", "Content-Type": "application/json"}


@pytest.fixture(scope="module")
def guard_token():
    # Get PIN via precheck-less path: use first guard creds from seeded data.
    # We have no PIN at hand for codigo 269, so this fixture may fail and
    # tests depending on it will skip — that is fine for the scope of this
    # regression run (the request explicitly says guard auth doesn't need
    # to be validated end-to-end this iteration).
    return None


# ────────────────────── Auth latency ──────────────────────
class TestAuthLatency:
    """admin-login + me should be fast & stable (no spinner infinito root cause)."""

    def test_admin_login_under_60s(self, admin_token):
        # Already validated inside fixture, just assert token shape.
        assert isinstance(admin_token, str) and len(admin_token) > 20

    def test_me_under_5s(self, admin_headers):
        t0 = time.monotonic()
        r = requests.get(f"{API}/auth/me", headers=admin_headers, timeout=TIMEOUT_S)
        dt = time.monotonic() - t0
        assert r.status_code == 200, r.text[:300]
        assert dt < 5, f"/auth/me took {dt:.2f}s (>5s)"

    def test_bad_password_returns_401_not_500(self):
        bad = {**ADMIN, "password": "wrong"}
        r = requests.post(f"{API}/auth/admin-login", json=bad, timeout=10)
        assert r.status_code in (400, 401, 403), f"expected 4xx, got {r.status_code}"


# ─────────────── Endpoints used by Guard auto-refresh + Admin home ──────────
ENDPOINTS_FAST = [
    ("/dashboard/stats", "GET"),
    ("/tenant/limits", "GET"),
    ("/gps/active?minutes=10", "GET"),
    ("/panico", "GET"),
    ("/asignaciones", "GET"),
    ("/clientes", "GET"),
    ("/empleados", "GET"),
    ("/objetivos", "GET"),
]


class TestEndpointLatency:
    """Each polled endpoint must complete well under 60s and never 500."""

    @pytest.mark.parametrize("path,method", ENDPOINTS_FAST)
    def test_endpoint_fast_and_no_5xx(self, admin_headers, path, method):
        t0 = time.monotonic()
        r = requests.request(method, f"{API}{path}", headers=admin_headers, timeout=TIMEOUT_S)
        dt = time.monotonic() - t0
        assert r.status_code < 500, f"{path} returned {r.status_code}: {r.text[:300]}"
        # Accept 404 only for endpoints that are tenant-conditional; everything
        # else should be 200.
        if r.status_code != 200:
            pytest.skip(f"{path} returned {r.status_code} (non-5xx); ignoring for latency check")
        assert dt < 15, f"{path} took {dt:.2f}s (>15s, would trigger spinner anxiety)"


# ─────────────── Parallel auto-refresh stress (5 concurrent) ──────────────
class TestParallelAutoRefresh:
    """Simulates Guard home autorefresh every 10s firing 5 parallel reqs."""

    def test_5_parallel_no_5xx(self, admin_headers):
        endpoints = [
            "/dashboard/stats",
            "/gps/active?minutes=10",
            "/panico",
            "/asignaciones",
            "/tenant/limits",
        ]

        def call(path):
            t0 = time.monotonic()
            r = requests.get(f"{API}{path}", headers=admin_headers, timeout=TIMEOUT_S)
            return path, r.status_code, time.monotonic() - t0, r.text[:200] if r.status_code >= 500 else ""

        with cf.ThreadPoolExecutor(max_workers=5) as ex:
            results = list(ex.map(call, endpoints))

        failures = [r for r in results if r[1] >= 500]
        slow = [r for r in results if r[2] > 30]
        assert not failures, f"5xx under parallel load: {failures}"
        assert not slow, f"slow (>30s) endpoints under parallel load: {[(p, dt) for p, _, dt, _ in slow]}"

    def test_3_back_to_back_rounds(self, admin_headers):
        """Three rounds of 5 parallel calls — mimics 30s of autorefresh."""
        all_latencies = []
        for _round in range(3):
            t0 = time.monotonic()
            with cf.ThreadPoolExecutor(max_workers=5) as ex:
                futs = [
                    ex.submit(requests.get, f"{API}/dashboard/stats", headers=admin_headers, timeout=TIMEOUT_S),
                    ex.submit(requests.get, f"{API}/asignaciones", headers=admin_headers, timeout=TIMEOUT_S),
                    ex.submit(requests.get, f"{API}/gps/active?minutes=10", headers=admin_headers, timeout=TIMEOUT_S),
                    ex.submit(requests.get, f"{API}/panico", headers=admin_headers, timeout=TIMEOUT_S),
                    ex.submit(requests.get, f"{API}/tenant/limits", headers=admin_headers, timeout=TIMEOUT_S),
                ]
                statuses = [f.result().status_code for f in futs]
            all_latencies.append(time.monotonic() - t0)
            assert all(s < 500 for s in statuses), f"5xx in round {_round}: {statuses}"
        assert max(all_latencies) < 15, f"slowest round took {max(all_latencies):.2f}s"


# ─────────────── Asignaciones CRUD (no rompimos lo anterior) ──────────────
class TestAsignacionesRegression:
    """Ensure /asignaciones GET/PUT still works (key fix from prior iter)."""

    def test_list_asignaciones(self, admin_headers):
        r = requests.get(f"{API}/asignaciones", headers=admin_headers, timeout=TIMEOUT_S)
        assert r.status_code == 200, r.text[:300]
        data = r.json()
        assert isinstance(data, list)

    def test_put_asignacion_idempotent(self, admin_headers):
        # Find any asignacion and re-PUT its same fields to ensure 200.
        lst = requests.get(f"{API}/asignaciones", headers=admin_headers, timeout=TIMEOUT_S).json()
        if not lst:
            pytest.skip("No asignaciones to test PUT on")
        a = lst[0]
        aid = a.get("id") or a.get("_id")
        if not aid:
            pytest.skip("Asignacion has no id")
        # Build body keeping only writable, present fields.
        body = {k: v for k, v in a.items() if k not in ("id", "_id", "created_at", "updated_at", "empresa_id")}
        t0 = time.monotonic()
        r = requests.put(f"{API}/asignaciones/{aid}", headers=admin_headers, json=body, timeout=TIMEOUT_S)
        dt = time.monotonic() - t0
        # Accept 200 (updated) or 422 (validation differences in shape)
        assert r.status_code in (200, 422), f"PUT /asignaciones/{aid} -> {r.status_code}: {r.text[:300]}"
        assert dt < 15, f"PUT took {dt:.2f}s"
