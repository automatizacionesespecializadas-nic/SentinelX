/**

 * Sentinel X — Guard operational screen (Fase 3).

 * Bottom tabs: Inicio, Bitácora, Rondines, Producción, Mortandad.

 * Producción/Mortandad visible only if objetivo flags require them.

 * All POSTs go through the offline queue.

 */

import React, { useCallback, useEffect, useRef, useState } from "react";

import {

  View,

  Text,

  TextInput,

  TouchableOpacity,

  StyleSheet,

  ScrollView,

  Modal,

  ActivityIndicator,

  Alert,

  Platform,

  Image,

  Linking,

  KeyboardAvoidingView,

} from "react-native";

import {

  ClipboardList,

  QrCode,

  Egg,

  Skull,

  Home,

  Mic,

  MicOff,

  Camera as CameraIcon,

  X,

  Plus,

  Wifi,

  WifiOff,

  Siren,

  CheckCircle2,

  MapPin,

  ShieldOff,

  AlertTriangle,

  User as UserIcon,

  Building2,

  Phone,

  Clock,

  LogOut,

  Pencil,

} from "lucide-react-native";

import { useRouter } from "expo-router";

import * as ImagePicker from "expo-image-picker";

import { resizeBase64 } from "@/src/utils/imageResize";

import { Audio } from "expo-av";

import { CameraView, useCameraPermissions } from "expo-camera";

import * as Device from "expo-device";

import * as Notifications from "expo-notifications";

import * as Location from "expo-location";

import Constants from "expo-constants";

import { api } from "@/src/api/client";

import { useAuth } from "@/src/context/AuthContext";

import { formatDateTime, formatIsoDate } from "@/src/utils/datetime";

import { useMobileAutoRefresh } from "@/src/utils/useMobileAutoRefresh";

import { offlineQueue } from "@/src/utils/offlineQueue";

import { startBackgroundGps, startGpsWatchdog, stopGpsWatchdog } from "@/src/gps/backgroundTask";

import { logEvent } from "@/src/gps/diagnosticsLogger";

import { useDiagnosticsSession } from "@/src/gps/useDiagnosticsSession";

import { AuthExpiredBanner } from "@/src/components/AuthExpiredBanner";
import { OemOnboardingModal } from "@/src/components/OemOnboardingModal";

import AsyncStorage from "@react-native-async-storage/async-storage";

import * as IntentLauncher from "expo-intent-launcher";

import * as Application from "expo-application";

import RondinSession from "@/src/components/RondinSession";

import { DateTimePickerField } from "@/src/components/CrudPanel";

import { colors, spacing, radius, typography } from "@/src/theme";

// Tabs/forms extraídos (Fase B del refactor de GuardScreen)

import { Turno, guardStyles as styles, pickFromCameraOrGallery } from "./guard/shared";

import BitacoraTab from "./guard/BitacoraTab";

import IncidenciasTab from "./guard/IncidenciasTab";

import SectionHeader, { Empty, Disabled } from "./guard/SectionHeader";

// Helper: take a raw base64 from ImagePicker and return a resized raw

// base64 (no data: prefix) using the activity preset (~800 px, 55%

// quality). Keeps the caller signature unchanged.

async function resizeRawBase64(raw: string): Promise<string> {

  const dataUri = await resizeBase64(raw, "activity");

  const i = dataUri.indexOf(",");

  return i >= 0 ? dataUri.slice(i + 1) : raw;

}

/**
 * Promesa con timeout duro. Previene Hermes Freeze en Samsung S24 cuando
 * el módem GNSS/celular queda inestable 2-3 s al colgar WhatsApp y los
 * `await` nativos (getCurrentPositionAsync, fetch, SDK Location) quedan
 * pendientes sin resolve/reject. Si supera `ms`, rechaza con
 * `TIMEOUT:<label>` que el try/catch caller absorbe limpiamente, dejando
 * el watchdog encargarse del rescate. Defensa profunda anti-deadlock.
 */
// ✅ CORREGIDO — Cleanup garantizado
function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  let timeoutId: ReturnType<typeof setTimeout> | null = null;
  
  const timeoutPromise = new Promise<T>((_, reject) => {
    timeoutId = setTimeout(() => reject(new Error(`TIMEOUT:${label}`)), ms);
  });
  
  return Promise.race<T>([
    p.finally(() => {
      if (timeoutId) clearTimeout(timeoutId);
    }),
    timeoutPromise,
  ]);
}

// SIX SIGMA rate-limit cooldown para stop/start de zombie detection en
// AppState listener. Ver comentario del useRef `lastZombieResetAtRef`.
const ZOMBIE_RESET_COOLDOWN_MS = 5 * 60_000;

export default function GuardScreen() {

  const [tab, setTab] = useState<"home" | "bitacora" | "incidencias" | "rondines" | "produccion" | "mortandad">("home");

  const [turno, setTurno] = useState<Turno | null>(null);

  const [loading, setLoading] = useState(true);

  const [pending, setPending] = useState(0);

  const [online, setOnline] = useState(true);

  const [gpsActive, setGpsActive] = useState(false);

  // SIX SIGMA Sprint 1 (Enmienda 1) — Escalacion UX del ciclo de revive:
  //   "none"     → estado normal (verde si gpsActive, gris si no)
  //   "reviving" → amarillo "Reactivando GPS..." (revive en curso, se pinta
  //                al disparar el revive, tipicamente a los 3s del mount)
  //   "error"    → rojo "Error de GPS · Toque para reintentar" (revive agoto
  //                el timeout de 12s o lanzo excepcion)
  const [gpsRecovery, setGpsRecovery] = useState<"none" | "reviving" | "error">("none");

  // ══════════════════════════════════════════════════════════════════════
  // SIX SIGMA Sprint 1.2 — Espejo sincronizado de `gpsRecovery` para el
  // setInterval age-based (Item A).
  // ──────────────────────────────────────────────────────────────────────
  // El useEffect age-based lee gpsRecovery cada 5s. Si lo hiciéramos con
  // dependencia state, cada cambio recrearía el interval (clearInterval +
  // setInterval) y perderíamos el fase de reloj (jitter hasta 5s por edit).
  // Usar un ref sincronizado por un useEffect trivial garantiza:
  //   - Un solo setInterval durante toda la vida del componente.
  //   - Lecturas siempre frescas dentro del callback del interval.
  //   - Cero re-suscripción del timer en cambios de estado.
  // ══════════════════════════════════════════════════════════════════════
  const gpsRecoveryRef = useRef<"none" | "reviving" | "error">("none");
  useEffect(() => {
    gpsRecoveryRef.current = gpsRecovery;
  }, [gpsRecovery]);

  // ══════════════════════════════════════════════════════════════════════
  // SPRINT 1.3 (Fase B) — BATTERY-OPT HARDENING BANNER PERSISTENTE
  // ──────────────────────────────────────────────────────────────────────
  // Complementa (no reemplaza) al Alert.alert existente que se dispara
  // por throttle o post-kill. El Alert es reactivo (aparece 1x y desaparece);
  // este banner es SIEMPRE VISIBLE cuando la exclusión Doze está denegada.
  //
  // Evidencia empírica (Sesión 18-jul-2026 S24):
  //   OEM_RESTRICTION_STATUS.battery_status: "denied" → Samsung One UI
  //   mata post-VoIP agresivamente. El banner recuerda visualmente y con
  //   deep-link 1-tap que el sistema NO está protegido.
  //
  // Estados posibles:
  //   • null   → aún no leído (mount fresh, muestra nada)
  //   • true   → exclusión concedida, banner OCULTO (feliz path)
  //   • false  → denegada, banner AMARILLO persistente con deep-link
  // ══════════════════════════════════════════════════════════════════════
  const [batteryOptGranted, setBatteryOptGranted] = useState<boolean | null>(null);
  useEffect(() => {
    let cancelled = false;
    const readBatteryStatus = async () => {
      try {
        const oem = await import("@/src/gps/oemBatteryHelper");
        const ignoring = await oem.isIgnoringBatteryOptimizations();
        if (!cancelled) {
          // SPRINT 1.6 P0-4 (Six Sigma cero errores) — carga de la prueba invertida.
          // Antes: solo actualizábamos state si ignoring !== null → si la API retornaba
          // null (Samsung One UI a veces), el banner NUNCA aparecía porque batteryOptGranted
          // se quedaba en null (estado inicial) y el banner exigía === false explícito.
          // Ahora: null se trata como "denied hasta que el sistema pruebe granted".
          // Sólo consideramos `true` como concedido; `false` y `null` disparan banner.
          setBatteryOptGranted(ignoring === true ? true : false);
        }
      } catch { /* silent */ }
    };
    readBatteryStatus();
    // Re-leer cada 60s por si el usuario cambió los settings mientras la app corre.
    const id = setInterval(readBatteryStatus, 60_000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, []);

  const onOpenBatteryOptFromBanner = useCallback(async () => {
    try {
      logEvent("BATTERY_OPT_MODAL", {
        action: "opened_settings",
        battery_status: batteryOptGranted === true ? "granted" : batteryOptGranted === false ? "denied" : "unknown",
        trust_score: "n/a",
        session_dismiss_count: 0,
        entry_point: "persistent_banner",
      } as any).catch(() => {});
      const oem = await import("@/src/gps/oemBatteryHelper");
      // ══════════════════════════════════════════════════════════════════
      // SIX SIGMA Sprint 1.4.1 — Deep-link OEM-especifico ENCADENADO.
      // ══════════════════════════════════════════════════════════════════
      // Motivo (reporte usuario 2026-07-19): "antes me llevaba a cada lugar
      // especifico, ahora no lo hace". Bug: mi banner solo abria battery-opt.
      // Los OEMs agresivos (MIUI/EMUI/ColorOS/FuntouchOS) necesitan
      // adicionalmente el panel de Autostart. Sin ambos, el sistema mata
      // igual la app en background.
      //
      // Estrategia (igual al Alert.alert Iter 35+ que sí funcionaba):
      //   1) openBatteryOptimizationSettings() -> panel exacto exclusion
      //      Doze via cascada OEM (Samsung Battery Activity, MIUI PowerKeeper,
      //      Huawei Protected Apps, OPPO/Vivo battery, etc.).
      //   2) Si needsAutostartFlow() (MIUI/EMUI/ColorOS/FuntouchOS),
      //      Alert.alert intermedio que informa el 2do paso y encadena
      //      openAutostartSettings() al confirmar (respeta interaccion humana
      //      obligatoria de MIUI/EMUI que exige tap tras cada panel).
      // ══════════════════════════════════════════════════════════════════
      const brand = oem.getOemBrand();
      const openedBattery = await oem.openBatteryOptimizationSettings();
      logEvent("BATTERY_OPT_SETTINGS_OPENED", { opened: openedBattery, brand, entry_point: "persistent_banner" }).catch(() => {});
      if (openedBattery && oem.needsAutostartFlow()) {
        // Damos 1.5s para que el usuario "vea" el primer panel antes del
        // segundo prompt (evita pantalla-tras-pantalla desorientadora).
        setTimeout(() => {
          try {
            const title = brand === "xiaomi" ? "Un paso mas (Xiaomi/MIUI)"
                        : brand === "huawei" ? "Un paso mas (Huawei/EMUI)"
                        : brand === "oppo"   ? "Un paso mas (OPPO/ColorOS)"
                        : brand === "vivo"   ? "Un paso mas (Vivo/FuntouchOS)"
                        : "Un paso mas";
            const msg = brand === "xiaomi"
              ? "MIUI/HyperOS tambien necesita habilitar 'Autostart' (Inicio automatico) para SentinelX. Sin esto, el sistema cierra la app aunque hayas dado la exencion de bateria."
              : "Tu dispositivo requiere habilitar el inicio automatico (Autostart) para SentinelX. Sin esto, el sistema cierra la app aunque hayas dado la exencion de bateria.";
            Alert.alert(title, msg, [
              { text: "Mas tarde", style: "cancel", onPress: () => {
                  logEvent("AUTOSTART_PROMPT_DISMISSED", { brand, entry_point: "persistent_banner" }).catch(() => {});
                }},
              { text: "Abrir ajustes", onPress: async () => {
                  const openedAutostart = await oem.openAutostartSettings();
                  logEvent("AUTOSTART_SETTINGS_OPENED", { opened: openedAutostart, brand, entry_point: "persistent_banner" }).catch(() => {});
                }},
            ]);
          } catch { /* silent */ }
        }, 1500);
      }
    } catch { /* silent */ }
  }, [batteryOptGranted]);


  // Espejo sincronizado de `gpsActive` para lecturas dentro de
  // callbacks de larga vida (AppState listener) que se montan UNA
  // sola vez y por tanto cierran sobre el valor inicial del state
  // (closure stale).
  //
  // SIX SIGMA v6 — sincronía INSTANTÁNEA junto a cada setGpsActive.
  // El patrón anterior (useEffect [gpsActive] → ref.current = ...) dejaba
  // 1 frame de vulnerabilidad: el AppState listener podía leer el ref
  // viejo entre el setState y el flush del efecto (crítico al colgar
  // VoIP). Ahora .current se actualiza en el MISMO tick sincrónicamente
  // en las 4 sedes que llaman setGpsActive(true|false).
  //
  // SIX SIGMA Iter 41 — useRef(false) explícito (NO useRef(gpsActive)).
  // React solo evalúa el initialValue de useRef en el PRIMER RENDER; después
  // .current no se re-sincroniza con el state. `useRef(gpsActive)` es una
  // trampa semántica que da falsa impresión de auto-sync. `useRef(false)`
  // es honesto por construcción y previene bugs futuros si alguien agrega
  // una nueva ruta setGpsActive(true) sin recordar el sync manual del ref.
  const gpsActiveRef = useRef(false);

  // SIX SIGMA rate-limit: previene loops de stop/start cuando el zombie
  // state es persistente (ej: FGS repetidamente killed por Doze). Solo
  // permitimos 1 reset cada 5 min desde el AppState listener. Si el
  // problema es persistente, el WorkManager nativo (≤90s) se encarga.
  const lastZombieResetAtRef = useRef<number>(0);

  // SIX SIGMA v6 GAP-5 — Guard contra doble startBackgroundGps concurrente.
  // ────────────────────────────────────────────────────────────────────
  // Empíricamente observado en Build 68 (logs 05/07/2026 17:36:45):
  // 2 FGS_START disparados en el MISMO timestamp. Root cause: al reabrir
  // la app tras un LMK kill, el AppState listener detecta zombie Y el
  // MainApplication kickoff (CAPA 4) también dispara scheduleImmediate
  // en paralelo → doble startForegroundService. Android lo maneja
  // idempotentemente, pero es ruido de log + potencial race en JS.
  //
  // Fix: promise-cache singleton. Si ya hay un revive en curso, las
  // llamadas subsecuentes ESPERAN la misma promise en vez de disparar
  // otra. Resultado: 1 sola invocación efectiva por ventana de tiempo.
  const reviveInProgressRef = useRef<Promise<any> | null>(null);
  const guardedReviveGps = async (
    bg: any,
    timeoutMs: number,
    label: string,
    withTimeoutFn: any,
  ): Promise<"ok" | "timeout" | "exception"> => {
    // Sprint 1 — resultado granular para telemetria (timeout_12s vs exception).
    const classify = (e: any): "timeout" | "exception" =>
      String(e?.message || "").startsWith("TIMEOUT:") ? "timeout" : "exception";
    if (reviveInProgressRef.current) {
      try { await reviveInProgressRef.current; return "ok"; }
      catch (e: any) { return classify(e); }
    }
    const p = withTimeoutFn(bg.startBackgroundGps(), timeoutMs, label);
    reviveInProgressRef.current = p;
    try { await p; return "ok"; }
    catch (e: any) { return classify(e); }
    finally { reviveInProgressRef.current = null; }
  };

  // ══════════════════════════════════════════════════════════════════════
  // SIX SIGMA Sprint 1 — "REGLA DE ORO" (Enmienda 4) + Enmienda 3.
  // ══════════════════════════════════════════════════════════════════════
  // UNICO punto de entrada para TODOS los revives del componente (mount,
  // AppState, VoIP-end, retry manual). Contrato:
  //   1. try { setGpsRecovery("reviving") ... } catch { ... } finally
  //      { setGpsRecovery(ok ? "none" : "error") } — la UI JAMAS queda
  //      deadlockeada en "Reactivando..." aunque una promise cuelgue
  //      (withTimeout 12s la corta) o lance excepcion.
  //   2. Enmienda 3 — respeta la ventana post-VoIP: el FGS se arranca igual
  //      (startLocationUpdatesAsync no toca la red), pero el flush de la
  //      cola se DIFIERE 10s via scheduleDeferredPostVoipFlush (blindado
  //      con try/catch + timeout propio en backgroundTask.ts).
  //   3. Telemetria explicita (guardrail usuario): HYDRATION_AUTOREVIVE
  //      SIEMPRE incluye reason ∈ {success, post_voip_deferred,
  //      timeout_12s, exception}.
  const runGuardedRevive = async (
    bg: any,
    source: string,
    timeoutMs: number = 12_000,
    label: string = source,
  ): Promise<boolean> => {
    let outcome: "ok" | "timeout" | "exception" = "exception";
    let postVoipDeferred = false;
    try {
      setGpsRecovery("reviving"); // UX: amarillo "Reactivando GPS..."
      let postVoip = false;
      try { postVoip = await bg.isPostVoipRecoveryActive(); } catch { /* fail-open */ }
      outcome = await guardedReviveGps(bg, timeoutMs, label, withTimeout);
      if (outcome === "ok" && postVoip) {
        postVoipDeferred = true;
        try { bg.scheduleDeferredPostVoipFlush(); } catch { /* no-op */ }
      }
    } catch {
      outcome = "exception"; // guardedReviveGps es no-throw; defensa extra
    } finally {
      setGpsRecovery(outcome === "ok" ? "none" : "error");
    }
    const ok = outcome === "ok";
    logEvent("HYDRATION_AUTOREVIVE", {
      source,
      success: ok,
      reason: ok
        ? (postVoipDeferred ? "post_voip_deferred" : "success")
        : (outcome === "timeout" ? "timeout_12s" : "exception"),
    }).catch(() => {});
    return ok;
  };

  // Sprint 1 — retry manual desde el estado "error" (rojo) del toggle.
  const retryGpsRevive = async () => {
    if (Platform.OS === "web") return;
    try {
      const bg = await import("@/src/gps/backgroundTask");
      await runGuardedRevive(bg, "manual_retry", 12000, "manual-retry-revive");
    } catch { /* runGuardedRevive es no-throw; defensa extra */ }
  };

  // SIX SIGMA -- Diagnostics session poller. Solo actua cuando super_admin
  // habilita el flag para este guardia. Cero costo si esta apagado.
  useDiagnosticsSession(true);

  // Sync flag "sentinelx_gps_active" a AsyncStorage.
  // El Config Plugin nativo (GpsReviverWorker.kt) lee este flag desde
  // el SQLite de AsyncStorage para decidir si revivir el FGS tras un
  // kill del sistema (WhatsApp VoIP, Doze, LMK, etc.). Sin este write,
  // el watchdog nativo NUNCA sabe que el GPS estuvo activo y no revive.
  useEffect(() => {
    (async () => {
      try {
        const AsyncStorage = (await import("@react-native-async-storage/async-storage")).default;
        await AsyncStorage.setItem("sentinelx_gps_active", JSON.stringify(gpsActive));
      } catch { /* defensive */ }
    })();
  }, [gpsActive]);

  const [confirmPanic, setConfirmPanic] = useState(false);

  // Holds the active setTimeout handle for the adaptive GPS loop.

  // Setting this to `null` is the signal for the loop to terminate.

  const gpsIntervalRef = useRef<any>(null);

  // Last position we ACTUALLY uploaded (incluye accuracy para el filtro

  // anti-drift en static: no contamos como movimiento real si la dist

  // está dentro del margen de error del GPS).

  const lastSentRef = useRef<{ lat: number; lng: number; t: number; acc: number } | null>(null);

  // Timestamp en que el guarda entró en régimen static (null si está

  // en movimiento). Usado para escalonar la cadencia: 30 s → 60 s → 5 min.

  const firstStaticAtRef = useRef<number | null>(null);

  // Régimen vigente — alimenta la precisión solicitada al GNSS en el

  // siguiente tick (vehicle→BestForNavigation, pedestrian→High,

  // static/static_heartbeat→Balanced). Arranca alto por defecto.

  const currentRegimeRef = useRef<"vehicle" | "pedestrian" | "static" | "static_heartbeat">("vehicle");

  // ══════════════════════════════════════════════════════════════════════
  // ══════════════════════════════════════════════════════════════════════
  // SIX SIGMA Sprint 1.4 (P0-C) — OBSERVADOR PURO (regresion controlada)
  // ──────────────────────────────────────────────────────────────────────
  // ANTES (Sprint 1.2 Item A): el useEffect disparaba runGuardedRevive +
  // setGpsRecovery + ladder degrade. Empiricamente, esos revives contribuian
  // al 75% failure rate en campo porque cada uno pasaba por el pipeline
  // complejo con withHardTimeout(5s) que abortaba llamadas nativas validas.
  //
  // AHORA: modo OBSERVADOR PURO. Solo emite HYDRATION_AGE_ESCALATION para
  // telemetria QA. NO cambia gpsRecovery. NO dispara revive. NO toca el
  // ladder. La UI (rojo/amarillo) queda gobernada exclusivamente por el
  // pipeline event-driven (AppState listener, VoIP, wake) cuando hay evento
  // real de sistema. El observador solo reporta zombies silenciosos para
  // QA sin intentar curarlos (los revives que intentaban curarlos empeoraban
  // el problema por over-engineering).
  // ══════════════════════════════════════════════════════════════════════
  const AGE_YELLOW_MS = 3_000;
  const AGE_RED_MS = 12_000;
  const AGE_ESCALATION_RATELIMIT_MS = 30_000;
  const _lastAgeEscalationAtRef = useRef<{ yellow: number; red: number }>({ yellow: 0, red: 0 });

  useEffect(() => {
    if (!gpsActive) return;
    let stopped = false;
    const intervalId = setInterval(() => {
      if (stopped) return;
      try {
        if (!gpsActiveRef.current) return;
        const lastPingTs = lastSentRef.current?.t ?? 0;
        if (lastPingTs === 0) return;
        const nowMs = Date.now();
        const ageMs = nowMs - lastPingTs;
        const prev = gpsRecoveryRef.current;
  
        // OBSERVADOR PURO: solo emite telemetria si excede thresholds y
        // ha pasado el rate-limit. NUNCA modifica estado ni dispara revive.
        if (ageMs > AGE_RED_MS) {
          if (nowMs - _lastAgeEscalationAtRef.current.red >= AGE_ESCALATION_RATELIMIT_MS) {
            _lastAgeEscalationAtRef.current.red = nowMs;
            logEvent("HYDRATION_AGE_ESCALATION", {
              age_ms: ageMs,
              level: "red",
              trigger: "age_based_observer",
              prev_recovery: prev,
            }).catch(() => {});
          }
        } else if (ageMs > AGE_YELLOW_MS) {
          if (nowMs - _lastAgeEscalationAtRef.current.yellow >= AGE_ESCALATION_RATELIMIT_MS) {
            _lastAgeEscalationAtRef.current.yellow = nowMs;
            logEvent("HYDRATION_AGE_ESCALATION", {
              age_ms: ageMs,
              level: "yellow",
              trigger: "age_based_observer",
              prev_recovery: prev,
            }).catch(() => {});
          }
        } else {
          // ping fresco - reset rate-limits para permitir nueva escalada futura.
          _lastAgeEscalationAtRef.current = { yellow: 0, red: 0 };
        }
      } catch { /* nunca crashear el interval */ }
    }, 5000);
  
    return () => {
      stopped = true;
      clearInterval(intervalId);
    };
  }, [gpsActive]);


  // Haversine — meters between two lat/lng pairs.

  const haversineMeters = useCallback((a: { lat: number; lng: number }, b: { lat: number; lng: number }) => {

    const R = 6371000;

    const toRad = (d: number) => (d * Math.PI) / 180;

    const dLat = toRad(b.lat - a.lat);

    const dLng = toRad(b.lng - a.lng);

    const s1 = Math.sin(dLat / 2);

    const s2 = Math.sin(dLng / 2);

    const h = s1 * s1 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * s2 * s2;

    return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));

  }, []);

 // ✅ CORREGIDO — Timeout 6s (< 10s auto-refresh)
const loadTurno = useCallback(async () => {
  setLoading(true);
  // ─────────────────────────────────────────────────────────────────────
  // SIX SIGMA Iter 44 — Persistencia local del turno activo.
  // Fix loading-circle tras respawn en Xiaomi/HyperOS (Cristobal 1.0.8).
  // Primero mostramos cache local del día → luego revalidamos contra
  // backend. Universal (Samsung también se beneficia si la red falla).
  // ─────────────────────────────────────────────────────────────────────
  const TURNO_CACHE_KEY = "sentinelx_active_turno_cache";
  try {
    const cachedRaw = await AsyncStorage.getItem(TURNO_CACHE_KEY);
    if (cachedRaw) {
      const cached = JSON.parse(cachedRaw);
      const cachedDay = cached?.inicio ? String(cached.inicio).slice(0, 10) : null;
      const today = new Date().toISOString().slice(0, 10);
      // Sólo hidratamos si el turno cacheado es del mismo día calendario.
      if (cachedDay && cachedDay === today) {
        setTurno(cached);
        setLoading(false); // UI visible ya; el fetch siguiente sólo refresca.
      }
    }
  } catch { /* defensive: cache corrupto no debe romper flujo */ }

  try {
    const res = await withTimeout(api.turnoActual(), 6000, "load-turno");
    if (res.ok) {
      setTurno(res.data);
      try {
        if (res.data) {
          await AsyncStorage.setItem(TURNO_CACHE_KEY, JSON.stringify(res.data));
        } else {
          await AsyncStorage.removeItem(TURNO_CACHE_KEY);
        }
      } catch { /* defensive */ }
    }
  } catch (e) {
    console.warn('[GuardScreen] loadTurno timeout:', e?.message);
  } finally {
    setLoading(false);
  }
}, []);

  useEffect(() => {

    loadTurno();

    // ════════════════════════════════════════════════════════════════
    // SIX SIGMA — HIDRATACIÓN DE ESTADO GPS AL MONTAR
    // ════════════════════════════════════════════════════════════════
    // Bug: al hacer slide-up y reabrir SentinelX (o al re-abrir tras
    // kill del proceso), el botón "Compartir ubicación" arrancaba en
    // gris aunque el servicio nativo estuviera vivo. Root cause: el
    // state React se inicializa siempre en `false`, y ningún efecto lo
    // sincronizaba con el estado REAL del servicio background.
    //
    // Fix: al montar, si (a) TaskManager reporta la tarea GPS activa Y
    // (b) AsyncStorage tiene `sentinelx_gps_active=true`, sincronizar
    // UI a `gpsActive=true` (botón verde). Idempotente: solo SUBE el
    // switch cuando el servicio nativo real está activo — nunca lo
    // baja. Cero side-effects: no arranca ni detiene servicios, solo
    // espeja el estado real.
    if (Platform.OS !== "web") {
      (async () => {
        try {
          const bg = await import("@/src/gps/backgroundTask");
          const AsyncStorage = (await import("@react-native-async-storage/async-storage")).default;
          const flag = await AsyncStorage.getItem("sentinelx_gps_active");
          const active = flag === JSON.stringify(true) || flag === "true";
          const running = await bg.isBackgroundGpsRunning().catch(() => false);

          if (active && running) {
            // Caso ideal: intent del guardia y estado real coinciden.
            console.log("[GPS] Hydrating UI: service alive → restoring green state.");
            setGpsActive(true);
            gpsActiveRef.current = true;
          } else if (active && !running) {
            // ════════════════════════════════════════════════════════════════
            // SIX SIGMA Iter 44 (Fase 1B) — HYDRATION AUTOREVIVE robusto
            // ════════════════════════════════════════════════════════════════
            // Empíricamente (Cristobal Ruiz, Xiaomi HyperOS, 2026-07-14):
            // Tras un OOM crash de expo-location, MIUI hace respawn del
            // proceso vía `Start proc for service` (comportamiento cooperativo),
            // pero el JS bundle arranca desde cero SIN reactivar el FGS →
            // guardia queda invisible con la app trabada en "círculo azul".
            //
            // Fix Fase 1B — cambios sobre Fase 1:
            //   1. Debounce 1.5s → 3s: da más tiempo a AppState listener +
            //      Watchdog Kotlin a resolver la carrera; menos double-start.
            //   2. Guard JWT: si no hay token válido en SecureStore, no
            //      arriesgamos un revive que dispararía POSTs con 401 en loop.
            //      Fail-safe: si el JWT expiró, el user irá a login screen y
            //      no queremos gastar red/CPU intentando pings inválidos.
            //
            // Samsung / high-end: en operación normal (FGS vivo) NUNCA entra
            // aquí. Solo dispara si algo mató el FGS previamente → mejora
            // universal, cero degradación.
            console.log("[GPS] Hydration: flag=true but FGS dead → autorevive queued.");
            setGpsActive(true);           // UX: mostrar intent inmediatamente
            gpsActiveRef.current = true;
            setTimeout(() => {
              (async () => {
                try {
                  // Guard 1: JWT válido. Si no hay token, no arriesgamos revive
                  // con auth muerta (evita spam de 401 pings).
                  let hasToken = false;
                  try {
                    const { storage } = await import("@/src/utils/storage");
                    const { TOKEN_KEY } = await import("@/src/api/client");
                    const t = await storage.secureGet<string>(TOKEN_KEY, "");
                    hasToken = typeof t === "string" && t.length > 20;
                  } catch { /* fail-safe → hasToken=false */ }
                  if (!hasToken) {
                    console.log("[GPS] Hydration autorevive skipped: no JWT.");
                    logEvent("HYDRATION_AUTOREVIVE", {
                      source: "mount",
                      success: false,
                      reason: "no_jwt",
                    }).catch(() => {});
                    return;
                  }
                  // Guard 2: puede que AppState listener ya haya revivido.
                  const stillRunning = await bg.isBackgroundGpsRunning().catch(() => false);
                  if (stillRunning) {
                    console.log("[GPS] Hydration autorevive: FGS already alive → skip.");
                    logEvent("HYDRATION_AUTOREVIVE", {
                      source: "mount",
                      success: true,
                      reason: "already_alive",
                    }).catch(() => {});
                    return;
                  }
                  // Revive real. Timeout 12s — HyperOS puede tardar en spawn
                  // del FGS tras un kill fresco. runGuardedRevive aplica la
                  // Regla de Oro (try/catch/finally + escalación UX amarillo→
                  // rojo) y emite HYDRATION_AUTOREVIVE con reason granular
                  // (success | post_voip_deferred | timeout_12s | exception).
                  await runGuardedRevive(bg, "mount", 12000, "hydration-revive");
                } catch (e: any) {
                  console.warn("[GPS] Hydration autorevive failed:", e?.message);
                  logEvent("HYDRATION_AUTOREVIVE", {
                    source: "mount",
                    success: false,
                    reason: "exception",
                    err: (e?.message || String(e)).slice(0, 120),
                  }).catch(() => {});
                }
              })();
            }, 3000); // Debounce 3s (Iter 44 Fase 1B) — antes 1.5s
          } else if (!active && running) {
            // SIX SIGMA — Servicio huérfano: FGS vivo pero flag=false (sesión
            // previa no limpió). Detener limpiamente para NO mostrar la
            // notificación "Compartiendo ubicación" sin consentimiento
            // explícito del guardia en esta sesión.
            console.log("[GPS] Mount: FGS orphan (flag=false) → stopping.");
            try {
              await bg.stopBackgroundGps();
            } catch (e: any) {
              console.warn("[GPS] Mount orphan stop failed:", e?.message);
            }
          }
          // Caso !active && !running → no-op (guardia no ha activado GPS aún).
        } catch (e: any) {
          console.warn("[GPS] Hydration skipped:", e?.message);
        }
      })();
    }


    const unsub = offlineQueue.subscribe((count, isOnline) => {

      setPending(count);

      setOnline(isOnline);

    });

    // ════════════════════════════════════════════════════════════════

    // AppState listener — GPS RESILIENCE estilo Geotracker.

    // Cada vez que la app vuelve a foreground (desbloqueo pantalla, vuelta

    // desde otra app), verificamos si el último ping background fue hace

    // >2 min. Si lo fue, reiniciamos `startLocationUpdatesAsync` para

    // forzar al SDK de Google Play Services a recargar el scheduler.

    // Esto cierra la ventana de 5-10 min donde el SDK se congela en

    // background sin que el self-heal del watchdog (15 min) actúe.

    // ════════════════════════════════════════════════════════════════

    let appStateSub: any = null;

    if (Platform.OS !== "web") {

      const { AppState } = require("react-native");

      appStateSub = AppState.addEventListener("change", async (state: string) => {

        if (state !== "active") return;

        try {

          const AsyncStorage = (await import("@react-native-async-storage/async-storage")).default;

          const bg = await import("@/src/gps/backgroundTask");

          // ── RETRY OFF-SIGNAL pendiente (tablets chinas / sin red al apagar) ──
          // Si en un toggleGps previo el doble aviso /gps/off + /gps/ping
          // (regime offline) FALLÓ por timeout o red caída (módem MTK lento,
          // sin WiFi), persistimos el flag `sentinelx_pending_off`. Aquí lo
          // reintentamos cada vez que la app vuelve a foreground con red.
          // Idempotente: si el flag no existe, no hacemos nada.
          try {

            const pendingOff = await AsyncStorage.getItem("sentinelx_pending_off");

            if (pendingOff === "1") {

              const offToken = await AsyncStorage.getItem("sentinelx_token");

              const offBaseUrl = await AsyncStorage.getItem("sentinelx_base_url");

              if (offToken && offBaseUrl) {

                const offHeaders = { "Content-Type": "application/json", Authorization: `Bearer ${offToken}` };

                const offRes = await Promise.allSettled([

                  withTimeout(fetch(`${offBaseUrl}/api/v1/gps/off`, { method: "POST", headers: offHeaders }), 8000, "off-retry-marker"),

                  withTimeout(

                    fetch(`${offBaseUrl}/api/v1/gps/ping`, {

                      method: "POST", headers: offHeaders,

                      body: JSON.stringify({ regime: "offline", lat: 0, lng: 0, precision: 0, velocidad: 0 }),

                    }),

                    8000, "off-retry-ping"

                  ),

                ]);

                const offAnyOk = offRes.some((r) => r.status === "fulfilled" && (r.value as Response).ok);

                if (offAnyOk) {

                  await AsyncStorage.removeItem("sentinelx_pending_off").catch(() => {});

                }

              }

            }

          } catch { /* defensive */ }

          const running = await bg.isBackgroundGpsRunning();

          // ── POST-LLAMADA: recuperación inmediata del GPS ──────────────────

          // Al volver de una llamada WhatsApp/teléfono, One UI congela el

          // scheduler de GPS. No esperamos el threshold de 2 min ni el

          // watchdog de 15 min — si lastOk lleva >45s sin actualizarse

          // mientras el toggle GPS está ON, reiniciamos inmediatamente.

          // BONUS SIX SIGMA: timeout 1500ms sobre AsyncStorage. Si SQLite queda
          // bloqueado post-VoIP (raro pero visto en Samsung), no colgamos el hilo.
          let lastOk = 0;
          try {
            const rawLastOk = await withTimeout(
              AsyncStorage.getItem("sentinelx_gps_bg_lastOk"),
              1500,
              "read-lastok"
            );
            lastOk = parseInt(rawLastOk || "0", 10);
          } catch (e: any) {
            console.warn("[GuardScreen] AsyncStorage lastOk timeout:", e?.message);
          }

          const gapMs = Date.now() - lastOk;

          // ══════════════════════════════════════════════════════════════
          // SIX SIGMA Iter 38 Fase 2 — Señal precisa post-VoIP.
          // ══════════════════════════════════════════════════════════════
          // El VoipStateManager nativo (AudioMode + Telephony callback)
          // escribe voip_state.txt en la transición IN_COMMUNICATION →
          // NORMAL. Aquí leemos ese archivo: si terminó en los últimos
          // 30s Y el GPS está activo Y el FGS no está reportando pings
          // recientes, disparamos guardedReviveGps INMEDIATO en vez de
          // esperar el gate de 90s del bloque zombie. Latencia de
          // recuperación: 500ms en el mejor caso.
          try {
            const voip = await import("@/src/gps/voipStateReader");
            const endedRecently = await voip.voipEndedRecently(30_000);
            if (endedRecently) {
              // SIX SIGMA Sprint 1 (Enmienda 2) — armar ventana post-VoIP.
              // TTL preciso = ended_at + 10s: si la llamada terminó hace >10s
              // el módem ya está estable y markPostVoipRecovery es no-op.
              try {
                const v = await voip.readVoipState();
                await bg.markPostVoipRecovery(v?.ended_at);
              } catch { /* nunca bloquear el listener */ }
            }
            if (endedRecently && gpsActiveRef.current && running && gapMs > 15_000) {
              const rlTime = Date.now() - lastZombieResetAtRef.current;
              if (rlTime >= ZOMBIE_RESET_COOLDOWN_MS) {
                lastZombieResetAtRef.current = Date.now();
                console.log(`[GPS] VoIP end detected (gap=${Math.round(gapMs/1000)}s). Surgical restart.`);
                // ══════════════════════════════════════════════════════════
                // SPRINT 1.4 · P0-B (REGRESIÓN CONTROLADA Six Sigma) — SIMPLE STOP+START.
                // ══════════════════════════════════════════════════════════
                // ANTES (Sprint 1.1): restartBackgroundGpsSurgical con withTimeout(16s).
                // EVIDENCIA DE CAMPO (log 18-jul-2026): 6/8 revives con reason=exception.
                // La causa raíz era withHardTimeout(5s) dentro del surgical abortando
                // llamadas nativas válidas post-VoIP en Samsung.
                // AHORA: patrón simple pre-1.0.10 que funcionaba 95%. El .txt fallback
                // (Sprint 1.3 Fase C) + AlarmManager Kotlin (Sprint 2) son las redes
                // de seguridad ortogonales para el edge case de kill durante el stop.
                let outcome: "ok" | "exception" = "exception";
                let _capturedErrNameVoip: string | null = null;
                let _capturedErrMsgVoip: string | null = null;
                try {
                  setGpsRecovery("reviving");
                  await withTimeout(bg.stopBackgroundGps(), 3000, "voip-end-stop").catch(() => {});
                  await bg.startBackgroundGps();
                  outcome = "ok";
                } catch (e: any) {
                  outcome = "exception";
                  _capturedErrNameVoip = String(e?.name || e?.code || "UnknownError").slice(0, 60);
                  _capturedErrMsgVoip = String(e?.message || e || "").slice(0, 240);
                } finally {
                  setGpsRecovery(outcome === "ok" ? "none" : "error");
                }
                logEvent("VOIP_END_RECOVERY", {
                  branch: "simple_stop_start",
                  outcome,
                  gap_ms: gapMs,
                  cooldown_remaining_ms: 0,
                err_name: _capturedErrNameVoip,
                  err_msg: _capturedErrMsgVoip,
                  }).catch(() => {});
              } else {
                console.log(`[GPS] VoIP end detected but rate-limited (${Math.round(rlTime/1000)}s < 300s).`);
                logEvent("VOIP_END_RECOVERY", {
                  branch: "skipped_rate_limited",
                  outcome: "n/a",
                  gap_ms: gapMs,
                  cooldown_remaining_ms: Math.max(0, ZOMBIE_RESET_COOLDOWN_MS - rlTime),
                }).catch(() => {});
              }
            } else if (endedRecently) {
              // Rama de auditoría: llamada terminó pero no cumplió condiciones
              // para restart (GPS no activo, task no corriendo, o gap<15s).
              // Sin este log no sabemos POR QUÉ el AppState listener se abstuvo.
              logEvent("VOIP_END_RECOVERY", {
                branch: gpsActiveRef.current
                  ? (running ? "skipped_gap_below_threshold" : "skipped_not_running")
                  : "skipped_no_gps_intent",
                outcome: "n/a",
                gap_ms: gapMs,
                gps_active: gpsActiveRef.current,
                running,
              }).catch(() => {});
            }
          } catch (e: any) {
            console.warn("[GPS] voip check failed:", e?.message);
          }


          // SIX SIGMA REFINADO: threshold 45s→90s (alineado con ciclo WorkManager
          // nativo v5) + rate-limit 5min para evitar loops de reset si el problema
          // es persistente. Preservamos la detección zombie (running=true pero FGS
          // muerto) porque es EL bug histórico post-VoIP. NO downgradear a "!running".
          // ✅ CORREGIDO — Threshold 90s + rate-limit 5min (usa refs del scope del componente)
          // SIX SIGMA Iter 41 — threshold 90s → 45s.
          // El rate-limit de 5 min (ZOMBIE_RESET_COOLDOWN_MS) ya presente
          // en el bloque de canReset previene loops de reset. Con 90s las
          // llamadas WhatsApp cortas (30-60s) no disparaban recuperación
          // → guardias quedaban con FGS zombie tras llamada corta. Con 45s
          // cubrimos ese caso sin aumentar falsos positivos (rate-limit
          // sigue siendo el gatekeeper real).
          const pausedByCall = gpsActiveRef.current && running && gapMs > 90_000; // ROLLBACK Iter 43
          const stale = gapMs > 2 * 60_000;
          const timeSinceLastReset = Date.now() - lastZombieResetAtRef.current;
          const canReset = timeSinceLastReset >= ZOMBIE_RESET_COOLDOWN_MS;

          if ((pausedByCall || (running && stale)) && canReset) {
            lastZombieResetAtRef.current = Date.now();
            console.log(`[GPS] Zombie detected (gap=${Math.round(gapMs/1000)}s). Surgical restart (rate-limited 5min).`);
            // SPRINT 1.7 (P0.2) — GATE DE PERMISOS PRE-REVIVE.
            // Root cause Samsung One UI (jul-2026): revoca ACCESS_BACKGROUND_LOCATION
            // al swipe-up. Sin gate, startBackgroundGps lanza excepcion en loop
            // (15+ excepciones/10s medidas en campo). Regla v1.0.9: si permisos
            // revocados NO intentar (imposible por definicion), 1 solo evento,
            // esperar proximo AppState=active (usuario abrio Settings).
            let permsOkWake = true;
            try {
              const [bgP, fgP] = await Promise.all([
                Location.getBackgroundPermissionsAsync().catch(() => ({ granted: false } as any)),
                Location.getForegroundPermissionsAsync().catch(() => ({ granted: false } as any)),
              ]);
              permsOkWake = (bgP?.granted === true) && (fgP?.granted === true);
              if (!permsOkWake) {
                logEvent("HYDRATION_AUTOREVIVE", {
                  source: "wake_zombie_simple",
                  success: false,
                  reason: "permission_revoked",
                  hasBackgroundPermission: !!bgP?.granted,
                  hasForegroundPermission: !!fgP?.granted,
                }).catch(() => {});
                setGpsRecovery("error");
              }
            } catch { /* fail-open: si el check falla, intentamos igual */ }
            if (permsOkWake) {
              // SPRINT 1.4 P0-B (REGRESION CONTROLADA) - simple stop+start pre-1.0.10.
              let outcomeWake: "ok" | "exception" = "exception";
              let _capturedErrNameWake: string | null = null;
              let _capturedErrMsgWake: string | null = null;
              try {
                setGpsRecovery("reviving");
                await withTimeout(bg.stopBackgroundGps(), 3000, "wake-stop").catch(() => {});
                await bg.startBackgroundGps();
                outcomeWake = "ok";
              } catch (e: any) {
                outcomeWake = "exception";
                _capturedErrNameWake = String(e?.name || e?.code || "UnknownError").slice(0, 60);
                _capturedErrMsgWake = String(e?.message || e || "").slice(0, 240);
              } finally {
                setGpsRecovery(outcomeWake === "ok" ? "none" : "error");
              }
              logEvent("HYDRATION_AUTOREVIVE", {
                source: "wake_zombie_simple",
                success: outcomeWake === "ok",
                reason: outcomeWake === "ok" ? "success" : "exception",
                err_name: _capturedErrNameWake,
                err_msg: _capturedErrMsgWake,
              }).catch(() => {});
            }
          } else if ((pausedByCall || (running && stale)) && !canReset) {
            console.log(`[GPS] Zombie detected but rate-limited (${Math.round(timeSinceLastReset/1000)}s < 300s).`);
          }


          // ══════════════════════════════════════════════════════════
          // SIX SIGMA Iter 31 — BRANCH SIMÉTRICO: UI perdió estado
          // ══════════════════════════════════════════════════════════
          // Bug reportado: al hacer slide-up y regresar a SentinelX tras
          // un rato, el botón "Compartir ubicación" volvía a gris aunque
          // el FGS SEGUÍA vivo (pings continuaban llegando al backend).
          // Root cause: cuando Android pausa el JS runtime en background
          // por tiempo prolongado, la instancia de React se hidrata con
          // el default `useState(false)` PERO AsyncStorage sigue con
          // `sentinelx_gps_active=true` y el FGS nativo sigue corriendo.
          // El AppState listener sólo tenía branch para "JS cree que
          // corre pero servicio murió" (revive). Faltaba el simétrico:
          // "servicio corre pero JS-UI cree que no" → sincronizar UI.
          //
          // Fix: si el servicio nativo está vivo Y el flag persistido
          // dice active=true, promover UI a gpsActive=true en lugar de
          // dejarla en gris. NUNCA baja el estado — sólo lo restaura.
          // El único camino a false sigue siendo el toggleGps() explícito
          // (o el fallback si el revive falla, más abajo).
          if (!gpsActiveRef.current && running) {
            try {
              const rawFlag = await AsyncStorage.getItem("sentinelx_gps_active");
              const persistedActive = rawFlag === JSON.stringify(true) || rawFlag === "true";
              if (persistedActive) {
                console.log("[GPS] AppState: FGS alive + flag=true → hydrating UI to green.");
                setGpsActive(true);
                gpsActiveRef.current = true;
              } else {
                // Caso zombie: FGS corriendo sin que el user haya iniciado
                // (flag=false). Sesión previa dejó el servicio huérfano.
                // Detener limpiamente para no mostrar la notificación
                // "Compartiendo ubicación" sin consentimiento del guardia.
                console.log("[GPS] AppState: FGS zombie (flag=false) → stopping.");
                await withTimeout(bg.stopBackgroundGps(), 3000, "orphan-stop").catch(() => {});
              }
            } catch (e: any) {
              console.warn("[GPS] AppState symmetric branch failed:", e?.message);
            }
          }

          // ── FGS MURIÓ silenciosamente (Samsung One UI post-VoIP WhatsApp) ──
          // Escenario: JS-land tiene gpsActive=true, pero Location.hasStartedLocationUpdatesAsync
          // devuelve false Y no hay notificación en el shade. La OS mató el FGS
          // pero el proceso JS sobrevivió (banner verde stale). Intentamos revivir
          // el FGS; si falla, sincronizamos gpsActive=false para no mentir en la UI.
          else if (gpsActiveRef.current && !running) {

            console.log("[GPS] FGS muerto detectado. Intentando revivir post-VoIP...");

            // SIX SIGMA Sprint 1 — Regla de Oro en ambos intentos.
            // ─────────────────────────────────────────────────────
            // T1: 12s. Si falla, 3s de gracia (handoff LTE/VoLTE) y T2: 12s.
            // Si AMBOS fallan: NO bajamos gpsActive a false — el flag
            // persistido `sentinelx_gps_active=true` mantiene vivo el
            // watchdog Kotlin (vida-critico: seguira intentando revivir).
            // La UI ya no miente: runGuardedRevive la deja en "error"
            // (rojo, "Toque para reintentar") en vez del gris ambiguo.
            // SPRINT 1.7 (P0.1) — RETRY-LOOP ELIMINADO (restauracion v1.0.9).
            // Root cause: 15+ HYDRATION_AUTOREVIVE con reason=exception en <10s
            // (Miguel Espinoza jul-2026). El retry2 inline duplicaba fallas si
            // el primero fallaba por permisos revocados o task-in-flight.
            // v1.0.9: UN solo intento por transicion AppState=active. El watchdog
            // Kotlin + el proximo ciclo AppState cubren el reintento natural.
            // SPRINT 1.7 (P0.2) — GATE DE PERMISOS pre-revive.
            let permsOkFgs = true;
            try {
              const [bgP2, fgP2] = await Promise.all([
                Location.getBackgroundPermissionsAsync().catch(() => ({ granted: false } as any)),
                Location.getForegroundPermissionsAsync().catch(() => ({ granted: false } as any)),
              ]);
              permsOkFgs = (bgP2?.granted === true) && (fgP2?.granted === true);
              if (!permsOkFgs) {
                logEvent("HYDRATION_AUTOREVIVE", {
                  source: "appstate_fgs_dead",
                  success: false,
                  reason: "permission_revoked",
                  hasBackgroundPermission: !!bgP2?.granted,
                  hasForegroundPermission: !!fgP2?.granted,
                }).catch(() => {});
                setGpsRecovery("error");
              }
            } catch { /* fail-open */ }

            const revived = permsOkFgs
              ? await runGuardedRevive(bg, "appstate_fgs_dead", 12000, "revive-fgs-1")
              : false;

            if (!revived) {
              console.warn("[GPS] FGS no pudo revivir. UI en estado error (retry manual disponible).");
            } else {
              console.log("[GPS] FGS revivido OK post-VoIP.");
            }

          }

          // Refrescar foreground: en vez de un no-op setTimeout (que NO

          // dispara el loop porque `tick` está cerrado en otro scope),

          // emitimos UN ping inmediato con la posición actual. El loop

          // background ya fue reiniciado arriba si estaba stale. La

          // combinación garantiza que al desbloquear el mapa muestre

          // posición fresca al instante, sin esperar al próximo tick.

          if (gpsActiveRef.current) {

            try {

              // SIX SIGMA Sprint 1 (Enmienda 2) — durante la ventana post-VoIP
              // (TTL 10s tras colgar) NO tocamos GNSS ni red: el modem esta
              // renegociando (Samsung X70 stall). El wake-ping se omite y el
              // pipeline background retoma al expirar la ventana.
              if (await bg.isPostVoipRecoveryActive().catch(() => false)) {
                console.log("[GPS] Wake-ping omitido: ventana post-VoIP activa.");
              } else {

              // Timeout 5s sobre GNSS — en Samsung S24 al colgar WhatsApp el
              // receptor GPS recién se re-activa y puede no responder. Sin esto,
              // la promesa queda colgada > 30s y bloquea el handler entero
              // (Hermes Freeze documentado por el usuario).
              const loc = await withTimeout(
                Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.High }),
                5000,
                "wake-fix"
              );

              await withTimeout(api.gpsPing(loc.coords.latitude, loc.coords.longitude, {

                precision: loc.coords.accuracy ?? 30,

                velocidad: loc.coords.speed ?? 0,

                heading: loc.coords.heading != null && loc.coords.heading >= 0 ? loc.coords.heading : null,

                altitude: loc.coords.altitude,

                altitude_accuracy: loc.coords.altitudeAccuracy,

                mocked: (loc as any).mocked === true,

                provider: Platform.OS === "ios" ? "ios-corelocation" : "android-fused",

                heading_source: loc.coords.heading != null && loc.coords.heading >= 0 ? "gnss" : null,

                regime: "wake",

              }), 5000, "wake-ping");


              } // fin else post-VoIP gate
            } catch {}

          }

        } catch {}

      });

    }

    (async () => {

      if (Platform.OS === "web" || !Device.isDevice) return;

      // Expo Go on SDK 53+ no longer supports remote push notifications.

      // appOwnership === "expo" means running inside Expo Go.

      if ((Constants as any)?.appOwnership === "expo") return;

      try {

        const perm = await Notifications.getPermissionsAsync();

        let status = perm.status;

        if (status !== "granted") {

          const ask = await Notifications.requestPermissionsAsync();

          status = ask.status;

        }

        if (status !== "granted") return;

        const projectId = (Constants?.expoConfig as any)?.extra?.eas?.projectId

          || (Constants as any)?.easConfig?.projectId;

        const t = await Notifications.getExpoPushTokenAsync(projectId ? { projectId } : undefined);

        if (t?.data) await api.pushRegister(t.data, Platform.OS);

      } catch {}

    })();

    return () => {

      unsub();

      if (appStateSub) try { appStateSub.remove(); } catch {}

      if (gpsIntervalRef.current) {

        clearTimeout(gpsIntervalRef.current);

        gpsIntervalRef.current = null;

      }

    };

  }, [loadTurno]);

  // Auto-refresh asignación every 10s on iOS/Android, but ONLY when on the

  // Inicio (home) tab AND the panic confirmation modal is not open.

  useMobileAutoRefresh(loadTurno, 10_000, tab === "home" && !confirmPanic);

  // GPS tracking toggle — ADAPTIVE rate based on movement regime:

  //   • Vehicle (≥6 km/h): ping every 7 s          (range 5–10 s)

  //   • On foot (moved ≥10 m, <6 km/h): every 22 s (range 15–30 s)

  //   • Static (<10 m since last upload): pause uploads; heartbeat every 5 min

  // We sample location every ~5 s (cheap, foreground) and decide per tick.

  const toggleGps = async () => {

    // ALWAYS clear any pending timeout first, regardless of state.

    // This protects against orphan handles that can accumulate

    // if the toggle fires twice in quick succession or after a hot reload —

    // exactly the bug that kept pings flowing after the user had tapped OFF.

    if (gpsIntervalRef.current) {

      clearTimeout(gpsIntervalRef.current);

      gpsIntervalRef.current = null;

    }
  // ✅ NUEVO BLOQUE BLINDADO DE ALTA DISPONIBILIDAD (PÁGINAS 10-11)
  if (gpsActive) {
    setGpsActive(false);
    gpsActiveRef.current = false; // SIX SIGMA v6 — sync inmediata (evita race con AppState listener)
    setGpsRecovery("none"); // Sprint 1 — apagado manual limpia la escalacion UX
    lastSentRef.current = null;
    firstStaticAtRef.current = null;
    currentRegimeRef.current = "vehicle";

    if (Platform.OS !== "web") {
      try {
        const bg = await import("@/src/gps/backgroundTask");
        const token = await AsyncStorage.getItem("sentinelx_token");
        const baseUrl = await AsyncStorage.getItem("sentinelx_base_url");

        if (token && baseUrl) {
          // 1) Vaciar cola pendiente con timeout 5s. Si la red parpadea
          //    al colgar (S24 reinicia módem 2-3s), abortamos sin colgar Hermes.
          await withTimeout(bg.flushQueue(baseUrl, token), 5000, "off-flush").catch(() => {});

          // 2) DOBLE AVISO en paralelo — defensa profunda para tablets
          //    chinas (Mediatek/Spreadtrum). Disparamos SIMULTÁNEAMENTE el
          //    endpoint dedicado /gps/off y el ping con regime:"offline".
          //    Si CUALQUIERA de los dos llega al backend, /gps/active filtra
          //    al guarda y el marker desaparece instantáneamente del mapa.
          //    Timeout 8s c/u (los módems MTK necesitan más margen que
          //    Snapdragon; el S24 completa en <500ms, la tablet china tarda
          //    3-7s para el handshake TLS + auth Bearer).
          const headers = {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`,
          };
          const results = await Promise.allSettled([
            withTimeout(
              fetch(`${baseUrl}/api/v1/gps/off`, { method: "POST", headers }),
              8000,
              "off-marker"
            ),
            withTimeout(
              fetch(`${baseUrl}/api/v1/gps/ping`, {
                method: "POST",
                headers,
                body: JSON.stringify({ regime: "offline", lat: 0, lng: 0, precision: 0, velocidad: 0 }),
              }),
              8000,
              "off-ping"
            ),
          ]);

          // Capa B — persistencia: si AMBOS fallaron (sin red / timeout),
          //   marcamos un flag para reintentar al próximo AppState=active.
          //   Una respuesta HTTP 2xx en cualquiera limpia el flag.
          const anyOk = results.some(
            (r) => r.status === "fulfilled" && (r.value as Response).ok
          );
          if (!anyOk) {
            await AsyncStorage.setItem("sentinelx_pending_off", "1").catch(() => {});
          } else {
            await AsyncStorage.removeItem("sentinelx_pending_off").catch(() => {});
          }
        }

        // 3) Apagar motores nativos con timeout 3s. Si el SDK queda en
        //    deadlock por One UI, abortamos y dejamos el cierre al SO.
        await withTimeout(bg.stopBackgroundGps(), 3000, "off-stop").catch(() => {});
        await withTimeout(bg.stopGpsWatchdog(), 3000, "off-stop-wd").catch(() => {});
      } catch {}
    }

    // CORTAFUEGOS VISUAL: Retornamos de inmediato. Sin api.gpsOff() ni llamadas síncronas bloqueantes.
    // Si la red parpadea post-llamada, la pantalla no se congela con círculos azules.
    return;
  }


    const perm = await Location.requestForegroundPermissionsAsync();

    if (perm.status !== "granted") {

      Alert.alert("Permiso requerido", "Habilite la ubicación en Ajustes para compartir su posición durante el turno.");

      return;

    }

    Alert.alert(

      "Compartir ubicación",

      "Frecuencia adaptativa según movimiento:\n• Vehículo: cada 5–10 s\n• A pie: cada 15–30 s\n• Estático: se pausa hasta detectar movimiento.",

      [

        { text: "Cancelar", style: "cancel" },

        {

          text: "Aceptar",

          onPress: async () => {

            // Movement thresholds — cadencias adaptativas por régimen

            // (validado con el usuario, jun-2026):

            //   Vehículo:  5 s / 10 m

            //   Peatón:    10 s / 7 m

            //   Static escalonado (continuidad de ruta > ahorro extremo):

            //     0–5 min : tick cada 30 s

            //     5–30 min: tick cada 60 s

            //     >30 min : heartbeat cada 5 min

            const VEHICLE_SPEED_MS = 1.67;        // 6 km/h

            const PEDESTRIAN_DIST_M = 7;          // peatón: >=7 m considerado movimiento

            const VEHICLE_DELAY_MS = 5_000;       // vehículo: cadencia 5 s

            const PEDESTRIAN_DELAY_MS = 10_000;   // peatón: cadencia 10 s

            const STATIC_INIT_MS = 30_000;        // estático inicial (0-5 min)

            const STATIC_MID_MS = 60_000;         // 5-30 min estático

            const STATIC_HB_MS = 5 * 60_000;      // >30 min: heartbeat 5 min

            const STATIC_ESCALATE_1_MS = 5 * 60_000;   // umbral 1 → 60 s

            const STATIC_ESCALATE_2_MS = 30 * 60_000;  // umbral 2 → heartbeat

            const ERROR_BACKOFF_MS = 30_000;

            // -------- GPS DRIFT MITIGATION (Six Sigma, defense-in-depth) --------

            // CAPA 1 (hardware): Accuracy.High abajo → mejor precisión nativa (~5–10 m).

            // CAPA 2A (filtro precisión): descartar fix con accuracy > 30 m.

            //   30 m es balance entre estrictez (20 m descarta demasiado en

            //   urbe densa) y laxitud (50 m deja pasar drift). Cobertura típica

            //   A-GPS en buen entorno: 5–15 m; en cañón urbano: 20–35 m; en

            //   indoor: 50+ m → descartado.

            // CAPA 2B (filtro velocidad adaptativo): descartar "teleports" cuya

            //   velocidad implícita > umbral del régimen actual:

            //     - vehículo: 160 km/h (autopista + margen)

            //     - peatón:    25 km/h (trote/carrera + margen)

            // CAPA 3 (renderizado): OSRM map-matching con `radiuses` dinámicos

            //   basados en `precision` (ya implementado en HistorialGpsPanel).

            const GPS_MAX_ACCURACY_M = 30;        // Filtro A

            const GPS_MAX_VEHICLE_KMH = 160;      // Filtro B - régimen vehículo

            const GPS_MAX_PEDESTRIAN_KMH = 25;    // Filtro B - régimen peatón

            const tick = async () => {

              // Loop terminator: nulled ref = user toggled OFF.

              if (!gpsIntervalRef.current) return;

              let nextDelay = STATIC_INIT_MS;

              try {

                // CAPA 1: Precisión ADAPTATIVA por régimen vigente.

                //   vehicle           → BestForNavigation (máxima)

                //   pedestrian        → High

                //   static / heartbeat→ Balanced (ahorro batería)

                // Mantiene el GNSS encendido en todos los casos; solo

                // baja el modo cuando no se necesita precisión sub-10 m.

                const reg = currentRegimeRef.current;

                const acc = reg === "vehicle"

                  ? Location.Accuracy.BestForNavigation

                  : reg === "pedestrian"

                    ? Location.Accuracy.High

                    : Location.Accuracy.Balanced;

                const loc = await Location.getCurrentPositionAsync({ accuracy: acc });

                if (!gpsIntervalRef.current) return; // race-check after await

                const lat = loc.coords.latitude;

                const lng = loc.coords.longitude;

                const speed = loc.coords.speed ?? 0; // m/s

                const accuracy = loc.coords.accuracy ?? 9999;

                // Fase 1 — telemetría GNSS adicional para reconstrucción

                // precisa de ruta y auditoría forense. expo-location

                // devuelve `-1` cuando el dato no está disponible.

                const headingRaw = loc.coords.heading != null && loc.coords.heading >= 0 ? loc.coords.heading : null;

                const altitude = loc.coords.altitude ?? null;

                const altitudeAccuracy = loc.coords.altitudeAccuracy ?? null;

                const mocked = (loc as any).mocked === true; // Android-only

                const provider = Platform.OS === "ios" ? "ios-corelocation" : "android-fused";

                const now = Date.now();

                const last = lastSentRef.current;

                const dist = last ? haversineMeters({ lat: last.lat, lng: last.lng }, { lat, lng }) : Infinity;

                // -------- DERIVED HEADING (heading_source = "derived") -----

                // Si el chip no entregó rumbo válido pero tenemos un punto

                // anterior con desplazamiento >=5 m, derivamos el bearing

                // por geometría (haversine inversa). El render OSRM puede

                // usar este heading como input al parámetro `bearings`.

                let heading: number | null = headingRaw;

                let headingSource: "gnss" | "derived" | null = headingRaw != null ? "gnss" : null;

                if (heading == null && last && dist >= 5) {

                  const φ1 = (last.lat * Math.PI) / 180;

                  const φ2 = (lat * Math.PI) / 180;

                  const Δλ = ((lng - last.lng) * Math.PI) / 180;

                  const y = Math.sin(Δλ) * Math.cos(φ2);

                  const x = Math.cos(φ1) * Math.sin(φ2) - Math.sin(φ1) * Math.cos(φ2) * Math.cos(Δλ);

                  heading = ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;

                  headingSource = "derived";

                }

                // -------- CAPA 2A: Filtro de PRECISIÓN ----------------------

                // Si el fix viene con margen de error > 30 m, lo descartamos

                // SIN actualizar `lastSentRef` (para que la próxima compare

                // contra el último punto FIABLE, no contra un punto sucio).

                if (accuracy > GPS_MAX_ACCURACY_M) {

                  nextDelay = STATIC_INIT_MS;

                  if (gpsIntervalRef.current) gpsIntervalRef.current = setTimeout(tick, nextDelay);

                  return;

                }

                // -------- CAPA 2B: Filtro de VELOCIDAD REALISTA -------------

                // Detecta "teleports" (A-GPS reconectando, multipath en

                // cañones urbanos) midiendo velocidad implícita entre el

                // último punto confirmado y el actual. Umbral UNIVERSAL

                // 160 km/h — independiente del `speed` del sensor (que es

                // errático al inicio del fix y devuelve 0 para vehículos

                // arrancando, lo que antes causaba descartar TODOS los pings

                // al clasificar erróneamente como "peatón" con umbral 25 km/h).

                // Cualquier vehículo terrestre real cabe en 160; un peatón

                // moviéndose a >100 km/h es un teleport igual que un vehículo

                // a 200, así que el umbral único no degrada protección.

                if (last) {

                  const dtSec = Math.max(0.5, (now - last.t) / 1000);

                  const impliedKmH = (dist / 1000) / (dtSec / 3600);

                  if (impliedKmH > GPS_MAX_VEHICLE_KMH) {

                    // Salto físicamente imposible → descartar.

                    nextDelay = STATIC_INIT_MS;

                    if (gpsIntervalRef.current) gpsIntervalRef.current = setTimeout(tick, nextDelay);

                    return;

                  }

                }

                let regime: "vehicle" | "pedestrian" | "static" | "static_heartbeat" = "static";

                let shouldSend = false;

                let staticGap = STATIC_INIT_MS;

                // Filtro ANTI-DRIFT (solo aplica si actualmente estamos en

                // static). No considerar movimiento real si:

                //   - accuracy > 25 m (señal demasiado ruidosa), o

                //   - dist <= max(lastAcc, currAcc) (dentro del margen de error)

                // Esto evita falsos positivos donde el GPS "salta" 8–15 m

                // estando el guarda quieto y clasifica como peatón.

                const inStatic = firstStaticAtRef.current != null;

                const lastAcc = last?.acc ?? Infinity;

                const antiDrift = inStatic && (

                  accuracy > 25 || dist <= Math.max(lastAcc, accuracy)

                );

                if (!last) {

                  // Primer ping siempre se sube (mapa de admin ve al oficial inmediatamente).

                  regime = speed >= VEHICLE_SPEED_MS ? "vehicle" : "pedestrian";

                  shouldSend = true;

                  firstStaticAtRef.current = null;

                } else if (speed >= VEHICLE_SPEED_MS && !antiDrift) {

                  regime = "vehicle";

                  shouldSend = true;

                  firstStaticAtRef.current = null;

                } else if (dist >= PEDESTRIAN_DIST_M && !antiDrift) {

                  regime = "pedestrian";

                  shouldSend = true;

                  firstStaticAtRef.current = null;

                } else {

                  // STATIC con cadencia ESCALONADA (30 s → 60 s → 5 min hb).

                  // Continuidad de la ruta > ahorro extremo de batería: el

                  // GNSS sigue muestreando, solo bajamos la cadencia de

                  // upload conforme se prolonga el estado quieto.

                  if (firstStaticAtRef.current == null) firstStaticAtRef.current = now;

                  const staticAge = now - firstStaticAtRef.current;

                  staticGap = staticAge < STATIC_ESCALATE_1_MS

                    ? STATIC_INIT_MS

                    : staticAge < STATIC_ESCALATE_2_MS

                      ? STATIC_MID_MS

                      : STATIC_HB_MS;

                  if (now - last.t >= staticGap) {

                    regime = staticAge >= STATIC_ESCALATE_2_MS ? "static_heartbeat" : "static";

                    shouldSend = true;

                  } else {

                    regime = "static";

                    shouldSend = false;

                  }

                }

                // Persistir régimen actual para la precisión adaptativa del siguiente tick.

                currentRegimeRef.current = regime;

                // ✅ CORREGIDO — Timeout 8s
if (shouldSend) {
  const res = await withTimeout(
    api.gpsPing(lat, lng, {
      precision: accuracy,
      velocidad: speed,
      heading,
      altitude,
      altitude_accuracy: altitudeAccuracy,
      mocked,
      provider,
      heading_source: headingSource,
      regime,
    }),
    8000,
    "fg-ping"
  );

                  if (!res.ok) {

                    // El backend devuelve 403 con `code: "GPS_LIMIT_REACHED"`

                    // cuando el tenant ya saturó su cuota de GPS en vivo. En

                    // ese caso desactivamos el toggle automáticamente para

                    // que el oficial no siga reintentando indefinidamente y

                    // le mostramos el mensaje (incluye el nombre del tenant).

                    if ((res as any).code === "GPS_LIMIT_REACHED") {

                      // SIX SIGMA F1 — Fase 403 replicada en foreground.
                      // ────────────────────────────────────────────────
                      // 403 GPS_LIMIT_REACHED es TRANSITORIO: el guardia
                      // perdió su slot por VoIP/Doze/handoff, o el pool
                      // del tenant está momentáneamente saturado. NO es
                      // sesión invalidada. Antes: apagábamos toggle +
                      // Alert modal + veneno del flag → watchdog Kotlin
                      // no revivía tras cualquier kill del proceso.
                      // Ahora: backoff 30s y reintento, sin tocar UI.
                      // El BACKEND (Fase 403 en bg_task_ping) ya tolera
                      // esto correctamente; replicamos aquí para paridad.
                      logEvent("FG_TICK_403_TOLERATED", {
                        source: "fg_tick_ping",
                        regime,
                        gap_since_lastsent_ms: last ? now - last.t : null,
                      }).catch(() => {});

                      // Reagendar próximo tick con backoff. NO tocamos
                      // gpsIntervalRef, gpsActive, ni ninguno de los refs
                      // de trayectoria — el loop debe seguir vivo para
                      // recuperar cuando el pool vuelva a tener slot.
                      if (gpsIntervalRef.current) {
                        gpsIntervalRef.current = setTimeout(
                          tick,
                          ERROR_BACKOFF_MS,
                        );
                      }
                      return;

                    }

                    // Otros errores: dejar que el siguiente tick reintente

                    // (mantiene el backoff implícito por STATIC_SAMPLE_MS).

                  } else {

                    lastSentRef.current = { lat, lng, t: now, acc: accuracy };

                  }

                }

                nextDelay = regime === "vehicle"

                  ? VEHICLE_DELAY_MS

                  : regime === "pedestrian"

                    ? PEDESTRIAN_DELAY_MS

                    : staticGap;

              } catch {

                nextDelay = ERROR_BACKOFF_MS;

              }

              // Schedule next tick (still active?)

              if (gpsIntervalRef.current) {

                gpsIntervalRef.current = setTimeout(tick, nextDelay);

              }

            };

            // Sentinel value so the first tick's race-check passes and the

            // toggleGps OFF branch can recognise an active loop.

            gpsIntervalRef.current = setTimeout(() => {}, 0);

            setGpsActive(true);
            gpsActiveRef.current = true; // SIX SIGMA v6 — sync inmediata (AppState listener necesita ver true YA)
            setGpsRecovery("none"); // Sprint 1 — encendido manual resetea la escalacion UX

            // Kick off the loop immediately (first ping ASAP).

            tick();

            // Background GPS — sigue trackeando incluso con la app cerrada

            // o la pantalla bloqueada. Pide permiso BACKGROUND y arranca

            // la TaskManager-task. Si el permiso se niega, el foreground

            // sigue funcionando (degrada elegantemente).

            // ============================================================

            // BACKGROUND GPS — funciona con app cerrada y pantalla bloqueada.

            // Requiere build nativo (NO Expo Go). Diagnóstico verboso para

            // que si el guarda no ve la notificación de "patrullaje" sepa

            // exactamente qué paso fue el problema.

            // ============================================================

            if (Platform.OS !== "web") {

              (async () => {

                try {

                  // 1) Pedir BACKGROUND_LOCATION. Android 11+ ya NO permite

                  //    el diálogo directo: requestBackgroundPermissionsAsync

                  //    devuelve un estado y abre el "panel" del SO para que

                  //    el usuario elija "Permitir todo el tiempo". Si está

                  //    bloqueado, redirigimos a Ajustes de la app.

                  const bgPerm = await Location.requestBackgroundPermissionsAsync();

                  if (bgPerm.status !== "granted") {

                    Alert.alert(

                      "Ubicación en segundo plano",

                      "Para que la app rastree con la pantalla bloqueada debes elegir \"Permitir todo el tiempo\". Te llevamos a los ajustes.",

                      [

                        { text: "Más tarde", style: "cancel" },

                        {

                          text: "Abrir ajustes",

                          onPress: () => { try { Linking.openSettings(); } catch {} },

                        },

                      ],

                    );

                    return;

                  }

                  // 2) Encender la TaskManager-task con foreground-service.

                  //    `startBackgroundGps()` ahora resuelve token (SecureStore)

                  //    y baseUrl (getBaseUrl) internamente — un solo punto de

                  //    verdad, sin riesgo de leer del storage equivocado.

                  try {

                    await startBackgroundGps();

                    // Canal redundante (watchdog cada ~15 min via

                    // BackgroundTask/WorkManager). Si startLocationUpdates

                    // se congela, este sigue mandando pings.

                    await startGpsWatchdog();

                  } catch (e: any) {

                    Alert.alert("GPS background falló", String(e?.message || e));

                    return;

                  }

                  // 4) Android: pedir excluir de optimización de batería

                  //    (causa raíz del corte a los 5–10 min en Doze).

                  if (Platform.OS === "android") {

                    // Reprompt si el último intento fue hace >12h. Esto

                    // garantiza que si el usuario eligió "Más tarde"

                    // antes O si Android revirtió la exclusión (algunos

                    // OEMs lo hacen tras updates), volvamos a recordarle.

                    // BATT_ASKED_KEY guarda el timestamp del último prompt;

                    // antes solo era un flag boolean que silenciaba todo.

                    const BATT_ASKED_KEY = "sentinelx_batt_opt_asked_at";

                    const last = parseInt((await AsyncStorage.getItem(BATT_ASKED_KEY)) || "0", 10);

                    const shouldPrompt = Date.now() - last > 12 * 60 * 60 * 1000;

                    // SIX SIGMA Iter 27 — Override del throttle si detectamos un kill del OS
                    // (SIGNALED / LOW_MEMORY / EXCESSIVE_RESOURCE_USAGE) en las últimas 48h.
                    // Este es el patrón EXACTO del incidente de Pepe Aguilar (jul-2026):
                    // el proceso murió por Doze y el prompt estaba en throttle. Al detectar
                    // la evidencia, forzamos el prompt aunque el user haya dismissado antes.
                    let forcedByKill = false;
                    let battStatusForGate: "granted" | "denied" | "unknown" = "unknown";
                    try {
                      const oem = await import("@/src/gps/oemBatteryHelper");
                      battStatusForGate = await oem.getBatteryOptimizationStatus();
                    } catch { /* fail-open */ }
                    // SIX SIGMA Iter 44 (Fase 1B) — Skip prompt si el usuario ya tiene
                    // la exención concedida (Miguel Samsung Unrestricted). Solo forzamos
                    // ante kill Y sin exención — para no molestar tras cada upgrade.
                    if (!shouldPrompt && battStatusForGate !== "granted") {
                      try {
                        const raw = await AsyncStorage.getItem("sentinelx_gps_event_log");
                        if (raw) {
                          const parsed = JSON.parse(raw);
                          const cutoff = Date.now() - 48 * 60 * 60 * 1000;
                          const events = Array.isArray(parsed?.events) ? parsed.events : [];
                          const kill = events.find((e: any) =>
                            e?.event_type === "PROCESS_EXIT_REASON" &&
                            typeof e?.event_ts === "number" &&
                            e.event_ts > cutoff &&
                            (
                              e?.event_data?.reason_name === "SIGNALED" ||
                              e?.event_data?.reason_name === "LOW_MEMORY" ||
                              e?.event_data?.reason_name === "EXCESSIVE_RESOURCE_USAGE"
                            )
                          );
                          if (kill) {
                            forcedByKill = true;
                            logEvent("BATTERY_OPT_PROMPT_SHOWN", {
                              reason: "forced_by_recent_kill",
                              kill_reason: kill.event_data?.reason_name,
                              kill_age_ms: Date.now() - kill.event_ts,
                            }).catch(() => {});
                          }
                        }
                      } catch { /* silent — fallback al throttle normal */ }
                    } else if (!shouldPrompt && battStatusForGate === "granted") {
                      // Iter 44 Fase 1B — hubo kill pero el usuario ya tiene la exención;
                      // dejamos huella y NO mostramos el prompt (no molestarlo tras upgrade).
                      logEvent("BATTERY_OPT_PROMPT_SKIPPED", {
                        reason: "already_granted_despite_kill",
                      }).catch(() => {});
                    }

                    const promptNow = shouldPrompt || forcedByKill;

                    if (promptNow) {

                      await AsyncStorage.setItem(BATT_ASKED_KEY, String(Date.now()));

                      if (!forcedByKill) {
                        logEvent("BATTERY_OPT_PROMPT_SHOWN", { reason: "throttle_elapsed" }).catch(() => {});
                      }

                      setTimeout(() => {

                        Alert.alert(

                          "Configuración obligatoria para turnos largos",

                          "Para que SentinelX rastree tu ubicación durante TODO el turno (12-24 h) con la pantalla apagada, Android exige marcar la app como \"No optimizada\".\n\nSin esta configuración, Android puede cerrar la app tras 2-3 h de inactividad — perdiendo el registro de tu ronda nocturna.\n\nToca \"Abrir ajustes\" y selecciona \"No optimizada\" para SentinelX.",

                          [

                            {
                            text: "Más tarde",
                            style: "cancel",
                            onPress: () => { logEvent("BATTERY_OPT_PROMPT_DISMISSED").catch(() => {}); },
                          },

                            {

                              text: "Abrir ajustes",

                              onPress: async () => {

                                                                // SIX SIGMA Iter 35 (Fase 1) — Deep-link OEM-específico.

                                // `openBatteryOptimizationSettings()` detecta la marca (Samsung/

                                // Xiaomi/MIUI/Huawei/OPPO/Vivo) y abre el panel exacto; hace

                                // cadena de fallback progresivo hasta el intent genérico Android

                                // y por último Linking.openSettings(). Todos los intentos se

                                // loguean como BATTERY_OPT_OEM_DEEPLINK_{OPENED|FAILED} para

                                // auditar tasa de éxito por OEM.

                                const oem = await import("@/src/gps/oemBatteryHelper");

                                const opened = await oem.openBatteryOptimizationSettings();

                                logEvent("BATTERY_OPT_SETTINGS_OPENED", { opened, brand: oem.getOemBrand() }).catch(() => {});

                                // MIUI/EMUI/ColorOS/FuntouchOS también requieren habilitar

                                // Autostart. Encadenamos un segundo prompt si el OEM lo demanda.

                                if (opened && oem.needsAutostartFlow()) {

                                  setTimeout(() => {

                                    Alert.alert(

                                      "Un paso más",

                                      "Tu dispositivo también necesita habilitar el inicio automático (Autostart) para SentinelX. Sin esto, el sistema puede cerrar la app aunque hayas concedido la exención de batería.",

                                      [

                                        { text: "Ahora no", style: "cancel" },

                                        { text: "Configurar", onPress: async () => { await oem.openAutostartSettings(); } },

                                      ],

                                    );

                                  }, 2500);

                                }

                              },

                            },

                          ],

                        );

                      }, 1500);

                    } else {
                      logEvent("BATTERY_OPT_PROMPT_SKIPPED", { last_prompt_age_ms: Date.now() - last }).catch(() => {});
                    }

                  }

                } catch (e: any) {

                  Alert.alert("GPS en segundo plano falló", String(e?.message || e));

                }

              })();

            }

          },

        },

      ],

    );

  };

  const objetivo = turno?.objetivo;

  const puesto = (turno as any)?.puesto;

  // Operational flags live ONLY on Puesto (source of truth). The legacy

  // Objetivo-level flags were retired — relying on them caused old

  // objetivos (e.g. PLANTEL SAN ANTONIO with `requiere_produccion=true`)

  // to override the explicit OFF setting on a specific puesto.

  const showProduccion = !!puesto?.reporta_produccion;

  const showMortandad = !!puesto?.reporta_mortandad;

  const showRondinQr = !!puesto?.realiza_rondin;

  
  return (

    <View style={styles.container} testID="guard-screen">

      <NetStatusBar pending={pending} online={online} />

     <AuthExpiredBanner />
      <OemOnboardingModal />
      

      {gpsActive && (

        <View style={styles.gpsBar} testID="gps-active-banner">

          <MapPin size={14} color={gpsRecovery === "error" ? colors.tactical.panic : gpsRecovery === "reviving" ? colors.tactical.warning : colors.tactical.safe} />

          <Text style={styles.gpsBarText}>{gpsRecovery === "reviving" ? "Reactivando GPS en segundo plano..." : gpsRecovery === "error" ? "GPS con error · Reintente desde Inicio" : "Ubicación compartiéndose en tiempo real"}</Text>

          <TouchableOpacity onPress={toggleGps} style={{ marginLeft: "auto" }}>

            <ShieldOff size={16} color={colors.tactical.warning} />

          </TouchableOpacity>

        </View>

      )}

      {/* SPRINT 1.3 (Fase B) — Banner persistente ambar cuando la exclusion */}
      {/* Doze esta denegada. Visible SIEMPRE (independiente de gpsActive) para */}
      {/* que el usuario sepa que el sistema NO esta protegido. */}
      {batteryOptGranted !== true && ( /* Sprint 1.6 P0-4: aparece con false Y null - fix Samsung One UI */
        <TouchableOpacity
          onPress={onOpenBatteryOptFromBanner}
          testID="battery-opt-warning-banner"
          activeOpacity={0.7}
          style={{
            flexDirection: "row",
            alignItems: "center",
            paddingVertical: 10,
            paddingHorizontal: 14,
            backgroundColor: "rgba(255, 176, 32, 0.14)",
            borderBottomWidth: 1,
            borderBottomColor: "rgba(255, 176, 32, 0.35)",
          }}
        >
          <MapPin size={14} color={colors.tactical.warning} />
          <Text style={{
            marginLeft: 8,
            flex: 1,
            color: colors.tactical.warning,
            fontSize: 13,
            fontWeight: "600",
          }} numberOfLines={2}>
            Proteccion OEM incompleta - Samsung/Xiaomi pueden cerrar SentinelX tras llamadas VoIP. Toque para configurar.
          </Text>
        </TouchableOpacity>
      )}

      <View style={{ flex: 1 }}>

        {loading ? (

          <ActivityIndicator color={colors.tactical.telemetry} style={{ marginTop: 60 }} />

        ) : tab === "home" ? (

          <HomeTab

            turno={turno}

            gpsActive={gpsActive}

            onToggleGps={toggleGps}

            gpsRecovery={gpsRecovery}

            onRetryGps={retryGpsRevive}

            confirmPanic={confirmPanic}

            setConfirmPanic={setConfirmPanic}

          />

        ) : tab === "bitacora" ? (

          <BitacoraTab turno={turno} />

        ) : tab === "incidencias" ? (

          <IncidenciasTab turno={turno} />

        ) : tab === "rondines" ? (

          <RondinesTab turno={turno} enabled={showRondinQr} />

        ) : tab === "produccion" ? (

          <ProduccionTab turno={turno} enabled={showProduccion} />

        ) : (

          <MortandadTab turno={turno} enabled={showMortandad} />

        )}

      </View>

      <BottomTabs

        tab={tab}

        setTab={setTab}

        showRondin={showRondinQr}

        showProduccion={showProduccion}

        showMortandad={showMortandad}

      />

    </View>

  );

}

// ============== Bottom Tabs ==============

function BottomTabs({ tab, setTab, showRondin, showProduccion, showMortandad }: any) {

  // All operational tabs are ALWAYS visible, but they become "disabled" (greyed,

  // not clickable) when the assigned puesto doesn't have the corresponding flag.

  // This gives the guard a clear visual map of their responsibilities.

  const items: any[] = [

    { key: "home", label: "Inicio", icon: Home, enabled: true },

    { key: "bitacora", label: "Bitácora", icon: ClipboardList, enabled: true },

    { key: "incidencias", label: "Incidencia", icon: AlertTriangle, enabled: true },

    { key: "rondines", label: "Rondín", icon: QrCode, enabled: !!showRondin },

    { key: "produccion", label: "Producción", icon: Egg, enabled: !!showProduccion },

    { key: "mortandad", label: "Mortandad", icon: Skull, enabled: !!showMortandad },

  ];

  return (

    <View style={styles.bottomBar} testID="guard-bottom-tabs">

      {items.map((it) => {

        const Icon = it.icon;

        const active = tab === it.key;

        const disabled = !it.enabled;

        return (

          <TouchableOpacity

            key={it.key}

            onPress={() => !disabled && setTab(it.key)}

            disabled={disabled}

            style={[

              styles.bottomItem,

              active && styles.bottomItemActive,

              disabled && { opacity: 0.35 },

            ]}

            testID={`guard-tab-${it.key}`}

          >

            <Icon

              size={22}

              color={

                disabled

                  ? colors.text.muted

                  : active

                  ? colors.tactical.telemetry

                  : colors.text.secondary

              }

            />

            <Text

              style={[

                styles.bottomLabel,

                active && styles.bottomLabelActive,

                disabled && { color: colors.text.muted },

              ]}

            >

              {it.label}

            </Text>

          </TouchableOpacity>

        );

      })}

    </View>

  );

}

// ============== Network status ==============

// =============== Net status bar ===============

function NetStatusBar({ pending, online }: { pending: number; online: boolean }) {  if (online && pending === 0) return null;

  return (

    <View

      style={[

        styles.netBar,

        online ? { backgroundColor: colors.tactical.warning + "30" } : { backgroundColor: colors.tactical.panic + "30" },

      ]}

    >

      {online ? (

        <Wifi size={14} color={colors.tactical.warning} />

      ) : (

        <WifiOff size={14} color={colors.tactical.panic} />

      )}

      <Text style={styles.netBarText}>

        {online ? `Sincronizando ${pending} registros…` : `Sin conexión · ${pending} pendientes`}

      </Text>

    </View>

  );

}

// ============== Home Tab ==============

function HomeTab({

  turno,

  gpsActive,

  onToggleGps,

  gpsRecovery,

  onRetryGps,

  confirmPanic,

  setConfirmPanic,

}: {

  turno: Turno | null;

  gpsActive: boolean;

  onToggleGps: () => void;

  gpsRecovery: "none" | "reviving" | "error";

  onRetryGps: () => void;

  confirmPanic: boolean;

  setConfirmPanic: (v: boolean) => void;

}) {

  const [sendingPanic, setSendingPanic] = useState(false);

  // Operational flag — sourced ONLY from the assigned puesto.

  const _puesto = (turno as any)?.puesto;

  const showRondinQr = !!_puesto?.realiza_rondin;

  const triggerPanic = async () => {

    setSendingPanic(true);

    try {

      let lat: number | undefined; let lng: number | undefined;

      if (Platform.OS !== "web") {

        try {

          const loc = await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Balanced });

          lat = loc.coords.latitude; lng = loc.coords.longitude;

        } catch {}

      }

      const res = await api.panico(lat, lng);

      setConfirmPanic(false);

      if (res.ok) {

        Alert.alert("ALERTA ENVIADA", "Su supervisor ha sido notificado. Mantenga la calma.");

      } else if (!offlineQueue.isOnline()) {

        await offlineQueue.enqueue("/panico", { lat, lng });

        Alert.alert("Sin conexión", "La alerta se enviará automáticamente al recuperar internet.");

      } else {

        Alert.alert("Error", res.error);

      }

    } catch (e: any) {

      Alert.alert("Error", e?.message || "No se pudo enviar la alerta");

    } finally {

      setSendingPanic(false);

    }

  };

  if (!turno?.asignacion) {

    return (

      <ScrollView contentContainerStyle={styles.tabContent}>

        <View style={styles.alertCard}>

          <Siren size={32} color={colors.tactical.warning} />

          <Text style={styles.alertTitle}>Sin asignación activa</Text>

          <Text style={styles.alertText}>

            No tiene una asignación operativa para hoy ({formatIsoDate(turno?.fecha_operativa) || "—"}).{"\n"}

            Contacte a su supervisor para asignarle un objetivo.

          </Text>

        </View>

      </ScrollView>

    );

  }

  return (

    <ScrollView contentContainerStyle={styles.tabContent}>

      <View style={styles.heroCard}>

        <Text style={styles.heroLabel}>FECHA OPERATIVA</Text>

        <Text style={styles.heroValue}>{formatIsoDate(turno.fecha_operativa)}</Text>

        <View style={styles.divider2} />

        <Text style={styles.heroLabel}>OBJETIVO</Text>

        <Text style={styles.heroValue}>{turno.objetivo?.nombre || "—"}</Text>

        <Text style={styles.heroSmall}>{(() => {

          // Anti-UUID: si `objetivo.tipo` quedó cargado con un id (legacy),

          // mostramos solo el cliente. Un UUID v4 nunca debe leakear a la UI.

          const tipo = turno.objetivo?.tipo || "";

          const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(tipo);

          const cliente = turno.cliente?.nombre || "—";

          return isUuid || !tipo ? cliente : cliente + " · " + tipo;

        })()}</Text>

      </View>

      {/* Mi Turno — schedule + puesto + relevo */}

      {(turno.turno || turno.puesto || turno.relevo) ? (

        <View style={[styles.shiftCard, { padding: 10, gap: 0 }]}>

          {/* Fila TURNO */}

          <View style={{ flexDirection: "row", alignItems: "center", paddingVertical: 3 }}>

            <Clock size={14} color={colors.tactical.telemetry} />

            <Text style={[styles.shiftLabel, { width: 60, marginLeft: 8 }]}>TURNO</Text>

            <Text style={[styles.shiftValue, { flex: 1 }]} numberOfLines={1}>

              {turno.turno

                ? `${turno.turno.nombre} · ${turno.turno.hora_inicio}–${turno.turno.hora_fin}`

                : "—"}

            </Text>

          </View>

          {/* Fila PUESTO */}

          <View style={{ flexDirection: "row", alignItems: "center", paddingVertical: 3 }}>

            <MapPin size={14} color={colors.tactical.telemetry} />

            <Text style={[styles.shiftLabel, { width: 60, marginLeft: 8 }]}>PUESTO</Text>

            <Text style={[styles.shiftValue, { flex: 1, fontWeight: "700" }]} numberOfLines={1}>

              {turno.puesto?.nombre || "—"}

            </Text>

          </View>

          {/* Fila RELEVO */}

          <View style={{ flexDirection: "row", alignItems: "center", paddingVertical: 3 }}>

            <UserIcon size={14} color={colors.tactical.telemetry} />

            <Text style={[styles.shiftLabel, { width: 60, marginLeft: 8 }]}>RELEVO</Text>

            <Text style={[styles.shiftValue, { flex: 1 }]} numberOfLines={1}>

              {turno.relevo

                ? `${turno.relevo.nombre}${turno.relevo.codigo_empleado ? " · " + turno.relevo.codigo_empleado : ""}`

                : "Sin relevo asignado"}

            </Text>

          </View>

        </View>

      ) : null}

      {/* GPS toggle */}

      <TouchableOpacity

        style={[styles.gpsToggle, gpsActive && gpsRecovery === "none" && { backgroundColor: colors.tactical.safe + "20", borderColor: colors.tactical.safe }, gpsActive && gpsRecovery === "reviving" && { backgroundColor: colors.tactical.warning + "20", borderColor: colors.tactical.warning }, gpsActive && gpsRecovery === "error" && { backgroundColor: colors.tactical.panic + "20", borderColor: colors.tactical.panic }]}

        onPress={gpsActive && gpsRecovery === "error" ? onRetryGps : onToggleGps}

        testID="gps-toggle"

      >

        {gpsActive && gpsRecovery === "reviving" ? (
          <ActivityIndicator size="small" color={colors.tactical.warning} />
        ) : (
          <MapPin size={20} color={gpsActive ? (gpsRecovery === "error" ? colors.tactical.panic : colors.tactical.safe) : colors.text.secondary} />
        )}

        <View style={{ flex: 1 }}>

          <Text style={styles.gpsToggleTitle}>{!gpsActive ? "Compartir ubicación" : gpsRecovery === "reviving" ? "Reactivando GPS..." : gpsRecovery === "error" ? "Error de GPS" : "Ubicación COMPARTIENDO"}</Text>

          <Text style={styles.gpsToggleSub}>{!gpsActive ? "Solo durante turno activo · Consentimiento requerido" : gpsRecovery === "reviving" ? "Restaurando servicio en segundo plano..." : gpsRecovery === "error" ? "No se pudo reactivar · Toque para reintentar" : "Enviando cada 30s · Toque para detener"}</Text>

        </View>

      </TouchableOpacity>

      {/* Panic button — single tap → confirmation modal */}

      <TouchableOpacity

        style={styles.panicBtn}

        onPress={() => setConfirmPanic(true)}

        activeOpacity={0.85}

        testID="panic-button"

      >

        <Siren size={42} color={colors.text.primary} strokeWidth={2.4} />

        <Text style={styles.panicText}>PÁNICO</Text>

        <Text style={styles.panicSubtext}>Toque para activar alerta</Text>

      </TouchableOpacity>

      {/* Confirmation Modal */}

      <Modal visible={confirmPanic} transparent animationType="fade" onRequestClose={() => !sendingPanic && setConfirmPanic(false)}>

        <View style={styles.confirmOverlay}>

          <View style={styles.confirmCard}>

            <View style={styles.confirmIconBox}>

              <Siren size={36} color={colors.tactical.panic} strokeWidth={2.4} />

            </View>

            <Text style={styles.confirmTitle}>¿Activar alerta de pánico?</Text>

            <Text style={styles.confirmBody}>

              Se enviará una alerta inmediata a su supervisor con su ubicación GPS.{"\n"}

              Use sólo en emergencias reales.

            </Text>

            <View style={styles.confirmActions}>

              <TouchableOpacity

                style={[styles.confirmBtn, styles.confirmCancel]}

                onPress={() => setConfirmPanic(false)}

                disabled={sendingPanic}

                testID="panic-cancel"

              >

                <Text style={styles.confirmCancelText}>NO</Text>

              </TouchableOpacity>

              <TouchableOpacity

                style={[styles.confirmBtn, styles.confirmAccept, sendingPanic && { opacity: 0.7 }]}

                onPress={triggerPanic}

                disabled={sendingPanic}

                testID="panic-confirm"

              >

                {sendingPanic ? (

                  <ActivityIndicator color={colors.text.primary} />

                ) : (

                  <Text style={styles.confirmAcceptText}>SÍ, ACTIVAR</Text>

                )}

              </TouchableOpacity>

            </View>

          </View>

        </View>

      </Modal>

    </ScrollView>

  );

}

// ============== Rondines QR ==============

function RondinesTab({ turno, enabled }: { turno: Turno | null; enabled: boolean }) {

  // New session-based rondín flow. The RondinSession component handles:

  //  - idle state with "INICIAR RONDÍN" button

  //  - active state with QR scan, photo capture, finalize

  //  - persistence via /rondines/sesion/activa

  if (!enabled) return <Disabled text="Su puesto no realiza rondines." />;

  if (!turno?.asignacion) return <Disabled text="Sin asignación activa." />;

  const puestoName = (turno as any)?.puesto?.nombre;

  return (

    <View style={{ flex: 1 }}>

      <SectionHeader title="Rondines QR" />

      <ScrollView contentContainerStyle={styles.tabContent}>

        <RondinSession enabled={enabled} puestoName={puestoName} />

      </ScrollView>

    </View>

  );

}

// ============== Produccion ==============

function ProduccionTab({ turno, enabled }: { turno: Turno | null; enabled: boolean }) {

  const { empresa } = useAuth();

  const tz = empresa?.timezone || null;

  const [items, setItems] = useState<any[]>([]);

  const [showForm, setShowForm] = useState(false);

  const fecha = turno?.fecha_operativa;

  const load = useCallback(async () => {

    if (!fecha) { setItems([]); return; }

    const r = await api.list<any>("produccion", { fecha });

    if (r.ok) setItems(r.data);

  }, [fecha]);

  useEffect(() => { load(); }, [load]);

  if (!enabled) return <Disabled text="Este objetivo no requiere producción." />;

  if (!turno?.asignacion) return <Disabled text="Sin asignación activa." />;

  return (

    <View style={{ flex: 1 }}>

      <SectionHeader title="Producción Avícola" onAdd={() => setShowForm(true)} />

      {items.length === 0 ? (

        <Empty text="Sin registros." />

      ) : (

        <ScrollView contentContainerStyle={styles.tabContent}>

          {items.map((it) => (

            <View key={it.id} style={styles.entryCard}>

              <Text style={styles.entryMeta}>{formatDateTime(it.created_at, tz)} · Galera {it.galera}</Text>

              <Text style={styles.entryText}>

                Blanco: {it.cantidad_huevo_blanco} · Rojo: {it.cantidad_huevo_rojo} · Total: <Text style={{ color: colors.tactical.telemetry, fontWeight: "700" }}>{it.total}</Text>

              </Text>

            </View>

          ))}

        </ScrollView>

      )}

      <Modal visible={showForm} animationType="slide" transparent>

        <NumericForm

          title="Producción"

          fields={[

            { key: "galera", label: "Galera", placeholder: "G1" },

            { key: "cantidad_huevo_blanco", label: "Huevos blancos", numeric: true },

            { key: "cantidad_huevo_rojo", label: "Huevos rojos", numeric: true },

          ]}

          onClose={() => { setShowForm(false); load(); }}

          path="/produccion"

        />

      </Modal>

    </View>

  );

}

// ============== Mortandad ==============

function MortandadTab({ turno, enabled }: { turno: Turno | null; enabled: boolean }) {

  const { empresa } = useAuth();

  const tz = empresa?.timezone || null;

  const [items, setItems] = useState<any[]>([]);

  const [showForm, setShowForm] = useState(false);

  const fecha = turno?.fecha_operativa;

  const load = useCallback(async () => {

    if (!fecha) { setItems([]); return; }

    const r = await api.list<any>("mortandad", { fecha });

    if (r.ok) setItems(r.data);

  }, [fecha]);

  useEffect(() => { load(); }, [load]);

  if (!enabled) return <Disabled text="Este objetivo no requiere mortandad." />;

  if (!turno?.asignacion) return <Disabled text="Sin asignación activa." />;

  return (

    <View style={{ flex: 1 }}>

      <SectionHeader title="Mortandad" onAdd={() => setShowForm(true)} />

      {items.length === 0 ? (

        <Empty text="Sin registros." />

      ) : (

        <ScrollView contentContainerStyle={styles.tabContent}>

          {items.map((it) => (

            <View key={it.id} style={styles.entryCard}>

              <Text style={styles.entryMeta}>{formatDateTime(it.created_at, tz)}{it.galera ? ` · Galera ${it.galera}` : ""}</Text>

              <Text style={styles.entryText}>Aves muertas: <Text style={{ color: colors.tactical.panic, fontWeight: "700" }}>{it.cantidad_aves_muertas}</Text></Text>

              {it.observaciones ? <Text style={styles.entryMeta}>{it.observaciones}</Text> : null}

            </View>

          ))}

        </ScrollView>

      )}

      <Modal visible={showForm} animationType="slide" transparent>

        <NumericForm

          title="Mortandad"

          fields={[

            { key: "galera", label: "Galera", placeholder: "G1" },

            { key: "cantidad_aves_muertas", label: "Cantidad de aves muertas", numeric: true },

            { key: "observaciones", label: "Observaciones", multiline: true },

          ]}

          onClose={() => { setShowForm(false); load(); }}

          path="/mortandad"

          allowPhoto

        />

      </Modal>

    </View>

  );

}

// ============== Generic numeric form ==============

function NumericForm({

  title,

  fields,

  onClose,

  path,

  allowPhoto,

}: {

  title: string;

  fields: { key: string; label: string; numeric?: boolean; multiline?: boolean; placeholder?: string }[];

  onClose: () => void;

  path: string;

  allowPhoto?: boolean;

}) {

  const [data, setData] = useState<Record<string, any>>({});

  const [photoB64, setPhotoB64] = useState<string | null>(null);

  const [submitting, setSubmitting] = useState(false);

  const pickPhoto = async () => {

    const b64 = await pickFromCameraOrGallery();

    if (b64) setPhotoB64(b64);

  };

  const submit = async () => {

    setSubmitting(true);

    const body: any = { ...data };

    if (allowPhoto && photoB64) body.evidencia_base64 = photoB64;

    if (offlineQueue.isOnline()) {

      const res = await api.create(path.replace(/^\//, ""), body);

      if (!res.ok) await offlineQueue.enqueue(path, body);

    } else {

      await offlineQueue.enqueue(path, body);

    }

    setSubmitting(false);

    onClose();

  };

  return (

    <KeyboardAvoidingView

      style={styles.modalRoot}

      behavior={Platform.OS === "ios" ? "padding" : "height"}

    >

      <View style={styles.modalSheet}>

        <View style={styles.modalHeader}>

          <Text style={styles.modalTitle}>Nuevo · {title}</Text>

          <TouchableOpacity onPress={onClose}><X size={22} color={colors.text.secondary} /></TouchableOpacity>

        </View>

        <ScrollView

          contentContainerStyle={{ padding: spacing.md, gap: spacing.md }}

          keyboardShouldPersistTaps="handled"

          keyboardDismissMode="on-drag"

        >

          {fields.map((f) => (

            <View key={f.key}>

              <Text style={styles.fieldLabel}>{f.label}</Text>

              <TextInput

                style={f.multiline ? styles.textArea : styles.input}

                multiline={f.multiline}

                keyboardType={f.numeric ? "number-pad" : "default"}

                value={data[f.key] != null ? String(data[f.key]) : ""}

                onChangeText={(v) => setData((d) => ({ ...d, [f.key]: f.numeric ? v.replace(/[^0-9]/g, "") : v }))}

                placeholder={f.placeholder || ""}

                placeholderTextColor={colors.text.muted}

                testID={`form-${f.key}`}

              />

            </View>

          ))}

          {allowPhoto && (

            <TouchableOpacity style={styles.actionPill} onPress={pickPhoto}>

              <CameraIcon size={18} color={colors.tactical.telemetry} />

              <Text style={styles.actionPillText}>{photoB64 ? "Foto adjunta" : "Adjuntar foto"}</Text>

            </TouchableOpacity>

          )}

          {allowPhoto && photoB64 ? <Image source={{ uri: `data:image/jpeg;base64,${photoB64}` }} style={styles.previewPhoto} /> : null}

          <TouchableOpacity style={[styles.submitBtn, submitting && { opacity: 0.5 }]} onPress={submit} disabled={submitting} testID="numeric-submit">

            {submitting ? <ActivityIndicator color={colors.bg.obsidian} /> : <Text style={styles.submitText}>Guardar</Text>}

          </TouchableOpacity>

        </ScrollView>

      </View>

    </KeyboardAvoidingView>

  );

}

// === Tabs/forms y styles extraídos a /src/components/guard/* en Fase B del refactor ===
