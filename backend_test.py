"""Sentinel X — Auto-attendance bitácora verification.

Verifies that attendance.mark_shift_start / mark_shift_end only write a
bitácora line when the guard has an active asignación for today.

Run: python /app/backend_test.py
"""
import os
import sys
import time
import asyncio
from datetime import datetime, timezone, timedelta
import requests
from motor.motor_asyncio import AsyncIOMotorClient

BASE = "https://sentinel-mobile-1.preview.emergentagent.com/api/v1"
MONGO_URL = "mongodb://localhost:27017"
DB_NAME = "sentinelx"

TENANT = "ultraseguridad"
ADMIN_EMAIL = "admin@ultraseguridad.com"
ADMIN_PASSWORD = "Admin123"

GUARD_NOMBRE = "BUG_TEST_GUARD"
GUARD_CODIGO = "BUGTEST001"
GUARD_CEDULA = "BT-000-000"

results = []  # list of (label, passed_bool, detail)


def record(label, ok, detail=""):
    mark = "✅" if ok else "❌"
    print(f"  {mark} {label}{(' — ' + detail) if detail else ''}")
    results.append((label, ok, detail))


def admin_login():
    r = requests.post(f"{BASE}/auth/admin-login", json={
        "tenant_code": TENANT,
        "email": ADMIN_EMAIL,
        "password": ADMIN_PASSWORD,
    }, timeout=30)
    r.raise_for_status()
    data = r.json()
    return data["access_token"], data["empresa"]["id"]


async def compute_fecha_op(db, empresa_id):
    emp = await db.empresas.find_one({"id": empresa_id, "deleted_at": None}, {"_id": 0})
    tz_name = (emp or {}).get("timezone") or "America/Panama"
    hora = (emp or {}).get("hora_inicio_turno", "06:00")
    try:
        from zoneinfo import ZoneInfo
        tz = ZoneInfo(tz_name)
    except Exception:
        tz = timezone.utc
    now_local = datetime.now(timezone.utc).astimezone(tz)
    h, m = [int(x) for x in hora.split(":")]
    cutoff = now_local.replace(hour=h, minute=m, second=0, microsecond=0)
    fecha_dt = now_local if now_local >= cutoff else (now_local - timedelta(days=1))
    return fecha_dt.strftime("%Y-%m-%d")


async def main():
    print("\n========== Sentinel X — Auto-attendance bitácora verification ==========\n")

    mongo = AsyncIOMotorClient(MONGO_URL)
    db = mongo[DB_NAME]

    print("[setup] admin-login")
    token, empresa_id = admin_login()
    admin_headers = {"Authorization": f"Bearer {token}"}
    fecha_op_today = await compute_fecha_op(db, empresa_id)
    print(f"  fecha_operativa hoy = {fecha_op_today}  empresa_id={empresa_id}")

    print("\n[setup] cleanup any prior test guard / asignación / bitácora")
    prior_guard = await db.usuarios.find_one({
        "empresa_id": empresa_id,
        "codigo_empleado": GUARD_CODIGO,
    })
    if prior_guard:
        prior_id = prior_guard["id"]
        await db.bitacora.delete_many({"oficial_id": prior_id})
        await db.asignaciones.delete_many({"oficial_id": prior_id})
        await db.usuarios.delete_one({"id": prior_id})
        print(f"  cleaned prior test guard {prior_id}")

    print("\n[STEP 1] Create guard without asignación")
    r = requests.post(f"{BASE}/empleados", headers=admin_headers, json={
        "nombre": GUARD_NOMBRE,
        "codigo_empleado": GUARD_CODIGO,
        "cedula": GUARD_CEDULA,
        "role": "agente_seguridad",
    }, timeout=30)
    if r.status_code != 200:
        print(f"  FATAL: create empleado failed: {r.status_code} {r.text}")
        return False
    created = r.json()
    guard_id = created["id"]
    pin = created.get("pin_plaintext")
    record("guard creation returns pin_plaintext", bool(pin), f"id={guard_id} pin={pin}")
    assigned_count = await db.asignaciones.count_documents({
        "oficial_id": guard_id,
        "fecha": fecha_op_today,
        "habilitado": True,
        "deleted_at": None,
    })
    record("no active asignación for guard today", assigned_count == 0,
           f"count={assigned_count}")

    print("\n[STEP 2] field-login without asignación")
    r = requests.post(f"{BASE}/auth/field-login", json={
        "tenant_code": TENANT,
        "codigo_empleado": GUARD_CODIGO,
        "pin": pin,
    }, timeout=30)
    record("field-login → 200", r.status_code == 200,
           f"status={r.status_code} body={r.text[:150]}")
    guard_token = r.json().get("access_token") if r.status_code == 200 else None
    await asyncio.sleep(0.5)

    print("\n[STEP 3] verify NO bitácora record (no asignación gate)")
    count = await db.bitacora.count_documents({
        "oficial_id": guard_id,
        "fecha_operativa": fecha_op_today,
        "deleted_at": None,
    })
    if count > 0:
        rows = await db.bitacora.find({
            "oficial_id": guard_id,
            "fecha_operativa": fecha_op_today,
            "deleted_at": None,
        }, {"_id": 0}).to_list(length=20)
        print(f"  !!! BUG: found {count} bitácora row(s): {rows}")
    record("bitácora count == 0 after field-login without asignación", count == 0,
           f"count={count}")

    print("\n[STEP 4] field-logout without asignación")
    if guard_token:
        r = requests.post(f"{BASE}/auth/field-logout",
                          headers={"Authorization": f"Bearer {guard_token}"}, timeout=30)
        record("field-logout → 200", r.status_code == 200, f"status={r.status_code}")
    else:
        record("field-logout → 200", False, "no guard_token (login failed)")
    await asyncio.sleep(0.5)
    count = await db.bitacora.count_documents({
        "oficial_id": guard_id,
        "fecha_operativa": fecha_op_today,
        "deleted_at": None,
    })
    record("bitácora count == 0 after field-logout without asignación", count == 0,
           f"count={count}")

    print("\n[STEP 5] positive control — create asignación then field-login/logout")
    cliente = await db.clientes.find_one({"empresa_id": empresa_id, "deleted_at": None}, {"_id": 0})
    objetivo = await db.objetivos.find_one({"empresa_id": empresa_id, "deleted_at": None}, {"_id": 0})
    puesto = await db.puestos.find_one({"empresa_id": empresa_id, "deleted_at": None}, {"_id": 0})
    turno = await db.turnos.find_one({"empresa_id": empresa_id, "deleted_at": None}, {"_id": 0})
    if not (cliente and objetivo):
        record("seed has cliente+objetivo", False, "missing reference data, aborting")
        return False

    asign_payload = {
        "fecha": fecha_op_today,
        "oficial_id": guard_id,
        "cliente_id": cliente["id"],
        "objetivo_id": objetivo["id"],
        "puesto_id": puesto["id"] if puesto else None,
        "turno_id": turno["id"] if turno else None,
        "habilitado": True,
    }
    r = requests.post(f"{BASE}/asignaciones", headers=admin_headers, json=asign_payload, timeout=30)
    if r.status_code != 200:
        print(f"  FATAL: create asignación failed: {r.status_code} {r.text}")
        record("create asignación → 200", False, r.text[:200])
        return False
    asign = r.json()
    asign_id = asign["id"]
    record("create asignación → 200", True, f"asign_id={asign_id}")

    r = requests.post(f"{BASE}/empleados/{guard_id}/regenerar-pin",
                      headers=admin_headers, timeout=30)
    record("regenerar-pin → 200", r.status_code == 200, f"status={r.status_code}")
    pin = r.json().get("pin_plaintext")

    r = requests.post(f"{BASE}/auth/field-login", json={
        "tenant_code": TENANT,
        "codigo_empleado": GUARD_CODIGO,
        "pin": pin,
    }, timeout=30)
    record("field-login (with asignación) → 200", r.status_code == 200,
           f"status={r.status_code}")
    guard_token = r.json().get("access_token") if r.status_code == 200 else None
    await asyncio.sleep(0.5)

    count = await db.bitacora.count_documents({
        "oficial_id": guard_id,
        "fecha_operativa": fecha_op_today,
        "deleted_at": None,
    })
    record("bitácora count == 1 after field-login with asignación", count == 1,
           f"count={count}")
    if count >= 1:
        rows = await db.bitacora.find({
            "oficial_id": guard_id,
            "fecha_operativa": fecha_op_today,
            "deleted_at": None,
        }, {"_id": 0}).to_list(length=10)
        first_desc = rows[0].get("descripcion", "")
        record("descripción starts with 'Inicia turno'",
               first_desc.startswith("Inicia turno"),
               f"desc={first_desc!r}")

    r = requests.post(f"{BASE}/auth/field-logout",
                      headers={"Authorization": f"Bearer {guard_token}"}, timeout=30)
    record("field-logout (with asignación) → 200", r.status_code == 200,
           f"status={r.status_code}")
    await asyncio.sleep(0.5)

    count = await db.bitacora.count_documents({
        "oficial_id": guard_id,
        "fecha_operativa": fecha_op_today,
        "deleted_at": None,
    })
    record("bitácora count == 2 after field-logout with asignación", count == 2,
           f"count={count}")
    if count >= 2:
        rows = await db.bitacora.find({
            "oficial_id": guard_id,
            "fecha_operativa": fecha_op_today,
            "deleted_at": None,
        }, {"_id": 0}).sort("created_at", 1).to_list(length=10)
        descs = [r.get("descripcion", "") for r in rows]
        has_inicia = any(d.startswith("Inicia turno") for d in descs)
        has_finaliza = any(d.startswith("Finaliza turno") for d in descs)
        record("has both 'Inicia turno' and 'Finaliza turno' lines",
               has_inicia and has_finaliza, f"descs={descs}")

    print("\n[STEP 6] idempotency — re-login should NOT add a new 'Inicia turno'")
    r = requests.post(f"{BASE}/auth/field-login", json={
        "tenant_code": TENANT,
        "codigo_empleado": GUARD_CODIGO,
        "pin": pin,
    }, timeout=30)
    record("field-login (2nd time same day) → 200", r.status_code == 200,
           f"status={r.status_code} body={r.text[:150]}")
    await asyncio.sleep(0.5)
    count = await db.bitacora.count_documents({
        "oficial_id": guard_id,
        "fecha_operativa": fecha_op_today,
        "deleted_at": None,
    })
    record("bitácora count still == 2 after 2nd field-login (idempotent)",
           count == 2, f"count={count}")

    print("\n[STEP 7] disable asignación → new login should NOT add a record")
    await db.bitacora.delete_many({
        "oficial_id": guard_id,
        "fecha_operativa": fecha_op_today,
    })
    r = requests.patch(f"{BASE}/asignaciones/{asign_id}/toggle",
                       headers=admin_headers, timeout=30)
    record("PATCH /asignaciones/{id}/toggle → 200", r.status_code == 200,
           f"status={r.status_code}")
    a = await db.asignaciones.find_one({"id": asign_id}, {"_id": 0})
    record("asignación habilitado=False after toggle",
           a and a.get("habilitado") is False, f"habilitado={a.get('habilitado') if a else None}")

    r = requests.post(f"{BASE}/auth/field-login", json={
        "tenant_code": TENANT,
        "codigo_empleado": GUARD_CODIGO,
        "pin": pin,
    }, timeout=30)
    record("field-login (disabled asignación) → 200", r.status_code == 200,
           f"status={r.status_code}")
    guard_token = r.json().get("access_token") if r.status_code == 200 else None
    await asyncio.sleep(0.5)
    count = await db.bitacora.count_documents({
        "oficial_id": guard_id,
        "fecha_operativa": fecha_op_today,
        "deleted_at": None,
    })
    record("bitácora count == 0 with habilitado=False asignación", count == 0,
           f"count={count}")
    if count > 0:
        rows = await db.bitacora.find({
            "oficial_id": guard_id,
            "fecha_operativa": fecha_op_today,
            "deleted_at": None,
        }, {"_id": 0}).to_list(length=10)
        print(f"  !!! BUG rows: {rows}")

    if guard_token:
        requests.post(f"{BASE}/auth/field-logout",
                      headers={"Authorization": f"Bearer {guard_token}"}, timeout=30)
    await asyncio.sleep(0.3)
    count = await db.bitacora.count_documents({
        "oficial_id": guard_id,
        "fecha_operativa": fecha_op_today,
        "deleted_at": None,
    })
    record("bitácora count == 0 after logout with habilitado=False", count == 0,
           f"count={count}")

    print("\n[STEP 8] cleanup")
    await db.bitacora.delete_many({"oficial_id": guard_id})
    await db.asignaciones.delete_many({"oficial_id": guard_id})
    await db.usuarios.delete_one({"id": guard_id})
    leftover_u = await db.usuarios.count_documents({"id": guard_id})
    leftover_a = await db.asignaciones.count_documents({"oficial_id": guard_id})
    leftover_b = await db.bitacora.count_documents({"oficial_id": guard_id})
    record("cleanup OK",
           leftover_u == 0 and leftover_a == 0 and leftover_b == 0,
           f"u={leftover_u} a={leftover_a} b={leftover_b}")

    print("\n========== SUMMARY ==========")
    passed = sum(1 for _, ok, _ in results if ok)
    total = len(results)
    print(f"  {passed}/{total} PASS")
    for label, ok, detail in results:
        if not ok:
            print(f"  FAIL {label}: {detail}")
    return passed == total


if __name__ == "__main__":
    ok = asyncio.run(main())
    sys.exit(0 if ok else 1)
