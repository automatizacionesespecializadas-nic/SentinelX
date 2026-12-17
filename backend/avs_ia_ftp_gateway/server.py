import os, logging, threading, time, mimetypes, socket
from pathlib import Path
from concurrent.futures import ThreadPoolExecutor
import requests
from pyftpdlib.authorizers import DummyAuthorizer, AuthenticationFailed
from pyftpdlib.handlers import FTPHandler, DTPHandler
from pyftpdlib.servers import FTPServer

logging.basicConfig(level=os.getenv("LOG_LEVEL","INFO"))
log=logging.getLogger("avs-ia-ftp")

class _RedactMalformedFTPLogin(logging.Filter):
    """Prevent pyftpdlib from logging credentials embedded in malformed USER lines."""
    def filter(self, record):
        try:
            message = record.getMessage()
            if "USER " in message and "failed login" in message:
                record.msg = "FTP USER authentication failed (username payload redacted)"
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
PROGRESS_URL=BACKEND+"/api/avs-ia/ftp-progress"
PASV_HOST=os.environ.get("FTP_PASV_ADDRESS","")
PASV_PORT=int(os.getenv("FTP_PASV_EXTERNAL_PORT","30000"))
UPLOADS=set()
LOCK=threading.Lock()
PROGRESS_EXECUTOR=ThreadPoolExecutor(max_workers=2)

def _post_ftp_progress(remote_path, received, total=0):
    try:
        response=requests.post(
            PROGRESS_URL,
            json={"remote_path":"/"+str(remote_path).lstrip("/"),
                  "bytes_received":int(received),"total_bytes":int(total or 0)},
            headers={"X-AVS-IA-FTP-TOKEN":TOKEN},
            timeout=4,
        )
        if not response.ok:
            log.warning("FTP progress rejected status=%s path=%s",response.status_code,remote_path)
    except Exception:
        log.debug("FTP progress update unavailable path=%s",remote_path,exc_info=True)

class ProgressDTPHandler(DTPHandler):
    """Report real bytes received by the FTP data socket without blocking it."""
    def handle_read(self):
        before=getattr(self,"tot_bytes_received",0)
        super().handle_read()
        after=getattr(self,"tot_bytes_received",before)
        channel=getattr(self,"cmd_channel",None)
        rel=getattr(channel,"_avs_upload_rel_path",None) if channel else None
        if not rel or after<=before:
            return
        now=time.monotonic()
        last_bytes=getattr(channel,"_avs_last_progress_bytes",0)
        last_at=getattr(channel,"_avs_last_progress_at",0.0)
        if after-last_bytes>=262144 or now-last_at>=1.0:
            channel._avs_last_progress_bytes=after
            channel._avs_last_progress_at=now
            total=getattr(channel,"_avs_expected_size",0)
            PROGRESS_EXECUTOR.submit(_post_ftp_progress,rel,after,total)

class TenantAuthorizer(DummyAuthorizer):
    def has_user(self, username): return bool(username)
    def validate_authentication(self, username, password, handler):
        try:
            r=requests.post(AUTH_URL,json={"username":username,"password":password},headers={"X-AVS-IA-FTP-TOKEN":TOKEN},timeout=12)
            if r.status_code != 200 or not r.json().get("ok"):
                raise AuthenticationFailed("Credenciales FTP inválidas")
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
        # Streamax sends generated MP4 filenames inside the compact /v/ folder.
        # The Backend accepts the canonical slot filename video_completo.mp4;
        # normalize only after STOR has completed, before calling /ftp-ingest.
        compact = len(parts)==7 and parts[1]=="A" and parts[5]=="v"
        if compact and parts[6].lower().endswith(".mp4") and parts[6].lower() != "video_completo.mp4":
            canonical_file=DATA.joinpath(*parts[:6],"video_completo.mp4")
            canonical_file.parent.mkdir(parents=True,exist_ok=True)
            if p != canonical_file:
                p.replace(canonical_file)
                p=canonical_file
            rel=p.relative_to(DATA).as_posix()
            parts=rel.split("/")
            log.info("FTP compact MP4 normalized to video_completo.mp4 path=%s",rel)
        # Canonical uploads from other clients remain tenant/company/AVS_IA/terminal/date/event/filename.
        canonical = len(parts)==7 and parts[2]=="AVS_IA"
        if not (canonical or compact) or any(x in ("", ".", "..") for x in parts):
            log.error("Ruta FTP no valida, archivo conservado: %s",rel); return
        tenant=parts[0]
        mime=mimetypes.guess_type(p.name)[0] or "application/octet-stream"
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
    dtp_handler=ProgressDTPHandler
    def ftp_MKD(self, path):
        # The private preflight may already have created this directory.
        # Streamax firmware treats FTP 550 on an existing directory as a
        # failed upload, so make MKD idempotent and return the success code.
        try:
            # pyftpdlib already converts the FTP argument to an absolute
            # filesystem path before dispatching ftp_MKD. Calling ftp2fs()
            # again prepends the FTP root a second time, so existing
            # directories are never detected and Streamax receives 550.
            existing = Path(path)
            if existing.is_dir():
                safe_path = str(path).replace('"', '""')
                log.info("FTP MKD idempotent: directory already exists path=%s", path)
                return self.respond('257 "%s" directory already exists' % safe_path)
        except Exception:
            log.debug("Could not check existing FTP directory %s", path, exc_info=True)
        return super().ftp_MKD(path)
    passive_ports=range(30000,30001)
    def ftp_STOR(self, file, mode="w"):
        try:
            local_path=Path(self.fs.ftp2fs(file)).resolve()
            self._avs_upload_rel_path=local_path.relative_to(DATA).as_posix()
            self._avs_last_progress_bytes=0
            self._avs_last_progress_at=0.0
            self._avs_expected_size=0
        except Exception:
            self._avs_upload_rel_path=None
            log.debug("Could not resolve FTP STOR path for progress",exc_info=True)
        return super().ftp_STOR(file,mode)
    timeout=900
    banner="SentinelX AVS-IA evidence receiver"
    def _pasv_address(self):
        host=PASV_HOST or self.socket.getsockname()[0]
        try: return socket.gethostbyname(host)
        except Exception: return host
    def ftp_PASV(self, line):
        resp=self._make_eport()
        ip=self._pasv_address()
        nums=ip.split(".")
        if len(nums)!=4: return self.respond("522 Network protocol not supported")
        p=PASV_PORT
        log.info("FTP PASV advertised endpoint=%s:%s internal_listener=30000",ip,p)
        self.respond("227 Entering Passive Mode (%s,%s,%s)" % (",".join(nums),p//256,p%256))
    def ftp_EPSV(self, line):
        self.respond("522 Use PASV; passive data endpoint is on a separate Railway TCP proxy")
    def on_file_received(self, file):
        log.info("FTP file received: %s",file)
        try:
            local_path=Path(file).resolve()
            rel=local_path.relative_to(DATA).as_posix()
            size=local_path.stat().st_size
            if rel.lower().endswith(".mp4"):
                PROGRESS_EXECUTOR.submit(_post_ftp_progress,rel,size,size)
        except Exception:
            log.debug("Could not finalize FTP transfer progress",exc_info=True)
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
