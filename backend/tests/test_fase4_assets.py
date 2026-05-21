"""Sentinel X — Fase 4 backend tests: Activos y Custodia.
Tests: Armas CRUD + unique serie + estado validation
       AsignacionArmas chain-of-custody + no doble asignación + devolver
       Nylon CRUD + unique codigo + AsignacionNylon
       Traslados CRUD + state machine (programado→en_ruta→finalizado/incidente, cancelado)
       Multi-tenant isolation + super_admin cross-tenant access
"""
import os
import uuid
import pytest
import requests
from datetime import datetime, timezone

BASE_URL = os.environ.get(
    "EXPO_PUBLIC_BACKEND_URL",
    "https://sentinel-mobile-1.preview.emergentagent.com",
).rstrip("/")
API = f"{BASE_URL}/api/v1"

ADMIN_AGS = {"tenant_code": "agsprotect", "email": "admin@agsprotect.com", "password": "Admin123"}
SUPER_SX = {"tenant_code": "sentinelx", "email": "hnavarro@sentinelx.com", "password": "Admin123"}
AGENT_AGS = {"tenant_code": "agsprotect", "codigo_empleado": "269", "pin": "12345"}


# ----------------- fixtures -----------------
@pytest.fixture(scope="session")
def admin_token():
    r = requests.post(f"{API}/auth/admin-login", json=ADMIN_AGS, timeout=15)
    assert r.status_code == 200, r.text
    return r.json()["access_token"]


@pytest.fixture(scope="session")
def super_token():
    r = requests.post(f"{API}/auth/admin-login", json=SUPER_SX, timeout=15)
    assert r.status_code == 200, r.text
    return r.json()["access_token"]


@pytest.fixture(scope="session")
def agent_token():
    r = requests.post(f"{API}/auth/field-login", json=AGENT_AGS, timeout=15)
    assert r.status_code == 200, r.text
    return r.json()["access_token"]


def H(token):
    return {"Authorization": f"Bearer {token}", "Content-Type": "application/json"}


def _tag():
    return uuid.uuid4().hex[:8]


# ----------------- ARMAS -----------------
class TestArmas:
    def test_create_arma_admin_ok(self, admin_token):
        serie = f"TEST-SR-{_tag()}"
        payload = {"tipo_arma": "Pistola", "serie": serie, "marca": "Glock", "modelo": "G19", "calibre": "9mm"}
        r = requests.post(f"{API}/armas", json=payload, headers=H(admin_token), timeout=15)
        assert r.status_code == 200, r.text
        d = r.json()
        assert d["serie"] == serie
        assert d["estado"] == "disponible"
        assert "id" in d
        assert "_id" not in d
        pytest.arma_id = d["id"]
        pytest.arma_serie = serie

    def test_create_arma_duplicate_serie_400(self, admin_token):
        payload = {"tipo_arma": "Pistola", "serie": pytest.arma_serie}
        r = requests.post(f"{API}/armas", json=payload, headers=H(admin_token), timeout=15)
        assert r.status_code == 400
        assert "Serie" in r.json()["detail"]

    def test_create_arma_invalid_estado_400(self, admin_token):
        payload = {"tipo_arma": "Pistola", "serie": f"X-{_tag()}", "estado": "perdida"}
        r = requests.post(f"{API}/armas", json=payload, headers=H(admin_token), timeout=15)
        assert r.status_code == 400

    def test_create_arma_agente_forbidden(self, agent_token):
        payload = {"tipo_arma": "Pistola", "serie": f"AG-{_tag()}"}
        r = requests.post(f"{API}/armas", json=payload, headers=H(agent_token), timeout=15)
        assert r.status_code == 403

    def test_list_armas_tenant_filtered(self, admin_token):
        r = requests.get(f"{API}/armas", headers=H(admin_token), timeout=15)
        assert r.status_code == 200
        items = r.json()
        assert isinstance(items, list)
        # All belong to the admin's empresa_id
        if items:
            empresas = {i["empresa_id"] for i in items}
            assert len(empresas) == 1


# ----------------- ASIGNACION ARMAS -----------------
class TestAsignacionArmas:
    @pytest.fixture(autouse=True, scope="class")
    def _setup(self, admin_token):
        # ensure we have an arma & an empleado
        serie = f"AS-SR-{_tag()}"
        r = requests.post(
            f"{API}/armas",
            json={"tipo_arma": "Pistola", "serie": serie},
            headers=H(admin_token), timeout=15,
        )
        assert r.status_code == 200
        pytest.aa_arma_id = r.json()["id"]

        # get an empleado (oficial) from agsprotect
        r = requests.get(f"{API}/empleados", headers=H(admin_token), timeout=15)
        assert r.status_code == 200
        empleados = [e for e in r.json() if e.get("role") == "agente_seguridad"]
        assert empleados, "Need at least one agente_seguridad seeded"
        pytest.aa_empleado_id = empleados[0]["id"]

        # also create an arma in mantenimiento
        serie2 = f"MNT-{_tag()}"
        r = requests.post(
            f"{API}/armas",
            json={"tipo_arma": "Pistola", "serie": serie2, "estado": "mantenimiento"},
            headers=H(admin_token), timeout=15,
        )
        assert r.status_code == 200
        pytest.aa_arma_mant_id = r.json()["id"]
        yield

    def test_asignar_arma_ok(self, admin_token):
        payload = {
            "arma_id": pytest.aa_arma_id,
            "empleado_id": pytest.aa_empleado_id,
            "fecha_asignacion": datetime.now(timezone.utc).date().isoformat(),
        }
        r = requests.post(f"{API}/asignaciones-armas", json=payload, headers=H(admin_token), timeout=15)
        assert r.status_code == 200, r.text
        d = r.json()
        assert d["activa"] is True
        assert d["arma_id"] == pytest.aa_arma_id
        pytest.aa_asign_id = d["id"]

        # Verify arma estado changed to "asignada"
        r2 = requests.get(f"{API}/armas", headers=H(admin_token), timeout=15)
        arma = next(a for a in r2.json() if a["id"] == pytest.aa_arma_id)
        assert arma["estado"] == "asignada"

    def test_asignar_arma_doble_400(self, admin_token):
        payload = {
            "arma_id": pytest.aa_arma_id,
            "empleado_id": pytest.aa_empleado_id,
            "fecha_asignacion": datetime.now(timezone.utc).date().isoformat(),
        }
        r = requests.post(f"{API}/asignaciones-armas", json=payload, headers=H(admin_token), timeout=15)
        assert r.status_code == 400
        assert "asignación activa" in r.json()["detail"].lower()

    def test_asignar_arma_mantenimiento_400(self, admin_token):
        payload = {
            "arma_id": pytest.aa_arma_mant_id,
            "empleado_id": pytest.aa_empleado_id,
            "fecha_asignacion": datetime.now(timezone.utc).date().isoformat(),
        }
        r = requests.post(f"{API}/asignaciones-armas", json=payload, headers=H(admin_token), timeout=15)
        assert r.status_code == 400
        assert "mantenimiento" in r.json()["detail"].lower()

    def test_devolver_ok(self, admin_token):
        r = requests.post(
            f"{API}/asignaciones-armas/{pytest.aa_asign_id}/devolver",
            json={"observaciones": "TEST devolución"},
            headers=H(admin_token), timeout=15,
        )
        assert r.status_code == 200, r.text
        d = r.json()
        assert d["activa"] is False
        assert d["fecha_devolucion"]
        assert d["recibido_por"]
        # arma must be back to disponible
        r2 = requests.get(f"{API}/armas", headers=H(admin_token), timeout=15)
        arma = next(a for a in r2.json() if a["id"] == pytest.aa_arma_id)
        assert arma["estado"] == "disponible"

    def test_devolver_ya_devuelta_400(self, admin_token):
        r = requests.post(
            f"{API}/asignaciones-armas/{pytest.aa_asign_id}/devolver",
            json={}, headers=H(admin_token), timeout=15,
        )
        assert r.status_code == 400


# ----------------- NYLON + ASIGNACIONES -----------------
class TestNylon:
    def test_create_nylon_ok(self, admin_token):
        codigo = f"NYL-{_tag()}"
        r = requests.post(
            f"{API}/nylon",
            json={"codigo": codigo, "descripcion": "TEST nylon", "medida": "5m"},
            headers=H(admin_token), timeout=15,
        )
        assert r.status_code == 200, r.text
        d = r.json()
        assert d["codigo"] == codigo
        assert d["estado"] == "disponible"
        pytest.nylon_id = d["id"]
        pytest.nylon_cod = codigo

    def test_create_nylon_duplicate_codigo_400(self, admin_token):
        r = requests.post(
            f"{API}/nylon",
            json={"codigo": pytest.nylon_cod},
            headers=H(admin_token), timeout=15,
        )
        assert r.status_code == 400
        assert "Código" in r.json()["detail"] or "ya registrado" in r.json()["detail"]

    def test_create_nylon_invalid_estado_400(self, admin_token):
        r = requests.post(
            f"{API}/nylon",
            json={"codigo": f"X-{_tag()}", "estado": "bogus"},
            headers=H(admin_token), timeout=15,
        )
        assert r.status_code == 400

    def test_asignar_nylon_updates_estado(self, admin_token):
        # need empleado
        r = requests.get(f"{API}/empleados", headers=H(admin_token), timeout=15)
        empleados = [e for e in r.json() if e.get("role") == "agente_seguridad"]
        emp_id = empleados[0]["id"]
        r = requests.post(
            f"{API}/asignaciones-nylon",
            json={
                "nylon_id": pytest.nylon_id,
                "empleado_id": emp_id,
                "fecha_entrega": datetime.now(timezone.utc).date().isoformat(),
            },
            headers=H(admin_token), timeout=15,
        )
        assert r.status_code == 200, r.text
        # verify nylon estado is now "asignado"
        r2 = requests.get(f"{API}/nylon", headers=H(admin_token), timeout=15)
        nyl = next(n for n in r2.json() if n["id"] == pytest.nylon_id)
        assert nyl["estado"] == "asignado"


# ----------------- TRASLADOS + state machine -----------------
class TestTraslados:
    @pytest.fixture(autouse=True, scope="class")
    def _setup(self, admin_token):
        # create a cliente for use
        r = requests.post(
            f"{API}/clientes",
            json={"nombre": f"TEST-CLI-{_tag()}"},
            headers=H(admin_token), timeout=15,
        )
        assert r.status_code == 200
        pytest.tr_cliente_id = r.json()["id"]
        yield

    def test_create_traslado_ok(self, admin_token):
        cod = f"TR-{_tag()}"
        r = requests.post(
            f"{API}/traslados",
            json={
                "codigo_servicio": cod,
                "cliente_id": pytest.tr_cliente_id,
                "fecha": datetime.now(timezone.utc).date().isoformat(),
            },
            headers=H(admin_token), timeout=15,
        )
        assert r.status_code == 200, r.text
        d = r.json()
        assert d["estado"] == "programado"
        pytest.tr_id = d["id"]
        pytest.tr_cod = cod

    def test_create_traslado_duplicate_codigo_400(self, admin_token):
        r = requests.post(
            f"{API}/traslados",
            json={
                "codigo_servicio": pytest.tr_cod,
                "cliente_id": pytest.tr_cliente_id,
                "fecha": datetime.now(timezone.utc).date().isoformat(),
            },
            headers=H(admin_token), timeout=15,
        )
        assert r.status_code == 400
        assert "ya existe" in r.json()["detail"].lower()

    def test_transicion_programado_en_ruta_ok(self, admin_token):
        r = requests.post(
            f"{API}/traslados/{pytest.tr_id}/transicion",
            json={"estado": "en_ruta"},
            headers=H(admin_token), timeout=15,
        )
        assert r.status_code == 200, r.text
        d = r.json()
        assert d["estado"] == "en_ruta"
        assert d["hora_salida"]

    def test_transicion_en_ruta_back_to_programado_400(self, admin_token):
        r = requests.post(
            f"{API}/traslados/{pytest.tr_id}/transicion",
            json={"estado": "programado"},
            headers=H(admin_token), timeout=15,
        )
        assert r.status_code == 400

    def test_transicion_en_ruta_finalizado_ok(self, admin_token):
        r = requests.post(
            f"{API}/traslados/{pytest.tr_id}/transicion",
            json={"estado": "finalizado"},
            headers=H(admin_token), timeout=15,
        )
        assert r.status_code == 200, r.text
        d = r.json()
        assert d["estado"] == "finalizado"
        assert d["hora_llegada"]

    def test_transicion_finalizado_back_400(self, admin_token):
        r = requests.post(
            f"{API}/traslados/{pytest.tr_id}/transicion",
            json={"estado": "en_ruta"},
            headers=H(admin_token), timeout=15,
        )
        assert r.status_code == 400

    def test_transicion_programado_cancelado_ok(self, admin_token):
        # create new traslado then cancel from programado
        cod = f"TR-C-{_tag()}"
        r = requests.post(
            f"{API}/traslados",
            json={
                "codigo_servicio": cod,
                "cliente_id": pytest.tr_cliente_id,
                "fecha": datetime.now(timezone.utc).date().isoformat(),
            },
            headers=H(admin_token), timeout=15,
        )
        tid = r.json()["id"]
        r2 = requests.post(
            f"{API}/traslados/{tid}/transicion",
            json={"estado": "cancelado"},
            headers=H(admin_token), timeout=15,
        )
        assert r2.status_code == 200, r2.text
        assert r2.json()["estado"] == "cancelado"


# ----------------- Multi-tenant isolation -----------------
class TestTenantIsolation:
    def test_super_admin_sees_cross_tenant(self, super_token, admin_token):
        # create an arma in agsprotect
        serie = f"ISO-{_tag()}"
        r = requests.post(
            f"{API}/armas",
            json={"tipo_arma": "Test", "serie": serie},
            headers=H(admin_token), timeout=15,
        )
        assert r.status_code == 200
        arma_id = r.json()["id"]

        # super_admin should see it
        r2 = requests.get(f"{API}/armas", headers=H(super_token), timeout=15)
        assert r2.status_code == 200
        ids = {a["id"] for a in r2.json()}
        assert arma_id in ids

    def test_agent_cannot_create_traslado(self, agent_token):
        r = requests.post(
            f"{API}/traslados",
            json={"codigo_servicio": f"X-{_tag()}", "cliente_id": "x", "fecha": "2026-01-01"},
            headers=H(agent_token), timeout=15,
        )
        assert r.status_code == 403
