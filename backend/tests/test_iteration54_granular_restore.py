"""
Iter 54 (Fase A + B) — Backend tests for granular doc selection in
Restore Preview.

Cubre:
  - Paginación por categoría (missing/modified/extra) — list_docs_paginated
  - Detalle side-by-side de UN doc — get_doc_detail (+ diff_fields)
  - Apply con selección granular por document_ids (recover_deleted,
    apply_modifications)
  - Nuevo modo delete_extras con doble confirmación + safety guard
  - Validación de query params y confirms

Estrategia:
  - No corremos mongodump/mongorestore reales. Simulamos el resultado
    del preview creando colecciones prefixed `__sxpreview_test54_*`
    directamente en la DB `sentinelx` local y un doc en
    `backup_restore_previews` con `coll_prefix`, `src_db_name` y
    `collections` (con missing_ids/extra_ids/modified_ids).
  - Un `backup_targets` doc apunta a `mongodb://localhost:27017` para
    que `apply_preview`/`list_docs_paginated`/`get_doc_detail`
    resuelvan URI ok (los servicios abren un cliente al cluster del
    target).
"""
from __future__ import annotations

import os
import uuid
from datetime import datetime, timedelta, timezone

import pytest
import requests
from pymongo import MongoClient

BASE_URL = os.environ["EXPO_PUBLIC_BACKEND_URL"].rstrip("/")
MONGO_URL = os.environ.get("MONGO_URL", "mongodb://localhost:27017")
DB_NAME = os.environ.get("DB_NAME", "sentinelx")

SUPER_TENANT = "sentinelx-app"
SUPER_EMAIL = "hnavarro@sentinelx-app.com"
SUPER_PASSWORD = "Admin123"

# Test isolation: unique preview id + coll_prefix + coll name.
TEST_TAG = "test54"
COLL_NAME = f"tarjetas_{TEST_TAG}"
COLL_PREFIX = f"__sxpreview_{TEST_TAG}_"
PREVIEW_ID = f"iter54-{TEST_TAG}-{uuid.uuid4().hex[:8]}"
TARGET_ID = f"tgt-iter54-{TEST_TAG}"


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
    return MongoClient(MONGO_URL)[DB_NAME]


@pytest.fixture(scope="module", autouse=True)
def seed_and_teardown(mongo):
    """
    Setup:
      - BACKUP (prefixed) contiene: card_001 (Juan, 100), card_002 (Maria, 200),
        card_003 (Pedro, 300).
      - PROD contiene: card_001 (idéntico), card_003 (saldo=999 → modified),
        card_004 (Ana, 400 → extra).
      → missing_in_prod: [card_002], modified: [card_003], extra_in_prod: [card_004]
    Además:
      - Un fake `backup_targets` apuntando a mongodb local.
      - Un fake `backup_restore_previews` con coll_prefix, src_db_name,
        collections[missing_ids/modified_ids/extra_ids/ids_truncated].

    Cifra el URI usando encrypt_uri de backup_service (Fernet válido).
    """
    import sys
    sys.path.insert(0, "/app/backend")
    from backup_service import encrypt_uri

    backup_col = mongo[f"{COLL_PREFIX}{COLL_NAME}"]
    prod_col = mongo[COLL_NAME]
    # Limpieza previa
    backup_col.drop()
    prod_col.drop()
    # Backup
    backup_col.insert_many([
        {"_id": "card_001", "nombre": "Juan", "saldo": 100},
        {"_id": "card_002", "nombre": "Maria", "saldo": 200},
        {"_id": "card_003", "nombre": "Pedro", "saldo": 300},
    ])
    # Prod (post-backup: borró card_002, modificó card_003, agregó card_004)
    prod_col.insert_many([
        {"_id": "card_001", "nombre": "Juan", "saldo": 100},
        {"_id": "card_003", "nombre": "Pedro", "saldo": 999},
        {"_id": "card_004", "nombre": "Ana", "saldo": 400},
    ])

    # Target ficticio en la app db
    plain_uri = MONGO_URL
    mongo.backup_targets.delete_one({"id": TARGET_ID})
    mongo.backup_targets.insert_one({
        "id": TARGET_ID,
        "name": f"iter54-local-{TEST_TAG}",
        "display_name": "Iter54 Local Test",
        "mongo_uri_encrypted": encrypt_uri(plain_uri),
        "deleted_at": None,
        "active": True,
        "created_at": datetime.now(timezone.utc),
    })

    # Preview ficticio con collections + ids
    now = datetime.now(timezone.utc)
    preview_doc = {
        "id": PREVIEW_ID,
        "target_id": TARGET_ID,
        "target_name": f"iter54-local-{TEST_TAG}",
        "target_display_name": "Iter54 Local Test",
        "drive_file_id": "fake_drive_id",
        "backup_file_name": "iter54.gz",
        "src_db_name": DB_NAME,
        "temp_db_name": None,
        "coll_prefix": COLL_PREFIX,
        "archive_path": None,
        "created_at": now,
        "expires_at": now + timedelta(minutes=30),
        "admin_user_id": "test-admin",
        "collections": [
            {
                "name": COLL_NAME,
                "backup_count": 3,
                "prod_count": 3,
                "missing_in_prod": 1,
                "extra_in_prod": 1,
                "modified": 1,
                "identical": 1,
                "samples": {"missing_in_prod": [], "extra_in_prod": [], "modified": []},
                "missing_ids": ["card_002"],
                "extra_ids": ["card_004"],
                "modified_ids": ["card_003"],
                "ids_truncated": {"missing": False, "extra": False, "modified": False},
                "large_collection": False,
            }
        ],
        "totals": {"missing_in_prod": 1, "extra_in_prod": 1, "modified": 1},
        "applied": False,
        "applied_at": None,
        "duration_ms": 0,
        "status": "ready",
        "error": None,
    }
    mongo.backup_restore_previews.delete_one({"id": PREVIEW_ID})
    mongo.backup_restore_previews.insert_one(preview_doc)

    yield

    # Teardown
    backup_col.drop()
    prod_col.drop()
    mongo.backup_targets.delete_one({"id": TARGET_ID})
    mongo.backup_restore_previews.delete_one({"id": PREVIEW_ID})


def _reset_prod(mongo):
    """Restaura prod al estado post-backup para no arrastrar cambios entre tests."""
    prod_col = mongo[COLL_NAME]
    prod_col.drop()
    prod_col.insert_many([
        {"_id": "card_001", "nombre": "Juan", "saldo": 100},
        {"_id": "card_003", "nombre": "Pedro", "saldo": 999},
        {"_id": "card_004", "nombre": "Ana", "saldo": 400},
    ])


def _reset_preview_applied(mongo):
    """Reset applied=False para poder re-usar el mismo preview_id en varios tests."""
    mongo.backup_restore_previews.update_one(
        {"id": PREVIEW_ID},
        {"$set": {"applied": False, "applied_at": None}},
    )


# ─────────────────────────────────────────────────────────────────────
# Pagination endpoint tests
# ─────────────────────────────────────────────────────────────────────
class TestPaginationEndpoint:
    """GET /docs?category=... paginación básica."""

    def test_01_list_missing_docs(self, api, token):
        r = api.get(
            f"{BASE_URL}/api/v1/db-admin/backups/restore-preview/"
            f"{PREVIEW_ID}/collections/{COLL_NAME}/docs",
            params={"category": "missing", "page": 1, "limit": 10},
        )
        assert r.status_code == 200, f"{r.status_code}: {r.text}"
        data = r.json()
        assert data["category"] == "missing"
        assert data["coll"] == COLL_NAME
        assert data["total"] == 1, data
        assert data["page"] == 1
        assert data["limit"] == 10
        assert data["total_pages"] == 1
        assert data["ids_truncated"] is False
        assert len(data["docs"]) == 1
        assert data["docs"][0]["_id"] == "card_002"
        assert data["docs"][0]["nombre"] == "Maria"

    def test_02_list_modified_docs(self, api, token):
        r = api.get(
            f"{BASE_URL}/api/v1/db-admin/backups/restore-preview/"
            f"{PREVIEW_ID}/collections/{COLL_NAME}/docs",
            params={"category": "modified"},
        )
        assert r.status_code == 200
        data = r.json()
        assert data["total"] == 1
        # 'modified' viene desde la BACKUP col, así que saldo esperado = 300
        assert data["docs"][0]["_id"] == "card_003"
        assert data["docs"][0]["saldo"] == 300

    def test_03_list_extra_docs(self, api, token):
        r = api.get(
            f"{BASE_URL}/api/v1/db-admin/backups/restore-preview/"
            f"{PREVIEW_ID}/collections/{COLL_NAME}/docs",
            params={"category": "extra"},
        )
        assert r.status_code == 200
        data = r.json()
        assert data["total"] == 1
        # 'extra' viene desde PROD, saldo=400
        assert data["docs"][0]["_id"] == "card_004"
        assert data["docs"][0]["nombre"] == "Ana"
        assert data["docs"][0]["saldo"] == 400

    def test_04_invalid_category(self, api, token):
        r = api.get(
            f"{BASE_URL}/api/v1/db-admin/backups/restore-preview/"
            f"{PREVIEW_ID}/collections/{COLL_NAME}/docs",
            params={"category": "invalid"},
        )
        assert r.status_code == 400
        assert "category" in r.text.lower()

    def test_05_pagination_page2(self, api, token, mongo):
        """
        Agregamos temporalmente 6 missing_ids adicionales y validamos que
        page=2 con limit=5 sólo devuelva la 2da página.
        """
        # Insertar 6 docs extra al backup y actualizar missing_ids
        extra_docs = [
            {"_id": f"card_extra_{i:03d}", "nombre": f"user_{i}", "saldo": i}
            for i in range(1, 7)
        ]
        mongo[f"{COLL_PREFIX}{COLL_NAME}"].insert_many(extra_docs)
        try:
            new_missing_ids = ["card_002"] + [d["_id"] for d in extra_docs]  # total 7
            mongo.backup_restore_previews.update_one(
                {"id": PREVIEW_ID},
                {"$set": {"collections.0.missing_ids": new_missing_ids,
                          "collections.0.missing_in_prod": len(new_missing_ids)}},
            )
            r = api.get(
                f"{BASE_URL}/api/v1/db-admin/backups/restore-preview/"
                f"{PREVIEW_ID}/collections/{COLL_NAME}/docs",
                params={"category": "missing", "page": 2, "limit": 5},
            )
            assert r.status_code == 200
            data = r.json()
            assert data["total"] == 7
            assert data["page"] == 2
            assert data["limit"] == 5
            assert data["total_pages"] == 2  # (7 + 5 - 1) // 5 == 2
            assert len(data["docs"]) == 2  # 7 - 5 = 2 restantes
        finally:
            # Rollback
            mongo[f"{COLL_PREFIX}{COLL_NAME}"].delete_many(
                {"_id": {"$in": [d["_id"] for d in extra_docs]}}
            )
            mongo.backup_restore_previews.update_one(
                {"id": PREVIEW_ID},
                {"$set": {"collections.0.missing_ids": ["card_002"],
                          "collections.0.missing_in_prod": 1}},
            )


class TestSearch:
    def test_search_case_insensitive(self, api, token):
        # search "maria" (lower) debe matchear "Maria" en card_002
        r = api.get(
            f"{BASE_URL}/api/v1/db-admin/backups/restore-preview/"
            f"{PREVIEW_ID}/collections/{COLL_NAME}/docs",
            params={"category": "missing", "search": "maria"},
        )
        assert r.status_code == 200
        data = r.json()
        assert data["total"] == 1
        assert data["docs"][0]["nombre"] == "Maria"

    def test_search_no_match(self, api, token):
        r = api.get(
            f"{BASE_URL}/api/v1/db-admin/backups/restore-preview/"
            f"{PREVIEW_ID}/collections/{COLL_NAME}/docs",
            params={"category": "missing", "search": "ZZZ_NOMATCH"},
        )
        assert r.status_code == 200
        data = r.json()
        assert data["total"] == 0
        assert data["docs"] == []


class TestDocDetail:
    def test_detail_missing_in_prod(self, api, token):
        # card_002 está en backup, NO en prod → status=missing_in_prod
        r = api.get(
            f"{BASE_URL}/api/v1/db-admin/backups/restore-preview/"
            f"{PREVIEW_ID}/collections/{COLL_NAME}/docs/card_002"
        )
        assert r.status_code == 200, r.text
        data = r.json()
        assert data["status"] == "missing_in_prod"
        assert data["prod"] is None
        assert data["backup"] is not None
        assert data["backup"]["nombre"] == "Maria"
        # diff_fields lista todos los campos como removed_in_prod
        changes = {f["field"]: f["change"] for f in data["diff_fields"]}
        assert changes.get("nombre") == "removed_in_prod"
        assert changes.get("saldo") == "removed_in_prod"

    def test_detail_modified(self, api, token):
        # card_003: backup saldo=300, prod saldo=999 → status=modified
        r = api.get(
            f"{BASE_URL}/api/v1/db-admin/backups/restore-preview/"
            f"{PREVIEW_ID}/collections/{COLL_NAME}/docs/card_003"
        )
        assert r.status_code == 200
        data = r.json()
        assert data["status"] == "modified"
        assert data["backup"]["saldo"] == 300
        assert data["prod"]["saldo"] == 999
        # diff_fields debe listar SOLO 'saldo' (nombre es identical)
        modified_fields = [f for f in data["diff_fields"] if f["change"] == "modified"]
        assert len(modified_fields) == 1
        assert modified_fields[0]["field"] == "saldo"
        assert modified_fields[0]["backup"] == 300
        assert modified_fields[0]["prod"] == 999
        # 'nombre' NO debería aparecer (es identical entre backup y prod)
        field_names = [f["field"] for f in data["diff_fields"]]
        assert "nombre" not in field_names

    def test_detail_extra_in_prod(self, api, token):
        # card_004: sólo en prod
        r = api.get(
            f"{BASE_URL}/api/v1/db-admin/backups/restore-preview/"
            f"{PREVIEW_ID}/collections/{COLL_NAME}/docs/card_004"
        )
        assert r.status_code == 200
        data = r.json()
        assert data["status"] == "extra_in_prod"
        assert data["backup"] is None
        assert data["prod"]["nombre"] == "Ana"


# ─────────────────────────────────────────────────────────────────────
# Apply granular (Fase B)
# ─────────────────────────────────────────────────────────────────────
class TestApplyGranular:

    def test_apply_recover_deleted_granular(self, api, token, mongo):
        """
        Cuando document_ids se pasa, sólo insert de esos ids.
        Prep: agregamos card_005 como missing (borrado en prod) — recuperamos
        SOLO card_005 (no card_002).
        """
        _reset_prod(mongo)
        _reset_preview_applied(mongo)
        # Añadir card_005 al backup (no en prod)
        mongo[f"{COLL_PREFIX}{COLL_NAME}"].delete_one({"_id": "card_005"})
        mongo[f"{COLL_PREFIX}{COLL_NAME}"].insert_one(
            {"_id": "card_005", "nombre": "Luis", "saldo": 500},
        )
        # Actualizar missing_ids en el preview
        mongo.backup_restore_previews.update_one(
            {"id": PREVIEW_ID},
            {"$set": {"collections.0.missing_ids": ["card_002", "card_005"],
                      "collections.0.missing_in_prod": 2}},
        )
        try:
            r = api.post(
                f"{BASE_URL}/api/v1/db-admin/backups/restore-preview/"
                f"{PREVIEW_ID}/apply",
                json={
                    "mode": "recover_deleted",
                    "collections": [COLL_NAME],
                    "document_ids": {COLL_NAME: ["card_005"]},
                    "confirm": "APLICAR",
                },
            )
            assert r.status_code == 200, r.text
            data = r.json()
            assert data["totals"]["inserted"] == 1
            # Prod debe tener card_005 pero NO card_002
            assert mongo[COLL_NAME].count_documents({"_id": "card_005"}) == 1
            assert mongo[COLL_NAME].count_documents({"_id": "card_002"}) == 0
        finally:
            mongo[f"{COLL_PREFIX}{COLL_NAME}"].delete_one({"_id": "card_005"})
            mongo[COLL_NAME].delete_one({"_id": "card_005"})
            mongo.backup_restore_previews.update_one(
                {"id": PREVIEW_ID},
                {"$set": {"collections.0.missing_ids": ["card_002"],
                          "collections.0.missing_in_prod": 1}},
            )

    def test_apply_modifications_granular(self, api, token, mongo):
        """
        Añadimos un 2do modified (card_006 con distinto saldo) y aplicamos
        sólo el granular para card_003 → verificamos card_006 queda intacto.
        """
        _reset_prod(mongo)
        _reset_preview_applied(mongo)
        # backup y prod tienen card_006 con distinto valor
        mongo[f"{COLL_PREFIX}{COLL_NAME}"].insert_one(
            {"_id": "card_006", "nombre": "Rocio", "saldo": 600},
        )
        mongo[COLL_NAME].insert_one(
            {"_id": "card_006", "nombre": "Rocio", "saldo": 6666},
        )
        mongo.backup_restore_previews.update_one(
            {"id": PREVIEW_ID},
            {"$set": {"collections.0.modified_ids": ["card_003", "card_006"],
                      "collections.0.modified": 2}},
        )
        try:
            r = api.post(
                f"{BASE_URL}/api/v1/db-admin/backups/restore-preview/"
                f"{PREVIEW_ID}/apply",
                json={
                    "mode": "apply_modifications",
                    "collections": [COLL_NAME],
                    "document_ids": {COLL_NAME: ["card_003"]},
                    "confirm": "APLICAR",
                },
            )
            assert r.status_code == 200, r.text
            data = r.json()
            assert data["totals"]["replaced"] == 1
            # card_003 → saldo=300 (restaurado del backup)
            c3 = mongo[COLL_NAME].find_one({"_id": "card_003"})
            assert c3["saldo"] == 300
            # card_006 → sigue con saldo=6666 (NO tocado)
            c6 = mongo[COLL_NAME].find_one({"_id": "card_006"})
            assert c6["saldo"] == 6666
        finally:
            mongo[f"{COLL_PREFIX}{COLL_NAME}"].delete_one({"_id": "card_006"})
            mongo[COLL_NAME].delete_one({"_id": "card_006"})
            mongo.backup_restore_previews.update_one(
                {"id": PREVIEW_ID},
                {"$set": {"collections.0.modified_ids": ["card_003"],
                          "collections.0.modified": 1}},
            )


# ─────────────────────────────────────────────────────────────────────
# delete_extras (Fase B — crítico)
# ─────────────────────────────────────────────────────────────────────
class TestDeleteExtras:

    def test_delete_extras_missing_document_ids(self, api, token, mongo):
        _reset_prod(mongo)
        _reset_preview_applied(mongo)
        r = api.post(
            f"{BASE_URL}/api/v1/db-admin/backups/restore-preview/"
            f"{PREVIEW_ID}/apply",
            json={
                "mode": "delete_extras",
                "collections": [COLL_NAME],
                "confirm": "BORRAR",
                "confirm_delete": "CONFIRMO BORRAR",
            },
        )
        assert r.status_code == 400
        assert "document_ids" in r.text.lower()
        # Prod sin cambios
        assert mongo[COLL_NAME].count_documents({"_id": "card_004"}) == 1

    def test_delete_extras_wrong_confirm(self, api, token, mongo):
        _reset_prod(mongo)
        _reset_preview_applied(mongo)
        r = api.post(
            f"{BASE_URL}/api/v1/db-admin/backups/restore-preview/"
            f"{PREVIEW_ID}/apply",
            json={
                "mode": "delete_extras",
                "collections": [COLL_NAME],
                "confirm": "APLICAR",  # inválido para delete_extras
                "confirm_delete": "CONFIRMO BORRAR",
                "document_ids": {COLL_NAME: ["card_004"]},
            },
        )
        assert r.status_code == 400
        assert "borrar" in r.text.lower()
        assert mongo[COLL_NAME].count_documents({"_id": "card_004"}) == 1

    def test_delete_extras_wrong_confirm_delete(self, api, token, mongo):
        _reset_prod(mongo)
        _reset_preview_applied(mongo)
        r = api.post(
            f"{BASE_URL}/api/v1/db-admin/backups/restore-preview/"
            f"{PREVIEW_ID}/apply",
            json={
                "mode": "delete_extras",
                "collections": [COLL_NAME],
                "confirm": "BORRAR",
                "confirm_delete": "borrar",  # incorrecto
                "document_ids": {COLL_NAME: ["card_004"]},
            },
        )
        assert r.status_code == 400
        assert "confirm_delete" in r.text.lower() or "doble" in r.text.lower()
        assert mongo[COLL_NAME].count_documents({"_id": "card_004"}) == 1

    def test_delete_extras_happy_path(self, api, token, mongo):
        """delete_extras con confirmaciones correctas + document_ids explícito."""
        _reset_prod(mongo)
        _reset_preview_applied(mongo)
        r = api.post(
            f"{BASE_URL}/api/v1/db-admin/backups/restore-preview/"
            f"{PREVIEW_ID}/apply",
            json={
                "mode": "delete_extras",
                "collections": [COLL_NAME],
                "confirm": "BORRAR",
                "confirm_delete": "CONFIRMO BORRAR",
                "document_ids": {COLL_NAME: ["card_004"]},
            },
        )
        assert r.status_code == 200, r.text
        data = r.json()
        per_coll = data["per_collection"][COLL_NAME]["delete_extras"]
        assert per_coll["deleted"] == 1
        # Prod ya NO tiene card_004
        assert mongo[COLL_NAME].count_documents({"_id": "card_004"}) == 0
        # card_001 y card_003 siguen (no fueron tocados)
        assert mongo[COLL_NAME].count_documents({"_id": "card_001"}) == 1
        assert mongo[COLL_NAME].count_documents({"_id": "card_003"}) == 1

    def test_delete_extras_safety_guard(self, api, token, mongo):
        """
        Safety: si document_ids incluye un _id que TAMBIÉN existe en el backup,
        NO debe borrarse (se cuenta como skipped).
        Pasamos card_001 (existe en backup) + card_004 (no existe en backup).
        Sólo card_004 debe borrarse.
        """
        _reset_prod(mongo)
        _reset_preview_applied(mongo)
        r = api.post(
            f"{BASE_URL}/api/v1/db-admin/backups/restore-preview/"
            f"{PREVIEW_ID}/apply",
            json={
                "mode": "delete_extras",
                "collections": [COLL_NAME],
                "confirm": "BORRAR",
                "confirm_delete": "CONFIRMO BORRAR",
                "document_ids": {COLL_NAME: ["card_001", "card_004"]},
            },
        )
        assert r.status_code == 200, r.text
        data = r.json()
        per_coll = data["per_collection"][COLL_NAME]["delete_extras"]
        assert per_coll["deleted"] == 1, (
            f"Safety guard falló: {per_coll}. card_001 (en backup) debía ser skipped."
        )
        assert per_coll["skipped"] == 1
        # card_001 NO fue borrado (safety)
        assert mongo[COLL_NAME].count_documents({"_id": "card_001"}) == 1
        # card_004 SÍ fue borrado
        assert mongo[COLL_NAME].count_documents({"_id": "card_004"}) == 0
