"""JT/T 808-2013 protocol helpers.

Módulo aislado del core de SentinelX para integración de cámaras Streamax
AD Plus y serie N9 (JT808-2013 / 2016). Nada acá importa de otros módulos
del backend (atención: NO tocar las funciones existentes del core).
"""
import struct
from datetime import datetime


def unescape(data: bytes) -> bytes:
    """Desescapa 0x7d 0x02 -> 0x7e y 0x7d 0x01 -> 0x7d."""
    return data.replace(b'\x7d\x02', b'\x7e').replace(b'\x7d\x01', b'\x7d')


def escape(data: bytes) -> bytes:
    """Escapa 0x7d -> 0x7d 0x01 y 0x7e -> 0x7d 0x02."""
    return data.replace(b'\x7d', b'\x7d\x01').replace(b'\x7e', b'\x7d\x02')


def calc_checksum(data: bytes) -> int:
    """Calcula XOR byte a byte."""
    cs = 0
    for b in data:
        cs ^= b
    return cs


def build_packet(msg_id: int, terminal_id_bcd: bytes, seq_num: int, body: bytes) -> bytes:
    """Construye un paquete JT808-2013 completo listo para enviar por TCP."""
    props = len(body) & 0x03FF
    header = struct.pack('>HH6sH', msg_id, props, terminal_id_bcd, seq_num)
    raw = header + body
    cs = calc_checksum(raw)
    escaped = escape(raw + bytes([cs]))
    return b'\x7e' + escaped + b'\x7e'


def parse_packet(frame: bytes) -> dict | None:
    """Decodifica una trama completa (sin los 0x7e de inicio y fin)."""
    raw = unescape(frame)
    if len(raw) < 13:
        return None
    payload, received_cs = raw[:-1], raw[-1]
    if calc_checksum(payload) != received_cs:
        return None
    msg_id, props, term_bcd, seq_num = struct.unpack('>HH6sH', payload[:12])
    body = payload[12:]
    terminal_id = term_bcd.hex()
    result = {
        "msg_id": msg_id,
        "terminal_id": terminal_id,
        "terminal_bcd": term_bcd,
        "seq_num": seq_num,
        "body": body
    }
    # Si es reporte de ubicación GPS (0x0200)
    if msg_id == 0x0200 and len(body) >= 28:
        alarm, status, lat_raw, lon_raw, alt, speed_raw, direction = struct.unpack('>IIIIHHH', body[:22])
        bcd_time = body[22:28].hex()
        lat = lat_raw / 1_000_000.0
        lon = lon_raw / 1_000_000.0
        if status & (1 << 2):  # Bit 2: 1 = Sur
            lat = -lat
        if status & (1 << 3):  # Bit 3: 1 = Oeste
            lon = -lon
        result["gps"] = {
            "lat": lat,
            "lon": lon,
            "speed_kmh": speed_raw / 10.0,
            "direction": direction,
            "timestamp": f"20{bcd_time[0:2]}-{bcd_time[2:4]}-{bcd_time[4:6]}T{bcd_time[6:8]}:{bcd_time[8:10]}:{bcd_time[10:12]}Z",
            "alarm_flag": alarm
        }
    return result


def build_register_ack(term_bcd: bytes, server_seq: int, client_seq: int, auth_code: str = "123456") -> bytes:
    """Respuesta 0x8100 al registro 0x0100."""
    body = struct.pack('>HB', client_seq, 0) + auth_code.encode('ascii')
    return build_packet(0x8100, term_bcd, server_seq, body)


def build_general_ack(term_bcd: bytes, server_seq: int, client_seq: int, client_msg_id: int) -> bytes:
    """Respuesta 0x8001 general para 0x0102, 0x0002 y 0x0200."""
    body = struct.pack('>HHB', client_seq, client_msg_id, 0)
    return build_packet(0x8001, term_bcd, server_seq, body)
