"""JT/T 808-2013 protocol helpers.

Módulo aislado del core de SentinelX para integración de cámaras AVS IA
AD Plus y serie N9 (JT808-2013 / 2016). Nada acá importa de otros módulos
del backend (atención: NO tocar las funciones existentes del core).
"""
import os
import struct
from datetime import datetime, timedelta, timezone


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
    """Construye JT/T 808-2013 o 2019 según el tamaño del ID recibido.

    El ID de 6 bytes conserva exactamente el header 2013 usado por Streamax.
    Un ID de 10 bytes activa el header versionado 2019.
    """
    props = len(body) & 0x03FF
    if len(terminal_id_bcd) == 6:
        header = struct.pack('>HH6sH', msg_id, props, terminal_id_bcd, seq_num)
    elif len(terminal_id_bcd) == 10:
        header = struct.pack('>HHB10sH', msg_id, props | 0x4000, 1, terminal_id_bcd, seq_num)
    else:
        raise ValueError("terminal_id_bcd debe tener 6 bytes (2013) o 10 bytes (2019)")
    raw = header + body
    cs = calc_checksum(raw)
    escaped = escape(raw + bytes([cs]))
    return b'\\x7e' + escaped + b'\\x7e'

def _jt808_bcd_time_to_utc(bcd_time: str) -> str:
    """Interpret the DVR's JT808 BCD clock in its configured local timezone."""
    try:
        offset_hours = int(os.environ.get("AVS_IA_DEVICE_TIMEZONE_OFFSET_HOURS", "-6"))
        device_tz = timezone(timedelta(hours=offset_hours))
        local_time = datetime.strptime(bcd_time, "%y%m%d%H%M%S").replace(tzinfo=device_tz)
        return local_time.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")
    except (TypeError, ValueError, OverflowError):
        # Preserve the raw BCD clock for diagnostics if it is malformed.
        return f"20{bcd_time[0:2]}-{bcd_time[2:4]}-{bcd_time[4:6]}T{bcd_time[6:8]}:{bcd_time[8:10]}:{bcd_time[10:12]}Z"


def parse_packet(frame: bytes) -> dict | None:
    """Decodifica una trama JT/T 808-2013 o JT/T 808-2019 completa."""
    raw = unescape(frame)
    if len(raw) < 13:
        return None
    payload, received_cs = raw[:-1], raw[-1]
    if calc_checksum(payload) != received_cs or len(payload) < 4:
        return None
    msg_id, props = struct.unpack('>HH', payload[:4])
    is_versioned = bool(props & 0x4000)
    if is_versioned:
        if len(payload) < 17:
            return None
        protocol_version = payload[4]
        term_bcd = payload[5:15]
        seq_num = struct.unpack('>H', payload[15:17])[0]
        body = payload[17:]
        header_length = 17
        terminal_id = term_bcd.hex()
    else:
        if len(payload) < 12:
            return None
        term_bcd = payload[4:10]
        seq_num = struct.unpack('>H', payload[10:12])[0]
        body = payload[12:]
        header_length = 12
        protocol_version = None
        terminal_id = term_bcd.hex()
    # JT/T 808 subpackaging: total packet count + current packet index precede the body.
    is_fragmented = bool(props & 0x2000)
    package_total = None
    package_index = None
    if is_fragmented:
        if len(body) < 4:
            return None
        package_total, package_index = struct.unpack(">HH", body[:4])
        if package_total < 1 or package_index < 1 or package_index > package_total:
            return None
        body = body[4:]
    terminal_id = term_bcd.hex()
    result = {
        "msg_id": msg_id,
        "terminal_id": terminal_id,
        "terminal_bcd": term_bcd,
        "seq_num": seq_num,
        "body": body,
        "protocol_version": protocol_version,
        "protocol": "JT808-2019" if is_versioned else "JT808-2013",
        "header_length": header_length,
        "is_fragmented": is_fragmented,
        "package_total": package_total,
        "package_index": package_index,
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
            "timestamp": _jt808_bcd_time_to_utc(bcd_time),
            "alarm_flag": alarm
        }
        # JT/T 808 additional information starts after the fixed 28-byte body.
        # Each item is [id:1][length:1][data]. Preserve unknown items as raw hex.
        additional_items = []
        offset = 28
        while offset + 2 <= len(body):
            item_id = body[offset]
            item_len = body[offset + 1]
            offset += 2
            if offset + item_len > len(body):
                result.setdefault("additional_items_errors", []).append({
                    "item_id": item_id, "declared_length": item_len,
                    "available_length": len(body) - offset,
                })
                break
            item_data = body[offset:offset + item_len]
            offset += item_len
            item = {"id": item_id, "length": item_len, "raw_hex": item_data.hex()}
            if item_id in (0x64, 0x65):
                if item_len < 7:
                    item["parse_error"] = "TLV too short for event header"
                else:
                    item["alarm_id"] = int.from_bytes(item_data[0:4], "big")
                    item["flag_status"] = item_data[4]
                    item["alarm_type"] = item_data[5]
                    item["alarm_level"] = item_data[6]
                    if item_len == 47:
                        # T/JSATL12 Sign: terminal(7) + BCD time(6) + serial(1) + file_count(1) + reserved(1).
                        sign_bytes = item_data[31:47]
                        item["evidence_id_hex"] = sign_bytes.hex()
                        item["evidence_file_count"] = sign_bytes[14]
                        item["evidence_alarm_serial"] = sign_bytes[13]
                    elif item_len < 47:
                        item["parse_warning"] = f"0x{item_id:02X} evidence field shorter than 16 bytes"
            additional_items.append(item)
        result["gps"]["additional_items"] = additional_items
    return result


def build_register_ack(term_bcd: bytes, server_seq: int, client_seq: int, auth_code: str = "123456") -> bytes:
    """Respuesta 0x8100 al registro 0x0100."""
    body = struct.pack('>HB', client_seq, 0) + auth_code.encode('ascii')
    return build_packet(0x8100, term_bcd, server_seq, body)


def build_general_ack(term_bcd: bytes, server_seq: int, client_seq: int, client_msg_id: int) -> bytes:
    """Respuesta 0x8001 general para 0x0102, 0x0002 y 0x0200."""
    body = struct.pack('>HHB', client_seq, client_msg_id, 0)
    return build_packet(0x8001, term_bcd, server_seq, body)



def parse_parameter_query_response(body: bytes) -> dict:
    """Parse JT/T 808 0x0104 parameter-query response without losing raw values.

    Body: response_seq(2), parameter_count(1), then repeated
    parameter_id(4), value_length(1), value(value_length).
    """
    result = {"raw_body_hex": body.hex(), "parameters": [], "parse_errors": []}
    if len(body) < 3:
        result["parse_errors"].append("body_shorter_than_3_bytes")
        return result
    result["response_seq"] = int.from_bytes(body[0:2], "big")
    count = body[2]
    result["declared_count"] = count
    offset = 3
    for index in range(count):
        if offset + 5 > len(body):
            result["parse_errors"].append(f"parameter_{index}_header_truncated")
            break
        param_id = int.from_bytes(body[offset:offset + 4], "big")
        value_len = body[offset + 4]
        offset += 5
        if offset + value_len > len(body):
            result["parse_errors"].append(
                f"parameter_{index}_value_truncated:id=0x{param_id:08X}:declared={value_len}:available={len(body)-offset}"
            )
            break
        value = body[offset:offset + value_len]
        offset += value_len
        item = {"id": param_id, "id_hex": f"0x{param_id:08X}",
                "length": value_len, "raw_hex": value.hex()}
        if value_len == 6:
            first = value[0]
            item["mac_candidate"] = ":".join(f"{b:02X}" for b in value)
            item["mac_candidate_valid_unicast"] = bool(not (first & 1) and any(value) and any(value))
        try:
            decoded = value.rstrip(b"\\x00").decode("ascii")
            if decoded and all(32 <= ord(ch) <= 126 for ch in decoded):
                item["ascii_candidate"] = decoded
        except UnicodeDecodeError:
            pass
        result["parameters"].append(item)
    if offset < len(body):
        result["trailing_hex"] = body[offset:].hex()
    result["parsed_count"] = len(result["parameters"])
    return result


def build_query_property(term_bcd: bytes, server_seq: int) -> bytes:
    """Mensaje 0x8107 — Query Terminal Property.

    Sin body. La cámara responde con 0x0107 que trae:
      - terminal_type (2 bytes)
      - manufacturer_id (5 bytes GBK)
      - terminal_model (20 bytes GBK, derecha padded con 0x00)
      - terminal_id (7 bytes GBK)
      - iccid (10 bytes BCD = 20 dígitos del SIM)  ← identidad única
      - hardware_version_len (1), hardware_version (var)
      - firmware_version_len (1), firmware_version (var)
      - gnss_module_property (1)
      - communication_module_property (1)

    Útil para identificar la cámara sin depender del terminal_id BCD del
    header (que en algunos firmwares Streamax llega en ceros).
    """
    return build_packet(0x8107, term_bcd, server_seq, b"")


def parse_terminal_property(body: bytes) -> dict:
    """Parsea el body del mensaje 0x0107 (respuesta a 0x8107).

    Devuelve un dict con las propiedades extraídas. Es best-effort —
    si el body es más corto de lo esperado devuelve lo que pudo extraer
    sin lanzar excepción.
    """
    result: dict = {}
    try:
        if len(body) < 44:
            return result
        off = 0
        result["terminal_type"] = struct.unpack(">H", body[off:off + 2])[0]
        off += 2
        result["manufacturer_id"] = body[off:off + 5].rstrip(b"\x00").decode("gbk", errors="replace")
        off += 5
        result["terminal_model"] = body[off:off + 20].rstrip(b"\x00").decode("gbk", errors="replace")
        off += 20
        result["terminal_id"] = body[off:off + 7].rstrip(b"\x00").decode("gbk", errors="replace")
        off += 7
        # ICCID: 10 bytes BCD → 20 dígitos
        iccid_bcd = body[off:off + 10]
        off += 10
        iccid_str = "".join(f"{b:02X}" for b in iccid_bcd).rstrip("F")  # BCD padding = 0xF
        result["iccid"] = iccid_str
        if len(body) > off:
            hw_len = body[off]
            off += 1
            if len(body) >= off + hw_len:
                result["hardware_version"] = body[off:off + hw_len].decode("ascii", errors="replace").rstrip("\x00")
                off += hw_len
        if len(body) > off:
            fw_len = body[off]
            off += 1
            if len(body) >= off + fw_len:
                result["firmware_version"] = body[off:off + fw_len].decode("ascii", errors="replace").rstrip("\x00")
                off += fw_len
        if len(body) > off:
            result["gnss_property"] = body[off]
            off += 1
        if len(body) > off:
            result["comm_property"] = body[off]
    except Exception:
        pass
    return result


# ─────────────────────────────────────────────────────────────────────────
# Inspección forense de trama (solo diagnóstico — NO modifica el parser).
#
# Usada para detectar incompatibilidades de versión 808 (2013 vs 2019)
# cuando un dispositivo se identifica como `000000000000`. Devuelve
# TODAS las variantes de interpretación posibles para que el operador
# vea exactamente cómo está codificada la trama.
# ─────────────────────────────────────────────────────────────────────────
def inspect_frame(frame_escaped: bytes) -> dict:
    """Decodifica un frame SIN los 0x7e de delimitador y devuelve una
    vista cruda de los primeros bytes del header con interpretación dual
    (2013 vs 2019). Nunca lanza excepción.

    Args:
        frame_escaped: bytes entre los 0x7e (aún escapados).

    Returns:
        dict con campos: raw_hex, unescaped_hex, length_total,
          msg_id, msg_props, body_length_declared, is_fragmented,
          is_encrypted, version_bit_14, if_2013{terminal_bcd_hex,
          seq_num, body_offset}, if_2019{proto_version, terminal_id_hex,
          seq_num, body_offset}, cs_received, cs_calc_payload,
          cs_match_full, cs_match_short.
    """
    out: dict = {
        "raw_hex": frame_escaped.hex(),
    }
    try:
        unescaped = unescape(frame_escaped)
        out["unescaped_hex"] = unescaped.hex()
        out["length_total"] = len(unescaped)
    except Exception as e:
        out["error_unescape"] = str(e)
        return out

    if len(unescaped) < 5:
        out["error"] = "trama demasiado corta"
        return out

    try:
        msg_id, msg_props = struct.unpack(">HH", unescaped[:4])
        out["msg_id"] = f"0x{msg_id:04X}"
        out["msg_props_hex"] = f"0x{msg_props:04X}"
        out["body_length_declared"] = msg_props & 0x03FF  # bits 0..9
        out["is_fragmented"] = bool(msg_props & 0x2000)   # bit 13
        out["is_encrypted"] = bool(msg_props & 0x1C00)    # bits 10..12
        out["version_bit_14"] = bool(msg_props & 0x4000)  # bit 14 = 2019
    except Exception as e:
        out["error_header_basic"] = str(e)
        return out

    # Interpretación como 2013 (header 12 bytes totales)
    if_2013 = {}
    if len(unescaped) >= 12:
        try:
            term_bcd_6 = unescaped[4:10]
            seq_2013 = struct.unpack(">H", unescaped[10:12])[0]
            if_2013["terminal_bcd_hex"] = term_bcd_6.hex()
            if_2013["seq_num"] = seq_2013
            if_2013["body_offset"] = 12
            if_2013["body_length_actual"] = max(0, len(unescaped) - 12 - 1)
        except Exception as e:
            if_2013["error"] = str(e)
    out["if_2013"] = if_2013

    # Interpretación como 2019 (header 17 bytes: +1 version +4 bytes ID)
    if_2019 = {}
    if len(unescaped) >= 17:
        try:
            proto_ver = unescaped[4]
            term_id_10 = unescaped[5:15]
            seq_2019 = struct.unpack(">H", unescaped[15:17])[0]
            if_2019["proto_version"] = proto_ver
            if_2019["terminal_id_hex"] = term_id_10.hex()
            # Intentar interpretación como ASCII (algunos fabricantes
            # usan los 10 bytes como string ASCII con relleno 0x00)
            try:
                ascii_try = term_id_10.rstrip(b"\x00").decode("ascii")
                if ascii_try.isprintable():
                    if_2019["terminal_id_ascii_tentative"] = ascii_try
            except Exception:
                pass
            if_2019["seq_num"] = seq_2019
            if_2019["body_offset"] = 17
            if_2019["body_length_actual"] = max(0, len(unescaped) - 17 - 1)
        except Exception as e:
            if_2019["error"] = str(e)
    out["if_2019"] = if_2019

    # Checksum (XOR de todo el payload sin el último byte)
    try:
        payload, received_cs = unescaped[:-1], unescaped[-1]
        out["cs_received"] = f"0x{received_cs:02X}"
        out["cs_calc_payload"] = f"0x{calc_checksum(payload):02X}"
        out["cs_match"] = calc_checksum(payload) == received_cs
    except Exception as e:
        out["error_cs"] = str(e)

    # Body (siempre, para análisis forense)
    try:
        body_off = (out.get("if_2019") or {}).get("body_offset") if out.get("version_bit_14") else (out.get("if_2013") or {}).get("body_offset")
        if body_off and len(unescaped) > body_off + 1:
            body_bytes = unescaped[body_off:-1]
            out["body_hex"] = body_bytes.hex()
            out["body_len"] = len(body_bytes)
            # Si es 0x0100 Register, intentar descubrir el terminal_id real
            # Formato JT808-2013:
            #   [province:2][city:2][manufacturer:5 ASCII][terminal_model:20 ASCII]
            #   [terminal_id:7 ASCII][plate_color:1][plate_number:resto]
            # Formato JT808-2011 (algunas cámaras legadas):
            #   [province:2][city:2][manufacturer:5][terminal_model:8][terminal_id:7]...
            if out.get("msg_id") == "0x0100":
                reg = {}
                try:
                    if len(body_bytes) >= 37:
                        reg["province"] = struct.unpack(">H", body_bytes[0:2])[0]
                        reg["city"] = struct.unpack(">H", body_bytes[2:4])[0]
                        reg["manufacturer"] = body_bytes[4:9].rstrip(b"\x00").decode("ascii", "replace")
                        # Variante 2013: model 20 bytes, id 7 bytes (offsets 9..29, 29..36)
                        reg["model_2013"] = body_bytes[9:29].rstrip(b"\x00").decode("ascii", "replace")
                        reg["terminal_id_2013"] = body_bytes[29:36].rstrip(b"\x00").decode("ascii", "replace")
                        # Variante 2011/custom Streamax: model 8 bytes, id 7 bytes (offsets 9..17, 17..24)
                        reg["model_2011"] = body_bytes[9:17].rstrip(b"\x00").decode("ascii", "replace")
                        reg["terminal_id_2011"] = body_bytes[17:24].rstrip(b"\x00").decode("ascii", "replace")
                        # Variante extendida: model 20 bytes + id 7 bytes ASCII hex (algunas Streamax)
                        # también dumpear "hoy visible" (ASCII crudo del body)
                        try:
                            reg["body_ascii"] = body_bytes.decode("ascii", "replace")
                        except Exception:
                            pass
                except Exception as e:
                    reg["error"] = str(e)
                out["register_body_parsed"] = reg
    except Exception as e:
        out["error_body"] = str(e)

    return out
