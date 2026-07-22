/**
 * SentinelX — Diagnostics Pusher (Fase 3).
 *
 * Servicio singleton que empuja el ring buffer al backend en batches
 * mientras el flag `diagnostics_enabled_until` esté vigente.
 *
 * Estrategia six sigma:
 *   • Empuja SOLO cuando la sesión está activa (super_admin habilitó).
 *   • Batch máx 20 eventos cada 30s (o inmediato si backfill).
 *   • Cursor `getLastSentSeq()` evita duplicados.
 *   • 403 del backend → sesión expiró → detiene push automáticamente.
 *   • 409 session_mismatch → adopta el nuevo session_id del backend.
 *   • Falla de red → deja la cola local, reintenta próximo tick.
 *   • Zero impacto cuando la sesión está apagada (timer NO corre).
 */

import AsyncStorage from "@react-native-async-storage/async-storage";
import { Platform } from "react-native";

import { api } from "@/src/api/client";
import {
  getEventsSince,
  getLastSentSeq,
  markSent,
  DiagnosticEvent,
} from "@/src/gps/diagnosticsLogger";

const PUSH_INTERVAL_MS = 30_000;
const BATCH_SIZE = 20;
const DEVICE_CACHE_KEY = "sentinelx_device_info_cache";

type DeviceInfo = {
  model?: string;
  os_version?: string;
  app_version?: string;
  build_number?: number;
};

let activeSessionId: string | null = null;
let timerHandle: ReturnType<typeof setInterval> | null = null;
let inFlight = false;
let backfillDone = false;
let cachedDevice: DeviceInfo | null = null;

async function collectDeviceInfo(): Promise<DeviceInfo> {
  if (cachedDevice) return cachedDevice;

  // SIX SIGMA Iter 36.1 — Detección de upgrade del APK.
  // ────────────────────────────────────────────────────
  // Antes: el cache device se guardaba una sola vez y nunca se refrescaba,
  // aunque el usuario actualizara el APK. Consecuencia: el backend recibía
  // `build_number` y `app_version` viejos, y el user veía "residuos de
  // otros builds" en la telemetría.
  //
  // Ahora: leemos el `nativeApplicationVersion` y `nativeBuildVersion`
  // REALES antes de decidir si el cache es válido. Si difieren, invalidamos
  // el cache y loguemos un evento observable de la migración.
  let realAppVersion: string | undefined;
  let realBuildNumber: number | undefined;
  try {
    const Application = await import("expo-application");
    realAppVersion = (Application as any).nativeApplicationVersion || undefined;
    const bnRaw = (Application as any).nativeBuildVersion;
    const bn = bnRaw ? parseInt(String(bnRaw), 10) : NaN;
    if (Number.isFinite(bn)) realBuildNumber = bn;
  } catch {}

  // Cache por sesión — 1 read Application/Device en 30s no lastima nada,
  // pero al cachear evitamos overhead innecesario en cada push.
  try {
    const cached = await AsyncStorage.getItem(DEVICE_CACHE_KEY);
    if (cached) {
      const parsed = JSON.parse(cached) as DeviceInfo;
      const cachedMatchesReal =
        parsed.app_version === realAppVersion &&
        parsed.build_number === realBuildNumber;
      if (cachedMatchesReal) {
        cachedDevice = parsed;
        return cachedDevice!;
      }
      // Upgrade / downgrade detectado → invalidar y loguear.
      try {
        const dl = await import("@/src/gps/diagnosticsLogger");
        (dl as any).logEvent?.("DEVICE_INFO_INVALIDATED", {
          reason: "apk_upgrade_or_downgrade",
          prev_app_version: parsed.app_version || null,
          prev_build_number: parsed.build_number || null,
          new_app_version: realAppVersion || null,
          new_build_number: realBuildNumber || null,
        })?.catch?.(() => {});
      } catch {}
      // Limpieza defensiva de OTROS residuos que pueden quedar stale entre
      // builds (ej. selfie diaria dominio+codigo, cache de /me obsoleto).
      // Solo borramos flags de comportamiento — nunca token ni queue GPS
      // (esos ya se validan por su cuenta con el server).
      try {
        const keys = await AsyncStorage.getAllKeys();
        const stale = keys.filter((k) =>
          k.startsWith("sentinelx_selfie_done_") ||
          k === "sentinelx_battery_opt_ok" ||
          k === "sentinelx_batt_gate_confirmed_at" ||
          k === "sentinelx_batt_gate_bypassed_at"
        );
        if (stale.length > 0) await AsyncStorage.multiRemove(stale);
      } catch {}
    }
  } catch {}

  const info: DeviceInfo = {};
  try {
    const Device = await import("expo-device");
    info.model = (Device as any).modelName || (Device as any).deviceName || undefined;
    info.os_version = `${Platform.OS} ${(Device as any).osVersion || "?"}`;
  } catch {}
  info.app_version = realAppVersion;
  info.build_number = realBuildNumber;
  cachedDevice = info;
  try {
    await AsyncStorage.setItem(DEVICE_CACHE_KEY, JSON.stringify(info));
  } catch {}
  return info;
}

async function pushOnce(): Promise<void> {
  if (!activeSessionId) return;
  if (inFlight) return;

  inFlight = true;
  try {
    const lastSent = await getLastSentSeq();
    let pending = await getEventsSince(lastSent);
    if (pending.length === 0) return;

    // Corte a BATCH_SIZE para evitar payloads gigantes en gama baja.
    const batch: DiagnosticEvent[] = pending.slice(0, BATCH_SIZE);
    const device = await collectDeviceInfo();

    const res = await api.post<{ ok: boolean; inserted: number }>(
      "/gps/diagnostics/push",
      {
        session_id: activeSessionId,
        device,
        events: batch.map((e) => ({
          event_type: e.event_type,
          event_data: e.event_data,
          event_ts: e.event_ts,
        })),
        is_backfill: !backfillDone,
      }
    );

    if (res.ok) {
      const lastSeq = batch[batch.length - 1].seq;
      await markSent(lastSeq);
      backfillDone = true;
      // Si hay más pending, encolar otro pushOnce inmediato para drenar
      // el buffer al inicio de sesión sin esperar 30s.
      if (pending.length > BATCH_SIZE) {
        setTimeout(() => {
          pushOnce().catch(() => {});
        }, 500);
      }
    } else if (res.status === 403) {
      // Sesión expiró en el backend — detenemos el pusher solo.
      console.log("[Diagnostics] Sesión expiró (403). Deteniendo pusher.");
      stopPusher();
    } else if (res.status === 409) {
      // session_mismatch — el backend indica el session_id correcto.
      // Adoptamos el nuevo y reintentamos en próximo tick.
      try {
        const detail: any =
          typeof res.error === "string" ? JSON.parse(res.error) : res.error;
        const expected = detail?.expected || detail?.detail?.expected;
        if (expected && expected !== activeSessionId) {
          console.log("[Diagnostics] Adoptando nuevo session_id:", expected);
          activeSessionId = expected;
          backfillDone = false;
        }
      } catch {}
    }
    // Cualquier otro error → dejamos los eventos en cola, reintenta próximo tick.
  } catch {
    // ignore — pusher NUNCA rompe la app
  } finally {
    inFlight = false;
  }
}

/**
 * Arranca el pusher para un session_id específico.
 * Idempotente: si ya está corriendo con el MISMO session_id, no hace nada.
 * Si el session_id cambia, hace switch limpio.
 */
export function startPusher(sessionId: string): void {
  if (!sessionId) return;
  if (activeSessionId === sessionId && timerHandle) return;

  const isSessionSwitch = activeSessionId !== null && activeSessionId !== sessionId;
  const isFirstSession = activeSessionId === null;

  if (activeSessionId !== sessionId) {
    // Nueva sesión → reset del backfill flag para reenviar todo.
    backfillDone = false;
  }
  activeSessionId = sessionId;

  if (timerHandle) {
    clearInterval(timerHandle);
    timerHandle = null;
  }

  // ══════════════════════════════════════════════════════════════════════
  // SPRINT 1.7 (P0.3) — SESSION BOUNDARY CUT (fix session-bleed regresión).
  // ──────────────────────────────────────────────────────────────────────
  // Root cause del ruido en GpsLogsPanel: al cambiar de session_id, el ring
  // buffer local retenía eventos hasta 48h y el cursor markSent apuntaba a
  // seq de la sesión anterior. Consecuencia: los eventos viejos se
  // re-etiquetaban con el session_id nuevo y aparecían en el panel del
  // super_admin como parte de la nueva sesión. Regla v1.0.9: cambio de
  // session = tabula rasa (buffer + cursor reset ANTES del primer push).
  //
  // NO se resetea en "primera sesión del ciclo de vida del proceso" para
  // no perder eventos generados entre el mount de la app y el primer poll
  // de useDiagnosticsSession (~60s de ventana).
  // ══════════════════════════════════════════════════════════════════════
  if (isSessionSwitch) {
    (async () => {
      try {
        const dl = await import("@/src/gps/diagnosticsLogger");
        await (dl as any).resetLog?.();
      } catch {
        // logger es fire-and-forget: nunca romper el pusher
      } finally {
        // Push inmediato tras el reset (backfill limpio) + interval.
        pushOnce().catch(() => {});
      }
    })();
  } else {
    // Push inmediato al arrancar (backfill) + interval.
    pushOnce().catch(() => {});
  }
  // Referenciar isFirstSession para el linter (documentación semántica)
  void isFirstSession;
  timerHandle = setInterval(() => {
    pushOnce().catch(() => {});
  }, PUSH_INTERVAL_MS);
}

/**
 * Detiene el pusher. Los eventos se siguen capturando en el ring buffer
 * localmente (por si se re-habilita).
 */
export function stopPusher(): void {
  if (timerHandle) {
    clearInterval(timerHandle);
    timerHandle = null;
  }
  activeSessionId = null;
  inFlight = false;
}

export function isPusherActive(): boolean {
  return activeSessionId !== null && timerHandle !== null;
}

export function getActiveSessionId(): string | null {
  return activeSessionId;
}
