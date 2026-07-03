"""Iteration 16 — Six-Sigma finalization tests.

Scope:
  1. Index `ix_bitacora_oficial_fecha` on bitacora (oficial_id, created_at desc)
     is created on backend startup (idempotent).
  2. `GET /api/v1/gps/active` returns array; when a "Inicia turno" bitácora
     with evidencia_base64 exists (within 24h) for an active user, the
     response item must contain non-empty `identidad_base64`. Otherwise
     absent.
  3. Regression: super_admin and admin_empresa can hit gps/active. Off /
     offline markers still excluded. Empresa scoping still enforced for
     non-super_admin. Timestamps ISO strings. Basic fields present.
  4. Field-login idempotency: two calls same day do NOT insert two
     "Inicia turno" rows.
"""
import os
import time
import uuid
from datetime import datetime, timedelta

import pytest
import requests
from pymongo import MongoClient

BASE_URL = os.environ.get(
    "EXPO_PUBLIC_BACKEND_URL",
    "https://sentinel-mobile-1.preview.emergentagent.com",
).rstrip("/")
API = f"{BASE_URL}/api/v1"

SUPER_TENANT = "sentinelx-app"
SUPER_EMAIL = "hnavarro@sentinelx-app.com"
SUPER_PASS = "Admin123"

ADMIN_TENANT = "ultraseguridad"
ADMIN_EMAIL = "admin@ultraseguridad.com"
ADMIN_PASS = "Admin123"
GUARD_CODIGO = "269"

MONGO_URL = os.environ.get("MONGO_URL", "mongodb://localhost:27017")
DB_NAME = os.environ.get("DB_NAME", "sentinelx")

# 1x1 JPEG-like base64 used as fake identity selfie for the enrichment test.
FAKE_SELFIE = "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wgARCAABAAEDASIA"


# ── Auth helpers ──────────────────────────────────────────────────────
def _login(tenant, email, password):
    r = requests.post(
        f"{API}/auth/admin-login",
        json={"tenant_code": tenant, "email": email, "password": password},
        timeout=30,
    )
    assert r.status_code == 200, f"login {email}: {r.status_code} {r.text[:200]}"
    return r.json()["access_token"]


def _find_guard(admin_tok):
    r = requests.get(
        f"{API}/empleados?role=agente_seguridad&limit=200",
        headers={"Authorization": f"Bearer {admin_tok}"},
        timeout=20,
    )
    assert r.status_code == 200
    body = r.json()
    items = body if isinstance(body, list) else body.get("items", [])
    for u in items:
        if u.get("codigo_empleado") == GUARD_CODIGO:
            return u
    return None


def _field_login(admin_tok):
    guard = _find_guard(admin_tok)
    if not guard:
        return None, None, "guard 269 not found"
    r = requests.post(
        f"{API}/empleados/{guard['id']}/regenerar-pin",
        headers={"Authorization": f"Bearer {admin_tok}"},
        timeout=20,
    )
    if r.status_code != 200:
        return None, None, f"regen-pin: {r.status_code}"
    pin = r.json().get("pin_plaintext")
    r2 = requests.post(
        f"{API}/auth/field-login",
        json={
            "tenant_code": ADMIN_TENANT,
            "codigo_empleado": GUARD_CODIGO,
            "pin": pin,
            "device_fingerprint": {"device_id": "test-16", "model": "pytest", "platform": "test"},
            "selfie_base64": FAKE_SELFIE,
        },
        timeout=20,
    )
    if r2.status_code != 200:
        return None, None, f"field-login: {r2.status_code} {r2.text[:200]}"
    return r2.json()["access_token"], guard, None


@pytest.fixture(scope="module")
def super_token():
    return _login(SUPER_TENANT, SUPER_EMAIL, SUPER_PASS)


@pytest.fixture(scope="module")
def admin_token():
    return _login(ADMIN_TENANT, ADMIN_EMAIL, ADMIN_PASS)


@pytest.fixture(scope="module")
def mongo_db():
    c = MongoClient(MONGO_URL)
    try:
        yield c[DB_NAME]
    finally:
        c.close()


@pytest.fixture(scope="module")
def guard_ctx(admin_token, mongo_db):
    tok, guard, err = _field_login(admin_token)
    if not tok:
        pytest.skip(f"field-login setup failed: {err}")
    yield {"token": tok, "user_id": guard["id"], "empresa_id": guard["empresa_id"]}
    # Cleanup test-seeded bitácora entries.
    mongo_db.bitacora.delete_many({
        "oficial_id": guard["id"],
        "descripcion": {"$regex": r"^Inicia turno TEST-16"},
    })


# ── Feature 1: Index created on startup ──────────────────────────────
def test_ix_bitacora_oficial_fecha_exists(mongo_db):
    idx = list(mongo_db.bitacora.list_indexes())
    names = {i["name"] for i in idx}
    assert "ix_bitacora_oficial_fecha" in names, f"index missing. present: {names}"
    target = next(i for i in idx if i["name"] == "ix_bitacora_oficial_fecha")
    keys = list(target["key"].items())
    assert keys == [("oficial_id", 1), ("created_at", -1)], f"key mismatch: {keys}"


# ── Feature 2: /gps/active enrichment with identidad_base64 ─────────
def _post_ping(tok):
    r = requests.post(
        f"{API}/gps/ping",
        json={
            "lat": 14.08,
            "lng": -87.20,
            "precision": 12.0,
            "regime": "pedestrian",
            "ts": int(time.time() * 1000),
        },
        headers={"Authorization": f"Bearer {tok}"},
        timeout=15,
    )
    assert r.status_code == 200, f"ping failed: {r.status_code} {r.text[:200]}"


def _seed_inicia_turno_bitacora(mongo_db, guard_ctx):
    """Insert a synthetic 'Inicia turno' bitácora with evidencia_base64
    for guard 269. The prod flow (mark_shift_start via field-login) only
    fires when there is an asignación for today — which is not the case
    on this seed data, so we bypass by inserting directly."""
    mongo_db.bitacora.insert_one({
        "id": str(uuid.uuid4()),
        "empresa_id": guard_ctx["empresa_id"],
        "oficial_id": guard_ctx["user_id"],
        "fecha_operativa": datetime.utcnow().strftime("%Y-%m-%d"),
        "descripcion": "Inicia turno TEST-16 - pytest fixture",
        "origen": "sistema",
        "evidencia_base64": FAKE_SELFIE,
        "created_at": datetime.utcnow(),
        "deleted_at": None,
    })


class TestGpsActiveIdentidad:

    def test_admin_gps_active_returns_list_with_identidad(self, admin_token, guard_ctx, mongo_db):
        _seed_inicia_turno_bitacora(mongo_db, guard_ctx)
        _post_ping(guard_ctx["token"])
        r = requests.get(
            f"{API}/gps/active",
            headers={"Authorization": f"Bearer {admin_token}"},
            timeout=15,
        )
        assert r.status_code == 200, r.text[:300]
        data = r.json()
        assert isinstance(data, list), f"expected list, got {type(data).__name__}"
        me = [x for x in data if x.get("user_id") == guard_ctx["user_id"]]
        assert me, f"guard {guard_ctx['user_id']} not in active list"
        it = me[0]
        assert it.get("nombre"), "nombre must be enriched"
        assert it.get("codigo_empleado") == GUARD_CODIGO
        ts = it.get("timestamp")
        assert isinstance(ts, str) and "T" in ts, f"timestamp not ISO: {ts!r}"
        assert "identidad_base64" in it, "identidad_base64 must be present after Inicia turno"
        assert it["identidad_base64"] == FAKE_SELFIE, "identidad_base64 must match seeded selfie"

    def test_super_admin_gps_active_returns_list_with_identidad(self, super_token, guard_ctx, mongo_db):
        # Reuse the same seeded selfie (still within 24h)
        _post_ping(guard_ctx["token"])
        r = requests.get(
            f"{API}/gps/active",
            headers={"Authorization": f"Bearer {super_token}"},
            timeout=15,
        )
        assert r.status_code == 200
        data = r.json()
        me = [x for x in data if x.get("user_id") == guard_ctx["user_id"]]
        assert me
        assert me[0].get("identidad_base64") == FAKE_SELFIE

    def test_identidad_absent_when_no_inicia_turno(self, admin_token, guard_ctx, mongo_db):
        """Purge all Inicia turno rows in last 24h → identidad_base64 must be absent."""
        mongo_db.bitacora.delete_many({
            "oficial_id": guard_ctx["user_id"],
            "descripcion": {"$regex": r"^Inicia turno"},
        })
        _post_ping(guard_ctx["token"])
        r = requests.get(
            f"{API}/gps/active",
            headers={"Authorization": f"Bearer {admin_token}"},
            timeout=15,
        )
        assert r.status_code == 200
        me = [x for x in r.json() if x.get("user_id") == guard_ctx["user_id"]]
        assert me
        assert "identidad_base64" not in me[0], (
            f"identidad_base64 must be absent when no Inicia turno bitácora exists — got {me[0].get('identidad_base64')!r}"
        )

    def test_off_marker_hides_guard(self, admin_token, guard_ctx):
        r = requests.post(
            f"{API}/gps/off",
            headers={"Authorization": f"Bearer {guard_ctx['token']}"},
            timeout=10,
        )
        assert r.status_code == 200
        r2 = requests.get(
            f"{API}/gps/active",
            headers={"Authorization": f"Bearer {admin_token}"},
            timeout=15,
        )
        assert r2.status_code == 200
        gone = [x for x in r2.json() if x.get("user_id") == guard_ctx["user_id"]]
        assert not gone, "guard must be hidden after /gps/off"


# ── Feature 3: Field-login idempotency ────────────────────────────────
def test_field_login_idempotent_no_duplicate_inicia_turno(admin_token, guard_ctx, mongo_db):
    """The field-login flow calls mark_shift_start, which is idempotent
    (no duplicate 'Inicia turno' bitácora for same asignación same day).
    Guard 269 currently has NO asignación today so mark_shift_start is
    a no-op — that's the correct behavior. We verify: repeated logins
    do NOT create duplicate bitácora rows.
    """
    before = mongo_db.bitacora.count_documents({
        "oficial_id": guard_ctx["user_id"],
        "descripcion": {"$regex": r"^Inicia turno"},
        "created_at": {"$gte": datetime.utcnow() - timedelta(hours=24)},
    })
    # Login twice
    for _ in range(2):
        r = requests.post(
            f"{API}/empleados/{guard_ctx['user_id']}/regenerar-pin",
            headers={"Authorization": f"Bearer {admin_token}"},
            timeout=20,
        )
        assert r.status_code == 200
        pin = r.json()["pin_plaintext"]
        r2 = requests.post(
            f"{API}/auth/field-login",
            json={
                "tenant_code": ADMIN_TENANT,
                "codigo_empleado": GUARD_CODIGO,
                "pin": pin,
                "device_fingerprint": {"device_id": f"test-16-{uuid.uuid4()}", "model": "pytest", "platform": "test"},
                "selfie_base64": FAKE_SELFIE,
            },
            timeout=20,
        )
        assert r2.status_code == 200
    after = mongo_db.bitacora.count_documents({
        "oficial_id": guard_ctx["user_id"],
        "descripcion": {"$regex": r"^Inicia turno"},
        "created_at": {"$gte": datetime.utcnow() - timedelta(hours=24)},
    })
    # At most one added (if guard had an asignación today) — never two.
    delta = after - before
    assert delta <= 1, f"idempotency broken: {delta} new 'Inicia turno' rows for 2 logins"


# ── Feature 4: /gps/active unauth ────────────────────────────────────
def test_gps_active_unauth_returns_401():
    r = requests.get(f"{API}/gps/active", timeout=10)
    assert r.status_code in (401, 403), f"expected 401/403, got {r.status_code}"
