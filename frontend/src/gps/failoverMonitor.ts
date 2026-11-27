/**
 * SentinelX — Failover JS ↔ Nativo.
 *
 * Iter 48 (Fix F). Objetivo: garantizar que el guardia NUNCA quede sin
 * tracking, aunque el servicio nativo Kotlin sea matado repetidamente
 * por Samsung Adaptive Battery / MIUI Doze.
 *
 * COMPORTAMIENTO:
 *   • Cada 30s revisa la salud del servicio nativo (via nativeGpsBridge).
 *   • Si el heartbeat lleva >120s stale Y estamos en modo hybrid/native
 *     Y JS todavía NO tiene su propio tracker corriendo → **arranca el
 *     tracker JS como respaldo** (`Location.startLocationUpdatesAsync`).
 *   • Cuando el nativo vuelve a la vida (heartbeat fresco <60s) →
 *     **apaga automáticamente el tracker JS de respaldo**.
 *   • En modo "js" puro no interviene (JS ya es owner).
 *
 * SEMÁNTICA: es un guardián PASIVO, no toca la flag GPS_OWNER ni el
 * estado principal. Solo compensa cuando el nativo cae.
 */
import { AppState, Platform } from "react-native";
import * as Location from "expo-location";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { getGpsOwner } from "@/src/gps/gpsOwnerFlag";
import { getNativeFgsStatus } from "@/src/gps/nativeGpsBridge";

const CHECK_INTERVAL_MS = 10_000;   // Iter 59 — bajado de 30s a 10s para reaccionar
                                     // más rápido cuando el nativo revive (menos flicker
                                     // del marcador en el mapa por doble tracking).
const NATIVE_STALE_TRIGGER_MS = 120_000; // >2 min sin heartbeat → activa failover
const NATIVE_HEALTHY_MS = 60_000;   // <60s de heartbeat → desactiva failover

// Debe coincidir con el nombre en backgroundTask.ts
const GPS_BG_TASK = "sentinelx-gps-bg-task";
const FAILOVER_ACTIVE_KEY = "sentinelx_failover_js_active";

let _interval: ReturnType<typeof setInterval> | null = null;
let _running = false;

async function jsFailoverActive(): Promise<boolean> {
  try {
    return (await AsyncStorage.getItem(FAILOVER_ACTIVE_KEY)) === "true";
  } catch {
    return false;
  }
}

async function markFailover(active: boolean): Promise<void> {
  try {
    await AsyncStorage.setItem(FAILOVER_ACTIVE_KEY, active ? "true" : "false");
  } catch {}
}

async function startJsFailoverTracker(): Promise<void> {
  try {
    const alreadyRunning = await Location.hasStartedLocationUpdatesAsync(GPS_BG_TASK).catch(() => false);
    if (alreadyRunning) {
      await markFailover(true);
      return;
    }
    // Config ligero: 30s cadencia, 25m distancia. Conservador para batería.
    await Location.startLocationUpdatesAsync(GPS_BG_TASK, {
      accuracy: Location.Accuracy.Balanced,
      timeInterval: 30_000,
      distanceInterval: 25,
      showsBackgroundLocationIndicator: true,
      pausesUpdatesAutomatically: false,
      foregroundService: {
        notificationTitle: "SentinelX (respaldo)",
        notificationBody: "Tracking activo — nativo temporalmente inactivo.",
        notificationColor: "#F0A500",
      },
    });
    await markFailover(true);
    console.log("[Failover] JS tracker arrancado como respaldo (nativo stale >2min).");
  } catch (e: any) {
    console.warn("[Failover] no se pudo arrancar tracker JS:", e?.message);
  }
}

async function stopJsFailoverTracker(): Promise<void> {
  try {
    const running = await Location.hasStartedLocationUpdatesAsync(GPS_BG_TASK).catch(() => false);
    if (running) {
      await Location.stopLocationUpdatesAsync(GPS_BG_TASK).catch(() => {});
      console.log("[Failover] JS tracker apagado — nativo revivió.");
    }
    await markFailover(false);
  } catch (e: any) {
    console.warn("[Failover] no se pudo apagar tracker JS:", e?.message);
  }
}

async function checkOnce(): Promise<void> {
  try {
    // Solo en Android — iOS siempre está en modo "js" y no tiene servicio nativo.
    if (Platform.OS !== "android") return;
    const owner = await getGpsOwner();
    if (owner === "js") {
      // JS ya es owner principal, no necesita failover.
      if (await jsFailoverActive()) await stopJsFailoverTracker();
      return;
    }
    const status = await getNativeFgsStatus();
    const ageMs = status.ageMs ?? Number.POSITIVE_INFINITY;

    const failoverOn = await jsFailoverActive();

    if (status.alive && ageMs < NATIVE_HEALTHY_MS) {
      // Nativo sano. Si el failover está corriendo, apagarlo.
      if (failoverOn) await stopJsFailoverTracker();
      return;
    }

    if (ageMs > NATIVE_STALE_TRIGGER_MS) {
      // Nativo muerto o stale. Arrancar failover si no está ya.
      if (!failoverOn) await startJsFailoverTracker();
    }
    // Zona gris entre HEALTHY_MS y STALE_TRIGGER_MS: mantener el estado actual
    // (histéresis para evitar oscilaciones).
  } catch (e: any) {
    console.warn("[Failover] checkOnce error:", e?.message);
  }
}

/** Arranca el monitor de failover. Idempotente. */
export function startFailoverMonitor(): void {
  if (_running) return;
  _running = true;
  // Primera verificación inmediata + luego cada CHECK_INTERVAL_MS.
  checkOnce();
  _interval = setInterval(checkOnce, CHECK_INTERVAL_MS);
  // También reaccionar al foreground para acelerar la recuperación.
  AppState.addEventListener("change", (state) => {
    if (state === "active") checkOnce();
  });
  console.log("[Failover] Monitor iniciado (30s / 120s trigger).");
}

/** Detiene el monitor. Útil en logout. */
export async function stopFailoverMonitor(): Promise<void> {
  if (_interval) {
    clearInterval(_interval);
    _interval = null;
  }
  _running = false;
  await stopJsFailoverTracker();
}

export async function isFailoverActive(): Promise<boolean> {
  return jsFailoverActive();
}

/**
 * Iter 59 — Dispara un check-now manual. Útil para que la UI (hook
 * useNativeGpsHealth) pueda forzar el apagado del tracker JS en cuanto
 * detecta que el nativo revivió, sin esperar los 10s del interval.
 * Minimiza el flicker del marcador en el mapa durante la ventana de
 * transición native<->JS.
 */
export async function triggerFailoverCheck(): Promise<void> {
  await checkOnce();
}
