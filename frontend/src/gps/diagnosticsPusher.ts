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
  // Cache por sesión — 1 read Application/Device en 30s no lastima nada,
  // pero al cachear evitamos overhead innecesario en cada push.
  try {
    const cached = await AsyncStorage.getItem(DEVICE_CACHE_KEY);
    if (cached) {
      cachedDevice = JSON.parse(cached);
      return cachedDevice!;
    }
  } catch {}
  const info: DeviceInfo = {};
  try {
    const Device = await import("expo-device");
    info.model = (Device as any).modelName || (Device as any).deviceName || undefined;
    info.os_version = `${Platform.OS} ${(Device as any).osVersion || "?"}`;
  } catch {}
  try {
    const Application = await import("expo-application");
    info.app_version = (Application as any).nativeApplicationVersion || undefined;
    const bnRaw = (Application as any).nativeBuildVersion;
    const bn = bnRaw ? parseInt(String(bnRaw), 10) : NaN;
    if (Number.isFinite(bn)) info.build_number = bn;
  } catch {}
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

  if (activeSessionId !== sessionId) {
    // Nueva sesión → reset del backfill flag para reenviar todo.
    backfillDone = false;
  }
  activeSessionId = sessionId;

  if (timerHandle) {
    clearInterval(timerHandle);
    timerHandle = null;
  }
  // Push inmediato al arrancar (backfill) + interval.
  pushOnce().catch(() => {});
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
