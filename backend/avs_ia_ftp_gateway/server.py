import os, logging, threading, time, mimetypes
from pathlib import Path
import requests
from pyftpdlib.authorizers import DummyAuthorizer, AuthenticationFailed
from pyftpdlib.handlers import FTPHandler
from pyftpdlib.servers import FTPServer

logging.basicConfig(level=os.getenv("LOG_LEVEL","INFO"))
log=logging.getLogger("avs-ia-ftp")
DATA=Path(os.getenv("FTP_ROOT","/data")).resolve()
DATA.mkdir(parents=True,exist_ok=True)
BACKEND=os.environ["BACKEND_URL"].rstrip("/")
TOKEN=os.environ["AVS_IA_INGEST_TOKEN"]
AUTH_URL=BACKEND+"/api/avs-ia/ftp-auth"
INGEST_URL=BACKEND+"/api/avs-ia/ftp-ingest"
UPLOADS={}
LOCK=threading.Lock()

class TenantAuthorizer(DummyAuthorizer):
    def validate_authentication(self, username, password, handler):
        try:
            r=requests.post(AUTH_URL,json={"username":username,"password":password},timeout=12)
            if r.status_code != 200 or not r.json().get("ok"):
                raise AuthenticationFailed("Credenciales FTP inválidas")
        except AuthenticationFailed:
            raise
        except Exception as e:
            log.exception("FTP auth backend unavailable")
            raise AuthenticationFailed("No fue posible validar credenciales")
    def get_home_dir(self, username):
        return str(DATA)
    def has_perm(self, username, perm, path=None):
        return perm in "elradfmwMT" and (perm not in "w" or path is not None)
    def get_perms(self, username):
        return "elradfmwMT"
    def get_msg_login(self, username): return "SentinelX AVS-IA FTP listo"
    def get_msg_quit(self, username): return "Desconectado"

def ingest_file(local_path):
    p=Path(local_path)
    try:
        rel=p.relative_to(DATA).as_posix()
        # expected: tenant/company/AVS_IA/terminal/date/alert/file
        parts=rel.split("/")
        if len(parts)!=7 or parts[2]!="AVS_IA":
            log.error("Ruta FTP no valida, se conserva para revision: %s",rel); return
        tenant=parts[0]
        mime=mimetypes.guess_type(p.name)[0] or "application/octet-stream"
        headers={"X-AVS-IA-FTP-TOKEN":TOKEN,"X-AVS-IA-FTP-USER":tenant}
        with p.open("rb") as f:
            r=requests.post(INGEST_URL,params={"remote_path":"/"+rel},files={"file":(p.name,f,mime)},headers=headers,timeout=(20,900))
        if r.ok:
            log.info("S3 ingest OK path=%s response=%s",rel,r.text[:500])
            p.unlink(missing_ok=True)
        else:
            log.error("S3 ingest HTTP %s path=%s body=%s",r.status_code,rel,r.text[:1000])
    except Exception:
        log.exception("S3 ingest failed; file retained for retry: %s",p)

def retry_loop():
    while True:
        time.sleep(15)
        for p in DATA.rglob("*"):
            if p.is_file() and not p.name.endswith(".part"):
                with LOCK:
                    if str(p) in UPLOADS: continue
                    UPLOADS[str(p)]=time.time()
                try: ingest_file(p)
                finally:
                    with LOCK: UPLOADS.pop(str(p),None)

class Handler(FTPHandler):
    authorizer=TenantAuthorizer()
    passive_ports=range(30000,30001)
    def on_file_received(self, file):
        log.info("FTP file received: %s",file)
        threading.Thread(target=ingest_file,args=(file,),daemon=True).start()
    def on_incomplete_file_received(self,file):
        log.warning("Incomplete FTP transfer: %s",file)

Handler.authorizer=TenantAuthorizer()
Handler.passive_ports=range(30000,30001)
if os.getenv("FTP_PASV_ADDRESS"): Handler.masquerade_address=os.environ["FTP_PASV_ADDRESS"]
Handler.banner="SentinelX AVS-IA evidence receiver"
Handler.timeout=900
server=FTPServer(("0.0.0.0",int(os.getenv("FTP_CONTROL_PORT","2121"))),Handler)
server.max_cons=100
server.max_cons_per_ip=10
threading.Thread(target=retry_loop,daemon=True).start()
log.info("FTP control listening on 0.0.0.0:%s; passive port 30000",os.getenv("FTP_CONTROL_PORT","2121"))
server.serve_forever()
