import os,socket,threading,logging
logging.basicConfig(level=logging.INFO)
log=logging.getLogger("ftp-passive-relay")
LISTEN=int(os.getenv("LISTEN_PORT","30001"))
TARGET=os.environ["FTP_TARGET_HOST"]
TARGET_PORT=int(os.getenv("FTP_TARGET_PORT","30000"))
def pipe(a,b):
    try:
        while True:
            data=a.recv(65536)
            if not data: break
            b.sendall(data)
    except Exception: pass
    finally:
        for s in (a,b):
            try:s.shutdown(socket.SHUT_RDWR)
            except Exception:pass
            try:s.close()
            except Exception:pass
def handle(client):
    try:
        upstream=socket.create_connection((TARGET,TARGET_PORT),timeout=15)
        threading.Thread(target=pipe,args=(client,upstream),daemon=True).start()
        pipe(upstream,client)
    except Exception:
        log.exception("passive data relay failed")
        client.close()
s=socket.socket()
s.setsockopt(socket.SOL_SOCKET,socket.SO_REUSEADDR,1)
s.bind(("0.0.0.0",LISTEN));s.listen(256)
log.info("passive relay listening %s -> %s:%s",LISTEN,TARGET,TARGET_PORT)
while True:
    c,_=s.accept();threading.Thread(target=handle,args=(c,),daemon=True).start()
