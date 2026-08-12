"""
SentinelX — Backup Scheduler (Iter 50)

APScheduler embebido en el backend FastAPI.

Ventajas vs cron externo del pod:
  • Persistente entre reinicios (el schedule se re-registra en cada startup).
  • Sin dependencia de /etc/cron.d (que NO es persistente en el pod).
  • Ejecución in-process — reutiliza la conexión Motor a MongoDB.
  • Fácil de exponer estado por API (última corrida, próxima corrida).

Cron: **59 23 * * *** en zona horaria `America/Guatemala` (23:59 hora local).

Se instancia una única vez en el lifespan del app (server.py).
"""
from __future__ import annotations

import logging
import os
from datetime import datetime
from zoneinfo import ZoneInfo

from apscheduler.schedulers.asyncio import AsyncIOScheduler
from apscheduler.triggers.cron import CronTrigger

log = logging.getLogger("sentinelx.backup.scheduler")

CENTRAL_TZ = ZoneInfo("America/Guatemala")
BACKUP_HOUR = int(os.environ.get("BACKUP_HOUR", "23"))
BACKUP_MINUTE = int(os.environ.get("BACKUP_MINUTE", "59"))

_scheduler: AsyncIOScheduler | None = None


async def _daily_job(db):
    """Job disparado por APScheduler cada día. Llama a run_all_active."""
    from backup_service import run_all_active

    log.info(
        "[backup-scheduler] Corrida diaria disparada a %s local",
        datetime.now(CENTRAL_TZ).isoformat(),
    )
    try:
        results = await run_all_active(db)
        ok = sum(1 for r in results if r.get("status") == "success")
        fail = sum(1 for r in results if r.get("status") == "failed")
        log.info(
            "[backup-scheduler] Corrida diaria terminada — total=%s ok=%s fail=%s",
            len(results),
            ok,
            fail,
        )
    except Exception:
        log.exception("[backup-scheduler] Fallo global en la corrida diaria")


def start_scheduler(app) -> AsyncIOScheduler:
    """
    Inicia el scheduler. Debe llamarse desde el startup del FastAPI.
    Idempotente: si ya está corriendo, retorna la instancia existente.
    """
    global _scheduler
    if _scheduler is not None and _scheduler.running:
        return _scheduler

    db = app.state.db  # Motor async db
    scheduler = AsyncIOScheduler(timezone=CENTRAL_TZ)

    # Job diario a las 23:59 hora America/Guatemala
    trigger = CronTrigger(
        hour=BACKUP_HOUR,
        minute=BACKUP_MINUTE,
        second=0,
        timezone=CENTRAL_TZ,
    )
    scheduler.add_job(
        _daily_job,
        trigger=trigger,
        args=[db],
        id="sentinelx-daily-backup",
        replace_existing=True,
        misfire_grace_time=60 * 60,  # si el server estuvo caído hasta 1 h, corre igual
        coalesce=True,  # si acumuló varias corridas perdidas, solo ejecuta una
        max_instances=1,  # nunca en paralelo
    )
    scheduler.start()
    log.info(
        "[backup-scheduler] Iniciado — próxima corrida: %s (America/Guatemala)",
        scheduler.get_job("sentinelx-daily-backup").next_run_time,
    )
    _scheduler = scheduler
    return scheduler


def get_scheduler() -> AsyncIOScheduler | None:
    return _scheduler


def next_run_iso() -> str | None:
    """Devuelve el próximo run en ISO con TZ Central America."""
    if not _scheduler:
        return None
    job = _scheduler.get_job("sentinelx-daily-backup")
    if not job or not job.next_run_time:
        return None
    return job.next_run_time.isoformat()
