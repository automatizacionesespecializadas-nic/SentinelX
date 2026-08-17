"""
SentinelX — Iter 52
════════════════════════════════════════════════════════════════════════
Startup de índices únicos parciales para prevenir duplicados a nivel DB.

Este módulo se ejecuta una sola vez desde el startup event de FastAPI y
es idempotente (safe correr en cada reinicio).

Responsabilidades:
  1) Normalizar `codigo_empleado` a UPPERCASE + trim para todos los docs
     activos existentes. Sin normalización, "abc" y "ABC" son diferentes
     en MongoDB pero el mismo código para un humano.
  2) Detectar duplicados post-normalización de la key compuesta
     (empresa_id, codigo_empleado) sobre usuarios NO eliminados.
  3) Auto-resolver duplicados (opción B) marcando `deleted_at` en los
     más antiguos por `created_at`; el más reciente queda vivo.
  4) Crear el índice único parcial sobre (empresa_id, codigo_empleado).

Diseño:
  - Idempotente: cada paso es no-op si ya está aplicado.
  - Transaccional-lite: cada paso se loggea con conteos claros. Si falla
    la creación del índice, el sistema sigue funcionando con la
    validación application-level como antes.
  - No destructivo: los duplicados no se `delete_many`. Solo se marcan
    `deleted_at` (soft delete). Un admin puede rescatarlos si es error.
"""
from __future__ import annotations

import logging
from datetime import datetime, timezone
from typing import Any

from pymongo.errors import OperationFailure

log = logging.getLogger("sentinelx.startup_indexes")


# ══════════════════════════════════════════════════════════════════════
# Paso 1 — Normalizar codigo_empleado a UPPER+trim
# ══════════════════════════════════════════════════════════════════════
async def _normalize_codigo_empleado(db) -> dict[str, int]:
    """
    Aplica strip() + upper() a `codigo_empleado` en todos los docs
    activos que tengan un código no-null.

    Retorna {'scanned', 'normalized'}.
    """
    scanned = 0
    normalized = 0
    # Usamos aggregate + $out ish approach, pero es más simple y seguro
    # iterar y hacer updates individuales (colección pequeña, corrida única).
    cursor = db.usuarios.find(
        {
            "codigo_empleado": {"$type": "string"},
            "deleted_at": None,
        },
        {"_id": 0, "id": 1, "codigo_empleado": 1},
    )
    async for doc in cursor:
        scanned += 1
        raw = doc.get("codigo_empleado") or ""
        clean = raw.strip().upper()
        if clean != raw:
            await db.usuarios.update_one(
                {"id": doc["id"]},
                {"$set": {"codigo_empleado": clean or None}},
            )
            normalized += 1
    log.info(
        "[idx-startup] normalize codigo_empleado: scanned=%s normalized=%s",
        scanned,
        normalized,
    )
    return {"scanned": scanned, "normalized": normalized}


# ══════════════════════════════════════════════════════════════════════
# Paso 2 — Detectar duplicados de (empresa_id, codigo_empleado)
# ══════════════════════════════════════════════════════════════════════
async def _find_duplicate_groups(db) -> list[dict[str, Any]]:
    """
    Ejecuta un $group para encontrar grupos de docs con misma key
    (empresa_id, codigo_empleado) entre los activos con código no-null.

    Retorna:
      [
        {
          "empresa_id": "...",
          "codigo_empleado": "...",
          "count": 3,
          "docs": [{"id":..., "created_at":..., "nombre":...}, ...],
        },
        ...
      ]
    """
    pipeline = [
        {
            "$match": {
                "codigo_empleado": {"$type": "string", "$ne": ""},
                "deleted_at": None,
            }
        },
        {
            "$group": {
                "_id": {
                    "empresa_id": "$empresa_id",
                    "codigo_empleado": "$codigo_empleado",
                },
                "count": {"$sum": 1},
                "docs": {
                    "$push": {
                        "id": "$id",
                        "nombre": "$nombre",
                        "role": "$role",
                        "created_at": "$created_at",
                    }
                },
            }
        },
        {"$match": {"count": {"$gt": 1}}},
        {"$sort": {"count": -1}},
    ]
    groups: list[dict[str, Any]] = []
    async for g in db.usuarios.aggregate(pipeline):
        groups.append(
            {
                "empresa_id": g["_id"]["empresa_id"],
                "codigo_empleado": g["_id"]["codigo_empleado"],
                "count": g["count"],
                "docs": g["docs"],
            }
        )
    return groups


# ══════════════════════════════════════════════════════════════════════
# Paso 3 — Auto-resolver duplicados (opción B: soft-delete los antiguos)
# ══════════════════════════════════════════════════════════════════════
async def _auto_resolve_duplicates(
    db, groups: list[dict[str, Any]]
) -> dict[str, int]:
    """
    Para cada grupo de duplicados:
      - Ordena docs por `created_at` DESC (más recientes primero).
      - El más reciente permanece activo.
      - Los demás son marcados `deleted_at = now` con nota en `deleted_reason`.

    Retorna {'groups', 'soft_deleted', 'kept'}.
    """
    now = datetime.now(timezone.utc)
    soft_deleted = 0
    kept = 0

    for g in groups:
        # Sort: created_at más reciente primero. `None`/inválido se trata
        # como "más viejo" (created_at = epoch).
        def _sort_key(d: dict[str, Any]):
            ca = d.get("created_at")
            if isinstance(ca, datetime):
                # Normaliza a tz-aware para comparaciones
                return ca if ca.tzinfo else ca.replace(tzinfo=timezone.utc)
            return datetime.min.replace(tzinfo=timezone.utc)

        sorted_docs = sorted(g["docs"], key=_sort_key, reverse=True)
        winner = sorted_docs[0]
        losers = sorted_docs[1:]
        kept += 1

        loser_ids = [d["id"] for d in losers]
        loser_desc = ", ".join(
            f"{d['id'][:8]}({d.get('nombre', '?')})" for d in losers
        )
        log.warning(
            "[idx-startup] DUP resolve: empresa=%s codigo='%s' → KEEP=%s(%s), "
            "SOFT_DELETE=%s [%s]",
            g["empresa_id"][:8],
            g["codigo_empleado"],
            winner["id"][:8],
            winner.get("nombre", "?"),
            len(losers),
            loser_desc,
        )
        if loser_ids:
            res = await db.usuarios.update_many(
                {"id": {"$in": loser_ids}, "deleted_at": None},
                {
                    "$set": {
                        "deleted_at": now,
                        "deleted_reason": (
                            "Auto-soft-delete al aplicar índice único "
                            "(empresa_id, codigo_empleado). El más reciente "
                            f"(id={winner['id']}) permanece activo."
                        ),
                    }
                },
            )
            soft_deleted += res.modified_count

    return {
        "groups": len(groups),
        "soft_deleted": soft_deleted,
        "kept": kept,
    }


# ══════════════════════════════════════════════════════════════════════
# Paso 4 — Crear el índice único parcial
# ══════════════════════════════════════════════════════════════════════
async def _ensure_unique_index(db) -> dict[str, Any]:
    """
    Crea el índice único parcial:
      { empresa_id: 1, codigo_empleado: 1 }
      unique = true
      partialFilterExpression = {
        codigo_empleado: { $type: "string" },
        deleted_at: null
      }

    Idempotente: si ya existe con la misma definición, no-op.
    Si existe con definición diferente, intenta drop-and-recreate.
    """
    INDEX_NAME = "uniq_empresa_codigo_empleado_active"
    key = [("empresa_id", 1), ("codigo_empleado", 1)]
    partial = {
        "codigo_empleado": {"$type": "string"},
        "deleted_at": None,
    }

    try:
        # motor devuelve el nombre creado (str)
        result = await db.usuarios.create_index(
            key,
            name=INDEX_NAME,
            unique=True,
            partialFilterExpression=partial,
        )
        log.info("[idx-startup] Índice único creado/verificado: %s", result)
        return {"ok": True, "name": result, "recreated": False}
    except OperationFailure as e:
        # Puede fallar con code 85 (IndexOptionsConflict) o 86 (IndexKeySpecsConflict)
        # si existe uno viejo con opciones distintas. Intentamos re-crear.
        code = getattr(e, "code", None)
        if code in (85, 86):
            log.warning(
                "[idx-startup] Conflicto de opciones en índice existente "
                "(code=%s). Intentando drop+recreate.",
                code,
            )
            try:
                await db.usuarios.drop_index(INDEX_NAME)
            except Exception:
                pass
            try:
                result = await db.usuarios.create_index(
                    key,
                    name=INDEX_NAME,
                    unique=True,
                    partialFilterExpression=partial,
                )
                log.info("[idx-startup] Índice recreado: %s", result)
                return {"ok": True, "name": result, "recreated": True}
            except Exception as e2:
                log.exception("[idx-startup] Fallo re-creando índice: %s", e2)
                return {"ok": False, "error": str(e2)}
        # Duplicate keys → hay dupes que no atrapamos. Reporte y sigue sin índice.
        if code == 11000 or "E11000" in str(e):
            log.error(
                "[idx-startup] No se pudo crear índice único por duplicados "
                "residuales: %s. El sistema sigue con validación app-level.",
                e,
            )
            return {"ok": False, "error": "duplicates_residual", "detail": str(e)}
        log.exception("[idx-startup] Fallo creando índice: %s", e)
        return {"ok": False, "error": str(e)}
    except Exception as e:
        log.exception("[idx-startup] Fallo inesperado creando índice: %s", e)
        return {"ok": False, "error": str(e)}


# ══════════════════════════════════════════════════════════════════════
# Entrada pública
# ══════════════════════════════════════════════════════════════════════
async def ensure_empleado_uniqueness(db) -> dict[str, Any]:
    """
    Iter 52 — Pipeline completo:
      1) Normaliza codigo_empleado a UPPER+trim.
      2) Detecta grupos duplicados post-normalización.
      3) Auto-resuelve (soft-delete de los más antiguos).
      4) Crea el índice único parcial.

    Es idempotente: safe correr en cada startup. En una segunda corrida
    típicamente no habrá nada que hacer.

    Retorna dict con contadores de cada paso, útil para logs y ops.
    """
    result: dict[str, Any] = {}
    try:
        result["normalize"] = await _normalize_codigo_empleado(db)
    except Exception as e:
        log.exception("[idx-startup] Paso 1 (normalize) falló: %s", e)
        result["normalize"] = {"error": str(e)}

    try:
        groups = await _find_duplicate_groups(db)
        result["duplicates_found"] = {
            "groups": len(groups),
            "total_extra_docs": sum(g["count"] - 1 for g in groups),
        }
        if groups:
            log.warning(
                "[idx-startup] %s grupos de duplicados detectados "
                "(%s docs a resolver)",
                len(groups),
                result["duplicates_found"]["total_extra_docs"],
            )
    except Exception as e:
        log.exception("[idx-startup] Paso 2 (find dupes) falló: %s", e)
        groups = []
        result["duplicates_found"] = {"error": str(e)}

    if groups:
        try:
            result["resolve"] = await _auto_resolve_duplicates(db, groups)
        except Exception as e:
            log.exception("[idx-startup] Paso 3 (resolve) falló: %s", e)
            result["resolve"] = {"error": str(e)}
    else:
        result["resolve"] = {"groups": 0, "soft_deleted": 0, "kept": 0}

    try:
        result["index"] = await _ensure_unique_index(db)
    except Exception as e:
        log.exception("[idx-startup] Paso 4 (create index) falló: %s", e)
        result["index"] = {"ok": False, "error": str(e)}

    log.info("[idx-startup] ensure_empleado_uniqueness DONE: %s", result)
    return result
