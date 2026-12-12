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
2. Generar un secreto fuerte, por ejemplo con `openssl rand -hex 32`.
3. Configurar ese mismo valor como `AVS_IA_INGEST_TOKEN` en:
   - Variables del servicio **SentinelX Backend** en Railway.
   - Archivo `.env` local del VPS.
4. Crear el archivo `.env` en el VPS (no subirlo a Git):

```dotenv
FTP_PASSIVE_ADDRESS=IP_PUBLICA_DEL_VPS
AVS_IA_INGEST_URL=https://sentinelx-backend-prod.up.railway.app/api/avs-ia/ftp-ingest
AVS_IA_INGEST_AUTH_URL=https://sentinelx-backend-prod.up.railway.app/api/avs-ia/ftp-auth
AVS_IA_INGEST_TOKEN=EL_SECRETO_GENERADO_EN_EL_PASO_2
```

5. En **SentinelX AVS-IA-TCP** en Railway, configurar:
   - `AVS_IA_FTP_HOST`: DNS o IP pública fija del VPS.
   - `AVS_IA_FTP_PORT`: `21`.
   - Confirmar que `JWT_SECRET_KEY` sea exactamente el mismo valor que usa
     SentinelX Backend; el servicio TCP lo necesita para descifrar las
     credenciales FTP por terminal.
6. Abrir en el firewall del VPS TCP 21 y TCP 30000-30020.
7. Ejecutar `docker compose up -d --build`.

## Cuenta FTP por cámara

En SentinelX, primero se asigna el terminal a tenant y empresa operativa.
Después se solicita una contraseña FTP exclusiva para ese terminal. El usuario
FTP es el terminal ID y la contraseña se muestra una sola vez.

### Asignar el terminal y generar sus credenciales

Primero se asigna el terminal. Para un administrador de tenant, el backend
toma el tenant del JWT y el cuerpo contiene el ID de la empresa operativa:

```http
PUT /api/avs-ia/terminals/{terminal_id}/assignment
Content-Type: application/json

{"empresa_id":"ID_EMPRESA_OPERATIVA"}
```

El primer vínculo de un terminal a un tenant lo debe realizar un
`super_admin`, enviando ambos IDs:

```json
{"tenant_id":"ID_TENANT","empresa_id":"ID_EMPRESA_OPERATIVA"}
```

Después se generan las credenciales FTP individuales:

```http
POST /api/avs-ia/terminals/{terminal_id}/ftp-credentials
```

La respuesta contiene `ftp_username` y `ftp_password`. La contraseña se
muestra una sola vez; queda almacenada cifrada y con hash de verificación.
Use esos valores en la configuración FTP de la Streamax.

Nota: el catálogo de empresas operativas debe proporcionar el ID que se envía
como `empresa_id`. La estructura actual de SentinelX ya tiene el tenant
(`empresas.id`), pero no expone todavía un catálogo universal de empresas
hijas para AVS-IA.

## Ruta remota requerida

El comando JT/T 1078 0x9206 envía al terminal la ruta remota de una carpeta.
Para el clip del evento, el terminal sube el archivo dentro de:

```text
{tenant_id}/{empresa_id}/AVS_IA/{terminal_id}/{YYYY-MM-DD}/{alert_id}/video_completo/{archivo-generado-por-la-camara}
```

El gateway normaliza el nombre generado por el equipo y convierte AVI/WMV u
otros formatos reconocidos a MP4 con FFmpeg cuando sea necesario. El backend
guarda el objeto con esta clave final exacta:

```text
SentinelX/{tenant_id}/{empresa_id}/AVS_IA/{terminal_id}/{YYYY-MM-DD}/{alert_id}/video_completo.mp4
```

También se admiten carpetas remotas `foto`, `video_antes` y `video_despues`
para normalizar esos slots. El backend valida que usuario FTP, terminal,
tenant, empresa y alerta coincidan antes de aceptar el archivo. El receptor
no puede elegir ni cambiar la ruta S3 final.

## Seguridad

El FTP estándar transmite credenciales sin cifrado. Usar contraseñas aleatorias
exclusivas por terminal, mantener cerrados todos los puertos no indicados y
restringir el acceso administrativo al VPS. Si el firmware permite FTPS
explícito, se debe habilitar TLS antes de producción; no asumir compatibilidad
sin comprobarla en el menú FTP del Streamax.

Los archivos que el backend rechace o no pueda recibir permanecen en el
volumen local y se registran en logs; al reiniciar el gateway se reintentan
automáticamente antes de aceptar nuevas conexiones.
