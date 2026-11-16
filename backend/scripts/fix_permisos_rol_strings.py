"""
fix_permisos_rol_strings.py
===========================

Hot-fix: los 4 documentos de la colección `permisos_rol` quedaron con el
campo `permisos` serializado como JSON string en vez de dict nativo
(regresión del restore BSON previo). El endpoint `GET /api/v1/permisos`
lanza 500 porque `_normalize` llama `.keys()` sobre un string.

Este script:
  1. Recorre `permisos_rol`.
  2. Si `permisos` es string, lo parsea con `json.loads` y reescribe el
     doc con el dict nativo.
  3. Logea cuántos convirtió.

Idempotente: si corre dos veces, la segunda no toca nada.
"""
import json
import os
import sys
from datetime import datetime, timezone

sys.path.insert(0, "/app/backend")
from dotenv import load_dotenv
load_dotenv("/app/backend/.env")
from pymongo import MongoClient


def main():
    url = os.environ["MONGO_PUBLIC_URL"]
    dbn = os.environ.get("RAILWAY_DB_NAME", "sentinelx")
    cli = MongoClient(url, serverSelectionTimeoutMS=15000)
    db = cli[dbn]

    docs = list(db.permisos_rol.find({}))
    print(f"Total docs en permisos_rol: {len(docs)}")

    fixed = 0
    skipped = 0
    broken = 0
    for d in docs:
        perms = d.get("permisos")
        emp = (d.get("empresa_id") or "?")[:8]
        if isinstance(perms, dict):
            skipped += 1
            print(f"  · {emp}: ya es dict, skip")
            continue
        if not isinstance(perms, str):
            broken += 1
            print(f"  ! {emp}: tipo inesperado ({type(perms).__name__}), skip")
            continue
        try:
            parsed = json.loads(perms)
        except Exception as e:
            broken += 1
            print(f"  ! {emp}: no parseable como JSON: {e}")
            continue
        if not isinstance(parsed, dict):
            broken += 1
            print(f"  ! {emp}: JSON parseado pero NO es dict ({type(parsed).__name__})")
            continue
        res = db.permisos_rol.update_one(
            {"_id": d["_id"]},
            {"$set": {"permisos": parsed, "updated_at": datetime.now(timezone.utc)}},
        )
        fixed += 1
        print(f"  ✓ {emp}: convertido a dict ({len(parsed)} roles)")

    print("\nRESUMEN")
    print(f"  Convertidos: {fixed}")
    print(f"  Ya correctos: {skipped}")
    print(f"  Rotos:       {broken}")

    # Verificación final
    print("\nVERIFICACIÓN POST")
    for d in db.permisos_rol.find({}):
        emp = (d.get("empresa_id") or "?")[:8]
        t = type(d.get("permisos")).__name__
        keys = list(d["permisos"].keys()) if isinstance(d.get("permisos"), dict) else []
        print(f"  {emp}: permisos is {t}  ({len(keys)} roles)")

    cli.close()


if __name__ == "__main__":
    main()
