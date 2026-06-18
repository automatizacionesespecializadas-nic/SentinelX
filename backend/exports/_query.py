"""Sentinel X — Exports · queries reutilizables (branding, personal,
jornada, pares cliente-objetivo). Centralizadas aquí para evitar
duplicación entre los reportes PDF de bitácora / incidencias / rondines."""
from datetime import datetime, timedelta
from typing import Any, Dict, List, Optional, Tuple

from ._common import _scope


async def _resolve_branding(
    db, user, cliente_id: Optional[str], objetivo_id: Optional[str]
) -> Tuple[str, Optional[str], str, Optional[str], Optional[str]]:
    """Return (empresa_nombre, empresa_logo, cliente_nombre, cliente_logo, objetivo_nombre)."""
    if user.role != "super_admin":
        emp = await db.empresas.find_one(
            {"id": user.empresa_id}, {"_id": 0, "nombre": 1, "logo_url": 1}
        )
        empresa_nombre = emp["nombre"] if emp else "—"
        empresa_logo = (emp or {}).get("logo_url")
    else:
        empresa_nombre = "Todas las empresas"
        empresa_logo = None

    if cliente_id:
        cli = await db.clientes.find_one(
            _scope(user, {"id": cliente_id}), {"_id": 0, "nombre": 1, "logo_url": 1}
        )
        cliente_nombre = cli["nombre"] if cli else "—"
        cliente_logo = (cli or {}).get("logo_url")
    else:
        cliente_nombre = "Todos los clientes"
        cliente_logo = None

    objetivo_nombre = None
    if objetivo_id:
        obj = await db.objetivos.find_one(_scope(user, {"id": objetivo_id}), {"_id": 0, "nombre": 1})
        objetivo_nombre = obj["nombre"] if obj else None

    return empresa_nombre, empresa_logo, cliente_nombre, cliente_logo, objetivo_nombre


async def _personal_assigned(
    db, user, cliente_id: Optional[str], objetivo_id: Optional[str],
    start: str, end: str,
) -> List[List[Any]]:
    base = _scope(user, {})
    if cliente_id:
        base["cliente_id"] = cliente_id
    if objetivo_id:
        base["objetivo_id"] = objetivo_id

    async def _fetch(extra_filter: Dict[str, Any]) -> List[Dict[str, Any]]:
        q = dict(base, **extra_filter)
        return [d async for d in db.asignaciones.find(q, {"_id": 0, "oficial_id": 1, "puesto_id": 1})]

    def _range_filter(s: str, e: str) -> Dict[str, Any]:
        return {
            "fecha": {"$lte": e},
            "$or": [
                {"fecha_fin": {"$gte": s}},
                {"fecha_fin": {"$in": [None, ""]}, "fecha": {"$gte": s, "$lte": e}},
            ],
        }

    asignaciones = await _fetch(_range_filter(start, end))
    if not asignaciones:
        try:
            s_dt = datetime(*[int(x) for x in start.split("-")])
            e_dt = datetime(*[int(x) for x in end.split("-")])
            s_w = (s_dt - timedelta(days=15)).date().isoformat()
            e_w = (e_dt + timedelta(days=15)).date().isoformat()
            asignaciones = await _fetch(_range_filter(s_w, e_w))
        except Exception:
            asignaciones = []
    if not asignaciones:
        asignaciones = await _fetch({})

    if not asignaciones:
        return []

    off_ids = list({a.get("oficial_id") for a in asignaciones if a.get("oficial_id")})
    pue_ids = list({a.get("puesto_id") for a in asignaciones if a.get("puesto_id")})
    oficiales = {
        d["id"]: d async for d in db.usuarios.find(
            _scope(user, {"id": {"$in": off_ids}}),
            {"_id": 0, "id": 1, "nombre": 1, "codigo_empleado": 1},
        )
    }
    puestos = {
        d["id"]: d["nombre"] async for d in db.puestos.find(
            _scope(user, {"id": {"$in": pue_ids}}), {"_id": 0, "id": 1, "nombre": 1}
        )
    }

    seen: set = set()
    out: List[List[Any]] = []
    for a in asignaciones:
        off = oficiales.get(a.get("oficial_id"))
        if not off:
            continue
        key = (off["id"], a.get("puesto_id") or "")
        if key in seen:
            continue
        seen.add(key)
        out.append([
            off.get("nombre", "—"),
            off.get("codigo_empleado", "—") or "—",
            puestos.get(a.get("puesto_id"), "—"),
        ])
    out.sort(key=lambda r: (str(r[2]).lower(), str(r[0]).lower()))
    return out


async def _resolve_jornada(
    db, user, cliente_id: Optional[str], objetivo_id: Optional[str],
    start: str, end: str,
) -> Optional[Dict[str, Any]]:
    base = _scope(user, {})
    if cliente_id:
        base["cliente_id"] = cliente_id
    if objetivo_id:
        base["objetivo_id"] = objetivo_id

    asig = None
    q1 = dict(base, **{
        "fecha": {"$lte": end},
        "$or": [
            {"fecha_fin": {"$gte": start}},
            {"fecha_fin": {"$in": [None, ""]}, "fecha": {"$gte": start, "$lte": end}},
        ],
    })
    asig = await db.asignaciones.find_one(q1, {"_id": 0}, sort=[("fecha", 1)])

    if not asig:
        try:
            s_dt = datetime(*[int(x) for x in start.split("-")])
            e_dt = datetime(*[int(x) for x in end.split("-")])
            s_w = (s_dt - timedelta(days=15)).date().isoformat()
            e_w = (e_dt + timedelta(days=15)).date().isoformat()
            q2 = dict(base, **{
                "fecha": {"$lte": e_w},
                "$or": [
                    {"fecha_fin": {"$gte": s_w}},
                    {"fecha_fin": {"$in": [None, ""]}, "fecha": {"$gte": s_w, "$lte": e_w}},
                ],
            })
            asig = await db.asignaciones.find_one(q2, {"_id": 0}, sort=[("fecha", -1)])
        except Exception:
            pass

    if not asig:
        asig = await db.asignaciones.find_one(base, {"_id": 0}, sort=[("fecha", -1)])

    if not asig:
        return None

    turno_id = asig.get("turno_id")
    turno = None
    if turno_id:
        turno = await db.turnos.find_one(_scope(user, {"id": turno_id}), {"_id": 0})

    fecha_ini = asig.get("fecha")
    hora_ini = (turno or {}).get("hora_inicio") or "00:00"
    hora_fin = (turno or {}).get("hora_fin") or hora_ini
    duracion = (turno or {}).get("duracion_horas")
    turno_nombre = (turno or {}).get("nombre") or "—"

    fecha_fin = fecha_ini
    try:
        if duracion is not None and fecha_ini and hora_ini:
            hh, mm = (hora_ini.split(":") + ["0"])[:2]
            base_dt = datetime(
                *[int(x) for x in fecha_ini.split("-")],
                hour=int(hh), minute=int(mm),
            )
            end_dt = base_dt + timedelta(hours=float(duracion))
            fecha_fin = end_dt.date().isoformat()
            hora_fin = end_dt.strftime("%H:%M")
    except Exception:
        pass

    return {
        "fecha_inicio": fecha_ini,
        "fecha_fin": fecha_fin,
        "hora_inicio": hora_ini,
        "hora_fin": hora_fin,
        "turno_nombre": turno_nombre,
        "duracion_horas": duracion,
    }


async def _collect_cliente_objetivo_pairs(
    db, user, *, collection: str, start: str, end: str,
    cliente_id: Optional[str], objetivo_id: Optional[str],
) -> List[Tuple[str, str]]:
    q = _scope(user, {"fecha_operativa": {"$gte": start, "$lte": end}})
    if cliente_id:
        q["cliente_id"] = cliente_id
    if objetivo_id:
        q["objetivo_id"] = objetivo_id
    pairs: set[Tuple[str, str]] = set()
    async for d in db[collection].find(
        q, {"_id": 0, "cliente_id": 1, "objetivo_id": 1}
    ):
        c = d.get("cliente_id") or ""
        o = d.get("objetivo_id") or ""
        if c and o:
            pairs.add((c, o))
    cli_names = {d["id"]: d.get("nombre", "") async for d in db.clientes.find(
        _scope(user, {"id": {"$in": list({c for c, _ in pairs})}}),
        {"_id": 0, "id": 1, "nombre": 1},
    )}
    obj_names = {d["id"]: d.get("nombre", "") async for d in db.objetivos.find(
        _scope(user, {"id": {"$in": list({o for _, o in pairs})}}),
        {"_id": 0, "id": 1, "nombre": 1},
    )}
    return sorted(pairs, key=lambda p: (
        cli_names.get(p[0], "").lower(),
        obj_names.get(p[1], "").lower(),
    ))
