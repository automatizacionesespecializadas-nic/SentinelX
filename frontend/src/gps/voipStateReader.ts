/**
 * SentinelX — VoIP State Reader (Iter 38 Fase 2)
 *
 * Consume el archivo `voip_state.txt` escrito por `VoipStateManager.kt`
 * en `filesDir` (equivalente a `Paths.document` en expo-file-system).
 *
 * Contrato del archivo:
 *   {
 *     "state": "active" | "idle",
 *     "since": <ts ms epoch>,          // Cuando comenzó la llamada
 *     "ended_at": <ts ms epoch> | ?,   // Solo presente si state=="idle"
 *     "source": "audio_mode=...", "telephony_call_idle", "poll_reconcile"
 *     "written_at": <ts ms epoch>
 *   }
 *
 * Uso previsto en `GuardScreen.tsx` sobre `AppState → active`:
 *   const v = await readVoipState();
 *   if (v?.state === "idle" && v.ended_at && Date.now() - v.ended_at < 30_000) {
 *     // Acaba de terminar una VoIP hace <30s. Verificar FGS y revivir si murió.
 *     await guardedReviveGps();
 *   }
 */

import { Platform } from "react-native";

export type VoipState = {
  state: "active" | "idle";
  since: number;
  ended_at?: number;
  source?: string;
  written_at?: number;
};

const STATE_FILE = "voip_state.txt";

/**
 * Retorna el estado VoIP más reciente conocido por el nativo, o `null` si
 * no hay archivo (nunca hubo llamada) o si estamos en iOS/Web.
 *
 * Nunca lanza. Fallos de I/O → retorna null (fail-open).
 */
export async function readVoipState(): Promise<VoipState | null> {
  if (Platform.OS !== "android") return null;
  try {
    const FS: any = await import("expo-file-system");
    const File = FS.File;
    const Paths = FS.Paths;
    if (!File || !Paths) return null;

    const file = new File(Paths.document, STATE_FILE);
    if (!file.exists) return null;

    let raw = "";
    try {
      raw = file.text();
    } catch {
      return null;
    }
    if (!raw) return null;

    const parsed = JSON.parse(raw);
    if (
      parsed &&
      (parsed.state === "active" || parsed.state === "idle") &&
      typeof parsed.since === "number"
    ) {
      return parsed as VoipState;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Retorna true si VoIP terminó recientemente (dentro de `windowMs`, default
 * 30s) y por tanto el FGS podría estar comprometido. Útil como gate rápido
 * antes de disparar `guardedReviveGps()`.
 */
export async function voipEndedRecently(windowMs: number = 30_000): Promise<boolean> {
  const v = await readVoipState();
  if (!v || v.state !== "idle" || !v.ended_at) return false;
  return Date.now() - v.ended_at < windowMs;
}

/**
 * Retorna true si actualmente hay una llamada VoIP en progreso (según el
 * último snapshot escrito por el nativo). En ese caso el JS puede:
 *   - Suprimir el prompt de batería
 *   - Reducir la frecuencia de UI updates para no interferir
 */
export async function voipInProgress(): Promise<boolean> {
  const v = await readVoipState();
  return v?.state === "active";
}
