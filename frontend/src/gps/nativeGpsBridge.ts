/**
 * SentinelX — Puente JS ↔ Servicio nativo Kotlin.
 *
 * OBJETIVO: exponer a JS lo mínimo que necesita para operar en modo
 * "híbrido": saber si el servicio nativo está vivo, leer su última
 * ubicación conocida, y pedirle que se detenga cuando el usuario cierra
 * sesión / turno.
 *
 * NO usa el módulo nativo directamente (no está expuesto como TurboModule).
 * En su lugar, se apoya en el sistema de archivos y AsyncStorage que el
 * servicio Kotlin ya está usando internamente:
 *
 *   • `filesDir/native_fgs_alive.txt`   — heartbeat escrito por el nativo
 *                                          en cada `onLocationResult`.
 *                                          Formato: `alive_at=<epoch_ms>`.
 *
 *   • `AsyncStorage["sentinelx_gps_last_from_native"]` — JSON con el
 *                                          último ping enviado exitosamente.
 *                                          Escrito por el nativo tras HTTP 200.
 *
 *   • `AsyncStorage["sentinelx_gps_should_run"]` — flag booleano que el
 *                                          nativo lee en cada tick. Si es
 *                                          "false", el servicio hace `stopSelf()`.
 *
 * Todas las funciones fallan silenciosamente (log + fallback) — nunca tiran.
 */
import { Platform } from "react-native";
import AsyncStorage from "@react-native-async-storage/async-storage";
import * as FileSystem from "expo-file-system";

export type NativeFgsStatus = {
  alive: boolean;
  lastAliveAt: number | null;   // epoch ms
  ageMs: number | null;         // ms desde el último heartbeat
};

export type NativeLastPing = {
  lat: number;
  lng: number;
  precision: number | null;
  velocidad: number | null;
  heading: number | null;
  altitude: number | null;
  altitude_accuracy: number | null;
  provider: string;
  regime: string;
  mocked: boolean;
  ts: number;                   // epoch ms
  sent_ok: boolean;
  server_status: number | null; // último HTTP status del backend
};

const KEY_LAST_FROM_NATIVE = "sentinelx_gps_last_from_native";
const KEY_SHOULD_RUN = "sentinelx_gps_should_run";
const KEY_NATIVE_STATS = "sentinelx_native_stats"; // opcional, para panel

const HEARTBEAT_MAX_STALE_MS = 90_000; // >90s sin heartbeat = considerado muerto

/**
 * Estado de vida del servicio nativo.
 * En iOS o cuando no hay servicio nativo, siempre alive=false.
 */
export async function getNativeFgsStatus(): Promise<NativeFgsStatus> {
  if (Platform.OS !== "android") {
    return { alive: false, lastAliveAt: null, ageMs: null };
  }
  try {
    // El nativo escribe en `filesDir` (app-private). Expo lo expone como
    // `FileSystem.documentDirectory` pero SÓLO su propio subdirectorio.
    // El nativo escribe directamente en `filesDir` (padre de documentDir),
    // por lo que hay que construir la ruta cuidadosamente.
    // NOTA: `filesDir` en Android = `/data/user/0/<pkg>/files`, y
    // `FileSystem.documentDirectory` apunta a `.../files/ExponentExperienceData/...`
    // que es un subdir. Preferimos leer el heartbeat vía AsyncStorage
    // (el nativo también escribe alive_at ahí como respaldo).
    const raw = await AsyncStorage.getItem("sentinelx_native_alive_at");
    if (!raw) return { alive: false, lastAliveAt: null, ageMs: null };
    const lastAliveAt = Number(raw);
    if (!Number.isFinite(lastAliveAt) || lastAliveAt <= 0) {
      return { alive: false, lastAliveAt: null, ageMs: null };
    }
    const ageMs = Date.now() - lastAliveAt;
    return {
      alive: ageMs >= 0 && ageMs < HEARTBEAT_MAX_STALE_MS,
      lastAliveAt,
      ageMs,
    };
  } catch (e) {
    console.warn("[nativeGpsBridge] getNativeFgsStatus fallo", e);
    return { alive: false, lastAliveAt: null, ageMs: null };
  }
}

/**
 * Último ping enviado por el servicio nativo. Útil para pintar la UI
 * de "última ubicación conocida" sin duplicar suscripciones al GPS.
 */
export async function getLastPingFromNative(): Promise<NativeLastPing | null> {
  if (Platform.OS !== "android") return null;
  try {
    const raw = await AsyncStorage.getItem(KEY_LAST_FROM_NATIVE);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    // Sanitizar: convertimos strings a número donde corresponde.
    const num = (v: any) => (v == null ? null : Number(v));
    return {
      lat: Number(parsed.lat),
      lng: Number(parsed.lng),
      precision: num(parsed.precision),
      velocidad: num(parsed.velocidad),
      heading: num(parsed.heading),
      altitude: num(parsed.altitude),
      altitude_accuracy: num(parsed.altitude_accuracy),
      provider: String(parsed.provider ?? "fused-native"),
      regime: String(parsed.regime ?? "native"),
      mocked: !!parsed.mocked,
      ts: Number(parsed.ts ?? 0),
      sent_ok: !!parsed.sent_ok,
      server_status: num(parsed.server_status),
    };
  } catch (e) {
    console.warn("[nativeGpsBridge] getLastPingFromNative fallo", e);
    return null;
  }
}

/**
 * Señala al nativo que debe DETENERSE en el próximo tick.
 * Se llama al cerrar sesión / cerrar turno.
 */
export async function signalStopToNative(): Promise<void> {
  if (Platform.OS !== "android") return;
  try {
    await AsyncStorage.setItem(KEY_SHOULD_RUN, "false");
  } catch (e) {
    console.warn("[nativeGpsBridge] signalStopToNative fallo", e);
  }
}

/**
 * Señala al nativo que DEBE seguir corriendo (autoriza los pings).
 * Se llama al iniciar sesión / abrir turno.
 */
export async function signalRunToNative(): Promise<void> {
  if (Platform.OS !== "android") return;
  try {
    await AsyncStorage.setItem(KEY_SHOULD_RUN, "true");
  } catch (e) {
    console.warn("[nativeGpsBridge] signalRunToNative fallo", e);
  }
}

/** True si JS ya autorizó al nativo a correr. */
export async function shouldNativeBeRunning(): Promise<boolean> {
  if (Platform.OS !== "android") return false;
  try {
    const raw = await AsyncStorage.getItem(KEY_SHOULD_RUN);
    return raw === "true";
  } catch {
    return false;
  }
}

/**
 * Estadísticas opcionales que el nativo puede exponer:
 *   {
 *     pings_sent_total,
 *     pings_failed_total,
 *     queue_size,
 *     last_flush_ts,
 *     last_error_status,
 *   }
 */
export async function getNativeStats(): Promise<Record<string, any> | null> {
  if (Platform.OS !== "android") return null;
  try {
    const raw = await AsyncStorage.getItem(KEY_NATIVE_STATS);
    if (!raw) return null;
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

// Exports internos para uso del Panel de Diagnóstico
export const _keys = {
  KEY_LAST_FROM_NATIVE,
  KEY_SHOULD_RUN,
  KEY_NATIVE_STATS,
  HEARTBEAT_MAX_STALE_MS,
};
