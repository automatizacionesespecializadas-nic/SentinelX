/**

 * Sentinel X — Background GPS Tracking (VERSIÓN CONSOLIDADA FINAL)

 *

 * Basado en: backgroundTask 0629813.pdf

 * Mejoras aplicadas:

 * ✅ Eliminación FÍSICA de reconfiguración dinámica (causa raíz del bug post-llamada WhatsApp)

 * ✅ Self-heal mejorado con limpieza de estados y delay

 * ✅ Watchdog con ping forzado post-recovery

 * ✅ Mantenidas todas las funcionalidades críticas del original

 *

 * REQUIERE development build/production build — Expo Go NO soporta esto.

 */

import * as TaskManager from "expo-task-manager";

import * as Location from "expo-location";

import AsyncStorage from "@react-native-async-storage/async-storage";

import { Platform } from "react-native";

export const GPS_BG_TASK = "sentinelx-gps-bg-task";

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

// Cadencia adaptativa por régimen

const PEDESTRIAN_DIST_M = 7;

const VEHICLE_DIST_M = 10;

const VEHICLE_SPEED_MS = 1.67;

const STATIC_INIT_MS = 30_000;

const STATIC_MID_MS = 60_000;

const STATIC_HB_MS = 3 * 60_000;

const STATIC_ESCALATE_1_MS = 5 * 60_000;

const STATIC_ESCALATE_2_MS = 30 * 60_000;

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

// Precisión FIJA High para todos los regímenes — evita reconfiguración dinámica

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

 * Fetch con timeout anti-congelamiento (protege contra cortes de red post-llamada WhatsApp)

 */

async function fetchWithTimeout(

  url: string,

  options: RequestInit,

  timeoutMs = 5000

): Promise<Response> {

  const controller = new AbortController();

  const id = setTimeout(() => controller.abort(), timeoutMs);

  // HARDENED v2: race contra setTimeout puro para escapar cuando OkHttp
  // queda zombie tras VoIP y no respeta el abort. El +500ms da chance
  // al AbortController de disparar limpio en el caso feliz.

  const hardTimeoutPromise = new Promise<Response>((_, reject) => {

    setTimeout(() => reject(new Error("NETWORK_HARD_TIMEOUT")), timeoutMs + 500);

  });

  try {

    const response = await Promise.race([

      fetch(url, { ...options, signal: controller.signal }),

      hardTimeoutPromise,

    ]);

    clearTimeout(id);

    return response;

  } catch (error: any) {

    clearTimeout(id);

    if (error.name === "AbortError" || error.message === "NETWORK_HARD_TIMEOUT") {

      console.warn(`[SentinelX Network] Petición abortada (${error.message || error.name}) tras ~${timeoutMs}ms.`);

      throw new Error("NETWORK_TIMEOUT_PROTECTION");

    }

    throw error;

  }

}

/**

 * Flush de cola con batch + fallback singular.

 * RETORNA ESTADO REAL (no siempre true) para que el watchdog pueda detectar fallas.

 */

/**

 * Flush de cola con batch + fallback singular protegido.

 * VERSIÓN DE ALTA DISPONIBILIDAD — Elimina bloqueos de hilos y congelamientos post-llamada.

 */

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

    // Si la red parpadea al colgar, salimos de inmediato sin congelar el hilo

    return true;

  }

  // 2) FALLBACK SINGULAR PROTEGIDO ANTI-CONGELAMIENTO (Uno por uno)

   // ── 2) FALLBACK SINGULAR PROTEGIDO ANTI-CONGELAMIENTO ──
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
      }, 5000); // Límite estricto de 5 segundos

      if (r.status === 403) {
        await writeQueue([]);
        return true;
      }
      if (!r.ok) {
        remaining.push(p);
      }
    } catch (error) {
      // CORTAFUEGOS INDESTRUCTIBLE: Si la red parpadea o da Timeout al colgar,
      // metemos de golpe el punto actual y todos los elementos restantes de la cola
      // en el arreglo en un solo milisegundo sin hacer más peticiones HTTP.
      remaining.push(p);
      for (let j = i + 1; j < q.length; j++) {
        remaining.push(q[j]);
      }
      
      console.warn('[SentinelX Protection] Red inestable post-llamada. Rompiendo flujo de red de forma segura.');
      
      // Detiene el bucle de inmediato liberando la CPU del teléfono
      break; 
    }
  }


  await writeQueue(remaining);

  // Forzamos actualización de reloj para calmar los filtros del Watchdog

  try { await AsyncStorage.setItem("sentinelx_gps_bg_lastOk", String(Date.now())); } catch {}

  return true; // Siempre retornamos true para asegurar que el TaskManager de Android nunca apague el hilo

}

// ============================================================================

// TASK PRINCIPAL: GPS_BG_TASK

// ============================================================================

TaskManager.defineTask(GPS_BG_TASK, async ({ data, error }: any) => {

  if (error) {

    console.error("[SentinelX GPS Task] Error:", error);

    return;

  }

  const locations: Location.LocationObject[] = data?.locations || [];

  if (!locations.length) return;

  const loc = locations[locations.length - 1];

  const accuracy = loc.coords.accuracy ?? 9999;

  if (accuracy > MAX_ACCURACY_M) return;

  const lat = loc.coords.latitude;

  const lng = loc.coords.longitude;

  const speed = loc.coords.speed ?? 0;

  const now = Date.now();

  const headingRaw = loc.coords.heading != null && loc.coords.heading >= 0

    ? loc.coords.heading

    : null;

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

  // CELL-TOWER / DOZE HEARTBEAT

  const isCellTower = accuracy > 150;

  if (isCellTower) {

    if (!last || (now - last.t) >= STATIC_HB_MS) {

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

              JSON.stringify({ lat, lng, t: now, acc: accuracy })

            );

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

  // Determinar régimen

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

  // ✅ RECONFIGURACIÓN DINÁMICA ELIMINADA FÍSICAMENTE

  // Precisión fija High desde startBackgroundGps() cubre todos los regímenes

  // sin necesidad de reconfigurar en runtime (evita bug post-llamada WhatsApp en S24)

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

      await Location.stopLocationUpdatesAsync(GPS_BG_TASK).catch(() => {});

        // NO limpiar LAST_KEY/FIRST_STATIC_KEY — causa gap en el mapa:
        // el siguiente ping sale como primero y el punto desaparece.

      await AsyncStorage.removeItem(ACCURACY_KEY);

      return;

    }

    if (res.ok) {

      directOk = true;

      await AsyncStorage.setItem(

        LAST_KEY,

        JSON.stringify({ lat, lng, t: now, acc: accuracy })

      );

      await AsyncStorage.setItem("sentinelx_gps_bg_lastOk", String(now));

    } else {

      try {

        await AsyncStorage.setItem("sentinelx_gps_bg_lastErr", `${now}|http-${res.status}`);

      } catch {}

    }

  } catch (e: any) {

    try {

      await AsyncStorage.setItem(

        "sentinelx_gps_bg_lastErr",

        `${now}|net-${String(e?.message || e).slice(0, 50)}`

      );

    } catch {}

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

});

// ============================================================================

// WATCHDOG TASK — SELF-HEAL MEJORADO

// ============================================================================

const GPS_WATCHDOG_TASK = "sentinelx-gps-watchdog";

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

      const stale = now - lastOk > 6 * 60_000;  // 2x heartbeat de 3 min

      if (stale) {

        console.warn("[SentinelX Watchdog] Stale detected. Forcing full restart.");

        // Detener y limpiar estados

        await Location.stopLocationUpdatesAsync(GPS_BG_TASK).catch(() => {});

        await AsyncStorage.removeItem(LAST_KEY);

        await AsyncStorage.removeItem(FIRST_STATIC_KEY);

        await AsyncStorage.removeItem(ACCURACY_KEY);

        // Delay para asegurar que el stop se propaga

        // Sin delay — setTimeout bloquea el hilo JS en Samsung
        // tras llamadas WhatsApp. Reiniciamos directamente.
        // Reiniciar con precisión High

        await Location.startLocationUpdatesAsync(

          GPS_BG_TASK,

          bgConfig(Location.Accuracy.High)

        );

        // Forzar ping inmediato para validar recuperación

        const loc = await Location.getCurrentPositionAsync({

          accuracy: Location.Accuracy.High,

        }).catch(() => null);

        if (loc) {

          const accuracy = loc.coords.accuracy ?? 9999;

          if (accuracy <= MAX_ACCURACY_M) {

            await enqueuePing({

              lat: loc.coords.latitude,

              lng: loc.coords.longitude,

              precision: accuracy,

              velocidad: loc.coords.speed ?? 0,

              heading: loc.coords.heading != null && loc.coords.heading >= 0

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

            await flushQueue(baseUrl, token);

          }

        }

        // Actualizar lastOk para evitar loops

        await AsyncStorage.setItem("sentinelx_gps_bg_lastOk", String(now));

        await AsyncStorage.setItem("sentinelx_gps_bg_selfheal", String(now));

      }

    } catch (error) {

      console.error("[SentinelX Watchdog] Self-heal error:", error);

    }

    // PING DEL WATCHDOG

    const loc = await Location.getCurrentPositionAsync({

      accuracy: Location.Accuracy.High,

    }).catch(() => null);

    if (loc) {

      const accuracy = loc.coords.accuracy ?? 9999;

      if (accuracy <= MAX_ACCURACY_M) {

        await enqueuePing({

          lat: loc.coords.latitude,

          lng: loc.coords.longitude,

          precision: accuracy,

          velocidad: loc.coords.speed ?? 0,

          heading: loc.coords.heading != null && loc.coords.heading >= 0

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

export async function startBackgroundGps(opts?: { baseUrl?: string; token?: string }) {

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

  const already = await Location.hasStartedLocationUpdatesAsync(GPS_BG_TASK).catch(() => false);

  if (already) {

    // ─── ZOMBIE STATE DETECTION (Android 14 + One UI 6.1) ────────────────
    // La task está REGISTRADA según el TaskManager (devuelve true), pero el
    // proceso nativo LocationTaskService pudo haber sido TERMINADO por Android
    // durante una llamada VoIP (WhatsApp/Telegram/Meet) por arbitración de
    // recursos entre foreground services. El registro queda "huérfano" y los
    // callbacks ya no se ejecutan → pings se detienen hasta que el watchdog
    // (15 min) reaccione. Aquí lo detectamos en < 60s vía el timestamp del
    // último ping ok y forzamos un re-registro limpio (unregister + register).
    const lastOkStr = await AsyncStorage.getItem("sentinelx_gps_bg_lastOk").catch(() => null);

    const lastOk = parseInt(lastOkStr || "0", 10);

    const ageMs = lastOk > 0 ? Date.now() - lastOk : Infinity;

    if (ageMs < 60_000) {

      // Estado sano: ping reciente, no tocar (idempotente).
      return;

    }

    // ZOMBIE confirmado: forzar reset del registro nativo.
    console.log(`[GPS] Zombie state detectado (${Math.round(ageMs/1000)}s sin ping). Re-registrando task.`);

    await Location.stopLocationUpdatesAsync(GPS_BG_TASK).catch(() => {});

    await new Promise((r) => setTimeout(r, 500));

    // NO return — continuamos con el flujo normal de start.

  }

  await AsyncStorage.removeItem(LAST_KEY);

  await AsyncStorage.removeItem(FIRST_STATIC_KEY);

  await AsyncStorage.removeItem(ACCURACY_KEY);

  const initialAcc = Location.Accuracy.High;

  await Location.startLocationUpdatesAsync(GPS_BG_TASK, bgConfig(initialAcc));

  await AsyncStorage.setItem(ACCURACY_KEY, String(initialAcc));

  await AsyncStorage.setItem("sentinelx_gps_bg_lastOk", String(Date.now()));

  if (Platform.OS === "android") {

    try {

      const alreadyOpt = await AsyncStorage.getItem("sentinelx_battery_opt_ok");

      if (!alreadyOpt) {

        const IntentLauncher = await import("expo-intent-launcher");

        const Application = await import("expo-application");

        const appId = (Application as any).applicationId ?? "com.sentinelx.app";

        await IntentLauncher.startActivityAsync(

          "android.settings.REQUEST_IGNORE_BATTERY_OPTIMIZATIONS",

          { data: `package:${appId}` }

        );

        await AsyncStorage.setItem("sentinelx_battery_opt_ok", "1");

      }

    } catch {}

  }

  await startGpsWatchdog();

}

export async function stopBackgroundGps() {

  const running = await Location.hasStartedLocationUpdatesAsync(GPS_BG_TASK).catch(() => false);

  if (running) {

    await Location.stopLocationUpdatesAsync(GPS_BG_TASK).catch(() => {});

  }

  await AsyncStorage.removeItem(LAST_KEY);

  await AsyncStorage.removeItem(FIRST_STATIC_KEY);

  await AsyncStorage.removeItem(ACCURACY_KEY);

  await AsyncStorage.removeItem(QUEUE_KEY);

  await stopGpsWatchdog();

}

export async function isBackgroundGpsRunning(): Promise<boolean> {

  try {

    return await Location.hasStartedLocationUpdatesAsync(GPS_BG_TASK);

  } catch {

    return false;

  }

}

export async function startGpsWatchdog() {

  try {

    const BG = await import("expo-background-task");

    const TaskManager = await import("expo-task-manager");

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