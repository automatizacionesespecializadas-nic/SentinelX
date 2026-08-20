"""
SentinelX — Backup Service (Iter 50)

Automatiza backups diarios (multi-DB) hacia Google Drive con:
  • mongodump comprimido (--archive --gzip)
  • Cifrado en reposo del MongoDB URI (Fernet)
  • Google Drive: subcarpeta por app + retención 120 días
  • Caché local en /var/backups/sentinelx (retención 7 días)
  • Audit log de cada corrida (éxito o fallo)

Diseñado para correr desde:
  a) El cron job diario (23:59 America/Guatemala vía run_all.sh)
  b) Botón "Ejecutar ahora" del panel DB Admin (super_admin only)

Requisitos externos:
  • mongodump instalado (mongodb-database-tools 100.17+)
  • OAuth 2.0 refresh_token en $GDRIVE_OAUTH_TOKEN_PATH
    (los service accounts NO tienen storage quota en Drive personal,
     por eso usamos OAuth 2.0 con una cuenta de usuario real).
  • $GDRIVE_FOLDER_ID = ID de la carpeta raiz
  • $BACKUP_ENC_KEY = clave Fernet base64 32-byte (una vez, nunca rotar sin migrar)
"""
from __future__ import annotations

import asyncio
import io
import json
import logging
import os
import socket
import ssl
import subprocess
import time
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Optional
from zoneinfo import ZoneInfo

from cryptography.fernet import Fernet, InvalidToken
from dotenv import load_dotenv
from google.oauth2.credentials import Credentials
from googleapiclient.discovery import build
from googleapiclient.errors import HttpError
from googleapiclient.http import MediaFileUpload

load_dotenv()

log = logging.getLogger("sentinelx.backup")

# ═══════════════════════════════════════════════════════════════════
# Config
# ═══════════════════════════════════════════════════════════════════
GDRIVE_OAUTH_TOKEN_PATH = os.environ.get(
    "GDRIVE_OAUTH_TOKEN_PATH", "/root/.secrets/gdrive_oauth_token.json"
)
GDRIVE_FOLDER_ID = os.environ.get("GDRIVE_FOLDER_ID", "")
BACKUP_LOCAL_DIR = Path(os.environ.get("BACKUP_LOCAL_DIR", "/var/backups/sentinelx"))
LOCAL_RETENTION_DAYS = int(os.environ.get("BACKUP_LOCAL_RETENTION_DAYS", "7"))
REMOTE_RETENTION_DAYS = int(os.environ.get("BACKUP_REMOTE_RETENTION_DAYS", "120"))
BACKUP_ENC_KEY = os.environ.get("BACKUP_ENC_KEY", "")

DRIVE_SCOPES = ["https://www.googleapis.com/auth/drive.file"]
CENTRAL_TZ = ZoneInfo("America/Guatemala")  # UTC-6 sin DST

# Global: ruta absoluta al mongodump seleccionado por _pick_bundled_mongodump.
_MONGODUMP_ABS_PATH: Optional[str] = None
# Iter 51 — Global equivalente para mongorestore.
_MONGORESTORE_ABS_PATH: Optional[str] = None

# Iter 50.8 — Registry de procesos mongodump en ejecución, indexado por
# target_id. Permite abortar backups colgados sin reiniciar el backend.
# Los procesos se crean con asyncio.create_subprocess_exec (no subprocess.run)
# para poder llamar .kill() desde otro handler HTTP.
_RUNNING_PROCS: dict[str, "asyncio.subprocess.Process"] = {}

# Iter 51 — Registry de procesos mongorestore en ejecución (mismo esquema).
_RUNNING_RESTORES: dict[str, "asyncio.subprocess.Process"] = {}


def get_mongodump_path() -> Optional[str]:
    """Devuelve la ruta absoluta al mongodump elegido, o None si no hay."""
    return _MONGODUMP_ABS_PATH


def set_mongodump_path(path: Optional[str]) -> None:
    """Setter usado por backup_bootstrap para registrar el binario elegido."""
    global _MONGODUMP_ABS_PATH
    _MONGODUMP_ABS_PATH = path


def get_mongorestore_path() -> Optional[str]:
    """Iter 51 — Ruta absoluta al mongorestore."""
    return _MONGORESTORE_ABS_PATH


def set_mongorestore_path(path: Optional[str]) -> None:
    """Iter 51 — Setter para el bootstrap."""
    global _MONGORESTORE_ABS_PATH
    _MONGORESTORE_ABS_PATH = path


def get_running_process(target_id: str) -> Optional["asyncio.subprocess.Process"]:
    """Devuelve el proceso mongodump activo para un target, o None."""
    return _RUNNING_PROCS.get(target_id)


def is_running(target_id: str) -> bool:
    p = _RUNNING_PROCS.get(target_id)
    return p is not None and p.returncode is None


async def abort_running(target_id: str, timeout: float = 5.0) -> bool:
    """
    Aborta el mongodump en curso para el target. Intenta SIGTERM → SIGKILL.
    Retorna True si logró matar el proceso, False si no había proceso o
    el kill falló.
    """
    proc = _RUNNING_PROCS.get(target_id)
    if proc is None or proc.returncode is not None:
        return False
    try:
        proc.terminate()  # SIGTERM (grace)
        try:
            await asyncio.wait_for(proc.wait(), timeout=timeout)
        except asyncio.TimeoutError:
            proc.kill()  # SIGKILL (hard)
            await asyncio.wait_for(proc.wait(), timeout=3.0)
        return True
    except ProcessLookupError:
        # Ya terminó por su cuenta
        return True
    except Exception as e:
        log.warning("abort_running(%s): %s", target_id, e)
        return False
    finally:
        _RUNNING_PROCS.pop(target_id, None)


# ═══════════════════════════════════════════════════════════════════
# Cifrado del MongoDB URI (Fernet)
# ═══════════════════════════════════════════════════════════════════
def _fernet() -> Fernet:
    if not BACKUP_ENC_KEY:
        raise RuntimeError(
            "BACKUP_ENC_KEY no configurada en .env — no se puede cifrar/descifrar."
        )
    return Fernet(BACKUP_ENC_KEY.encode() if isinstance(BACKUP_ENC_KEY, str) else BACKUP_ENC_KEY)


def encrypt_uri(plain_uri: str) -> str:
    """Cifra el URI de Mongo. Guarda solo el ciphertext en la DB."""
    return _fernet().encrypt(plain_uri.encode("utf-8")).decode("ascii")


def decrypt_uri(cipher_uri: str) -> str:
    """Descifra el URI. Lanza si la clave cambió o el token está corrupto."""
    try:
        return _fernet().decrypt(cipher_uri.encode("ascii")).decode("utf-8")
    except InvalidToken as e:
        raise RuntimeError(
            "Fernet InvalidToken — la BACKUP_ENC_KEY cambió o el URI está corrupto."
        ) from e


def mask_uri(plain_uri: str) -> str:
    """
    Enmascara el password para mostrar en la UI:
      mongodb+srv://user:PASS@host/... → mongodb+srv://user:•••••@host/...
    """
    if not plain_uri or "@" not in plain_uri:
        return "•••••"
    try:
        scheme_split = plain_uri.split("://", 1)
        if len(scheme_split) != 2:
            return "•••••"
        scheme, rest = scheme_split
        auth_and_host = rest.split("@", 1)
        if len(auth_and_host) != 2:
            return "•••••"
        auth, host = auth_and_host
        if ":" in auth:
            user, _pw = auth.split(":", 1)
            return f"{scheme}://{user}:•••••@{host}"
        return f"{scheme}://•••••@{host}"
    except Exception:
        return "•••••"


# ═══════════════════════════════════════════════════════════════════
# Google Drive client (memoizado)
# ═══════════════════════════════════════════════════════════════════
_drive_svc = None


def _drive():
    """
    Lazy build del cliente Drive con OAuth 2.0 refresh_token.
    Cachea la conexión. Google auto-refresca el access token cuando expira.

    Iter 50.5 — Estrategia en 3 niveles:
      1) Env var `GDRIVE_OAUTH_TOKEN_B64` (JSON en base64) — el más
         portable, viaja SIEMPRE en el .env que se despliega.
      2) Archivo en `/app/backend/.secrets/gdrive_oauth_token.json` (persistente).
      3) Archivo en `/root/.secrets/gdrive_oauth_token.json` (legacy).

    Si nada funciona, error claro apuntando a la config correcta.
    """
    global _drive_svc
    if _drive_svc is None:
        tok = None

        # 1) Base64 en env var (más portable, siempre viaja con el deploy)
        b64 = os.environ.get("GDRIVE_OAUTH_TOKEN_B64", "").strip()
        if b64:
            try:
                import base64
                tok = json.loads(base64.b64decode(b64).decode("utf-8"))
                log.info("Drive credentials: loaded from GDRIVE_OAUTH_TOKEN_B64 env")
            except Exception as e:
                log.warning("GDRIVE_OAUTH_TOKEN_B64 inválido: %s", e)

        # 2/3) Fallback a archivos
        if tok is None:
            token_path = os.environ.get(
                "GDRIVE_OAUTH_TOKEN_PATH", GDRIVE_OAUTH_TOKEN_PATH
            )
            candidates = [
                token_path,
                "/app/backend/.secrets/gdrive_oauth_token.json",
                "/root/.secrets/gdrive_oauth_token.json",
            ]
            # Dedupe manteniendo orden
            seen = set()
            candidates = [c for c in candidates if c and not (c in seen or seen.add(c))]
            found = next((p for p in candidates if os.path.isfile(p)), None)
            if found:
                with open(found, "r") as f:
                    tok = json.load(f)
                log.info("Drive credentials: loaded from file %s", found)

        if tok is None:
            raise RuntimeError(
                "No se encontró refresh_token de Google Drive. Configura "
                "GDRIVE_OAUTH_TOKEN_B64 en el .env o guarda el JSON en "
                "/app/backend/.secrets/gdrive_oauth_token.json."
            )
        if not GDRIVE_FOLDER_ID:
            raise RuntimeError("GDRIVE_FOLDER_ID no configurado en .env")

        creds = Credentials(
            token=None,
            refresh_token=tok["refresh_token"],
            client_id=tok["client_id"],
            client_secret=tok["client_secret"],
            token_uri=tok.get("token_uri", "https://oauth2.googleapis.com/token"),
            scopes=DRIVE_SCOPES,
        )
        _drive_svc = build("drive", "v3", credentials=creds, cache_discovery=False)
    return _drive_svc


def reset_drive_client() -> None:
    """Forzar re-inicialización del cliente Drive (usar tras rotar token)."""
    global _drive_svc
    _drive_svc = None


def _drive_call_with_retry(
    callable_fn,
    op_name: str,
    max_attempts: int = 6,
):
    """
    Iter 53.2 — Wrapper genérico de resiliencia SSL para llamadas cortas
    a la API de Google Drive (list, get metadata, create folder).

    Aplica la MISMA estrategia que `_upload_file` / `_download_file` pero
    para calls sync que devuelven un dict (no chunked streams):
      - Retry outer-loop con backoff exponencial (1→2→4→8→16→32 s).
      - Reset del cliente Drive singleton al detectar SSLError → fuerza
        nueva conexión HTTPS limpia (evita el bug conocido de httplib2
        + TLS 1.3 con `record layer failure`).
      - Catch selectivo: SSLError, socket.error, ConnectionError, HttpError
        429/5xx → retry. HttpError 4xx no-429 → raise inmediato.

    `callable_fn` debe ser una lambda 0-args que hace la llamada
    (permite re-crear el request object en cada retry con un svc fresco).

    Retorna el resultado de callable_fn o levanta RuntimeError si se
    agotan los intentos.
    """
    last_exc: Optional[BaseException] = None
    for attempt in range(1, max_attempts + 1):
        try:
            return callable_fn()
        except (ssl.SSLError, socket.error, ConnectionError, TimeoutError) as e:
            last_exc = e
            log.warning(
                "Drive[%s] attempt %s/%s SSL/socket: %s — reset y retry",
                op_name, attempt, max_attempts, str(e)[:200],
            )
            reset_drive_client()
        except HttpError as e:
            last_exc = e
            code = getattr(e.resp, "status", 0) if hasattr(e, "resp") else 0
            if code == 429 or 500 <= code < 600:
                log.warning(
                    "Drive[%s] attempt %s/%s HTTP %s — retry",
                    op_name, attempt, max_attempts, code,
                )
            else:
                # 4xx (403 auth, 404 not-found) — no reintentable
                log.error("Drive[%s] permanent HTTP %s: %s", op_name, code, e)
                raise
        except OSError as e:
            last_exc = e
            log.warning(
                "Drive[%s] attempt %s/%s OSError — reset y retry: %s",
                op_name, attempt, max_attempts, e,
            )
            reset_drive_client()

        if attempt < max_attempts:
            wait = min(2 ** (attempt - 1), 32) + (attempt * 0.25)
            log.info("Drive[%s]: esperando %.1fs antes del retry %s", op_name, wait, attempt + 1)
            time.sleep(wait)

    raise RuntimeError(
        f"Drive[{op_name}] falló tras {max_attempts} intentos. "
        f"Último error: {type(last_exc).__name__}: {last_exc}"
    )


def _find_or_create_subfolder(name: str, parent_id: str) -> str:
    """
    Busca (o crea) una subcarpeta con `name` dentro de `parent_id`.
    Devuelve el file_id de la subcarpeta.

    Iter 53.2 — Envuelto en _drive_call_with_retry (SSL resiliente).
    """
    escaped = name.replace("'", "\\'")
    q = (
        f"name = '{escaped}' "
        f"and '{parent_id}' in parents "
        f"and mimeType = 'application/vnd.google-apps.folder' "
        f"and trashed = false"
    )

    def _do_list():
        svc = _drive()
        return svc.files().list(
            q=q,
            fields="files(id,name)",
            pageSize=10,
            supportsAllDrives=True,
            includeItemsFromAllDrives=True,
        ).execute()

    res = _drive_call_with_retry(_do_list, "find_subfolder")
    files = res.get("files", [])
    if files:
        return files[0]["id"]
    # Crear
    meta = {
        "name": name,
        "mimeType": "application/vnd.google-apps.folder",
        "parents": [parent_id],
    }

    def _do_create():
        svc = _drive()
        return svc.files().create(
            body=meta, fields="id", supportsAllDrives=True
        ).execute()

    created = _drive_call_with_retry(_do_create, "create_subfolder")
    log.info("Drive: subcarpeta '%s' creada (id=%s)", name, created["id"])
    return created["id"]


def _upload_file(
    local_path: Path,
    remote_name: str,
    folder_id: str,
    max_attempts: int = 6,
) -> dict:
    """
    Sube un archivo binario a la carpeta remota indicada.

    Iter 50.9 — Robusto contra `[SSL] record layer failure` y otros
    errores de red transientes con Google Drive:

      1. Resumable upload manual con `next_chunk()` en lugar de `.execute()`
         monolítico. Cada chunk es reintentable de forma independiente.
      2. Retry outer-loop con backoff exponencial (1s, 2s, 4s, 8s, 16s, 32s)
         sobre SSLError, ConnectionError, socket.error, HttpError 5xx, y
         `broken pipe`.
      3. `num_retries=5` interno en cada chunk (backoff automático de
         googleapiclient sobre 5xx).
      4. Reset del cliente Drive singleton al fallar por SSL, para forzar
         una nueva conexión HTTPS limpia.
      5. Chunk size de 2 MiB (más pequeño = más resiliente en redes con
         MTU / latency issues; el trade-off es más HTTP round-trips).
    """
    file_size = local_path.stat().st_size
    log.info(
        "Drive: uploading '%s' (%s bytes) to folder=%s",
        remote_name,
        file_size,
        folder_id,
    )

    last_exc: Optional[BaseException] = None
    for attempt in range(1, max_attempts + 1):
        try:
            svc = _drive()
            media = MediaFileUpload(
                str(local_path),
                mimetype="application/gzip",
                resumable=True,
                chunksize=2 * 1024 * 1024,  # 2 MiB — más resiliente
            )
            meta = {"name": remote_name, "parents": [folder_id]}
            req = svc.files().create(
                body=meta,
                media_body=media,
                fields="id,name,size,createdTime",
                supportsAllDrives=True,
            )
            # Manual resumable loop: cada next_chunk() sube UN chunk con
            # su propio retry interno (num_retries=5 → backoff automático
            # de googleapiclient sobre 5xx y algunos connection errors).
            response = None
            bytes_uploaded = 0
            while response is None:
                status, response = req.next_chunk(num_retries=5)
                if status:
                    bytes_uploaded = status.resumable_progress
                    log.info(
                        "Drive: upload progress %s/%s (%.1f%%)",
                        bytes_uploaded,
                        file_size,
                        (bytes_uploaded / file_size * 100) if file_size else 0,
                    )
            log.info(
                "Drive: subido '%s' (id=%s, size=%s)",
                response["name"],
                response["id"],
                response.get("size"),
            )
            return response
        except (ssl.SSLError, socket.error, ConnectionError, TimeoutError) as e:
            last_exc = e
            # Errores SSL/socket — reset del cliente y retry
            log.warning(
                "Drive upload attempt %s/%s falló con SSL/socket error: %s — reset y retry",
                attempt,
                max_attempts,
                str(e)[:200],
            )
            reset_drive_client()
        except HttpError as e:
            last_exc = e
            code = getattr(e.resp, "status", 0) if hasattr(e, "resp") else 0
            # 5xx y 429 son transitorios → retry. 4xx no-429 son errores
            # permanentes → aborta.
            if code == 429 or 500 <= code < 600:
                log.warning(
                    "Drive upload attempt %s/%s falló con HTTP %s: %s — retry",
                    attempt,
                    max_attempts,
                    code,
                    str(e)[:200],
                )
            else:
                log.error("Drive upload error permanente HTTP %s: %s", code, e)
                raise
        except OSError as e:
            # Broken pipe (errno 32), connection reset (errno 104) etc.
            last_exc = e
            log.warning(
                "Drive upload attempt %s/%s falló con OSError: %s — reset y retry",
                attempt,
                max_attempts,
                str(e)[:200],
            )
            reset_drive_client()

        # Backoff exponencial + jitter simple
        if attempt < max_attempts:
            wait = min(2 ** (attempt - 1), 32) + (attempt * 0.25)
            log.info("Drive upload: esperando %.1fs antes del retry %s", wait, attempt + 1)
            time.sleep(wait)

    # Se agotaron los reintentos
    raise RuntimeError(
        f"Google Drive upload falló tras {max_attempts} intentos. "
        f"Último error: {type(last_exc).__name__}: {last_exc}"
    )


def _download_file(
    remote_file_id: str,
    local_path: Path,
    max_attempts: int = 6,
) -> dict:
    """
    Iter 51 — Descarga un archivo de Google Drive a `local_path`.

    Reutiliza la MISMA estrategia de resiliencia que `_upload_file`:
      1. `MediaIoBaseDownload` con chunks de 2 MiB.
      2. Retry outer-loop con backoff exponencial.
      3. Reset del cliente Drive singleton al fallar por SSL.
      4. Catch selectivo de SSLError, socket.error, HttpError 5xx/429.

    Retorna dict con {id, name, size} del archivo descargado.
    """
    from googleapiclient.http import MediaIoBaseDownload

    local_path.parent.mkdir(parents=True, exist_ok=True)
    log.info("Drive: downloading id=%s → %s", remote_file_id, local_path)

    last_exc: Optional[BaseException] = None
    for attempt in range(1, max_attempts + 1):
        try:
            svc = _drive()
            # Metadata primero (name, size) para logging + validación
            meta = svc.files().get(
                fileId=remote_file_id,
                fields="id,name,size,mimeType",
                supportsAllDrives=True,
            ).execute()
            expected_size = int(meta.get("size", 0) or 0)

            req = svc.files().get_media(
                fileId=remote_file_id,
                supportsAllDrives=True,
            )
            with open(local_path, "wb") as fh:
                downloader = MediaIoBaseDownload(fh, req, chunksize=2 * 1024 * 1024)
                done = False
                while not done:
                    status, done = downloader.next_chunk(num_retries=5)
                    if status:
                        pct = int(status.progress() * 100)
                        log.info(
                            "Drive: download progress %s%% (%s/%s)",
                            pct,
                            int(status.progress() * expected_size) if expected_size else "?",
                            expected_size or "?",
                        )
            actual_size = local_path.stat().st_size
            if expected_size and actual_size != expected_size:
                raise RuntimeError(
                    f"Tamaño descargado ({actual_size}) ≠ metadata ({expected_size})"
                )
            log.info("Drive: descargado '%s' (id=%s, size=%s)", meta.get("name"), meta.get("id"), actual_size)
            return {"id": meta["id"], "name": meta.get("name"), "size": actual_size}
        except (ssl.SSLError, socket.error, ConnectionError, TimeoutError) as e:
            last_exc = e
            log.warning(
                "Drive download attempt %s/%s falló con SSL/socket: %s — reset y retry",
                attempt, max_attempts, str(e)[:200],
            )
            reset_drive_client()
        except HttpError as e:
            last_exc = e
            code = getattr(e.resp, "status", 0) if hasattr(e, "resp") else 0
            if code == 429 or 500 <= code < 600:
                log.warning("Drive download attempt %s/%s HTTP %s — retry", attempt, max_attempts, code)
            else:
                raise
        except OSError as e:
            last_exc = e
            log.warning("Drive download attempt %s/%s OSError — reset y retry: %s", attempt, max_attempts, e)
            reset_drive_client()

        if attempt < max_attempts:
            wait = min(2 ** (attempt - 1), 32) + (attempt * 0.25)
            log.info("Drive download: esperando %.1fs antes del retry %s", wait, attempt + 1)
            time.sleep(wait)

    raise RuntimeError(
        f"Google Drive download falló tras {max_attempts} intentos. "
        f"Último error: {type(last_exc).__name__}: {last_exc}"
    )


def list_target_backups_on_drive(target_slug: str, limit: int = 60) -> list[dict]:
    """
    Iter 51 — Lista los backups (.archive.gz) disponibles en la subcarpeta
    de Drive de este target. Ordenados por fecha DESC (más reciente primero).

    Iter 53.2 — Retry SSL-resilient (fix "[SSL] record layer failure").

    Retorna [{id, name, size, createdTime}, ...]. Máximo `limit` entradas.
    """
    # Encuentra la subcarpeta del target
    q = (
        f"'{GDRIVE_FOLDER_ID}' in parents and "
        f"name = '{target_slug}' and "
        "mimeType = 'application/vnd.google-apps.folder' and "
        "trashed = false"
    )

    def _find_subfolder():
        svc = _drive()
        return svc.files().list(
            q=q,
            fields="files(id,name)",
            pageSize=5,
            supportsAllDrives=True,
            includeItemsFromAllDrives=True,
        ).execute()

    res = _drive_call_with_retry(_find_subfolder, "find_target_folder")
    folders = res.get("files", [])
    if not folders:
        return []
    subfolder_id = folders[0]["id"]

    # Lista archivos .archive.gz en esa subcarpeta (paginación con retry interno)
    files = _list_folder(subfolder_id)
    archives = [
        f for f in files
        if f.get("mimeType") != "application/vnd.google-apps.folder"
        and (f.get("name") or "").endswith(".archive.gz")
    ]
    # Ordena por createdTime DESC
    def _created(f):
        try:
            return datetime.fromisoformat((f.get("createdTime") or "").replace("Z", "+00:00"))
        except Exception:
            return datetime.min.replace(tzinfo=timezone.utc)
    archives.sort(key=_created, reverse=True)
    return [
        {
            "id": f["id"],
            "name": f["name"],
            "size": int(f.get("size") or 0),
            "createdTime": f.get("createdTime"),
        }
        for f in archives[:limit]
    ]


# ═══════════════════════════════════════════════════════════════════
# Restore (Iter 51)
# ═══════════════════════════════════════════════════════════════════

def is_restoring(target_id: str) -> bool:
    p = _RUNNING_RESTORES.get(target_id)
    return p is not None and p.returncode is None


async def abort_restore(target_id: str, timeout: float = 5.0) -> bool:
    """Iter 51 — Aborta un mongorestore en curso (SIGTERM → SIGKILL)."""
    proc = _RUNNING_RESTORES.get(target_id)
    if proc is None or proc.returncode is not None:
        return False
    log.warning("Aborting mongorestore (target=%s, pid=%s)", target_id, proc.pid)
    try:
        proc.terminate()
        try:
            await asyncio.wait_for(proc.wait(), timeout=timeout)
        except asyncio.TimeoutError:
            proc.kill()
            await proc.wait()
        return True
    except ProcessLookupError:
        return False
    finally:
        _RUNNING_RESTORES.pop(target_id, None)


async def _run_mongorestore_async(
    uri: str,
    archive_path: Path,
    target_id: str,
    drop: bool = False,
    timeout_sec: int = 3600,
) -> tuple[int, str, str]:
    """
    Iter 51 — Ejecuta mongorestore con asyncio.create_subprocess_exec.

    - `drop=True` añade --drop: elimina cada colección antes de restaurar.
      SIN drop: mongorestore hace insert; docs con _id duplicado se saltan
      con warning (no falla). Ideal para "merge" post-borrado accidental.
    - Registra el proceso en _RUNNING_RESTORES para poder abortarlo.
    - `start_new_session=True` desacopla del ciclo de uvicorn.
    """
    abs_path = get_mongorestore_path()
    if not abs_path:
        import shutil as _shutil
        abs_path = _shutil.which("mongorestore")
    if not abs_path:
        raise RuntimeError("mongorestore no está disponible en este pod.")

    cmd = [
        abs_path,
        f"--uri={uri}",
        f"--archive={archive_path}",
        "--gzip",
        "--numParallelCollections=2",
    ]
    if drop:
        cmd.append("--drop")

    log.info(
        "mongorestore start → binary=%s target=%s archive=%s drop=%s",
        abs_path, target_id, archive_path, drop,
    )
    proc = await asyncio.create_subprocess_exec(
        *cmd,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
        start_new_session=True,
    )
    _RUNNING_RESTORES[target_id] = proc
    try:
        stdout, stderr = await asyncio.wait_for(
            proc.communicate(), timeout=timeout_sec
        )
    except asyncio.TimeoutError:
        log.warning("mongorestore timeout tras %ss target=%s — kill", timeout_sec, target_id)
        try:
            proc.kill()
        except ProcessLookupError:
            pass
        await proc.wait()
        return proc.returncode or -1, "", f"Timeout tras {timeout_sec}s. Proceso killed."
    finally:
        _RUNNING_RESTORES.pop(target_id, None)

    rc = proc.returncode or 0
    out_tail = "\n".join((stdout or b"").decode("utf-8", "replace").splitlines()[-60:])
    err_tail = "\n".join((stderr or b"").decode("utf-8", "replace").splitlines()[-60:])
    log.info("mongorestore exit=%s target=%s", rc, target_id)
    return rc, out_tail, err_tail


async def run_restore_for_target(
    db,
    target: dict,
    drive_file_id: str,
    drop: bool,
    admin_user_id: str = "system",
) -> dict:
    """
    Iter 51 — Pipeline completo de restore:
      1) Descarga archive.gz de Drive (con retries)
      2) mongorestore contra el URI descifrado
      3) Registra en db_admin_audit y backup_restores

    Retorna dict con status, duration, mongorestore stderr tail, etc.
    """
    target_id = target["id"]
    slug = target["name"]
    started_at = datetime.now(timezone.utc)
    restore_dir = BACKUP_LOCAL_DIR / slug / "_restore"
    restore_dir.mkdir(parents=True, exist_ok=True)

    status = "failed"
    error_msg: Optional[str] = None
    downloaded_size = 0
    file_name = None
    restore_stderr = ""
    restore_stdout = ""
    rc = -1

    try:
        # 1) Descarga
        # Nombre temporal único para evitar colisión con backups en curso
        tmp_name = f"restore_{target_id}_{int(time.time())}.archive.gz"
        local_path = restore_dir / tmp_name
        meta = await asyncio.to_thread(_download_file, drive_file_id, local_path)
        file_name = meta.get("name")
        downloaded_size = meta.get("size", 0)

        # 2) mongorestore
        uri = decrypt_uri(target["mongo_uri_encrypted"])
        rc, restore_stdout, restore_stderr = await _run_mongorestore_async(
            uri, local_path, target_id, drop=drop
        )
        if rc != 0:
            raise RuntimeError(f"mongorestore falló (rc={rc}). stderr: {restore_stderr[-500:]}")
        status = "success"

        # 3) Cleanup del archivo temporal (opcional, ahorra disco)
        try:
            local_path.unlink()
        except OSError:
            pass
    except Exception as e:
        error_msg = str(e)[:800]
        log.exception("Restore falló para target %s (%s)", target_id, slug)

    finished_at = datetime.now(timezone.utc)
    duration_ms = int((finished_at - started_at).total_seconds() * 1000)

    # Registro histórico
    restore_doc = {
        "id": str(uuid.uuid4()),
        "target_id": target_id,
        "target_name": slug,
        "started_at": started_at,
        "finished_at": finished_at,
        "duration_ms": duration_ms,
        "status": status,
        "source_file_id": drive_file_id,
        "source_file_name": file_name,
        "downloaded_bytes": downloaded_size,
        "drop": bool(drop),
        "admin_user_id": admin_user_id,
        "error": error_msg,
        "mongorestore_rc": rc,
        "mongorestore_stderr_tail": restore_stderr[-1500:] if restore_stderr else None,
    }
    await db.backup_restores.insert_one(restore_doc)

    # Audit del DB Admin
    await db.db_admin_audit.insert_one({
        "id": str(uuid.uuid4()),
        "admin_id": admin_user_id,
        "admin_empresa_id": None,
        "admin_role": "super_admin",
        "action": "restore",
        "collection": "backup_targets",
        "filter_json": "{}",
        "filter_effective": {
            "target_id": target_id,
            "slug": slug,
            "drive_file_id": drive_file_id,
            "drop": bool(drop),
        },
        "matched_count": 0,
        "deleted_count": 0,
        "tenant_empresa_id": None,
        "global_scope": True,
        "executed_at": finished_at,
        "backup_docs": None,
        "note": f"RESTORE {status.upper()} — {file_name or 'unknown'} (drop={drop}, {duration_ms}ms)",
    })

    return {
        "target_id": target_id,
        "slug": slug,
        "status": status,
        "source_file_name": file_name,
        "downloaded_bytes": downloaded_size,
        "duration_ms": duration_ms,
        "error": error_msg,
    }


def _list_folder(folder_id: str) -> list[dict]:
    """Lista archivos en una carpeta de Drive con paginación.

    Iter 53.2 — Cada page-request envuelto en _drive_call_with_retry.
    """
    files: list[dict] = []
    page_token = None
    while True:
        pt = page_token  # capturar para el closure

        def _do_page():
            svc = _drive()
            return svc.files().list(
                q=f"'{folder_id}' in parents and trashed = false",
                fields="nextPageToken, files(id,name,size,createdTime,mimeType)",
                pageSize=100,
                pageToken=pt,
                supportsAllDrives=True,
                includeItemsFromAllDrives=True,
            ).execute()

        res = _drive_call_with_retry(_do_page, "list_folder")
        files.extend(res.get("files", []))
        page_token = res.get("nextPageToken")
        if not page_token:
            break
    return files


def _prune_remote(folder_id: str, days: int) -> int:
    """Borra archivos con createdTime > `days` días atrás en la carpeta remota."""
    svc = _drive()
    cutoff = datetime.now(timezone.utc) - timedelta(days=days)
    removed = 0
    for f in _list_folder(folder_id):
        if f.get("mimeType") == "application/vnd.google-apps.folder":
            continue
        created = f.get("createdTime", "")
        try:
            created_dt = datetime.fromisoformat(created.replace("Z", "+00:00"))
        except Exception:
            continue
        if created_dt < cutoff:
            try:
                svc.files().delete(fileId=f["id"], supportsAllDrives=True).execute()
                log.info("Drive: pruned old file '%s' (id=%s)", f.get("name"), f["id"])
                removed += 1
            except HttpError as e:
                log.warning("Drive: no pude borrar '%s': %s", f.get("name"), e)
    return removed


def _prune_local(subfolder: Path, days: int) -> int:
    """Borra archivos locales más viejos que `days` días."""
    if not subfolder.exists():
        return 0
    cutoff = time.time() - days * 86400
    removed = 0
    for p in subfolder.iterdir():
        if p.is_file():
            try:
                if p.stat().st_mtime < cutoff:
                    p.unlink()
                    removed += 1
            except OSError:
                pass
    return removed


def test_drive_access() -> dict:
    """
    Verifica que las credenciales OAuth funcionan.

    IMPORTANTE — scope 'drive.file':
      Solo podemos ver metadatos de archivos que NUESTRO OAuth client creó.
      La carpeta raiz 'BackUp' fue creada a mano por el usuario, entonces
      NO podemos hacer files.get sobre ella (falla 404).
      Pero SI podemos subir archivos usando su ID como parent (probado).

    Estrategia:
      1) Sube un archivo dummy pequeño a la carpeta raiz.
      2) Lo borra inmediatamente.
      3) Si ambos pasos OK, el pipeline completo funciona.

    Iter 53.2 — Retry SSL-resilient para no reportar falsos negativos
    de "sin acceso a Drive" durante errores TLS transitorios.
    """
    from googleapiclient.http import MediaInMemoryUpload

    media = MediaInMemoryUpload(
        b"sentinelx-backup-health-check", mimetype="text/plain"
    )
    meta = {
        "name": "_sentinelx_health_check.txt",
        "parents": [GDRIVE_FOLDER_ID],
    }

    def _do_create():
        svc = _drive()
        return svc.files().create(
            body=meta, media_body=media, fields="id,name,parents"
        ).execute()

    f = _drive_call_with_retry(_do_create, "healthcheck_create")
    file_id = f["id"]
    try:
        def _do_del():
            svc = _drive()
            return svc.files().delete(fileId=file_id).execute()
        _drive_call_with_retry(_do_del, "healthcheck_delete", max_attempts=3)
    except Exception:
        # No fatal: el archivo se prunea eventualmente por retention
        pass
    return {
        "ok": True,
        "folder_id": GDRIVE_FOLDER_ID,
        "auth_method": "oauth2_user",
        "scope": "drive.file",
        "write_test": "passed",
        "test_file_id": file_id,
    }


# ═══════════════════════════════════════════════════════════════════
# Ejecución del dump
# ═══════════════════════════════════════════════════════════════════
def _now_local_str() -> str:
    """dd-mm-YYYY_HH-MM-SS en hora America/Guatemala."""
    return datetime.now(CENTRAL_TZ).strftime("%d-%m-%Y_%H-%M-%S")


async def _run_mongodump_async(
    uri: str,
    out_path: Path,
    target_id: str,
    timeout_sec: int = 1800,
) -> tuple[int, str, str]:
    """
    Ejecuta mongodump con asyncio.create_subprocess_exec y registra el
    proceso en _RUNNING_PROCS para que pueda ser abortado.

    Retorna (returncode, stdout_tail, stderr_tail).

    Iter 50.8 — Usa asyncio process (no subprocess.run) porque:
      1. .kill()/.terminate() disponibles desde otro handler HTTP.
      2. asyncio.wait_for() para el timeout duro sin bloquear el event loop.
      3. Cancelación limpia si el request HTTP se cancela.
    """
    abs_path = get_mongodump_path()
    if not abs_path:
        import shutil as _shutil
        abs_path = _shutil.which("mongodump")
    if not abs_path:
        raise RuntimeError(
            "mongodump no está disponible. El bootstrap no encontró un "
            "binario compatible con la arquitectura de este pod."
        )

    cmd = [
        abs_path,
        f"--uri={uri}",
        f"--archive={out_path}",
        "--gzip",
        "--numParallelCollections=2",
    ]
    log.info("mongodump start → binary=%s target=%s out=%s", abs_path, target_id, out_path)

    proc = await asyncio.create_subprocess_exec(
        *cmd,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
        # Iter 50.9 — start_new_session=True crea un nuevo process group,
        # desacoplando mongodump del ciclo de vida de uvicorn. Cuando
        # uvicorn hace `--reload` y SIGTERM se propaga con killasgroup=true
        # de supervisord, este flag lo protege del kill grupal del padre.
        # El proceso queda huérfano brevemente y adopta init como parent,
        # continuando la operación de dump hasta terminar.
        start_new_session=True,
    )
    _RUNNING_PROCS[target_id] = proc
    try:
        stdout, stderr = await asyncio.wait_for(
            proc.communicate(), timeout=timeout_sec
        )
    except asyncio.TimeoutError:
        log.warning("mongodump timeout tras %ss para target=%s — kill", timeout_sec, target_id)
        try:
            proc.kill()
        except ProcessLookupError:
            pass
        await proc.wait()
        return proc.returncode or -1, "", f"Timeout tras {timeout_sec}s. Proceso killed."
    except asyncio.CancelledError:
        log.warning("mongodump cancelado externamente para target=%s", target_id)
        try:
            proc.kill()
        except ProcessLookupError:
            pass
        await proc.wait()
        raise
    finally:
        _RUNNING_PROCS.pop(target_id, None)

    rc = proc.returncode or 0
    out_tail = "\n".join((stdout or b"").decode("utf-8", "replace").splitlines()[-40:])
    err_tail = "\n".join((stderr or b"").decode("utf-8", "replace").splitlines()[-40:])
    log.info(
        "mongodump exit=%s target=%s size=%s",
        rc,
        target_id,
        out_path.stat().st_size if out_path.exists() else 0,
    )
    return rc, out_tail, err_tail


def _run_mongodump(uri: str, out_path: Path, timeout_sec: int = 1800) -> tuple[int, str, str]:
    """
    Wrapper síncrono legacy — mantener para compatibilidad, pero preferir
    _run_mongodump_async cuando estemos en contexto async.
    """
    return asyncio.run(
        _run_mongodump_async(uri, out_path, "__legacy__", timeout_sec)
    )


async def run_backup_for_target(db, target: dict) -> dict:
    """
    Ejecuta el pipeline completo para un target:
      1) Descifra URI
      2) Genera nombre con timestamp local
      3) mongodump → archivo local
      4) Sube a Drive/<slug>/
      5) Prune local (7 días) + remote (120 días)
      6) Actualiza `last_run_*` en el target
      7) Escribe registro en `db_admin_audit` y `backup_runs`

    Retorna un dict con el resultado (usable directo en la API).
    """
    target_id = target["id"]
    slug = target["name"]
    started_at = datetime.now(timezone.utc)
    file_name = f"{_now_local_str()}_{slug}.archive.gz"
    subfolder_local = BACKUP_LOCAL_DIR / slug
    subfolder_local.mkdir(parents=True, exist_ok=True)
    local_path = subfolder_local / file_name

    status = "failed"
    error_msg: Optional[str] = None
    remote_file_id: Optional[str] = None
    remote_size: Optional[int] = None
    pruned_local = 0
    pruned_remote = 0
    dump_stdout = ""
    dump_stderr = ""
    rc = -1

    # Marcar target como "running"
    await db.backup_targets.update_one(
        {"id": target_id},
        {
            "$set": {
                "last_run_status": "running",
                "last_run_at": started_at,
                "updated_at": started_at,
            }
        },
    )

    try:
        uri = decrypt_uri(target["mongo_uri_encrypted"])

        # Iter 50.8 — asyncio subprocess con abort capability
        rc, dump_stdout, dump_stderr = await _run_mongodump_async(
            uri, local_path, target_id
        )
        if rc != 0 or not local_path.exists() or local_path.stat().st_size == 0:
            raise RuntimeError(
                f"mongodump falló (rc={rc}). stderr: {dump_stderr[-500:]}"
            )

        # Google Drive: sub-folder por slug
        subfolder_drive = await asyncio.to_thread(
            _find_or_create_subfolder, slug, GDRIVE_FOLDER_ID
        )
        up = await asyncio.to_thread(
            _upload_file, local_path, file_name, subfolder_drive
        )
        remote_file_id = up.get("id")
        try:
            remote_size = int(up.get("size") or local_path.stat().st_size)
        except (TypeError, ValueError):
            remote_size = local_path.stat().st_size

        # Retención
        pruned_remote = await asyncio.to_thread(
            _prune_remote, subfolder_drive, REMOTE_RETENTION_DAYS
        )
        pruned_local = await asyncio.to_thread(
            _prune_local, subfolder_local, LOCAL_RETENTION_DAYS
        )
        status = "success"

        # Iter 54.1 — POST-UPLOAD VERIFICATION (fix eventual consistency)
        # Google Drive puede tomar 2-10 segundos en indexar un file recién
        # subido → aparece disponible en files.get() pero NO en files.list()
        # inmediatamente. Esperar hasta que aparezca en el listing (o
        # timeout) evita el bug "restore muestra lista vacía justo después
        # del backup exitoso".
        if remote_file_id:
            log.info(
                "Backup[%s] verificando disponibilidad en listing Drive "
                "(eventual consistency)...", slug,
            )
            for attempt in range(5):
                try:
                    listed = await asyncio.to_thread(
                        list_target_backups_on_drive, slug, 5,
                    )
                    if any(f["id"] == remote_file_id for f in listed):
                        log.info(
                            "Backup[%s] file visible en listing tras %s intento(s)",
                            slug, attempt + 1,
                        )
                        break
                    await asyncio.sleep(2)
                except Exception as e:
                    log.warning(
                        "Backup[%s] verify list attempt %s falló: %s",
                        slug, attempt + 1, e,
                    )
                    await asyncio.sleep(2)
            else:
                log.warning(
                    "Backup[%s] file %s NO apareció en listing tras 5 "
                    "intentos. El usuario puede necesitar refrescar el modal "
                    "de restore.", slug, remote_file_id,
                )
    except asyncio.CancelledError:
        # Iter 50.8 — Marcamos como "aborted" para diferenciar del "failed" real
        status = "aborted"
        error_msg = "Backup abortado manualmente por el usuario."
        log.warning("Backup abortado para target %s (%s)", target_id, slug)
        # NO re-raise — queremos que el finally ejecute el update de status
    except Exception as e:
        error_msg = str(e)[:800]
        log.exception("Backup falló para target %s (%s)", target_id, slug)
    finally:
        finished_at = datetime.now(timezone.utc)
        duration_ms = int((finished_at - started_at).total_seconds() * 1000)
        size_bytes = local_path.stat().st_size if local_path.exists() else 0

        # 1) Actualizar target
        await db.backup_targets.update_one(
            {"id": target_id},
            {
                "$set": {
                    "last_run_status": status,
                    "last_run_at": finished_at,
                    "last_run_size_bytes": size_bytes,
                    "last_run_duration_ms": duration_ms,
                    "last_run_error": error_msg,
                    "last_run_file_name": file_name if status == "success" else None,
                    "last_run_remote_file_id": remote_file_id,
                    "updated_at": finished_at,
                }
            },
        )

        # 2) Insertar registro histórico
        run_doc = {
            "id": str(uuid.uuid4()),
            "target_id": target_id,
            "target_name": slug,
            "started_at": started_at,
            "finished_at": finished_at,
            "duration_ms": duration_ms,
            "status": status,
            "file_name": file_name if status == "success" else None,
            "size_bytes": size_bytes,
            "remote_file_id": remote_file_id,
            "remote_size_bytes": remote_size,
            "pruned_local_count": pruned_local,
            "pruned_remote_count": pruned_remote,
            "error": error_msg,
            "mongodump_rc": rc,
            "mongodump_stderr_tail": dump_stderr[-1500:] if dump_stderr else None,
        }
        await db.backup_runs.insert_one(run_doc)

        # 3) También al audit general del DB Admin para que el super_admin lo vea
        await db.db_admin_audit.insert_one(
            {
                "id": str(uuid.uuid4()),
                "admin_id": "system",
                "admin_empresa_id": None,
                "admin_role": "system",
                "action": "backup",
                "collection": "backup_targets",
                "filter_json": "{}",
                "filter_effective": {"target_id": target_id, "slug": slug},
                "matched_count": 0,
                "deleted_count": 0,
                "tenant_empresa_id": None,
                "global_scope": True,
                "executed_at": finished_at,
                "backup_docs": None,
                "note": f"BACKUP {status.upper()} — {file_name} ({size_bytes} bytes, {duration_ms}ms)",
            }
        )

    return {
        "target_id": target_id,
        "slug": slug,
        "status": status,
        "file_name": file_name,
        "size_bytes": size_bytes if status == "success" else 0,
        "duration_ms": duration_ms,
        "remote_file_id": remote_file_id,
        "pruned_local": pruned_local,
        "pruned_remote": pruned_remote,
        "error": error_msg,
    }


async def run_all_active(db) -> list[dict]:
    """Corre backup de todos los targets activos. Usado por el cron y por 'Run all'."""
    results: list[dict] = []
    targets = await db.backup_targets.find(
        {"active": True, "deleted_at": None}
    ).to_list(length=1000)
    log.info("run_all_active: %s targets activos", len(targets))
    for t in targets:
        try:
            res = await run_backup_for_target(db, t)
        except Exception as e:
            log.exception("Fallo total en target %s", t.get("id"))
            res = {
                "target_id": t.get("id"),
                "slug": t.get("name"),
                "status": "failed",
                "error": str(e)[:500],
            }
        results.append(res)
    return results


async def cleanup_stuck_running(db, min_age_seconds: int = 0) -> int:
    """
    Iter 50.8 — Cleanup de targets marcados 'running' que no tienen proceso
    activo. Ocurre cuando el pod se reinicia mientras un backup corre
    (el proceso mongodump muere pero la DB queda con status='running').

    Marca esos targets como 'aborted' con mensaje claro.
    Retorna cuántos targets fueron reseteados.

    Iter 50.9 — `min_age_seconds` permite un grace period: sólo resetea
    targets cuyo `last_run_at` es más viejo que N segundos. Al arrancar
    el pod, esto evita matar prematuramente un backup que arrancó hace
    3 s pero cuyo proceso ya se reasignó a init tras un reload de
    uvicorn (start_new_session=True).
    """
    now = datetime.now(timezone.utc)
    # Buscar todos los que quedaron colgados en "running"
    stuck = await db.backup_targets.find(
        {"last_run_status": "running", "deleted_at": None}
    ).to_list(length=100)
    reset_count = 0
    grace = timedelta(seconds=max(0, min_age_seconds))
    for t in stuck:
        tid = t["id"]
        if is_running(tid):
            # Todavía hay un proceso vivo — no lo tocamos
            continue
        last_run_at = t.get("last_run_at")
        if last_run_at is not None:
            # Normalizar a tz-aware
            if last_run_at.tzinfo is None:
                last_run_at = last_run_at.replace(tzinfo=timezone.utc)
            if (now - last_run_at) < grace:
                # Todavía dentro del grace period — dejamos que el
                # próximo cleanup lo revise.
                log.info(
                    "cleanup: target %s dentro del grace period (%ss)",
                    tid,
                    int((now - last_run_at).total_seconds()),
                )
                continue
        # Marcar como aborted
        await db.backup_targets.update_one(
            {"id": tid},
            {
                "$set": {
                    "last_run_status": "aborted",
                    "last_run_error": (
                        "El backend se reinició mientras el backup estaba en "
                        "curso. El proceso se interrumpió. Vuelve a ejecutar "
                        "el backup manualmente."
                    ),
                    "updated_at": now,
                }
            },
        )
        # Añadir registro histórico
        await db.backup_runs.insert_one(
            {
                "id": str(uuid.uuid4()),
                "target_id": tid,
                "target_name": t.get("name"),
                "started_at": t.get("last_run_at") or now,
                "finished_at": now,
                "duration_ms": 0,
                "status": "aborted",
                "file_name": None,
                "size_bytes": 0,
                "remote_file_id": None,
                "error": "Backup interrumpido por reinicio del backend.",
                "mongodump_rc": None,
                "mongodump_stderr_tail": None,
            }
        )
        reset_count += 1
    if reset_count:
        log.info("cleanup_stuck_running: %s targets reseteados", reset_count)
    return reset_count
