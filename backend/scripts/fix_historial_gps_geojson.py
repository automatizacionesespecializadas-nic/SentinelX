"""
fix_historial_gps_geojson.py
============================

Hot-fix de datos: los 681k documentos de `historial_gps` en Railway
quedaron con el campo `ubicacion` serializado como JSON string
(`'{"type":"Point","coordinates":[-86.27,12.14]}'`) en lugar de
GeoJSON dict nativo. Esto impide que `ix_ubicacion_2dsphere` se
construya al arranque y degrada las consultas espaciales a scan O(n).

Este script:
  1. Recorre todos los docs con `ubicacion` tipo string.
  2. Parsea cada valor con `json.loads` y reescribe en bulk.
  3. Al final, construye explícitamente el índice 2dsphere y verifica.

Rendimiento esperado: ~10k docs/s con bulk_write chunks de 1000
(similar al script de fechas). Idempotente — si lo corres dos
veces, la segunda no toca nada.
"""
from __future__ import annotations

import json
import os
import sys
import time
from typing import List

from dotenv import load_dotenv
from pymongo import MongoClient, UpdateOne, GEOSPHERE

sys.path.insert(0, "/app/backend")
load_dotenv("/app/backend/.env")

CHUNK_SIZE = 1000


def main():
    url = os.environ["MONGO_PUBLIC_URL"]
    dbn = os.environ.get("RAILWAY_DB_NAME", "sentinelx")
    cli = MongoClient(url, serverSelectionTimeoutMS=30000)
    db = cli[dbn]
    col = db.historial_gps

    total = col.count_documents({"ubicacion": {"$type": "string"}})
    print(f"historial_gps.ubicacion as STRING: {total:,} docs")

    if total == 0:
        print("Nada que convertir — ya es GeoJSON nativo o colección vacía.")
    else:
        print(f"Iniciando migración en chunks de {CHUNK_SIZE}…\n")
        cursor = col.find(
            {"ubicacion": {"$type": "string"}},
            {"_id": 1, "ubicacion": 1},
            no_cursor_timeout=False,
        ).batch_size(CHUNK_SIZE)

        ops: List[UpdateOne] = []
        processed = 0
        converted = 0
        skipped_bad = 0
        t0 = time.time()

        for doc in cursor:
            raw = doc.get("ubicacion")
            try:
                parsed = json.loads(raw) if isinstance(raw, str) else None
            except Exception:
                parsed = None
            processed += 1

            # Validación GeoJSON minimal: dict con type=Point y coordinates=[lon, lat]
            if (
                not isinstance(parsed, dict)
                or parsed.get("type") != "Point"
                or not isinstance(parsed.get("coordinates"), list)
                or len(parsed.get("coordinates", [])) != 2
            ):
                skipped_bad += 1
                continue

            # Forzar floats: si vienen como strings "12.14" el 2dsphere también explota.
            try:
                lon = float(parsed["coordinates"][0])
                lat = float(parsed["coordinates"][1])
            except Exception:
                skipped_bad += 1
                continue
            if not (-180 <= lon <= 180 and -90 <= lat <= 90):
                skipped_bad += 1
                continue

            geo = {"type": "Point", "coordinates": [lon, lat]}
            ops.append(UpdateOne({"_id": doc["_id"]}, {"$set": {"ubicacion": geo}}))
            converted += 1

            if len(ops) >= CHUNK_SIZE:
                col.bulk_write(ops, ordered=False)
                ops.clear()
                pct = (processed / total) * 100
                dt = time.time() - t0
                rate = processed / dt if dt > 0 else 0
                eta = (total - processed) / rate if rate > 0 else 0
                print(f"  … {processed:,}/{total:,} ({pct:.1f}%)  "
                      f"conv={converted:,} bad={skipped_bad}  "
                      f"rate={rate:,.0f}/s  eta={eta:.0f}s")

        if ops:
            col.bulk_write(ops, ordered=False)

        dt = time.time() - t0
        print(f"\nTerminado en {dt:.0f}s:  "
              f"procesados={processed:,}  convertidos={converted:,}  "
              f"descartados={skipped_bad:,}")

    # Verificación post
    print("\n--- Verificación ---")
    s = col.count_documents({"ubicacion": {"$type": "string"}})
    o = col.count_documents({"ubicacion": {"$type": "object"}})
    print(f"  ubicacion as string: {s:,}  as object: {o:,}")

    # Construir / asegurar el índice 2dsphere
    print("\n--- Construyendo índice ix_ubicacion_2dsphere ---")
    try:
        existing = {ix["name"] for ix in col.list_indexes()}
        if "ix_ubicacion_2dsphere" in existing:
            print("  Índice ya existe; dropping para reconstruir limpio…")
            col.drop_index("ix_ubicacion_2dsphere")
        t1 = time.time()
        name = col.create_index([("ubicacion", GEOSPHERE)], name="ix_ubicacion_2dsphere")
        print(f"  ✓ Índice creado: {name}  en {time.time()-t1:.1f}s")
    except Exception as e:
        print(f"  ✗ ERROR construyendo índice: {e}")

    # Final sanity
    print("\n--- Índices finales en historial_gps ---")
    for ix in col.list_indexes():
        print(f"  {ix.get('name')}: {dict(ix.get('key'))}")

    cli.close()


if __name__ == "__main__":
    main()
