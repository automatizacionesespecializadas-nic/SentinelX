# SentinelX DVR / AVS-IA — Baseline estable

Fecha de corte: 2026-12-15  
Rama: `fix/iccid-identity-guard-20261214`

## Estado funcional que se debe preservar

El usuario reporta que, tras las últimas correcciones, el video en vivo mejoró considerablemente y el audio bidireccional fue recuperado. Las fotografías de eventos y la generación/reproducción de videos de eventos ya estaban funcionando y no deben degradarse.

Esta versión queda registrada como punto de partida para todo cambio posterior. No reemplazarla por cambios experimentales ni reintroducir regresiones.

## Revisión de código y despliegue

### Frontend — AVS-IA / vista de streaming

- Archivo de streaming: `frontend/src/components/AvsIaStreamView.tsx`
- Commit actual: `9a4dc14fb1e6adc1348d12f2aa931ac25ecee208`
- Mensaje: `fix: recover stalled live FLV without touching duplex audio`
- Railway deployment: `2f75b2df-54bb-499e-b6b4-78b68a33994f`
- Estado consultado en Railway: `SUCCESS`
- Rama: `fix/iccid-identity-guard-20261214`

El cambio añade recuperación acotada cuando HTTP-FLV deja de avanzar: detecta 7 segundos sin progreso, intenta hasta cuatro recuperaciones y reinicia el contador tras 30 segundos de reproducción estable. La recuperación opera solo sobre el reproductor de video FLV y limpia sus temporizadores/listeners al desmontar.

### Respaldo previo al último cambio

- Archivo: `backup/AvsIaStreamView-before-live-stall-watchdog-20261215.tsx`
- Commit: `9ec9dec524367a31bfe6455c1593bb4669e025ec`

### Audio bidireccional

- La base de código previa al watchdog de video fue `b541a953f0797e5a69a934a02b23b2b3a8688a17`.
- El último cambio de video conserva el bloque de audio presente en esa versión; no lo modifica.
- Se verificó en el archivo resultante que el ajuste de ganancia `const amplified = sample * 2.0` permanece.
- No modificar micrófono, selección de dispositivo, WebSocket de talkback, decodificación/retorno PCMA ni controles de intercom al trabajar el buffer de video, salvo solicitud explícita y con pruebas aisladas.

### LKM

- Servicio Railway: `lkm`
- Último deployment consultado: `98339376-1b53-4629-9456-b5b43b2842d6`
- Estado: `SUCCESS`
- Commit: `e823e36f6615c3021617ac104063b35bd377940f`
- No se modificó LKM en la última corrección de buffer. Mantenerlo intacto salvo evidencia concreta y autorización/cambio estrictamente necesario.

## Funcionalidades protegidas

1. Video en vivo CH1 y CH2.
2. Audio bidireccional PC ↔ DVR.
3. Escucha/retorno de audio DVR → PC, cuando esté habilitado por el flujo.
4. Fotografías de eventos.
5. Solicitud, generación, almacenamiento y reproducción de videos de eventos.
6. Identidad y registro de DVR/SIM ya consolidados; no introducir cambios en esa lógica como efecto colateral de una corrección multimedia.

## Protocolo obligatorio para cambios futuros

1. Tomar este documento y el commit frontend `9a4dc14fb1e6adc1348d12f2aa931ac25ecee208` como referencia inicial.
2. Antes de editar, identificar el archivo y el subsistema exactos; crear backup verificable.
3. Cambios mínimos y aislados. No refactorizar audio, evidencia de eventos, backend, identidad ni LKM para resolver un problema de buffer frontend.
4. Comparar el diff y comprobar explícitamente que los bloques protegidos no cambiaron.
5. Desplegar primero el servicio afectado; exigir Railway `SUCCESS` antes de solicitar pruebas.
6. Prueba de aceptación multimedia:
   - CH1 en vivo durante al menos 120 segundos.
   - CH2 en vivo durante al menos 120 segundos.
   - Audio bidireccional comprobado en ambos sentidos.
   - Verificar fotografía de evento y video de evento almacenado/reproducible.
7. No declarar resuelto ni estable un punto que no haya pasado las pruebas correspondientes. Registrar cualquier resultado aún pendiente como pendiente, no como aprobado.
8. Si una corrección degrada una funcionalidad protegida, revertir únicamente el cambio causante usando el backup/commit conocido; no acumular parches compensatorios.

## Alcance y limitación de esta baseline

El deployment frontend está confirmado como `SUCCESS`. Esto confirma publicación, no una prueba automatizada de reproducción real durante 120 segundos. El usuario ha informado una mejora considerable y recuperación del audio; las pruebas de aceptación completas de CH1/CH2 y audio deben seguir siendo el criterio para certificar estabilidad.
