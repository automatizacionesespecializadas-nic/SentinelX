/**
 * SX — Detector de online/offline unificado.
 *
 * Usa expo-network para chequear reachability sin hacer un request real.
 * No notifica al guardia de "modo offline" (decisión del producto); solo
 * exponemos helpers para que la lógica de login/sync lo use internamente.
 */
import * as Network from "expo-network";

export type NetState = {
  isConnected: boolean;
  type: Network.NetworkStateType | undefined;
};

export async function getNetState(): Promise<NetState> {
  try {
    const s = await Network.getNetworkStateAsync();
    return {
      isConnected: Boolean(s.isConnected) && Boolean(s.isInternetReachable !== false),
      type: s.type,
    };
  } catch {
    // En caso de error, asumimos conectado para que el flujo online sea el
    // default (si falla, luego el retry toma por offline).
    return { isConnected: true, type: undefined };
  }
}

export async function isOnline(): Promise<boolean> {
  return (await getNetState()).isConnected;
}
