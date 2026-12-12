# AVS-IA FTP Gateway (VPS)

Este servicio es un puente FTP aislado para las cámaras Streamax. No accede
directamente a MongoDB ni a S3: valida usuarios y entrega archivos al backend
SentinelX por HTTPS. El backend aplica la jerarquía tenant/empresa y escribe
los objetos en el bucket S3 ya configurado.

## Requisitos de red

- VPS con IPv4 pública fija o DNS que apunte a esa IP.
- Abrir TCP 21 y TCP 30000-30020 en firewall del proveedor y del sistema.
- Configurar `FTP_PASSIVE_ADDRESS` con la IP pública del VPS.
- Mantener persistente el directorio `ftp-data` para que archivos que no
  pudieron reenviarse al backend no se pierdan.

Railway no es el destino recomendado para este FTP porque el modo pasivo
necesita un rango de puertos de datos además del puerto de control.

## Configuración

1. Copiar este directorio a un VPS con Docker y Docker Compose.
2. Crear un archivo `.env` local (no subirlo a Git) con:

```dotenv
FTP_PASSIVE_ADDRESS=IP_PUBLICA_DEL_VPS
AVS_IA_INGEST_URL=https://sentinelx-backend-prod.up.railway.app/api/avs-ia/ftp-ingest
AVS_IA_INGEST_AUTH_URL=https://sentinelx-backend-prod.up.railway.app/api/avs-ia/ftp-auth
AVS_IA_INGEST_TOKEN=EL_MISMO_SECRETO_CONFIGURADO_EN_RAILWAY
```

3. Configurar el mismo valor secreto `AVS_IA_INGEST_TOKEN` en las variables
   del servicio SentinelX Backend en Railway.
4. Ejecutar `docker compose up -d --build`.

## Cuenta FTP por cámara

En SentinelX, primero se asigna el terminal a tenant y empresa operativa.
Después se solicita una contraseña FTP exclusiva para ese terminal. El usuario
FTP es el terminal ID y la contraseña se muestra una sola vez.

## Ruta remota requerida

El backend solo acepta esta ruta, relativa al directorio FTP del usuario:

```text
{tenant_id}/{empresa_id}/AVS_IA/{terminal_id}/{YYYY-MM-DD}/{alert_id}/foto.jpg
{tenant_id}/{empresa_id}/AVS_IA/{terminal_id}/{YYYY-MM-DD}/{alert_id}/video_antes.mp4
{tenant_id}/{empresa_id}/AVS_IA/{terminal_id}/{YYYY-MM-DD}/{alert_id}/video_despues.mp4
{tenant_id}/{empresa_id}/AVS_IA/{terminal_id}/{YYYY-MM-DD}/{alert_id}/video_completo.mp4
```

El backend valida que terminal, tenant, empresa y alerta coincidan antes de
aceptar el archivo. El receptor no puede elegir ni cambiar la ruta S3 final.

## Seguridad

El FTP estándar transmite credenciales sin cifrado. Usar contraseñas aleatorias
exclusivas por terminal, mantener cerrados todos los puertos no indicados y
restringir el acceso administrativo al VPS. Si el firmware permite FTPS
explícito, se debe habilitar TLS antes de producción; no asumir compatibilidad
sin comprobarla en el menú FTP del Streamax.

Los archivos que el backend rechace o no pueda recibir permanecen en el
volumen local y se registran en logs; no se eliminan automáticamente.
