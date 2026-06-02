#!/usr/bin/env python3
"""Sentinel X — Guard PIN immutability validation.

Validates that an `agente_seguridad`'s `pin_hash` ONLY changes via
POST /api/v1/empleados/{id}/regenerar-pin. Any other action
(update endpoint, login attempts, password reset endpoints, time passing,
etc.) MUST NOT mutate `pin_hash`.

Reads pin_hash directly from MongoDB before/after each action.

Run:
    python /app/backend_test.py
"""
from __future__ import annotations

import asyncio
import os
import sys
import time
import uuid
import json
from datetime import datetime, timezone
from typing import Any, Optional

import httpx
import motor.motor_asyncio

# Production preview URL (matches REACT_APP / EXPO_PUBLIC_BACKEND_URL)
BASE = "https://sentinel-mobile-1.preview.emergentagent.com"
API = f"{BASE}/api/v1"
MONGO_URL = os.environ.get("MONGO_URL", "mongodb://localhost:27017")
DB_NAME = os.environ.get("DB_NAME", "sentinelx")

TENANT = "ultraseguridad"
ADMIN_EMAIL = "admin@ultraseguridad.com"
ADMIN_PWD = "Admin123"

RESULTS: list[tuple[str, bool, str]] = []


def record(name: str, ok: bool, detail: str = "") -> None:
    status = "PASS" if ok else "FAIL"
    print(f"  [{status}] {name}{(' — ' + detail) if detail else ''}")
    RESULTS.append((name, ok, detail))


async def login_admin(client: httpx.AsyncClient, tenant: str, email: str, password: str) -> str:
    r = await client.post(
        f"{API}/auth/admin-login",
        json={"tenant_code": tenant, "email": email, "password": password},
    )
    r.raise_for_status()
    return r.json()["access_token"]


async def get_pin_hash(db, user_id: str) -> Optional[str]:
    doc = await db.usuarios.find_one({"id": user_id}, {"_id": 0, "pin_hash": 1})
    return (doc or {}).get("pin_hash")


async def pick_guard(db, empresa_id: str) -> dict:
    """Pick Miguel Espinoza (codigo 269) — the canonical seeded guard."""
    doc = await db.usuarios.find_one(
        {
            "empresa_id": empresa_id,
            "codigo_empleado": "269",
            "role": "agente_seguridad",
            "deleted_at": None,
        },
        {"_id": 0},
    )
    if not doc:
        # Fallback: any agent in tenant
        doc = await db.usuarios.find_one(
            {"empresa_id": empresa_id, "role": "agente_seguridad", "deleted_at": None},
            {"_id": 0},
        )
    return doc


async def assert_pin_unchanged(db, user_id: str, before: str, scenario: str) -> bool:
    """Re-read pin_hash and compare byte-identical."""
    after = await get_pin_hash(db, user_id)
    if after == before:
        record(scenario, True, "pin_hash byte-identical")
        return True
    record(scenario, False, f"pin_hash CHANGED!\n  before={before}\n  after ={after}")
    return False


# ----------------- Scenarios -----------------

async def main() -> int:
    print(f"BASE = {BASE}")
    print(f"DB   = {DB_NAME}@{MONGO_URL}")

    mongo = motor.motor_asyncio.AsyncIOMotorClient(MONGO_URL)
    db = mongo[DB_NAME]

    async with httpx.AsyncClient(timeout=30.0) as client:
        # ---- Auth ----
        try:
            admin_token = await login_admin(client, TENANT, ADMIN_EMAIL, ADMIN_PWD)
        except Exception as e:
            print(f"FATAL: admin-login failed: {e}")
            return 2
        H = {"Authorization": f"Bearer {admin_token}"}

        # ---- Guard selection ----
        emp_ultra = await db.empresas.find_one({"dominio_empresa": TENANT, "deleted_at": None}, {"_id": 0})
        if not emp_ultra:
            print("FATAL: tenant ultraseguridad missing")
            return 2
        guard = await pick_guard(db, emp_ultra["id"])
        if not guard:
            print("FATAL: no guard available in ultraseguridad")
            return 2
        gid = guard["id"]
        gcode = guard.get("codigo_empleado")
        gcedula = guard.get("cedula")
        gnombre = guard.get("nombre")
        gemail = guard.get("email")
        print(f"\nGuard under test: {gnombre} (codigo={gcode}, id={gid}, cedula={gcedula})\n")

        # Snapshot full guard doc to restore mutable fields at end
        orig = await db.usuarios.find_one({"id": gid}, {"_id": 0})

        # ===== S1: PUT nombre =====
        before = await get_pin_hash(db, gid)
        new_name = f"{gnombre} (S1 {uuid.uuid4().hex[:4]})"
        r = await client.put(f"{API}/empleados/{gid}", headers=H, json={"nombre": new_name})
        ok_call = r.status_code == 200
        if not ok_call:
            record("S1 PUT nombre call 200", False, f"status={r.status_code} body={r.text[:200]}")
        else:
            await assert_pin_unchanged(db, gid, before, "S1 PUT empleado nombre")

        # ===== S2: PUT telefono =====
        before = await get_pin_hash(db, gid)
        r = await client.put(f"{API}/empleados/{gid}", headers=H, json={"telefono": "8888-1234"})
        if r.status_code != 200:
            record("S2 PUT telefono call 200", False, f"status={r.status_code} body={r.text[:200]}")
        else:
            await assert_pin_unchanged(db, gid, before, "S2 PUT empleado telefono")

        # ===== S3: PUT cedula (change digits!) =====
        before = await get_pin_hash(db, gid)
        # Generate a unique cedula (legacy used cedula for PIN — must NOT regenerate now)
        new_cedula = f"00-{int(time.time()) % 100000:05d}-{uuid.uuid4().hex[:4].upper()}"
        new_cedula = new_cedula[:18]
        r = await client.put(f"{API}/empleados/{gid}", headers=H, json={"cedula": new_cedula})
        if r.status_code != 200:
            record("S3 PUT cedula call 200", False, f"status={r.status_code} body={r.text[:200]}")
        else:
            await assert_pin_unchanged(db, gid, before, "S3 PUT empleado cedula (LEGACY-CRITICAL)")
            # also verify cedula was updated to confirm the action took effect
            doc = await db.usuarios.find_one({"id": gid}, {"_id": 0, "cedula": 1})
            record(
                "S3 cedula actually changed in DB",
                (doc or {}).get("cedula") == new_cedula,
                f"db.cedula={(doc or {}).get('cedula')!r}",
            )

        # ===== S4: PUT codigo_empleado =====
        before = await get_pin_hash(db, gid)
        new_code = f"PIN-T-{uuid.uuid4().hex[:6].upper()}"
        r = await client.put(f"{API}/empleados/{gid}", headers=H, json={"codigo_empleado": new_code})
        if r.status_code != 200:
            record("S4 PUT codigo_empleado call 200", False, f"status={r.status_code} body={r.text[:200]}")
        else:
            await assert_pin_unchanged(db, gid, before, "S4 PUT empleado codigo_empleado")

        # ===== S5: PUT email =====
        before = await get_pin_hash(db, gid)
        new_email = f"pintest+{uuid.uuid4().hex[:6]}@ultraseguridad.com"
        r = await client.put(f"{API}/empleados/{gid}", headers=H, json={"email": new_email})
        if r.status_code != 200:
            record("S5 PUT email call 200", False, f"status={r.status_code} body={r.text[:200]}")
        else:
            await assert_pin_unchanged(db, gid, before, "S5 PUT empleado email")

        # ===== S6: PUT role toggle agente_seguridad -> supervisor -> agente_seguridad =====
        before = await get_pin_hash(db, gid)
        r = await client.put(f"{API}/empleados/{gid}", headers=H, json={"role": "supervisor"})
        if r.status_code != 200:
            record("S6 PUT role->supervisor call 200", False, f"status={r.status_code} body={r.text[:200]}")
        else:
            await assert_pin_unchanged(db, gid, before, "S6a PUT role -> supervisor")
            # Toggle back
            before2 = await get_pin_hash(db, gid)
            r2 = await client.put(f"{API}/empleados/{gid}", headers=H, json={"role": "agente_seguridad"})
            if r2.status_code != 200:
                record("S6 PUT role->agente call 200", False, f"status={r2.status_code} body={r2.text[:200]}")
            else:
                await assert_pin_unchanged(db, gid, before2, "S6b PUT role -> agente_seguridad")

        # ===== S7: PUT is_active toggle =====
        # NB: empleados toggle/dar-de-baja are special; here we test PUT with is_active directly.
        before = await get_pin_hash(db, gid)
        r1 = await client.put(f"{API}/empleados/{gid}", headers=H, json={"is_active": False})
        r2 = await client.put(f"{API}/empleados/{gid}", headers=H, json={"is_active": True})
        if r1.status_code != 200 or r2.status_code != 200:
            record(
                "S7 PUT is_active call 200",
                False,
                f"r1={r1.status_code} r2={r2.status_code} bodies={r1.text[:120]} | {r2.text[:120]}",
            )
        else:
            await assert_pin_unchanged(db, gid, before, "S7 PUT is_active false->true")

        # ===== S8: PUT daem fields =====
        before = await get_pin_hash(db, gid)
        r = await client.put(
            f"{API}/empleados/{gid}",
            headers=H,
            json={"daem": True, "daem_fecha_emision": "2026-01-15"},
        )
        if r.status_code != 200:
            record("S8 PUT daem call 200", False, f"status={r.status_code} body={r.text[:200]}")
        else:
            await assert_pin_unchanged(db, gid, before, "S8 PUT daem true + fecha_emision")

        # ===== S9: PATCH toggle (re-activation only, since toggle refuses active deactivation) =====
        # toggle endpoint on an active empleado returns 400 (must use dar-de-baja).
        # Do a dar-de-baja + reactivar cycle which also internally never touches pin_hash.
        before = await get_pin_hash(db, gid)
        # dar-de-baja
        r_b = await client.post(
            f"{API}/empleados/{gid}/dar-de-baja",
            headers=H,
            json={"motivo": "renuncia", "descripcion": "PIN immutability test"},
        )
        if r_b.status_code != 200:
            record("S9 dar-de-baja call 200", False, f"status={r_b.status_code} body={r_b.text[:200]}")
        else:
            mid = await get_pin_hash(db, gid)
            mid_ok = mid == before
            record("S9a pin_hash unchanged after dar-de-baja", mid_ok,
                   f"before={before[:18] if before else None}.. after={mid[:18] if mid else None}..")
            # toggle on inactive (re-activate)
            r_t = await client.patch(f"{API}/empleados/{gid}/toggle", headers=H)
            if r_t.status_code != 200:
                record("S9 PATCH toggle reactivar 200", False, f"status={r_t.status_code} body={r_t.text[:200]}")
            else:
                await assert_pin_unchanged(db, gid, before, "S9b PATCH toggle (reactivate)")

        # ===== S10: failed field-login attempts =====
        before = await get_pin_hash(db, gid)
        guard_now = await db.usuarios.find_one({"id": gid}, {"_id": 0})
        codigo_now = guard_now.get("codigo_empleado")
        wrong_pin = "00000"
        for i in range(3):
            r = await client.post(
                f"{API}/auth/field-login",
                json={"tenant_code": TENANT, "codigo_empleado": codigo_now, "pin": wrong_pin},
            )
            # expect 400 (or 429 if rate limit kicks in)
            if r.status_code not in (400, 429):
                record(f"S10 wrong-pin attempt {i+1}", False,
                       f"unexpected status={r.status_code} body={r.text[:120]}")
        await assert_pin_unchanged(db, gid, before, "S10 pin_hash unchanged after 3 wrong-PIN attempts")

        # ===== S11: successful field-login (rotate to a known PIN first) =====
        # Use regenerar-pin to mint a known PIN, then login successfully.
        rr = await client.post(f"{API}/empleados/{gid}/regenerar-pin", headers=H)
        if rr.status_code != 200:
            record("S11 setup regenerar-pin 200", False, f"status={rr.status_code} body={rr.text[:200]}")
            fresh_pin = None
        else:
            fresh_pin = rr.json().get("pin_plaintext")
            ok_shape = bool(fresh_pin) and len(fresh_pin) == 5 and fresh_pin.isdigit()
            record("S11 setup regenerar-pin returns 5-digit pin_plaintext", ok_shape, f"pin={fresh_pin}")

        if fresh_pin:
            # Reset rate-limit by waiting briefly OR using a different (correct) code path; the
            # pin_rate_check is in-memory and only blocks after 5 fails — we did 3.
            before = await get_pin_hash(db, gid)
            r = await client.post(
                f"{API}/auth/field-login",
                json={"tenant_code": TENANT, "codigo_empleado": codigo_now, "pin": fresh_pin},
            )
            ok_login = r.status_code == 200
            if not ok_login:
                record("S11 successful field-login", False, f"status={r.status_code} body={r.text[:300]}")
            else:
                record("S11 successful field-login (200)", True, "")
                await assert_pin_unchanged(db, gid, before, "S11 pin_hash unchanged after successful field-login")

        # ===== S12: reset-password on a guard MUST NOT touch pin_hash =====
        before = await get_pin_hash(db, gid)
        r = await client.post(f"{API}/auth/reset-password/{gid}", headers=H)
        # Per code: guards return 400 "Los guardas usan PIN..."
        acceptable_statuses = (200, 400)
        if r.status_code not in acceptable_statuses:
            record("S12 reset-password on guard returns 200|400", False,
                   f"status={r.status_code} body={r.text[:200]}")
        else:
            record("S12 reset-password on guard returns 200|400", True,
                   f"status={r.status_code} detail={r.text[:120]}")
        await assert_pin_unchanged(db, gid, before, "S12 pin_hash unchanged after reset-password")

        # ===== S13: HAPPY PATH — regenerar-pin MUST change pin_hash =====
        before = await get_pin_hash(db, gid)
        r = await client.post(f"{API}/empleados/{gid}/regenerar-pin", headers=H)
        if r.status_code != 200:
            record("S13 regenerar-pin 200", False, f"status={r.status_code} body={r.text[:200]}")
        else:
            body = r.json()
            new_pin = body.get("pin_plaintext")
            shape_ok = bool(new_pin) and isinstance(new_pin, str) and len(new_pin) == 5 and new_pin.isdigit()
            record("S13 regenerar-pin returns fresh 5-digit pin_plaintext", shape_ok, f"pin={new_pin}")
            after = await get_pin_hash(db, gid)
            changed = after is not None and after != before
            if changed:
                record("S13 pin_hash CHANGED after regenerar-pin (expected)", True, "")
            else:
                record("S13 pin_hash CHANGED after regenerar-pin (expected)", False,
                       "pin_hash did NOT change — happy path broken")

        # ===== S14: idempotency — wait 5s + GET list twice =====
        # There's no single-item GET /empleados/{id}; the list endpoint
        # /empleados already strips pin_hash. Call it twice with a 5s gap.
        before = await get_pin_hash(db, gid)
        await asyncio.sleep(5.0)
        r1 = await client.get(f"{API}/empleados", headers=H)
        r2 = await client.get(f"{API}/empleados", headers=H)
        if r1.status_code != 200 or r2.status_code != 200:
            record("S14 GET empleados list x2 200", False,
                   f"r1={r1.status_code} r2={r2.status_code}")
        else:
            def _row_has_pin_hash(items: list, uid: str) -> bool:
                for it in items:
                    if it.get("id") == uid:
                        return "pin_hash" in it
                return False
            l1, l2 = r1.json(), r2.json()
            stripped_ok = (not _row_has_pin_hash(l1, gid)) and (not _row_has_pin_hash(l2, gid))
            record("S14 list response strips pin_hash for guard row", stripped_ok, "")
            await assert_pin_unchanged(db, gid, before, "S14 pin_hash unchanged after 5s + 2x GET list")

        # ===== S15: multi-tenant isolation =====
        # Insert a temporary 2nd tenant + admin_empresa, attempt regenerar-pin on
        # ultraseguridad's guard. Expect 404 (admin can only see own empresa).
        tmp_dom = f"piniso{uuid.uuid4().hex[:6]}"
        tmp_emp_id = str(uuid.uuid4())
        tmp_user_id = str(uuid.uuid4())
        tmp_admin_email = f"admin@{tmp_dom}.com"
        tmp_admin_pwd = "Admin123"
        # Reuse bcrypt directly (no env load needed)
        import bcrypt

        def _hash_pwd(pwd: str) -> str:
            return bcrypt.hashpw(pwd.encode("utf-8"), bcrypt.gensalt()).decode("utf-8")

        try:
            await db.empresas.insert_one(
                {
                    "id": tmp_emp_id,
                    "nombre": "PIN ISO TENANT",
                    "dominio_empresa": tmp_dom,
                    "timezone": "America/Managua",
                    "is_active": True,
                    "deleted_at": None,
                    "created_at": datetime.now(timezone.utc),
                }
            )
            await db.usuarios.insert_one(
                {
                    "id": tmp_user_id,
                    "empresa_id": tmp_emp_id,
                    "email": tmp_admin_email,
                    "password_hash": _hash_pwd(tmp_admin_pwd),
                    "role": "admin_empresa",
                    "nombre": "PIN Iso Admin",
                    "is_active": True,
                    "must_change_password": False,
                    "deleted_at": None,
                    "created_at": datetime.now(timezone.utc),
                }
            )
            # admin-login as tmp tenant
            r = await client.post(
                f"{API}/auth/admin-login",
                json={"tenant_code": tmp_dom, "email": tmp_admin_email, "password": tmp_admin_pwd},
            )
            if r.status_code != 200:
                record("S15 setup tmp admin login", False, f"status={r.status_code} body={r.text[:200]}")
            else:
                tmp_tok = r.json()["access_token"]
                before = await get_pin_hash(db, gid)
                rr = await client.post(
                    f"{API}/empleados/{gid}/regenerar-pin",
                    headers={"Authorization": f"Bearer {tmp_tok}"},
                )
                # Expect 404 (cross-tenant access blocked)
                ok_404 = rr.status_code == 404
                record(
                    "S15 cross-tenant regenerar-pin returns 404",
                    ok_404,
                    f"status={rr.status_code} body={rr.text[:200]}",
                )
                await assert_pin_unchanged(db, gid, before, "S15 pin_hash unchanged after cross-tenant attempt")
        finally:
            # Cleanup tmp tenant + user
            await db.usuarios.delete_one({"id": tmp_user_id})
            await db.empresas.delete_one({"id": tmp_emp_id})

        # ===== Restore mutated fields on the guard so the seeded demo stays clean =====
        try:
            restore = {
                "nombre": orig.get("nombre"),
                "telefono": orig.get("telefono"),
                "cedula": orig.get("cedula"),
                "codigo_empleado": orig.get("codigo_empleado"),
                "email": orig.get("email"),
                "role": orig.get("role"),
                "is_active": orig.get("is_active", True),
                "daem": orig.get("daem"),
                "daem_foto_base64": orig.get("daem_foto_base64"),
                "daem_fecha_emision": orig.get("daem_fecha_emision"),
                "daem_fecha_vencimiento": orig.get("daem_fecha_vencimiento"),
            }
            await db.usuarios.update_one({"id": gid}, {"$set": restore})
            # Also make sure no leftover baja record stays open
            await db.bajas_empleados.update_many(
                {"empleado_id": gid, "reactivado_at": None},
                {"$set": {"reactivado_at": datetime.now(timezone.utc), "reactivado_por_id": "test-cleanup"}},
            )
        except Exception as e:
            print(f"WARN: cleanup error: {e}")

    # ----- Summary -----
    total = len(RESULTS)
    passed = sum(1 for _, ok, _ in RESULTS if ok)
    failed = total - passed
    print("\n" + "=" * 60)
    print(f"RESULTS: {passed}/{total} passed   ({failed} failed)")
    print("=" * 60)
    if failed:
        print("\nFAILURES:")
        for name, ok, detail in RESULTS:
            if not ok:
                print(f"  ❌ {name}\n     {detail}")
    return 0 if failed == 0 else 1


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
