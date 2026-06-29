// ================================================================
// ARCHIVO: backgroundTask.ts (VERSIÓN MEJORADA - SIX SIGMA)
// ================================================================

import * as Location from 'expo-location';
import * as TaskManager from 'expo-task-manager';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { Platform } from 'react-native';

// ================================================================
// CONSTANTES Y CONFIGURACIONES
// ================================================================

const GPS_BG_TASK = "sentinelx-gps-background";
const GPS_WATCHDOG_TASK = "sentinelx-gps-watchdog";
const BASE_URL_KEY = "sentinlex_base_url";
const TOKEN_KEY = "sentinlex_token";
const QUEUE_KEY = "sentinlex_gps_queue";
const LAST_KEY = "sentinlex_gps_last";
const FIRST_STATIC_KEY = "sentinlex_gps_first_static";
const ACCURACY_KEY = "sentinlex_gps_accuracy";

const MAX_QUEUE = 50;
const MAX_ACCURACY_M = 300;
const MAX_KMH = 160;

// Constantes de régimen
const PEDESTRIAN_DIST_M = 7;
const VEHICLE_DIST_M = 10;
const VEHICLE_SPEED_MS = 1.67;
const STATIC_INIT_MS = 30_000;
const STATIC_MID_MS = 60_000;
const STATIC_HB_MS = 3 * 60_000;
const STATIC_ESCALATE_1_MS = 5 * 60_000;
const STATIC_ESCALATE_2_MS = 30 * 60_000;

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

// ================================================================
// FUNCIONES AUXILIARES
// ================================================================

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
  // Mantenemos HIGH para todos los regímenes para evitar reconfigure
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
    foregroundService: Platform.OS === "android"
      ? {
          notificationTitle: "SentinelX en patrullaje",
          notificationBody: "GPS activo.",
          notificationColor: "#00538C",
        }
      : undefined,
  };
}

// ================================================================
// FUNCIONES DE GESTIÓN DE CANAL DE NOTIFICACIÓN (IMPORTANCE_HIGH)
// ================================================================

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

// ================================================================
// FUNCIONES DE COLA PERSISTENTE
// ================================================================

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
  if (q.length > MAX_QUEUE) {
    q.splice(0, q.length - MAX_QUEUE);
  }
  await writeQueue(q);
}

// ================================================================
// FUNCIONES DE RED
// ================================================================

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
  timeoutMs = 5000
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
    if (error.name === 'AbortError') {
      console.warn(`[SentinelX Network] Petición abortada por Timeout de ${timeoutMs}ms.`);
      throw new Error("NETWORK_TIMEOUT_PROTECTION");
    }
    throw error;
  }
}

// ================================================================
// FLUSH QUEUE - VERSIÓN MEJORADA CON RETORNO DE ESTADO REAL
// ================================================================

export async function flushQueue(baseUrl: string, token: string): Promise<boolean> {
  const q = await readQueue();
  if (q.length === 0) return true;

  let allSuccess = true;

  // 1) INTENTO BATCH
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
    } else if (res.status === 404 || res.status === 405) {
      console.warn('[SentinelX] Batch endpoint not found. Falling back to singular.');
    } else {
      allSuccess = false;
    }
  } catch (error) {
    allSuccess = false;
  }

  // 2) FALLBACK SINGULAR (solo si batch falló)
  if (!allSuccess) {
    const remaining: QueuedPing[] = [];
    let networkDied = false;

    for (let i = 0; i < q.length; i++) {
      if (networkDied) {
        remaining.push(q[i]);
        continue;
      }

      const p = q[i];
      try {
        const r = await fetchWithTimeout(`${baseUrl}/api/v1/gps/ping`, {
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
          }),
        }, 5000);

        if (r.status === 403) {
          await writeQueue([]);
          await Location.stopLocationUpdatesAsync(GPS_BG_TASK).catch(() => {});
          return true;
        }

        if (!r.ok) {
          remaining.push(p);
          allSuccess = false;
        }
      } catch (error) {
        remaining.push(p);
        networkDied = true;
        allSuccess = false;
      }
    }

    await writeQueue(remaining);
  }

  // SOLO actualizar lastOk si TODOS los pings se enviaron correctamente
  if (allSuccess) {
    await AsyncStorage.setItem("sentinelx_gps_bg_lastOk", String(Date.now()));
  } else {
    console.warn('[SentinelX] FlushQueue: Some pings failed. Not updating lastOk.');
  }

  return allSuccess;
}

// ================================================================
// TASK PRINCIPAL: GPS_BG_TASK
// ================================================================

TaskManager.defineTask(GPS_BG_TASK, async ({ data, error }: any) => {
  if (error) {
    console.error('[SentinelX GPS Task] Error:', error);
    return;
  }

  const locations: Location.LocationObject[] = data?.locations || [];
  if (!locations.length) return;

  // Tomar la ubicación más reciente
  const loc = locations[locations.length - 1];
  const accuracy = loc.coords.accuracy ?? 9999;

  // Filtro de precisión
  if (accuracy > MAX_ACCURACY_M) return;

  const lat = loc.coords.latitude;
  const lng = loc.coords.longitude;
  const speed = loc.coords.speed ?? 0;
  const now = Date.now();

  // Datos de telemetría
  const headingRaw = loc.coords.heading != null && loc.coords.heading >= 0
    ? loc.coords.heading
    : null;
  const altitude = loc.coords.altitude ?? null;
  const altitudeAccuracy = loc.coords.altitudeAccuracy ?? null;
  const mocked = (loc as any).mocked === true;
  const provider = Platform.OS === "ios" ? "ios-corelocation" : "android-fused";

  // Leer última ubicación guardada
  let last: { lat: number; lng: number; t: number; acc: number } | null = null;
  try {
    const raw = await AsyncStorage.getItem(LAST_KEY);
    if (raw) last = JSON.parse(raw);
  } catch {}

  // Calcular distancia
  const dist = last ? haversine(last, { lat, lng }) : Infinity;

  // Heading derivado si no hay heading GNSS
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

  // Filtro de velocidad (anti-teleport)
  if (last) {
    const dtSec = Math.max(0.5, (now - last.t) / 1000);
    const impliedKmH = (dist / 1000) / (dtSec / 3600);
    if (impliedKmH > MAX_KMH) return;
  }

  // ----- RÉGIMEN Y LÓGICA DE ESTADO -----
  let firstStaticAt: number | null = null;
  try {
    const rawFs = await AsyncStorage.getItem(FIRST_STATIC_KEY);
    if (rawFs) firstStaticAt = JSON.parse(rawFs);
  } catch {}

  const inStatic = firstStaticAt != null;
  const lastAcc = last?.acc ?? Infinity;
  const antiDrift = inStatic && (accuracy > 200 || dist <= Math.max(lastAcc, accuracy));

  // CELL TOWER / DOZE HEARTBEAT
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
      return;
    }
  }

  // Determinar régimen
  let regime: "vehicle" | "pedestrian" | "static_heartbeat" | "static" = "static";
  let shouldSend = false;

  if (!last) {
    // Primer ping: siempre enviar
    shouldSend = true;
    regime = "pedestrian"; // default
  } else {
    const speedMs = speed;
    const isMoving = dist > (speedMs > VEHICLE_SPEED_MS ? VEHICLE_DIST_M : PEDESTRIAN_DIST_M);

    if (isMoving && !antiDrift) {
      // Movimiento detectado
      if (speedMs > VEHICLE_SPEED_MS) {
        regime = "vehicle";
      } else {
        regime = "pedestrian";
      }
      shouldSend = true;
      
      // Limpiar estado static
      if (firstStaticAt !== null) {
        await AsyncStorage.removeItem(FIRST_STATIC_KEY).catch(() => {});
        firstStaticAt = null;
      }
    } else {
      // Estático
      if (firstStaticAt === null) {
        firstStaticAt = now;
        await AsyncStorage.setItem(FIRST_STATIC_KEY, JSON.stringify(firstStaticAt));
      }

      const staticDuration = now - firstStaticAt;
      regime = "static";

      // Escalado de cadencia
      if (staticDuration < STATIC_ESCALATE_1_MS) {
        // 0-5 min: cada 30s
        shouldSend = (now - last.t) >= STATIC_INIT_MS;
      } else if (staticDuration < STATIC_ESCALATE_2_MS) {
        // 5-30 min: cada 60s
        shouldSend = (now - last.t) >= STATIC_MID_MS;
      } else {
        // >30 min: cada 3 min
        shouldSend = (now - last.t) >= STATIC_HB_MS;
        if (shouldSend) regime = "static_heartbeat";
      }
    }
  }

  // Persistir firstStaticAt
  try {
    if (firstStaticAt === null) {
      await AsyncStorage.removeItem(FIRST_STATIC_KEY);
    } else {
      await AsyncStorage.setItem(FIRST_STATIC_KEY, JSON.stringify(firstStaticAt));
    }
  } catch {}

  if (!shouldSend) return;

  // ----- ENVÍO DE PING -----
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
    await AsyncStorage.setItem(
      "sentinelx_gps_bg_lastErr",
      `${Date.now()}|no-creds`
    ).catch(() => {});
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

  // PATRÓN OPTIMISTA: Directo + Cola como red de seguridad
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
      await AsyncStorage.removeItem(LAST_KEY);
      await AsyncStorage.removeItem(FIRST_STATIC_KEY);
      await AsyncStorage.removeItem(ACCURACY_KEY);
      await AsyncStorage.removeItem(QUEUE_KEY);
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
      await AsyncStorage.setItem(
        "sentinelx_gps_bg_lastErr",
        `${now}|http-${res.status}`
      ).catch(() => {});
    }
  } catch (e: any) {
    await AsyncStorage.setItem(
      "sentinelx_gps_bg_lastErr",
      `${now}|err-${String(e?.message).slice(0, 30)}`
    ).catch(() => {});
  }

  // Si falló el directo, encolar
  if (!directOk) {
    await enqueuePing({ ...pingBody, ts: now });
  }

  // Flushear cola oportunísticamente si hay red
  if (directOk || (await hasInternet())) {
    await flushQueue(baseUrl, token);
  }
});

// ================================================================
// WATCHDOG TASK - VERSIÓN MEJORADA CON SELF-HEAL PROACTIVO
// ================================================================

TaskManager.defineTask(GPS_WATCHDOG_TASK, async () => {
  try {
    const [token, baseUrl] = await Promise.all([
      AsyncStorage.getItem(TOKEN_KEY),
      AsyncStorage.getItem(BASE_URL_KEY),
    ]);

    if (!token || !baseUrl) return;

    const now = Date.now();

    // 1. REFRESCAR CANAL SIEMPRE
    await ensureGpsChannel().catch(() => {});

    // 2. SELF-HEAL PROACTIVO
    try {
      const lastOk = parseInt(
        (await AsyncStorage.getItem("sentinelx_gps_bg_lastOk")) || "0",
        10
      );
      const stale = now - lastOk > 10 * 60_000; // 10 minutos sin ping exitoso

      if (stale) {
        console.warn('[SentinelX Watchdog] Stale detected. Forcing full restart.');
        
        // Detener y limpiar
        await Location.stopLocationUpdatesAsync(GPS_BG_TASK).catch(() => {});
        await AsyncStorage.removeItem(LAST_KEY);
        await AsyncStorage.removeItem(FIRST_STATIC_KEY);
        await AsyncStorage.removeItem(ACCURACY_KEY);
        
        // Esperar para asegurar que el stop se propaga
        await new Promise(resolve => setTimeout(resolve, 1000));
        
        // Reiniciar
        const accStored = (await AsyncStorage.getItem(ACCURACY_KEY)) ||
          String(Location.Accuracy.High);
        await Location.startLocationUpdatesAsync(
          GPS_BG_TASK,
          bgConfig(Number(accStored) as Location.LocationAccuracy)
        );
        
        // Forzar ping inmediato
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
        
        // Actualizar lastOk para evitar reinicios en bucle
        await AsyncStorage.setItem("sentinelx_gps_bg_lastOk", String(now));
        await AsyncStorage.setItem("sentinelx_gps_bg_selfheal", String(now));
      }
    } catch (error) {
      console.error('[SentinelX Watchdog] Self-heal error:', error);
    }

    // 3. PING DEL WATCHDOG Y FLUSH (SIEMPRE)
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
    await AsyncStorage.setItem(
      "sentinelx_gps_bg_lastErr",
      `${Date.now()}|wd-crash-${String(e?.message).slice(0, 30)}`
    ).catch(() => {});
  }
});

// ================================================================
// FUNCIONES PÚBLICAS PARA INICIAR/DETENER
// ================================================================

export async function startBackgroundOps(ops?: { baseUrl?: string; token?: string }) {
  // Resolver token
  let token = ops?.token;
  if (!token) {
    try {
      const { storage } = await import("@/src/utils/storage");
      token = await storage.secureGet<string>(TOKEN_KEY, "");
    } catch {}
  }

  // Resolver baseUrl
  let baseUrl = ops?.baseUrl;
  if (!baseUrl) {
    try {
      const { getBaseUrl } = await import("@/src/api/client");
      baseUrl = getBaseUrl();
    } catch {}
  }

  if (!token) {
    throw new Error("Token no disponible (SecureStore vacío - vuelve a iniciar sesión).");
  }
  if (!baseUrl) {
    throw new Error("EXPO_PUBLIC_BACKEND_URL no configurada en el build.");
  }

  await AsyncStorage.setItem(BASE_URL_KEY, baseUrl);
  await AsyncStorage.setItem(TOKEN_KEY, token);

  // Pre-crear canal SIEMPRE
  await ensureGpsChannel();

  // Verificar si ya está corriendo
  const already = await Location.hasStartedLocationUpdatesAsync(GPS_BG_TASK).catch(() => false);

  if (already) {
    console.log('[SentinelX] Background GPS already running. Forcing clean restart.');
    await Location.stopLocationUpdatesAsync(GPS_BG_TASK).catch(() => {});
    await new Promise(resolve => setTimeout(resolve, 500));
  }

  // Limpiar estados antiguos
  await AsyncStorage.removeItem(LAST_KEY);
  await AsyncStorage.removeItem(FIRST_STATIC_KEY);
  await AsyncStorage.removeItem(ACCURACY_KEY);
  await AsyncStorage.removeItem(QUEUE_KEY);

  // Iniciar con HIGH accuracy
  const initialAcc = Location.Accuracy.High;
  await Location.startLocationUpdatesAsync(GPS_BG_TASK, bgConfig(initialAcc));
  await AsyncStorage.setItem(ACCURACY_KEY, String(initialAcc));
  await AsyncStorage.setItem("sentinelx_gps_bg_lastOk", String(Date.now()));

  // Solicitar optimización de batería (Android)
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
    } catch (error) {
      console.warn('[SentinelX] Battery optimization request failed:', error);
    }
  }

  // Iniciar watchdog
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

// ================================================================
// FUNCIONES DEL WATCHDOG
// ================================================================

export async function startGpsWatchdog() {
  try {
    const BG = await import("expo-background-task");
    const TaskManager = await import("expo-task-manager");
    const registered = await TaskManager.isTaskRegisteredAsync(GPS_WATCHDOG_TASK).catch(() => false);
    if (!registered) {
      await BG.registerTaskAsync(GPS_WATCHDOG_TASK, {
        minimumInterval: 15 * 60, // 15 minutos
      });
      console.log('[SentinelX] Watchdog registered.');
    }
  } catch (error) {
    console.warn('[SentinelX] Watchdog registration failed:', error);
  }
}

export async function stopGpsWatchdog() {
  try {
    const BG = await import("expo-background-task");
    await BG.unregisterTaskAsync(GPS_WATCHDOG_TASK);
    console.log('[SentinelX] Watchdog stopped.');
  } catch (error) {
    console.warn('[SentinelX] Watchdog stop failed:', error);
  }
}

// ================================================================
// EXPORTAR TASK NAMES PARA USO EXTERNO
// ================================================================

export const TASK_NAMES = {
  GPS_BG_TASK,
  GPS_WATCHDOG_TASK,
};