# Railway Procfile — override DEFINITIVO del start command.
#
# Si Railway tiene configurado un "Custom Start Command" en el dashboard
# (p.ej. con --workers 4 o con WEB_CONCURRENCY=4), ese comando TOMA
# PRECEDENCIA sobre este Procfile. Para asegurar que gane --workers 1
# hay que:
#   1) Dejar el campo "Custom Start Command" VACÍO en Railway dashboard
#      (Service → Settings → Deploy → Custom Start Command).
#   2) Procfile será usado automáticamente por nixpacks.
#
# Por qué --workers 1:
#   avs_ia_server.py abre un TCP listener (JT/T 808) en puerto 6015
#   dentro del lifespan de FastAPI. Con multi-worker todos los procesos
#   intentan bindear el mismo puerto → errno 98 → crash del contenedor.
#   Además, `active_connections` (map terminal_id → socket) vive en
#   memoria del proceso, así que un REST /stream/start cae en cualquier
#   worker y podría no encontrar la conexión. Con 1 worker todo esto
#   desaparece. Para escalar, se suben REPLICAS en Railway (no workers).
web: uvicorn server:app --host 0.0.0.0 --port $PORT --app-dir backend --workers 1
