"""Sentinel X — Auto-attendance bitácora entries.

When a guard logs in / out, we automatically write a regular bitácora line
("Inicia turno …" / "Finaliza turno …") so the bitácora doubles as an
attendance roster. Idempotent: each event is written at most ONCE per
asignación (operational day). No special category — they appear as
regular bitácora lines that the admin can edit/delete.
"""
from datetime import datetime as _dt
from typing import Any, Dict, Optional


async def _today_fecha_op(db, empresa_id: str) -> str:
    """Reuse the same fecha_operativa logic as guard_routes."""
    from guard_routes import compute_fecha_operativa  # local import to avoid cycle
    return await compute_fecha_operativa(db, empresa_id)


async def _find_today_asignacion(db, empresa_id: str, oficial_id: str, fecha: str) -> Optional[dict]:
    # NOCTURNO/24H: ajusta `fecha` hacia atrás si el oficial está en
    # el colchón post-medianoche del turno (ver `asignacion_efectiva.py`).
    from asignacion_efectiva import fecha_operativa_efectiva
    fecha = await fecha_operativa_efectiva(db, empresa_id, oficial_id) or fecha
    asign = await db.asignaciones.find_one(
        {
            "empresa_id": empresa_id,
            "oficial_id": oficial_id,
            "fecha": {"$lte": fecha},
            "$or": [
                {"fecha_fin": {"$gte": fecha}},
                {"fecha_fin": {"$in": [None, ""]}, "fecha": fecha},
            ],
            "habilitado": True,
            "deleted_at": None,
        },
        {"_id": 0},
    )
    if not asign:
        return None
    # Iter 67 — Regla de descanso 24 h. Si el turno es 24 h y `fecha` cae
    # en día de descanso, devolvemos None → attendance NO se genera ese
    # día (no se exige entrada/salida, no se marca ausencia).
    try:
        from asignacion_patron import is_working_day, _turno_requires_rest_next_day
        if asign.get("turno_id"):
            t = await db.turnos.find_one(
                {"id": asign["turno_id"], "empresa_id": empresa_id, "deleted_at": None},
                {"_id": 0, "duracion_horas": 1, "nombre": 1},
            )
            if _turno_requires_rest_next_day(t) and not is_working_day(asign, t, fecha):
                return None
    except Exception:
        pass
    return asign


async def _turno_nombre(db, empresa_id: str, turno_id: Optional[str]) -> str:
    if not turno_id:
        return ""
    t = await db.turnos.find_one(
        {"id": turno_id, "empresa_id": empresa_id, "deleted_at": None},
        {"_id": 0, "nombre": 1},
    )
    return (t or {}).get("nombre") or ""


def _uuid() -> str:
    import uuid as _u
    return str(_u.uuid4())


async def _bitacora_exists(db, empresa_id: str, oficial_id: str, fecha_op: str, prefix: str) -> bool:
    """Idempotency: any non-deleted bitácora line for this oficial / day
    whose descripción starts with the given prefix counts as the marker."""
    doc = await db.bitacora.find_one(
        {
            "empresa_id": empresa_id,
            "oficial_id": oficial_id,
            "fecha_operativa": fecha_op,
            "deleted_at": None,
            "descripcion": {"$regex": f"^{prefix}", "$options": "i"},
        },
        {"_id": 0, "id": 1},
    )
    return doc is not None


async def _write_bitacora(
    db,
    *,
    empresa_id: str,
    oficial_id: str,
    asign: dict,
    fecha_op: str,
    descripcion: str,
    evidencia_base64: Optional[str] = None,
) -> None:
    await db.bitacora.insert_one(
        {
            "id": _uuid(),
            "empresa_id": empresa_id,
            "oficial_id": oficial_id,
            "objetivo_id": asign.get("objetivo_id"),
            "cliente_id": asign.get("cliente_id"),
            "fecha_operativa": fecha_op,
            "descripcion": descripcion,
            "origen": "sistema",
            "evidencia_base64": evidencia_base64,
            "created_at": _dt.utcnow(),
            "deleted_at": None,
        }
    )


async def mark_shift_start(
    db, user_doc: Dict[str, Any], foto_login_base64: Optional[str] = None
) -> None:
    """Called after a successful field-login. No-op if there is no
    asignación for today or if the start marker is already present.

    If `foto_login_base64` is provided (guard selfie captured at login),
    it is stored in the bitácora line's `evidencia_base64` field. Shown
    as a thumbnail in the Bitácora panel — identity verification only.
    """
    empresa_id = user_doc["empresa_id"]
    fecha_op = await _today_fecha_op(db, empresa_id)
    asign = await _find_today_asignacion(db, empresa_id, user_doc["id"], fecha_op)
    if not asign:
        return
    nombre_guardia = user_doc.get("nombre") or user_doc.get("codigo_empleado") or "guardia"
    turno = await _turno_nombre(db, empresa_id, asign.get("turno_id"))
    desc = f"Inicia turno {turno} - {nombre_guardia}".strip().replace("  ", " ")
    # Use a prefix that is the canonical first part of the line so admins
    # can still rename the rest without breaking idempotency the same day.
    if await _bitacora_exists(db, empresa_id, user_doc["id"], fecha_op, "Inicia turno"):
        # Iter 78 (follow-up) — Backfill de selfie. Si la bitácora del día
        # ya existe pero sin `evidencia_base64` (ej. porque el primer login
        # ocurrió con el bug viejo o sin cámara), y ahora el guardia SÍ
        # mandó una selfie, la grabamos en la entrada existente. No tocamos
        # entradas que ya tienen foto para no pisar la original del turno.
        if foto_login_base64:
            try:
                await db.bitacora.update_one(
                    {
                        "empresa_id": empresa_id,
                        "oficial_id": user_doc["id"],
                        "fecha_operativa": fecha_op,
                        "descripcion": {"$regex": "^Inicia turno"},
                        "$or": [
                            {"evidencia_base64": None},
                            {"evidencia_base64": ""},
                            {"evidencia_base64": {"$exists": False}},
                        ],
                    },
                    {"$set": {"evidencia_base64": foto_login_base64}},
                )
            except Exception:
                pass
        return
    await _write_bitacora(
        db,
        empresa_id=empresa_id,
        oficial_id=user_doc["id"],
        asign=asign,
        fecha_op=fecha_op,
        descripcion=desc,
        evidencia_base64=foto_login_base64,
    )


async def mark_shift_end(db, user_doc: Dict[str, Any], *, origen: str = "guardia") -> None:
    """Called when the guard explicitly taps Cerrar sesión.

    Iter 78 — `origen` ahora diferencia:
      - "guardia"                      → toque manual del guardia en la UI.
      - "sistema"                      → auto-logout tras 5 min de gracia
                                         post-turno (el cliente lo dispara).
      - "sistema_fuera_patron"         → auto-logout server-side cuando
                                         `/gps/active` detecta que el guardia
                                         está mandando pings pero su turno
                                         ya no está vigente (día de descanso
                                         en patrón 24h, fecha_fin pasada,
                                         fuera de franja horaria). El cliente
                                         nunca llegó a cerrar sesión (app
                                         matada por el SO, sin red, etc.).
    El campo se refleja en la descripción de la bitácora para auditoría.
    """
    empresa_id = user_doc["empresa_id"]
    fecha_op = await _today_fecha_op(db, empresa_id)
    asign = await _find_today_asignacion(db, empresa_id, user_doc["id"], fecha_op)
    if not asign:
        return
    nombre_guardia = user_doc.get("nombre") or user_doc.get("codigo_empleado") or "guardia"
    turno = await _turno_nombre(db, empresa_id, asign.get("turno_id"))
    if origen == "sistema_fuera_patron":
        cerrado_por = "sistema - fuera de patrón"
    elif origen == "sistema":
        cerrado_por = "sistema"
    else:
        cerrado_por = "guardia"
    desc = f"Finaliza turno {turno} - {nombre_guardia} (cierre por {cerrado_por})".strip().replace("  ", " ")
    if await _bitacora_exists(db, empresa_id, user_doc["id"], fecha_op, "Finaliza turno"):
        return
    await _write_bitacora(
        db,
        empresa_id=empresa_id,
        oficial_id=user_doc["id"],
        asign=asign,
        fecha_op=fecha_op,
        descripcion=desc,
    )
