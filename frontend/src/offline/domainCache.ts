/**
 * SX — Dominio de empresa persistido.
 * Última empresa que un guardia logueó en este dispositivo.
 * Se prefill en la pantalla de login para acelerar entrada.
 */
import AsyncStorage from "@react-native-async-storage/async-storage";

const KEY = "sx_last_domain";

export async function getLastDomain(): Promise<string | null> {
  try { return await AsyncStorage.getItem(KEY); } catch { return null; }
}

export async function setLastDomain(domain: string): Promise<void> {
  try { await AsyncStorage.setItem(KEY, domain.trim().toLowerCase()); } catch {}
}

export async function clearLastDomain(): Promise<void> {
  try { await AsyncStorage.removeItem(KEY); } catch {}
}
