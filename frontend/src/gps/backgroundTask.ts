/**
 * Sentinel X — Background GPS Tracking (VERSIÓN CONSOLIDADA FINAL + OPCIÓN C)
 *
 * Mejoras aplicadas:
 *  ✅ Eliminación FÍSICA de reconfiguración dinámica (causa raíz del bug post-llamada WhatsApp)
 *  ✅ Self-heal mejorado con limpieza de estados y validación de recovery
 *  ✅ Watchdog con ping forzado post-recovery
 *  ✅ Mantenidas todas las funcionalidades críticas del original
 *
 * OPCIÓN C (parche estabilidad post-VoIP):
 *  (1) fetchWithTimeout: captura ambos timeout IDs y los limpia en finally (fix memory leak).
 *  (2) flushQueue: retorna el estado REAL (allSuccess), no siempre true.
 *  (3) Watchdog: valida accuracy <= MAX_ACCURACY_M ANTES de actualizar lastOk.
 *  (4) startBackgroundGps: mantiene el delay protector de 500ms (zombie detection).
 *  (5) Watchdog: timeout duro sobre getCurrentPositionAsync para evitar cuelgue nativo.
 *
 * REQUIERE development build / production build — Expo Go NO soporta esto.
 */

import * as TaskManager from "expo-task-manager";
import * as Location from "expo-location";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { Platform } from "react-native";

import { logEvent } from "@/src/gps/diagnosticsLogger";

export const GPS_BG_TASK = "sentinelx-gps-bg-task";

const LAST_KEY = "sentinelx_gps_bg_last";
// ROLLBACK Iter 43 — Fix #14 (LAST_ATTEMPT_KEY) removido como sospechoso
// principal de la regresión post-VoIP en 1.0.7.
const FIRST_STATIC_KEY = "sentinelx_gps_bg_first_static";
const ACCURACY_KEY = "sentinelx_gps_bg_accuracy";
const TOKEN_KEY = "sentinelx_token";
const BASE_URL_KEY = "sentinelx_base_url";
const QUEUE_KEY = "sentinelx_gps_queue";
const MAX_QUEUE = 50;

// SIX SIGMA Iter 41 — Detección de sesión expirada (HTTP 401).
// ══════════════════════════════════════════════════════════════════════
// Root cause del "corte a las 12h" en logs GPS de guardias: JWT expiraba
// silenciosamente durante turnos largos y todos los pings subsiguientes
// eran rechazados con HTTP 401. El pipeline actual trataba 401 como
// error genérico (retry indefinido), sin notificar al usuario.
//
// Iter 41 aplica dos capas:
//   1. Backend: JWT extendido de 720 → 2880 min (12h → 48h). Cubre turnos
//      extremos con margen (`/app/backend/auth.py` + `.env`).
//   2. Frontend: al detectar 401 en cualquier POST del GPS pipeline (batch
//      o singular), escribimos `sentinelx_auth_expired` con timestamp,
//      emitimos AUTH_EXPIRED, y preservamos la cola. Un banner en la UI
//      lee el flag y ofrece re-login. Tras re-auth, `AuthContext.setSession`
//      limpia el flag.
//
// El flag es idempotente: múltiples 401 no re-emiten el evento en <60s.
export const AUTH_EXPIRED_KEY = "sentinelx_auth_expired";
// ROLLBACK Iter 43 — AUTH_EXPIRED_EVENT const removido junto al Fix #9 emit.
const AUTH_EXPIRED_LOG_THROTTLE_MS = 60_000;

async function markAuthExpired(source: string): Promise<void> {
  try {
    const now = Date.now();
    const prev = await AsyncStorage.getItem(AUTH_EXPIRED_KEY);
    const prevTs = prev ? parseInt(prev, 10) : 0;
    // Persistimos el flag SIEMPRE (para que la UI lo vea inmediatamente),
    // pero solo emitimos el evento AUTH_EXPIRED una vez cada 60s para
    // evitar spam de logs si el pipeline sigue disparando 401 en cadena.
    await AsyncStorage.setItem(AUTH_EXPIRED_KEY, String(now));
    if (now - prevTs >= AUTH_EXPIRED_LOG_THROTTLE_MS) {
      logEvent("AUTH_EXPIRED", { source }).catch(() => {});
// ROLLBACK Iter 43 — DeviceEventEmitter emit removido (Fix #9 revert)
    }
  } catch {
    // Nunca bloqueamos el flujo por logging
  }
}

type QueuedPing = {
  lat: number;
  lng: number;
  precision?: number;
  velocidad?: number;
  heading?: number | null;
  altitude?: number | null;
  altitude_accuracy?: number | null;
  mocked?: boolean | null;
  provider?: string | null;
  heading_source?: string | null;
  regime: string;
  ts: number;
};

const MAX_ACCURACY_M = 300;
const MAX_KMH = 160;

// Cadencia adaptativa por régimen
const PEDESTRIAN_DIST_M = 7;
const VEHICLE_DIST_M = 10;
const VEHICLE_SPEED_MS = 1.67;
// SIX SIGMA Iter 44 (Fase 2 P0) — False-Pedestrian guard.
// Umbrales de velocidad para override anti-jitter GNSS.
// Evidencia empírica (Cristobal Xiaomi + Miguel Samsung 15-jul):
//   • Cristobal: 74% clasificado pedestrian, solo 0.4% en static_heartbeat.
//   • Miguel: 76% pedestrian, solo 10% heartbeat, aunque Samsung clasifica
//     mejor por antiDrift más agresivo.
// Causa: PEDESTRIAN_DIST_M=7m fijo NO considera que el jitter GNSS en
// interiores puede ser 4-8m con accuracy 5-15m. Sin filtro de velocidad,
// una lectura ruidosa (dist=8m, speed=0) ejecta al guardia estático a
// pedestrian → firstStaticAt=null → nunca escala a heartbeat → -60%
// de vida útil de batería.
const QUASI_STATIC_SPEED_MS = 0.5; // 1.8 km/h — umbral "casi quieto"
// IDLE_SPEED_MS (0.3 m/s / 1.1 km/h) reservado para Fase 2 sprint —
// anti-flap sustained (2 samples consecutivos con speed > 1 m/s para salir
// de static_heartbeat). Se dejará documentado hasta que aterricen esos fixes.
const STATIC_INIT_MS = 30_000;
const STATIC_MID_MS = 60_000;
// SPRINT 1.8 T2 — Cap heartbeat static a 90s (antes 3 min) para congelar
// bucket Samsung One UI 6.1 en 10/20. Evidencia ADB S24 (jul 2026): gaps
// >90s permiten degradación silenciosa a bucket=5 (Samsung custom, no-AOSP)
// donde JobScheduler quota se agota → 325 jobs pending → FGS killed 3h.
// Xiaomi HyperOS aguanta 3 min sin problema (no tiene bucket=5), pero 90s
// es inocuo para HyperOS y salva a Samsung.
const STATIC_HB_MS = 90_000;
const STATIC_ESCALATE_1_MS = 5 * 60_000;
const STATIC_ESCALATE_2_MS = 30 * 60_000;

// OPCIÓN C (5): timeout duro para llamadas nativas (getCurrentPositionAsync) dentro del watchdog.
const NATIVE_LOC_TIMEOUT_MS = 8000;

// ══════════════════════════════════════════════════════════════════════════
// SPRINT 1.1 (Six Sigma) — TIMEOUT DURO PARA PUENTE JS↔NATIVO.
// ══════════════════════════════════════════════════════════════════════════
// Motivación empírica (Samsung S24 One UI 7, post-VoIP WhatsApp):
//   Location.startLocationUpdatesAsync se COLGABA sin resolve ni reject
//   tras colgar una llamada (audio focus + location focus del módem X70
//   tarda 2-10s en liberarse). La promesa quedaba huérfana en el puente,
//   secuestrando el mutex `_startInFlight` y bloqueando futuros revives.
//
// Contrato:
//   • Race entre la promesa nativa y un setTimeout hard-cap.
//   • Si el timer gana, rechazamos con `HARD_TIMEOUT:<label>` y CEDEMOS
//     control al Watchdog Kotlin (que sabe que el flag intent sigue true).
//   • Cleanup del timer garantizado incluso si la promesa nativa cuelga
//     (el .finally sobre `p` cancela el timer si la nativa resuelve tarde).
//
// GARANTÍA: la promesa nativa colgada NO se cancela (no podemos abortar
// llamadas Expo), pero SÍ liberamos el hilo JS y el mutex → siguiente
// revive puede intentar limpio.
// ══════════════════════════════════════════════════════════════════════════
function withHardTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  let timerId: ReturnType<typeof setTimeout> | null = null;
  const timeoutPromise = new Promise<T>((_, reject) => {
    timerId = setTimeout(() => reject(new Error(`HARD_TIMEOUT:${label}`)), ms);
  });
  return Promise.race<T>([
    p.finally(() => { if (timerId != null) clearTimeout(timerId); }),
    timeoutPromise,
  ]);
}

function haversine(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const R = 6371e3;
  const toRad = (x: number) => (x * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
}

// ══════════════════════════════════════════════════════════════════════════
// SIX SIGMA Iter 39 R1 — Adaptive time interval (feature-flagged, default OFF)
// ══════════════════════════════════════════════════════════════════════════
// Estrategia Six Sigma (elegida sobre downgrade de accuracy):
//   • Mantener accuracy=High SIEMPRE (safety-first, hardware GNSS activo)
//   • Ajustar timeInterval según régimen del guardia
//   • Downgrade DEFERIDO al próximo revive (nunca urgente ahorrar batería)
//   • Upgrade INMEDIATO con hysteresis de 3 ciclos (evita blinks por jitter)
//
// Escala de timeInterval (ms) por régimen:
//   vehicle / pedestrian / static  → 5_000  (default, sin cambio)
//   static_heartbeat (30-90 min)   → 30_000
//   static_heartbeat (>90 min)     → 60_000
//
// Feature flag: AsyncStorage["sentinelx_adaptive_accuracy"] (default false)
//   → Cuando OFF, regimeToBgConfig retorna siempre {accuracy: High, ti: 5000}
//   → Rollback: setAdaptiveAccuracyEnabled(false)
// ══════════════════════════════════════════════════════════════════════════

const ADAPTIVE_ACCURACY_FLAG_KEY = "sentinelx_adaptive_accuracy";
const ADAPTIVE_TARGET_TI_KEY = "sentinelx_target_time_interval";
const ADAPTIVE_LAST_RESTART_KEY = "sentinelx_adaptive_last_restart_at";

// ══════════════════════════════════════════════════════════════════════════
// SPRINT 1.3 (Fase A) — GNSS FALLBACK LADDER (adaptive accuracy empírico)
// ══════════════════════════════════════════════════════════════════════════
// PROBLEMA (evidencia empírica S24 + Xiaomi 18-jul-2026):
//   Location.Accuracy.High indoors sin cielo visible → el LocationCallback
//   nunca fires, aunque startLocationUpdatesAsync retorne success. La app
//   entra en bucle eterno de "revive success" pero sin PINGs frescos → UI
//   permanentemente en rojo. Batería 18% (S24) o 80% (Xiaomi) da MISMO
//   síntoma → NO es política OS ni batería, es semántica GNSS.
//
// SOLUCIÓN: Ladder empírico degradación/promoción basado en COMPORTAMIENTO:
//   • Degrade: 2 revives success + PING no fresco → step = balanced/low.
//   • Promote: PING con accuracy<20m (GNSS confirmado) o speed>1m/s → up.
//   • Persistencia en AsyncStorage → sobrevive restarts del proceso.
//   • Cero dependencia de proxies (WiFi/battery) que dan falsos positivos.
// ══════════════════════════════════════════════════════════════════════════
const ACCURACY_LADDER_KEY = "sentinelx_accuracy_step";
const INDOOR_STREAK_KEY = "sentinelx_indoor_streak_count";
const INDOOR_STREAK_THRESHOLD = 2; // 2 revives consecutivos sin PING → degrade
const GNSS_CONFIRM_ACCURACY_M = 20; // <20m = fix satelital confirmado
const MOVEMENT_SPEED_MS = 1.0;      // >1m/s = movimiento real
type AccuracyStep = "high" | "balanced" | "low";

// ══════════════════════════════════════════════════════════════════════════
// SPRINT 1.4 · P0-D — FEATURE FLAG GLOBAL DEL LADDER (kill-switch)
// ══════════════════════════════════════════════════════════════════════════
// EVIDENCIA DE CAMPO (log Miguel Espinoza 18-jul-2026, 4min, 8 revives):
//   0 eventos ACCURACY_LADDER_STEP → el ladder nunca ejecutó su degrade
//   ni promote en la sesión. La feature no aportó valor demostrable y
//   añadió superficie de defecto (rama RED del useEffect age-based en
//   GuardScreen intentaba disparar restart quirúrgico → contribuía a los
//   6 exceptions/8 revives).
//
// DECISIÓN Six Sigma: kill-switch por default hasta que un A/B controlado
// demuestre mejora empírica de PING_SUCCESS_RATE en indoor. Cuando el flag
// está OFF, TODAS las funciones del ladder son NO-OPs:
//   • getAccuracyStep() → siempre "high" (comportamiento pre-Sprint 1.3).
//   • setAccuracyStep(), reportPossibleIndoorAndMaybeDegrade(),
//     reportHealthyPingAndMaybePromote() → NO-OP + retornan "high".
//   • _startBackgroundGpsImpl leerá "high" → Location.Accuracy.High.
// ══════════════════════════════════════════════════════════════════════════
const FEATURE_LADDER_ENABLED = false;

/** Lee el step actual del ladder. Default "high" (comportamiento previo). */
async function getAccuracyStep(): Promise<AccuracyStep> {
  // Sprint 1.4 P0-D: kill-switch. Cuando disabled, siempre High.
  if (!FEATURE_LADDER_ENABLED) return "high";
  try {
    const raw = await AsyncStorage.getItem(ACCURACY_LADDER_KEY);
    if (raw === "balanced" || raw === "low" || raw === "high") return raw;
  } catch {}
  return "high";
}

/**
 * Cambia el step del ladder. Emite ACCURACY_LADDER_STEP (crítico) con
 * `trigger` para trazabilidad Six Sigma. Idempotente: si to===from, no-op.
 */
async function setAccuracyStep(
  to: AccuracyStep,
  trigger: "indoor_detected" | "gnss_confirmed" | "movement_promoted" | "manual_reset" | "boot_default",
  extra?: { age_ms?: number; accuracy_m?: number; net_type?: string; speed_ms?: number }
): Promise<AccuracyStep> {
  const from = await getAccuracyStep();
  if (from === to) return from;
  try {
    await AsyncStorage.setItem(ACCURACY_LADDER_KEY, to);
    // Reset del streak counter en cualquier cambio (evita degradar de más).
    await AsyncStorage.setItem(INDOOR_STREAK_KEY, "0");
  } catch {}
  logEvent("ACCURACY_LADDER_STEP", { from, to, trigger, ...(extra || {}) }).catch(() => {});
  return to;
}

/** Traduce step del ladder a la enum de expo-location. */
function stepToExpoAccuracy(step: AccuracyStep): Location.LocationAccuracy {
  switch (step) {
    case "high": return Location.Accuracy.High;         // GNSS satelital (~10m)
    case "balanced": return Location.Accuracy.Balanced; // WiFi + cell (~100m)
    case "low": return Location.Accuracy.Low;           // Cell only (~1km)
  }
}

/**
 * Ajusta timeInterval según el step. En degrade, subimos el intervalo
 * porque un fix WiFi/Cell no requiere sampling denso (menos batería).
 */
function stepToTimeInterval(step: AccuracyStep, base: number): number {
  switch (step) {
    case "high": return base;
    case "balanced": return Math.max(base, 15_000);  // 15s min en balanced
    case "low": return Math.max(base, 30_000);       // 30s min en low
  }
}

/**
 * Incrementa el contador de "revives success pero PING no fresco" y,
 * si supera el threshold, degrada el ladder un escalón.
 * Llamado desde el useEffect age-based de GuardScreen tras un revive
 * exitoso que no restauró la frescura del ping.
 * Retorna el step post-decisión (útil para caller que quiera re-arrancar).
 */
export async function reportPossibleIndoorAndMaybeDegrade(ageMs: number): Promise<AccuracyStep> {
  // Sprint 1.4 P0-D: kill-switch NO-OP.
  if (!FEATURE_LADDER_ENABLED) return "high";
  try {
    const raw = await AsyncStorage.getItem(INDOOR_STREAK_KEY);
    const streak = raw ? Math.max(0, parseInt(raw, 10) || 0) : 0;
    const next = streak + 1;
    await AsyncStorage.setItem(INDOOR_STREAK_KEY, String(next));
    if (next < INDOOR_STREAK_THRESHOLD) {
      return await getAccuracyStep();
    }
    // Degrade
    const cur = await getAccuracyStep();
    const target: AccuracyStep = cur === "high" ? "balanced" : cur === "balanced" ? "low" : "low";
    return await setAccuracyStep(target, "indoor_detected", { age_ms: ageMs });
  } catch {
    return await getAccuracyStep();
  }
}

/**
 * Reporta que un PING llegó con calidad "sana" (GNSS confirmado o
 * movimiento). Promueve el ladder un escalón hacia "high".
 * Llamado desde el TaskManager callback cuando un fix cumple criterios.
 */
export async function reportHealthyPingAndMaybePromote(
  accuracyM: number,
  speedMs: number | null | undefined,
  netType?: string
): Promise<AccuracyStep> {
  // Sprint 1.4 P0-D: kill-switch NO-OP.
  if (!FEATURE_LADDER_ENABLED) return "high";
  try {
    // Reset streak — recibimos PING sano, ya no estamos indoor.
    await AsyncStorage.setItem(INDOOR_STREAK_KEY, "0");
    const cur = await getAccuracyStep();
    if (cur === "high") return cur; // ya en el tope
    const isGnss = accuracyM > 0 && accuracyM < GNSS_CONFIRM_ACCURACY_M;
    const isMoving = typeof speedMs === "number" && speedMs > MOVEMENT_SPEED_MS;
    if (!isGnss && !isMoving) return cur;
    // Promote un escalón
    const target: AccuracyStep = cur === "low" ? "balanced" : "high";
    const trigger = isGnss ? "gnss_confirmed" : "movement_promoted";
    return await setAccuracyStep(target, trigger as any, {
      accuracy_m: accuracyM,
      speed_ms: typeof speedMs === "number" ? speedMs : undefined,
      net_type: netType,
    });
  } catch {
    return await getAccuracyStep();
  }
}

/** Reset manual (debug o toggle OFF/ON explícito). */
export async function resetAccuracyLadder(): Promise<void> {
  try {
    const cur = await getAccuracyStep();
    if (cur !== "high") {
      await setAccuracyStep("high", "manual_reset");
    }
    await AsyncStorage.setItem(INDOOR_STREAK_KEY, "0");
  } catch {}
}
const ADAPTIVE_RESTART_COOLDOWN_MS = 15 * 60_000; // Max 1 restart por 15 min

export type BgConfigParams = {
  accuracy: Location.LocationAccuracy;
  timeInterval: number;
  distanceInterval: number;
};

/**
 * Retorna la config óptima para un régimen dado. Cuando adaptive flag = OFF,
 * retorna la config default (comportamiento pre-Iter39 idéntico).
 *
 * Preservado: signature exportable para uso en tests unitarios futuros.
 */
export function regimeToBgConfig(
  regime: string,
  velocityMs: number,
  staticAgeMs: number,
  adaptiveOn: boolean
): BgConfigParams {
  // Safety-first: sin flag, todo default
  if (!adaptiveOn) {
    return { accuracy: Location.Accuracy.High, timeInterval: 5_000, distanceInterval: 5 };
  }

  // ANTI-RACE: si detectamos movimiento (aunque el regime aún no cambió),
  // NO bajamos el timeInterval. Sube instantáneamente a default.
  if (velocityMs > 0.5) {
    // ROLLBACK Iter 43 — restaurar 5s (comportamiento 1.0.4). Fix #11 (8s)
    // se removió como parte del rollback estratégico tras regresión en 1.0.7.
    return { accuracy: Location.Accuracy.High, timeInterval: 5_000, distanceInterval: 5 };
  }

  switch (regime) {
    case "vehicle":
    case "pedestrian":
    case "static":
      // ROLLBACK Iter 43 — restaurar 5s (comportamiento 1.0.4).
      return { accuracy: Location.Accuracy.High, timeInterval: 5_000, distanceInterval: 5 };
    case "static_heartbeat":
      // 30-90 min: 30s. >90 min: 60s.
      if (staticAgeMs > 90 * 60_000) {
        return { accuracy: Location.Accuracy.High, timeInterval: 60_000, distanceInterval: 20 };
      }
      return { accuracy: Location.Accuracy.High, timeInterval: 30_000, distanceInterval: 10 };
    default:
      return { accuracy: Location.Accuracy.High, timeInterval: 5_000, distanceInterval: 5 };
  }
}

/**
 * @deprecated Iter 38. Use regimeToBgConfig instead. Kept for callers not yet migrated.
 */
// eslint-disable-next-line @typescript-eslint/no-unused-vars
function regimeToAccuracy(_r: string): Location.LocationAccuracy {
  return Location.Accuracy.High;
}

export async function setAdaptiveAccuracyEnabled(enabled: boolean): Promise<void> {
  try {
    await AsyncStorage.setItem(ADAPTIVE_ACCURACY_FLAG_KEY, JSON.stringify(!!enabled));
    logEvent("ADAPTIVE_ACCURACY_FLAG_CHANGED", { enabled: !!enabled }).catch(() => {});
  } catch (e: any) {
    console.warn("[R1] setAdaptiveAccuracyEnabled fail:", e?.message);
  }
}

export async function isAdaptiveAccuracyEnabled(): Promise<boolean> {
  try {
    const raw = await AsyncStorage.getItem(ADAPTIVE_ACCURACY_FLAG_KEY);
    if (!raw) return false;
    return raw === "true" || raw === '"true"' || raw === "1";
  } catch {
    return false;
  }
}

function bgConfig(accuracy: Location.LocationAccuracy, timeInterval: number = 5_000, distanceInterval: number = 5) {
  return {
    accuracy,
    timeInterval,
    distanceInterval,
    deferredUpdatesInterval: 0,
    pausesUpdatesAutomatically: false,
    showsBackgroundLocationIndicator: true,
    activityType: Location.ActivityType.OtherNavigation as any,
    foregroundService:
      Platform.OS === "android"
        ? {
            notificationTitle: "SentinelX en patrullaje",
            notificationBody: "GPS activo.",
            notificationColor: "#00538C",
          }
        : undefined,
  };
}

/**
 * Pre-crea el canal Android con IMPORTANCE_HIGH para evitar que Doze mate el service.
 */
async function ensureGpsChannel(): Promise<boolean> {
  if (Platform.OS !== "android") return true;
  try {
    const Application = await import("expo-application");
    const Notifications = await import("expo-notifications");
    const appId = (Application as any).applicationId || "com.sentinelx.app";
    const channelId = `${appId}:${GPS_BG_TASK}`;
    await Notifications.setNotificationChannelAsync(channelId, {
      name: "GPS de patrullaje",
      description: "Mantiene activa la transmisión de ubicación en segundo plano.",
      importance: Notifications.AndroidImportance.HIGH,
      enableVibrate: false,
      enableLights: false,
      showBadge: false,
      lockscreenVisibility: Notifications.AndroidNotificationVisibility.PUBLIC,
      sound: null,
    });
    return true;
  } catch {
    return false;
  }
}

// ============================================================================
// COLA PERSISTENTE
// ============================================================================

async function readQueue(): Promise<QueuedPing[]> {
  try {
    const raw = await AsyncStorage.getItem(QUEUE_KEY);
    if (!raw) return [];
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

async function writeQueue(q: QueuedPing[]): Promise<void> {
  try {
    await AsyncStorage.setItem(QUEUE_KEY, JSON.stringify(q));
  } catch {}
}

async function enqueuePing(p: QueuedPing): Promise<void> {
  const q = await readQueue();
  q.push(p);
  if (q.length > MAX_QUEUE) q.splice(0, q.length - MAX_QUEUE);
  await writeQueue(q);
}

// ══════════════════════════════════════════════════════════════════════════
// SIX SIGMA Sprint 1 (Enmienda 2) — VENTANA DE RECUPERACIÓN POST-VoIP (TTL)
// ══════════════════════════════════════════════════════════════════════════
// Evidencia empírica (Miguel Samsung S24, builds 113-118): al colgar una
// llamada WhatsApp, el módem Snapdragon X70 tarda 2-10s en renegociar la
// pila de datos. Cualquier HTTP disparado en esa ventana produce una cascada
// de NETWORK_ERROR / socket teardowns que (a) engaña al pipeline haciéndole
// creer que la sesión murió y (b) acumula "radio tail" que One UI penaliza.
//
// Contrato:
//   • markPostVoipRecovery(endedAt?) — arma la ventana: TTL = ended_at + 10s.
//     Si la llamada terminó hace >10s, es no-op (módem ya estable).
//   • isPostVoipRecoveryActive() — gate consultado por flushQueue y
//     getCurrentPositionWithTimeout. OPTIMIZACIÓN (guardrail usuario):
//     caché en memoria a nivel de módulo; AsyncStorage SOLO como fallback
//     cuando la memoria está vacía (proceso recién spawneado).
//   • scheduleDeferredPostVoipFlush() — difiere el flush 10s con su propio
//     try/catch + timeout duro (guardrail usuario: cero Unhandled Promise
//     Rejections aunque el estado de la app cambie durante la espera).
//
// GARANTÍA Samsung/Xiaomi operación normal: sin VoIP, la ventana jamás se
// arma → todos los gates son un simple compare en memoria (<1µs). Cero
// degradación.
// ══════════════════════════════════════════════════════════════════════════

export const POST_VOIP_UNTIL_KEY = "sentinelx_post_voip_until";
export const POST_VOIP_TTL_MS = 10_000;

// Caché en memoria (guardrail TTL): evita lecturas de AsyncStorage en cada
// ping/flush. null = aún no sabemos (proceso frío) → 1 sola lectura lazy.
let _postVoipUntilMem: number | null = null;

export async function markPostVoipRecovery(endedAt?: number): Promise<void> {
  try {
    const base = typeof endedAt === "number" && endedAt > 0 ? endedAt : Date.now();
    const until = base + POST_VOIP_TTL_MS;
    if (until <= Date.now()) {
      // Llamada terminó hace >10s → módem ya estable. No armar ventana,
      // pero sí poblar la caché para que el gate no lea AsyncStorage.
      if (_postVoipUntilMem == null || until > _postVoipUntilMem) _postVoipUntilMem = until;
      return;
    }
    _postVoipUntilMem = until; // memoria PRIMERO (gate inmediato, mismo tick)
    await AsyncStorage.setItem(POST_VOIP_UNTIL_KEY, String(until));
  } catch {
    /* la caché en memoria ya quedó armada; persistencia es best-effort */
  }
}

export async function isPostVoipRecoveryActive(): Promise<boolean> {
  const now = Date.now();
  // Fast-path: memoria caliente (99.9% de las invocaciones).
  if (_postVoipUntilMem != null) return now < _postVoipUntilMem;
  // Fallback: proceso frío (respawn post-kill durante la ventana).
  try {
    const raw = await AsyncStorage.getItem(POST_VOIP_UNTIL_KEY);
    const until = raw ? parseInt(raw, 10) : 0;
    _postVoipUntilMem = Number.isFinite(until) ? until : 0;
    return now < _postVoipUntilMem;
  } catch {
    _postVoipUntilMem = 0; // fail-open: no volver a leer AsyncStorage
    return false;
  }
}

// Timer singleton del flush diferido — idempotente: múltiples revives dentro
// de la misma ventana agendan UN solo flush.
let _deferredPostVoipFlushTimer: ReturnType<typeof setTimeout> | null = null;

export function scheduleDeferredPostVoipFlush(delayMs: number = POST_VOIP_TTL_MS): void {
  if (_deferredPostVoipFlushTimer != null) return; // ya agendado
  _deferredPostVoipFlushTimer = setTimeout(() => {
    _deferredPostVoipFlushTimer = null;
    // Guardrail usuario (Enmienda 3): el flush diferido corre BLINDADO con
    // su propio try/catch + timeout duro de 30s. Si el estado de la app
    // cambió durante la espera (logout, stop manual, otro VoIP), el flush
    // falla silencioso y el ciclo normal reintenta después.
    (async () => {
      let hardTimeoutId: ReturnType<typeof setTimeout> | null = null;
      try {
        const [token, baseUrl] = await Promise.all([
          AsyncStorage.getItem(TOKEN_KEY),
          AsyncStorage.getItem(BASE_URL_KEY),
        ]);
        if (!token || !baseUrl) return;
        const hardTimeout = new Promise<never>((_, reject) => {
          hardTimeoutId = setTimeout(
            () => reject(new Error("TIMEOUT:deferred_post_voip_flush")),
            30_000
          );
        });
        const flushed = await Promise.race([flushQueue(baseUrl, token), hardTimeout]);
        logEvent("POST_VOIP_DEFERRED_FLUSH", {
          success: flushed === true,
          delay_ms: delayMs,
        }).catch(() => {});
      } catch (e: any) {
        logEvent("POST_VOIP_DEFERRED_FLUSH", {
          success: false,
          delay_ms: delayMs,
          err: String(e?.message || e).slice(0, 120),
        }).catch(() => {});
      } finally {
        if (hardTimeoutId != null) clearTimeout(hardTimeoutId);
      }
    })().catch(() => {
      /* doble red de seguridad: jamás propagar rejection al event loop */
    });
  }, delayMs);
}

// Rate-limit del log del gate (evita spam si varios flushes chocan con la
// misma ventana de 10s).
let _lastPostVoipDeferLogAt = 0;

// ══════════════════════════════════════════════════════════════════════════
// SIX SIGMA Iter 38 — Bridge JS ↔ SentinelxLocationService (FGS custom Kotlin)
// ══════════════════════════════════════════════════════════════════════════
// Feature-flagged detrás de AsyncStorage["sentinelx_use_native_fgs"] (leído
// por Kotlin desde RKStorage con el mismo patrón que readGpsActive). Cuando
// la flag está en false (default), estas funciones son NO-OP funcionales:
// el service nativo nunca se arranca desde código Kotlin, y el drain no
// encuentra archivo → retorna 0. Rollback = 1 boolean.
// ══════════════════════════════════════════════════════════════════════════

const NATIVE_FGS_FLAG_KEY = "sentinelx_use_native_fgs";
const NATIVE_PINGS_FILE = "sentinelx_native_pings.jsonl";

/**
 * Activa/desactiva el path de FGS custom nativo.
 *
 * Escribe en AsyncStorage con formato JSON.stringify(bool) — el Kotlin
 * (`GpsReviverWorker.readUseNativeFgs`) reconoce "true"/"\"true\""/"1".
 *
 * NOTA: el cambio se aplica a la próxima invocación del watchdog o al
 * próximo start/stop del GPS. No fuerza un cambio inmediato del service
 * en curso; para eso, el caller debe detener y reiniciar el GPS.
 */
export async function setNativeFgsEnabled(enabled: boolean): Promise<void> {
  try {
    await AsyncStorage.setItem(NATIVE_FGS_FLAG_KEY, JSON.stringify(!!enabled));
    logEvent("NATIVE_FGS_FLAG_CHANGED", { enabled: !!enabled }).catch(() => {});
  } catch (e: any) {
    console.warn("[NATIVE_FGS] setNativeFgsEnabled fail:", e?.message);
  }
}

/**
 * Lee la flag del FGS custom. Default false si nunca se escribió.
 */
export async function isNativeFgsEnabled(): Promise<boolean> {
  try {
    const raw = await AsyncStorage.getItem(NATIVE_FGS_FLAG_KEY);
    if (!raw) return false;
    return raw === "true" || raw === '"true"' || raw === "1";
  } catch {
    return false;
  }
}

/**
 * Consulta el estado real del FGS custom vía SharedPreferences (escrito
 * por SentinelxLocationService.persistStatus). Retorna:
 *   - true  → el service reportó estar vivo en la última transición
 *   - false → el service reportó estar detenido o nunca arrancó
 *   - null  → estado desconocido (Web/iOS, o SharedPrefs no accesible)
 *
 * NOTA: no hay bridge nativo directo a SharedPreferences desde JS. En
 * lugar de eso, el Kotlin también escribe `native_fgs_alive` como archivo
 * plano `native_fgs_status.txt` en filesDir para lectura simétrica al
 * `battery_opt_state.txt`. Esto se agrega en la próxima iter si se necesita.
 * Por ahora esta función retorna null (no bloquea nada).
 */
export async function isNativeFgsAlive(): Promise<boolean | null> {
  return null;
}

/**
 * Drena los pings emitidos por SentinelxLocationService (FGS custom Kotlin)
 * al queue de AsyncStorage. Se invoca antes de cada `flushQueue()`.
 *
 * Formato del archivo (JSONL, cada línea es un JSON válido):
 *   {"lat":.., "lng":.., "precision":.., "velocidad":.., "heading":..,
 *    "altitude":.., "altitude_accuracy":.., "provider":"fused-native",
 *    "regime":"native", "ts":.., "mocked":.., "heading_source":"gps"}
 *
 * Estrategia read-and-truncate atómica:
 *   1. Leer el archivo completo (`File.text()`)
 *   2. Parsear línea por línea (skip malformed)
 *   3. Borrar el archivo (`File.delete()`) — próximas escrituras Kotlin
 *      crean uno nuevo con FileOutputStream(append=true)
 *   4. Mergear los pings parseados al queue de AsyncStorage
 *
 * Race condition mínima: entre paso 1 y 3, Kotlin podría escribir 1-2
 * pings adicionales que se pierden. Aceptable: son GPS points cada 15s
 * y el impacto es <1% de pérdida temporal (recuperable en el siguiente
 * drain porque el file recreado los captura).
 *
 * Retorna el número de pings drenados. Nunca lanza.
 */
export async function drainNativePings(): Promise<number> {
  if (Platform.OS !== "android") return 0;
  try {
    const enabled = await isNativeFgsEnabled();
    if (!enabled) return 0;

    // Import dinámico para evitar carga en iOS/Web
    const FS: any = await import("expo-file-system");
    const File = FS.File;
    const Paths = FS.Paths;
    if (!File || !Paths) return 0;

    const file = new File(Paths.document, NATIVE_PINGS_FILE);
    if (!file.exists) return 0;

    let raw = "";
    try {
      // Sprint 1 (Issue 3) — ROOT CAUSE FIX: File.text() es Promise<string>
      // en expo-file-system 19.x. Sin await, raw.split() lanzaba TypeError
      // → catch → 0 pings drenados SIEMPRE (drain nativo muerto).
      raw = await file.text();
    } catch {
      return 0;
    }
    if (!raw) {
      try { file.delete(); } catch {}
      return 0;
    }

    // Parse JSONL — tolera líneas malformadas
    const lines = raw.split("\n");
    const parsed: QueuedPing[] = [];
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const obj = JSON.parse(trimmed);
        if (
          typeof obj?.lat === "number" &&
          typeof obj?.lng === "number" &&
          typeof obj?.ts === "number"
        ) {
          // Coerción defensiva de nulls JSON a valores esperados por el server
          parsed.push({
            lat: obj.lat,
            lng: obj.lng,
            precision: typeof obj.precision === "number" ? obj.precision : undefined,
            velocidad: typeof obj.velocidad === "number" ? obj.velocidad : undefined,
            heading: typeof obj.heading === "number" ? obj.heading : null,
            altitude: typeof obj.altitude === "number" ? obj.altitude : null,
            altitude_accuracy:
              typeof obj.altitude_accuracy === "number"
                ? obj.altitude_accuracy
                : null,
            mocked: obj.mocked === true ? true : obj.mocked === false ? false : null,
            provider: typeof obj.provider === "string" ? obj.provider : "fused-native",
            heading_source: typeof obj.heading_source === "string" ? obj.heading_source : null,
            regime: typeof obj.regime === "string" ? obj.regime : "native",
            ts: obj.ts,
          });
        }
      } catch {
        // Línea corrupta — skip silencioso
      }
    }

    // Truncar el archivo (Kotlin lo recreará al próximo ping)
    try { file.delete(); } catch {}

    if (parsed.length === 0) return 0;

    // Mergear al queue — respeta MAX_QUEUE y orden temporal
    const existing = await readQueue();
    const merged = existing.concat(parsed).sort((a, b) => a.ts - b.ts);
    // Deduplicación por ts (evita duplicados si el mismo ping se drena 2 veces
    // por race condition de reboot post-crash)
    const seen = new Set<number>();
    const deduped: QueuedPing[] = [];
    for (const p of merged) {
      if (seen.has(p.ts)) continue;
      seen.add(p.ts);
      deduped.push(p);
    }
    if (deduped.length > MAX_QUEUE) {
      deduped.splice(0, deduped.length - MAX_QUEUE);
    }
    await writeQueue(deduped);

    logEvent("NATIVE_FGS_DRAIN", {
      drained: parsed.length,
      final_queue_size: deduped.length,
    }).catch(() => {});

    return parsed.length;
  } catch (e: any) {
    console.warn("[NATIVE_FGS] drainNativePings fail:", e?.message);
    return 0;
  }
}

// ══════════════════════════════════════════════════════════════════════════
// SPRINT 2 (Six Sigma post-Iter 21) — DRAIN DE EVENTOS DEL ALARM RECEIVER.
// ══════════════════════════════════════════════════════════════════════════
// El SentinelXAlarmReceiver escribe eventos JSONL fire-and-forget en
// `filesDir/sentinelx_alarm_events.jsonl` (append-only, thread daemon).
// Aquí los drenamos y los reenviamos al pipeline oficial `logEvent()`
// para que aparezcan en el diagnóstico central junto al resto de la
// telemetría (`HYDRATION_AUTOREVIVE`, `VOIP_END_RECOVERY`, etc.).
//
// TIPOS DE EVENTOS ESPERADOS:
//   - ALARM_FIRED (frecuencia esperada ≤6/hora en régimen normal)
//   - ALARM_SCHEDULED (frecuencia esperada ≤6/hora)
//   - ALARM_CIRCUIT_BREAKER_TRIP (CRÍTICO, esperado 0/día)
//
// FORMATO DEL ARCHIVO:
//   {"type":"ALARM_FIRED","ts":<epoch_ms>,"data":{k:v,...}}\n
//   ...
//
// Estrategia read-and-truncate atómica (igual pattern que drainNativePings).
// Retorna el número de eventos drenados. Nunca lanza.
// ══════════════════════════════════════════════════════════════════════════
const NATIVE_ALARM_EVENTS_FILE = "sentinelx_alarm_events.jsonl";
const ALLOWED_ALARM_EVENT_TYPES = new Set([
  "ALARM_FIRED",
  "ALARM_SCHEDULED",
  "ALARM_CIRCUIT_BREAKER_TRIP",
]);

export async function drainNativeAlarmEvents(): Promise<number> {
  if (Platform.OS !== "android") return 0;
  try {
    // Import dinámico (misma razón que drainNativePings).
    const FS: any = await import("expo-file-system");
    const File = FS.File;
    const Paths = FS.Paths;
    if (!File || !Paths) return 0;

    const file = new File(Paths.document, NATIVE_ALARM_EVENTS_FILE);
    if (!file.exists) return 0;

    let raw = "";
    try {
      // Sprint 1 fix: File.text() es Promise<string> en expo-file-system 19.x.
      raw = await file.text();
    } catch {
      return 0;
    }
    if (!raw) {
      try { file.delete(); } catch {}
      return 0;
    }

    const lines = raw.split("\n");
    let forwarded = 0;
    // Bounded: nunca reenviamos >200 eventos por drain (evita spamming el
    // pipeline si el JS estuvo dormido por horas). Si hay más, los primeros
    // (más antiguos) se pierden — aceptable para telemetría no-crítica.
    const trimmedLines = lines.length > 200 ? lines.slice(lines.length - 200) : lines;

    for (const line of trimmedLines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const obj = JSON.parse(trimmed);
        const type: string | undefined = obj?.type;
        if (!type || !ALLOWED_ALARM_EVENT_TYPES.has(type)) continue;
        const data = (typeof obj?.data === "object" && obj.data !== null) ? obj.data : {};
        // Preservamos el timestamp original del receiver Kotlin adjuntándolo
        // al payload (logEvent le pondrá su propio ts de emisión JS también).
        const payload = {
          ...data,
          native_ts: typeof obj?.ts === "number" ? obj.ts : undefined,
          source: "native_alarm_receiver",
        };
        // Fire-and-forget: si logEvent falla, ignoramos.
        logEvent(type as any, payload).catch(() => {});
        forwarded += 1;
      } catch {
        // Línea corrupta — skip silencioso.
      }
    }

    // Truncar el archivo (Kotlin lo recreará al próximo evento).
    try { file.delete(); } catch {}

    return forwarded;
  } catch (e: any) {
    console.warn("[NATIVE_ALARM] drainNativeAlarmEvents fail:", e?.message);
    return 0;
  }
}

async function hasInternet(): Promise<boolean> {
  try {
    const Network = await import("expo-network");
    const st: any = await Network.getNetworkStateAsync();
    if (st?.isInternetReachable === false) return false;
    if (st?.isConnected === false) return false;
    return true;
  } catch {
    return true;
  }
}

/**
 * OPCIÓN C (1): Fetch con timeout anti-congelamiento.
 * - Captura AMBOS timeout IDs (abort + hardTimeout) y los limpia SIEMPRE en finally.
 * - Evita orphan setTimeouts que sobreviven al termino de la request (memory leak
 *   y wakelocks fantasma que impiden que el hilo JS se ponga en idle).
 */
async function fetchWithTimeout(
  url: string,
  options: RequestInit,
  // SIX SIGMA Iter 44 (Fase 1B) — timeout default 5000 → 9000 ms.
  // Motivación empírica (Cristobal Xiaomi 1.0.9 build 111):
  // Sockets Android 15/HyperOS post-VoIP y post-cambio-de-red tardan
  // 1-4 s en renegociar TLS. Un timeout de 5s aborta antes de que el
  // socket se recupere → 9 errores en 4.5s → 9 socket teardowns → radio
  // Wi-Fi/Modem en estado "TAIL" acumulado (~36s de radio activa por
  // cluster de fallos) → HyperOS penaliza el bucket de la app.
  //
  // 9s (a) da margen para renegociación TLS lenta, (b) evita cluster de
  // errores, (c) sigue siendo mucho menor que el timeout del backend
  // (default 30s en FastAPI/Uvicorn), (d) invisible al usuario porque
  // corre en background.
  //
  // GARANTÍA Samsung: POSTs normales completan en <500 ms. El timeout
  // ampliado NUNCA se dispara en operación normal. Solo actúa como
  // colchón anti-falla en escenarios adversos.
  //
  // GARANTÍA gama baja: modems MediaTek/Unisoc entry-level tardan 2-3s
  // extra en handshake — ahora cubiertos con margen.
  timeoutMs = 9000
): Promise<Response> {
  const controller = new AbortController();
  let abortTimeoutId: any = null;
  let hardTimeoutId: any = null;

  const abortPromise = new Promise<never>((_, reject) => {
    abortTimeoutId = setTimeout(() => {
      try {
        controller.abort();
      } catch {}
      reject(new Error("NETWORK_ABORT_TIMEOUT"));
    }, timeoutMs);
  });

  // Race contra setTimeout puro para escapar cuando OkHttp queda zombie tras VoIP
  // y no respeta el abort. El +500ms da chance al AbortController de disparar limpio
  // en el caso feliz.
  const hardTimeoutPromise = new Promise<never>((_, reject) => {
    hardTimeoutId = setTimeout(
      () => reject(new Error("NETWORK_HARD_TIMEOUT")),
      timeoutMs + 500
    );
  });

  try {
    const response = await Promise.race<Response>([
      fetch(url, { ...options, signal: controller.signal }) as Promise<Response>,
      abortPromise,
      hardTimeoutPromise,
    ]);
    return response;
  } catch (error: any) {
    const msg = error?.message || error?.name || "";
    if (
      error?.name === "AbortError" ||
      msg === "NETWORK_HARD_TIMEOUT" ||
      msg === "NETWORK_ABORT_TIMEOUT"
    ) {
      console.warn(
        `[SentinelX Network] Petición abortada (${msg || error?.name}) tras ~${timeoutMs}ms.`
      );
      throw new Error("NETWORK_TIMEOUT_PROTECTION");
    }
    throw error;
  } finally {
    // FIX MEMORY LEAK: siempre limpiar ambos timers, pase lo que pase.
    if (abortTimeoutId != null) clearTimeout(abortTimeoutId);
    if (hardTimeoutId != null) clearTimeout(hardTimeoutId);
  }
}

/**
 * OPCIÓN C (2): Flush de cola con batch + fallback singular protegido.
 * - Retorna el estado REAL (allSuccess). No más `true` fijo.
 * - Si algo falla y quedan pings en la cola, retornamos false para que el
 *   watchdog / caller pueda diferenciar "todo enviado" vs "quedan pendientes".
 * - Solo actualizamos `sentinelx_gps_bg_lastOk` cuando efectivamente hubo un envío ok.
 */
export async function flushQueue(baseUrl: string, token: string): Promise<boolean> {
  // ══════════════════════════════════════════════════════════════════════
  // SIX SIGMA Sprint 1 (Enmienda 2) — GATE POST-VoIP.
  // Si la ventana de recuperación del módem está activa (10s tras colgar),
  // NO disparamos HTTP: retornamos false (pending) y auto-agendamos el
  // flush diferido. Los pings quedan intactos en la cola (cero pérdida).
  // Costo en operación normal: 1 compare en memoria.
  // ══════════════════════════════════════════════════════════════════════
  try {
    if (await isPostVoipRecoveryActive()) {
      const nowTs = Date.now();
      if (nowTs - _lastPostVoipDeferLogAt >= POST_VOIP_TTL_MS) {
        _lastPostVoipDeferLogAt = nowTs;
        logEvent("FLUSH_DEFERRED_POST_VOIP", { source: "flushQueue_gate" }).catch(() => {});
      }
      scheduleDeferredPostVoipFlush();
      return false;
    }
  } catch {
    /* el gate nunca bloquea el flush */
  }

  // ══════════════════════════════════════════════════════════════════════
  // SIX SIGMA Iter 38 — Drain de pings emitidos por SentinelxLocationService
  // (FGS custom nativo). Se ejecuta ANTES de leer el queue para mergear los
  // pings persistidos por Kotlin al queue de AsyncStorage. Cero deps nuevas,
  // cero fork del pipeline de upload.
  // ══════════════════════════════════════════════════════════════════════
  try {
    await drainNativePings();
  } catch {
    /* nunca bloquear el flush por el drain */
  }

  // ══════════════════════════════════════════════════════════════════════
  // SPRINT 2 (Six Sigma) — Drain de eventos del SentinelXAlarmReceiver.
  // Piggyback en el ciclo de flush existente. El drain es ultra-ligero
  // (JSONL append-only, típicamente <10 líneas por ciclo), fire-and-forget.
  // ══════════════════════════════════════════════════════════════════════
  try {
    await drainNativeAlarmEvents();
  } catch {
    /* nunca bloquear el flush por el drain */
  }

  const q = await readQueue();
  if (q.length === 0) return true;

  // 1) INTENTO BATCH PROTEGIDO
  try {
    const res = await fetchWithTimeout(
      `${baseUrl}/api/v1/gps/ping/batch`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ pings: q }),
      },
      9000 // Iter 44 Fase 1B — batch flush post-VoIP margin
    );

    if (res.ok) {
      await writeQueue([]);
      await AsyncStorage.setItem("sentinelx_gps_bg_lastOk", String(Date.now()));
      logEvent("QUEUE_FLUSH", {
        strategy: "batch",
        sent: q.length,
        remaining: 0,
        all_success: true,
      }).catch(() => {});
      return true;
    }
    // SIX SIGMA Iter 41 — Detección explícita de HTTP 401 (sesión expirada).
    // ─────────────────────────────────────────────────────────────────────
    // Antes de este fix, un 401 caía a la lógica genérica de "not ok" y
    // continuaba reintentando indefinidamente sin notificar al usuario.
    // Ahora: marcamos el flag AUTH_EXPIRED, preservamos la cola (por si
    // el user re-autentica en breve — sus pings recientes NO se pierden),
    // y salimos del ciclo sin caer al fallback singular (que recibiría
    // el mismo 401 en cadena inútil).
    if (res.status === 401) {
      await markAuthExpired("flush_batch_401");
      logEvent("QUEUE_FLUSH", {
        strategy: "batch",
        sent: 0,
        remaining: q.length,
        all_success: false,
        reason: "auth_expired_401",
      }).catch(() => {});
      return false;
    }
    // SIX SIGMA FQ-2 — Fase 403 replicada en el BATCH.
    // ────────────────────────────────────────────────
    // Si el server responde 403 con code="GPS_LIMIT_REACHED" al BATCH
    // completo, es porque el guardia perdió su slot en el pool (VoIP,
    // Doze, handoff). NO caer al fallback singular — cada intento
    // singular reciba el MISMO 403 y con FQ-1 pre-fix la cola quedaba
    // PURGADA. Ahora: preservar la cola, retornar false (pending), y
    // dejar que el próximo ciclo/NetInfo listener reintente cuando el
    // pool tenga slot. El backend con ventana extendida (60 min) suele
    // resolver esto en 1-2 pings más.
    if (res.status === 403) {
      // SIX SIGMA FQ-3 — Default CONSERVADOR ante body no parseable.
      // ─────────────────────────────────────────────────────────────
      // Interpretación estricta del contrato del backend:
      //   • body JSON con detail.code === "GPS_LIMIT_REACHED"
      //       → cuota temporal. Preservar cola.
      //   • body JSON con detail.code definido y distinto
      //       → sesión inválida real. Caer al singular para limpieza.
      //   • body vacío / no-JSON / error de red al leer body (post-VoIP)
      //       → INDETERMINADO. Por defecto conservador: tratar como
      //         transitorio y preservar cola. Un 403 duro genuino
      //         SIEMPRE viene con body JSON (FastAPI HTTPException).
      let errCode: string | null = null;
      let bodyParsed = false;
      try {
        const errBody = await res.clone().json();
        errCode = errBody?.detail?.code ?? null;
        bodyParsed = true;
      } catch { /* bodyParsed=false → tratamos como transitorio */ }
      if (errCode === "GPS_LIMIT_REACHED" || !bodyParsed) {
        logEvent("GPS_LIMIT_REACHED_TEMP", {
          source: "flush_batch",
          queue_size: q.length,
          body_parsed: bodyParsed,
          code: errCode,
        }).catch(() => {});
        // NO purgar, NO fallback singular. Esperar próximo ciclo.
        return false;
      }
      // 403 duro con code explícito (ej "USER_DISABLED", "TENANT_SUSPENDED")
      // → cae al singular para que el path singular haga la limpieza
      // autoritaria.
    }
    // Si el batch no fue ok pero tampoco tiró excepción, dejamos que el fallback
    // singular intente uno por uno (podría ser 413/500 esporádico).
  } catch (_error) {
    // Red inestable en batch: dejamos la cola tal cual, no bloqueamos el hilo.
    // Retornamos false para reflejar el estado real: quedan pings pendientes.
    logEvent("QUEUE_FLUSH", {
      strategy: "batch",
      sent: 0,
      remaining: q.length,
      all_success: false,
      reason: "batch_network_broken",
    }).catch(() => {});
    return false;
  }

  // 2) FALLBACK SINGULAR PROTEGIDO
  const remaining: QueuedPing[] = [];
  let anySent = false;
  let networkBroken = false;

  for (let i = 0; i < q.length; i++) {
    const p = q[i];
    try {
      const r = await fetchWithTimeout(
        `${baseUrl}/api/v1/gps/ping`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            lat: p.lat,
            lng: p.lng,
            precision: p.precision,
            velocidad: p.velocidad,
            heading: p.heading,
            altitude: p.altitude,
            altitude_accuracy: p.altitude_accuracy,
            mocked: p.mocked,
            provider: p.provider,
            heading_source: p.heading_source,
            regime: p.regime,
            // FASE B — Backfill: preservar timestamp de captura ORIGINAL
            // para que el server almacene el ping con la hora real (no
            // la del flush). El server valida contra ventana [-24h, +5min]
            // y cae a now() si está fuera. Sin este ts, la trayectoria
            // post-VoIP queda "aplastada" al momento del flush.
            ts: p.ts,
          }),
        },
        9000 // Iter 44 Fase 1B — singular retry post-VoIP margin
      );

      if (r.status === 401) {
        // SIX SIGMA Iter 41 — Sesión expirada en singular. Preservamos
        // toda la cola restante (ping actual + pendientes) porque no
        // sabemos si el user re-autenticará en breve; si lo hace, sus
        // pings recientes se envían intactos. Cortamos el loop — pedir
        // singular con el mismo token expirado a N pings más produce N
        // 401s idénticos, gasto sin beneficio.
        await markAuthExpired("flush_singular_401");
        remaining.push(p);
        for (let j = i + 1; j < q.length; j++) {
          remaining.push(q[j]);
        }
        await writeQueue(remaining);
        if (anySent) {
          try {
            await AsyncStorage.setItem("sentinelx_gps_bg_lastOk", String(Date.now()));
          } catch {}
        }
        logEvent("QUEUE_FLUSH", {
          strategy: "singular",
          sent: anySent ? i : 0,
          remaining: remaining.length,
          all_success: false,
          reason: "auth_expired_401",
        }).catch(() => {});
        return false;
      }
      if (r.status === 403) {
        // SIX SIGMA FQ-3 — Default CONSERVADOR ante body no parseable.
        // ─────────────────────────────────────────────────────────────
        // Bug histórico (build 50): CUALQUIER 403 → writeQueue([]) purga.
        // Bug intermedio (build 55): body no parseable caía en "duro"
        //   → cola de 30-50 pings post-VoIP se perdía silenciosamente.
        // Ahora: solo purga cuando `errCode` es no-null y ≠ GPS_LIMIT_REACHED.
        // Body vacío o error de parseo (típico post-VoIP mid-response) =
        // se preserva la cola completa.
        let errCode: string | null = null;
        let bodyParsed = false;
        try {
          const errBody = await r.clone().json();
          errCode = errBody?.detail?.code ?? null;
          bodyParsed = true;
        } catch { /* bodyParsed=false → tratamos como transitorio */ }
        if (errCode === "GPS_LIMIT_REACHED" || !bodyParsed) {
          // Cuota temporal o body indeterminado. Preservar el ping
          // actual + todos los que faltan. Cortar el loop — pedir
          // singular a 50 pings más va a recibir 50x el mismo 403.
          // Esperar próximo ciclo/NetInfo.
          remaining.push(p);
          for (let j = i + 1; j < q.length; j++) {
            remaining.push(q[j]);
          }
          logEvent("GPS_LIMIT_REACHED_TEMP", {
            source: "flush_singular",
            preserved: remaining.length,
            already_sent: anySent,
            body_parsed: bodyParsed,
            code: errCode,
          }).catch(() => {});
          await writeQueue(remaining);
          if (anySent) {
            try {
              await AsyncStorage.setItem("sentinelx_gps_bg_lastOk", String(Date.now()));
            } catch {}
          }
          return false;
        }
        // 403 duro CONFIRMADO por body (code explícito, ej "USER_DISABLED"):
        // sesión invalidada por el server. No tiene sentido retener la cola
        // (el server rechazará todo el resto igual).
        logEvent("AUTH_403", {
          source: "flush_singular_hard",
          code: errCode,
          purged: q.length,
        }).catch(() => {});
        await writeQueue([]);
        return true;
      }
      if (r.ok) {
        anySent = true;
      } else {
        remaining.push(p);
      }
    } catch (_error) {
      // CORTAFUEGOS: red inestable post-VoIP. Preservamos el ping actual + los que faltan
      // en la cola local sin más peticiones HTTP y liberamos la CPU.
      remaining.push(p);
      for (let j = i + 1; j < q.length; j++) {
        remaining.push(q[j]);
      }
      networkBroken = true;
      console.warn(
        "[SentinelX Protection] Red inestable post-llamada. Rompiendo flujo de red de forma segura."
      );
      break;
    }
  }

  await writeQueue(remaining);

  if (anySent) {
    try {
      await AsyncStorage.setItem("sentinelx_gps_bg_lastOk", String(Date.now()));
    } catch {}
  }

  // ESTADO REAL: allSuccess sólo si NO quedan pendientes y la red no se cortó.
  const allSuccess = !networkBroken && remaining.length === 0;
  logEvent("QUEUE_FLUSH", {
    strategy: "singular",
    sent: q.length - remaining.length,
    remaining: remaining.length,
    all_success: allSuccess,
    network_broken: networkBroken,
  }).catch(() => {});
  return allSuccess;
}

// ============================================================================
// SIX SIGMA v7 (Iter 25) — Telemetría de red / contadores GLOBALES.
// ────────────────────────────────────────────────────────────────────────────
// CRÍTICO: estas declaraciones DEBEN ir ANTES del TaskManager.defineTask
// porque el closure del headless task (Hermes) no puede acceder a variables
// declaradas después en el orden del archivo cuando el task es invocado
// por Android en background sin el flujo normal de import.
//
// Bug capturado en Iter 24 (build 70+): 32 TASK_MANAGER_CRASH consecutivos
// con "ReferenceError: Property '_pingsTxFail' doesn't exist" porque las
// declaraciones estaban en la línea 1005 y los usos en la línea 754.
// ============================================================================
let _lastNetType: string = "unknown";
let _lastCellGen: string | null = null;
let _pingsTxOk = 0;
let _pingsTxFail = 0;
let _pingsEnqueued = 0;
let _pingsFlushed = 0;
let _lastPingHealthAt = 0;
// SPRINT 1.3 (Fase D) — muestreo PING_SAMPLE
let _pingSampleCounter = 0;
let _lastPingSampleTs = 0;

// ROLLBACK Iter 43 — Fix #13 throttles vars removidas
// SIX SIGMA Iter 42 — Fix #13: PING_HEALTH cadencia 5 min → 15 min.
// Reduce AsyncStorage writes ~66% (de 288 events/día → 96 events/día por
// dispositivo). Esencial para bajar el "score de comportamiento" que
// HyperOS/MIUI usa para clasificar apps como restricted. Perdemos
// granularidad temporal de telemetría (15 min vs 5 min) pero mantenemos
// visibilidad de patrones diarios y horarios largos.
const PING_HEALTH_INTERVAL_MS = 15 * 60_000;  // 15 min

/**
 * SIX SIGMA v7 (Iter 25) — Emite PING_HEALTH periódico cada 5 min.
 * Debe declararse aquí (antes del defineTask) para que el closure headless
 * pueda accederla. Reporta contadores + estado actual de red.
 */
async function maybeEmitPingHealth(): Promise<void> {
  const now = Date.now();
  if (now - _lastPingHealthAt < PING_HEALTH_INTERVAL_MS) return;
  _lastPingHealthAt = now;
  try {
    const q = await readQueue();
    logEvent("PING_HEALTH", {
      tx_ok_since_last: _pingsTxOk,
      tx_fail_since_last: _pingsTxFail,
      enqueued_since_last: _pingsEnqueued,
      flushed_since_last: _pingsFlushed,
      queue_size_now: q.length,
      net_type: _lastNetType,
      cell_gen: _lastCellGen,
    }).catch(() => {});
    _pingsTxOk = 0;
    _pingsTxFail = 0;
    _pingsEnqueued = 0;
    _pingsFlushed = 0;
  } catch { /* silencio */ }
}

// ============================================================================
// TASK PRINCIPAL: GPS_BG_TASK
// ============================================================================

TaskManager.defineTask(GPS_BG_TASK, async ({ data, error }: any) => {
  // SIX SIGMA v6 GAP-B — Try/catch wrapper defensivo (Iter 22).
  // ────────────────────────────────────────────────────────────
  // Root cause: si el body del TaskManager tira excepción no manejada
  // (ej. AsyncStorage timeout post-VoIP, JSON.parse de flag corrupto,
  // división por cero en cálculos de regime), expo-location DEJA DE
  // INVOCAR EL TASK sin logs. GuardScreen sigue viendo isFgsRunning=true
  // pero NO llegan locations → ping muere silenciosamente.
  //
  // Fix: wrapper defensivo con logEvent("TASK_MANAGER_CRASH", ...) que
  // reporta al backend y devuelve control graciosamente. La próxima
  // location del OS reinvocará el task con estado limpio.
  try {
  if (error) {
    console.error("[SentinelX GPS Task] Error:", error);
    return;
  }
  const locations: Location.LocationObject[] = data?.locations || [];
  if (!locations.length) return;

  // SIX SIGMA Iter 44 (Fase 1B.2) — REVERSIÓN de BATCH_TRUNCATED.
  // ─────────────────────────────────────────────────────────────
  // Evidencia empírica (Miguel Samsung 1.0.10 build 113, 15-jul):
  //   • 292 eventos BATCH_TRUNCATED en 80 min = ~4/min → spam
  //   • received.avg = 51.7 locations, max = 175 → COMPORTAMIENTO NORMAL
  //     de expo-location en Android cuando el OS batchea entregas.
  //   • Total dropped: 9248 pings útiles.
  //   • Cada BATCH_TRUNCATED emit = 1 AsyncStorage write extra → carga
  //     de I/O que inflaba score OEM (contraproducente).
  //   • MEMORIA: el original `locations[locations.length - 1]` solo usa
  //     la última posición. La truncación con .slice() NO libera nada
  //     (el array original sigue vivo hasta return del handler).
  //
  // Conclusión: la truncación NO daba beneficio real y SÍ generaba coste.
  // Restauramos el comportamiento original — usar solo la última location.
  // Si algún día expo-location entrega >500 events (patológico), el JS
  // debería sufrir <10 ms de scan por el .length-1 access, insignificante.

  // ROLLBACK Iter 43 — bloque de reintento urgente removido como parte del
  // rollback estratégico. Restaura comportamiento 1.0.4.
  // (Fix #3+#4 originales removidos)

const loc = locations[locations.length - 1];
  const accuracy = loc.coords.accuracy ?? 9999;
  if (accuracy > MAX_ACCURACY_M) return;

  const lat = loc.coords.latitude;
  const lng = loc.coords.longitude;
  const speed = loc.coords.speed ?? 0;
  const now = Date.now();

  // ══════════════════════════════════════════════════════════════════════
  // SPRINT 1.3 (Fase A) — Promoción del ladder al recibir un PING sano.
  // ══════════════════════════════════════════════════════════════════════
  // Criterios (empíricos, no proxies OS):
  //   • accuracy < 20m → GNSS confirmado (fix satelital) → promote.
  //   • speed > 1 m/s → movimiento real → probablemente outdoor → promote.
  // Fire-and-forget: NUNCA bloquear el pipeline de ingestión de PINGs.
  // La promoción se aplicará en el próximo restart del TaskManager (el
  // step nuevo se lee en _startBackgroundGpsImpl). En el meantime, seguimos
  // recibiendo fixes en el step actual — ganancia progresiva.
  // ══════════════════════════════════════════════════════════════════════
  try {
    reportHealthyPingAndMaybePromote(accuracy, speed).catch(() => {});
  } catch { /* nunca bloquear */ }


  const headingRaw =
    loc.coords.heading != null && loc.coords.heading >= 0 ? loc.coords.heading : null;
  const altitude = loc.coords.altitude ?? null;
  const altitudeAccuracy = loc.coords.altitudeAccuracy ?? null;
  const mocked = (loc as any).mocked === true;
  const provider = Platform.OS === "ios" ? "ios-corelocation" : "android-fused";

  let last: { lat: number; lng: number; t: number; acc: number; regime?: string } | null = null;
  try {
    const raw = await AsyncStorage.getItem(LAST_KEY);
    if (raw) last = JSON.parse(raw);
  } catch {}


  const dist = last ? haversine(last, { lat, lng }) : Infinity;

  let heading: number | null = headingRaw;
  let headingSource: "gnss" | "derived" | null = headingRaw != null ? "gnss" : null;
  if (heading == null && last && dist >= 5) {
    const phi1 = (last.lat * Math.PI) / 180;
    const phi2 = (lat * Math.PI) / 180;
    const dLambda = ((lng - last.lng) * Math.PI) / 180;
    const y = Math.sin(dLambda) * Math.cos(phi2);
    const x =
      Math.cos(phi1) * Math.sin(phi2) - Math.sin(phi1) * Math.cos(phi2) * Math.cos(dLambda);
    heading = ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
    headingSource = "derived";
  }

  if (last) {
    const dtSec = Math.max(0.5, (now - last.t) / 1000);
    const impliedKmH = (dist / 1000) / (dtSec / 3600);
    if (impliedKmH > MAX_KMH) return;
  }

  let firstStaticAt: number | null = null;
  try {
    const rawFs = await AsyncStorage.getItem(FIRST_STATIC_KEY);
    if (rawFs) firstStaticAt = JSON.parse(rawFs);
  } catch {}

  const inStatic = firstStaticAt != null;
  const lastAcc = last?.acc ?? Infinity;
  const antiDrift = inStatic && (accuracy > 200 || dist <= Math.max(lastAcc, accuracy));

  // ══════════════════════════════════════════════════════════════════════════
  // SIX SIGMA Iter 44 (Fase 2 P0) — FALSE-PEDESTRIAN GUARD
  // ══════════════════════════════════════════════════════════════════════════
  // Umbral pedestrian dinámico: escala con accuracy para NO clasificar jitter
  // GNSS como movimiento real. Guardias en garita con accuracy=8m verían
  // dist=8m ocasional (jitter puro) → sin este guard, se clasificaban
  // pedestrian y se les tumbaba de static_heartbeat.
  //
  // GARANTÍA Samsung: en operación normal Samsung reporta accuracy típica
  // 3-6m → dynPedestrianDist ≈ max(7, 6-12m) ≈ 7-12m. Muy similar al 7m
  // original. Solo cambia comportamiento en escenarios adversarios (accuracy
  // alta), donde ambos vendors se benefician.
  const dynPedestrianDist = Math.max(PEDESTRIAN_DIST_M, 2 * accuracy);
  const speedQuasiStatic = speed < QUASI_STATIC_SPEED_MS;
  // ══════════════════════════════════════════════════════════════════════════
  // SIX SIGMA Iter 44 (Fase 2 P0.5 v2) — GAP_DURATION con idempotencia
  // ══════════════════════════════════════════════════════════════════════════
  // Bug empírico (Cristobal Xiaomi 1.0.12 build 116, 16-jul):
  //   • 997 eventos GAP_DURATION en 22h → saturó el logger (1000 event cap).
  //   • Expulsó del log a OEM_RESTRICTION_STATUS, VOIP_STATE_CHANGE, FGS
  //     lifecycle → auditoría CIEGA.
  //
  // Causa raíz: usábamos `last.t` (LAST_KEY) que solo se actualiza en POST OK.
  // Si la red está caída 5h, cada ping calcula gap = 5h y loguea.
  //
  // Fix (guardrails):
  //   1. Nuevo tracking: sentinelx_last_ping_processed_at → se escribe SIEMPRE
  //      al final del pipeline (regardless de POST success).
  //   2. Rate-limit persistente: sentinelx_last_gap_emit_at con ventana 5 min.
  //   3. Escalación: gap >= 30min → LONG_FREEZE (diferente semántica que
  //      GAP_DURATION típico 60s-30min).
  //
  // GARANTÍA Samsung: en operación normal ping cada 8s → nunca hay gap>60s
  // → NUNCA emite. Cero degradación.
  if (last) {
    let lastProcessedRaw: string | null = null;
    try {
      lastProcessedRaw = await AsyncStorage.getItem("sentinelx_last_ping_processed_at");
    } catch {}
    const lastProcessed = lastProcessedRaw ? parseInt(lastProcessedRaw, 10) : last.t;
    const gapMs = now - lastProcessed;
    // Solo emitir si (a) gap real ≥60s Y (b) rate-limit permite Y (c) no
    // es outlier absurdo (>6h probable reinstall/reloj).
    if (gapMs >= 60_000 && gapMs < 6 * 60 * 60 * 1000) {
      let lastEmitRaw: string | null = null;
      try {
        lastEmitRaw = await AsyncStorage.getItem("sentinelx_last_gap_emit_at");
      } catch {}
      const lastEmit = lastEmitRaw ? parseInt(lastEmitRaw, 10) : 0;
      // Rate-limit 5 min — evita re-emitir el mismo gap si otros pings
      // llegan seguidos. Se salta el rate-limit si el gap actual es
      // significativamente mayor al último reportado (escalación).
      const RATE_LIMIT_MS = 5 * 60 * 1000;
      const rateLimitOk = (now - lastEmit) >= RATE_LIMIT_MS;
      if (rateLimitOk) {
        try {
          await AsyncStorage.setItem("sentinelx_last_gap_emit_at", String(now));
        } catch {}
        // Categoría del evento: LONG_FREEZE para gaps >30min (probable
        // Doze/kill/freeze); GAP_DURATION para 60s-30min (probable red).
        const isLongFreeze = gapMs >= 30 * 60 * 1000;
        (async () => {
          try {
            let voip_state: string | null = null;
            let voip_ended_recently = false;
            try {
              const vr = await import("./voipStateReader");
              const v = await vr.readVoipState();
              if (v) {
                voip_state = v.state;
                voip_ended_recently =
                  v.state === "idle" &&
                  !!v.ended_at &&
                  (now - v.ended_at) < 60_000;
              }
            } catch {}
            logEvent(isLongFreeze ? "LONG_FREEZE" : "GAP_DURATION", {
              gap_ms: gapMs,
              gap_seconds: Math.round(gapMs / 1000),
              gap_minutes: Math.round(gapMs / 60000),
              regime_last: last.regime ?? null,
              last_accuracy: lastAcc,
              current_accuracy: accuracy,
              speed_current: Math.round(speed * 100) / 100,
              voip_state,
              voip_ended_recently,
              source: "single_emit_after_rate_limit",
            }).catch(() => {});
          } catch { /* silent */ }
        })();
      }
    }
  }

  // ══════════════════════════════════════════════════════════════════════════
  // SIX SIGMA Iter 44 (Fase 2 P1) — VOIP_STATE_CHANGE telemetry
  // ══════════════════════════════════════════════════════════════════════════
  // Compara estado VoIP actual vs último visto y emite evento en transiciones.
  // Objetivo: correlacionar la muerte de Samsung post-primera-llamada con la
  // señal empírica del listener nativo (VoipStateManager.kt).
  (async () => {
    try {
      const vr = await import("./voipStateReader");
      const v = await vr.readVoipState();
      const curState = v?.state ?? "none";
      const lastRaw = await AsyncStorage.getItem("sentinelx_voip_last_state").catch(() => null);
      const lastState = lastRaw || "none";
      if (curState !== lastState) {
        await AsyncStorage.setItem("sentinelx_voip_last_state", curState).catch(() => {});
        // SIX SIGMA Sprint 1 (Enmienda 2) — transición active→idle = fin de
        // llamada VoIP detectado desde el pipeline background (cubre el caso
        // donde el guardia NO abre la app tras colgar). Armamos la ventana
        // post-VoIP para que flushQueue/getCurrentPosition no golpeen el
        // módem en renegociación.
        if (lastState === "active" && curState === "idle") {
          try { await markPostVoipRecovery(v?.ended_at); } catch { /* no-op */ }
        }
        logEvent("VOIP_STATE_CHANGE", {
          from: lastState,
          to: curState,
          since: v?.since ?? null,
          ended_at: v?.ended_at ?? null,
          duration_ms: (v?.state === "idle" && v?.ended_at && v?.since)
            ? v.ended_at - v.since
            : null,
          source: v?.source ?? null,
        }).catch(() => {});
      }
    } catch { /* nunca romper el pipeline */ }
  })();

  // SIX SIGMA Iter 44 (Fase 2 P0.5 v2) — Marcar procesamiento del ping
  // Se ejecuta SIEMPRE al pasar por aquí (regardless de POST success).
  // Usado por GAP_DURATION arriba para el próximo ping.
  AsyncStorage.setItem("sentinelx_last_ping_processed_at", String(now)).catch(() => {});

  // CELL-TOWER / DOZE HEARTBEAT
  const isCellTower = accuracy > 150;
  if (isCellTower) {
    if (!last || now - last.t >= STATIC_HB_MS) {
      const token2 = await AsyncStorage.getItem(TOKEN_KEY);
      const baseUrl2 = await AsyncStorage.getItem(BASE_URL_KEY);
      if (token2 && baseUrl2) {
        const cellPing = {
          lat,
          lng,
          precision: accuracy,
          velocidad: speed,
          heading: null as null,
          altitude,
          altitude_accuracy: altitudeAccuracy,
          mocked,
          provider,
          heading_source: null as null,
          regime: "cell_heartbeat",
        };
        try {
          const r = await fetchWithTimeout(`${baseUrl2}/api/v1/gps/ping`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${token2}`,
            },
            body: JSON.stringify(cellPing),
          });
          if (r.ok) {
            await AsyncStorage.setItem(
              LAST_KEY,
              JSON.stringify({ lat, lng, t: now, acc: accuracy, regime: "cell_heartbeat" })
            );
            await AsyncStorage.setItem("sentinelx_gps_bg_lastOk", String(now));
          } else if (r.status === 403) {
            // SIX SIGMA FQ-3 — Default CONSERVADOR ante body no parseable.
            // Solo apagar FGS cuando `errCode` confirme explícitamente
            // sesión invalidada (no-null y ≠ GPS_LIMIT_REACHED).
            let errCode: string | null = null;
            let bodyParsed = false;
            try {
              const errBody = await r.clone().json();
              errCode = errBody?.detail?.code ?? null;
              bodyParsed = true;
            } catch { /* bodyParsed=false → tratamos como transitorio */ }
            if (errCode === "GPS_LIMIT_REACHED" || !bodyParsed) {
              logEvent("GPS_LIMIT_REACHED_TEMP", {
                source: "bg_task_cell_ping",
                body_parsed: bodyParsed,
                code: errCode,
              }).catch(() => {});
              // no return especial — el heartbeat estático simplemente falló
              // este tick, el próximo lo reintentará sin más. FGS PRESERVADO.
            } else {
              // 403 duro CONFIRMADO (code explícito ≠ GPS_LIMIT_REACHED)
              // → sesión invalidada real. Apagar FGS y sincronizar flag.
              await Location.stopLocationUpdatesAsync(GPS_BG_TASK).catch(() => {});
              await AsyncStorage.setItem("sentinelx_gps_active", JSON.stringify(false));
              logEvent("AUTH_403", { source: "bg_task_cell_ping", code: errCode }).catch(() => {});
            }
          }
        } catch {
          await enqueuePing({ ...cellPing, ts: now });
        }
      }
    }
    return;
  }

  // Determinar régimen
  let regime: "vehicle" | "pedestrian" | "static_heartbeat" | "static" = "static";
  let shouldSend = false;

  if (!last) {
    shouldSend = true;
    // SIX SIGMA Iter 44 (Fase 2 P0) — Primera clasificación considera velocidad.
    // Antes: default pedestrian → introducía sesgo hacia false-pedestrian.
    // Ahora: si velocidad casi-cero, empezamos en static (más honesto).
    if (speed >= VEHICLE_SPEED_MS) {
      regime = "vehicle";
    } else if (speedQuasiStatic) {
      regime = "static";
      firstStaticAt = now; // Empezar a contar tiempo estático desde el primer ping
    } else {
      regime = "pedestrian";
    }
    if (regime !== "static") firstStaticAt = null;
  } else if (speed >= VEHICLE_SPEED_MS && dist >= VEHICLE_DIST_M && !antiDrift) {
    regime = "vehicle";
    shouldSend = true;
    firstStaticAt = null;
  } else if (
    // SIX SIGMA Iter 44 (Fase 2 P0) — Pedestrian requiere DISTANCIA suficiente
    // (dinámica con accuracy) Y velocidad NO cuasi-estática. Un guardia con
    // jitter GNSS que reporta dist=8m + speed=0.1 m/s NO es pedestrian.
    dist >= dynPedestrianDist &&
    !speedQuasiStatic &&
    !antiDrift
  ) {
    regime = "pedestrian";
    shouldSend = true;
    firstStaticAt = null;
  } else {
    if (firstStaticAt == null) firstStaticAt = now;
    const staticAge = now - firstStaticAt;
    const staticGap =
      staticAge < STATIC_ESCALATE_1_MS
        ? STATIC_INIT_MS
        : staticAge < STATIC_ESCALATE_2_MS
        ? STATIC_MID_MS
        : STATIC_HB_MS;

    // ROLLBACK Iter 43 — restaurar gate original `now - last.t >= staticGap`.
    // Fix #14 (LAST_ATTEMPT_KEY) fue removido como sospechoso principal de
    // la regresión post-VoIP en 1.0.7 (notificación FGS desaparecía al
    // colgar la primera llamada). Comportamiento restaurado al de 1.0.4.
    if (last && (now - last.t >= staticGap)) {
      regime = staticAge >= STATIC_ESCALATE_2_MS ? "static_heartbeat" : "static";
      shouldSend = true;
    } else if (!last) {
      // Primera vez: send inmediato
      regime = "static";
      shouldSend = true;
    } else {
      try {
        await AsyncStorage.setItem(FIRST_STATIC_KEY, JSON.stringify(firstStaticAt));
      } catch {}
      return;
    }
  }

  // ══════════════════════════════════════════════════════════════════════════
  // SIX SIGMA Iter 39 R1 — Adaptive Time Interval (feature-flagged)
  // ══════════════════════════════════════════════════════════════════════════
  // Este bloque:
  //   1. Calcula el target timeInterval según regime + velocity + staticAge
  //   2. Persiste el target en AsyncStorage (para el próximo guardedReviveGps)
  //   3. Hysteresis de 3 ciclos: si detectamos velocidad sostenida > 1.0 m/s
  //      Y el target actual es > 5000ms → force stop+start con target=5000
  //      (upgrade inmediato)
  //   4. Downgrade NUNCA es urgente → no restart, solo escribir intent
  //   5. Log ACCURACY_TRANSITION siempre (incluso con flag OFF, dry-run mode)
  //
  // Rate limit: max 1 stop+restart cada 15 min (ADAPTIVE_RESTART_COOLDOWN_MS)
  // ══════════════════════════════════════════════════════════════════════════

  // ══════════════════════════════════════════════════════════════════════
  // SPRINT 1.3 (Fase D) — PING_SAMPLE (muestreo 1/10 de PINGs).
  // ──────────────────────────────────────────────────────────────────────
  // Emitido AQUÍ (post-clasificación de regime) porque necesita el regime
  // real. Muestreo módulo-10 en memoria; cero I/O, cero coste operacional.
  // Habilita QA empírico para discriminar fixes GNSS/WiFi/Cell.
  // ══════════════════════════════════════════════════════════════════════
  try {
    _pingSampleCounter = (_pingSampleCounter + 1) % 10;
    if (_pingSampleCounter === 0) {
      const prevSampleTs = _lastPingSampleTs;
      _lastPingSampleTs = now;
      const laddStep = await getAccuracyStep();
      logEvent("PING_SAMPLE", {
        accuracy_m: Math.round(accuracy),
        net_type: _lastNetType,
        regime,
        age_ms_since_last: prevSampleTs > 0 ? (now - prevSampleTs) : 0,
        speed_ms: typeof speed === "number" ? Math.round(speed * 100) / 100 : null,
        ladder_step: laddStep,
      }).catch(() => {});
    }
  } catch { /* muestreo NUNCA bloquea el pipeline */ }

  try {
    const adaptiveOn = await isAdaptiveAccuracyEnabled();
    const currentStaticAge = firstStaticAt ? now - firstStaticAt : 0;
    const target = regimeToBgConfig(regime, speed, currentStaticAge, adaptiveOn);
    const targetTi = target.timeInterval;

    // Lee target previo (o null si primera vez)
    const prevRaw = await AsyncStorage.getItem(ADAPTIVE_TARGET_TI_KEY);
    const prevTi = prevRaw ? parseInt(prevRaw, 10) : 5000;

    // Log siempre (para poder ver EN LOGS qué haría el escalador aunque flag OFF)
    if (prevTi !== targetTi) {
      logEvent("ACCURACY_TRANSITION", {
        from_ti: prevTi,
        to_ti: targetTi,
        regime,
        velocity_ms: Math.round(speed * 100) / 100,
        static_age_ms: currentStaticAge,
        adaptive_on: adaptiveOn,
      }).catch(() => {});
    }

    // Persistir target (usado por guardedReviveGps)
    if (targetTi !== prevTi) {
      await AsyncStorage.setItem(ADAPTIVE_TARGET_TI_KEY, String(targetTi));
    }

    // Hysteresis 3 ciclos para UPGRADE inmediato (movement detected)
    // Solo aplica si flag ON y estamos escalando (targetTi < prevTi)
    if (adaptiveOn && targetTi < prevTi && speed > 1.0) {
      const HYSTERESIS_KEY = "sentinelx_movement_sustained_count";
      const countRaw = await AsyncStorage.getItem(HYSTERESIS_KEY);
      const count = countRaw ? parseInt(countRaw, 10) : 0;
      const newCount = count + 1;
      await AsyncStorage.setItem(HYSTERESIS_KEY, String(newCount));

      if (newCount >= 3) {
        // 3 ciclos sostenidos con velocity > 1.0 m/s → force restart
        const lastRestartRaw = await AsyncStorage.getItem(ADAPTIVE_LAST_RESTART_KEY);
        const lastRestart = lastRestartRaw ? parseInt(lastRestartRaw, 10) : 0;
        if (now - lastRestart >= ADAPTIVE_RESTART_COOLDOWN_MS) {
          await AsyncStorage.setItem(ADAPTIVE_LAST_RESTART_KEY, String(now));
          await AsyncStorage.setItem(HYSTERESIS_KEY, "0");
          logEvent("ADAPTIVE_RESTART_TRIGGERED", {
            reason: "movement_sustained_3_cycles",
            new_ti: targetTi,
            velocity_ms: Math.round(speed * 100) / 100,
          }).catch(() => {});
          // Restart async (no bloquear el task handler)
          Location.stopLocationUpdatesAsync(GPS_BG_TASK)
            .then(() =>
              Location.startLocationUpdatesAsync(
                GPS_BG_TASK,
                bgConfig(target.accuracy, target.timeInterval, target.distanceInterval)
              )
            )
            .catch((e: any) =>
              console.warn("[R1] adaptive restart failed:", e?.message)
            );
        }
      }
    } else {
      // Sin movimiento sostenido → reset counter
      await AsyncStorage.setItem("sentinelx_movement_sustained_count", "0");
    }
  } catch (e: any) {
    // Nunca bloquear el flujo principal por adaptive
    console.warn("[R1] adaptive TI eval failed:", e?.message);
  }

  // Reconfiguración dinámica ELIMINADA físicamente. Precisión fija High.
  try {
    if (firstStaticAt == null) await AsyncStorage.removeItem(FIRST_STATIC_KEY);
    else await AsyncStorage.setItem(FIRST_STATIC_KEY, JSON.stringify(firstStaticAt));
  } catch {}

  if (!shouldSend) return;


  let token = await AsyncStorage.getItem(TOKEN_KEY);
  if (!token || token.length < 20) {
    try {
      const { storage } = await import("@/src/utils/storage");
      const fresh = await storage.secureGet<string>(TOKEN_KEY, "");
      if (fresh && fresh.length >= 20) {
        token = fresh;
        await AsyncStorage.setItem(TOKEN_KEY, fresh);
      }
    } catch {}
  }
  const baseUrl = await AsyncStorage.getItem(BASE_URL_KEY);
  if (!token || !baseUrl) {
    try {
      await AsyncStorage.setItem("sentinelx_gps_bg_lastErr", `${Date.now()}|no-creds`);
    } catch {}
    return;
  }

  const pingBody = {
    lat,
    lng,
    precision: accuracy,
    velocidad: speed,
    heading,
    altitude,
    altitude_accuracy: altitudeAccuracy,
    mocked,
    provider,
    heading_source: headingSource,
    regime,
  };

  let directOk = false;
  try {
    const res = await fetchWithTimeout(`${baseUrl}/api/v1/gps/ping`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(pingBody),
    });

    if (res.status === 403) {
      // SIX SIGMA FQ-3 — Default CONSERVADOR ante body no parseable.
      // ─────────────────────────────────────────────────────────────
      // Este es el path crítico: el ping principal del background task.
      // Si erróneamente apagamos el FGS aquí, el watchdog Kotlin NO lo
      // revive (porque el flag se envenena a false) y el guardia queda
      // silencioso HASTA que toque el toggle manualmente.
      //
      // Nuevo contrato:
      //   • body JSON con detail.code === "GPS_LIMIT_REACHED"
      //       → cuota temporal (VoIP/Doze). Preservar FGS + encolar.
      //   • body JSON con detail.code definido y distinto
      //       → sesión inválida real (USER_DISABLED, TENANT_SUSPENDED, etc).
      //         Apagar FGS + envenenar flag intencionalmente.
      //   • body vacío / no-JSON / parse failure (post-VoIP mid-body)
      //       → INDETERMINADO. Default: preservar FGS + encolar.
      //         Un 403 duro genuino de FastAPI SIEMPRE incluye body JSON.
      let errCode: string | null = null;
      let bodyParsed = false;
      try {
        const errBody = await res.clone().json();
        errCode = errBody?.detail?.code ?? null;
        bodyParsed = true;
      } catch { /* bodyParsed=false → tratamos como transitorio */ }
      if (errCode === "GPS_LIMIT_REACHED" || !bodyParsed) {
        // Cuota temporal O body indeterminado → NO detener FGS.
        // Encolar y dejar que el ciclo normal + NetInfo listener
        // reintenten. El backend con ventana extendida (60 min) suele
        // resolver esto en 1-2 pings más.
        logEvent("GPS_LIMIT_REACHED_TEMP", {
          source: "bg_task_ping",
          regime,
          body_parsed: bodyParsed,
          code: errCode,
        }).catch(() => {});
        await enqueuePing(pingBody);
        return;
      }
      // 403 duro CONFIRMADO por body con code explícito → sesión inválida.
      // Apagar FGS + envenenar flag intencionalmente para que el watchdog
      // Kotlin NO reviva un servicio terminado autoritariamente por el server.
      await Location.stopLocationUpdatesAsync(GPS_BG_TASK).catch(() => {});
      // NO limpiar LAST_KEY/FIRST_STATIC_KEY — causa gap en el mapa.
      await AsyncStorage.removeItem(ACCURACY_KEY);
      // FIX #4 (Fragmento 3): El servidor invalidó la sesión y detuvimos el FGS
      // autónomamente. Debemos sincronizar el flag a false para que el watchdog
      // nativo Kotlin NO reviva un servicio explícitamente terminado por el server.
      // GuardScreen no se entera de este 403 → su useEffect nunca dispara false.
      await AsyncStorage.setItem("sentinelx_gps_active", JSON.stringify(false));
      logEvent("AUTH_403", { source: "bg_task_ping", regime, code: errCode }).catch(() => {});
      return;
    }

    if (res.ok) {
      directOk = true;
      _pingsTxOk++;  // SIX SIGMA v7 (Iter 24) — telemetría de red
      await AsyncStorage.setItem(
        LAST_KEY,
        JSON.stringify({ lat, lng, t: now, acc: accuracy, regime })
      );
      await AsyncStorage.setItem("sentinelx_gps_bg_lastOk", String(now));
    } else {
      _pingsTxFail++;
      try {
        await AsyncStorage.setItem("sentinelx_gps_bg_lastErr", `${now}|http-${res.status}`);
      } catch {}
      // SIX SIGMA Iter 41 — Detección de 401 en el ping singular directo.
      // Complementa la detección en flushQueue (batch/singular). Cubre el
      // path donde el POST directo del ping actual (no la cola) recibe 401.
      if (res.status === 401) {
        await markAuthExpired("bg_task_ping_401");
      }
    }
    // SIX SIGMA v7 (Iter 24) — Emitir PING_HEALTH cada 15 min (side-effect no bloqueante).
    maybeEmitPingHealth().catch(() => {});
  } catch (e: any) {
    _pingsTxFail++;
    // ROLLBACK Iter 43 — throttles Fix #13 y flag retry_urgent Fix #4 removidos.
    // Comportamiento restaurado al de 1.0.4.
    try {
      await AsyncStorage.setItem(
        "sentinelx_gps_bg_lastErr",
        `${now}|net-${String(e?.message || e).slice(0, 50)}`
      );
    } catch {}
    logEvent("NETWORK_ERROR", {
      source: "bg_task_ping",
      message: String(e?.message || e).slice(0, 100),
      regime,
    }).catch(() => {});
  }

  if (directOk) {
    try {
      const q = await readQueue();
      if (q.length > 0) {
        await flushQueue(baseUrl, token);
      }
    } catch {}
    return;
  }

  await enqueuePing({ ...pingBody, ts: now });
  } catch (crashErr: any) {
    // SIX SIGMA v6 GAP-B — Silent throw defensivo.
    // Cualquier excepción no manejada en el body del TaskManager haría
    // que expo-location dejara de invocar el task. Aquí la capturamos,
    // reportamos, y devolvemos control. El OS reinvocará normalmente
    // en la próxima location.
    try {
      await AsyncStorage.setItem(
        "sentinelx_gps_bg_lastErr",
        `${Date.now()}|task-crash-${String(crashErr?.message || crashErr).slice(0, 60)}`
      );
    } catch {}
    logEvent("TASK_MANAGER_CRASH", {
      source: "bg_task_defineTask",
      message: String(crashErr?.message || crashErr).slice(0, 200),
      stack: String(crashErr?.stack || "").slice(0, 300),
    }).catch(() => {});
  }
});

// ============================================================================
// WATCHDOG TASK — SELF-HEAL MEJORADO (con timeout nativo y validación de recovery)
// ============================================================================

const GPS_WATCHDOG_TASK = "sentinelx-gps-watchdog";

/**
 * OPCIÓN C (5): wrapper con timeout duro sobre getCurrentPositionAsync.
 * En Samsung / Android 14+, tras VoIP la capa nativa puede quedar en un estado en
 * el que la petición NUNCA resuelve. Sin este timeout el watchdog se congela.
 */
async function getCurrentPositionWithTimeout(
  timeoutMs = NATIVE_LOC_TIMEOUT_MS
): Promise<Location.LocationObject | null> {
  // SIX SIGMA Sprint 1 (Enmienda 2) — GATE POST-VoIP: durante los 10s de
  // estabilización del módem NO forzamos lecturas GNSS on-demand (el chip
  // comparte antenas/pipeline con el módem en varios SoCs). El watchdog
  // simplemente reporta "sin fix" este tick y reintenta al siguiente.
  try {
    if (await isPostVoipRecoveryActive()) {
      console.warn("[SentinelX] getCurrentPosition bloqueado: ventana post-VoIP activa.");
      return null;
    }
  } catch { /* el gate nunca bloquea la lectura */ }
  let timeoutId: any = null;
  try {
    const timeoutPromise = new Promise<null>((resolve) => {
      timeoutId = setTimeout(() => {
        console.warn(
          `[SentinelX Watchdog] getCurrentPositionAsync excedió ${timeoutMs}ms. Abortando.`
        );
        resolve(null);
      }, timeoutMs);
    });
    const locPromise = Location.getCurrentPositionAsync({
      accuracy: Location.Accuracy.High,
    }).catch(() => null);

    return await Promise.race([locPromise, timeoutPromise]);
  } finally {
    if (timeoutId != null) clearTimeout(timeoutId);
  }
}

TaskManager.defineTask(GPS_WATCHDOG_TASK, async () => {
  try {
    const [token, baseUrl] = await Promise.all([
      AsyncStorage.getItem(TOKEN_KEY),
      AsyncStorage.getItem(BASE_URL_KEY),
    ]);
    if (!token || !baseUrl) return;

    const now = Date.now();
    await ensureGpsChannel().catch(() => {});

    // SELF-HEAL MEJORADO
    try {
      const lastOk = parseInt(
        (await AsyncStorage.getItem("sentinelx_gps_bg_lastOk")) || "0",
        10
      );
      const stale = now - lastOk > 20 * 60_000;
      // SIX SIGMA Iter 41 — threshold 6min → 20min.
      // Root cause: WorkManager (BackgroundTask Expo) tiene intervalo mínimo
      // de 15 min. Con threshold 6 min, PRÁCTICAMENTE cada tick disparaba
      // self-heal aunque el FGS estuviera sano → stopLocationUpdatesAsync +
      // startLocationUpdatesAsync cada 15 min → HyperOS/One UI clasifican
      // esto como "actividad anormal de background" y penalizan la app
      // subiéndola a la lista de "restringidas". Tras ~8-13 restarts la
      // matan sin apelación (culpable #1 sospechoso del kill a 00:30 AM).
      // Con 20 min: el self-heal solo dispara si hay problema REAL (JS
      // dormido >20 min = zombi real), no como rutina periódica.

      logEvent("WATCHDOG_RUN", {
        action: stale ? "self_heal" : "noop",
        last_ok_age_seconds: lastOk > 0 ? Math.round((now - lastOk) / 1000) : null,
        stale,
      }).catch(() => {});

      if (stale) {
        logEvent("ZOMBIE_DETECTED", {
          source: "watchdog",
          gap_ms: lastOk > 0 ? now - lastOk : null,
        }).catch(() => {});
        console.warn("[SentinelX Watchdog] Stale detected. Forcing full restart.");
        await Location.stopLocationUpdatesAsync(GPS_BG_TASK).catch(() => {});
        await AsyncStorage.removeItem(LAST_KEY);
        await AsyncStorage.removeItem(FIRST_STATIC_KEY);
        await AsyncStorage.removeItem(ACCURACY_KEY);
        // Sin delay adicional aquí: en Samsung setTimeout puede bloquear el hilo JS
        // tras llamadas WhatsApp. Reiniciamos directamente.

        await Location.startLocationUpdatesAsync(
          GPS_BG_TASK,
          bgConfig(Location.Accuracy.High)
        );

        // OPCIÓN C (5): usar timeout duro sobre la lectura nativa.
        const loc = await getCurrentPositionWithTimeout();

        // OPCIÓN C (3): SOLO marcar lastOk si el recovery produjo un fix VÁLIDO.
        let recovered = false;
        if (loc) {
          const accuracy = loc.coords.accuracy ?? 9999;
          if (accuracy <= MAX_ACCURACY_M) {
            await enqueuePing({
              lat: loc.coords.latitude,
              lng: loc.coords.longitude,
              precision: accuracy,
              velocidad: loc.coords.speed ?? 0,
              heading:
                loc.coords.heading != null && loc.coords.heading >= 0
                  ? loc.coords.heading
                  : null,
              altitude: loc.coords.altitude,
              altitude_accuracy: loc.coords.altitudeAccuracy,
              mocked: (loc as any).mocked === true,
              provider: Platform.OS === "ios" ? "ios-corelocation" : "android-fused",
              heading_source: "gnss",
              regime: "watchdog",
              ts: now,
            });
            const flushed = await flushQueue(baseUrl, token);
            if (flushed) recovered = true;
          }
        }

        logEvent("SELF_HEAL_ATTEMPT", {
          recovered,
          had_location_fix: !!loc,
        }).catch(() => {});
        if (recovered) {
          await AsyncStorage.setItem("sentinelx_gps_bg_lastOk", String(now));
          // Bug #1 FIX: selfheal representa "último self-heal EXITOSO",
          // no "último intento". Solo actualizar cuando recovered=true.
          await AsyncStorage.setItem("sentinelx_gps_bg_selfheal", String(now));
        } else {
          // No inflar lastOk artificialmente: dejamos que el próximo tick del
          // watchdog reintente. Registramos motivo para debugging.
          try {
            await AsyncStorage.setItem(
              "sentinelx_gps_bg_lastErr",
              `${now}|wd-recover-failed`
            );
          } catch {}
        }
      }
    } catch (err) {
      console.error("[SentinelX Watchdog] Self-heal error:", err);
    }

    // PING DEL WATCHDOG (independiente del self-heal)
    const loc = await getCurrentPositionWithTimeout();
    if (loc) {
      const accuracy = loc.coords.accuracy ?? 9999;
      if (accuracy <= MAX_ACCURACY_M) {
        await enqueuePing({
          lat: loc.coords.latitude,
          lng: loc.coords.longitude,
          precision: accuracy,
          velocidad: loc.coords.speed ?? 0,
          heading:
            loc.coords.heading != null && loc.coords.heading >= 0
              ? loc.coords.heading
              : null,
          altitude: loc.coords.altitude,
          altitude_accuracy: loc.coords.altitudeAccuracy,
          mocked: (loc as any).mocked === true,
          provider: Platform.OS === "ios" ? "ios-corelocation" : "android-fused",
          heading_source: "gnss",
          regime: "watchdog",
          ts: now,
        });
      }
    }

    if (await hasInternet()) {
      const ok = await flushQueue(baseUrl, token);
      if (ok) {
        await AsyncStorage.setItem("sentinelx_gps_bg_watchdogOk", String(now));
      }
    }
  } catch (e: any) {
    try {
      await AsyncStorage.setItem(
        "sentinelx_gps_bg_lastErr",
        `${Date.now()}|wd-crash-${String(e?.message).slice(0, 30)}`
      );
    } catch {}
  }
});

// ============================================================================
// FUNCIONES PÚBLICAS
// ============================================================================

// ─────────────────────────────────────────────────────────────────────────
// FASE C — NetInfo event-driven flush (post-VoIP / post-network-recovery)
// ─────────────────────────────────────────────────────────────────────────
// Objetivo: cuando la red vuelve tras una pérdida (VoIP WhatsApp, zona muerta,
// tower handoff), disparamos INMEDIATAMENTE un flushQueue en vez de esperar
// al siguiente ping programado (que puede tardar hasta 3-5 min en modo
// static_heartbeat). Ventaja frente a un polling ciego de 2s: reintentamos
// EXACTAMENTE cuando la capa nativa confirma conectividad operativa.
//
// Guardrails six-sigma:
//   • Idempotente: si la cola está vacía, flushQueue retorna true al instante.
//   • Rising-edge only: solo dispara en transición offline→online, nunca en
//     online→online (cambios de calidad WiFi/cellular sin corte real).
//   • Debounce 800ms: absorbe flicker durante estabilización del módem post-VoIP.
//   • Guard concurrente: si ya hay un flush en curso, no lo duplicamos.
//   • Zero-cost WiFi: WiFi estable no dispara transiciones → listener nunca ejecuta.
//   • Fail-safe: cualquier error en el listener se traga (nunca crashea el FGS).
let _netInfoUnsub: (() => void) | null = null;
let _wasOnline = true; // asumimos online al inicio (evita flush espurio al montar)
let _flushDebounceTimer: any = null;
let _flushInProgress = false;
// SIX SIGMA FQ-4 — timestamp del último inicio de flush para timeout guard.
// Si `_flushInProgress` queda locked (network hang), este timestamp permite
// forzar la liberación tras `FLUSH_LOCK_TIMEOUT_MS` y evitar deadlock perpetuo.
let _flushStartedAt = 0;
const FLUSH_LOCK_TIMEOUT_MS = 60_000;

async function _flushOnRecovery(reason: string): Promise<void> {
  // SIX SIGMA FQ-4 — Timeout guard sobre el lock global.
  // Si el lock lleva > 60s activo, asumimos que la operación previa colgó
  // (network hang sin timeout interno) y forzamos la liberación antes de
  // reintentar. Sin este guard, un solo cuelgue del módem dejaría el
  // flush event-driven MUERTO para el resto de la vida del proceso.
  if (_flushInProgress) {
    const heldFor = Date.now() - _flushStartedAt;
    if (heldFor < FLUSH_LOCK_TIMEOUT_MS) {
      return; // lock legítimo, otro flush en curso
    }
    // Lock stale → forzar liberación y continuar
    logEvent("FLUSH_LOCK_TIMEOUT", { held_for_ms: heldFor, reason }).catch(() => {});
    _flushInProgress = false;
  }
  _flushInProgress = true;
  _flushStartedAt = Date.now();
  try {
    const [token, baseUrl] = await Promise.all([
      AsyncStorage.getItem(TOKEN_KEY),
      AsyncStorage.getItem(BASE_URL_KEY),
    ]);
    if (!token || !baseUrl) return;
    const q = await readQueue();
    if (q.length === 0) return; // nada que flushear, no gastamos handshake
    logEvent("NET_RECOVERED_FLUSH", {
      reason,
      queue_size: q.length,
    }).catch(() => {});
    await flushQueue(baseUrl, token);
  } catch {
    // silencioso — el ciclo normal reintentará en el próximo ping
  } finally {
    _flushInProgress = false;
    _flushStartedAt = 0;
  }
}

async function subscribeNetInfoForFlush(): Promise<void> {
  if (_netInfoUnsub) return; // ya suscrito, idempotente
  try {
    const NetInfoMod = await import("@react-native-community/netinfo");
    const NetInfo = (NetInfoMod as any).default ?? NetInfoMod;
    // Inicializar `_wasOnline` con el estado REAL para no disparar flush
    // espurio en el arranque si el device ya está online (caso normal).
    let initialType = "unknown";
    let initialIsWifi = false;
    let initialIsCellular = false;
    try {
      const initial = await NetInfo.fetch();
      _wasOnline = !!(initial?.isConnected && initial?.isInternetReachable !== false);
      initialType = initial?.type ?? "unknown";
      initialIsWifi = initialType === "wifi";
      initialIsCellular = initialType === "cellular";
    } catch {
      _wasOnline = true;
    }
    // SIX SIGMA v7 (Iter 24) — Telemetría de red INICIAL.
    // Reportamos el estado en el arranque para tener baseline.
    logEvent("NET_INFO_INITIAL", {
      is_online: _wasOnline,
      type: initialType,
      is_wifi: initialIsWifi,
      is_cellular: initialIsCellular,
    }).catch(() => {});

    _netInfoUnsub = NetInfo.addEventListener((state: any) => {
      const isOnline = !!(state?.isConnected && state?.isInternetReachable !== false);
      const netType = state?.type ?? "unknown";
      const isWifi = netType === "wifi";
      const isCellular = netType === "cellular";
      const cellGen = state?.details?.cellularGeneration ?? null;   // "2g"|"3g"|"4g"|"5g"|null
      const wifiStrength = state?.details?.strength ?? null;         // 0-100 en algunos ROMs

      // SIX SIGMA v7 (Iter 24) — Telemetría de CADA cambio de red.
      // Root cause investigation: en Iter 22 detectamos que Samsung reporta
      // 0 packets de mobile data. Necesitamos saber si es porque el device
      // NUNCA salió de wifi, o porque los pings SÍ salen a cellular pero
      // Samsung los cuenta mal. Este evento permite reconstruir el timeline
      // completo de wifi↔cellular↔none del guardia.
      logEvent("NET_INFO_CHANGE", {
        is_online: isOnline,
        was_online: _wasOnline,
        type: netType,
        is_wifi: isWifi,
        is_cellular: isCellular,
        cell_gen: cellGen,
        wifi_strength: wifiStrength,
        is_internet_reachable: state?.isInternetReachable ?? null,
        is_connected: state?.isConnected ?? null,
      }).catch(() => {});

      // Rising-edge detection: solo actuamos en OFFLINE→ONLINE.
      if (!_wasOnline && isOnline) {
        // Debounce para absorber flicker del módem post-VoIP.
        if (_flushDebounceTimer) clearTimeout(_flushDebounceTimer);
        _flushDebounceTimer = setTimeout(() => {
          _flushDebounceTimer = null;
          _flushOnRecovery(`transport=${netType}`).catch(() => {});
        }, 800);
      }
      _wasOnline = isOnline;
      _lastNetType = netType;
      _lastCellGen = cellGen;
    });
  } catch (e: any) {
    // Si el módulo no está disponible (build web / SSR / tests), no rompemos.
    console.warn("[NetInfo] subscribe skipped:", e?.message);
  }
}

function unsubscribeNetInfoForFlush(): void {
  try {
    if (_flushDebounceTimer) {
      clearTimeout(_flushDebounceTimer);
      _flushDebounceTimer = null;
    }
    if (_netInfoUnsub) {
      _netInfoUnsub();
      _netInfoUnsub = null;
    }
    // SIX SIGMA FQ-5 — Reset del state global al detener el FGS.
    // Sin este reset, si `startBackgroundGps` se llama 2x sin `stop`
    // intermedio (edge case: hot-reload en dev, revive post-VoIP,
    // retry tras crash), `_wasOnline` conservaba el valor de la sesión
    // anterior y el rising-edge detector podía disparar (o suprimir)
    // erróneamente. Ahora arrancamos siempre en estado limpio.
    _wasOnline = true;
    _flushInProgress = false;
    _flushStartedAt = 0;
  } catch {}
}

// ══════════════════════════════════════════════════════════════════════════
// SIX SIGMA Iter 44 (Fase 1B) — MUTEX GLOBAL + DEBOUNCE de startBackgroundGps
// ══════════════════════════════════════════════════════════════════════════
// PROBLEMA EMPÍRICO (Cristobal Xiaomi 1.0.9 JSON 15-jul, Miguel Samsung 1.0.8
// jul-14, y builds anteriores): `FGS_START × 2 en 0.0s` — dos invocaciones
// concurrentes generan telemetría duplicada, 50ms extra de main-thread cada
// respawn y ruido en HyperOS scheduler.
//
// FUENTES CONCURRENTES observadas:
//   • GuardScreen mount hidratación (Fase 1)
//   • AppState 'active' listener guardedReviveGps
//   • Watchdog nativo GpsReviverWorker.kt (Kotlin, timer 90s)
//   • Toggle manual del usuario
//
// El mutex de GuardScreen (`reviveInProgressRef`) SOLO protege dentro del
// componente. Este mutex es MODULE-LEVEL → protege TODAS las rutas.
//
// GARANTÍA Samsung: idempotente. Samsung ya sobrevivía al doble-start (no
// crasheaba), este cambio solo elimina el ruido. En operación estable
// (running=true), primer llamada gana; segunda espera la misma promise y
// ambas resuelven con el mismo resultado. Cero cambio funcional.
//
// GARANTÍA gama baja: positivo. Menos presión al scheduler durante respawn.
// ══════════════════════════════════════════════════════════════════════════
let _startInFlight: Promise<void> | null = null;
let _startLastSuccessAt = 0;
const START_DEDUP_WINDOW_MS = 2000; // Debounce ventana post-éxito

async function _startBackgroundGpsImpl(opts?: { baseUrl?: string; token?: string }) {
  let token = opts?.token;
  if (!token) {
    try {
      const { storage } = await import("@/src/utils/storage");
      token = await storage.secureGet<string>(TOKEN_KEY, "");
    } catch {}
  }
  let baseUrl = opts?.baseUrl;
  if (!baseUrl) {
    try {
      const { getBaseUrl } = await import("@/src/api/client");
      baseUrl = getBaseUrl();
    } catch {}
  }
  if (!token) throw new Error("Token no disponible (SecureStore vacío - vuelve a iniciar sesión).");
  if (!baseUrl) throw new Error("EXPO_PUBLIC_BACKEND_URL no configurada en el build.");

  await AsyncStorage.setItem(BASE_URL_KEY, baseUrl);
  await AsyncStorage.setItem(TOKEN_KEY, token);
  await ensureGpsChannel();

  // SIX SIGMA Iter 42 — Fix #12: Telemetría de OEM restriction status.
  // ───────────────────────────────────────────────────────────────────
  // Cada vez que startBackgroundGps se ejecuta, capturamos el estado
  // real de restricciones OEM (isIgnoringBatteryOptimizations, brand,
  // Android version, app version). Fire-and-forget para no bloquear.
  //
  // Objetivo: en próximos logs de campo veremos EXACTAMENTE cuándo
  // HyperOS/One UI clasifica la app como restricted (y correlacionar
  // con FORCE STOP events). Sin esta telemetría, estamos ciegos al
  // estado del "score de comportamiento" del OEM.
  //
  // Rate-limit: solo emite si la última emisión fue hace >30 min
  // (evita spam en revives frecuentes).
  (async () => {
    try {
      const now = Date.now();
      const lastStr = await AsyncStorage.getItem("sentinelx_oem_status_last_ts");
      const last = lastStr ? parseInt(lastStr, 10) : 0;
      if (now - last < 30 * 60_000) return;
      // SIX SIGMA Iter 44 — usar getBatteryOptimizationStatus (nunca-null)
      // en lugar de isIgnoringBatteryOptimizations. Este helper devuelve
      // string "granted"|"denied"|"unknown" — evita el `null` observado
      // en logs de Cristobal Ruiz (Xiaomi 1.0.8, 2026-07-14) que rompe
      // dashboards y correlación con PROCESS_EXIT_REASON.
      const { getBatteryOptimizationStatus, getOemBrand, getBatteryOptStateDiagnostics } = await import("./oemBatteryHelper");
      const battery_status = await getBatteryOptimizationStatus().catch(() => "unknown" as const);
      // SIX SIGMA Sprint 1 (Issue 3) — diagnóstico del bridge nativo→JS.
      // battery_status="unknown" permanente en campo = el archivo
      // battery_opt_state.txt no es visible desde JS. Este diag expone
      // exists/dir_uri/raw_len/parse_ok para auditar la discrepancia
      // Kotlin context.filesDir vs expo Paths.document (SDK 54).
      const battery_file_diag = await getBatteryOptStateDiagnostics().catch(() => null);
      let brand = "unknown";
      try { brand = getOemBrand(); } catch {}

      // ════════════════════════════════════════════════════════════════════
      // SIX SIGMA Iter 44 (Fase 1B.1) — TRUST-SCORE derivado por correlación.
      // ════════════════════════════════════════════════════════════════════
      // Motivación (agente crítico jul-15): en HyperOS/MIUI la API estándar
      // PowerManager.isIgnoringBatteryOptimizations() puede devolver TRUE
      // aunque MIUI mantenga la app en Autostart/PowerKeeper restringido.
      // Esto genera una "trampa de datos": el flag dice OK, pero la app
      // muere igual. Necesitamos detectarlo AUTOMÁTICAMENTE.
      //
      // Estrategia: contamos PROCESS_EXIT_REASON en las últimas 24h y
      // derivamos un `trust_score` que expone la trampa cuando ocurre.
      //   - trusted : granted + 0 kills recientes → estado sano.
      //   - suspect : granted + 1-2 kills recientes → observar.
      //   - hostile : granted + 3+ kills recientes → HyperOS ENGAÑA. ← TRAP.
      //   - denied  : battery_status === "denied" (usuario no dio exención)
      //   - unknown : battery_status === "unknown" (aún sin bridge nativo)
      //
      // GARANTÍA Samsung: en operación normal, Samsung reporta granted+0
      // kills → trust_score:"trusted". Cero degradación. Si alguna vez
      // aparece Samsung con "suspect"/"hostile", será señal legítima de
      // que OneUI Deep Sleeping Apps también engaña — dato valioso.
      let kills_last_24h_count = 0;
      let last_kill_reason_name: string | null = null;
      let last_kill_age_ms: number | null = null;
      try {
        const raw = await AsyncStorage.getItem("sentinelx_gps_event_log");
        if (raw) {
          const parsed = JSON.parse(raw);
          const cutoff = now - 24 * 60 * 60 * 1000;
          const events = Array.isArray(parsed?.events) ? parsed.events : [];
          const kills = events.filter((e: any) =>
            e?.event_type === "PROCESS_EXIT_REASON" &&
            typeof e?.event_ts === "number" &&
            e.event_ts > cutoff
          );
          kills_last_24h_count = kills.length;
          if (kills.length > 0) {
            // Más reciente por event_ts
            const latest = kills.reduce((a: any, b: any) =>
              (a?.event_ts ?? 0) > (b?.event_ts ?? 0) ? a : b
            );
            last_kill_reason_name = latest?.event_data?.reason_name ?? null;
            last_kill_age_ms = now - (latest?.event_ts ?? now);
          }
        }
      } catch { /* fail-safe: dejamos contadores en 0/null */ }

      let trust_score: "trusted" | "suspect" | "hostile" | "denied" | "unknown";
      if (battery_status === "denied") {
        trust_score = "denied";
      } else if (battery_status === "unknown") {
        trust_score = "unknown";
      } else if (kills_last_24h_count === 0) {
        trust_score = "trusted";
      } else if (kills_last_24h_count <= 2) {
        trust_score = "suspect";
      } else {
        trust_score = "hostile"; // HyperOS trap detectado
      }

      await AsyncStorage.setItem("sentinelx_oem_status_last_ts", String(now));
      logEvent("OEM_RESTRICTION_STATUS", {
        brand,
        os: Platform.OS,
        os_version: Platform.Version ?? null,
        battery_status,                       // "granted" | "denied" | "unknown"
        // SIX SIGMA Iter 44 (Fase 1B) — legacy field: nunca null.
        // "unknown" → false (defensivo, evita `null` en dashboards).
        // Correlación real usa `battery_status` de arriba.
        battery_ignoring_opt: battery_status === "granted",
        // SIX SIGMA Sprint 1 (Issue 3) — forensia del bridge de archivo.
        battery_file_diag,
        // SIX SIGMA Iter 44 (Fase 1B.1) — signals correlacionados.
        // Detectan la trampa HyperOS: granted+kills = ignorar el flag.
        trust_score,
        kills_last_24h_count,
        last_kill_reason_name,
        last_kill_age_ms,
      }).catch(() => {});
    } catch {
      // Silencioso — telemetría nunca bloquea el startup
    }
  })();

  // SIX SIGMA D1 — Sonda de causa de muerte del proceso previo.
  // ─────────────────────────────────────────────────────────────
  // Corre en modo fire-and-forget: si Kotlin persistió un exit reason
  // desde la última muerte del proceso, lo reportamos como
  // logEvent("PROCESS_EXIT_REASON", ...) sin bloquear el arranque de
  // GPS. Sólo Android >= API 30; iOS/web NO-OP.
  import("./processExitReasonProbe")
    .then((m) => m.probeAndReportLastExitReason())
    .catch(() => {});

  const already = await Location.hasStartedLocationUpdatesAsync(GPS_BG_TASK).catch(() => false);
  if (already) {
    // OPCIÓN C (4): ZOMBIE STATE DETECTION (Android 14 + One UI 6.1)
    // La task está REGISTRADA según TaskManager (devuelve true), pero el proceso nativo
    // LocationTaskService pudo haber sido TERMINADO por Android durante una llamada VoIP
    // (WhatsApp/Telegram/Meet) por arbitración de recursos entre foreground services.
    // El registro queda "huérfano" y los callbacks ya no se ejecutan → pings se detienen.
    // Aquí lo detectamos en < 60s vía el timestamp del último ping ok y forzamos un
    // re-registro limpio (unregister + register).
    const lastOkStr = await AsyncStorage.getItem("sentinelx_gps_bg_lastOk").catch(() => null);
    const lastOk = parseInt(lastOkStr || "0", 10);
    const ageMs = lastOk > 0 ? Date.now() - lastOk : Infinity;

    if (ageMs < 300_000) {
      // SIX SIGMA Iter 44 (Fase 1B) — threshold 180s → 300s.
      // Ajuste basado en evidencia empírica del 15-jul (Cristobal, Xiaomi
      // HyperOS Android 15): jitter de scheduling de FGS puede llegar a
      // 3-4 min en régimen Doze light con Adaptive TI escalado. Con 180s
      // seguíamos disparando FGS_ZOMBIE_RESET falsos que acumulaban score
      // de reinicios en HyperOS. 300s cubre 5x el TI máximo de vehicle +
      // margen amplio para jitter, mientras mantiene la red de seguridad
      // contra zombies reales (auténticos zombies llevan >10 min sin ping).
      //
      // GARANTÍA Samsung: en operación normal Samsung tiene pings <15s
      // continuos. NUNCA llega a 300s de ageMs salvo tras VoIP largo
      // (>5min) — que es precisamente el caso donde SÍ queremos re-
      // registrar el task. Comportamiento efectivo idéntico.
      // Estado sano: ping reciente, no tocar (idempotente).
      return;
    }

    console.log(
      `[GPS] Zombie state detectado (${Math.round(ageMs / 1000)}s sin ping). Re-registrando task.`
    );
    logEvent("FGS_ZOMBIE_RESET", {
      age_seconds: Math.round(ageMs / 1000),
      source: "startBackgroundGps_zombie_detection",
    }).catch(() => {});
    await Location.stopLocationUpdatesAsync(GPS_BG_TASK).catch(() => {});
    // 500ms de gracia para que Android desmonte el service nativo antes de re-registrar.
    await new Promise((r) => setTimeout(r, 500));
    // Continuamos con el flujo normal de start.
  }

  await AsyncStorage.removeItem(LAST_KEY);
  await AsyncStorage.removeItem(FIRST_STATIC_KEY);
  await AsyncStorage.removeItem(ACCURACY_KEY);

  // ══════════════════════════════════════════════════════════════════════
  // SPRINT 1.5 · P0-1 (Six Sigma cero errores) — ARRANQUE EN BALANCED.
  // ──────────────────────────────────────────────────────────────────────
  // ANTES (Sprint 1 → 1.4): Location.Accuracy.High = GNSS satelital exclusivo.
  // EVIDENCIA DE CAMPO (Miguel/Cristobal 18-19 jul): en interiores/bodegas
  // sin cielo visible, HIGH nunca recibe fixes → LocationCallback callado →
  // bucle observer→revive→exception → UI eterna en rojo.
  //
  // AHORA (Sprint 1.5 P0-1): arrancar en Balanced. Es el default recomendado
  // por Android — usa WiFi + cell towers + GPS ("fused"). Provee fixes en
  // CUALQUIER entorno (indoor con WiFi, outdoor con GNSS, cell fallback).
  // El ladder empírico (P0-2 Sprint 1.5.1) promoverá a High cuando 3 pings
  // consecutivos confirmen accuracy <20m sostenida.
  //
  // Cero pérdida de capacidad: cuando el ambiente tiene GNSS visible, el
  // fused provider entrega la misma precisión (Google Play Services usa
  // GNSS cuando está disponible incluso en modo Balanced).
  // ══════════════════════════════════════════════════════════════════════
  const currentStep = await getAccuracyStep(); // sigue "high" por kill-switch — irrelevante ahora
  const initialAcc = Location.Accuracy.Balanced;

  // SIX SIGMA Iter 39 R1 — Leer target timeInterval persistido por adaptive.
  // Si es la primera vez o el flag adaptive está OFF, usa default 5000.
  // Este bloque hace que un guardedReviveGps (post-VoIP o watchdog) aplique
  // el timeInterval óptimo sin blink adicional.
  let targetTi = 5000;
  let targetDi = 5;
  try {
    const adaptiveOn = await isAdaptiveAccuracyEnabled();
    if (adaptiveOn) {
      const raw = await AsyncStorage.getItem(ADAPTIVE_TARGET_TI_KEY);
      if (raw) {
        const parsed = parseInt(raw, 10);
        if (parsed >= 5000 && parsed <= 120_000) {
          targetTi = parsed;
          targetDi = parsed >= 60_000 ? 20 : parsed >= 30_000 ? 10 : 5;
        }
      }
    }
  } catch {
    /* fallback a defaults */
  }

  // SPRINT 1.3 (Fase A) — Aplicar el mínimo de timeInterval según el step.
  // En "balanced" y "low" no tiene sentido samplear cada 5s (waste batería
  // sin mejorar la resolución de fuentes celulares). Aplicamos un floor.
  const stepFloor = stepToTimeInterval(currentStep, targetTi);
  if (stepFloor !== targetTi) {
    targetTi = stepFloor;
    targetDi = targetTi >= 30_000 ? 20 : targetTi >= 15_000 ? 10 : 5;
  }

  // ══════════════════════════════════════════════════════════════════════
  // SPRINT 1.3 (Fase C) — Persistir INTENT antes del start (no después).
  // ──────────────────────────────────────────────────────────────────────
  // ANTES (bug): el flag `sentinelx_gps_active=true` se escribía DESPUÉS
  // de `startLocationUpdatesAsync`. Si el proceso moría entre ambas
  // llamadas (kill agresivo Samsung/Xiaomi post-VoIP en la ventana de
  // ~300-500ms del write RKStorage), el Watchdog Kotlin al arrancar leía
  // intent=false y NO revivía → rastreo silenciosamente muerto.
  // AHORA: escribimos el flag ANTES + duplicamos en un archivo .txt plano
  // (más resistente a kills abruptos que SQLite RKStorage). El Kotlin
  // AlarmReceiver leerá primero SQLite, y si falla, el .txt como fallback.
  // ══════════════════════════════════════════════════════════════════════
  await AsyncStorage.setItem("sentinelx_gps_active", JSON.stringify(true));
  try {
    const FS: any = await import("expo-file-system");
    if (FS?.File && FS?.Paths) {
      const flagFile = new FS.File(FS.Paths.document, "sentinelx_intent_flag.txt");
      // writeString (no append) — sobrescribe. Escritura atómica-like en filesDir.
      flagFile.write("true");
    }
  } catch { /* fallback: solo AsyncStorage persistió, mejor que nada */ }

  // ══════════════════════════════════════════════════════════════════════
  // SPRINT 1.4 · P0-A (REGRESIÓN CONTROLADA Six Sigma)
  // ──────────────────────────────────────────────────────────────────────
  // ANTES (Sprint 1.1): withHardTimeout(startLocationUpdatesAsync, 5000ms).
  // EVIDENCIA EMPÍRICA de campo (Miguel Espinoza S24, 4min, 8 revives):
  //   6 de 8 HYDRATION_AUTOREVIVE con reason="exception" (75% failure).
  //   Samsung post-VoIP tarda 6-10s en liberar audio+location focus. El
  //   race de 5s ABORTABA llamadas nativas válidas → excepción falsa →
  //   success=false → UI en rojo eterno.
  //
  // AHORA: llamada directa sin timeout artificial. Pre-1.0.10 funcionaba
  // 95% así. Si en un caso extremadamente raro cuelga indefinidamente,
  // el AlarmManager Kotlin (Sprint 2) es la red de seguridad ortogonal.
  // Cero excusas de "y si cuelga" — la evidencia de campo dice que NO cuelga.
  // ══════════════════════════════════════════════════════════════════════
  await Location.startLocationUpdatesAsync(GPS_BG_TASK, bgConfig(initialAcc, targetTi, targetDi));
  await AsyncStorage.setItem(ACCURACY_KEY, String(initialAcc));
  await AsyncStorage.setItem("sentinelx_gps_bg_lastOk", String(Date.now()));
  logEvent("FGS_START", {
    accuracy: "Balanced", // Sprint 1.5 P0-1: WiFi+cell+GPS fused (Android default)
    time_interval: targetTi,
    distance_interval: targetDi,
    platform: Platform.OS,
    ladder_step: currentStep, // preservado para telemetría legacy
  }).catch(() => {});
  // SPRINT 1.3 (Fase C) — flag intent ya escrito ANTES del start (línea ~2638).
  // Este write es redundante pero lo mantenemos idempotente por defensa —
  // si el pre-write falló (AsyncStorage momentáneamente bloqueado), aquí
  // damos otra oportunidad. El .txt mirror ya está escrito arriba.
  await AsyncStorage.setItem("sentinelx_gps_active", JSON.stringify(true));

  if (Platform.OS === "android") {
    try {
      // SIX SIGMA Iter 36 — Verificar estado REAL antes de preguntar:
      // si el bridge nativo dice que ya estamos exempt, ni siquiera
      // pedimos el prompt (evita nagging al usuario que ya configuró).
      const oem = await import("@/src/gps/oemBatteryHelper");
      const alreadyIgnoring = await oem.isIgnoringBatteryOptimizations();
      if (alreadyIgnoring === true) {
        // Persist compat flag for legacy code paths.
        await AsyncStorage.setItem("sentinelx_battery_opt_ok", "1");
      } else {
        const alreadyOpt = await AsyncStorage.getItem("sentinelx_battery_opt_ok");
        if (!alreadyOpt) {
          // OEM-specific deep-link con fallback progresivo. Solo se
          // ejecuta si el estado REAL no es "already ignoring" o si el
          // bridge no está disponible aún (fail-open).
          const ok = await oem.openBatteryOptimizationSettings();
          if (ok) {
            await AsyncStorage.setItem("sentinelx_battery_opt_ok", "1");
          }
        }
      }
    } catch {}
  }

  await startGpsWatchdog();
  // FASE C: activar listener event-driven de recuperación de red. Idempotente.
  // Se dispara al detectar transición offline→online (post-VoIP, cambio de tower,
  // recuperación de zona muerta) y flushea la cola sin esperar el próximo ping.
  await subscribeNetInfoForFlush();
}

// ══════════════════════════════════════════════════════════════════════════
// SIX SIGMA Iter 44 (Fase 1B) — WRAPPER PÚBLICO con mutex + debounce.
// ══════════════════════════════════════════════════════════════════════════
// Contrato preservado:
//   - Signature idéntica al impl original: (opts?) → Promise<void>
//   - Errores del impl se propagan al caller (no los silenciamos)
//   - Idempotente: si dos rutas llaman a la vez, ambas resuelven con
//     el resultado de la primera invocación (no dos side-effects)
//   - Debounce 2s: si acabó exitosamente hace <2s, no-op (evita el
//     mount+AppState race post-crash Xiaomi observado 15-jul)
//
// Telemetría:
//   - START_DEDUP_HIT emitido cuando una llamada es absorbida por el mutex
//     o por el debounce. Nos permite medir la frecuencia real del bug en
//     campo (esperado: 30-60 hits/día en Xiaomi, casi 0 en Samsung).
export async function startBackgroundGps(opts?: { baseUrl?: string; token?: string }): Promise<void> {
  // ══════════════════════════════════════════════════════════════════════
  // SPRINT 1.5 · P0-2 (Six Sigma cero errores) — NEUTRALIZAR REVIVES ESPURIOS
  // ──────────────────────────────────────────────────────────────────────
  // EVIDENCIA DE CAMPO (build 1.0.17): 36/37 revives con reason="exception"
  // = 97.3% failure rate. CAUSA RAÍZ: observers (age-based, AppState wake)
  // disparan stopBackgroundGps+startBackgroundGps sobre task YA sano →
  // Location.startLocationUpdatesAsync lanza excepción "task already
  // registered" → engorda métrica sin razón.
  //
  // FIX: si el TaskManager YA está registrado Y el último ping en el
  // backend fue <60s atrás (sistema empíricamente sano), NO-OP con
  // telemetría de "sano, no revive". Evita las 97% excepciones espurias.
  //
  // Guard NO afecta al path frío (mount, boot, watchdog Kotlin) porque
  // ahí no hay task registrado → salta el guard y sigue con revive normal.
  // ══════════════════════════════════════════════════════════════════════
  try {
    const alreadyRunning = await Location.hasStartedLocationUpdatesAsync(GPS_BG_TASK).catch(() => false);
    if (alreadyRunning) {
      const lastOkRaw = await AsyncStorage.getItem("sentinelx_gps_bg_lastOk").catch(() => null);
      const lastOk = lastOkRaw ? parseInt(lastOkRaw, 10) : 0;
      const ageMs = lastOk > 0 ? Date.now() - lastOk : Number.POSITIVE_INFINITY;
      if (ageMs < 60_000) {
        logEvent("START_DEDUP_HIT", {
          source: "task_healthy_noop",
          age_ms: ageMs,
          since_last_ms: -1,
        }).catch(() => {});
        return; // sistema sano: no gastamos ciclos ni engordamos error metrics
      }
    }
  } catch { /* fallo del guard = sigue al path normal (fail-open) */ }

  // Debounce post-éxito: si el último start exitoso fue hace <2s, no-op.
  const sinceLastMs = _startLastSuccessAt > 0 ? Date.now() - _startLastSuccessAt : -1;
  if (_startLastSuccessAt > 0 && sinceLastMs < START_DEDUP_WINDOW_MS) {
    logEvent("START_DEDUP_HIT", {
      source: "debounce",
      since_last_ms: sinceLastMs,
    }).catch(() => {});
    return;
  }

  // Mutex: si hay un start en vuelo, esperar la misma promise.
  if (_startInFlight) {
    logEvent("START_DEDUP_HIT", {
      source: "in_flight",
      since_last_ms: sinceLastMs, // -1 = nunca hubo start previo exitoso
    }).catch(() => {});
    return _startInFlight;
  }

  // ══════════════════════════════════════════════════════════════════════
  // SPRINT 1.4 · P1-2 (REGRESIÓN CONTROLADA)
  // ──────────────────────────────────────────────────────────────────────
  // ANTES (Sprint 1.1): Promise.race([impl, HARD_TIMEOUT:start_mutex_15s]).
  // MOTIVACIÓN de la safety-net: proteger contra impl hang ≥15s.
  // EVIDENCIA de campo: cero eventos de HARD_TIMEOUT:start_mutex_15s en
  // los logs. La safety-net nunca disparó → añadía superficie sin valor
  // demostrado. Al quitar P0-A (el inner 5s), la fuente principal de
  // exceptions desaparece; el mutex ya no necesita esta capa extra.
  // El .finally() incondicional sigue liberando _startInFlight = null en
  // cualquier resolución de la promesa (success o error).
  // ══════════════════════════════════════════════════════════════════════
  _startInFlight = _startBackgroundGpsImpl(opts).then(
    () => {
      _startLastSuccessAt = Date.now();
    },
    (err) => {
      throw err;
    }
  ).finally(() => {
    _startInFlight = null;
  });

  return _startInFlight;
}

export async function stopBackgroundGps() {
  // FASE C: desregistrar listener NetInfo ANTES de detener el FGS para evitar
  // que un evento residual dispare un flush cuando ya no tenemos autorización.
  unsubscribeNetInfoForFlush();
  const running = await Location.hasStartedLocationUpdatesAsync(GPS_BG_TASK).catch(() => false);
  if (running) {
    await Location.stopLocationUpdatesAsync(GPS_BG_TASK).catch(() => {});
  }
  logEvent("FGS_STOP", { was_running: running }).catch(() => {});
  await AsyncStorage.removeItem(LAST_KEY);
  await AsyncStorage.removeItem(FIRST_STATIC_KEY);
  await AsyncStorage.removeItem(ACCURACY_KEY);
  await AsyncStorage.removeItem(QUEUE_KEY);
  // SIX SIGMA Iter 44 (Fase 2 P0.5 v2) — Limpiar tracking del gap detector
  // para evitar que el próximo start reporte un LONG_FREEZE espurio con el
  // tiempo entre stop y start (que es intencional del usuario, no un freeze).
  await AsyncStorage.multiRemove([
    "sentinelx_last_ping_processed_at",
    "sentinelx_last_gap_emit_at",
    "sentinelx_voip_last_state",
  ]).catch(() => {});
  await stopGpsWatchdog();
  // FIX #4 (Fragmento 2): Sincronizar flag para el watchdog nativo Kotlin.
  // Al detener explícitamente el GPS, el flag debe quedar en false para que
  // GpsReviverWorker NO intente revivir un FGS que apagamos a propósito.
  // Formato: JSON.stringify(false) → "false" (5 chars, coincide con GuardScreen).
  await AsyncStorage.setItem("sentinelx_gps_active", JSON.stringify(false));
  // SPRINT 1.3 (Fase C) — Borrar espejo .txt en el toggle OFF explícito.
  // El Kotlin AlarmReceiver lee este archivo como fallback cuando RKStorage
  // no está accesible; si el usuario apagó GPS a propósito, ambos flags
  // deben quedar en "false". Idempotente: si no existe, no falla.
  try {
    const FS: any = await import("expo-file-system");
    if (FS?.File && FS?.Paths) {
      const flagFile = new FS.File(FS.Paths.document, "sentinelx_intent_flag.txt");
      if (flagFile.exists) {
        // Escribimos "false" en vez de delete() → así el Kotlin distingue
        // "toggle OFF explícito" (contenido=false) vs "primera vez sin flag"
        // (archivo no existe). Semántica más precisa.
        flagFile.write("false");
      }
    }
  } catch { /* no bloquear el stop por esto */ }
}

// ══════════════════════════════════════════════════════════════════════════
// SPRINT 1.1 (Six Sigma) — RESTART QUIRÚRGICO: preserva la INTENCIÓN.
// ══════════════════════════════════════════════════════════════════════════
// PROBLEMA (empírico, S24 One UI 7 post-VoIP):
//   La rama `voip-end-stop` en GuardScreen llamaba a `stopBackgroundGps()`
//   → escribe `sentinelx_gps_active=false` → **envenena el flag intent**.
//   Si el `startBackgroundGps()` posterior fallaba o se colgaba, el
//   Watchdog Kotlin leía flag=false y NO revivía. Resultado: rastreo
//   silenciosamente muerto. UI zombie verde-mentira si el flag JS interno
//   no se sincronizaba.
//
// SOLUCIÓN (arquitectura Six Sigma acordada con el usuario):
//   • `sentinelx_gps_active` = INTENCIÓN del usuario (toggle explícito).
//     NUNCA la tocamos desde rutinas de recuperación.
//   • Este helper hace `stopLocationUpdatesAsync` + grace 500ms + `startBackgroundGps`
//     SIN pasar por `stopBackgroundGps()` (que sí envenena el flag).
//   • `startBackgroundGps` es idempotente (mutex + debounce) — si otro
//     revive ya está en vuelo, esta llamada espera la misma promesa.
//   • Si el start hard-timeouta (5s en la nativa o 15s en el mutex),
//     retornamos `false` para que la UI muestre estado RECOVERING/FAILED
//     y el caller cede control al Watchdog Kotlin (que sigue viendo
//     flag=true y hará startForegroundService desde nativo).
//
// GARANTÍA:
//   • Cero side-effect sobre el flag intent → Watchdog Kotlin autoritativo.
//   • Bounded latency: worst-case ~15.5s (500ms grace + 15s mutex ceiling).
//   • Idempotente: llamadas concurrentes coalescen en la misma promise.
//   • Cero red HTTP tocada aquí — solo el ciclo TaskManager local.
// ══════════════════════════════════════════════════════════════════════════
export async function restartBackgroundGpsSurgical(reason: string = "manual"): Promise<boolean> {
  // 1) Detener el TaskManager local SIN llamar a stopBackgroundGps().
  //    Solo tocamos la registración expo-location — nunca el flag intent
  //    ni la cola persistente ni el watchdog nativo.
  try {
    const running = await Location.hasStartedLocationUpdatesAsync(GPS_BG_TASK).catch(() => false);
    if (running) {
      await withHardTimeout(
        Location.stopLocationUpdatesAsync(GPS_BG_TASK),
        3000,
        "surgical_stop_updates"
      ).catch(() => { /* aunque cuelgue, seguimos: Android tolera doble start */ });
      logEvent("FGS_STOP", {
        was_running: true,
        source: `surgical:${reason}`,
        preserved_intent: true,
      }).catch(() => {});
    }
  } catch { /* fail-open: no bloqueamos el restart por errores de introspección */ }

  // 2) Grace de 500ms para que Android desmonte el service nativo.
  //    Sin esto, un start inmediato puede colisionar con el shutdown y
  //    generar zombie (task registrado sin callbacks).
  await new Promise((r) => setTimeout(r, 500));

  // 3) Restart idempotente. `startBackgroundGps` maneja mutex, debounce,
  //    hard-timeout de 5s sobre la nativa, y safety-net de 15s sobre el
  //    mutex. Si algo se cuelga, el error propagado nos permite marcar
  //    outcome=failed y ceder control al Watchdog Kotlin.
  try {
    await startBackgroundGps();
    return true;
  } catch (e: any) {
    const msg = String(e?.message || e || "").slice(0, 160);
    logEvent("FGS_START", {
      success: false,
      source: `surgical:${reason}`,
      preserved_intent: true,
      err: msg,
    }).catch(() => {});
    return false;
  }
}

export async function isBackgroundGpsRunning(): Promise<boolean> {
  // ══════════════════════════════════════════════════════════════════════
  // SIX SIGMA Iter 39 R3 — OR-lógica dual: expo TaskManager O FGS custom.
  // ══════════════════════════════════════════════════════════════════════
  // Path 1 (expo-location): consulta al TaskManager. Cubre el 99.9% de casos
  //   con feature flag OFF (comportamiento pre-Iter38 idéntico).
  // Path 2 (custom FGS): solo se evalúa si el flag native está ON. Lee el
  //   archivo native_fgs_alive.txt con staleness gate 120s. Cubre el caso
  //   post-revive donde el watchdog reemplazó expo con custom.
  //
  // Short-circuit: si expo dice true, no leemos el archivo (ahorra I/O).
  // Si el flag OFF, tampoco leemos el archivo → cero overhead nuevo.
  // ══════════════════════════════════════════════════════════════════════

  // Path 1 — expo TaskManager
  try {
    const expoAlive = await Location.hasStartedLocationUpdatesAsync(GPS_BG_TASK);
    if (expoAlive) return true;
  } catch {
    /* fallthrough to path 2 */
  }

  // Path 2 — FGS custom (solo Android + flag ON)
  if (Platform.OS !== "android") return false;
  try {
    const flagOn = await isNativeFgsEnabled();
    if (!flagOn) return false;
    // Import dinámico para no cargar en boot innecesario
    const nvs = await import("@/src/gps/voipStateReader");
    return await nvs.isNativeFgsCurrentlyAlive();
  } catch {
    return false;
  }
}

export async function startGpsWatchdog() {
  try {
    const BG = await import("expo-background-task");
    const TM = await import("expo-task-manager");
    const registered = await TM.isTaskRegisteredAsync(GPS_WATCHDOG_TASK).catch(() => false);
    if (!registered) {
      await BG.registerTaskAsync(GPS_WATCHDOG_TASK, { minimumInterval: 15 * 60 });
    }
  } catch {}
}

export async function stopGpsWatchdog() {
  try {
    const BG = await import("expo-background-task");
    await BG.unregisterTaskAsync(GPS_WATCHDOG_TASK);
  } catch {}
}
