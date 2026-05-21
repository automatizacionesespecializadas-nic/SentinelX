"""Sentinel X — Fase 6 backend tests.

Covers:
- /api/v1/audit (RBAC, filters, multi-tenant isolation, auto-write on login + CRUD)
- /api/v1/audit/summary
- /api/v1/exec/{timeseries, top, heatmap, kpi-trend}
- /api/v1/export/{bitacora.xlsx, bitacora.pdf, asignaciones.xlsx, audit.xlsx, incidencias.pdf}
- Regression smoke on Fases 1-5
"""
import io
import json
import os
import time
from datetime import datetime, timezone, timedelta

import pytest
import requests

BASE = os.environ.get("SENTINEL_BASE_URL", "http://localhost:8001")
API = f"{BASE}/api/v1"

# ---------------- Credentials ----------------
ADMIN_AGS = {"tenant_code": "agsprotect", "email": "admin@agsprotect.com", "password": "Admin123"}
SUPER_AGS = {"tenant_code": "agsprotect", "email": "supervisor@agsprotect.com", "password": "Super123"}
SUPER_ADMIN = {"tenant_code": "sentinelx", "email": "hnavarro@sentinelx.com", "password": "Admin123"}
AGENT_FIELD = {"tenant_code": "agsprotect", "codigo_empleado": "269", "pin": "12345"}


# ---------------- Helpers ----------------
def login_admin(creds):
    r = requests.post(f"{API}/auth/admin-login", json=creds, timeout=30)
    assert r.status_code == 200, f"login failed: {r.status_code} {r.text}"
    j = r.json()
    return j["access_token"], j["user"], j["empresa"]


def login_field(creds):
    r = requests.post(f"{API}/auth/field-login", json=creds, timeout=30)
    assert r.status_code == 200, f"field login failed: {r.status_code} {r.text}"
    j = r.json()
    return j["access_token"], j["user"], j["empresa"]


def H(token):
    return {"Authorization": f"Bearer {token}"}


# ---------------- Fixtures ----------------
@pytest.fixture(scope="module")
def admin_token():
    tok, _, emp = login_admin(ADMIN_AGS)
    return tok, emp


@pytest.fixture(scope="module")
def super_token():
    tok, _, _ = login_admin(SUPER_AGS)
    return tok


@pytest.fixture(scope="module")
def superadmin_token():
    tok, _, _ = login_admin(SUPER_ADMIN)
    return tok


@pytest.fixture(scope="module")
def agent_token():
    tok, _, _ = login_field(AGENT_FIELD)
    return tok


# ====================================================================
# AUDIT — RBAC + filters
# ====================================================================
class TestAuditRBAC:
    def test_audit_requires_auth(self):
        r = requests.get(f"{API}/audit", timeout=15)
        assert r.status_code == 401, f"expected 401, got {r.status_code}: {r.text}"

    def test_audit_forbids_agente(self, agent_token):
        r = requests.get(f"{API}/audit", headers=H(agent_token), timeout=15)
        assert r.status_code == 403, f"expected 403, got {r.status_code}: {r.text}"

    def test_audit_admin_ok(self, admin_token):
        tok, _ = admin_token
        r = requests.get(f"{API}/audit?days=7&limit=50", headers=H(tok), timeout=15)
        assert r.status_code == 200
        j = r.json()
        assert "count" in j and "items" in j
        assert isinstance(j["items"], list)
        assert j["count"] == len(j["items"])

    def test_audit_supervisor_ok(self, super_token):
        r = requests.get(f"{API}/audit?days=7&limit=20", headers=H(super_token), timeout=15)
        assert r.status_code == 200

    def test_audit_superadmin_ok(self, superadmin_token):
        r = requests.get(f"{API}/audit?days=7&limit=20", headers=H(superadmin_token), timeout=15)
        assert r.status_code == 200

    def test_audit_item_shape(self, admin_token):
        tok, _ = admin_token
        r = requests.get(f"{API}/audit?days=30&limit=200", headers=H(tok), timeout=15)
        assert r.status_code == 200
        items = r.json()["items"]
        assert len(items) > 0, "no audit items found; login should have created at least one"
        sample = items[0]
        for k in ("empresa_id", "user_id", "user_nombre", "role", "action", "resource", "ts"):
            assert k in sample, f"missing field {k} in {sample}"

    def test_audit_filter_action_login(self, admin_token):
        tok, _ = admin_token
        r = requests.get(f"{API}/audit?action=login&days=30", headers=H(tok), timeout=15)
        assert r.status_code == 200
        items = r.json()["items"]
        assert len(items) > 0
        assert all(i["action"] == "login" for i in items)

    def test_audit_filter_resource_auth(self, admin_token):
        tok, _ = admin_token
        r = requests.get(f"{API}/audit?resource=auth&days=30", headers=H(tok), timeout=15)
        assert r.status_code == 200
        for i in r.json()["items"]:
            assert i["resource"] == "auth"

    def test_audit_filter_user_id(self, admin_token):
        tok, emp = admin_token
        # find first event's user_id then filter
        all_r = requests.get(f"{API}/audit?days=30&limit=10", headers=H(tok), timeout=15)
        items = all_r.json()["items"]
        uid = next((i["user_id"] for i in items if i.get("user_id")), None)
        if not uid:
            pytest.skip("no user_id in events to filter")
        r = requests.get(f"{API}/audit?user_id={uid}&days=30", headers=H(tok), timeout=15)
        assert r.status_code == 200
        for i in r.json()["items"]:
            assert i["user_id"] == uid

    def test_audit_summary(self, admin_token):
        tok, _ = admin_token
        r = requests.get(f"{API}/audit/summary?days=30", headers=H(tok), timeout=15)
        assert r.status_code == 200
        j = r.json()
        assert "total" in j and "days" in j and "breakdown" in j
        assert isinstance(j["breakdown"], list)
        if j["breakdown"]:
            row = j["breakdown"][0]
            for k in ("action", "resource", "count"):
                assert k in row


# ====================================================================
# AUDIT — multi-tenant isolation
# ====================================================================
class TestAuditTenantIsolation:
    def test_admin_only_sees_own_tenant(self, admin_token, superadmin_token):
        adm_tok, adm_emp = admin_token
        # force a sentinelx login to create cross-tenant event
        requests.post(f"{API}/auth/admin-login", json=SUPER_ADMIN, timeout=15)

        r = requests.get(f"{API}/audit?days=1&limit=500", headers=H(adm_tok), timeout=15)
        assert r.status_code == 200
        items = r.json()["items"]
        # all must belong to admin's empresa
        offenders = [i for i in items if i.get("empresa_id") and i["empresa_id"] != adm_emp["id"]]
        assert not offenders, f"admin_empresa leaked cross-tenant events: {offenders[:2]}"

    def test_superadmin_sees_cross_tenant(self, superadmin_token, admin_token):
        # ensure recent agsprotect login exists
        requests.post(f"{API}/auth/admin-login", json=ADMIN_AGS, timeout=15)
        r = requests.get(f"{API}/audit?days=1&limit=500", headers=H(superadmin_token), timeout=15)
        assert r.status_code == 200
        items = r.json()["items"]
        empresas = {i.get("empresa_id") for i in items if i.get("empresa_id")}
        assert len(empresas) >= 2, f"super_admin should see multiple empresas, saw {empresas}"


# ====================================================================
# AUDIT auto-write integration
# ====================================================================
class TestAuditAutoWrite:
    def test_admin_login_creates_audit_row(self, admin_token):
        tok, _ = admin_token
        # trigger a new login
        before_ts = datetime.now(timezone.utc)
        time.sleep(0.5)
        requests.post(f"{API}/auth/admin-login", json=ADMIN_AGS, timeout=15)
        time.sleep(0.5)
        r = requests.get(f"{API}/audit?action=login&resource=auth&days=1&limit=50",
                         headers=H(tok), timeout=15)
        items = r.json()["items"]
        # must find at least one login after before_ts with channel=admin
        admin_logins = [i for i in items
                        if (i.get("extra") or {}).get("channel") == "admin"]
        assert admin_logins, "no admin-channel login event found"

    def test_field_login_creates_audit_row(self, admin_token, agent_token):
        tok, _ = admin_token
        # agent_token fixture triggered a field-login already
        r = requests.get(f"{API}/audit?action=login&resource=auth&days=1&limit=100",
                         headers=H(tok), timeout=15)
        items = r.json()["items"]
        field_logins = [i for i in items
                        if (i.get("extra") or {}).get("channel") == "field"]
        assert field_logins, "no field-channel login event found"

    def test_crud_create_update_delete_audited(self, admin_token):
        tok, _ = admin_token
        # CREATE cliente
        body = {"nombre": f"Cliente Test Fase6 {int(time.time())}", "telefono": "555-0001"}
        cr = requests.post(f"{API}/clientes", json=body, headers=H(tok), timeout=15)
        assert cr.status_code == 200, cr.text
        cid = cr.json()["id"]

        # UPDATE
        ur = requests.put(f"{API}/clientes/{cid}", json={"telefono": "555-9999"}, headers=H(tok), timeout=15)
        assert ur.status_code == 200, ur.text

        # TOGGLE
        tr = requests.patch(f"{API}/clientes/{cid}/toggle", headers=H(tok), timeout=15)
        assert tr.status_code == 200, tr.text

        # DELETE
        dr = requests.delete(f"{API}/clientes/{cid}", headers=H(tok), timeout=15)
        assert dr.status_code == 200, dr.text

        time.sleep(0.5)
        # query audit for resource=clientes & resource_id=cid
        r = requests.get(f"{API}/audit?resource=clientes&days=1&limit=200",
                         headers=H(tok), timeout=15)
        items = [i for i in r.json()["items"] if i.get("resource_id") == cid]
        actions = {i["action"] for i in items}
        assert "create" in actions, f"missing create action; got {actions}"
        assert "update" in actions, f"missing update action; got {actions}"
        assert "delete" in actions, f"missing delete action; got {actions}"
        assert "toggle" in actions, f"missing toggle action; got {actions}"


# ====================================================================
# EXECUTIVE
# ====================================================================
class TestExecutive:
    def test_timeseries_basic(self, admin_token):
        tok, _ = admin_token
        r = requests.get(f"{API}/exec/timeseries?metric=bitacora&days=14", headers=H(tok), timeout=15)
        assert r.status_code == 200, r.text
        j = r.json()
        assert len(j["labels"]) == 14
        assert len(j["values"]) == 14
        assert all(isinstance(v, int) and v >= 0 for v in j["values"])
        assert sum(j["values"]) == j["total"]

    def test_timeseries_invalid_metric(self, admin_token):
        tok, _ = admin_token
        r = requests.get(f"{API}/exec/timeseries?metric=foo&days=14", headers=H(tok), timeout=15)
        assert r.status_code == 400, r.text

    @pytest.mark.parametrize("metric", ["bitacora", "rondines", "alertas", "asignaciones",
                                         "produccion", "mortandad", "traslados"])
    def test_timeseries_all_valid_metrics(self, admin_token, metric):
        tok, _ = admin_token
        r = requests.get(f"{API}/exec/timeseries?metric={metric}&days=7", headers=H(tok), timeout=15)
        assert r.status_code == 200, f"{metric}: {r.text}"
        j = r.json()
        assert len(j["labels"]) == 7 and len(j["values"]) == 7

    def test_top(self, admin_token):
        tok, _ = admin_token
        r = requests.get(f"{API}/exec/top?metric=bitacora&dim=objetivo&days=30&limit=5",
                         headers=H(tok), timeout=15)
        assert r.status_code == 200
        j = r.json()
        assert isinstance(j["items"], list)
        for it in j["items"]:
            assert "id" in it and "nombre" in it and "count" in it

    def test_top_invalid_dim_422(self, admin_token):
        tok, _ = admin_token
        r = requests.get(f"{API}/exec/top?metric=bitacora&dim=invalid&days=30",
                         headers=H(tok), timeout=15)
        assert r.status_code == 422, r.text

    def test_top_dim_oficial(self, admin_token):
        tok, _ = admin_token
        r = requests.get(f"{API}/exec/top?metric=bitacora&dim=oficial&days=30",
                         headers=H(tok), timeout=15)
        assert r.status_code == 200

    def test_top_dim_cliente(self, admin_token):
        tok, _ = admin_token
        r = requests.get(f"{API}/exec/top?metric=bitacora&dim=cliente&days=30",
                         headers=H(tok), timeout=15)
        assert r.status_code == 200

    def test_heatmap(self, admin_token):
        tok, _ = admin_token
        r = requests.get(f"{API}/exec/heatmap?metric=bitacora&days=14", headers=H(tok), timeout=15)
        assert r.status_code == 200
        j = r.json()
        assert len(j["matrix"]) == 7
        assert all(len(row) == 24 for row in j["matrix"])
        assert all(isinstance(v, int) for row in j["matrix"] for v in row)
        assert len(j["days_labels"]) == 7

    def test_kpi_trend(self, admin_token):
        tok, _ = admin_token
        r = requests.get(f"{API}/exec/kpi-trend?days=7", headers=H(tok), timeout=15)
        assert r.status_code == 200
        j = r.json()
        for k in ("bitacora", "rondines", "asignaciones", "alertas"):
            assert k in j["kpis"], f"missing {k}"
            v = j["kpis"][k]
            assert "current" in v and "previous" in v and "delta_pct" in v
            if v["previous"] == 0:
                assert v["delta_pct"] is None


# ====================================================================
# EXPORTS
# ====================================================================
class TestExports:
    def test_bitacora_xlsx(self, admin_token):
        tok, _ = admin_token
        r = requests.get(f"{API}/export/bitacora.xlsx?days=30", headers=H(tok), timeout=30)
        assert r.status_code == 200, r.text[:200]
        assert "spreadsheetml" in r.headers.get("content-type", "")
        assert r.content[:4] == b"PK\x03\x04", f"not a valid zip; first bytes: {r.content[:8]!r}"

    def test_bitacora_xlsx_forbidden_for_agent(self, agent_token):
        r = requests.get(f"{API}/export/bitacora.xlsx?days=30", headers=H(agent_token), timeout=15)
        assert r.status_code == 403, r.text

    def test_bitacora_pdf(self, admin_token):
        tok, _ = admin_token
        r = requests.get(f"{API}/export/bitacora.pdf?days=7", headers=H(tok), timeout=30)
        assert r.status_code == 200, r.text[:200]
        assert r.headers.get("content-type") == "application/pdf"
        assert r.content[:4] == b"%PDF", f"not a valid PDF; first bytes: {r.content[:8]!r}"

    def test_incidencias_pdf(self, admin_token):
        tok, _ = admin_token
        r = requests.get(f"{API}/export/incidencias.pdf?days=7", headers=H(tok), timeout=30)
        assert r.status_code == 200, r.text[:200]
        assert r.content[:4] == b"%PDF"

    def test_asignaciones_xlsx(self, admin_token):
        tok, _ = admin_token
        today = datetime.now(timezone.utc).date().isoformat()
        r = requests.get(f"{API}/export/asignaciones.xlsx?fecha={today}",
                         headers=H(tok), timeout=30)
        assert r.status_code == 200, r.text[:200]
        assert r.content[:4] == b"PK\x03\x04"

    def test_audit_xlsx(self, admin_token):
        tok, _ = admin_token
        r = requests.get(f"{API}/export/audit.xlsx?days=30", headers=H(tok), timeout=30)
        assert r.status_code == 200, r.text[:200]
        assert r.content[:4] == b"PK\x03\x04"


# ====================================================================
# Regression smoke — Fases 1-5
# ====================================================================
class TestRegression:
    def test_admin_login_still_works(self):
        r = requests.post(f"{API}/auth/admin-login", json=ADMIN_AGS, timeout=15)
        assert r.status_code == 200

    def test_clientes_list(self, admin_token):
        tok, _ = admin_token
        r = requests.get(f"{API}/clientes", headers=H(tok), timeout=15)
        assert r.status_code == 200
        assert isinstance(r.json(), list)

    def test_panico_list(self, admin_token):
        tok, _ = admin_token
        r = requests.get(f"{API}/panico", headers=H(tok), timeout=15)
        assert r.status_code == 200

    def test_gps_active(self, admin_token):
        tok, _ = admin_token
        r = requests.get(f"{API}/gps/active", headers=H(tok), timeout=15)
        assert r.status_code == 200
