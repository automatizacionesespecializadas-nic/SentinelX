"""Backend tests for Bajas de Empleados endpoints (Sentinel X)."""
import os
import sys
import json
import requests

BASE = os.environ.get("API_BASE", "http://localhost:8001/api/v1")
ULTRANIC = {"tenant_code": "ultranic", "email": "admin@ultranic.com", "password": "Admin123"}
SENTINELX = {"tenant_code": "sentinelx", "email": "hnavarro@sentinelx.com", "password": "Admin123"}

PASS = "\033[92m✅"
FAIL = "\033[91m❌"
RESET = "\033[0m"

results = []


def ok(msg):
    print(f"{PASS} {msg}{RESET}")
    results.append((True, msg))


def ko(msg, detail=""):
    print(f"{FAIL} {msg}{RESET} :: {detail}")
    results.append((False, f"{msg} :: {detail}"))


def login(cred):
    r = requests.post(f"{BASE}/auth/admin-login", json=cred, timeout=20)
    r.raise_for_status()
    return r.json()["access_token"]


def hdr(tok):
    return {"Authorization": f"Bearer {tok}"}


def find_emp(token, codigo):
    r = requests.get(f"{BASE}/empleados", headers=hdr(token), timeout=20)
    r.raise_for_status()
    for e in r.json():
        if str(e.get("codigo_empleado")) == str(codigo):
            return e
    return None


def main():
    # Login admin ultranic
    try:
        admin_tok = login(ULTRANIC)
        ok("Login admin ultranic OK")
    except Exception as ex:
        ko("Login admin ultranic", str(ex))
        return
    try:
        sx_tok = login(SENTINELX)
        ok("Login super_admin sentinelx OK")
    except Exception as ex:
        ko("Login super_admin sentinelx", str(ex))
        sx_tok = None

    # === STEP 1: GET /empleados — ≥3 active employees
    r = requests.get(f"{BASE}/empleados", headers=hdr(admin_tok), timeout=20)
    if r.status_code != 200:
        ko("STEP1 GET /empleados", f"{r.status_code} {r.text[:200]}")
        return
    emps = r.json()
    active = [e for e in emps if e.get("is_active")]
    miguel = next((e for e in emps if str(e.get("codigo_empleado")) == "269"), None)
    cris = next((e for e in emps if str(e.get("codigo_empleado")) == "352"), None)
    wil = next((e for e in emps if str(e.get("codigo_empleado")) == "110"), None)
    if not (miguel and cris and wil):
        ko("STEP1 Find Miguel/Cristobal/Wilberth",
           f"miguel={bool(miguel)} cris={bool(cris)} wil={bool(wil)} (total empleados={len(emps)})")
        return
    if len(active) < 3:
        ko("STEP1 ≥3 active employees", f"only {len(active)} active")
    else:
        ok(f"STEP1 GET /empleados → {len(emps)} total, {len(active)} active (Miguel/Cris/Wilberth present)")

    # Pre-cleanup: if anyone is inactive, reactivate them so we start clean
    for emp_, name_ in [(miguel, "Miguel"), (cris, "Cristobal"), (wil, "Wilberth")]:
        if not emp_.get("is_active", True):
            rx = requests.post(
                f"{BASE}/empleados/{emp_['id']}/reactivar",
                headers=hdr(admin_tok),
                json={"motivo": "cleanup pretest"},
                timeout=20,
            )
            print(f"[pre-cleanup] reactivar {name_} -> {rx.status_code}")

    miguel_id = miguel["id"]
    cris_id = cris["id"]
    wil_id = wil["id"]

    # === STEP 2: NEGATIVE toggle on Miguel (active) → 400 with 'dar-de-baja'
    r = requests.patch(f"{BASE}/empleados/{miguel_id}/toggle", headers=hdr(admin_tok), timeout=20)
    if r.status_code == 400 and "dar-de-baja" in (r.text or "").lower():
        ok(f"STEP2 PATCH /empleados/{{id}}/toggle on active Miguel → 400 'dar-de-baja' ({r.text[:80]})")
    else:
        ko("STEP2 toggle on active Miguel", f"status={r.status_code} body={r.text[:200]}")

    # === STEP 3: POSITIVE dar-de-baja Miguel motivo=despido
    r = requests.post(
        f"{BASE}/empleados/{miguel_id}/dar-de-baja",
        headers=hdr(admin_tok),
        json={"motivo": "despido", "descripcion": "Test E2E"},
        timeout=20,
    )
    if r.status_code != 200:
        ko("STEP3 dar-de-baja Miguel", f"status={r.status_code} body={r.text[:200]}")
        return
    baja_miguel = r.json()
    if baja_miguel.get("motivo") == "despido" and baja_miguel.get("id"):
        ok(f"STEP3 dar-de-baja Miguel motivo=despido baja_id={baja_miguel['id']}")
    else:
        ko("STEP3 dar-de-baja Miguel motivo/id", json.dumps(baja_miguel)[:200])
    # Verify is_active=false
    m2 = find_emp(admin_tok, "269")
    if m2 and m2.get("is_active") is False:
        ok("STEP3 GET /empleados → Miguel is_active=false")
    else:
        ko("STEP3 Miguel is_active should be false", str(m2 and m2.get("is_active")))

    # === STEP 4: NEGATIVE dar-de-baja again → 400 already inactive
    r = requests.post(
        f"{BASE}/empleados/{miguel_id}/dar-de-baja",
        headers=hdr(admin_tok),
        json={"motivo": "despido"},
        timeout=20,
    )
    if r.status_code == 400:
        ok(f"STEP4 dar-de-baja Miguel again → 400 ({r.text[:100]})")
    else:
        ko("STEP4 dar-de-baja Miguel again", f"status={r.status_code} body={r.text[:200]}")

    # === STEP 5: NEGATIVE invalid motivo on Cristobal
    r = requests.post(
        f"{BASE}/empleados/{cris_id}/dar-de-baja",
        headers=hdr(admin_tok),
        json={"motivo": "invalido", "descripcion": "test"},
        timeout=20,
    )
    if r.status_code == 400 and "Motivo inválido" in r.text:
        ok(f"STEP5 dar-de-baja Cristobal motivo=invalido → 400 'Motivo inválido'")
    else:
        ko("STEP5 invalid motivo", f"status={r.status_code} body={r.text[:200]}")

    # === STEP 6: reactivar Miguel
    r = requests.post(
        f"{BASE}/empleados/{miguel_id}/reactivar",
        headers=hdr(admin_tok),
        json={"motivo": "regreso solicitado"},
        timeout=20,
    )
    if r.status_code != 200:
        ko("STEP6 reactivar Miguel", f"status={r.status_code} body={r.text[:200]}")
    else:
        ok("STEP6 reactivar Miguel → 200")
    m3 = find_emp(admin_tok, "269")
    if m3 and m3.get("is_active") is True:
        ok("STEP6 GET /empleados → Miguel is_active=true")
    else:
        ko("STEP6 Miguel is_active should be true", str(m3 and m3.get("is_active")))

    # Verify baja record has reactivado_at populated
    r = requests.get(f"{BASE}/bajas/{baja_miguel['id']}", headers=hdr(admin_tok), timeout=20)
    if r.status_code == 200 and r.json().get("reactivado_at"):
        ok(f"STEP6 baja record reactivado_at={r.json().get('reactivado_at')}")
    else:
        ko("STEP6 baja reactivado_at", f"status={r.status_code} body={r.text[:300]}")

    # === STEP 7: GET /bajas — Miguel record present with expected fields
    r = requests.get(f"{BASE}/bajas", headers=hdr(admin_tok), timeout=20)
    if r.status_code != 200:
        ko("STEP7 GET /bajas", f"{r.status_code} {r.text[:200]}")
    else:
        bajas = r.json()
        miguel_baja = next((b for b in bajas if b.get("id") == baja_miguel["id"]), None)
        if (
            miguel_baja
            and miguel_baja.get("reactivado_at")
            and miguel_baja.get("motivo") == "despido"
            and miguel_baja.get("empleado_nombre", "").lower().startswith("miguel")
            and str(miguel_baja.get("empleado_codigo")) == "269"
        ):
            ok(f"STEP7 /bajas has Miguel baja with reactivado_at + motivo=despido + nombre + codigo")
        else:
            ko("STEP7 Miguel baja fields", json.dumps(miguel_baja)[:400] if miguel_baja else "NOT FOUND")

    # === STEP 8: GET /bajas?motivo=despido
    r = requests.get(f"{BASE}/bajas", params={"motivo": "despido"}, headers=hdr(admin_tok), timeout=20)
    if r.status_code == 200 and any(b.get("id") == baja_miguel["id"] for b in r.json()):
        ok("STEP8 /bajas?motivo=despido contains Miguel baja")
    else:
        ko("STEP8 /bajas?motivo=despido", f"{r.status_code} {r.text[:200]}")

    # === STEP 9: GET /bajas?incluir_reactivadas=false → Miguel baja NOT present
    r = requests.get(
        f"{BASE}/bajas", params={"incluir_reactivadas": "false"},
        headers=hdr(admin_tok), timeout=20,
    )
    if r.status_code == 200 and not any(b.get("id") == baja_miguel["id"] for b in r.json()):
        ok("STEP9 /bajas?incluir_reactivadas=false excludes reactivated Miguel baja")
    else:
        ko("STEP9 /bajas?incluir_reactivadas=false", f"{r.status_code} found={any(b.get('id')==baja_miguel['id'] for b in r.json())}")

    # === STEP 10: dar-de-baja Cristobal (renuncia) + Wilberth (maternidad)
    r1 = requests.post(
        f"{BASE}/empleados/{cris_id}/dar-de-baja",
        headers=hdr(admin_tok),
        json={"motivo": "renuncia", "descripcion": "Test E2E renuncia"},
        timeout=20,
    )
    r2 = requests.post(
        f"{BASE}/empleados/{wil_id}/dar-de-baja",
        headers=hdr(admin_tok),
        json={"motivo": "maternidad", "descripcion": "Test E2E maternidad"},
        timeout=20,
    )
    if r1.status_code == 200 and r2.status_code == 200:
        ok(f"STEP10 dar-de-baja Cristobal (renuncia) + Wilberth (maternidad) both 200")
        cris_baja_id = r1.json().get("id")
        wil_baja_id = r2.json().get("id")
    else:
        ko("STEP10 dar-de-baja Cris/Wilberth",
           f"cris={r1.status_code}/{r1.text[:100]} wil={r2.status_code}/{r2.text[:100]}")
        cris_baja_id = wil_baja_id = None

    r = requests.get(f"{BASE}/bajas", headers=hdr(admin_tok), timeout=20)
    if r.status_code == 200:
        ids = {b.get("id") for b in r.json()}
        present = {x for x in (baja_miguel["id"], cris_baja_id, wil_baja_id) if x}
        if present.issubset(ids):
            ok(f"STEP10 GET /bajas lists all 3 baja records (Miguel reactivated + Cristobal + Wilberth)")
        else:
            ko("STEP10 /bajas listing", f"missing {present - ids}")

    # === STEP 11: tenant isolation — super_admin sees cross-tenant
    if sx_tok:
        r = requests.get(f"{BASE}/bajas", headers=hdr(sx_tok), timeout=20)
        if r.status_code == 200:
            ids = {b.get("id") for b in r.json()}
            if {cris_baja_id, wil_baja_id}.issubset(ids):
                ok("STEP11 super_admin sees ultranic bajas cross-tenant")
            else:
                ko("STEP11 super_admin cross-tenant", f"missing {{cris,wil}} bajas")
        else:
            ko("STEP11 super_admin /bajas", f"{r.status_code} {r.text[:200]}")
    # NEGATIVE: no token → 401/403
    r = requests.post(
        f"{BASE}/empleados/{miguel_id}/dar-de-baja",
        json={"motivo": "despido"},
        timeout=20,
    )
    if r.status_code in (401, 403):
        ok(f"STEP11 dar-de-baja without token → {r.status_code}")
    else:
        ko("STEP11 no-token dar-de-baja", f"status={r.status_code}")

    # === STEP 12: EXPORTS
    r = requests.get(f"{BASE}/export/bajas.xlsx", headers=hdr(admin_tok), timeout=30)
    ct = r.headers.get("content-type", "")
    if r.status_code == 200 and "spreadsheet" in ct and r.content[:4] == b"PK\x03\x04":
        ok(f"STEP12 /export/bajas.xlsx → 200 spreadsheet, {len(r.content)} bytes, PK magic OK")
    else:
        ko("STEP12 /export/bajas.xlsx",
           f"status={r.status_code} ct={ct} magic={r.content[:4]!r}")

    r = requests.get(f"{BASE}/export/bajas.pdf", headers=hdr(admin_tok), timeout=30)
    ct = r.headers.get("content-type", "")
    if r.status_code == 200 and "pdf" in ct and r.content[:4] == b"%PDF":
        ok(f"STEP12 /export/bajas.pdf → 200 pdf, {len(r.content)} bytes, %PDF magic OK")
    else:
        ko("STEP12 /export/bajas.pdf",
           f"status={r.status_code} ct={ct} magic={r.content[:4]!r}")

    r = requests.get(
        f"{BASE}/export/bajas.xlsx",
        params={"motivo": "renuncia"},
        headers=hdr(admin_tok),
        timeout=30,
    )
    if r.status_code == 200 and r.content[:4] == b"PK\x03\x04":
        ok(f"STEP12 /export/bajas.xlsx?motivo=renuncia → 200 valid xlsx, {len(r.content)} bytes")
    else:
        ko("STEP12 /export/bajas.xlsx?motivo=renuncia",
           f"status={r.status_code} magic={r.content[:4]!r}")

    # === CLEANUP: reactivate Cristobal and Wilberth
    r1 = requests.post(
        f"{BASE}/empleados/{cris_id}/reactivar",
        headers=hdr(admin_tok),
        json={"motivo": "cleanup test"},
        timeout=20,
    )
    r2 = requests.post(
        f"{BASE}/empleados/{wil_id}/reactivar",
        headers=hdr(admin_tok),
        json={"motivo": "cleanup test"},
        timeout=20,
    )
    if r1.status_code == 200 and r2.status_code == 200:
        ok("CLEANUP reactivar Cristobal + Wilberth → 200")
    else:
        ko("CLEANUP reactivar", f"cris={r1.status_code} wil={r2.status_code}")

    # Summary
    print()
    passed = sum(1 for ok_, _ in results if ok_)
    failed = len(results) - passed
    print(f"==== SUMMARY: {passed}/{len(results)} passed, {failed} failed ====")
    if failed:
        print("FAILED items:")
        for ok_, msg in results:
            if not ok_:
                print(f"  - {msg}")
    sys.exit(0 if failed == 0 else 1)


if __name__ == "__main__":
    main()
