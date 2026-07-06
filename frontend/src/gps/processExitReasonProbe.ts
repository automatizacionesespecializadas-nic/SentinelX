/**
 * SIX SIGMA D1 — Sonda JS de causa de muerte del proceso.
 * ═══════════════════════════════════════════════════════════════════════════
 *
 * El plugin nativo `withSentinelXNativeFixes.js` inyecta un bloque Kotlin en
 * `MainApplication.onCreate` que llama a
 * `ActivityManager.getHistoricalProcessExitReasons()` (API 30+) y persiste el
 * ÚLTIMO exit reason en AsyncStorage bajo la clave `sentinelx_last_exit_reason`
 * (JSON serializado con {reason, reason_name, description, importance, pss, rss,
 * timestamp, process}).
 *
 * Este módulo lo lee al arrancar `startBackgroundGps` y lo reporta al server
 * como `logEvent("PROCESS_EXIT_REASON", ...)`. Un ref idempotente
 * `sentinelx_last_exit_reported_ts` evita duplicar reportes del mismo exit.
 *
 * Objetivo operativo (Cristobal S24 Ultra):
 *  - Discriminar entre LOW_MEMORY (LMK), USER_STOPPED (usuario descartó
 *    notificación), UNKNOWN (One UI "Sleeping apps") y CRASH (bug JS).
 *  - Cada `reason_name` acciona un fix distinto en Iter 20 (D2/D4/D5).
 *
 * Plataforma: sólo Android. En iOS/web es NO-OP inmediato.
 */

import AsyncStorage from "@react-native-async-storage/async-storage";
import { Platform } from "react-native";
import { logEvent } from "./diagnosticsLogger";

const EXIT_REASON_KEY = "sentinelx_last_exit_reason";
const EXIT_REPORTED_TS_KEY = "sentinelx_last_exit_reported_ts";
// SIX SIGMA v7 FASE A (Iter 23) — Native crash pending.
// Escrito por NativeCrashHandler.kt (Thread.UncaughtExceptionHandler).
const NATIVE_CRASH_KEY = "sentinelx_native_crash_pending";
const NATIVE_CRASH_REPORTED_TS_KEY = "sentinelx_native_crash_reported_ts";

interface KotlinExitReasonPayload {
  reason: number;                // int enum de ApplicationExitInfo
  reason_name: string;           // string mapeado ("LOW_MEMORY", "UNKNOWN", ...)
  description: string;           // libre (a menudo vacía)
  importance: number;            // ProcessImportance en el momento del exit
  pss: number;                   // KB
  rss: number;                   // KB
  timestamp: number;             // millis epoch UTC
  process: string;               // nombre del proceso (útil si hay :remote)
  trace?: string;                // SIX SIGMA v7 — stack trace nativo (API 30+)
}

interface KotlinNativeCrashPayload {
  ts: number;
  source: string;                // "main" | "worker" | "phone_receiver"
  thread: string;                // nombre del thread
  thread_id: number;
  class: string;                 // ej. "java.lang.NullPointerException"
  message: string;
  stack: string;                 // stack trace completo (cap 4000 chars)
  causes?: Array<{ class: string; message: string }>; // eslint-disable-line @typescript-eslint/array-type
}

/**
 * Lee y reporta el reason code del último exit del proceso (si aplica).
 *
 * Idempotente: si el timestamp del exit es igual o anterior al último
 * reportado, no emite evento duplicado. Fail-safe: cualquier error se ignora
 * (nunca bloquea el arranque de GPS).
 */
export async function probeAndReportLastExitReason(): Promise<void> {
  if (Platform.OS !== "android") return;

  try {
    const raw = await AsyncStorage.getItem(EXIT_REASON_KEY);
    if (!raw) return;

    let payload: KotlinExitReasonPayload;
    try {
      payload = JSON.parse(raw) as KotlinExitReasonPayload;
    } catch {
      // Payload corrupto — descartar sin emitir para no meter ruido.
      return;
    }

    if (
      typeof payload.timestamp !== "number" ||
      typeof payload.reason !== "number"
    ) {
      return;
    }

    // Idempotencia: no reportar dos veces el mismo exit.
    const lastReportedRaw = await AsyncStorage.getItem(EXIT_REPORTED_TS_KEY);
    const lastReportedTs =
      lastReportedRaw != null ? Number(lastReportedRaw) : 0;
    if (payload.timestamp <= lastReportedTs) return;

    // Calcular la edad del exit (útil para el operador: ¿murió hace 30s o hace
    // 20 min?). Kotlin ya ejecutó al arrancar el proceso, pero la sonda JS
    // corre unos ms más tarde.
    const nowMs = Date.now();
    const ageMs = nowMs - payload.timestamp;

    await logEvent("PROCESS_EXIT_REASON", {
      reason: payload.reason,
      reason_name: payload.reason_name,
      description: payload.description?.slice(0, 200) || "",
      importance: payload.importance,
      pss_kb: payload.pss,
      rss_kb: payload.rss,
      exit_timestamp: payload.timestamp,
      process: payload.process?.slice(0, 120) || "",
      age_ms: ageMs,
      age_min_approx: Math.round(ageMs / 60000),
      // SIX SIGMA v7 — Stack trace nativo del exit (Android 30+).
      trace: payload.trace?.slice(0, 4000) || "",
      has_trace: !!payload.trace,
    });

    // Marcar como reportado — persistente.
    await AsyncStorage.setItem(EXIT_REPORTED_TS_KEY, String(payload.timestamp));
  } catch {
    // Silencio absoluto — la sonda NO debe interferir con el arranque de GPS.
  }
}

/**
 * SIX SIGMA v7 FASE A (Iter 23) — Sonda de crashes NATIVOS capturados por
 * el `NativeCrashHandler.kt` (Thread.UncaughtExceptionHandler global).
 *
 * A diferencia del PROCESS_EXIT_REASON (que reporta el motivo GENÉRICO del
 * kill según Android), este probe reporta el STACK TRACE EXACTO del crash
 * — nombre de la clase, mensaje, thread, línea, y cause chain. Es la
 * información forense definitiva para saber DÓNDE crasheó.
 *
 * Idempotente vía `sentinelx_native_crash_reported_ts`. Fail-safe.
 */
export async function probeAndReportNativeCrash(): Promise<void> {
  if (Platform.OS !== "android") return;

  try {
    const raw = await AsyncStorage.getItem(NATIVE_CRASH_KEY);
    if (!raw) return;

    let payload: KotlinNativeCrashPayload;
    try {
      payload = JSON.parse(raw) as KotlinNativeCrashPayload;
    } catch {
      // Payload corrupto — limpiar para no bloquear futuros arranques.
      await AsyncStorage.removeItem(NATIVE_CRASH_KEY);
      return;
    }

    if (typeof payload.ts !== "number" || !payload.class) return;

    // Idempotencia: no reportar dos veces el mismo crash.
    const lastReportedRaw = await AsyncStorage.getItem(NATIVE_CRASH_REPORTED_TS_KEY);
    const lastReportedTs = lastReportedRaw != null ? Number(lastReportedRaw) : 0;
    if (payload.ts <= lastReportedTs) return;

    const ageMs = Date.now() - payload.ts;

    await logEvent("NATIVE_CRASH", {
      source: payload.source,
      thread: payload.thread,
      thread_id: payload.thread_id,
      exception_class: payload.class,
      message: (payload.message || "").slice(0, 300),
      stack: (payload.stack || "").slice(0, 4000),
      causes: payload.causes || [],
      crash_ts: payload.ts,
      age_ms: ageMs,
      age_min_approx: Math.round(ageMs / 60000),
    });

    // Marcar como reportado. NO borramos el `sentinelx_native_crash_pending`
    // en sí — el próximo crash lo sobrescribirá (INSERT OR REPLACE), y este
    // reporte no volverá a emitirse gracias al ts idempotente.
    await AsyncStorage.setItem(NATIVE_CRASH_REPORTED_TS_KEY, String(payload.ts));
  } catch {
    // Silencio absoluto — la sonda NO debe interferir con el arranque de GPS.
  }
}
