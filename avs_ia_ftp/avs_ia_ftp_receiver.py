#!/usr/bin/env python3
"""AVS-IA FTP gateway.

The camera uploads to this public FTP service. The gateway authenticates each
terminal against SentinelX and forwards completed files over HTTPS. It never
receives MongoDB or S3 credentials.
"""
from __future__ import annotations

import logging
import mimetypes
import os
import pathlib
import subprocess
import time

import httpx
from pyftpdlib.authorizers import AuthenticationFailed
from pyftpdlib.handlers import FTPHandler
from pyftpdlib.servers import FTPServer

LOG = logging.getLogger("avs_ia_ftp")
logging.basicConfig(
    level=os.environ.get("LOG_LEVEL", "INFO"),
    format="%(asctime)s %(levelname)s %(name)s %(message)s",
)

FTP_ROOT = pathlib.Path(os.environ.get("FTP_ROOT", "/data/ftp")).resolve()
INGEST_URL = os.environ.get("AVS_IA_INGEST_URL", "").strip()
AUTH_URL = os.environ.get("AVS_IA_INGEST_AUTH_URL", "").strip()
INGEST_TOKEN = os.environ.get("AVS_IA_INGEST_TOKEN", "")
FTP_HOST = os.environ.get("FTP_HOST", "0.0.0.0")
FTP_PORT = int(os.environ.get("FTP_PORT", "21"))
PASSIVE_MIN = int(os.environ.get("FTP_PASSIVE_PORT_MIN", "30000"))
PASSIVE_MAX = int(os.environ.get("FTP_PASSIVE_PORT_MAX", "30020"))
PASSIVE_ADDRESS = os.environ.get("FTP_PASSIVE_ADDRESS", "").strip()
MAX_UPLOAD_BYTES = int(os.environ.get("FTP_MAX_UPLOAD_BYTES", str(260 * 1024 * 1024)))

if not INGEST_URL or not AUTH_URL or not INGEST_TOKEN:
    raise RuntimeError("Configure AVS_IA_INGEST_URL, AVS_IA_INGEST_AUTH_URL y AVS_IA_INGEST_TOKEN")

FTP_ROOT.mkdir(parents=True, exist_ok=True)
HEADERS = {"X-AVS-IA-FTP-TOKEN": INGEST_TOKEN}


class SentinelXAuthorizer:
    """Delegates per-terminal credential validation to SentinelX Backend."""

    def has_user(self, username: str) -> bool:
        return bool(username and username.strip())

    def validate_authentication(self, username: str, password: str, handler) -> None:
        try:
            response = httpx.post(
                AUTH_URL,
                headers=HEADERS,
                json={"username": username, "password": password},
                timeout=12.0,
            )
            if response.status_code != 200 or not response.json().get("ok"):
                raise AuthenticationFailed("Credenciales FTP inválidas")
        except AuthenticationFailed:
            raise
        except Exception as exc:
            LOG.exception("No se pudo validar el terminal %s contra SentinelX", username)
            raise AuthenticationFailed("Servicio de autenticación no disponible") from exc

    def get_home_dir(self, username: str) -> str:
        # Each tenant is jailed to its own directory; all its cameras share
        # this one FTP login but upload into distinct terminal_id subfolders.
        tenant_root = (FTP_ROOT / username).resolve()
        if FTP_ROOT not in tenant_root.parents:
            raise AuthenticationFailed("Tenant FTP root inválido")
        tenant_root.mkdir(parents=True, exist_ok=True)
        return str(tenant_root)

    def get_perms(self, username: str) -> str:
        return "ewm"

    def has_perm(self, username: str, perm: str, path=None) -> bool:
        # Upload and create directories only. No download, rename, delete or listing.
        return perm in ("e", "w", "m")

    def get_msg(self, username: str, msg: str) -> str:
        return "SentinelX AVS-IA secure evidence gateway"


def forward_to_sentinelx(local_path: str, ftp_username: str) -> None:
    file_path = pathlib.Path(local_path).resolve()
    try:
        relative = file_path.relative_to(FTP_ROOT).as_posix()
    except ValueError:
        raise ValueError("FTP upload path escaped FTP_ROOT")

    parts = relative.split("/")
    if parts[0] != ftp_username or parts[2:3] != ["AVS_IA"] or len(parts) not in (7, 8):
        raise ValueError("FTP user does not match the tenant ID in the upload path")
    if len(parts) == 8:
        slot_dir = parts[6].strip().lower()
        slot_names = {
            "foto": "foto.jpg",
            "video_antes": "video_antes.mp4",
            "video_despues": "video_despues.mp4",
            "video_completo": "video_completo.mp4",
        }
        canonical_name = slot_names.get(slot_dir)
        if not canonical_name:
            raise ValueError("Unknown evidence folder in FTP upload path")
        relative = "/".join(parts[:6] + [canonical_name])
    else:
        canonical_name = parts[6]
        if canonical_name not in ("foto.jpg", "foto.tif", "video_antes.mp4", "video_despues.mp4", "video_completo.mp4"):
            raise ValueError("Unsupported evidence filename in FTP upload path")

    size = file_path.stat().st_size
    if size <= 0 or size > MAX_UPLOAD_BYTES:
        raise ValueError(f"Upload size rejected: {size} bytes")

    is_video = canonical_name.startswith("video_")
    upload_path = file_path
    normalized_path = None
    if is_video:
        with file_path.open("rb") as probe:
            is_mp4 = file_path.suffix.lower() == ".mp4" and b"ftyp" in probe.read(64)
        if not is_mp4:
            normalized_path = file_path.with_name(file_path.name + ".normalized.mp4")
            subprocess.run(
                ["ffmpeg", "-nostdin", "-y", "-i", str(file_path),
                 "-c:v", "libx264", "-preset", "veryfast", "-crf", "23",
                 "-c:a", "aac", "-movflags", "+faststart", str(normalized_path)],
                check=True, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, timeout=180,
            )
            upload_path = normalized_path

    mime = "video/mp4" if is_video else (mimetypes.guess_type(file_path.name)[0] or "application/octet-stream")
    last_error = None
    for attempt in range(1, 4):
        try:
            with upload_path.open("rb") as stream:
                response = httpx.post(
                    INGEST_URL,
                    params={"remote_path": relative},
                    headers={**HEADERS, "X-AVS-IA-FTP-USER": ftp_username},
                    files={"file": (canonical_name, stream, mime)},
                    timeout=httpx.Timeout(connect=15.0, read=600.0, write=600.0, pool=15.0),
                )
            if response.status_code == 200 and response.json().get("ok"):
                LOG.info("Evidence accepted by SentinelX path=%s bytes=%s", relative, size)
                file_path.unlink(missing_ok=True)
                if normalized_path:
                    normalized_path.unlink(missing_ok=True)
                return
            last_error = f"HTTP {response.status_code}: {response.text[:300]}"
        except Exception as exc:
            last_error = f"{type(exc).__name__}: {exc}"
        LOG.warning("Forward attempt %s/3 failed path=%s: %s", attempt, relative, last_error)
        if attempt < 3:
            time.sleep(attempt * 2)

    if normalized_path:
        normalized_path.unlink(missing_ok=True)
    # Keep the original camera file on the mounted volume for retry/inspection.
    LOG.error("Evidence remains staged locally path=%s error=%s", relative, last_error)


class SentinelXFTPHandler(FTPHandler):
    authorizer = SentinelXAuthorizer()
    banner = "SentinelX AVS-IA FTP gateway"
    timeout = 300
    max_login_attempts = 3
    permit_foreign_addresses = False
    permit_privileged_ports = False
    use_gmt_times = True
    passive_ports = range(PASSIVE_MIN, PASSIVE_MAX + 1)

    def on_file_received(self, file):
        try:
            forward_to_sentinelx(file, self.username)
        except Exception:
            LOG.exception("FTP upload rejected or could not be forwarded: %s", file)

    def on_incomplete_file_received(self, file):
        LOG.warning("Incomplete FTP upload removed: %s", file)
        try:
            pathlib.Path(file).unlink(missing_ok=True)
        except Exception:
            LOG.exception("Could not remove incomplete upload: %s", file)


if PASSIVE_ADDRESS:
    SentinelXFTPHandler.masquerade_address = PASSIVE_ADDRESS

# Retry files left on the persistent volume after a temporary backend outage.
for staged_file in FTP_ROOT.rglob("*"):
    if not staged_file.is_file():
        continue
    try:
        staged_parts = staged_file.relative_to(FTP_ROOT).parts
        staged_user = staged_parts[0] if len(staged_parts) >= 7 else ""
        if staged_user:
            forward_to_sentinelx(str(staged_file), staged_user)
    except Exception:
        LOG.exception("Could not retry staged FTP evidence: %s", staged_file)

server = FTPServer((FTP_HOST, FTP_PORT), SentinelXFTPHandler)
server.max_cons = int(os.environ.get("FTP_MAX_CONNECTIONS", "50"))
server.max_cons_per_ip = int(os.environ.get("FTP_MAX_CONNECTIONS_PER_IP", "5"))
LOG.info(
    "AVS-IA FTP listening on %s:%s passive_ports=%s-%s passive_address=%s",
    FTP_HOST, FTP_PORT, PASSIVE_MIN, PASSIVE_MAX, PASSIVE_ADDRESS or "(server address)",
)
server.serve_forever()
