"""Sentinel X — FASE 1 backend test suite.
Covers: health, tenant resolve, admin-login, field-login, /me, JWT claims, rate limit.
"""
import os
import time
import pytest
import requests
import jwt

BASE = os.environ.get("EXPO_PUBLIC_BACKEND_URL", "https://sentinel-mobile-1.preview.emergentagent.com").rstrip("/")
API = f"{BASE}/api/v1"
JWT_SECRET = "sentinelx-dev-secret-change-in-production-2026"


# ---------------- Health ----------------
class TestHealth:
    def test_health_ok(self):
        r = requests.get(f"{API}/health", timeout=15)
        assert r.status_code == 200
        data = r.json()
        assert data["status"] == "ok"
        assert data["service"] == "sentinel-x"


# ---------------- Tenant resolution ----------------
class TestTenantResolve:
    def test_resolve_agsprotect(self):
        r = requests.get(f"{API}/tenants/resolve/agsprotect", timeout=15)
        assert r.status_code == 200
        d = r.json()
        assert d["dominio_empresa"] == "agsprotect"
        assert d["nombre"] == "AGS PROTECT"
        assert d["color_primario"] == "#00E5FF"
        assert d["qr_payload"] == "sentinelx://tenant/agsprotect"
        assert "id" in d

    def test_resolve_sentinelx_global(self):
        r = requests.get(f"{API}/tenants/resolve/sentinelx", timeout=15)
        assert r.status_code == 200
        assert r.json()["nombre"] == "Sentinel X (Global)"

    def test_resolve_unknown_404(self):
        r = requests.get(f"{API}/tenants/resolve/inexistente", timeout=15)
        assert r.status_code == 404


# ---------------- Admin login ----------------
class TestAdminLogin:
    def test_super_admin_ok(self):
        r = requests.post(f"{API}/auth/admin-login", json={
            "tenant_code": "sentinelx",
            "email": "hnavarro@sentinelx.com",
            "password": "Admin123",
        }, timeout=15)
        assert r.status_code == 200, r.text
        d = r.json()
        assert d["token_type"] == "bearer"
        assert d["access_token"]
        assert d["user"]["role"] == "super_admin"
        assert d["empresa"]["dominio_empresa"] == "sentinelx"
        # JWT claims
        payload = jwt.decode(d["access_token"], JWT_SECRET, algorithms=["HS256"])
        assert payload["role"] == "super_admin"
        assert payload["empresa_id"] == d["empresa"]["id"]
        assert payload["sub"] == d["user"]["id"]

    def test_admin_empresa_ok(self):
        r = requests.post(f"{API}/auth/admin-login", json={
            "tenant_code": "agsprotect",
            "email": "admin@agsprotect.com",
            "password": "Admin123",
        }, timeout=15)
        assert r.status_code == 200, r.text
        d = r.json()
        assert d["user"]["role"] == "admin_empresa"
        assert d["empresa"]["dominio_empresa"] == "agsprotect"
        # Multi-tenant isolation: empresa_id present in JWT
        payload = jwt.decode(d["access_token"], JWT_SECRET, algorithms=["HS256"])
        assert payload["empresa_id"] == d["empresa"]["id"]

    def test_supervisor_ok(self):
        r = requests.post(f"{API}/auth/admin-login", json={
            "tenant_code": "agsprotect",
            "email": "supervisor@agsprotect.com",
            "password": "Super123",
        }, timeout=15)
        assert r.status_code == 200
        assert r.json()["user"]["role"] == "supervisor"

    def test_wrong_password(self):
        r = requests.post(f"{API}/auth/admin-login", json={
            "tenant_code": "agsprotect",
            "email": "admin@agsprotect.com",
            "password": "WrongPass",
        }, timeout=15)
        assert r.status_code == 400
        assert "Credenciales" in r.json().get("detail", "")

    def test_wrong_tenant_code(self):
        r = requests.post(f"{API}/auth/admin-login", json={
            "tenant_code": "nonexistent",
            "email": "admin@agsprotect.com",
            "password": "Admin123",
        }, timeout=15)
        assert r.status_code == 400

    def test_unknown_email(self):
        r = requests.post(f"{API}/auth/admin-login", json={
            "tenant_code": "agsprotect",
            "email": "ghost@agsprotect.com",
            "password": "Admin123",
        }, timeout=15)
        assert r.status_code == 400

    def test_admin_endpoint_refuses_officer(self):
        """An officer has no password_hash, so admin endpoint must reject."""
        r = requests.post(f"{API}/auth/admin-login", json={
            "tenant_code": "agsprotect",
            "email": "miguel@agsprotect.com",  # officer has no email
            "password": "12345",
        }, timeout=15)
        assert r.status_code == 400


# ---------------- Field login (PIN) ----------------
class TestFieldLogin:
    def test_field_login_ok(self):
        r = requests.post(f"{API}/auth/field-login", json={
            "tenant_code": "agsprotect",
            "codigo_empleado": "269",
            "pin": "12345",
        }, timeout=15)
        assert r.status_code == 200, r.text
        d = r.json()
        assert d["user"]["role"] == "agente_seguridad"
        assert d["user"]["codigo_empleado"] == "269"
        assert d["empresa"]["dominio_empresa"] == "agsprotect"
        payload = jwt.decode(d["access_token"], JWT_SECRET, algorithms=["HS256"])
        assert payload["role"] == "agente_seguridad"
        assert payload["empresa_id"]

    def test_field_login_refuses_admin(self):
        """Admin user has no codigo_empleado, must 400."""
        r = requests.post(f"{API}/auth/field-login", json={
            "tenant_code": "agsprotect",
            "codigo_empleado": "ADMIN",
            "pin": "Admin123",
        }, timeout=15)
        assert r.status_code == 400

    def test_field_login_wrong_pin_and_rate_limit(self):
        # Use a fresh codigo (110) to avoid contaminating counters for other tests
        codigo = "110"
        # 5 wrong attempts should each return 400
        for i in range(5):
            r = requests.post(f"{API}/auth/field-login", json={
                "tenant_code": "agsprotect",
                "codigo_empleado": codigo,
                "pin": "00000",
            }, timeout=15)
            assert r.status_code == 400, f"attempt {i} got {r.status_code}"
        # 6th attempt (even with correct PIN) should be 429
        r = requests.post(f"{API}/auth/field-login", json={
            "tenant_code": "agsprotect",
            "codigo_empleado": codigo,
            "pin": "54321",  # actual correct PIN for 110
        }, timeout=15)
        assert r.status_code == 429


# ---------------- /auth/me ----------------
class TestMe:
    @pytest.fixture(scope="class")
    def admin_token(self):
        r = requests.post(f"{API}/auth/admin-login", json={
            "tenant_code": "agsprotect",
            "email": "admin@agsprotect.com",
            "password": "Admin123",
        }, timeout=15)
        assert r.status_code == 200
        return r.json()["access_token"]

    def test_me_ok(self, admin_token):
        r = requests.get(f"{API}/auth/me",
                         headers={"Authorization": f"Bearer {admin_token}"},
                         timeout=15)
        assert r.status_code == 200, r.text
        d = r.json()
        assert d["user"]["role"] == "admin_empresa"
        assert d["empresa"]["dominio_empresa"] == "agsprotect"

    def test_me_no_token(self):
        r = requests.get(f"{API}/auth/me", timeout=15)
        assert r.status_code == 401

    def test_me_invalid_token(self):
        r = requests.get(f"{API}/auth/me",
                         headers={"Authorization": "Bearer garbage.token.here"},
                         timeout=15)
        assert r.status_code == 401
