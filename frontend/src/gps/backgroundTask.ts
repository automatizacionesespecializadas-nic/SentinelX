/**
 * Sentinel X — Background GPS Tracking (VERSIÓN CONSOLIDADA FINAL - MONOLÍTICA)
 * 
 * SOLUCIÓN SIX SIGMA ANTI-HOISTING: fetchWithTimeout posicionado al inicio del scope.
 * Eliminación FÍSICA de reconfiguración dinámica en runtime (S24 post-llamada).
 * Self-heal adaptativo calibrado a 20 minutos para protección del Xiaomi.
 */
import * as TaskManager from "expo-task-manager";
import * as Location from "expo-location";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { Platform } from "react-native";

export const GPS_BG_TASK = "sentinelx-gps-bg-task";
export const GPS_WATCHDOG_TASK = "sentinelx-gps-watchdog";

const LAST_KEY = "sentinelx_gps_bg_last";
const FIRST_STATIC_KEY = "sentinelx_gps_bg_first_static";
const ACCURACY_KEY = "sentinelx_gps_bg_accuracy";
const TOKEN_KEY = "sentinelx_token";
const BASE_URL_KEY = "sentinelx_base_url";
const QUEUE_KEY = "sentinelx_gps_queue";
const MAX_QUEUE = 50;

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

const PEDESTRIAN_DIST_M = 7;
const VEHICLE_DIST_M = 10;
const VEHICLE_SPEED_MS = 1.67;
const STATIC_INIT_MS = 30_000;
const STATIC_MID_MS = 60_000;
const STATIC_HB_MS = 3 * 60_000;
const STATIC_ESCALATE_1_MS = 5 * 60_000;
const STATIC_ESCALATE_2_MS = 30 * 60_000;

// ============================================================================
// 🛡️ ENMASCARAMIENTO GLOBAL NATIVO: COHETE ANTI-HOISTING (AL INICIO)
// ============================================================================
/**
 * Fetch con timeout anti-congelamiento (protege contra cortes de red post-llamada WhatsApp)
 * Declarada al inicio del archivo mediante palabra clave function para visibilidad universal.
 */
export async function fetchWithTimeout(
  url: string,
  options: RequestInit,
  timeoutMs = 8000
): Promise<Response> {
  const controller = new AbortController();
  const id = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      ...options,
      signal: controller.signal,
    });
    clearTimeout(id);
    return response;
  } catch (error: any) {
    clearTimeout(id);
    if (error.name === "AbortError") {
      console.warn(`[SentinelX Network] Petición abortada por Timeout de ${timeoutMs}ms.`);
      throw new Error("NETWORK_TIMEOUT_PROTECTION");
    }
    throw error;
  }
}

// ============================================================================
// FUNCIONES MATEMÁTICAS Y COLA PERSISTENTE
// ============================================================================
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

function regimeToAccuracy(r: string): Location.LocationAccuracy {
  return Location.Accuracy.High;
}

function bgConfig(accuracy: Location.LocationAccuracy) {
  return {
    accuracy,
    timeInterval: 5_000,
    distanceInterval: 5,
    deferredUpdatesInterval: 0,
    pausesUpdatesAutomatically: false,
    showsBackgroundLocationIndicator: true,
    activityType: Location.ActivityType.OtherNavigation as any,
    foregroundService: Platform.OS === "android" ? {
      notificationTitle: "SentinelX en patrullaje",
      notificationBody: "GPS activo.",
      notificationColor: "#00538C",
    } : undefined,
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

// ============================================================================
// CORRECCIÓN POST-LLAMADA: VACIADO DE COLA SEGURO CON BREAK DEFENSIVO
// ============================================================================
export async function flushQueue(baseUrl: string, token: string): Promise<boolean> {
  const q = await readQueue();
  if (q.length === 0) return true;

  // 1) INTENTO BATCH PROTEGIDO (Envío masivo)
  try {
    const res = await fetchWithTimeout(`${baseUrl}/api/v1/gps/ping/batch`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ pings: q }),
    }, 5000);

    if (res.ok) {
      await writeQueue([]);
      await AsyncStorage.setItem("sentinelx_gps_bg_lastOk", String(Date.now()));
      return true;
    }
  } catch (error) {
    return true;
  }

  // 2) FALLBACK SINGULAR PROTEGIDO ANTI-CONGELAMIENTO
  const remaining: QueuedPing[] = [];

  for (let i = 0; i < q.length; i++) {
    const p = q[i];
    try {
      const r = await fetchWithTimeout(`${baseUrl}/api/v1/gps/ping`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          lat: p.lat, lng: p.lng,
          precision: p.precision, velocidad: p.velocidad,
          heading: p.heading, altitude: p.altitude,
          altitude_accuracy: p.altitude_accuracy,
          mocked: p.mocked, provider: p.provider,
          heading_source: p.heading_source, regime: p.regime,
        }),
      }, 5000);

      if (r.status === 403) {
        await writeQueue([]);
        return true;
      }
      if (!r.ok) {
        remaining.push(p);
      }
    } catch (error) {
      remaining.push(p);
      for (let j = i + 1; j < q.length; j++) {
        remaining.push(q[j]);
      }
      console.warn('[SentinelX Protection] Red inestable post-llamada. Rompiendo flujo de red de forma segura.');
      break;
    }
  }

  await writeQueue(remaining);

  try { await AsyncStorage.setItem("sentinelx_gps_bg_lastOk", String(Date.now())); } catch {}
  return true;
}

// ============================================================================
// TASK PRINCIPAL: GPS_BG_TASK (CAPTURA Y TRATAMIENTO DE RUTA)
// ============================================================================
TaskManager.defineTask(GPS_BG_TASK, async ({ data, error }: any) => {
  if (error) {
    console.error("[SentinelX GPS Task] Error:", error);
    return;
  }
  const locations: Location.LocationObject[] = data?.locations || [];
  if (!locations.length) return;

  // ── REINTENTO URGENTE POST-LLAMADA ──────────────────────────────────
  try {
    const urgentTs = parseInt((await AsyncStorage.getItem('sentinelx_gps_retry_urgent')) ?? '0', 10);
    if (urgentTs > 0 && (Date.now() - urgentTs) < 90_000) {
      const [tok, bUrl] = await Promise.all([AsyncStorage.getItem(TOKEN_KEY), AsyncStorage.getItem(BASE_URL_KEY)]);
      if (tok && bUrl) { await flushQueue(bUrl, tok).catch(() => {}); }
      await AsyncStorage.removeItem('sentinelx_gps_retry_urgent');
    }
  } catch {}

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
    const φ1 = (last.lat * Math.PI) / 180;
    const φ2 = (lat * Math.PI) / 180;
const Δλ = ((lng - last.lng) * Math.PI) / 180;
const y = Math.sin(Δλ) * Math.cos(φ2);
const x = Math.cos(φ1) * Math.sin(φ2) - Math.sin(φ1) * Math.cos(φ2) * Math.cos(Δλ);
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
// CELL-TOWER / DOZE HEARTBEAT (Camuflaje de Interiores)
const isCellTower = accuracy > 150;
if (isCellTower) {
if (!last || (now - last.t) >= STATIC_HB_MS) {
const token2 = await AsyncStorage.getItem(TOKEN_KEY);
const baseUrl2 = await AsyncStorage.getItem(BASE_URL_KEY);
if (token2 && baseUrl2) {
const cellPing = {
lat, lng,
precision: accuracy,
velocidad: speed,
heading: null,
altitude,
altitude_accuracy: altitudeAccuracy,
mocked, provider,
heading_source: null,
regime: "cell_heartbeat",
};
try {
const r = await fetchWithTimeout(${baseUrl2}/api/v1/gps/ping, {
method: "POST",
headers: { "Content-Type": "application/json", Authorization: Bearer ${token2} },
body: JSON.stringify(cellPing),
});
if (r.ok) {
await AsyncStorage.setItem(LAST_KEY, JSON.stringify({ lat, lng, t: now, acc: accuracy }));
await AsyncStorage.setItem("sentinelx_gps_bg_lastOk", String(now));
} else if (r.status === 403) {
await Location.stopLocationUpdatesAsync(GPS_BG_TASK).catch(() => {});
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
const staticGap = staticAge < STATIC_ESCALATE_1_MS
? STATIC_INIT_MS
: staticAge < STATIC_ESCALATE_2_MS
? STATIC_MID_MS
: STATIC_HB_MS;
if (now - last.t >= staticGap) {
regime = staticAge >= STATIC_ESCALATE_2_MS ? "static_heartbeat" : "static";
shouldSend = true;
} else {
try {
await AsyncStorage.setItem(FIRST_STATIC_KEY, JSON.stringify(firstStaticAt));
} catch {}
return;
}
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
const fresh = await storage.secureGet(TOKEN_KEY, "");
if (fresh && fresh.length >= 20) {
token = fresh;
await AsyncStorage.setItem(TOKEN_KEY, fresh);
}
} catch {}
}
const baseUrl = await AsyncStorage.getItem(BASE_URL_KEY);
if (!token || !baseUrl) {
try { await AsyncStorage.setItem("sentinelx_gps_bg_lastErr", ${Date.now()}|no-creds); } catch {}
return;
}
const pingBody = {
lat, lng,
precision: accuracy,
velocidad: speed,
heading, altitude,
altitude_accuracy: altitudeAccuracy,
mocked, provider,
heading_source: headingSource,
regime,
};
let directOk = false;
try {
const res = await fetchWithTimeout(${baseUrl}/api/v1/gps/ping, {
method: "POST",
headers: { "Content-Type": "application/json", Authorization: Bearer ${token} },
body: JSON.stringify(pingBody),
});
if (res.status === 403) {
await Location.stopLocationUpdatesAsync(GPS_BG_TASK).catch(() => {});
await AsyncStorage.removeItem(ACCURACY_KEY);
return;
}
if (res.ok) {
directOk = true;
await AsyncStorage.setItem(LAST_KEY, JSON.stringify({ lat, lng, t: now, acc: accuracy }));
await AsyncStorage.setItem("sentinelx_gps_bg_lastOk", String(now));
} else {
try { await AsyncStorage.setItem("sentinelx_gps_bg_lastErr", ${now}|http-${res.status}); } catch {}
}
} catch (e: any) {
try {
const errMsg = String(e?.message || e);
try { await AsyncStorage.setItem("sentinelx_gps_bg_lastErr", ${now}|net-${errMsg.slice(0, 50)}); } catch {}
try { await AsyncStorage.setItem('sentinelx_gps_retry_urgent', String(now)); } catch {}
} catch {}
}
if (directOk) {
try {
const q = await readQueue();
if (q.length > 0) { await flushQueue(baseUrl, token); }
} catch {}
return;
}
await enqueuePing({ ...pingBody, ts: now });
});
// ============================================================================
// WATCHDOG TASK — CANAL DE RESPALDO CADA ~15 MIN (WORKMANAGER NATIVO)
// ============================================================================
TaskManager.defineTask(GPS_WATCHDOG_TASK, async () => {
try {
const (token, baseUrl, accStored) = await Promise.all([
AsyncStorage.getItem(TOKEN_KEY),
AsyncStorage.getItem(BASE_URL_KEY),
AsyncStorage.getItem(ACCURACY_KEY),
]);
if (!token || !baseUrl) return;
const now = Date.now();
await ensureGpsChannel().catch(() => {});
try {
const lastOk = parseInt((await AsyncStorage.getItem("sentinelx_gps_bg_lastOk")) || "0", 10);
const stale = lastOk > 0 && (now - lastOk) > 20 * 60_000;
if (stale) {
const channelOk = await ensureGpsChannel();
if (channelOk) {
await Location.stopLocationUpdatesAsync(GPS_BG_TASK).catch(() => {});
await AsyncStorage.removeItem(ACCURACY_KEY);
const targetAcc = accStored ? Number(accStored) : Location.Accuracy.High;
await Location.startLocationUpdatesAsync(GPS_BG_TASK, bgConfig(targetAcc));
try { await AsyncStorage.setItem("sentinelx_gps_bg_selfheal", String(now)); } catch {}
}
}
} catch {}
const loc = await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.High }).catch(() => null);
if (loc) {
const accuracy = loc.coords.accuracy ?? 9999;
if (accuracy <= MAX_ACCURACY_M) {
await enqueuePing({
lat: loc.coords.latitude,
lng: loc.coords.longitude,
precision: accuracy,
velocidad: loc.coords.speed ?? 0,
heading: loc.coords.heading != null && loc.coords.heading >= 0 ? loc.coords.heading : null,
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
try { await AsyncStorage.setItem("sentinelx_gps_bg_watchdogOk", String(now)); } catch {}
}
}
} catch (e: any) {
try {
await AsyncStorage.setItem("sentinelx_gps_bg_lastErr", ${Date.now()}|wd-crash-${String(e?.message).slice(0, 30)});
} catch {}
}
});
export async function startGpsWatchdog() {
try {
const BG = await import("expo-background-task");
const registered = await TaskManager.isTaskRegisteredAsync(GPS_WATCHDOG_TASK).catch(() => false);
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
export async function startBackgroundGps(accuracyLevel = Location.Accuracy.High): Promise {
const targetAcc = accuracyLevel;
await AsyncStorage.setItem(ACCURACY_KEY, String(targetAcc));
const registered = await TaskManager.isTaskRegisteredAsync(GPS_BG_TASK);
if (registered) {
await Location.stopLocationUpdatesAsync(GPS_BG_TASK).catch(() => {});
}
await Location.startLocationUpdatesAsync(GPS_BG_TASK, bgConfig(targetAcc));
await AsyncStorage.setItem("sentinelx_gps_bg_lastOk", String(Date.now()));
}
export async function stopBackgroundGps(): Promise {
const registered = await TaskManager.isTaskRegisteredAsync(GPS_BG_TASK);
if (registered) {
await Location.stopLocationUpdatesAsync(GPS_BG_TASK).catch(() => {});
}
}
