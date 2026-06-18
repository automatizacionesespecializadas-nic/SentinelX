"""Sentinel X — Exports · parsers de celdas Excel (import masivo)."""
from datetime import datetime
from typing import Any, Optional


def _fmt_date(v: Any) -> str:
    """Best-effort date → 'YYYY-MM-DD' for Excel export."""
    if v is None or v == "":
        return ""
    try:
        if isinstance(v, str):
            return v[:10]
        return v.strftime("%Y-%m-%d")
    except Exception:
        return str(v)


def _parse_date_cell(v: Any) -> Optional[str]:
    """Excel cell → 'YYYY-MM-DD' (or None if blank/invalid)."""
    if v is None:
        return None
    if isinstance(v, str):
        s = v.strip()
        if not s:
            return None
        for fmt in ("%Y-%m-%d", "%d/%m/%Y", "%m/%d/%Y", "%Y/%m/%d"):
            try:
                return datetime.strptime(s, fmt).strftime("%Y-%m-%d")
            except Exception:
                pass
        return s[:10]
    try:
        return v.strftime("%Y-%m-%d")
    except Exception:
        return None


def _parse_bool_cell(v: Any) -> bool:
    if v is None:
        return False
    if isinstance(v, bool):
        return v
    if isinstance(v, (int, float)):
        return bool(v)
    s = str(v).strip().lower()
    return s in ("sí", "si", "yes", "true", "1", "x", "verdadero")
