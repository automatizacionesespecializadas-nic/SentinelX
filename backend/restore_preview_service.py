"""
SentinelX — Iter 53
════════════════════════════════════════════════════════════════════════
Restore con Diff-Preview.

Flujo:
    (1) preview: descarga archive.gz de Drive → mongorestore a mongo
        LOCAL del pod (aislado, no toca prod) → itera colecciones y
        computa diff contra el target de producción → persiste el
        resumen con `preview_id` y TTL de 30 min.

    (2) apply: usando `preview_id`, aplica el modo elegido contra prod:
        - recover_deleted: insert_many de los docs 'missing_in_prod'
        - apply_modifications: replace_one de los docs 'modified'
        - full_restore: mongorestore --archive contra el URI de prod

Diseño:
    - Aislamiento: el temp DB vive SOLO en mongo local del pod
      (mongodb://localhost:27017 → `sentinelx_preview_<uuid>`). Nunca
      se escribe en Atlas hasta el paso apply.
    - Streaming por colección: para colecciones grandes iteramos por
      lotes con `.find({_id: {$in: batch}})` para no cargar todo a RAM.
    - Hash de contenido: se serializa el doc a BSON canónico y se
      hashea con SHA256 para detectar modificaciones sin cargar full
      docs en memoria del cliente.
    - TTL: `backup_restore_previews` tiene índice TTL sobre
      `expires_at`; cleanup del temp DB en el mismo paso.
"""
from __future__ import annotations

import asyncio
import hashlib
import logging
import shutil
import time
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Optional
from urllib.parse import urlparse

import bson
from motor.motor_asyncio import AsyncIOMotorClient

from backup_bootstrap import APP_CACHE_DIR
from backup_service import (
    BACKUP_LOCAL_DIR,
    _download_file,
    decrypt_uri,
    get_mongorestore_path,
    mask_uri,
)

log = logging.getLogger("sentinelx.backup.preview")

# Iter 53.4 — In-DB collection-prefix aislamiento.
#
# HISTORIA (para no repetir errores):
#   • Iter 53.0: temp DB en mongo local del pod → falló en K8s
#     porque el pod prod no tiene mongod local.
#   • Iter 53.3: temp DB en la MISMA cluster de Atlas del target
#     (`sentinelx_preview_<uuid>`) → falló porque el usuario Atlas
#     típico tiene `readWrite@sentinelx` (scoped), no
#     `readWriteAnyDatabase`. Al intentar listCollections sobre otro
#     DB → HTTP 500 "not authorized on sentinelx_preview_XXX to
#     execute command listCollections { code: 13, Unauthorized }".
#   • Iter 53.4: MISMA DB (`sentinelx`), pero cada colección
#     restaurada con un prefijo único `__sxpreview_<uuid16>__`.
#     mongorestore remapping via $-substitution:
#       --nsFrom "sentinelx.$coll" --nsTo "sentinelx.__sxpreview_XXX__$coll"
#     Ventajas:
#       - Usa exactamente los mismos permisos que la app ya tiene.
#       - Zero DB new → zero riesgo Atlas Unauthorized.
#     Trade-offs:
#       - Aparecen ~40 colecciones prefixed durante el preview
#         (visible en Atlas UI pero limpiadas en drop_preview).
#       - Cleanup DEBE ser 100% determinístico (drop_collection filtered
#         por prefix exacto).
COLL_PREFIX_BASE = "__sxpreview_"  # doble underscore señala colección temporal a devs
PREVIEW_TTL_MIN = 30
SAMPLE_LIMIT = 10  # docs de muestra por categoría (compat con UI vieja)

# Iter 53.1 — Guardrails contra OOM / event-loop stalling.
BATCH_SIZE = 500
LARGE_COLLECTION_THRESHOLD = 50_000  # skip full-content diff arriba de esto
YIELD_EVERY_N_DOCS = 2000  # asyncio.sleep(0) para no bloquear el loop

# Iter 54 — Fase A: guardar hasta N _ids por categoría en el preview_doc
# para permitir paginación + búsqueda + selección granular en el frontend.
# 5000 ids ≈ 120KB (24 bytes/id) → seguro para el 16MB doc limit de Mongo
# incluso con 100+ colecciones.
MAX_IDS_STORED_PER_CATEGORY = 5000


# ══════════════════════════════════════════════════════════════════════
# Iter 55 — Context manager para restaurar archive en mongod embebido
# ══════════════════════════════════════════════════════════════════════
# Se usa desde apply_preview, list_docs_paginated, y get_doc_detail para
# tener acceso a los docs del backup SIN persistir colecciones en Atlas.
#
# Trade-off: cada uso arranca + restaura + para mongod (~5-10s overhead).
# Alternativa: cachear el mongod embebido por preview_id durante N min.
# Por ahora vamos con el approach simple; se puede optimizar después.

from contextlib import asynccontextmanager


@asynccontextmanager
async def _restore_archive_to_embedded(
    preview_doc: dict,
    ns_include: Optional[list[str]] = None,
):
    """
    Iter 55 — Context manager: arranca mongod embebido, restaura el
    archive del preview, yields (local_db, archive_db_name), y al salir
    detiene mongod + limpia data.

    Iter 55.5 — Auto re-download del archive si no existe en disco.
    Los pods de K8s son efímeros: si el pod reinicia entre el preview y
    el apply, el archive local se pierde. Aquí lo re-descargamos de
    Drive automáticamente usando el `drive_file_id` guardado en el
    preview record.

    Iter 55.6 — `ns_include` permite restaurar SOLO las colecciones
    listadas (formato "dbname.collname"). Con esto, el flujo de apply
    puede restaurar 79 docs en lugar de 854k, evitando OOM del mongod
    embebido en el pod K8s. Además, retry con paralelización reducida
    si falla con "socket unexpectedly closed" o similar (típico OOM).

    Uso:
        async with _restore_archive_to_embedded(preview) as (local_db, db_name):
            docs = local_db["usuarios"].find({...})
    """
    from embedded_mongod import (
        start_embedded_mongod, stop_embedded_mongod,
        run_mongorestore_to_embedded,
    )
    archive_path = Path(preview_doc["archive_path"])

    # Iter 55.5 — Auto re-download si el archive no existe en disco.
    # Común tras restart del pod (K8s efímero) o si el TTL local expiró.
    if not archive_path.exists():
        drive_file_id = preview_doc.get("drive_file_id")
        if not drive_file_id:
            raise RuntimeError(
                f"Archive del preview no existe en disco ({archive_path}) "
                "y no hay drive_file_id en el preview record para recuperarlo. "
                "Vuelve a analizar el backup para generar un preview nuevo."
            )
        log.warning(
            "preview[%s] archive perdido en disco (%s) → re-descargando de Drive "
            "file_id=%s",
            preview_doc["id"][:8], archive_path, drive_file_id[:10] if drive_file_id else "?",
        )
        # Aseguramos que el directorio exista
        archive_path.parent.mkdir(parents=True, exist_ok=True)
        try:
            await asyncio.to_thread(_download_file, drive_file_id, archive_path)
        except Exception as e:
            raise RuntimeError(
                f"No se pudo re-descargar el archive de Drive: "
                f"{type(e).__name__}: {str(e)[:200]}. "
                "El backup puede haber sido eliminado, o Drive está inaccesible."
            ) from e
        if not archive_path.exists():
            raise RuntimeError(
                f"Archive del preview no existe en disco tras re-descarga ({archive_path})."
            )
        log.info(
            "preview[%s] re-descarga OK → %s bytes",
            preview_doc["id"][:8], archive_path.stat().st_size,
        )

    mongorestore = get_mongorestore_path() or shutil.which("mongorestore")
    if not mongorestore:
        raise RuntimeError("mongorestore no está disponible en el pod")

    em = await start_embedded_mongod(preview_doc["id"])
    try:
        # Iter 55.6 — Restore con retry: si el mongod embebido se muere
        # con "socket unexpectedly closed" (típico OOM en pods K8s con
        # límites de memoria), reintentar con paralelización 1.
        rc, _stdout, mr_stderr = await run_mongorestore_to_embedded(
            mongorestore, archive_path, em,
            ns_include=ns_include,
            parallel_collections=4,
        )
        if rc != 0 and (
            "socket was unexpectedly closed" in mr_stderr
            or "EOF" in mr_stderr
            or "connection(" in mr_stderr
        ):
            log.warning(
                "preview[%s] mongorestore embebido murió (rc=%s). "
                "Reintentando con paralelización 1…",
                preview_doc["id"][:8], rc,
            )
            # Detener y arrancar mongod nuevo para retry limpio
            try:
                await stop_embedded_mongod(em)
            except Exception:
                pass
            em = await start_embedded_mongod(preview_doc["id"])
            rc, _stdout, mr_stderr = await run_mongorestore_to_embedded(
                mongorestore, archive_path, em,
                ns_include=ns_include,
                parallel_collections=1,
                timeout_sec=2400,
            )
        if rc != 0:
            raise RuntimeError(
                f"mongorestore al mongod embebido falló rc={rc}: "
                f"{mr_stderr[-500:]}"
            )
        client = AsyncIOMotorClient(em.uri, serverSelectionTimeoutMS=5000)
        db_name = preview_doc.get("archive_db_name") or preview_doc.get("src_db_name")
        local_db = client[db_name]
        try:
            yield local_db, db_name
        finally:
            client.close()
    finally:
        try:
            await stop_embedded_mongod(em)
        except Exception as e:
            log.warning("stop_embedded_mongod failed: %s", e)

# Iter 53.1 — Lock global: sólo 1 preview simultáneo por proceso.
_PREVIEW_LOCK = asyncio.Lock()


def _make_coll_prefix(preview_id: str) -> str:
    """
    Iter 53.4 — Genera el prefijo determinístico para colecciones del
    preview: `__sxpreview_<uuid16>__`.

    Total: 22 caracteres. Namespace limit de Mongo es 235 chars, así que
    queda espacio para nombres de colecciones hasta 213 chars (más que
    suficiente).
    """
    short = preview_id.replace("-", "")[:16]
    return f"{COLL_PREFIX_BASE}{short}__"


# ══════════════════════════════════════════════════════════════════════
# Helpers
# ══════════════════════════════════════════════════════════════════════
def _extract_db_name_from_uri(uri: str) -> str:
    """Extrae el nombre de la DB de un mongo URI (path después del host)."""
    parsed = urlparse(uri)
    # parsed.path viene como "/dbname" — quitamos el "/"
    db_name = (parsed.path or "/").lstrip("/")
    # Puede tener query string ya cortada por urlparse; sanity-check
    if "?" in db_name:
        db_name = db_name.split("?")[0]
    return db_name or "sentinelx"


def _make_base_uri(prod_uri: str) -> str:
    """
    Iter 53.3 — Retorna la URI de la MISMA cluster que la de producción
    pero SIN nombre de DB en el path. Esto permite usar la misma
    conexión (credenciales, TLS, srv resolution) para lecturas de:
      - la DB de producción (`sentinelx`)
      - el DB temporal del preview (`sentinelx_preview_<uuid>`)
    sin exponer accidentalmente el DB name del path.

    Ejemplo:
      in : mongodb+srv://u:p@cluster.net/sentinelx?retryWrites=true
      out: mongodb+srv://u:p@cluster.net/?retryWrites=true
    """
    parsed = urlparse(prod_uri)
    # Reconstruir sin el path (o con "/" vacío)
    scheme = parsed.scheme
    netloc = parsed.netloc
    query = parsed.query
    frag = parsed.fragment
    rebuilt = f"{scheme}://{netloc}/"
    if query:
        rebuilt += f"?{query}"
    if frag:
        rebuilt += f"#{frag}"
    return rebuilt


def _bson_canonical_hash(doc: dict) -> str:
    """Hash SHA256 del documento serializado a BSON canónico.

    Nota: excluimos el _id porque ya es la key de comparación. Cambios
    reales de contenido en cualquier otro campo se detectan.
    """
    stripped = {k: v for k, v in doc.items() if k != "_id"}
    try:
        raw = bson.encode(stripped)
    except Exception:
        # Fallback: serialize a repr estable
        raw = repr(sorted(stripped.items())).encode("utf-8", "replace")
    return hashlib.sha256(raw).hexdigest()


def _id_to_storable(_id: Any) -> Any:
    """
    Iter 54 — Convierte un _id a un formato JSON-serializable y
    Mongo-storable (dentro del preview doc). ObjectId → str; otros
    tipos primitivos se preservan.
    """
    from bson import ObjectId
    if isinstance(_id, ObjectId):
        return {"__oid": str(_id)}
    if isinstance(_id, (str, int, float, bool)):
        return _id
    if _id is None:
        return None
    # Fallback: string
    return str(_id)


def _storable_to_id(stored: Any) -> Any:
    """
    Iter 54 — Reverso de `_id_to_storable`: reconstruye el _id original
    para queries contra Mongo.
    """
    from bson import ObjectId
    if isinstance(stored, dict) and "__oid" in stored:
        try:
            return ObjectId(stored["__oid"])
        except Exception:
            return stored["__oid"]
    return stored


def _id_display(_id: Any) -> str:
    """Retorna el _id formateado para mostrar en UI (safe)."""
    from bson import ObjectId
    if isinstance(_id, ObjectId):
        return str(_id)
    return str(_id)[:80] if _id is not None else ""


async def _run_mongorestore_to_temp(
    dest_uri: str,
    archive_path: Path,
    src_db_name: str,
    coll_prefix: str,
    timeout_sec: int = 1800,
) -> tuple[int, str, list[str], str]:
    """
    Iter 53.4 — Ejecuta mongorestore contra la MISMA DB de producción
    pero remapeando CADA colección con un prefijo único.

    Iter 53.5 — Ahora TAMBIÉN parsea la stderr de mongorestore para
    extraer la lista de colecciones restauradas (sin llamar
    `listCollections` sobre la DB — Atlas con rol scoped-per-collection
    puede rechazar ese comando con `code:13 Unauthorized`).

    Iter 53.8 — Auto-detecta el DB name REAL del archive (usando el
    pre-scan --dryRun). Si el archive contiene un db name distinto al
    esperado (ej. archive fue creado dumpeando `tdc` pero el URI target
    apunta a `sentinelx`), USA el db name real del archive para el
    remap. Retorna el db name usado para que el caller lo persista.

    Ejemplo de remap:
      sentinelx.usuarios          → sentinelx.__sxpreview_ABC__usuarios
      sentinelx.audit_log         → sentinelx.__sxpreview_ABC__audit_log

    Retorna (returncode, stderr_tail, restored_collections, effective_db_name).
    """
    mongorestore = get_mongorestore_path() or shutil.which("mongorestore")
    if not mongorestore:
        raise RuntimeError("mongorestore no está disponible en el pod")

    # ═══════════════════════════════════════════════════════════════════
    # Iter 53.8 — PRE-STEP: --dryRun UNIVERSAL para enumerar el archive
    # y auto-detectar el DB name real dentro del archive.
    # ═══════════════════════════════════════════════════════════════════
    # Corremos mongorestore --dryRun ANTES del restore real. Este comando
    # NO escribe nada a la DB (dry-run), pero enumera las colecciones
    # presentes en el archive. Su output es estable entre versiones y
    # arquitecturas (aarch64/x86_64) porque el formato del archive es
    # binario canónico BSON, no depende del binary target.
    #
    # Iter 53.8 — Ahora usamos un pattern UNIVERSAL que descubre CUALQUIER
    # `<db>.<coll>` en el archive. Antes solo buscábamos por el `src_db_name`
    # esperado (derivado del URI del target), pero el archive puede contener
    # un db name DIFERENTE (ej. target URI = `sentinelx` pero archive
    # dumpeado de `tdc`). Ahora detectamos y usamos el db name REAL.
    import re
    pre_collections: set[str] = set()
    detected_db: Optional[str] = None
    db_coll_map: dict[str, set[str]] = {}
    try:
        # Iter 53.8 — timeout reducido de 120s → 45s. Si --dryRun tarda
        # más que eso, es porque Atlas está inaccesible; mejor fallar
        # rápido que colgar el backend por 2 minutos.
        # Iter 53.8 — Añadir serverSelectionTimeoutMS=5000 al URI para
        # que mongorestore no se cuelgue esperando conexión Atlas.
        # Iter 53.8.1 — Defensive: si el URI no tiene "/" antes del "?",
        # agregarlo. Ej: "mongodb://host:port" → "mongodb://host:port/".
        # Esto previene URIs mal-formados si el caller pasa un URI raw.
        fast_uri = dest_uri
        # Asegurar path presente
        if "://" in fast_uri:
            scheme_and_rest = fast_uri.split("://", 1)
            after_scheme = scheme_and_rest[1]
            # Si no hay "/" en la parte post-scheme, o el "?" viene antes
            # del "/", agregar "/" al final del host
            if "/" not in after_scheme:
                fast_uri = fast_uri + "/"
            elif "?" in after_scheme and after_scheme.index("?") < after_scheme.index("/"):
                # URI raro: host?query sin path — recuperable
                host_part, query_part = after_scheme.split("?", 1)
                fast_uri = f"{scheme_and_rest[0]}://{host_part}/?{query_part}"
        if "serverSelectionTimeoutMS" not in fast_uri:
            sep = "&" if "?" in fast_uri else "?"
            fast_uri = f"{fast_uri}{sep}serverSelectionTimeoutMS=8000"
        dry_cmd = [
            mongorestore,
            f"--uri={fast_uri}",
            f"--archive={archive_path}",
            "--gzip",
            "--dryRun",
            "--verbose",
        ]
        log.info("preview[pre-scan] --dryRun sobre archive %s", archive_path)
        dry_proc = await asyncio.create_subprocess_exec(
            *dry_cmd,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            start_new_session=True,
        )
        dry_stdout_b, dry_stderr_b = await asyncio.wait_for(
            dry_proc.communicate(), timeout=45,
        )
        dry_combined = (
            (dry_stdout_b or b"").decode("utf-8", "replace")
            + "\n"
            + (dry_stderr_b or b"").decode("utf-8", "replace")
        )
        # Iter 53.8 — UNIVERSAL pattern: captura CUALQUIER <db>.<coll>
        # dentro de líneas que efectivamente refieren a namespaces.
        # Excluir dbs de sistema y prefixed sxpreview leftovers.
        universal_pre_pattern = re.compile(
            r"\b([a-zA-Z_][A-Za-z0-9_-]{0,63})"     # db name
            r"\."
            r"([A-Za-z_][A-Za-z0-9_.\-]{0,120})"    # coll name
            r"\b"
        )
        SYSTEM_DBS = {"admin", "local", "config"}
        for line in dry_combined.splitlines():
            # Solo procesar líneas que mongorestore genera para namespaces reales
            if not any(kw in line for kw in (
                "archive prelude", "found collection", "reading metadata",
                "would restore", "restoring", "don't know what to do with",
            )):
                continue
            for m in universal_pre_pattern.finditer(line):
                db_cand = m.group(1)
                coll_cand = m.group(2)
                # Filtros defensivos
                if db_cand in SYSTEM_DBS:
                    continue
                if coll_cand.startswith("__sxpreview_"):
                    continue
                # Excluir false positives comunes (nombres de opciones/URL fragments)
                if db_cand in {"gz", "archive", "collection", "com", "net", "org"}:
                    continue
                db_coll_map.setdefault(db_cand, set()).add(coll_cand)

        # Elegir el db name más frecuente en el archive
        if db_coll_map:
            # Preferir src_db_name si aparece en el archive
            if src_db_name in db_coll_map:
                detected_db = src_db_name
            else:
                # Elegir el db con más colecciones (más probable ser el "real")
                detected_db = max(
                    db_coll_map.keys(),
                    key=lambda d: len(db_coll_map[d]),
                )
                if detected_db != src_db_name:
                    log.warning(
                        "preview[pre-scan] MISMATCH: URI apunta a db=%r pero "
                        "archive contiene db=%r con %s colecciones. "
                        "Otras dbs en archive: %s. Usando %r.",
                        src_db_name, detected_db,
                        len(db_coll_map[detected_db]),
                        {d: len(cs) for d, cs in db_coll_map.items()},
                        detected_db,
                    )
            pre_collections = db_coll_map[detected_db]

        log.info(
            "preview[pre-scan] dryRun rc=%s → db=%r %s colecciones "
            "(dbs vistos: %s)",
            dry_proc.returncode, detected_db, len(pre_collections),
            {d: len(cs) for d, cs in db_coll_map.items()},
        )
        if len(pre_collections) == 0:
            # Dry-run devolvió 0 colecciones → problema real (archive vacío)
            log.error(
                "preview[pre-scan] archive vacío. rc=%s dry_stdout[head]: %r | dry_stderr[head]: %r",
                dry_proc.returncode, dry_combined[:600], dry_combined[-600:],
            )
    except asyncio.TimeoutError:
        log.error(
            "preview[pre-scan] --dryRun TIMEOUT tras 45s. Atlas puede "
            "estar inaccesible o hay problema de red."
        )
        try:
            dry_proc.kill()
        except (ProcessLookupError, UnboundLocalError):
            pass
    except Exception as e:
        log.warning(
            "preview[pre-scan] --dryRun falló (continuando con restore real): %s", e,
        )

    # Iter 53.8 — Si detectamos un db name diferente, USARLO para el remap
    effective_db = detected_db or src_db_name

    # ═══════════════════════════════════════════════════════════════════
    # Iter 54.1 — PRE-DROP MANUAL de colecciones prefixed anteriores
    # ═══════════════════════════════════════════════════════════════════
    # ROOT CAUSE del error "Unauthorized listCollections":
    # El binario mongorestore, al recibir `--drop`, llama internamente al
    # comando `listCollections` para saber qué existe y dropearlo. En
    # Atlas con rol scoped-per-collection, este comando devuelve
    # Unauthorized (code:13) y ROMPE el restore.
    #
    # SOLUCIÓN (Six Sigma DMAIC):
    #   1. Quitar --drop del comando mongorestore.
    #   2. Drop manual con `drop_collection` (no requiere listCollections).
    #   3. Añadir --noIndexRestore para que el restore no vuelva a llamar
    #      listCollections al comparar índices contra prod.
    #   4. Los índices no se necesitan en el preview (colecciones
    #      transitorias). Al hacer apply, los docs se copian a la
    #      colección real que YA tiene sus índices.
    if pre_collections:
        try:
            from motor.motor_asyncio import AsyncIOMotorClient as _AIMC
            drop_client = _AIMC(
                dest_uri,
                serverSelectionTimeoutMS=8000,
                socketTimeoutMS=30000,
            )
            drop_db = drop_client[src_db_name]
            drop_count = 0
            for coll_name in pre_collections:
                prefixed = f"{coll_prefix}{coll_name}"
                try:
                    await drop_db.drop_collection(prefixed)
                    drop_count += 1
                except Exception as e:
                    # Si la colección no existe, silencioso.
                    # Si es Unauthorized, log y continua (probablemente rol
                    # scoped-per-collection sin drop tampoco). Estas
                    # colecciones normalmente no existen aún.
                    log.debug(
                        "preview[pre-drop] %s.%s falló (esperado si nueva): %s",
                        src_db_name, prefixed, str(e)[:100],
                    )
            drop_client.close()
            log.info(
                "preview[pre-drop] intentó drop de %s colecciones prefixed "
                "anteriores (drops OK: %s)",
                len(pre_collections), drop_count,
            )
        except Exception as e:
            log.warning(
                "preview[pre-drop] falló conexión para drop manual: %s. "
                "Continuando (colecciones probablemente no existían).", e,
            )

    # ═══════════════════════════════════════════════════════════════════
    # STEP 2: Restore por colección (Iter 54.2 — ONE-BY-ONE con --nsInclude)
    # ═══════════════════════════════════════════════════════════════════
    # HISTORIA DEL BUG (Iter 54.2):
    #   Iter 54.1 quitó `--drop` y agregó `--noIndexRestore` pensando que
    #   así evitábamos el listCollections interno del binario. FALLÓ en
    #   prod porque mongorestore x86_64 v100.10 DE TODAS FORMAS llama
    #   `listCollections` DESPUÉS de restaurar cada colección para
    #   "reportar" y "verificar" el destination. Este listCollections es
    #   INHERENTE al binario — no hay flag que lo desactive.
    #
    # SOLUCIÓN (Iter 54.2):
    #   1. Restaurar UNA colección a la vez usando `--nsInclude=<db>.<coll>`
    #      explícito. Esto limita el scope de mongorestore SOLO a esa
    #      colección, minimizando (aunque no eliminando 100%) los
    #      listCollections implícitos.
    #   2. **TOLERAR rc=1** siempre y cuando la línea "finished restoring"
    #      apareció para esa colección. Si sí apareció → la colección se
    #      creó y los docs se escribieron. El listCollections que falla
    #      es solo un "reporting" step irrelevante.
    #   3. Verificar con `find_one({}, {"_id": 1})` (que NO requiere
    #      listCollections) que la colección quedó poblada.
    #   4. Si NINGUNA colección se restauró → falla legítima → raise.
    restore_uri = dest_uri
    if "serverSelectionTimeoutMS" not in restore_uri:
        sep = "&" if "?" in restore_uri else "?"
        restore_uri = f"{restore_uri}{sep}serverSelectionTimeoutMS=15000"

    from motor.motor_asyncio import AsyncIOMotorClient as _AIMCVerify
    verify_client = _AIMCVerify(
        restore_uri,
        serverSelectionTimeoutMS=10000,
        socketTimeoutMS=60000,
    )
    verify_db = verify_client[src_db_name]

    combined_all_output = ""
    rc_agg = 0
    successfully_restored: list[str] = []
    per_coll_errors: dict[str, str] = {}

    # Si el pre-scan no detectó nada, hacemos un fallback: intentar restaurar
    # TODO el archive (sin nsInclude). Es el approach viejo, menos preferido.
    colls_to_restore = sorted(pre_collections) if pre_collections else []
    if not colls_to_restore:
        log.warning(
            "preview: pre-scan detectó 0 colecciones. Intentando restore "
            "completo (fallback)."
        )
        colls_to_restore = ["*"]  # marker: restore todo

    for coll in colls_to_restore:
        if coll == "*":
            # Fallback: restore completo (approach viejo)
            cmd = [
                mongorestore,
                f"--uri={restore_uri}",
                f"--archive={archive_path}",
                "--gzip",
                "--noIndexRestore",
                f"--nsFrom={effective_db}.$coll$",
                f"--nsTo={src_db_name}.{coll_prefix}$coll$",
                "--verbose",
            ]
            coll_log_id = "<all>"
        else:
            # Iter 54.2 — UNA colección explícita
            cmd = [
                mongorestore,
                f"--uri={restore_uri}",
                f"--archive={archive_path}",
                "--gzip",
                "--noIndexRestore",
                # nsInclude limita a SOLO esta colección en el archive
                f"--nsInclude={effective_db}.{coll}",
                # nsFrom/nsTo remap el destino con nuestro prefijo
                f"--nsFrom={effective_db}.{coll}",
                f"--nsTo={src_db_name}.{coll_prefix}{coll}",
                "--verbose",
            ]
            coll_log_id = coll

        log.info(
            "preview mongorestore[%s] → dest_db=%s coll_prefix=%s",
            coll_log_id, src_db_name, coll_prefix,
        )
        proc = await asyncio.create_subprocess_exec(
            *cmd,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            start_new_session=True,
        )
        try:
            stdout_bytes, stderr_bytes = await asyncio.wait_for(
                proc.communicate(), timeout=timeout_sec,
            )
        except asyncio.TimeoutError:
            try:
                proc.kill()
            except ProcessLookupError:
                pass
            per_coll_errors[coll_log_id] = f"timeout tras {timeout_sec}s"
            continue

        rc = proc.returncode or 0
        stdout_str = (stdout_bytes or b"").decode("utf-8", "replace")
        stderr_str = (stderr_bytes or b"").decode("utf-8", "replace")
        this_combined = stdout_str + "\n" + stderr_str
        combined_all_output += this_combined + "\n"

        # Iter 54.2 — Log EXPLÍCITO del rc y tail del stderr para debugging
        # en producción. Sin esto es imposible diagnosticar por qué falla.
        log.info(
            "preview mongorestore[%s] rc=%s stderr_tail: %s",
            coll_log_id, rc,
            "\n".join(stderr_str.strip().splitlines()[-6:])[:600],
        )

        # Iter 54.2 — TOLERAR rc=1 si "finished restoring" apareció.
        # Regex tolerante a backticks: mongorestore v100.10 en algunos
        # builds envuelve el namespace en backticks (`db.coll`), en otros no.
        finished_re = re.compile(
            rf"finished restoring\s+[`']?{re.escape(src_db_name)}"
            rf"\.{re.escape(coll_prefix)}"
        )
        finished_ns = finished_re.search(this_combined)
        # También aceptar si vemos el reporte de docs restaurados
        docs_restored_re = re.compile(
            r"(\d+)\s+document\(s\)\s+restored successfully"
        )
        docs_match = docs_restored_re.search(this_combined)
        docs_count = int(docs_match.group(1)) if docs_match else 0

        # Verificación real: la colección existe en destino?
        if coll != "*":
            try:
                prefixed_name = f"{coll_prefix}{coll}"
                sample = await verify_db[prefixed_name].find_one(
                    {}, {"_id": 1},
                )
                # Contar docs vs sample-only
                cnt = await verify_db[prefixed_name].estimated_document_count()
                if sample is not None or cnt > 0:
                    successfully_restored.append(coll)
                    log.info(
                        "preview mongorestore[%s] rc=%s → docs=%s VERIFICADO OK",
                        coll, rc, cnt,
                    )
                else:
                    # No hay docs. Puede ser que la colección original estuviera vacía.
                    # Si "finished restoring" apareció con 0 docs, consideramos éxito.
                    if finished_ns:
                        successfully_restored.append(coll)
                        log.info(
                            "preview mongorestore[%s] rc=%s → colección VACÍA (OK)",
                            coll, rc,
                        )
                    else:
                        per_coll_errors[coll] = (
                            f"rc={rc}, no docs y no 'finished restoring'"
                        )
                        log.warning(
                            "preview mongorestore[%s] FALLO: rc=%s stderr[tail]: %s",
                            coll, rc, stderr_str[-300:],
                        )
            except Exception as ve:
                # find_one falló → probablemente sí falló el restore
                per_coll_errors[coll] = f"verify falló: {ve}"
                log.warning(
                    "preview mongorestore[%s] verify falló: %s | stderr: %s",
                    coll, ve, stderr_str[-300:],
                )
        else:
            # Fallback modo "restore all": aceptar si rc=0 o si al menos
            # hubo docs restaurados y finished apareció para alguna colección
            if rc == 0 or docs_count > 0:
                successfully_restored.append("<all>")
                log.info(
                    "preview mongorestore[<all>] rc=%s docs=%s OK",
                    rc, docs_count,
                )
            else:
                per_coll_errors["<all>"] = (
                    f"rc={rc}, docs=0. stderr: {stderr_str[-500:]}"
                )

    verify_client.close()

    combined = combined_all_output
    err_tail = "\n".join(combined.splitlines()[-40:])

    # Si NADA se restauró → falla real
    if not successfully_restored:
        # Iter 54.2 — Mensaje de error DETALLADO para producción Atlas.
        # Si el usuario ve este error, necesita saber EXACTAMENTE qué pasó
        # por colección para poder tomar acción (ej. ampliar permisos Atlas).
        error_summary_lines = []
        for coll_name, err_msg in per_coll_errors.items():
            error_summary_lines.append(f"  • {coll_name}: {err_msg[:200]}")
        error_summary = "\n".join(error_summary_lines[:10])
        if len(per_coll_errors) > 10:
            error_summary += f"\n  ... y {len(per_coll_errors) - 10} colecciones más"

        # Detectar patrones comunes de fallo Atlas
        combined_lower = combined.lower()
        hint = ""
        if "unauthorized" in combined_lower or "not authorized" in combined_lower:
            hint = (
                "\n\n💡 DIAGNÓSTICO: El user Atlas NO tiene permisos suficientes. "
                "El binario mongorestore necesita al menos rol 'readWrite' sobre "
                "la base destino. Verifica en Atlas → Database Access el rol del user."
            )
        elif "connection" in combined_lower or "network" in combined_lower or "timeout" in combined_lower:
            hint = (
                "\n\n💡 DIAGNÓSTICO: Problema de red/conexión con Atlas. "
                "Verifica: (1) la IP del pod K8s está whitelisted en Atlas → Network Access, "
                "(2) el URI del target es válido, (3) no hay firewall bloqueando."
            )
        elif "gzip" in combined_lower or "archive" in combined_lower:
            hint = (
                "\n\n💡 DIAGNÓSTICO: El archive puede estar corrupto. "
                "Intenta ejecutar otro backup manual y luego el preview."
            )
        raise RuntimeError(
            f"mongorestore preview no logró restaurar NINGUNA colección "
            f"({len(per_coll_errors)} intentadas).\n"
            f"Errores por colección:\n{error_summary}"
            f"{hint}"
        )
    if per_coll_errors:
        log.warning(
            "preview mongorestore: %s colecciones OK, %s con errores: %s",
            len(successfully_restored), len(per_coll_errors), per_coll_errors,
        )
    rc = 0  # Aggregate: al menos una tuvo éxito

    # Iter 53.7 — Parser DEFENSIVO universal con múltiples estrategias.
    #
    # Historia (por qué llegamos a este parser):
    #   • Iter 53.5: buscaba SOLO `<db>.<prefix><coll>` (destination
    #     remapped). Funcionaba en aarch64 v100.10 local pero FALLA en
    #     x86_64 v100.10 prod, donde mongorestore imprime el source ns:
    #       "restoring sentinelx.audit_log from archive"
    #     sin mencionar el destination remapped. → parser encuentra 0.
    #   • Iter 53.6: mismo pattern, agregó fallback via
    #     list_collection_names — pero Atlas con rol scoped rechaza
    #     ese comando con code:13.
    #   • Iter 53.7 (this): pre-step --dryRun antes del restore real
    #     (garantiza lista canónica), + parser universal robusto,
    #     + fallback list_collection_names.
    import re
    restored: set[str] = set()
    # ── Fuente 1: PRE-SCAN --dryRun (más confiable, ver arriba)
    restored.update(pre_collections)

    # ── Fuente 2: Parser universal sobre stderr del restore real.
    # Reforza la lista incluso si dryRun falló por algún motivo.
    # Busca frases clave que mongorestore v100.x usa consistentemente:
    #   - "restoring <ns>"
    #   - "reading metadata for <ns>"
    #   - "finished restoring <ns>"
    #   - "restored <N> documents from/to <ns>"
    # y extrae el `<coll>` limpiando el prefijo si estaba presente.
    # Iter 53.8 — Actualizar el universal_pattern para usar `effective_db`
    # (que puede diferir de `src_db_name` si el archive tenía otro db name).
    universal_pattern = re.compile(
        rf"(?:restoring|reading metadata for|finished restoring|restored (?:\d+ )?documents (?:from|to))\s+"
        rf"(?:{re.escape(effective_db)}|{re.escape(src_db_name)})\.(\S+?)(?=\s|$|,|'|\))"
    )
    for line in combined.splitlines():
        for m in universal_pattern.finditer(line):
            candidate = m.group(1)
            # Si mongorestore imprimió el destination remapped, quitar el prefijo
            if candidate.startswith(coll_prefix):
                candidate = candidate[len(coll_prefix):]
            # Filtrar candidatos vacíos o inválidos
            if candidate and not candidate.startswith("__sxpreview_"):
                restored.add(candidate)

    restored_list = sorted(restored)
    log.info(
        "preview mongorestore: %s colecciones detectadas "
        "(pre-scan=%s, parser=%s, effective_db=%s)",
        len(restored_list), len(pre_collections),
        len(restored) - len(pre_collections), effective_db,
    )

    # Iter 53.7 — Fallback: si aún NO encontramos nada, log detallado.
    # Iter 54.2 — Simplificado: como ya verificamos cada colección con
    # find_one() durante el restore, `successfully_restored` es la fuente
    # confiable. Si el parser no encontró nada, usa esa lista.
    if not restored_list and successfully_restored:
        restored_list = sorted(
            c for c in successfully_restored if c != "<all>"
        )
        log.info(
            "preview: usando successfully_restored como fuente principal: %s",
            len(restored_list),
        )
    if not restored_list:
        log.warning(
            "preview: parser universal NO extrajo colecciones. "
            "combined[len=%s, head=%r, tail=%r]",
            len(combined), combined[:600], combined[-600:],
        )

    return rc, err_tail, restored_list, effective_db


async def _compute_collection_diff(
    local_db,
    prod_db,
    collection_name: str,
) -> dict[str, Any]:
    """
    Compara UNA colección entre local (backup) y prod.

    Iter 53.1 — Streaming + memory-safe:
      - Yield explícito cada N docs para no bloquear el event loop.
      - Skip content-hash cuando cualquiera de las 2 colecciones supera
        LARGE_COLLECTION_THRESHOLD; se hace sólo count-based diff (missing/
        extra por _id) que aún es útil para el caso "recover deleted".

    Retorna:
        {
          name,
          backup_count, prod_count,
          missing_in_prod, extra_in_prod, modified, identical,
          samples: {missing_in_prod:[], extra_in_prod:[], modified:[]},
          large_collection: bool  # true si se saltó content-diff
        }
    """
    local_col = local_db[collection_name]
    prod_col = prod_db[collection_name]

    # Iter 55.4 — DIAGNOSTIC: exponer el address real de cada cliente
    # asociado a estas 2 colecciones (backup local vs prod)
    try:
        _local_addr = getattr(local_col.database.client, "address", None)
        _prod_addr = getattr(prod_col.database.client, "address", None)
        _local_dbn = local_col.database.name
        _prod_dbn = prod_col.database.name
        log.warning(
            "🔎 DIFF DIAGNOSTIC coll=%r → local(backup)=%s/%s  vs  prod=%s/%s",
            collection_name, _local_addr, _local_dbn, _prod_addr, _prod_dbn,
        )
    except Exception:
        pass

    backup_count = await local_col.estimated_document_count()
    # Iter 55.3 — Contar prod con try/except explícito para detectar
    # errores de permisos silenciosos.
    prod_count = 0
    prod_error: Optional[str] = None
    try:
        prod_count = await prod_col.estimated_document_count()
    except Exception as e:
        prod_error = f"count falló: {type(e).__name__}: {str(e)[:200]}"
        log.warning(
            "preview diff: %s prod count falló → %s. Reintentando con find().count",
            collection_name, prod_error,
        )
        try:
            # Fallback: contar con count_documents ({}) (más lento pero
            # con permisos distintos en algunos rols scoped)
            prod_count = await prod_col.count_documents({})
            prod_error = None
        except Exception as e2:
            prod_error = f"count_documents también falló: {type(e2).__name__}: {str(e2)[:200]}"
            log.error(
                "preview diff: %s NO se puede leer count de prod: %s",
                collection_name, prod_error,
            )

    log.info(
        "preview diff: scanning %s (backup=%s prod=%s)%s",
        collection_name, backup_count, prod_count,
        f" [ERROR: {prod_error}]" if prod_error else "",
    )

    is_large = (
        backup_count > LARGE_COLLECTION_THRESHOLD
        or prod_count > LARGE_COLLECTION_THRESHOLD
    )

    # ─────────────────────────────────────────────────────────────
    # Modo LARGE: sólo count-based diff (missing/extra por _id).
    # No cargamos contenido → no hashes → 'modified' quedará en 0.
    # Uso: solo _id para saber quién falta / quién sobra.
    # ─────────────────────────────────────────────────────────────
    if is_large:
        log.warning(
            "preview[large]: %s (%s+%s docs) → count-based diff only",
            collection_name, backup_count, prod_count,
        )
        backup_ids: set = set()
        n = 0
        async for d in local_col.find({}, {"_id": 1}):
            backup_ids.add(d["_id"])
            n += 1
            if n % YIELD_EVERY_N_DOCS == 0:
                await asyncio.sleep(0)

        # Iter 55.3 — Try/except explícito para detectar Unauthorized
        # o timeouts en prod (rol Atlas restrictivo)
        prod_ids: set = set()
        prod_find_error: Optional[str] = None
        try:
            n = 0
            async for d in prod_col.find({}, {"_id": 1}):
                prod_ids.add(d["_id"])
                n += 1
                if n % YIELD_EVERY_N_DOCS == 0:
                    await asyncio.sleep(0)
        except Exception as e:
            prod_find_error = f"{type(e).__name__}: {str(e)[:200]}"
            log.error(
                "preview[large]: prod_col.find falló para %s → %s. "
                "Diff será incompleto.",
                collection_name, prod_find_error,
            )

        missing_set = backup_ids - prod_ids
        extra_set = prod_ids - backup_ids
        identical_est = len(backup_ids & prod_ids)  # aprox (no content-check)

        # Samples: sólo _id (barato)
        missing_samples = [{"_id": _id_display(x)} for x in list(missing_set)[:SAMPLE_LIMIT]]
        extra_samples = [{"_id": _id_display(x)} for x in list(extra_set)[:SAMPLE_LIMIT]]

        return {
            "name": collection_name,
            "backup_count": backup_count,
            "prod_count": prod_count,
            "missing_in_prod": len(missing_set),
            "extra_in_prod": len(extra_set),
            "modified": 0,  # no medimos content en modo large
            "identical": identical_est,
            "samples": {
                "missing_in_prod": missing_samples,
                "extra_in_prod": extra_samples,
                "modified": [],
            },
            # Iter 54 — Guardamos _ids storables (truncados a MAX)
            # para paginación + selección granular.
            "missing_ids": [
                _id_to_storable(x) for x in list(missing_set)[:MAX_IDS_STORED_PER_CATEGORY]
            ],
            "extra_ids": [
                _id_to_storable(x) for x in list(extra_set)[:MAX_IDS_STORED_PER_CATEGORY]
            ],
            "modified_ids": [],
            "ids_truncated": {
                "missing": len(missing_set) > MAX_IDS_STORED_PER_CATEGORY,
                "extra": len(extra_set) > MAX_IDS_STORED_PER_CATEGORY,
                "modified": False,
            },
            "large_collection": True,
            "prod_error": prod_find_error or prod_error,  # Iter 55.3
        }

    # ─────────────────────────────────────────────────────────────
    # Modo NORMAL (colección pequeña): content-hash diff completo.
    # Sigue siendo memory-safe pero permite detectar 'modified'.
    # ─────────────────────────────────────────────────────────────
    backup_ids_meta: dict = {}
    n = 0
    async for doc in local_col.find({}):
        _id = doc["_id"]
        backup_ids_meta[_id] = {
            "hash": _bson_canonical_hash(doc),
            "doc": doc,
        }
        n += 1
        if n % YIELD_EVERY_N_DOCS == 0:
            await asyncio.sleep(0)

    missing_in_prod: list = list(backup_ids_meta.keys())
    extra_in_prod_ids: list = []
    modified_ids: list = []
    identical_count = 0
    # Iter 55.3 — Try/except explícito para detectar Unauthorized en prod
    prod_find_error: Optional[str] = None
    try:
        n = 0
        async for pdoc in prod_col.find({}):
            pid = pdoc["_id"]
            if pid in backup_ids_meta:
                b_hash = backup_ids_meta[pid]["hash"]
                p_hash = _bson_canonical_hash(pdoc)
                if b_hash != p_hash:
                    modified_ids.append(pid)
                else:
                    identical_count += 1
                try:
                    missing_in_prod.remove(pid)
                except ValueError:
                    pass
            else:
                extra_in_prod_ids.append(pid)
            n += 1
            if n % YIELD_EVERY_N_DOCS == 0:
                await asyncio.sleep(0)
    except Exception as e:
        prod_find_error = f"{type(e).__name__}: {str(e)[:200]}"
        log.error(
            "preview[normal]: prod_col.find falló para %s → %s. "
            "Diff será incompleto (missing y modified pueden estar mal).",
            collection_name, prod_find_error,
        )

    def _sample_doc(d: dict) -> dict:
        keys_priority = ("nombre", "name", "titulo", "title", "codigo", "code",
                         "codigo_empleado", "cedula", "ruc", "email", "descripcion",
                         "descripcion_corta")
        sample = {"_id": str(d.get("_id", ""))[:60]}
        for k in keys_priority:
            if k in d and d[k] is not None:
                v = d[k]
                sample[k] = (v if not isinstance(v, str) else v[:80])
                if len(sample) >= 4:
                    break
        return sample

    missing_samples = [
        _sample_doc(backup_ids_meta[_id]["doc"]) for _id in missing_in_prod[:SAMPLE_LIMIT]
    ]
    extra_samples: list = []
    if extra_in_prod_ids:
        async for pdoc in prod_col.find(
            {"_id": {"$in": extra_in_prod_ids[:SAMPLE_LIMIT]}}
        ):
            extra_samples.append(_sample_doc(pdoc))
    modified_samples = [
        _sample_doc(backup_ids_meta[_id]["doc"]) for _id in modified_ids[:SAMPLE_LIMIT]
    ]

    result = {
        "name": collection_name,
        "backup_count": backup_count,
        "prod_count": prod_count,
        "missing_in_prod": len(missing_in_prod),
        "extra_in_prod": len(extra_in_prod_ids),
        "modified": len(modified_ids),
        "identical": identical_count,
        "samples": {
            "missing_in_prod": missing_samples,
            "extra_in_prod": extra_samples,
            "modified": modified_samples,
        },
        # Iter 54 — Guardamos _ids storables (truncados) para paginación
        # y selección granular en el frontend.
        "missing_ids": [
            _id_to_storable(x) for x in missing_in_prod[:MAX_IDS_STORED_PER_CATEGORY]
        ],
        "extra_ids": [
            _id_to_storable(x) for x in extra_in_prod_ids[:MAX_IDS_STORED_PER_CATEGORY]
        ],
        "modified_ids": [
            _id_to_storable(x) for x in modified_ids[:MAX_IDS_STORED_PER_CATEGORY]
        ],
        "ids_truncated": {
            "missing": len(missing_in_prod) > MAX_IDS_STORED_PER_CATEGORY,
            "extra": len(extra_in_prod_ids) > MAX_IDS_STORED_PER_CATEGORY,
            "modified": len(modified_ids) > MAX_IDS_STORED_PER_CATEGORY,
        },
        "large_collection": False,
        "prod_error": prod_find_error or prod_error,  # Iter 55.3
    }
    # Release refs para GC
    backup_ids_meta.clear()
    log.info(
        "preview diff %s → missing=%s extra=%s modified=%s identical=%s",
        collection_name,
        result["missing_in_prod"],
        result["extra_in_prod"],
        result["modified"],
        result["identical"],
    )
    return result


# ══════════════════════════════════════════════════════════════════════
# Preview: descarga + restore local + diff
# ══════════════════════════════════════════════════════════════════════
async def run_preview(
    db,  # DB de la app (para persistir el preview record)
    target: dict,
    drive_file_id: str,
    admin_user_id: str,
) -> dict[str, Any]:
    """
    Pipeline completo del preview. Retorna el preview record incluyendo
    el `preview_id`.

    Iter 53.1 — Envuelto en _PREVIEW_LOCK: sólo 1 preview simultáneo por
    proceso. Evita saturación de disco/RAM que provocaba OOM y "Failed
    to fetch" outward.
    """
    if _PREVIEW_LOCK.locked():
        raise RuntimeError(
            "Ya hay otro análisis de restore en curso en este pod. "
            "Espera a que termine o cancélalo antes de iniciar otro."
        )
    async with _PREVIEW_LOCK:
        return await _run_preview_locked(db, target, drive_file_id, admin_user_id)


async def _compute_collection_diff_prefixed(
    prod_db,
    real_name: str,
    coll_prefix: str,
) -> dict[str, Any]:
    """
    Iter 53.4 — Wrapper de `_compute_collection_diff` que resuelve las
    referencias de colecciones cuando backup y prod viven en la MISMA DB
    con distinto prefijo:
        backup collection: <prefix><real_name>   (restaurado por mongorestore)
        prod   collection: <real_name>           (la real de la app)

    La implementación real está en `_compute_collection_diff` y espera 2
    objetos DB independientes. Aquí les damos "vistas": un wrapper mínimo
    que traduce col[name] → prod_db[<prefix><name>] para el "local_db",
    y col[name] → prod_db[name] para el "prod_db".
    """
    class _PrefixedDBView:
        """Vista mínima que resuelve col[X] → real_db[<prefix>X]."""
        def __init__(self, real_db, prefix: str):
            self._db = real_db
            self._prefix = prefix

        def __getitem__(self, name: str):
            return self._db[f"{self._prefix}{name}"]

        async def list_collection_names(self):
            all_names = await self._db.list_collection_names()
            n = len(self._prefix)
            return [c[n:] for c in all_names if c.startswith(self._prefix)]

    backup_view = _PrefixedDBView(prod_db, coll_prefix)
    result = await _compute_collection_diff(backup_view, prod_db, real_name)
    return result


async def _run_preview_locked(
    db, target: dict, drive_file_id: str, admin_user_id: str,
) -> dict[str, Any]:
    preview_id = str(uuid.uuid4())
    started_at = datetime.now(timezone.utc)
    target_id = target["id"]
    slug = target["name"]

    # 1) Descarga
    preview_dir = APP_CACHE_DIR / "preview" / preview_id
    preview_dir.mkdir(parents=True, exist_ok=True)
    archive_path = preview_dir / "backup.archive.gz"
    log.info("preview[%s] descargando drive_id=%s", preview_id[:8], drive_file_id)
    meta = await asyncio.to_thread(_download_file, drive_file_id, archive_path)

    # ═══════════════════════════════════════════════════════════════════
    # Iter 55 — Nueva arquitectura con mongod EMBEBIDO en el pod
    # ═══════════════════════════════════════════════════════════════════
    # HISTORIA:
    #   Iter 53.4 → restore a prefixed collections en la MISMA DB de prod.
    #   Iter 54.2 → restore one-by-one con verify via find_one.
    #   AMBAS FALLAN si el rol Atlas es scoped-per-collection EXACTO
    #   (no permite crear NI leer colecciones con nombres arbitrarios
    #   como `__sxpreview_XXX__usuarios`).
    #
    # Iter 55 → Levantamos un mongod embebido en el pod K8s. Restauramos
    # el archive AHÍ. Luego leemos de este mongod local + comparamos
    # contra prod (solo find + count sobre colecciones NATIVAS, permisos
    # que sí tiene cualquier rol readWrite@sentinelx).
    #
    # Ventajas:
    #   - Cero necesidad de crear colecciones en Atlas.
    #   - Cero necesidad de listCollections en Atlas.
    #   - Cero necesidad de --nsFrom/--nsTo remapping.
    #   - Cualquier rol Atlas (incluso el más restrictivo) funciona.
    prod_uri = decrypt_uri(target["mongo_uri_encrypted"])
    src_db_name = _extract_db_name_from_uri(prod_uri)
    base_uri = _make_base_uri(prod_uri)

    # ═══════════════════════════════════════════════════════════════════
    # Iter 55.4 — DIAGNOSTIC LOGS (debug DEV-vs-PROD)
    # ═══════════════════════════════════════════════════════════════════
    try:
        _parsed_prod = urlparse(prod_uri)
        _parsed_base = urlparse(base_uri)
        _prod_host = _parsed_prod.hostname or "?"
        _base_host = _parsed_base.hostname or "?"
        _prod_scheme = _parsed_prod.scheme or "?"
    except Exception:
        _prod_host = _base_host = _prod_scheme = "?"

    log.warning(
        "🔎 preview[%s] TARGET DIAGNOSTIC → target_id=%s name=%r "
        "prod_uri_masked=%s scheme=%s prod_host=%s base_host=%s src_db_name=%s",
        preview_id[:8],
        target.get("id"),
        target.get("name"),
        mask_uri(prod_uri),
        _prod_scheme,
        _prod_host,
        _base_host,
        src_db_name,
    )

    from embedded_mongod import (
        start_embedded_mongod, stop_embedded_mongod,
        run_mongorestore_to_embedded,
    )
    log.info("preview[%s] arrancando mongod embebido…", preview_id[:8])
    em = await start_embedded_mongod(preview_id)
    log.info(
        "preview[%s] mongod embebido listo → port=%s", preview_id[:8], em.port,
    )

    try:
        # 2) Restaurar archive AL LOCAL (mongod embebido, sin restricciones)
        mongorestore = get_mongorestore_path() or shutil.which("mongorestore")
        if not mongorestore:
            raise RuntimeError("mongorestore no está disponible en el pod")

        rc, mr_stdout, mr_stderr = await run_mongorestore_to_embedded(
            mongorestore, archive_path, em,
        )
        if rc != 0:
            log.error(
                "preview[%s] mongorestore local rc=%s stderr_tail: %s",
                preview_id[:8], rc, mr_stderr[-800:],
            )
            raise RuntimeError(
                f"mongorestore al mongod embebido falló rc={rc}. "
                f"stderr: {mr_stderr[-400:]}"
            )
        log.info(
            "preview[%s] mongorestore local OK rc=0 (archive restaurado)",
            preview_id[:8],
        )

        # 3) Descubrir el DB name del archive (leyendo del mongod local
        #    → sin listCollections en Atlas)
        from motor.motor_asyncio import AsyncIOMotorClient as _AIMC
        local_client = _AIMC(em.uri, serverSelectionTimeoutMS=5000)
        # Iter 55 — listDatabases y listCollections funcionan en local
        # (no autenticado, cualquier user tiene todos los permisos).
        all_dbs = await local_client.list_database_names()
        candidate_dbs = [
            n for n in all_dbs
            if n not in ("admin", "local", "config")
        ]
        if not candidate_dbs:
            raise RuntimeError(
                "El archive no contiene ninguna base de datos válida. "
                "Puede estar corrupto o vacío."
            )
        # Preferir la que coincida con `src_db_name` del target; sino la
        # primera con más colecciones.
        effective_db_name = (
            src_db_name if src_db_name in candidate_dbs
            else max(candidate_dbs, key=lambda n: 0)  # placeholder
        )
        if effective_db_name != src_db_name:
            # Volver a decidir con más info
            best = None
            best_count = -1
            for name in candidate_dbs:
                colls = await local_client[name].list_collection_names()
                if len(colls) > best_count:
                    best = name
                    best_count = len(colls)
            effective_db_name = best or candidate_dbs[0]
            log.warning(
                "preview[%s] MISMATCH: URI apunta a db=%r pero archive "
                "contiene db=%r. Usando %r.",
                preview_id[:8], src_db_name, effective_db_name, effective_db_name,
            )

        local_db = local_client[effective_db_name]
        # Iter 55 — listCollections LOCAL (sin restricciones)
        restored_colls = sorted(await local_db.list_collection_names())
        log.info(
            "preview[%s] archive contiene db=%r con %s colecciones",
            preview_id[:8], effective_db_name, len(restored_colls),
        )

        if not restored_colls:
            raise RuntimeError(
                "El archive no contiene colecciones. Puede estar vacío."
            )

        # 4) Diff — leemos de local (backup) y comparamos con prod
        # Iter 54.2 — serverSelectionTimeoutMS=8000 (down de 10s) para
        # fallar rápido si la DB fuente (Railway proxy) no responde.
        # Antes se quedaba colgado 60s por socketTimeoutMS en cada query.
        prod_client = AsyncIOMotorClient(
            base_uri,
            serverSelectionTimeoutMS=8000,
            socketTimeoutMS=30000,
            connectTimeoutMS=8000,
        )
        try:
            # ═══════════════════════════════════════════════════════════
            # Iter 55.4 — FIX CRÍTICO DEV-vs-PROD:
            # Usamos `effective_db_name` (el nombre REAL de la DB dentro
            # del archive) para AMBOS clientes. Antes usábamos
            # `src_db_name` para prod, que caía al fallback "sentinelx"
            # cuando el URI del target no traía /dbname en la ruta, lo
            # que provocaba consultar una DB inexistente en Atlas y
            # generar diffs incorrectos.
            # ═══════════════════════════════════════════════════════════
            if effective_db_name != src_db_name:
                log.warning(
                    "🔎 preview[%s] DB NAME MISMATCH resolved → "
                    "src_db_name(from URI)=%r  effective_db_name(from archive)=%r "
                    "→ usando effective_db_name para AMBOS clientes.",
                    preview_id[:8], src_db_name, effective_db_name,
                )
            prod_db = prod_client[effective_db_name]

            # Iter 54.2 — FAIL-FAST connectivity probe.
            # Si la DB fuente no responde en 8s, abortamos el preview con
            # un mensaje claro en vez de dejar cada query colgando 30s.
            try:
                await asyncio.wait_for(prod_client.server_info(), timeout=10.0)
            except (asyncio.TimeoutError, Exception) as _conn_err:
                _msg = (
                    f"No se pudo conectar al target de producción en {_base_host}. "
                    f"Verifica que la URI del backup_target apunte a una DB accesible. "
                    f"Detalle: {type(_conn_err).__name__}: {str(_conn_err)[:150]}"
                )
                log.error("preview[%s] prod DB unreachable: %s", preview_id[:8], _msg)
                raise RuntimeError(_msg)

            # Iter 55.4 — DIAGNOSTIC: exponer explícitamente contra qué
            # host se está conectando el prod_client, y qué DB usa.
            try:
                _pc_address = getattr(prod_client, "address", None)
                # motor client expone HOST/PORT tras primera operación.
                # Forzamos una operación barata para materializar.
                _server_info = await prod_client.server_info()
                _pc_nodes = list(prod_client.nodes) if hasattr(prod_client, "nodes") else []
            except Exception as _e:
                _pc_address = f"<no-address: {type(_e).__name__}: {str(_e)[:100]}>"
                _server_info = {"error": str(_e)[:200]}
                _pc_nodes = []
            log.warning(
                "🔎 preview[%s] PROD CLIENT DIAGNOSTIC → base_uri_host=%s "
                "src_db_name=%s pc_address=%s pc_nodes=%s server_version=%s",
                preview_id[:8],
                _base_host,
                src_db_name,
                _pc_address,
                _pc_nodes,
                _server_info.get("version", "?") if isinstance(_server_info, dict) else "?",
            )
            # Además: contar 1 colección conocida directamente para verificar
            # que se está leyendo la BD correcta.
            try:
                _sample_coll = restored_colls[0] if restored_colls else None
                if _sample_coll:
                    _pc_sample_count = await prod_db[_sample_coll].estimated_document_count()
                    log.warning(
                        "🔎 preview[%s] SAMPLE PROD COUNT → db=%r coll=%r count=%s",
                        preview_id[:8], src_db_name, _sample_coll, _pc_sample_count,
                    )
            except Exception as _e:
                log.warning(
                    "🔎 preview[%s] SAMPLE PROD COUNT falló: %s: %s",
                    preview_id[:8], type(_e).__name__, str(_e)[:200],
                )

            collections_diff: list[dict] = []
            for cname in restored_colls:
                try:
                    d = await _compute_collection_diff(
                        local_db, prod_db, cname,
                    )
                    collections_diff.append(d)
                except Exception as e:
                    log.exception(
                        "preview[%s] diff falló para %s: %s",
                        preview_id[:8], cname, e,
                    )
                    collections_diff.append({
                        "name": cname, "backup_count": 0, "prod_count": 0,
                        "missing_in_prod": 0, "extra_in_prod": 0, "modified": 0,
                        "identical": 0, "samples": {}, "error": str(e)[:300],
                    })
        finally:
            prod_client.close()
        local_client.close()

    finally:
        # Iter 55 — SIEMPRE detener y limpiar el mongod embebido
        # (independientemente de si el flujo tuvo éxito o falla)
        log.info(
            "preview[%s] deteniendo mongod embebido port=%s",
            preview_id[:8], em.port,
        )
        try:
            await stop_embedded_mongod(em)
        except Exception as e:
            log.warning(
                "preview[%s] falló stop_embedded_mongod: %s",
                preview_id[:8], e,
            )

    finished_at = datetime.now(timezone.utc)
    total_missing = sum(c["missing_in_prod"] for c in collections_diff)
    total_extra = sum(c["extra_in_prod"] for c in collections_diff)
    total_modified = sum(c["modified"] for c in collections_diff)

    # Iter 55.2 — Diagnóstico automático para casos ambiguos
    # (backup y prod idénticos)
    diagnostic: Optional[str] = None
    total_backup_docs = sum(c.get("backup_count", 0) for c in collections_diff)
    total_prod_docs = sum(c.get("prod_count", 0) for c in collections_diff)
    # Iter 55.3 — Detectar errores por colección
    cols_with_errors = [
        c["name"] for c in collections_diff if c.get("prod_error")
    ]
    if cols_with_errors:
        first_err = next(
            (c.get("prod_error") for c in collections_diff if c.get("prod_error")),
            "unknown",
        )
        diagnostic = (
            f"⚠️ {len(cols_with_errors)} colecciones tuvieron errores al leer "
            f"de prod. Primer error: {first_err[:200]}. "
            f"Esto suele indicar que el user Atlas NO tiene permiso 'find' "
            f"sobre esas colecciones. Verifica el rol en Atlas → Database Access. "
            f"Colecciones afectadas: {', '.join(cols_with_errors[:10])}"
        )
    elif total_missing == 0 and total_modified == 0 and total_extra == 0:
        if total_prod_docs == 0 and total_backup_docs > 0:
            diagnostic = (
                "⚠️ Prod aparece con 0 documentos en TODAS las colecciones. "
                "Esto puede indicar que la conexión Atlas está fallando "
                "silenciosamente o que los permisos del user no permiten "
                "'find' en las colecciones."
            )
        elif total_backup_docs == 0:
            diagnostic = (
                "⚠️ El archive del backup está vacío (0 docs). "
                "Verifica que el backup se completó correctamente."
            )
        else:
            diagnostic = (
                f"ℹ️ El archive contiene {total_backup_docs} docs y prod "
                f"también tiene {total_prod_docs} docs, todos coincidentes. "
                f"Si esperabas ver cambios, verifica: (1) que el backup se "
                f"tomó ANTES de las modificaciones que hiciste en prod, "
                f"(2) que el archive seleccionado es el correcto. "
                f"Backup file: {meta.get('name', '?')}"
            )
    log.info(
        "preview[%s] diff totals: backup=%s prod=%s | missing=%s modified=%s extra=%s | %s",
        preview_id[:8], total_backup_docs, total_prod_docs,
        total_missing, total_modified, total_extra,
        diagnostic or "OK",
    )

    preview_doc = {
        "id": preview_id,
        "target_id": target_id,
        "target_name": slug,
        "target_display_name": target.get("display_name"),
        "drive_file_id": drive_file_id,
        "backup_file_name": meta.get("name"),
        "downloaded_bytes": meta.get("size", 0),
        "src_db_name": src_db_name,
        # Iter 55 — Ya NO usamos coll_prefix (approach retirado).
        # El archive queda persistido en disco; cuando se necesita
        # apply o list_docs, se levanta un mongod embebido temporal
        # y se restaura el archive on-demand.
        "temp_db_name": None,
        "coll_prefix": None,
        "archive_db_name": effective_db_name,  # Iter 55 — db name dentro del archive
        "archive_path": str(archive_path),
        "created_at": started_at,
        "expires_at": started_at + timedelta(minutes=PREVIEW_TTL_MIN),
        "admin_user_id": admin_user_id,
        "collections": collections_diff,
        "totals": {
            "missing_in_prod": total_missing,
            "extra_in_prod": total_extra,
            "modified": total_modified,
            # Iter 55.2 — Agregar counts absolutos para diagnóstico
            "total_backup_docs": total_backup_docs,
            "total_prod_docs": total_prod_docs,
        },
        "diagnostic": diagnostic,  # Iter 55.2
        "applied": False,
        "applied_at": None,
        "duration_ms": int((finished_at - started_at).total_seconds() * 1000),
    }
    # TTL index
    try:
        await db.backup_restore_previews.create_index(
            "expires_at", expireAfterSeconds=0, name="ttl_expires"
        )
    except Exception:
        pass
    await db.backup_restore_previews.insert_one(preview_doc)
    log.info(
        "preview[%s] READY: totals missing=%s extra=%s modified=%s dur=%sms",
        preview_id[:8], total_missing, total_extra, total_modified,
        preview_doc["duration_ms"],
    )
    # Copia serializable (motor devuelve el doc con ObjectId de _id)
    preview_doc.pop("_id", None)
    return preview_doc


# ══════════════════════════════════════════════════════════════════════
# Apply: consumir un preview y ejecutar cambios contra prod
# ══════════════════════════════════════════════════════════════════════
async def apply_recover_deleted(
    prod_db,
    local_db,
    collection_name: str,
    document_ids: Optional[list[Any]] = None,
) -> dict[str, int]:
    """
    Inserta en prod solo los docs que están en el backup pero NO en prod.

    Iter 54 — Si `document_ids` viene con una lista, sólo procesa esos
    _ids específicos (selección granular). Si es None, procesa TODOS los
    missing (comportamiento legacy).
    """
    prod_col = prod_db[collection_name]
    local_col = local_db[collection_name]

    # Recolecta _ids de prod (rápido)
    prod_ids: set = set()
    async for d in prod_col.find({}, {"_id": 1}):
        prod_ids.add(d["_id"])

    # Iter 54 — Si document_ids está definido, filtrar solo esos
    query = {}
    if document_ids:
        query = {"_id": {"$in": document_ids}}

    # Docs del backup que no están en prod (y opcionalmente en document_ids)
    docs_to_insert: list[dict] = []
    async for d in local_col.find(query):
        if d["_id"] not in prod_ids:
            docs_to_insert.append(d)

    if not docs_to_insert:
        return {"inserted": 0, "skipped": 0}

    inserted = 0
    skipped = 0
    try:
        res = await prod_col.insert_many(docs_to_insert, ordered=False)
        inserted = len(res.inserted_ids)
    except Exception as e:
        details = getattr(e, "details", None) or {}
        inserted = int(details.get("nInserted", 0) or 0)
        skipped = len(details.get("writeErrors") or [])
    return {"inserted": inserted, "skipped": skipped}


async def apply_replace_modified(
    prod_db,
    local_db,
    collection_name: str,
    document_ids: Optional[list[Any]] = None,
) -> dict[str, int]:
    """
    Para cada doc con mismo _id en local y prod pero contenido distinto,
    hace replace_one() en prod usando el doc del backup como fuente.

    Iter 54 — Si `document_ids` viene con una lista, sólo procesa esos
    _ids específicos (selección granular).
    """
    prod_col = prod_db[collection_name]
    local_col = local_db[collection_name]

    # Snapshot de hashes de prod
    prod_hashes: dict[Any, str] = {}
    async for d in prod_col.find({}):
        prod_hashes[d["_id"]] = _bson_canonical_hash(d)

    # Iter 54 — filtrar solo los _ids seleccionados si vienen
    query = {}
    if document_ids:
        query = {"_id": {"$in": document_ids}}

    replaced = 0
    unchanged = 0
    async for d in local_col.find(query):
        _id = d["_id"]
        if _id not in prod_hashes:
            continue  # no está en prod → esto lo cubre recover_deleted
        b_hash = _bson_canonical_hash(d)
        if b_hash == prod_hashes[_id]:
            unchanged += 1
            continue
        # Contenidos difieren → replace
        try:
            await prod_col.replace_one({"_id": _id}, d)
            replaced += 1
        except Exception as e:
            log.warning("replace_one falló _id=%s coll=%s: %s", _id, collection_name, e)
    return {"replaced": replaced, "unchanged": unchanged}


async def apply_delete_extras(
    prod_db,
    local_db,
    collection_name: str,
    document_ids: Optional[list[Any]] = None,
) -> dict[str, int]:
    """
    Iter 54 — PELIGROSO: borra en prod los docs que están en prod pero
    NO en el backup ("extra_in_prod"). Esto es un rollback fuerte:
    revierte inserciones posteriores al backup.

    REQUIERE selección explícita: si `document_ids` es None o vacía,
    NO borra nada (safety guard).
    """
    prod_col = prod_db[collection_name]
    local_col = local_db[collection_name]

    if not document_ids:
        log.warning(
            "apply_delete_extras: called with empty document_ids for %s → skip",
            collection_name,
        )
        return {"deleted": 0, "skipped": 0, "safety_skip": 1}

    # Verificar: los _ids que vamos a borrar DEBEN NO estar en el backup.
    # Si alguno está en el backup, hubo error en el frontend — no borrar.
    backup_ids_present: set = set()
    async for d in local_col.find(
        {"_id": {"$in": document_ids}}, {"_id": 1}
    ):
        backup_ids_present.add(d["_id"])

    safe_to_delete = [i for i in document_ids if i not in backup_ids_present]
    unsafe_count = len(document_ids) - len(safe_to_delete)

    if unsafe_count > 0:
        log.warning(
            "apply_delete_extras[%s]: %s de %s _ids solicitados SÍ están "
            "en el backup — se saltan para prevenir pérdida de datos.",
            collection_name, unsafe_count, len(document_ids),
        )

    if not safe_to_delete:
        return {"deleted": 0, "skipped": unsafe_count}

    try:
        res = await prod_col.delete_many({"_id": {"$in": safe_to_delete}})
        return {"deleted": res.deleted_count, "skipped": unsafe_count}
    except Exception as e:
        log.error("delete_many falló coll=%s: %s", collection_name, e)
        return {"deleted": 0, "skipped": unsafe_count, "error": str(e)[:200]}


async def apply_preview(
    db,
    preview: dict,
    mode: str,
    selected_collections: Optional[list[str]] = None,
    document_ids_by_collection: Optional[dict[str, list[Any]]] = None,
) -> dict[str, Any]:
    """
    Aplica los cambios del preview contra prod. Modos:
        recover_deleted     - inserta docs missing_in_prod
        apply_modifications - replace_one de docs con hash distinto
        delete_extras       - Iter 54: BORRA docs extra_in_prod
                              (rollback fuerte, requiere document_ids)
        both                - primero recover_deleted, luego apply_modifications
        all_safe            - Iter 54: recover_deleted + apply_modifications
                              (todos los cambios NO destructivos)

    Iter 54 — `document_ids_by_collection` permite selección granular:
        {"usuarios": [id1, id2], "empresas": [id3]}
    Si se provee, solo procesa esos _ids específicos en cada colección.
    Si es None, procesa TODOS los cambios de la categoría del modo.
    """
    if mode not in (
        "recover_deleted", "apply_modifications", "delete_extras",
        "both", "all_safe",
    ):
        raise ValueError(f"modo inválido: {mode}")

    prod_uri = None
    # Obtenemos el target actual para el URI (en caso de que haya cambiado)
    target = await db.backup_targets.find_one({"id": preview["target_id"], "deleted_at": None})
    if not target:
        raise RuntimeError("El target del preview ya no existe")
    prod_uri = decrypt_uri(target["mongo_uri_encrypted"])
    base_uri = _make_base_uri(prod_uri)

    # Iter 55 — Ya no usamos coll_prefix. En su lugar, arrancamos un
    # mongod embebido on-demand, restauramos el archive, y leemos los
    # docs del backup desde ahí.
    preview_collections = [c["name"] for c in preview["collections"]]
    if not preview_collections:
        raise RuntimeError(
            "El preview no tiene colecciones. Vuelve a analizar el backup."
        )

    # Colecciones seleccionadas o TODAS las del preview
    if selected_collections:
        cols = [c for c in selected_collections if c in preview_collections]
    else:
        cols = preview_collections

    per_collection: dict[str, dict] = {}
    cluster_client = AsyncIOMotorClient(
        base_uri, serverSelectionTimeoutMS=10000, socketTimeoutMS=60000,
    )
    try:
        # Iter 55.4 — Priorizar archive_db_name (nombre real dentro del
        # archive) sobre src_db_name (fallback del URI que puede estar mal).
        _prod_db_name = preview.get("archive_db_name") or preview["src_db_name"]
        prod_db = cluster_client[_prod_db_name]

        # Iter 55.6 — Restaurar SOLO las colecciones que vamos a aplicar
        # al mongod embebido. Reduce 854k → 79 docs típico y evita OOM.
        ns_include_list = [f"{_prod_db_name}.{c}" for c in cols]
        log.info(
            "apply_preview[%s] restore filtrado con ns_include=%s",
            preview["id"][:8], ns_include_list,
        )
        # Iter 55 — Levantar mongod embebido + restaurar archive (filtrado)
        async with _restore_archive_to_embedded(
            preview, ns_include=ns_include_list,
        ) as (local_db, _db_name):
            for cname in cols:
                summary: dict[str, Any] = {}
                doc_ids_raw = (
                    document_ids_by_collection.get(cname)
                    if document_ids_by_collection else None
                )
                doc_ids = (
                    [_storable_to_id(x) for x in doc_ids_raw]
                    if doc_ids_raw else None
                )
                if mode in ("recover_deleted", "both", "all_safe"):
                    rec = await apply_recover_deleted(
                        prod_db, local_db, cname, document_ids=doc_ids,
                    )
                    summary["recover_deleted"] = rec
                if mode in ("apply_modifications", "both", "all_safe"):
                    mod = await apply_replace_modified(
                        prod_db, local_db, cname, document_ids=doc_ids,
                    )
                    summary["apply_modifications"] = mod
                if mode == "delete_extras":
                    delr = await apply_delete_extras(
                        prod_db, local_db, cname, document_ids=doc_ids,
                    )
                    summary["delete_extras"] = delr
                per_collection[cname] = summary
                log.info("apply_preview[%s] %s: %s", preview["id"][:8], cname, summary)
    finally:
        cluster_client.close()

    # Marca preview como aplicado
    now = datetime.now(timezone.utc)
    await db.backup_restore_previews.update_one(
        {"id": preview["id"]},
        {"$set": {
            "applied": True,
            "applied_at": now,
            "applied_mode": mode,
            "applied_selected_collections": selected_collections,
            "applied_result": per_collection,
        }},
    )
    # Registro en audit
    total_inserted = sum(
        (c.get("recover_deleted", {}) or {}).get("inserted", 0)
        for c in per_collection.values()
    )
    total_replaced = sum(
        (c.get("apply_modifications", {}) or {}).get("replaced", 0)
        for c in per_collection.values()
    )
    # Iter 54 — Nuevo: total deleted (modo delete_extras)
    total_deleted = sum(
        (c.get("delete_extras", {}) or {}).get("deleted", 0)
        for c in per_collection.values()
    )
    total_skipped_delete = sum(
        (c.get("delete_extras", {}) or {}).get("skipped", 0)
        for c in per_collection.values()
    )
    await db.db_admin_audit.insert_one({
        "id": str(uuid.uuid4()),
        "admin_id": preview["admin_user_id"],
        "admin_empresa_id": None,
        "admin_role": "super_admin",
        "action": "restore_preview_apply",
        "collection": "backup_targets",
        "filter_json": "{}",
        "filter_effective": {
            "target_id": preview["target_id"],
            "preview_id": preview["id"],
            "mode": mode,
            "selected_collections": selected_collections,
            "document_ids_by_collection": {
                # persistir solo counts para no saturar el audit
                k: len(v) for k, v in (document_ids_by_collection or {}).items()
            } if document_ids_by_collection else None,
        },
        "matched_count": 0,
        "deleted_count": total_deleted,
        "inserted_count": total_inserted,
        "replaced_count": total_replaced,
        "tenant_empresa_id": None,
        "global_scope": True,
        "executed_at": now,
        "backup_docs": None,
        "note": (
            f"restore_preview_apply: mode={mode}, "
            f"inserted={total_inserted}, replaced={total_replaced}, "
            f"deleted={total_deleted}"
        ),
    })
    return {
        "preview_id": preview["id"],
        "mode": mode,
        "per_collection": per_collection,
        "totals": {
            "inserted": total_inserted,
            "replaced": total_replaced,
            "deleted": total_deleted,
            "skipped_delete": total_skipped_delete,
        },
        # Iter 55.6 — Warning explícito cuando el apply no hizo cambios.
        # Esto pasa cuando el usuario selecciona colecciones sin diffs
        # relevantes para el modo elegido (ej: recover_deleted sobre
        # una colección con 0 missing_in_prod).
        "no_op": (
            total_inserted == 0
            and total_replaced == 0
            and total_deleted == 0
        ),
        "no_op_reason": (
            (
                f"No se aplicó ningún cambio. Las colecciones seleccionadas "
                f"({', '.join(cols[:5])}{'…' if len(cols) > 5 else ''}) no "
                f"tienen documentos para procesar en modo '{mode}'. "
                f"Revisa el diff y selecciona las colecciones que tengan "
                f"el ícono correspondiente al modo (recuperables/modificados/nuevos)."
            )
            if total_inserted == 0
            and total_replaced == 0
            and total_deleted == 0
            else None
        ),
    }


async def drop_preview(db, preview_id: str) -> None:
    """
    Iter 53.3 — Elimina el temp DB en Atlas + archivo descargado, y marca
    el registro como cleaned_up.

    Como el temp DB ahora vive en la MISMA cluster de Atlas del target,
    necesitamos re-derivar `base_uri` desde el target actual para tener
    credenciales válidas.

    Iter 53.3.1 — Sigue `redirect_to` si el preview inicial (placeholder)
    fue reemplazado por el resultado real durante `run_preview`. Sin esto,
    el DELETE con el preview_id inicial no encontraba el temp_db_name y
    dejaba el temp DB huérfano en la cluster.
    """
    p = await db.backup_restore_previews.find_one({"id": preview_id}, {"_id": 0})
    if not p:
        return
    # Sigue el redirect si existe (placeholder → resultado real)
    if p.get("redirect_to"):
        p2 = await db.backup_restore_previews.find_one(
            {"id": p["redirect_to"]}, {"_id": 0},
        )
        if p2:
            # Cleanup del doc real Y del placeholder
            await _do_drop(db, p2)
            await db.backup_restore_previews.update_one(
                {"id": preview_id},
                {"$set": {"cleaned_up_at": datetime.now(timezone.utc)}},
            )
            return
    # No hay redirect — cleanup directo
    await _do_drop(db, p)


async def _do_drop(db, p: dict) -> None:
    """
    Helper: drop de las colecciones prefijadas + archive local + mark
    cleaned_up.

    Iter 53.4 — Ahora drop-ea colecciones dentro de `sentinelx` (mismo
    DB de la app) que matcheen el `coll_prefix` de este preview. Zero
    riesgo de tocar la DB de prod real por accidente porque el prefijo
    es único por preview_id.

    Legacy: si el doc tiene `temp_db_name` (Iter 53.3 residuo), intenta
    drop del DB entero como fallback — no debería ocurrir en prod pero
    protege contra rollback.
    """
    preview_id = p["id"]
    coll_prefix = p.get("coll_prefix")
    src_db_name = p.get("src_db_name")
    legacy_temp_db = p.get("temp_db_name")

    if coll_prefix and src_db_name:
        try:
            target = await db.backup_targets.find_one(
                {"id": p.get("target_id"), "deleted_at": None},
            )
            if target:
                prod_uri = decrypt_uri(target["mongo_uri_encrypted"])
                base_uri = _make_base_uri(prod_uri)
                client = AsyncIOMotorClient(base_uri, serverSelectionTimeoutMS=5000)
                real_db = client[src_db_name]
                # Iter 53.5 — Enumera desde el preview_doc (lista guardada
                # al crear el preview). NO llamamos list_collection_names
                # porque Atlas con rol scoped-per-collection puede rechazar
                # esa operación (`code:13 Unauthorized`). Cada drop_collection
                # individual sí es aceptado porque tenemos rw@sentinelx.
                preview_collections = [c["name"] for c in (p.get("collections") or [])]
                to_drop = [f"{coll_prefix}{cn}" for cn in preview_collections]
                # Fallback legacy: si el doc no tiene la lista guardada
                # (previews antiguos de Iter 53.4), intenta con list_collection_names
                # dentro de try/except.
                if not to_drop:
                    try:
                        all_colls = await real_db.list_collection_names()
                        to_drop = [c for c in all_colls if c.startswith(coll_prefix)]
                    except Exception as e:
                        log.warning(
                            "preview cleanup: no pude enumerar via list_collection_names "
                            "(rol Atlas restrictivo): %s. Cleanup se saltará esta ronda; "
                            "el TTL de la DB los limpiará automáticamente si están vacíos.",
                            e,
                        )
                        to_drop = []
                dropped_count = 0
                for c in to_drop:
                    try:
                        await real_db.drop_collection(c)
                        dropped_count += 1
                    except Exception as e:
                        log.warning(
                            "preview cleanup: no pude drop %s.%s: %s",
                            src_db_name, c, e,
                        )
                client.close()
                log.info(
                    "preview cleanup: dropped %s/%s colecciones con prefijo '%s' en '%s'",
                    dropped_count, len(to_drop), coll_prefix, src_db_name,
                )
            else:
                log.warning(
                    "preview cleanup: target %s ya no existe; no puedo drop coll_prefix %s",
                    p.get("target_id"), coll_prefix,
                )
        except Exception as e:
            log.warning(
                "preview cleanup: no se pudo drop coll_prefix %s: %s",
                coll_prefix, e,
            )
    elif legacy_temp_db and legacy_temp_db.startswith("sentinelx_preview_"):
        # Iter 53.3 legacy — drop del DB entero
        try:
            target = await db.backup_targets.find_one(
                {"id": p.get("target_id"), "deleted_at": None},
            )
            if target:
                prod_uri = decrypt_uri(target["mongo_uri_encrypted"])
                base_uri = _make_base_uri(prod_uri)
                client = AsyncIOMotorClient(base_uri, serverSelectionTimeoutMS=5000)
                await client.drop_database(legacy_temp_db)
                client.close()
                log.info(
                    "preview cleanup [legacy]: dropped temp DB %s",
                    legacy_temp_db,
                )
        except Exception as e:
            log.warning(
                "preview cleanup [legacy]: no se pudo drop %s: %s",
                legacy_temp_db, e,
            )

    archive_path = p.get("archive_path")
    if archive_path:
        try:
            Path(archive_path).unlink(missing_ok=True)
            parent = Path(archive_path).parent
            if parent.exists() and not any(parent.iterdir()):
                parent.rmdir()
        except Exception:
            pass
    await db.backup_restore_previews.update_one(
        {"id": preview_id},
        {"$set": {"cleaned_up_at": datetime.now(timezone.utc)}},
    )



# ══════════════════════════════════════════════════════════════════════
# Iter 54 — FASE A: Endpoints granulares para paginación + detalle
# ══════════════════════════════════════════════════════════════════════

def _bson_safe_serialize(doc: Any) -> Any:
    """
    Serializa un doc de Mongo (con ObjectId, datetime, Decimal128, etc.)
    a JSON-safe primitives. Preserva estructura anidada.
    """
    from bson import ObjectId
    from bson.decimal128 import Decimal128
    from datetime import datetime as _dt

    if isinstance(doc, dict):
        return {k: _bson_safe_serialize(v) for k, v in doc.items()}
    if isinstance(doc, list):
        return [_bson_safe_serialize(x) for x in doc]
    if isinstance(doc, ObjectId):
        return str(doc)
    if isinstance(doc, Decimal128):
        return str(doc.to_decimal())
    if isinstance(doc, _dt):
        return doc.isoformat()
    if isinstance(doc, bytes):
        return f"<bytes:{len(doc)}>"
    return doc


async def list_docs_paginated(
    db,
    preview: dict,
    coll_name: str,
    category: str,          # "missing" | "modified" | "extra"
    search: Optional[str] = None,
    page: int = 1,
    limit: int = 20,
) -> dict[str, Any]:
    """
    Iter 54 — Retorna docs paginados de una categoría (missing/modified/
    extra) de una colección del preview.

    - `missing` y `modified`: docs vienen de la colección BACKUP prefixed
      (los datos históricos).
    - `extra`: docs vienen de PROD (los que están en prod pero no en backup).

    Búsqueda: si `search` está definido, hace match case-insensitive en
    los campos de texto del doc.
    """
    if category not in ("missing", "modified", "extra"):
        raise ValueError(f"category inválida: {category}")

    # Iter 55 — Ya no usamos coll_prefix; los docs del backup viven en
    # un mongod embebido on-demand.

    # Encontrar la config de la colección en el preview
    coll_entry = next(
        (c for c in preview.get("collections", []) if c["name"] == coll_name),
        None,
    )
    if not coll_entry:
        raise RuntimeError(f"colección {coll_name} no está en el preview")

    # Extraer los ids de esta categoría
    stored_ids = coll_entry.get(f"{category}_ids") or []
    real_ids = [_storable_to_id(x) for x in stored_ids]

    if not real_ids:
        return {
            "docs": [],
            "total": 0,
            "page": page,
            "limit": limit,
            "total_pages": 0,
            "category": category,
            "coll": coll_name,
            "ids_truncated": coll_entry.get("ids_truncated", {}).get(category, False),
        }

    # Obtener target + URI
    target = await db.backup_targets.find_one(
        {"id": preview["target_id"], "deleted_at": None}
    )
    if not target:
        raise RuntimeError("target ya no existe")
    prod_uri = decrypt_uri(target["mongo_uri_encrypted"])
    base_uri = _make_base_uri(prod_uri)

    cluster_client = AsyncIOMotorClient(
        base_uri, serverSelectionTimeoutMS=10000, socketTimeoutMS=60000,
    )
    try:
        # Iter 55.4 — Priorizar archive_db_name para reflejar la DB real.
        _prod_db_name = preview.get("archive_db_name") or preview["src_db_name"]
        prod_db = cluster_client[_prod_db_name]

        # Determinar la fuente de los docs
        # - "extra": docs en prod (no en backup) → source es prod
        # - "missing" / "modified": docs en backup → source es mongod embebido
        query: dict[str, Any] = {"_id": {"$in": real_ids}}
        matched_docs: list[dict] = []

        async def _collect_matches(cursor):
            if search:
                search_lower = search.lower()
                async for d in cursor:
                    if _doc_matches_search(d, search_lower):
                        matched_docs.append(d)
            else:
                async for d in cursor:
                    matched_docs.append(d)

        if category == "extra":
            source_col = prod_db[coll_name]
            await _collect_matches(source_col.find(query))
        else:
            # Levantar mongod embebido + restaurar archive on-demand
            async with _restore_archive_to_embedded(preview) as (local_db, _dbn):
                source_col = local_db[coll_name]
                await _collect_matches(source_col.find(query))

        # Ordenar por _id (estable para paginación consistente)
        matched_docs.sort(key=lambda d: str(d.get("_id", "")))

        total = len(matched_docs)
        start = max(0, (page - 1) * limit)
        end = start + limit
        page_docs = matched_docs[start:end]

        # Serializar a JSON-safe
        serialized = [_bson_safe_serialize(d) for d in page_docs]

        return {
            "docs": serialized,
            "total": total,
            "page": page,
            "limit": limit,
            "total_pages": (total + limit - 1) // limit if total > 0 else 0,
            "category": category,
            "coll": coll_name,
            "ids_truncated": coll_entry.get("ids_truncated", {}).get(category, False),
        }
    finally:
        cluster_client.close()


def _doc_matches_search(doc: Any, search_lower: str) -> bool:
    """Match case-insensitive de `search_lower` en cualquier valor string del doc."""
    if isinstance(doc, dict):
        for v in doc.values():
            if _doc_matches_search(v, search_lower):
                return True
    elif isinstance(doc, list):
        for v in doc:
            if _doc_matches_search(v, search_lower):
                return True
    elif isinstance(doc, str):
        if search_lower in doc.lower():
            return True
    elif isinstance(doc, (int, float)):
        if search_lower in str(doc):
            return True
    return False


async def get_doc_detail(
    db,
    preview: dict,
    coll_name: str,
    doc_id_str: str,
) -> dict[str, Any]:
    """
    Iter 54 — Retorna el detalle side-by-side de UN doc (backup vs prod)
    con lista de campos diferentes.

    doc_id_str: representación string del _id (ObjectId o str primitivo).
    """
    # Iter 55 — Ya no usamos coll_prefix. Levantamos mongod embebido
    # on-demand para leer el backup.

    # Resolver el _id real: intenta ObjectId, luego string
    from bson import ObjectId
    real_id: Any
    try:
        real_id = ObjectId(doc_id_str)
    except Exception:
        real_id = doc_id_str

    target = await db.backup_targets.find_one(
        {"id": preview["target_id"], "deleted_at": None}
    )
    if not target:
        raise RuntimeError("target ya no existe")
    prod_uri = decrypt_uri(target["mongo_uri_encrypted"])
    base_uri = _make_base_uri(prod_uri)

    cluster_client = AsyncIOMotorClient(
        base_uri, serverSelectionTimeoutMS=10000, socketTimeoutMS=60000,
    )
    try:
        # Iter 55.4 — Priorizar archive_db_name para reflejar la DB real.
        _prod_db_name = preview.get("archive_db_name") or preview["src_db_name"]
        prod_db = cluster_client[_prod_db_name]
        prod_col = prod_db[coll_name]

        # Iter 55 — Levantar mongod embebido + restaurar archive on-demand
        async with _restore_archive_to_embedded(preview) as (local_db, _db_name):
            backup_col = local_db[coll_name]

            # Intentar ambos tipos (ObjectId y string) si el primero falla
            backup_doc = await backup_col.find_one({"_id": real_id})
            prod_doc = await prod_col.find_one({"_id": real_id})

            # Fallback: si real_id es str y no encontró, intentar como ObjectId
            if not backup_doc and not prod_doc and isinstance(real_id, str):
                try:
                    oid = ObjectId(doc_id_str)
                    backup_doc = await backup_col.find_one({"_id": oid})
                    prod_doc = await prod_col.find_one({"_id": oid})
                except Exception:
                    pass

        # Serializar
        b_serialized = _bson_safe_serialize(backup_doc) if backup_doc else None
        p_serialized = _bson_safe_serialize(prod_doc) if prod_doc else None

        # Calcular field-by-field diff
        diff_fields = _compute_field_diff(b_serialized, p_serialized)

        return {
            "coll": coll_name,
            "doc_id": doc_id_str,
            "backup": b_serialized,
            "prod": p_serialized,
            "diff_fields": diff_fields,
            "status": (
                "missing_in_prod" if backup_doc and not prod_doc
                else "extra_in_prod" if prod_doc and not backup_doc
                else "modified" if backup_doc and prod_doc and b_serialized != p_serialized
                else "identical"
            ),
        }
    finally:
        cluster_client.close()


def _compute_field_diff(
    backup: Optional[dict],
    prod: Optional[dict],
) -> list[dict]:
    """
    Iter 54 — Calcula lista field-by-field de diferencias entre dos docs
    ya serializados.

    Retorna: [
        {"field": "nombre", "backup": "Juan", "prod": "Juana", "change": "modified"},
        {"field": "email", "backup": "x@y", "prod": None, "change": "removed_in_prod"},
        {"field": "phone", "backup": None, "prod": "1234", "change": "added_in_prod"},
    ]
    """
    if not backup and not prod:
        return []
    if not backup:
        return [{"field": k, "backup": None, "prod": v, "change": "added_in_prod"}
                for k, v in prod.items()]
    if not prod:
        return [{"field": k, "backup": v, "prod": None, "change": "removed_in_prod"}
                for k, v in backup.items()]

    all_keys = set(backup.keys()) | set(prod.keys())
    diff: list[dict] = []
    for key in sorted(all_keys):
        b_val = backup.get(key)
        p_val = prod.get(key)
        if key not in prod:
            diff.append({
                "field": key, "backup": b_val, "prod": None,
                "change": "removed_in_prod",
            })
        elif key not in backup:
            diff.append({
                "field": key, "backup": None, "prod": p_val,
                "change": "added_in_prod",
            })
        elif b_val != p_val:
            diff.append({
                "field": key, "backup": b_val, "prod": p_val,
                "change": "modified",
            })
        # else: identical, skip
    return diff
