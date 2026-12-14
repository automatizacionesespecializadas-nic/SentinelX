import os, logging, threading, time, mimetypes, socket, subprocess, re
from pathlib import Path
import requests
from pyftpdlib.authorizers import DummyAuthorizer, AuthenticationFailed
from pyftpdlib.handlers import FTPHandler
from pyftpdlib.servers import FTPServer

logging.basicConfig(level=os.getenv("LOG_LEVEL","INFO"))
log=logging.getLogger("avs-ia-ftp")

class _RedactMalformedFTPLogin(logging.Filter):
    """Do not leak FTP password/path bytes embedded in malformed USER commands."""
    def filter(self, record):
        try:
            message = record.getMessage()
            if "USER " in message and "failed login" in message:
                record.msg = "FTP USER authentication failed (payload redacted)"
                record.args = ()
        except Exception:
            pass
        return True

logging.getLogger("pyftpdlib").addFilter(_RedactMalformedFTPLogin())
DATA=Path(os.getenv("FTP_ROOT","/data")).resolve()
DATA.mkdir(parents=True,exist_ok=True)
BACKEND=os.environ["BACKEND_URL"].rstrip("/")
TOKEN=os.environ["AVS_IA_INGEST_TOKEN"]
AUTH_URL=BACKEND+"/api/avs-ia/ftp-auth"
INGEST_URL=BACKEND+"/api/avs-ia/ftp-ingest"
PASV_HOST=os.environ.get("FTP_PASV_ADDRESS","")
PASV_PORT=int(os.getenv("FTP_PASV_EXTERNAL_PORT","30000"))
UPLOADS=set()
LOCK=threading.Lock()

def _normalize_streamax_ftp_username(username):
    """Return the tenant UUID prefix; Streamax AD Plus may append packed 0x9206 fields to USER."""
    raw = str(username or "").strip()
    # Some AD Plus firmware embeds NUL/control bytes in the USER field.
    # Remove only non-printable ASCII before looking for the tenant UUID.
    cleaned = "".join(ch for ch in raw if 32 <= ord(ch) <= 126)
    removed = len(raw) - len(cleaned)
    if removed:
        log.warning("Streamax FTP USER contained non-printable bytes; raw_chars=%s removed_control_bytes=%s", len(raw), removed)
    raw = cleaned
    # Some AD Plus firmware prepends packed bytes as well as appending
    # fields to USER. Accept only one canonical UUID anywhere in the field;
    # ambiguous or absent UUIDs remain rejected by the normal auth endpoint.
    canonical = list(re.finditer(
        r"([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})",
        raw,
        flags=re.DOTALL,
    ))
    # Streamax AD Plus limits USER to 32 bytes. The 0x9206 credentials
    # may arrive as compact UUID followed by a packed password-length byte
    # and password bytes; trust only an exact 32-hex prefix, never hex chars
    # harvested from the appended password.
    compact = [] if canonical else list(re.finditer(
        r"^([0-9a-fA-F]{32})(?=$|[^0-9a-fA-F])",
        raw,
        flags=re.DOTALL,
    ))
    matches = canonical or compact
    # Some firmware revisions replace one UUID separator with a non-ASCII
    # byte. If the USER field begins with the tenant UUID, recover the first
    # 32 hexadecimal characters while ignoring separators. The backend still
    # verifies the exact tenant account and password; ambiguous input fails closed.
    if not matches and re.match(r"^[0-9a-fA-F]{8}", raw):
        hex_prefix = "".join(ch for ch in raw if ch in "0123456789abcdefABCDEF")[:32]
        if len(hex_prefix) == 32:
            token = hex_prefix
            tenant_id = (
                token[0:8] + "-" + token[8:12] + "-" + token[12:16] + "-" +
                token[16:20] + "-" + token[20:32]
            )
            log.warning(
                "Streamax FTP USER recovered tenant UUID from separator-variant prefix; raw_user_chars=%s ascii_hyphens=%s hex_prefix_chars=%s",
                len(raw), raw.count("-"), len(hex_prefix),
            )
            return tenant_id
    if len(matches) != 1:
        log.warning(
            "Streamax FTP USER UUID not uniquely recognized; raw_user_chars=%s canonical_candidates=%s compact_candidates=%s ascii_hyphens=%s prefix_hex=%s",
            len(raw), len(canonical), len(compact), raw.count("-"),
            " ".join(f"{ord(ch):02x}" for ch in raw[:8]),
        )
        return raw

    match = matches[0]
    token = match.group(1)
    tenant_id = token if "-" in token else (
        token[0:8] + "-" + token[8:12] + "-" + token[12:16] + "-" +
        token[16:20] + "-" + token[20:32]
    )
    prefix = raw[:match.start()]
    suffix = raw[match.end():]
    if prefix or suffix:
        prefix_hex = " ".join(f"{ord(ch):02x}" for ch in prefix[:4])
        suffix_hex = " ".join(f"{ord(ch):02x}" for ch in suffix[:4])
        log.warning(
            "Streamax FTP USER reduced to unique tenant UUID; raw_user_chars=%s uuid_offset=%s prefix_chars=%s suffix_chars=%s prefix_hex=%s suffix_hex=%s",
            len(raw), match.start(), len(prefix), len(suffix), prefix_hex, suffix_hex,
        )
    return tenant_id

class TenantAuthorizer(DummyAuthorizer):
    def has_user(self, username): return bool(username)
    def validate_authentication(self, username, password, handler):
        normalized_username = _normalize_streamax_ftp_username(username)
        try:
            r=requests.post(
                AUTH_URL,
                json={"username":normalized_username,"password":password},
                headers={"X-AVS-IA-FTP-TOKEN":TOKEN},
                timeout=12,
            )
            if r.status_code != 200 or not r.json().get("ok"):
                log.warning(
                    "FTP auth rejected raw_user_chars=%s normalized=%s normalized_user=%s user_ascii=%s user_hex=%s pass_chars=%s status=%s",
                    len(str(username or "")), normalized_username != str(username or ""),
                    normalized_username, repr(str(username or "")[:80]),
                    bytes(str(username or ""), "utf-8", errors="replace").hex(),
                    len(str(password or "")), r.status_code,
                )
                raise AuthenticationFailed("Credenciales FTP inválidas")
            if normalized_username != str(username or ""):
                log.info("FTP Streamax tenant authentication accepted after USER normalization")
        except AuthenticationFailed: raise
        except Exception:
            log.exception("FTP auth backend unavailable")
            raise AuthenticationFailed("No fue posible validar credenciales")
    def get_home_dir(self, username): return str(DATA)
    def get_perms(self, username): return "elradfmwMT"
    def has_perm(self, username, perm, path=None): return perm in self.get_perms(username)
    def get_msg_login(self, username): return "SentinelX AVS-IA FTP listo"
    def get_msg_quit(self, username): return "Desconectado"
    def impersonate_user(self, username, password): pass
    def terminate_impersonation(self, username): pass

def ingest_file(local_path):
    p=Path(local_path)
    try:
        rel=p.resolve().relative_to(DATA).as_posix()
        parts=rel.split("/")
        # DVR stores the requested clip inside a folder named video_completo.
        # Normalize its generated filename to the canonical evidence filename.
        if len(parts)==8 and parts[2]=="AVS_IA" and parts[6]=="video_completo":
            canonical=DATA.joinpath(*parts[:6],"video_completo.mp4")
            canonical.parent.mkdir(parents=True,exist_ok=True)
            if p != canonical:
                if canonical.exists(): canonical.unlink()
                p.replace(canonical)
                p=canonical
            rel=p.relative_to(DATA).as_posix()
            parts=rel.split("/")
        if len(parts)!=7 or parts[2]!="AVS_IA":
            log.error("Ruta FTP no valida, archivo conservado: %s",rel); return
        tenant=parts[0]
        is_video = p.name.lower().startswith("video_")
        if is_video:
            # The DVR may upload AVI/WMV even though SentinelX stores a
            # canonical MP4 object. Never just rename a non-MP4 container.
            with p.open("rb") as probe:
                is_mp4 = p.suffix.lower() == ".mp4" and b"ftyp" in probe.read(64)
            if not is_mp4:
                normalized = p.with_name(p.name + ".transcoding.part")
                try:
                    subprocess.run(
                        ["ffmpeg", "-nostdin", "-y", "-i", str(p),
                         "-c:v", "libx264", "-preset", "veryfast", "-crf", "23",
                         "-c:a", "aac", "-movflags", "+faststart", "-f", "mp4",
                         str(normalized)],
                        check=True, stdout=subprocess.DEVNULL,
                        stderr=subprocess.PIPE, timeout=180,
                    )
                    if not normalized.exists() or normalized.stat().st_size <= 0:
                        raise RuntimeError("FFmpeg produced an empty MP4")
                    os.replace(normalized, p)
                    log.info("Video normalized to MP4: %s bytes=%s", p, p.stat().st_size)
                finally:
                    normalized.unlink(missing_ok=True)
        mime = "video/mp4" if is_video else (mimetypes.guess_type(p.name)[0] or "application/octet-stream")
        headers={"X-AVS-IA-FTP-TOKEN":TOKEN,"X-AVS-IA-FTP-USER":tenant}
        with p.open("rb") as f:
            r=requests.post(INGEST_URL,params={"remote_path":"/"+rel},files={"file":(p.name,f,mime)},headers=headers,timeout=(20,900))
        if r.ok:
            log.info("S3 ingest OK path=%s response=%s",rel,r.text[:500]); p.unlink(missing_ok=True)
        else: log.error("S3 ingest HTTP %s path=%s body=%s",r.status_code,rel,r.text[:1000])
    except Exception: log.exception("S3 ingest failed; file retained for retry: %s",p)

def retry_loop():
    while True:
        time.sleep(20)
        for p in DATA.rglob("*"):
            if p.is_file() and not p.name.endswith(".part"):
                key=str(p)
                with LOCK:
                    if key in UPLOADS: continue
                    UPLOADS.add(key)
                try: ingest_file(p)
                finally:
                    with LOCK: UPLOADS.discard(key)

class Handler(FTPHandler):
    authorizer=TenantAuthorizer()
    passive_ports=range(30000,30001)
    timeout=900
    banner="SentinelX AVS-IA evidence receiver"
    def _pasv_address(self):
        host=PASV_HOST or self.socket.getsockname()[0]
        try: return socket.gethostbyname(host)
        except Exception: return host
    def ftp_PASV(self, line):
        # PASV must create a passive listener; _make_eport is for active PORT.
        # Railway maps external PASV_PORT to the internal passive_ports listener.
        self._make_epasv(extmode=False)
        ip=self._pasv_address()
        nums=ip.split(".")
        if len(nums)!=4: return self.respond("522 Network protocol not supported")
        p=PASV_PORT
        self.respond("227 Entering Passive Mode (%s,%s,%s)" % (",".join(nums),p//256,p%256))
    def ftp_EPSV(self, line):
        self.respond("522 Use PASV; passive data endpoint is on a separate Railway TCP proxy")
    def on_file_received(self, file):
        log.info("FTP file received: %s",file)
        key=str(file)
        with LOCK: UPLOADS.add(key)
        def run():
            try: ingest_file(file)
            finally:
                with LOCK: UPLOADS.discard(key)
        threading.Thread(target=run,daemon=True).start()
    def on_incomplete_file_received(self,file): log.warning("Incomplete FTP transfer: %s",file)

server=FTPServer(("0.0.0.0",int(os.getenv("FTP_CONTROL_PORT","2121"))),Handler)
server.max_cons=100
server.max_cons_per_ip=10
threading.Thread(target=retry_loop,daemon=True).start()
log.info("FTP control listening on 0.0.0.0:%s; passive internal=30000 external=%s",os.getenv("FTP_CONTROL_PORT","2121"),PASV_PORT)
server.serve_forever()
