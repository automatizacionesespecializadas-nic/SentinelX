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
import { Platform, Linking } from "react-native";
import AsyncStorage from "@react-native-async-storage/async-storage";
import * as FileSystem from "expo-file-system";

export type NativeFgsStatus = {
  alive: boolean;
  lastAliveAt: number | null;   // epoch ms
  ageMs: number | null;         // ms desde el último heartbeat
  firstPingAt: number | null;   // epoch ms del primer ping enviado por el FGS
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
// Legacy (iter 47) — se conserva por retrocompatibilidad pero NO se usa como flag pasiva.
const KEY_SHOULD_RUN = "sentinelx_gps_should_run";
// Iter 48 (Fix B) — comando explícito con timestamp epoch ms.
// El nativo solo obedece si el comando es fresco (<60s desde now).
const KEY_STOP_COMMAND = "sentinelx_native_stop_command";
const KEY_NATIVE_STATS = "sentinelx_native_stats"; // opcional, para panel
// FASE — epoch ms de fin de turno. El Kotlin lee esta key y auto-apaga
// el FGS cuando currentTimeMillis >= valor. Soporta turnos que cruzan
// medianoche (ej: 22:00-06:00). Si el guardia comparte sin turno (rol
// supervisor/vendedor), se guarda 0 → nunca expira.
const KEY_TURNO_END_AT = "sentinelx_turno_end_at";

const HEARTBEAT_MAX_STALE_MS = 90_000; // >90s sin heartbeat = considerado muerto

/**
 * Estado de vida del servicio nativo.
 * En iOS o cuando no hay servicio nativo, siempre alive=false.
 */
export async function getNativeFgsStatus(): Promise<NativeFgsStatus> {
  if (Platform.OS !== "android") {
    return { alive: false, lastAliveAt: null, ageMs: null, firstPingAt: null };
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
    // Iter 48 — timestamp del primer ping (persistente entre reinicios).
    const firstRaw = await AsyncStorage.getItem("sentinelx_native_first_ping_at");
    const firstPingAt = firstRaw ? Number(firstRaw) : null;
    const firstPingAtSafe =
      firstPingAt != null && Number.isFinite(firstPingAt) && firstPingAt > 0
        ? firstPingAt
        : null;
    if (!raw) return { alive: false, lastAliveAt: null, ageMs: null, firstPingAt: firstPingAtSafe };
    const lastAliveAt = Number(raw);
    if (!Number.isFinite(lastAliveAt) || lastAliveAt <= 0) {
      return { alive: false, lastAliveAt: null, ageMs: null, firstPingAt: firstPingAtSafe };
    }
    const ageMs = Date.now() - lastAliveAt;
    return {
      alive: ageMs >= 0 && ageMs < HEARTBEAT_MAX_STALE_MS,
      lastAliveAt,
      ageMs,
      firstPingAt: firstPingAtSafe,
    };
  } catch (e) {
    console.warn("[nativeGpsBridge] getNativeFgsStatus fallo", e);
    return { alive: false, lastAliveAt: null, ageMs: null, firstPingAt: null };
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
 * Señala al nativo que debe DETENERSE en el próximo tick, con TTL de 60s.
 *
 * Iter 48 (Fix C) — Este método reemplaza al viejo `signalStopToNative` (que
 * usaba una flag booleana pasiva `should_run="false"` que quedaba residual
 * y deadlockeaba el servicio en cada reinicio).
 *
 * SEMÁNTICA:
 * - Solo llamar desde flujos EXPLÍCITOS del usuario: logout, cerrar turno.
 * - NO llamar desde cleanup/unmount/error handler.
 * - El nativo solo obedece si el timestamp es fresco (<60s). Si pasa el TTL
 *   y el servicio se reinicia después, IGNORA el comando y sigue corriendo.
 */
export async function commandNativeShutdown(): Promise<void> {
  if (Platform.OS !== "android") return;
  try {
    await AsyncStorage.setItem(KEY_STOP_COMMAND, String(Date.now()));
    // También limpiamos la flag legacy por si algún build viejo la sigue leyendo.
    await AsyncStorage.removeItem(KEY_SHOULD_RUN);
  } catch (e) {
    console.warn("[nativeGpsBridge] commandNativeShutdown fallo", e);
  }
}

/**
 * DEPRECADO (Iter 48). Alias de `commandNativeShutdown` para retrocompatibilidad.
 * NO USAR en código nuevo. La lógica actual del nativo IGNORA la flag
 * `sentinelx_gps_should_run` viejo — solo lee `sentinelx_native_stop_command`.
 */
export async function signalStopToNative(): Promise<void> {
  // Iter 48: ya no marca should_run=false porque eso causaba el deadlock del
  // servicio (residuo permanente → stopSelf en cada reinicio). Delegamos al
  // nuevo comando con TTL.
  return commandNativeShutdown();
}

/**
 * Autoriza al nativo a correr. Iter 48: además de la flag legacy, LIMPIA
 * cualquier stop-command residual para que un reinicio no herede un stop
 * viejo. Esta es la clave de recuperación tras el bug del iter 47.
 *
 * Iter 60 (Lifeline) — Además de setear el flag, dispara el FGS al toque
 * via URL scheme sentinelxnative://start. Esto lanza la StartServiceActivity
 * translúcida que graba el flag en SQLite (por si AsyncStorage no se flushó),
 * arranca el FGS y agenda la alarma de respaldo. Sin este trigger explícito,
 * el FGS solo arrancaría al próximo relaunch de la app.
 */
export async function signalRunToNative(): Promise<void> {
  if (Platform.OS !== "android") return;
  try {
    await AsyncStorage.setItem(KEY_SHOULD_RUN, "true");
    await AsyncStorage.removeItem(KEY_STOP_COMMAND); // Iter 48 — clave.
    // Iter 60 — Trigger explícito del FGS via StartServiceActivity.
    // openURL falla silencioso si el scheme no está registrado (ej: APK
    // viejo sin el intent-filter) → el flag queda escrito igual y el FGS
    // arrancará al próximo relaunch como fallback.
    try {
      await Linking.openURL("sentinelxnative://start");
    } catch (e) {
      console.warn("[nativeGpsBridge] openURL(sentinelxnative) fallo — flag escrito, FGS arrancará al relaunch", e);
    }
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
 * FASE — Setea el epoch ms de FIN del turno en AsyncStorage para que el
 * Kotlin lo lea y auto-apague el FGS cuando corresponda.
 *   - endEpochMs > 0 → el FGS se detendrá al llegar ese momento (incluye
 *     turnos de 24h que cruzan medianoche)
 *   - endEpochMs = 0 → sin turno (supervisor/vendedor compartiendo libre)
 *                      → el FGS nunca expira por tiempo, solo por stop manual
 */
export async function setTurnoEndAt(endEpochMs: number): Promise<void> {
  if (Platform.OS !== "android") return;
  try {
    const val = Math.max(0, Math.floor(endEpochMs || 0));
    await AsyncStorage.setItem(KEY_TURNO_END_AT, String(val));
  } catch (e) {
    console.warn("[nativeGpsBridge] setTurnoEndAt fallo", e);
  }
}

export async function clearTurnoEndAt(): Promise<void> {
  if (Platform.OS !== "android") return;
  try {
    await AsyncStorage.setItem(KEY_TURNO_END_AT, "0");
  } catch {}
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
  KEY_STOP_COMMAND,
  KEY_NATIVE_STATS,
  HEARTBEAT_MAX_STALE_MS,
};
