"""Idempotent migration:
Normalize the three operational boolean flags on every `puestos` document:
- realiza_rondin
- reporta_mortandad
- reporta_produccion

Legacy documents created before these fields existed in the model had
`None` (or no key at all) for these flags, which collides with the
truthy/falsy coercion done in the mobile UI tab gating. After this
migration every puesto stores an explicit boolean so the admin form
toggles match what the guard's mobile menu evaluates.

Run from /app/backend:
    python3 scripts/normalize_puesto_flags.py
"""

import asyncio
import os
import sys
from pathlib import Path
from motor.motor_asyncio import AsyncIOMotorClient
from dotenv import load_dotenv

BACKEND_DIR = Path(__file__).resolve().parents[1]
load_dotenv(BACKEND_DIR / ".env")

MONGO_URL = os.getenv("MONGO_URL")
DB_NAME = os.getenv("DB_NAME", "sentinelx")

if not MONGO_URL:
    print("MONGO_URL not set. Aborting.")
    sys.exit(1)

FLAGS = ("realiza_rondin", "reporta_mortandad", "reporta_produccion")


async def main():
    client = AsyncIOMotorClient(MONGO_URL)
    db = client[DB_NAME]

    total = 0
    for f in FLAGS:
        r1 = await db.puestos.update_many(
            {f: None}, {"$set": {f: False}}
        )
        r2 = await db.puestos.update_many(
            {f: {"$exists": False}}, {"$set": {f: False}}
        )
        n = (r1.modified_count or 0) + (r2.modified_count or 0)
        if n:
            print(f"  · {f}: normalized {n} doc(s) [NULL/missing -> False]")
        total += n
    print(f"Done. Total updates: {total}")

    print("\n=== Final state ===")
    async for p in db.puestos.find(
        {"deleted_at": None},
        {"_id": 0, "nombre": 1, "realiza_rondin": 1, "reporta_mortandad": 1, "reporta_produccion": 1},
    ):
        print(
            f"  [{(p.get('nombre') or ''):25}]"
            f" rondin={p.get('realiza_rondin')!r}"
            f" mortandad={p.get('reporta_mortandad')!r}"
            f" produccion={p.get('reporta_produccion')!r}"
        )


if __name__ == "__main__":
    asyncio.run(main())
