"""
migrate_base64_to_s3.py — Migra imágenes base64 en MongoDB al bucket S3.

Qué hace:
  Para cada colección que tiene campos base64, lee los docs con ese campo
  no vacío, sube los bytes al bucket siguiendo la estructura de carpetas
  SentinelX/{empresa_id}/{cliente_id}/..., y reemplaza el campo base64 por
  una URL pública.

Colecciones y campos tratados:
  • empresas             → logo_base64             → logo_url
  • clientes             → logo_base64             → logo_url
  • usuarios             → foto_login_base64       → foto_login_url
  • usuarios             → daem_foto_base64        → daem_foto_url
  • usuarios             → acreditacion_foto_base64 → acreditacion_foto_url
  • attendance_sessions  → evidencia_base64        → evidencia_url
                        → evidencia_logout_base64 → evidencia_logout_url
  • rondines             → fotos[].foto_base64    → fotos[].foto_url
  • bitacora             → evidencia_base64       → evidencia_url
                        → evidencias_base64[]    → evidencias_url[]
  • incidencias          → evidencias_base64[]    → evidencias_url[]

Flags:
  --dry-run       : no sube ni escribe. Solo cuenta qué haría.
  --collection    : procesa solo esa colección (puede repetirse).
  --limit N       : procesa solo primeros N docs por colección.
  --keep-base64   : NO borra el campo base64 después de subir (safety).
  --batch N       : commit cada N docs. Default 50.
  --max-size-mb N : skip docs con base64 más grande que N MB. Default 15.

Env vars:
  MONGO_URL / MONGO_PUBLIC_URL / RAILWAY_DB_NAME / DB_NAME: BD destino.
  AWS_*: credenciales del bucket (ver storage_service.py).

Ejecución:
  cd /app/backend
  python scripts/migrate_base64_to_s3.py --dry-run
  python scripts/migrate_base64_to_s3.py            # ejecuta real
  python scripts/migrate_base64_to_s3.py --collection empresas --collection clientes
"""
from __future__ import annotations

import argparse
import asyncio
import logging
import os
import sys
import time
from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from dotenv import load_dotenv
load_dotenv(os.path.join(os.path.dirname(__file__), "..", ".env"))

from mongo_config import resolve_mongo_client, get_db_name  # noqa: E402
import storage_service as st  # noqa: E402

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s %(levelname)s %(message)s",
)
log = logging.getLogger("migrate")


# ──────────────── Stats ────────────────

@dataclass
class Stats:
    scanned: int = 0
    uploaded: int = 0
    skipped_empty: int = 0
    skipped_size: int = 0
    skipped_already: int = 0
    failed: int = 0
    bytes_total: int = 0
    errors: List[str] = field(default_factory=list)


# ──────────────── Helpers ────────────────

async def _resolve_lineage(db, coll_name: str, doc: Dict[str, Any]) -> Dict[str, Optional[str]]:
    """Resuelve la jerarquía empresa → cliente → objetivo → asignación.

    Para cada entidad busca los IDs necesarios en el propio doc o navegando
    por las relaciones. Devuelve un dict con todos los IDs encontrados;
    campos no aplicables son None.
    """
    lineage: Dict[str, Optional[str]] = {
        "empresa_id": doc.get("empresa_id"),
        "cliente_id": doc.get("cliente_id"),
        "objetivo_id": doc.get("objetivo_id"),
        "asignacion_id": doc.get("asignacion_id"),
        "empleado_id": doc.get("empleado_id") or doc.get("usuario_id"),
    }

    if coll_name == "empresas":
        lineage["empresa_id"] = doc.get("id") or lineage["empresa_id"]

    elif coll_name == "clientes":
        lineage["cliente_id"] = doc.get("id") or lineage["cliente_id"]

    elif coll_name == "usuarios":
        # empleado_id = el propio id
        lineage["empleado_id"] = doc.get("id") or lineage["empleado_id"]
        # Si no tiene cliente_id directo, podríamos buscar por asignaciones
        # activas, pero para simplificar se guarda bajo "general" si falta.

    elif coll_name == "attendance_sessions":
        # session → usuario_id → cliente activo (mejor esfuerzo)
        if not lineage["empleado_id"] and doc.get("user_id"):
            lineage["empleado_id"] = doc["user_id"]

    elif coll_name == "rondines":
        # sesión de rondín ya trae objetivo/asignacion/empresa
        pass

    elif coll_name == "bitacora":
        pass

    elif coll_name == "incidencias":
        pass

    return lineage


def _is_http_url(v: Any) -> bool:
    return isinstance(v, str) and (v.startswith("http://") or v.startswith("https://"))


def _base64_size_bytes(b64: str) -> int:
    """Estima bytes decodificados de un string base64 sin decodificar."""
    if not b64:
        return 0
    s = b64.split(",", 1)[-1].strip()
    # Cada 4 chars base64 = 3 bytes (menos padding)
    return (len(s) * 3) // 4


# ──────────────── Handlers por colección ────────────────

async def _upload_and_patch(
    db, coll_name: str, filter_: dict, field_set: Dict[str, Any],
    stats: Stats, dry_run: bool,
) -> None:
    if dry_run:
        return
    await db[coll_name].update_one(filter_, {"$set": field_set})


async def process_empresas(db, args, stats: Stats) -> None:
    # Iter 56.1 — También procesamos `logo_url` cuando contiene un data URI
    # (base64 embebido como URL — formato legacy del frontend).
    q = db.empresas.find(
        {"$or": [
            {"logo_base64": {"$type": "string", "$ne": ""}},
            {"logo": {"$type": "string", "$ne": ""}},
            {"logo_url": {"$type": "string", "$regex": "^data:"}},
        ]},
        {"id": 1, "logo_base64": 1, "logo": 1, "logo_url": 1, "logo_key": 1, "nombre": 1},
    )
    if args.limit > 0:
        q = q.limit(args.limit)
    async for d in q:
        stats.scanned += 1
        # Prefer logo_base64, then logo, then data-URI dentro de logo_url
        b64 = d.get("logo_base64") or d.get("logo")
        if not b64:
            lu = d.get("logo_url") or ""
            if lu.startswith("data:"):
                b64 = lu
        if not b64 or _is_http_url(b64):
            stats.skipped_empty += 1
            continue
        if d.get("logo_key"):
            stats.skipped_already += 1
            continue
        est = _base64_size_bytes(b64)
        if est > args.max_size_mb * 1024 * 1024:
            stats.skipped_size += 1
            continue
        try:
            key = st.key_for_empresa_logo(d["id"])
            r = await st.put_base64(
                key_prefix_fn=lambda **_k: key,
                base64_data=b64, key_override=key,
                metadata={"migrated_from": "mongodb", "empresa_id": d["id"]},
                dry_run=args.dry_run,
            )
            unset: Dict[str, Any] = {} if args.keep_base64 else {
                "logo_base64": "",
                "logo": "",
                "logo_url": "",  # el data URI dejó de ser útil
            }
            upd: Dict[str, Any] = {"$set": {"logo_key": r["key"]}}
            if unset:
                upd["$unset"] = unset
            if not args.dry_run:
                await db.empresas.update_one({"id": d["id"]}, upd)
            stats.uploaded += 1
            stats.bytes_total += r["size"]
            log.info("empresa %s: logo → %s", d.get("nombre", "?")[:30], r["key"][-60:])
        except Exception as e:
            stats.failed += 1
            stats.errors.append(f"empresas/{d.get('id')}: {e}")


async def process_clientes(db, args, stats: Stats) -> None:
    q = db.clientes.find(
        {"$or": [
            {"logo_base64": {"$type": "string", "$ne": ""}},
            {"logo": {"$type": "string", "$ne": ""}},
            {"logo_url": {"$type": "string", "$regex": "^data:"}},
        ]},
        {"id": 1, "empresa_id": 1, "logo_base64": 1, "logo": 1, "logo_url": 1, "logo_key": 1, "nombre": 1},
    )
    if args.limit > 0:
        q = q.limit(args.limit)
    async for d in q:
        stats.scanned += 1
        b64 = d.get("logo_base64") or d.get("logo")
        if not b64:
            lu = d.get("logo_url") or ""
            if lu.startswith("data:"):
                b64 = lu
        if not b64 or _is_http_url(b64):
            stats.skipped_empty += 1
            continue
        if d.get("logo_key"):
            stats.skipped_already += 1
            continue
        est = _base64_size_bytes(b64)
        if est > args.max_size_mb * 1024 * 1024:
            stats.skipped_size += 1
            continue
        try:
            key = st.key_for_cliente_logo(d["empresa_id"], d["id"])
            r = await st.put_base64(
                key_prefix_fn=lambda **_k: key,
                base64_data=b64, key_override=key,
                metadata={"migrated_from": "mongodb", "cliente_id": d["id"]},
                dry_run=args.dry_run,
            )
            unset: Dict[str, Any] = {} if args.keep_base64 else {
                "logo_base64": "", "logo": "", "logo_url": "",
            }
            upd: Dict[str, Any] = {"$set": {"logo_key": r["key"]}}
            if unset:
                upd["$unset"] = unset
            if not args.dry_run:
                await db.clientes.update_one({"id": d["id"]}, upd)
            stats.uploaded += 1
            stats.bytes_total += r["size"]
            log.info("cliente %s: logo → %s", d.get("nombre", "?")[:30], r["key"][-60:])
        except Exception as e:
            stats.failed += 1
            stats.errors.append(f"clientes/{d.get('id')}: {e}")


async def process_usuarios(db, args, stats: Stats) -> None:
    # Procesamos 3 campos distintos del mismo doc: foto_login_base64,
    # daem_foto_base64, acreditacion_foto_base64.
    q = db.usuarios.find(
        {"$or": [
            {"foto_login_base64": {"$exists": True, "$ne": None, "$ne": ""}},
            {"daem_foto_base64": {"$exists": True, "$ne": None, "$ne": ""}},
            {"acreditacion_foto_base64": {"$exists": True, "$ne": None, "$ne": ""}},
        ]},
        {
            "id": 1, "empresa_id": 1,
            "foto_login_base64": 1, "foto_login_url": 1,
            "daem_foto_base64": 1, "daem_foto_url": 1,
            "acreditacion_foto_base64": 1, "acreditacion_foto_url": 1,
            "nombre": 1, "codigo_empleado": 1,
        },
    )
    if args.limit > 0:
        q = q.limit(args.limit)
    FIELDS = [
        ("foto_login_base64", "foto_login_url", "profile"),
        ("daem_foto_base64", "daem_foto_url", "daem"),
        ("acreditacion_foto_base64", "acreditacion_foto_url", "acreditacion"),
    ]
    async for d in q:
        stats.scanned += 1
        updates_set: Dict[str, Any] = {}
        updates_unset: Dict[str, Any] = {}
        # Lineage: necesitamos un cliente_id, si no existe, "general"
        cliente_id = d.get("cliente_id") or "general"
        for src_field, dst_field, kind in FIELDS:
            b64 = d.get(src_field)
            if not b64 or _is_http_url(b64):
                continue
            if d.get(dst_field):
                continue
            est = _base64_size_bytes(b64)
            if est > args.max_size_mb * 1024 * 1024:
                stats.skipped_size += 1
                continue
            try:
                key = st.key_for_empleado_foto(
                    d["empresa_id"], cliente_id, d["id"], kind=kind,
                )
                r = await st.put_base64(
                    key_prefix_fn=lambda **_k: key,
                    base64_data=b64, key_override=key,
                    metadata={
                        "migrated_from": "mongodb", "empleado_id": d["id"],
                        "kind": kind,
                    },
                    dry_run=args.dry_run,
                )
                updates_set[dst_field] = r["url"]
                if not args.keep_base64:
                    updates_unset[src_field] = ""
                stats.uploaded += 1
                stats.bytes_total += r["size"]
            except Exception as e:
                stats.failed += 1
                stats.errors.append(f"usuarios/{d.get('id')}/{src_field}: {e}")
        if updates_set and not args.dry_run:
            op = {"$set": updates_set}
            if updates_unset:
                op["$unset"] = updates_unset
            await db.usuarios.update_one({"id": d["id"]}, op)
        if updates_set:
            log.info(
                "usuario %s: migrado %d foto(s)",
                d.get("codigo_empleado") or d.get("nombre", "?")[:30],
                len(updates_set),
            )


async def process_bitacora(db, args, stats: Stats) -> None:
    # Iter 56 — Query con $type para excluir null/non-string de forma limpia.
    q = db.bitacora.find(
        {"$or": [
            {"evidencia_base64": {"$type": "string", "$ne": ""}},
            {"evidencias_base64": {"$type": "array", "$ne": []}},
        ]},
        {
            "id": 1, "empresa_id": 1, "cliente_id": 1,
            "objetivo_id": 1, "asignacion_id": 1,
            "evidencia_base64": 1, "evidencia_url": 1,
            "evidencias_base64": 1, "evidencias_url": 1,
        },
    )
    if args.limit > 0:
        q = q.limit(args.limit)
    async for d in q:
        stats.scanned += 1
        cliente_id = d.get("cliente_id") or "general"
        objetivo_id = d.get("objetivo_id") or "general"
        asignacion_id = d.get("asignacion_id") or "general"

        updates_set: Dict[str, Any] = {}
        updates_unset: Dict[str, Any] = {}

        # Single evidencia_base64 (legacy single-photo)
        single = d.get("evidencia_base64")
        if single and not _is_http_url(single) and not d.get("evidencia_url"):
            est = _base64_size_bytes(single)
            if est > args.max_size_mb * 1024 * 1024:
                stats.skipped_size += 1
            else:
                try:
                    key = st.key_for_bitacora_foto(
                        d["empresa_id"], cliente_id, objetivo_id,
                        asignacion_id, d["id"], "evidencia-0",
                    )
                    r = await st.put_base64(
                        key_prefix_fn=lambda **_k: key,
                        base64_data=single, key_override=key,
                        metadata={"migrated_from": "mongodb"},
                        dry_run=args.dry_run,
                    )
                    updates_set["evidencia_url"] = r["url"]
                    if not args.keep_base64:
                        updates_unset["evidencia_base64"] = ""
                    stats.uploaded += 1
                    stats.bytes_total += r["size"]
                except Exception as e:
                    stats.failed += 1
                    stats.errors.append(f"bitacora/{d['id']}/evidencia: {e}")

        # Array evidencias_base64
        arr = d.get("evidencias_base64") or []
        if arr:
            urls: List[str] = []
            uploaded_count = 0
            for i, b64 in enumerate(arr):
                if not b64 or _is_http_url(b64):
                    urls.append(b64 if _is_http_url(b64) else "")
                    continue
                est = _base64_size_bytes(b64)
                if est > args.max_size_mb * 1024 * 1024:
                    stats.skipped_size += 1
                    urls.append("")
                    continue
                try:
                    key = st.key_for_bitacora_foto(
                        d["empresa_id"], cliente_id, objetivo_id,
                        asignacion_id, d["id"], f"evidencia-{i}",
                    )
                    r = await st.put_base64(
                        key_prefix_fn=lambda **_k: key,
                        base64_data=b64, key_override=key,
                        metadata={"migrated_from": "mongodb", "index": str(i)},
                        dry_run=args.dry_run,
                    )
                    urls.append(r["url"])
                    uploaded_count += 1
                    stats.bytes_total += r["size"]
                except Exception as e:
                    stats.failed += 1
                    stats.errors.append(f"bitacora/{d['id']}/evidencias[{i}]: {e}")
                    urls.append("")
            stats.uploaded += uploaded_count
            if uploaded_count > 0:
                updates_set["evidencias_url"] = [u for u in urls if u]
                if not args.keep_base64:
                    updates_unset["evidencias_base64"] = ""

        if updates_set and not args.dry_run:
            op = {"$set": updates_set}
            if updates_unset:
                op["$unset"] = updates_unset
            await db.bitacora.update_one({"id": d["id"]}, op)
        if updates_set:
            log.info("bitacora %s: migrado %s", d["id"][:8], list(updates_set.keys()))


async def process_rondines(db, args, stats: Stats) -> None:
    q = db.rondines.find(
        {"fotos.foto_base64": {"$exists": True}},
        {
            "id": 1, "empresa_id": 1, "cliente_id": 1,
            "objetivo_id": 1, "asignacion_id": 1, "fotos": 1,
        },
    )
    if args.limit > 0:
        q = q.limit(args.limit)
    async for d in q:
        stats.scanned += 1
        cliente_id = d.get("cliente_id") or "general"
        objetivo_id = d.get("objetivo_id") or "general"
        asignacion_id = d.get("asignacion_id") or "general"

        fotos = d.get("fotos", [])
        if not fotos:
            stats.skipped_empty += 1
            continue

        changed = False
        for i, f in enumerate(fotos):
            b64 = f.get("foto_base64")
            if not b64 or _is_http_url(b64):
                continue
            if f.get("foto_url"):
                continue
            est = _base64_size_bytes(b64)
            if est > args.max_size_mb * 1024 * 1024:
                stats.skipped_size += 1
                continue
            try:
                key = st.key_for_rondin_foto(
                    d["empresa_id"], cliente_id, objetivo_id,
                    asignacion_id, d["id"], f.get("id") or f"foto-{i}",
                )
                r = await st.put_base64(
                    key_prefix_fn=lambda **_k: key,
                    base64_data=b64, key_override=key,
                    metadata={"migrated_from": "mongodb", "index": str(i)},
                    dry_run=args.dry_run,
                )
                fotos[i]["foto_url"] = r["url"]
                if not args.keep_base64:
                    fotos[i].pop("foto_base64", None)
                stats.uploaded += 1
                stats.bytes_total += r["size"]
                changed = True
            except Exception as e:
                stats.failed += 1
                stats.errors.append(f"rondines/{d['id']}/fotos[{i}]: {e}")

        if changed and not args.dry_run:
            await db.rondines.update_one({"id": d["id"]}, {"$set": {"fotos": fotos}})
        if changed:
            log.info("rondin %s: migrado %d fotos", d["id"][:8], sum(1 for x in fotos if x.get("foto_url")))


async def process_incidencias(db, args, stats: Stats) -> None:
    q = db.incidencias.find(
        {"$or": [
            {"evidencias_base64": {"$exists": True, "$ne": [], "$ne": None}},
            {"evidencias": {"$exists": True, "$ne": [], "$ne": None}},
        ]},
        {
            "id": 1, "empresa_id": 1, "cliente_id": 1,
            "objetivo_id": 1, "asignacion_id": 1,
            "evidencias_base64": 1, "evidencias": 1, "evidencias_url": 1,
        },
    )
    if args.limit > 0:
        q = q.limit(args.limit)
    async for d in q:
        stats.scanned += 1
        cliente_id = d.get("cliente_id") or "general"
        objetivo_id = d.get("objetivo_id") or "general"
        asignacion_id = d.get("asignacion_id") or "general"

        arr = d.get("evidencias_base64") or d.get("evidencias") or []
        if not arr:
            stats.skipped_empty += 1
            continue

        urls: List[str] = []
        uploaded_count = 0
        for i, b64 in enumerate(arr):
            if not b64 or _is_http_url(b64):
                if _is_http_url(b64):
                    urls.append(b64)
                continue
            est = _base64_size_bytes(b64)
            if est > args.max_size_mb * 1024 * 1024:
                stats.skipped_size += 1
                continue
            try:
                key = st.key_for_incidencia_foto(
                    d["empresa_id"], cliente_id, objetivo_id,
                    asignacion_id, d["id"], f"evidencia-{i}",
                )
                r = await st.put_base64(
                    key_prefix_fn=lambda **_k: key,
                    base64_data=b64, key_override=key,
                    metadata={"migrated_from": "mongodb", "index": str(i)},
                    dry_run=args.dry_run,
                )
                urls.append(r["url"])
                uploaded_count += 1
                stats.bytes_total += r["size"]
            except Exception as e:
                stats.failed += 1
                stats.errors.append(f"incidencias/{d['id']}/evidencias[{i}]: {e}")

        stats.uploaded += uploaded_count
        if uploaded_count > 0 and not args.dry_run:
            op: Dict[str, Any] = {"$set": {"evidencias_url": urls}}
            if not args.keep_base64:
                op["$unset"] = {"evidencias_base64": "", "evidencias": ""}
            await db.incidencias.update_one({"id": d["id"]}, op)
        if uploaded_count > 0:
            log.info("incidencia %s: migrado %d evidencias", d["id"][:8], uploaded_count)


# ──────────────── Main ────────────────

HANDLERS = {
    "empresas": process_empresas,
    "clientes": process_clientes,
    "usuarios": process_usuarios,
    "bitacora": process_bitacora,
    "rondines": process_rondines,
    "incidencias": process_incidencias,
}


async def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--collection", action="append", default=[],
                    help="procesa solo estas colecciones")
    ap.add_argument("--limit", type=int, default=0,
                    help="límite de docs por colección (0=sin límite)")
    ap.add_argument("--keep-base64", action="store_true",
                    help="no borra el campo base64 después de subir")
    ap.add_argument("--max-size-mb", type=int, default=15,
                    help="skip docs con base64 más grande que N MB")
    args = ap.parse_args()

    log.info("Conectando a MongoDB…")
    client, uri = await resolve_mongo_client()
    db = client[get_db_name()]

    cols = args.collection or list(HANDLERS.keys())
    unknown = set(cols) - set(HANDLERS.keys())
    if unknown:
        log.error("Colecciones desconocidas: %s. Válidas: %s", unknown, list(HANDLERS.keys()))
        sys.exit(2)

    log.info("Modo %s | Colecciones: %s | keep_base64=%s | max_size=%dMB",
             "DRY-RUN" if args.dry_run else "REAL", cols, args.keep_base64, args.max_size_mb)

    totals = Stats()
    t0 = time.time()
    for coll in cols:
        log.info("━━━ Procesando %s ━━━", coll)
        s = Stats()
        try:
            await HANDLERS[coll](db, args, s)
        except Exception as e:
            log.exception("Handler %s falló", coll)
            s.errors.append(f"HANDLER FAIL: {e}")
        log.info(
            "%s: scanned=%d uploaded=%d failed=%d skipped(empty=%d size=%d already=%d) bytes=%.2fMB",
            coll, s.scanned, s.uploaded, s.failed,
            s.skipped_empty, s.skipped_size, s.skipped_already,
            s.bytes_total / 1024 / 1024,
        )
        for k in ("scanned", "uploaded", "skipped_empty", "skipped_size",
                  "skipped_already", "failed", "bytes_total"):
            setattr(totals, k, getattr(totals, k) + getattr(s, k))
        totals.errors.extend(s.errors)

    dt = time.time() - t0
    log.info("━━━━━━━━━━━━━━━ RESUMEN ━━━━━━━━━━━━━━━")
    log.info("Tiempo: %.1fs", dt)
    log.info("Scanned: %d", totals.scanned)
    log.info("Uploaded: %d (%.2f MB)", totals.uploaded, totals.bytes_total / 1024 / 1024)
    log.info("Skipped (empty/size/already): %d/%d/%d",
             totals.skipped_empty, totals.skipped_size, totals.skipped_already)
    log.info("Failed: %d", totals.failed)
    if totals.errors:
        log.warning("Errores:")
        for e in totals.errors[:30]:
            log.warning("  %s", e)
        if len(totals.errors) > 30:
            log.warning("  ...y %d más", len(totals.errors) - 30)
    client.close()
    sys.exit(0 if totals.failed == 0 else 1)


if __name__ == "__main__":
    asyncio.run(main())
