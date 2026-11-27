/**
 * SentinelX — Global JS Crash Guard.
 *
 * Objetivo: capturar CUALQUIER excepción JS no atrapada ANTES de que llegue
 * al pipeline C++ de React Native (que en New Architecture + RN 0.81 aborta
 * el proceso vía SIGABRT / std::terminate en `JsErrorHandler::handleErrorWithCppPipeline`).
 *
 * Comportamiento:
 *   • Instala `ErrorUtils.setGlobalHandler` lo antes posible.
 *   • Persiste el último crash en AsyncStorage bajo `sentinelx_last_js_crash`.
 *   • Loguea el error a `console.error` para que `adb logcat` lo muestre
 *     de forma legible (no como stack pcs de libhermes).
 *   • Registra rejections de promesas no manejadas.
 *   • Al arrancar, si detecta un crash previo persistido, lo emite por
 *     `console.error` con etiqueta `[SentinelX PriorCrash]` para que ADB
 *     lo recoja aunque el runtime nuevo sea limpio.
 *
 * MUY IMPORTANTE:
 *   • Este archivo NO debe importar módulos pesados. Solo tipos y AsyncStorage.
 *   • Debe ser el PRIMER `import` en `app/_layout.tsx`.
 */
import AsyncStorage from "@react-native-async-storage/async-storage";

// Marca única para evitar registrar el handler dos veces (hot reload / re-import).
const INSTALLED_KEY = "__sentinelx_crash_guard_installed__";
const g: any = globalThis as any;

const LAST_CRASH_KEY = "sentinelx_last_js_crash";
const LAST_REJECTION_KEY = "sentinelx_last_promise_rejection";

function safeStringify(v: any): string {
  try {
    return typeof v === "string" ? v : JSON.stringify(v);
  } catch {
    try { return String(v); } catch { return "<unstringifiable>"; }
  }
}

function serializeError(err: any): Record<string, any> {
  const out: Record<string, any> = { ts: Date.now() };
  try {
    if (err && typeof err === "object") {
      out.name = err.name || err.constructor?.name || "Error";
      out.message = err.message ?? safeStringify(err);
      out.stack = err.stack ?? null;
      // Copia propiedades enumerables no vistas
      try {
        for (const k of Object.keys(err)) {
          if (["name", "message", "stack"].includes(k)) continue;
          try { out[`extra_${k}`] = safeStringify(err[k]); } catch {}
        }
      } catch {}
    } else {
      out.name = "NonErrorThrown";
      out.message = safeStringify(err);
    }
  } catch (e: any) {
    out.name = "UnserializableError";
    out.message = e?.message || "unknown";
  }
  return out;
}

function persistCrashRecord(key: string, record: Record<string, any>): void {
  try {
    AsyncStorage.setItem(key, JSON.stringify(record)).catch(() => {});
  } catch {}
}

function logCrashToConsole(tag: string, record: Record<string, any>, level: "error" | "warn" = "error"): void {
  try {
    // PriorCrash se logea como warn (es historial, no un crash activo).
    // CrashGuard "en vivo" se queda como error.
    const line =
      `[SentinelX ${tag}] ${record.name || "Error"}: ${record.message || "unknown"}\n` +
      `  ts=${record.ts}\n` +
      `  stack=${(record.stack || "").toString().slice(0, 2000)}`;
    if (level === "warn") console.warn(line); else console.error(line);
  } catch {}
}

function installGlobalErrorHandler(): void {
  const eu: any = g.ErrorUtils;
  if (!eu || typeof eu.setGlobalHandler !== "function") return;
  const previous = typeof eu.getGlobalHandler === "function" ? eu.getGlobalHandler() : null;
  eu.setGlobalHandler((error: any, isFatal: boolean) => {
    const record = serializeError(error);
    record.isFatal = !!isFatal;
    record.source = "ErrorUtils.globalHandler";
    persistCrashRecord(LAST_CRASH_KEY, record);
    logCrashToConsole("CrashGuard", record);
    // Evitamos llamar al handler previo si isFatal, porque en RN 0.81 New Arch
    // eso es exactamente lo que provoca el SIGABRT vía pipeline C++.
    // Para errores no-fatal, dejamos que RN mantenga su comportamiento normal
    // (redbox en dev, log en release).
    if (!isFatal && typeof previous === "function") {
      try { previous(error, isFatal); } catch {}
    }
  });
}

function installPromiseRejectionTracker(): void {
  const hi: any = g.HermesInternal;
  if (hi && typeof hi.enablePromiseRejectionTracker === "function") {
    try {
      hi.enablePromiseRejectionTracker({
        allRejections: true,
        onUnhandled: (id: number, error: any) => {
          const record = serializeError(error);
          record.rejectionId = id;
          record.source = "Hermes.unhandledRejection";
          persistCrashRecord(`${LAST_REJECTION_KEY}_${id}`, record);
          logCrashToConsole("UnhandledPromiseRejection", record);
        },
        onHandled: (id: number) => {
          try { AsyncStorage.removeItem(`${LAST_REJECTION_KEY}_${id}`).catch(() => {}); } catch {}
        },
      });
      return;
    } catch {}
  }
  // Fallback: process.on / addEventListener no existe en RN; nada más que hacer.
}

async function emitPriorCrashOnBoot(): Promise<void> {
  try {
    const raw = await AsyncStorage.getItem(LAST_CRASH_KEY);
    if (!raw) return;
    let parsed: any = null;
    try { parsed = JSON.parse(raw); } catch {}
    if (!parsed) {
      await AsyncStorage.removeItem(LAST_CRASH_KEY).catch(() => {});
      return;
    }

    // Iter 58.4 — Filtrar crashes históricos que ya no aplican:
    //   - Más antiguos de 1 hora → stale, irrelevante
    //   - "Requiring unknown module …" → típico tras `yarn install` sin
    //     reset-cache de Metro; ya resuelto al próximo boot limpio.
    const ageMs = parsed.ts ? Date.now() - new Date(parsed.ts).getTime() : 0;
    const msg = String(parsed.message || "");
    const isMetroStale =
      /Requiring unknown module/i.test(msg) ||
      /module.*not found/i.test(msg) ||
      /ChunkLoadError/i.test(msg);
    if (ageMs > 60 * 60 * 1000 || isMetroStale) {
      await AsyncStorage.removeItem(LAST_CRASH_KEY).catch(() => {});
      return;
    }

    logCrashToConsole("PriorCrash", parsed, "warn");

    // Una vez mostrado, borrar para no spamear en cada reload.
    // El record completo se queda disponible en UI de diagnóstico via
    // getLastCrashRecord() (si existe) hasta que el user lo limpie.
    await AsyncStorage.removeItem(LAST_CRASH_KEY).catch(() => {});
  } catch {}
}

export function installCrashGuard(): void {
  if (g[INSTALLED_KEY]) return;
  g[INSTALLED_KEY] = true;
  installGlobalErrorHandler();
  installPromiseRejectionTracker();
  // Fire-and-forget — nunca bloquea el boot.
  emitPriorCrashOnBoot().catch(() => {});
}

/** Utilidad para lectura del último crash desde UI (Settings / Diagnostics). */
export async function getLastJsCrash(): Promise<Record<string, any> | null> {
  try {
    const raw = await AsyncStorage.getItem(LAST_CRASH_KEY);
    if (!raw) return null;
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export async function clearLastJsCrash(): Promise<void> {
  try { await AsyncStorage.removeItem(LAST_CRASH_KEY); } catch {}
}
