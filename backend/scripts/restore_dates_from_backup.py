"""
restore_dates_from_backup.py
============================

Restaura campos de fecha corruptos (1970-01-01) en Railway MongoDB.

Fuente de verdad (en orden):
  1. Si el doc tiene match por `id` en el dump BSON de `/app/db_backup2/sentinelx/`,
     usamos el timestamp exacto del backup (precisión ms).
  2. Si no hay match (doc creado después del backup), extraemos el timestamp
     desde el `_id` que es un string hex parseable como ObjectId (precisión 1s).

Qué toca:
  - bitacora.created_at
  - empresas.created_at
  - usuarios.created_at
  - incidencias.created_at
  - historial_gps.fecha_hora
  - gps_pings.timestamp
  - audit_log.ts
  - rondines_sesiones.fecha_inicio, created_at

Qué NO toca:
  - Docs con fechas NO corruptas (es decir >= 1970-01-02).
  - Otros campos de fecha (ej. updated_at, deleted_at, last_login) por
    pedido explícito del usuario: "Solo restaurar los campos corruptos".

Idempotente: si lo re-corres y ya no hay 1970-01-01, no hace nada.
"""
from __future__ import annotations

import os
import sys
import time
from datetime import datetime, timezone
from typing import Dict, List, Tuple

import bson
from bson import ObjectId
from dotenv import load_dotenv
from pymongo import MongoClient, UpdateOne

BACKUP_DIR = "/app/db_backup2/sentinelx"

# (collection, [date_fields_corruptos_que_vamos_a_restaurar])
TARGETS: List[Tuple[str, List[str]]] = [
    ("bitacora",          ["created_at"]),
    ("empresas",          ["created_at"]),
    ("usuarios",          ["created_at"]),
    ("incidencias",       ["created_at"]),
    ("rondines_sesiones", ["fecha_inicio", "created_at"]),
    ("audit_log",         ["ts"]),
    ("historial_gps",     ["fecha_hora"]),
    ("gps_pings",         ["timestamp"]),
]

CORRUPT_BEFORE = datetime(1970, 1, 2)  # cualquier fecha < 2 ene 1970 es corrupta

CHUNK_SIZE = 1000


def load_backup_index(collection: str, fields: List[str]) -> Dict[str, Dict[str, datetime]]:
    """Lee el BSON del backup y construye {doc_id: {field: datetime}} para los
    campos especificados. Si el doc no tiene `id` string, se ignora
    (los dumps viejos a veces tenían `_id` ObjectId pero `id` string fue el
    estándar del proyecto)."""
    path = f"{BACKUP_DIR}/{collection}.bson"
    if not os.path.exists(path):
        print(f"  [warn] {collection}: sin backup, usaré fallback ObjectId")
        return {}
    with open(path, "rb") as f:
        data = f.read()
    docs = bson.decode_all(data)
    idx: Dict[str, Dict[str, datetime]] = {}
    for d in docs:
        doc_id = d.get("id") or d.get("_id")
        if not isinstance(doc_id, str):
            continue
        entry = {}
        for fld in fields:
            v = d.get(fld)
            if isinstance(v, datetime) and v > CORRUPT_BEFORE:
                entry[fld] = v
        if entry:
            idx[doc_id] = entry
    print(f"  backup {collection}: {len(idx)} docs con fechas válidas")
    return idx


def extract_oid_ts(doc_mongo_id: str) -> datetime | None:
    """Intenta parsear el `_id` string como ObjectId y devolver su timestamp
    embebido (UTC). Devuelve None si no es parseable."""
    try:
        oid = ObjectId(doc_mongo_id)
        return oid.generation_time.replace(tzinfo=timezone.utc)
    except Exception:
        return None


def restore_collection(db, collection: str, fields: List[str]) -> dict:
    """Restaura una colección. Retorna métricas."""
    backup_idx = load_backup_index(collection, fields)
    col = db[collection]

    # Query: cualquiera de los campos en lista es corrupto.
    or_clauses = [{fld: {"$lt": CORRUPT_BEFORE, "$ne": None}} for fld in fields]
    query = {"$or": or_clauses} if len(or_clauses) > 1 else or_clauses[0]

    total = col.count_documents(query)
    if total == 0:
        print(f"  [{collection}] nada que restaurar ✓")
        return {"collection": collection, "total": 0, "restored": 0,
                "backup_hits": 0, "oid_fallbacks": 0, "unresolvable": 0}

    print(f"  [{collection}] {total:,} docs corruptos a restaurar…")
    cursor = col.find(query, {"id": 1, "_id": 1, **{f: 1 for f in fields}},
                      no_cursor_timeout=False).batch_size(CHUNK_SIZE)

    restored = 0
    backup_hits = 0
    oid_fallbacks = 0
    unresolvable = 0
    ops: List[UpdateOne] = []
    t0 = time.time()

    for doc in cursor:
        doc_id = doc.get("id")
        mongo_id = doc.get("_id")
        set_ops: Dict[str, datetime] = {}

        # 1 · Intenta backup
        if doc_id and doc_id in backup_idx:
            for fld in fields:
                v = doc.get(fld)
                if isinstance(v, datetime) and v < CORRUPT_BEFORE:
                    if fld in backup_idx[doc_id]:
                        set_ops[fld] = backup_idx[doc_id][fld]

        # 2 · Fallback ObjectId para los que no cubrió el backup
        missing_fields = [f for f in fields
                          if isinstance(doc.get(f), datetime)
                          and doc[f] < CORRUPT_BEFORE
                          and f not in set_ops]
        if missing_fields:
            oid_ts = extract_oid_ts(mongo_id) if isinstance(mongo_id, str) else None
            if oid_ts:
                for fld in missing_fields:
                    set_ops[fld] = oid_ts

        if set_ops:
            # Clasificar para métricas: si al menos un campo salió del backup
            # cuenta como backup_hit; si todos salieron de OID, oid_fallback.
            if doc_id and doc_id in backup_idx:
                backup_hits += 1
            else:
                oid_fallbacks += 1
            ops.append(UpdateOne({"_id": mongo_id}, {"$set": set_ops}))
        else:
            unresolvable += 1

        if len(ops) >= CHUNK_SIZE:
            res = col.bulk_write(ops, ordered=False)
            restored += res.modified_count
            ops.clear()
            dt = time.time() - t0
            pct = (restored / total) * 100
            print(f"    … {restored:,}/{total:,} ({pct:.1f}%) · {dt:.0f}s")

    if ops:
        res = col.bulk_write(ops, ordered=False)
        restored += res.modified_count

    dt = time.time() - t0
    print(f"  [{collection}] listo: {restored:,} restaurados "
          f"(backup={backup_hits:,}, oid={oid_fallbacks:,}, "
          f"unresolvable={unresolvable:,}) · {dt:.0f}s")
    return {"collection": collection, "total": total, "restored": restored,
            "backup_hits": backup_hits, "oid_fallbacks": oid_fallbacks,
            "unresolvable": unresolvable, "elapsed_s": round(dt, 1)}


def main():
    load_dotenv("/app/backend/.env")
    url = os.environ.get("MONGO_PUBLIC_URL")
    dbn = os.environ.get("RAILWAY_DB_NAME", "sentinelx")
    if not url:
        print("ERROR: MONGO_PUBLIC_URL not set"); sys.exit(1)

    print(f"Conectando a Railway: {dbn}")
    cli = MongoClient(url, serverSelectionTimeoutMS=30000)
    db = cli[dbn]

    results = []
    for collection, fields in TARGETS:
        print(f"\n=== {collection} ===")
        r = restore_collection(db, collection, fields)
        results.append(r)

    print("\n" + "=" * 60)
    print("RESUMEN")
    print("=" * 60)
    total_restored = 0
    for r in results:
        print(f"  {r['collection']:<22}  {r['restored']:>9,} / {r['total']:>9,}  "
              f"(backup={r['backup_hits']:,} oid={r['oid_fallbacks']:,})")
        total_restored += r["restored"]
    print(f"\nTotal restaurado: {total_restored:,} documentos")

    cli.close()


if __name__ == "__main__":
    main()
