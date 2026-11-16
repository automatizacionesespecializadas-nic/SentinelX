"""Manual helper (iteration 34): poll latest restore-preview and run a SAFE no-op apply (nonexistent doc id)."""
import os
import sys
import time

import requests

BASE = os.environ["EXPO_PUBLIC_BACKEND_URL"].rstrip("/") + "/api/v1"
pid = sys.argv[1]
max_wait = int(sys.argv[2]) if len(sys.argv) > 2 else 900
tok = requests.post(f"{BASE}/auth/admin-login", json={"tenant_code": "sentinelx-app", "email": "admin@sentinelx-app.com", "password": "Admin123"}).json()["access_token"]
H = {"Authorization": f"Bearer {tok}"}
t0 = time.time()
p = {}
while time.time() - t0 < max_wait:
    p = requests.get(f"{BASE}/db-admin/backups/restore-preview/{pid}", headers=H, timeout=30).json()
    if p.get("status") in ("ready", "failed"):
        break
    time.sleep(15)
print("PREVIEW status:", p.get("status"), "error:", (p.get("error") or "")[:300], "totals:", p.get("totals"), "ncols:", len(p.get("collections") or []), f"waited={time.time()-t0:.0f}s")
if p.get("status") != "ready":
    sys.exit(0)
coll = p["collections"][0]["name"]
body = {"mode": "recover_deleted", "confirm": "APLICAR", "collections": [coll], "document_ids": {coll: ["TEST_nonexistent_doc_id_000"]}}
t1 = time.time()
r = requests.post(f"{BASE}/db-admin/backups/restore-preview/{p['id']}/apply", headers=H, json=body, timeout=30)
print("APPLY POST:", r.status_code, r.text[:300], f"{time.time()-t1:.2f}s")
t2 = time.time()
while time.time() - t2 < 600:
    q = requests.get(f"{BASE}/db-admin/backups/restore-preview/{p['id']}", headers=H, timeout=30).json()
    if q.get("apply_status") in ("completed", "failed"):
        break
    time.sleep(10)
print("APPLY final:", q.get("apply_status"), (q.get("apply_error") or "")[:400], str(q.get("apply_result"))[:300], f"{time.time()-t2:.0f}s")
