"""
SentinelX — Backup startup bootstrap (Iter 50.1)

Garantiza que el sistema de backups siga funcionando después de un pod resume
o reinicio duro. En pods Emergent, SOLO `/app/` es persistente — el resto del
filesystem (/usr/bin, /root, /var) se resetea a la imagen base.

Este módulo:
  1. Crea las carpetas necesarias bajo /app/ (persistentes).
  2. Copia el token OAuth desde /root/.secrets si aún existe (compat).
  3. Auto-instala mongodb-database-tools si `mongodump` no está disponible.

Se llama desde `server.py` en el startup event.
"""
from __future__ import annotations

import logging
import os
import shutil
import subprocess
from pathlib import Path

log = logging.getLogger("sentinelx.backup.bootstrap")

APP_SECRETS_DIR = Path("/app/backend/.secrets")
APP_CACHE_DIR = Path("/app/backend/DB_BackUp/cache")
APP_LOG_DIR = Path("/app/backend/DB_BackUp/logs")


def _ensure_dirs() -> None:
    """Crea las carpetas persistentes bajo /app/ si no existen."""
    for d in (APP_SECRETS_DIR, APP_CACHE_DIR, APP_LOG_DIR):
        d.mkdir(parents=True, exist_ok=True)
    # chmod 700 en secrets
    try:
        APP_SECRETS_DIR.chmod(0o700)
    except OSError:
        pass


def _migrate_legacy_secrets() -> None:
    """
    Si el usuario tiene secretos en /root/.secrets/ (rutas viejas de Iter 50),
    los copia a /app/backend/.secrets/ para que sobrevivan a pod resumes.
    """
    legacy = Path("/root/.secrets")
    if not legacy.is_dir():
        return
    for name in ("gdrive_oauth_client.json", "gdrive_oauth_token.json"):
        src = legacy / name
        dst = APP_SECRETS_DIR / name
        if src.is_file() and not dst.is_file():
            try:
                shutil.copy2(src, dst)
                dst.chmod(0o600)
                log.info("Migrated legacy secret /root/.secrets/%s -> %s", name, dst)
            except OSError as e:
                log.warning("No se pudo migrar %s: %s", src, e)


def _ensure_mongodump() -> bool:
    """
    Garantiza que `mongodump` esté disponible.

    Iter 50.5 — Estrategia en 3 pasos:
      1) Si hay un binario bundleado en /app/backend/bin/mongodump, ese es
         PRIORITARIO (persistente, no depende de apt, funciona en pods
         sin root). Añade /app/backend/bin/ al PATH.
      2) Si no, busca en el PATH del sistema (fallback).
      3) Si aún no está, intenta apt-get install (puede fallar en pods
         de producción sin root, es el último recurso).

    Retorna True si al final está disponible, False si no.
    """
    # 1) Binario bundleado (preferido en producción)
    bundled = Path("/app/backend/bin/mongodump")
    if bundled.is_file():
        try:
            # Asegurar permisos ejecutables (a veces se pierden en el deploy)
            bundled.chmod(0o755)
        except OSError:
            pass
        # Añadir la carpeta al PATH para que shutil.which lo encuentre
        bin_dir = str(bundled.parent)
        current_path = os.environ.get("PATH", "")
        if bin_dir not in current_path.split(os.pathsep):
            os.environ["PATH"] = bin_dir + os.pathsep + current_path
            log.info("Added %s to PATH", bin_dir)
        if shutil.which("mongodump"):
            return True

    # 2) ¿Ya está en el PATH?
    if shutil.which("mongodump"):
        return True

    # 3) Fallback: apt-get (típicamente sandbox/dev)
    log.warning("mongodump no encontrado. Intentando apt-get install...")
    try:
        subprocess.run(
            ["apt-get", "update", "-qq"],
            check=False,
            timeout=120,
            capture_output=True,
        )
        proc = subprocess.run(
            ["apt-get", "install", "-y", "-qq", "mongodb-database-tools"],
            check=False,
            timeout=240,
            capture_output=True,
        )
        if proc.returncode != 0:
            log.error(
                "apt-get install mongodb-database-tools failed rc=%s stderr=%s",
                proc.returncode,
                (proc.stderr or b"")[:500],
            )
            return False
        installed = shutil.which("mongodump") is not None
        log.info("mongodump auto-install %s", "OK" if installed else "FAILED")
        return installed
    except Exception as e:
        log.exception("Excepción instalando mongodump: %s", e)
        return False


def bootstrap_backup_system() -> dict:
    """
    Idempotente. Llámalo desde el startup event de FastAPI.
    Retorna dict con el estado final para log.
    """
    _ensure_dirs()
    _migrate_legacy_secrets()

    mongodump_ok = _ensure_mongodump()

    token_path = os.environ.get(
        "GDRIVE_OAUTH_TOKEN_PATH", "/app/backend/.secrets/gdrive_oauth_token.json"
    )
    token_ok = Path(token_path).is_file()

    result = {
        "mongodump_ok": mongodump_ok,
        "oauth_token_ok": token_ok,
        "oauth_token_path": token_path,
        "cache_dir": str(APP_CACHE_DIR),
        "secrets_dir": str(APP_SECRETS_DIR),
    }
    log.info("[backup-bootstrap] %s", result)
    return result
