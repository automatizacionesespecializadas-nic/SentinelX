"""
cleanup_migrated_base64.py — Borra los campos *_base64 en docs que ya
tienen su correspondiente *_url seteado.

Es un segundo paso después de correr migrate_base64_to_s3.py con
--keep-base64. Garantiza que solo se borra lo que ya está en el bucket.

Uso:
  python scripts/cleanup_migrated_base64.py --dry-run
  python scripts/cleanup_migrated_base64.py                       # real
  python scripts/cleanup_migrated_base64.py --collection bitacora
"""
from __future__ import annotations

import argparse
import asyncio
import logging
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from dotenv import load_dotenv
load_dotenv(os.path.join(os.path.dirname(__file__), "..", ".env"))

from mongo_config import resolve_mongo_client, get_db_name  # noqa: E402

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
log = logging.getLogger("cleanup")


# (collection, base64_field, url_field, key_field)
# base64 se puede borrar si existe un url_field O key_field seteado.
RULES = [
    ("empresas",  "logo_base64",             "logo_url",             "logo_key"),
    ("empresas",  "logo",                    "logo_url",             "logo_key"),
    ("clientes",  "logo_base64",             "logo_url",             "logo_key"),
    ("clientes",  "logo",                    "logo_url",             "logo_key"),
    ("usuarios",  "foto_login_base64",       "foto_login_url",       "foto_login_key"),
    ("usuarios",  "daem_foto_base64",        "daem_foto_url",        "daem_foto_key"),
    ("usuarios",  "acreditacion_foto_base64", "acreditacion_foto_url", "acreditacion_foto_key"),
    ("bitacora",  "evidencia_base64",        "evidencia_url",        "evidencia_key"),
    ("bitacora",  "evidencias_base64",       "evidencias_url",       "evidencias_keys"),
    ("incidencias", "evidencias_base64",     "evidencias_url",       "evidencias_keys"),
    ("incidencias", "evidencias",            "evidencias_url",       "evidencias_keys"),
    ("rondines",  "evidencia_base64",        "evidencia_url",        "evidencia_key"),
    ("mortandad", "evidencia_base64",        "evidencia_url",        "evidencia_key"),
]


async def process_simple_fields(db, args, stats):
    """Para campos no-nested (bitacora.evidencia_base64, etc.)."""
    for coll, b64_field, url_field, key_field in RULES:
        if args.collection and coll not in args.collection:
            continue
        # Borra base64 si existe _url O _key (al menos una de las dos)
        filt = {
            b64_field: {"$type": "string", "$ne": ""},
            "$or": [
                {url_field: {"$type": "string", "$ne": ""}},
                {key_field: {"$type": "string", "$ne": ""}},
                {url_field: {"$type": "array", "$ne": []}},
                {key_field: {"$type": "array", "$ne": []}},
            ],
        }
        matched = await db[coll].count_documents(filt)
        if matched == 0:
            continue
        if args.dry_run:
            log.info("[dry] %s.%s: %d docs tendrían el campo base64 borrado", coll, b64_field, matched)
            stats["would_clean"] += matched
        else:
            r = await db[coll].update_many(filt, {"$unset": {b64_field: ""}})
            log.info("[real] %s.%s: borrado base64 en %d docs", coll, b64_field, r.modified_count)
            stats["cleaned"] += r.modified_count


async def process_rondines_nested(db, args, stats):
    """Rondines sesiones tienen fotos[] con foto_base64 y foto_key/foto_url.
    Si hay key o url, se puede borrar foto_base64."""
    if args.collection and "rondines_sesiones" not in args.collection:
        return
    q = db.rondines_sesiones.find(
        {"fotos.foto_base64": {"$exists": True}},
        {"id": 1, "fotos": 1},
    )
    async for d in q:
        fotos = d.get("fotos", [])
        # Limpiamos elementos con (foto_key O foto_url) Y foto_base64
        to_clean = [i for i, f in enumerate(fotos)
                    if (f.get("foto_key") or f.get("foto_url")) and f.get("foto_base64")]
        if not to_clean:
            continue
        if args.dry_run:
            log.info("[dry] rondines_sesiones %s: %d fotos base64 se borrarían",
                     d["id"][:8], len(to_clean))
            stats["would_clean"] += len(to_clean)
        else:
            for i in to_clean:
                fotos[i].pop("foto_base64", None)
            await db.rondines_sesiones.update_one({"id": d["id"]}, {"$set": {"fotos": fotos}})
            log.info("[real] rondines_sesiones %s: borradas %d fotos base64",
                     d["id"][:8], len(to_clean))
            stats["cleaned"] += len(to_clean)


async def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--collection", action="append", default=[],
                    help="procesa solo esas colecciones")
    args = ap.parse_args()

    log.info("Conectando a MongoDB...")
    client, _ = await resolve_mongo_client()
    db = client[get_db_name()]

    stats = {"would_clean": 0, "cleaned": 0}
    await process_simple_fields(db, args, stats)
    await process_rondines_nested(db, args, stats)

    log.info("━━━ RESUMEN ━━━")
    if args.dry_run:
        log.info("Se borrarían %d campos base64 (y/o %d foto_base64 dentro de arrays)",
                 stats["would_clean"], 0)
    else:
        log.info("Borrados: %d", stats["cleaned"])

    client.close()


if __name__ == "__main__":
    asyncio.run(main())
