"""Backend tests — Rondines Sesión + Puntos de Control.

Tests the new feature in /app/backend/rondines_routes.py.
Run: python /app/backend_test.py
"""
import os
import sys
import json
import requests
from typing import Any, Dict, Optional, Tuple

BASE = "https://sentinel-mobile-1.preview.emergentagent.com/api/v1"

# Credentials
SUPER = {"tenant_code": "sentinelx", "email": "hnavarro@sentinelx.com", "password": "Admin123"}
ADMIN_AGS = {"tenant_code": "agsprotect", "email": "admin@agsprotect.com", "password": "Admin123"}
GUARD_AGS_269 = {"tenant_code": "agsprotect", "codigo_empleado": "269", "pin": "12345"}
GUARD_AGS_352 = {"tenant_code": "agsprotect", "codigo_empleado": "352", "pin": "67890"}
GUARD_AGS_110 = {"tenant_code": "agsprotect", "codigo_empleado": "110", "pin": "54321"}

results = []  # (name, ok, msg)


def log(name: str, ok: bool, msg: str = ""):
    icon = "PASS" if ok else "FAIL"
    print(f"[{icon}] {name}  {msg}")
    results.append((name, ok, msg))


def admin_login(cred) -> Tuple[Optional[str], Optional[dict]]:
    r = requests.post(f"{BASE}/auth/admin-login", json=cred, timeout=20)
    if r.status_code != 200:
        return None, None
    j = r.json()
    return j["access_token"], j


def field_login(cred) -> Tuple[Optional[str], Optional[dict]]:
    r = requests.post(f"{BASE}/auth/field-login", json=cred, timeout=20)
    if r.status_code != 200:
        return None, None
    j = r.json()
    return j["access_token"], j


def H(token: str) -> Dict[str, str]:
    return {"Authorization": f"Bearer {token}", "Content-Type": "application/json"}


def main():
    # ---------- 0. Auth: get tokens ----------
    print("\n========= 0. Auth =========")
    super_token, super_data = admin_login(SUPER)
    admin_token, admin_data = admin_login(ADMIN_AGS)
    log("admin-login super_admin (sentinelx)", super_token is not None)
    log("admin-login admin_empresa (agsprotect)", admin_token is not None)
    if not (super_token and admin_token):
        print("ABORT: cannot login admin credentials")
        return

    empresa_ags_id = admin_data["empresa"]["id"]
    empresa_sx_id = super_data["empresa"]["id"]

    # Find a cliente + objetivo for agsprotect (needed to create PuntoControl)
    r = requests.get(f"{BASE}/clientes", headers=H(admin_token), timeout=15)
    clientes = r.json() if r.status_code == 200 else []
    if not clientes:
        log("setup: agsprotect has at least one cliente", False, "no clientes")
        return
    cliente_id = clientes[0]["id"]

    r = requests.get(f"{BASE}/objetivos", headers=H(admin_token), timeout=15)
    objetivos = r.json() if r.status_code == 200 else []
    obj_match = [o for o in objetivos if o.get("cliente_id") == cliente_id]
    if not obj_match:
        log("setup: at least one objetivo for cliente", False, "no objetivos")
        return
    objetivo_id = obj_match[0]["id"]
    log("setup: cliente + objetivo for agsprotect found", True, f"cli={cliente_id[:8]} obj={objetivo_id[:8]}")

    # =================================================================
    # 1. PuntoControl CRUD (admin agsprotect)
    # =================================================================
    print("\n========= 1. PuntoControl CRUD =========")

    # 1.1 List initial (may not be empty if previous test runs; just record count)
    r = requests.get(f"{BASE}/puntos-control", headers=H(admin_token), timeout=15)
    log("GET /puntos-control (admin) returns 200", r.status_code == 200, f"status={r.status_code}")
    initial_count = len(r.json()) if r.status_code == 200 else 0

    # 1.2 POST without cliente_id → 400
    r = requests.post(f"{BASE}/puntos-control",
                      headers=H(admin_token),
                      json={"nombre": "Garita Norte", "objetivo_id": objetivo_id}, timeout=15)
    log("POST without cliente_id → 400", r.status_code == 400, f"status={r.status_code}")

    # 1.3 POST without objetivo_id → 400
    r = requests.post(f"{BASE}/puntos-control",
                      headers=H(admin_token),
                      json={"nombre": "Garita Norte", "cliente_id": cliente_id}, timeout=15)
    log("POST without objetivo_id → 400", r.status_code == 400, f"status={r.status_code}")

    # 1.4 POST with invalid cliente_id → 400 "Cliente inválido"
    r = requests.post(f"{BASE}/puntos-control",
                      headers=H(admin_token),
                      json={"nombre": "Test", "cliente_id": "non-existent-uuid", "objetivo_id": objetivo_id},
                      timeout=15)
    ok = r.status_code == 400 and "Cliente" in r.json().get("detail", "")
    log("POST invalid cliente_id → 400 'Cliente inválido'", ok, f"status={r.status_code} body={r.text[:120]}")

    # 1.5 POST valid → 200
    payload = {
        "nombre": "Garita Principal",
        "descripcion": "Acceso vehicular norte",
        "cliente_id": cliente_id,
        "objetivo_id": objetivo_id,
        "ubicacion_referencia": "Junto a la caseta de control",
        "lat": 12.1364,
        "lng": -86.2514,
    }
    r = requests.post(f"{BASE}/puntos-control", headers=H(admin_token), json=payload, timeout=15)
    ok = r.status_code == 200 and r.json().get("empresa_id") == empresa_ags_id
    log("POST valid → 200 with empresa_id auto", ok, f"status={r.status_code}")
    if not ok:
        print("Cannot continue PuntoControl tests:", r.text)
        return
    pc_doc = r.json()
    punto_id = pc_doc["id"]

    # 1.6 PUT updates nombre + descripcion
    upd = {"nombre": "Garita Principal Renombrada", "descripcion": "Updated desc"}
    r = requests.put(f"{BASE}/puntos-control/{punto_id}", headers=H(admin_token), json=upd, timeout=15)
    ok = r.status_code == 200 and r.json().get("nombre") == upd["nombre"] and r.json().get("descripcion") == upd["descripcion"]
    log("PUT updates nombre+descripcion", ok, f"status={r.status_code}")

    # 1.7 GET qr-payload → "SX:PC:<empresa>:<id>"
    r = requests.get(f"{BASE}/puntos-control/{punto_id}/qr-payload", headers=H(admin_token), timeout=15)
    if r.status_code == 200:
        j = r.json()
        expected = f"SX:PC:{empresa_ags_id}:{punto_id}"
        ok = j.get("qr_payload") == expected and j.get("id") == punto_id
        log("GET qr-payload returns SX:PC:<empresa>:<id>", ok, f"got={j.get('qr_payload')}")
    else:
        log("GET qr-payload returns SX:PC:<empresa>:<id>", False, f"status={r.status_code}")

    # 1.8 PATCH toggle → habilitado flips
    r = requests.patch(f"{BASE}/puntos-control/{punto_id}/toggle", headers=H(admin_token), timeout=15)
    ok = r.status_code == 200 and r.json().get("habilitado") is False
    log("PATCH toggle → habilitado=false", ok, f"status={r.status_code}")
    # Re-enable for next tests
    requests.patch(f"{BASE}/puntos-control/{punto_id}/toggle", headers=H(admin_token), timeout=15)

    # =================================================================
    # 2. PuntoControl RBAC (guard cannot CRUD)
    # =================================================================
    print("\n========= 2. PuntoControl RBAC =========")
    guard_token, guard_data = field_login(GUARD_AGS_269)
    log("field-login guard 269", guard_token is not None)
    if not guard_token:
        return

    r = requests.get(f"{BASE}/puntos-control", headers=H(guard_token), timeout=15)
    log("GET /puntos-control (guard) → 200 allowed", r.status_code == 200, f"status={r.status_code}")

    r = requests.post(f"{BASE}/puntos-control", headers=H(guard_token), json=payload, timeout=15)
    log("POST /puntos-control (guard) → 403", r.status_code == 403, f"status={r.status_code}")

    r = requests.put(f"{BASE}/puntos-control/{punto_id}", headers=H(guard_token), json={"nombre": "x"}, timeout=15)
    log("PUT /puntos-control (guard) → 403", r.status_code == 403, f"status={r.status_code}")

    r = requests.delete(f"{BASE}/puntos-control/{punto_id}", headers=H(guard_token), timeout=15)
    log("DELETE /puntos-control (guard) → 403", r.status_code == 403, f"status={r.status_code}")

    # =================================================================
    # 3. Multi-tenant isolation
    # =================================================================
    print("\n========= 3. Multi-tenant isolation =========")
    # sentinelx (super_admin) tries to read/update/delete the agsprotect punto.
    # Since super_admin sees ALL tenants, this should succeed.
    r = requests.get(f"{BASE}/puntos-control/{punto_id}/qr-payload", headers=H(super_token), timeout=15)
    log("super_admin GET qr-payload of agsprotect punto → 200", r.status_code == 200, f"status={r.status_code}")

    # Now, simulate a different-tenant admin: log in as supervisor of agsprotect would still be same tenant.
    # We don't have a non-super admin of sentinelx; so we test "super_admin sees all" path.
    r = requests.get(f"{BASE}/puntos-control", headers=H(super_token), timeout=15)
    if r.status_code == 200:
        items = r.json()
        empresas_seen = set(it.get("empresa_id") for it in items)
        # super_admin should see the agsprotect punto we just created
        ok = punto_id in [it["id"] for it in items]
        log("super_admin sees agsprotect's punto in list", ok, f"empresas_seen={len(empresas_seen)}")
    else:
        log("super_admin sees agsprotect's punto in list", False, f"status={r.status_code}")

    # =================================================================
    # 4. Sesión flow
    # =================================================================
    print("\n========= 4. Sesión flow =========")
    # 4.0 Ensure there's no active session for guard 269 (clean any leftover)
    r = requests.get(f"{BASE}/rondines/sesion/activa", headers=H(guard_token), timeout=15)
    if r.status_code == 200 and r.json():
        active = r.json()
        # finalize leftover session
        requests.post(f"{BASE}/rondines/sesion/{active['id']}/finalizar", headers=H(guard_token), json={}, timeout=15)
        print(f"  (cleanup) finalized leftover session {active['id'][:8]}")

    # 4.1 GET sesión activa → null
    r = requests.get(f"{BASE}/rondines/sesion/activa", headers=H(guard_token), timeout=15)
    ok = r.status_code == 200 and (r.json() is None)
    log("GET /rondines/sesion/activa → null when none", ok, f"status={r.status_code} body={r.text[:80]}")

    # 4.2 Ensure guard 269 has asignación for today; if not, create one as admin.
    fecha_op_r = requests.get(f"{BASE}/fecha-operativa", headers=H(admin_token), timeout=15)
    fecha = fecha_op_r.json().get("fecha_operativa") if fecha_op_r.status_code == 200 else None
    log("GET /fecha-operativa returns fecha_operativa", fecha is not None, f"fecha={fecha}")

    # Find guard 269 user_id
    guard_user_id = guard_data["user"]["id"]

    # Check existing asignación
    r = requests.get(f"{BASE}/asignaciones", headers=H(admin_token), timeout=15)
    asigs = r.json() if r.status_code == 200 else []
    asig_today = next((a for a in asigs if a.get("oficial_id") == guard_user_id and a.get("fecha") == fecha and a.get("habilitado") and not a.get("deleted_at")), None)
    if not asig_today:
        # Create one
        body = {"oficial_id": guard_user_id, "cliente_id": cliente_id, "objetivo_id": objetivo_id, "fecha": fecha}
        # Optional puesto: try without first
        r = requests.post(f"{BASE}/asignaciones", headers=H(admin_token), json=body, timeout=15)
        if r.status_code != 200:
            # Maybe needs puesto_id; check objetivo has puestos
            r2 = requests.get(f"{BASE}/puestos", headers=H(admin_token), timeout=15)
            puestos = r2.json() if r2.status_code == 200 else []
            puesto_match = [p for p in puestos if p.get("objetivo_id") == objetivo_id]
            if puesto_match:
                body["puesto_id"] = puesto_match[0]["id"]
                r = requests.post(f"{BASE}/asignaciones", headers=H(admin_token), json=body, timeout=15)
        log("Seed asignación for guard 269 today", r.status_code == 200, f"status={r.status_code} body={r.text[:120]}")
    else:
        log("Existing asignación found for guard 269 today", True, f"asignacion_id={asig_today['id'][:8]}")

    # 4.3 POST iniciar → 200 (happy path with asignación)
    r = requests.post(f"{BASE}/rondines/sesion/iniciar", headers=H(guard_token),
                      json={"lat": 12.13, "lng": -86.25}, timeout=15)
    ok = r.status_code == 200 and r.json().get("estado") == "en_curso" and r.json().get("fecha_operativa")
    log("POST sesion/iniciar → 200, estado=en_curso, fecha_operativa set", ok, f"status={r.status_code}")
    if not ok:
        print("  body:", r.text[:300])
        return
    sesion = r.json()
    sesion_id = sesion["id"]

    # 4.4 POST iniciar again → 409
    r = requests.post(f"{BASE}/rondines/sesion/iniciar", headers=H(guard_token), json={}, timeout=15)
    ok = r.status_code == 409 and "rondín" in r.json().get("detail", "").lower()
    log("POST sesion/iniciar twice → 409 'Ya tiene un rondín en curso'", ok, f"status={r.status_code} body={r.text[:120]}")

    # 4.5 POST punto with VALID SX:PC QR
    qr_valid = f"SX:PC:{empresa_ags_id}:{punto_id}"
    r = requests.post(f"{BASE}/rondines/sesion/{sesion_id}/punto",
                      headers=H(guard_token),
                      json={"qr_codigo": qr_valid, "lat": 12.13, "lng": -86.25}, timeout=15)
    ok = r.status_code == 200 and r.json().get("total_puntos") == 1 and r.json()["punto"]["punto_id"] == punto_id
    log("POST punto with valid SX:PC QR → 200, total_puntos=1", ok, f"status={r.status_code} body={r.text[:200]}")

    # 4.6 POST punto with OTHER empresa QR → 400
    qr_other_empresa = f"SX:PC:{empresa_sx_id}:{punto_id}"
    r = requests.post(f"{BASE}/rondines/sesion/{sesion_id}/punto",
                      headers=H(guard_token), json={"qr_codigo": qr_other_empresa}, timeout=15)
    ok = r.status_code == 400 and "otra empresa" in r.json().get("detail", "").lower()
    log("POST punto with other empresa QR → 400 'Este QR pertenece a otra empresa'", ok, f"status={r.status_code} body={r.text[:120]}")

    # 4.7 POST punto with SX:PC:<myempresa>:fake_id → 404
    qr_fake = f"SX:PC:{empresa_ags_id}:fake-id-not-exists"
    r = requests.post(f"{BASE}/rondines/sesion/{sesion_id}/punto",
                      headers=H(guard_token), json={"qr_codigo": qr_fake}, timeout=15)
    ok = r.status_code == 404
    log("POST punto with fake punto_id → 404", ok, f"status={r.status_code} body={r.text[:120]}")

    # 4.8 POST punto with free text → 200 (no validation)
    r = requests.post(f"{BASE}/rondines/sesion/{sesion_id}/punto",
                      headers=H(guard_token), json={"qr_codigo": "FREE_TEXT_QR_NOT_FORMATTED", "lat": 12.1}, timeout=15)
    body = r.json() if r.status_code == 200 else {}
    ok = r.status_code == 200 and body.get("punto", {}).get("punto_id") is None and body.get("punto", {}).get("nombre_punto") is None
    log("POST punto with free text → 200, punto_id=null, nombre_punto=null", ok, f"status={r.status_code} body={r.text[:200]}")

    # 4.9 POST foto with foto_base64 → 200
    fake_b64 = "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEAYABgAAD//gA7Q1JFQVRPUjogZ2QtanBlZyB2MS4w"
    r = requests.post(f"{BASE}/rondines/sesion/{sesion_id}/foto",
                      headers=H(guard_token), json={"foto_base64": fake_b64, "nota": "Vista patio"}, timeout=15)
    ok = r.status_code == 200 and r.json().get("total_fotos") == 1
    log("POST foto with foto_base64 → 200, total_fotos=1", ok, f"status={r.status_code}")

    # 4.10 POST foto without foto_base64 → 400
    r = requests.post(f"{BASE}/rondines/sesion/{sesion_id}/foto",
                      headers=H(guard_token), json={"nota": "no photo"}, timeout=15)
    ok = r.status_code == 400
    log("POST foto without foto_base64 → 400", ok, f"status={r.status_code}")

    # 4.11 POST finalizar → 200 with duracion_min
    r = requests.post(f"{BASE}/rondines/sesion/{sesion_id}/finalizar",
                      headers=H(guard_token), json={"lat": 12.14, "lng": -86.26}, timeout=15)
    j = r.json() if r.status_code == 200 else {}
    ok = r.status_code == 200 and "duracion_min" in j and isinstance(j["duracion_min"], (int, float))
    log("POST finalizar → 200 with duracion_min", ok, f"status={r.status_code} body={r.text[:200]}")

    # 4.12 Subsequent punto/foto/finalizar on closed session → 404
    r = requests.post(f"{BASE}/rondines/sesion/{sesion_id}/punto",
                      headers=H(guard_token), json={"qr_codigo": "X"}, timeout=15)
    log("POST punto on closed session → 404", r.status_code == 404, f"status={r.status_code}")
    r = requests.post(f"{BASE}/rondines/sesion/{sesion_id}/foto",
                      headers=H(guard_token), json={"foto_base64": "x"}, timeout=15)
    log("POST foto on closed session → 404", r.status_code == 404, f"status={r.status_code}")
    r = requests.post(f"{BASE}/rondines/sesion/{sesion_id}/finalizar",
                      headers=H(guard_token), json={}, timeout=15)
    log("POST finalizar on closed session → 404", r.status_code == 404, f"status={r.status_code}")

    # 4.13 GET sesión activa → null again
    r = requests.get(f"{BASE}/rondines/sesion/activa", headers=H(guard_token), timeout=15)
    ok = r.status_code == 200 and (r.json() is None)
    log("GET sesion/activa after finalizar → null", ok, f"status={r.status_code} body={r.text[:80]}")

    # =================================================================
    # 5. Sesión sin asignación → 400
    # =================================================================
    print("\n========= 5. Sesión iniciar sin asignación =========")
    # Pick guard 352 (Cristobal) — if they have no asignación today, iniciar should 400.
    guard352_token, guard352_data = field_login(GUARD_AGS_352)
    if guard352_token:
        guard352_id = guard352_data["user"]["id"]
        # Make sure guard 352 has NO asignación today
        r = requests.get(f"{BASE}/asignaciones", headers=H(admin_token), timeout=15)
        asigs = r.json() if r.status_code == 200 else []
        for a in asigs:
            if a.get("oficial_id") == guard352_id and a.get("fecha") == fecha and a.get("habilitado") and not a.get("deleted_at"):
                # Disable
                requests.patch(f"{BASE}/asignaciones/{a['id']}/toggle", headers=H(admin_token), timeout=15)
        # Also clean any open session
        r = requests.get(f"{BASE}/rondines/sesion/activa", headers=H(guard352_token), timeout=15)
        if r.status_code == 200 and r.json():
            requests.post(f"{BASE}/rondines/sesion/{r.json()['id']}/finalizar", headers=H(guard352_token), json={}, timeout=15)
        # Now try to iniciar
        r = requests.post(f"{BASE}/rondines/sesion/iniciar", headers=H(guard352_token), json={}, timeout=15)
        ok = r.status_code == 400 and "asignación" in r.json().get("detail", "").lower()
        log("POST iniciar guard sin asignación → 400 'No tiene una asignación activa para hoy'", ok, f"status={r.status_code} body={r.text[:200]}")
    else:
        log("field-login guard 352", False, "could not log in")

    # =================================================================
    # 6. List sesiones (light projection)
    # =================================================================
    print("\n========= 6. List sesiones + detail =========")
    r = requests.get(f"{BASE}/rondines/sesiones", headers=H(guard_token), timeout=15)
    if r.status_code == 200:
        sess = r.json()
        my = [s for s in sess if s["id"] == sesion_id]
        if my:
            s = my[0]
            ok = s.get("total_puntos") == 3 and s.get("total_fotos") == 1
            log("GET /rondines/sesiones contains closed sesion with total_puntos=3 + total_fotos=1", ok,
                f"tp={s.get('total_puntos')} tf={s.get('total_fotos')}")
            # Check light projection: foto.foto_base64 must NOT be in list response
            fotos = s.get("fotos", [])
            has_b64 = any("foto_base64" in (f or {}) for f in fotos)
            log("List response excludes fotos.foto_base64 (light projection)", not has_b64, f"fotos count={len(fotos)} has_b64={has_b64}")
        else:
            log("GET /rondines/sesiones contains the closed sesion", False, f"sessions returned but our id not there (count={len(sess)})")
    else:
        log("GET /rondines/sesiones returns 200", False, f"status={r.status_code}")

    # 6.2 GET /rondines/sesion/{id} → full detail with photos base64
    r = requests.get(f"{BASE}/rondines/sesion/{sesion_id}", headers=H(guard_token), timeout=15)
    if r.status_code == 200:
        s = r.json()
        fotos = s.get("fotos", [])
        ok = len(fotos) == 1 and fotos[0].get("foto_base64") == fake_b64
        log("GET /rondines/sesion/{id} → full detail INCLUDES foto_base64", ok, f"fotos={len(fotos)}")
    else:
        log("GET /rondines/sesion/{id} → 200", False, f"status={r.status_code}")

    # 6.3 Admin sees the sesion in list (tenant-wide)
    r = requests.get(f"{BASE}/rondines/sesiones", headers=H(admin_token), timeout=15)
    if r.status_code == 200:
        ok = any(s["id"] == sesion_id for s in r.json())
        log("Admin GET /rondines/sesiones includes guard's sesion (tenant-wide)", ok, f"count={len(r.json())}")
    else:
        log("Admin GET /rondines/sesiones returns 200", False, f"status={r.status_code}")

    # =================================================================
    # 7. DELETE punto_control + verify it disappears from list
    # =================================================================
    print("\n========= 7. DELETE PuntoControl =========")
    r = requests.delete(f"{BASE}/puntos-control/{punto_id}", headers=H(admin_token), timeout=15)
    log("DELETE /puntos-control/{id} (admin) → 200", r.status_code == 200, f"status={r.status_code}")
    r = requests.get(f"{BASE}/puntos-control", headers=H(admin_token), timeout=15)
    if r.status_code == 200:
        ok = not any(p["id"] == punto_id for p in r.json())
        log("Deleted punto no longer in GET list", ok)
    else:
        log("Deleted punto no longer in GET list", False, f"status={r.status_code}")

    # =================================================================
    # Summary
    # =================================================================
    print("\n========= SUMMARY =========")
    passed = sum(1 for _, ok, _ in results if ok)
    failed = sum(1 for _, ok, _ in results if not ok)
    print(f"Total: {len(results)} | Passed: {passed} | Failed: {failed}")
    if failed:
        print("\nFAILED tests:")
        for name, ok, msg in results:
            if not ok:
                print(f"  - {name}  {msg}")
    sys.exit(0 if failed == 0 else 1)


if __name__ == "__main__":
    main()
