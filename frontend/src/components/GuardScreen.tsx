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
  AppState,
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
import { useNativeGpsHealth } from "@/src/gps/useNativeGpsHealth";
import * as ImagePicker from "expo-image-picker";
import { resizeBase64 } from "@/src/utils/imageResize";
// expo-av eliminado del proyecto (deprecado en SDK 54).
// Grabación de voz migrada a `expo-audio` en `@/src/utils/voiceRecorder.ts`
// (hook `useVoiceRecorder`), usado por BitacoraTab e IncidenciasTab.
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
import { newClientId } from "@/src/utils/clientId";
import {
  startBackgroundGps,
  startGpsWatchdog,
  stopGpsWatchdog,
  isNativeFgsEnabled,
  bgConfig,
  GPS_BG_TASK
} from "@/src/gps/backgroundTask";
import { logEvent } from "@/src/gps/diagnosticsLogger";
import { useDiagnosticsSession } from "@/src/gps/useDiagnosticsSession";
import { AuthExpiredBanner } from "@/src/components/AuthExpiredBanner";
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

// ══════════════════════════════════════════════════════════════════════════
// PERMISSION GUIDE BANNER — Guía visual no intrusiva (Six Sigma Poka-yoke)
// Lee dinámicamente Device.brand y Device.modelName para mensajes personalizados.
// ══════════════════════════════════════════════════════════════════════════
function PermissionGuideBanner() {
  const router = useRouter();
  const [showBanner, setShowBanner] = useState(false);
  const [message, setMessage] = useState("Configuración pendiente para turnos largos.");

  useEffect(() => {
    if (Platform.OS !== "android") return;
    (async () => {
      try {
        const bgPerm = await Location.getBackgroundPermissionsAsync();
        const hasBgPerm = bgPerm.status === "granted" || (bgPerm as any).granted === true;
        const battOptOk = await AsyncStorage.getItem("sentinelx_battery_opt_ok");

        if (!hasBgPerm || battOptOk !== "1") {
          const deviceBrand = Device.brand || "Android";
          const deviceModel = Device.modelName || "dispositivo";
          const deviceStr = `${deviceBrand} ${deviceModel}`;
          setMessage(!hasBgPerm 
            ? `Permite "Ubicación todo el tiempo" en tu ${deviceStr} para rastreo con pantalla apagada.` 
            : `Marca la app como "No optimizada" en la batería de tu ${deviceStr} para evitar cortes del sistema.`);
          setShowBanner(true);
        }
      } catch (e) {
        console.warn("[PermissionGuideBanner] Check failed:", e);
      }
    })();
  }, []);

  if (!showBanner) return null;

  return (
    <View style={{
      backgroundColor: colors.tactical.warning + "20",
      padding: spacing.sm,
      flexDirection: "row",
      alignItems: "center",
      borderBottomWidth: 1,
      borderBottomColor: colors.tactical.warning + "40"
    }}>
      <AlertTriangle size={18} color={colors.tactical.warning} style={{ marginRight: spacing.sm }} />
      <View style={{ flex: 1 }}>
        <Text style={{ color: colors.text.primary, fontWeight: "700", fontSize: 13 }}>
          Configuración Pendiente
        </Text>
        <Text style={{ color: colors.text.secondary, fontSize: 12, marginTop: 2 }}>
          {message}
        </Text>
      </View>
      <TouchableOpacity 
        style={{ 
          backgroundColor: colors.tactical.warning, 
          paddingHorizontal: 12, 
          paddingVertical: 6, 
          borderRadius: radius.sm 
        }}
        onPress={() => {
          // SX — redirige a la guía por marca (Xiaomi, Samsung, Huawei, Honor, Oppo…).
          // La pantalla detecta el fabricante y expone los atajos nativos correctos,
          // además de pedir el permiso de ubicación 'siempre' si falta.
          try { router.push("/oem-setup" as any); } catch { Linking.openSettings(); }
        }}
      >
        <Text style={{ color: colors.bg.obsidian, fontWeight: "700", fontSize: 12 }}>
          Guía por marca
        </Text>
      </TouchableOpacity>
      <TouchableOpacity onPress={() => setShowBanner(false)} style={{ marginLeft: spacing.sm, padding: 4 }}>
        <X size={16} color={colors.text.muted} />
      </TouchableOpacity>
    </View>
  );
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

  // Si el guardia estaba en una tab operativa y terminó el turno (o la
  // asignación quedó fuera de horario tras un refresh), volvemos
  // automáticamente a Home para que vea el estado "Sin asignación
  // activa" y no una tab vacía/erroneada.
  const hasAsignacionFlag = !!turno?.asignacion;
  useEffect(() => {
    if (!hasAsignacionFlag && tab !== "home") {
      setTab("home");
    }
  }, [hasAsignacionFlag, tab]);
  const [loading, setLoading] = useState(true);
  const [pending, setPending] = useState(0);
  const [online, setOnline] = useState(true);
  const [gpsActive, setGpsActive] = useState(false);
  // Iter 78 — Logout de auth para auto-logout por sistema tras 5 min
  // sin próximo turno.
  const { logout: authLogout } = useAuth();
  const logoutRef = useRef(authLogout);
  useEffect(() => { logoutRef.current = authLogout; });
  // Iter 73 — Flag que indica que el turno recién terminó (auto-stop
  // del GPS por hora_fin o el backend ya retornó asignacion=None tras
  // haber tenido una activa). Al ponerse en true, la UI de home pasa
  // de "Sin asignación" genérica a "Turno finalizado — próximo turno…"
  const [turnoAcaboDeFinalizar, setTurnoAcaboDeFinalizar] = useState(false);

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
  ): Promise<boolean> => {
    if (reviveInProgressRef.current) {
      try { await reviveInProgressRef.current; return true; }
      catch { return false; }
    }
    const p = withTimeoutFn(bg.startBackgroundGps(), timeoutMs, label);
    reviveInProgressRef.current = p;
    try { await p; return true; }
    catch { return false; }
    finally { reviveInProgressRef.current = null; }
  };

  // SIX SIGMA -- Diagnostics session poller. Solo actua cuando super_admin
  // habilita el flag para este guardia. Cero costo si esta apagado.
  useDiagnosticsSession(true);

  // Sync flag "sentinelx_gps_active" a AsyncStorage.
  // El Config Plugin nativo (GpsReviverWorker.kt) lee este flag desde
  // el SQLite de AsyncStorage para decidir si revivir el FGS tras un
  // kill del sistema (WhatsApp VoIP, Doze, LMK, etc.). Sin este write,
  // el watchdog nativo NUNCA sabe que el GPS estuvo activo y no revive.
  //
  // Iter 70 — BUG FIX: NO escribir en el primer render.
  // El initial state `useState(false)` disparaba este effect al montar
  // y SOBRESCRIBÍA el "true" que la sesión previa dejó en AsyncStorage.
  // El resultado: al reabrir la app tras swipe-up, el fast-path leía
  // "false" y el botón tardaba ~30-60s en volver a verde (solo cuando
  // el slow path lograba detectar el FGS nativo vivo). Con el guard el
  // primer write se salta y el fast-path puede leer el valor real
  // persistido → UI verde en < 100 ms.
  const gpsFlagHydratedRef = useRef(false);
  useEffect(() => {
    (async () => {
      try {
        // Skip the first fire (initial render con gpsActive=false). Esto
        // preserva el flag persistido para que el fast-path del mount lo
        // pueda leer y restaurar la UI. A partir del 2º fire (cambio
        // real de gpsActive via toggle o fast-path) escribimos normal.
        if (!gpsFlagHydratedRef.current) {
          gpsFlagHydratedRef.current = true;
          return;
        }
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
    try {
      const res = await withTimeout(api.turnoActual(), 6000, "load-turno");
      if (res.ok) setTurno(res.data);
    } catch (e: any) {
      console.warn('[GuardScreen] loadTurno timeout:', e?.message);
    } finally {
      setLoading(false);
    }
  }, []);

  // Iter 60 (Auto-stop al cerrar turno) — Detecta transición de turno
  // activo → inactivo (asignación cerrada o retirada desde backend) y
  // dispara executeStopGps() SIN modal de confirmación. Esto es acción
  // del sistema, no del guardia. Ejemplos de cierre:
  //   • Supervisor cierra el turno manualmente en el backoffice
  //   • El turno expira por horario (si hay cron cierre automático)
  //   • El guardia es re-asignado a otro objetivo
  const prevTurnoRef = useRef<Turno | null>(null);
  useEffect(() => {
    const prev = prevTurnoRef.current;
    prevTurnoRef.current = turno;
    if (!prev) return; // primer load, no comparar
    const prevActive = !!prev.asignacion;
    const nowActive = !!turno?.asignacion;
    if (prevActive && !nowActive) {
      // El backend ya ve el turno cerrado — marcamos para que la UI
      // muestre la pantalla "Turno finalizado + próximo turno" en lugar
      // de la genérica "Sin asignación".
      setTurnoAcaboDeFinalizar(true);
      if (gpsActiveRef.current) {
        console.log("[GPS] Turno cerrado detectado → auto-stop GPS (sin confirmación)");
        executeStopGps().catch((e) => {
          console.warn("[GPS] auto-stop on turno-close falló:", e?.message);
        });
      }
    }
    // Si vuelve a aparecer una asignación activa (próximo turno comenzó),
    // reseteamos el flag para que la UI normal regrese.
    if (!prevActive && nowActive) {
      setTurnoAcaboDeFinalizar(false);
    }
  }, [turno]);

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
      // ──────────────────────────────────────────────────────────────
      // FAST PATH (Iter 65 — swipe-up retorno rápido)
      // ──────────────────────────────────────────────────────────────
      // Antes de la verificación robusta con isBackgroundGpsRunning()
      // (que lee heartbeat + stats + call-native, puede tardar 1-3s en
      // Redmi/MIUI), hacemos UNA sola lectura rápida a AsyncStorage del
      // flag `sentinelx_gps_active`. Este flag se setea a true SOLO
      // cuando el guardia aprieta explícitamente el toggle y se limpia
      // en toggleGps/logout/turno-end. Es la "intención del usuario".
      // Si está en true, pintamos verde inmediatamente. La verificación
      // profunda abajo detecta y corrige si en realidad el FGS murió.
      (async () => {
        try {
          const AsyncStorage = (await import("@react-native-async-storage/async-storage")).default;
          const flag = await AsyncStorage.getItem("sentinelx_gps_active");
          const active = flag === JSON.stringify(true) || flag === "true";
          if (active) {
            console.log("[GPS] Mount fast-path: flag=true → UI verde inmediata.");
            setGpsActive(true);
            gpsActiveRef.current = true;
          }
        } catch { /* defensive — si falla, el tick() hace el trabajo */ }
      })();

      // Iter 60 (Fix hidratación lenta) — Reintentar la verificación hasta
      // 10 veces (cada 3s, max 30s). Antes corría solo al montar y si
      // TaskManager/heartbeat aún no estaba listo, el botón se quedaba
      // gris aunque el FGS estuviera vivo. Al primer true, aplicamos y
      // paramos. Si nunca da true, el flujo normal del toggle manual sigue.
      (async () => {
        let attempt = 0;
        const MAX_ATTEMPTS = 10;
        const DELAY_MS = 3000;
        const tick = async () => {
          try {
            const bg = await import("@/src/gps/backgroundTask");
            const running = await bg.isBackgroundGpsRunning().catch(() => false);
            if (running) {
              const AsyncStorage = (await import("@react-native-async-storage/async-storage")).default;
              const flag = await AsyncStorage.getItem("sentinelx_gps_active");
              const active = flag === JSON.stringify(true) || flag === "true";
              if (active) {
                console.log(`[GPS] Hydrating UI attempt ${attempt + 1}: service alive → restoring green state.`);
                setGpsActive(true);
                gpsActiveRef.current = true;
                return; // éxito — no más reintentos
              } else {
                // Orphan: FGS vivo pero flag false → limpieza (solo primer attempt).
                if (attempt === 0) {
                  console.log("[GPS] Mount: FGS orphan (flag=false) → stopping.");
                  try { await bg.stopBackgroundGps(); } catch (e: any) {
                    console.warn("[GPS] Mount orphan stop failed:", e?.message);
                  }
                }
                return; // orphan manejado, no reintentar
              }
            }
          } catch (e: any) {
            console.warn("[GPS] Hydration attempt skipped:", e?.message);
          }
          attempt++;
          if (attempt < MAX_ATTEMPTS) {
            setTimeout(tick, DELAY_MS);
          }
        };
        tick();
      })();
    }

    const unsub = offlineQueue.subscribe((count, isOnline) => {
      setPending(count);
      setOnline(isOnline);
    });

    // ════════════════════════════════════════════════════════════════
    // AppState listener — GPS RESILIENCE estilo Geotracker + SINGLE NATIVE FGS
    // ════════════════════════════════════════════════════════════════
    let appStateSub: any = null;
    if (Platform.OS !== "web") {
      appStateSub = AppState.addEventListener("change", async (state: string) => {
        // ════════════════════════════════════════════════════════════════
        // ARQUITECTURA SINGLE NATIVE FGS: Manejo de transiciones Foreground/Background
        // ════════════════════════════════════════════════════════════════
        // Iter 70 — FAST PATH (ANTES de todo trabajo lento).
        // Al volver a foreground queremos que el botón "Compartir" vuelva
        // a verde en < 100 ms si el flag persistido dice que debería
        // estarlo. ANTES corría después del bloque de Single-FGS cleanup
        // + isBackgroundGpsRunning() + VoIP checks, acumulando 1-3 s de
        // awaits antes de tocar la UI. Lo subimos al tope.
        if (state === "active") {
          try {
            if (!gpsActiveRef.current) {
              const AS = (await import("@react-native-async-storage/async-storage")).default;
              const flag = await AS.getItem("sentinelx_gps_active");
              const active = flag === JSON.stringify(true) || flag === "true";
              if (active) {
                console.log("[GPS] AppState fast-path (top): flag=true + UI gris → verde.");
                setGpsActive(true);
                gpsActiveRef.current = true;
              }
            }
          } catch { /* defensive — el camino lento corrige si hace falta */ }
        }

        // Iter 48 (Fix Dual-Notif) — En modo Nativo/Híbrido el servicio
        // Kotlin (SentinelxLocationService) es dueño exclusivo del GPS y
        // publica ubicaciones al bridge (`sentinelx_gps_last_from_native`).
        // Arrancar expo-location en foreground causaba DOS notificaciones
        // simultáneas (JS FGS "SentinelX en patrullaje" + Kotlin FGS),
        // confundiendo al guardia. Ahora nos limitamos a DETENER cualquier
        // expo-location residual (sanity check) sin arrancarlo nunca en
        // modo nativo — la UI se alimenta del bridge Kotlin.
        try {
          const useNativeFgs = await isNativeFgsEnabled().catch(() => false);
          if (useNativeFgs) {
            try {
              const isRunning = await Location.hasStartedLocationUpdatesAsync(GPS_BG_TASK).catch(() => false);
              if (isRunning) {
                console.log(`[GPS] Modo Nativo — deteniendo expo-location residual (state=${state}) para evitar Dual-FGS.`);
                await Location.stopLocationUpdatesAsync(GPS_BG_TASK);
              }
            } catch (e) {
              console.warn("[GPS] Error deteniendo expo-location residual:", e);
            }
          }
        } catch (e) {
          console.warn("[GPS] Single FGS transition error:", e);
        }

        // La lógica de recuperación post-VoIP y zombie detection SOLO aplica cuando la app vuelve a 'active'
        if (state !== "active") return;

        // ══════════════════════════════════════════════════════════════
        // FAST PATH antiguo (ahora redundante con el fast-path tope,
        // lo dejamos como fallback por si el usuario volvió con la app
        // en un estado raro. Es idempotente y barato (~5 ms).
        // ══════════════════════════════════════════════════════════════
        try {
          if (!gpsActiveRef.current) {
            const AS = (await import("@react-native-async-storage/async-storage")).default;
            const flag = await AS.getItem("sentinelx_gps_active");
            const active = flag === JSON.stringify(true) || flag === "true";
            if (active) {
              console.log("[GPS] AppState fast-path (post-cleanup): flag=true + UI gris → verde.");
              setGpsActive(true);
              gpsActiveRef.current = true;
            }
          }
        } catch { /* defensive — el camino lento abajo corrige si hace falta */ }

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
            if (endedRecently && gpsActiveRef.current && running && gapMs > 15_000) {
              const rlTime = Date.now() - lastZombieResetAtRef.current;
              if (rlTime >= ZOMBIE_RESET_COOLDOWN_MS) {
                lastZombieResetAtRef.current = Date.now();
                console.log(`[GPS] VoIP end detected (gap=${Math.round(gapMs/1000)}s). Force revive.`);
                await withTimeout(bg.stopBackgroundGps(), 3000, "voip-end-stop").catch(() => {});
                await guardedReviveGps(bg, 3000, "voip-end-start", withTimeout);
              } else {
                console.log(`[GPS] VoIP end detected but rate-limited (${Math.round(rlTime/1000)}s < 300s).`);
              }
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
          const pausedByCall = gpsActiveRef.current && running && gapMs > 45_000;
          const stale = gapMs > 2 * 60_000;
          const timeSinceLastReset = Date.now() - lastZombieResetAtRef.current;
          const canReset = timeSinceLastReset >= ZOMBIE_RESET_COOLDOWN_MS;

          if ((pausedByCall || (running && stale)) && canReset) {
            lastZombieResetAtRef.current = Date.now();
            console.log(`[GPS] Zombie detected (gap=${Math.round(gapMs/1000)}s). Reset (rate-limited 5min).`);
            await withTimeout(bg.stopBackgroundGps(), 3000, "wake-stop").catch(() => {});
            // SIX SIGMA v6 GAP-5 — usar guardedReviveGps para deduplicar.
            await guardedReviveGps(bg, 3000, "wake-start", withTimeout);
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
            // SIX SIGMA F2 — Revive con retry defensivo.
            // ────────────────────────────────
            // Post-VoIP el módem tarda 5-15s en estabilizarse. Un solo
            // timeout de 5s fallaba con alta probabilidad → veneno del
            // flag → watchdog Kotlin ya no revivía. Ahora: T1 con 5s;
            // si falla, espera 3s (handoff LTE/VoLTE) y T2 con 10s.
            // Sólo si AMBOS fallan sincronizamos UI a false.
            const t1Start = Date.now();
            let revived = await guardedReviveGps(bg, 5000, "revive-fgs-1", withTimeout);
            if (!revived) {
              logEvent("REVIVE_FGS_TIMEOUT_1", {
                elapsed_ms: Date.now() - t1Start,
              }).catch(() => {});
            }
            if (!revived) {
              // Esperar 3s a que el módem/GPS terminen de estabilizar
              // antes del segundo intento.
              await new Promise((r) => setTimeout(r, 3000));
              const t2Start = Date.now();
              revived = await guardedReviveGps(bg, 10000, "revive-fgs-2", withTimeout);
              if (!revived) {
                logEvent("REVIVE_FGS_TIMEOUT_2", {
                  elapsed_ms: Date.now() - t2Start,
                }).catch(() => {});
              }
            }
            if (!revived) {
              console.warn("[GPS] FGS no pudo revivir tras 2 intentos. Sincronizando UI a false.");
              setGpsActive(false);
              gpsActiveRef.current = false; // SIX SIGMA v6 — sync inmediata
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

  // ────────── FIN DE TURNO EXACTO (Kotlin auto-stop) ──────────
  // Cuando compartir está activo + hay turno, calculamos el epoch ms del
  // fin del turno y lo escribimos en AsyncStorage con la key que el FGS
  // Kotlin lee. Soporta turnos que cruzan medianoche (22:00-06:00).
  //
  // Al apagar compartir, limpiamos el valor.
  useEffect(() => {
    (async () => {
      if (Platform.OS !== "android") return;
      const { setTurnoEndAt, clearTurnoEndAt } = await import("@/src/gps/nativeGpsBridge");
      if (!gpsActive) {
        await clearTurnoEndAt();
        return;
      }
      // Calcular epoch ms del fin del turno.
      try {
        const t = (turno as any)?.turno;
        const fechaOp = (turno as any)?.fecha_operativa;
        if (!t || !t.hora_fin || !fechaOp) {
          await clearTurnoEndAt();  // sin datos, mejor que nunca expirar
          return;
        }
        const hi = String(t.hora_inicio || "00:00").slice(0, 5);
        const hf = String(t.hora_fin).slice(0, 5);
        const [hfH, hfM] = hf.split(":").map((v) => parseInt(v, 10));
        // fechaOp es YYYY-MM-DD. Construimos ISO local con hora_fin.
        // Si hora_fin <= hora_inicio, el turno cruza medianoche → +1 día.
        const [y, mo, d] = fechaOp.split("-").map((v: string) => parseInt(v, 10));
        const dt = new Date(y, mo - 1, d, hfH || 0, hfM || 0, 0, 0);
        if (hf <= hi) dt.setDate(dt.getDate() + 1);
        // Margen de 5 min para que el guardia pueda cerrar sesión,
        // finalizar bitácora/incidencias y vaciar la cola antes de que el
        // FGS corte. Coincide con el gate de `/gps/on` (hora_fin +5 min).
        const endMs = dt.getTime() + 5 * 60_000;
        if (!Number.isFinite(endMs) || endMs <= 0) {
          await clearTurnoEndAt();
          return;
        }
        await setTurnoEndAt(endMs);
      } catch {
        try {
          const { clearTurnoEndAt } = await import("@/src/gps/nativeGpsBridge");
          await clearTurnoEndAt();
        } catch {}
      }
    })();
  }, [gpsActive, turno?.turno?.nombre, turno?.turno?.hora_inicio, turno?.turno?.hora_fin, turno?.fecha_operativa]);

  // Iter 60 — Factor out del stop GPS. Se llama desde el Alert de
  // confirmación de toggleGps. Además de la lógica original de parada,
  // graba inmediatamente sentinelx_gps_active=false ANTES de los
  // request de red, para que el próximo refresh de /gps/active en el
  // mapa ya no muestre al guardia como compartiendo (defense in depth
  // contra timeouts de red).
  const executeStopGps = async () => {
    // Clear any pending timeout (orphan cleanup ahora que sí vamos a parar)
    if (gpsIntervalRef.current) {
      clearTimeout(gpsIntervalRef.current);
      gpsIntervalRef.current = null;
    }
    setGpsActive(false);
    gpsActiveRef.current = false; // sync inmediata (evita race con AppState listener)
    lastSentRef.current = null;
    firstStaticAtRef.current = null;
    currentRegimeRef.current = "vehicle";
    if (Platform.OS !== "web") {
      try {
        // Iter 60 — Flag inmediato antes de cualquier llamada de red.
        // Esto garantiza que si otra parte del app chequea este flag
        // (ej. hidratación al reabrir), ya ve el estado "apagado" aunque
        // el backend aún no haya recibido el /gps/off.
        await AsyncStorage.setItem("sentinelx_gps_active", JSON.stringify(false));
        // También señalizamos al nativo que debe parar (TTL 60s). Esto
        // garantiza que el FGS Kotlin se detenga en su próximo tick y no
        // siga enviando pings después de que el guardia lo apagó.
        try {
          const { commandNativeShutdown } = await import("@/src/gps/nativeGpsBridge");
          await commandNativeShutdown();
        } catch { /* nativo no disponible, OK */ }

        const bg = await import("@/src/gps/backgroundTask");
        const token = await AsyncStorage.getItem("sentinelx_token");
        const baseUrl = await AsyncStorage.getItem("sentinelx_base_url");
        if (token && baseUrl) {
          // 1) Vaciar cola pendiente con timeout 5s.
          await withTimeout(bg.flushQueue(baseUrl, token), 5000, "off-flush").catch(() => {});

          // 2) DOBLE AVISO en paralelo — /gps/off + ping con regime:"offline".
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

          const anyOk = results.some(
            (r) => r.status === "fulfilled" && (r.value as Response).ok
          );
          if (!anyOk) {
            // Iter 77 — Antes solo se guardaba un flag estático que
            // requería que la app volviera a foreground para reintentar.
            // Si el usuario cerraba la app sin reabrirla, el /gps/off
            // quedaba perdido indefinidamente (caso real: 2 markers
            // persistieron 3h en producción). Ahora encolamos en el
            // offlineQueue que reintenta automáticamente al recuperar
            // red y al cambiar de AppState, sin requerir pantalla
            // específica. Mantenemos también el flag como doble seguro.
            await AsyncStorage.setItem("sentinelx_pending_off", "1").catch(() => {});
            try {
              const { offlineQueue } = await import("@/src/utils/offlineQueue");
              await offlineQueue.enqueue("/gps/off", {});
              // Ping offline también por doble aviso.
              await offlineQueue.enqueue("/gps/ping", {
                regime: "offline", lat: 0, lng: 0, precision: 0, velocidad: 0,
              });
            } catch {}
          } else {
            await AsyncStorage.removeItem("sentinelx_pending_off").catch(() => {});
          }
        }
        // 3) Apagar motores nativos con timeout 3s.
        await withTimeout(bg.stopBackgroundGps(), 3000, "off-stop").catch(() => {});
        await withTimeout(bg.stopGpsWatchdog(), 3000, "off-stop-wd").catch(() => {});
      } catch {}
    }
  };

  // ─────────────────────────────────────────────────────────────────
  // Iter 72 — Auto-stop JS cuando se cumple hora_fin del turno.
  //
  // Complementa (no reemplaza) al bridge Kotlin `turnoYaTermino()` que
  // vive en el FGS. La ventaja de hacerlo también en JS:
  //   • Funciona SIN rebuild de APK (se actualiza con Expo publish).
  //   • Si el usuario ya tiene la app abierta, el stop es inmediato.
  //   • Cubre el escenario donde JS está vivo pero el FGS no leyó el
  //     flag turnoEndAt a tiempo.
  //
  // Idempotente: si Kotlin detuvo primero, `executeStopGps` ya grabó
  // gpsActive=false y este chequeo ve !gpsActive → no hace nada.
  //
  // Limitaciones honestas (para no mentir en finish):
  //   - setInterval se PAUSA cuando la app está en background. Si el
  //     turno termina mientras la app está suspendida, el auto-stop JS
  //     corre al volver a foreground. Mientras tanto, el Kotlin FGS
  //     (si el user tiene la build nueva) o el backend (que seguirá
  //     recibiendo pings pero ya sabrá que el turno terminó) son el
  //     safety net.
  //   - También hacemos un chequeo manual en el listener de AppState
  //     "active" para reducir la ventana ciega.
  // ─────────────────────────────────────────────────────────────────
  const executeStopGpsRef = useRef(executeStopGps);
  useEffect(() => {
    executeStopGpsRef.current = executeStopGps;
  });

  useEffect(() => {
    if (!gpsActive) return;
    const t = (turno as any)?.turno;
    const fechaOp = (turno as any)?.fecha_operativa;
    if (!t || !t.hora_fin || !fechaOp) return;
    let endMs = 0;
    try {
      const hi = String(t.hora_inicio || "00:00").slice(0, 5);
      const hf = String(t.hora_fin).slice(0, 5);
      const [hfH, hfM] = hf.split(":").map((v: string) => parseInt(v, 10));
      const [y, mo, d] = String(fechaOp).split("-").map((v: string) => parseInt(v, 10));
      const dt = new Date(y, mo - 1, d, hfH || 0, hfM || 0, 0, 0);
      if (hf <= hi) dt.setDate(dt.getDate() + 1);
        // Iter 78 — Gracia reducida de 30 → 5 min.
        // Tras los 5 min, si no hay turno programado próximo, el sistema
        // también auto-cierra sesión del guardia (bitácora "Cerrada por
        // sistema"). Si hay próximo turno, solo apaga GPS y muestra la
        // pantalla "Turno finalizado — próximo turno…".
        endMs = dt.getTime() + 5 * 60_000;
      if (!Number.isFinite(endMs) || endMs <= 0) return;
    } catch {
      return;
    }

    let stopped = false;
    const check = async () => {
      if (stopped) return;
      if (Date.now() < endMs) return;
      stopped = true;
      try {
        await executeStopGpsRef.current();
        // Iter 78 — Marcamos el flag y refrescamos turno.
        setTurnoAcaboDeFinalizar(true);
        await loadTurno();
        // Si el backend confirma que NO hay próximo turno programado,
        // el sistema cierra sesión automáticamente (bitácora "cierre
        // por sistema"). Si sí hay próximo turno, la sesión queda
        // abierta para que el guardia pueda reactivar cuando arranque.
        try {
          // Pequeña pausa para que loadTurno() termine de persistir.
          await new Promise((r) => setTimeout(r, 500));
          const prox = (turno as any)?.proximo_turno;
          if (!prox) {
            console.log("[AUTO-LOGOUT] Sin próximo turno → cerrando sesión por sistema");
            try {
              await api.postOp("/auth/field-logout?origen=sistema", {});
            } catch (e) {
              console.warn("[AUTO-LOGOUT] field-logout falló:", e);
            }
            try { await logoutRef.current(); } catch {}
          } else {
            console.log("[AUTO-LOGOUT] Hay próximo turno — sesión queda abierta");
          }
        } catch (e: any) {
          console.warn("[AUTO-LOGOUT] evaluación próximo turno falló:", e?.message);
        }
      } catch (e: any) {
        console.warn("[GPS] auto-stop fin-de-turno falló:", e?.message);
      }
    };

    // Chequeo inmediato (cubre el caso: usuario abre app ya con turno vencido).
    void check();
    // Mientras está en foreground: tick cada 30s para reaccionar en ≤30s.
    const id = setInterval(check, 30_000);
    // Tick extra al volver de background — cubre el gap del setInterval pausado.
    const appSub = AppState.addEventListener("change", (s) => {
      if (s === "active") void check();
    });

    return () => {
      stopped = true;
      clearInterval(id);
      appSub.remove();
    };
  }, [
    gpsActive,
    turno?.turno?.nombre,
    turno?.turno?.hora_inicio,
    turno?.turno?.hora_fin,
    turno?.fecha_operativa,
  ]);

  // GPS tracking toggle — ADAPTIVE rate based on movement regime:
  //   • Vehicle (≥6 km/h): ping every 7 s          (range 5–10 s)
  //   • On foot (moved ≥10 m, <6 km/h): every 22 s (range 15–30 s)
  //   • Static (<10 m since last upload): pause uploads; heartbeat every 5 min
  // We sample location every ~5 s (cheap, foreground) and decide per tick.
  const toggleGps = async () => {
    if (gpsActive) {
      // Iter 60 — Confirmación antes de detener. Evita stops accidentales
      // por mal toque. La notificación de "Tracking activo" + el borde
      // verde solo deben apagarse al cierre de turno o decisión explícita
      // del guardia. Si fue por error, Cancelar restaura todo sin efecto.
      Alert.alert(
        "Dejar de compartir ubicación",
        "¿Querés detener el tracking? Hacelo solo al cerrar tu turno o si activaste por error.",
        [
          { text: "Cancelar", style: "cancel" },
          {
            text: "Sí, detener",
            style: "destructive",
            onPress: () => { executeStopGps(); },
          },
        ]
      );
      return;
    }

    // Iter 60 — Orphan timeout cleanup solo en path de start (no afecta
    // el tracking activo si el usuario cancela el modal de stop).
    if (gpsIntervalRef.current) {
      clearTimeout(gpsIntervalRef.current);
      gpsIntervalRef.current = null;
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
            // Iter 68 — Avisar al server ANTES de empezar a pingear.
            // Setea el flag autoritativo gps_sharing=true. Sin esto,
            // si el guardia había hecho "off" antes, el server seguiría
            // ocultándolo en el mapa aunque llegaran pings.
            //
            // Iter 70 — El backend ahora rechaza con HTTP 400 si el
            // guardia intenta activar compartir FUERA de la franja
            // horaria de su turno (ventana [hora_inicio - 15min,
            // hora_fin + 30min]). En ese caso mostramos el mensaje
            // humano que viene del backend ("Tu turno inicia a las
            // 06:00. Faltan 45 min.") y ABORTAMOS la activación —
            // no queremos que el FGS arranque a pingear si el
            // backend lo va a ocultar.
            try {
              const r = await api.gpsOn();
              if (!r.ok) {
                Alert.alert(
                  "No se puede compartir aún",
                  r.error || "Tu turno no está dentro de la franja horaria permitida.",
                );
                return;  // no arrancar el tick ni el FGS
              }
            } catch (e: any) {
              Alert.alert(
                "Error de red",
                "No pude conectar con el servidor. Verificá tu conexión e intentá de nuevo.",
              );
              return;
            }
            // Movement thresholds — cadencias adaptativas por régimen
            const VEHICLE_SPEED_MS = 1.67;        // 6 km/h
            const PEDESTRIAN_DIST_M = 7;          // peatón: >=7 m considerado movimiento
            const VEHICLE_DELAY_MS = 5_000;       // vehículo: cadencia 5 s
            const PEDESTRIAN_DELAY_MS = 10_000;   // peatón: cadencia 10 s
            const STATIC_INIT_MS = 30_000;        // estático inicial (0-5 min)
            const STATIC_MID_MS = 60_000;         // 5-30 min estático
            const STATIC_HB_MS = 5 * 60_000;      // >30 min: heartbeat 5 min
            const STATIC_ESCALATE_1_MS = 5 * 60_000;   // umbral 1 → 60 s
            const STATIC_ESCALATE_2_MS = 30 * 60_000;  // umbral 2 → heartbeat
            const ERROR_BACKOFF_MS = 30_000;
            
            // -------- GPS DRIFT MITIGATION (Six Sigma, defense-in-depth) --------
            const GPS_MAX_ACCURACY_M = 30;        // Filtro A
            const GPS_MAX_VEHICLE_KMH = 160;      // Filtro B - régimen vehículo

            const tick = async () => {
              // Loop terminator: nulled ref = user toggled OFF.
              if (!gpsIntervalRef.current) return;
              let nextDelay = STATIC_INIT_MS;
              try {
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
                
                const headingRaw = loc.coords.heading != null && loc.coords.heading >= 0 ? loc.coords.heading : null;
                const altitude = loc.coords.altitude ?? null;
                const altitudeAccuracy = loc.coords.altitudeAccuracy ?? null;
                const mocked = (loc as any).mocked === true; // Android-only
                const provider = Platform.OS === "ios" ? "ios-corelocation" : "android-fused";
                const now = Date.now();
                const last = lastSentRef.current;
                const dist = last ? haversineMeters({ lat: last.lat, lng: last.lng }, { lat, lng }) : Infinity;

                // -------- DERIVED HEADING (heading_source = "derived") -----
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
                if (accuracy > GPS_MAX_ACCURACY_M) {
                  nextDelay = STATIC_INIT_MS;
                  if (gpsIntervalRef.current) gpsIntervalRef.current = setTimeout(tick, nextDelay);
                  return;
                }

                // -------- CAPA 2B: Filtro de VELOCIDAD REALISTA -------------
                if (last) {
                  const dtSec = Math.max(0.5, (now - last.t) / 1000);
                  const impliedKmH = (dist / 1000) / (dtSec / 3600);
                  if (impliedKmH > GPS_MAX_VEHICLE_KMH) {
                    nextDelay = STATIC_INIT_MS;
                    if (gpsIntervalRef.current) gpsIntervalRef.current = setTimeout(tick, nextDelay);
                    return;
                  }
                }

                let regime: "vehicle" | "pedestrian" | "static" | "static_heartbeat" = "static";
                let shouldSend = false;
                let staticGap = STATIC_INIT_MS;

                const inStatic = firstStaticAtRef.current != null;
                const lastAcc = last?.acc ?? Infinity;
                const antiDrift = inStatic && (accuracy > 25 || dist <= Math.max(lastAcc, accuracy));

                if (!last) {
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

                currentRegimeRef.current = regime;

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
                    if ((res as any).code === "GPS_LIMIT_REACHED") {
                      logEvent("FG_TICK_403_TOLERATED", {
                        source: "fg_tick_ping",
                        regime,
                        gap_since_lastsent_ms: last ? now - last.t : null,
                      }).catch(() => {});
                      if (gpsIntervalRef.current) {
                        gpsIntervalRef.current = setTimeout(tick, ERROR_BACKOFF_MS);
                      }
                      return;
                    }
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

              if (gpsIntervalRef.current) {
                gpsIntervalRef.current = setTimeout(tick, nextDelay);
              }
            };

            // Sentinel value so the first tick's race-check passes and the
            // toggleGps OFF branch can recognise an active loop.
            gpsIntervalRef.current = setTimeout(() => {}, 0);
            setGpsActive(true);
            gpsActiveRef.current = true; // SIX SIGMA v6 — sync inmediata
            
            // Kick off the loop immediately (first ping ASAP).
            tick();

            // ============================================================
            // BACKGROUND GPS — funciona con app cerrada y pantalla bloqueada.
            // ============================================================
            if (Platform.OS !== "web") {
              (async () => {
                try {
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
                    // ✅ POKA-YOKE: Retornamos aquí, pero el loop de foreground (`tick`)
                    // SIGUE CORRIENDO. Esto es degradación elegante intencional: el GPS
                    // funciona mientras la app está abierta, aunque no en background.
                    return;
                  }

                  try {
                    await startBackgroundGps();
                    await startGpsWatchdog();
                  } catch (e: any) {
                    Alert.alert("GPS background falló", String(e?.message || e));
                    return;
                  }

                  if (Platform.OS === "android") {
                    // SX — Un prompt ÚNICO por install (salvo forced-by-kill).
                    // Antes usábamos throttle 12h → molestaba al usuario que
                    // veía el Alert cada día. Ahora: si ya se mostró y aceptó/
                    // descartó, nunca más vuelve a aparecer — a menos que el
                    // sistema haya matado el proceso recientemente (en cuyo
                    // caso es info útil mostrar el prompt otra vez).
                    const BATT_ASKED_KEY = "sentinelx_batt_opt_asked_once";
                    const alreadyAsked = (await AsyncStorage.getItem(BATT_ASKED_KEY)) === "1";
                    
                    let forcedByKill = false;
                    if (alreadyAsked) {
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
                    }

                    const promptNow = !alreadyAsked || forcedByKill;
                    if (promptNow) {
                      await AsyncStorage.setItem(BATT_ASKED_KEY, "1");
                      if (!forcedByKill) {
                        logEvent("BATTERY_OPT_PROMPT_SHOWN", { reason: "first_time" }).catch(() => {});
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
                                const oem = await import("@/src/gps/oemBatteryHelper");
                                const opened = await oem.openBatteryOptimizationSettings();
                                logEvent("BATTERY_OPT_SETTINGS_OPENED", { opened, brand: oem.getOemBrand() }).catch(() => {});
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
                      logEvent("BATTERY_OPT_PROMPT_SKIPPED", { already_asked: true }).catch(() => {});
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
  
  const showProduccion = !!puesto?.reporta_produccion;
  const showMortandad = !!puesto?.reporta_mortandad;
  const showRondinQr = !!puesto?.realiza_rondin;

  return (
    <View style={styles.container} testID="guard-screen">
      <NetStatusBar pending={pending} online={online} />
      {/* SX — PermissionGuideBanner + /oem-setup removidos por pedido del
          usuario. Los permisos se piden de forma nativa estándar en el
          momento que se activa Compartir ubicación (Android los pregunta
          una sola vez por install; después hay que ir a Ajustes manualmente). */}
      <AuthExpiredBanner />

      {/* Iter 48 (Fix E) — Banner con estado REAL del pipeline nativo. */}
      <GpsHealthBanner gpsActive={gpsActive} onToggleGps={toggleGps} />

      <View style={{ flex: 1 }}>
        {loading ? (
          <ActivityIndicator color={colors.tactical.telemetry} style={{ marginTop: 60 }} />
        ) : tab === "home" ? (
          <HomeTab
            turno={turno}
            gpsActive={gpsActive}
            onToggleGps={toggleGps}
            confirmPanic={confirmPanic}
            setConfirmPanic={setConfirmPanic}
            turnoAcaboDeFinalizar={turnoAcaboDeFinalizar}
            onReloadTurno={loadTurno}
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
        hasAsignacion={!!turno?.asignacion}
      />
    </View>
  );
}

// ============== Bottom Tabs ==============
function BottomTabs({ tab, setTab, showRondin, showProduccion, showMortandad, hasAsignacion }: any) {
  // Las tabs operativas (bitácora / incidencias / rondines / producción /
  // mortandad) solo se muestran cuando el guardia tiene una asignación
  // vigente para la fecha+hora actual. El backend evalúa esto en
  // /oficial/turno-actual respetando hora_inicio/hora_fin del turno;
  // acá seguimos ese contrato para no mostrar pestañas que, de todas
  // formas, el backend rechazaría con 400 ("Sin asignación activa").
  const items: any[] = [
    { key: "home", label: "Inicio", icon: Home, enabled: true },
    { key: "bitacora", label: "Bitácora", icon: ClipboardList, enabled: !!hasAsignacion },
    { key: "incidencias", label: "Incidencia", icon: AlertTriangle, enabled: !!hasAsignacion },
    { key: "rondines", label: "Rondín", icon: QrCode, enabled: !!hasAsignacion && !!showRondin },
    { key: "produccion", label: "Producción", icon: Egg, enabled: !!hasAsignacion && !!showProduccion },
    { key: "mortandad", label: "Mortandad", icon: Skull, enabled: !!hasAsignacion && !!showMortandad },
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

// =============== Net status bar ===============
function NetStatusBar({ pending, online }: { pending: number; online: boolean }) {
  if (online && pending === 0) return null;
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
  confirmPanic,
  setConfirmPanic,
  turnoAcaboDeFinalizar,
  onReloadTurno,
}: {
  turno: Turno | null;
  gpsActive: boolean;
  onToggleGps: () => void;
  confirmPanic: boolean;
  setConfirmPanic: (v: boolean) => void;
  turnoAcaboDeFinalizar: boolean;
  onReloadTurno: () => void;
}) {
  const [sendingPanic, setSendingPanic] = useState(false);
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
    // Iter 73 — Variante "Turno finalizado" cuando el guardia terminó
    // recién su turno. Mostramos la variante si:
    //   • Detectamos la transición dentro de esta sesión (flag), o
    //   • El backend nos manda `proximo_turno` (significa que hay siguiente
    //     turno programado → el guardia está activo pero entre turnos,
    //     no en estado "sin asignación").
    const hasProxTurno = !!turno?.proximo_turno;
    if (turnoAcaboDeFinalizar || hasProxTurno) {
      const px = turno?.proximo_turno;
      const pxFechaIso = px?.fecha ? formatIsoDate(px.fecha) : null;
      const pxTurnoLabel = px?.turno
        ? `${px.turno.nombre || "Turno"} · ${px.turno.hora_inicio || "--:--"}–${px.turno.hora_fin || "--:--"}`
        : null;
      const pxObjetivo = px?.objetivo?.nombre;
      const pxCliente = px?.cliente?.nombre;
      return (
        <ScrollView contentContainerStyle={styles.tabContent}>
          <View style={styles.alertCard}>
            <CheckCircle2 size={32} color={colors.tactical.safe} />
            <Text style={styles.alertTitle}>Turno finalizado</Text>
            <Text style={styles.alertText}>
              Tu turno operativo terminó. La compartición de ubicación se
              detuvo automáticamente.
            </Text>
          </View>

          {px ? (
            <View style={[styles.shiftCard, { padding: 12, gap: 6 }]}>
              <View style={{ flexDirection: "row", alignItems: "center", marginBottom: 4 }}>
                <Clock size={16} color={colors.tactical.telemetry} />
                <Text style={[styles.heroLabel, { marginLeft: 8 }]}>PRÓXIMO TURNO</Text>
              </View>
              <Text style={[styles.heroValue, { fontSize: 16 }]}>
                {pxFechaIso || "Fecha por confirmar"}
              </Text>
              {pxTurnoLabel && (
                <Text style={styles.shiftValue}>{pxTurnoLabel}</Text>
              )}
              {(pxObjetivo || pxCliente) && (
                <Text style={styles.heroSmall}>
                  {pxObjetivo || "—"}
                  {pxCliente ? ` · ${pxCliente}` : ""}
                </Text>
              )}
            </View>
          ) : (
            <View style={[styles.shiftCard, { padding: 12 }]}>
              <Text style={styles.alertText}>
                No tienes un próximo turno programado. Contacta a tu
                supervisor para confirmar tu siguiente asignación.
              </Text>
            </View>
          )}

          <TouchableOpacity
            style={[styles.submitBtn, { marginTop: 12 }]}
            onPress={() => onReloadTurno()}
          >
            <Text style={styles.submitText}>Actualizar</Text>
          </TouchableOpacity>
        </ScrollView>
      );
    }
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
        <Text style={styles.heroSmall}>
          {(() => {
            const tipo = turno.objetivo?.tipo || " ";
            const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(tipo);
            const cliente = turno.cliente?.nombre || "—";
            return isUuid || !tipo ? cliente : cliente + " · " + tipo;
          })()}
        </Text>
      </View>

      {(turno.turno || turno.puesto || turno.relevo) ? (
        <View style={[styles.shiftCard, { padding: 10, gap: 0 }]}>
          <View style={{ flexDirection: "row", alignItems: "center", paddingVertical: 3 }}>
            <Clock size={14} color={colors.tactical.telemetry} />
            <Text style={[styles.shiftLabel, { width: 60, marginLeft: 8 }]}>TURNO</Text>
            <Text style={[styles.shiftValue, { flex: 1 }]} numberOfLines={1}>
              {turno.turno
                ? `${turno.turno.nombre} · ${turno.turno.hora_inicio}–${turno.turno.hora_fin}`
                : "—"}
            </Text>
          </View>
          <View style={{ flexDirection: "row", alignItems: "center", paddingVertical: 3 }}>
            <MapPin size={14} color={colors.tactical.telemetry} />
            <Text style={[styles.shiftLabel, { width: 60, marginLeft: 8 }]}>PUESTO</Text>
            <Text style={[styles.shiftValue, { flex: 1, fontWeight: "700" }]} numberOfLines={1}>
              {turno.puesto?.nombre || "—"}
            </Text>
          </View>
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

      <TouchableOpacity
        style={[styles.gpsToggle, gpsActive && { backgroundColor: colors.tactical.safe + "20", borderColor: colors.tactical.safe }]}
        onPress={onToggleGps}
        testID="gps-toggle"
      >
        <MapPin size={20} color={gpsActive ? colors.tactical.safe : colors.text.secondary} />
        <View style={{ flex: 1 }}>
          <Text style={styles.gpsToggleTitle}>{gpsActive ? "Ubicación COMPARTIENDO" : "Compartir ubicación"}</Text>
          <Text style={styles.gpsToggleSub}>{gpsActive ? "Enviando cada 30s · Toque para detener" : "Solo durante turno activo · Consentimiento requerido"}</Text>
        </View>
      </TouchableOpacity>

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

      <Modal visible={confirmPanic} transparent animationType="fade" onRequestClose={() => { if (!sendingPanic) setConfirmPanic(false); }}>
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
              <Text style={styles.entryMeta}>{formatDateTime(it.created_at, tz)}{it.galera ? ` · Galera ${it.galera}` : " "}</Text>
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
  // Iter 56.2 — Guardamos PickedPhoto (uri local) para subir binario a S3.
  // Fallback a base64 solo si hay offline o el bucket falla.
  const [data, setData] = useState<Record<string, any>>({});
  const [photo, setPhoto] = useState<null | import("./guard/shared").PickedPhoto>(null);
  const [submitting, setSubmitting] = useState(false);

  const pickPhoto = async () => {
    const p = await pickFromCameraOrGallery({ includeBase64: !offlineQueue.isOnline() });
    if (p) setPhoto(p);
  };

  const submit = async () => {
    setSubmitting(true);
    // Iter 70 — client_id idempotencia end-to-end (ver BitacoraTab).
    // Si POST online se confirma pero la respuesta se pierde, el
    // reintento por la cola usa el mismo client_id y el backend hace
    // dedup. Aplica a producción / mortandad / cualquier path soportado.
    const body: any = { ...data, client_id: newClientId() };
    if (allowPhoto && photo) {
      if (offlineQueue.isOnline()) {
        try {
          const { uploadPhotoToKey } = await import("@/src/utils/upload");
          // QuickForm no tiene asignación directa en scope; el backend la
          // deriva del turno activo del guardia, así que mandamos context
          // mínimo. El `foto_id` desambigua por timestamp.
          const r = await uploadPhotoToKey(photo.uri, "generic", {
            foto_id: `evidencia-${Date.now()}`,
          }).catch(() => null);
          if (r?.key) body.evidencia_key = r.key;
          else if (photo.base64) body.evidencia_base64 = photo.base64;
        } catch {
          if (photo.base64) body.evidencia_base64 = photo.base64;
        }
      } else if (photo.base64) {
        body.evidencia_base64 = photo.base64;
      }
    }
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
          <TouchableOpacity onPress={onClose}> <X size={22} color={colors.text.secondary} /> </TouchableOpacity>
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
              <Text style={styles.actionPillText}>{photo ? "Foto adjunta" : "Adjuntar foto"}</Text>
            </TouchableOpacity>
          )}
          {allowPhoto && photo ? <Image source={{ uri: photo.uri }} style={styles.previewPhoto} /> : null}
          <TouchableOpacity style={[styles.submitBtn, submitting && { opacity: 0.5 }]} onPress={submit} disabled={submitting} testID="numeric-submit">
            {submitting ? <ActivityIndicator color={colors.bg.obsidian} /> : <Text style={styles.submitText}>Guardar</Text>}
          </TouchableOpacity>
        </ScrollView>
      </View>
    </KeyboardAvoidingView>
  );
}

// ══════════════════════════════════════════════════════════════════════
// Iter 48 (Fix E) — Banner de estado REAL del pipeline nativo Kotlin.
// Sustituye al viejo banner "Ubicación compartiéndose en tiempo real"
// que mentía cuando el servicio nativo estaba muerto.
// ══════════════════════════════════════════════════════════════════════
function GpsHealthBanner({ gpsActive, onToggleGps }: { gpsActive: boolean; onToggleGps: () => void }) {
  const health = useNativeGpsHealth();
  const router = useRouter();

  // Si el guardia no ha activado GPS (no tiene turno), no mostramos nada.
  if (!gpsActive) return null;

  // En modo "js" o iOS, degradamos al banner clásico verde.
  if (health.state === "disabled") {
    return (
      <View style={styles.gpsBar} testID="gps-active-banner">
        <MapPin size={14} color={colors.tactical.safe} />
        <Text style={styles.gpsBarText}>Ubicación compartiéndose en tiempo real</Text>
        <TouchableOpacity onPress={onToggleGps} style={{ marginLeft: "auto" }}>
          <ShieldOff size={16} color={colors.tactical.warning} />
        </TouchableOpacity>
      </View>
    );
  }

  // Modo Android nativo/híbrido — usamos el estado real del hook.
  const bgOpacity = "22"; // ~13% alpha en hex
  const isDown = health.state === "down" || health.state === "stale";

  return (
    <TouchableOpacity
      activeOpacity={0.8}
      onPress={() => {
        if (isDown) router.push("/gps-diagnostics" as any);
      }}
      style={[styles.gpsBar, { backgroundColor: `${health.color}${bgOpacity}`, borderLeftColor: health.color, borderLeftWidth: 3 }]}
      testID="gps-health-banner"
    >
      <Text style={{ fontSize: 14, marginRight: 6 }}>{health.emoji}</Text>
      <Text style={[styles.gpsBarText, { color: health.color, flex: 1 }]} numberOfLines={2}>
        {health.msg}
      </Text>
      <TouchableOpacity onPress={onToggleGps} style={{ marginLeft: 8 }}>
        <ShieldOff size={16} color={colors.tactical.warning} />
      </TouchableOpacity>
    </TouchableOpacity>
  );
}


