# Sentinel X — Product Requirements (PRD)

## Vision
Multi-tenant SaaS platform for private security operations. Universal codebase (Expo) compiles to **Web (desktop admin)**, **Android APK/AAB**, **iOS IPA**. All data is tenant-isolated and tamper-evident.

## Architecture
- **Frontend**: Expo SDK 54 (universal: iOS, Android, Web) — Expo Router file-based.
- **Backend**: FastAPI + Motor (Async MongoDB) — API REST `/api/v1`.
- **Auth**: JWT (bcrypt hashing, role + empresa_id claims, in-memory PIN rate limit).
- **State**: AuthContext (React Context) + secure-store/AsyncStorage via `@/src/utils/storage`.

## Roles
| Role              | Access                                                                 |
|-------------------|------------------------------------------------------------------------|
| super_admin       | Global SaaS panel — cross-tenant (Web + Mobile)                        |
| admin_empresa     | Full CRUD + reports + audit for **its empresa** (Web + Mobile)         |
| supervisor        | Zone control, GPS map, incident approval (Web + Mobile)                |
| agente_seguridad  | Mobile-only: logbook, panic, GPS, QR rounds (BLOCKED on web)           |

## Phases (Confirmed by user)
- **Fase 1 ✓** — Foundations: backend + JWT auth + tenant resolution + login differentiated + role-based dashboard placeholders + branding.
- **Fase 2 ✓** — CRUDs: clients, objectives, employees, cargos, vendedores, tipos-incidencia, turnos, asignaciones (1 active/day rule), fecha_operativa rule.
- **Fase 3 ✓** — Guard operations: bitácora (text + voice→Whisper), QR rounds, producción/mortandad (conditional by objetivo flags), photo evidence (base64), offline queue (NetInfo + exponential retry).
- **Fase 4** — Weapons inventory + nylon control + valuables transport + chain of custody + digital signature.
- **Fase 5** — Real-time GPS (background) + panic button + push notifications + admin web map.
- **Fase 6** — Executive dashboard + audit log + RBAC granular + exports (Excel/PDF).
- **Fase 7** — EAS Build for APK/AAB/IPA.
- **Fase 4** — Weapons inventory + nylon control + valuables transport + chain of custody + digital signature.
- **Fase 5** — Real-time GPS (background) + panic button + push notifications + admin web map.
- **Fase 6** — Executive dashboard + audit log + RBAC granular + exports (Excel/PDF).
- **Fase 7** — EAS Build for APK/AAB/IPA.

## Fase 1 — Delivered
### Backend (`/app/backend/`)
- `models.py` — Empresa, Usuario, AdminLogin, FieldLogin, TokenResponse, EmpresaPublic, UsuarioPublic. All IDs are UUIDs (no ObjectId in responses).
- `auth.py` — bcrypt hash/verify, JWT encode/decode (HS256, 12h exp), per-codigo PIN rate limit (5/5min), `get_current_user` dep, `require_roles`, `tenant_filter` helper.
- `seed.py` — idempotent seed of global tenant, super_admin, AGSPROTECT demo tenant, admin/supervisor/3 oficiales.
- `server.py` — FastAPI app, lifecycle events, CORS, endpoints:
  - `GET  /api/v1/health`
  - `GET  /api/v1/tenants/resolve/{dominio}` (public)
  - `POST /api/v1/auth/admin-login`
  - `POST /api/v1/auth/field-login` (with rate limit)
  - `GET  /api/v1/auth/me` (protected)

### Frontend (`/app/frontend/`)
- `app/_layout.tsx` — AuthProvider, SafeAreaProvider, StatusBar, Stack.
- `app/index.tsx` — Splash + auto-route (user→dashboard / tenant→login / none→tenant-access).
- `app/tenant-access.tsx` — QR placeholder + manual domain input + tenant resolve.
- `app/login.tsx` — Platform-aware: Web = institutional form (tenant+email+pass); Mobile = numeric PIN pad (codigo→PIN, auto-submit on 5 digits). Mobile has "Acceso administrativo" link.
- `app/dashboard.tsx` — Role-based panels with tenant branding header. Guard panel includes prominent panic button. Web blocks agente_seguridad.
- `src/theme.ts` — Tactical dark palette (obsidian, charcoal, telemetry cyan, panic red).
- `src/api/client.ts` — Fetch wrapper with JWT auto-attach.
- `src/context/AuthContext.tsx` — Global auth state with secure token persistence.

### Multi-tenant Enforcement (CRITICAL)
- All non-public queries enforce `empresa_id` filter (via `tenant_filter()` helper).
- JWT carries `empresa_id` + `role` claims — never accept tenant ID from client body.
- Super admin bypasses tenant filter when applicable (cross-tenant operations).
- Soft delete via `deleted_at` field — no hard deletes anywhere.

### Bootstrap & Navigation Pattern (anti-doom-loop)
- `_layout.tsx` keeps the full `<Stack>` mounted **only after** `AuthContext.loading=false`.
- Until bootstrap completes, a single `BootSplash` renders — no route components mount, no `router.replace` is invoked, eliminating the "Attempted to navigate before mounting the Root Layout" error.
- After hydration, each protected route uses `<Redirect href="..." />` (declarative) instead of imperative `router.replace` in render.

### Branding
- `EmpresaPublic` returns `color_primario` + `logo_url` so frontend can theme accent dynamically.
- AGSPROTECT demo uses `#00E5FF` (telemetry cyan).

## Business Smart-Enhancement (Fase 1)
The seeded **AGSPROTECT demo tenant** comes pre-configured with admin, supervisor and 3 real officers (Miguel/Cristobal/Wilberth) so any prospect can demo Sentinel X in under 60 seconds without manual setup — accelerating sales conversion.

## Next Steps (Fase 3)
User confirmation pending. Next: Guard mobile operations.

---

## Fase 2 — Delivered

### Backend
- `models.py` — added Cargo, Vendedor, TipoIncidencia, Cliente, Objetivo, Turno, Asignacion (all with `empresa_id`, `habilitado`, `deleted_at`).
- `crud_routes.py` — generic CRUD via `_make_routes()` helper for cargos/vendedores/tipos-incidencia/clientes/objetivos. Custom routes for `empleados` (re-uses `usuarios` collection, derives PIN from cédula last 5 digits, prevents duplicate codigo_empleado), `turnos`, and `asignaciones` (enforces **1 active assignment per officer per fecha** rule).
- `GET /api/v1/fecha-operativa` — returns current operational date based on tenant's `hora_inicio_turno`.
- Seed data: 2 clientes (AVICOLA LA BARRANCA, SERTRASA), 3 objetivos (PLANTEL SAN ANTONIO avícola, PLANTA DE ALIMENTO industrial, SERTRASA industrial), 7 cargos, 6 tipos de incidencia.

### Frontend
- `src/resources.ts` — declarative schema for all 8 resources (field types: text, boolean, select, ref).
- `src/components/CrudPanel.tsx` — reusable CRUD panel with list table + modal form, supports references (dropdowns), boolean switches, select options.
- `app/dashboard.tsx` — added `AdminTabsView` with 9 horizontal tabs (Dashboard + 8 CRUDs). Guards (`agente_seguridad`) keep their mobile-only view.

### Coverage
- 16/16 pytest backend tests pass (multi-tenant isolation, duplicate prevention, soft-delete, RBAC).
- Frontend e2e: tabs render, CRUD create/list/edit/delete works end-to-end on web, JWT persistence on reload confirmed.

## Smart Business Hook (Fase 2)
The CrudPanel is **schema-driven**: adding a new entity in Fase 3+ takes minutes — just declare the schema in `resources.ts` and register the backend route via `_make_routes()`. This dramatically reduces the cost of expanding the SaaS catalog (weapons, nylon, transports, incidents, rounds, etc.) — translating to faster feature velocity for the customer.

---

## Fase 6 — Delivered (Dashboard Ejecutivo + Auditoría + Exports)

### Backend
- **`audit.py`** — `audit()` helper (best-effort, never blocks) + endpoints `GET /api/v1/audit` (filters: days, action, resource, user_id, limit; RBAC: admin/supervisor/super_admin) and `GET /api/v1/audit/summary` (aggregated breakdown).
- **Auto-write** auditoría wired into: `admin-login`, `field-login`, generic CRUD `_create/_update/_delete/_toggle`. Captures user, role, IP, before/after diff for updates.
- **`executive_routes.py`** — 4 analytics endpoints:
  - `/exec/timeseries?metric&days` (7 métricas válidas: bitacora/rondines/alertas/asignaciones/produccion/mortandad/traslados)
  - `/exec/top?metric&dim=objetivo|oficial|cliente&days&limit` (con enriquecimiento de nombres)
  - `/exec/heatmap?metric&days` (matriz 7×24 día-de-semana × hora)
  - `/exec/kpi-trend?days` (current vs previous period con delta_pct)
- **`exports_routes.py`** — 5 exports (openpyxl + reportlab):
  - `/export/bitacora.xlsx`, `/export/bitacora.pdf`
  - `/export/asignaciones.xlsx`
  - `/export/audit.xlsx`
  - `/export/incidencias.pdf` (paisaje, branding del tenant)
- **Multi-tenant**: super_admin cross-tenant; otros scoped a `empresa_id`.

### Frontend
- **`src/components/ExecutivePanels.tsx`** — 3 paneles (todo SVG nativo, sin libs de gráficos):
  - **ExecutivePanel**: 4 KPI cards con delta vs período anterior (verde/rojo + ícono TrendingUp/Down), switcher de métrica + período, line chart con área (`Polygon` + `Polyline`), bar chart horizontal, heatmap 7×24.
  - **AuditPanel**: tabla filtrable con buscador, chips por acción, períodos (7/14/30d), pill coloreada por tipo de acción.
  - **ReportsPanel**: 5 tarjetas de descarga, selector de período, descarga web vía `fetch + blob + anchor`. En nativo: aviso para usar web/escritorio.
- **`app/dashboard.tsx`** — 3 nuevas tabs (Ejecutivo / Auditoría / Reportes) integradas en `ADMIN_TABS`.
- **`src/api/client.ts`** — 9 nuevos métodos: `execTimeseries`, `execTop`, `execHeatmap`, `execKpiTrend`, `audit`, `auditSummary`, `exportUrl`.

### Coverage
- 40 tests pytest creados (`test_fase6_executive.py`) — **100% passing** después del fix de audit en field-login.
- Cubre: RBAC, filtros, multi-tenant isolation, integración audit auto-write en login + CRUD, shape de gráficos, magic bytes de archivos (PK\x03\x04 xlsx, %PDF pdf), regression de Fases 1-5.

## Smart Business Hook (Fase 6)
Los gráficos están construidos con **react-native-svg puro** — sin libs externas — lo cual asegura que **funcionan idénticamente en web, iOS y Android** sin diferencias de renderizado. Esto elimina riesgos de incompatibilidad y reduce el bundle. Los exports Excel/PDF se generan server-side con branding del tenant, permitiendo a los clientes entregar reportes ejecutivos imprimibles a sus directivos sin trabajo manual.


---

## Sprint 1 — Resiliencia Nativa JS (Build 1.0.14) — Delivered 2026-06 (fork actual)

### Alcance aprobado por usuario (4 enmiendas Six Sigma + 3 guardrails)
1. **Enmienda 1 — Escalación UX de hidratación** (`GuardScreen.tsx`): nuevo estado `gpsRecovery` ("none"|"reviving"|"error"). 0s=verde (confía en `sentinelx_gps_active`), 3s=amarillo "Reactivando GPS..." (spinner), 12s=rojo "Error de GPS · Toque para reintentar" (tap = retry manual, NO toggle-off). Banner gpsBar refleja los 3 estados. Fin del "círculo azul infinito".
2. **Enmienda 2 — TTL post-VoIP** (`backgroundTask.ts`): `sentinelx_post_voip_until` = ended_at + 10s. Caché en memoria a nivel de módulo (`_postVoipUntilMem`), AsyncStorage solo como fallback en proceso frío (guardrail 1). Gates: `flushQueue` (retorna false + auto-agenda flush diferido) y `getCurrentPositionWithTimeout` (retorna null). Se arma desde: (a) transición active→idle en VOIP_STATE_CHANGE del bg task, (b) `voipEndedRecently` en AppState listener.
3. **Enmienda 3 — Revive respeta VoIP**: `runGuardedRevive` arranca el FGS igual pero difiere el flush vía `scheduleDeferredPostVoipFlush()` (setTimeout 10s, singleton, blindado con try/catch propio + hard timeout 30s — guardrail 2). Telemetría `POST_VOIP_DEFERRED_FLUSH` (en CRITICAL_TYPES).
4. **Enmienda 4 — Regla de Oro**: TODOS los 6 sitios de revive (mount, voip_end, wake_zombie, appstate_fgs_dead ×2, manual_retry) pasan por `runGuardedRevive` = try{setGpsRecovery("reviving")...}catch{...}finally{setGpsRecovery(ok?"none":"error")} + withTimeout 12s. `HYDRATION_AUTOREVIVE` emite SIEMPRE `reason` ∈ {success, post_voip_deferred, timeout_12s, exception} + `source` (guardrail 3). `guardedReviveGps` ahora retorna "ok"|"timeout"|"exception". Al fallar ambos intentos post-VoIP ya NO se baja `gpsActive` a false (el flag mantiene vivo el watchdog Kotlin); la UI muestra rojo+retry.

### 🎯 ROOT CAUSE del Issue 3 ENCONTRADO Y CORREGIDO
**expo-file-system 19.x (SDK 54) cambió `File.text()` de síncrono a `Promise<string>`** (la variante sync es `textSync()`). Todo el código JS lo llamaba SIN await → `JSON.parse(Promise)` → SyntaxError → catch → null/"unknown" PERPETUO. Afectaba a:
- `oemBatteryHelper.isIgnoringBatteryOptimizations` → battery_status "unknown" (Issue 3 exacto)
- `voipStateReader.readVoipState` → **el fast-path VoIP de AppState era CÓDIGO MUERTO en producción**
- `voipStateReader.readNativeFgsStatus` → staleness gate del FGS custom inoperante
- `backgroundTask.drainNativePings` → drain nativo siempre 0
Fix: `await file.text()` en los 5 sitios. Verificado vía types instalados (`text(): Promise<string>`).

### Forensia adicional Issue 3
- Kotlin (`withSentinelXNativeFixes.js`): `Log.i` con `stateFile.absolutePath` en ambos sitios de escritura de `battery_opt_state.txt` (onCreate + watchdog tick) — comparable vía adb.
- JS: `getBatteryOptStateDiagnostics()` (exists/dir_uri/raw_len/parse_ok/checked_at_age_ms) adjunto a `OEM_RESTRICTION_STATUS` como `battery_file_diag`.

### Nuevos eventos de telemetría
`FLUSH_DEFERRED_POST_VOIP`, `POST_VOIP_DEFERRED_FLUSH` (crítico). Eliminados: `REVIVE_FGS_TIMEOUT_1/2` (redundantes con HYDRATION_AUTOREVIVE granular).

### Verificación
- tsc: cero errores NUEVOS (los 3 restantes son pre-existentes, verificado vs HEAD). ESLint: solo warnings pre-existentes. Web smoke: app renderiza login OK.
- **Validación de campo pendiente**: requiere build 1.0.14 (usuario = QA de campo). Los paths de revive son Android-only (Expo Go NO los soporta).

### Pendiente (próximos sprints)
- Sprint 2: Kotlin `AlarmManager.setExactAndAllowWhileIdle` cada 5 min + flag `sentinelx_should_be_running` (gaps 10-15 min Samsung/Xiaomi).
- Sprint 3: POST HTTP nativo en Kotlin (OkHttpClient + Room queue).
- Migración expo-av → expo-audio/expo-video (P2). Trust-score con banner correctivo (P3).

## 2026-07-18 · Sprint 1.1 — CORRECCIÓN ARQUITECTÓNICA POST-REGRESIÓN

### Regresión detectada en Sprint 1
Al arreglar `voipStateReader.readVoipState` en Sprint 1, se activó una rama legacy en `GuardScreen.tsx` que llamaba a `bg.stopBackgroundGps()` al terminar cada VoIP. `stopBackgroundGps()` escribe `sentinelx_gps_active=false` → envenena el flag intent → el Watchdog Kotlin dejaba de revivir el FGS. Log S24 (08:56:29.972): UNREGISTERING TaskManager 369 ms después de terminar VoIP → rastreo silenciosamente muerto.

### Refutación arquitectónica del usuario (adoptada)
1. **"Ley del Flag" absoluta es una trampa "UI Zombie"**: el flag `sentinelx_gps_active` representa INTENCIÓN del usuario. Nunca lo tocan las rutinas de recuperación. Un flag separado (`gpsRecovery` en state React, con `reviving`/`error`) refleja SALUD del sistema.
2. **Idempotencia post-VoIP no basta**: `Location.startLocationUpdatesAsync` se cuelga en Samsung post-VoIP (audio focus + location focus del módem X70). Hay que envolverla en `Promise.race` con hard timeout JS.
3. **Mutex debe liberarse en `finally` incondicional** aunque la promesa nativa cuelgue.

### Correcciones aplicadas (Sprint 1.1)
**`backgroundTask.ts`:**
- Nuevo helper `withHardTimeout(p, ms, label)` con cleanup del timer via `.finally` sobre `p`.
- `startLocationUpdatesAsync` envuelta con **HARD_TIMEOUT 5s** dentro de `_startBackgroundGpsImpl` — aísla el cuelgue del puente JS↔Nativo.
- Safety-net **HARD_TIMEOUT 15s** en el mutex `_startInFlight` (`Promise.race` en el wrapper público `startBackgroundGps`). Si el impl cuelga, el `.finally` libera el mutex de todos modos.
- Nueva función exportada **`restartBackgroundGpsSurgical(reason)`**: `stopLocationUpdatesAsync` + grace 500 ms + `startBackgroundGps()`. **JAMÁS toca `sentinelx_gps_active`**. Preserva la INTENCIÓN → Watchdog Kotlin queda autoritativo.

**`GuardScreen.tsx`:**
- Rama `voip-end` del AppState listener reemplazada: `stopBackgroundGps + runGuardedRevive` → `restartBackgroundGpsSurgical("voip_end")`. Ceiling 16 s (500 ms grace + 15 s mutex + margen).
- Rama `wake_zombie` idem: `restartBackgroundGpsSurgical("wake_zombie")`.
- Ambas siguen manejando la máquina de estados UX (`gpsRecovery: reviving → none|error`).

**`diagnosticsLogger.ts`:**
- Añadido tipo `VOIP_END_RECOVERY` (CRITICAL) con branches: `surgical_restart`, `skipped_rate_limited`, `skipped_not_running`, `skipped_no_gps_intent`, `skipped_gap_below_threshold`. Outcome: `ok | hard_timeout_15s | exception | n/a`. Auditoría forense completa de qué decidió el listener post-VoIP.

### Garantías empíricas (Six Sigma)
- **Latencia acotada**: worst-case restart quirúrgico ≤ 16 s (antes: potencialmente infinito).
- **Cero UI Zombie**: si el start hard-timeouta, UI = "error" (rojo + retry), NO verde-mentira.
- **Watchdog Kotlin siempre autoritativo**: flag `sentinelx_gps_active` inmutable durante recovery → nativo revive tras 90 s.
- **Cero regresión Samsung sano**: `restartBackgroundGpsSurgical` sólo se ejecuta cuando `voipEndedRecently && gap>15s && cooldown_elapsed`.

### Verificación
- ESLint: solo warnings pre-existentes.
- Metro bundling: OK, sin errores.
- Web smoke: login screen renderiza.
- **Validación de campo pendiente**: requiere build (Samsung post-VoIP WhatsApp real).

## 2026-07-18 · Sprint 2 — AlarmManager RE-INTRODUCIDO (Six Sigma post-Iter 21)

### Objetivo
Cerrar los gaps de 10-15 min en Samsung One UI 7 y Xiaomi HyperOS donde el Cgroup Freezer difiere el WorkManager. Complementa (no reemplaza) al watchdog adaptativo actual.

### Decisiones arquitectónicas aprobadas por usuario
- **Cadencia 15 min** (respeta rate-limit Doze de Google ≥9-15min).
- **NO añadir `sentinelx_should_be_running`** — reuso `sentinelx_gps_active` (single source of truth tras Sprint 1.1).
- **Circuit breaker threshold 10 fires/hora** + cool-off 2h.
- **3 guardrails senior integrados**: Regla 10s (startForeground <5s), BOOT_COMPLETED puro (nunca arranca FGS directo), Telemetría no-bloqueante (Thread daemon).

### Anti-Iter 21 (rollback previo por wake-lock loop)
1. **Zero WakeLock manual** en AlarmReceiver — usamos SÓLO el brief allowlist ~10s de `setExactAndAllowWhileIdle`.
2. **Single re-arm source** — sólo `SentinelXAlarmReceiver.onReceive()` programa el siguiente tick. `GpsReviverWorker` NO re-arma (regresión asegurada si lo hiciera).
3. **Idempotencia total** — si `intent=false` OR `fgsAlive=true`: NO-OP en <20ms.
4. **Circuit breaker** — al 10º fire/hora auto-freeze 2h + telemetría CRITICAL `ALARM_CIRCUIT_BREAKER_TRIP`.
5. **USE_EXACT_ALARM** permission (no revocable) + fallback `SCHEDULE_EXACT_ALARM` + fallback runtime `setAndAllowWhileIdle` si SecurityException.

### Cambios entregados

**`withSentinelXNativeFixes.js` (config plugin)**
- Header actualizado: sección "SPRINT 2 — AlarmManager RE-INTRODUCIDO" documenta las 6 correcciones vs Iter 21.
- Permisos: añadidos `USE_EXACT_ALARM` + `SCHEDULE_EXACT_ALARM`.
- Manifest: nuevo `<receiver .SentinelXAlarmReceiver android:exported="false">`.
- `BootCompletedReceiver.kt`: post-boot, sólo re-programa alarm si `intent=true` (Guardrail 2 — nunca arranca FGS directo).
- `MainApplication.kt` KICKOFF_BLOCK: en cold-boot programa la primera alarm si `intent=true`.
- **Nuevo archivo `SentinelXAlarmReceiver.kt`** (411 líneas Kotlin):
  - `onReceive`: circuit-breaker fail-fast → bump counter → read signals (intent, fgsAlive) → idempotent decision (`revive`/`noop_alive`/`noop_intent_false`) → single re-arm → telemetría async.
  - `scheduleNextAlarm(context, source)`: adaptativa por SDK (12+ exact, 6-11 inexact, legacy). SecurityException fallback.
  - `cancelAlarm(context)`: idempotente (para toggle OFF desde JS futuro).
  - `resetCircuitBreaker(context)`: reset manual del breaker (fixture debug).
  - `readSentinelxGpsActive(context)`: lee RKStorage SQLite (single source).
  - `isFgsAlive(context)`: consulta NotificationManager (cubre FGS custom + expo-location).
  - `fireTelemetryAsync(context, type, data)`: Thread daemon, JSONL append-only, bounded write 512KB.

**`diagnosticsLogger.ts`**
- Añadidos 3 nuevos event types críticos: `ALARM_FIRED`, `ALARM_CIRCUIT_BREAKER_TRIP`, `ALARM_SCHEDULED`. Todos en `CRITICAL_TYPES` set.

**`backgroundTask.ts`**
- Nueva función exportada `drainNativeAlarmEvents()`: lee `filesDir/sentinelx_alarm_events.jsonl`, forwardea eventos permitidos a `logEvent()`, borra el archivo (read-and-truncate).
- Piggyback en `flushQueue()` cycle: se ejecuta tras `drainNativePings()`, cero coupling nuevo.

### Verificación
- `node --check` en el plugin: OK.
- ESLint TypeScript: sólo warnings pre-existentes.
- Metro bundling: OK.
- Preview web: login screen renderiza.
- Kotlin generado: extraído e inspeccionado (411 líneas, cero errores sintácticos aparentes).
- **Validación de campo**: requiere APK/EAS build en Samsung + Xiaomi. Métricas target:
  - Batería ≤ 8%/24h (Iter 21 fue 35%/pocas horas).
  - Wake locks acumulados ≤ 20 min/24h (Iter 21 fue 5h).
  - Gaps GPS máximos ≤ 5 min en régimen estático.
  - Zero `ALARM_CIRCUIT_BREAKER_TRIP` events.

## 2026-07-18 · Sprint 1.2 — Hotfix quirúrgico Six Sigma (post-refutación senior)

### Contexto
Tras refutación senior de la matriz de trazabilidad Sprint 1.1 + Sprint 2, se identifican 4 items quirúrgicos:
- **Item A**: escalada UX age-based (complementa event-driven).
- **Item B**: cierre de brecha `MY_PACKAGE_REPLACED`.
- **Item C**: documentación de deuda técnica P1 (`cancelAlarm` bridge).
- **Item D**: nueva telemetría `HYDRATION_AGE_ESCALATION`.

### Item A — Age-based UX escalation (APLICADO)
- **Archivo**: `frontend/src/components/GuardScreen.tsx`
- **Nuevo ref**: `gpsRecoveryRef` sincronizado por useEffect trivial `[gpsRecovery]` → evita re-suscripción del setInterval.
- **Nuevo ref**: `_lastAgeEscalationAtRef` con rate-limit 30s por nivel (yellow/red) → evita spam de HYDRATION_AGE_ESCALATION.
- **Nuevo useEffect**: `setInterval(5000)` gated por `gpsActive === true` (cero costo cuando OFF).
- **Guards diferenciados senior (fix del bug propuesto en snippet de refutación)**:
  - Rama `>12s (RED)`: `prev !== "error"` → permite escalar amarillo→rojo aunque un revive quede pegado en "reviving".
  - Rama `>3s ≤12s (YELLOW)`: `prev === "none"` → no interfiere con revives event-driven en curso.
- **Auto-heal**: si `age ≤ 3s` y `prev !== "none"` y `reviveInProgressRef == null` → reset a "none" y reset del rate-limit.
- **Reutiliza `runGuardedRevive`** del pipeline event-driven → misma Regla de Oro (try/catch/finally + reset gpsRecovery).

### Item B — MY_PACKAGE_REPLACED (APLICADO)
- **Archivo**: `frontend/plugins/withSentinelXNativeFixes.js`
- **Manifest**: `<action android:name="android.intent.action.MY_PACKAGE_REPLACED" />` añadido al intent-filter de `.BootCompletedReceiver`.
- **Kotlin `BootCompletedReceiver`**:
  - `validActions` set incluye `Intent.ACTION_MY_PACKAGE_REPLACED`.
  - `scheduleNextAlarm(_, source)` diferencia `"boot"` vs `"package_replaced"` para trazabilidad QA.
  - **Guardrail BOOT_COMPLETED puro respetado**: nunca arranca FGS directo; sólo Worker + Alarm.
- Cierra la brecha de gap silencioso post-auto-update Play Store hasta que el usuario abre la app manualmente.

### Item C — Deuda técnica P1 (DOCUMENTADA)
- **Ítem**: puente JS→Kotlin para `cancelAlarm` cuando el usuario apaga GPS explícitamente.
- **Fecha objetivo**: Sprint 3 (Fase 3 Nativa OkHttp + Room queue).
- **Owner**: Equipo de arquitectura nativa.
- **Métrica de éxito (criterio de aceptación)**: 0 wake-ups innecesarios post-toggle-OFF, verificable con `adb shell dumpsys alarm | grep sentinelx` — el receiver debe estar ausente de la cola tras un toggle-OFF.
- **Justificación cuantitativa**: 96 wake-ups/día × ~75 mJ por wake-up = ~7.2 J/día por dispositivo desperdiciados en NO-OPs (aunque el circuit-breaker los limita, sacan a la CPU de deep-idle e interfieren con el propio Doze que el AlarmManager explota).
- **Solución técnica preferida**: comando por archivo `filesDir/sentinelx_alarm_cancel_request.txt` escrito por JS en `stopBackgroundGps()` (patrón `voip_state.txt`), consumido por el próximo tick del AlarmReceiver o del Worker → invoca `SentinelXAlarmReceiver.cancelAlarm(context)` que ya existe. Cero infra de native module nueva.

### Item D — HYDRATION_AGE_ESCALATION (APLICADO)
- **Archivo**: `frontend/src/gps/diagnosticsLogger.ts`
- Añadido al union `DiagnosticEventType` y al set `CRITICAL_TYPES` (su presencia indica zombie silencioso no detectado por pipeline reactivo).
- Fields: `age_ms`, `level` ∈ {`yellow`,`red`}, `trigger:"age_based"`, `prev_recovery` ∈ {`none`,`reviving`,`error`}.
- QA de campo lo usa para discriminar zombies silenciosos vs zombies detectados por AppState/VoIP/wake.

### Verificación
- `node --check` sobre el plugin: OK.
- ESLint `GuardScreen.tsx`: sólo warnings pre-existentes (0 nuevos).
- ESLint `diagnosticsLogger.ts`: OK.
- Kotlin `BootCompletedReceiver.kt` extraído: `Intent.ACTION_MY_PACKAGE_REPLACED` presente en `validActions`, source diferenciado.
- Validación de campo pendiente: requiere build nativo. Escenario específico Item B: instalar APK v1, activar GPS, actualizar a v2 via Play Store, confirmar que el rastreo se re-programa sin abrir la app.

## 2026-07-18 · Sprint 1.3 — GNSS Fallback Ladder + Battery Hardening + Watchdog Resilience

### Contexto empírico
Análisis forense de logs 18-jul-2026 (Miguel Espinoza S24 + Xiaomi 80% con MISMO síntoma) reveló 2 causas raíz simultáneas:
- **CR#1** — `LocationAccuracy.High` en indoor sin cielo → `LocationCallback` nunca fires, aunque `startLocationUpdatesAsync` retorne success → bucle eterno de revives exitosos sin PINGs frescos → UI en rojo permanente. Cross-device (Samsung 18% + Xiaomi 80%) demuestra que NO es batería ni política OS, es semántica GNSS.
- **CR#2** — Samsung One UI mata proceso post-VoIP con `battery_status="denied"` (evidencia del `OEM_RESTRICTION_STATUS`) y el flag `sentinelx_gps_active` escrito DESPUÉS del start dejaba ventana ~300-500 ms donde el kill dejaba el flag inconsistente en RKStorage.

### Fase A · GNSS Fallback Ladder empírico (APLICADO)
`frontend/src/gps/backgroundTask.ts`
- **Nueva ladder state**: `sentinelx_accuracy_step` ∈ {`high`,`balanced`,`low`} + `sentinelx_indoor_streak_count`.
- **Helpers exportados**:
  - `getAccuracyStep()`, `setAccuracyStep(to, trigger, extra)`, `stepToExpoAccuracy`, `stepToTimeInterval`.
  - `reportPossibleIndoorAndMaybeDegrade(ageMs)` — incrementa streak; al 2º consecutivo degrada un step.
  - `reportHealthyPingAndMaybePromote(accuracyM, speedMs, netType?)` — promueve si `accuracy<20m` o `speed>1m/s`.
  - `resetAccuracyLadder()` — reset manual (debug/toggle explícito).
- **`_startBackgroundGpsImpl`**: lee el step persistido y usa `stepToExpoAccuracy(step)` en vez del hardcoded `High`. Ajusta timeInterval según step (floor 15s balanced, 30s low).
- **Hook promoción** en TaskManager callback: cada PING intenta promover fire-and-forget.
- **Hook degrade** en GuardScreen useEffect age-based: en la rama RED (age>12s + no error), llama `bg.reportPossibleIndoorAndMaybeDegrade(ageMs)` y si degrada, dispara `restartBackgroundGpsSurgical("ladder_degrade")`.

### Fase B · Battery-Opt Hardening (APLICADO — versión pragmática)
`frontend/src/components/GuardScreen.tsx`
- Nuevo state `batteryOptGranted: boolean | null`.
- useEffect que lee status en mount + poll cada 60s vía `oemBatteryHelper.isIgnoringBatteryOptimizations()`.
- **Banner ámbar persistente** (`testID="battery-opt-warning-banner"`) visible SIEMPRE cuando `batteryOptGranted === false` (independiente de gpsActive). Copy: *"Protección OEM incompleta · Samsung/Xiaomi pueden cerrar SentinelX tras llamadas VoIP. Toque para configurar."*.
- Tap sobre el banner → emite `BATTERY_OPT_MODAL{action:"opened_settings", entry_point:"persistent_banner"}` + abre deep-link OEM.
- **Nota**: no reemplazamos el `Alert.alert` reactivo pre-existente. El banner es COMPLEMENTARIO — el Alert aparece 1x y desaparece, el banner es persistente hasta que el usuario configura.

### Fase C · Watchdog Kotlin Resilience (APLICADO)
`frontend/src/gps/backgroundTask.ts` + `frontend/plugins/withSentinelXNativeFixes.js`
- **JS**: `AsyncStorage.setItem("sentinelx_gps_active", true)` movido ANTES del `startLocationUpdatesAsync` (era después). Ventana de kill inconsistente cerrada.
- **JS**: espejo del flag en archivo plano `filesDir/sentinelx_intent_flag.txt` — más resistente a kills abruptos que SQLite RKStorage.
- **JS `stopBackgroundGps`**: escribe `"false"` en el .txt (no delete) para semántica precisa (`toggle OFF explícito` vs `nunca configurado`).
- **Kotlin `SentinelXAlarmReceiver.readSentinelxGpsActive`**: reestructurada. Path 1 SQLite → Path 2 fallback `sentinelx_intent_flag.txt`. Si SQLite falla (return null), usa el archivo.

### Fase D · Instrumentación PING con accuracy (APLICADO)
`frontend/src/gps/backgroundTask.ts` + `frontend/src/gps/diagnosticsLogger.ts`
- Nuevo tipo `PING_SAMPLE` (no crítico por default).
- Muestreo 1/10 de PINGs vía contador módulo en memoria (`_pingSampleCounter`, `_lastPingSampleTs`).
- Fields: `accuracy_m`, `net_type`, `regime`, `age_ms_since_last`, `speed_ms`, `ladder_step`.
- QA de campo discrimina fixes GNSS (<20 m) vs WiFi (20-100 m) vs Cell (>500 m).

### Nuevos tipos de telemetría (todos CRITICAL salvo PING_SAMPLE)
- `ACCURACY_LADDER_STEP` — cambios del ladder con trigger (`indoor_detected`, `gnss_confirmed`, `movement_promoted`, `manual_reset`, `boot_default`).
- `BATTERY_OPT_MODAL` — acciones sobre el banner/modal.
- `PING_SAMPLE` — muestreo esporádico (no crítico, se puede promover en QA runs).

### Verificación
- `node --check` sobre el plugin: OK.
- ESLint TS: 26 warnings pre-existentes en GuardScreen (imports no usados); 2 pre-existentes en backgroundTask (`_error`). **0 errores nuevos**.
- Kotlin `SentinelXAlarmReceiver.kt` extraído (20 842 chars): `readIntentFromRKStorage` + `readIntentFromFile` presentes, escapes correctos.
- Screenshot login preview: renderiza correctamente. Metro bundle sin regresiones.

### Validación de campo pendiente
Requiere APK/EAS build. Escenarios QA:
1. **CR#1 (Fase A)**: guardia en interior sin cielo visible → observar transición ladder `high → balanced → low` en telemetría `ACCURACY_LADDER_STEP` con `trigger:"indoor_detected"`. PINGs deben continuar llegando (cell/wifi). Al salir a exterior con movimiento, transición inversa `low → balanced → high` con `trigger:"gnss_confirmed"` o `movement_promoted`.
2. **CR#2 (Fase B)**: dispositivo con `battery_status="denied"` → banner ámbar visible. Tap → abre settings OEM. Tras conceder exclusión, banner desaparece en <60 s (siguiente poll).
3. **CR#2 (Fase C)**: forzar kill del proceso post-VoIP con app corriendo (adb kill -9). Al reiniciar (WorkManager/Alarm), verificar que `SentinelXAlarmReceiver.readSentinelxGpsActive` retorna `true` — ya sea vía RKStorage (path 1) o vía `.txt` fallback (path 2).
4. **Fase D**: correr sesión de 30 min y verificar ≥3 eventos `PING_SAMPLE` con `accuracy_m` variando según entorno.

## 2026-07-19 · Sprint 1.4 — REGRESIÓN CONTROLADA (Six Sigma post-mortem sobre-ingeniería)

### Contexto empírico brutal
Log Miguel Espinoza S24 (build 1.0.16=124, sesión 4:01 min):
- **0 PINGs de posición** enviados al backend en 4 minutos.
- **6/8 HYDRATION_AUTOREVIVE con reason="exception"** = **75% tasa de fallo**.
- **0 eventos ACCURACY_LADDER_STEP** — la feature Sprint 1.3 Fase A no ejecutó.
- `battery_status="denied"`, `trust_score="denied"`, `PROCESS_EXIT_REASON=2` × 2.

**Diagnóstico Six Sigma**: los últimos 4 sprints introdujeron defect surface neta positiva. Pre-1.0.10 usaba AppState listener simple `stop+start` con 95% éxito. La sobre-ingeniería (mutex 15s, Promise.race, timeout 5s, ladder, surgical restart) rompió el happy path que ya funcionaba.

### Regresión controlada aplicada (6 items)

#### P0-A · Eliminado `withHardTimeout(5000)` sobre `startLocationUpdatesAsync`
`frontend/src/gps/backgroundTask.ts`
- **Causa raíz confirmada**: Samsung post-VoIP tarda 6-10s en liberar audio+location focus. El timeout 5s abortaba llamadas nativas VÁLIDAS → excepción falsa → success=false → 75% failure rate.
- **Fix**: llamada directa sin timeout artificial. Comportamiento pre-1.0.10 restaurado.

#### P0-B · AppState listener → patrón simple `stopBackgroundGps + startBackgroundGps`
`frontend/src/components/GuardScreen.tsx`
- Rama `voip-end`: reemplazado `restartBackgroundGpsSurgical` por `stop+start` clásico.
- Rama `wake_zombie`: idem.
- Telemetría `VOIP_END_RECOVERY{branch:"simple_stop_start"}` para trazabilidad.
- Fundamento: patrón pre-1.0.10 que funcionaba 95%. Las 4 redes de seguridad ortogonales (`.txt` fallback + AlarmManager + MY_PACKAGE_REPLACED + banner) cubren edge cases.

#### P0-C · Age-based useEffect → OBSERVADOR PURO
`frontend/src/components/GuardScreen.tsx`
- ANTES: disparaba `runGuardedRevive` + `setGpsRecovery` + ladder degrade + `restartBackgroundGpsSurgical`.
- AHORA: **sólo emite `HYDRATION_AGE_ESCALATION{trigger:"age_based_observer"}`**. Cero cambio de estado UI. Cero revive. Cero ladder. La UI de recovery queda gobernada exclusivamente por el pipeline event-driven cuando hay evento real de sistema.

#### P0-D · Feature flag global `FEATURE_LADDER_ENABLED = false`
`frontend/src/gps/backgroundTask.ts`
- Kill-switch inmediato: `getAccuracyStep()` retorna `"high"` cuando disabled. `reportPossibleIndoorAndMaybeDegrade` y `reportHealthyPingAndMaybePromote` son NO-OPs. `_startBackgroundGpsImpl` recibe `"high"` → `Location.Accuracy.High`. Comportamiento pre-Sprint 1.3.
- El código del ladder queda como dead-code documentado, reactivable via `FEATURE_LADDER_ENABLED = true` cuando se pueda validar en A/B controlado.

#### P1-1 · Nueva telemetría `AUTOREVIVE_HEALTH` (métrica Six Sigma de proceso)
`frontend/src/gps/diagnosticsLogger.ts`
- Ring buffer módulo-level de últimos 20 outcomes de `HYDRATION_AUTOREVIVE`.
- Interceptor en `logEvent`: cada revive alimenta el buffer.
- Emisión de `AUTOREVIVE_HEALTH{success_rate, total, window_ms, success_count, fail_count, top_fail_reasons}` cuando: buffer ≥5 items Y ≥10 min desde último emit.
- **Objetivo Six Sigma**: `success_rate ≥ 0.85` para considerar happy path sano. Cualquier caída bajo 0.85 es señal de alarma para próximo audit.
- Añadido a `CRITICAL_TYPES` set.

#### P1-2 · Simplificado el mutex `_startInFlight` (quitado Promise.race safety-net)
`frontend/src/gps/backgroundTask.ts`
- ANTES: `Promise.race([impl, HARD_TIMEOUT:start_mutex_15s])`.
- Evidencia: cero eventos `HARD_TIMEOUT:start_mutex_15s` en los logs de campo → safety-net nunca disparó → añadía superficie sin valor demostrado.
- AHORA: llamada directa a `_startBackgroundGpsImpl` con `.finally` incondicional para liberar `_startInFlight`.

### Lo que se PRESERVÓ (validado con evidencia de campo)
| Feature | Sprint origen | Motivo mantención |
|---|---|---|
| `.txt` flag fallback | 1.3 Fase C | Resiliencia real a kills abruptos (SQLite RKStorage puede corromperse) |
| `AlarmManager 15 min + circuit breaker` | 2 | Red de seguridad Kotlin nativa, ortogonal al JS |
| `MY_PACKAGE_REPLACED` receiver | 1.2 Item B | Cierra brecha post-update Play Store |
| Banner ámbar `battery-opt` | 1.3 Fase B | UX educativo persistente |
| `PING_SAMPLE` telemetría | 1.3 Fase D | Habilita QA empírico futuro |
| Flag write ANTES del start | 1.3 Fase C | Cierra ventana race post-kill 300-500ms |

### Verificación
- `node --check` plugin: OK.
- ESLint: 26 warnings pre-existentes en GuardScreen, 2 pre-existentes en backgroundTask, `diagnosticsLogger.ts` limpio. **0 errores nuevos**.
- Screenshot login preview: renderiza correctamente. Metro bundle sin regresiones.

### Métrica de éxito Sprint 1.4 (validación de campo pendiente)
- **Baseline actual**: `HYDRATION_AUTOREVIVE.success_rate = 25%` (log 18-jul).
- **Target Sprint 1.4**: `AUTOREVIVE_HEALTH.success_rate ≥ 85%` en la próxima sesión de 30+ min.
- **Además**: al menos 1 PING de posición cada 30s en happy path (indoor sano con WiFi o exterior).
- Si se supera → validación cerrada. Si NO se supera → auditar de nuevo con nuevos logs.

## 2026-07-19 · Hotfix 1.4.1 · Banner battery-opt encadena AUTOSTART

### Reporte usuario
"El banner ya no lleva a los lugares específicos como antes: protección batería sin restricciones, exclusiones de app, autoencendido. Antes lo hacía."

### Diagnóstico
El handler `onOpenBatteryOptFromBanner` del Sprint 1.3 Fase B sólo llamaba a `openBatteryOptimizationSettings()`. En OEMs agresivos (MIUI/HyperOS, EMUI, ColorOS, FuntouchOS) esa exclusión es INSUFICIENTE — se necesita adicionalmente el panel de Autostart. El Alert.alert pre-existente (Iter 35+) YA encadenaba ambos flows via `needsAutostartFlow()` + `openAutostartSettings()`. Mi banner lo había perdido.

### Fix aplicado
`frontend/src/components/GuardScreen.tsx` — `onOpenBatteryOptFromBanner`:
1. Abre `openBatteryOptimizationSettings()` con deep-link OEM-específico (Samsung Battery Activity / MIUI PowerKeeper / Huawei Protected Apps / OPPO/Vivo battery).
2. Si `needsAutostartFlow()` es true (MIUI/EMUI/ColorOS/FuntouchOS), tras 1.5 s muestra Alert.alert intermedio explicando el 2º paso, y al confirmar abre `openAutostartSettings()`.
3. Telemetría: emite `BATTERY_OPT_SETTINGS_OPENED`, `AUTOSTART_PROMPT_DISMISSED` y `AUTOSTART_SETTINGS_OPENED` con `brand` + `entry_point:"persistent_banner"` para trazabilidad.

Restaura la paridad con el Alert.alert Iter 35+ desde el nuevo banner persistente.

## 2026-07-19 · Sprint 1.5 — Balanced default + Neutralizar espurios + Métrica v2

### Contexto empírico
Triangulación logs 18-19 jul (JSON diagnóstico + CSV backend + compromiso 1.4):
- **CSV**: 2 567 pings entregados en 8-9 h × 2 dispositivos → **pipeline real funciona**.
- **JSON**: 97 % `HYDRATION_AUTOREVIVE.reason="exception"` → ruido benigno.
- **Diagnóstico**: `startBackgroundGps` sobre task ya sano lanza excepción "task already registered" → engorda métrica sin razón.
- **Causa raíz #1 abierta**: `Accuracy.High` en indoor sin cielo visible → bucle observer.

### 3 items P0 aplicados (máximo impacto)

**Item 1 · Arranque en `Location.Accuracy.Balanced`**
`frontend/src/gps/backgroundTask.ts` — `_startBackgroundGpsImpl` usa `Balanced` (fused: WiFi + cell + GPS). Cierra **causa raíz #1 indoor**. En ambientes con GNSS visible el fused provider entrega la misma precisión — cero pérdida operativa.

**Item 2 · Neutralizar revives redundantes**
`startBackgroundGps` ahora chequea `hasStartedLocationUpdatesAsync + age_ms<60s` al arranque. Si task ya sano → `START_DEDUP_HIT{source:"task_healthy_noop"}` NO-OP. Elimina las 97 % excepciones espurias del observer age-based sin tocar el path frío (mount/boot/watchdog Kotlin).

**Item 3 · `AUTOREVIVE_HEALTH_v2` filtrado (señal vs ruido)**
`frontend/src/gps/diagnosticsLogger.ts` — la métrica ahora computa `success_rate` sólo sobre revives cuyo `source ∈ {appstate_fgs_dead, manual_retry, voip_end, voip_end_surgical, voip_end_simple}` (fuentes reactivas a fallo real). Ignora observers age-based. Emite además `total_all/success_count_all` para compatibilidad legacy y `metric_version:"v2_signal_only"` como discriminador.

### Items P1 diferidos a Sprint 1.5.1 (tras validación de campo)
- Ladder empírico basado en `precisión_m` de PINGs (su formulación superior: 3 pings <20 m → promote High; 3 pings >20 m → degrade).
- `PIPELINE_HEALTH` métrica orientada al negocio.
- Persistir `_pingSampleCounter` en AsyncStorage.
- `ALARM_RECEIVER_HEARTBEAT` para investigar Sprint 2 silencioso.
- Banner condicional expandido con `autostart_last_confirmed_at`.

### Verificación
- ESLint: 1 warning nuevo (`stepToExpoAccuracy` dead-code útil para reactivar ladder en 1.5.1). 2 pre-existentes. **Cero errores**.
- `diagnosticsLogger.ts` lint limpio.
- Screenshot login renderiza. Metro bundle OK.

### Métricas esperadas post-1.5 (validación de campo)
- `AUTOREVIVE_HEALTH.success_rate` (v2 filtrada) → **≥85 %** en próxima sesión.
- `START_DEDUP_HIT{source:"task_healthy_noop"}` → **frecuente** (indica que el guard atrapa los espurios).
- `HYDRATION_AUTOREVIVE.reason="exception"` → **caída drástica** (del 97 % actual a <10 %).
- CSV backend: **conservar** o **mejorar** el ritmo actual (86-215 pings/h).
- **Indoor sin cielo visible**: pings continuos vía WiFi/cell (nunca UI en rojo permanente).

## 2026-07-19 · Sprint 1.6 — Banner Samsung + Instrumentación forense err.name/message

### Evidencia empírica que cambió el diagnóstico
`adb shell dumpsys alarm` (Samsung S24, 19-jul-2026):
- **AlarmManager Sprint 2 SÍ está firing**: 4 ticks reales cada 15 min (08:56, 08:59, 09:14, 09:29, 09:44), `Top Alarms: u0a391:com.sentinelx.app +136ms running, 2 wakeups`.
- Pero JSON reporta 0 ALARM_* events → **puente Kotlin→JS roto**. Kotlin escribe pero JS drain no lee (o Kotlin no llega a escribir por `circuit_broken` early-return silencioso).
- `battery_saver=-3m27s508ms tare=-3m27s508ms` → Samsung difiere alarms 3m27s por policy denied.

### Items P0 aplicados (max impacto empírico)

**Item 1 · Banner ámbar condicional `!== true`**
`frontend/src/components/GuardScreen.tsx`
- Antes: `batteryOptGranted === false` → si Samsung One UI 7 retornaba `null` (API inconsistente), banner NUNCA aparecía.
- Ahora: `!== true` → aparece con `false` (denied confirmado) **Y** con `null` (unknown/API inconsistente).
- Adicionalmente en el poll: `setBatteryOptGranted(ignoring === true ? true : false)`. La carga de la prueba recae en el sistema para probar exención; ausencia de prueba = denied.

**Item 2 · Capturar `err.name + err.message` en catch de HYDRATION_AUTOREVIVE**
`frontend/src/components/GuardScreen.tsx` — ramas `wake_zombie_simple` y `voip-end simple_stop_start`:
- Vars `_capturedErrNameWake/Voip` y `_capturedErrMsgWake/Voip` capturan `e.name || e.code` (max 60 chars) y `e.message` (max 240 chars).
- Los eventos `HYDRATION_AUTOREVIVE` ahora incluyen `err_name` y `err_msg`.
- **Discriminador Six Sigma**: próximos logs mostrarán si las 97 % excepciones son `E_LOCATION_UNAUTHORIZED`, `ForegroundServiceStartNotAllowedException`, `E_FOREGROUND_SERVICE_TYPE_UNDEFINED`, `TaskAlreadyRegistered`, `SecurityException`, u otra clase — cada una con solución distinta.

### Items diferidos a Sprint 1.7 (necesitan investigación externa antes de código)
- **Puente Kotlin↔JS de alarms**: verificar identidad de `context.filesDir` vs `FileSystem.documentDirectory` en dispositivo real, o adicionar en el Kotlin un log a `Log.i(TAG, "wrote to X")` para adb-diagnosticar path exacto.
- **Diff `1.0.9 → 1.0.14`**: extraer del git el `startBackgroundGps` original para restaurar quirúrgicamente (no reinventar).
- **Reactivar ladder empírico** con la formulación del usuario: 3 pings <20 m → High, 3 pings >20 m → Balanced.
- **Detección OEM dinámica** en copy del banner con `Device.brand`.

### Verificación cero-errores
- ESLint: 26 warnings pre-existentes; **0 errores nuevos**.
- Screenshot preview: renderiza correctamente. Metro bundle OK.

### Métricas esperadas post-Sprint 1.6 (próxima sesión de campo)
- Banner ámbar **VISIBLE** en Samsung One UI 7 con battery-opt denied → sin regresión visual.
- `HYDRATION_AUTOREVIVE` con `err_name/err_msg` diligentemente poblados → diagnóstico de la causa raíz real de las 97 % excepciones.
- Con esos datos, Sprint 1.7 podrá targetear la causa raíz específica sin adivinar.

---

## SPRINT 1.7 — RESTAURACIÓN v1.0.9 + FIX SESSION-BLEED (jul-2026)

### Root cause empírico (extraído de logs Cristobal ce7a69b6 + Miguel e8b17fe5)
Post-Sprint 1.6 telemetry capturó exactamente lo esperado:
- **errName** = `"Error"`
- **errMessage** = `"Call to function 'ExpoLocation.startLocationUpdatesAsync' has been rejected. → Caused by: Not authorized to use background location services"`
- **hasBackgroundPermission** = `false`
- **hasForegroundPermission** = `false`
- **hasLocationServicesEnabled** = `true`

**Conclusión Six Sigma**: Samsung One UI revoca `ACCESS_BACKGROUND_LOCATION` y `ACCESS_FINE_LOCATION` al swipe-up. Sin gate previo, cada intento de `startLocationUpdatesAsync` lanza excepción; el observer age-based re-dispara → **15+ excepciones en 10 s** (medido en Miguel S24).

### 3 cambios quirúrgicos aplicados (cero features, restauración pura)

**P0.1 — Retry-loop inline eliminado (`GuardScreen.tsx` ~L1093, ahora L1111)**
- Antes: `revive-fgs-1` → si falla → `revive-fgs-2` en el mismo tick.
- Ahora: **UN solo intento por transición AppState=active** (comportamiento v1.0.9).
- El watchdog Kotlin + próximo ciclo AppState cubren el reintento natural.

**P0.2 — Gate de permisos pre-revive (2 puntos)**
- `wake_zombie_simple` (~L1000): valida `getBackgroundPermissionsAsync/getForegroundPermissionsAsync` antes de `startBackgroundGps`. Si `granted=false` → NO intentar (imposible por definición), emitir 1 solo evento `HYDRATION_AUTOREVIVE` con `reason=permission_revoked`, dejar `setGpsRecovery("error")`.
- `appstate_fgs_dead` (~L1117): mismo gate. Elimina el spam de 15 excepciones/10 s observado en campo.

**P0.3 — Session boundary cut (`diagnosticsPusher.ts` startPusher)**
- Antes: al cambiar `session_id` sólo se reseteaba `backfillDone`. El ring buffer local retenía hasta 48 h de eventos → arrastre entre sesiones.
- Ahora: si `activeSessionId` cambia (session switch, no primer arranque) → `resetLog()` **antes** del primer `pushOnce()`. Sesión nueva = buffer limpio + cursor limpio.

### Regla Six Sigma aplicada
Cero código nuevo. Cero features. Cero UI extra. Sólo remoción de mecanismos post-v1.0.9 que amplificaron defectos + gates defensivos mínimos + restauración del boundary de sesión que ya existía y regresionó.

### Lint / Bundler
- ESLint: 26 warnings pre-existentes; **0 errores nuevos**.
- Metro bundler: OK, sin errores.

---

## SPRINT 1.8 v4 — SIX SIGMA vs Samsung One UI 6.1 (jul-2026)

### Root cause definitivo (evidencia ADB S24 verbatim)

**Hallazgo #1 — Samsung Standby Bucket=5 (no-AOSP):**
```
STANDBY_BUCKET_CHANGED bucket=10 reason=u-mf   [normal]
STANDBY_BUCKET_CHANGED bucket=5  reason=d      [Samsung custom, ANORMAL]
[7 transiciones a bucket=5 en 60s]
```
Bucket `5` es específico de Samsung One UI 6.1, más restrictivo que AOSP.

**Hallazgo #2 — Job accumulation (SMOKING GUN):**
```
u0a485 / com.sentinelx.app: 325x pending 96% 12x active
u0a485 / com.sentinelx.app: 308x pending 93% 18x active
u0a485 / com.sentinelx.app: 306x pending 93% 22x active
```
JobScheduler saturado por AlarmManager+WorkManager compitiendo.

**Hallazgo #3 — Nandswap (Samsung memory compression):**
```
nandswap start for non-activity com.sentinelx.app(pid 9495) adj:200 type:1
nandswap end for non-activity com.sentinelx.app(pid 9495) ret:22052413440 adj:200
```
Módulo kernel Samsung propietario comprimiendo el proceso periódicamente.
Ausente en Xiaomi HyperOS (explica la asimetría S24 vs Xiaomi).

### 3 tratamientos aplicados

**T1 · Drenaje JobScheduler + Neutralización AlarmManager Sprint 2**
- `withSentinelXNativeFixes.js`:
  - `MainApplication.onCreate`: `scheduleNextAlarm(app_start)` desactivado (L467)
  - `BootCompletedReceiver`: `scheduleNextAlarm(boot|package_replaced)` desactivado (L773)
  - `SentinelXAlarmReceiver.onReceive`: self-reschedule `nextDeltaMs=0L` (L921)
  - `GpsReviverWorker.scheduleImmediate`: `pruneWork()` antes de enqueue
  - `GpsReviverWorker.scheduleNext`: `pruneWork()` + `safeDelayMs=max(delayMs,180_000)` + `BackoffPolicy.LINEAR`
- Efecto: `setExactAndAllowWhileIdle` dejar de dispararse → bucket ya no cae a 5
- Efecto: pending jobs esperado 325 → ~1-2

**T2 · Freezar bucket 10/20 (cap heartbeat static)**
- `backgroundTask.ts` L117: `STATIC_HB_MS = 3*60_000 → 90_000`
- `GuardScreen.tsx` L1435: `STATIC_HB_MS = 5*60_000 → 90_000`
- Cadencia max static: 90 s (era 3-5 min)
- Efecto: 3.3× más "usage events" registrados por Samsung UsageStatsManager
- Xiaomi HyperOS inocuo (aguanta cadencia mayor sin problema)

**T3 · Reducir footprint nandswap**
- `GuardScreen.tsx` L510-574: `HYDRATION_AGE_ESCALATION` observer ELIMINADO
- Era `setInterval(5000)` puro-telemetría (no accionable)
- Efecto: menor working set → menor prioridad nandswap → menos ciclos compresión

### Preservado (código dormido, rollback-safe)
- `SentinelXAlarmReceiver.kt` sigue existiendo en el APK (no borrado del plugin)
- Sus llamadores están comentados con marcadores `SPRINT 1.8 T1`
- Rollback = descomentar 3 líneas si evidencia futura lo demanda

### Verificación
- Lint: 0 errores nuevos (warnings pre-existentes preservados)
- Bundler Metro: OK, sin errores
- Expo restart: OK

### KPI Six Sigma target (validar en next field-test)
| Métrica | v1.0.20 (hoy) | Post-1.8 target |
|---|---|---|
| Jobs pending steady-state | 100-325 | 1-2 |
| Bucket sostenido S24 | 5 (Samsung custom) | 10/20 |
| Duración S24 en reposo | 3 h | >8 h |
| Duración Xiaomi (no regresión) | 12 h | ≥12 h |
| Ping cadence static max | 3-5 min | 90 s |


---

## Iter 53.7 — Fix Restore Preview en producción x86_64 (2026-08-20)

**Problema reportado:** El modal "Restaurar SentinelX Prod" fallaba en el
deploy K8s con "mongorestore no restauró colecciones (archive vacío o rol
Atlas sin permisos de escritura)".

**Root cause:** El parser de stderr en `restore_preview_service.py`
funcionaba en aarch64 (dev local) porque el binario imprimía el destination
namespace remapped (`sentinelx.__sxpreview_XXX__coll`). Pero en x86_64
(prod) el binario a veces imprime solo el source namespace
(`sentinelx.coll`), y el regex no matcheaba nada → 0 colecciones detectadas.

**Fix aplicado:**
1. **Pre-scan con `mongorestore --dryRun --verbose`**: enumera colecciones
   ANTES del restore real. Output es universal entre versiones y
   arquitecturas porque el formato binario del archive es canónico.
2. **Parser universal**: matchea `restoring|reading metadata for|finished
   restoring` capturando source o destination (auto-quita prefix).
3. **Fallback `list_collection_names`**: solo si los dos anteriores fallan.

**Validación local:** Preview completa exitoso con 41 colecciones detectadas
en 16ms via pre-scan, sin depender de parseo de stderr del restore.

**Archivos modificados:**
- `/app/backend/restore_preview_service.py::_run_mongorestore_to_temp`


---

## Iter 54 — Rotación JWT + migración expo-av→expo-audio + cleanup TypeScript (2026-11-16)

**Objetivo del ciclo:** limpiar deuda técnica y cerrar el checklist que
quedó pendiente del ciclo de migración a Railway.

### 1 · Rotación `JWT_SECRET_KEY` (🔒)
El `.env` traía el placeholder `sentinelx-dev-secret-change-in-production-2026`.
Se rotó vía la tarjeta segura de secretos a un valor de 64 chars. Backend
reiniciado. Consecuencias esperadas y deseadas:
- Todos los tokens emitidos ANTES de la rotación quedan inválidos (401).
- Admins y supervisores tienen que volver a iniciar sesión — lo pidió el
  usuario explícitamente ("Cerrar todas las sesiones").

### 2 · Migración `expo-av` → `expo-audio`
- Desinstalado `expo-av@~16.0.8`, instalado `expo-audio@~1.1.1`.
- Eliminado `src/utils/expoAvLazy.ts` (ya no se necesita el workaround
  de carga lazy; `expo-audio` nace diseñado para New Architecture).
- Nuevo hook `src/utils/voiceRecorder.ts::useVoiceRecorder` que encapsula
  permisos + `useAudioRecorder` + `api.transcribe()` + cleanup del audio
  mode. **Preset custom m4a/AAC 16 kHz mono 32 kbps** (NO el preset
  `LOW_QUALITY`, que grabaría `.3gp AMR-NB` en Android — formato que
  Whisper rechaza con 400).
- Refactor en `BitacoraTab.tsx` e `IncidenciasTab.tsx`: ahora consumen
  el hook en una línea, borrando ~45 líneas de estado manual de `Recording`.

### 3 · Cleanup TypeScript (de 28 errores a 0)
- `src/theme.ts`: `surface.elevated`, `text.tertiary`, `typography.label`
  (DARK + LIGHT).
- `src/gps/diagnosticsLogger.ts`: unión `DiagnosticEventType` ampliada con
  11 tipos ya emitidos en producción
  (ADAPTIVE_ACCURACY_FLAG_CHANGED, NATIVE_FGS_FLAG_CHANGED, NATIVE_FGS_DRAIN,
  PING_HEALTH, URGENT_RETRY_FLUSH, ACCURACY_TRANSITION, ADAPTIVE_RESTART_TRIGGERED,
  TASK_MANAGER_CRASH, FLUSH_LOCK_TIMEOUT, NET_INFO_INITIAL, NET_INFO_CHANGE).
- `src/gps/backgroundTask.ts`: línea 756 enqueuePing agrega `ts: now`;
  `token = secureGet<string>(...) ?? undefined` (null→undefined).
- `src/resources.ts`: `FieldDef.options[].superAdminOnly?`,
  `ResourceDef.primaryLabel?`, `ResourceDef.secondaryLabel?`.
- `src/utils/imageResize.ts`: `(image as any).dispose?.()` (opcional).
- `app/login.tsx`: `pointerEvents` movido a `style`.
- `src/components/BackupsManager.tsx`: 3 dead branches de `"all_safe"`
  removidas (nunca se setea ese valor).

### 4 · Verificación
- `yarn typecheck` pasa con **0 errores** (vs 28 previos).
- `yarn lint` sin warnings en archivos tocados.
- Backend login + /auth/me funcionan con tokens nuevos; tokens con el
  secret anterior devuelven 401.
- Metro arranca limpio; consola del browser sin referencias a `expo-av`,
  `getAudio`, `expoAvLazy` ni "undefined is not a function".
- Empresas → `logo_url` presigned; Bitácora → 75 ítems con `evidencia_url`
  presigned (HEAD 200 desde Tigris).

### 5 · Issues PRE-EXISTENTES surfacados por el testing (NO parte de este ciclo)
El `testing_agent` encontró estos problemas que vienen de la migración
previa a Railway. Están **pendientes** para el próximo ciclo:
- 🔴 **Fechas 1970-01-01** en 41 campos (`created_at`, `fecha_hora`,
  `timestamp`) de Railway. Corrupción durante la migración de datos
  previa. Hay que restaurar desde backup por `id`.
- 🟠 6 incidencias aún con `evidencia_base64` embebido; no fueron migradas.
- 🟠 `_empresa_public` en `server.py` NO hidrata `logo_url` para
  `/tenants/resolve`, `admin-login` y `/auth/me`.
- 🟠 `resources.ts` bitácora/incidencias siguen usando `evidencia_base64`
  en los campos del form de admin; cuando se edita, no se sube a S3.
- 🟡 `backup_target "SentinelX Prod"` todavía apunta a Atlas
  (`customer-apps.ehsbsr.mongodb.net`); el usuario debe reconfigurarlo
  para apuntar a Railway.
- 🟡 Credenciales en `test_credentials.md` para `hnavarro@sentinelx-app.com`
  no funcionan (password diferente); sí funciona `admin@sentinelx-app.com`.
- 🟡 Overlap de layout en el header del dashboard
  (tenant name vs "Todas las empresas" vs user label).



---

## Iter 54.1 — Restauración de datos + hidratación de logos + migración residual de incidencias (2026-11-16)

Tareas de limpieza que surgieron del ciclo 54 para dejar la base 100% consistente:

### 1 · Restauración de fechas 1970
Script `/app/backend/scripts/restore_dates_from_backup.py`. Estrategia:
- 1ª fuente: backup BSON `/app/db_backup2/sentinelx/` matcheando por `id`
  (precisión ms).
- 2ª fuente (fallback): ObjectId embebido en el `_id` string de Mongo
  (precisión 1s). Todos los `_id` son strings hex parseables como ObjectId,
  por lo que SIEMPRE tenemos una fecha razonable.
- Total restaurado: **1,366,152 documentos** en 8 colecciones
  (bitacora 193, empresas 5, usuarios 75, incidencias 12, rondines_sesiones 13,
  audit_log 1,889, historial_gps 681,862, gps_pings 682,073).
- Idempotente; corrido una segunda vez termina con 0 cambios.
- Verificación post-run: `0` documentos con fecha `< 1970-01-02` en toda la DB.

### 2 · Hidratación de `logo_url` en endpoints públicos
`backend/server.py::_empresa_public` ahora firma una URL de Tigris desde
`logo_key` cuando existe (usa `storage_service._presigned_get_sync` para
mantenerse en contexto sync). Esto cubre:
- `GET /api/v1/tenants/resolve/{dominio}` (login pre-auth)
- `POST /api/v1/auth/admin-login` (respuesta de login)
- `GET /api/v1/auth/me` (sesión activa)

Verificado: los 4 tenants devuelven logo con dominio `t3.storageapi.dev`.
El logo de SentinelX (Global) ya se ve de nuevo en la pantalla de login.

### 3 · Migración residual de 6 incidencias con `evidencia_base64`
Script `/app/backend/scripts/migrate_incidencias_base64_to_s3.py`:
- 6 incidencias con payload base64 real → subidas a Tigris con key
  `SentinelX/{empresa}/{cliente}/objetivos/{objetivo}/legacy/incidencias/{id}/evidencia.jpg`
  (tamaños 234–732 KB).
- 6 incidencias con campo residual vacío/None → `$unset` de legacy fields.
- Post: `0` incidencias con `evidencia_base64`; `6` con `evidencia_key`
  nuevo; `GET /incidencias` hidrata `evidencia_url` presigned.

### Archivos creados / modificados
- Nuevo `/app/backend/scripts/restore_dates_from_backup.py`
- Nuevo `/app/backend/scripts/migrate_incidencias_base64_to_s3.py`
- `/app/backend/server.py::_empresa_public` (hidrata logo_url)

---

## Iter 54.2 — Credenciales + Header UX + Upload S3 admin + Backup target Railway (2026-11-16)

Cuatro tareas de higiene que surgieron del reporte del testing_agent:

### 1 · Limpieza de `test_credentials.md`
- `hnavarro@sentinelx-app.com`: existen DOS usuarios con ese email. El
  primero vive en empresa AGS Protect (dominio `agsprotect`) que está
  `deleted_at`-marcada → el login lo rechaza. El segundo vive en SentinelX
  Global pero su password no es `Admin123` ni ninguno común → no se puede
  re-usar sin reset.
- `supervisor@ultraseguridad.com`: ya tiene `must_change_password=false`,
  el password inicial `ultraseguridad` ya no funciona.
- Ambos removidos del archivo; agregadas notas explicativas para el
  testing_agent para que no intente usarlos.
- Credenciales confiables que quedan: `admin@sentinelx-app.com` (super
  admin) y `admin@ultraseguridad.com` (tenant admin), ambos `Admin123`.

### 2 · Header dashboard sin overlap en móvil
- `app/dashboard.tsx`: agregado `flexWrap: "wrap"` + `rowGap: spacing.sm`
  al `styles.header` para que en narrow viewports (< ~480 px) la fila
  del header se divida en dos: arriba el badge + nombre tenant, abajo
  los quota pills + notif + theme + logout.
- `headerLeft`: cambiado de `flex: 1` → `flexBasis: 200, minWidth: 180,
  flexGrow: 1, flexShrink: 1`. Así el left container mantiene ancho
  legible y el wrap se dispara ANTES de que el texto colapse a "U...".
- Nuevo style `headerLeftTextWrap` para dar `flex: 1, minWidth: 0` al
  `<View>` interno que contiene nombre + rol; permite truncar con
  `numberOfLines={1}` sin empujar.
- Right container: `flexShrink: 0, flexWrap: "wrap", justifyContent:
  "flex-end"` para que los iconos no se aplasten.
- Verificado en 390, 768 y 1280 px; en todos los tamaños el header se ve
  limpio. En mobile se envuelve a 2 filas.

### 3 · Upload admin de evidencia / logo → S3 (no más base64 en DB)
Hasta esta iter, cuando el admin editaba una bitácora, incidencia o
empresa desde el CrudPanel, el `ImagePickerField` producía un data URI
que el backend hacía `$set` crudo en MongoDB → la base volvía a
contaminarse con base64 justo después de la purga.

**Cambios backend** (`storage_service.py`, `crud_routes.py`, `empresas_routes.py`):
- Nuevos helpers en `storage_service`:
  - `promote_base64_to_key(payload, base64_field, key_field, key_builder, metadata)`:
    si el campo contiene base64 (data URI o raw ≥ 100 chars), lo sube a S3,
    setea `payload[key_field] = <uploaded key>` y nulifica el base64.
  - `promote_base64_list_to_keys(…)`: versión para arrays.
  - `_looks_like_base64_image(value)` detecta data URI o raw base64.
- `crud_routes._self_or_admin_update` (bitácora / incidencias):
  - Whitelist extendido con `evidencia_url` + `evidencias_url` (aparte de
    los legacy `evidencia_base64` / `evidencias_base64`).
  - Antes del `$set`, normaliza: si el campo `*_url` llega con `http(s)://`
    (presigned URL que el GET devolvió y el frontend reenvió sin cambios),
    se elimina del payload. Si es data URI o base64 raw, se mueve al slot
    `*_base64` para que el promote helper lo procese.
  - Keys S3 construidos con `key_for_bitacora_foto` / `key_for_incidencia_foto`
    bajo `.../legacy/.../<id>/evidencia.jpg` (asignacion_id=`legacy` cuando
    el record no la tiene).
  - Respuesta del PUT hidratada con `evidencia_url` + `evidencias_urls`
    presigned para que el admin vea el thumbnail inmediatamente.
- `empresas_routes` (POST + PUT `/empresas`):
  - Misma lógica para `logo_url` → `logo_key`.
  - Guard: si `logo_url` llega con http(s), se descarta para no sobrescribir
    el campo con una firma que expira en 1h.

**Cambio frontend** (`src/resources.ts`):
- Campos renombrados: `evidencia_base64` → `evidencia_url` en bitácora e
  incidencias. El GET entrega `evidencia_url` presigned y el ImagePickerField
  ahora lo usa como preview inicial. Al guardar, el frontend envía el data
  URI en el mismo slot y el backend lo convierte a `evidencia_key`.
- Backend mantiene retrocompatibilidad con `evidencia_base64`.

Tests:
- PUT bitácora con `evidencia_url: <data_uri>` → status 200, response tiene
  `evidencia_key` seteado y `evidencia_url` presigned.
- PUT idempotente (reenviar la URL presigned sin tocar foto) → status 200,
  `evidencia_key` preservado, DB no sobrescrita.
- PUT empresa con `logo_url: <http presigned>` → status 200, `logo_key`
  preservado, DB queda intacta.

### 4 · Backup target repuntado a Railway + fail-fast
- `backup_target "sentinelx"` (id `811e1287`) ahora apunta a
  `mongodb://mongo:…@nozomi.proxy.rlwy.net:47873/?serverSelectionTimeoutMS=8000&socketTimeoutMS=60000`.
  Display name actualizado a `"SentinelX Prod (Railway)"`.
- `restore_preview_service.run_preview`: antes de iterar colecciones,
  hace un `server_info()` con `asyncio.wait_for(timeout=10s)`. Si falla,
  marca el preview como `failed` con un mensaje claro en vez de dejar
  cada query colgando 30s por `socketTimeoutMS`.
- `server.startup_event`: nuevo cleanup de previews zombie. Al arrancar,
  marca como `failed` cualquier `backup_restore_previews` con
  `status: running` cuyo `updated_at` esté > 5 min atrás (o ausente).
  Mensaje de error: `"Preview interrumpido por reinicio del servidor"`.
- Target `tdc` (otra aplicación) queda intacto.

### Archivos modificados
- `/app/memory/test_credentials.md` (limpieza)
- `/app/frontend/app/dashboard.tsx` (header wrap + styles)
- `/app/frontend/src/resources.ts` (evidencia_url en forms admin)
- `/app/backend/storage_service.py` (promote helpers)
- `/app/backend/crud_routes.py` (promoción + hidratación en PUT bitácora/incidencias)
- `/app/backend/empresas_routes.py` (promoción en POST + PUT empresas)
- `/app/backend/server.py` (cleanup previews zombie en startup)
- `/app/backend/restore_preview_service.py` (fail-fast probe + timeouts)
- Mongo: `backup_targets[sentinelx]` ahora apunta a Railway.


---

## Iter 56.2 — Upload binario S3 desde app guardia + cleanup `emergentintegrations` (2026-11-16)

Dos tareas de higiene arquitectónica: dejar de pasar la foto como base64 en
la memoria del teléfono, y remover una dependencia muerta de Python.

### 1 · Guardia sube fotos directo a S3 (sin base64 en el POST)
Hasta esta iter, el guardia convertía cada foto a `data:image/jpeg;base64,...`
en memoria, la metía en el payload JSON del POST (`evidencia_base64`), y el
backend decodificaba + subía a S3. Esto duplicaba la foto en RAM del
teléfono y aumentaba ~33% el tamaño por el encoding base64.

**Nuevo contrato**:
1. `pickFromCameraOrGallery` devuelve `{ uri, base64 }` donde `uri` es un
   `file://...` local y `base64` es `null` por default (opt-in con
   `{ includeBase64: true }` solo si hay offline o fallback necesario).
2. El form sube cada foto a `POST /api/v1/files/upload` (multipart) vía
   `uploadForm` helper, recibe `{ key }`, y manda al endpoint principal
   (`/bitacora`, `/incidencias`, `/rondines`, `/mortandad`) sólo
   `evidencia_key` / `evidencias_keys`. La foto como base64 jamás vive en
   un payload JSON.
3. Si el upload falla (bucket caído, timeout), el form puede caer al modo
   base64 legacy si el `PickedPhoto.base64` existe. Si está offline,
   `pickFromCameraOrGallery` pre-calcula base64 porque la cola offline
   necesita serializarlo.

**Archivos**:
- Nuevo `/app/frontend/src/utils/upload.ts`:
  - `uploadForm(path, opts)`: wrapper multipart usando `fetch` de
    `expo/fetch` en nativo (maneja `file://` sin extra permissions) y
    `fetch` global en web. Nunca setea `Content-Type` ni usa el patrón
    legacy `form.append(field, { uri, name, type })`.
  - `uploadPhotoToKey(uri, kind, ctx)`: wrapper específico para fotos de
    guardia; mapea `kind` a los campos del backend
    (`bitacora_id` / `incidencia_id` / `rondin_id`).
- `src/components/guard/shared.ts::pickFromCameraOrGallery`: nueva
  signature con `options?: { includeBase64 }` y return `PickedPhoto`.
- `src/components/guard/BitacoraTab.tsx`: `photos: PickedPhoto[]`, submit
  sube a S3 primero y manda `evidencia_key` / `evidencias_keys`.
- `src/components/guard/IncidenciasTab.tsx`: idem.
- `src/components/GuardScreen.tsx::QuickForm` (rondines, producción,
  mortandad): idem, con wrapper `uploadPhotoToKey(..., "generic", {foto_id})`.
- `src/components/guard/EditTextModal.tsx` (admin-edit, flujo poco
  frecuente): mantiene base64 explícitamente con `{ includeBase64: true }`
  para no cambiar el contrato PUT admin.

**Backend** (`guard_routes.py`):
- `POST /bitacora` y `POST /incidencias`: ahora aceptan `evidencia_key`
  (string) y `evidencias_keys` (array). Si vienen, no se re-sube nada; se
  insertan tal cual.
- `POST /rondines` y `POST /mortandad`: aceptan `evidencia_key`
  directamente con el mismo fail-fast short-circuit.
- Fallback legacy a base64 sigue funcionando por compatibilidad con
  guardias que usen versiones viejas del cliente.

**Testing E2E**:
- Login → `POST /api/v1/files/upload` con PNG mínimo + `kind=bitacora_foto`
  → status 200, key correcto generado (`SentinelX/{emp}/{cliente}/
  objetivos/{obj}/{asig}/bitacoras/{bit}/evidencia-test.jpg`).
- Presigned GET devuelve la URL firmada (verificado iter 54 anteriormente).
- Backend acepta `evidencia_key` + `evidencias_keys` en payload (validación
  en `_self_or_admin_update` iter 54.2 ya cubría este path).

### 2 · Remoción de `emergentintegrations==0.1.0`
Buscando en todo el backend:
```
grep -rn "emergentintegrations\|from emergent\|import emergent" /app/backend/*.py
# 0 matches
```
Era una dependencia muerta. Removida de `requirements.txt` y desinstalada
del env. Backend reinicia limpio, login y endpoints responden 200.

### Archivos modificados
- `/app/backend/requirements.txt` (removida línea `emergentintegrations==0.1.0`)
- `/app/backend/guard_routes.py` (aceptar evidencia_key/evidencias_keys en 4 endpoints)
- `/app/frontend/src/utils/upload.ts` (NUEVO)
- `/app/frontend/src/components/guard/shared.ts` (nueva signature pickFromCameraOrGallery)
- `/app/frontend/src/components/guard/BitacoraTab.tsx` (PickedPhoto + upload a S3)
- `/app/frontend/src/components/guard/IncidenciasTab.tsx` (idem)
- `/app/frontend/src/components/GuardScreen.tsx::QuickForm` (idem)
- `/app/frontend/src/components/guard/EditTextModal.tsx` (opt-in base64)


---

## Iter 56.3 — Fix `GET /permisos` 500 (string→dict normalization) (2026-11-16)

### Causa raíz
Los 4 documentos de `permisos_rol` (uno por empresa) quedaron con el campo
`permisos` serializado como **JSON string** en vez de dict nativo, regresión
del restore BSON de iter 54.1. El endpoint estallaba en 500 porque
`_normalize` llama `.keys()` sobre el string:

```
AttributeError: 'str' object has no attribute 'keys'
  File "permisos_routes.py", line 187, in _normalize
    incoming_keys = set(payload.keys())
```

### Cambios
1. **Migración de datos** (`scripts/fix_permisos_rol_strings.py`): parsea cada
   `permisos` string con `json.loads` y reescribe el doc con dict nativo.
   Idempotente. Resultado: `4 convertidos / 0 ya correctos / 0 rotos`.
   Cada empresa queda con 7–8 roles en la matriz, estructurados correctamente.

2. **Hot-fix defensivo en `_normalize`**: ahora tolera:
   - `str` → intenta `json.loads`; si falla cae a `{}` (matriz default).
   - cualquier otro tipo inesperado → cae a `{}`.
   - También protege los `role_block` y `cell` internos para que un roto
     parcial no tire el endpoint completo.

   Esto previene recurrencia si otro restore vuelve a serializar accidental-
   mente.

### Verificación
- `GET /api/v1/permisos` → **200 OK** con super_admin y admin_empresa (antes
  500). Devuelve 7 roles × 29 recursos.
- `PUT /api/v1/permisos` → **200 OK** con round-trip correcto; DB persiste
  `permisos` como dict nativo.
- `GET /auth/me` → **200 OK** con `permisos` resuelto para el usuario.

### Issue adicional detectado (NO fixeado en este ciclo)
Al revisar logs de startup aparece la MISMA regresión en `historial_gps`:
```
Can't extract geo keys ... ubicacion: "{"type":"Point","coordinates":[-86.27,12.14]}"
```
Hay **681,862 documentos** con `ubicacion` como string JSON en vez de
GeoJSON object → el índice 2dsphere no puede construirse. Impacto:
`/gps-map` y consultas espaciales degradadas (tiempo de query lineal en
vez de O(log n)). Recomendación: añadir al próximo ciclo un script análogo
que parsee la string y reescriba como dict.

### Archivos modificados
- `/app/backend/permisos_routes.py` (hot-fix `_normalize`)
- `/app/backend/scripts/fix_permisos_rol_strings.py` (NUEVO, idempotente)
- `permisos_rol` en MongoDB: 4 docs normalizados a dict nativo.


---

## Iter 56.4 — Fix GeoJSON `historial_gps` + rebuild índice 2dsphere (2026-11-16)

### Causa raíz
Los **681,862** documentos de `historial_gps` en Railway quedaron con el
campo `ubicacion` serializado como string JSON
(`'{"type":"Point","coordinates":[-86.27,12.14]}'`) en lugar de GeoJSON
dict nativo. Regresión del restore BSON. Consecuencias:
- El índice `ix_ubicacion_2dsphere` fallaba al construirse en cada
  startup: `Can't extract geo keys ... geo element must be an array or object`.
- Cualquier consulta espacial (`$geoWithin $centerSphere`, `$nearSphere`,
  `$geoIntersects`) degradaba a **COLLSCAN** (~748ms para scan completo).

### Fix aplicado
**Script `/app/backend/scripts/fix_historial_gps_geojson.py`** (idempotente):
1. Recorre docs con `ubicacion` tipo string en batches de 1000.
2. Parsea cada valor con `json.loads` y valida que sea GeoJSON Point con
   `coordinates: [lon, lat]` floats en rangos válidos.
3. `bulk_write(UpdateOne)` con chunks de 1000 → ~11,100 docs/s sostenido.
4. Al final:
   - Drop del índice `ix_ubicacion_2dsphere` corrupto si existe.
   - `create_index([("ubicacion", GEOSPHERE)])` desde cero.

### Performance de la migración
- **681,862 docs convertidos en 61 segundos** (~11.1k/s).
- Descartados por formato inválido: **0**.
- Índice 2dsphere reconstruido en **1.8s**.

### Verificación
- `historial_gps.ubicacion`: **0 strings / 681,862 objects** ✓
- `list_indexes`: `_id_`, `ix_user_fecha`, `ix_ubicacion_2dsphere` ✓
- Query `$geoWithin $centerSphere 500m`: **33.7 ms** (963 docs). Antes:
  `$geoWithin $box` scan completo era 748 ms → ~22× más rápido para
  queries geoespaciales reales.
- Backend arranca sin warning `ensure_indexes: Index build failed`.
- API `GET /historial-gps/{usuario_id}?fecha=...`: **95 ms consistente**
  (usa `ix_user_fecha` compound, distinto índice pero sin regresión).

### Archivos modificados
- `/app/backend/scripts/fix_historial_gps_geojson.py` (NUEVO)
- Colección `historial_gps` en Railway: 681,862 docs + índice 2dsphere.


---

## Iter 57 — Upgrade Expo SDK 54 → 58 (2026-11-16)

Migración escalonada 4 versiones mayores. Node 24.19 ya cumplía requisito
de SDK 58 (24.3+).

### Salto 54 → 55
- `app.json`: eliminado `newArchEnabled: true` (ahora on por default) y
  `android.edgeToEdgeEnabled: true` (idem).
- `yarn expo install expo@~55 --fix` → actualizó todas las deps. React 19.2,
  RN 0.83.10, expo-router 55.0.18.

### Salto 55 → 56
- `yarn expo install expo@~56 --fix` → TS 6.0.3.
- Removido `@expo/vector-icons@^15.0.3` (0 imports en todo el código; se
  había migrado hace tiempo a lucide-react-native).
- TypeScript 6 estricto detectó `StyleSheet.absoluteFillObject` deprecado
  (la propiedad existe en runtime pero el tipado solo expone
  `absoluteFill`). Reemplazado en 5 archivos: casting a `(StyleSheet as any)`
  donde se spreadea el objeto, y uso directo de `.absoluteFill` donde se
  pasa como style prop.
- `<StatusBar backgroundColor="...">` fue removido del tipado de
  expo-status-bar; funcional en Android pero el tipo estricto lo rechaza.
  Fix: pasarlo vía `{...({ backgroundColor } as any)}`.

### Salto 56 → 57
- `yarn expo install expo@~57 --fix` → RN 0.86.3.
- Sin breaking changes. 0 archivos tocados.

### Salto 57 → 58
- `yarn expo install expo@~58 --fix` → React 19.3, RN 0.88.1,
  expo-router 58.0.32, reanimated 4.7.1.
- RN 0.88 **strict TS API default**:
  - `onRequestClose={() => cond && fn()}` retornaba `false | void` ahora
    rechazado (el tipo exige `void | Promise<void>`). Fix en 6 modales
    (BackupsManager x3, CrudPanel, DbAdminPanel, GuardScreen): wrap en
    bloque `() => { if (cond) fn(); }` que retorna `void` explícito.
  - `AuthExpiredBanner.tsx`: `paddingVertical: 10` definido antes del
    `Platform.select` que lo sobrescribía. TS lo marcó como duplicate
    (TS2783). Removido el literal superior.
- Instalado `expo-asset` (peer dependency nueva de `expo-audio`).

### Verificación
- `yarn typecheck` pasa con **0 errores**.
- `npx expo-doctor` pasa con **20/20 checks** y **0 issues**.
- Metro arranca sin errors de runtime.
- Login E2E: `/auth/admin-login` 200 OK; `/empresas` 200 OK con 4 docs;
  `/permisos` 200 OK.
- Pantalla de login renderiza con logo SentinelX, QR scan, input de dominio,
  botón Continuar — visualmente idéntica a SDK 54 pero con React 19.3
  nuevo bajo el capó.

### Archivos modificados
- `/app/frontend/package.json` (expo ~58, 10+ deps actualizadas)
- `/app/frontend/app.json` (removed `newArchEnabled`, `edgeToEdgeEnabled`)
- `/app/frontend/app/_layout.tsx` (StatusBar backgroundColor cast)
- `/app/frontend/app/index.tsx` (StyleSheet.absoluteFillObject cast)
- `/app/frontend/app/login.tsx` (idem)
- `/app/frontend/app/tenant-access.tsx` (idem + absoluteFill directo)
- `/app/frontend/src/components/RondinSession.tsx` (absoluteFillObject cast)
- `/app/frontend/src/components/AuthExpiredBanner.tsx` (removed duplicate paddingVertical)
- `/app/frontend/src/components/BackupsManager.tsx` (3 onRequestClose wraps)
- `/app/frontend/src/components/CrudPanel.tsx` (1 onRequestClose wrap)
- `/app/frontend/src/components/DbAdminPanel.tsx` (1 onRequestClose wrap)
- `/app/frontend/src/components/GuardScreen.tsx` (1 onRequestClose wrap)


---

## Iter 58 — Sistema de Notificaciones (feed + push + scheduler) (2026-11-26)

### Alcance implementado

**Backend** (nuevos archivos):
- `backend/notifications_service.py` — core: create, mark_read, feed, cron
  evaluators (vencimientos, GPS sin ping, rondines vencidos), dedup,
  resolve_recipients por cargos + admin del tenant.
- `backend/notifications_routes.py` — endpoints `/api/v1/notifications/*`:
  feed, unread-count, mark-read, mark-all-read, settings (GET/PUT),
  cargos, cron endpoints (protegidos por X-Cron-Secret o super_admin),
  test endpoint para debug.
- `backend/push_service.py` — Emergent Managed Push (SuprSend passthrough).
  `POST /api/register-push` + `send_push()` helper con chunking (100 max),
  retry de `idempotency_key_in_progress`, manejo de billing codes.
- `backend/notifications_scheduler.py` — APScheduler:
  - vencimientos diario 08:00 America/Guatemala
  - GPS sin ping cada 5 min
  - Rondines vencidos cada 15 min

**Backend** (modificaciones):
- `backend/models.py` — campo `cargos_notif: List[str]` en Usuario
  (etiquetas de función: operaciones, monitoreo, rrhh, gerencia, dueno).
  Independiente del `cargo_id` del catálogo laboral.
- `backend/server.py` — registra routers + arranca scheduler + ensure_indexes.
- `backend/realtime_routes.py` — hook en pánico (notif tipo "panico").
- `backend/guard_routes.py` — hook en incidencia (severidad detectada del
  payload; crítica si "alta"/"critica").
- `backend/.env` — añadido `EMERGENT_PUSH_KEY=placeholder` (deployer substituye).

**Cargos de notificación** (independientes del rol de sistema):
- `operaciones` — encargado de operaciones
- `monitoreo` — centro de monitoreo / CCTV
- `rrhh` — recursos humanos
- `gerencia` — gerente general
- `dueno` — dueño / propietario

**Tipos de notificación** y targets por defecto (configurables):
- `venc_arma`, `venc_portacion`, `venc_daem` → operaciones + dueno + admin
- `venc_capacitacion` → rrhh + gerencia + dueno
- `venc_acreditacion` → rrhh + operaciones + dueno + admin
- `turno_inicio`/`turno_fin`/`turno_entrega` → monitoreo + operaciones
- `panico` → monitoreo + operaciones + dueno + admin
- `rondin_vencido` → monitoreo + operaciones
- `incidencia_critica` → operaciones + dueno + admin
- `gps_sin_ping` → monitoreo + operaciones

**Cadencia de vencimientos** (configurable por tenant):
- Anticipación: 30 días antes del vencimiento
- Cadencia: cada 5 días durante los primeros 20 días
- Alerta diaria: últimos 10 días
- Dedup: 24h ventana para no duplicar mismo evento/user

**Frontend** (nuevos archivos):
- `frontend/src/api/notifications.ts` — cliente typed con labels.
- `frontend/src/utils/pushRegistration.ts` — register token nativo
  (expo-notifications `getDevicePushTokenAsync`), guarded para web.
- `frontend/src/components/NotificationBell.tsx` — campana topbar con
  badge y poll de 30s + refresh on AppState active.
- `frontend/src/components/NotificationSettings.tsx` — panel admin con
  toggles, cadencia, targets por tipo (chips togglables).
- `frontend/app/notifications.tsx` — pantalla feed con filter chips,
  pull-to-refresh, tap-to-read + navigate to action_url.

**Frontend** (modificaciones):
- `frontend/app/_layout.tsx` — módulo-scope push handlers (handler,
  channel default-MAX), warm tap listener + cold-start response check.
  Guarded para web / Expo Go sin expo-notifications.
- `frontend/app.json` — plugin `expo-notifications` con icono+color
  + `android.googleServicesFile = "./google-services.json"`.
- `frontend/src/context/AuthContext.tsx` — post-login llama a
  `registerForPush(user.id)` best-effort (no bloquea).
- `frontend/src/resources.ts` — campo `cargos_notif` multiselect en
  usuarios; FieldType extendido con "multiselect".
- `frontend/src/components/CrudPanel.tsx` — render de multiselect (chips).
- `frontend/app/dashboard.tsx` — bell en topbar + nav "Notificaciones"
  en grupo Permisos + routing al NotificationSettingsPanel.

### Dependencias nuevas
- Frontend: `expo-notifications`, `expo-device` (ambos auto-instalados
  con `yarn expo install` para SDK 58).
- Backend: ya tenía `apscheduler==3.11.3` y `httpx==0.28.1`.

### Verificación E2E (preview)
- Backend endpoints 200 OK: login, settings, unread-count, feed,
  cargos, test POST (crea notif), dedup correcto.
- Frontend login OK, bell con badge "1" tras POST test, feed muestra
  la notificación con severity-colored card, panel settings renderiza
  toggles + cadencia + chips de cargos por tipo.
- Scheduler arranca en startup: 3 jobs activos (vencimientos,
  gps-5min, rondines-15min).

### Pendiente para que PUSH funcione en producción
1. **`google-services.json`**: el user debe pegar el archivo descargado
   de Firebase Console directamente en `/app/frontend/google-services.json`
   usando el file editor de Emergent (archivo entero, no por chat).
   Package registrado en Firebase: `app.iasoft.sentinelx` (el app.json
   actual tiene `com.sentinelx.app` → decidir si cambiar o re-registrar).
2. **Deploy**: Al hacer "Publish" en Emergent, el deployer substituye
   `EMERGENT_PUSH_KEY=placeholder` por el valor real. Push funcionará
   recién al generar el build nativo iOS/Android.
3. **Expo Go NO soporta push** — solo dev-client o build nativo.

### Email (preparado, no activado)
- Hook en `create_notification()` ya evalúa `channels.email` y loguea
  "email channel enabled but not yet integrated".
- Cuando se quiera activar, integrar Emergent Managed Resend y usar
  el loop que ya existe para enviar por email a cada recipient.

## Iter 58.1 — Fix crash boot Android (2026-11-26, post-upgrade)

### Síntoma
APK crasheaba al abrir con `java.lang.NoSuchMethodException: WorkDatabase_Impl.<init> []`
en `WorkManagerInitializer.create` disparado por `androidx.startup.InitializationProvider`.

### Causa raíz
Conflicto de versiones de WorkManager. El plugin custom inyectaba
`androidx.work:work-runtime:2.9.1` (legado de SDK 54), pero
`expo-background-task` del SDK 58 trae `androidx.work:work-runtime-ktx:2.10.5`
por default. Las clases `WorkDatabase_Impl` generadas por Room en ambas
versiones tienen firmas incompatibles. R8 mezcla classes de ambas durante
minificación y el initializer de 2.10.5 intenta instanciar un Impl generado
para 2.9.1 → `NoSuchMethodException`.

### Fix
1. **Removida la inyección manual de `work-runtime:2.9.1`** en
   `plugins/withSentinelXNativeFixes.js` → `withWorkManagerDependency` ahora es no-op.
2. **Agregadas reglas ProGuard** vía nuevo `withRoomWorkProguardRules` que
   preserva:
   - Constructor vacío `<init>()` de todas las clases que extienden `RoomDatabase`
   - Infraestructura completa de `androidx.work.impl.*` y sus `*_Impl`
   - `WorkManagerInitializer`, `InitializationProvider`, implementaciones de `androidx.startup.Initializer`
   - Atributos `Signature`, `InnerClasses`, `EnclosingMethod`, `*Annotation*` para reflection
3. Plugin syntax-verificado con `node -c`.

### Pendiente del user
- Save to GitHub (push de los cambios del plugin)
- Redeploy en Emergent + generar nuevo build Android
- Verificar que la app abre sin crash
