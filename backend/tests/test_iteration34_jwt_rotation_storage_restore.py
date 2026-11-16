"""Iteration 34 — JWT rotation, Tigris presigned hydration, restore preview/apply (fire-and-forget)."""
import base64
import json
import os
import time

import pytest
import requests

BASE_URL = os.environ.get("EXPO_PUBLIC_BACKEND_URL").rstrip("/")
API = f"{BASE_URL}/api/v1"

SUPER = {"tenant_code": "sentinelx-app", "email": "admin@sentinelx-app.com", "password": "Admin123"}
SUPER_ALT = {"tenant_code": "sentinelx-app", "email": "hnavarro@sentinelx-app.com", "password": "Admin123"}
TENANT = {"tenant_code": "ultraseguridad", "email": "admin@ultraseguridad.com", "password": "Admin123"}

_STATE: dict = {}


def _decode(tok: str) -> dict:
    p = tok.split(".")[1]
    p += "=" * (-len(p) % 4)
    return json.loads(base64.urlsafe_b64decode(p))


def _login(creds):
    return requests.post(f"{API}/auth/admin-login", json=creds, timeout=30)


@pytest.fixture(scope="module")
def token():
    r = _login(SUPER)
    if r.status_code != 200:
        pytest.skip(f"super admin login failed {r.status_code} {r.text[:200]}")
    return r.json()["access_token"]


@pytest.fixture(scope="module")
def h(token):
    return {"Authorization": f"Bearer {token}"}


# ---------- Auth / JWT rotation ----------
class TestAuthRotation:
    def test_admin_login_payload(self):
        r = _login(SUPER)
        assert r.status_code == 200, r.text
        d = r.json()
        assert d["access_token"] and d.get("refresh_token")
        p = _decode(d["access_token"])
        for k in ("sub", "empresa_id", "role", "exp"):
            assert k in p, f"missing {k} in {p}"
        assert p["role"] == "super_admin"
        assert p["exp"] > time.time()
        assert d["user"]["email"] == SUPER["email"]

    @pytest.mark.parametrize("creds", [SUPER_ALT, TENANT], ids=["super_alt", "tenant_admin"])
    def test_other_logins(self, creds):
        r = _login(creds)
        assert r.status_code == 200, r.text
        assert r.json()["user"]["email"] == creds["email"]

    def test_bad_password(self):
        r = _login({**SUPER, "password": "WrongPass999"})
        assert r.status_code in (400, 401)

    def test_me_with_new_token(self, h):
        r = requests.get(f"{API}/auth/me", headers=h, timeout=30)
        assert r.status_code == 200, r.text
        d = r.json()
        assert d["user"]["email"] == SUPER["email"]
        assert d["empresa"]["dominio_empresa"] == "sentinelx-app"

    def test_old_secret_token_rejected(self):
        # Forged token signed with a different (old/unknown) secret must fail
        import jwt as pyjwt
        good = _decode(_login(SUPER).json()["access_token"])
        forged = pyjwt.encode(good, "TEST_old_secret_not_valid", algorithm="HS256")
        r = requests.get(f"{API}/auth/me", headers={"Authorization": f"Bearer {forged}"}, timeout=30)
        assert r.status_code == 401, r.text

    def test_me_without_token(self):
        r = requests.get(f"{API}/auth/me", timeout=30)
        assert r.status_code == 401


# ---------- Tigris presigned hydration ----------
class TestStorageHydration:
    def test_empresas_logo_url_presigned(self, h):
        r = requests.get(f"{API}/empresas", headers=h, timeout=60)
        assert r.status_code == 200, r.text
        items = r.json()
        assert isinstance(items, list) and items
        raw = r.text
        assert "data:image" not in raw, "data URI found in /empresas"
        for it in items:
            assert not it.get("logo_base64"), f"logo_base64 present in {it.get('id')}"
        with_logo = [i for i in items if i.get("logo_url")]
        assert with_logo, "no empresa has logo_url"
        for i in with_logo:
            assert i["logo_url"].startswith("https://"), i["logo_url"][:80]
        _STATE["logo_url"] = with_logo[0]["logo_url"]

    def test_logo_url_reachable(self):
        url = _STATE.get("logo_url")
        if not url:
            pytest.skip("no logo url")
        r = requests.get(url, timeout=30, stream=True)
        assert r.status_code == 200, f"{r.status_code} {url[:120]}"
        assert r.headers.get("content-type", "").startswith("image")

    def test_bitacora_evidencias_presigned(self, h):
        r = requests.get(f"{API}/bitacora", headers=h, timeout=90)
        assert r.status_code == 200, r.text
        items = r.json()
        items = items if isinstance(items, list) else items.get("items", [])
        assert items, "bitacora empty"
        assert "data:image" not in r.text, "base64 data URI in bitacora response"
        with_ev = [i for i in items if i.get("evidencia_key") or i.get("evidencias_key") or i.get("evidencia_url")]
        assert with_ev, "no bitacora items with evidencia"
        bad = []
        for i in with_ev:
            if i.get("evidencia_key") and not str(i.get("evidencia_url", "")).startswith("https://"):
                bad.append((i["id"], "evidencia_url"))
            keys = i.get("evidencias_key") or []
            urls = i.get("evidencias_url") or []
            if keys and (len(urls) != len(keys) or not all(str(u).startswith("https://") for u in urls)):
                bad.append((i["id"], "evidencias_url"))
            for f in ("evidencia_base64", "evidencias_base64"):
                if i.get(f):
                    bad.append((i["id"], f))
        assert not bad, f"bad hydration: {bad[:10]}"
        _STATE["ev_url"] = with_ev[0].get("evidencia_url") or (with_ev[0].get("evidencias_url") or [None])[0]
        _STATE["fecha"] = with_ev[0].get("fecha_operativa")

    def test_bitacora_by_fecha(self, h):
        f = _STATE.get("fecha")
        if not f:
            pytest.skip("no fecha")
        r = requests.get(f"{API}/bitacora", headers=h, params={"fecha": f}, timeout=60)
        assert r.status_code == 200
        items = r.json()
        assert items and all(i["fecha_operativa"] == f for i in items)

    def test_evidencia_url_head_200(self):
        url = _STATE.get("ev_url")
        if not url:
            pytest.skip("no evidencia url")
        r = requests.head(url, timeout=30)
        if r.status_code == 403:  # presigned GET-only signatures reject HEAD
            r = requests.get(url, timeout=30, stream=True)
        assert r.status_code == 200, f"{r.status_code} {url[:120]}"


# ---------- Restore preview + fire-and-forget apply ----------
class TestRestorePreviewApply:
    def test_targets_and_backups(self, h):
        r = requests.get(f"{API}/db-admin/backups/targets", headers=h, timeout=30)
        assert r.status_code == 200
        targets = r.json()["targets"]
        assert targets
        t = targets[0]
        _STATE["target_id"] = t["id"]
        r2 = requests.get(f"{API}/db-admin/backups/targets/{t['id']}/available-restores", headers=h, timeout=60)
        assert r2.status_code == 200, r2.text
        backups = r2.json()["backups"]
        assert backups
        _STATE["drive_file_id"] = backups[0]["id"]

    def test_restore_preview(self, h):
        tid, fid = _STATE.get("target_id"), _STATE.get("drive_file_id")
        if not (tid and fid):
            pytest.skip("no target/backup")
        r = requests.post(f"{API}/db-admin/backups/targets/{tid}/restore-preview",
                          headers=h, json={"drive_file_id": fid}, timeout=30)
        assert r.status_code == 200, r.text
        pid = r.json()["preview_id"]
        assert pid
        deadline = time.time() + 600
        p = {}
        while time.time() < deadline:
            g = requests.get(f"{API}/db-admin/backups/restore-preview/{pid}", headers=h, timeout=30)
            assert g.status_code == 200, g.text
            p = g.json()
            if p.get("status") in ("ready", "failed"):
                break
            time.sleep(10)
        print("PREVIEW:", p.get("status"), p.get("error"), p.get("totals"), len(p.get("collections") or []))
        assert p.get("status") == "ready", f"preview status={p.get('status')} error={p.get('error')}"
        _STATE["preview_id"] = p["id"]
        _STATE["coll"] = (p.get("collections") or [{}])[0].get("name")

    def test_restore_apply_fire_and_forget(self, h):
        pid, coll = _STATE.get("preview_id"), _STATE.get("coll")
        if not (pid and coll):
            pytest.skip("no ready preview")
        # SAFE payload: single collection + nonexistent doc id => zero writes in prod
        body = {"mode": "recover_deleted", "confirm": "APLICAR", "collections": [coll],
                "document_ids": {coll: ["TEST_nonexistent_doc_id_000"]}}
        t0 = time.time()
        r = requests.post(f"{API}/db-admin/backups/restore-preview/{pid}/apply", headers=h, json=body, timeout=30)
        elapsed = time.time() - t0
        print("APPLY resp:", r.status_code, r.text[:300], f"{elapsed:.2f}s")
        assert r.status_code in (200, 202), r.text
        assert r.json().get("started") is True
        assert elapsed < 10
        deadline = time.time() + 600
        p = {}
        while time.time() < deadline:
            p = requests.get(f"{API}/db-admin/backups/restore-preview/{pid}", headers=h, timeout=30).json()
            if p.get("apply_status") in ("completed", "failed"):
                break
            time.sleep(10)
        print("APPLY final:", p.get("apply_status"), p.get("apply_error"), p.get("apply_result"))
        assert p.get("apply_status") == "completed", p.get("apply_error")

    def test_apply_bad_confirm(self, h):
        pid = _STATE.get("preview_id") or "nonexistent"
        r = requests.post(f"{API}/db-admin/backups/restore-preview/{pid}/apply", headers=h,
                          json={"mode": "recover_deleted", "confirm": "nope"}, timeout=30)
        assert r.status_code == 400
