# SentinelX — Guía de deployment a Railway

Esta guía resume los cambios de Iter 56 y cómo desplegar la app en Railway.

## Variables de entorno

### Backend (Railway → Service → Variables)

| Variable | Valor en Railway | Valor en Emergent (preview) | Obligatoria |
|----------|------------------|------------------------------|-------------|
| `MONGO_URL` | `mongodb://mongo:PASS@mongodb.railway.internal:27017` | (gestionada Emergent, no tocar) | ✅ en Railway |
| `MONGO_PUBLIC_URL` | `mongodb://mongo:PASS@nozomi.proxy.rlwy.net:XXXXX` | ← **misma que Railway** | Fallback / preview |
| `DB_NAME` | `SentinelX` | (gestionada Emergent) | ✅ |
| `RAILWAY_DB_NAME` | (opcional, sobre-escribe DB_NAME) | `SentinelX` | En preview |
| `JWT_SECRET_KEY` | tu valor real (no el placeholder) | copiado desde panel Emergent | ✅ |
| `BACKUP_ENC_KEY` | tu valor | ídem | ✅ |
| `GDRIVE_FOLDER_ID` | tu ID real | ídem | ✅ (si usas backups a Drive) |
| `GDRIVE_OAUTH_TOKEN_B64` | tu token base64 | ídem | ✅ (si usas backups a Drive) |
| `SUPER_ADMIN_EMAIL` | tu email de super_admin | ídem | ✅ (seed inicial) |
| `SUPER_ADMIN_PASSWORD` | tu password seed | ídem | ✅ (seed inicial) |
| `ACCESS_TOKEN_EXPIRE_MINUTES` | `60` | ídem | ✅ |
| `JWT_ALGORITHM` | `HS256` | ídem | ✅ |

### Frontend (Railway → Service → Variables)

| Variable | Valor |
|----------|-------|
| `EXPO_PUBLIC_API_URL` | `https://sentinelx-backend-prod.up.railway.app` |
| `EXPO_PUBLIC_BACKEND_URL` | `https://sentinelx-backend-prod.up.railway.app` |

## Lógica de fallback de MongoDB

Ver `backend/mongo_config.py`. Comportamiento:

1. Si `MONGO_PUBLIC_URL` está definida → usar esa (override universal)
2. Si no → usar `MONGO_URL` (comportamiento clásico)
3. Si la conexión primaria falla y hay una pública definida → fallback automático

**En Railway prod:** `MONGO_URL` interna es la primaria (rápida, sin costo). `MONGO_PUBLIC_URL` fallback si la red interna falla.

**En Emergent preview:** `MONGO_PUBLIC_URL` es la primaria (porque desde Emergent no se puede alcanzar la red privada de Railway).

## Scripts de migración

Todos corren desde `backend/scripts/`.

### 1. Copia completa Atlas → Railway

```bash
cd /app/backend
SRC_MONGO_URL="mongodb+srv://ATLAS_USER:PASS@..." \
SRC_DB_NAME="sentinel-mobile-1" \
DST_MONGO_URL="mongodb://mongo:PASS@nozomi.proxy.rlwy.net:XXXXX" \
DST_DB_NAME="SentinelX" \
python scripts/copy_atlas_to_railway.py --drop
```

Flags útiles:
- `--drop`: borra colecciones destino antes de restaurar
- `--collections=usuarios,empresas`: solo esas colecciones
- `--dry-run`: solo dump, no restaura (para inspeccionar)
- `--keep-dump`: no limpia el dump al terminar

### 2. Validar integridad post-migración

```bash
SRC_MONGO_URL="mongodb+srv://ATLAS..." SRC_DB_NAME=sentinel-mobile-1 \
DST_MONGO_URL="mongodb://mongo:PASS@..." DST_DB_NAME=SentinelX \
python scripts/validate_db_migration.py --mode spot --sample-size 50
```

Modos:
- `quick`: solo conteos e índices (~segundos)
- `spot`: quick + muestreo de N docs por colección (minutos)
- `full`: compara TODOS los _id (horas en BDs grandes)

Exit code `0` = OK, `1` = diferencias detectadas.

## Despliegue en Railway

### Backend

1. Conectar repo GitHub → Railway (descarga el código desde "Save to GitHub" en Emergent).
2. Crear servicio Python (auto-detect de `backend/requirements.txt`).
3. Start command: `uvicorn server:app --host 0.0.0.0 --port $PORT --app-dir backend`
4. Configurar variables (ver tabla arriba).
5. Deploy.

### MongoDB

1. Añadir `MongoDB` desde Railway templates.
2. Usar su `MONGO_URL` privado en el servicio backend.
3. Exponer public proxy si vas a conectar desde Emergent/local.

### Frontend (Expo)

El frontend se sigue publicando desde Emergent → "Publish to App Store / Play Store". La única diferencia: en el panel de Deployment, pon el `EXPO_PUBLIC_API_URL` apuntando al backend de Railway.
