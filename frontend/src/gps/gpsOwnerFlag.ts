/**
 * SentinelX — GPS Owner Flag (arquitectura híbrida).
 *
 * Decide QUIÉN es el owner del pipeline de GPS+pings:
 *
 *   • "native": Servicio Kotlin (SentinelxLocationService) es owner exclusivo.
 *               JS NO llama a Location.startLocationUpdatesAsync ni envía pings.
 *               JS solo consume last-known-location via bridge para UI.
 *
 *   • "hybrid": Nativo es owner de GPS+pings; JS puede leer eventos del
 *               nativo para pintar UI en tiempo real. NO duplica pings.
 *               (Default recomendado en Android.)
 *
 *   • "js":     TaskManager JS es owner (comportamiento antiguo). Útil para
 *               A/B testing en dispositivos sin servicio nativo (Expo Go)
 *               o si en el futuro se detecta un bug en el nativo.
 *               FORZADO en iOS mientras no exista el servicio nativo iOS.
 *
 * El flag se persiste en AsyncStorage bajo `sentinelx_gps_owner` para que
 * pueda cambiarse desde el Panel de Diagnóstico sin recompilar. El watchdog
 * y `startBackgroundGps()` lo leen en cada arranque.
 */
import { Platform } from "react-native";
import AsyncStorage from "@react-native-async-storage/async-storage";

export type GpsOwner = "native" | "hybrid" | "js";

export const GPS_OWNER_KEY = "sentinelx_gps_owner";

/** Valor por defecto por plataforma. */
const DEFAULT_OWNER: GpsOwner = Platform.OS === "android" ? "hybrid" : "js";

/**
 * Devuelve el owner actual. En iOS SIEMPRE es "js" (no hay servicio Kotlin).
 * En Android, respeta la preferencia persistida; si no existe, "hybrid".
 */
export async function getGpsOwner(): Promise<GpsOwner> {
  if (Platform.OS !== "android") return "js";
  try {
    const raw = await AsyncStorage.getItem(GPS_OWNER_KEY);
    if (raw === "native" || raw === "hybrid" || raw === "js") return raw;
  } catch {}
  return DEFAULT_OWNER;
}

/** Setter usado por el Panel de Diagnóstico. iOS silenciosamente ignora. */
export async function setGpsOwner(owner: GpsOwner): Promise<void> {
  if (Platform.OS !== "android") return;
  try { await AsyncStorage.setItem(GPS_OWNER_KEY, owner); } catch {}
}

/** True si el owner actual delega en el servicio nativo (native o hybrid). */
export async function nativeIsOwner(): Promise<boolean> {
  const o = await getGpsOwner();
  return o === "native" || o === "hybrid";
}

/** True si JS debe seguir emitiendo pings al backend. */
export async function jsShouldEmitPings(): Promise<boolean> {
  const o = await getGpsOwner();
  return o === "js";
}

/**
 * Sincrónico de emergencia: lee de un cache RAM poblado por el próximo
 * `getGpsOwner()`. Útil dentro de la TaskManager donde no siempre se
 * puede hacer await por límites de tiempo del sistema (30s en Android).
 */
let _cached: GpsOwner | null = null;
export function getGpsOwnerCachedSync(): GpsOwner {
  if (Platform.OS !== "android") return "js";
  return _cached ?? DEFAULT_OWNER;
}
export async function refreshGpsOwnerCache(): Promise<GpsOwner> {
  const o = await getGpsOwner();
  _cached = o;
  return o;
}
