"""Sentinel X — Timezone utilities (per-tenant)."""
from datetime import datetime, timezone, timedelta, date as Date
from typing import Optional
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError


DEFAULT_TZ = "America/Panama"


def tenant_tz(tz_name: Optional[str]) -> ZoneInfo:
    """Return the ZoneInfo for a tenant. Falls back gracefully to America/Panama."""
    if not tz_name:
        return ZoneInfo(DEFAULT_TZ)
    try:
        return ZoneInfo(tz_name)
    except ZoneInfoNotFoundError:
        return ZoneInfo(DEFAULT_TZ)


async def get_tenant_tz(db, empresa_id: str) -> ZoneInfo:
    emp = await db.empresas.find_one({"id": empresa_id}, {"_id": 0, "timezone": 1})
    return tenant_tz((emp or {}).get("timezone"))


def to_tenant_local(dt: datetime, tz: ZoneInfo) -> datetime:
    """Convert any datetime (assumed UTC if naive) to tenant local time."""
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(tz)


def compute_fecha_operativa(
    dt_utc: datetime,
    tz: ZoneInfo,
    hora_inicio_turno: str = "06:00",
) -> str:
    """Operational date YYYY-MM-DD for a tenant.

    Rule: convert UTC instant to the tenant's local time, then if local time
    is **before** `hora_inicio_turno`, return yesterday's date — otherwise today's.
    """
    try:
        hh, mm = [int(x) for x in hora_inicio_turno.split(":")[:2]]
    except Exception:
        hh, mm = 6, 0
    local = to_tenant_local(dt_utc, tz)
    op = local.date()
    if (local.hour, local.minute) < (hh, mm):
        op = op - timedelta(days=1)
    return op.isoformat()


def now_in_tenant(tz: ZoneInfo) -> datetime:
    return datetime.now(timezone.utc).astimezone(tz)


# Curated list of common timezones exposed to admin UI
COMMON_TIMEZONES = [
    "America/Panama",
    "America/Mexico_City",
    "America/Managua",
    "America/Guatemala",
    "America/El_Salvador",
    "America/Tegucigalpa",
    "America/Costa_Rica",
    "America/Bogota",
    "America/Caracas",
    "America/Lima",
    "America/Santiago",
    "America/Buenos_Aires",
    "America/Sao_Paulo",
    "America/New_York",
    "America/Chicago",
    "America/Denver",
    "America/Los_Angeles",
    "America/Toronto",
    "America/Mexico_City",
    "Europe/Madrid",
    "Europe/London",
    "UTC",
]
