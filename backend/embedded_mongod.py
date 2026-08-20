"""
SentinelX — Embedded mongod for Restore Preview (Iter 55.1)
═══════════════════════════════════════════════════════════

Levanta un mongod PRIVADO en el pod K8s para restaurar el archive
sin tocar Atlas. Esto es necesario porque el user Atlas de producción
tiene un rol restrictivo (scoped-per-collection) que NO permite crear
colecciones con nombres nuevos como `__sxpreview_XXX__usuarios`.

Iter 55.1 — AUTO-DOWNLOAD del binario mongod si no existe en el pod:
  1. Buscar mongod en /usr/bin, /app/backend/bin/linux-<arch>, /tmp/mongod-cache
  2. Si no existe, descargar desde MongoDB.com (~85MB comprimido)
  3. Extraer y cachear en /tmp/mongod-cache/mongod

Flujo:
  1. `start_embedded_mongod(preview_id)` → arranca mongod en puerto
     random dentro de /tmp/preview-<id>/data
  2. `mongorestore --uri=mongodb://localhost:<port> --archive=... --gzip`
     → restaura el archive completo AL LOCAL (no a Atlas)
  3. El diff se computa contra Atlas leyendo SÓLO las colecciones
     nativas (find + count — permisos que sí tenemos)
  4. `stop_embedded_mongod()` → mata el proceso + rmtree del data dir

Ventajas:
  - Zero necesidad de crear colecciones en Atlas
  - Zero necesidad de listCollections en Atlas
  - Compatible con CUALQUIER rol Atlas (mínimo find + count)
  - El mongod local no tiene autenticación (bind localhost, ephemeral)
  - AUTO-BOOTSTRAP: descarga mongod automáticamente si no está instalado
"""
from __future__ import annotations

import asyncio
import logging
import os
import platform
import random
import shutil
import socket
import tarfile
import tempfile
import urllib.request
from dataclasses import dataclass
from pathlib import Path
from typing import Optional

log = logging.getLogger("sentinelx.backup.embedded_mongod")

# Iter 55.1 — Múltiples paths donde buscar el binario mongod
MONGOD_CACHE_DIR = Path("/tmp/mongod-cache")
MONGOD_CACHE_BIN = MONGOD_CACHE_DIR / "mongod"

# MongoDB Community 7.0.14 — stable, LTS
MONGOD_VERSION = "7.0.14"
MONGOD_DOWNLOAD_URLS = {
    "x86_64": (
        f"https://fastdl.mongodb.org/linux/"
        f"mongodb-linux-x86_64-ubuntu2204-{MONGOD_VERSION}.tgz"
    ),
    "aarch64": (
        f"https://fastdl.mongodb.org/linux/"
        f"mongodb-linux-aarch64-ubuntu2204-{MONGOD_VERSION}.tgz"
    ),
}

MIN_PORT = 27100
MAX_PORT = 27999

# Lock global para prevenir descargas concurrentes del mismo binario
_download_lock = asyncio.Lock()


def _resolve_mongod_binary() -> Optional[str]:
    """
    Iter 55.1 — Busca el binario mongod en varios paths conocidos.
    Retorna el path si existe y es ejecutable, o None.
    """
    candidates = [
        "/usr/bin/mongod",
        "/usr/local/bin/mongod",
        f"/app/backend/bin/linux-{platform.machine()}/mongod",
        str(MONGOD_CACHE_BIN),
    ]
    for path in candidates:
        if os.path.exists(path) and os.access(path, os.X_OK):
            return path
    return None


async def _download_and_extract_mongod() -> str:
    """
    Iter 55.1 — Descarga MongoDB tarball, extrae solo el binario mongod,
    y lo guarda en /tmp/mongod-cache/mongod.

    Es idempotente: si ya existe, no re-descarga.
    Usa un lock para prevenir descargas paralelas.
    """
    async with _download_lock:
        # Doble-check después del lock
        if MONGOD_CACHE_BIN.exists() and os.access(MONGOD_CACHE_BIN, os.X_OK):
            log.info(
                "[embedded_mongod] mongod ya en cache: %s", MONGOD_CACHE_BIN,
            )
            return str(MONGOD_CACHE_BIN)

        arch = platform.machine()
        if arch not in MONGOD_DOWNLOAD_URLS:
            raise RuntimeError(
                f"Arquitectura {arch} no soportada. Soportadas: "
                f"{list(MONGOD_DOWNLOAD_URLS.keys())}"
            )
        url = MONGOD_DOWNLOAD_URLS[arch]

        MONGOD_CACHE_DIR.mkdir(parents=True, exist_ok=True)
        tarball_path = MONGOD_CACHE_DIR / "mongodb.tgz"

        log.info(
            "[embedded_mongod] Descargando mongod v%s (arch=%s) desde %s...",
            MONGOD_VERSION, arch, url,
        )

        def _do_download():
            # Download con user-agent y timeout
            req = urllib.request.Request(
                url,
                headers={"User-Agent": "SentinelX/1.0"},
            )
            with urllib.request.urlopen(req, timeout=180) as resp:
                with open(tarball_path, "wb") as f:
                    while True:
                        chunk = resp.read(1024 * 1024)
                        if not chunk:
                            break
                        f.write(chunk)

        try:
            await asyncio.to_thread(_do_download)
            log.info(
                "[embedded_mongod] Download OK (%s MB). Extrayendo mongod…",
                tarball_path.stat().st_size // 1024 // 1024,
            )
        except Exception as e:
            log.error("[embedded_mongod] Falló download: %s", e)
            tarball_path.unlink(missing_ok=True)
            raise RuntimeError(
                f"No se pudo descargar mongod desde MongoDB.com: {e}. "
                f"Verifica que el pod tenga acceso a internet."
            )

        # Extraer solo el binario mongod
        def _do_extract():
            with tarfile.open(tarball_path, "r:gz") as tar:
                # Encontrar el mongod dentro del tarball
                mongod_member = None
                for member in tar.getmembers():
                    if member.name.endswith("/bin/mongod"):
                        mongod_member = member
                        break
                if not mongod_member:
                    raise RuntimeError("Tarball no contiene bin/mongod")
                # Extraer solo ese archivo
                mongod_member.name = "mongod"  # rename para el extract
                tar.extract(mongod_member, path=str(MONGOD_CACHE_DIR))
                # Hacer ejecutable
                MONGOD_CACHE_BIN.chmod(0o755)

        try:
            await asyncio.to_thread(_do_extract)
        finally:
            # Limpiar tarball (ya no lo necesitamos)
            tarball_path.unlink(missing_ok=True)

        # Verificar
        if not MONGOD_CACHE_BIN.exists():
            raise RuntimeError(
                f"Extracción falló: {MONGOD_CACHE_BIN} no existe post-extract"
            )
        log.info(
            "[embedded_mongod] mongod extraído a %s (%s MB)",
            MONGOD_CACHE_BIN,
            MONGOD_CACHE_BIN.stat().st_size // 1024 // 1024,
        )
        return str(MONGOD_CACHE_BIN)


async def get_mongod_bin() -> str:
    """
    Iter 55.1 — Retorna path a mongod, descargándolo si es necesario.
    """
    existing = _resolve_mongod_binary()
    if existing:
        log.debug("[embedded_mongod] usando mongod existente: %s", existing)
        return existing
    log.info("[embedded_mongod] mongod no encontrado; descargando…")
    return await _download_and_extract_mongod()


@dataclass
class EmbeddedMongod:
    """Handle a running mongod instance (bound to localhost)."""
    port: int
    data_dir: Path
    log_file: Path
    proc: asyncio.subprocess.Process
    uri: str  # mongodb://localhost:<port>


def _find_free_port() -> int:
    """Busca un puerto libre en el rango [MIN_PORT, MAX_PORT]."""
    for _ in range(50):
        port = random.randint(MIN_PORT, MAX_PORT)
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            try:
                s.bind(("127.0.0.1", port))
                return port
            except OSError:
                continue
    raise RuntimeError(
        f"No se encontró puerto libre en {MIN_PORT}-{MAX_PORT} tras 50 intentos"
    )


async def start_embedded_mongod(
    preview_id: str,
    startup_timeout_sec: float = 25.0,
) -> EmbeddedMongod:
    """
    Iter 55 — Arranca un mongod local para el preview.

    - dbpath: /tmp/preview-<id>/data
    - log: /tmp/preview-<id>/mongod.log
    - port: aleatorio en [27100, 27999]
    - bind: 127.0.0.1 (nunca expuesto)
    - --wiredTigerCacheSizeGB=0.25 para no saturar RAM del pod

    Iter 55.1 — Auto-descarga mongod si no está en /usr/bin.
    """
    mongod_bin = await get_mongod_bin()

    base_dir = Path(tempfile.gettempdir()) / f"preview-{preview_id[:16]}"
    data_dir = base_dir / "data"
    log_file = base_dir / "mongod.log"

    # Cleanup previo (idempotencia)
    if base_dir.exists():
        shutil.rmtree(base_dir, ignore_errors=True)
    data_dir.mkdir(parents=True, exist_ok=True)

    port = _find_free_port()

    cmd = [
        mongod_bin,
        "--port", str(port),
        "--bind_ip", "127.0.0.1",
        "--dbpath", str(data_dir),
        "--logpath", str(log_file),
        "--wiredTigerCacheSizeGB", "0.25",
        "--nounixsocket",
        "--quiet",
    ]

    log.info(
        "[embedded_mongod] Starting mongod (bin=%s) on port=%s dbpath=%s",
        mongod_bin, port, data_dir,
    )
    proc = await asyncio.create_subprocess_exec(
        *cmd,
        stdout=asyncio.subprocess.DEVNULL,
        stderr=asyncio.subprocess.DEVNULL,
        start_new_session=True,
    )

    # Esperar a que mongod esté listo (bind puerto)
    uri = f"mongodb://127.0.0.1:{port}/?directConnection=true&serverSelectionTimeoutMS=3000"
    start = asyncio.get_event_loop().time()
    connected = False
    last_err: Optional[str] = None
    while asyncio.get_event_loop().time() - start < startup_timeout_sec:
        try:
            from motor.motor_asyncio import AsyncIOMotorClient
            client = AsyncIOMotorClient(uri, serverSelectionTimeoutMS=1500)
            await asyncio.wait_for(client.admin.command("ping"), timeout=2.5)
            client.close()
            connected = True
            break
        except Exception as e:
            last_err = str(e)[:200]
            await asyncio.sleep(0.5)

    if not connected:
        # Killear + cleanup
        try:
            proc.kill()
            await proc.wait()
        except Exception:
            pass
        shutil.rmtree(base_dir, ignore_errors=True)
        raise RuntimeError(
            f"mongod embebido no arrancó tras {startup_timeout_sec}s. "
            f"Último error: {last_err}"
        )

    log.info(
        "[embedded_mongod] Ready — port=%s pid=%s data_dir=%s",
        port, proc.pid, data_dir,
    )
    return EmbeddedMongod(
        port=port,
        data_dir=data_dir,
        log_file=log_file,
        proc=proc,
        uri=uri,
    )


async def stop_embedded_mongod(em: EmbeddedMongod) -> None:
    """
    Iter 55 — Detiene el mongod y limpia el filesystem.

    Estrategia:
      1. mongod shutdown limpio (via admin.command shutdown)
      2. Si tarda >3s, SIGTERM al proceso
      3. Si tarda >5s, SIGKILL
      4. rmtree del data_dir siempre al final
    """
    try:
        # Shutdown limpio via cliente
        from motor.motor_asyncio import AsyncIOMotorClient
        client = AsyncIOMotorClient(em.uri, serverSelectionTimeoutMS=2000)
        try:
            await asyncio.wait_for(
                client.admin.command("shutdown"), timeout=3,
            )
        except Exception:
            # shutdown desconecta antes de responder — normal
            pass
        finally:
            client.close()
    except Exception as e:
        log.debug("[embedded_mongod] shutdown clean falló: %s", e)

    # Esperar cierre del proceso
    try:
        await asyncio.wait_for(em.proc.wait(), timeout=3)
    except asyncio.TimeoutError:
        try:
            em.proc.terminate()
            await asyncio.wait_for(em.proc.wait(), timeout=2)
        except Exception:
            try:
                em.proc.kill()
                await em.proc.wait()
            except Exception:
                pass

    log.info(
        "[embedded_mongod] Stopped — port=%s pid=%s",
        em.port, em.proc.pid,
    )

    # Cleanup filesystem
    try:
        shutil.rmtree(em.data_dir.parent, ignore_errors=True)
    except Exception as e:
        log.warning("[embedded_mongod] rmtree falló: %s", e)


async def run_mongorestore_to_embedded(
    mongorestore_bin: str,
    archive_path: Path,
    em: EmbeddedMongod,
    timeout_sec: int = 1800,
    ns_include: Optional[list[str]] = None,
    parallel_collections: int = 4,
) -> tuple[int, str, str]:
    """
    Iter 55 — Ejecuta mongorestore contra el mongod embebido.

    NO usa --drop, --nsFrom/--nsTo — restaura el archive EXACTO tal
    cual venía (mismo db name que el original). El mongod local no
    tiene restricciones de permisos.

    Iter 55.6 — `ns_include` permite restaurar solo colecciones
    específicas (formato "dbname.collname" o solo "collname" y se
    autocompleta). Esto acelera el flujo de apply drásticamente
    (restaurar 79 docs en vez de 854k) y reduce el riesgo de OOM
    en el mongod embebido dentro del pod K8s.

    Retorna: (rc, stdout, stderr)
    """
    cmd = [
        mongorestore_bin,
        f"--uri={em.uri}",
        f"--archive={archive_path}",
        "--gzip",
        "--drop",  # ← seguro en local: puede listar sin restricciones
        f"--numParallelCollections={parallel_collections}",
        "--verbose",
    ]
    if ns_include:
        for ns in ns_include:
            cmd.extend(["--nsInclude", ns])
    log.info(
        "[embedded_mongod] mongorestore → %s (ns_include=%s, parallel=%s)",
        em.uri, ns_include, parallel_collections,
    )
    proc = await asyncio.create_subprocess_exec(
        *cmd,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
        start_new_session=True,
    )
    try:
        stdout_b, stderr_b = await asyncio.wait_for(
            proc.communicate(), timeout=timeout_sec,
        )
    except asyncio.TimeoutError:
        try:
            proc.kill()
        except ProcessLookupError:
            pass
        raise RuntimeError(f"mongorestore embebido timeout tras {timeout_sec}s")

    rc = proc.returncode or 0
    stdout_str = (stdout_b or b"").decode("utf-8", "replace")
    stderr_str = (stderr_b or b"").decode("utf-8", "replace")
    return rc, stdout_str, stderr_str
