"""Fase 3 — Guard operational routes integration tests.

Tests:
- /api/v1/oficial/turno-actual
- /api/v1/bitacora (POST/GET with tenant/role isolation)
- /api/v1/bitacora/transcribe (Whisper via Emergent gateway)
- /api/v1/rondines
- /api/v1/produccion (conditional on requiere_produccion)
- /api/v1/mortandad (conditional on requiere_mortandad)
- /api/v1/fecha-operativa
"""
import io
import os
import pytest
import requests

BASE_URL = os.environ.get(
    "EXPO_BACKEND_URL", "https://sentinel-mobile-1.preview.emergentagent.com"
).rstrip("/")
API = f"{BASE_URL}/api/v1"


# ---------- Helpers ----------
def _admin_login():
    r = requests.post(
        f"{API}/auth/admin-login",
        json={
            "tenant_code": "agsprotect",
            "email": "admin@agsprotect.com",
            "password": "Admin123",
        },
        timeout=15,
    )
    assert r.status_code == 200, r.text
    return r.json()


def _field_login(codigo, pin):
    r = requests.post(
        f"{API}/auth/field-login",
        json={"tenant_code": "agsprotect", "codigo_empleado": codigo, "pin": pin},
        timeout=15,
    )
    assert r.status_code == 200, r.text
    return r.json()


def _h(tok):
    return {"Authorization": f"Bearer {tok}"}


# ---------- Fixtures (module scope: tokens + fecha + asignacion seeding) ----------
@pytest.fixture(scope="module")
def admin():
    return _admin_login()


@pytest.fixture(scope="module")
def admin_tok(admin):
    return admin["access_token"]


@pytest.fixture(scope="module")
def empresa_id(admin):
    return admin["empresa"]["id"]


@pytest.fixture(scope="module")
def fecha(admin_tok):
    r = requests.get(f"{API}/fecha-operativa", headers=_h(admin_tok), timeout=10)
    assert r.status_code == 200, r.text
    return r.json()["fecha_operativa"]


@pytest.fixture(scope="module")
def empleados(admin_tok):
    r = requests.get(f"{API}/empleados", headers=_h(admin_tok), timeout=10)
    assert r.status_code == 200
    by_codigo = {e["codigo_empleado"]: e for e in r.json() if e.get("codigo_empleado")}
    return by_codigo


@pytest.fixture(scope="module")
def objetivos(admin_tok):
    r = requests.get(f"{API}/objetivos", headers=_h(admin_tok), timeout=10)
    assert r.status_code == 200
    return {o["nombre"]: o for o in r.json()}


@pytest.fixture(scope="module")
def miguel_asignacion(admin_tok, empleados, objetivos, fecha):
    """Ensure Miguel (269) has an assignment to PLANTEL SAN ANTONIO for `fecha`."""
    miguel = empleados["269"]
    obj = objetivos["PLANTEL SAN ANTONIO"]
    # Look for existing
    r = requests.get(
        f"{API}/asignaciones?fecha={fecha}&oficial_id={miguel['id']}",
        headers=_h(admin_tok),
        timeout=10,
    )
    existing = [a for a in r.json() if a.get("habilitado") and not a.get("deleted_at")]
    if existing:
        return existing[0]
    payload = {
        "oficial_id": miguel["id"],
        "cliente_id": obj["cliente_id"],
        "objetivo_id": obj["id"],
        "fecha": fecha,
    }
    r = requests.post(
        f"{API}/asignaciones", json=payload, headers=_h(admin_tok), timeout=10
    )
    assert r.status_code in (200, 201), r.text
    return r.json()


@pytest.fixture(scope="module")
def miguel_tok(miguel_asignacion):
    # Login Miguel after assignment exists
    return _field_login("269", "12345")["access_token"]


@pytest.fixture(scope="module")
def cristobal_tok():
    # Cristobal has NO assignment by default
    return _field_login("352", "67890")["access_token"]


# ---------- TESTS ----------

# fecha-operativa
class TestFechaOperativa:
    def test_returns_yyyy_mm_dd(self, admin_tok):
        r = requests.get(f"{API}/fecha-operativa", headers=_h(admin_tok), timeout=10)
        assert r.status_code == 200
        f = r.json()["fecha_operativa"]
        assert len(f) == 10 and f[4] == "-" and f[7] == "-"


# turno-actual
class TestTurnoActual:
    def test_turno_actual_with_miguel(self, miguel_tok, fecha):
        r = requests.get(f"{API}/oficial/turno-actual", headers=_h(miguel_tok), timeout=10)
        assert r.status_code == 200, r.text
        data = r.json()
        assert data["fecha_operativa"] == fecha
        assert data["asignacion"] is not None
        assert data["objetivo"] is not None
        assert data["objetivo"]["nombre"] == "PLANTEL SAN ANTONIO"
        assert data["cliente"] is not None

    def test_turno_actual_cristobal_no_asignacion(self, cristobal_tok, fecha):
        r = requests.get(f"{API}/oficial/turno-actual", headers=_h(cristobal_tok), timeout=10)
        assert r.status_code == 200
        data = r.json()
        assert data["fecha_operativa"] == fecha
        assert data["asignacion"] is None
        assert data["objetivo"] is None


# bitacora
class TestBitacora:
    def test_create_bitacora_ok(self, miguel_tok, miguel_asignacion, fecha):
        payload = {"descripcion": "TEST_F3 Inicio de turno sin novedades", "origen": "texto"}
        r = requests.post(f"{API}/bitacora", json=payload, headers=_h(miguel_tok), timeout=10)
        assert r.status_code == 200, r.text
        d = r.json()
        assert d["descripcion"] == payload["descripcion"]
        assert d["oficial_id"] == miguel_asignacion["oficial_id"]
        assert d["objetivo_id"] == miguel_asignacion["objetivo_id"]
        assert d["fecha_operativa"] == fecha
        assert "id" in d

    def test_create_bitacora_empty_description_400(self, miguel_tok):
        r = requests.post(
            f"{API}/bitacora", json={"descripcion": "   "}, headers=_h(miguel_tok), timeout=10
        )
        assert r.status_code == 400
        assert "descripción" in r.json()["detail"].lower() or "descripcion" in r.json()["detail"].lower()

    def test_create_bitacora_no_assignment_400(self, cristobal_tok):
        r = requests.post(
            f"{API}/bitacora",
            json={"descripcion": "TEST_F3 sin asignacion"},
            headers=_h(cristobal_tok),
            timeout=10,
        )
        assert r.status_code == 400
        assert "asignaci" in r.json()["detail"].lower()

    def test_list_bitacora_miguel_only_own(self, miguel_tok):
        r = requests.get(f"{API}/bitacora", headers=_h(miguel_tok), timeout=10)
        assert r.status_code == 200
        entries = r.json()
        assert len(entries) >= 1
        # All entries must be Miguel's
        oficial_ids = {e["oficial_id"] for e in entries}
        assert len(oficial_ids) == 1

    def test_list_bitacora_admin_sees_all_in_empresa(self, admin_tok, empresa_id):
        r = requests.get(f"{API}/bitacora", headers=_h(admin_tok), timeout=10)
        assert r.status_code == 200
        entries = r.json()
        assert all(e["empresa_id"] == empresa_id for e in entries)


# multi-tenant isolation: super_admin from sentinelx domain should NOT see agsprotect bitacora in its tenant query
class TestMultiTenant:
    def test_super_admin_sees_cross_tenant_but_agsprotect_isolated(self, empresa_id):
        # Login as super_admin (sentinelx) — super_admin DOES see all tenants per Fase 2 design,
        # but a *different empresa admin* should not see agsprotect data.
        # We assert agsprotect admin only sees own empresa (already in TestBitacora).
        # Here, just verify super_admin can see (cross-tenant) — ensures route still alive.
        r = requests.post(
            f"{API}/auth/admin-login",
            json={
                "tenant_code": "sentinelx",
                "email": "hnavarro@sentinelx.com",
                "password": "Admin123",
            },
            timeout=10,
        )
        assert r.status_code == 200
        super_tok = r.json()["access_token"]
        r = requests.get(f"{API}/bitacora", headers=_h(super_tok), timeout=10)
        assert r.status_code == 200
        # super_admin lists ALL bitacora — should include agsprotect entries created
        entries = r.json()
        assert any(e["empresa_id"] == empresa_id for e in entries)


# rondines
class TestRondines:
    def test_create_rondin_ok(self, miguel_tok, fecha):
        payload = {"qr_contenido": "TEST_F3_QR://punto1", "lat": 8.98, "lng": -79.51}
        r = requests.post(f"{API}/rondines", json=payload, headers=_h(miguel_tok), timeout=10)
        assert r.status_code == 200, r.text
        d = r.json()
        assert d["qr_contenido"] == payload["qr_contenido"]
        assert d["fecha_operativa"] == fecha

    def test_create_rondin_empty_qr_400(self, miguel_tok):
        r = requests.post(
            f"{API}/rondines", json={"qr_contenido": ""}, headers=_h(miguel_tok), timeout=10
        )
        assert r.status_code == 400


# produccion
class TestProduccion:
    def test_create_produccion_ok_miguel_avicola(self, miguel_tok, fecha):
        payload = {
            "galera": "G1",
            "cantidad_huevo_blanco": 1200,
            "cantidad_huevo_rojo": 800,
        }
        r = requests.post(f"{API}/produccion", json=payload, headers=_h(miguel_tok), timeout=10)
        assert r.status_code == 200, r.text
        d = r.json()
        assert d["total"] == 2000
        assert d["cantidad_huevo_blanco"] == 1200
        assert d["cantidad_huevo_rojo"] == 800
        assert d["galera"] == "G1"
        assert d["fecha_operativa"] == fecha

    def test_produccion_industrial_rejected(self, admin_tok, empleados, objetivos, fecha):
        """Create a temp assignment for Cristobal to SERTRASA (industrial), login, POST produccion → 400."""
        cristobal = empleados["352"]
        sertrasa = objetivos["SERTRASA"]
        # First, look if Cristobal already has an assignment today; if so, soft-delete to swap
        r = requests.get(
            f"{API}/asignaciones?fecha={fecha}&oficial_id={cristobal['id']}",
            headers=_h(admin_tok),
            timeout=10,
        )
        for a in r.json():
            if a.get("habilitado") and not a.get("deleted_at"):
                requests.delete(
                    f"{API}/asignaciones/{a['id']}", headers=_h(admin_tok), timeout=10
                )
        # Create new assignment to SERTRASA
        r = requests.post(
            f"{API}/asignaciones",
            json={
                "oficial_id": cristobal["id"],
                "cliente_id": sertrasa["cliente_id"],
                "objetivo_id": sertrasa["id"],
                "fecha": fecha,
            },
            headers=_h(admin_tok),
            timeout=10,
        )
        assert r.status_code in (200, 201), r.text
        asign_id = r.json()["id"]
        try:
            cris_tok = _field_login("352", "67890")["access_token"]
            r = requests.post(
                f"{API}/produccion",
                json={"galera": "X", "cantidad_huevo_blanco": 10},
                headers=_h(cris_tok),
                timeout=10,
            )
            assert r.status_code == 400, r.text
            assert "producción" in r.json()["detail"].lower() or "produccion" in r.json()["detail"].lower()

            # Also: mortandad on industrial → 400
            r2 = requests.post(
                f"{API}/mortandad",
                json={"cantidad_aves_muertas": 3},
                headers=_h(cris_tok),
                timeout=10,
            )
            assert r2.status_code == 400, r2.text
            assert "mortandad" in r2.json()["detail"].lower()
        finally:
            requests.delete(f"{API}/asignaciones/{asign_id}", headers=_h(admin_tok), timeout=10)


# mortandad (positive case)
class TestMortandad:
    def test_create_mortandad_ok_miguel(self, miguel_tok, fecha):
        payload = {"cantidad_aves_muertas": 5, "observaciones": "TEST_F3 baja normal"}
        r = requests.post(f"{API}/mortandad", json=payload, headers=_h(miguel_tok), timeout=10)
        assert r.status_code == 200, r.text
        d = r.json()
        assert d["cantidad_aves_muertas"] == 5
        assert d["fecha_operativa"] == fecha


# Whisper transcribe — endpoint must exist & handle errors gracefully (NOT 404/500)
class TestTranscribe:
    def test_transcribe_endpoint_responds(self, miguel_tok):
        # Tiny fake "wav" header (not a real audio, expecting upstream to fail with 502)
        fake = b"RIFF$\x00\x00\x00WAVEfmt " + b"\x00" * 32
        files = {"file": ("clip.wav", io.BytesIO(fake), "audio/wav")}
        data = {"language": "es"}
        r = requests.post(
            f"{API}/bitacora/transcribe",
            files=files,
            data=data,
            headers={"Authorization": f"Bearer {miguel_tok}"},
            timeout=60,
        )
        # Must NOT be 404 or unhandled 500
        assert r.status_code != 404, "Endpoint does not exist"
        assert r.status_code in (200, 400, 502), f"Unexpected status {r.status_code}: {r.text}"
        if r.status_code == 502:
            # Should contain meaningful detail
            assert "detail" in r.json()
            assert len(r.json()["detail"]) > 0

    def test_transcribe_empty_file_400(self, miguel_tok):
        files = {"file": ("empty.wav", io.BytesIO(b""), "audio/wav")}
        r = requests.post(
            f"{API}/bitacora/transcribe",
            files=files,
            data={"language": "es"},
            headers={"Authorization": f"Bearer {miguel_tok}"},
            timeout=15,
        )
        assert r.status_code == 400
