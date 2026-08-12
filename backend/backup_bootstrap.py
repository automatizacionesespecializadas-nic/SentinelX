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


def _pick_bundled_mongodump() -> Path | None:
    """
    Iter 50.6 — Elige el binario mongodump correcto según la arquitectura
    del pod. Los pods de Emergent pueden ser aarch64 (dev sandbox) o
    x86_64 (algunos pods de producción).

    Estructura esperada del deploy:
      /app/backend/bin/linux-x86_64/mongodump
      /app/backend/bin/linux-aarch64/mongodump
      /app/backend/bin/mongodump               (fallback legacy)

    Retorna el Path del binario ejecutable en ESTA plataforma, o None.
    """
    import platform

    machine = platform.machine().lower()
    # Normalizar aliases comunes
    if machine in ("x86_64", "amd64"):
        arch = "linux-x86_64"
    elif machine in ("aarch64", "arm64"):
        arch = "linux-aarch64"
    else:
        arch = None

    candidates: list[Path] = []
    if arch:
        candidates.append(Path(f"/app/backend/bin/{arch}/mongodump"))
    # Fallback legacy (un solo binario en /bin/) — se ignora si es incompatible
    candidates.append(Path("/app/backend/bin/mongodump"))
    # Fallback a los otros archs también, aunque probablemente fallen
    for other in ("linux-x86_64", "linux-aarch64"):
        p = Path(f"/app/backend/bin/{other}/mongodump")
        if p not in candidates:
            candidates.append(p)

    for p in candidates:
        if p.is_file():
            try:
                p.chmod(0o755)
            except OSError:
                pass
            # Verificar que EJECUTA (Exec format error → binario incompatible)
            try:
                r = subprocess.run(
                    [str(p), "--version"],
                    capture_output=True,
                    timeout=5,
                )
                if r.returncode == 0:
                    log.info("Bundled mongodump seleccionado: %s (arch=%s)", p, machine)
                    return p
                else:
                    log.warning(
                        "mongodump %s no ejecuta rc=%s (probablemente arch incompatible)",
                        p,
                        r.returncode,
                    )
            except OSError as e:
                # OSError 8 = Exec format error
                log.warning("mongodump %s incompatible: %s", p, e)
            except Exception as e:
                log.warning("mongodump %s test failed: %s", p, e)
    return None


def _ensure_mongodump() -> bool:
    """
    Garantiza que `mongodump` esté disponible.

    Iter 50.6 — Estrategia por prioridad:
      1) Binario bundleado compatible con la arquitectura (linux-x86_64 o
         linux-aarch64) en /app/backend/bin/<arch>/mongodump.
      2) mongodump en el PATH del sistema (fallback).
      3) apt-get install (último recurso, típicamente falla en pods prod).

    Añade el directorio del binario elegido al PATH para que
    `shutil.which("mongodump")` lo encuentre después.
    """
    # 1) Bundleado con detección de arquitectura
    bundled = _pick_bundled_mongodump()
    if bundled:
        bin_dir = str(bundled.parent)
        current_path = os.environ.get("PATH", "")
        if bin_dir not in current_path.split(os.pathsep):
            os.environ["PATH"] = bin_dir + os.pathsep + current_path
            log.info("Added %s to PATH", bin_dir)
        if shutil.which("mongodump"):
            return True

    # 2) ¿Ya está en el PATH del sistema?
    if shutil.which("mongodump"):
        return True

    # 3) Fallback: apt-get (típicamente sandbox/dev con root)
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

    # Iter 50.7 — Registrar la ruta ABSOLUTA elegida en backup_service
    # para que subprocess.run la use directamente (sin depender del PATH).
    picked = _pick_bundled_mongodump()
    if picked:
        try:
            from backup_service import set_mongodump_path
            set_mongodump_path(str(picked))
        except Exception:
            pass

    mongodump_ok = _ensure_mongodump()

    # También registrar cualquier mongodump del PATH como fallback si el bundle
    # falló pero apt-get funcionó (raro en prod, común en sandbox).
    if not picked and mongodump_ok:
        found = shutil.which("mongodump")
        if found:
            try:
                from backup_service import set_mongodump_path
                set_mongodump_path(found)
            except Exception:
                pass

    token_path = os.environ.get(
        "GDRIVE_OAUTH_TOKEN_PATH", "/app/backend/.secrets/gdrive_oauth_token.json"
    )
    token_ok = Path(token_path).is_file() or bool(
        os.environ.get("GDRIVE_OAUTH_TOKEN_B64", "").strip()
    )

    # Diagnóstico completo
    import platform
    result = {
        "mongodump_ok": mongodump_ok,
        "mongodump_path": str(picked) if picked else shutil.which("mongodump"),
        "arch": platform.machine(),
        "platform": platform.platform(),
        "oauth_token_ok": token_ok,
        "oauth_token_from": "env-var" if os.environ.get("GDRIVE_OAUTH_TOKEN_B64") else token_path,
        "cache_dir": str(APP_CACHE_DIR),
        "secrets_dir": str(APP_SECRETS_DIR),
        "bundle_x86_64_exists": Path("/app/backend/bin/linux-x86_64/mongodump").is_file(),
        "bundle_aarch64_exists": Path("/app/backend/bin/linux-aarch64/mongodump").is_file(),
        "bundle_legacy_exists": Path("/app/backend/bin/mongodump").is_file(),
    }
    log.info("[backup-bootstrap] %s", result)
    return result
