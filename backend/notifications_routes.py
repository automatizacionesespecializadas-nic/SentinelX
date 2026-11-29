"""
notifications_routes.py — Iter 58
Endpoints REST para feed + settings de notificaciones.
"""
from __future__ import annotations

from typing import Optional, List
from fastapi import APIRouter, HTTPException, Depends, Request, Body
from pydantic import BaseModel

from auth import get_current_user, CurrentUser
import notifications_service as ns

notif_router = APIRouter(prefix="/api/v1/notifications", tags=["notifications"])


# ========== FEED per-user ==========

@notif_router.get("")
async def list_notifications(
    request: Request,
    user: CurrentUser = Depends(get_current_user),
    limit: int = 50,
    before: Optional[str] = None,
    only_unread: bool = False,
):
    db = request.app.state.db
    items = await ns.list_feed(
        db, user.empresa_id, user.user_id,
        limit=min(limit, 100), before=before, only_unread=only_unread,
    )
    return {"items": items, "count": len(items)}


@notif_router.get("/unread-count")
async def unread_count(
    request: Request, user: CurrentUser = Depends(get_current_user),
):
    db = request.app.state.db
    cnt = await ns.unread_count(db, user.empresa_id, user.user_id)
    return {"unread": cnt}


@notif_router.post("/{notif_id}/read")
async def mark_read(
    notif_id: str, request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    db = request.app.state.db
    ok = await ns.mark_read(db, user.empresa_id, user.user_id, notif_id)
    return {"ok": ok}


@notif_router.post("/read-all")
async def mark_all_read(
    request: Request, user: CurrentUser = Depends(get_current_user),
):
    db = request.app.state.db
    modified = await ns.mark_all_read(db, user.empresa_id, user.user_id)
    return {"modified": modified}


# ========== SETTINGS per-tenant (admin-only) ==========

class SettingsPatch(BaseModel):
    enabled: Optional[bool] = None
    channels: Optional[dict] = None
    vencimiento_anticipacion_dias: Optional[int] = None
    vencimiento_cadencia_dias: Optional[int] = None
    vencimiento_final_dias: Optional[int] = None
    gps_sin_ping_minutos: Optional[int] = None
    gps_roles_permitidos: Optional[List[str]] = None
    offline_cache_dias: Optional[int] = None
    velocidad_max_habilitado: Optional[bool] = None
    velocidad_max_kmh: Optional[int] = None
    targets: Optional[dict] = None


# Whitelist de roles aceptables para compartir GPS — evita que un payload
# arbitrario inserte strings basura en la configuración del tenant.
GPS_ROLES_WHITELIST = {
    "agente_seguridad", "supervisor", "monitoreo", "jefe", "gerente",
    "rrhh", "admin_empresa",
}


def _require_admin(user: CurrentUser) -> None:
    if user.role not in ("super_admin", "admin_empresa"):
        raise HTTPException(403, "Solo administradores")


@notif_router.get("/settings")
async def get_notification_settings(
    request: Request, user: CurrentUser = Depends(get_current_user),
):
    db = request.app.state.db
    return await ns.get_settings(db, user.empresa_id)


@notif_router.put("/settings")
async def update_notification_settings(
    patch: SettingsPatch,
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    _require_admin(user)
    db = request.app.state.db
    clean = {k: v for k, v in patch.model_dump().items() if v is not None}
    # Validar cargos de targets
    if "targets" in clean and isinstance(clean["targets"], dict):
        for tipo, cargos in clean["targets"].items():
            if not isinstance(cargos, list):
                raise HTTPException(400, f"targets.{tipo} debe ser lista")
            for c in cargos:
                if c not in ns.CARGOS_VALIDOS:
                    raise HTTPException(400, f"cargo inválido: {c}")
    # Validar lista de roles GPS — whitelist + guardia siempre presente.
    if "gps_roles_permitidos" in clean:
        raw = clean["gps_roles_permitidos"] or []
        if not isinstance(raw, list):
            raise HTTPException(400, "gps_roles_permitidos debe ser lista")
        invalid = [r for r in raw if r not in GPS_ROLES_WHITELIST]
        if invalid:
            raise HTTPException(400, f"rol GPS inválido: {', '.join(invalid)}")
        # Deduplicamos y garantizamos que guardia esté siempre incluido —
        # es el flujo base del sistema, removerlo rompería a los oficiales.
        normalized = list({*raw, "agente_seguridad"})
        clean["gps_roles_permitidos"] = normalized
    # Validar offline_cache_dias: 1-30 días (rango razonable).
    if "offline_cache_dias" in clean:
        try:
            v = int(clean["offline_cache_dias"])
        except Exception:
            raise HTTPException(400, "offline_cache_dias debe ser número entero")
        if v < 1 or v > 30:
            raise HTTPException(400, "offline_cache_dias debe estar entre 1 y 30")
        clean["offline_cache_dias"] = v
    # Validar umbral de velocidad: 20-200 km/h (fuera de rango = probable error).
    if "velocidad_max_kmh" in clean:
        try:
            v = int(clean["velocidad_max_kmh"])
        except Exception:
            raise HTTPException(400, "velocidad_max_kmh debe ser número entero")
        if v < 20 or v > 200:
            raise HTTPException(400, "velocidad_max_kmh debe estar entre 20 y 200")
        clean["velocidad_max_kmh"] = v
    return await ns.update_settings(db, user.empresa_id, clean)


@notif_router.get("/cargos")
async def list_cargos(user: CurrentUser = Depends(get_current_user)):
    return {"cargos": sorted(ns.CARGOS_VALIDOS)}


# ========== CRON endpoints (protegidos por internal key) ==========

async def _verify_cron(request: Request):
    """Protege endpoints de cron con un secret header.
    En su defecto, requiere header de Authorization con token super_admin."""
    import os
    expected = os.environ.get("CRON_SECRET") or ""
    provided = request.headers.get("X-Cron-Secret") or ""
    if expected and provided == expected:
        return
    # Fallback: super_admin con JWT válido
    auth_hdr = request.headers.get("Authorization") or ""
    if not auth_hdr.startswith("Bearer "):
        raise HTTPException(401, "cron unauthorized")
    token = auth_hdr[7:]
    try:
        from auth import _decode_token  # type: ignore
        payload = _decode_token(token)
        if payload.get("role") != "super_admin":
            raise HTTPException(401, "cron unauthorized")
    except HTTPException:
        raise
    except Exception:
        raise HTTPException(401, "cron unauthorized")


@notif_router.post("/cron/vencimientos")
async def run_cron_vencimientos(request: Request):
    await _verify_cron(request)
    db = request.app.state.db
    counts = await ns.evaluar_vencimientos(db)
    return {"status": "ok", "counts": counts}


@notif_router.post("/cron/gps-sin-ping")
async def run_cron_gps(request: Request):
    await _verify_cron(request)
    db = request.app.state.db
    cnt = await ns.evaluar_gps_sin_ping(db)
    return {"status": "ok", "count": cnt}


@notif_router.post("/cron/rondines-vencidos")
async def run_cron_rondines(request: Request):
    await _verify_cron(request)
    db = request.app.state.db
    cnt = await ns.evaluar_rondines_vencidos(db)
    return {"status": "ok", "count": cnt}


# ========== DEV: trigger manual de un tipo para testing ==========

class TestPayload(BaseModel):
    tipo: str
    title: str
    message: str
    severity: str = "info"


@notif_router.post("/test")
async def test_notification(
    payload: TestPayload,
    request: Request,
    user: CurrentUser = Depends(get_current_user),
):
    """Crea una notif de prueba para el admin actual (sin resolver cargos)."""
    _require_admin(user)
    db = request.app.state.db
    return await ns.create_notification(
        db, user.empresa_id, payload.tipo, payload.title, payload.message,
        recipients=[user.user_id], severity=payload.severity,
    )
