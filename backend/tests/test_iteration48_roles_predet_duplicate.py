"""Iteration 48 — Backend tests for roles predeterminados guard + duplicate endpoint.

Scope (see review_request):
  1. PUT /api/v1/roles/{id} — 403 for admin_empresa on es_predeterminado
  2. DELETE /api/v1/roles/{id} — 403 for admin_empresa on es_predeterminado
  3. NEW POST /api/v1/roles/{id}/duplicate — cross-cases
  4. Regression on system roles (es_sistema) and normal create.
"""
from __future__ import annotations

import os
import pytest
import requests


BASE_URL = os.environ.get("EXPO_PUBLIC_BACKEND_URL", "").rstrip("/")
if not BASE_URL:
    # Fallback for internal test if the env var is missing (should not happen)
    BASE_URL = "http://localhost:8001"

API = f"{BASE_URL}/api/v1"

# -------- Credentials from /app/memory/test_credentials.md --------
SUPER_ADMIN = {
    "tenant_code": "sentinelx-app",
    "email": "hnavarro@sentinelx-app.com",
    "password": "Admin123",
}
ADMIN_EMPRESA = {
    "tenant_code": "ultraseguridad",
    "email": "admin@ultraseguridad.com",
    "password": "Admin123",
}


# ============================================================================
# Fixtures — login + tenant-scoped role listing
# ============================================================================
def _login(creds: dict) -> dict:
    r = requests.post(f"{API}/auth/admin-login", json=creds, timeout=15)
    assert r.status_code == 200, f"Login failed for {creds['email']}: {r.status_code} {r.text}"
    body = r.json()
    return {
        "token": body["access_token"],
        "user": body["user"],
        "empresa": body["empresa"],
    }


@pytest.fixture(scope="module")
def super_admin_ctx():
    return _login(SUPER_ADMIN)


@pytest.fixture(scope="module")
def admin_empresa_ctx():
    return _login(ADMIN_EMPRESA)


def _headers(ctx: dict) -> dict:
    return {
        "Authorization": f"Bearer {ctx['token']}",
        "Content-Type": "application/json",
    }


def _list_roles(ctx: dict) -> list:
    r = requests.get(f"{API}/roles", headers=_headers(ctx), timeout=15)
    assert r.status_code == 200, f"List roles failed: {r.status_code} {r.text}"
    return r.json().get("items", [])


# ============================================================================
# Helpers — locate seeded roles per tenant.
# ============================================================================
@pytest.fixture(scope="module")
def sentinelx_predet_role(super_admin_ctx):
    """A default-flagged role belonging to sentinelx-app tenant."""
    items = _list_roles(super_admin_ctx)
    empresa_id = super_admin_ctx["empresa"]["id"]
    predet = [
        r for r in items
        if r.get("es_predeterminado") is True
        and r.get("empresa_id") == empresa_id
        and r.get("es_sistema") is not True
    ]
    assert predet, "No es_predeterminado role found in sentinelx-app tenant"
    return predet[0]


@pytest.fixture(scope="module")
def sentinelx_system_role(super_admin_ctx):
    items = _list_roles(super_admin_ctx)
    empresa_id = super_admin_ctx["empresa"]["id"]
    sysrole = [
        r for r in items
        if r.get("es_sistema") is True and r.get("empresa_id") == empresa_id
        and r.get("key") == "super_admin"
    ]
    assert sysrole, "super_admin role missing"
    return sysrole[0]


@pytest.fixture(scope="module")
def ultra_predet_role(admin_empresa_ctx):
    """A default-flagged role visible to admin_empresa of ultraseguridad."""
    items = _list_roles(admin_empresa_ctx)
    predet = [
        r for r in items
        if r.get("es_predeterminado") is True and r.get("es_sistema") is not True
    ]
    assert predet, "No es_predeterminado role found in ultraseguridad tenant"
    return predet[0]


# ============================================================================
# Test 1 — admin_empresa NO puede editar predeterminado
# ============================================================================
class TestPredetGuard:
    def test_admin_empresa_cannot_edit_predeterminado(
        self, admin_empresa_ctx, ultra_predet_role
    ):
        rid = ultra_predet_role["id"]
        r = requests.put(
            f"{API}/roles/{rid}",
            headers=_headers(admin_empresa_ctx),
            json={"nombre": "Renamed"},
            timeout=15,
        )
        assert r.status_code == 403, f"Expected 403, got {r.status_code}: {r.text}"
        detail = (r.json().get("detail") or "").lower()
        assert (
            "predeterminado" in detail or "duplíc" in detail or "duplic" in detail
        ), f"Unexpected message: {detail}"

    def test_admin_empresa_cannot_delete_predeterminado(
        self, admin_empresa_ctx, ultra_predet_role
    ):
        rid = ultra_predet_role["id"]
        r = requests.delete(
            f"{API}/roles/{rid}", headers=_headers(admin_empresa_ctx), timeout=15
        )
        assert r.status_code == 403, f"Expected 403, got {r.status_code}: {r.text}"
        detail = (r.json().get("detail") or "").lower()
        assert "predeterminado" in detail or "duplic" in detail, detail


# ============================================================================
# Test 3 — super_admin SÍ puede editar (bypass)
# ============================================================================
class TestSuperAdminBypass:
    def test_super_admin_can_edit_predeterminado(
        self, super_admin_ctx, sentinelx_predet_role
    ):
        rid = sentinelx_predet_role["id"]
        original_desc = sentinelx_predet_role.get("descripcion") or ""
        try:
            r = requests.put(
                f"{API}/roles/{rid}",
                headers=_headers(super_admin_ctx),
                json={"descripcion": "[test iteration 48]"},
                timeout=15,
            )
            assert r.status_code == 200, f"Expected 200, got {r.status_code}: {r.text}"
            body = r.json()
            assert body.get("descripcion") == "[test iteration 48]", body

            # Verify persistence via GET (list)
            items = _list_roles(super_admin_ctx)
            match = next((x for x in items if x.get("id") == rid), None)
            assert match is not None
            assert match["descripcion"] == "[test iteration 48]"
        finally:
            # Restore original description
            requests.put(
                f"{API}/roles/{rid}",
                headers=_headers(super_admin_ctx),
                json={"descripcion": original_desc},
                timeout=15,
            )


# ============================================================================
# Test 4 — Duplicate happy path
# ============================================================================
class TestDuplicateHappyPath:
    def test_duplicate_creates_editable_copy(
        self, admin_empresa_ctx, ultra_predet_role
    ):
        src = ultra_predet_role
        rid = src["id"]
        r = requests.post(
            f"{API}/roles/{rid}/duplicate",
            headers=_headers(admin_empresa_ctx),
            json={},
            timeout=15,
        )
        assert r.status_code == 200, f"Duplicate failed: {r.status_code} {r.text}"
        new_role = r.json()
        try:
            assert new_role.get("nombre", "").endswith("(Copia)"), new_role.get("nombre")
            assert new_role.get("es_sistema") is False
            assert new_role.get("es_predeterminado") is False
            assert isinstance(new_role.get("numero"), int) and new_role["numero"] >= 10
            assert (new_role.get("key") or "").startswith("custom_")
            assert new_role.get("descripcion") == (src.get("descripcion") or "").strip()
        finally:
            requests.delete(
                f"{API}/roles/{new_role['id']}",
                headers=_headers(admin_empresa_ctx),
                timeout=15,
            )


# ============================================================================
# Test 5 — Duplicate del duplicado incrementa sufijo
# ============================================================================
class TestDuplicateSuffixIncrement:
    def test_second_duplicate_gets_incremented_suffix(
        self, admin_empresa_ctx, ultra_predet_role
    ):
        rid = ultra_predet_role["id"]
        r1 = requests.post(
            f"{API}/roles/{rid}/duplicate",
            headers=_headers(admin_empresa_ctx),
            json={},
            timeout=15,
        )
        assert r1.status_code == 200, r1.text
        first = r1.json()
        r2 = requests.post(
            f"{API}/roles/{rid}/duplicate",
            headers=_headers(admin_empresa_ctx),
            json={},
            timeout=15,
        )
        try:
            assert r2.status_code == 200, r2.text
            second = r2.json()
            assert first["nombre"].endswith("(Copia)"), first["nombre"]
            # Second should have "(Copia 2)"
            assert "(Copia 2)" in second["nombre"], f"Expected suffix (Copia 2), got: {second['nombre']}"
            # numero should be different
            assert first["numero"] != second["numero"]
            assert first["key"] != second["key"]
        finally:
            requests.delete(
                f"{API}/roles/{first['id']}", headers=_headers(admin_empresa_ctx), timeout=15
            )
            if r2.status_code == 200:
                requests.delete(
                    f"{API}/roles/{r2.json()['id']}",
                    headers=_headers(admin_empresa_ctx),
                    timeout=15,
                )


# ============================================================================
# Test 6 — Duplicate copia la matriz de permisos
# ============================================================================
class TestDuplicateCopiesPermissions:
    def test_permissions_matrix_copied(self, admin_empresa_ctx, ultra_predet_role):
        src = ultra_predet_role
        src_key = src["key"]

        # Fetch matrix for tenant BEFORE duplicating.
        r_pre = requests.get(
            f"{API}/permisos", headers=_headers(admin_empresa_ctx), timeout=15
        )
        assert r_pre.status_code == 200, r_pre.text
        pre_perms = r_pre.json().get("permisos", {})
        src_perms = pre_perms.get(src_key, {})

        # Duplicate
        r = requests.post(
            f"{API}/roles/{src['id']}/duplicate",
            headers=_headers(admin_empresa_ctx),
            json={},
            timeout=15,
        )
        assert r.status_code == 200, r.text
        new_role = r.json()
        new_key = new_role["key"]

        try:
            # Fetch matrix again
            r_post = requests.get(
                f"{API}/permisos", headers=_headers(admin_empresa_ctx), timeout=15
            )
            assert r_post.status_code == 200
            post_perms = r_post.json().get("permisos", {})
            assert new_key in post_perms, f"New key {new_key} not present in matrix"
            new_perms = post_perms[new_key]
            # Compare the actual permission bits per resource. Both sides
            # should have the same set of resources and equal cell values.
            assert set(new_perms.keys()) == set(src_perms.keys()), (
                f"Resource keys differ: src={set(src_perms.keys())} "
                f"new={set(new_perms.keys())}"
            )
            for res_key, cell in src_perms.items():
                assert new_perms.get(res_key) == cell, (
                    f"Mismatch on resource {res_key}: src={cell} new={new_perms.get(res_key)}"
                )
        finally:
            requests.delete(
                f"{API}/roles/{new_role['id']}",
                headers=_headers(admin_empresa_ctx),
                timeout=15,
            )


# ============================================================================
# Test 7 — Duplicate del sistema (super_admin) debería funcionar
# ============================================================================
class TestDuplicateSystemRole:
    def test_super_admin_can_duplicate_system_role(
        self, super_admin_ctx, sentinelx_system_role
    ):
        rid = sentinelx_system_role["id"]
        r = requests.post(
            f"{API}/roles/{rid}/duplicate",
            headers=_headers(super_admin_ctx),
            json={},
            timeout=15,
        )
        assert r.status_code == 200, f"Expected 200, got {r.status_code}: {r.text}"
        new_role = r.json()
        try:
            assert new_role.get("es_sistema") is False
            assert new_role.get("es_predeterminado") is False
            assert new_role.get("nombre", "").endswith("(Copia)") or "(Copia" in new_role.get("nombre", "")
            assert (new_role.get("key") or "").startswith("custom_")
        finally:
            requests.delete(
                f"{API}/roles/{new_role['id']}",
                headers=_headers(super_admin_ctx),
                timeout=15,
            )


# ============================================================================
# Test 8 — Regresión: sistema sigue bloqueado en PUT / DELETE incluso para super_admin
# ============================================================================
class TestSystemRoleImmutable:
    def test_super_admin_cannot_edit_system_role(
        self, super_admin_ctx, sentinelx_system_role
    ):
        rid = sentinelx_system_role["id"]
        r = requests.put(
            f"{API}/roles/{rid}",
            headers=_headers(super_admin_ctx),
            json={"descripcion": "hack"},
            timeout=15,
        )
        assert r.status_code == 403, f"Expected 403, got {r.status_code}: {r.text}"
        detail = (r.json().get("detail") or "").lower()
        assert "sistema" in detail, detail

    def test_super_admin_cannot_delete_system_role(
        self, super_admin_ctx, sentinelx_system_role
    ):
        rid = sentinelx_system_role["id"]
        r = requests.delete(
            f"{API}/roles/{rid}", headers=_headers(super_admin_ctx), timeout=15
        )
        assert r.status_code == 403, f"Expected 403, got {r.status_code}: {r.text}"
        detail = (r.json().get("detail") or "").lower()
        assert "sistema" in detail, detail


# ============================================================================
# Test 9 — Regresión: crear rol normal sigue funcionando
# ============================================================================
class TestRegressionCreate:
    def test_create_and_delete_custom_role(self, admin_empresa_ctx):
        payload = {
            "nombre": "TEST_Regresion_Iter48",
            "descripcion": "Regresión iteración 48",
        }
        r = requests.post(
            f"{API}/roles",
            headers=_headers(admin_empresa_ctx),
            json=payload,
            timeout=15,
        )
        assert r.status_code == 200, f"Create failed: {r.status_code} {r.text}"
        role = r.json()
        try:
            assert role["nombre"] == payload["nombre"]
            assert role["es_sistema"] is False
            assert role["es_predeterminado"] is False
            assert role["numero"] >= 10
            assert role["key"].startswith("custom_")
        finally:
            d = requests.delete(
                f"{API}/roles/{role['id']}",
                headers=_headers(admin_empresa_ctx),
                timeout=15,
            )
            assert d.status_code == 200, d.text


# ============================================================================
# Test 10 — Regresión: seed de tenants — 4 predeterminados críticos presentes.
# Note: The 4 críticos según el code map to: Oficial (agente_seguridad),
# Supervisor (supervisor), Monitoreo (monitoreo), Cliente (cliente).
# ============================================================================
class TestSeedDefaults:
    CRITICAL_KEYS = {"agente_seguridad", "supervisor", "monitoreo", "cliente"}
    CRITICAL_NAMES = {"Oficial", "Supervisor", "Monitoreo", "Cliente"}

    def test_sentinelx_tenant_has_critical_defaults(self, super_admin_ctx):
        items = _list_roles(super_admin_ctx)
        empresa_id = super_admin_ctx["empresa"]["id"]
        tenant_items = [r for r in items if r.get("empresa_id") == empresa_id]
        found_keys = {
            r["key"] for r in tenant_items
            if r.get("es_predeterminado") is True and r.get("key") in self.CRITICAL_KEYS
        }
        missing = self.CRITICAL_KEYS - found_keys
        assert not missing, (
            f"Missing critical predeterminados in sentinelx-app: {missing}. "
            f"Present: {found_keys}"
        )
        # Also confirm the nombres map correctly
        names = {
            r["nombre"] for r in tenant_items
            if r.get("key") in self.CRITICAL_KEYS
        }
        assert self.CRITICAL_NAMES.issubset(names), (
            f"Expected names {self.CRITICAL_NAMES}, got {names}"
        )
