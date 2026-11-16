/**
 * SentinelX — Diagnostics Ring Buffer (Fase 3).
 *
 * Ring buffer LOCAL de eventos GPS/FGS/Watchdog en AsyncStorage.
 * Diseño six-sigma para gama baja:
 *   • Máx 200 eventos (~50 KB máx).
 *   • Solo eventos NOTABLES — nunca cada ping (evita 10k writes/día).
 *   • Fire-and-forget: NUNCA lanza excepciones al caller.
 *   • Cursor por índice para push incremental sin duplicados.
 *
 * Consumido por:
 *   • backgroundTask.ts   — emite eventos GPS.
 *   • GuardScreen.tsx     — emite AUTH_403, APP_STATE_CHANGE.
 *   • diagnosticsPusher.ts — lee y envía al backend.
 */

import AsyncStorage from "@react-native-async-storage/async-storage";

const LOG_KEY = "sentinelx_gps_event_log";
const CURSOR_KEY = "sentinelx_gps_event_log_cursor";
// SIX SIGMA — Ring buffer del logger diagnóstico.
// ────────────────────────────────────────────────────────────
// Sesiones reales de turno son 8-12h. A frecuencia típica de eventos
// (ping loop + regime changes + errors) generamos 50-150 events/hora
// en operación normal. Con 200 se llenaba en ~2h y se auto-trimmeaba,
// perdiendo los eventos más antiguos del turno. 2000 cubre 12-24h a
// esa tasa sin perder eventos ni saturar AsyncStorage (~600 KB peak).
// SIX SIGMA Iter 44 (Fase 2 P0-B) — MAX_EVENTS reducido para bajar footprint.
// Motivación: Cristobal Xiaomi murió por `prcp FGS` (mem-pressure global del
// sistema, no OOM propio) tras 46.9h de vida. Reducir el RSS del proceso lo
// saca del set de candidatos que MIUI mata bajo presión de RAM.
// 2000 eventos ≈ 500KB en heap. Cambiar a 500 → ~125KB.
// 48h de operación normal ≈ 200-350 eventos → 500 es margen suficiente.
const MAX_EVENTS = 500;

// Eventos de auditoría forense que DEBEN preservarse incluso al trimear el
// buffer FIFO (para no perder visibilidad crítica ante spam de rate-limited
// eventos como GAP_DURATION, HYDRATION_AUTOREVIVE post-storm, etc.):
const CRITICAL_TYPES = new Set<string>([
  "FGS_START",
  "FGS_STOP",
  "PROCESS_EXIT_REASON",
  "VOIP_STATE_CHANGE",
  "OEM_RESTRICTION_STATUS",
  "DEVICE_INFO_INVALIDATED",
  "HYDRATION_AUTOREVIVE",
  "REVIVE_FGS_TIMEOUT_1",
  "AUTH_403",
  "BATTERY_OPT_PROMPT_SHOWN",
  "LONG_FREEZE",
  "START_DEDUP_HIT",
  // Sprint 1 — resultado del flush diferido post-VoIP (baja frecuencia,
  // crítico para validar la Enmienda 3 en campo).
  "POST_VOIP_DEFERRED_FLUSH",
  // Sprint 1.1 — telemetría granular de la rama VoIP-end en AppState.
  // Necesaria para auditar qué branch se ejecuta post-llamada (surgical
  // restart, skip por rate-limit, skip por no-running) y su outcome.
  "VOIP_END_RECOVERY",
  // Sprint 2 — Red de seguridad AlarmManager. ALARM_FIRED se emite en
  // cada tick pero SÓLO los con action_taken="revive"/"revive_failed"/
  // "receiver_exception" son verdaderamente críticos. Sin embargo lo
  // marcamos crítico para asegurar upload prioritario en QA de campo
  // durante las primeras 2 semanas post-deploy; se puede desmarcar tras
  // validación empírica (issue #alarm-critical-degrade).
  "ALARM_FIRED",
  // Sprint 2 — Circuit breaker: SIEMPRE crítico. Indica anomalía severa
  // (bucle wake-lock estilo Iter 21) que auto-desactivó la red de seguridad.
  "ALARM_CIRCUIT_BREAKER_TRIP",
  // Sprint 2 — Auditoría de estrategia AlarmManager (exact vs inexact
  // vs fallback). Baja frecuencia; crítico durante A/B de OEMs.
  "ALARM_SCHEDULED",
  // Sprint 1.2 — Escalada age-based (complementa event-driven). CRÍTICO
  // porque su presencia indica un zombie silencioso que el pipeline
  // reactivo NO detectó — señal fuerte de defecto sistémico a auditar.
  "HYDRATION_AGE_ESCALATION",
  // Sprint 1.3 (Fase A) — CRÍTICO: cambios del ladder señalan degradación
  // GNSS o promoción tras confirmación. Necesario para QA empírico.
  "ACCURACY_LADDER_STEP",
  // Sprint 1.3 (Fase B) — CRÍTICO: modal battery-opt. Su presencia con
  // action="dismissed_with_risk" indica usuario advertido pero sin
  // protección → predictor de kills post-VoIP.
  "BATTERY_OPT_MODAL",
  // Sprint 1.4 (P1-1) — CRÍTICO: métrica rolling. Cualquier caída de
  // success_rate <0.85 es señal de alarma para el pipeline de revive.
  "AUTOREVIVE_HEALTH",
  // Sprint 1.3 (Fase D) — PING_SAMPLE es muestreo, NO crítico por default
  // (baja prioridad de upload) — se puede promover a crítico en QA runs.
]);

// ══════════════════════════════════════════════════════════════════════════
// SPRINT 1.4 · P1-1 — RING BUFFER DE HYDRATION_AUTOREVIVE (rolling health)
// ══════════════════════════════════════════════════════════════════════════
// Six Sigma: sin métrica de proceso continuamente medida, no hay forma
// empírica de validar si Sprint 1.4 (regresión controlada) mejoró la
// tasa de éxito del pipeline vs baseline pre-simplificación.
//
// Estrategia:
//   • Ring buffer de últimos 20 outcomes en memoria (módulo-level).
//   • Cada HYDRATION_AUTOREVIVE alimenta el buffer via el interceptor.
//   • Emisión de AUTOREVIVE_HEALTH cuando:
//       (a) buffer ≥5 items (mínimo estadístico), Y
//       (b) ≥10min desde el último emit (evita spam en burst).
//   • Fields de la métrica: success_rate, total, window_ms, top_fail_reasons.
//
// Cero I/O (todo en memoria). Cero overhead observable.
// ══════════════════════════════════════════════════════════════════════════
type AutoreviveOutcome = { ts: number; success: boolean; source?: string; reason?: string };
const _autoreviveRingBuffer: AutoreviveOutcome[] = [];
const AUTOREVIVE_BUFFER_MAX = 20;
const AUTOREVIVE_HEALTH_EMIT_INTERVAL_MS = 10 * 60_000; // 10 min
const AUTOREVIVE_HEALTH_MIN_SAMPLES = 5;
let _lastAutoreviveHealthEmitAt = 0;

function pushAutoreviveOutcomeAndMaybeEmit(
  success: boolean,
  ts: number,
  source?: string,
  reason?: string
): void {
  // ══════════════════════════════════════════════════════════════════════
  // SPRINT 1.5 · Item 3 — FILTRO SEÑAL vs RUIDO en AUTOREVIVE_HEALTH.
  // ──────────────────────────────────────────────────────────────────────
  // EVIDENCIA DE CAMPO (18-19 jul): 97% revives "exception" = ruido benigno
  // porque son observers disparando revive sobre task ya sano. La métrica
  // v1 mezclaba señal (task muerto → revive útil) y ruido (task sano →
  // revive espurio) → success_rate=0 mientras el CSV mostraba 2567 pings.
  //
  // v2: sólo cuenta revives cuyo source indica "task confirmadamente
  // muerto" — appstate_fgs_dead, manual_retry, voip_end (paths reactivos
  // a fallo real). Filtra observers age-based y revives redundantes
  // (task_healthy_noop, wake_zombie_simple sin muerte previa).
  // ══════════════════════════════════════════════════════════════════════
  const SIGNAL_SOURCES = new Set([
    "appstate_fgs_dead",
    "appstate_fgs_dead_retry2",
    "manual_retry",
    "voip_end",
    "voip_end_surgical",
    "voip_end_simple",
  ]);
  const isSignalSource = source ? SIGNAL_SOURCES.has(source) : false;
  // Los revives que NO son señal se registran pero no contribuyen al
  // AUTOREVIVE_HEALTH.success_rate (evitan diluir la métrica).
  _autoreviveRingBuffer.push({ ts, success, source, reason });
  if (_autoreviveRingBuffer.length > AUTOREVIVE_BUFFER_MAX) {
    _autoreviveRingBuffer.shift();
  }
  if (_autoreviveRingBuffer.length < AUTOREVIVE_HEALTH_MIN_SAMPLES) return;
  if (ts - _lastAutoreviveHealthEmitAt < AUTOREVIVE_HEALTH_EMIT_INTERVAL_MS) return;
  _lastAutoreviveHealthEmitAt = ts;

  // Métricas AGREGADAS (incluyen ruido).
  const total_all = _autoreviveRingBuffer.length;
  const success_count_all = _autoreviveRingBuffer.filter(o => o.success).length;

  // Métricas FILTRADAS (sólo señal — Sprint 1.5 correcto Six Sigma).
  const signalItems = _autoreviveRingBuffer.filter(o => o.source && SIGNAL_SOURCES.has(o.source));
  const total_signal = signalItems.length;
  const success_count_signal = signalItems.filter(o => o.success).length;
  const fail_count_signal = total_signal - success_count_signal;
  const success_rate = total_signal > 0
    ? Math.round((success_count_signal / total_signal) * 1000) / 1000
    : 1.0; // sin señal = pipeline sano por definición (nadie tuvo que revivir)

  const window_ms = ts - _autoreviveRingBuffer[0].ts;
  const reasonCounts: Record<string, number> = {};
  for (const o of signalItems) {
    if (!o.success && o.reason) {
      reasonCounts[o.reason] = (reasonCounts[o.reason] || 0) + 1;
    }
  }
  const top_fail_reasons = Object.entries(reasonCounts)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([r]) => r);

  setTimeout(() => {
    logEvent("AUTOREVIVE_HEALTH", {
      // v2 filtrado (KPI Six Sigma real):
      success_rate,
      total: total_signal,
      success_count: success_count_signal,
      fail_count: fail_count_signal,
      top_fail_reasons,
      window_ms,
      // v1 raw (compatibilidad con dashboards existentes):
      total_all,
      success_count_all,
      // Discriminador de versión de métrica:
      metric_version: "v2_signal_only",
      _ignored_source: isSignalSource ? undefined : "noise_source", // fire actual
    }).catch(() => {});
  }, 0);
}

export type DiagnosticEventType =
  | "WATCHDOG_RUN"
  | "ZOMBIE_DETECTED"
  | "SELF_HEAL_ATTEMPT"
  | "NETWORK_ERROR"
  | "QUEUE_FLUSH"
  | "FGS_START"
  | "FGS_STOP"
  | "FGS_ZOMBIE_RESET"
  | "AUTH_403"
  | "APP_STATE_CHANGE"
  // SIX SIGMA F1+F2+F4 — Post-VoIP hardening telemetry.
  | "FG_TICK_403_TOLERATED"       // F1: 403 GPS_LIMIT_REACHED tolerado sin apagar UI.
  | "REVIVE_FGS_TIMEOUT_1"        // F2: primer intento de revive-FGS agotó 5s.
  | "REVIVE_FGS_TIMEOUT_2"        // F2: segundo intento (tras 3s de espera) agotó 10s.
  | "GPS_LIMIT_REACHED_TEMP"      // Fase 403 background: mismo criterio en bg_task_ping.
  | "NET_RECOVERED_FLUSH"         // Fase C: NetInfo rising-edge disparó flush.
  // SIX SIGMA D1 — Sonda de causa de muerte del proceso.
  | "PROCESS_EXIT_REASON"        // D1: reason code del último exit del proceso Java.
  // SIX SIGMA Iter 27 — Telemetría del prompt de Battery Optimization
  // Exemption. Sin exención, Android mata el proceso en Doze Deep Sleep
  // (~3h con pantalla apagada). Este track nos deja medir adopción del
  // prompt y correlacionar kills con la ausencia de exención.
  | "BATTERY_OPT_PROMPT_SHOWN"
  | "BATTERY_OPT_PROMPT_DISMISSED"
  | "BATTERY_OPT_PROMPT_SKIPPED"
  | "BATTERY_OPT_SETTINGS_OPENED"
  | "BATTERY_OPT_PROMPT_ERROR"
  // SIX SIGMA Iter 35 (Fase 1) — Deep-link OEM-específico a paneles
  // de batería / autostart. Cada intento (SmartManager, MIUI PowerKeeper,
  // MIUI Autostart, ColorOS, EMUI...) emite un evento con el componente
  // que efectivamente se abrió para poder auditar tasa de éxito por OEM.
  | "BATTERY_OPT_OEM_DEEPLINK_OPENED"
  | "BATTERY_OPT_OEM_DEEPLINK_FAILED"
  // SIX SIGMA Iter 35 (Fase 2) — Gate pre-turno del oficial de campo:
  // verifica isIgnoringBatteryOptimizations() ANTES de habilitar
  // "Iniciar turno". Reduce la ventana donde el OS mata el FGS antes
  // de que el usuario haya concedido la exención.
  | "BATTERY_OPT_GATE_PASS"       // exención ya concedida — no bloqueo.
  | "BATTERY_OPT_GATE_BLOCKED"    // modal mostrado; usuario debe actuar.
  | "BATTERY_OPT_GATE_BYPASSED"   // usuario eligió "Continuar de todos modos".
  | "BATTERY_OPT_GATE_RESOLVED"   // usuario volvió con exención concedida.
  // SIX SIGMA Iter 36.1 — Detección de upgrade/downgrade del APK: el
  // cache device en AsyncStorage no coincidía con el binario en runtime.
  // Se emite una sola vez al detectar el cambio; útil para diagnosticar
  // "residuos" de builds previos en la telemetría.
  | "DEVICE_INFO_INVALIDATED"
  // SIX SIGMA Iter 44 (Fase 1B) — Telemetría de dedup en startBackgroundGps.
  // Emitido cuando el mutex/debounce absorbe una segunda invocación
  // concurrente. Nos permite medir la frecuencia real del bug FGS_START × 2.
  | "START_DEDUP_HIT"
  // SIX SIGMA Iter 44 (Fase 1) — Ping backlog acumulado post JS-freeze
  // (HyperOS deep freeze) fue truncado para evitar OOM secundario.
  | "BATCH_TRUNCATED"
  // SIX SIGMA Iter 44 (Fase 1) — Auto-revive del FGS al montar GuardScreen
  // tras crash/respawn en Xiaomi/HyperOS.
  | "HYDRATION_AUTOREVIVE"
  // SIX SIGMA Iter 44 (Fase 1B.1) — Trust-score correlacionado (dentro
  // de OEM_RESTRICTION_STATUS existente; no requiere nuevo tipo).
  //
  // SIX SIGMA Iter 44 (Fase 2 P0.5) — Gap duration diagnosis.
  // Emitido cuando `now - last.t >= 60_000` con contexto VoIP/net/accuracy
  // para diagnosticar la causa de gaps largos (red vs freeze vs kill).
  | "GAP_DURATION"
  // SIX SIGMA Iter 44 (Fase 2 P1) — VoIP state transitions.
  // Emitido al detectar cambio entre active↔idle en `voip_state.txt`
  // (escrito por VoipStateManager.kt nativo).
  | "VOIP_STATE_CHANGE"
  // SIX SIGMA Iter 44 (Fase 2 P0.5 v2) — Long freeze categorizado (≥30 min).
  // Semántica diferente que GAP_DURATION: probable Doze/kill/native freeze.
  // Preservado en CRITICAL_TYPES para auditoría forense.
  | "LONG_FREEZE"
  // SIX SIGMA Sprint 1 (Enmienda 2) — Ventana post-VoIP (TTL 10s).
  // FLUSH_DEFERRED_POST_VOIP: flushQueue bloqueado por gate (módem
  // renegociando). POST_VOIP_DEFERRED_FLUSH: resultado del flush diferido
  // agendado a los 10s (success + err para auditar el guardrail).
  | "FLUSH_DEFERRED_POST_VOIP"
  | "POST_VOIP_DEFERRED_FLUSH"
  // SIX SIGMA Sprint 1.1 — Rama VoIP-end en AppState listener.
  // event_data: { branch: "surgical_restart"|"skipped_rate_limited"|
  //               "skipped_not_running"|"skipped_no_gps_intent",
  //               outcome: "ok"|"hard_timeout_15s"|"exception"|"n/a",
  //               gap_ms, cooldown_remaining_ms }
  // Guarda la línea de tiempo forense pedida por Six Sigma: por qué el
  // AppState listener decidió (o no) recuperar tras terminar una VoIP.
  | "VOIP_END_RECOVERY"
  // SIX SIGMA Sprint 2 — Red de seguridad AlarmManager 15min (anti-Iter 21).
  // event_data: { fgs_was_alive, intent_active, action_taken:
  //               "revive"|"noop_alive"|"noop_intent_false"|
  //               "revive_failed"|"circuit_broken"|"receiver_exception",
  //               next_scheduled_delta_ms, receiver_duration_ms,
  //               circuit_tripped_this_fire }
  // Emitido en cada tick del SentinelXAlarmReceiver (fire-and-forget desde
  // Kotlin). Frecuencia esperada ≤ 6/hora en régimen normal.
  | "ALARM_FIRED"
  // SIX SIGMA Sprint 2 — Circuit breaker del AlarmReceiver.
  // event_data: { fires_last_hour, threshold, cooloff_ms }
  // CRÍTICO: se emite cuando el contador rolling excede el threshold (10/h).
  // Post-emisión, el receiver queda dormido durante `cooloff_ms` (2h) y NO
  // se re-arma hasta reset manual o próximo boot.
  | "ALARM_CIRCUIT_BREAKER_TRIP"
  // SIX SIGMA Sprint 2 — Programación de tick del AlarmManager.
  // event_data: { source: "boot"|"app_start"|"self"|"package_replaced",
  //               strategy:
  //               "exact_allow_while_idle"|"inexact_allow_while_idle"|
  //               "inexact_fallback_after_security_ex"|"legacy_set",
  //               delta_ms }
  // "package_replaced" (Sprint 1.2 Item B) — cierre de brecha post-update
  // Play Store: MY_PACKAGE_REPLACED re-programa el alarm sin esperar a
  // que el usuario abra la app.
  // Baja frecuencia (~1x/boot + 1x/tick = ~5/hora). Auditoría de estrategia.
  | "ALARM_SCHEDULED"
  // SIX SIGMA Sprint 1.2 — Escalada UX age-based (complementa event-driven).
  // event_data: {
  //   age_ms: number,                       // edad del último ping (ms)
  //   level: "yellow"|"red",                // color destino de la UI
  //   trigger: "age_based",                 // discriminador vs event-driven
  //   prev_recovery: "none"|"reviving"|"error"  // estado previo
  // }
  // Emitido cuando el setInterval(5000) detecta un ping estancado sin que
  // ningún path event-driven (AppState/VoIP/wake) haya intervenido. QA de
  // campo lo usa para discriminar zombies silenciosos vs zombies detectados
  // por el pipeline reactivo.
  | "HYDRATION_AGE_ESCALATION"
  // SIX SIGMA Sprint 1.3 (Fase A) — Cambios de step en el GNSS Fallback Ladder.
  // event_data: {
  //   from: "high"|"balanced"|"low",
  //   to:   "high"|"balanced"|"low",
  //   trigger: "indoor_detected"|"gnss_confirmed"|"movement_promoted"|
  //            "manual_reset"|"boot_default",
  //   age_ms?: number,      // edad del último ping cuando disparó (degrade)
  //   accuracy_m?: number,  // accuracy del PING que promovió (promote)
  //   net_type?: string     // wifi/cellular/none
  // }
  // Discrimina en QA por qué el sistema degradó/promocionó la precisión.
  // La presencia repetida de "indoor_detected" es señal fuerte de que el
  // guardia opera indoor sin GNSS visible → confirmación empírica del
  // fenómeno reportado 18-jul-2026.
  | "ACCURACY_LADDER_STEP"
  // SIX SIGMA Sprint 1.3 (Fase D) — Muestreo esporádico de PINGs con detalle.
  // event_data: {
  //   accuracy_m: number,   // precisión del fix (metros)
  //   net_type: string,     // wifi | cellular | none | unknown
  //   regime: string,       // vehicle | pedestrian | static | static_heartbeat
  //   age_ms_since_last: number,  // gap desde el PING anterior
  //   speed_ms?: number,    // velocidad en m/s si disponible
  //   ladder_step: "high"|"balanced"|"low"  // step actual del ladder
  // }
  // Muestreo 1/10 (baja frecuencia). Habilita QA empírico: discrimina si
  // los fixes son GNSS (<20m), WiFi (20-100m) o Cell (>500m). Sin esto no
  // podemos auditar la efectividad real del ladder.
  | "PING_SAMPLE"
  // SIX SIGMA Sprint 1.3 (Fase B) — Modal bloqueante battery-opt.
  // event_data: {
  //   action: "shown"|"opened_settings"|"dismissed_with_risk"|"auto_dismissed",
  //   battery_status: "granted"|"denied"|"unknown",
  //   trust_score: string,
  //   session_dismiss_count: number   // veces que este usuario dismisseó esta sesión
  // }
  | "BATTERY_OPT_MODAL"
  // SIX SIGMA Sprint 1.4 (P1-1) — Métrica rolling de tasa de éxito del
  // pipeline de auto-revive. Es la MÉTRICA DE PROCESO Six Sigma que
  // permite validar A/B empíricamente si las simplificaciones del Sprint 1.4
  // mejoran vs baseline.
  // event_data: {
  //   success_rate: number,     // 0.0 .. 1.0
  //   total: number,             // eventos en la ventana
  //   window_ms: number,         // ancho temporal de la ventana
  //   success_count: number,
  //   fail_count: number,
  //   top_fail_reasons: string[] // hasta 3 razones de fallo dominantes
  // }
  // Emitido cuando: (a) buffer ≥5 eventos Y (b) ≥10min desde último emit.
  //
  // SIX SIGMA Iter 54 — TypeScript strictness cleanup. Eventos usados por
  // `backgroundTask.ts` para telemetría del régimen adaptativo, native FGS
  // y NetInfo. Todos ya se emiten en producción; agregarlos al union sólo
  // elimina los `TS2345` cosméticos sin cambiar el comportamiento.
  | "ADAPTIVE_ACCURACY_FLAG_CHANGED"
  | "NATIVE_FGS_FLAG_CHANGED"
  | "NATIVE_FGS_DRAIN"
  | "PING_HEALTH"
  | "URGENT_RETRY_FLUSH"
  | "ACCURACY_TRANSITION"
  | "ADAPTIVE_RESTART_TRIGGERED"
  | "TASK_MANAGER_CRASH"
  | "FLUSH_LOCK_TIMEOUT"
  | "NET_INFO_INITIAL"
  | "NET_INFO_CHANGE"
  | "AUTOREVIVE_HEALTH";

export type DiagnosticEvent = {
  seq: number;              // monotonically increasing local id
  event_type: DiagnosticEventType;
  event_data: Record<string, any>;
  event_ts: number;         // epoch ms del dispositivo
};

type LogState = {
  events: DiagnosticEvent[];
  nextSeq: number;
};

async function readState(): Promise<LogState> {
  try {
    const raw = await AsyncStorage.getItem(LOG_KEY);
    if (!raw) return { events: [], nextSeq: 1 };
    const parsed = JSON.parse(raw);
    if (!parsed || !Array.isArray(parsed.events)) return { events: [], nextSeq: 1 };
    return {
      events: parsed.events,
      nextSeq: typeof parsed.nextSeq === "number" ? parsed.nextSeq : parsed.events.length + 1,
    };
  } catch {
    return { events: [], nextSeq: 1 };
  }
}

async function writeState(state: LogState): Promise<void> {
  try {
    await AsyncStorage.setItem(LOG_KEY, JSON.stringify(state));
  } catch {
    // ignore — never bubble up
  }
}

/**
 * Registra un evento en el ring buffer. NON-BLOCKING, NEVER THROWS.
 * ~1-3ms por write en gama baja. Ring buffer se auto-trima a 200 items.
 */
export async function logEvent(
  event_type: DiagnosticEventType,
  event_data: Record<string, any> = {}
): Promise<void> {
  try {
    const state = await readState();
    const now = Date.now();
    const evt: DiagnosticEvent = {
      seq: state.nextSeq,
      event_type,
      event_data,
      event_ts: now,
    };
    // SIX SIGMA Iter 43 — Fix #20: purge automático de eventos >48h.
    // Root cause del bug UX "los logs cargan de fechas anteriores": el
    // buffer FIFO acumulaba eventos hasta MAX_EVENTS (2000). En apps con
    // baja actividad de eventos (post-Fix #13), 2000 eventos podían
    // representar >7 días. El export incluía todos → confusión al debug.
    // Fix: en cada logEvent, purgar eventos con event_ts < now - 48h.
    // También al recibir DEVICE_INFO_INVALIDATED se hace purge más agresivo.
    const STALE_MS = 48 * 60 * 60_000;
    if (state.events.length > 0 && (now - state.events[0].event_ts) > STALE_MS) {
      state.events = state.events.filter(e => (now - e.event_ts) <= STALE_MS);
    }
    // En upgrade/downgrade, purgar TODO lo anterior (nueva sesión limpia)
    if (event_type === "DEVICE_INFO_INVALIDATED") {
      state.events = [];
    }
  // SPRINT 1.4 · P1-1 — Interceptor de HYDRATION_AUTOREVIVE para rolling
  // metrics. Cada revive alimenta el ring buffer y, si condiciones se
  // cumplen, emite AUTOREVIVE_HEALTH con success_rate. Fire-and-forget.
  if (event_type === "HYDRATION_AUTOREVIVE") {
    try {
      const success = event_data?.success === true;
      pushAutoreviveOutcomeAndMaybeEmit(success, now, event_data?.source, event_data?.reason);
    } catch { /* nunca bloquear el logger */ }
  }
  state.events.push(evt);
    state.nextSeq += 1;
    // SIX SIGMA Iter 44 (Fase 2 P0-B) — Trim con priority-preserve.
    // Al pasar del MAX_EVENTS, borrar SOLO eventos NO-críticos. Los tipos en
    // CRITICAL_TYPES se preservan para auditoría forense (FGS lifecycle,
    // process exits, VoIP transitions, OEM state) aunque haya spam de
    // rate-limited events.
    if (state.events.length > MAX_EVENTS) {
      const excess = state.events.length - MAX_EVENTS;
      // Estrategia: borrar los `excess` eventos más antiguos que NO sean críticos.
      // Si aún así no alcanzamos MAX_EVENTS (todos los antiguos son críticos),
      // caemos al FIFO simple como fallback para no crecer sin límite.
      const toDelete = new Set<number>();
      let removed = 0;
      for (let i = 0; i < state.events.length && removed < excess; i++) {
        if (!CRITICAL_TYPES.has(state.events[i].event_type)) {
          toDelete.add(i);
          removed++;
        }
      }
      if (removed >= excess) {
        state.events = state.events.filter((_, i) => !toDelete.has(i));
      } else {
        // Fallback FIFO (protección contra crecimiento ilimitado si TODO es
        // crítico — improbable pero defensivo).
        state.events.splice(0, state.events.length - MAX_EVENTS);
      }
    }
    await writeState(state);
  } catch {
    // ignore — logger MUST NEVER break the caller
  }
}

/**
 * Lee eventos con seq > lastSentSeq (para push incremental).
 * Si lastSentSeq no se pasa, devuelve el ring buffer completo (backfill).
 */
export async function getEventsSince(lastSentSeq = 0): Promise<DiagnosticEvent[]> {
  const state = await readState();
  if (lastSentSeq <= 0) return state.events.slice();
  return state.events.filter((e) => e.seq > lastSentSeq);
}

/**
 * Marca hasta qué seq fue enviado exitosamente. Los eventos ya enviados
 * NO se borran del ring buffer (los borra el FIFO cuando llega al máximo);
 * simplemente NO se re-envían.
 */
export async function markSent(lastSeq: number): Promise<void> {
  try {
    await AsyncStorage.setItem(CURSOR_KEY, String(lastSeq));
  } catch {}
}

export async function getLastSentSeq(): Promise<number> {
  try {
    const raw = await AsyncStorage.getItem(CURSOR_KEY);
    return raw ? parseInt(raw, 10) || 0 : 0;
  } catch {
    return 0;
  }
}

/**
 * Estadísticas para debugging (útil en la propia pantalla del super_admin
 * cuando revisas por qué no llegan eventos).
 */
export async function getStats(): Promise<{
  total: number;
  lastSentSeq: number;
  unsent: number;
  firstTs: number | null;
  lastTs: number | null;
}> {
  const state = await readState();
  const lastSentSeq = await getLastSentSeq();
  const unsent = state.events.filter((e) => e.seq > lastSentSeq).length;
  return {
    total: state.events.length,
    lastSentSeq,
    unsent,
    firstTs: state.events[0]?.event_ts ?? null,
    lastTs: state.events[state.events.length - 1]?.event_ts ?? null,
  };
}

/**
 * Reset completo. Solo se usa en logout o al recibir un session_id
 * nuevo (el super_admin re-habilitó diagnósticos con sesión distinta).
 */
export async function resetLog(): Promise<void> {
  try {
    await AsyncStorage.multiRemove([LOG_KEY, CURSOR_KEY]);
  } catch {}
}
