# Fase 2 completada — Storage S3 (Tigris/Railway)

## Lo que se hizo

### Backend
- **`backend/storage_service.py`** (nuevo) — cliente boto3 S3-compatible con:
  - Endpoint custom (Tigris `t3.storageapi.dev`)
  - Helpers de key por tipo: `key_for_empresa_logo`, `key_for_cliente_logo`,
    `key_for_empleado_foto`, `key_for_rondin_foto`, `key_for_bitacora_foto`,
    `key_for_incidencia_foto`, `key_for_attendance_selfie`
  - `put_bytes`, `put_base64`, `delete`, `presigned_get_url`, `head`
  - Soporte `dry_run=True` para simular sin tocar S3

- **`backend/storage_routes.py`** (nuevo) — 4 endpoints bajo `/api/v1/files`:
  - `POST /upload-base64` (JSON body)
  - `POST /upload` (multipart form)
  - `GET /presigned?key=…&expires=3600`
  - `DELETE /object?key=…`

- **`backend/server.py`** — registra el router de storage

### Scripts
- **`backend/scripts/migrate_base64_to_s3.py`** — migra campos base64 de 6
  colecciones (empresas, clientes, usuarios, bitacora, rondines, incidencias)
  al bucket + actualiza doc con URL
- **`backend/scripts/cleanup_migrated_base64.py`** — paso 2 opcional:
  borra `*_base64` donde ya exista el `*_url` correspondiente

### Estado actual del bucket + MongoDB
Corrida real completada con `--keep-base64`:

| Colección | Scanned | Uploaded | Bytes |
|-----------|---------|----------|-------|
| empresas | 0 | 0 | 0 |
| clientes | 0 | 0 | 0 |
| usuarios | 0 | 0 | 0 |
| **bitacora** | **192** | **75** | **3.69 MB** |
| rondines | 0 | 0 | 0 |
| incidencias | 0 | 0 | 0 |

- 75 docs de `bitacora` tienen ahora `evidencia_url` apuntando al bucket
- `evidencia_base64` sigue presente como backup (puedes limpiarlos cuando quieras con `cleanup_migrated_base64.py`)
- Los 117 restantes son docs con `evidencia_base64: null` (nunca tuvieron foto)

## Estructura de carpetas en el bucket

```
SentinelX/
├── {empresa_id}/
│   ├── logos/
│   │   └── logo.jpg
│   └── {cliente_id}/
│       ├── logos/
│       │   └── logo.jpg
│       ├── empleados/
│       │   └── {empleado_id}/
│       │       ├── profile.jpg
│       │       ├── daem.jpg
│       │       ├── acreditacion.jpg
│       │       └── attendance/
│       │           └── {session_id}.jpg
│       └── objetivos/
│           └── {objetivo_id}/
│               └── {asignacion_id}/
│                   ├── rondines/{rondin_id}/{foto_id}.jpg
│                   ├── bitacoras/{bitacora_id}/{foto_id}.jpg
│                   └── incidencias/{incidencia_id}/{foto_id}.jpg
```

## ⚠️ Acceso al bucket

El bucket **está configurado como PRIVADO** por defecto. Las URLs directas
devuelven HTTP 403. Dos caminos:

### Opción A — Hacer bucket público (más simple)
En el panel de Tigris:
  1. Entra al bucket `neat-holster-2sjti-yx7eg0`
  2. Settings → Public Access → enable
  3. Las URLs directas (que ya están en MongoDB) funcionarán

### Opción B — URLs firmadas (más seguro, recomendado para fotos de guardias)
El frontend usa `GET /api/v1/files/presigned?key=…` para generar URL temporal
de 1h. Requiere cambio en frontend: en vez de `<Image src={url}>`, primero
hacer fetch del endpoint presigned.

**Verificado**: `storage_service.presigned_get_url(key)` funciona correctamente
(ya probado — descarga la imagen con HTTP 200).

## Secret rotation JWT (tu tarea)

En el panel de **Railway** (no en Emergent):
1. Services → Backend → Variables
2. `JWT_SECRET_KEY` → cambia `sentinelx-dev-secret-change-in-production-2026`
   por un valor aleatorio fuerte (usa `openssl rand -hex 32`)
3. Redeploy

## Deshabilitar Atlas en código

**No hay código hardcoded a Atlas.** Los URIs de Atlas están cifrados dentro
de la colección `backup_targets`. Para "deshabilitar Atlas":
1. Desde la UI del admin (Backups Manager): soft-delete los targets viejos
   que apunten a Atlas
2. Crea un target nuevo apuntando a Railway (`MONGO_PUBLIC_URL`)
3. Actualmente hay 2 targets activos: `sentinelx` y `tdc` — revísalos y
   actualízalos si siguen apuntando a Atlas
