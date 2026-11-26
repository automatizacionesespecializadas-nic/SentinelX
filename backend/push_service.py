"""
push_service.py — Iter 58
Emergent Managed Push relay (SuprSend passthrough).

CRITICAL:
- NEVER edit EMERGENT_PUSH_KEY in .env (deployer substituye `placeholder`
  por el valor real en build time).
- send_push() nunca debe bloquear al caller (wrap try/except en la llamada).
- Usamos `getDevicePushTokenAsync` nativo (FCM/APNs) — NO Expo Push API.
"""
from __future__ import annotations

import asyncio
import logging
import os
from typing import Optional

import httpx
from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel

logger = logging.getLogger("push")

PUSH_BASE_URL = "https://integrations.emergentagent.com"
PUSH_KEY = os.environ.get("EMERGENT_PUSH_KEY", "placeholder")

# httpx shared client (reusa conexiones, 10s timeout)
_client = httpx.AsyncClient(
    base_url=PUSH_BASE_URL,
    headers={"X-Push-Key": PUSH_KEY},
    timeout=10.0,
)

push_router = APIRouter(prefix="/api")


class RegisterPushBody(BaseModel):
    user_id: str
    platform: str          # "android" | "ios"
    device_token: str


@push_router.post("/register-push", status_code=201)
async def register_push(body: RegisterPushBody, request: Request):
    """Registra device token en Emergent Push + guarda referencia local."""
    # 1. Upstream registration
    try:
        resp = await _client.post("/api/v1/push/users/register", json=body.model_dump())
    except httpx.RequestError as e:
        logger.warning(f"[push] register upstream err: {e}")
        raise HTTPException(502, "Push provider unavailable")
    if resp.status_code == 401:
        raise HTTPException(500, "EMERGENT_PUSH_KEY missing or invalid")
    if resp.status_code >= 500:
        raise HTTPException(502, "Push provider unavailable")
    resp.raise_for_status()

    # 2. Guardar token localmente (para auditoría / debug / email fallback)
    try:
        db = request.app.state.db
        await db.push_tokens.update_one(
            {"user_id": body.user_id, "device_token": body.device_token},
            {"$set": {
                "user_id": body.user_id,
                "platform": body.platform,
                "device_token": body.device_token,
                "updated_at": _now_iso(),
            }, "$setOnInsert": {"created_at": _now_iso()}},
            upsert=True,
        )
    except Exception as e:
        logger.warning(f"[push] local token upsert failed (non-blocking): {e}")

    return {"status": "registered"}


def _now_iso() -> str:
    from datetime import datetime, timezone
    return datetime.now(timezone.utc).isoformat()


async def send_push(
    recipients: list[str],
    data: dict,
    idempotency_key: Optional[str] = None,
    _attempt: int = 0,
) -> None:
    """Envía push a lista de user_ids via SuprSend passthrough.
    data: {title, message, action_url?, channel_id?, sound?, ...}
    Max 100 recipients per call — chunk larger audiences."""
    if not recipients:
        return
    if len(recipients) > 100:
        # Chunk silently para no bloquear al caller
        for i in range(0, len(recipients), 100):
            await send_push(recipients[i:i+100], data, idempotency_key, _attempt)
        return
    if "title" not in data or "message" not in data:
        raise ValueError("push data must include title and message")

    payload: dict = {"recipients": recipients, "data": data}
    if idempotency_key:
        payload["$idempotency_key"] = idempotency_key

    try:
        resp = await _client.post("/api/v1/push/trigger", json=payload)
    except httpx.RequestError as e:
        logger.warning(f"[push] trigger req err: {e}")
        return

    if resp.status_code == 401:
        logger.error("[push] EMERGENT_PUSH_KEY missing/invalid")
        return

    body = {}
    try:
        if resp.headers.get("content-type", "").startswith("application/json"):
            body = resp.json()
    except Exception:
        body = {}
    code = body.get("code", "")

    # idempotency_key_in_progress → retry misma key hasta 3 veces
    if code == "idempotency_key_in_progress" and idempotency_key and _attempt < 3:
        await asyncio.sleep(3)
        return await send_push(recipients, data, idempotency_key=idempotency_key, _attempt=_attempt + 1)

    # Billing: log, no retry
    if code in ("insufficient_credits", "integration_disabled", "daily_limit_reached"):
        logger.warning(f"[push] paused: {code} ({resp.status_code}): {body.get('message','')}")
        return

    if resp.status_code >= 500:
        logger.warning(f"[push] provider 5xx: {resp.status_code}")
        return

    if resp.status_code >= 400:
        logger.warning(f"[push] trigger failed {resp.status_code}: {body}")
