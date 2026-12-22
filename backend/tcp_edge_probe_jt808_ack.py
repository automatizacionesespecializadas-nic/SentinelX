#!/usr/bin/env python3
"""JT808 diagnostic receiver with protocol-aware generic ACKs.
Isolated from AVS-IA production parser. Logs decoded frames and sends 0x8001
platform common responses only after receiving a valid checksum-protected frame.
"""
import asyncio, datetime, os, time

HOST = "0.0.0.0"
PORT = int(os.getenv("PORT", os.getenv("AVS_IA_TCP_PORT", "6015")))
MAX_HEX = 1024
ESC = {0x01: 0x7D, 0x02: 0x7E}

def stamp():
    return datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="milliseconds")

def unescape(data):
    out = bytearray()
    i = 0
    while i < len(data):
        if data[i] == 0x7D and i + 1 < len(data):
            nxt = data[i + 1]
            if nxt in ESC:
                out.append(ESC[nxt]); i += 2; continue
        out.append(data[i]); i += 1
    return bytes(out)

def escape(data):
    out = bytearray()
    for b in data:
        if b == 0x7E: out.extend((0x7D, 0x02))
        elif b == 0x7D: out.extend((0x7D, 0x01))
        else: out.append(b)
    return bytes(out)

def parse_frame(raw):
    if len(raw) < 13 or raw[0] != 0x7E or raw[-1] != 0x7E:
        return None
    body = unescape(raw[1:-1])
    if len(body) < 12:
        return None
    checksum = 0
    for b in body[:-1]: checksum ^= b
    if checksum != body[-1]:
        return {"valid": False, "reason": "checksum", "raw": body}
    msg_id = int.from_bytes(body[0:2], "big")
    props = int.from_bytes(body[2:4], "big")
    versioned = bool(props & 0x4000)
    phone_len = 10 if versioned else 6
    header_len = 4 + (1 if versioned else 0) + phone_len + 2
    if len(body) < header_len + 1:
        return {"valid": False, "reason": "short_header", "raw": body}
    version = body[4] if versioned else None
    phone_start = 5 if versioned else 4
    phone = body[phone_start:phone_start + phone_len]
    serial_pos = phone_start + phone_len
    serial = int.from_bytes(body[serial_pos:serial_pos + 2], "big")
    payload = body[serial_pos + 2:-1]
    return {"valid": True, "msg_id": msg_id, "props": props, "versioned": versioned,
            "version": version, "phone": phone, "serial": serial, "payload": payload,
            "header_len": header_len, "body": body}

def make_common_ack(frame, response_serial):
    # JT808 0x8001 body: response serial, acknowledged message ID, result=0.
    payload = frame["serial"].to_bytes(2, "big") + frame["msg_id"].to_bytes(2, "big") + b"\x00"
    props = len(payload) & 0x03FF
    if frame["versioned"]:
        props |= 0x4000
        header = (0x8001).to_bytes(2, "big") + props.to_bytes(2, "big") + bytes([frame["version"]]) + frame["phone"] + response_serial.to_bytes(2, "big")
    else:
        header = (0x8001).to_bytes(2, "big") + props.to_bytes(2, "big") + frame["phone"] + response_serial.to_bytes(2, "big")
    body = header + payload
    checksum = 0
    for b in body: checksum ^= b
    return b"\x7e" + escape(body + bytes([checksum])) + b"\x7e"

async def handle(reader, writer):
    peer = writer.get_extra_info("peername")
    started = time.monotonic()
    rx = tx = frames = 0
    response_serial = 1
    buf = bytearray()
    print(f"[JT808-DIAG] {stamp()} CONNECT peer={peer}", flush=True)
    try:
        while True:
            chunk = await reader.read(4096)
            if not chunk:
                print(f"[JT808-DIAG] {stamp()} EOF peer={peer} rx={rx} tx={tx} frames={frames} elapsed={time.monotonic()-started:.3f}s", flush=True)
                break
            rx += len(chunk)
            buf.extend(chunk)
            print(f"[JT808-DIAG] {stamp()} RX_RAW peer={peer} len={len(chunk)} hex={chunk[:MAX_HEX].hex()}", flush=True)
            while True:
                try:
                    start = buf.index(0x7E)
                except ValueError:
                    buf.clear(); break
                if start:
                    del buf[:start]
                try:
                    end = buf.index(0x7E, 1)
                except ValueError:
                    break
                raw = bytes(buf[:end + 1])
                del buf[:end + 1]
                parsed = parse_frame(raw)
                if not parsed or not parsed.get("valid"):
                    reason = parsed.get("reason") if parsed else "not_jt808"
                    print(f"[JT808-DIAG] {stamp()} FRAME_INVALID peer={peer} reason={reason} hex={raw[:MAX_HEX].hex()}", flush=True)
                    continue
                frames += 1
                print(f"[JT808-DIAG] {stamp()} FRAME peer={peer} msg=0x{parsed['msg_id']:04X} versioned={parsed['versioned']} version={parsed['version']} phone={parsed['phone'].hex()} serial={parsed['serial']} payload_len={len(parsed['payload'])} payload={parsed['payload'][:MAX_HEX].hex()}", flush=True)
                ack = make_common_ack(parsed, response_serial)
                writer.write(ack)
                await writer.drain()
                tx += len(ack)
                print(f"[JT808-DIAG] {stamp()} TX_ACK peer={peer} ack_for=0x{parsed['msg_id']:04X} serial={response_serial} len={len(ack)} hex={ack.hex()}", flush=True)
                response_serial = (response_serial + 1) & 0xFFFF
    except Exception as exc:
        print(f"[JT808-DIAG] {stamp()} ERROR peer={peer} type={type(exc).__name__} error={exc}", flush=True)
    finally:
        writer.close()
        try: await writer.wait_closed()
        except Exception: pass
        print(f"[JT808-DIAG] {stamp()} CLOSED peer={peer} rx={rx} tx={tx} frames={frames}", flush=True)

async def main():
    server = await asyncio.start_server(handle, HOST, PORT, reuse_address=True)
    print(f"[JT808-DIAG] LISTENING {server.sockets[0].getsockname()} auto_ack=0x8001", flush=True)
    async with server: await server.serve_forever()

if __name__ == "__main__":
    asyncio.run(main())
