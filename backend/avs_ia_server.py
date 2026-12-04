"""AVS IA — módulo aislado de SentinelX.

Servidor TCP asíncrono JT/T 808-2013 para cámaras cámara IA y
serie N9. NO toca nada del core de SentinelX; vive en su propia
collection Mongo (`telemetry` y `avs_ia_alertas`) y su propio router
FastAPI (`/api/avs-ia/*`).

Arquitectura:
  - `start_avs_ia_server(app, db)`: crea un asyncio.Server en 0.0.0.0:6015
    dentro del lifespan de FastAPI. Devuelve el objeto Server para parar
    en shutdown.
  - `active_connections: dict[str, asyncio.StreamWriter]`: writer vivo por
    terminal_id (12 dígitos BCD). Los endpoints REST escriben acá para
    enviar comandos server→terminal (ej. 0x9101 iniciar streaming).
  - router FastAPI con endpoints de monitoreo + control.

Env vars soportadas (opcionales):
  - AVS_IA_TCP_PORT       (default 6015)
  - AVS_IA_TCP_HOST       (default 0.0.0.0)
  - ZLM_INTERNAL_URL        (ZLMediaKit, ej. http://127.0.0.1:80)
  - ZLM_SECRET              (secret del ZLM)
  - ZLM_TCP_HOST            (host a dónde el terminal manda video)
  - ZLM_TCP_PORT            (default 1935 — RTMP de ZLM)
"""
from __future__ import annotations

import asyncio
import logging
import os
import struct
from datetime import datetime, timezone
from typing import Any, Dict, Optional

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel

from jt808 import (
    build_general_ack,
    build_register_ack,
    build_packet,
    parse_packet,
)

logger = logging.getLogger("sentinelx.avs_ia")
logger.setLevel(logging.INFO)

# ───────────────────────────────────────────────────────────────────────────
# Estado global del módulo. Scope: proceso. Intencionalmente in-memory
# (no comparte entre workers): si se escala a más de un worker, montar
# un sticky-session load balancer sobre el puerto TCP o mover a Redis.
# ───────────────────────────────────────────────────────────────────────────

# terminal_id (12 dígitos BCD en hex str) → StreamWriter
active_connections: Dict[str, asyncio.StreamWriter] = {}

# terminal_id → next server sequence number
_server_seq_by_terminal: Dict[str, int] = {}

# Objeto Server del asyncio para cerrar en shutdown
_tcp_server: Optional[asyncio.base_events.Server] = None


def _next_server_seq(terminal_id: str) -> int:
    n = _server_seq_by_terminal.get(terminal_id, 0)
    n = (n + 1) & 0xFFFF
    _server_seq_by_terminal[terminal_id] = n
    return n


# ═══════════════════════════════════════════════════════════════════════════
# TCP server
# ═══════════════════════════════════════════════════════════════════════════


async def _handle_frame(db, writer: asyncio.StreamWriter, frame: bytes) -> None:
    """Decodifica una trama completa (ya des-enmarcada entre 0x7e) y
    responde según `msg_id`. Persiste GPS en Mongo.
    """
    parsed = parse_packet(frame)
    if not parsed:
        logger.warning("Trama inválida (checksum o tamaño)")
        return

    msg_id = parsed["msg_id"]
    terminal_id = parsed["terminal_id"]
    term_bcd = parsed["terminal_bcd"]
    client_seq = parsed["seq_num"]

    # Registramos la conexión viva del terminal (primer frame o cualquiera)
    active_connections[terminal_id] = writer
    peer = writer.get_extra_info("peername")
    print(f"[avs-ia] ← terminal={terminal_id} msg_id=0x{msg_id:04X} seq={client_seq} from {peer}")

    server_seq = _next_server_seq(terminal_id)

    # ── Registro ────────────────────────────────────────────────────────
    if msg_id == 0x0100:
        resp = build_register_ack(term_bcd, server_seq, client_seq, auth_code="123456")
        writer.write(resp)
        await writer.drain()
        try:
            await db.avs_ia_terminals.update_one(
                {"terminal_id": terminal_id},
                {"$set": {
                    "terminal_id": terminal_id,
                    "last_register_at": datetime.now(timezone.utc),
                    "last_peer": f"{peer[0]}:{peer[1]}" if peer else None,
                }},
                upsert=True,
            )
        except Exception:
            logger.exception("Mongo upsert avs_ia_terminals falló")
        print(f"[avs-ia] → terminal={terminal_id} 0x8100 Registro OK (auth=123456)")
        return

    # ── Autenticación / Heartbeat / Reporte GPS → ACK general ───────────
    if msg_id in (0x0102, 0x0002, 0x0200):
        resp = build_general_ack(term_bcd, server_seq, client_seq, msg_id)
        writer.write(resp)
        await writer.drain()

        if msg_id == 0x0200 and "gps" in parsed:
            gps = parsed["gps"]
            doc = {
                "terminal_id": terminal_id,
                "lat": gps["lat"],
                "lon": gps["lon"],
                "speed_kmh": gps["speed_kmh"],
                "direction": gps["direction"],
                "alarm_flag": gps["alarm_flag"],
                "device_time": gps["timestamp"],
                "received_at": datetime.now(timezone.utc),
            }
            try:
                await db.telemetry.insert_one(doc)
            except Exception:
                logger.exception("Mongo insert telemetry falló")
            print(
                f"[avs-ia] 📍 terminal={terminal_id} "
                f"lat={gps['lat']:.6f} lon={gps['lon']:.6f} "
                f"v={gps['speed_kmh']:.1f} km/h alarm=0x{gps['alarm_flag']:08X}"
            )

            # ── Alerta IA / ADAS / DMS / FR ─────────────────────────────
            # Las cámaras reportan eventos de IA en additional_items
            # dentro del body de 0x0200 (bytes 28+). Para una primera
            # integración simplificamos: cualquier alarm_flag != 0
            # genera una entrada en `avs_ia_alertas` que el frontend
            # puede escuchar y escalar al Centro de Monitoreo.
            if gps["alarm_flag"] != 0:
                try:
                    await db.avs_ia_alertas.insert_one({
                        "terminal_id": terminal_id,
                        "alarm_flag": gps["alarm_flag"],
                        "lat": gps["lat"],
                        "lon": gps["lon"],
                        "speed_kmh": gps["speed_kmh"],
                        "device_time": gps["timestamp"],
                        "received_at": datetime.now(timezone.utc),
                        "estado": "activa",
                        "source": "jt808_0x0200",
                    })
                    print(f"[avs-ia] 🚨 alerta activa terminal={terminal_id} flag=0x{gps['alarm_flag']:08X}")
                except Exception:
                    logger.exception("Mongo insert avs_ia_alertas falló")
        return

    # ── Otros ids: por ahora ACK general para no colgar la sesión ───────
    resp = build_general_ack(term_bcd, server_seq, client_seq, msg_id)
    writer.write(resp)
    await writer.drain()
    logger.info(f"ACK genérico a msg_id desconocido 0x{msg_id:04X} de {terminal_id}")


async def _handle_client(db, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
    """Loop por conexión. Lee bytes, extrae frames entre 0x7e..0x7e y
    despacha a `_handle_frame`.
    """
    peer = writer.get_extra_info("peername")
    print(f"[avs-ia] ✓ conexión de {peer}")
    buf = bytearray()
    terminal_id_for_cleanup: Optional[str] = None
    try:
        while True:
            chunk = await reader.read(4096)
            if not chunk:
                break
            buf.extend(chunk)
            # Extraer frames completos 0x7e ... 0x7e
            while True:
                try:
                    start = buf.index(0x7e)
                except ValueError:
                    buf.clear()
                    break
                # Descartar basura antes del primer 0x7e
                if start > 0:
                    del buf[:start]
                if len(buf) < 2:
                    break
                try:
                    end = buf.index(0x7e, 1)
                except ValueError:
                    # frame aún incompleto
                    break
                frame = bytes(buf[1:end])
                del buf[: end + 1]
                if not frame:
                    continue
                try:
                    parsed = parse_packet(frame)
                    if parsed and terminal_id_for_cleanup is None:
                        terminal_id_for_cleanup = parsed["terminal_id"]
                    await _handle_frame(db, writer, frame)
                except Exception:
                    logger.exception("Error procesando frame")
    except (asyncio.IncompleteReadError, ConnectionResetError):
        pass
    except Exception:
        logger.exception(f"Error en conexión {peer}")
    finally:
        print(f"[avs-ia] ✗ desconexión {peer}")
        # Limpiar active_connections si el writer sigue siendo el nuestro
        if terminal_id_for_cleanup and active_connections.get(terminal_id_for_cleanup) is writer:
            active_connections.pop(terminal_id_for_cleanup, None)
        try:
            writer.close()
            await writer.wait_closed()
        except Exception:
            pass


async def start_avs_ia_server(app, db) -> None:
    """Lanza el asyncio.Server TCP en 0.0.0.0:AVS_IA_TCP_PORT.
    Idempotente: si ya está corriendo, no hace nada.
    """
    global _tcp_server
    if _tcp_server is not None:
        return
    host = os.environ.get("AVS_IA_TCP_HOST", "0.0.0.0")
    port = int(os.environ.get("AVS_IA_TCP_PORT", "6015"))

    async def _conn_cb(reader, writer):
        await _handle_client(db, reader, writer)

    try:
        _tcp_server = await asyncio.start_server(_conn_cb, host=host, port=port)
        # Guardamos en app.state para poder consultarlo y parar en shutdown.
        app.state.avs_ia_server = _tcp_server
        print(f"[avs-ia] 🚀 TCP JT808 escuchando en {host}:{port}")
    except OSError as e:
        logger.exception(f"[avs-ia] No se pudo abrir puerto {host}:{port}: {e}")
        _tcp_server = None


async def stop_avs_ia_server(app) -> None:
    """Cierra el TCP server en shutdown. Idempotente."""
    global _tcp_server
    srv = _tcp_server
    if srv is None:
        return
    try:
        srv.close()
        await srv.wait_closed()
        print("[avs-ia] TCP JT808 detenido")
    except Exception:
        logger.exception("[avs-ia] Error cerrando TCP server")
    finally:
        _tcp_server = None
        for tid, w in list(active_connections.items()):
            try:
                w.close()
            except Exception:
                pass
        active_connections.clear()


# ═══════════════════════════════════════════════════════════════════════════
# REST API — namespace propio /api/avs-ia/*
# ═══════════════════════════════════════════════════════════════════════════

avs_ia_router = APIRouter(prefix="/api/avs-ia", tags=["avs_ia"])


@avs_ia_router.get("/status")
async def avs_ia_status():
    """Estado del servidor TCP y conexiones vivas."""
    return {
        "tcp_server_up": _tcp_server is not None,
        "active_terminals": list(active_connections.keys()),
        "count": len(active_connections),
    }


@avs_ia_router.get("/terminals")
async def avs_ia_terminals(request: Request):
    """Lista de terminales registrados (histórico desde Mongo)."""
    db = request.app.state.db
    rows = [
        r async for r in db.avs_ia_terminals.find({}, {"_id": 0}).sort("last_register_at", -1)
    ]
    for r in rows:
        r["online"] = r.get("terminal_id") in active_connections
    return {"terminals": rows}


@avs_ia_router.get("/telemetry/{terminal_id}")
async def avs_ia_telemetry(terminal_id: str, request: Request, limit: int = 50):
    """Últimos N puntos de telemetría de un terminal."""
    db = request.app.state.db
    rows = [
        r async for r in db.telemetry.find({"terminal_id": terminal_id}, {"_id": 0})
        .sort("received_at", -1)
        .limit(min(max(limit, 1), 500))
    ]
    return {"terminal_id": terminal_id, "points": rows}


@avs_ia_router.get("/alerts")
async def avs_ia_alerts(request: Request, estado: Optional[str] = None, limit: int = 50):
    """Alertas de IA / ADAS / DMS / FR generadas por las cámaras."""
    db = request.app.state.db
    q: Dict[str, Any] = {}
    if estado:
        q["estado"] = estado
    rows = [
        r async for r in db.avs_ia_alertas.find(q, {"_id": 0})
        .sort("received_at", -1)
        .limit(min(max(limit, 1), 500))
    ]
    return {"alertas": rows}


@avs_ia_router.patch("/alerts/{alert_id}/cerrar")
async def avs_ia_close_alert(alert_id: str, request: Request):
    db = request.app.state.db
    r = await db.avs_ia_alertas.update_one(
        {"terminal_id": alert_id} if len(alert_id) == 12 else {"_id": alert_id},
        {"$set": {"estado": "cerrada", "cerrada_at": datetime.now(timezone.utc)}},
    )
    return {"ok": True, "matched": r.matched_count}


class StreamStartReq(BaseModel):
    terminal_id: str  # 12 dígitos hex-BCD
    channel: int = 1
    data_type: int = 0  # 0=A+V, 1=V, 2=A, 3=talkback, 4=listen, 5=broadcast, 6=pass-thru
    stream_type: int = 0  # 0=main, 1=sub
    server_ip: Optional[str] = None
    tcp_port: Optional[int] = None
    udp_port: int = 0


@avs_ia_router.post("/stream/start")
async def avs_ia_stream_start(req: StreamStartReq):
    """Envía 0x9101 (iniciar streaming real) a un terminal conectado.

    Pide que el terminal transmita RTP a ZLMediaKit. El host/puerto se
    toma del body o de ZLM_TCP_HOST / ZLM_TCP_PORT del entorno.
    """
    writer = active_connections.get(req.terminal_id)
    if not writer:
        raise HTTPException(status_code=404, detail="Terminal no conectado")

    # Resolver host y puerto RTP destino
    ip = req.server_ip or os.environ.get("ZLM_TCP_HOST")
    port = req.tcp_port or int(os.environ.get("ZLM_TCP_PORT", "1935"))
    if not ip:
        raise HTTPException(
            status_code=400,
            detail="server_ip (o ZLM_TCP_HOST env) requerido",
        )

    # Cuerpo 0x9101 (JT808-2013): STRING(1 + N) + 2(tcp) + 2(udp) + 1(ch) + 1(dataType) + 1(streamType)
    ip_bytes = ip.encode("ascii")
    if len(ip_bytes) > 255:
        raise HTTPException(status_code=400, detail="server_ip demasiado largo")
    body = (
        bytes([len(ip_bytes)])
        + ip_bytes
        + struct.pack(">HH", port, req.udp_port)
        + bytes([req.channel, req.data_type, req.stream_type])
    )

    # Reconstruir terminal_bcd del hex str
    try:
        term_bcd = bytes.fromhex(req.terminal_id)
    except ValueError:
        raise HTTPException(status_code=400, detail="terminal_id inválido")
    if len(term_bcd) != 6:
        raise HTTPException(status_code=400, detail="terminal_id debe ser 12 hex dígitos")

    server_seq = _next_server_seq(req.terminal_id)
    packet = build_packet(0x9101, term_bcd, server_seq, body)
    try:
        writer.write(packet)
        await writer.drain()
    except Exception:
        logger.exception("[avs-ia] Error enviando 0x9101")
        raise HTTPException(status_code=500, detail="Error enviando al terminal")

    return {
        "ok": True,
        "sent_to": req.terminal_id,
        "server_ip": ip,
        "tcp_port": port,
        "channel": req.channel,
        "seq": server_seq,
    }


# ═══════════════════════════════════════════════════════════════════════════
# Endpoint global de test de ZLM (FUERA del router avs_ia, en /api/)
# ═══════════════════════════════════════════════════════════════════════════

test_zlm_router = APIRouter(prefix="/api", tags=["avs-ia-infra"])


@test_zlm_router.get("/test-zlm")
async def test_zlm():
    """Pingea `{ZLM_INTERNAL_URL}/index/api/getServerConfig?secret={ZLM_SECRET}`
    para validar que ZLMediaKit responde desde la red interna.
    """
    import httpx

    zlm_url = os.environ.get("ZLM_INTERNAL_URL")
    zlm_secret = os.environ.get("ZLM_SECRET")
    if not zlm_url:
        raise HTTPException(status_code=400, detail="ZLM_INTERNAL_URL no configurado")
    if not zlm_secret:
        raise HTTPException(status_code=400, detail="ZLM_SECRET no configurado")

    # Iter 78 (follow-up) — Normalización defensiva. Si el operador guardó
    # el valor sin esquema (p. ej. "127.0.0.1:80", "zlm.mired.com") lo
    # anteponemos automáticamente. httpx exige http:// o https:// explícito.
    zlm_url = zlm_url.strip()
    if not (zlm_url.startswith("http://") or zlm_url.startswith("https://")):
        zlm_url = "http://" + zlm_url

    url = f"{zlm_url.rstrip('/')}/index/api/getServerConfig"
    try:
        async with httpx.AsyncClient(timeout=5.0) as c:
            r = await c.get(url, params={"secret": zlm_secret})
        return {
            "ok": r.status_code == 200,
            "status_code": r.status_code,
            "zlm_url": url,
            "body": r.json() if r.headers.get("content-type", "").startswith("application/json") else r.text[:500],
        }
    except httpx.RequestError as e:
        raise HTTPException(status_code=502, detail=f"ZLM unreachable: {e}")
