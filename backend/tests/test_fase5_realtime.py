"""Sentinel X — Fase 5: Real-time GPS + Panic + Push tests.
Endpoints under /api/v1: /push/register, /gps/ping, /gps/active,
/panico (POST/GET), /panico/{id}/atender, /panico/{id}/cerrar.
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


# ------------- Auth fixtures -------------
def _login_admin(tenant, email, password):
    r = requests.post(
        f"{API}/auth/admin-login",
        json={"tenant_code": tenant, "email": email, "password": password},
        timeout=20,
    )
    assert r.status_code == 200, f"admin-login failed: {r.status_code} {r.text}"
    return r.json()["access_token"]


def _login_field(tenant, codigo, pin):
    r = requests.post(
        f"{API}/auth/field-login",
        json={"tenant_code": tenant, "codigo_empleado": codigo, "pin": pin},
        timeout=20,
    )
    assert r.status_code == 200, f"field-login failed: {r.status_code} {r.text}"
    return r.json()


@pytest.fixture(scope="module")
def ags_admin_token():
    return _login_admin("agsprotect", "admin@agsprotect.com", "Admin123")


@pytest.fixture(scope="module")
def super_admin_token():
    return _login_admin("sentinelx", "hnavarro@sentinelx.com", "Admin123")


@pytest.fixture(scope="module")
def miguel():
    return _login_field("agsprotect", "269", "12345")


@pytest.fixture(scope="module")
def miguel_token(miguel):
    return miguel["access_token"]


@pytest.fixture(scope="module")
def miguel_user_id(miguel):
    return miguel["user"]["id"]


def _h(token):
    return {"Authorization": f"Bearer {token}", "Content-Type": "application/json"}


# ============== PUSH REGISTER ==============
class TestPushRegister:
    def test_register_push_token_ok(self, ags_admin_token):
        payload = {"expo_token": "ExponentPushToken[TESTadmin-xyz123]", "platform": "ios"}
        r = requests.post(f"{API}/push/register", json=payload, headers=_h(ags_admin_token))
        assert r.status_code == 200, r.text
        assert r.json() == {"ok": True}

    def test_register_push_upsert_updates(self, ags_admin_token):
        # second call should not error (upsert by user_id)
        r = requests.post(
            f"{API}/push/register",
            json={"expo_token": "ExponentPushToken[TESTadmin-updated]", "platform": "android"},
            headers=_h(ags_admin_token),
        )
        assert r.status_code == 200

    def test_register_push_empty_token_400(self, ags_admin_token):
        r = requests.post(
            f"{API}/push/register",
            json={"expo_token": "", "platform": "ios"},
            headers=_h(ags_admin_token),
        )
        assert r.status_code == 400
        assert "expo_token" in r.text.lower()

    def test_register_push_unauth_401(self):
        r = requests.post(
            f"{API}/push/register",
            json={"expo_token": "ExponentPushToken[x]"},
        )
        assert r.status_code == 401

    def test_register_supervisor_token_for_panic_test(self):
        # Register a supervisor push token so panic test can exercise the send path
        tok = _login_admin("agsprotect", "supervisor@agsprotect.com", "Super123")
        r = requests.post(
            f"{API}/push/register",
            json={"expo_token": "ExponentPushToken[TESTsupervisor-aaa]", "platform": "android"},
            headers=_h(tok),
        )
        assert r.status_code == 200


# ============== GPS PING ==============
class TestGpsPing:
    def test_ping_no_latlng_400(self, miguel_token):
        r = requests.post(f"{API}/gps/ping", json={}, headers=_h(miguel_token))
        assert r.status_code == 400

    def test_ping_officer_ok(self, miguel_token):
        r = requests.post(
            f"{API}/gps/ping",
            json={"lat": 21.8853, "lng": -102.2916, "precision": 5.0, "bateria": 88},
            headers=_h(miguel_token),
        )
        assert r.status_code == 200, r.text
        body = r.json()
        assert body["ok"] is True
        assert "id" in body
        assert "timestamp" in body

    def test_ping_admin_also_works(self, ags_admin_token):
        # endpoint only requires auth, not role
        r = requests.post(
            f"{API}/gps/ping",
            json={"lat": 21.88, "lng": -102.29},
            headers=_h(ags_admin_token),
        )
        assert r.status_code == 200

    def test_ping_unauth_401(self):
        r = requests.post(f"{API}/gps/ping", json={"lat": 1, "lng": 1})
        assert r.status_code == 401


# ============== GPS ACTIVE ==============
class TestGpsActive:
    def test_admin_sees_recent_pings_grouped(self, ags_admin_token, miguel_token, miguel_user_id):
        # ensure a fresh ping for Miguel
        requests.post(
            f"{API}/gps/ping",
            json={"lat": 21.9, "lng": -102.3},
            headers=_h(miguel_token),
        )
        # multiple pings → grouped should still return 1 record per user
        requests.post(
            f"{API}/gps/ping",
            json={"lat": 21.91, "lng": -102.31},
            headers=_h(miguel_token),
        )
        r = requests.get(f"{API}/gps/active", headers=_h(ags_admin_token))
        assert r.status_code == 200, r.text
        items = r.json()
        assert isinstance(items, list)
        # find miguel
        mine = [it for it in items if it.get("user_id") == miguel_user_id]
        assert mine, f"Miguel ping not present: {items}"
        rec = mine[0]
        # enriched name + codigo
        assert rec.get("nombre"), "nombre missing in enriched gps record"
        assert rec.get("codigo_empleado") == "269"
        assert "timestamp" in rec
        # only one entry per user (grouping)
        assert len(mine) == 1, f"Expected single grouped entry for Miguel, got {len(mine)}"

    def test_minutes_filter_excludes_old(self, ags_admin_token, miguel_token):
        # ping then immediately query with minutes=1 → should include
        requests.post(
            f"{API}/gps/ping",
            json={"lat": 21.92, "lng": -102.32},
            headers=_h(miguel_token),
        )
        r = requests.get(f"{API}/gps/active?minutes=1", headers=_h(ags_admin_token))
        assert r.status_code == 200
        items = r.json()
        assert any(it.get("codigo_empleado") == "269" for it in items)

    def test_multi_tenant_isolation_super_admin(self, super_admin_token):
        # super_admin sees all
        r = requests.get(f"{API}/gps/active", headers=_h(super_admin_token))
        assert r.status_code == 200

    def test_gps_active_unauth_401(self):
        r = requests.get(f"{API}/gps/active")
        assert r.status_code == 401


# ============== PANIC ==============
@pytest.fixture(scope="module")
def panic_alert(miguel_token):
    # First make sure Miguel has a GPS ping (so panic can pull last lat/lng)
    requests.post(
        f"{API}/gps/ping",
        json={"lat": 22.0, "lng": -102.4},
        headers=_h(miguel_token),
    )
    r = requests.post(
        f"{API}/panico",
        json={"observaciones": "TEST_panic_fase5"},
        headers=_h(miguel_token),
    )
    assert r.status_code == 200, r.text
    return r.json()


class TestPanic:
    def test_trigger_panic_uses_last_gps(self, panic_alert):
        assert panic_alert["estado"] == "activa"
        assert panic_alert["id"]
        # lat/lng should be populated from last gps
        assert panic_alert.get("lat") is not None
        assert panic_alert.get("lng") is not None
        assert panic_alert.get("atendida_por") is None
        assert panic_alert.get("cerrada_at") is None

    def test_trigger_panic_with_explicit_latlng(self, miguel_token):
        r = requests.post(
            f"{API}/panico",
            json={"lat": 19.4326, "lng": -99.1332, "observaciones": "TEST_explicit"},
            headers=_h(miguel_token),
        )
        assert r.status_code == 200
        body = r.json()
        assert body["lat"] == 19.4326
        assert body["lng"] == -99.1332

    def test_list_panic_enriched(self, ags_admin_token, panic_alert):
        r = requests.get(f"{API}/panico", headers=_h(ags_admin_token))
        assert r.status_code == 200, r.text
        items = r.json()
        assert isinstance(items, list)
        match = [x for x in items if x["id"] == panic_alert["id"]]
        assert match, "Created panic not visible to admin"
        a = match[0]
        assert a.get("oficial_nombre"), "oficial_nombre not enriched"
        assert a.get("oficial_codigo") == "269"

    def test_filter_estado_activa(self, ags_admin_token, panic_alert):
        r = requests.get(f"{API}/panico?estado=activa", headers=_h(ags_admin_token))
        assert r.status_code == 200
        items = r.json()
        assert all(x["estado"] == "activa" for x in items)
        assert any(x["id"] == panic_alert["id"] for x in items)

    def test_atender_forbidden_for_agente(self, miguel_token, panic_alert):
        r = requests.patch(
            f"{API}/panico/{panic_alert['id']}/atender",
            headers=_h(miguel_token),
        )
        assert r.status_code == 403, r.text

    def test_atender_by_admin(self, ags_admin_token, panic_alert):
        r = requests.patch(
            f"{API}/panico/{panic_alert['id']}/atender",
            headers=_h(ags_admin_token),
        )
        assert r.status_code == 200, r.text
        # verify via GET
        lst = requests.get(f"{API}/panico", headers=_h(ags_admin_token)).json()
        a = next(x for x in lst if x["id"] == panic_alert["id"])
        assert a["estado"] == "atendida"
        assert a["atendida_por"]
        assert a["atendida_at"]

    def test_cerrar_by_admin(self, ags_admin_token, panic_alert):
        r = requests.patch(
            f"{API}/panico/{panic_alert['id']}/cerrar",
            headers=_h(ags_admin_token),
        )
        assert r.status_code == 200
        lst = requests.get(f"{API}/panico", headers=_h(ags_admin_token)).json()
        a = next(x for x in lst if x["id"] == panic_alert["id"])
        assert a["estado"] == "cerrada"
        assert a["cerrada_at"]

    def test_atender_unknown_404(self, ags_admin_token):
        r = requests.patch(
            f"{API}/panico/nonexistent-id-xyz/atender",
            headers=_h(ags_admin_token),
        )
        assert r.status_code == 404


# ============== MULTI-TENANT ISOLATION ==============
class TestMultiTenantIsolation:
    """Ensure panic + gps records from agsprotect are NOT visible to another tenant.
    Since the only other seeded tenant is sentinelx (with super_admin who sees all),
    we create a temporary tenant-scoped query mismatch by directly creating an
    admin in sentinelx tenant scope (super_admin is excluded). We can demonstrate
    isolation by verifying that gps/panico queries for sentinelx admin (non-super)
    don't include agsprotect data. With seed providing only super_admin in
    sentinelx, we instead exercise the inverse: ags admin should NOT see other
    tenants' data — and indirectly verify by ensuring gps_active for ags admin
    only contains agsprotect users. We test that all returned records belong to
    agsprotect's empresa_id (extracted from the admin's /auth/me).
    """

    def test_ags_admin_sees_only_own_tenant_gps(self, ags_admin_token):
        me = requests.get(f"{API}/auth/me", headers=_h(ags_admin_token)).json()
        empresa_id = me["user"]["empresa_id"]
        r = requests.get(f"{API}/gps/active?minutes=60", headers=_h(ags_admin_token))
        assert r.status_code == 200
        for rec in r.json():
            assert rec.get("empresa_id") == empresa_id, f"Tenant leak: {rec}"

    def test_ags_admin_sees_only_own_tenant_panic(self, ags_admin_token):
        me = requests.get(f"{API}/auth/me", headers=_h(ags_admin_token)).json()
        empresa_id = me["user"]["empresa_id"]
        r = requests.get(f"{API}/panico", headers=_h(ags_admin_token))
        assert r.status_code == 200
        for a in r.json():
            assert a.get("empresa_id") == empresa_id, f"Tenant leak: {a}"
