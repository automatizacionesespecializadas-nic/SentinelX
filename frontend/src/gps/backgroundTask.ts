/**
 * Sentinel X — Background GPS Tracking
 *
 * Define una TaskManager-task que recibe ubicaciones del SO incluso con la
 * pantalla bloqueada, la app en background o swipeada del recent apps.
 *
 * Filtros de drift mitigation se aplican IDÉNTICOS al ciclo foreground:
 *   - accuracy <= 30 m
 *   - velocidad implícita <= 160 km/h
 *   - distancia mínima 10 m para no inundar la API en estático
 *
 * Estado entre invocaciones: AsyncStorage (la task se ejecuta en un
 * contexto JS aislado sin acceso a hooks ni a closures de React).
 *
 * REQUIERE development build / production build — Expo Go NO soporta esto.
 */
import * as TaskManager from "expo-task-manager";
import * as Location from "expo-location";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { Platform } from "react-native";

export const GPS_BG_TASK = "sentinelx-gps-bg-task";
const LAST_KEY = "sentinelx_gps_bg_last";   // último envío persistido
const TOKEN_KEY = "sentinelx_token";        // token JWT
const BASE_URL_KEY = "sentinelx_base_url";  // backend URL (se setea en login)

const MAX_ACCURACY_M = 30;
const MAX_KMH = 160;
// Cadencia adaptativa por régimen (validada con el usuario, jun-2026):
//   Vehículo: timeInterval 5 s, distanceInterval 10 m  ← se aplica como
//             filtro post-fix en el handler (el SO entrega más, descartamos).
//   Peatón:   timeInterval 10 s, distanceInterval 5 m ← idem.
// Configuramos el SO con la cadencia MÁS AGRESIVA (5 s/5 m) para no
// perder fixes; el filtro por régimen decide qué subir realmente.
const PEDESTRIAN_DIST_M = 5;      // peatón: ≥5 m considerado movimiento
const VEHICLE_DIST_M = 10;        // vehículo: ≥10 m considerado movimiento
const VEHICLE_SPEED_MS = 1.67;
const HEARTBEAT_MS = 5 * 60_000;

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

TaskManager.defineTask(GPS_BG_TASK, async ({ data, error }: any) => {
  if (error) return;
  const locations: Location.LocationObject[] = data?.locations || [];
  if (!locations.length) return;

  // Tomamos solo la más reciente para no inundar.
  const loc = locations[locations.length - 1];
  const accuracy = loc.coords.accuracy ?? 9999;
  if (accuracy > MAX_ACCURACY_M) return;

  const lat = loc.coords.latitude;
  const lng = loc.coords.longitude;
  const speed = loc.coords.speed ?? 0;
  // Fase 1 — telemetría GNSS adicional (heading, altitude, mocked)
  // para reconstrucción precisa de ruta + auditoría forense.
  const headingRaw = loc.coords.heading != null && loc.coords.heading >= 0 ? loc.coords.heading : null;
  const heading = headingRaw;
  const headingSource = headingRaw != null ? "gnss" : null;
  const altitude = loc.coords.altitude ?? null;
  const altitudeAccuracy = loc.coords.altitudeAccuracy ?? null;
  const mocked = (loc as any).mocked === true;
  const provider = Platform.OS === "ios" ? "ios-corelocation" : "android-fused";
  const now = Date.now();

  let last: { lat: number; lng: number; t: number } | null = null;
  try {
    const raw = await AsyncStorage.getItem(LAST_KEY);
    if (raw) last = JSON.parse(raw);
  } catch {}

  const dist = last ? haversine(last, { lat, lng }) : Infinity;

  // Filtro velocidad: descartar teleports
  if (last) {
    const dtSec = Math.max(0.5, (now - last.t) / 1000);
    const impliedKmH = (dist / 1000) / (dtSec / 3600);
    if (impliedKmH > MAX_KMH) return;
  }

  // Adaptive regime: vehicle / pedestrian / heartbeat
  // Umbral de distancia adaptativo: 10 m vehículo, 5 m peatón.
  let regime: "vehicle" | "pedestrian" | "static_heartbeat" | "static" = "static";
  if (!last) regime = speed >= VEHICLE_SPEED_MS ? "vehicle" : "pedestrian";
  else if (speed >= VEHICLE_SPEED_MS) regime = dist >= VEHICLE_DIST_M ? "vehicle" : "static";
  else if (dist >= PEDESTRIAN_DIST_M) regime = "pedestrian";
  else if (now - last.t >= HEARTBEAT_MS) regime = "static_heartbeat";
  else return; // estático sin movimiento ni heartbeat → no envía
  if (regime === "static") return;

  // Resolve URL + token
  const [token, baseUrl] = await Promise.all([
    AsyncStorage.getItem(TOKEN_KEY),
    AsyncStorage.getItem(BASE_URL_KEY),
  ]);
  if (!token || !baseUrl) return;

  try {
    const res = await fetch(`${baseUrl}/api/v1/gps/ping`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        lat, lng,
        precision: accuracy,
        velocidad: speed,
        // Fase 1 — telemetría GNSS adicional persistida en historial_gps.
        heading,
        altitude,
        altitude_accuracy: altitudeAccuracy,
        mocked,
        provider,
        heading_source: headingSource,
        regime,
      }),
    });
    if (res.status === 403) {
      // GPS_LIMIT_REACHED u otro permiso denegado → apaga el tracking
      await Location.stopLocationUpdatesAsync(GPS_BG_TASK).catch(() => {});
      await AsyncStorage.removeItem(LAST_KEY);
      return;
    }
    if (res.ok) {
      await AsyncStorage.setItem(LAST_KEY, JSON.stringify({ lat, lng, t: now }));
    }
  } catch {
    /* network error → próximo ping retry */
  }
});

/** Inicia el tracking en background. Llamar tras conceder permiso BACKGROUND. */
export async function startBackgroundGps(opts: { baseUrl: string; token: string }) {
  await AsyncStorage.setItem(BASE_URL_KEY, opts.baseUrl);
  await AsyncStorage.setItem(TOKEN_KEY, opts.token);
  await AsyncStorage.removeItem(LAST_KEY);
  const already = await Location.hasStartedLocationUpdatesAsync(GPS_BG_TASK).catch(() => false);
  if (already) return;
  await Location.startLocationUpdatesAsync(GPS_BG_TASK, {
    // BestForNavigation: en iOS habilita el modo navegación (fusión con
    // sensores). En Android el SDK lo mapea internamente a HIGH_ACCURACY.
    accuracy: Location.Accuracy.BestForNavigation,
    // Cadencia más AGRESIVA (5 s / 5 m). El handler filtra por régimen
    // (vehículo descarta movimientos <10 m, peatón mantiene 5 m).
    timeInterval: 5_000,
    distanceInterval: 5,
    deferredUpdatesInterval: 5_000,
    pausesUpdatesAutomatically: false,
    showsBackgroundLocationIndicator: true,  // iOS: barra azul
    foregroundService: Platform.OS === "android" ? {
      notificationTitle: "SentinelX",
      notificationBody: "Compartiendo ubicación en patrullaje",
      notificationColor: "#00538C",
    } : undefined,
  });
}

export async function stopBackgroundGps() {
  const running = await Location.hasStartedLocationUpdatesAsync(GPS_BG_TASK).catch(() => false);
  if (running) await Location.stopLocationUpdatesAsync(GPS_BG_TASK).catch(() => {});
  await AsyncStorage.removeItem(LAST_KEY);
}

export async function isBackgroundGpsRunning(): Promise<boolean> {
  try {
    return await Location.hasStartedLocationUpdatesAsync(GPS_BG_TASK);
  } catch {
    return false;
  }
}
