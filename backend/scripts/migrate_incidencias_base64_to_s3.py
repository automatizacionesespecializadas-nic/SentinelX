"""
migrate_incidencias_base64_to_s3.py
===================================

Limpieza residual: 11 incidencias en Railway aún arrastran el campo
`evidencia_base64` / `evidencias_base64` del período pre-migración.
De ellas, 6 tienen base64 real; las otras 5 el campo quedó como
string vacío o array vacío.

Para las 6 con base64 real:
  1. Decodifica y sube a Tigris con
     `key_for_incidencia_foto(empresa, cliente, objetivo, asignacion or "legacy",
                              incidencia, "evidencia")`.
  2. Set `evidencia_key`.
  3. Unset `evidencia_base64` + `evidencias_base64`.

Para las 5 vacías: solo unset de los campos residuales.

Idempotente. Loggea cada migración con un print lineal.
"""
from __future__ import annotations
import asyncio
import os
import sys
from dotenv import load_dotenv

sys.path.insert(0, "/app/backend")
load_dotenv("/app/backend/.env")

from pymongo import MongoClient  # noqa: E402
import storage_service as storage  # noqa: E402


async def main():
    url = os.environ["MONGO_PUBLIC_URL"]
    dbn = os.environ.get("RAILWAY_DB_NAME", "sentinelx")
    cli = MongoClient(url, serverSelectionTimeoutMS=15000)
    db = cli[dbn]

    query = {
        "$or": [
            {"evidencia_base64": {"$exists": True, "$ne": None, "$ne": ""}},
            {"evidencias_base64": {"$exists": True, "$not": {"$size": 0}}},
            # Capturar también los que tienen el campo pero vacío
            {"evidencia_base64": {"$exists": True}},
            {"evidencias_base64": {"$exists": True}},
        ]
    }
    items = list(db.incidencias.find(query))
    print(f"Encontradas {len(items)} incidencias con campos base64 residuales\n")

    migrated = 0
    cleaned = 0
    errors = 0

    for inc in items:
        inc_id = inc["id"]
        b64 = inc.get("evidencia_base64")
        b64_list = inc.get("evidencias_base64") or []

        empresa_id = inc.get("empresa_id")
        cliente_id = inc.get("cliente_id") or "unknown"
        objetivo_id = inc.get("objetivo_id") or "unknown"
        asignacion_id = inc.get("asignacion_id") or "legacy"

        has_payload = bool(b64 and isinstance(b64, str) and len(b64) > 100)
        has_list = bool(b64_list and isinstance(b64_list, list) and any(b64_list))

        update: dict = {"$unset": {"evidencia_base64": "", "evidencias_base64": ""}}

        if has_payload:
            try:
                key = storage.key_for_incidencia_foto(
                    empresa_id=empresa_id,
                    cliente_id=cliente_id,
                    objetivo_id=objetivo_id,
                    asignacion_id=asignacion_id,
                    incidencia_id=inc_id,
                    foto_id="evidencia",
                )
                res = await storage.put_base64(
                    key_prefix_fn=None,
                    base64_data=b64,
                    key_override=key,
                    metadata={"migrated_from": "base64", "incidencia_id": inc_id},
                )
                update["$set"] = {"evidencia_key": res["key"]}
                print(f"  ✓ {inc_id[:8]}: subido a {res['key']}  ({res['size']} bytes)")
                migrated += 1
            except Exception as e:
                print(f"  ✗ {inc_id[:8]}: FALLO upload — {e}")
                errors += 1
                continue

        if has_list:
            # Para la lista — uno por uno. En esta migración residual
            # ninguno tiene evidencias_base64_len > 0 según el inventario,
            # pero lo manejamos por si acaso.
            keys = []
            for i, item_b64 in enumerate(b64_list):
                if not item_b64 or not isinstance(item_b64, str) or len(item_b64) < 100:
                    continue
                try:
                    key = storage.key_for_incidencia_foto(
                        empresa_id=empresa_id,
                        cliente_id=cliente_id,
                        objetivo_id=objetivo_id,
                        asignacion_id=asignacion_id,
                        incidencia_id=inc_id,
                        foto_id=f"evidencia-{i}",
                    )
                    res = await storage.put_base64(
                        key_prefix_fn=None,
                        base64_data=item_b64,
                        key_override=key,
                        metadata={"migrated_from": "base64_list", "incidencia_id": inc_id},
                    )
                    keys.append(res["key"])
                except Exception as e:
                    print(f"  ✗ {inc_id[:8]} item {i}: {e}")
            if keys:
                update.setdefault("$set", {})["evidencias_keys"] = keys
                print(f"  ✓ {inc_id[:8]}: subidos {len(keys)} items de lista")

        if not has_payload and not has_list:
            print(f"  · {inc_id[:8]}: solo limpia (campos residuales vacíos)")
            cleaned += 1

        db.incidencias.update_one({"_id": inc["_id"]}, update)

    print(f"\nRESUMEN")
    print(f"  Migrados con payload:     {migrated}")
    print(f"  Solo limpieza de campos:  {cleaned}")
    print(f"  Errores:                  {errors}")

    # Verificación final
    remaining = db.incidencias.count_documents({
        "$or": [
            {"evidencia_base64": {"$exists": True}},
            {"evidencias_base64": {"$exists": True}},
        ]
    })
    with_key = db.incidencias.count_documents({"evidencia_key": {"$exists": True}})
    print(f"\n  Restantes con campos base64: {remaining}")
    print(f"  Incidencias con evidencia_key: {with_key}")

    cli.close()


if __name__ == "__main__":
    asyncio.run(main())
