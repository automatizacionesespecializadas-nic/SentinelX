#!/usr/bin/env python3
"""Temporary raw TCP edge probe for SentinelX DVR ingress diagnostics.

Listens on PORT (default 6015), records every received chunk before protocol
parsing, and never sends protocol replies. Intended for an isolated diagnostic
Railway service only.
"""
import asyncio
import datetime
import os
import signal

HOST = "0.0.0.0"
PORT = int(os.getenv("PORT", os.getenv("AVS_IA_TCP_PORT", "6015")))
MAX_HEX = 512

def stamp():
    return datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="milliseconds")

async def handle(reader: asyncio.StreamReader, writer: asyncio.StreamWriter):
    peer = writer.get_extra_info("peername")
    total = 0
    chunks = 0
    print(f"[EDGE-PROBE] {stamp()} CONNECT peer={peer}", flush=True)
    try:
        while True:
            data = await reader.read(4096)
            if not data:
                print(f"[EDGE-PROBE] {stamp()} EOF peer={peer} bytes={total} chunks={chunks}", flush=True)
                break
            chunks += 1
            total += len(data)
            print(
                f"[EDGE-PROBE] {stamp()} DATA peer={peer} chunk={chunks} "
                f"len={len(data)} total={total} hex={data[:MAX_HEX].hex()} "
                f"truncated={len(data) > MAX_HEX}",
                flush=True,
            )
    except Exception as exc:
        print(f"[EDGE-PROBE] {stamp()} ERROR peer={peer} bytes={total} type={type(exc).__name__} error={exc}", flush=True)
    finally:
        writer.close()
        try:
            await writer.wait_closed()
        except Exception:
            pass
        print(f"[EDGE-PROBE] {stamp()} CLOSED peer={peer} bytes={total} chunks={chunks}", flush=True)

async def main():
    server = await asyncio.start_server(handle, HOST, PORT, reuse_address=True)
    sockets = ", ".join(str(s.getsockname()) for s in (server.sockets or []))
    print(f"[EDGE-PROBE] LISTENING {sockets}", flush=True)
    async with server:
        await server.serve_forever()

if __name__ == "__main__":
    asyncio.run(main())
