"""
One-off cleanup script:
1. Delete every document associated with agsprotect tenant (hard delete).
2. Delete the agsprotect tenant itself.
3. Remove the stale denormalized `empresa_nombre` field from EVERY document
   in the database (it was a transient view-enrichment field that was
   accidentally persisted via PUT roundtrips).

Run from /app/backend:
    python3 scripts/cleanup_agsprotect.py
"""

import asyncio
import os
import sys
from pathlib import Path
from motor.motor_asyncio import AsyncIOMotorClient
from dotenv import load_dotenv

# load .env from /app/backend regardless of where the script is invoked from
BACKEND_DIR = Path(__file__).resolve().parents[1]
load_dotenv(BACKEND_DIR / ".env")

MONGO_URL = os.getenv("MONGO_URL")
DB_NAME = os.getenv("DB_NAME", "sentinelx")

if not MONGO_URL:
    print("MONGO_URL not set. Aborting.")
    sys.exit(1)


async def main():
    client = AsyncIOMotorClient(MONGO_URL)
    db = client[DB_NAME]

    emp = await db.empresas.find_one({"dominio_empresa": "agsprotect"})
    if not emp:
        print("[OK] agsprotect tenant not found (already deleted).")
    else:
        eid = emp["id"]
        print(f"[1] Found agsprotect tenant id={eid} nombre={emp.get('nombre')}")

        collections = await db.list_collection_names()
        total_deleted = 0
        for c in collections:
            if c.startswith("system."):
                continue
            try:
                res = await db[c].delete_many({"empresa_id": eid})
                if res.deleted_count > 0:
                    print(f"  · {c}: deleted {res.deleted_count}")
                    total_deleted += res.deleted_count
            except Exception as e:
                print(f"  · {c}: error -> {e}")
        # Delete the tenant itself
        await db.empresas.delete_one({"id": eid})
        print(f"[2] agsprotect tenant deleted. Total related docs removed: {total_deleted}")

    # 3) Cleanup stale denormalized empresa_nombre in every collection
    collections = await db.list_collection_names()
    total_unset = 0
    for c in collections:
        if c.startswith("system.") or c == "empresas":
            continue
        try:
            res = await db[c].update_many(
                {"empresa_nombre": {"$exists": True}},
                {"$unset": {"empresa_nombre": ""}},
            )
            if res.modified_count > 0:
                print(f"[3] {c}: stripped empresa_nombre from {res.modified_count} docs")
                total_unset += res.modified_count
        except Exception as e:
            print(f"[3] {c}: error -> {e}")
    print(f"[3] DONE. empresa_nombre stripped from {total_unset} docs total.")

    # Show remaining tenants
    print("\n=== Remaining tenants ===")
    async for e in db.empresas.find({}):
        print(f"  - {e.get('dominio_empresa'):15} | {e.get('nombre')}")


if __name__ == "__main__":
    asyncio.run(main())
