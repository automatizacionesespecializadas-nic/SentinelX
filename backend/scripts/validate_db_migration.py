"""
validate_db_migration.py — Valida integridad entre dos clusters MongoDB.

Uso típico: comparar Atlas (origen) ↔ Railway (destino) después de migrar.

Modos:
  - "quick"   : conteos por colección + índices (rápido, ~segundos)
  - "spot"    : "quick" + muestreo aleatorio de N docs por colección y
                compara hash de contenido (minutos)
  - "full"    : "quick" + compara TODOS los _id (horas en BDs grandes)

Variables de entorno requeridas:
  SRC_MONGO_URL   — URI origen (ej. Atlas)
  SRC_DB_NAME     — nombre de BD en origen
  DST_MONGO_URL   — URI destino (ej. Railway)
  DST_DB_NAME     — nombre de BD en destino

Ejemplo:
  SRC_MONGO_URL=$ATLAS_URI SRC_DB_NAME=sentinel-mobile-1 \\
  DST_MONGO_URL=$RAILWAY_URI DST_DB_NAME=SentinelX \\
  python scripts/validate_db_migration.py --mode spot --sample-size 50

Salida:
  Tabla con diferencias por colección: SRC_count, DST_count, delta, OK?
  Diff de índices si existen.
  Sample mismatch count si modo spot/full.
  Exit code 0 si todo OK, 1 si hay diferencias críticas.
"""
from __future__ import annotations

import argparse
import asyncio
import hashlib
import json
import os
import random
import sys
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional, Tuple

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from motor.motor_asyncio import AsyncIOMotorClient  # noqa: E402


# Colecciones internas del sistema que se pueden ignorar en diff
IGNORE_COLLECTIONS = {
    "system.profile",
    "system.indexes",
    "system.views",
    "system.version",
    "__test_debug__audit_log",   # logs internos de tests
    "backup_scheduler_locks",     # locks efímeros
    "backup_restore_previews",    # efímero (TTL 60min)
}


def canonical_doc(doc: Dict[str, Any]) -> str:
    """Hash estable de un doc. Ignora _id y campos volátiles."""
    IGNORE_FIELDS = {"_id", "updated_at"}
    clean = {k: v for k, v in doc.items() if k not in IGNORE_FIELDS}
    try:
        s = json.dumps(clean, sort_keys=True, default=str)
    except Exception:
        s = str(sorted(clean.items(), key=lambda kv: kv[0]))
    return hashlib.sha256(s.encode("utf-8")).hexdigest()[:16]


async def list_collections(db) -> List[str]:
    colls = await db.list_collection_names()
    return sorted([c for c in colls if c not in IGNORE_COLLECTIONS])


async def quick_counts(src_db, dst_db) -> Tuple[List[dict], bool]:
    """Compara conteos por colección."""
    src_colls = set(await list_collections(src_db))
    dst_colls = set(await list_collections(dst_db))

    rows = []
    all_ok = True

    only_src = src_colls - dst_colls
    only_dst = dst_colls - src_colls
    common = src_colls & dst_colls

    for c in sorted(common):
        src_n = await src_db[c].estimated_document_count()
        dst_n = await dst_db[c].estimated_document_count()
        delta = dst_n - src_n
        ok = abs(delta) <= max(1, int(src_n * 0.001))  # <0.1% diff tolerated
        if not ok:
            all_ok = False
        rows.append({
            "collection": c,
            "src_count": src_n,
            "dst_count": dst_n,
            "delta": delta,
            "ok": ok,
        })

    for c in sorted(only_src):
        n = await src_db[c].estimated_document_count()
        rows.append({
            "collection": c,
            "src_count": n,
            "dst_count": 0,
            "delta": -n,
            "ok": False,
            "status": "ONLY_IN_SRC",
        })
        if n > 0:
            all_ok = False

    for c in sorted(only_dst):
        n = await dst_db[c].estimated_document_count()
        rows.append({
            "collection": c,
            "src_count": 0,
            "dst_count": n,
            "delta": n,
            "ok": False,
            "status": "ONLY_IN_DST",
        })
        if n > 0:
            all_ok = False

    return rows, all_ok


async def diff_indexes(src_db, dst_db) -> List[dict]:
    """Compara índices por colección (nombres + keys)."""
    out = []
    common = set(await list_collections(src_db)) & set(await list_collections(dst_db))
    for c in sorted(common):
        try:
            src_idx = {i["name"]: tuple(i["key"].items()) async for i in src_db[c].list_indexes()}
            dst_idx = {i["name"]: tuple(i["key"].items()) async for i in dst_db[c].list_indexes()}
        except Exception as e:
            out.append({"collection": c, "error": str(e)[:200]})
            continue
        missing = set(src_idx) - set(dst_idx)
        extra = set(dst_idx) - set(src_idx)
        if missing or extra:
            out.append({
                "collection": c,
                "missing_in_dst": sorted(missing),
                "extra_in_dst": sorted(extra),
            })
    return out


async def spot_check(src_db, dst_db, sample_size: int) -> List[dict]:
    """Muestreo aleatorio: toma N _ids de origen, verifica que el mismo
    hash exista en destino."""
    out = []
    common = set(await list_collections(src_db)) & set(await list_collections(dst_db))
    for c in sorted(common):
        src_n = await src_db[c].estimated_document_count()
        if src_n == 0:
            continue
        # muestreo aleatorio usando $sample
        try:
            pipeline = [{"$sample": {"size": min(sample_size, src_n)}}]
            src_docs = await src_db[c].aggregate(pipeline).to_list(None)
        except Exception as e:
            out.append({"collection": c, "error": f"sample fail: {str(e)[:100]}"})
            continue
        mismatched, missing = 0, 0
        for d in src_docs:
            doc_id = d.get("_id") or d.get("id")
            if doc_id is None:
                continue
            dst_d = await dst_db[c].find_one({"_id": d["_id"]} if "_id" in d else {"id": d["id"]})
            if not dst_d:
                missing += 1
            elif canonical_doc(d) != canonical_doc(dst_d):
                mismatched += 1
        out.append({
            "collection": c,
            "sampled": len(src_docs),
            "missing": missing,
            "mismatched": mismatched,
            "ok": missing == 0 and mismatched == 0,
        })
    return out


def print_table(rows: List[dict], cols: List[str], title: str):
    print(f"\n━━ {title} ━━")
    if not rows:
        print("  (empty)")
        return
    widths = {c: max(len(c), max(len(str(r.get(c, ""))) for r in rows)) for c in cols}
    hdr = "  " + "  ".join(c.ljust(widths[c]) for c in cols)
    print(hdr)
    print("  " + "  ".join("-" * widths[c] for c in cols))
    for r in rows:
        print("  " + "  ".join(str(r.get(c, "")).ljust(widths[c]) for c in cols))


async def main():
    ap = argparse.ArgumentParser(description="Valida integridad de migración MongoDB")
    ap.add_argument("--mode", choices=["quick", "spot", "full"], default="quick")
    ap.add_argument("--sample-size", type=int, default=50,
                    help="Documentos a muestrear por colección (modo spot)")
    args = ap.parse_args()

    src_uri = os.environ.get("SRC_MONGO_URL")
    src_db_name = os.environ.get("SRC_DB_NAME")
    dst_uri = os.environ.get("DST_MONGO_URL") or os.environ.get("MONGO_PUBLIC_URL")
    dst_db_name = os.environ.get("DST_DB_NAME") or os.environ.get("RAILWAY_DB_NAME")

    if not src_uri or not src_db_name:
        print("❌ Falta SRC_MONGO_URL o SRC_DB_NAME", file=sys.stderr)
        sys.exit(2)
    if not dst_uri or not dst_db_name:
        print("❌ Falta DST_MONGO_URL o DST_DB_NAME", file=sys.stderr)
        sys.exit(2)

    print(f"⏱  {datetime.now(timezone.utc).isoformat()}")
    print(f"📂 SRC: db={src_db_name!r}")
    print(f"📂 DST: db={dst_db_name!r}")
    print(f"🔍 Mode: {args.mode}")

    src = AsyncIOMotorClient(src_uri, serverSelectionTimeoutMS=15000)[src_db_name]
    dst = AsyncIOMotorClient(dst_uri, serverSelectionTimeoutMS=15000)[dst_db_name]

    # 1. Quick counts
    rows, counts_ok = await quick_counts(src, dst)
    print_table(
        rows,
        ["collection", "src_count", "dst_count", "delta", "ok"],
        "Conteos por colección",
    )

    # 2. Index diff
    idx_diff = await diff_indexes(src, dst)
    if idx_diff:
        print_table(
            idx_diff,
            ["collection", "missing_in_dst", "extra_in_dst"],
            "Índices distintos",
        )
    else:
        print("\n━━ Índices ━━\n  ✅ todos los índices coinciden")

    # 3. Spot / full
    if args.mode in ("spot", "full"):
        size = 10**9 if args.mode == "full" else args.sample_size
        print(f"\n⏳ Muestreo {args.mode}  (size={size})...")
        sc = await spot_check(src, dst, sample_size=size)
        print_table(
            sc,
            ["collection", "sampled", "missing", "mismatched", "ok"],
            f"Spot check (sample={size})",
        )
        spot_ok = all(r.get("ok", False) for r in sc)
    else:
        spot_ok = True

    print()
    if counts_ok and not idx_diff and spot_ok:
        print("✅ VALIDACIÓN OK — origen y destino coinciden")
        sys.exit(0)
    else:
        print("⚠️  VALIDACIÓN CON DIFERENCIAS — revisa la tabla")
        sys.exit(1)


if __name__ == "__main__":
    asyncio.run(main())
