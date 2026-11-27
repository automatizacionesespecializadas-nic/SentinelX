"""
notifications_scheduler.py — Iter 58
APScheduler setup para notificaciones.

Jobs:
  - vencimientos:       diario 08:00 America/Guatemala
  - gps_sin_ping:       cada 5 min
  - rondines_vencidos:  cada 15 min
"""
from __future__ import annotations

import logging
import os
from datetime import datetime

from apscheduler.schedulers.asyncio import AsyncIOScheduler
from apscheduler.triggers.cron import CronTrigger
from apscheduler.triggers.interval import IntervalTrigger

logger = logging.getLogger("notif-scheduler")

_scheduler: AsyncIOScheduler | None = None


def _enabled() -> bool:
    """Desactivar scheduler si estamos en entorno de test o si el env pide
    skip (útil para instancias múltiples donde solo una debe correr)."""
    if os.environ.get("NOTIFICATIONS_SCHEDULER_DISABLED") == "1":
        return False
    return True


async def _run_vencimientos(app):
    try:
        import notifications_service as ns
        counts = await ns.evaluar_vencimientos(app.state.db)
        logger.info(f"[notif-cron] vencimientos: {counts}")
    except Exception as e:
        logger.exception(f"[notif-cron] vencimientos failed: {e}")


async def _run_gps(app):
    try:
        import notifications_service as ns
        cnt = await ns.evaluar_gps_sin_ping(app.state.db)
        if cnt:
            logger.info(f"[notif-cron] gps-sin-ping: {cnt} alerta(s)")
    except Exception as e:
        logger.exception(f"[notif-cron] gps-sin-ping failed: {e}")


async def _run_rondines(app):
    try:
        import notifications_service as ns
        cnt = await ns.evaluar_rondines_vencidos(app.state.db)
        if cnt:
            logger.info(f"[notif-cron] rondines-vencidos: {cnt} alerta(s)")
    except Exception as e:
        logger.exception(f"[notif-cron] rondines-vencidos failed: {e}")


async def _run_inactividad(app):
    """Iter 60 — Detecta guardias sin desplazamiento prolongado."""
    try:
        import notifications_service as ns
        cnt = await ns.evaluar_inactividad_prolongada(app.state.db)
        if cnt:
            logger.info(f"[notif-cron] inactividad-prolongada: {cnt} alerta(s)")
    except Exception as e:
        logger.exception(f"[notif-cron] inactividad-prolongada failed: {e}")


def start(app) -> None:
    """Idempotent: solo arranca una vez por proceso."""
    global _scheduler
    if _scheduler is not None:
        return
    if not _enabled():
        logger.info("[notif-cron] scheduler disabled by env")
        return

    _scheduler = AsyncIOScheduler(timezone="America/Guatemala")

    # Diario 08:00 — vencimientos (DAEM, acreditación, armas, portación, capacitación)
    _scheduler.add_job(
        _run_vencimientos, trigger=CronTrigger(hour=8, minute=0),
        kwargs={"app": app}, id="venc-daily", replace_existing=True,
        max_instances=1, coalesce=True,
    )
    # Cada 5 min — GPS sin ping
    _scheduler.add_job(
        _run_gps, trigger=IntervalTrigger(minutes=5),
        kwargs={"app": app}, id="gps-5min", replace_existing=True,
        max_instances=1, coalesce=True,
    )
    # Cada 15 min — rondines vencidos
    _scheduler.add_job(
        _run_rondines, trigger=IntervalTrigger(minutes=15),
        kwargs={"app": app}, id="rondines-15min", replace_existing=True,
        max_instances=1, coalesce=True,
    )
    # Iter 60 — Cada 15 min — Inactividad prolongada (sin desplazamiento >2h)
    _scheduler.add_job(
        _run_inactividad, trigger=IntervalTrigger(minutes=15),
        kwargs={"app": app}, id="inactividad-15min", replace_existing=True,
        max_instances=1, coalesce=True,
    )

    _scheduler.start()
    logger.info(f"[notif-cron] scheduler started at {datetime.now().isoformat()}")


def shutdown() -> None:
    global _scheduler
    if _scheduler:
        _scheduler.shutdown(wait=False)
        _scheduler = None
