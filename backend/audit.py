"""Sentinel X — Audit log (Fase 6).
Lightweight, append-only event log. All mutating endpoints should call `audit()`.
Multi-tenant: every event tagged with empresa_id. Super admin can read cross-tenant.
"""
from datetime import datetime, timezone, timedelta
from typing import Any, Dict, Optional

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from motor.motor_asyncio import AsyncIOMotorDatabase

from auth import CurrentUser, get_current_user, require_roles
from permisos_routes import enforce_perm


audit_router = APIRouter(prefix="/api/v1")


def _now() -> datetime:
    return datetime.now(timezone.utc)


async def audit(
    db: AsyncIOMotorDatabase,
    user: CurrentUser,
    action: str,
    resource: str,
    resource_id: Optional[str] = None,
    *,
    user_nombre: Optional[str] = None,
    before: Optional[dict] = None,
    after: Optional[dict] = None,
    ip: Optional[str] = None,
    extra: Optional[dict] = None,
) -> None:
    """Insert one audit event. Never raises (best-effort)."""
    try:
        if not user_nombre:
            u = await db.usuarios.find_one(
                {"id": user.user_id}, {"_id": 0, "nombre": 1}
            )
            user_nombre = (u or {}).get("nombre", "—")
        doc = {
            "empresa_id": user.empresa_id,
            "user_id": user.user_id,
            "user_nombre": user_nombre,
            "role": user.role,
            "action": action,
            "resource": resource,
            "resource_id": resource_id,
            "before": before,
            "after": after,
            "ip": ip,
            "extra": extra,
            "ts": _now(),
        }
        await db.audit_log.insert_one(doc)
    except Exception as e:
        # Never block business flow due to audit failure
        import logging
        logging.warning(f"audit() failed: {e}")


async def audit_anonymous(
    db: AsyncIOMotorDatabase,
    empresa_id: Optional[str],
    action: str,
    resource: str,
    *,
    user_nombre: str = "(anónimo)",
    ip: Optional[str] = None,
    extra: Optional[dict] = None,
) -> None:
    """Audit events with no authenticated user yet (login attempt, etc.)."""
    try:
        doc = {
            "empresa_id": empresa_id,
            "user_id": None,
            "user_nombre": user_nombre,
            "role": None,
            "action": action,
            "resource": resource,
            "resource_id": None,
            "before": None,
            "after": None,
            "ip": ip,
            "extra": extra,
            "ts": _now(),
        }
        await db.audit_log.insert_one(doc)
    except Exception as e:
        import logging
        logging.warning(f"audit_anonymous() failed: {e}")


# ---------------- API ----------------
@audit_router.get("/audit")
async def list_audit(
    request: Request,
    action: Optional[str] = Query(None),
    resource: Optional[str] = Query(None),
    user_id: Optional[str] = Query(None),
    days: int = Query(7, ge=1, le=180),
    limit: int = Query(200, ge=1, le=1000),
    user: CurrentUser = Depends(get_current_user),
) -> Dict[str, Any]:
    await enforce_perm(request.app.state.db, user, "auditoria", "view")
    db = request.app.state.db
    q: Dict[str, Any] = {}
    if user.role != "super_admin":
        q["empresa_id"] = user.empresa_id
    cutoff = _now() - timedelta(days=days)
    q["ts"] = {"$gte": cutoff}
    if action:
        q["action"] = action
    if resource:
        q["resource"] = resource
    if user_id:
        q["user_id"] = user_id
    cursor = db.audit_log.find(q, {"_id": 0}).sort("ts", -1).limit(limit)
    items = [doc async for doc in cursor]
    return {"count": len(items), "items": items}


@audit_router.get("/audit/summary")
async def audit_summary(
    request: Request,
    days: int = Query(7, ge=1, le=90),
    user: CurrentUser = Depends(get_current_user),
) -> Dict[str, Any]:
    await enforce_perm(request.app.state.db, user, "auditoria", "view")
    db = request.app.state.db
    cutoff = _now() - timedelta(days=days)
    match: Dict[str, Any] = {"ts": {"$gte": cutoff}}
    if user.role != "super_admin":
        match["empresa_id"] = user.empresa_id
    pipeline = [
        {"$match": match},
        {"$group": {
            "_id": {"action": "$action", "resource": "$resource"},
            "count": {"$sum": 1},
        }},
        {"$sort": {"count": -1}},
    ]
    items = [doc async for doc in db.audit_log.aggregate(pipeline)]
    total = sum(i["count"] for i in items)
    return {"total": total, "days": days, "breakdown": [
        {"action": i["_id"]["action"], "resource": i["_id"]["resource"], "count": i["count"]}
        for i in items
    ]}
