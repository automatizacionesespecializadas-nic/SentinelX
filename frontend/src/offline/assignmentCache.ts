/**
 * SX — Cache del offline bundle del guardia.
 *
 * Guarda el estado operativo completo (asignación, objetivo, puesto, puntos
 * de rondín, turno, relevo) para que el guardia pueda abrir la app sin red
 * y seguir trabajando. El bundle se refresca tras cada login online y
 * periódicamente cuando hay red.
 *
 * Storage: AsyncStorage (no requiere SecureStore — el bundle no contiene
 * secrets, solo datos operativos ya autorizados al guardia).
 */
import AsyncStorage from "@react-native-async-storage/async-storage";

const KEY_PREFIX = "sx_offline_bundle::";

export type OfflineBundle = {
  server_time: string;
  offline_cache_dias: number;
  empresa: { id: string; nombre: string; dominio_empresa: string; logo_url?: string | null };
  profile: { id: string; codigo_empleado: string; nombre: string; role: string };
  fecha_operativa: string;
  asignacion: any | null;
  objetivo: any | null;
  cliente: any | null;
  turno: any | null;
  puesto: any | null;
  relevo: any | null;
  rondin_puntos: any[];
  /** Epoch ms de cuándo se guardó (para mostrar "última sincronización"). */
  cached_at: number;
};

function keyOf(userId: string): string {
  return `${KEY_PREFIX}${userId}`;
}

export async function saveBundle(userId: string, bundle: Omit<OfflineBundle, "cached_at">): Promise<void> {
  try {
    const full: OfflineBundle = { ...bundle, cached_at: Date.now() };
    await AsyncStorage.setItem(keyOf(userId), JSON.stringify(full));
  } catch {}
}

export async function loadBundle(userId: string): Promise<OfflineBundle | null> {
  try {
    const raw = await AsyncStorage.getItem(keyOf(userId));
    if (!raw) return null;
    return JSON.parse(raw);
  } catch { return null; }
}

export async function clearBundle(userId: string): Promise<void> {
  try { await AsyncStorage.removeItem(keyOf(userId)); } catch {}
}
