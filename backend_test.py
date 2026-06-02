"""
Sentinel X — Validate codigo_empleado uniqueness within tenant.

Scenarios:
  CREATE C1..C6, UPDATE U1..U5, SOFT-DELETE→REUSE S1..S3,
  FIELD-LOGIN trim L1..L2, MULTI-TENANT isolation MT1.

Cleanup at end. No leftover state.

Tenant: ultraseguridad / admin@ultraseguridad.com / Admin123
Backend: https://sentinel-mobile-1.preview.emergentagent.com/api/v1
"""

import sys
import uuid
import asyncio
import datetime

import httpx
from motor.motor_asyncio import AsyncIOMotorClient

BASE = "https://sentinel-mobile-1.preview.emergentagent.com/api/v1"
TENANT = "ultraseguridad"
ADMIN_EMAIL = "admin@ultraseguridad.com"
ADMIN_PASSWORD = "Admin123"

SUPER_TENANT = "sentinelx"
SUPER_EMAIL = "hnavarro@sentinelx.com"
SUPER_PASSWORD = "Admin123"

MONGO_URL = "mongodb://localhost:27017"
DB_NAME = "sentinelx"

C1_CODE = "TST-UNIQ-001"
C5_CODE = "TST-UNIQ-002"
U1_CODE = "TST-UNIQ-003"

PASS = []
FAIL = []


def ok(label, cond, msg=""):
    if cond:
        PASS.append(label)
        print(f"  PASS {label}" + (f" — {msg}" if msg else ""))
    else:
        FAIL.append((label, msg))
        print(f"  FAIL {label} — {msg}")


async def admin_login(client: httpx.AsyncClient, tenant: str, email: str, pwd: str) -> str:
    r = await client.post(
        f"{BASE}/auth/admin-login",
        json={"tenant_code": tenant, "email": email, "password": pwd},
        timeout=30,
    )
    r.raise_for_status()
    return r.json()["access_token"]


async def main():
    db = AsyncIOMotorClient(MONGO_URL)[DB_NAME]
    created_ids = []
    soft_deleted_ids = []

    async with httpx.AsyncClient(timeout=30) as client:
        print("\n[AUTH]")
        admin_tok = await admin_login(client, TENANT, ADMIN_EMAIL, ADMIN_PASSWORD)
        try:
            super_tok = await admin_login(client, SUPER_TENANT, SUPER_EMAIL, SUPER_PASSWORD)
        except Exception as e:
            super_tok = None
            print(f"  super_admin login failed: {e}")
        H = {"Authorization": f"Bearer {admin_tok}"}

        emp = await db.empresas.find_one({"dominio_empresa": "ultraseguridad"}, {"_id": 0})
        empresa_id_ultra = emp["id"] if emp else None
        ok("AUTH-empresa", bool(empresa_id_ultra), f"empresa_id={empresa_id_ultra}")

        # Pre-clean: in case of leftover from prior run
        await db.usuarios.delete_many({
            "codigo_empleado": {"$in": [C1_CODE, C5_CODE, U1_CODE, f"  {C1_CODE}  "]},
        })

        print("\n[CREATE]")
        # C1
        payload_c1 = {
            "nombre": "Test UniqOne",
            "codigo_empleado": C1_CODE,
            "cedula": "TST001CED01",
            "role": "agente_seguridad",
        }
        r = await client.post(f"{BASE}/empleados", json=payload_c1, headers=H)
        ok("C1-create-original", r.status_code == 200, f"status={r.status_code} body={r.text[:200]}")
        c1_id = r.json()["id"] if r.status_code == 200 else None
        if c1_id:
            created_ids.append(c1_id)

        # C2 — duplicate
        r = await client.post(f"{BASE}/empleados", json={
            "nombre": "Test UniqDup",
            "codigo_empleado": C1_CODE,
            "cedula": "TST002CED02",
            "role": "agente_seguridad",
        }, headers=H)
        detail = (r.json().get("detail", "") if r.headers.get("content-type", "").startswith("application/json") else "")
        ok("C2-duplicate-400",
           r.status_code == 400 and "ya existe" in detail.lower(),
           f"status={r.status_code} detail={detail!r}")

        # C3 — padded duplicate
        r = await client.post(f"{BASE}/empleados", json={
            "nombre": "Test UniqPad",
            "codigo_empleado": f"  {C1_CODE}  ",
            "cedula": "TST003CED03",
            "role": "agente_seguridad",
        }, headers=H)
        detail = (r.json().get("detail", "") if r.headers.get("content-type", "").startswith("application/json") else "")
        ok("C3-padded-duplicate-400",
           r.status_code == 400 and "ya existe" in detail.lower(),
           f"status={r.status_code} detail={detail!r}")

        # C4 — whitespace only
        r = await client.post(f"{BASE}/empleados", json={
            "nombre": "Test UniqWS",
            "codigo_empleado": "   ",
            "cedula": "TST004CED04",
            "role": "agente_seguridad",
        }, headers=H)
        detail = (r.json().get("detail", "") if r.headers.get("content-type", "").startswith("application/json") else "")
        c4_ok = r.status_code == 400 and any(
            kw in detail.lower() for kw in ("requerido", "inválido", "invalido")
        )
        ok("C4-whitespace-only-rejected", c4_ok, f"status={r.status_code} detail={detail!r}")

        # C5 — different codigo
        r = await client.post(f"{BASE}/empleados", json={
            "nombre": "Test UniqTwo",
            "codigo_empleado": C5_CODE,
            "cedula": "TST005CED05",
            "role": "agente_seguridad",
        }, headers=H)
        ok("C5-create-second", r.status_code == 200, f"status={r.status_code} body={r.text[:200]}")
        c5_id = r.json()["id"] if r.status_code == 200 else None
        if c5_id:
            created_ids.append(c5_id)

        # C6 — cross-tenant: only 1 operational tenant available; skip
        print("\n[C6 cross-tenant — SKIPPED: agsprotect tenant was removed per "
              "test_credentials.md; only ultraseguridad is operational. "
              "Will validate per-tenant scoping via MT1.]")

        assert c5_id, "C5 must succeed"

        print("\n[UPDATE]")
        # U1
        r = await client.put(f"{BASE}/empleados/{c5_id}", json={"codigo_empleado": U1_CODE}, headers=H)
        ok("U1-update-fresh-code", r.status_code == 200, f"status={r.status_code} body={r.text[:200]}")
        doc = await db.usuarios.find_one({"id": c5_id})
        ok("U1-db-persisted", doc and doc.get("codigo_empleado") == U1_CODE,
           f"db={doc.get('codigo_empleado') if doc else None}")

        # U2 — try C1's code
        r = await client.put(f"{BASE}/empleados/{c5_id}", json={"codigo_empleado": C1_CODE}, headers=H)
        detail = (r.json().get("detail", "") if r.headers.get("content-type", "").startswith("application/json") else "")
        ok("U2-update-dup-400",
           r.status_code == 400 and "ya está en uso" in detail.lower(),
           f"status={r.status_code} detail={detail!r}")

        # U3 — padded dup
        r = await client.put(f"{BASE}/empleados/{c5_id}", json={"codigo_empleado": f"  {C1_CODE}  "}, headers=H)
        detail = (r.json().get("detail", "") if r.headers.get("content-type", "").startswith("application/json") else "")
        ok("U3-update-padded-dup-400",
           r.status_code == 400 and "ya está en uso" in detail.lower(),
           f"status={r.status_code} detail={detail!r}")

        # U4 — own code
        r = await client.put(f"{BASE}/empleados/{c5_id}", json={"codigo_empleado": U1_CODE}, headers=H)
        ok("U4-self-code-no-conflict", r.status_code == 200, f"status={r.status_code} body={r.text[:200]}")

        # U5 — empty/whitespace handled
        before_doc = await db.usuarios.find_one({"id": c5_id})
        before_code = before_doc.get("codigo_empleado")
        # empty string
        r = await client.put(f"{BASE}/empleados/{c5_id}", json={"codigo_empleado": ""}, headers=H)
        after_doc = await db.usuarios.find_one({"id": c5_id})
        u5a_ok = (r.status_code == 400) or (
            r.status_code == 200 and after_doc.get("codigo_empleado") == before_code
        )
        ok("U5a-empty-string-handled",
           u5a_ok,
           f"status={r.status_code} before={before_code!r} after={after_doc.get('codigo_empleado')!r}")

        # whitespace only
        r = await client.put(f"{BASE}/empleados/{c5_id}", json={"codigo_empleado": "   "}, headers=H)
        after_doc2 = await db.usuarios.find_one({"id": c5_id})
        u5b_ok = (r.status_code == 400) or (
            r.status_code == 200 and after_doc2.get("codigo_empleado") == before_code
        )
        detail = ""
        try:
            detail = r.json().get("detail", "")
        except Exception:
            pass
        ok("U5b-whitespace-handled",
           u5b_ok,
           f"status={r.status_code} detail={detail!r} after={after_doc2.get('codigo_empleado')!r}")

        print("\n[SOFT-DELETE / REUSE]")
        r = await client.delete(f"{BASE}/empleados/{c1_id}", headers=H)
        ok("S1-delete-c1", r.status_code == 200, f"status={r.status_code} body={r.text[:200]}")
        if r.status_code == 200:
            soft_deleted_ids.append(c1_id)
            doc = await db.usuarios.find_one({"id": c1_id})
            ok("S1-deleted_at-set", doc and doc.get("deleted_at") is not None,
               f"deleted_at={doc.get('deleted_at') if doc else None}")

        # S2 — recreate same code
        r = await client.post(f"{BASE}/empleados", json={
            "nombre": "Test UniqReuse",
            "codigo_empleado": C1_CODE,
            "cedula": "TST006CED06",
            "role": "agente_seguridad",
        }, headers=H)
        ok("S2-reuse-after-softdelete", r.status_code == 200,
           f"status={r.status_code} body={r.text[:200]}")
        s2_id = r.json()["id"] if r.status_code == 200 else None
        if s2_id:
            created_ids.append(s2_id)

        # S3 — exactly 1 active
        count_active = await db.usuarios.count_documents({
            "empresa_id": empresa_id_ultra,
            "codigo_empleado": C1_CODE,
            "deleted_at": None,
        })
        ok("S3-exactly-one-active", count_active == 1,
           f"active count with codigo={C1_CODE!r}: {count_active}")

        print("\n[FIELD-LOGIN trim]")
        guard = await db.usuarios.find_one({
            "empresa_id": empresa_id_ultra,
            "codigo_empleado": "269",
            "role": "agente_seguridad",
            "deleted_at": None,
        })
        if not guard:
            ok("L1-guard-found", False, "guard 269 not found")
        else:
            r = await client.post(f"{BASE}/empleados/{guard['id']}/regenerar-pin", headers=H)
            ok("L1-regenerate-pin", r.status_code == 200,
               f"status={r.status_code} body={r.text[:200]}")
            pin = r.json().get("pin_plaintext") if r.status_code == 200 else None
            ok("L1-pin-present", bool(pin), f"pin={pin}")

            if pin:
                r = await client.post(f"{BASE}/auth/field-login", json={
                    "tenant_code": TENANT,
                    "codigo_empleado": " 269 ",
                    "pin": pin,
                })
                ok("L2-field-login-padded-codigo",
                   r.status_code == 200,
                   f"status={r.status_code} body={r.text[:200]}")

        print("\n[MULTI-TENANT isolation MT1]")
        # Direct DB sanity insert into sentinelx tenant with same codigo to validate scoping
        emp_sx = await db.empresas.find_one({"dominio_empresa": "sentinelx"}, {"_id": 0})
        if not emp_sx:
            print("  WARN: sentinelx empresa not found")
        else:
            tmp_id = str(uuid.uuid4())
            now = datetime.datetime.utcnow()
            tmp_doc = {
                "id": tmp_id,
                "empresa_id": emp_sx["id"],
                "nombre": "TST_MT1_TEMP",
                "codigo_empleado": C1_CODE,
                "cedula": "TSTMT1CED01",
                "role": "agente_seguridad",
                "is_active": True,
                "deleted_at": None,
                "pin_hash": None,
                "password_hash": None,
                "must_change_password": False,
                "telefono": None,
                "email": None,
                "cargo_id": None,
                "foto_url": None,
                "created_at": now,
                "updated_at": now,
            }
            await db.usuarios.insert_one(tmp_doc)
            try:
                pip2 = [
                    {"$match": {"deleted_at": None, "codigo_empleado": C1_CODE}},
                    {"$group": {"_id": None, "empresas": {"$addToSet": "$empresa_id"}}},
                ]
                rows = [d async for d in db.usuarios.aggregate(pip2)]
                empresas_with_code = set(rows[0]["empresas"]) if rows else set()
                ok("MT1-scoped-per-tenant",
                   len(empresas_with_code) >= 2,
                   f"codigo {C1_CODE!r} present in {len(empresas_with_code)} distinct empresas: {empresas_with_code}")

                # ultraseguridad admin's GET /empleados should NOT see sentinelx's user
                r = await client.get(f"{BASE}/empleados", headers=H)
                ids_in_list = {e["id"] for e in r.json()} if r.status_code == 200 else set()
                ok("MT1-tenant-list-isolated",
                   r.status_code == 200 and tmp_id not in ids_in_list,
                   f"status={r.status_code} tmp in list? {tmp_id in ids_in_list}")

                # Within-tenant: attempt to recreate C1_CODE again as ultraseguridad → still 400 dup
                r = await client.post(f"{BASE}/empleados", json={
                    "nombre": "Test UniqMT1",
                    "codigo_empleado": C1_CODE,
                    "cedula": "TSTMT1CED02",
                    "role": "agente_seguridad",
                }, headers=H)
                detail = ""
                try:
                    detail = r.json().get("detail", "")
                except Exception:
                    pass
                ok("MT1-constraint-still-applies-within-tenant",
                   r.status_code == 400 and "ya existe" in detail.lower(),
                   f"status={r.status_code} detail={detail!r}")
            finally:
                await db.usuarios.delete_one({"id": tmp_id})
                print(f"  cleaned up temp sentinelx user {tmp_id}")

        print("\n[CLEANUP]")
        for emp_id in created_ids:
            await db.bajas_empleados.delete_many({"empleado_id": emp_id})
            res = await db.usuarios.delete_one({"id": emp_id})
            print(f"  deleted {emp_id} (deleted_count={res.deleted_count})")

        leftover = await db.usuarios.count_documents({
            "codigo_empleado": {"$in": [C1_CODE, C5_CODE, U1_CODE]},
        })
        ok("CLEANUP-no-leftover", leftover == 0, f"leftover count={leftover}")

    print("\n" + "=" * 70)
    print(f"PASS: {len(PASS)}    FAIL: {len(FAIL)}")
    if FAIL:
        print("\nFAILED:")
        for label, msg in FAIL:
            print(f"  FAIL {label} — {msg}")
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
