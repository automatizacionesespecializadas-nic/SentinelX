"""Backend test — Bitácora export refactor (Sentinel X).

Validates that the Bitácora export (PDF + XLSX) now exposes ONLY 3 columns:
Fecha, Hora, Descripción. Regression checks for Asignaciones, Audit and
Incidencias exports also included.

Run:  python /app/backend_test.py
"""
import io
import re
import sys
import traceback
from typing import List, Tuple

import requests
from openpyxl import load_workbook
from pypdf import PdfReader

BASE = "https://sentinel-mobile-1.preview.emergentagent.com/api/v1"
TENANT = "ultraseguridad"
EMAIL = "admin@ultraseguridad.com"
PASSWORD = "Admin123"


RESULTS: List[Tuple[str, bool, str]] = []


def record(name: str, ok: bool, msg: str = ""):
    RESULTS.append((name, ok, msg))
    sym = "✅" if ok else "❌"
    print(f"{sym} {name} — {msg}" if msg else f"{sym} {name}")


def login() -> str:
    r = requests.post(
        f"{BASE}/auth/admin-login",
        json={"tenant_code": TENANT, "email": EMAIL, "password": PASSWORD},
        timeout=30,
    )
    r.raise_for_status()
    return r.json()["access_token"]


def authed_get(token: str, path: str, **kwargs) -> requests.Response:
    headers = kwargs.pop("headers", {}) or {}
    headers["Authorization"] = f"Bearer {token}"
    return requests.get(f"{BASE}{path}", headers=headers, timeout=120, **kwargs)


def pdf_extract_text(content: bytes) -> str:
    try:
        reader = PdfReader(io.BytesIO(content))
        return "\n".join((p.extract_text() or "") for p in reader.pages)
    except Exception as e:
        return f"<<extract error: {e}>>"


# ---------------- E1: bitacora.xlsx ----------------
def test_bitacora_xlsx_e1(token: str):
    r = authed_get(token, "/export/bitacora.xlsx?days=30")
    if r.status_code != 200:
        record("E1.status_200", False, f"got {r.status_code}: {r.text[:200]}")
        return
    content = r.content
    if content[:2] != b"PK":
        record("E1.pk_magic", False, f"first bytes: {content[:8]!r}")
        return
    record("E1.pk_magic", True, f"{len(content)} bytes")

    try:
        wb = load_workbook(io.BytesIO(content), data_only=True)
    except Exception as e:
        record("E1.openpyxl_open", False, str(e))
        return
    ws = wb.active

    row1 = [ws.cell(row=1, column=c).value for c in range(1, 10)]
    headers = [c for c in row1 if c is not None and str(c).strip() != ""]
    expected = ["Fecha", "Hora", "Descripción"]
    record(
        "E1.headers_exact_3",
        headers == expected,
        f"got {headers}, expected {expected}",
    )

    forbidden = {"Cliente", "Objetivo", "Oficial", "Tipo"}
    found_forbidden = [h for h in row1 if h in forbidden]
    record(
        "E1.no_forbidden_cols",
        not found_forbidden,
        f"found_forbidden={found_forbidden}",
    )

    max_row = ws.max_row
    bad_rows = []
    sample_pass = 0
    re_fecha = re.compile(r"^\d{2}/\d{2}/\d{4}$")
    re_hora = re.compile(r"^\d{2}:\d{2}:\d{2}$")
    for ridx in range(2, max_row + 1):
        a = ws.cell(row=ridx, column=1).value
        b = ws.cell(row=ridx, column=2).value
        c = ws.cell(row=ridx, column=3).value
        extras = [ws.cell(row=ridx, column=col).value for col in range(4, 9)]
        if any(x not in (None, "") for x in extras):
            bad_rows.append((ridx, "extra cols populated", extras))
            continue
        if a is None or not re_fecha.match(str(a)):
            bad_rows.append((ridx, "Fecha not DD/MM/YYYY", a))
            continue
        if b is None or not re_hora.match(str(b)):
            bad_rows.append((ridx, "Hora not HH:MM:SS", b))
            continue
        if c is None or not isinstance(c, str):
            bad_rows.append((ridx, "Descripción not str", c))
            continue
        if len(c) > 500:
            bad_rows.append((ridx, "Descripción >500", len(c)))
            continue
        sample_pass += 1

    total_rows = max_row - 1
    record("E1.has_data_rows", total_rows > 0, f"{total_rows} data rows")
    record(
        "E1.row_shape_strict_3cols",
        not bad_rows,
        f"{sample_pass}/{total_rows} good; first bad={bad_rows[:3]}"
        + (f"; sample A={ws.cell(2,1).value!r} B={ws.cell(2,2).value!r} C(80)={(ws.cell(2,3).value or '')[:80]!r}" if total_rows else ""),
    )


# ---------------- P1: bitacora.pdf ----------------
def test_bitacora_pdf_p1(token: str):
    r = authed_get(token, "/export/bitacora.pdf?days=30")
    if r.status_code != 200:
        record("P1.status_200", False, f"got {r.status_code}: {r.text[:200]}")
        return
    content = r.content
    if not content.startswith(b"%PDF"):
        record("P1.pdf_magic", False, f"first bytes={content[:8]!r}")
        return
    record("P1.pdf_magic", True, f"{len(content)} bytes")

    text = pdf_extract_text(content)
    snippet = text[:600].replace("\n", " | ")
    print(f"   [P1] text snippet: {snippet[:400]}")

    record("P1.has_Fecha_literal", "Fecha" in text)
    record("P1.has_Hora_literal", "Hora" in text)
    record(
        "P1.has_Descripcion_literal",
        ("Descripción" in text) or ("Descripcion" in text),
    )

    # Find main table boundary. "Bitácora Digital" appears twice in the PDF:
    # once in the document subtitle ("Reporte: Bitácora Digital") and once as
    # the section title right before the data table. We want the LAST
    # occurrence (= section title) so that we correctly exclude the
    # "Personal asignado" sub-section (which legitimately has an "Oficial"
    # column unrelated to the main bitácora table).
    if "Bitácora Digital" in text:
        i_main = text.rfind("Bitácora Digital")
    else:
        i_main = 0
    candidates = [
        text.find(s, i_main + len("Bitácora Digital"))
        for s in ("Rondines", "Mortandad", "Producción")
    ]
    candidates = [c for c in candidates if c > 0]
    next_idx = min(candidates) if candidates else len(text)
    main_block = text[i_main:next_idx]

    # Main table must NOT have "Fecha y hora" header.
    record(
        "P1.no_fecha_y_hora_main",
        "Fecha y hora" not in main_block,
        f"main block size={len(main_block)} chars",
    )
    # Main table must NOT use "Objetivo" / "Oficial" as a header column.
    # (Note: these words may legitimately appear in the report header section
    # — e.g. "Objetivo: Todos los objetivos" — so we only check the *main_block*
    # AFTER the section title.)
    record(
        "P1.main_block_no_Objetivo_header",
        "Objetivo" not in main_block,
        f"main_block contains 'Objetivo'? {'Objetivo' in main_block}",
    )
    record(
        "P1.main_block_no_Oficial_header",
        "Oficial" not in main_block,
        f"main_block contains 'Oficial'? {'Oficial' in main_block}",
    )

    dd = re.search(r"\d{2}/\d{2}/\d{4}", text)
    hh = re.search(r"\d{2}:\d{2}:\d{2}", text)
    record("P1.has_DDMMYYYY_sample", bool(dd), dd.group(0) if dd else "")
    record("P1.has_HHMMSS_sample", bool(hh), hh.group(0) if hh else "")


# ---------------- P2: filtered PDFs ----------------
def test_bitacora_pdf_p2(token: str):
    r1 = authed_get(token, "/clientes")
    cliente_id = None
    if r1.status_code == 200:
        data = r1.json()
        items = data if isinstance(data, list) else (data.get("items") or data.get("data") or [])
        if items:
            cliente_id = items[0].get("id")

    r2 = authed_get(token, "/objetivos")
    objetivo_id = None
    if r2.status_code == 200:
        data = r2.json()
        items = data if isinstance(data, list) else (data.get("items") or data.get("data") or [])
        if items:
            objetivo_id = items[0].get("id")

    if cliente_id:
        r = authed_get(token, f"/export/bitacora.pdf?days=7&cliente_id={cliente_id}")
        record(
            "P2.cliente_id_filter",
            r.status_code == 200 and r.content.startswith(b"%PDF"),
            f"status={r.status_code} cliente_id={cliente_id} size={len(r.content)}",
        )
    else:
        record("P2.cliente_id_filter", False, "no cliente found")

    if objetivo_id:
        r = authed_get(token, f"/export/bitacora.pdf?days=7&objetivo_id={objetivo_id}")
        record(
            "P2.objetivo_id_filter",
            r.status_code == 200 and r.content.startswith(b"%PDF"),
            f"status={r.status_code} objetivo_id={objetivo_id} size={len(r.content)}",
        )
    else:
        record("P2.objetivo_id_filter", False, "no objetivo found")


# ---------------- P3: PDF with extra sections ----------------
def test_bitacora_pdf_p3(token: str):
    r = authed_get(token, "/export/bitacora.pdf?days=30")
    if r.status_code != 200:
        record("P3.status_200", False, str(r.status_code))
        return
    text = pdf_extract_text(r.content)

    sections_seen = {
        "Rondines": "Rondines" in text,
        "Mortandad": "Mortandad" in text,
        "Producción": "Producción" in text or "Produccion" in text,
    }
    record(
        "P3.any_extra_section_present",
        any(sections_seen.values()),
        f"sections={sections_seen} (note: data-dependent — needs puestos with realiza_rondin/reporta_mortandad/reporta_produccion flags)",
    )

    if sections_seen["Rondines"]:
        has_inicio = "Inicio" in text
        has_fin = "Fin" in text
        has_puntos = "Puntos" in text
        record(
            "P3.rondines_keeps_original_headers",
            has_inicio and has_fin and has_puntos,
            f"Inicio={has_inicio} Fin={has_fin} Puntos={has_puntos}",
        )
    else:
        record("P3.rondines_keeps_original_headers", True, "no Rondines section in period — skipped")

    if sections_seen["Mortandad"]:
        has_galera = "Galera" in text
        has_aves = ("Aves" in text) or ("muertas" in text)
        record(
            "P3.mortandad_keeps_original_headers",
            has_galera or has_aves,
            f"Galera={has_galera} Aves/muertas={has_aves}",
        )
    else:
        record("P3.mortandad_keeps_original_headers", True, "no Mortandad section in period — skipped")


# ---------------- R1: Asignaciones xlsx regression ----------------
def test_asignaciones_xlsx_r1(token: str):
    r = authed_get(token, "/export/asignaciones.xlsx")
    if r.status_code != 200:
        record("R1.status_200", False, str(r.status_code))
        return
    if not r.content.startswith(b"PK"):
        record("R1.pk_magic", False)
        return
    record("R1.pk_magic", True, f"{len(r.content)} bytes")
    wb = load_workbook(io.BytesIO(r.content), data_only=True)
    ws = wb.active
    row1 = [ws.cell(row=1, column=c).value for c in range(1, 10) if ws.cell(row=1, column=c).value is not None]
    needed = {"Fecha", "Cliente", "Objetivo", "Oficial"}
    record(
        "R1.has_fecha_cliente_objetivo_oficial",
        needed.issubset(set(row1)),
        f"headers={row1}",
    )
    if ws.max_row >= 2:
        sample = ws.cell(row=2, column=1).value
        if sample is None:
            record("R1.fecha_format_DDMMYYYY", True, "no data rows but file valid")
        else:
            ok = bool(re.match(r"^\d{2}/\d{2}/\d{4}$", str(sample)))
            record("R1.fecha_format_DDMMYYYY", ok, f"sample={sample!r}")
    else:
        record("R1.fecha_format_DDMMYYYY", True, "no data rows")


# ---------------- R2: Audit xlsx regression ----------------
def test_audit_xlsx_r2(token: str):
    r = authed_get(token, "/export/audit.xlsx?days=30")
    if r.status_code != 200:
        record("R2.status_200", False, str(r.status_code))
        return
    if not r.content.startswith(b"PK"):
        record("R2.pk_magic", False)
        return
    record("R2.pk_magic", True, f"{len(r.content)} bytes")
    wb = load_workbook(io.BytesIO(r.content), data_only=True)
    ws = wb.active
    row1 = [ws.cell(row=1, column=c).value for c in range(1, 12) if ws.cell(row=1, column=c).value is not None]
    record(
        "R2.has_Fecha_Hora_headers",
        "Fecha" in row1 and "Hora" in row1,
        f"headers={row1}",
    )
    if ws.max_row >= 2:
        idx_fecha = row1.index("Fecha") + 1 if "Fecha" in row1 else None
        idx_hora = row1.index("Hora") + 1 if "Hora" in row1 else None
        sf = ws.cell(row=2, column=idx_fecha).value if idx_fecha else None
        sh = ws.cell(row=2, column=idx_hora).value if idx_hora else None
        f_ok = (not sf) or bool(re.match(r"^\d{2}/\d{2}/\d{4}$", str(sf)))
        h_ok = (not sh) or bool(re.match(r"^\d{2}:\d{2}:\d{2}$", str(sh)))
        record("R2.sample_row_format", f_ok and h_ok, f"Fecha={sf!r} Hora={sh!r}")
    else:
        record("R2.sample_row_format", True, "no rows")


# ---------------- R3: Incidencias PDF regression ----------------
def test_incidencias_pdf_r3(token: str):
    r = authed_get(token, "/export/incidencias.pdf?days=7")
    if r.status_code != 200:
        record("R3.status_200", False, str(r.status_code))
        return
    if not r.content.startswith(b"%PDF"):
        record("R3.pdf_magic", False)
        return
    record("R3.pdf_magic", True, f"{len(r.content)} bytes")
    text = pdf_extract_text(r.content)
    record("R3.has_title", "Incidencias" in text, "title contains 'Incidencias'")
    has_tipo = "Tipo" in text
    has_obj = "Objetivo" in text
    has_oficial = "Oficial" in text
    record(
        "R3.has_Tipo_Objetivo_Oficial",
        has_tipo and has_obj and has_oficial,
        f"Tipo={has_tipo} Objetivo={has_obj} Oficial={has_oficial}",
    )


def main():
    print("=" * 72)
    print(f"Bitácora export refactor test — {BASE}")
    print("=" * 72)
    try:
        token = login()
        print(f"Login OK; token={token[:20]}…\n")
    except Exception as e:
        print(f"LOGIN FAILED: {e}")
        sys.exit(2)

    for fn in (
        test_bitacora_xlsx_e1,
        test_bitacora_pdf_p1,
        test_bitacora_pdf_p2,
        test_bitacora_pdf_p3,
        test_asignaciones_xlsx_r1,
        test_audit_xlsx_r2,
        test_incidencias_pdf_r3,
    ):
        print(f"--- {fn.__name__} ---")
        try:
            fn(token)
        except Exception as e:
            traceback.print_exc()
            record(fn.__name__, False, f"exception: {e}")
        print()

    print("=" * 72)
    passed = sum(1 for _, ok, _ in RESULTS if ok)
    total = len(RESULTS)
    print(f"SUMMARY: {passed}/{total} pass")
    failures = [(n, m) for n, ok, m in RESULTS if not ok]
    if failures:
        print("\nFAILURES:")
        for n, m in failures:
            print(f"  ❌ {n} — {m}")
    print("=" * 72)
    sys.exit(0 if passed == total else 1)


if __name__ == "__main__":
    main()
