"""Sentinel X — Backend validation test for three new tasks:
  1) DD/MM/YYYY date format in exports (xlsx + pdf)
  2) Executive endpoints with unified filters (desde/hasta/cliente_id/objetivo_id)
  3) QR duplicate scan returns 409
"""
import io
import os
import re
import sys
import asyncio
from datetime import datetime, timezone, timedelta

import requests
from openpyxl import load_workbook
from pypdf import PdfReader
from motor.motor_asyncio import AsyncIOMotorClient

BASE = "https://sentinel-mobile-1.preview.emergentagent.com/api/v1"
TENANT = "ultraseguridad"
ADMIN_EMAIL = "admin@ultraseguridad.com"
ADMIN_PW = "Admin123"

# Guard for task 3
GUARD_CODIGO = "269"
GUARD_PIN = "12345"
GUARD_USER_ID = "8927a8ff-027e-4f15-89d8-cb483a99c4f0"
EMPRESA_ID = "9c04ec68-080d-4714-9e88-a6e99fd2d804"
PUESTO_BODEGA = "b0b37e45-0700-4be2-91a3-5c29cf50f149"
CLIENTE_BODEGA = "e5ce1192-7986-4ed5-8bbc-a99f9a1372ee"
OBJETIVO_BODEGA = "e7b47c86-4fe9-40d2-86f5-90f22c51818f"
PC_ID_1 = "95ac73a1-ce5c-4301-bab2-23eeb11b3a75"
PC_ID_2 = "f06fd798-7c09-4124-9d65-67630230b624"

MONGO_URL = os.environ.get("MONGO_URL", "mongodb://localhost:27017")
DB_NAME = os.environ.get("DB_NAME", "sentinelx")

failures: list[str] = []
passes: list[str] = []


def report(label: str, ok: bool, detail: str = ""):
    line = f"{'PASS' if ok else 'FAIL'} {label}"
    if detail:
        line += f" — {detail}"
    print(line, flush=True)
    if ok:
        passes.append(label)
    else:
        failures.append(label + (f": {detail}" if detail else ""))


def admin_login() -> str:
    r = requests.post(
        f"{BASE}/auth/admin-login",
        json={"tenant_code": TENANT, "email": ADMIN_EMAIL, "password": ADMIN_PW},
        timeout=30,
    )
    if r.status_code != 200:
        raise SystemExit(f"admin-login failed: {r.status_code} {r.text}")
    return r.json()["access_token"]


def field_login(codigo: str, pin: str) -> str:
    r = requests.post(
        f"{BASE}/auth/field-login",
        json={"tenant_code": TENANT, "codigo_empleado": codigo, "pin": pin},
        timeout=30,
    )
    if r.status_code != 200:
        raise SystemExit(f"field-login failed: {r.status_code} {r.text}")
    return r.json()["access_token"]


def regenerate_pin_and_login(admin_token: str, user_id: str, codigo: str) -> str:
    """Use admin 'regenerar-pin' to obtain a fresh plaintext PIN for the guard,
    then perform field-login. Required because seeded PIN does not match."""
    r = requests.post(
        f"{BASE}/empleados/{user_id}/regenerar-pin",
        headers={"Authorization": f"Bearer {admin_token}"},
        timeout=30,
    )
    if r.status_code != 200:
        raise SystemExit(f"regenerar-pin failed: {r.status_code} {r.text}")
    new_pin = r.json()["pin_plaintext"]
    print(f"   regenerated PIN for {codigo} -> {new_pin}")
    return field_login(codigo, new_pin)


def super_login() -> str:
    r = requests.post(
        f"{BASE}/auth/admin-login",
        json={"tenant_code": "sentinelx", "email": "hnavarro@sentinelx.com", "password": "Admin123"},
        timeout=30,
    )
    if r.status_code != 200:
        print(f"super-login failed: {r.status_code} {r.text}")
        return ""
    return r.json()["access_token"]


DATE_RE = re.compile(r"^\d{2}/\d{2}/\d{4}$")
TIME_RE = re.compile(r"^\d{2}:\d{2}:\d{2}$")


def task1_exports(admin_token: str):
    print("\n============ TASK 1: Exports DD/MM/YYYY ============")
    h = {"Authorization": f"Bearer {admin_token}"}

    # bitacora.xlsx
    r = requests.get(f"{BASE}/export/bitacora.xlsx?days=30", headers=h, timeout=60)
    if r.status_code != 200:
        report("bitacora.xlsx 200", False, f"{r.status_code} {r.text[:200]}")
    else:
        wb = load_workbook(io.BytesIO(r.content))
        ws = wb.active
        headers = [c.value for c in ws[1]]
        report("bitacora.xlsx has 'Fecha'", "Fecha" in headers, f"headers={headers}")
        if "Fecha" in headers:
            fc = headers.index("Fecha") + 1
            sample, bad = [], []
            for row in ws.iter_rows(min_row=2, max_row=ws.max_row, values_only=True):
                v = row[fc - 1]
                if v in (None, ""):
                    continue
                sample.append(v)
                if not DATE_RE.match(str(v)):
                    bad.append(v)
            if not sample:
                report("bitacora.xlsx data rows present", False,
                       "no rows — cannot verify format")
            else:
                report("bitacora.xlsx Fecha DD/MM/YYYY", not bad,
                       f"rows={len(sample)} bad={bad[:5]} sample={sample[:3]}")

    # asignaciones.xlsx — try multiple fechas
    asign_done = False
    for fecha in ("2026-06-01", "2026-05-23", "2026-05-22", None):
        url = f"{BASE}/export/asignaciones.xlsx"
        if fecha:
            url += f"?fecha={fecha}"
        r = requests.get(url, headers=h, timeout=60)
        if r.status_code != 200:
            continue
        wb = load_workbook(io.BytesIO(r.content))
        ws = wb.active
        headers = [c.value for c in ws[1]]
        if "Fecha" not in headers:
            report("asignaciones.xlsx has 'Fecha'", False, f"headers={headers}")
            asign_done = True
            break
        fc = headers.index("Fecha") + 1
        sample, bad = [], []
        for row in ws.iter_rows(min_row=2, max_row=ws.max_row, values_only=True):
            v = row[fc - 1]
            if v in (None, ""):
                continue
            sample.append(v)
            if not DATE_RE.match(str(v)):
                bad.append(v)
        if sample:
            report(f"asignaciones.xlsx Fecha DD/MM/YYYY (fecha={fecha})",
                   not bad, f"rows={len(sample)} bad={bad[:5]} sample={sample[:3]}")
            asign_done = True
            break
    if not asign_done:
        report("asignaciones.xlsx has any data rows", False,
               "all tried fechas empty — cannot verify (likely no data)")

    # audit.xlsx
    r = requests.get(f"{BASE}/export/audit.xlsx?days=30", headers=h, timeout=60)
    if r.status_code != 200:
        report("audit.xlsx 200", False, f"{r.status_code} {r.text[:200]}")
    else:
        wb = load_workbook(io.BytesIO(r.content))
        ws = wb.active
        headers = [c.value for c in ws[1]]
        report("audit.xlsx has 'Fecha' AND 'Hora'",
               "Fecha" in headers and "Hora" in headers, f"headers={headers}")
        report("audit.xlsx no legacy 'Timestamp'",
               "Timestamp" not in headers, f"headers={headers}")
        if "Fecha" in headers and "Hora" in headers:
            fc = headers.index("Fecha") + 1
            hc = headers.index("Hora") + 1
            fs, hs, fb, hb = [], [], [], []
            for row in ws.iter_rows(min_row=2, max_row=ws.max_row, values_only=True):
                fv, hv = row[fc - 1], row[hc - 1]
                if fv:
                    fs.append(fv)
                    if not DATE_RE.match(str(fv)):
                        fb.append(fv)
                if hv:
                    hs.append(hv)
                    if not TIME_RE.match(str(hv)):
                        hb.append(hv)
            report("audit.xlsx Fecha rows DD/MM/YYYY",
                   bool(fs) and not fb, f"rows={len(fs)} bad={fb[:5]} sample={fs[:3]}")
            report("audit.xlsx Hora rows HH:MM:SS",
                   bool(hs) and not hb, f"rows={len(hs)} bad={hb[:5]} sample={hs[:3]}")

    # PDFs
    pdf_period_re = re.compile(r"\d{2}/\d{2}/\d{4}\s*[→\-]\s*\d{2}/\d{2}/\d{4}")
    pdf_gen_re = re.compile(r"\d{2}/\d{2}/\d{4}\s+\d{2}:\d{2}:\d{2}")
    for endpoint in ("rondines.pdf", "incidencias.pdf", "bitacora.pdf"):
        r = requests.get(f"{BASE}/export/{endpoint}?days=7", headers=h, timeout=90)
        if r.status_code != 200:
            report(f"{endpoint} 200", False, f"{r.status_code} {r.text[:200]}")
            continue
        magic_ok = r.content.startswith(b"%PDF")
        report(f"{endpoint} %PDF magic", magic_ok)
        if not magic_ok:
            continue
        try:
            reader = PdfReader(io.BytesIO(r.content))
            full_text = "\n".join((p.extract_text() or "") for p in reader.pages)
        except Exception as e:
            report(f"{endpoint} parse", False, str(e))
            continue
        period_found = bool(pdf_period_re.search(full_text))
        gen_found = bool(pdf_gen_re.search(full_text))
        report(f"{endpoint} contains DD/MM/YYYY period or generated line",
               period_found or gen_found,
               f"period={period_found} gen={gen_found}")


def task2_executive(admin_token: str, super_token: str):
    print("\n============ TASK 2: Executive filters ============")
    h = {"Authorization": f"Bearer {admin_token}"}

    # (a)
    r = requests.get(f"{BASE}/exec/kpi-trend?days=30", headers=h, timeout=30)
    if r.status_code != 200:
        report("kpi-trend?days=30 → 200", False, f"{r.status_code} {r.text[:200]}")
        return
    j = r.json()
    kpis = j.get("kpis") or {}
    needed = ("bitacora", "rondines", "incidencias", "asignaciones", "alertas")
    miss = [k for k in needed if k not in kpis]
    report("kpi-trend has bitacora/rondines/incidencias/asignaciones/alertas",
           not miss, f"missing={miss} keys={list(kpis.keys())}")
    shape_bad = []
    for k in needed:
        v = kpis.get(k) or {}
        for f in ("current", "previous", "delta_pct"):
            if f not in v:
                shape_bad.append(f"{k}.{f}")
    report("each kpi has current/previous/delta_pct",
           not shape_bad, f"missing={shape_bad}")

    unfiltered = {k: kpis[k]["current"] for k in needed if k in kpis}
    print(f"   baseline counts: {unfiltered}")

    # (b)
    r = requests.get(f"{BASE}/exec/kpi-trend?desde=2026-05-04&hasta=2026-06-02",
                     headers=h, timeout=30)
    report("kpi-trend?desde=...&hasta=... → 200", r.status_code == 200,
           f"{r.status_code}")
    if r.status_code == 200:
        jr = r.json()
        report("kpi-trend echoes desde/hasta",
               jr.get("desde") == "2026-05-04" and jr.get("hasta") == "2026-06-02",
               f"desde={jr.get('desde')} hasta={jr.get('hasta')}")

    # (c) cliente_id
    rcli = requests.get(f"{BASE}/clientes", headers=h, timeout=30)
    if rcli.status_code == 200 and rcli.json():
        cid = rcli.json()[0]["id"]
        r = requests.get(f"{BASE}/exec/kpi-trend?days=30&cliente_id={cid}",
                         headers=h, timeout=30)
        if r.status_code == 200:
            kf = r.json()["kpis"]
            bad = [f"{k}:{kf[k]['current']}>{unfiltered.get(k, 0)}"
                   for k in needed
                   if k in kf and kf[k]["current"] > unfiltered.get(k, 0)]
            report("cliente_id filter counts <= unfiltered",
                   not bad, f"violations={bad}")
        else:
            report("kpi-trend cliente_id 200", False, f"{r.status_code}")

    # (d) objetivo_id
    robj = requests.get(f"{BASE}/objetivos", headers=h, timeout=30)
    if robj.status_code == 200 and robj.json():
        oid = robj.json()[0]["id"]
        r = requests.get(f"{BASE}/exec/kpi-trend?days=30&objetivo_id={oid}",
                         headers=h, timeout=30)
        if r.status_code == 200:
            kf = r.json()["kpis"]
            bad = [f"{k}:{kf[k]['current']}>{unfiltered.get(k, 0)}"
                   for k in needed
                   if k in kf and kf[k]["current"] > unfiltered.get(k, 0)]
            report("objetivo_id filter counts <= unfiltered",
                   not bad, f"violations={bad}")
        else:
            report("kpi-trend objetivo_id 200", False, f"{r.status_code}")

    # (e) days=1
    r = requests.get(f"{BASE}/exec/kpi-trend?days=1", headers=h, timeout=30)
    report("kpi-trend?days=1 accepted (no 500/422)", r.status_code == 200,
           f"{r.status_code} {r.text[:200] if r.status_code != 200 else ''}")

    # (f) rondines from rondines_sesiones
    async def _verify():
        client = AsyncIOMotorClient(MONGO_URL)
        db = client[DB_NAME]
        from zoneinfo import ZoneInfo
        tz = ZoneInfo("America/Managua")
        today_local = datetime.now(tz).date()
        ps = (today_local - timedelta(days=29)).isoformat()
        pe = today_local.isoformat()
        q = {"empresa_id": EMPRESA_ID, "deleted_at": None,
             "fecha_operativa": {"$gte": ps, "$lte": pe}}
        cs = await db.rondines_sesiones.count_documents(q)
        cl = await db.rondines.count_documents(q)
        client.close()
        return cs, cl, ps, pe

    cs, cl, ps, pe = asyncio.run(_verify())
    print(f"   sesiones[{ps}..{pe}]={cs}  legacy_rondines={cl}")
    rc = kpis.get("rondines", {}).get("current")
    report("rondines kpi reads rondines_sesiones (not legacy)", rc == cs,
           f"kpi.current={rc} sesiones={cs} legacy={cl}")

    # (g) incidencias timeseries
    r = requests.get(f"{BASE}/exec/timeseries?metric=incidencias&days=30",
                     headers=h, timeout=30)
    if r.status_code == 200:
        body = r.json()
        report("timeseries?metric=incidencias has values array",
               isinstance(body.get("values"), list),
               f"len={len(body.get('values') or [])} total={body.get('total')}")
    else:
        report("timeseries?metric=incidencias 200", False, f"{r.status_code}")

    # (h) super_admin tenant scoping
    if super_token:
        sh = {"Authorization": f"Bearer {super_token}"}
        rcli2 = requests.get(f"{BASE}/clientes", headers=sh, timeout=30)
        if rcli2.status_code == 200 and rcli2.json():
            target = next((c for c in rcli2.json()
                           if c.get("empresa_id") == EMPRESA_ID), None)
            if target:
                cid = target["id"]
                r = requests.get(f"{BASE}/exec/kpi-trend?days=30&cliente_id={cid}",
                                 headers=sh, timeout=30)
                report("super_admin kpi-trend w/ tenant cliente_id 200",
                       r.status_code == 200, f"{r.status_code}")
                if r.status_code == 200:
                    kf = r.json().get("kpis", {})
                    report("super_admin kpi-trend cliente_id has all kpis",
                           all(k in kf for k in needed),
                           f"keys={list(kf.keys())}")
            else:
                print("   (no ultraseguridad client visible to super — skipping h)")


async def _ensure_asign():
    client = AsyncIOMotorClient(MONGO_URL)
    db = client[DB_NAME]
    from zoneinfo import ZoneInfo
    tz = ZoneInfo("America/Managua")
    nl = datetime.now(tz)
    if (nl.hour, nl.minute) < (6, 0):
        fecha_op = (nl.date() - timedelta(days=1)).isoformat()
    else:
        fecha_op = nl.date().isoformat()

    await db.rondines_sesiones.update_many(
        {"empresa_id": EMPRESA_ID, "empleado_id": GUARD_USER_ID,
         "estado": "en_curso", "deleted_at": None},
        {"$set": {"estado": "abandonada", "deleted_at": datetime.now(timezone.utc)}},
    )

    asign = await db.asignaciones.find_one({
        "empresa_id": EMPRESA_ID, "oficial_id": GUARD_USER_ID,
        "fecha": fecha_op, "puesto_id": PUESTO_BODEGA,
    })
    seeded = None
    if not asign:
        import uuid
        doc = {
            "id": str(uuid.uuid4()),
            "empresa_id": EMPRESA_ID,
            "oficial_id": GUARD_USER_ID,
            "puesto_id": PUESTO_BODEGA,
            "cliente_id": CLIENTE_BODEGA,
            "objetivo_id": OBJETIVO_BODEGA,
            "turno_id": None,
            "fecha": fecha_op,
            "habilitado": True,
            "created_at": datetime.now(timezone.utc),
            "updated_at": datetime.now(timezone.utc),
            "deleted_at": None,
            "_test_seed": True,
        }
        await db.asignaciones.insert_one(doc)
        seeded = doc["id"]
    else:
        if not asign.get("habilitado"):
            await db.asignaciones.update_one({"id": asign["id"]},
                                             {"$set": {"habilitado": True}})
    client.close()
    return fecha_op, seeded


async def _cleanup(seeded):
    if not seeded:
        return
    client = AsyncIOMotorClient(MONGO_URL)
    db = client[DB_NAME]
    await db.asignaciones.delete_one({"id": seeded, "_test_seed": True})
    await db.rondines_sesiones.update_many(
        {"empresa_id": EMPRESA_ID, "empleado_id": GUARD_USER_ID,
         "estado": "en_curso", "deleted_at": None},
        {"$set": {"estado": "abandonada", "deleted_at": datetime.now(timezone.utc)}},
    )
    client.close()


def task3_qr_duplicate(admin_token: str):
    print("\n============ TASK 3: QR duplicate 409 ============")
    fecha_op, seeded = asyncio.run(_ensure_asign())
    print(f"   seeded={seeded} fecha_op={fecha_op}")
    try:
        try:
            gt = field_login(GUARD_CODIGO, GUARD_PIN)
        except SystemExit:
            print("   default PIN failed → regenerating via admin endpoint")
            gt = regenerate_pin_and_login(admin_token, GUARD_USER_ID, GUARD_CODIGO)
        gh = {"Authorization": f"Bearer {gt}"}
        r = requests.post(f"{BASE}/rondines/sesion/iniciar", json={},
                          headers=gh, timeout=30)
        report("iniciar sesion 200", r.status_code == 200,
               f"{r.status_code} {r.text[:200]}")
        if r.status_code != 200:
            return
        sid = r.json()["id"]
        print(f"   sesion_id={sid}")

        qr1 = f"SX:PC:{EMPRESA_ID}:{PC_ID_1}"
        qr2 = f"SX:PC:{EMPRESA_ID}:{PC_ID_2}"

        r = requests.post(f"{BASE}/rondines/sesion/{sid}/punto",
                          json={"qr_codigo": qr1}, headers=gh, timeout=30)
        report("first scan QR1 → 200", r.status_code == 200,
               f"{r.status_code} {r.text[:200]}")

        r = requests.post(f"{BASE}/rondines/sesion/{sid}/punto",
                          json={"qr_codigo": qr1}, headers=gh, timeout=30)
        try:
            detail = r.json().get("detail", "")
        except Exception:
            detail = r.text
        report("duplicate scan QR1 → 409", r.status_code == 409,
               f"status={r.status_code} detail={detail!r}")
        report("409 detail contains 'ya fue escaneado'",
               "ya fue escaneado" in (detail or "").lower(),
               f"detail={detail!r}")

        r = requests.post(f"{BASE}/rondines/sesion/{sid}/punto",
                          json={"qr_codigo": qr2}, headers=gh, timeout=30)
        report("different valid QR2 → 200 (no corruption)",
               r.status_code == 200, f"{r.status_code} {r.text[:200]}")

        r = requests.post(f"{BASE}/rondines/sesion/{sid}/punto",
                          json={"qr_codigo": "free-text-abc"}, headers=gh, timeout=30)
        report("free text QR first → 200",
               r.status_code == 200, f"{r.status_code}")
        r = requests.post(f"{BASE}/rondines/sesion/{sid}/punto",
                          json={"qr_codigo": "free-text-abc"}, headers=gh, timeout=30)
        report("free text QR repeated → 200 (no 409)",
               r.status_code == 200, f"{r.status_code}")

        requests.post(f"{BASE}/rondines/sesion/{sid}/finalizar",
                      json={}, headers=gh, timeout=30)
    finally:
        asyncio.run(_cleanup(seeded))


def main():
    print(f"BASE = {BASE}")
    admin_token = admin_login()
    super_token = super_login()
    print("logged in admin_empresa + super_admin")

    task1_exports(admin_token)
    task2_executive(admin_token, super_token)
    task3_qr_duplicate(admin_token)

    print("\n=================== SUMMARY ===================")
    print(f"PASS: {len(passes)}  FAIL: {len(failures)}")
    if failures:
        print("\nFAILURES:")
        for f in failures:
            print(f"  - {f}")
        sys.exit(1)
    sys.exit(0)


if __name__ == "__main__":
    main()
