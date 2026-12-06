# SentinelX — PRD (resumen vivo)

## Qué es
App Expo/React Native + FastAPI/MongoDB para operación de guardias de seguridad: GPS, pánico, bitácora, turnos, monitoreo centralizado y módulo AVS IA (cámaras vehiculares Streamax AD Plus vía JT/T 808/1078).

## Alcance del módulo AVS IA (prioridad actual)
1. Identificar cada cámara de forma persistente (ICCID 20 dígitos obtenido vía 0x0107).
2. Guardar GPS, telemetría y alertas sin duplicados.
3. Mostrar alertas claras en el panel de monitoreo (DMS/ADAS/FR cuando podamos decodificar).
4. Video en vivo vía ZLMediaKit (requiere soporte JT/T 1078 en el ingest).
5. Audio bidireccional (talkback) — requiere firmware que soporte 0x9101 data_type=2 y bridge WHIP→JT1078.
6. Horas en zona horaria del tenant (`empresa.timezone`).
7. UX jerárquica cámaras → contador → alertas → video en página dedicada.

## Arquitectura
- HTTP FastAPI: Railway "SentinelX Backend" — `AVS_IA_ENABLED=true`, `AVS_IA_TCP_ENABLED=false`, `AVS_IA_USE_PENDING_QUEUE=true`.
- TCP standalone JT/T 808: Railway "AVS-IA-TCP", escucha `6015` interno, proxy `iriguchi.proxy.rlwy.net:20541`.
- MongoDB compartido vía `mongo_config.resolve_mongo_client()` / `get_db_name()`.
- Comandos server→cámara se encolan en `avs_ia_commands_pending`; el standalone despacha.

## Estado
- ✅ Identidad (v4.8-retry-until-canonical): writer re-intenta lookup cuando el id previo es `unknown-*`, rebind de `active_connections` al ICCID. Confirmado en traces reales.
- ✅ Timezone en `/alerts` y `/terminals`: datetimes serializados con UTC explícito.
- ✅ Tracking de ACKs del DVR (0x0001) → colección `avs_ia_dvr_responses`.
- ✅ Endpoint de diagnóstico `/api/avs-ia/debug/video-pipeline/{terminal_id}`.
- ⚠️ Video: pendiente verificar que ZLM soporta JT/T 1078 ingest; el diagnóstico lo indicará.
- ⚠️ Audio/talkback: pendiente verificar soporte firmware + ruta WHIP real en ZLM.

## No tocar
- Variables env de Expo (`EXPO_PACKAGER_PROXY_URL`, `EXPO_PACKAGER_HOSTNAME`).
- `metro.config.js`.
- URLs/puertos hardcodeados en código.
- Funcionalidades fuera de AVS IA.
