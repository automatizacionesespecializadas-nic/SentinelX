"""Iter 79 — AVS IA (JT/T 808-2013) module: multi-worker bind safety, REST
endpoints, full TCP JT808 flow (0x0100 → 0x8100, 0x0200 → 0x8001) with Mongo
persistence, plus core regression smoke (health / field-precheck / gps/active).

Uses ONLY the fake terminal id 999999999999 and cleans up by _id at the end.
"""
import os
import socket
import struct
import subprocess
import sys
import time
from datetime import datetime, timezone

import pytest
import requests
from dotenv import dotenv_values
from pymongo import MongoClient

sys.path.insert(0, "/app/backend")
from jt808 import build_packet, parse_packet  # noqa: E402

_fe = dotenv_values("/app/frontend/.env")
BASE_URL = (os.environ.get("EXPO_PUBLIC_BACKEND_URL") or _fe.get("EXPO_PUBLIC_BACKEND_URL")).rstrip("/")
from dotenv import load_dotenv  # noqa: E402
load_dotenv("/app/backend/.env")
from mongo_config import get_primary_mongo_url, get_db_name  # noqa: E402  (same resolution as server: MONGO_PUBLIC_URL → Railway)
MONGO_URL = get_primary_mongo_url()
DB_NAME = get_db_name()

TCP_HOST = "127.0.0.1"
TCP_PORT = 6015
TERM_ID = "999999999999"
TERM_BCD = bytes.fromhex(TERM_ID)
TEST_START = datetime.now(timezone.utc)


@pytest.fixture(scope="module")
def db():
    c = MongoClient(MONGO_URL)
    yield c[DB_NAME]
    # Cleanup: only docs for our fake terminal created after test start (by _id)
    d = c[DB_NAME]
    for coll in ("telemetry", "avs_ia_alertas"):
        ids = [x["_id"] for x in d[coll].find({"terminal_id": TERM_ID}, {"_id": 1})]  # fake terminal owned by test
        if ids:
            d[coll].delete_many({"_id": {"$in": ids}})
    ids = [x["_id"] for x in d.avs_ia_terminals.find({"terminal_id": TERM_ID}, {"_id": 1})]
    if ids:
        d.avs_ia_terminals.delete_many({"_id": {"$in": ids}})
    c.close()


def _frames(data: bytes):
    out, buf = [], bytearray(data)
    while True:
        try:
            s = buf.index(0x7E)
            e = buf.index(0x7E, s + 1)
        except ValueError:
            break
        fr = bytes(buf[s + 1:e])
        del buf[: e + 1]
        if fr:
            out.append(parse_packet(fr))
    return out


def _recv_frame(sock, timeout=5.0):
    sock.settimeout(timeout)
    data = b""
    end = time.time() + timeout
    while time.time() < end:
        chunk = sock.recv(4096)
        if not chunk:
            break
        data += chunk
        if data.count(b"\x7e") >= 2:
            break
    fr = _frames(data)
    return fr[0] if fr else None


def _bcd_time(dt):
    return bytes.fromhex(dt.strftime("%y%m%d%H%M%S"))


def _gps_body(lat, lon, speed_kmh=45.5, direction=90, alarm=0, south=True, west=True):
    status = (1 << 2 if south else 0) | (1 << 3 if west else 0)
    return struct.pack(
        ">IIIIHHH", alarm, status, int(abs(lat) * 1e6), int(abs(lon) * 1e6), 2240, int(speed_kmh * 10), direction
    ) + _bcd_time(datetime.now(timezone.utc))


# ── Multi-worker bind safety ───────────────────────────────────────────────
class TestMultiWorker:
    def test_primary_worker_owns_port(self):
        out = subprocess.run(["ss", "-ltnp"], capture_output=True, text=True).stdout
        lines = [l for l in out.splitlines() if f":{TCP_PORT} " in l]
        assert len(lines) == 1, lines
        assert "python" in lines[0]

    def test_secondary_worker_exits_clean(self):
        script = (
            "import asyncio,sys,logging;sys.path.insert(0,'/app/backend');"
            "logging.basicConfig(level=logging.DEBUG);"
            "import avs_ia_server as m\n"
            "class A: \n  class state: pass\n"
            "async def main():\n"
            "  r = await m.start_avs_ia_server(A(), None)\n"
            "  print('RET', r, 'SERVER', m._tcp_server)\n"
            "asyncio.run(main())\n"
        )
        p = subprocess.run([sys.executable, "-c", script], capture_output=True, text=True, timeout=30, cwd="/app/backend")
        combined = p.stdout + p.stderr
        print(combined)
        assert p.returncode == 0, combined
        assert "ℹ Puerto 6015 ya en uso por otro worker" in p.stdout
        assert "RET None SERVER None" in p.stdout
        low = combined.lower()
        assert "error while attempting to bind" not in low
        assert "address already in use" not in low
        assert "traceback" not in low

    def test_no_residual_listener_after_secondary(self):
        out = subprocess.run(["ss", "-ltnp"], capture_output=True, text=True).stdout
        lines = [l for l in out.splitlines() if f":{TCP_PORT} " in l]
        assert len(lines) == 1, lines
        r = requests.get(f"{BASE_URL}/api/avs-ia/status", timeout=15)
        assert r.json()["tcp_server_up"] is True


# ── REST endpoints ─────────────────────────────────────────────────────────
class TestRest:
    def test_status(self):
        r = requests.get(f"{BASE_URL}/api/avs-ia/status", timeout=15)
        assert r.status_code == 200
        d = r.json()
        assert d["tcp_server_up"] is True
        assert isinstance(d["active_terminals"], list)
        assert d["count"] == len(d["active_terminals"])

    def test_terminals(self):
        r = requests.get(f"{BASE_URL}/api/avs-ia/terminals", timeout=15)
        assert r.status_code == 200
        assert isinstance(r.json()["terminals"], list)

    def test_alerts_activa(self):
        r = requests.get(f"{BASE_URL}/api/avs-ia/alerts", params={"estado": "activa"}, timeout=15)
        assert r.status_code == 200
        d = r.json()
        assert isinstance(d["alertas"], list)
        assert all(a.get("estado") == "activa" for a in d["alertas"])

    def test_test_zlm_not_500(self):
        r = requests.get(f"{BASE_URL}/api/test-zlm", timeout=30)
        print(r.status_code, r.text[:300])
        assert r.status_code in (200, 400, 502), r.text
        # NOTE: ingress replaces upstream 502 body with an HTML page; JSON only when 200/400
        if r.status_code != 502:
            assert "detail" in r.json() or "ok" in r.json()

    def test_stream_start_unknown_terminal_404(self):
        r = requests.post(f"{BASE_URL}/api/avs-ia/stream/start", json={"terminal_id": "000000000001"}, timeout=15)
        assert r.status_code == 404


# ── Full JT808 TCP flow ────────────────────────────────────────────────────
class TestJT808Flow:
    def test_full_flow(self, db):
        s = socket.create_connection((TCP_HOST, TCP_PORT), timeout=5)
        try:
            # 0x0100 Registro (body minimal: province/city/maker/model/id/color/plate)
            reg_body = struct.pack(">HH", 11, 1) + b"MAKER" + b"MODEL".ljust(20, b"\x00") + b"TID0001" + b"\x01" + b"TEST_PLATE"
            s.sendall(build_packet(0x0100, TERM_BCD, 1, reg_body))
            ack = _recv_frame(s)
            assert ack is not None, "no 0x8100 response"
            assert ack["msg_id"] == 0x8100
            assert ack["terminal_id"] == TERM_ID
            cseq, result = struct.unpack(">HB", ack["body"][:3])
            assert cseq == 1 and result == 0
            assert ack["body"][3:].decode() == "123456"

            # 0x0102 Auth → 0x8001
            s.sendall(build_packet(0x0102, TERM_BCD, 2, b"123456"))
            a = _recv_frame(s)
            assert a["msg_id"] == 0x8001
            assert struct.unpack(">HHB", a["body"][:5]) == (2, 0x0102, 0)

            # 0x0200 GPS (no alarm) → 0x8001
            s.sendall(build_packet(0x0200, TERM_BCD, 3, _gps_body(-34.603722, -58.381592)))
            a = _recv_frame(s)
            assert a["msg_id"] == 0x8001
            assert struct.unpack(">HHB", a["body"][:5]) == (3, 0x0200, 0)

            # 0x0200 GPS with alarm + seq containing 0x7e (escape path) → 0x8001 + alerta
            s.sendall(build_packet(0x0200, TERM_BCD, 0x7E7D, _gps_body(-34.6, -58.38, alarm=0x00000001)))
            a = _recv_frame(s)
            assert a is not None and a["msg_id"] == 0x8001
            assert struct.unpack(">HHB", a["body"][:5]) == (0x7E7D, 0x0200, 0)

            # 0x0002 heartbeat → 0x8001
            s.sendall(build_packet(0x0002, TERM_BCD, 5, b""))
            a = _recv_frame(s)
            assert a["msg_id"] == 0x8001

            # Invalid checksum: server must ignore & keep connection open
            bad = bytearray(build_packet(0x0002, TERM_BCD, 6, b""))
            bad[-2] ^= 0xFF
            s.sendall(bytes(bad))
            s.sendall(build_packet(0x0002, TERM_BCD, 7, b""))
            a = _recv_frame(s)
            assert a is not None and struct.unpack(">HHB", a["body"][:5])[0] == 7

            # status shows terminal online while connected
            st = requests.get(f"{BASE_URL}/api/avs-ia/status", timeout=15).json()
            assert TERM_ID in st["active_terminals"]
            terms = requests.get(f"{BASE_URL}/api/avs-ia/terminals", timeout=15).json()["terminals"]
            mine = [t for t in terms if t["terminal_id"] == TERM_ID]
            assert mine and mine[0]["online"] is True
        finally:
            s.close()

        time.sleep(1.0)
        # Mongo persistence
        t = db.avs_ia_terminals.find_one({"terminal_id": TERM_ID})
        assert t is not None and t.get("last_register_at") is not None
        assert t.get("last_peer", "").startswith("127.0.0.1:")
        tel = list(db.telemetry.find({"terminal_id": TERM_ID}).sort("received_at", 1))
        assert len(tel) >= 2
        assert abs(tel[-2]["lat"] - (-34.603722)) < 1e-5
        assert abs(tel[-2]["lon"] - (-58.381592)) < 1e-5
        assert abs(tel[-2]["speed_kmh"] - 45.5) < 0.01
        al = list(db.avs_ia_alertas.find({"terminal_id": TERM_ID, "estado": "activa"}))
        assert len(al) >= 1 and al[0]["alarm_flag"] == 1

        # telemetry endpoint
        r = requests.get(f"{BASE_URL}/api/avs-ia/telemetry/{TERM_ID}", timeout=15)
        assert r.status_code == 200 and len(r.json()["points"]) >= 2
        # alerts endpoint contains ours
        r = requests.get(f"{BASE_URL}/api/avs-ia/alerts", params={"estado": "activa"}, timeout=15)
        assert any(x["terminal_id"] == TERM_ID for x in r.json()["alertas"])
        # close alert
        r = requests.patch(f"{BASE_URL}/api/avs-ia/alerts/{TERM_ID}/cerrar", timeout=15)
        assert r.status_code == 200 and r.json()["matched"] == 1
        assert db.avs_ia_alertas.find_one({"terminal_id": TERM_ID, "estado": "cerrada"}) is not None

        # disconnect cleaned active_connections
        st = requests.get(f"{BASE_URL}/api/avs-ia/status", timeout=15).json()
        assert TERM_ID not in st["active_terminals"]


# ── Core regression ────────────────────────────────────────────────────────
class TestCoreRegression:
    def test_health(self):
        r = requests.get(f"{BASE_URL}/api/v1/health", timeout=15)
        assert r.status_code == 200, r.text

    def test_field_precheck_no_body_422(self):
        r = requests.post(f"{BASE_URL}/api/v1/auth/field-precheck", json={}, timeout=15)
        assert r.status_code in (400, 422), r.text

    def test_gps_active_requires_auth(self):
        r = requests.get(f"{BASE_URL}/api/v1/gps/active", timeout=15)
        assert r.status_code in (401, 403), r.text

    def test_gps_active_with_admin(self):
        lr = requests.post(f"{BASE_URL}/api/v1/auth/admin-login", json={"tenant_code": "ultraseguridad", "email": "admin@ultraseguridad.com", "password": "Admin123"}, timeout=20)
        if lr.status_code != 200:
            pytest.skip(f"login failed {lr.status_code} {lr.text[:200]}")
        tok = lr.json().get("access_token") or lr.json().get("token")
        r = requests.get(f"{BASE_URL}/api/v1/gps/active", headers={"Authorization": f"Bearer {tok}"}, timeout=20)
        assert r.status_code == 200, r.text
