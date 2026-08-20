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
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

from apscheduler.schedulers.asyncio import AsyncIOScheduler
from apscheduler.triggers.cron import CronTrigger

log = logging.getLogger("sentinelx.backup.scheduler")

CENTRAL_TZ = ZoneInfo("America/Guatemala")
BACKUP_HOUR = int(os.environ.get("BACKUP_HOUR", "23"))
BACKUP_MINUTE = int(os.environ.get("BACKUP_MINUTE", "59"))

_scheduler: AsyncIOScheduler | None = None


async def _daily_job(db):
    """Job disparado por APScheduler cada día. Llama a run_all_active.

    Iter 51 — Lock distribuido en MongoDB para prevenir duplicados:
    Si otro proceso (pod redundante durante deploy, worker duplicado del
    reloader, etc.) ya obtuvo el lock con `_id=daily-YYYY-MM-DD`, este
    job termina inmediatamente sin correr backups. TTL de 25 h en el
    lock para auto-cleanup y permitir que corra al día siguiente.
    """
    from backup_service import run_all_active
    from pymongo.errors import DuplicateKeyError

    now_local = datetime.now(CENTRAL_TZ)
    lock_id = f"daily-{now_local.strftime('%Y-%m-%d')}"

    # Asegurar índice TTL (idempotente, barato)
    try:
        await db.backup_scheduler_locks.create_index(
            "expires_at", expireAfterSeconds=0, name="ttl_expires"
        )
    except Exception:
        pass

    # Intento de adquisición atómica del lock
    try:
        await db.backup_scheduler_locks.insert_one({
            "_id": lock_id,
            "acquired_at": datetime.now(timezone.utc),
            "expires_at": datetime.now(timezone.utc) + timedelta(hours=25),
            "holder_pid": os.getpid(),
            "hostname": os.uname().nodename if hasattr(os, "uname") else "unknown",
        })
    except DuplicateKeyError:
        log.warning(
            "[backup-scheduler] Lock %s ya adquirido por otro proceso. "
            "Salteando esta corrida para evitar duplicado.",
            lock_id,
        )
        return
    except Exception as e:
        # Fallo de red o DB — mejor correr que perder el backup
        log.exception("[backup-scheduler] Fallo adquiriendo lock (%s), corriendo igual", e)

    log.info(
        "[backup-scheduler] Corrida diaria disparada a %s local (lock=%s)",
        now_local.isoformat(),
        lock_id,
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


async def _zombie_cleanup_job(db):
    """
    Iter 50.9 — Cleanup periódico de backups zombies.

    Cada 15 min revisa si hay targets con last_run_status='running' que no
    tengan proceso mongodump vivo Y que hayan superado los 60 min de
    ejecución (imposible en la práctica: mongodump de Atlas tarda a lo mucho
    ~10 min). Los marca como 'aborted' con mensaje claro.

    Grace period = 60 min: da margen holgado para DBs grandes.

    Iter 53.3 — También limpia previews expirados: cualquier preview con
    `expires_at < now` y `cleaned_up_at is null` recibe drop del temp DB
    en Atlas + cleanup del archive local. Safety net contra usuarios que
    cierren el modal sin trigger del DELETE.
    """
    from backup_service import cleanup_stuck_running

    try:
        count = await cleanup_stuck_running(db, min_age_seconds=60 * 60)
        if count:
            log.warning("[backup-scheduler] Zombie cleanup: %s targets reseteados", count)
    except Exception:
        log.exception("[backup-scheduler] Fallo en zombie cleanup periódico")

    # Iter 53.3+53.4 — Cleanup de previews expirados
    try:
        from restore_preview_service import drop_preview
        now = datetime.now(timezone.utc)
        expired = await db.backup_restore_previews.find(
            {
                "expires_at": {"$lt": now},
                "cleaned_up_at": None,
                # Iter 53.4: matchea tanto formato nuevo (coll_prefix)
                # como legacy (temp_db_name != null)
                "$or": [
                    {"coll_prefix": {"$exists": True, "$ne": None}},
                    {"temp_db_name": {"$exists": True, "$ne": None}},
                ],
            },
            {"_id": 0, "id": 1, "coll_prefix": 1, "temp_db_name": 1},
        ).to_list(length=100)
        for p in expired:
            try:
                await drop_preview(db, p["id"])
                log.info(
                    "[backup-scheduler] Preview expirado limpiado: %s "
                    "(coll_prefix=%s temp_db=%s)",
                    p["id"][:8],
                    p.get("coll_prefix"),
                    p.get("temp_db_name"),
                )
            except Exception as e:
                log.warning(
                    "[backup-scheduler] No pude limpiar preview %s: %s",
                    p["id"][:8], e,
                )
    except Exception:
        log.exception("[backup-scheduler] Fallo en cleanup de previews expirados")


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
    # Iter 50.9 — Zombie cleanup cada 15 min (safety net contra pods restarts)
    from apscheduler.triggers.interval import IntervalTrigger
    scheduler.add_job(
        _zombie_cleanup_job,
        trigger=IntervalTrigger(minutes=15),
        args=[db],
        id="sentinelx-zombie-cleanup",
        replace_existing=True,
        misfire_grace_time=60,
        coalesce=True,
        max_instances=1,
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
