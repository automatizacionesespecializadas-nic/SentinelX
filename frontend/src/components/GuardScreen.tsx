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
// base64 (no data: prefix) using the activity preset (~800 px, 55% quality).
async function resizeRawBase64(raw: string): Promise<string> {
  const dataUri = await resizeBase64(raw, "activity");
  const i = dataUri.indexOf(",");
  return i >= 0 ? dataUri.slice(i + 1) : raw;
}

// ══════════════════════════════════════════════════════════════════════════
// PERMISSION GUIDE BANNER — Guía visual no intrusiva (Six Sigma Poka-yoke)
// ══════════════════════════════════════════════════════════════════════════
function PermissionGuideBanner() {
  const [showBanner, setShowBanner] = useState(false);
  const [message, setMessage] = useState("Configuración pendiente para turnos largos.");

  useEffect(() => {
    if (Platform.OS !== "android") return;
    (async () => {
      try {
        const bgPerm = await Location.getBackgroundPermissionsAsync();
        const hasBgPerm = bgPerm.status === "granted";
        const battOptOk = await AsyncStorage.getItem("sentinelx_battery_opt_ok");
        
        if (!hasBgPerm || battOptOk !== "1") {
          const deviceBrand = Device.brand || "Android";
          const deviceModel = Device.modelName || Device.model || "dispositivo";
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
        onPress={async () => {
          try {
            const oem = await import("@/src/gps/oemBatteryHelper");
            const opened = await oem.openBatteryOptimizationSettings();
            if (!opened) {
              Linking.openSettings();
            }
            const bgPerm = await Location.getBackgroundPermissionsAsync();
            if (bgPerm.status !== "granted") {
              await Location.requestBackgroundPermissionsAsync();
            }
            setShowBanner(false);
          } catch (e) {
            Linking.openSettings();
          }
        }}
      >
        <Text style={{ color: colors.bg.obsidian, fontWeight: "700", fontSize: 12 }}>
          Abrir Ajustes
        </Text>
      </TouchableOpacity>
      
      <TouchableOpacity onPress={() => setShowBanner(false)} style={{ marginLeft: spacing.sm, padding: 4 }}>
        <X size={16} color={colors.text.muted} />
      </TouchableOpacity>
    </View>
  );
}

// ══════════════════════════════════════════════════════════════════════════
// PROMESA CON TIMEOUT DURO (Defensa profunda anti-deadlock)
// ══════════════════════════════════════════════════════════════════════════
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

const ZOMBIE_RESET_COOLDOWN_MS = 5 * 60_000;

export default function GuardScreen() {
  const [tab, setTab] = useState<"home" | "bitacora" | "incidencias" | "rondines" | "produccion" | "mortandad">("home");
  const [turno, setTurno] = useState<Turno | null>(null);
  const [loading, setLoading] = useState(true);
  const [pending, setPending] = useState(0);
  const [online, setOnline] = useState(true);
  const [gpsActive, setGpsActive] = useState(false);

  const gpsActiveRef = useRef(false);
  const lastZombieResetAtRef = useRef<number>(0);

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

  useDiagnosticsSession(true);

  useEffect(() => {
    (async () => {
      try {
        const AsyncStorage = (await import("@react-native-async-storage/async-storage")).default;
        await AsyncStorage.setItem("sentinelx_gps_active", JSON.stringify(gpsActive));
      } catch { /* defensive */ }
    })();
  }, [gpsActive]);

  const [confirmPanic, setConfirmPanic] = useState(false);
  const gpsIntervalRef = useRef<any>(null);
  const lastSentRef = useRef<{ lat: number; lng: number; t: number; acc: number } | null>(null);
  const firstStaticAtRef = useRef<number | null>(null);
  const currentRegimeRef = useRef<"vehicle" | "pedestrian" | "static" | "static_heartbeat">("vehicle");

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

  const loadTurno = useCallback(async () => {
    setLoading(true);
    try {
      const res = await withTimeout(api.turnoActual(), 6000, "load-turno");
      if (res.ok) setTurno(res.data);
    } catch (e) {
      console.warn('[GuardScreen] loadTurno timeout:', e?.message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadTurno();

    if (Platform.OS !== "web") {
      (async () => {
        try {
          const bg = await import("@/src/gps/backgroundTask");
          const running = await bg.isBackgroundGpsRunning().catch(() => false);
          if (!running) return;
          const AsyncStorage = (await import("@react-native-async-storage/async-storage")).default;
          const flag = await AsyncStorage.getItem("sentinelx_gps_active");
          const active = flag === JSON.stringify(true) || flag === "true";
          if (active) {
            console.log("[GPS] Hydrating UI: service alive → restoring green state.");
            setGpsActive(true);
            gpsActiveRef.current = true;
          } else {
            console.log("[GPS] Mount: FGS orphan (flag=false) → stopping.");
            try { await bg.stopBackgroundGps(); } catch (e: any) { console.warn("[GPS] Mount orphan stop failed:", e?.message); }
          }
        } catch (e: any) { console.warn("[GPS] Hydration skipped:", e?.message); }
      })();
    }

    const unsub = offlineQueue.subscribe((count, isOnline) => {
      setPending(count);
      setOnline(isOnline);
    });

    let appStateSub: any = null;
    if (Platform.OS !== "web") {
      appStateSub = AppState.addEventListener("change", async (state: string) => {
        try {
          const useNativeFgs = await isNativeFgsEnabled().catch(() => false);
          if (useNativeFgs) {
            if (state === "active") {
              try { await Location.startLocationUpdatesAsync(GPS_BG_TASK, bgConfig(Location.Accuracy.High, 5000, 5)); } catch (e) { console.warn("[GPS] Error iniciando expo-location en foreground:", e); }
            } else {
              try {
                const isRunning = await Location.hasStartedLocationUpdatesAsync(GPS_BG_TASK).catch(() => false);
                if (isRunning) await Location.stopLocationUpdatesAsync(GPS_BG_TASK);
              } catch (e) { console.warn("[GPS] Error deteniendo expo-location en background:", e); }
            }
          }
        } catch (e) { console.warn("[GPS] Single FGS transition error:", e); }

        if (state !== "active") return;

        try {
          const AsyncStorage = (await import("@react-native-async-storage/async-storage")).default;
          const bg = await import("@/src/gps/backgroundTask");

          try {
            const pendingOff = await AsyncStorage.getItem("sentinelx_pending_off");
            if (pendingOff === "1") {
              const offToken = await AsyncStorage.getItem("sentinelx_token");
              const offBaseUrl = await AsyncStorage.getItem("sentinelx_base_url");
              if (offToken && offBaseUrl) {
                const offHeaders = { "Content-Type": "application/json", Authorization: `Bearer ${offToken}` };
                const offRes = await Promise.allSettled([
                  withTimeout(fetch(`${offBaseUrl}/api/v1/gps/off`, { method: "POST", headers: offHeaders }), 8000, "off-retry-marker"),
                  withTimeout(fetch(`${offBaseUrl}/api/v1/gps/ping`, { method: "POST", headers: offHeaders, body: JSON.stringify({ regime: "offline", lat: 0, lng: 0, precision: 0, velocidad: 0 }) }), 8000, "off-retry-ping")
                ]);
                if (offRes.some((r) => r.status === "fulfilled" && (r.value as Response).ok)) {
                  await AsyncStorage.removeItem("sentinelx_pending_off").catch(() => {});
                }
              }
            }
          } catch { /* defensive */ }

          const running = await bg.isBackgroundGpsRunning();
          let lastOk = 0;
          try {
            const rawLastOk = await withTimeout(AsyncStorage.getItem("sentinelx_gps_bg_lastOk"), 1500, "read-lastok");
            lastOk = parseInt(rawLastOk || "0", 10);
          } catch (e: any) { console.warn("[GuardScreen] AsyncStorage lastOk timeout:", e?.message); }

          const gapMs = Date.now() - lastOk;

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
              }
            }
          } catch (e: any) { console.warn("[GPS] voip check failed:", e?.message); }

          const pausedByCall = gpsActiveRef.current && running && gapMs > 45_000;
          const stale = gapMs > 2 * 60_000;
          const timeSinceLastReset = Date.now() - lastZombieResetAtRef.current;
          const canReset = timeSinceLastReset >= ZOMBIE_RESET_COOLDOWN_MS;

          if ((pausedByCall || (running && stale)) && canReset) {
            lastZombieResetAtRef.current = Date.now();
            console.log(`[GPS] Zombie detected (gap=${Math.round(gapMs/1000)}s). Reset (rate-limited 5min).`);
            await withTimeout(bg.stopBackgroundGps(), 3000, "wake-stop").catch(() => {});
            await guardedReviveGps(bg, 3000, "wake-start", withTimeout);
          }

          if (!gpsActiveRef.current && running) {
            try {
              const rawFlag = await AsyncStorage.getItem("sentinelx_gps_active");
              if (rawFlag === JSON.stringify(true) || rawFlag === "true") {
                console.log("[GPS] AppState: FGS alive + flag=true → hydrating UI to green.");
                setGpsActive(true);
                gpsActiveRef.current = true;
              } else {
                console.log("[GPS] AppState: FGS zombie (flag=false) → stopping.");
                await withTimeout(bg.stopBackgroundGps(), 3000, "orphan-stop").catch(() => {});
              }
            } catch (e: any) { console.warn("[GPS] AppState symmetric branch failed:", e?.message); }
          } else if (gpsActiveRef.current && !running) {
            console.log("[GPS] FGS muerto detectado. Intentando revivir post-VoIP...");
            const t1Start = Date.now();
            let revived = await guardedReviveGps(bg, 5000, "revive-fgs-1", withTimeout);
            if (!revived) {
              logEvent("REVIVE_FGS_TIMEOUT_1", { elapsed_ms: Date.now() - t1Start }).catch(() => {});
              await new Promise((r) => setTimeout(r, 3000));
              const t2Start = Date.now();
              revived = await guardedReviveGps(bg, 10000, "revive-fgs-2", withTimeout);
              if (!revived) logEvent("REVIVE_FGS_TIMEOUT_2", { elapsed_ms: Date.now() - t2Start }).catch(() => {});
            }
            if (!revived) {
              console.warn("[GPS] FGS no pudo revivir tras 2 intentos. Sincronizando UI a false.");
              setGpsActive(false);
              gpsActiveRef.current = false;
            }
          }

          if (gpsActiveRef.current) {
            try {
              const loc = await withTimeout(Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.High }), 5000, "wake-fix");
              await withTimeout(api.gpsPing(loc.coords.latitude, loc.coords.longitude, {
                precision: loc.coords.accuracy ?? 30, velocidad: loc.coords.speed ?? 0,
                heading: loc.coords.heading != null && loc.coords.heading >= 0 ? loc.coords.heading : null,
                altitude: loc.coords.altitude, altitude_accuracy: loc.coords.altitudeAccuracy,
                mocked: (loc as any).mocked === true, provider: Platform.OS === "ios" ? "ios-corelocation" : "android-fused",
                heading_source: loc.coords.heading != null && loc.coords.heading >= 0 ? "gnss" : null, regime: "wake",
              }), 5000, "wake-ping");
            } catch {}
          }
        } catch {}
      });
    }

    (async () => {
      if (Platform.OS === "web" || !Device.isDevice) return;
      if ((Constants as any)?.appOwnership === "expo") return;
      try {
        const perm = await Notifications.getPermissionsAsync();
        let status = perm.status;
        if (status !== "granted") {
          const ask = await Notifications.requestPermissionsAsync();
          status = ask.status;
        }
        if (status !== "granted") return;
        const projectId = (Constants?.expoConfig as any)?.extra?.eas?.projectId || (Constants as any)?.easConfig?.projectId;
        const t = await Notifications.getExpoPushTokenAsync(projectId ? { projectId } : undefined);
        if (t?.data) await api.pushRegister(t.data, Platform.OS);
      } catch {}
    })();

    return () => {
      unsub();
      if (appStateSub) try { appStateSub.remove(); } catch {}
      if (gpsIntervalRef.current) { clearTimeout(gpsIntervalRef.current); gpsIntervalRef.current = null; }
    };
  }, [loadTurno]);

  useMobileAutoRefresh(loadTurno, 10_000, tab === "home" && !confirmPanic);

  const toggleGps = async () => {
    if (gpsIntervalRef.current) { clearTimeout(gpsIntervalRef.current); gpsIntervalRef.current = null; }
    
    if (gpsActive) {
      setGpsActive(false);
      gpsActiveRef.current = false;
      lastSentRef.current = null;
      firstStaticAtRef.current = null;
      currentRegimeRef.current = "vehicle";

      if (Platform.OS !== "web") {
        try {
          const bg = await import("@/src/gps/backgroundTask");
          const token = await AsyncStorage.getItem("sentinelx_token");
          const baseUrl = await AsyncStorage.getItem("sentinelx_base_url");

          if (token && baseUrl) {
            await withTimeout(bg.flushQueue(baseUrl, token), 5000, "off-flush").catch(() => {});
            const headers = { "Content-Type": "application/json", Authorization: `Bearer ${token}` };
            const results = await Promise.allSettled([
              withTimeout(fetch(`${baseUrl}/api/v1/gps/off`, { method: "POST", headers }), 8000, "off-marker"),
              withTimeout(fetch(`${baseUrl}/api/v1/gps/ping`, { method: "POST", headers, body: JSON.stringify({ regime: "offline", lat: 0, lng: 0, precision: 0, velocidad: 0 }) }), 8000, "off-ping")
            ]);
            const anyOk = results.some((r) => r.status === "fulfilled" && (r.value as Response).ok);
            if (!anyOk) await AsyncStorage.setItem("sentinelx_pending_off", "1").catch(() => {});
            else await AsyncStorage.removeItem("sentinelx_pending_off").catch(() => {});
          }
          await withTimeout(bg.stopBackgroundGps(), 3000, "off-stop").catch(() => {});
          await withTimeout(bg.stopGpsWatchdog(), 3000, "off-stop-wd").catch(() => {});
        } catch {}
      }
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
            const VEHICLE_SPEED_MS = 1.67;
            const PEDESTRIAN_DIST_M = 7;
            const VEHICLE_DELAY_MS = 5_000;
            const PEDESTRIAN_DELAY_MS = 10_000;
            const STATIC_INIT_MS = 30_000;
            const STATIC_MID_MS = 60_000;
            const STATIC_HB_MS = 5 * 60_000;
            const STATIC_ESCALATE_1_MS = 5 * 60_000;
            const STATIC_ESCALATE_2_MS = 30 * 60_000;
            const ERROR_BACKOFF_MS = 30_000;
            const GPS_MAX_ACCURACY_M = 30;
            const GPS_MAX_VEHICLE_KMH = 160;

            const tick = async () => {
              if (!gpsIntervalRef.current) return;
              let nextDelay = STATIC_INIT_MS;
              try {
                const reg = currentRegimeRef.current;
                const acc = reg === "vehicle" ? Location.Accuracy.BestForNavigation : reg === "pedestrian" ? Location.Accuracy.High : Location.Accuracy.Balanced;
                const loc = await Location.getCurrentPositionAsync({ accuracy: acc });
                if (!gpsIntervalRef.current) return;
                const lat = loc.coords.latitude;
                const lng = loc.coords.longitude;
                const speed = loc.coords.speed ?? 0;
                const accuracy = loc.coords.accuracy ?? 9999;

                const headingRaw = loc.coords.heading != null && loc.coords.heading >= 0 ? loc.coords.heading : null;
                const altitude = loc.coords.altitude ?? null;
                const altitudeAccuracy = loc.coords.altitudeAccuracy ?? null;
                const mocked = (loc as any).mocked === true;
                const provider = Platform.OS === "ios" ? "ios-corelocation" : "android-fused";
                const now = Date.now();
                const last = lastSentRef.current;
                const dist = last ? haversineMeters({ lat: last.lat, lng: last.lng }, { lat, lng }) : Infinity;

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

                if (accuracy > GPS_MAX_ACCURACY_M) {
                  nextDelay = STATIC_INIT_MS;
                  if (gpsIntervalRef.current) gpsIntervalRef.current = setTimeout(tick, nextDelay);
                  return;
                }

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
                  staticGap = staticAge < STATIC_ESCALATE_1_MS ? STATIC_INIT_MS : staticAge < STATIC_ESCALATE_2_MS ? STATIC_MID_MS : STATIC_HB_MS;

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
                  const res = await withTimeout(api.gpsPing(lat, lng, { precision: accuracy, velocidad: speed, heading, altitude, altitude_accuracy: altitudeAccuracy, mocked, provider, heading_source: headingSource, regime }), 8000, "fg-ping");
                  if (!res.ok) {
                    if ((res as any).code === "GPS_LIMIT_REACHED") {
                      logEvent("FG_TICK_403_TOLERATED", { source: "fg_tick_ping", regime, gap_since_lastsent_ms: last ? now - last.t : null }).catch(() => {});
                      if (gpsIntervalRef.current) gpsIntervalRef.current = setTimeout(tick, ERROR_BACKOFF_MS);
                      return;
                    }
                  } else {
                    lastSentRef.current = { lat, lng, t: now, acc: accuracy };
                  }
                }

                nextDelay = regime === "vehicle" ? VEHICLE_DELAY_MS : regime === "pedestrian" ? PEDESTRIAN_DELAY_MS : staticGap;
              } catch {
                nextDelay = ERROR_BACKOFF_MS;
              }

              if (gpsIntervalRef.current) gpsIntervalRef.current = setTimeout(tick, nextDelay);
            };

            gpsIntervalRef.current = setTimeout(() => {}, 0);
            setGpsActive(true);
            gpsActiveRef.current = true;
            tick();

            if (Platform.OS !== "web") {
              (async () => {
                try {
                  const bgPerm = await Location.requestBackgroundPermissionsAsync();
                  if (bgPerm.status !== "granted") {
                    Alert.alert("Ubicación en segundo plano", "Para que la app rastree con la pantalla bloqueada debes elegir \"Permitir todo el tiempo\". Te llevamos a los ajustes.", [
                      { text: "Más tarde", style: "cancel" },
                      { text: "Abrir ajustes", onPress: () => { try { Linking.openSettings(); } catch {} } }
                    ]);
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
                    const BATT_ASKED_KEY = "sentinelx_batt_opt_asked_at";
                    const last = parseInt((await AsyncStorage.getItem(BATT_ASKED_KEY)) || "0", 10);
                    const shouldPrompt = Date.now() - last > 12 * 60 * 60 * 1000;

                    let forcedByKill = false;
                    if (!shouldPrompt) {
                      try {
                        const raw = await AsyncStorage.getItem("sentinelx_gps_event_log");
                        if (raw) {
                          const parsed = JSON.parse(raw);
                          const cutoff = Date.now() - 48 * 60 * 60 * 1000;
                          const events = Array.isArray(parsed?.events) ? parsed.events : [];
                          const kill = events.find((e: any) =>
                            e?.event_type === "PROCESS_EXIT_REASON" && typeof e?.event_ts === "number" && e.event_ts > cutoff &&
                            (e?.event_data?.reason_name === "SIGNALED" || e?.event_data?.reason_name === "LOW_MEMORY" || e?.event_data?.reason_name === "EXCESSIVE_RESOURCE_USAGE")
                          );
                          if (kill) {
                            forcedByKill = true;
                            logEvent("BATTERY_OPT_PROMPT_SHOWN", { reason: "forced_by_recent_kill", kill_reason: kill.event_data?.reason_name, kill_age_ms: Date.now() - kill.event_ts }).catch(() => {});
                          }
                        }
                      } catch { /* silent */ }
                    }

                    const promptNow = shouldPrompt || forcedByKill;
                    if (promptNow) {
                      await AsyncStorage.setItem(BATT_ASKED_KEY, String(Date.now()));
                      if (!forcedByKill) logEvent("BATTERY_OPT_PROMPT_SHOWN", { reason: "throttle_elapsed" }).catch(() => {});

                      setTimeout(() => {
                        Alert.alert(
                          "Configuración obligatoria para turnos largos",
                          "Para que SentinelX rastree tu ubicación durante TODO el turno (12-24 h) con la pantalla apagada, Android exige marcar la app como \"No optimizada\".\n\nSin esta configuración, Android puede cerrar la app tras 2-3 h de inactividad.",
                          [
                            { text: "Más tarde", style: "cancel", onPress: () => { logEvent("BATTERY_OPT_PROMPT_DISMISSED").catch(() => {}); } },
                            {
                              text: "Abrir ajustes",
                              onPress: async () => {
                                const oem = await import("@/src/gps/oemBatteryHelper");
                                const opened = await oem.openBatteryOptimizationSettings();
                                logEvent("BATTERY_OPT_SETTINGS_OPENED", { opened, brand: oem.getOemBrand() }).catch(() => {});
                                if (opened && oem.needsAutostartFlow()) {
                                  setTimeout(() => {
                                    Alert.alert("Un paso más", "Tu dispositivo también necesita habilitar el inicio automático (Autostart) para SentinelX.", [
                                      { text: "Ahora no", style: "cancel" },
                                      { text: "Configurar", onPress: async () => { await oem.openAutostartSettings(); } }
                                    ]);
                                  }, 2500);
                                }
                              },
                            },
                          ]
                        );
                      }, 1500);
                    }
                  }
                } catch (e: any) {
                  Alert.alert("GPS en segundo plano falló", String(e?.message || e));
                }
              })();
            }
          },
        },
      ]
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
      
      {/* 🚀 BANNER DE PERMISOS INTEGRADO AQUÍ */}
      <PermissionGuideBanner />

      {gpsActive && (
        <View style={styles.gpsBar} testID="gps-active-banner">
          <MapPin size={14} color={colors.tactical.safe} />
          <Text style={styles.gpsBarText}>Ubicación compartiéndose en tiempo real</Text>
          <TouchableOpacity onPress={toggleGps} style={{ marginLeft: "auto" }}>
            <ShieldOff size={16} color={colors.tactical.warning} />
          </TouchableOpacity>
        </View>
      )}

      <View style={{ flex: 1 }}>
        {loading ? (
          <ActivityIndicator color={colors.tactical.telemetry} style={{ marginTop: 60 }} />
        ) : tab === "home" ? (
          <HomeTab turno={turno} gpsActive={gpsActive} onToggleGps={toggleGps} confirmPanic={confirmPanic} setConfirmPanic={setConfirmPanic} />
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

      <BottomTabs tab={tab} setTab={setTab} showRondin={showRondinQr} showProduccion={showProduccion} showMortandad={showMortandad} />
    </View>
  );
}

// ============== Bottom Tabs ==============
function BottomTabs({ tab, setTab, showRondin, showProduccion, showMortandad }: any) {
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
}: {
  turno: Turno | null;
  gpsActive: boolean;
  onToggleGps: () => void;
  confirmPanic: boolean;
  setConfirmPanic: (v: boolean) => void;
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
          const tipo = turno.objetivo?.tipo || "";
          const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(tipo);
          const cliente = turno.cliente?.nombre || "—";
          return isUuid || !tipo ? cliente : cliente + " · " + tipo;
        })()}</Text>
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