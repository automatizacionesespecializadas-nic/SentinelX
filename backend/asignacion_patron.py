"""Sentinel X — Regla de descanso obligatorio para turnos de 24 h.

Problema de negocio
-------------------
Cuando un admin crea una asignación con rango de fechas (ej. 1-dic → 7-dic)
queremos que:
  - Turno **12 h** (o menos): todos los días del rango son días laborables.
  - Turno **24 h** (o más): día SIGUIENTE al turno es DESCANSO OBLIGATORIO
    (la ley local exige recuperación mínima tras jornada continua de 24 h).

Implementación
--------------
NO materializamos N registros (1 por día). Mantenemos UN SOLO documento
`asignaciones` con `fecha` + `fecha_fin` y aplicamos un patrón "cada 2 días"
en tiempo de consulta para turnos ≥24 h.

Regla formal (24 h):
  día laborable  = fecha_target donde (fecha_target - asignacion.fecha).days % 2 == 0
  día descanso   = (fecha_target - asignacion.fecha).days % 2 == 1

Esto vale aunque el admin seleccione un rango impar: los días de descanso
quedan automáticamente como huecos (no se cuentan como asignación, no
disparan attendance, no se exigen al guardia).

Retrocompatibilidad
-------------------
Si una asignación ya existente no tiene turno_id, o el turno no tiene
`duracion_horas`, se asume 12 h (comportamiento viejo = todos los días del
rango son laborables). Ninguna asignación histórica se degrada.
"""
from datetime import date, datetime
from typing import Any, Dict, Optional


def _to_date(value: Any) -> Optional[date]:
    if value is None:
        return None
    if isinstance(value, date) and not isinstance(value, datetime):
        return value
    if isinstance(value, datetime):
        return value.date()
    try:
        return datetime.fromisoformat(str(value)[:10]).date()
    except Exception:
        return None


def _turno_requires_rest_next_day(turno: Optional[Dict[str, Any]]) -> bool:
    """True cuando duracion_horas >= 24 (descanso obligatorio al día sig)."""
    if not turno:
        return False
    # Iter 77 — Fix defensivo: duracion_horas puede venir como string
    # en docs legacy. Coerce seguro.
    try:
        dur_raw = turno.get("duracion_horas") or 0
        dur = float(dur_raw) if not isinstance(dur_raw, (int, float)) else dur_raw
        return dur >= 24
    except (TypeError, ValueError):
        return False


def is_working_day(
    asignacion: Dict[str, Any],
    turno: Optional[Dict[str, Any]],
    fecha_target: Any,
) -> bool:
    """¿La asignación aplica al día `fecha_target`?

    Reglas:
      1. fecha_target DEBE estar dentro de [asignacion.fecha, asignacion.fecha_fin].
         Si no, retorna False (no hay asignación ese día de ninguna forma).
      2. Si turno es 24 h+: aplica solo cuando (fecha_target - fecha_inicio).days % 2 == 0.
      3. Turnos < 24 h: todos los días del rango son laborables.
    """
    f_ini = _to_date(asignacion.get("fecha"))
    f_fin = _to_date(asignacion.get("fecha_fin") or asignacion.get("fecha"))
    f_t = _to_date(fecha_target)
    if f_ini is None or f_fin is None or f_t is None:
        # Datos incompletos → degradar a "no aplica" para no generar falsos positivos.
        return False
    if not (f_ini <= f_t <= f_fin):
        return False
    if not _turno_requires_rest_next_day(turno):
        return True
    # Turno 24 h: días pares desde fecha_inicio.
    delta_days = (f_t - f_ini).days
    return (delta_days % 2) == 0


def working_days_in_range(
    asignacion: Dict[str, Any],
    turno: Optional[Dict[str, Any]],
) -> list[str]:
    """Lista de todos los días laborables (ISO) dentro del rango de la asignación.

    Uso: generar preview para el admin al crear la asignación (ver qué días
    quedarán realmente asignados) y para auditoría/reports.
    """
    from datetime import timedelta
    f_ini = _to_date(asignacion.get("fecha"))
    f_fin = _to_date(asignacion.get("fecha_fin") or asignacion.get("fecha"))
    if f_ini is None or f_fin is None or f_fin < f_ini:
        return []
    out: list[str] = []
    d = f_ini
    while d <= f_fin:
        if is_working_day(asignacion, turno, d):
            out.append(d.isoformat())
        d = d + timedelta(days=1)
    return out
