"""Sentinel X — FASE 2 CRUD tests.
Covers: Clientes, Objetivos, Cargos, Vendedores, Tipos-Incidencia,
Empleados, Turnos, Asignaciones, Fecha-Operativa, Multi-tenant isolation.
"""
import os
import uuid
import pytest
import requests

BASE_URL = os.environ.get("EXPO_PUBLIC_BACKEND_URL", "https://sentinel-mobile-1.preview.emergentagent.com").rstrip("/")
API = f"{BASE_URL}/api/v1"


# ---------------- Fixtures ----------------
@pytest.fixture(scope="session")
def admin_token():
    r = requests.post(f"{API}/auth/admin-login", json={
        "tenant_code": "agsprotect",
        "email": "admin@agsprotect.com",
        "password": "Admin123",
    }, timeout=15)
    assert r.status_code == 200, r.text
    return r.json()["access_token"]


@pytest.fixture(scope="session")
def super_token():
    r = requests.post(f"{API}/auth/admin-login", json={
        "tenant_code": "sentinelx",
        "email": "hnavarro@sentinelx.com",
        "password": "Admin123",
    }, timeout=15)
    assert r.status_code == 200, r.text
    return r.json()["access_token"]


@pytest.fixture(scope="session")
def officer_token():
    r = requests.post(f"{API}/auth/field-login", json={
        "tenant_code": "agsprotect",
        "codigo_empleado": "269",
        "pin": "12345",
    }, timeout=15)
    if r.status_code == 429:
        pytest.skip("Rate limited from prior test runs")
    assert r.status_code == 200, r.text
    return r.json()["access_token"]


def H(tok):
    return {"Authorization": f"Bearer {tok}", "Content-Type": "application/json"}


# ---------------- Clientes ----------------
class TestClientes:
    def test_list_requires_auth(self):
        r = requests.get(f"{API}/clientes", timeout=10)
        assert r.status_code == 401

    def test_list_admin(self, admin_token):
        r = requests.get(f"{API}/clientes", headers=H(admin_token), timeout=10)
        assert r.status_code == 200
        data = r.json()
        assert isinstance(data, list)
        names = [c["nombre"] for c in data]
        assert "SERTRASA" in names
        assert "AVICOLA LA BARRANCA" in names

    def test_officer_cannot_create(self, officer_token):
        r = requests.post(f"{API}/clientes",
                          headers=H(officer_token),
                          json={"nombre": "X"}, timeout=10)
        assert r.status_code == 403

    def test_create_update_toggle_delete(self, admin_token):
        unique = f"TEST_CLI_{uuid.uuid4().hex[:6]}"
        r = requests.post(f"{API}/clientes",
                          headers=H(admin_token),
                          json={"nombre": unique, "telefono": "+507 0000-0000",
                                "empresa_id": "FAKE_FORCED"}, timeout=10)
        assert r.status_code == 200, r.text
        created = r.json()
        cid = created["id"]
        # empresa_id forced from token (not 'FAKE_FORCED')
        assert created["empresa_id"] != "FAKE_FORCED"
        assert created["nombre"] == unique
        assert created["habilitado"] is True

        # GET by id
        r2 = requests.get(f"{API}/clientes/{cid}", headers=H(admin_token), timeout=10)
        assert r2.status_code == 200
        assert r2.json()["nombre"] == unique

        # PUT update name
        r3 = requests.put(f"{API}/clientes/{cid}",
                          headers=H(admin_token),
                          json={"nombre": unique + "_UPD"}, timeout=10)
        assert r3.status_code == 200
        assert r3.json()["nombre"] == unique + "_UPD"

        # PATCH toggle
        r4 = requests.patch(f"{API}/clientes/{cid}/toggle",
                            headers=H(admin_token), timeout=10)
        assert r4.status_code == 200
        assert r4.json()["habilitado"] is False

        # DELETE soft
        r5 = requests.delete(f"{API}/clientes/{cid}",
                             headers=H(admin_token), timeout=10)
        assert r5.status_code == 200

        # verify gone from list
        r6 = requests.get(f"{API}/clientes", headers=H(admin_token), timeout=10)
        assert cid not in [c["id"] for c in r6.json()]


# ---------------- Objetivos ----------------
class TestObjetivos:
    def test_list_has_seed(self, admin_token):
        r = requests.get(f"{API}/objetivos", headers=H(admin_token), timeout=10)
        assert r.status_code == 200
        names = [o["nombre"] for o in r.json()]
        for n in ("SERTRASA", "PLANTA DE ALIMENTO", "PLANTEL SAN ANTONIO"):
            assert n in names, f"Missing seed objetivo: {n}"

    def test_create_requires_cliente_id(self, admin_token):
        r = requests.post(f"{API}/objetivos",
                          headers=H(admin_token),
                          json={"nombre": "TEST_OBJ_NO_CLI"}, timeout=10)
        assert r.status_code == 400


# ---------------- Cargos / Vendedores / Tipos ----------------
class TestRefData:
    def test_cargos_seed(self, admin_token):
        r = requests.get(f"{API}/cargos", headers=H(admin_token), timeout=10)
        assert r.status_code == 200
        names = [c["nombre"] for c in r.json()]
        for c in ("SUPERVISOR", "OFICIAL", "GERENTE"):
            assert c in names
        assert len(names) >= 7

    def test_vendedores(self, admin_token):
        r = requests.get(f"{API}/vendedores", headers=H(admin_token), timeout=10)
        assert r.status_code == 200

    def test_tipos_incidencia(self, admin_token):
        r = requests.get(f"{API}/tipos-incidencia", headers=H(admin_token), timeout=10)
        assert r.status_code == 200
        assert len(r.json()) >= 1


# ---------------- Empleados ----------------
class TestEmpleados:
    def test_list_no_secrets(self, admin_token):
        r = requests.get(f"{API}/empleados", headers=H(admin_token), timeout=10)
        assert r.status_code == 200
        emps = r.json()
        assert len(emps) >= 4
        for e in emps:
            assert "password_hash" not in e
            assert "pin_hash" not in e
            assert e["role"] in ("agente_seguridad", "supervisor", "admin_empresa")

    def test_create_and_duplicate_code(self, admin_token):
        codigo = f"T{uuid.uuid4().hex[:4].upper()}"
        r = requests.post(f"{API}/empleados",
                          headers=H(admin_token),
                          json={
                              "nombre": "TEST_EMP_" + codigo,
                              "codigo_empleado": codigo,
                              "cedula": "8-888-99999",
                          }, timeout=10)
        assert r.status_code == 200, r.text
        emp = r.json()
        assert emp["codigo_empleado"] == codigo
        assert "pin_hash" not in emp

        # duplicate
        r2 = requests.post(f"{API}/empleados",
                           headers=H(admin_token),
                           json={
                               "nombre": "DUP",
                               "codigo_empleado": codigo,
                               "cedula": "8-888-99999",
                           }, timeout=10)
        assert r2.status_code == 400

        # update cedula → PIN regen → field-login with new PIN works
        new_ced = "8-111-77777"
        r3 = requests.put(f"{API}/empleados/{emp['id']}",
                          headers=H(admin_token),
                          json={"cedula": new_ced}, timeout=10)
        assert r3.status_code == 200

        # try field login with new PIN
        r4 = requests.post(f"{API}/auth/field-login", json={
            "tenant_code": "agsprotect",
            "codigo_empleado": codigo,
            "pin": "77777",
        }, timeout=10)
        # could be 200 OR 403 (role mismatch since we created as agente_seguridad it should be 200)
        assert r4.status_code == 200, f"PIN regen broken: {r4.status_code} {r4.text}"


# ---------------- Turnos ----------------
class TestTurnos:
    def test_list(self, admin_token):
        r = requests.get(f"{API}/turnos", headers=H(admin_token), timeout=10)
        assert r.status_code == 200

    def test_create_requires_fields(self, admin_token):
        r = requests.post(f"{API}/turnos",
                          headers=H(admin_token),
                          json={"descripcion": "X"}, timeout=10)
        assert r.status_code == 400


# ---------------- Asignaciones (critical rule) ----------------
class TestAsignaciones:
    def test_one_active_per_officer_per_day(self, admin_token):
        # need officer + cliente + objetivo
        emps = requests.get(f"{API}/empleados", headers=H(admin_token), timeout=10).json()
        oficial = next((e for e in emps if e["role"] == "agente_seguridad"), None)
        assert oficial is not None
        clis = requests.get(f"{API}/clientes", headers=H(admin_token), timeout=10).json()
        objs = requests.get(f"{API}/objetivos", headers=H(admin_token), timeout=10).json()
        assert clis and objs

        fecha = f"2099-01-{uuid.uuid4().hex[:2]}"  # unique-ish far date
        # ensure no leftover
        body = {
            "oficial_id": oficial["id"],
            "cliente_id": clis[0]["id"],
            "objetivo_id": objs[0]["id"],
            "fecha": fecha,
        }
        r = requests.post(f"{API}/asignaciones", headers=H(admin_token),
                          json=body, timeout=10)
        assert r.status_code == 200, r.text
        aid = r.json()["id"]

        # second POST same officer+fecha → 400
        r2 = requests.post(f"{API}/asignaciones", headers=H(admin_token),
                           json=body, timeout=10)
        assert r2.status_code == 400
        assert "ya tiene" in r2.json().get("detail", "").lower()

        # filter
        r3 = requests.get(f"{API}/asignaciones?fecha={fecha}&oficial_id={oficial['id']}",
                          headers=H(admin_token), timeout=10)
        assert r3.status_code == 200
        items = r3.json()
        assert any(a["id"] == aid for a in items)
        assert all(a["fecha"] == fecha for a in items)

        # cleanup
        requests.delete(f"{API}/asignaciones/{aid}", headers=H(admin_token), timeout=10)


# ---------------- Fecha operativa ----------------
class TestFechaOperativa:
    def test_endpoint(self, admin_token):
        r = requests.get(f"{API}/fecha-operativa", headers=H(admin_token), timeout=10)
        assert r.status_code == 200
        data = r.json()
        for k in ("fecha_operativa", "hora_inicio_turno", "now_utc"):
            assert k in data
        assert data["hora_inicio_turno"] == "06:00"


# ---------------- Multi-tenant isolation ----------------
class TestTenantIsolation:
    def test_cross_tenant(self, admin_token, super_token):
        # admin creates a unique client
        unique = f"TEST_ISO_{uuid.uuid4().hex[:6]}"
        r = requests.post(f"{API}/clientes", headers=H(admin_token),
                          json={"nombre": unique}, timeout=10)
        assert r.status_code == 200
        cid = r.json()["id"]
        emp_id = r.json()["empresa_id"]

        # super_admin sees all tenants (cross-tenant visibility)
        rs = requests.get(f"{API}/clientes", headers=H(super_token), timeout=10)
        assert rs.status_code == 200
        sa_ids = [c["id"] for c in rs.json()]
        assert cid in sa_ids, "super_admin should see all tenants"

        # admin_empresa only sees own tenant — verify all returned items match own empresa_id
        ra = requests.get(f"{API}/clientes", headers=H(admin_token), timeout=10)
        assert all(c["empresa_id"] == emp_id for c in ra.json())

        # cleanup
        requests.delete(f"{API}/clientes/{cid}", headers=H(admin_token), timeout=10)
