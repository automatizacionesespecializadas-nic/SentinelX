# Iter 78 — Attendance (Inicia/Finaliza turno) + selfie evidence + 5-min grace + proximo_turno
# Runs against the public preview URL; seeds TEST_ guards/turnos/asignaciones directly in
# the Mongo the backend uses (MONGO_PUBLIC_URL / RAILWAY_DB_NAME) and cleans them up by id.
import os
import uuid
import base64
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

import bcrypt
import pytest
import requests
from pymongo import MongoClient

BASE_URL = os.environ.get("EXPO_PUBLIC_BACKEND_URL") or os.environ.get("EXPO_BACKEND_URL")
if not BASE_URL:
    with open("/app/frontend/.env") as fh:
        for line in fh:
            if line.startswith("EXPO_PUBLIC_BACKEND_URL=") or line.startswith("EXPO_BACKEND_URL="):
                BASE_URL = line.split("=", 1)[1].strip().strip('"')
BASE_URL = BASE_URL.rstrip("/")
API = f"{BASE_URL}/api/v1"

TENANT = "ultraseguridad"
PIN = "4826"
FOTO = base64.b64encode(b"\xff\xd8\xff\xe0TEST_SELFIE_JPEG" + os.urandom(64)).decode()

_mongo = MongoClient(os.environ.get("MONGO_PUBLIC_URL") or os.environ["MONGO_URL"], serverSelectionTimeoutMS=15000)
db = _mongo[os.environ.get("RAILWAY_DB_NAME") or os.environ["DB_NAME"]]

CREATED = {"usuarios": [], "turnos": [], "asignaciones": []}


def _emp():
    return db.empresas.find_one({"dominio_empresa": TENANT, "deleted_at": None})


def _now_local():
    emp = _emp()
    return datetime.now(timezone.utc).astimezone(ZoneInfo(emp.get("timezone") or "America/Panama"))


def _hhmm(dt):
    return dt.strftime("%H:%M")


def seed_guard(label, hora_inicio, hora_fin, duracion, fecha_ini, fecha_fin, nombre_turno=None):
    emp = _emp()
    obj = db.objetivos.find_one({"empresa_id": emp["id"], "deleted_at": None}, {"_id": 0})
    uid, tid, aid = str(uuid.uuid4()), str(uuid.uuid4()), str(uuid.uuid4())
    codigo = f"TEST_{label}_{uid[:6]}"
    db.usuarios.insert_one({
        "id": uid, "empresa_id": emp["id"], "nombre": f"TEST_{label}", "role": "agente_seguridad",
        "email": f"test_{uid[:8]}@ultraseguridad.com", "codigo_empleado": codigo,
        "pin_hash": bcrypt.hashpw(PIN.encode(), bcrypt.gensalt()).decode(),
        "is_active": True, "deleted_at": None, "created_at": datetime.utcnow(),
        "must_change_password": False,
    })
    CREATED["usuarios"].append(uid)
    db.turnos.insert_one({
        "id": tid, "empresa_id": emp["id"], "nombre": nombre_turno or f"TEST_Turno_{label}",
        "hora_inicio": hora_inicio, "hora_fin": hora_fin, "duracion_horas": duracion,
        "deleted_at": None, "created_at": datetime.utcnow(),
    })
    CREATED["turnos"].append(tid)
    db.asignaciones.insert_one({
        "id": aid, "empresa_id": emp["id"], "oficial_id": uid,
        "cliente_id": obj["cliente_id"], "objetivo_id": obj["id"],
        "fecha": fecha_ini, "fecha_fin": fecha_fin, "turno_id": tid,
        "puesto_id": None, "relevo_id": None, "habilitado": True,
        "deleted_at": None, "created_at": datetime.utcnow(),
    })
    CREATED["asignaciones"].append(aid)
    return {"id": uid, "codigo": codigo, "turno_id": tid, "asign_id": aid}


def login(g, foto=None):
    body = {"tenant_code": TENANT, "codigo_empleado": g["codigo"], "pin": PIN}
    if foto is not None:
        body["foto_login_base64"] = foto
    r = requests.post(f"{API}/auth/field-login", json=body, timeout=30)
    assert r.status_code == 200, r.text
    return r.json()["access_token"]


def bitacoras(uid, prefix):
    return list(db.bitacora.find(
        {"oficial_id": uid, "deleted_at": None, "descripcion": {"$regex": f"^{prefix}"}}, {"_id": 0}
    ))


@pytest.fixture(scope="module", autouse=True)
def cleanup():
    yield
    uids = CREATED["usuarios"]
    if uids:
        db.bitacora.delete_many({"oficial_id": {"$in": uids}})
        db.usuarios.delete_many({"id": {"$in": uids}})
    if CREATED["turnos"]:
        db.turnos.delete_many({"id": {"$in": CREATED["turnos"]}})
    if CREATED["asignaciones"]:
        db.asignaciones.delete_many({"id": {"$in": CREATED["asignaciones"]}})


@pytest.fixture(scope="module")
def today():
    return _now_local().date()


# ---------- Selfie evidence on 'Inicia turno' ----------
class TestShiftStartSelfie:
    def test_login_with_photo_creates_inicia_with_evidence(self, today):
        g = seed_guard("SELFIE", "00:00", "23:59", 12, today.isoformat(), (today + timedelta(days=3)).isoformat())
        login(g, foto=FOTO)
        rows = bitacoras(g["id"], "Inicia turno")
        assert len(rows) == 1
        assert rows[0]["evidencia_base64"] == FOTO
        assert rows[0]["descripcion"].startswith("Inicia turno TEST_Turno_SELFIE")
        # idempotent second login with different photo → no new row, original kept
        login(g, foto=FOTO + "AA")
        rows2 = bitacoras(g["id"], "Inicia turno")
        assert len(rows2) == 1 and rows2[0]["evidencia_base64"] == FOTO
        TestShiftStartSelfie.g = g

    def test_login_without_photo_has_null_evidence(self, today):
        g = seed_guard("NOFOTO", "00:00", "23:59", 12, today.isoformat(), today.isoformat())
        login(g)
        rows = bitacoras(g["id"], "Inicia turno")
        assert len(rows) == 1 and rows[0].get("evidencia_base64") is None
        TestShiftStartSelfie.g2 = g


# ---------- Logout origen (sistema / guardia) ----------
class TestShiftEndOrigen:
    def test_logout_origen_sistema(self, today):
        g = seed_guard("SIS", "00:00", "23:59", 12, today.isoformat(), today.isoformat())
        tok = login(g, foto=FOTO)
        r = requests.post(f"{API}/auth/field-logout?origen=sistema", headers={"Authorization": f"Bearer {tok}"}, timeout=30)
        assert r.status_code == 200 and r.json() == {"ok": True}
        rows = bitacoras(g["id"], "Finaliza turno")
        assert len(rows) == 1
        assert rows[0]["descripcion"].endswith("(cierre por sistema)"), rows[0]["descripcion"]

    def test_logout_default_guardia(self, today):
        g = seed_guard("GUA", "00:00", "23:59", 12, today.isoformat(), today.isoformat())
        tok = login(g)
        r = requests.post(f"{API}/auth/field-logout", headers={"Authorization": f"Bearer {tok}"}, timeout=30)
        assert r.status_code == 200
        rows = bitacoras(g["id"], "Finaliza turno")
        assert len(rows) == 1 and rows[0]["descripcion"].endswith("(cierre por guardia)")
        # idempotent: second logout (sistema) does not create a second row
        tok2 = login(g)
        requests.post(f"{API}/auth/field-logout?origen=sistema", headers={"Authorization": f"Bearer {tok2}"}, timeout=30)
        assert len(bitacoras(g["id"], "Finaliza turno")) == 1

    def test_logout_invalid_origen_falls_back_to_guardia(self, today):
        g = seed_guard("BAD", "00:00", "23:59", 12, today.isoformat(), today.isoformat())
        tok = login(g)
        r = requests.post(f"{API}/auth/field-logout?origen=hacker", headers={"Authorization": f"Bearer {tok}"}, timeout=30)
        assert r.status_code == 200
        rows = bitacoras(g["id"], "Finaliza turno")
        assert len(rows) == 1 and rows[0]["descripcion"].endswith("(cierre por guardia)")

    def test_logout_requires_auth(self):
        r = requests.post(f"{API}/auth/field-logout?origen=sistema", timeout=30)
        assert r.status_code in (401, 403)


# ---------- turno-actual: 5-min grace ----------
class TestTurnoActualGrace:
    def _turno_actual(self, tok):
        r = requests.get(f"{API}/oficial/turno-actual", headers={"Authorization": f"Bearer {tok}"}, timeout=30)
        assert r.status_code == 200, r.text
        return r.json()

    def test_within_grace_returns_asignacion(self, today):
        now = _now_local()
        if now.hour < 1:
            pytest.skip("too close to midnight")
        g = seed_guard("GR_IN", _hhmm(now - timedelta(minutes=50)), _hhmm(now - timedelta(minutes=2)), 12,
                       today.isoformat(), today.isoformat())
        d = self._turno_actual(login(g))
        assert d["asignacion"] is not None and d["asignacion"]["id"] == g["asign_id"]
        assert d["turno"]["id"] == g["turno_id"]

    def test_after_grace_returns_none(self, today):
        now = _now_local()
        if now.hour < 1:
            pytest.skip("too close to midnight")
        g = seed_guard("GR_OUT", _hhmm(now - timedelta(minutes=50)), _hhmm(now - timedelta(minutes=7)), 12,
                       today.isoformat(), today.isoformat())
        d = self._turno_actual(login(g))
        assert d["asignacion"] is None and d["turno"] is None and d["objetivo"] is None
        assert d["proximo_turno"] is None  # single-day assignment, nothing future

    def test_old_30min_window_no_longer_applies(self, today):
        now = _now_local()
        if now.hour < 1:
            pytest.skip("too close to midnight")
        g = seed_guard("GR_20", _hhmm(now - timedelta(minutes=50)), _hhmm(now - timedelta(minutes=20)), 12,
                       today.isoformat(), today.isoformat())
        d = self._turno_actual(login(g))
        assert d["asignacion"] is None


# ---------- turno-actual: proximo_turno ----------
class TestProximoTurno:
    def test_next_day_same_assignment(self, today):
        g = seed_guard("PX_TOM", "00:00", "00:01", 12, today.isoformat(), (today + timedelta(days=5)).isoformat())
        tok = login(g)
        d = requests.get(f"{API}/oficial/turno-actual", headers={"Authorization": f"Bearer {tok}"}, timeout=30).json()
        assert d["proximo_turno"] is not None
        assert d["proximo_turno"]["fecha"] == (today + timedelta(days=1)).isoformat()
        assert d["proximo_turno"]["turno"]["nombre"] == "TEST_Turno_PX_TOM"
        assert d["proximo_turno"]["objetivo"]["nombre"]

    def test_same_day_later_shift(self, today):
        now = _now_local()
        if now.hour >= 20:
            pytest.skip("not enough day left")
        g = seed_guard("PX_SAME", _hhmm(now + timedelta(hours=2)), _hhmm(now + timedelta(hours=3)), 12,
                       today.isoformat(), today.isoformat())
        tok = login(g)
        d = requests.get(f"{API}/oficial/turno-actual", headers={"Authorization": f"Bearer {tok}"}, timeout=30).json()
        assert d["asignacion"] is None  # before apertura
        assert d["proximo_turno"] is not None and d["proximo_turno"]["fecha"] == today.isoformat()

    def test_future_assignment_other_day(self, today):
        start = today + timedelta(days=4)
        g = seed_guard("PX_FUT", "06:00", "18:00", 12, start.isoformat(), start.isoformat())
        tok = login(g)
        d = requests.get(f"{API}/oficial/turno-actual", headers={"Authorization": f"Bearer {tok}"}, timeout=30).json()
        assert d["asignacion"] is None
        assert d["proximo_turno"] and d["proximo_turno"]["fecha"] == start.isoformat()

    def test_24h_pattern_skips_rest_day(self, today):
        g = seed_guard("PX_24", "00:00", "00:00", 24, today.isoformat(), (today + timedelta(days=6)).isoformat())
        tok = login(g)
        d = requests.get(f"{API}/oficial/turno-actual", headers={"Authorization": f"Bearer {tok}"}, timeout=30).json()
        assert d["proximo_turno"] and d["proximo_turno"]["fecha"] == (today + timedelta(days=2)).isoformat()


# ---------- Robustness: duracion_horas as string ----------
class TestDuracionString:
    def test_duracion_string_12_assignment_from_yesterday(self, today):
        g = seed_guard("DUR12", "00:00", "23:59", "12", (today - timedelta(days=1)).isoformat(),
                       (today + timedelta(days=1)).isoformat())
        login(g, foto=FOTO)
        rows = bitacoras(g["id"], "Inicia turno")
        assert len(rows) == 1 and rows[0]["evidencia_base64"] == FOTO

    def test_duracion_string_24_working_day(self, today):
        # started 2 days ago → today is a working day (even offset); exercises _is_turno_extensible("24")
        g = seed_guard("DUR24", "00:00", "00:00", "24", (today - timedelta(days=2)).isoformat(),
                       (today + timedelta(days=2)).isoformat())
        login(g, foto=FOTO)
        rows = bitacoras(g["id"], "Inicia turno")
        assert len(rows) == 1 and rows[0]["evidencia_base64"] == FOTO

    def test_duracion_string_24_rest_day_no_bitacora(self, today):
        g = seed_guard("DUR24R", "00:00", "00:00", "24", (today - timedelta(days=1)).isoformat(),
                       (today + timedelta(days=2)).isoformat())
        login(g, foto=FOTO)
        assert len(bitacoras(g["id"], "Inicia turno")) == 0
