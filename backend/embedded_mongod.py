"""
SentinelX — Embedded mongod for Restore Preview (Iter 55)
═══════════════════════════════════════════════════════════

Levanta un mongod PRIVADO en el pod K8s para restaurar el archive
sin tocar Atlas. Esto es necesario porque el user Atlas de producción
tiene un rol restrictivo (scoped-per-collection) que NO permite crear
colecciones con nombres nuevos como `__sxpreview_XXX__usuarios`.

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
"""
from __future__ import annotations

import asyncio
import logging
import os
import random
import shutil
import socket
import tempfile
from dataclasses import dataclass
from pathlib import Path
from typing import Optional

log = logging.getLogger("sentinelx.backup.embedded_mongod")

MONGOD_BIN = "/usr/bin/mongod"
MIN_PORT = 27100
MAX_PORT = 27999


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
    - --nojournal para arranque rápido (los datos son transitorios)
    - --wiredTigerCacheSizeGB=0.25 para no saturar RAM del pod
    """
    if not os.path.exists(MONGOD_BIN):
        raise RuntimeError(f"mongod no está instalado en {MONGOD_BIN}")

    base_dir = Path(tempfile.gettempdir()) / f"preview-{preview_id[:16]}"
    data_dir = base_dir / "data"
    log_file = base_dir / "mongod.log"

    # Cleanup previo (idempotencia)
    if base_dir.exists():
        shutil.rmtree(base_dir, ignore_errors=True)
    data_dir.mkdir(parents=True, exist_ok=True)

    port = _find_free_port()

    cmd = [
        MONGOD_BIN,
        "--port", str(port),
        "--bind_ip", "127.0.0.1",
        "--dbpath", str(data_dir),
        "--logpath", str(log_file),
        "--wiredTigerCacheSizeGB", "0.25",
        "--nounixsocket",
        "--quiet",
    ]

    log.info(
        "[embedded_mongod] Starting mongod on port=%s dbpath=%s",
        port, data_dir,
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
) -> tuple[int, str, str]:
    """
    Iter 55 — Ejecuta mongorestore contra el mongod embebido.

    NO usa --drop, --nsFrom/--nsTo — restaura el archive EXACTO tal
    cual venía (mismo db name que el original). El mongod local no
    tiene restricciones de permisos.

    Retorna: (rc, stdout, stderr)
    """
    cmd = [
        mongorestore_bin,
        f"--uri={em.uri}",
        f"--archive={archive_path}",
        "--gzip",
        "--drop",  # ← seguro en local: puede listar sin restricciones
        "--numParallelCollections=4",
        "--verbose",
    ]
    log.info("[embedded_mongod] mongorestore → %s", em.uri)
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
