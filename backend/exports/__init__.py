"""Sentinel X — Exports package (refactor modular del antiguo `exports_routes.py`).

Cada módulo expone su propio `APIRouter` con los endpoints de su dominio.
Aquí los combinamos en un único `exports_router` con el prefijo
`/api/v1/export`, manteniendo la API pública IDENTICA a la versión anterior.

Server.py sólo necesita hacer:
    from exports import exports_router
    app.include_router(exports_router)
"""
from fastapi import APIRouter

from . import bitacora as _bitacora
from . import asignaciones as _asignaciones
from . import audit as _audit
from . import incidencias as _incidencias
from . import rondines as _rondines
from . import bajas as _bajas
from . import empleados as _empleados

exports_router = APIRouter(prefix="/api/v1/export")
exports_router.include_router(_bitacora.router)
exports_router.include_router(_asignaciones.router)
exports_router.include_router(_audit.router)
exports_router.include_router(_incidencias.router)
exports_router.include_router(_rondines.router)
exports_router.include_router(_bajas.router)
exports_router.include_router(_empleados.router)

__all__ = ["exports_router"]
