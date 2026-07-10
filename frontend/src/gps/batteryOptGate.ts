/**
 * Sentinel X — Battery Optimization Pre-Shift Gate (Iter 35 · Fase 2).
 *
 * Objetivo: garantizar que el oficial NO inicie turno sin haber concedido
 * exención de batería (y en OEMs relevantes, también Autostart). Este
 * bloqueo se ejecuta ANTES de `startBackgroundGps()`, cerrando la ventana
 * de riesgo donde el OS puede matar el FGS en los primeros 30-90 segundos.
 *
 * Estados persistidos (AsyncStorage, cross-boot):
 *   - `sentinelx_batt_gate_confirmed_at`  → ts ms; usuario declaró OK.
 *   - `sentinelx_batt_gate_bypassed_at`   → ts ms; usuario continuó sin
 *                                            configurar (banner amarillo por 24h).
 *
 * TTL: la confirmación expira a los 30 días (algunos OEMs revierten la
 * exención tras updates o "hibernación de app" en Android 12+). Después
 * volveremos a mostrar el gate.
 *
 * Verificación live: hoy no hay un módulo nativo que exponga
 * `PowerManager.isIgnoringBatteryOptimizations()` a JS. Usamos flags
 * declarativas + confirmación tras retorno de Settings (AppState listener).
 * El native plugin de config ya escribe `battery_opt_asked_at` — pero
 * eso NO es equivalente al estado real. Backlog P2: exponer un pequeño
 * ReactContextBaseJavaModule con `isIgnoring()` que devuelva el bool real.
 */
import AsyncStorage from "@react-native-async-storage/async-storage";

const KEY_CONFIRMED = "sentinelx_batt_gate_confirmed_at";
const KEY_BYPASSED = "sentinelx_batt_gate_bypassed_at";

/** Confirmación válida por 30 días. */
const CONFIRMED_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** Bypass válido por 24h (después: volver a bloquear). */
const BYPASSED_TTL_MS = 24 * 60 * 60 * 1000;

export type GateStatus =
  | { kind: "pass"; reason: "confirmed"; confirmed_age_ms: number }
  | { kind: "bypassed"; bypass_age_ms: number }
  | { kind: "block"; reason: "never" | "expired" | "bypass_expired" };

/** Lee el estado actual sin efectos secundarios. */
export async function readGateStatus(): Promise<GateStatus> {
  const now = Date.now();
  const [rawConfirmed, rawBypass] = await Promise.all([
    AsyncStorage.getItem(KEY_CONFIRMED),
    AsyncStorage.getItem(KEY_BYPASSED),
  ]);
  const confirmed = rawConfirmed ? parseInt(rawConfirmed, 10) : 0;
  const bypass = rawBypass ? parseInt(rawBypass, 10) : 0;

  if (confirmed > 0) {
    const age = now - confirmed;
    if (age <= CONFIRMED_TTL_MS) {
      return { kind: "pass", reason: "confirmed", confirmed_age_ms: age };
    }
    // expired → will re-block
  }
  if (bypass > 0) {
    const age = now - bypass;
    if (age <= BYPASSED_TTL_MS) {
      return { kind: "bypassed", bypass_age_ms: age };
    }
    return { kind: "block", reason: "bypass_expired" };
  }
  return { kind: "block", reason: confirmed > 0 ? "expired" : "never" };
}

/** Marca que el usuario declaró haber configurado la exención.
 *  Limpia el bypass (si existía). Los siguientes 30 días no se bloquea. */
export async function markGateConfirmed(): Promise<void> {
  await AsyncStorage.setItem(KEY_CONFIRMED, String(Date.now()));
  await AsyncStorage.removeItem(KEY_BYPASSED);
  // Compat: mantener el flag legacy que usa backgroundTask.ts para el
  // one-time prompt del arranque del FGS. Evita doble prompt.
  await AsyncStorage.setItem("sentinelx_battery_opt_ok", "1");
}

/** Marca que el usuario prefirió continuar sin configurar. Válido 24h. */
export async function markGateBypassed(): Promise<void> {
  await AsyncStorage.setItem(KEY_BYPASSED, String(Date.now()));
}

/** Reset manual (usado para pruebas / debugging). */
export async function resetGate(): Promise<void> {
  await AsyncStorage.multiRemove([KEY_CONFIRMED, KEY_BYPASSED]);
}
