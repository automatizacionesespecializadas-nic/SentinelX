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
      // SIX SIGMA Sprint 1 (Issue 3) — ROOT CAUSE FIX: File.text() es
      // Promise<string> en expo-file-system 19.x (SDK 54). Sin await,
      // JSON.parse(Promise) lanzaba → catch → null → el fast-path VoIP
      // (voipEndedRecently) fue CÓDIGO MUERTO en producción.
      raw = await file.text();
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

// ══════════════════════════════════════════════════════════════════════════
// SIX SIGMA Iter 39 R3 — Native FGS Status Reader
// ══════════════════════════════════════════════════════════════════════════
// Consume el archivo `native_fgs_alive.txt` escrito atómicamente por
// SentinelxLocationService.writeStatusAtomic() (tmp + rename).
//
// Uso primario: `isBackgroundGpsRunning()` en backgroundTask.ts ahora unifica
// (a) expo TaskManager + (b) status del FGS custom. Sin esto, si el flag
// native está ON y el watchdog reemplazó expo-location con el service custom,
// la UI de GuardScreen mostraba "GPS OFF" incorrectamente porque
// Location.hasStartedLocationUpdatesAsync solo consulta al TaskManager.
//
// STALENESS GATE 120s — CRÍTICO:
//   Si el proceso Kotlin murió con SIGKILL (Doze deep, OEM kill), el archivo
//   puede quedar con alive:true pero el service ya no está corriendo. El
//   FusedLocationProvider emite cada 15s, así que un gap > 120s en last_ping_at
//   es evidencia inequívoca de que el service está muerto aunque el archivo
//   diga lo contrario. Preferimos false-negative (usuario reactiva manual)
//   antes que false-positive (guardia sin GPS silencioso).
// ══════════════════════════════════════════════════════════════════════════

export type NativeFgsStatus = {
  alive: boolean;
  since: number;
  last_ping_at: number;
  ended_at?: number;
  written_at?: number;
};

const NATIVE_STATUS_FILE = "native_fgs_alive.txt";
const NATIVE_STATUS_STALENESS_MS = 120_000; // 120s → considerar zombie

/**
 * Lee el archivo de status del FGS custom, aplicando el staleness gate.
 *
 * Retorna:
 *   - Objeto con alive=false si nunca hubo archivo, o alive=true stale (>120s)
 *   - Objeto con alive=true si el archivo dice alive=true Y last_ping_at
 *     está dentro de la ventana de frescura
 *   - null solo en iOS/Web o error crítico de I/O
 *
 * Nunca lanza. Si el archivo está corrupto (SIGKILL parcial), retorna null
 * → JS interpreta como "no puedo confirmar" → conservador: false-negative.
 */
export async function readNativeFgsStatus(): Promise<NativeFgsStatus | null> {
  if (Platform.OS !== "android") return null;
  try {
    const FS: any = await import("expo-file-system");
    const File = FS.File;
    const Paths = FS.Paths;
    if (!File || !Paths) return null;

    const file = new File(Paths.document, NATIVE_STATUS_FILE);
    if (!file.exists) return null;

    let raw = "";
    try {
      // Sprint 1 (Issue 3) — mismo ROOT CAUSE FIX que readVoipState:
      // File.text() es async en expo-file-system 19.x. Sin await, el
      // staleness gate del FGS custom nunca operó.
      raw = await file.text();
    } catch {
      return null;
    }
    if (!raw) return null;

    let parsed: any;
    try {
      parsed = JSON.parse(raw);
    } catch {
      // Archivo corrupto (SIGKILL durante write pre-Iter39 R3 sin atomic).
      // Con tmp+rename esto ya no debe pasar, pero fail-safe:
      return null;
    }

    if (
      parsed &&
      typeof parsed.alive === "boolean" &&
      typeof parsed.since === "number" &&
      typeof parsed.last_ping_at === "number"
    ) {
      // STALENESS GATE — solo aplica si el archivo dice alive:true
      // (si dice alive:false, no lo alteramos, ya está muerto)
      let alive = parsed.alive;
      if (alive && parsed.last_ping_at > 0) {
        const age = Date.now() - parsed.last_ping_at;
        if (age > NATIVE_STATUS_STALENESS_MS) {
          // Zombie: archivo dice vivo pero no emitió pings en 120s.
          alive = false;
        }
      } else if (alive && parsed.last_ping_at === 0) {
        // Recién arrancó (onCreate escribió pero aún no llegó primer ping).
        // Damos gracia de 30s desde `since` para el primer ping.
        const age = Date.now() - parsed.since;
        if (age > 30_000) {
          alive = false; // Sin primer ping en 30s → algo mal
        }
      }

      return {
        alive,
        since: parsed.since,
        last_ping_at: parsed.last_ping_at,
        ended_at: typeof parsed.ended_at === "number" ? parsed.ended_at : undefined,
        written_at: typeof parsed.written_at === "number" ? parsed.written_at : undefined,
      };
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Shortcut: retorna true si el FGS custom está vivo y emitiendo pings dentro
 * de la ventana de frescura. Usado por `isBackgroundGpsRunning()` como el
 * segundo path en la OR-lógica.
 */
export async function isNativeFgsCurrentlyAlive(): Promise<boolean> {
  const s = await readNativeFgsStatus();
  return s?.alive === true;
}
