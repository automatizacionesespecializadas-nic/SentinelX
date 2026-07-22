# 📚 CATÁLOGO EMPÍRICO DE MEJORAS · v1.0.9 → v1.0.20

**Propósito**: registro exhaustivo de toda mejora/regresión introducida entre v1.0.9 y v1.0.21 para NO recrear código si en el futuro se necesita restaurar/reintegrar alguna funcionalidad.

**Regla de uso**: si el usuario pide re-implementar cualquier feature listada aquí, **NO codificar de cero**. Recuperar el archivo del snapshot correspondiente (indicado en cada entrada) y transplantar quirúrgicamente.

**Fuente**: PRD.md (histórico Sprint 1 → Sprint 1.8) + código actual `/app/frontend/*` + artifacts históricos usuario.

---

## 🗂️ Snapshots archivados en `/app/memory/archive/`

| Snapshot | Ubicación | Contenido |
|---|---|---|
| **v1.0.21 completo (actual)** | `/app/memory/archive/v1.0.21_current/` | `backgroundTask.ts` (3021 líneas), `GuardScreen.tsx` (3123), `withSentinelXNativeFixes.js` (2705), `diagnosticsLogger.ts` (542), `diagnosticsPusher.ts` (268) |
| **v1.0.5 (S24 12h)** | Assets usuario: `backgroundTask (hoy).ts`, `GuardScreen (hoy).tsx`, `withSentinelXNativeFixes (hoy).js` | Precisión FIJA High, un solo revive, sin AlarmManager, sin voipStateReader |
| **v1.0.8 (Xiaomi 12h)** | Assets usuario: `backgroundTask (5).ts`, `GuardScreen (8).tsx`, `withSentinelXNativeFixes (8).js` | v1.0.5 + mutex `reviveInProgressRef` + retry inline 5s/10s + processExitReasonProbe + PING_HEALTH + subscribeNetInfoForFlush |

---

## 📋 TABLA MAESTRA — Todas las mejoras/regresiones por Sprint

Leyenda:
- ✅ **APORTE VÁLIDO**: preservar si se hace rollback
- ❌ **REGRESIÓN**: causa daño empírico documentado, no re-integrar
- 🟡 **NEUTRAL**: telemetría o defensivo puro, sin efecto en runtime
- 🔒 **DORMIDO**: código presente pero desactivado, rollback posible

---

### 🔖 SPRINT 1 (build 1.0.14) · Resiliencia Nativa JS

| # | Feature | Archivo | Ubicación aprox | Estado | Motivo |
|---|---|---|---|---|---|
| S1-1 | `voipStateReader` (capa nativa JS lee `voip_state.txt`) | `backgroundTask.ts` | módulos import + función `readVoipState` | ❌ REGRESIÓN | Race conditions async nativo↔JS post-VoIP. v1.0.5/1.0.8 no lo necesitaban |
| S1-2 | `isPostVoipRecoveryActive` flag | `backgroundTask.ts` | módulo interno | ❌ REGRESIÓN | Amplifica S1-1 |
| S1-3 | `restartBackgroundGpsSurgical` | `backgroundTask.ts` | export function | ❌ REGRESIÓN | Introduce path quirúrgico complejo con timeouts |
| S1-4 | `FLUSH_DEFERRED_POST_VOIP` (10s block) | `backgroundTask.ts` | flush queue | ❌ REGRESIÓN | v1.0.8 se recuperaba sola con NetInfo rising-edge |
| S1-5 | `scheduleDeferredPostVoipFlush` | `backgroundTask.ts` | función | ❌ REGRESIÓN | Refuerzo de S1-4 |
| S1-6 | `voip_state.txt` file protocol Kotlin↔JS | `withSentinelXNativeFixes.js` (VoipStateManager.kt) | inyectado Kotlin | ❌ REGRESIÓN | Contrato asíncrono con file races |

**Snapshot pre-Sprint 1 (v1.0.5)**: assets usuario `backgroundTask (hoy).ts`, `GuardScreen (hoy).tsx`.

---

### 🔖 SPRINT 1.1 (2026-07-18) · Corrección arquitectónica post-regresión

| # | Feature | Archivo | Estado | Motivo |
|---|---|---|---|---|
| S1.1-1 | Mutex `_startInFlight` en `startBackgroundGps` | `backgroundTask.ts` L~1050-1080 | 🟡 NEUTRAL | Análogo v1.0.8 `reviveInProgressRef` pero simplificado (sin Promise.race) |
| S1.1-2 | Debounce global sobre `startBackgroundGps` | `backgroundTask.ts` L~1050 | 🟡 NEUTRAL | Anti-race, defensivo |
| S1.1-3 | Eliminado `stopBackgroundGps()` legacy branch en VoIP end | `GuardScreen.tsx` | ✅ APORTE | Prevenía `sentinelx_gps_active=false` post-VoIP → watchdog Kotlin dejaba de revivir |
| S1.1-4 | `sentinelx_gps_active` como single source of truth JS↔Kotlin | `backgroundTask.ts` + `withSentinelXNativeFixes.js` | ✅ APORTE | Arquitectura correcta bidireccional |
| S1.1-5 | `withHardTimeout(5000)` sobre `startLocationUpdatesAsync` | `backgroundTask.ts` | ❌ REGRESIÓN | 97% failure rate confesado. Eliminado en Sprint 1.4 |
| S1.1-6 | `withHardTimeout(3000)` sobre `stopLocationUpdatesAsync` | `backgroundTask.ts` | 🟡 NEUTRAL | Safe, stop es idempotente |

---

### 🔖 SPRINT 2 (2026-07-18) · AlarmManager RE-INTRODUCIDO

| # | Feature | Archivo | Estado | Motivo |
|---|---|---|---|---|
| S2-1 | `SentinelXAlarmReceiver.kt` (AlarmManager 15min con circuit breaker) | `withSentinelXNativeFixes.js` (inyectado Kotlin ~L900-1050) | 🔒 DORMIDO (Sprint 1.8 T1) | Root cause bucket=5 Samsung One UI 6.1. Neutralizado, no borrado |
| S2-2 | Permisos `SCHEDULE_EXACT_ALARM` + `USE_EXACT_ALARM` en AndroidManifest | `withSentinelXNativeFixes.js` | 🔒 DORMIDO | Declarados pero sin uso activo |
| S2-3 | `scheduleNextAlarm()` desde `MainApplication.onCreate` | `withSentinelXNativeFixes.js` L467 | 🔒 DORMIDO | Comentado en Sprint 1.8 T1 |
| S2-4 | `scheduleNextAlarm()` desde `BootCompletedReceiver` | `withSentinelXNativeFixes.js` L773 | 🔒 DORMIDO | Comentado en Sprint 1.8 T1 |
| S2-5 | Self-reschedule del propio `SentinelXAlarmReceiver` | `withSentinelXNativeFixes.js` L921 | 🔒 DORMIDO | `nextDeltaMs=0L` en Sprint 1.8 T1 |
| S2-6 | Anti-Iter 21 fixes (wake lock control, exponential backoff) | `withSentinelXNativeFixes.js` (Kotlin) | 🔒 DORMIDO | Fue una corrección de Iter 21, ahora también dormido |

**Rollback rápido AlarmManager**: descomentar 3 líneas (L467, L773, L921) en `withSentinelXNativeFixes.js`. NO reimplementar.

---

### 🔖 SPRINT 1.2 (2026-07-18) · Hotfix quirúrgico

| # | Feature | Archivo | Estado | Motivo |
|---|---|---|---|---|
| S1.2-1 | Age-based UX escalation banner (rojo >12s, amarillo >3s) | `GuardScreen.tsx` L~2200 | ✅ APORTE | UI feedback útil basada en edad del último ping. NO acciona nada |
| S1.2-2 | `MY_PACKAGE_REPLACED` handler en BootReceiver | `withSentinelXNativeFixes.js` (Kotlin BootCompletedReceiver) | ✅ APORTE | Rearma FGS tras update Play Store |
| S1.2-3 | Deuda técnica documentada (POST HTTP nativo pendiente Sprint 3) | PRD.md | 🟡 NEUTRAL | Backlog |
| S1.2-4 | `HYDRATION_AGE_ESCALATION` observer `setInterval(5000)` | `GuardScreen.tsx` L510-574 (ELIMINADO Sprint 1.8 T3) | ❌ REGRESIÓN | Puro telemetry sin acción, contribuye a nandswap |

---

### 🔖 SPRINT 1.3 (2026-07-18) · GNSS Ladder + Battery Hardening + Watchdog

| # | Feature | Archivo | Estado | Motivo |
|---|---|---|---|---|
| S1.3-A1 | `ACCURACY_LADDER_STEP` (indoor→balanced, outdoor→high) | `backgroundTask.ts` L~250-350 (`getAccuracyStep`, `reportPossibleIndoorAndMaybeDegrade`, `reportHealthyPingAndMaybePromote`) | ❌ REGRESIÓN | Reintroduce reconfig del LocationTask post-VoIP → rompe inmunidad v1.0.5. Kill-switched en 1.4 vía `FEATURE_LADDER_ENABLED=false` |
| S1.3-A2 | `stepToExpoAccuracy()` mapping helper | `backgroundTask.ts` L270 | 🟡 NEUTRAL | Helper reutilizable si se restaura ladder |
| S1.3-A3 | Feature flag `FEATURE_LADDER_ENABLED` (kill-switch) | `backgroundTask.ts` | ✅ APORTE | Patrón útil para futuras features experimentales |
| S1.3-B1 | `BATTERY_OPT_PROMPT_SHOWN` con throttle | `GuardScreen.tsx` | ❌ REGRESIÓN | Throttle mal calibrado: 3 aperturas en 60s observadas en logs |
| S1.3-B2 | `BATTERY_OPT_MODAL` con OEM deep-links | `GuardScreen.tsx` + `oemBatteryHelper.ts` | ❌ REGRESIÓN | Loop UX. Usuario Cristobal abre Settings 8 veces sin resolver |
| S1.3-B3 | `oemBatteryHelper.ts` (deep-links Xiaomi/Samsung/Huawei/Oppo/Vivo) | `/app/frontend/src/gps/oemBatteryHelper.ts` | ✅ APORTE | Utilidad válida standalone. Solo el modal es problema |
| S1.3-B4 | `openBatteryOptimizationSettings()` genérico | `oemBatteryHelper.ts` | ✅ APORTE | Reutilizable |
| S1.3-B5 | `needsAutostartFlow()` detección OEM agresivo | `oemBatteryHelper.ts` | ✅ APORTE | Utilidad válida |
| S1.3-B6 | `openAutostartSettings()` deep-link autostart | `oemBatteryHelper.ts` | ✅ APORTE | Utilidad válida |
| S1.3-C1 | Watchdog Kotlin resilience (crash-safe, catch throwable) | `withSentinelXNativeFixes.js` (GpsReviverWorker.kt) | ✅ APORTE | Defensivo puro |
| S1.3-D1 | `PING_SAMPLE` telemetría accuracy_m + timestamp | `backgroundTask.ts` | 🟡 NEUTRAL | Info diagnóstica opcional |
| S1.3-D2 | `PING_HEALTH` aggregated telemetry | `backgroundTask.ts` | ✅ APORTE | Ya venía de v1.0.8. Mantener |

---

### 🔖 SPRINT 1.4 (2026-07-19) · REGRESIÓN CONTROLADA

| # | Feature | Archivo | Estado | Motivo |
|---|---|---|---|---|
| S1.4-A | Eliminar `withHardTimeout(5000)` sobre `startLocationUpdatesAsync` | `backgroundTask.ts` | ✅ APORTE | Corrige regresión S1.1-5. Restaura path v1.0.8 |
| S1.4-B | AppState listener → simple stop+start pre-1.0.10 | `GuardScreen.tsx` | ✅ APORTE | Corrige sobre-ingeniería Sprint 1.1 |
| S1.4-C | `HYDRATION_AGE_ESCALATION` → OBSERVADOR PURO (no revive) | `GuardScreen.tsx` | 🟡 NEUTRAL | Mitigación intermedia. Eliminado del todo en Sprint 1.8 T3 |
| S1.4-D | `FEATURE_LADDER_ENABLED = false` (kill-switch global) | `backgroundTask.ts` | ✅ APORTE | Neutraliza S1.3-A1 sin borrar código |
| S1.4-E | Telemetría `AUTOREVIVE_HEALTH` (success_rate métrica Six Sigma) | `backgroundTask.ts` + `GuardScreen.tsx` | 🟡 NEUTRAL | Métrica de proceso, no acciona |
| S1.4-F | Simplificar mutex `_startInFlight` (quitar Promise.race) | `backgroundTask.ts` L~1050 | ✅ APORTE | Reduce complejidad |

---

### 🔖 HOTFIX 1.4.1 (2026-07-19) · Battery banner encadena AUTOSTART

| # | Feature | Archivo | Estado | Motivo |
|---|---|---|---|---|
| H1.4.1 | `onOpenBatteryOptFromBanner` encadena `openBatteryOptimizationSettings` + `openAutostartSettings` si `needsAutostartFlow()` | `GuardScreen.tsx` | ❌ REGRESIÓN parcial | Restaura paridad con Alert.alert Iter 35+, pero el banner mismo es problema (S1.3-B2) |

---

### 🔖 SPRINT 1.5 (2026-07-19) · Balanced default + Neutralizar espurios

| # | Feature | Archivo | Estado | Motivo |
|---|---|---|---|---|
| S1.5-1 | Precisión default `LocationAccuracy.Balanced` (en lugar de High) | `backgroundTask.ts` (config FGS) | ❌ REGRESIÓN | v1.0.5/1.0.8 usaban High FIJA. Balanced puede causar GNSS lockup indoor |
| S1.5-2 | Neutralizar eventos espurios post-start (filtrar primeros N pings hasta accuracy<X) | `backgroundTask.ts` | 🟡 NEUTRAL | Defensivo, no dañino |
| S1.5-3 | Métrica v2 `AUTOREVIVE_HEALTH` refinada | `backgroundTask.ts` | 🟡 NEUTRAL | Refinamiento S1.4-E |

---

### 🔖 SPRINT 1.6 (2026-07-19) · Banner Samsung + err.name/message

| # | Feature | Archivo | Estado | Motivo |
|---|---|---|---|---|
| S1.6-1 | Banner rojo condicional Samsung (`brand === "samsung"` + battery denied) | `GuardScreen.tsx` | ❌ REGRESIÓN parcial | Mismo problema loop UX del modal (S1.3-B2) |
| S1.6-2 | Captura `err.name` + `err.message` en catch de `HYDRATION_AUTOREVIVE` | `GuardScreen.tsx` (catch blocks wake_zombie_simple + appstate_fgs_dead) | ✅ APORTE | Telemetría forense valiosa. Permitió Sprint 1.7 |

---

### 🔖 SPRINT 1.7 (2026-07-21) · Restauración v1.0.9 + Session-bleed fix

| # | Feature | Archivo | Estado | Motivo |
|---|---|---|---|---|
| **S1.7-P0.1** | Eliminar `revive-fgs-2` inline retry | `GuardScreen.tsx` L~1105 | ✅ APORTE | Restaura patrón v1.0.9 (un solo intento). Corrige 15 excepciones/10s |
| **S1.7-P0.2** | Gate de permisos pre-revive (`getBackgroundPermissionsAsync`) | `GuardScreen.tsx` L~1000 + L~1117 | ✅ APORTE CRÍTICO | Detecta `permission_revoked` post-upgrade Samsung. Emite 1 solo evento, no retry loop |
| **S1.7-P0.3** | Session boundary cut en `diagnosticsPusher.startPusher` (`resetLog()` al cambiar session_id) | `diagnosticsPusher.ts` L~198 | ✅ APORTE CRÍTICO | Elimina session-bleed en logs GPS del super_admin |

---

### 🔖 SPRINT 1.8 v4 (2026-07-21) · vs Samsung One UI 6.1

| # | Feature | Archivo | Estado | Motivo |
|---|---|---|---|---|
| **S1.8-T1a** | Neutralizar `scheduleNextAlarm` en `MainApplication.onCreate` | `withSentinelXNativeFixes.js` L467 | ⚠️ INEFICAZ (evidencia empírica log Cristobal) | El AlarmManager estaba dormido pero el kill sigue ocurriendo |
| **S1.8-T1b** | Neutralizar `scheduleNextAlarm` en `BootCompletedReceiver` | `withSentinelXNativeFixes.js` L773 | ⚠️ INEFICAZ | Idem |
| **S1.8-T1c** | Self-reschedule `nextDeltaMs=0L` en `SentinelXAlarmReceiver` | `withSentinelXNativeFixes.js` L921 | ⚠️ INEFICAZ | Idem |
| **S1.8-T1d** | `WorkManager.pruneWork()` en `scheduleImmediate` + `scheduleNext` | `withSentinelXNativeFixes.js` (GpsReviverWorker) | 🟡 NEUTRAL | Defensivo, no dañino |
| **S1.8-T1e** | `safeDelayMs=max(delayMs, 180_000)` en `scheduleNext` | `withSentinelXNativeFixes.js` | ⚠️ INEFICAZ | Idea correcta pero insuficiente |
| **S1.8-T1f** | `BackoffPolicy.LINEAR` con 60s inicial en `scheduleNext` | `withSentinelXNativeFixes.js` | 🟡 NEUTRAL | Defensivo |
| **S1.8-T2a** | `STATIC_HB_MS = 3-5min → 90s` (backgroundTask.ts + GuardScreen.tsx) | ambos archivos L117/L1435 | ⚠️ INCIERTO | No verificado empíricamente. Aumenta wake-ups |
| **S1.8-T3** | Eliminar `HYDRATION_AGE_ESCALATION` observer setInterval(5000) | `GuardScreen.tsx` L510-574 | ✅ APORTE | Reduce footprint. Sin efecto negativo comprobado |

---

## 🎯 ARCHIVOS PERIFÉRICOS CREADOS/MODIFICADOS

| Archivo | Sprint origen | Estado | Motivo |
|---|---|---|---|
| `/app/frontend/src/gps/diagnosticsLogger.ts` | Base + Sprint 1.7 P0.3 | ✅ MANTENER | Sesión-safe ring buffer con AsyncStorage. Sin regresión |
| `/app/frontend/src/gps/diagnosticsPusher.ts` | Base + Sprint 1.7 P0.3 | ✅ MANTENER | Session cut aplicado |
| `/app/frontend/src/gps/oemBatteryHelper.ts` | Sprint 1.3 Fase B | ✅ MANTENER | Utilidades OEM standalone válidas |
| `/app/frontend/src/gps/useDiagnosticsSession.ts` | Base | ✅ MANTENER | Hook standard |
| `/app/frontend/src/gps/voipStateReader.ts` | Sprint 1 | ❌ ELIMINAR en rollback | Regresión S1-1 |
| `/app/frontend/src/gps/batteryOptGate.ts` | Sprint 1.3 Fase B | 🟡 NEUTRAL | Utilidad, revisar en rollback |

---

## 🔄 ESTRATEGIA DE ROLLBACK (si el usuario autoriza)

**Rollback quirúrgico a v1.0.8 con selectivos**:

1. **Base v1.0.8** — restaurar 3 archivos completos desde assets usuario:
   - `backgroundTask (5).ts` → `/app/frontend/src/gps/backgroundTask.ts`
   - `GuardScreen (8).tsx` → `/app/frontend/src/components/GuardScreen.tsx`
   - `withSentinelXNativeFixes (8).js` → `/app/frontend/plugins/withSentinelXNativeFixes.js`

2. **Aditivos válidos a transplantar sobre v1.0.8 (SIN recrear código, solo copiar bloque)**:
   - `S1.7-P0.2` (Gate permisos pre-revive) — desde `/app/memory/archive/v1.0.21_current/GuardScreen.tsx` L1000 + L1117
   - `S1.7-P0.3` (Session boundary cut) — desde `/app/memory/archive/v1.0.21_current/diagnosticsPusher.ts` L~198
   - `S1.3-B3/B4/B5/B6` (utilidades OEM en `oemBatteryHelper.ts`) — mantener el archivo completo si v1.0.8 no lo tenía
   - `S1.2-1` (Age-based UX banner) — opcional, transplantar solo el JSX del banner (no observer)

3. **Preservar** — mantener sin cambios:
   - `diagnosticsLogger.ts` (v1.0.21 tiene ring buffer con AsyncStorage, mejorado)
   - `diagnosticsPusher.ts` (con Sprint 1.7 P0.3)
   - `useDiagnosticsSession.ts`
   - `oemBatteryHelper.ts`

4. **Eliminar** completamente:
   - `voipStateReader.ts` (regresión S1-1)
   - Cualquier import de `voip_state.txt` en Kotlin (Sprint 1)

---

## 📌 REGLAS DE USO DE ESTE CATÁLOGO

1. **Si el usuario pide una feature ya listada**: consultar este archivo primero. Recuperar del snapshot (`archive/v1.0.21_current/` o assets usuario) con `search_replace` o `Python` para transplante quirúrgico. **NO codificar de cero**.

2. **Si el usuario pide una feature nueva**: agregar entrada en este catálogo ANTES de implementar (con estado "EN DESARROLLO"), y actualizar tras field-test.

3. **Ningún archivo activo debe re-crear código de este catálogo sin consultar primero**.

4. **Antes de cualquier rollback**: hacer `cp -r /app/frontend/src /app/memory/archive/v1.0.XX_pre_rollback/` para preservar estado anterior.

---

## 📊 RESUMEN CUANTITATIVO

- **Total mejoras/regresiones catalogadas**: 45+
- **✅ APORTES VÁLIDOS**: 18 (preservar en rollback)
- **❌ REGRESIONES**: 15 (eliminar en rollback)
- **🟡 NEUTRALES**: 8 (mantener sin riesgo)
- **🔒 DORMIDAS**: 6 (código presente, desactivado)
- **⚠️ INEFICACES**: 5 (Sprint 1.8, no verificadas empíricamente)

---

**Última actualización**: 2026-07-22 tras evidencia empírica log Cristobal (Xiaomi v1.0.8 → v1.0.21 = regresión confirmada).
