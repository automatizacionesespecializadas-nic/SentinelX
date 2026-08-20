"""
Iter 53.8 — Backend unit + integration tests for `_run_mongorestore_to_temp`
auto-detection of the archive's real DB name.

Scenarios (all run against local Mongo `mongodb://localhost:27017`):

  1. AUTO-DETECT MISMATCH (critical): archive dumped from db `tdc_test`, but
     `_run_mongorestore_to_temp` invoked with src_db_name="sentinelx".
     → Expect effective_db == "tdc_test", restored_collections contains
       both `tarjetas` and `transacciones`, and the prefixed collections
       land in `sentinelx.__sxpreview_XXX__tarjetas` and
       `sentinelx.__sxpreview_XXX__transacciones`.

  2. REGRESSION MATCHING: same as (1) but `src_db_name="tdc_test"`.
     → Same result. effective_db == "tdc_test".

  3. EMPTY ARCHIVE: dump from a truly empty database.
     → returns (rc, err_tail, [], effective_db) without raising.

Cleanup: every test removes its __sxpreview_XXX__* prefixed collections
in `sentinelx` and drops the temporary `tdc_test`/`tdc_test_empty` dbs.
"""
from __future__ import annotations

import asyncio
import os
import shutil
import subprocess
import sys
import uuid
from pathlib import Path

import pytest
from pymongo import MongoClient

# Ensure backend module importable
BACKEND_DIR = Path(__file__).resolve().parent.parent
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from restore_preview_service import (  # noqa: E402
    _make_base_uri,
    _make_coll_prefix,
    _run_mongorestore_to_temp,
)

# NOTE: `_run_mongorestore_to_temp` requires a URI that ends with "/" before
# any query string (mongorestore parser rejects `mongodb://host:port?foo=bar`).
# Real callers pass the output of `_make_base_uri` which always appends "/".
# We do the same here.
_RAW_MONGO_URL = os.environ.get("MONGO_URL", "mongodb://localhost:27017")
MONGO_URL = _make_base_uri(_RAW_MONGO_URL)  # e.g. mongodb://localhost:27017/
# For pymongo we can use the raw URI.
PYMONGO_URL = _RAW_MONGO_URL
TDC_DB = "tdc_test"
TDC_EMPTY_DB = "tdc_test_empty"
SENTINELX_DB = os.environ.get("DB_NAME", "sentinelx")

TMP_DIR = Path("/tmp/sxpreview_test")


# ─────────────────────────────────────────────────────────────────────
# Shared helpers / fixtures
# ─────────────────────────────────────────────────────────────────────
def _run(cmd: list[str], **kw) -> subprocess.CompletedProcess:
    return subprocess.run(cmd, capture_output=True, text=True, **kw)


def _make_archive(db_name: str, collections: dict[str, list[dict]] | None) -> Path:
    """Create a real mongodump gz archive for db_name populated with `collections`.
    If collections is None → no seed → empty-archive scenario."""
    client = MongoClient(PYMONGO_URL)
    client.drop_database(db_name)
    if collections:
        for coll, docs in collections.items():
            if docs:
                client[db_name][coll].insert_many(docs)
    client.close()

    TMP_DIR.mkdir(parents=True, exist_ok=True)
    archive_path = TMP_DIR / f"{db_name}_{uuid.uuid4().hex[:6]}.archive.gz"
    proc = _run([
        "mongodump",
        f"--uri={PYMONGO_URL}",
        f"--db={db_name}",
        f"--archive={archive_path}",
        "--gzip",
    ])
    assert proc.returncode == 0, f"mongodump failed: {proc.stderr}"
    return archive_path


def _cleanup_prefix(dest_db: str, coll_prefix: str) -> None:
    client = MongoClient(PYMONGO_URL)
    db = client[dest_db]
    for name in db.list_collection_names():
        if name.startswith(coll_prefix):
            db.drop_collection(name)
    client.close()


@pytest.fixture(scope="module", autouse=True)
def _prep_and_final_cleanup():
    TMP_DIR.mkdir(parents=True, exist_ok=True)
    yield
    # Drop temp DBs and remove any lingering sxpreview_ collections in sentinelx
    client = MongoClient(PYMONGO_URL)
    for db_name in (TDC_DB, TDC_EMPTY_DB):
        try:
            client.drop_database(db_name)
        except Exception:
            pass
    try:
        sentx = client[SENTINELX_DB]
        for name in sentx.list_collection_names():
            if name.startswith("__sxpreview_"):
                sentx.drop_collection(name)
    except Exception:
        pass
    client.close()
    shutil.rmtree(TMP_DIR, ignore_errors=True)


# ─────────────────────────────────────────────────────────────────────
# Test 1 — AUTO-DETECT MISMATCH
# ─────────────────────────────────────────────────────────────────────
def test_autodetect_mismatch_uses_archive_db_name():
    archive = _make_archive(
        TDC_DB,
        {
            "tarjetas": [
                {"_id": 1, "num": "4111", "titular": "Juan"},
                {"_id": 2, "num": "5500", "titular": "Ana"},
            ],
            "transacciones": [
                {"_id": "t1", "monto": 100, "tarjeta_id": 1},
                {"_id": "t2", "monto": 50, "tarjeta_id": 2},
                {"_id": "t3", "monto": 200, "tarjeta_id": 1},
            ],
        },
    )
    preview_id = str(uuid.uuid4())
    coll_prefix = _make_coll_prefix(preview_id)

    try:
        result = asyncio.run(
            _run_mongorestore_to_temp(
                dest_uri=MONGO_URL,
                archive_path=archive,
                src_db_name=SENTINELX_DB,  # MISMATCH on purpose
                coll_prefix=coll_prefix,
            )
        )

        # 4-tuple contract
        assert isinstance(result, tuple) and len(result) == 4, (
            f"expected 4-tuple, got {type(result)} len={len(result) if hasattr(result,'__len__') else 'n/a'}"
        )
        rc, err_tail, restored_collections, effective_db = result
        assert rc == 0, f"mongorestore rc={rc} stderr_tail={err_tail}"

        # Auto-detection must pick the archive's real DB name
        assert effective_db == TDC_DB, (
            f"expected effective_db=={TDC_DB!r} (auto-detected from archive), "
            f"got {effective_db!r}"
        )

        # Both collections detected
        assert set(restored_collections) == {"tarjetas", "transacciones"}, (
            f"restored_collections={restored_collections}"
        )

        # Actually restored under sentinelx.__sxpreview_XXX__*
        client = MongoClient(PYMONGO_URL)
        try:
            sentx_colls = set(client[SENTINELX_DB].list_collection_names())
            assert f"{coll_prefix}tarjetas" in sentx_colls, sentx_colls
            assert f"{coll_prefix}transacciones" in sentx_colls, sentx_colls
            assert client[SENTINELX_DB][f"{coll_prefix}tarjetas"].count_documents({}) == 2
            assert client[SENTINELX_DB][f"{coll_prefix}transacciones"].count_documents({}) == 3
        finally:
            client.close()
    finally:
        _cleanup_prefix(SENTINELX_DB, coll_prefix)


# ─────────────────────────────────────────────────────────────────────
# Test 2 — REGRESSION: matching db name still works
# ─────────────────────────────────────────────────────────────────────
def test_regression_matching_db_name():
    archive = _make_archive(
        TDC_DB,
        {
            "tarjetas": [{"_id": 1, "titular": "Match"}],
            "transacciones": [{"_id": "x1", "monto": 1}],
        },
    )
    preview_id = str(uuid.uuid4())
    coll_prefix = _make_coll_prefix(preview_id)

    try:
        rc, err_tail, restored_collections, effective_db = asyncio.run(
            _run_mongorestore_to_temp(
                dest_uri=MONGO_URL,
                archive_path=archive,
                src_db_name=TDC_DB,  # MATCH
                coll_prefix=coll_prefix,
            )
        )
        assert rc == 0, f"rc={rc} err_tail={err_tail}"
        assert effective_db == TDC_DB
        assert set(restored_collections) == {"tarjetas", "transacciones"}

        # For matching scenario, the prefixed collections land in TDC_DB itself
        client = MongoClient(PYMONGO_URL)
        try:
            colls = set(client[TDC_DB].list_collection_names())
            assert f"{coll_prefix}tarjetas" in colls, colls
            assert f"{coll_prefix}transacciones" in colls, colls
        finally:
            client.close()
    finally:
        _cleanup_prefix(TDC_DB, coll_prefix)


# ─────────────────────────────────────────────────────────────────────
# Test 3 — EMPTY archive → returns empty list, no crash
# ─────────────────────────────────────────────────────────────────────
def test_empty_archive_returns_empty_list():
    # Create an empty db and dump. mongodump refuses to dump a db with 0
    # collections (produces an empty archive header only). To make the
    # scenario deterministic, we create a temp collection and drop it
    # right before dump so the DB exists but has no collections.
    client = MongoClient(PYMONGO_URL)
    client.drop_database(TDC_EMPTY_DB)
    # Create then immediately drop to ensure db exists but has nothing.
    client[TDC_EMPTY_DB]["__seed__"].insert_one({"x": 1})
    client[TDC_EMPTY_DB].drop_collection("__seed__")
    client.close()

    TMP_DIR.mkdir(parents=True, exist_ok=True)
    archive_path = TMP_DIR / f"empty_{uuid.uuid4().hex[:6]}.archive.gz"
    proc = _run([
        "mongodump",
        f"--uri={PYMONGO_URL}",
        f"--db={TDC_EMPTY_DB}",
        f"--archive={archive_path}",
        "--gzip",
    ])
    # mongodump can succeed even for an empty db (rc=0), archive will be tiny.
    assert proc.returncode == 0, f"mongodump failed: {proc.stderr}"
    assert archive_path.exists() and archive_path.stat().st_size > 0

    preview_id = str(uuid.uuid4())
    coll_prefix = _make_coll_prefix(preview_id)

    try:
        result = asyncio.run(
            _run_mongorestore_to_temp(
                dest_uri=MONGO_URL,
                archive_path=archive_path,
                src_db_name=SENTINELX_DB,
                coll_prefix=coll_prefix,
            )
        )
        assert isinstance(result, tuple) and len(result) == 4
        rc, err_tail, restored_collections, effective_db = result
        # For truly empty archive, restore should still complete rc==0 with
        # zero collections. The function should NOT raise; the caller is
        # responsible for the user-friendly error message.
        assert rc == 0, f"rc={rc} err_tail={err_tail}"
        assert restored_collections == [], (
            f"expected empty list, got {restored_collections}"
        )
        # effective_db falls back to src_db_name when detection finds nothing
        assert effective_db in (SENTINELX_DB, None, "", TDC_EMPTY_DB), (
            f"unexpected effective_db={effective_db!r}"
        )
    finally:
        _cleanup_prefix(SENTINELX_DB, coll_prefix)
