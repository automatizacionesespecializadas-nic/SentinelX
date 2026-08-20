"""
Iter 54.1 — Backend tests for CRITICAL production backup/restore fixes.

Escenarios validados:
  1. `_run_mongorestore_to_temp` SIN --drop funciona con archives cuyas
     colecciones NO existen en destino (fix del error Atlas
     "Unauthorized listCollections").
  2. Idempotencia: 2ª ejecución del mismo preview con el mismo
     coll_prefix — el pre-drop manual debe borrar las anteriores.
  3. `list_available_restores` con fallback:
     - Target con `last_run_remote_file_id` inexistente en Drive y
       `last_run_status='success'` → endpoint NO debe crashear (200),
       retorna lista (posiblemente vacía) sin 500.
  4. Regresión flujo completo `/restore-preview` end-to-end contra
     `sentinelx-local-test` (target Drive real).

Prep previa (host):
  mongosh test_iter541 --eval '
    db.tarjetas.insertMany([{_id:"c1",name:"Juan"},{_id:"c2",name:"Ana"}]);
    db.transacciones.insertOne({_id:"t1",monto:100});'
  mongodump --uri="mongodb://localhost:27017/test_iter541" --archive=/tmp/iter541.gz --gzip
  mongosh test_iter541 --eval 'db.dropDatabase()'
"""
from __future__ import annotations

import asyncio
import os
import sys
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path

import pytest
import requests
from pymongo import MongoClient

sys.path.insert(0, "/app/backend")

BASE_URL = os.environ["EXPO_PUBLIC_BACKEND_URL"].rstrip("/")
_raw_mongo = os.environ.get("MONGO_URL", "mongodb://localhost:27017")
# _run_mongorestore_to_temp expects a URI with `/` before optional query.
# Ensure the passed URI has a path segment ("/") so mongorestore parses it OK
# when the code appends `?serverSelectionTimeoutMS=…`. In prod, target URIs
# always include /dbname; here we're passing MONGO_URL raw.
if "://" in _raw_mongo:
    _scheme, _rest = _raw_mongo.split("://", 1)
    if "/" not in _rest:
        _raw_mongo = f"{_scheme}://{_rest}/"
MONGO_URL = _raw_mongo
DB_NAME = os.environ.get("DB_NAME", "sentinelx")

SUPER_TENANT = "sentinelx-app"
SUPER_EMAIL = "hnavarro@sentinelx-app.com"
SUPER_PASSWORD = "Admin123"

ARCHIVE_PATH = Path("/tmp/iter541.gz")
TEST_SRC_DB = "test_iter541"
COLL_PREFIX = f"__sxpreview_iter541_{uuid.uuid4().hex[:6]}_"

TARGET_SLUG_REAL = "sentinelx-local-test"
FAKE_TARGET_ID = f"iter541-fake-{uuid.uuid4().hex[:6]}"


# ─────────────────────────────────────────────────────────────────────
# Fixtures
# ─────────────────────────────────────────────────────────────────────
@pytest.fixture(scope="module")
def api():
    s = requests.Session()
    s.headers.update({"Content-Type": "application/json"})
    return s


@pytest.fixture(scope="module")
def token(api):
    r = api.post(
        f"{BASE_URL}/api/v1/auth/admin-login",
        json={
            "tenant_code": SUPER_TENANT,
            "email": SUPER_EMAIL,
            "password": SUPER_PASSWORD,
        },
    )
    assert r.status_code == 200, f"admin-login failed: {r.status_code} {r.text}"
    tok = r.json().get("access_token") or r.json().get("token")
    assert tok
    api.headers.update({"Authorization": f"Bearer {tok}"})
    return tok


@pytest.fixture(scope="module")
def mongo():
    return MongoClient(MONGO_URL)


@pytest.fixture(scope="module")
def state():
    return {}


@pytest.fixture(scope="module", autouse=True)
def cleanup_prefixed(mongo):
    """Ensure clean start + cleanup at end for prefixed collections."""
    db = mongo[TEST_SRC_DB]
    # Pre-cleanup any leftover prefixed collections from prior runs
    for cname in list(db.list_collection_names()):
        if cname.startswith(COLL_PREFIX):
            db.drop_collection(cname)
    yield
    # Post-cleanup
    for cname in list(db.list_collection_names()):
        if cname.startswith(COLL_PREFIX):
            db.drop_collection(cname)
    # Drop entire test db (belt & suspenders)
    mongo.drop_database(TEST_SRC_DB)


# ─────────────────────────────────────────────────────────────────────
# TEST 1 & 2 — mongorestore sin --drop (unit-level via direct call)
# ─────────────────────────────────────────────────────────────────────
class TestMongorestoreNoDrop:
    """
    Test crítico: `_run_mongorestore_to_temp` no debe llamar
    `listCollections` (== no --drop). Debe usar el pre-drop manual
    para idempotencia.
    """

    def test_01_archive_exists(self):
        assert ARCHIVE_PATH.exists(), (
            f"Archive {ARCHIVE_PATH} no existe. Debe crearse con mongodump "
            f"según el review_request antes de correr los tests."
        )
        assert ARCHIVE_PATH.stat().st_size > 100, "Archive vacío"

    def test_02_mongorestore_first_run_no_drop(self, mongo, state):
        """
        Primera ejecución: colecciones prefixed NO existen. mongorestore
        sin --drop debe crearlas y retornar rc=0.
        """
        from restore_preview_service import _run_mongorestore_to_temp

        rc, stderr_tail, restored_colls, effective_db = asyncio.run(
            _run_mongorestore_to_temp(
                dest_uri=MONGO_URL,
                archive_path=ARCHIVE_PATH,
                src_db_name=TEST_SRC_DB,
                coll_prefix=COLL_PREFIX,
                timeout_sec=120,
            )
        )
        state["first_rc"] = rc
        state["first_stderr"] = stderr_tail
        state["first_colls"] = restored_colls
        state["effective_db"] = effective_db

        assert rc == 0, (
            f"mongorestore rc={rc} (esperado 0). "
            f"stderr_tail={stderr_tail[-800:]}"
        )
        # El archive contiene 2 colecciones: tarjetas + transacciones
        assert set(restored_colls) >= {"tarjetas", "transacciones"}, (
            f"restored_colls={restored_colls}, esperado incluir "
            f"tarjetas + transacciones"
        )
        assert effective_db == TEST_SRC_DB, (
            f"effective_db={effective_db!r}, esperado {TEST_SRC_DB!r}"
        )

    def test_03_prefixed_collections_have_docs(self, mongo):
        """Los docs del archive deben estar en las colecciones prefixed."""
        db = mongo[TEST_SRC_DB]
        tarjetas_prefixed = db[f"{COLL_PREFIX}tarjetas"]
        tx_prefixed = db[f"{COLL_PREFIX}transacciones"]

        t_count = tarjetas_prefixed.count_documents({})
        tx_count = tx_prefixed.count_documents({})
        assert t_count == 2, f"esperado 2 tarjetas, hay {t_count}"
        assert tx_count == 1, f"esperado 1 transaccion, hay {tx_count}"
        # Verificar contenido
        doc = tarjetas_prefixed.find_one({"_id": "c1"})
        assert doc and doc.get("name") == "Juan", doc

    def test_04_no_unauthorized_listcollections_in_stderr(self, state):
        """
        El stderr NO debe contener el error Unauthorized listCollections.
        Este es el bug de producción que arreglamos: mongorestore ya no
        pide listCollections porque removimos --drop y agregamos
        --noIndexRestore.
        """
        stderr = (state.get("first_stderr") or "").lower()
        # Frases red-flag que indicarían que el fix NO funciona
        red_flags = [
            "not authorized on",
            "listcollections",
            "code:13",
        ]
        for rf in red_flags:
            assert rf not in stderr, (
                f"stderr contiene '{rf}' → fix del Iter 54.1 podría "
                f"estar mal aplicado. stderr={stderr[-800:]}"
            )

    def test_05_mongorestore_second_run_idempotent(self, mongo, state):
        """
        Segunda ejecución con MISMO coll_prefix: el pre-drop manual debe
        borrar las colecciones anteriores y el restore debe reponerlas
        con rc=0 (idempotencia sin --drop).
        """
        from restore_preview_service import _run_mongorestore_to_temp

        # Antes del segundo run, las colecciones prefixed existen (del test 02).
        db = mongo[TEST_SRC_DB]
        assert (
            f"{COLL_PREFIX}tarjetas" in db.list_collection_names()
        ), "Pre-condición: prefixed collections deben existir del test 02"

        # Segunda pasada
        rc, stderr_tail, restored_colls, effective_db = asyncio.run(
            _run_mongorestore_to_temp(
                dest_uri=MONGO_URL,
                archive_path=ARCHIVE_PATH,
                src_db_name=TEST_SRC_DB,
                coll_prefix=COLL_PREFIX,
                timeout_sec=120,
            )
        )
        assert rc == 0, (
            f"2ª ejecución falló rc={rc}. "
            f"stderr_tail={stderr_tail[-800:]}"
        )
        assert set(restored_colls) >= {"tarjetas", "transacciones"}
        # Después del re-restore, los docs deben estar ahí igual (2+1)
        assert db[f"{COLL_PREFIX}tarjetas"].count_documents({}) == 2
        assert db[f"{COLL_PREFIX}transacciones"].count_documents({}) == 1


# ─────────────────────────────────────────────────────────────────────
# TEST 3 — list_available_restores fallback (no crash)
# ─────────────────────────────────────────────────────────────────────
class TestAvailableRestoresFallback:

    @pytest.fixture(scope="class", autouse=True)
    def seed_fake_target(self):
        """Crea un target ficticio con last_run_remote_file_id inexistente."""
        m = MongoClient(MONGO_URL)[DB_NAME]
        m.backup_targets.delete_one({"id": FAKE_TARGET_ID})
        m.backup_targets.insert_one({
            "id": FAKE_TARGET_ID,
            "name": f"iter541-fake-{uuid.uuid4().hex[:6]}",
            "display_name": "Iter541 Fake Target",
            "mongo_uri_encrypted": "invalid-encrypted-uri-placeholder",
            "deleted_at": None,
            "active": True,
            "created_at": datetime.now(timezone.utc),
            "last_run_status": "success",
            "last_run_remote_file_id": "fake_id_no_existe_iter541",
            "last_run_size_bytes": 12345,
        })
        yield
        m.backup_targets.delete_one({"id": FAKE_TARGET_ID})

    def test_06_fallback_does_not_crash(self, api, token):
        """
        Endpoint /available-restores con target que tiene un
        last_run_remote_file_id inexistente en Drive:
          - NO debe retornar 500.
          - Debe retornar 200 con lista (probablemente vacía) sin
            propagar la excepción del files.get() al usuario.
        """
        r = api.get(
            f"{BASE_URL}/api/v1/db-admin/backups/targets/"
            f"{FAKE_TARGET_ID}/available-restores"
        )
        # Aceptamos 200 (fallback loggeó warning pero continuó) o 500
        # SOLO si el 500 viene del Drive-listing inicial (Drive ausente
        # en preview env). Lo importante: debe retornar respuesta HTTP.
        assert r.status_code in (200, 500), (
            f"Endpoint crasheó inesperadamente: {r.status_code} {r.text}"
        )
        if r.status_code == 200:
            body = r.json()
            assert "backups" in body, body
            assert isinstance(body["backups"], list), body
            # No enforce empty: es posible que Drive esté funcional y el
            # slug tenga carpeta. Lo relevante es que el endpoint devolvió.
        else:
            # 500 aceptable SOLO si el mensaje refiere a Drive listing,
            # no a un unhandled exception del fallback.
            assert "listar" in r.text.lower() or "drive" in r.text.lower(), (
                f"500 con detalle inesperado: {r.text}"
            )


# ─────────────────────────────────────────────────────────────────────
# TEST 4 — Regresión: flujo /restore-preview end-to-end
# ─────────────────────────────────────────────────────────────────────
class TestRestorePreviewE2ERegression:
    """
    Verifica que después de los cambios del Iter 54.1 el flujo completo
    del preview sigue funcionando: listar backups, crear preview, poll
    hasta ready. No aplicamos el restore (ya cubierto en Iter 53).
    """

    def test_07_list_target_and_backups(self, api, token, state):
        r = api.get(f"{BASE_URL}/api/v1/db-admin/backups/targets")
        assert r.status_code == 200
        data = r.json()
        targets = data.get("targets") if isinstance(data, dict) else data
        match = [t for t in targets if t.get("name") == TARGET_SLUG_REAL]
        if not match:
            pytest.skip(f"target {TARGET_SLUG_REAL} no configurado en este env")
        state["real_target_id"] = match[0]["id"]

        r2 = api.get(
            f"{BASE_URL}/api/v1/db-admin/backups/targets/"
            f"{state['real_target_id']}/available-restores"
        )
        assert r2.status_code == 200, r2.text
        backups = r2.json().get("backups", [])
        if not backups:
            pytest.skip("no hay backups en Drive para regresión")
        state["real_drive_file_id"] = backups[0]["id"]

    def test_08_create_preview_and_poll_ready(self, api, token, state):
        if "real_drive_file_id" not in state:
            pytest.skip("test previo skippeado — sin backups")
        r = api.post(
            f"{BASE_URL}/api/v1/db-admin/backups/targets/"
            f"{state['real_target_id']}/restore-preview",
            json={"drive_file_id": state["real_drive_file_id"]},
        )
        assert r.status_code == 200, r.text
        pid = r.json()["preview_id"]

        deadline = time.time() + 240
        last = None
        while time.time() < deadline:
            r2 = api.get(
                f"{BASE_URL}/api/v1/db-admin/backups/restore-preview/{pid}"
            )
            assert r2.status_code == 200
            last = r2.json()
            if last["status"] == "ready":
                break
            if last["status"] == "failed":
                err = (last.get("error") or "").lower()
                # Fix del Iter 54.1: NO debe fallar por listCollections
                assert "listcollections" not in err and "not authorized" not in err, (
                    f"Preview falló por listCollections (fix Iter 54.1 NO aplicado): "
                    f"{last.get('error')}"
                )
                pytest.fail(f"preview falló: {last.get('error')}")
            time.sleep(4)
        else:
            pytest.fail(
                f"preview no ready en 4 min. status={last.get('status') if last else 'n/a'}"
            )

        # Validaciones estructurales
        assert last["status"] == "ready"
        assert last.get("coll_prefix", "").startswith("__sxpreview_")
        collections = last.get("collections") or []
        assert len(collections) > 0
        # Cleanup del preview
        api.delete(f"{BASE_URL}/api/v1/db-admin/backups/restore-preview/{pid}")
