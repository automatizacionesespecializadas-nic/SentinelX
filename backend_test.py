"""Backend test for Empleados email update bug fix.
Focuses ONLY on PUT /api/v1/empleados/{id} email/role update behavior.
"""
import os
import random
import string
import sys
import requests

BASE_URL = "https://sentinel-mobile-1.preview.emergentagent.com/api/v1"

ADMIN = {"tenant_code": "agsprotect", "email": "admin@agsprotect.com", "password": "Admin123"}
SUPER = {"tenant_code": "sentinelx", "email": "hnavarro@sentinelx.com", "password": "Admin123"}


def _rand(n=8):
    return "".join(random.choices(string.ascii_lowercase + string.digits, k=n))


def login(creds):
    r = requests.post(f"{BASE_URL}/auth/admin-login", json=creds, timeout=20)
    assert r.status_code == 200, f"Login failed for {creds['email']}: {r.status_code} {r.text}"
    return r.json()["access_token"]


def H(tok):
    return {"Authorization": f"Bearer {tok}"}


results = []


def record(name, ok, detail=""):
    results.append((name, ok, detail))
    flag = "PASS" if ok else "FAIL"
    print(f"[{flag}] {name} -- {detail}")


def test_admin_update_email():
    tok = login(ADMIN)
    # List empleados
    r = requests.get(f"{BASE_URL}/empleados", headers=H(tok), timeout=20)
    if r.status_code != 200:
        record("admin: list empleados", False, f"{r.status_code} {r.text}")
        return None, None
    items = r.json()
    agentes = [u for u in items if u.get("role") == "agente_seguridad"]
    if not agentes:
        record("admin: pick agente_seguridad", False, "no agentes_seguridad found")
        return None, None
    target = agentes[0]
    emp_id = target["id"]
    new_email = f"test_update_email_{_rand()}@empresa.com"
    r = requests.put(
        f"{BASE_URL}/empleados/{emp_id}",
        headers=H(tok),
        json={"email": new_email},
        timeout=20,
    )
    if r.status_code != 200:
        record("admin: PUT new email", False, f"{r.status_code} {r.text}")
        return tok, None
    body = r.json()
    if body.get("email") == new_email.lower():
        record("admin: PUT new email returns new email", True, f"email={body.get('email')}")
    else:
        record("admin: PUT new email returns new email", False, f"response email={body.get('email')} expected={new_email.lower()}")

    # GET and verify persistence
    r2 = requests.get(f"{BASE_URL}/empleados/{emp_id}", headers=H(tok), timeout=20)
    # Some apps don't have GET /{id}; check list instead if 404
    if r2.status_code == 200:
        if r2.json().get("email") == new_email.lower():
            record("admin: GET persists new email", True, "")
        else:
            record("admin: GET persists new email", False, f"got {r2.json().get('email')}")
    else:
        # Fall back to list
        r3 = requests.get(f"{BASE_URL}/empleados", headers=H(tok), timeout=20)
        match = next((u for u in r3.json() if u.get("id") == emp_id), None)
        if match and match.get("email") == new_email.lower():
            record("admin: list persists new email", True, "")
        else:
            record("admin: GET/list persists new email", False, f"got {match.get('email') if match else None}")

    # PUT with empty string → should clear (null)
    r4 = requests.put(
        f"{BASE_URL}/empleados/{emp_id}",
        headers=H(tok),
        json={"email": ""},
        timeout=20,
    )
    if r4.status_code != 200:
        record("admin: PUT email='' clears", False, f"{r4.status_code} {r4.text}")
    else:
        cleared = r4.json().get("email")
        if cleared is None:
            record("admin: PUT email='' clears (null)", True, "")
        else:
            record("admin: PUT email='' clears (null)", False, f"got {cleared!r}")

    return tok, emp_id


def test_super_admin_update_email():
    tok = login(SUPER)
    r = requests.get(f"{BASE_URL}/empleados", headers=H(tok), timeout=20)
    if r.status_code != 200:
        record("super: list empleados", False, f"{r.status_code} {r.text}")
        return
    items = r.json()
    if not items:
        record("super: list empleados has data", False, "empty")
        return
    # Ensure cross-tenant visibility (at least we can see some)
    emp_ids = {u.get("empresa_id") for u in items}
    record("super: list empleados has data", True, f"{len(items)} items across {len(emp_ids)} empresas")
    target = items[0]
    new_email = f"super_test_{_rand()}@cross.com"
    r2 = requests.put(
        f"{BASE_URL}/empleados/{target['id']}",
        headers=H(tok),
        json={"email": new_email},
        timeout=20,
    )
    if r2.status_code == 200 and r2.json().get("email") == new_email.lower():
        record("super: cross-tenant PUT email", True, "")
    else:
        record("super: cross-tenant PUT email", False, f"{r2.status_code} {r2.text[:200]}")


def test_duplicate_email():
    tok = login(ADMIN)
    r = requests.get(f"{BASE_URL}/empleados", headers=H(tok), timeout=20)
    items = r.json()
    # Need 2 empleados of same empresa
    if len(items) < 2:
        record("dup: need 2 empleados", False, f"only {len(items)}")
        return
    e1, e2 = items[0], items[1]
    # Make sure e1 has an email; if not set one
    desired_email = f"dup_target_{_rand()}@empresa.com"
    r1 = requests.put(
        f"{BASE_URL}/empleados/{e1['id']}",
        headers=H(tok),
        json={"email": desired_email},
        timeout=20,
    )
    if r1.status_code != 200:
        record("dup: setup email on e1", False, f"{r1.status_code} {r1.text}")
        return
    # Try to put e2 with same email
    r2 = requests.put(
        f"{BASE_URL}/empleados/{e2['id']}",
        headers=H(tok),
        json={"email": desired_email},
        timeout=20,
    )
    if r2.status_code == 400 and "Correo" in r2.text:
        record("dup: same-empresa duplicate email → 400", True, r2.json().get("detail", ""))
    else:
        record("dup: same-empresa duplicate email → 400", False, f"{r2.status_code} {r2.text[:200]}")


def test_multi_tenant_isolation():
    # AGS admin should NOT be able to update empleado of another empresa
    super_tok = login(SUPER)
    admin_tok = login(ADMIN)
    # Get admin's empresa_id by reading their empleados list
    r_admin_list = requests.get(f"{BASE_URL}/empleados", headers=H(admin_tok), timeout=20).json()
    admin_emp_id = r_admin_list[0]["empresa_id"] if r_admin_list else None
    # Get all empleados via super_admin and find one with different empresa_id
    r_all = requests.get(f"{BASE_URL}/empleados", headers=H(super_tok), timeout=20).json()
    other = next((u for u in r_all if u.get("empresa_id") and u.get("empresa_id") != admin_emp_id), None)
    if not other:
        record("multi-tenant: find other-empresa empleado", False, "no cross-tenant target available")
        return
    r = requests.put(
        f"{BASE_URL}/empleados/{other['id']}",
        headers=H(admin_tok),
        json={"email": f"crossed_{_rand()}@bad.com"},
        timeout=20,
    )
    if r.status_code == 404:
        record("multi-tenant: admin cross-empresa PUT → 404", True, "")
    else:
        record("multi-tenant: admin cross-empresa PUT → 404", False, f"{r.status_code} {r.text[:200]}")


def test_back_compat_no_email_key():
    tok = login(ADMIN)
    r = requests.get(f"{BASE_URL}/empleados", headers=H(tok), timeout=20).json()
    if not r:
        record("backcompat: list", False, "empty")
        return
    target = r[0]
    # Make sure target has an email set first
    seed_email = f"backcompat_{_rand()}@empresa.com"
    requests.put(
        f"{BASE_URL}/empleados/{target['id']}",
        headers=H(tok),
        json={"email": seed_email},
        timeout=20,
    )
    # Now PUT with only nombre
    new_name = target.get("nombre", "Test") + " (upd)"
    r2 = requests.put(
        f"{BASE_URL}/empleados/{target['id']}",
        headers=H(tok),
        json={"nombre": new_name},
        timeout=20,
    )
    if r2.status_code != 200:
        record("backcompat: PUT nombre only", False, f"{r2.status_code} {r2.text}")
        return
    if r2.json().get("email") == seed_email.lower() and r2.json().get("nombre") == new_name:
        record("backcompat: PUT nombre only keeps email", True, "")
    else:
        record("backcompat: PUT nombre only keeps email", False,
               f"email={r2.json().get('email')} nombre={r2.json().get('nombre')}")


def test_update_role():
    tok = login(ADMIN)
    items = requests.get(f"{BASE_URL}/empleados", headers=H(tok), timeout=20).json()
    agente = next((u for u in items if u.get("role") == "agente_seguridad"), None)
    if not agente:
        record("role: find agente_seguridad", False, "none found")
        return
    original_role = agente["role"]
    r = requests.put(
        f"{BASE_URL}/empleados/{agente['id']}",
        headers=H(tok),
        json={"role": "supervisor"},
        timeout=20,
    )
    if r.status_code != 200:
        record("role: PUT role=supervisor", False, f"{r.status_code} {r.text}")
        return
    if r.json().get("role") == "supervisor":
        record("role: PUT role=supervisor updates", True, "")
    else:
        record("role: PUT role=supervisor updates", False, f"role={r.json().get('role')}")
    # Revert to keep DB clean
    requests.put(
        f"{BASE_URL}/empleados/{agente['id']}",
        headers=H(tok),
        json={"role": original_role},
        timeout=20,
    )


def main():
    print(f"Backend URL: {BASE_URL}\n")
    try:
        test_admin_update_email()
    except Exception as e:
        record("test_admin_update_email", False, f"exception: {e}")
    try:
        test_super_admin_update_email()
    except Exception as e:
        record("test_super_admin_update_email", False, f"exception: {e}")
    try:
        test_duplicate_email()
    except Exception as e:
        record("test_duplicate_email", False, f"exception: {e}")
    try:
        test_multi_tenant_isolation()
    except Exception as e:
        record("test_multi_tenant_isolation", False, f"exception: {e}")
    try:
        test_back_compat_no_email_key()
    except Exception as e:
        record("test_back_compat_no_email_key", False, f"exception: {e}")
    try:
        test_update_role()
    except Exception as e:
        record("test_update_role", False, f"exception: {e}")

    print("\n========== SUMMARY ==========")
    passed = sum(1 for _, ok, _ in results if ok)
    total = len(results)
    print(f"{passed}/{total} passed")
    for name, ok, detail in results:
        print(f"  {'OK ' if ok else 'XX '} {name} -- {detail}")
    sys.exit(0 if passed == total else 1)


if __name__ == "__main__":
    main()
