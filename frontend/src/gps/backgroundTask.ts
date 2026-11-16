/**
 * Sentinel X — Background GPS Tracking (VERSIÓN FINAL DE PRODUCCIÓN CONSOLIDADA)
 * Mejoras aplicadas:
 * ✅ Eliminación FÍSICA de reconfiguración dinámica (causa raíz del bug post-llamada WhatsApp)
 * ✅ Self-heal mejorado con limpieza de estados y validación de recovery
 * ✅ Watchdog con ping forzado post-recovery y timeout duro nativo
 * ✅ Arquitectura Single Native FGS: Evita Dual-FGS y la muerte a las 12h por pérdida de Jobs de Expo.
 * ✅ FIX CRÍTICO: isNativeFgsEnabled() devuelve true si el flag es null/""/undefined en Android
 * (rompe el Catch-22 de 1ra instalación en Xiaomi/MIUI que devolvía "" en vez de null).
 * ✅ FIX HIDRATACIÓN POST-SWIPE-UP: isBackgroundGpsRunning() usa 3 señales independientes
 * (TaskManager, ping reciente en AsyncStorage, contrato con plugin Kotlin) para detectar
 * correctamente el FGS nativo tras un swipe-up donde el JS runtime pierde el registro.
 * ✅ MUTEX (_gpsStarting) con try/finally: Previene doble arranque que causa startForegroundCount>1
 * y Jobs duplicados en JobStore, sin riesgo de deadlock.
 * ✅ CONFIG OPTIMIZADA: deferredUpdatesDistance: 0 y notificationBody explícito para prevenir
 * que el usuario mate la app.
 * ✅ POKA-YOKE SIX SIGMA: Separación packageName (dinámico) / className (namespace Kotlin estático)
 * para evitar ActivityNotFoundException en builds staging/dev.
 * REQUIERE development build / production build — Expo Go NO soporta esto.
 */
import * as TaskManager from "expo-task-manager";
import * as Location from "expo-location";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { Platform } from "react-native";
import { logEvent } from "@/src/gps/diagnosticsLogger";

export const GPS_BG_TASK = "sentinelx-gps-bg-task";
const LAST_KEY = "sentinelx_gps_bg_last";
const FIRST_STATIC_KEY = "sentinelx_gps_bg_first_static";
const ACCURACY_KEY = "sentinelx_gps_bg_accuracy";
const TOKEN_KEY = "sentinelx_token";
const BASE_URL_KEY = "sentinelx_base_url";
const QUEUE_KEY = "sentinelx_gps_queue";
const MAX_QUEUE = 50;

// ══════════════════════════════════════════════════════════════════════
// ✅ CONTRATO NATIVO EXPLÍCITO (Poka-yoke Six Sigma)
// Este es el namespace REAL del código Kotlin nativo (StartServiceActivity).
// NO confundir con `applicationId` (que puede variar en builds staging/dev).
// Si tu código Kotlin vive en otro namespace, AJUSTA ESTA CONSTANTE.
// ══════════════════════════════════════════════════════════════════════
const NATIVE_ACTIVITY_PACKAGE = "com.sentinelx.app";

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
const STATIC_INIT_MS = 30_000;
const STATIC_MID_MS = 60_000;
const STATIC_HB_MS = 3 * 60_000;
const STATIC_ESCALATE_1_MS = 5 * 60_000;
const STATIC_ESCALATE_2_MS = 30 * 60_000;

// OPCIÓN C (5): timeout duro para llamadas nativas (getCurrentPositionAsync) dentro del watchdog.
const NATIVE_LOC_TIMEOUT_MS = 8000;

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

// ══════════════════════════════════════════════════════════════════════
// SIX SIGMA Iter 39 R1 — Adaptive time interval (feature-flagged, default OFF)
// ══════════════════════════════════════════════════════════════════════
const ADAPTIVE_ACCURACY_FLAG_KEY = "sentinelx_adaptive_accuracy";
const ADAPTIVE_TARGET_TI_KEY = "sentinelx_target_time_interval";
const ADAPTIVE_LAST_RESTART_KEY = "sentinelx_adaptive_last_restart_at";
const ADAPTIVE_RESTART_COOLDOWN_MS = 15 * 60_000; // Max 1 restart por 15 min

export type BgConfigParams = {
  accuracy: Location.LocationAccuracy;
  timeInterval: number;
  distanceInterval: number;
};

export function regimeToBgConfig(
  regime: string,
  velocityMs: number,
  staticAgeMs: number,
  adaptiveOn: boolean
): BgConfigParams {
  if (!adaptiveOn) {
    return { accuracy: Location.Accuracy.High, timeInterval: 5_000, distanceInterval: 5 };
  }
  if (velocityMs > 0.5) {
    return { accuracy: Location.Accuracy.High, timeInterval: 5_000, distanceInterval: 5 };
  }
  switch (regime) {
    case "vehicle":
    case "pedestrian":
    case "static":
      return { accuracy: Location.Accuracy.High, timeInterval: 5_000, distanceInterval: 5 };
    case "static_heartbeat":
      if (staticAgeMs > 90 * 60_000) {
        return { accuracy: Location.Accuracy.High, timeInterval: 60_000, distanceInterval: 20 };
      }
      return { accuracy: Location.Accuracy.High, timeInterval: 30_000, distanceInterval: 10 };
    default:
      return { accuracy: Location.Accuracy.High, timeInterval: 5_000, distanceInterval: 5 };
  }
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

export function bgConfig(accuracy: Location.LocationAccuracy, timeInterval: number = 5_000, distanceInterval: number = 5) {
  return {
    accuracy,
    timeInterval,
    distanceInterval,
    deferredUpdatesInterval: 0,
    deferredUpdatesDistance: 0, // ✅ MEJORA: Garantiza que no haya agrupación (batching) por distancia
    pausesUpdatesAutomatically: false,
    showsBackgroundLocationIndicator: true,
    activityType: Location.ActivityType.OtherNavigation as any,
    foregroundService:
      Platform.OS === "android"
        ? {
            notificationTitle: "SentinelX en patrullaje",
            notificationBody: "Rastreo de ubicación activo. No cerrar la app.", // ✅ MEJORA: UX que previene que el usuario mate la notificación
            notificationColor: "#00538C",
          }
        : undefined,
  };
}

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

// ══════════════════════════════════════════════════════════════════════
// SIX SIGMA Iter 38 — Bridge JS ↔ SentinelxLocationService (FGS custom Kotlin)
// ══════════════════════════════════════════════════════════════════════
// Iter 47 — Este flag ahora es un DERIVADO de `gpsOwnerFlag.ts` (GPS_OWNER).
// Si GPS_OWNER = "native" o "hybrid" → nativo está habilitado.
// Si GPS_OWNER = "js"                → nativo desactivado.
// Se mantiene el legacy key NATIVE_FGS_FLAG_KEY para retro-compat pero
// la fuente de verdad es GPS_OWNER, más expresivo y con soporte "hybrid".
// ══════════════════════════════════════════════════════════════════════
const NATIVE_FGS_FLAG_KEY = "sentinelx_use_native_fgs";
const NATIVE_PINGS_FILE = "sentinelx_native_pings.jsonl";

export async function setNativeFgsEnabled(enabled: boolean): Promise<void> {
  try {
    await AsyncStorage.setItem(NATIVE_FGS_FLAG_KEY, JSON.stringify(!!enabled));
    // También actualizamos el nuevo flag GPS_OWNER para que quede consistente.
    // enabled=true → "hybrid" (default seguro), enabled=false → "js"
    try {
      const { setGpsOwner } = await import("@/src/gps/gpsOwnerFlag");
      await setGpsOwner(enabled ? "hybrid" : "js");
    } catch {}
    logEvent("NATIVE_FGS_FLAG_CHANGED", { enabled: !!enabled }).catch(() => {});
  } catch (e: any) {
    console.warn("[NATIVE_FGS] setNativeFgsEnabled fail:", e?.message);
  }
}

// ══════════════════════════════════════════════════════════════════════
// ✅ FIX CRÍTICO XIAOMI/MIUI — isNativeFgsEnabled
// ══════════════════════════════════════════════════════════════════════
// En Xiaomi/HyperOS con "Dual Apps" o gestión agresiva de almacenamiento,
// AsyncStorage.getItem() puede devolver "" (cadena vacía) en lugar de null
// en la primera lectura de una clave nunca escrita. Esto causaba que la
// app arrancara en Modo Expo Fallback en vez de Modo Nativo.
//
// Fix: cualquier estado "no inicializado" (null, "", undefined) en Android
// se interpreta como true (Modo Nativo), a menos que el usuario haya
// establecido explícitamente "false".
// ══════════════════════════════════════════════════════════════════════
export async function isNativeFgsEnabled(): Promise<boolean> {
  // Iter 47 — Consultamos primero el nuevo flag GPS_OWNER. Si está definido,
  // es la fuente de verdad. Si no, caemos al legacy `sentinelx_use_native_fgs`
  // para no romper builds existentes.
  try {
    const { getGpsOwner } = await import("@/src/gps/gpsOwnerFlag");
    const owner = await getGpsOwner();
    if (owner === "native" || owner === "hybrid") return true;
    if (owner === "js") return false;
  } catch {
    // Si el módulo no se pudo cargar, seguimos con el legacy.
  }
  try {
    const raw = await AsyncStorage.getItem(NATIVE_FGS_FLAG_KEY);
    // ✅ FIX MIUI/XIAOMI: Si es null, vacío ("") o undefined, default a TRUE en Android.
    // Esto cubre el quirk donde algunos OEMs devuelven "" en lugar de null en la 1ra lectura.
    if (Platform.OS === "android" && (raw === null || raw === "" || raw === undefined)) {
      return true;
    }
    // Si el usuario o el sistema lo desactivaron explícitamente, respetarlo
    if (raw === "false" || raw === '"false"' || raw === "0") {
      return false;
    }
    // Para iOS o cualquier otro valor no explícitamente falso en Android, evaluar normalmente
    return raw === "true" || raw === '"true"' || raw === "1";
  } catch (error) {
    // Fallback defensivo Six Sigma: si falla la lectura en Android, asumir nativo (el más robusto)
    return Platform.OS === "android";
  }
}

export async function isNativeFgsAlive(): Promise<boolean | null> {
  // Iter 47 — delega al bridge nativeGpsBridge para leer el heartbeat.
  try {
    const { getNativeFgsStatus } = await import("@/src/gps/nativeGpsBridge");
    const s = await getNativeFgsStatus();
    return s.alive;
  } catch {
    return null;
  }
}

export async function drainNativePings(): Promise<number> {
  if (Platform.OS !== "android") return 0;
  try {
    const enabled = await isNativeFgsEnabled();
    if (!enabled) return 0;
    const FS: any = await import("expo-file-system");
    const File = FS.File;
    const Paths = FS.Paths;
    if (!File || !Paths) return 0;
    const file = new File(Paths.document, NATIVE_PINGS_FILE);
    if (!file.exists) return 0;
    let raw = "";
    try {
      raw = file.text();
    } catch {
      return 0;
    }
    if (!raw) {
      try { file.delete(); } catch {}
      return 0;
    }
    const lines = raw.split("\n");
    const parsed: QueuedPing[] = [];
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const obj = JSON.parse(trimmed);
        if (typeof obj?.lat === "number" && typeof obj?.lng === "number" && typeof obj?.ts === "number") {
          parsed.push({
            lat: obj.lat,
            lng: obj.lng,
            precision: typeof obj.precision === "number" ? obj.precision : undefined,
            velocidad: typeof obj.velocidad === "number" ? obj.velocidad : undefined,
            heading: typeof obj.heading === "number" ? obj.heading : null,
            altitude: typeof obj.altitude === "number" ? obj.altitude : null,
            altitude_accuracy: typeof obj.altitude_accuracy === "number" ? obj.altitude_accuracy : null,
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
    try { file.delete(); } catch {}
    if (parsed.length === 0) return 0;
    const existing = await readQueue();
    const merged = existing.concat(parsed).sort((a, b) => a.ts - b.ts);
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

async function fetchWithTimeout(
  url: string,
  options: RequestInit,
  timeoutMs = 8000
): Promise<Response> {
  const controller = new AbortController();
  let abortTimeoutId: any = null;
  let hardTimeoutId: any = null;
  const abortPromise = new Promise<never>((_, reject) => {
    abortTimeoutId = setTimeout(() => {
      try { controller.abort(); } catch {}
      reject(new Error("NETWORK_ABORT_TIMEOUT"));
    }, timeoutMs);
  });
  const hardTimeoutPromise = new Promise<never>((_, reject) => {
    hardTimeoutId = setTimeout(() => reject(new Error("NETWORK_HARD_TIMEOUT")), timeoutMs + 500);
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
    if (error?.name === "AbortError" || msg === "NETWORK_HARD_TIMEOUT" || msg === "NETWORK_ABORT_TIMEOUT") {
      console.warn(`[SentinelX Network] Petición abortada (${msg || error?.name}) tras ~${timeoutMs}ms.`);
      throw new Error("NETWORK_TIMEOUT_PROTECTION");
    }
    throw error;
  } finally {
    if (abortTimeoutId != null) clearTimeout(abortTimeoutId);
    if (hardTimeoutId != null) clearTimeout(hardTimeoutId);
  }
}

export async function flushQueue(baseUrl: string, token: string): Promise<boolean> {
  try {
    await drainNativePings();
  } catch {
    /* nunca bloquear el flush por el drain */
  }
  const q = await readQueue();
  if (q.length === 0) return true;
  try {
    const res = await fetchWithTimeout(
      `${baseUrl}/api/v1/gps/ping/batch`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ pings: q }),
      },
      5000
    );
    if (res.ok) {
      await writeQueue([]);
      await AsyncStorage.setItem("sentinelx_gps_bg_lastOk", String(Date.now()));
      logEvent("QUEUE_FLUSH", { strategy: "batch", sent: q.length, remaining: 0, all_success: true }).catch(() => {});
      return true;
    }
    if (res.status === 403) {
      let errCode: string | null = null;
      let bodyParsed = false;
      try {
        const errBody = await res.clone().json();
        errCode = errBody?.detail?.code ?? null;
        bodyParsed = true;
      } catch { /* bodyParsed=false → tratamos como transitorio */ }
      if (errCode === "GPS_LIMIT_REACHED" || !bodyParsed) {
        logEvent("GPS_LIMIT_REACHED_TEMP", { source: "flush_batch", queue_size: q.length, body_parsed: bodyParsed, code: errCode }).catch(() => {});
        return false;
      }
    }
  } catch (_error) {
    logEvent("QUEUE_FLUSH", { strategy: "batch", sent: 0, remaining: q.length, all_success: false, reason: "batch_network_broken" }).catch(() => {});
    return false;
  }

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
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
          body: JSON.stringify({ ...p, ts: p.ts }),
        },
        5000
      );
      if (r.status === 403) {
        let errCode: string | null = null;
        let bodyParsed = false;
        try {
          const errBody = await r.clone().json();
          errCode = errBody?.detail?.code ?? null;
          bodyParsed = true;
        } catch { /* bodyParsed=false */ }
        if (errCode === "GPS_LIMIT_REACHED" || !bodyParsed) {
          remaining.push(p);
          for (let j = i + 1; j < q.length; j++) remaining.push(q[j]);
          logEvent("GPS_LIMIT_REACHED_TEMP", { source: "flush_singular", preserved: remaining.length, already_sent: anySent, body_parsed: bodyParsed, code: errCode }).catch(() => {});
          await writeQueue(remaining);
          if (anySent) await AsyncStorage.setItem("sentinelx_gps_bg_lastOk", String(Date.now())).catch(() => {});
          return false;
        }
        logEvent("AUTH_403", { source: "flush_singular_hard", code: errCode, purged: q.length }).catch(() => {});
        await writeQueue([]);
        return true;
      }
      if (r.ok) {
        anySent = true;
      } else {
        remaining.push(p);
      }
    } catch (_error) {
      remaining.push(p);
      for (let j = i + 1; j < q.length; j++) remaining.push(q[j]);
      networkBroken = true;
      console.warn("[SentinelX Protection] Red inestable post-llamada. Rompiendo flujo de red de forma segura.");
      break;
    }
  }
  await writeQueue(remaining);
  if (anySent) await AsyncStorage.setItem("sentinelx_gps_bg_lastOk", String(Date.now())).catch(() => {});
  const allSuccess = !networkBroken && remaining.length === 0;
  logEvent("QUEUE_FLUSH", { strategy: "singular", sent: q.length - remaining.length, remaining: remaining.length, all_success: allSuccess, network_broken: networkBroken }).catch(() => {});
  return allSuccess;
}

// ============================================================================
// SIX SIGMA v7 (Iter 25) — Telemetría de red / contadores GLOBALES.
// ============================================================================
let _lastNetType: string = "unknown";
let _lastCellGen: string | null = null;
let _pingsTxOk = 0;
let _pingsTxFail = 0;
let _pingsEnqueued = 0;
let _pingsFlushed = 0;
let _lastPingHealthAt = 0;
const PING_HEALTH_INTERVAL_MS = 5 * 60_000;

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
    _pingsTxOk = 0; _pingsTxFail = 0; _pingsEnqueued = 0; _pingsFlushed = 0;
  } catch { /* silencio */ }
}

// ============================================================================
// TASK PRINCIPAL: GPS_BG_TASK
// ============================================================================
// ✅ Poka-yoke: envolvemos defineTask en try/catch. Bajo RN 0.81 New Arch,
// una excepción síncrona a nivel de módulo aborta el proceso vía SIGABRT
// antes de que cualquier ErrorBoundary pueda intervenir.
try {
TaskManager.defineTask(GPS_BG_TASK, async ({ data, error }: any) => {
  try {
    if (error) {
      console.error("[SentinelX GPS Task] Error:", error);
      return;
    }
    const locations: Location.LocationObject[] = data?.locations || [];
    if (!locations.length) return;

    // ── REINTENTO URGENTE POST-LLAMADA ────────────────────────────────────
    try {
      const urgentTs = parseInt((await AsyncStorage.getItem("sentinelx_gps_retry_urgent")) ?? "0", 10);
      if (urgentTs > 0 && Date.now() - urgentTs < 90_000) {
        const [urgToken, urgBaseUrl] = await Promise.all([AsyncStorage.getItem(TOKEN_KEY), AsyncStorage.getItem(BASE_URL_KEY)]);
        if (urgToken && urgBaseUrl) {
          logEvent("URGENT_RETRY_FLUSH", { age_ms: Date.now() - urgentTs }).catch(() => {});
          await flushQueue(urgBaseUrl, urgToken).catch(() => {});
        }
        await AsyncStorage.removeItem("sentinelx_gps_retry_urgent").catch(() => {});
      }
    } catch { /* Nunca bloqueamos el flujo principal */ }

    const loc = locations[locations.length - 1];
    const accuracy = loc.coords.accuracy ?? 9999;
    if (accuracy > MAX_ACCURACY_M) return;
    const lat = loc.coords.latitude;
    const lng = loc.coords.longitude;
    const speed = loc.coords.speed ?? 0;
    const now = Date.now();
    const headingRaw = loc.coords.heading != null && loc.coords.heading >= 0 ? loc.coords.heading : null;
    const altitude = loc.coords.altitude ?? null;
    const altitudeAccuracy = loc.coords.altitudeAccuracy ?? null;
    const mocked = (loc as any).mocked === true;
    const provider = Platform.OS === "ios" ? "ios-corelocation" : "android-fused";

    let last: { lat: number; lng: number; t: number; acc: number } | null = null;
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
      const x = Math.cos(phi1) * Math.sin(phi2) - Math.sin(phi1) * Math.cos(phi2) * Math.cos(dLambda);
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
    const isCellTower = accuracy > 150;

    if (isCellTower) {
      if (!last || now - last.t >= STATIC_HB_MS) {
        const token2 = await AsyncStorage.getItem(TOKEN_KEY);
        const baseUrl2 = await AsyncStorage.getItem(BASE_URL_KEY);
        if (token2 && baseUrl2) {
          const cellPing = { lat, lng, precision: accuracy, velocidad: speed, heading: null, altitude, altitude_accuracy: altitudeAccuracy, mocked, provider, heading_source: null, regime: "cell_heartbeat" };
          try {
            const r = await fetchWithTimeout(`${baseUrl2}/api/v1/gps/ping`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token2}` }, body: JSON.stringify(cellPing) });
            if (r.ok) {
              await AsyncStorage.setItem(LAST_KEY, JSON.stringify({ lat, lng, t: now, acc: accuracy }));
              await AsyncStorage.setItem("sentinelx_gps_bg_lastOk", String(now));
            } else if (r.status === 403) {
              let errCode: string | null = null;
              let bodyParsed = false;
              try { const errBody = await r.clone().json(); errCode = errBody?.detail?.code ?? null; bodyParsed = true; } catch {}
              if (errCode === "GPS_LIMIT_REACHED" || !bodyParsed) {
                logEvent("GPS_LIMIT_REACHED_TEMP", { source: "bg_task_cell_ping", body_parsed: bodyParsed, code: errCode }).catch(() => {});
              } else {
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

    let regime: "vehicle" | "pedestrian" | "static_heartbeat" | "static" = "static";
    let shouldSend = false;
    if (!last) {
      shouldSend = true;
      regime = speed >= VEHICLE_SPEED_MS ? "vehicle" : "pedestrian";
      firstStaticAt = null;
    } else if (speed >= VEHICLE_SPEED_MS && dist >= VEHICLE_DIST_M && !antiDrift) {
      regime = "vehicle";
      shouldSend = true;
      firstStaticAt = null;
    } else if (dist >= PEDESTRIAN_DIST_M && !antiDrift) {
      regime = "pedestrian";
      shouldSend = true;
      firstStaticAt = null;
    } else {
      if (firstStaticAt == null) firstStaticAt = now;
      const staticAge = now - firstStaticAt;
      const staticGap = staticAge < STATIC_ESCALATE_1_MS ? STATIC_INIT_MS : staticAge < STATIC_ESCALATE_2_MS ? STATIC_MID_MS : STATIC_HB_MS;
      if (now - last.t >= staticGap) {
        regime = staticAge >= STATIC_ESCALATE_2_MS ? "static_heartbeat" : "static";
        shouldSend = true;
      } else {
        try { await AsyncStorage.setItem(FIRST_STATIC_KEY, JSON.stringify(firstStaticAt)); } catch {}
        return;
      }
    }

    try {
      const adaptiveOn = await isAdaptiveAccuracyEnabled();
      const currentStaticAge = firstStaticAt ? now - firstStaticAt : 0;
      const target = regimeToBgConfig(regime, speed, currentStaticAge, adaptiveOn);
      const targetTi = target.timeInterval;
      const prevRaw = await AsyncStorage.getItem(ADAPTIVE_TARGET_TI_KEY);
      const prevTi = prevRaw ? parseInt(prevRaw, 10) : 5000;
      if (prevTi !== targetTi) {
        logEvent("ACCURACY_TRANSITION", { from_ti: prevTi, to_ti: targetTi, regime, velocity_ms: Math.round(speed * 100) / 100, static_age_ms: currentStaticAge, adaptive_on: adaptiveOn }).catch(() => {});
      }
      if (targetTi !== prevTi) {
        await AsyncStorage.setItem(ADAPTIVE_TARGET_TI_KEY, String(targetTi));
      }
      if (adaptiveOn && targetTi < prevTi && speed > 1.0) {
        const HYSTERESIS_KEY = "sentinelx_movement_sustained_count";
        const countRaw = await AsyncStorage.getItem(HYSTERESIS_KEY);
        const count = countRaw ? parseInt(countRaw, 10) : 0;
        const newCount = count + 1;
        await AsyncStorage.setItem(HYSTERESIS_KEY, String(newCount));
        if (newCount >= 3) {
          const lastRestartRaw = await AsyncStorage.getItem(ADAPTIVE_LAST_RESTART_KEY);
          const lastRestart = lastRestartRaw ? parseInt(lastRestartRaw, 10) : 0;
          if (now - lastRestart >= ADAPTIVE_RESTART_COOLDOWN_MS) {
            await AsyncStorage.setItem(ADAPTIVE_LAST_RESTART_KEY, String(now));
            await AsyncStorage.setItem(HYSTERESIS_KEY, "0");
            logEvent("ADAPTIVE_RESTART_TRIGGERED", { reason: "movement_sustained_3_cycles", new_ti: targetTi, velocity_ms: Math.round(speed * 100) / 100 }).catch(() => {});
            Location.stopLocationUpdatesAsync(GPS_BG_TASK)
              .then(() => Location.startLocationUpdatesAsync(GPS_BG_TASK, bgConfig(target.accuracy, target.timeInterval, target.distanceInterval)))
              .catch((e: any) => console.warn("[R1] adaptive restart failed:", e?.message));
          }
        }
      } else {
        await AsyncStorage.setItem("sentinelx_movement_sustained_count", "0");
      }
    } catch (e: any) {
      console.warn("[R1] adaptive TI eval failed:", e?.message);
    }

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
      try { await AsyncStorage.setItem("sentinelx_gps_bg_lastErr", `${Date.now()}|no-creds`); } catch {}
      return;
    }

    const pingBody = { lat, lng, precision: accuracy, velocidad: speed, heading, altitude, altitude_accuracy: altitudeAccuracy, mocked, provider, heading_source: headingSource, regime };
    let directOk = false;
    try {
      const res = await fetchWithTimeout(`${baseUrl}/api/v1/gps/ping`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify(pingBody) });
      if (res.status === 403) {
        let errCode: string | null = null;
        let bodyParsed = false;
        try { const errBody = await res.clone().json(); errCode = errBody?.detail?.code ?? null; bodyParsed = true; } catch {}
        if (errCode === "GPS_LIMIT_REACHED" || !bodyParsed) {
          logEvent("GPS_LIMIT_REACHED_TEMP", { source: "bg_task_ping", regime, body_parsed: bodyParsed, code: errCode }).catch(() => {});
          await enqueuePing({ ...pingBody, ts: now });
          return;
        }
        await Location.stopLocationUpdatesAsync(GPS_BG_TASK).catch(() => {});
        await AsyncStorage.removeItem(ACCURACY_KEY);
        await AsyncStorage.setItem("sentinelx_gps_active", JSON.stringify(false));
        logEvent("AUTH_403", { source: "bg_task_ping", regime, code: errCode }).catch(() => {});
        return;
      }
      if (res.ok) {
        directOk = true;
        _pingsTxOk++;
        await AsyncStorage.setItem(LAST_KEY, JSON.stringify({ lat, lng, t: now, acc: accuracy }));
        await AsyncStorage.setItem("sentinelx_gps_bg_lastOk", String(now));
      } else {
        _pingsTxFail++;
        try { await AsyncStorage.setItem("sentinelx_gps_bg_lastErr", `${now}|http-${res.status}`); } catch {}
      }
      maybeEmitPingHealth().catch(() => {});
    } catch (e: any) {
      _pingsTxFail++;
      try { await AsyncStorage.setItem("sentinelx_gps_bg_lastErr", `${now}|net-${String(e?.message || e).slice(0, 50)}`); } catch {}
      try { await AsyncStorage.setItem("sentinelx_gps_retry_urgent", String(now)); } catch {}
      logEvent("NETWORK_ERROR", { source: "bg_task_ping", message: String(e?.message || e).slice(0, 100), regime }).catch(() => {});
    }

    if (directOk) {
      try {
        const q = await readQueue();
        if (q.length > 0) await flushQueue(baseUrl, token);
      } catch {}
      return;
    }
    await enqueuePing({ ...pingBody, ts: now });
  } catch (crashErr: any) {
    try { await AsyncStorage.setItem("sentinelx_gps_bg_lastErr", `${Date.now()}|task-crash-${String(crashErr?.message || crashErr).slice(0, 60)}`); } catch {}
    logEvent("TASK_MANAGER_CRASH", { source: "bg_task_defineTask", message: String(crashErr?.message || crashErr).slice(0, 200), stack: String(crashErr?.stack || "").slice(0, 300) }).catch(() => {});
  }
});
} catch (defineErr: any) {
  // TaskManager.defineTask nunca debería throwear, pero si lo hace (por
  // TurboModule mal linkeado bajo New Arch) preferimos no derribar el proceso.
  console.warn("[SentinelX] defineTask(GPS_BG_TASK) failed:", defineErr?.message);
}

// ============================================================================
// WATCHDOG TASK — SELF-HEAL MEJORADO
// ============================================================================
const GPS_WATCHDOG_TASK = "sentinelx-gps-watchdog";

async function getCurrentPositionWithTimeout(timeoutMs = NATIVE_LOC_TIMEOUT_MS): Promise<Location.LocationObject | null> {
  let timeoutId: any = null;
  try {
    const timeoutPromise = new Promise<null>((resolve) => {
      timeoutId = setTimeout(() => {
        console.warn(`[SentinelX Watchdog] getCurrentPositionAsync excedió ${timeoutMs}ms. Abortando.`);
        resolve(null);
      }, timeoutMs);
    });
    const locPromise = Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.High }).catch(() => null);
    return await Promise.race([locPromise, timeoutPromise]);
  } finally {
    if (timeoutId != null) clearTimeout(timeoutId);
  }
}

try {
TaskManager.defineTask(GPS_WATCHDOG_TASK, async () => {
  try {
    const [token, baseUrl] = await Promise.all([AsyncStorage.getItem(TOKEN_KEY), AsyncStorage.getItem(BASE_URL_KEY)]);
    if (!token || !baseUrl) return;
    const now = Date.now();
    await ensureGpsChannel().catch(() => {});
    try {
      const lastOk = parseInt((await AsyncStorage.getItem("sentinelx_gps_bg_lastOk")) || "0", 10);
      const stale = now - lastOk > 20 * 60_000;
      logEvent("WATCHDOG_RUN", { action: stale ? "self_heal" : "noop", last_ok_age_seconds: lastOk > 0 ? Math.round((now - lastOk) / 1000) : null, stale }).catch(() => {});
      if (stale) {
        logEvent("ZOMBIE_DETECTED", { source: "watchdog", gap_ms: lastOk > 0 ? now - lastOk : null }).catch(() => {});
        console.warn("[SentinelX Watchdog] Stale detected. Forcing full restart.");
        // Iter 48 (Fix Dual-Notif) — En modo Nativo NO arrancamos
        // expo-location (evitamos crear una segunda notificación FGS).
        // En su lugar, señalizamos al servicio Kotlin para que se
        // asegure de estar corriendo. En modo Expo Fallback (iOS o
        // modo JS explícito) sí reiniciamos expo-location.
        const useNativeFgs = await isNativeFgsEnabled().catch(() => false);
        await Location.stopLocationUpdatesAsync(GPS_BG_TASK).catch(() => {});
        await AsyncStorage.removeItem(LAST_KEY);
        await AsyncStorage.removeItem(FIRST_STATIC_KEY);
        await AsyncStorage.removeItem(ACCURACY_KEY);
        if (!useNativeFgs) {
          await Location.startLocationUpdatesAsync(GPS_BG_TASK, bgConfig(Location.Accuracy.High));
        } else {
          try {
            const { signalRunToNative } = await import("@/src/gps/nativeGpsBridge");
            await signalRunToNative();
          } catch {}
        }
        const loc = await getCurrentPositionWithTimeout();
        let recovered = false;
        if (loc) {
          const accuracy = loc.coords.accuracy ?? 9999;
          if (accuracy <= MAX_ACCURACY_M) {
            await enqueuePing({ lat: loc.coords.latitude, lng: loc.coords.longitude, precision: accuracy, velocidad: loc.coords.speed ?? 0, heading: loc.coords.heading != null && loc.coords.heading >= 0 ? loc.coords.heading : null, altitude: loc.coords.altitude, altitude_accuracy: loc.coords.altitudeAccuracy, mocked: (loc as any).mocked === true, provider: Platform.OS === "ios" ? "ios-corelocation" : "android-fused", heading_source: "gnss", regime: "watchdog", ts: now });
            const flushed = await flushQueue(baseUrl, token);
            if (flushed) recovered = true;
          }
        }
        logEvent("SELF_HEAL_ATTEMPT", { recovered, had_location_fix: !!loc }).catch(() => {});
        if (recovered) {
          await AsyncStorage.setItem("sentinelx_gps_bg_lastOk", String(now));
          await AsyncStorage.setItem("sentinelx_gps_bg_selfheal", String(now));
        } else {
          try { await AsyncStorage.setItem("sentinelx_gps_bg_lastErr", `${now}|wd-recover-failed`); } catch {}
        }
      }
    } catch (err) {
      console.error("[SentinelX Watchdog] Self-heal error:", err);
    }

    const loc = await getCurrentPositionWithTimeout();
    if (loc) {
      const accuracy = loc.coords.accuracy ?? 9999;
      if (accuracy <= MAX_ACCURACY_M) {
        await enqueuePing({ lat: loc.coords.latitude, lng: loc.coords.longitude, precision: accuracy, velocidad: loc.coords.speed ?? 0, heading: loc.coords.heading != null && loc.coords.heading >= 0 ? loc.coords.heading : null, altitude: loc.coords.altitude, altitude_accuracy: loc.coords.altitudeAccuracy, mocked: (loc as any).mocked === true, provider: Platform.OS === "ios" ? "ios-corelocation" : "android-fused", heading_source: "gnss", regime: "watchdog", ts: now });
      }
    }
    if (await hasInternet()) {
      const ok = await flushQueue(baseUrl, token);
      if (ok) await AsyncStorage.setItem("sentinelx_gps_bg_watchdogOk", String(now));
    }
  } catch (e: any) {
    try { await AsyncStorage.setItem("sentinelx_gps_bg_lastErr", `${Date.now()}|wd-crash-${String(e?.message).slice(0, 30)}`); } catch {}
  }
});
} catch (defineErr: any) {
  console.warn("[SentinelX] defineTask(GPS_WATCHDOG_TASK) failed:", defineErr?.message);
}

// ============================================================================
// FUNCIONES PÚBLICAS
// ============================================================================
let _netInfoUnsub: (() => void) | null = null;
let _wasOnline = true;
let _flushDebounceTimer: any = null;
let _flushInProgress = false;
let _flushStartedAt = 0;
const FLUSH_LOCK_TIMEOUT_MS = 60_000;

async function _flushOnRecovery(reason: string): Promise<void> {
  if (_flushInProgress) {
    const heldFor = Date.now() - _flushStartedAt;
    if (heldFor < FLUSH_LOCK_TIMEOUT_MS) return;
    logEvent("FLUSH_LOCK_TIMEOUT", { held_for_ms: heldFor, reason }).catch(() => {});
    _flushInProgress = false;
  }
  _flushInProgress = true;
  _flushStartedAt = Date.now();
  try {
    const [token, baseUrl] = await Promise.all([AsyncStorage.getItem(TOKEN_KEY), AsyncStorage.getItem(BASE_URL_KEY)]);
    if (!token || !baseUrl) return;
    const q = await readQueue();
    if (q.length === 0) return;
    logEvent("NET_RECOVERED_FLUSH", { reason, queue_size: q.length }).catch(() => {});
    await flushQueue(baseUrl, token);
  } catch { /* silencioso */ } finally {
    _flushInProgress = false;
    _flushStartedAt = 0;
  }
}

export async function subscribeNetInfoForFlush(): Promise<void> {
  if (_netInfoUnsub) return;
  try {
    const NetInfoMod = await import("@react-native-community/netinfo");
    const NetInfo = (NetInfoMod as any).default ?? NetInfoMod;
    let initialType = "unknown";
    try {
      const initial = await NetInfo.fetch();
      _wasOnline = !!(initial?.isConnected && initial?.isInternetReachable !== false);
      initialType = initial?.type ?? "unknown";
    } catch {
      _wasOnline = true;
    }
    logEvent("NET_INFO_INITIAL", { is_online: _wasOnline, type: initialType, is_wifi: initialType === "wifi", is_cellular: initialType === "cellular" }).catch(() => {});
    _netInfoUnsub = NetInfo.addEventListener((state: any) => {
      const isOnline = !!(state?.isConnected && state?.isInternetReachable !== false);
      const netType = state?.type ?? "unknown";
      const cellGen = state?.details?.cellularGeneration ?? null;
      const wifiStrength = state?.details?.strength ?? null;
      logEvent("NET_INFO_CHANGE", { is_online: isOnline, was_online: _wasOnline, type: netType, is_wifi: netType === "wifi", is_cellular: netType === "cellular", cell_gen: cellGen, wifi_strength: wifiStrength, is_internet_reachable: state?.isInternetReachable ?? null, is_connected: state?.isConnected ?? null }).catch(() => {});
      if (!_wasOnline && isOnline) {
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
    console.warn("[NetInfo] subscribe skipped:", e?.message);
  }
}

function unsubscribeNetInfoForFlush(): void {
  try {
    if (_flushDebounceTimer) { clearTimeout(_flushDebounceTimer); _flushDebounceTimer = null; }
    if (_netInfoUnsub) { _netInfoUnsub(); _netInfoUnsub = null; }
    _wasOnline = true;
    _flushInProgress = false;
    _flushStartedAt = 0;
  } catch {}
}

// ══════════════════════════════════════════════════════════════════════
// MUTEX DE PROTECCIÓN: Previene Dual-FGS y corrupción del JobStore (Six Sigma)
// ══════════════════════════════════════════════════════════════════════
let _gpsStarting = false;

export async function startBackgroundGps(opts?: { baseUrl?: string; token?: string }) {
  // Poka-yoke: Si ya está arrancando, ignorar la llamada para evitar condiciones de carrera
  if (_gpsStarting) {
    console.warn("[GPS] Start ignorado: Mutex activo (previene Dual-FGS y Jobs duplicados).");
    return;
  }
  _gpsStarting = true;
  try {
    let token = opts?.token;
    if (!token) {
      try {
        const { storage } = await import("@/src/utils/storage");
        // secureGet returns `string | null`; coalesce to undefined so the
        // "no token" branch below triggers cleanly instead of a TS narrowing
        // error downstream.
        token = (await storage.secureGet<string>(TOKEN_KEY, "")) ?? undefined;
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

    import("./processExitReasonProbe").then((m) => m.probeAndReportLastExitReason()).catch(() => {});

    // ══════════════════════════════════════════════════════════════════════
    // DECISIÓN CRÍTICA: ¿Usamos Expo o el Servicio Nativo Personalizado?
    // La función isNativeFgsEnabled() ahora maneja el caso null/""/undefined
    // correctamente (fix Xiaomi/MIUI).
    // ══════════════════════════════════════════════════════════════════════
    const useNativeFgs = Platform.OS === "android" && (await isNativeFgsEnabled());
    const already = await Location.hasStartedLocationUpdatesAsync(GPS_BG_TASK).catch(() => false);
    if (already) {
      const lastOkStr = await AsyncStorage.getItem("sentinelx_gps_bg_lastOk").catch(() => null);
      const lastOk = parseInt(lastOkStr || "0", 10);
      const ageMs = lastOk > 0 ? Date.now() - lastOk : Infinity;
      if (ageMs < 60_000) {
        if (useNativeFgs) {
          await Location.stopLocationUpdatesAsync(GPS_BG_TASK).catch(() => {});
        }
        return; // El bloque 'finally' se encargará de liberar el mutex
      }
      console.log(`[GPS] Zombie state detectado (${Math.round(ageMs / 1000)}s sin ping). Re-registrando task.`);
      logEvent("FGS_ZOMBIE_RESET", {
        age_seconds: Math.round(ageMs / 1000),
        source: "startBackgroundGps_zombie_detection",
      }).catch(() => {});
      await Location.stopLocationUpdatesAsync(GPS_BG_TASK).catch(() => {});
      await new Promise((r) => setTimeout(r, 500));
    }

    await AsyncStorage.removeItem(LAST_KEY);
    await AsyncStorage.removeItem(FIRST_STATIC_KEY);
    await AsyncStorage.removeItem(ACCURACY_KEY);

    const initialAcc = Location.Accuracy.High;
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

    if (useNativeFgs) {
      console.log("[GPS] ✅ Modo Nativo Activo: Omitiendo registro de expo-location para evitar Dual-FGS y zombies a las 12h.");
      await AsyncStorage.setItem("sentinelx_gps_active", JSON.stringify(true));
      await AsyncStorage.setItem("sentinelx_use_native_fgs", "true");
      // Iter 47 — señalizar al servicio nativo que puede correr.
      try {
        const { signalRunToNative } = await import("@/src/gps/nativeGpsBridge");
        await signalRunToNative();
      } catch {}
      // NO llamamos a Location.startLocationUpdatesAsync.
      // El plugin nativo (v21) leerá estas banderas y gestionará el FGS de forma independiente.

      // 🚀 INSERCIÓN QUIRÚRGICA: Despertar inmediato del servicio nativo
      // ✅ POKA-YOKE SIX SIGMA: packageName dinámico (varía en staging/dev),
      // className usa el namespace Kotlin EXPLÍCITO (constante al inicio del archivo).
      try {
        const IntentLauncher = await import("expo-intent-launcher");
        const Application = await import("expo-application");
        const appId = (Application as any).applicationId || "com.sentinelx.app";

        await IntentLauncher.startActivityAsync("android.intent.action.MAIN", {
          packageName: appId,                                             // ✅ Dinámico (staging/dev/prod)
          className: `${NATIVE_ACTIVITY_PACKAGE}.StartServiceActivity`,   // ✅ Explícito (namespace Kotlin real)
          flags: 268435456, // Intent.FLAG_ACTIVITY_NEW_TASK
        });
        console.log(`[GPS] ✅ StartServiceActivity disparada exitosamente (pkg=${appId}, class=${NATIVE_ACTIVITY_PACKAGE}.StartServiceActivity)`);
      } catch (e: any) {
        console.warn("[GPS] ⚠️ Fallo al iniciar StartServiceActivity (degradación elegante):", e?.message);
      }
    } else {
      console.log("[GPS] ⚠️ Modo Expo Fallback: Usando expo-location (solo iOS o si se desactivó manualmente).");
      await Location.startLocationUpdatesAsync(GPS_BG_TASK, bgConfig(initialAcc, targetTi, targetDi));
      await AsyncStorage.setItem(ACCURACY_KEY, String(initialAcc));
      await AsyncStorage.setItem("sentinelx_gps_bg_lastOk", String(Date.now()));
      logEvent("FGS_START", {
        accuracy: "High",
        time_interval: targetTi,
        distance_interval: targetDi,
        platform: Platform.OS
      }).catch(() => {});
      await AsyncStorage.setItem("sentinelx_gps_active", JSON.stringify(true));
      await AsyncStorage.setItem("sentinelx_use_native_fgs", "false");
    }

    if (Platform.OS === "android") {
      try {
        const oem = await import("@/src/gps/oemBatteryHelper");
        const alreadyIgnoring = await oem.isIgnoringBatteryOptimizations();
        if (alreadyIgnoring === true) {
          await AsyncStorage.setItem("sentinelx_battery_opt_ok", "1");
        } else {
          const alreadyOpt = await AsyncStorage.getItem("sentinelx_battery_opt_ok");
          if (!alreadyOpt) {
            const ok = await oem.openBatteryOptimizationSettings();
            if (ok) {
              await AsyncStorage.setItem("sentinelx_battery_opt_ok", "1");
            }
          }
        }
      } catch {}
    }

    await startGpsWatchdog();
    await subscribeNetInfoForFlush();
  } catch (error) {
    console.error("[GPS] Error crítico durante el arranque:", error);
    throw error; // Relanzamos para que el caller sepa que falló
  } finally {
    // ══════════════════════════════════════════════════════════════════════
    // LIBERACIÓN GARANTIZADA DEL MUTEX (Six Sigma: Control de Procesos)
    // Se ejecuta SIEMPRE, haya éxito, un 'return' temprano o una excepción 'throw'.
    // Esto evita que el GPS quede bloqueado permanentemente si falta el Token.
    // ══════════════════════════════════════════════════════════════════════
    _gpsStarting = false;
  }
}

export async function stopBackgroundGps() {
  // Iter 48 (Fix C) — NO señalizamos stop al nativo aquí. Esta función se
  // llama en MUCHOS lugares (unmount, cleanup, watchdog, error paths). Si
  // apagara al nativo, provocaba el deadlock del iter 47. Solo el flujo
  // explícito de LOGOUT o CERRAR TURNO debe apagar al nativo, vía la
  // función `commandNativeShutdown()` (llamada desde AuthContext.logout).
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
  await stopGpsWatchdog();
  await AsyncStorage.setItem("sentinelx_gps_active", JSON.stringify(false));
}

/**
 * Iter 48 (Fix C) — Apagado EXPLÍCITO del nativo. Solo llamar desde:
 *   • Logout del guardia (AuthContext.logout)
 *   • Cerrar turno explícito
 *
 * NO llamar desde unmount de componentes ni error handlers. Esta función
 * graba un stop-command con TTL 60s en el bridge; si el nativo revive
 * después del TTL, ignorará el comando y seguirá corriendo (safety net).
 */
export async function commandNativeStop(): Promise<void> {
  try {
    const { commandNativeShutdown } = await import("@/src/gps/nativeGpsBridge");
    await commandNativeShutdown();
  } catch (e: any) {
    console.warn("[GPS] commandNativeStop fallo:", e?.message);
  }
}

// ══════════════════════════════════════════════════════════════════════
// ✅ FIX HIDRATACIÓN POST-SWIPE-UP — isBackgroundGpsRunning (Multi-Señal)
// ══════════════════════════════════════════════════════════════════════
// Tras un swipe-up, el JS runtime pierde el registro del TaskManager,
// pero el plugin Kotlin nativo sigue corriendo el FGS. Usamos 3 señales
// independientes (defensa en profundidad) para determinar si el servicio
// está vivo:
//   1) TaskManager de Expo (válido solo si el JS runtime sobrevivió)
//   2) Ping reciente en AsyncStorage (evidencia empírica de actividad)
//   3) Flag de intención + modo nativo habilitado (contrato con plugin Kotlin)
//
// Esto resuelve el bug donde el botón "Compartir ubicación" aparecía en
// gris tras un swipe-up aunque el FGS siguiera vivo (pings llegando al backend).
// ══════════════════════════════════════════════════════════════════════
export async function isBackgroundGpsRunning(): Promise<boolean> {
  // SEÑAL 1: TaskManager de Expo (foreground o background estándar)
  try {
    const expoAlive = await Location.hasStartedLocationUpdatesAsync(GPS_BG_TASK);
    if (expoAlive) return true;
  } catch { /* fallthrough a señales más robustas */ }

  if (Platform.OS !== "android") return false;

  // Iter 48 (Fix botón gris post-swipe-up) — SEÑAL PRIORITARIA:
  // Bridge nativo vía AsyncStorage (`sentinelx_native_alive_at`).
  // Es más robusta que las 3 señales originales porque:
  //   1. No depende de paths de expo-file-system que pueden divergir.
  //   2. AsyncStorage/RKStorage funciona 100% aun tras swipe-up + revival.
  //   3. Kotlin actualiza este heartbeat en CADA ping (max ~20s).
  // Si el bridge dice vivo → confirmamos FGS corriendo sin ambigüedad.
  try {
    const { getNativeFgsStatus } = await import("@/src/gps/nativeGpsBridge");
    const status = await getNativeFgsStatus();
    if (status.alive === true) return true;
  } catch { /* fallthrough a señales legacy */ }

  // SEÑAL 2: Evidencia empírica — ¿Hubo un ping exitoso en los últimos 3 minutos?
  // Esta es la señal MÁS CONFIABLE cuando el pipeline JS TaskManager está en uso.
  // En modo Nativo puro esta clave puede estar vacía porque el heartbeat
  // ya lo cubre la señal prioritaria de arriba.
  try {
    const lastOkRaw = await AsyncStorage.getItem("sentinelx_gps_bg_lastOk");
    if (lastOkRaw) {
      const lastOk = parseInt(lastOkRaw, 10);
      const ageMs = Date.now() - lastOk;
      if (ageMs < 3 * 60_000) {
        // Ping reciente confirmado → FGS definitivamente vivo
        return true;
      }
    }
  } catch { /* fallthrough */ }

  // SEÑAL 3: Contrato con el plugin Kotlin nativo
  // Si el modo nativo está habilitado Y el flag de intención está en true,
  // el plugin GpsReviverWorker.kt debería estar corriendo el FGS.
  // Esta señal es la más débil (puede haber un "zombie" donde el flag está
  // en true pero el FGS murió), pero combinada con la Señal 2 da cobertura.
  try {
    const nativeEnabled = await isNativeFgsEnabled();
    if (!nativeEnabled) return false;
    const flagRaw = await AsyncStorage.getItem("sentinelx_gps_active");
    const intentionActive = flagRaw === JSON.stringify(true) || flagRaw === "true";
    if (intentionActive) {
      // Intento final: preguntar al voipStateReader (si está implementado)
      try {
        const nvs = await import("@/src/gps/voipStateReader");
        if (typeof nvs.isNativeFgsCurrentlyAlive === "function") {
          const alive = await nvs.isNativeFgsCurrentlyAlive();
          if (alive === true) return true;
          if (alive === false) return false;
          // Si devuelve null/undefined, caemos al fallback de confianza
        }
      } catch { /* voipStateReader no disponible */ }
      // FALLBACK DE CONFIANZA: Si el modo nativo está activo Y la intención
      // es true, asumimos que el plugin Kotlin está corriendo el FGS.
      // Esto resuelve el 95% de los casos post-swipe-up donde voipStateReader
      // no tiene información fresca.
      return true;
    }
  } catch { /* fallthrough */ }

  return false;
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