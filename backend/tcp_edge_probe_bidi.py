#!/usr/bin/env python3
"""Bidirectional TCP diagnostic probe for an isolated SentinelX Railway service.

Records client->server bytes and server->client bytes separately. By default it
sends no application payload. An optional EDGE_REPLY_HEX may be configured only
after a protocol-valid reply has been determined from a captured frame.
"""
import asyncio
import datetime
import os
import time

HOST = "0.0.0.0"
PORT = int(os.getenv("PORT", os.getenv("AVS_IA_TCP_PORT", "6015")))
MAX_HEX = 512
REPLY_HEX = os.getenv("EDGE_REPLY_HEX", "").strip()

def stamp():
    return datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="milliseconds")

async def handle(reader: asyncio.StreamReader, writer: asyncio.StreamWriter):
    peer = writer.get_extra_info("peername")
    rx_total = tx_total = rx_chunks = tx_chunks = 0
    started = time.monotonic()
    print(f"[EDGE-BIDI] {stamp()} CONNECT peer={peer}", flush=True)
    try:
        if REPLY_HEX:
            try:
                reply = bytes.fromhex(REPLY_HEX)
                writer.write(reply)
                await writer.drain()
                tx_total += len(reply)
                tx_chunks += 1
                print(f"[EDGE-BIDI] {stamp()} TX peer={peer} chunk=1 len={len(reply)} total={tx_total} hex={reply[:MAX_HEX].hex()} configured=true", flush=True)
            except ValueError as exc:
                print(f"[EDGE-BIDI] {stamp()} TX_CONFIG_ERROR error={exc}", flush=True)

        while True:
            data = await reader.read(4096)
            if not data:
                elapsed = round(time.monotonic() - started, 3)
                print(f"[EDGE-BIDI] {stamp()} CLIENT_EOF peer={peer} rx_bytes={rx_total} rx_chunks={rx_chunks} tx_bytes={tx_total} tx_chunks={tx_chunks} elapsed_s={elapsed}", flush=True)
                break
            rx_chunks += 1
            rx_total += len(data)
            print(f"[EDGE-BIDI] {stamp()} RX peer={peer} chunk={rx_chunks} len={len(data)} total={rx_total} hex={data[:MAX_HEX].hex()} truncated={len(data) > MAX_HEX}", flush=True)
    except Exception as exc:
        print(f"[EDGE-BIDI] {stamp()} ERROR peer={peer} rx_bytes={rx_total} tx_bytes={tx_total} type={type(exc).__name__} error={exc}", flush=True)
    finally:
        writer.close()
        try:
            await writer.wait_closed()
        except Exception:
            pass
        elapsed = round(time.monotonic() - started, 3)
        print(f"[EDGE-BIDI] {stamp()} CLOSED peer={peer} rx_bytes={rx_total} rx_chunks={rx_chunks} tx_bytes={tx_total} tx_chunks={tx_chunks} elapsed_s={elapsed}", flush=True)

async def main():
    server = await asyncio.start_server(handle, HOST, PORT, reuse_address=True)
    sockets = ", ".join(str(s.getsockname()) for s in (server.sockets or []))
    print(f"[EDGE-BIDI] LISTENING {sockets} reply_configured={bool(REPLY_HEX)}", flush=True)
    async with server:
        await server.serve_forever()

if __name__ == "__main__":
    asyncio.run(main())
