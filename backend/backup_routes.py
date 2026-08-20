"""
SentinelX — Backup Routes (Iter 50)

Endpoints CRUD + operaciones para el panel "Backups" dentro de DB Admin.
Todos los endpoints están bajo /api/v1/db-admin/backups/*
Requieren super_admin.

  GET    /targets                     → lista targets (URI enmascarado)
  POST   /targets                     → crea target (URI cifrado en reposo)
  PUT    /targets/{id}                → actualiza target
  DELETE /targets/{id}                → borra target (soft delete)
  POST   /targets/{id}/test           → prueba conexión con el URI del target
  POST   /targets/{id}/run            → ejecuta backup on-demand
  POST   /run-all                     → ejecuta backup de TODOS los activos
  GET    /status                      → resumen de última corrida de cada target
  GET    /targets/{id}/history        → últimas 30 corridas del target
  GET    /health                      → chequeo Drive + config
"""
from __future__ import annotations

import asyncio
import logging
import os
import re
import uuid
from datetime import datetime, timezone
from typing import Any, Optional

from fastapi import APIRouter, Depends, HTTPException, Request
from motor.motor_asyncio import AsyncIOMotorClient
from pydantic import BaseModel, Field, field_validator

from auth import CurrentUser, require_roles
from backup_service import (
    abort_restore,
    abort_running,
    cleanup_stuck_running,
    decrypt_uri,
    encrypt_uri,
    get_running_process,
    is_restoring,
    is_running,
    list_target_backups_on_drive,
    mask_uri,
    run_all_active,
    run_backup_for_target,
    run_restore_for_target,
    test_drive_access,
)

log = logging.getLogger("sentinelx.backup.routes")

backup_router = APIRouter(prefix="/api/v1/db-admin/backups", tags=["backups"])

SLUG_RE = re.compile(r"^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$")


# ═══════════════════════════════════════════════════════════════════
# Schemas
# ═══════════════════════════════════════════════════════════════════
class TargetCreate(BaseModel):
    name: str = Field(..., description="Slug alfanumérico, se usa como prefijo del archivo.")
    display_name: str = Field(..., min_length=1, max_length=100)
    mongo_uri: str = Field(..., min_length=10, max_length=800)
    app_url: Optional[str] = Field(
        default=None, max_length=500,
        description="URL de la app relacionada (opcional, para referencia rápida).",
    )
    active: bool = True

    @field_validator("name")
    @classmethod
    def _slug_ok(cls, v: str) -> str:
        v = v.strip().lower()
        if not SLUG_RE.match(v):
            raise ValueError(
                "name debe ser slug alfanumérico en minúsculas (3-32 chars, permite '-')."
            )
        return v

    @field_validator("mongo_uri")
    @classmethod
    def _uri_ok(cls, v: str) -> str:
        v = v.strip()
        if not (v.startswith("mongodb://") or v.startswith("mongodb+srv://")):
            raise ValueError("mongo_uri debe empezar con mongodb:// o mongodb+srv://")
        return v

    @field_validator("app_url")
    @classmethod
    def _app_url_ok(cls, v: Optional[str]) -> Optional[str]:
        if v is None:
            return v
        v = v.strip()
        if not v:
            return None
        if not (v.startswith("http://") or v.startswith("https://")):
            raise ValueError("app_url debe empezar con http:// o https://")
        return v


class TargetUpdate(BaseModel):
    display_name: Optional[str] = Field(None, min_length=1, max_length=100)
    mongo_uri: Optional[str] = Field(None, min_length=10, max_length=800)
    app_url: Optional[str] = Field(default=None, max_length=500)
    active: Optional[bool] = None

    @field_validator("mongo_uri")
    @classmethod
    def _uri_ok(cls, v: Optional[str]) -> Optional[str]:
        if v is None:
            return v
        v = v.strip()
        if not (v.startswith("mongodb://") or v.startswith("mongodb+srv://")):
            raise ValueError("mongo_uri debe empezar con mongodb:// o mongodb+srv://")
        return v

    @field_validator("app_url")
    @classmethod
    def _app_url_ok(cls, v: Optional[str]) -> Optional[str]:
        if v is None:
            return v
        v = v.strip()
        if not v:
            return None
        if not (v.startswith("http://") or v.startswith("https://")):
            raise ValueError("app_url debe empezar con http:// o https://")
        return v


# ═══════════════════════════════════════════════════════════════════
# Helpers
# ═══════════════════════════════════════════════════════════════════
def _serialize_target(t: dict) -> dict:
    """Convierte un doc de MongoDB a JSON safe con URI enmascarado."""
    if not t:
        return {}
    try:
        plain = decrypt_uri(t.get("mongo_uri_encrypted", ""))
        masked = mask_uri(plain)
    except Exception:
        masked = "•••••"
    tid = t.get("id")
    return {
        "id": tid,
        "name": t.get("name"),
        "display_name": t.get("display_name"),
        "mongo_uri_masked": masked,
        "app_url": t.get("app_url"),
        "active": bool(t.get("active", True)),
        "last_run_status": t.get("last_run_status"),
        "last_run_at": _iso(t.get("last_run_at")),
        "last_run_size_bytes": t.get("last_run_size_bytes"),
        "last_run_duration_ms": t.get("last_run_duration_ms"),
        "last_run_error": t.get("last_run_error"),
        "last_run_file_name": t.get("last_run_file_name"),
        "last_run_remote_file_id": t.get("last_run_remote_file_id"),
        "created_at": _iso(t.get("created_at")),
        "updated_at": _iso(t.get("updated_at")),
        "created_by": t.get("created_by"),
        # Iter 50.8 — refleja si hay un proceso mongodump ACTIVO ahora mismo
        "is_running_now": is_running(tid) if tid else False,
        # Iter 51 — refleja si hay un mongorestore ACTIVO ahora mismo
        "is_restoring_now": is_restoring(tid) if tid else False,
    }


def _iso(v: Any) -> Optional[str]:
    if v is None:
        return None
    if isinstance(v, datetime):
        return v.isoformat()
    return str(v)


async def _test_uri(uri: str, timeout_ms: int = 2500) -> dict:
    """
    Prueba una conexión Mongo con timeout DURO absoluto usando asyncio.wait_for.

    Iter 50.3 — timeout absoluto de 6s. Pymongo/Motor puede tardar más si
    hay múltiples shards en el URI (cada uno con su propio connectTimeoutMS),
    así que envolvemos toda la operación en `asyncio.wait_for` para
    garantizar que responde ANTES de que el ingress corte la petición
    (Emergent tiene ~30s de ingress timeout pero mejor no llegar).
    """
    async def _do_test() -> dict:
        client: AsyncIOMotorClient = AsyncIOMotorClient(
            uri,
            serverSelectionTimeoutMS=timeout_ms,
            connectTimeoutMS=timeout_ms,
            socketTimeoutMS=timeout_ms,
        )
        try:
            info = await client.admin.command("ping")
            dbs = await client.list_database_names()
            host = (client.address or ("unknown", 0))[0]
            return {"ok": True, "ping": info, "host": host, "dbs": dbs}
        finally:
            client.close()

    try:
        # Hard cap absoluto: 3s. El ingress de la preview URL corta
        # peticiones que tardan mucho — con 3s garantizamos que el usuario
        # ve la respuesta antes de que el navegador lance "Failed to fetch".
        return await asyncio.wait_for(_do_test(), timeout=2.5)
    except asyncio.TimeoutError:
        return {
            "ok": False,
            "error": (
                "Timeout tras 2.5 segundos. La IP de este servidor NO está "
                "en el allowlist de Atlas Network Access. En cloud.mongodb.com "
                "→ Network Access → Add IP Address → Allow Access from Anywhere "
                "(0.0.0.0/0), guarda y vuelve a probar en 60s."
            ),
        }
    except Exception as e:
        raw = str(e)
        hint = ""
        if "No replica set members found" in raw or "ServerSelectionTimeout" in raw:
            hint = (
                " · Probable causa: la IP de este pod NO está en el allowlist "
                "de Atlas Network Access."
            )
        elif "Authentication failed" in raw or "auth failed" in raw:
            hint = " · Usuario o password incorrectos en el URI."
        elif "getaddrinfo" in raw or "Name or service not known" in raw:
            hint = " · El hostname del cluster no resuelve por DNS."
        return {"ok": False, "error": (raw[:300] + hint)[:500]}


# ═══════════════════════════════════════════════════════════════════
# CRUD Targets
# ═══════════════════════════════════════════════════════════════════
@backup_router.get("/targets")
async def list_targets(
    request: Request,
    user: CurrentUser = Depends(require_roles("super_admin")),
) -> dict:
    db = request.app.state.db
    docs = await db.backup_targets.find(
        {"deleted_at": None}
    ).sort([("name", 1)]).to_list(length=500)
    return {"targets": [_serialize_target(d) for d in docs], "total": len(docs)}


@backup_router.post("/targets", status_code=201)
async def create_target(
    body: TargetCreate,
    request: Request,
    user: CurrentUser = Depends(require_roles("super_admin")),
) -> dict:
    db = request.app.state.db
    existing = await db.backup_targets.find_one(
        {"name": body.name, "deleted_at": None}
    )
    if existing:
        raise HTTPException(status_code=409, detail=f"Ya existe un target con name '{body.name}'")

    now = datetime.now(timezone.utc)
    doc = {
        "id": str(uuid.uuid4()),
        "name": body.name,
        "display_name": body.display_name,
        "mongo_uri_encrypted": encrypt_uri(body.mongo_uri),
        "app_url": body.app_url,
        "active": body.active,
        "last_run_status": "never",
        "last_run_at": None,
        "last_run_size_bytes": None,
        "last_run_duration_ms": None,
        "last_run_error": None,
        "last_run_file_name": None,
        "last_run_remote_file_id": None,
        "created_at": now,
        "updated_at": now,
        "created_by": user.user_id,
        "deleted_at": None,
    }
    await db.backup_targets.insert_one(doc)
    return _serialize_target(doc)


@backup_router.put("/targets/{target_id}")
async def update_target(
    target_id: str,
    body: TargetUpdate,
    request: Request,
    user: CurrentUser = Depends(require_roles("super_admin")),
) -> dict:
    db = request.app.state.db
    t = await db.backup_targets.find_one({"id": target_id, "deleted_at": None})
    if not t:
        raise HTTPException(status_code=404, detail="Target no encontrado")

    updates: dict = {"updated_at": datetime.now(timezone.utc)}
    if body.display_name is not None:
        updates["display_name"] = body.display_name
    if body.active is not None:
        updates["active"] = body.active
    if body.mongo_uri is not None:
        updates["mongo_uri_encrypted"] = encrypt_uri(body.mongo_uri)
    if body.app_url is not None:
        updates["app_url"] = body.app_url if body.app_url else None

    await db.backup_targets.update_one({"id": target_id}, {"$set": updates})
    t = await db.backup_targets.find_one({"id": target_id})
    return _serialize_target(t)


@backup_router.delete("/targets/{target_id}", status_code=204)
async def delete_target(
    target_id: str,
    request: Request,
    user: CurrentUser = Depends(require_roles("super_admin")),
):
    db = request.app.state.db
    res = await db.backup_targets.update_one(
        {"id": target_id, "deleted_at": None},
        {"$set": {"deleted_at": datetime.now(timezone.utc), "active": False}},
    )
    if res.matched_count == 0:
        raise HTTPException(status_code=404, detail="Target no encontrado")


# ═══════════════════════════════════════════════════════════════════
# Operaciones
# ═══════════════════════════════════════════════════════════════════
@backup_router.post("/targets/{target_id}/test")
async def test_target(
    target_id: str,
    request: Request,
    user: CurrentUser = Depends(require_roles("super_admin")),
) -> dict:
    db = request.app.state.db
    t = await db.backup_targets.find_one({"id": target_id, "deleted_at": None})
    if not t:
        raise HTTPException(status_code=404, detail="Target no encontrado")
    uri = decrypt_uri(t["mongo_uri_encrypted"])
    return await _test_uri(uri)


class UriTestBody(BaseModel):
    mongo_uri: str


@backup_router.post("/test-uri")
async def test_uri_direct(
    body: UriTestBody,
    user: CurrentUser = Depends(require_roles("super_admin")),
) -> dict:
    """
    Prueba una URI arbitraria (antes de crear el target).
    No la guarda, solo hace ping.
    """
    return await _test_uri(body.mongo_uri)


@backup_router.post("/targets/{target_id}/run")
async def run_target(
    target_id: str,
    request: Request,
    user: CurrentUser = Depends(require_roles("super_admin")),
) -> dict:
    """
    Iter 50.9 — Fire-and-forget: dispara el backup en un task asíncrono
    y retorna inmediatamente (< 100 ms).

    Antes era síncrono al request: si el mongodump + upload duraban más
    que el timeout del cliente HTTP (15 s en `client.ts`), el frontend
    mostraba "Sin respuesta del servidor" aunque el backup se completara
    exitosamente. La UI ahora hace auto-refresh cada 5 s vía
    `loadTargets()` para reflejar el progreso.

    Guardrails:
      - 409 si ya hay un backup corriendo para el mismo target.
      - Marca el target como `running` de forma optimista en la MISMA
        transacción de la respuesta, así el próximo auto-refresh ya lo
        ve como en curso.
      - El task es "shielded" de la cancelación del request HTTP: no se
        cancela cuando el cliente cierra la conexión.
    """
    db = request.app.state.db
    t = await db.backup_targets.find_one({"id": target_id, "deleted_at": None})
    if not t:
        raise HTTPException(status_code=404, detail="Target no encontrado")

    if is_running(target_id):
        raise HTTPException(
            status_code=409,
            detail="Ya hay un backup en curso para este target.",
        )

    # Marca optimista para que el UI vea "running" al instante en el
    # próximo poll, sin depender de que el task haya empezado el UPDATE.
    now = datetime.now(timezone.utc)
    await db.backup_targets.update_one(
        {"id": target_id},
        {
            "$set": {
                "last_run_status": "running",
                "last_run_at": now,
                "last_run_error": None,
                "updated_at": now,
            }
        },
    )

    async def _bg_run() -> None:
        try:
            await run_backup_for_target(db, t)
        except Exception:  # noqa: BLE001
            # run_backup_for_target ya loggea internamente; aquí sólo
            # nos protegemos de que un raise mate el task loop.
            pass

    # asyncio.shield() prevendría la cancelación al cerrar la conexión,
    # pero create_task() ya se ejecuta en el event loop principal
    # independientemente del request lifecycle.
    asyncio.create_task(_bg_run(), name=f"backup:{target_id}")

    return {
        "started": True,
        "target_id": target_id,
        "slug": t.get("name"),
        "message": "Backup iniciado en background. Auto-refresh en 5 s.",
    }


@backup_router.post("/targets/{target_id}/abort")
async def abort_target(
    target_id: str,
    request: Request,
    user: CurrentUser = Depends(require_roles("super_admin")),
) -> dict:
    """
    Iter 50.8 — Aborta el backup en curso para un target.
    Envía SIGTERM al mongodump y espera hasta 5s; si no muere, SIGKILL.
    """
    db = request.app.state.db
    t = await db.backup_targets.find_one({"id": target_id, "deleted_at": None})
    if not t:
        raise HTTPException(status_code=404, detail="Target no encontrado")

    was_running = is_running(target_id)
    killed = await abort_running(target_id)

    if not was_running and not killed:
        # No había proceso vivo. Si el target está marcado 'running' en la
        # DB (posible zombie de un pod restart), lo reseteamos igual.
        if t.get("last_run_status") == "running":
            await db.backup_targets.update_one(
                {"id": target_id},
                {
                    "$set": {
                        "last_run_status": "aborted",
                        "last_run_error": (
                            "Marcado como abortado desde la UI (no había "
                            "proceso activo, probablemente zombie de un "
                            "restart anterior)."
                        ),
                        "updated_at": datetime.now(timezone.utc),
                    }
                },
            )
            return {"aborted": True, "was_running": False, "note": "zombie reset"}
        return {"aborted": False, "was_running": False, "note": "no había proceso corriendo"}

    return {"aborted": killed, "was_running": True}


@backup_router.post("/reset-stuck")
async def reset_stuck(
    request: Request,
    user: CurrentUser = Depends(require_roles("super_admin")),
) -> dict:
    """
    Iter 50.8 — Fuerza reset de todos los targets marcados 'running' que no
    tienen proceso vivo. Útil como escape hatch si algo quedó colgado.
    """
    db = request.app.state.db
    count = await cleanup_stuck_running(db)
    return {"reset_count": count}


# ═══════════════════════════════════════════════════════════════════
# Restore (Iter 51)
# ═══════════════════════════════════════════════════════════════════
class RestoreRequest(BaseModel):
    drive_file_id: str = Field(..., min_length=10, max_length=200)
    drop: bool = Field(
        default=False,
        description=(
            "Si es True, mongorestore ejecuta con --drop: borra cada "
            "colección antes de restaurar (reemplazo total). Si es False, "
            "hace merge: los docs con _id duplicado se saltan silenciosamente."
        ),
    )
    confirm: str = Field(
        default="",
        description="Debe ser 'RESTAURAR' para confirmar la operación destructiva.",
    )


@backup_router.get("/targets/{target_id}/available-restores")
async def list_available_restores(
    target_id: str,
    request: Request,
    user: CurrentUser = Depends(require_roles("super_admin")),
) -> dict:
    """
    Iter 51 — Lista los archives .archive.gz en Drive disponibles para
    restaurar este target. Ordenados por fecha DESC (más reciente primero).

    Iter 54.1 — Fallback contra eventual consistency de Drive: si el
    listing viene vacío PERO el target tiene `last_run_status=success`
    con `remote_file_id`, hacemos un `files.get()` explícito y lo
    añadimos manualmente. Esto arregla el bug "lista vacía justo tras
    backup exitoso" que veíamos en producción.
    """
    db = request.app.state.db
    t = await db.backup_targets.find_one({"id": target_id, "deleted_at": None})
    if not t:
        raise HTTPException(status_code=404, detail="Target no encontrado")
    try:
        # to_thread para no bloquear el event loop en la llamada síncrona a Drive
        import asyncio as _a
        files = await _a.to_thread(list_target_backups_on_drive, t["name"], 60)

        # Iter 54.1 — Fallback: si el listing viene vacío o no incluye el
        # último backup exitoso conocido, intentar recuperarlo por ID directo.
        known_rid = t.get("last_run_remote_file_id")
        known_status = t.get("last_run_status")
        listed_ids = {f["id"] for f in files}
        if (
            known_rid
            and known_status == "success"
            and known_rid not in listed_ids
        ):
            log.info(
                "available-restores[%s]: último backup %s NO está en listing; "
                "intentando fetch directo",
                t["name"], known_rid[:10],
            )
            try:
                from backup_service import _drive, _drive_call_with_retry

                def _get_file():
                    svc = _drive()
                    return svc.files().get(
                        fileId=known_rid,
                        fields="id,name,size,createdTime,mimeType",
                        supportsAllDrives=True,
                    ).execute()

                fmeta = await _a.to_thread(
                    _drive_call_with_retry, _get_file, "get_known_file",
                )
                if fmeta and (fmeta.get("name") or "").endswith(".archive.gz"):
                    files.insert(0, {
                        "id": fmeta["id"],
                        "name": fmeta["name"],
                        "size": int(fmeta.get("size") or t.get("last_run_size_bytes") or 0),
                        "createdTime": fmeta.get("createdTime"),
                    })
                    log.info(
                        "available-restores[%s]: fallback ADD %s exitoso",
                        t["name"], known_rid[:10],
                    )
            except Exception as fe:
                log.warning(
                    "available-restores[%s]: fallback fetch falló: %s",
                    t["name"], fe,
                )

        return {"target_id": target_id, "slug": t["name"], "backups": files}
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"No se pudo listar backups en Drive: {e}")


@backup_router.post("/targets/{target_id}/restore")
async def restore_target(
    target_id: str,
    body: RestoreRequest,
    request: Request,
    user: CurrentUser = Depends(require_roles("super_admin")),
) -> dict:
    """
    Iter 51 — Restore fire-and-forget de un target desde un archivo de Drive.

    Guardrails:
      - Requiere `confirm == "RESTAURAR"` (case-sensitive).
      - 409 si ya hay un backup O un restore corriendo para el target.
      - Fire-and-forget: retorna 202-like con {started:true} en < 200 ms.
        El estado se refleja en `is_restoring_now` y via GET /restores.
    """
    if body.confirm != "RESTAURAR":
        raise HTTPException(
            status_code=400,
            detail="Debe escribir exactamente 'RESTAURAR' para confirmar.",
        )

    db = request.app.state.db
    t = await db.backup_targets.find_one({"id": target_id, "deleted_at": None})
    if not t:
        raise HTTPException(status_code=404, detail="Target no encontrado")

    if is_running(target_id):
        raise HTTPException(
            status_code=409,
            detail="Hay un backup en curso para este target. Espera o abórtalo.",
        )
    if is_restoring(target_id):
        raise HTTPException(
            status_code=409,
            detail="Ya hay un restore en curso para este target.",
        )

    admin_user_id = getattr(user, "user_id", "unknown")

    async def _bg_restore() -> None:
        try:
            await run_restore_for_target(
                db, t, body.drive_file_id, body.drop, admin_user_id=admin_user_id
            )
        except Exception:
            pass

    import asyncio as _a
    _a.create_task(_bg_restore(), name=f"restore:{target_id}")

    return {
        "started": True,
        "target_id": target_id,
        "slug": t.get("name"),
        "drive_file_id": body.drive_file_id,
        "drop": body.drop,
        "message": "Restore iniciado en background. Auto-refresh en 5 s.",
    }


@backup_router.post("/targets/{target_id}/restore/abort")
async def abort_restore_endpoint(
    target_id: str,
    request: Request,
    user: CurrentUser = Depends(require_roles("super_admin")),
) -> dict:
    """Iter 51 — Aborta un mongorestore en curso."""
    db = request.app.state.db
    t = await db.backup_targets.find_one({"id": target_id, "deleted_at": None})
    if not t:
        raise HTTPException(status_code=404, detail="Target no encontrado")
    was_running = is_restoring(target_id)
    killed = await abort_restore(target_id)
    return {"aborted": killed, "was_running": was_running}


@backup_router.get("/targets/{target_id}/restores")
async def list_target_restores(
    target_id: str,
    request: Request,
    user: CurrentUser = Depends(require_roles("super_admin")),
    limit: int = 30,
) -> dict:
    """Iter 51 — Historial de restores para este target."""
    db = request.app.state.db
    limit = max(1, min(limit, 100))
    cur = (
        db.backup_restores.find({"target_id": target_id}, {"_id": 0})
        .sort("started_at", -1)
        .limit(limit)
    )
    restores = await cur.to_list(length=limit)
    # Serializa datetimes
    for r in restores:
        for k in ("started_at", "finished_at"):
            if r.get(k):
                r[k] = r[k].isoformat() if hasattr(r[k], "isoformat") else r[k]
    return {
        "target_id": target_id,
        "restores": restores,
        "is_restoring_now": is_restoring(target_id),
    }


# ═══════════════════════════════════════════════════════════════════
# Iter 53 — Diff-Preview Restore
# ═══════════════════════════════════════════════════════════════════
class PreviewCreateRequest(BaseModel):
    drive_file_id: str = Field(..., min_length=10, max_length=200)


class PreviewApplyRequest(BaseModel):
    mode: str = Field(
        ...,
        description=(
            "recover_deleted | apply_modifications | delete_extras | both | all_safe. "
            "recover_deleted inserta docs que faltan en prod. "
            "apply_modifications hace replace_one de docs modificados. "
            "delete_extras BORRA docs que están en prod pero no en backup "
            "(PELIGROSO, requiere document_ids). "
            "both = recover_deleted + apply_modifications. "
            "all_safe = both (idem, alias)."
        ),
    )
    collections: Optional[list[str]] = Field(
        default=None,
        description="Subset de colecciones a aplicar. Si es null, todas.",
    )
    document_ids: Optional[dict[str, list[Any]]] = Field(
        default=None,
        description=(
            "Iter 54 — Selección granular por doc: "
            "{'coll1': [id1, id2], 'coll2': [id3]}. "
            "Si es null, procesa TODOS los docs de la categoría en cada colección."
        ),
    )
    confirm: str = Field(
        default="",
        description=(
            "Confirmación textual. Modos no destructivos: 'APLICAR'. "
            "delete_extras: requiere 'BORRAR' + confirmación doble."
        ),
    )
    confirm_delete: str = Field(
        default="",
        description=(
            "Iter 54 — Segunda confirmación SOLO para delete_extras: "
            "debe ser 'CONFIRMO BORRAR'."
        ),
    )


def _serialize_preview(p: dict) -> dict:
    """Convierte datetimes a ISO string para el response."""
    out = dict(p)
    for k in ("created_at", "expires_at", "applied_at", "cleaned_up_at"):
        v = out.get(k)
        if hasattr(v, "isoformat"):
            out[k] = v.isoformat()
    return out


@backup_router.post("/targets/{target_id}/restore-preview")
async def create_restore_preview(
    target_id: str,
    body: PreviewCreateRequest,
    request: Request,
    user: CurrentUser = Depends(require_roles("super_admin")),
) -> dict:
    """
    Iter 53 — Analiza un backup vs producción y retorna diff resumen.

    Fire-and-forget: la operación puede tomar minutos (descarga + mongorestore
    a local + diff). Retorna preview_id inmediatamente y el resultado se puede
    poll con GET /restore-preview/{preview_id}.
    """
    db = request.app.state.db
    t = await db.backup_targets.find_one({"id": target_id, "deleted_at": None})
    if not t:
        raise HTTPException(status_code=404, detail="Target no encontrado")
    if is_running(target_id):
        raise HTTPException(
            status_code=409,
            detail="Hay un backup en curso para este target. Espera a que termine.",
        )
    if is_restoring(target_id):
        raise HTTPException(
            status_code=409,
            detail="Hay un restore en curso. Espera a que termine o abórtalo.",
        )
    admin_user_id = getattr(user, "user_id", "unknown")

    # Marca provisional inmediata para que el UI tenga con qué mostrar el spinner
    from datetime import datetime as _dt, timezone as _tz, timedelta as _td
    from restore_preview_service import PREVIEW_TTL_MIN
    import uuid as _uuid
    preview_id = str(_uuid.uuid4())
    now = _dt.now(_tz.utc)
    initial_doc = {
        "id": preview_id,
        "target_id": target_id,
        "target_name": t.get("name"),
        "target_display_name": t.get("display_name"),
        "drive_file_id": body.drive_file_id,
        "backup_file_name": None,
        "downloaded_bytes": 0,
        "src_db_name": None,
        "temp_db_name": None,
        "archive_path": None,
        "created_at": now,
        "expires_at": now + _td(minutes=PREVIEW_TTL_MIN),
        "admin_user_id": admin_user_id,
        "collections": [],
        "totals": {"missing_in_prod": 0, "extra_in_prod": 0, "modified": 0},
        "applied": False,
        "applied_at": None,
        "duration_ms": 0,
        "status": "running",
        "error": None,
    }
    await db.backup_restore_previews.insert_one(initial_doc)

    async def _bg_preview() -> None:
        from restore_preview_service import run_preview
        try:
            # Reemplazar el doc con el resultado real (mismo id)
            result = await run_preview(db, t, body.drive_file_id, admin_user_id)
            result["status"] = "ready"
            result["error"] = None
            await db.backup_restore_previews.replace_one(
                {"id": result["id"]}, result, upsert=True,
            )
            # El id nuevo generado por run_preview será distinto; también
            # marcamos el inicial como redirigido
            if result["id"] != preview_id:
                await db.backup_restore_previews.update_one(
                    {"id": preview_id},
                    {"$set": {
                        "status": "ready",
                        "redirect_to": result["id"],
                    }},
                )
        except Exception as e:
            log.exception("preview[%s] falló: %s", preview_id[:8], e)
            await db.backup_restore_previews.update_one(
                {"id": preview_id},
                {"$set": {
                    "status": "failed",
                    "error": str(e)[:2000],
                }},
            )

    asyncio.create_task(_bg_preview(), name=f"preview:{target_id}")

    return {
        "started": True,
        "preview_id": preview_id,
        "message": "Análisis iniciado. Puede tardar varios minutos.",
    }


@backup_router.get("/restore-preview/{preview_id}")
async def get_restore_preview(
    preview_id: str,
    request: Request,
    user: CurrentUser = Depends(require_roles("super_admin")),
) -> dict:
    """Retorna el estado + diff de un preview (poll-friendly)."""
    db = request.app.state.db
    # Primero busca directamente; si tiene redirect_to, sigue el link
    p = await db.backup_restore_previews.find_one({"id": preview_id}, {"_id": 0})
    if not p:
        raise HTTPException(status_code=404, detail="Preview no encontrado o expirado")
    if p.get("redirect_to"):
        p2 = await db.backup_restore_previews.find_one(
            {"id": p["redirect_to"]}, {"_id": 0},
        )
        if p2:
            p = p2
    return _serialize_preview(p)


@backup_router.post("/restore-preview/{preview_id}/apply")
async def apply_restore_preview(
    preview_id: str,
    body: PreviewApplyRequest,
    request: Request,
    user: CurrentUser = Depends(require_roles("super_admin")),
) -> dict:
    """
    Iter 55.5 — Aplica los cambios del preview contra prod.

    FIRE-AND-FORGET: retorna 202-like en < 100ms. La operación real
    corre en un task de background porque puede tomar minutos (levantar
    mongod embebido + restaurar archive + aplicar cambios).

    El estado se refleja en `apply_status` del preview record:
      - "running"   → apply en curso
      - "completed" → apply terminó OK (revisa `apply_result`)
      - "failed"    → apply falló (revisa `apply_error`)

    Poll GET /restore-preview/{preview_id} para ver el resultado.
    """
    # Iter 54 — Confirmación depende del modo
    if body.mode == "delete_extras":
        if body.confirm != "BORRAR":
            raise HTTPException(
                status_code=400,
                detail=(
                    "Modo delete_extras: escribe exactamente 'BORRAR' "
                    "en el campo confirm."
                ),
            )
        if body.confirm_delete != "CONFIRMO BORRAR":
            raise HTTPException(
                status_code=400,
                detail=(
                    "Modo delete_extras requiere doble confirmación: "
                    "escribe 'CONFIRMO BORRAR' en el campo confirm_delete."
                ),
            )
        if not body.document_ids or not any(body.document_ids.values()):
            raise HTTPException(
                status_code=400,
                detail=(
                    "Modo delete_extras requiere document_ids explícitos. "
                    "No se permite borrado masivo por colección completa."
                ),
            )
    else:
        if body.confirm != "APLICAR":
            raise HTTPException(
                status_code=400,
                detail="Debe escribir exactamente 'APLICAR' para confirmar.",
            )
    db = request.app.state.db
    p = await db.backup_restore_previews.find_one({"id": preview_id}, {"_id": 0})
    if not p:
        raise HTTPException(status_code=404, detail="Preview no encontrado o expirado")
    # Iter 53.5.1 — Sigue `redirect_to` INCONDICIONALMENTE si existe.
    if p.get("redirect_to"):
        p_real = await db.backup_restore_previews.find_one(
            {"id": p["redirect_to"]}, {"_id": 0},
        )
        if p_real:
            p = p_real
    if p.get("status") != "ready":
        raise HTTPException(
            status_code=400,
            detail=f"Preview no está listo (status={p.get('status')}).",
        )
    # Iter 55.5 — Guardrail refinado: bloquea solo si ya se completó OK.
    # Si el apply anterior falló, permite reintento.
    if p.get("applied") and p.get("apply_status") == "completed":
        raise HTTPException(
            status_code=400,
            detail="Este preview ya fue aplicado exitosamente.",
        )
    if p.get("apply_status") == "running":
        raise HTTPException(
            status_code=409,
            detail=(
                "Ya hay un apply en curso para este preview. "
                "Espera a que termine (revisa el estado con GET del preview)."
            ),
        )

    # Marca "running" ANTES de arrancar el task, así el próximo poll
    # ya lo ve como en curso.
    now = datetime.now(timezone.utc)
    real_preview_id = p["id"]
    await db.backup_restore_previews.update_one(
        {"id": real_preview_id},
        {"$set": {
            "apply_status": "running",
            "apply_started_at": now,
            "apply_error": None,
            "apply_result": None,
        }},
    )

    async def _bg_apply() -> None:
        from restore_preview_service import apply_preview
        try:
            result = await apply_preview(
                db, p, body.mode, body.collections, body.document_ids,
            )
            # apply_preview ya marca applied=True + applied_result + applied_at
            # solo agregamos apply_status
            await db.backup_restore_previews.update_one(
                {"id": real_preview_id},
                {"$set": {
                    "apply_status": "completed",
                    "apply_result": result,
                    "apply_finished_at": datetime.now(timezone.utc),
                }},
            )
            log.info("apply[%s] completed OK", real_preview_id[:8])
        except Exception as e:
            log.exception("apply[%s] falló: %s", real_preview_id[:8], e)
            await db.backup_restore_previews.update_one(
                {"id": real_preview_id},
                {"$set": {
                    "apply_status": "failed",
                    "apply_error": str(e)[:2000],
                    "apply_finished_at": datetime.now(timezone.utc),
                }},
            )

    asyncio.create_task(_bg_apply(), name=f"apply:{real_preview_id}")
    return {
        "started": True,
        "preview_id": real_preview_id,
        "message": (
            "Apply iniciado en background. Poll GET del preview para ver "
            "el progreso (apply_status)."
        ),
    }


@backup_router.delete("/restore-preview/{preview_id}")
async def delete_restore_preview(
    preview_id: str,
    request: Request,
    user: CurrentUser = Depends(require_roles("super_admin")),
) -> dict:
    """Descarta un preview (drop del temp DB + archive local)."""
    db = request.app.state.db
    from restore_preview_service import drop_preview
    await drop_preview(db, preview_id)
    return {"discarded": True, "preview_id": preview_id}


# ══════════════════════════════════════════════════════════════════
# Iter 54 — FASE A: Paginación granular + detalle side-by-side
# ══════════════════════════════════════════════════════════════════

async def _resolve_preview_or_404(db, preview_id: str) -> dict:
    """Resuelve un preview siguiendo redirect_to. 404 si no existe."""
    p = await db.backup_restore_previews.find_one({"id": preview_id}, {"_id": 0})
    if not p:
        raise HTTPException(status_code=404, detail="Preview no encontrado o expirado")
    if p.get("redirect_to"):
        p2 = await db.backup_restore_previews.find_one(
            {"id": p["redirect_to"]}, {"_id": 0},
        )
        if p2:
            return p2
    return p


@backup_router.get("/restore-preview/{preview_id}/collections/{coll_name}/docs")
async def list_preview_docs_paginated(
    preview_id: str,
    coll_name: str,
    request: Request,
    category: str = "missing",  # "missing" | "modified" | "extra"
    search: str = "",
    page: int = 1,
    limit: int = 20,
    user: CurrentUser = Depends(require_roles("super_admin")),
) -> dict:
    """
    Iter 54 — Retorna docs paginados de una categoría en una colección
    del preview. Permite búsqueda case-insensitive en cualquier campo
    string del doc.

    Query params:
      - category: "missing" (borrados en prod) | "modified" | "extra" (nuevos en prod)
      - search: texto a buscar en los docs
      - page: página (1-indexed)
      - limit: docs por página (max 100)
    """
    if page < 1:
        page = 1
    if limit < 1 or limit > 100:
        limit = 20
    if category not in ("missing", "modified", "extra"):
        raise HTTPException(
            status_code=400,
            detail="category debe ser 'missing', 'modified' o 'extra'",
        )
    db = request.app.state.db
    p = await _resolve_preview_or_404(db, preview_id)
    if p.get("status") != "ready":
        raise HTTPException(
            status_code=400,
            detail=f"Preview no está listo (status={p.get('status')})",
        )
    from restore_preview_service import list_docs_paginated
    try:
        result = await list_docs_paginated(
            db, p, coll_name, category,
            search=search or None, page=page, limit=limit,
        )
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except RuntimeError as e:
        raise HTTPException(status_code=500, detail=str(e))
    return result


@backup_router.get(
    "/restore-preview/{preview_id}/collections/{coll_name}/docs/{doc_id}"
)
async def get_preview_doc_detail(
    preview_id: str,
    coll_name: str,
    doc_id: str,
    request: Request,
    user: CurrentUser = Depends(require_roles("super_admin")),
) -> dict:
    """
    Iter 54 — Retorna el detalle side-by-side de UN doc:
      { backup: {...}, prod: {...}, diff_fields: [...], status: "modified" }

    doc_id: string del _id (ObjectId como hex string o valor primitivo).
    """
    db = request.app.state.db
    p = await _resolve_preview_or_404(db, preview_id)
    if p.get("status") != "ready":
        raise HTTPException(
            status_code=400,
            detail=f"Preview no está listo (status={p.get('status')})",
        )
    from restore_preview_service import get_doc_detail
    try:
        result = await get_doc_detail(db, p, coll_name, doc_id)
    except RuntimeError as e:
        raise HTTPException(status_code=500, detail=str(e))
    return result


# Iter 55.3 — Endpoint de diagnóstico para verificar conectividad y
# permisos del target contra Atlas real. Útil para el usuario debug
# de por qué el diff no detecta cambios.
@backup_router.get("/targets/{target_id}/diagnose")
async def diagnose_target(
    target_id: str,
    request: Request,
    user: CurrentUser = Depends(require_roles("super_admin")),
) -> dict:
    """
    Ejecuta pruebas de conectividad + permisos contra el target Atlas:
    - ping
    - list_database_names (puede fallar por permisos)
    - por cada colección "conocida" (usuarios, armas, etc.): count + find 1 doc

    Retorna un reporte con qué funciona y qué no.
    """
    db = request.app.state.db
    t = await db.backup_targets.find_one({"id": target_id, "deleted_at": None})
    if not t:
        raise HTTPException(status_code=404, detail="Target no encontrado")

    from backup_service import decrypt_uri
    from restore_preview_service import _extract_db_name_from_uri, _make_base_uri
    from motor.motor_asyncio import AsyncIOMotorClient

    uri = decrypt_uri(t["mongo_uri_encrypted"])
    db_name = _extract_db_name_from_uri(uri)
    base_uri = _make_base_uri(uri)

    report: dict = {
        "target_id": target_id,
        "target_name": t.get("name"),
        "uri_db_name": db_name,
        "checks": [],
    }

    # 1. Ping
    client = AsyncIOMotorClient(base_uri, serverSelectionTimeoutMS=15000)
    try:
        await client.admin.command("ping")
        report["checks"].append({
            "check": "ping",
            "status": "ok",
            "detail": "Conexión establecida",
        })
    except Exception as e:
        report["checks"].append({
            "check": "ping",
            "status": "fail",
            "detail": f"{type(e).__name__}: {str(e)[:300]}",
        })
        report["conclusion"] = "Sin conexión a Atlas. Verifica IP whitelist + credenciales."
        return report

    # 2. list_databases (opcional, puede fallar por permisos)
    try:
        dbs = await client.list_database_names()
        report["checks"].append({
            "check": "list_databases",
            "status": "ok",
            "detail": f"{len(dbs)} bases visibles",
            "value": dbs,
        })
    except Exception as e:
        report["checks"].append({
            "check": "list_databases",
            "status": "fail",
            "detail": f"{type(e).__name__}: {str(e)[:200]}. "
                      f"Normal si el rol es scoped-per-collection.",
        })

    # 3. Testar find + count en colecciones conocidas
    known_collections = [
        "usuarios", "empresas", "armas", "vehiculos", "historial_gps",
        "audit_log", "alertas_panico", "tarjetas", "transacciones",
    ]
    db_target = client[db_name]
    for coll in known_collections:
        col = db_target[coll]
        col_report: dict = {"collection": coll}
        try:
            # find_one primero (más barato)
            sample = await col.find_one({}, {"_id": 1})
            col_report["find_one"] = "ok" if sample else "empty"
            col_report["has_data"] = sample is not None
        except Exception as e:
            col_report["find_one"] = f"fail: {type(e).__name__}: {str(e)[:100]}"
        try:
            cnt = await col.count_documents({}, limit=1000)
            col_report["count"] = cnt
        except Exception as e:
            try:
                cnt = await col.estimated_document_count()
                col_report["count"] = cnt
                col_report["count_method"] = "estimated"
            except Exception as e2:
                col_report["count"] = f"fail: {type(e2).__name__}: {str(e2)[:100]}"
        report["checks"].append({
            "check": f"collection_{coll}",
            "status": "ok" if col_report.get("find_one") == "ok"
                        or col_report.get("find_one") == "empty" else "fail",
            "detail": col_report,
        })

    client.close()

    # Conclusión
    failing = [c for c in report["checks"] if c["status"] == "fail"]
    if not failing:
        report["conclusion"] = (
            f"✅ Todas las verificaciones OK. Diff debería funcionar. "
            f"Si aún no detecta cambios, verifica: (1) que el backup se "
            f"tomó ANTES de las modificaciones, (2) que el archive Drive "
            f"seleccionado es el correcto."
        )
    else:
        report["conclusion"] = (
            f"⚠️ {len(failing)} checks fallaron. Revisa detalles arriba. "
            f"Comunes causas: (1) IP no whitelisted en Atlas Network Access, "
            f"(2) rol Atlas sin permisos 'find' en colecciones."
        )
    return report


@backup_router.post("/run-all")
async def run_all(
    request: Request,
    user: CurrentUser = Depends(require_roles("super_admin")),
) -> dict:
    """Corre todos los targets activos. Usado por el cron."""
    db = request.app.state.db
    results = await run_all_active(db)
    ok = sum(1 for r in results if r.get("status") == "success")
    fail = sum(1 for r in results if r.get("status") == "failed")
    return {
        "results": results,
        "total": len(results),
        "success_count": ok,
        "failed_count": fail,
    }


# ═══════════════════════════════════════════════════════════════════
# Status & History
# ═══════════════════════════════════════════════════════════════════
@backup_router.get("/status")
async def status(
    request: Request,
    user: CurrentUser = Depends(require_roles("super_admin")),
) -> dict:
    db = request.app.state.db
    docs = await db.backup_targets.find({"deleted_at": None}).to_list(length=500)
    total = len(docs)
    active = sum(1 for d in docs if d.get("active"))
    ok = sum(1 for d in docs if d.get("last_run_status") == "success")
    fail = sum(1 for d in docs if d.get("last_run_status") == "failed")
    never = sum(1 for d in docs if d.get("last_run_status") in (None, "never"))
    running = sum(1 for d in docs if d.get("last_run_status") == "running")
    return {
        "total_targets": total,
        "active_targets": active,
        "last_run_success": ok,
        "last_run_failed": fail,
        "never_run": never,
        "running": running,
        "targets": [_serialize_target(d) for d in docs],
    }


@backup_router.get("/targets/{target_id}/history")
async def history(
    target_id: str,
    request: Request,
    user: CurrentUser = Depends(require_roles("super_admin")),
) -> dict:
    db = request.app.state.db
    runs = (
        await db.backup_runs.find({"target_id": target_id})
        .sort([("started_at", -1)])
        .to_list(length=30)
    )
    out = []
    for r in runs:
        out.append(
            {
                "id": r.get("id"),
                "started_at": _iso(r.get("started_at")),
                "finished_at": _iso(r.get("finished_at")),
                "duration_ms": r.get("duration_ms"),
                "status": r.get("status"),
                "file_name": r.get("file_name"),
                "size_bytes": r.get("size_bytes"),
                "remote_file_id": r.get("remote_file_id"),
                "remote_size_bytes": r.get("remote_size_bytes"),
                "pruned_local_count": r.get("pruned_local_count"),
                "pruned_remote_count": r.get("pruned_remote_count"),
                "error": r.get("error"),
                "mongodump_rc": r.get("mongodump_rc"),
                "mongodump_stderr_tail": r.get("mongodump_stderr_tail"),
            }
        )
    return {"runs": out, "total": len(out)}


@backup_router.get("/health")
async def health(
    user: CurrentUser = Depends(require_roles("super_admin")),
) -> dict:
    """
    Chequeo: mongodump binario + Drive accesible + scheduler status.

    Iter 50.4 — Si mongodump NO está disponible, intenta re-instalarlo
    en background (idempotente). Así, aunque el pod se resume y el
    bootstrap inicial haya fallado por timing, cada llamada del auto-
    refresh dispara un nuevo intento de recovery.
    """
    import shutil

    mongodump_bin = shutil.which("mongodump")

    # Iter 50.4 — auto-recovery de mongodump si desapareció
    if not mongodump_bin:
        try:
            from backup_bootstrap import _ensure_mongodump
            # Corre en thread para no bloquear demasiado el event loop
            await asyncio.to_thread(_ensure_mongodump)
            mongodump_bin = shutil.which("mongodump")
        except Exception:
            pass

    drive_ok = None
    drive_info: dict = {}
    drive_err: Optional[str] = None
    try:
        drive_info = await asyncio.to_thread(test_drive_access)
        drive_ok = True
    except Exception as e:
        drive_ok = False
        drive_err = str(e)[:400]

    # Scheduler
    from backup_scheduler import next_run_iso, get_scheduler
    sched = get_scheduler()

    # Iter 50.7 — Diagnóstico completo del binario elegido (útil para
    # debugging remoto cuando algo falla en producción).
    import platform
    from backup_service import get_mongodump_path
    diag = {
        "arch": platform.machine(),
        "platform": platform.platform(),
        "chosen_mongodump": get_mongodump_path(),
        "bundle_x86_64_exists": os.path.isfile("/app/backend/bin/linux-x86_64/mongodump"),
        "bundle_aarch64_exists": os.path.isfile("/app/backend/bin/linux-aarch64/mongodump"),
        "bundle_legacy_exists": os.path.isfile("/app/backend/bin/mongodump"),
    }

    return {
        "mongodump_ok": bool(mongodump_bin) or bool(get_mongodump_path()),
        "mongodump_path": get_mongodump_path() or mongodump_bin,
        "drive_ok": drive_ok,
        "drive_info": drive_info,
        "drive_error": drive_err,
        "scheduler_running": sched.running if sched else False,
        "scheduler_next_run": next_run_iso(),
        "scheduler_timezone": "America/Guatemala",
        "backup_time_local": "23:59:00",
        "diagnostics": diag,
    }
