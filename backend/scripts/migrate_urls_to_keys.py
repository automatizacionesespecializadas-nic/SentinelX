"""
migrate_urls_to_keys.py — Convierte el formato antiguo (full URL) al nuevo
contrato (solo key) en MongoDB.

Iter 56.1: cuando corrimos migrate_base64_to_s3.py por primera vez,
guardamos `evidencia_url` con la URL completa. Ahora el contrato correcto
es guardar solo `evidencia_key` (la ruta relativa en el bucket) y
generar presigned URLs al leer.

Este script:
  1. Lee docs con `*_url` y sin `*_key`
  2. Extrae la key del URL
  3. Guarda `*_key` y borra `*_url` (opcionalmente con --keep-url)

Es idempotente: si ya existe la key, no hace nada.
"""
from __future__ import annotations

import argparse
import asyncio
import logging
import os
import sys
from typing import Any, Dict, List

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from dotenv import load_dotenv
load_dotenv(os.path.join(os.path.dirname(__file__), "..", ".env"))

from mongo_config import resolve_mongo_client, get_db_name  # noqa: E402
import storage_service as st  # noqa: E402

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
log = logging.getLogger("url2key")


# (collection, url_field, key_field, is_array)
RULES = [
    ("empresas",    "logo_url",       "logo_key",       False),
    ("clientes",    "logo_url",       "logo_key",       False),
    ("usuarios",    "foto_login_url",        "foto_login_key",        False),
    ("usuarios",    "daem_foto_url",         "daem_foto_key",         False),
    ("usuarios",    "acreditacion_foto_url", "acreditacion_foto_key", False),
    ("bitacora",    "evidencia_url",  "evidencia_key",  False),
    ("bitacora",    "evidencias_url", "evidencias_keys", True),
    ("incidencias", "evidencia_url",  "evidencia_key",  False),
    ("incidencias", "evidencias_url", "evidencias_keys", True),
    ("rondines",    "evidencia_url",  "evidencia_key",  False),
    ("mortandad",   "evidencia_url",  "evidencia_key",  False),
]


async def process_simple(db, coll, url_field, key_field, args, stats):
    """Para campos single (string url → string key)."""
    filt = {
        url_field: {"$type": "string", "$ne": ""},
        "$or": [
            {key_field: {"$exists": False}},
            {key_field: None},
            {key_field: ""},
        ],
    }
    q = db[coll].find(filt, {"id": 1, url_field: 1, "_id": 0})
    if args.limit > 0:
        q = q.limit(args.limit)
    async for d in q:
        stats["scanned"] += 1
        url = d.get(url_field)
        key = st.extract_key_from_url(url)
        if not key:
            stats["unparseable"] += 1
            log.warning("%s.%s id=%s: no pude extraer key de URL", coll, url_field, d.get("id"))
            continue
        if args.dry_run:
            stats["would_update"] += 1
            continue
        update: Dict[str, Any] = {"$set": {key_field: key}}
        if not args.keep_url:
            update["$unset"] = {url_field: ""}
        await db[coll].update_one({"id": d["id"]}, update)
        stats["updated"] += 1


async def process_array(db, coll, url_field, key_field, args, stats):
    """Para campos array (list[str] urls → list[str] keys)."""
    filt = {
        url_field: {"$type": "array", "$ne": []},
        "$or": [
            {key_field: {"$exists": False}},
            {key_field: None},
            {key_field: []},
        ],
    }
    q = db[coll].find(filt, {"id": 1, url_field: 1, "_id": 0})
    if args.limit > 0:
        q = q.limit(args.limit)
    async for d in q:
        stats["scanned"] += 1
        urls = d.get(url_field, []) or []
        keys: List[str] = []
        for u in urls:
            k = st.extract_key_from_url(u)
            if k:
                keys.append(k)
            else:
                stats["unparseable"] += 1
        if not keys:
            continue
        if args.dry_run:
            stats["would_update"] += 1
            continue
        update: Dict[str, Any] = {"$set": {key_field: keys}}
        if not args.keep_url:
            update["$unset"] = {url_field: ""}
        await db[coll].update_one({"id": d["id"]}, update)
        stats["updated"] += 1


async def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--collection", action="append", default=[])
    ap.add_argument("--limit", type=int, default=0)
    ap.add_argument("--keep-url", action="store_true",
                    help="no borra el campo url después de guardar key")
    args = ap.parse_args()

    log.info("Conectando a MongoDB...")
    client, _ = await resolve_mongo_client()
    db = client[get_db_name()]

    stats: Dict[str, int] = {
        "scanned": 0, "updated": 0, "would_update": 0, "unparseable": 0,
    }

    for coll, url_field, key_field, is_array in RULES:
        if args.collection and coll not in args.collection:
            continue
        log.info("━━━ %s: %s → %s (array=%s) ━━━", coll, url_field, key_field, is_array)
        before = stats["scanned"]
        if is_array:
            await process_array(db, coll, url_field, key_field, args, stats)
        else:
            await process_simple(db, coll, url_field, key_field, args, stats)
        log.info("  scanned: %d", stats["scanned"] - before)

    log.info("━━━ RESUMEN ━━━")
    log.info("Total scanned: %d", stats["scanned"])
    if args.dry_run:
        log.info("Would update: %d", stats["would_update"])
    else:
        log.info("Updated: %d", stats["updated"])
    log.info("Unparseable URLs: %d", stats["unparseable"])
    client.close()


if __name__ == "__main__":
    asyncio.run(main())
