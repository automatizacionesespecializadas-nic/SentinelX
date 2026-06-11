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
import RondinSession from "@/src/components/RondinSession";
import { DateTimePickerField } from "@/src/components/CrudPanel";
import { colors, spacing, radius, typography } from "@/src/theme";

// Helper: take a raw base64 from ImagePicker and return a resized raw
// base64 (no data: prefix) using the activity preset (~800 px, 55%
// quality). Keeps the caller signature unchanged.
async function resizeRawBase64(raw: string): Promise<string> {
  const dataUri = await resizeBase64(raw, "activity");
  const i = dataUri.indexOf(",");
  return i >= 0 ? dataUri.slice(i + 1) : raw;
}

type Turno = {
  fecha_operativa: string;
  asignacion: any | null;
  objetivo: any | null;
  cliente: any | null;
  turno?: { nombre: string; hora_inicio: string; hora_fin: string; duracion_horas: number; cruza_medianoche?: boolean } | null;
  puesto?: { nombre: string; descripcion?: string | null; realiza_rondin?: boolean; reporta_mortandad?: boolean; reporta_produccion?: boolean; modificar_hora?: boolean } | null;
  relevo?: { nombre: string; codigo_empleado?: string | null; telefono?: string | null } | null;
};

// ---- Photo helper: prompt camera or gallery (used by Bitácora + Rondines forms) ----
async function pickFromCameraOrGallery(): Promise<string | null> {
  return new Promise<string | null>((resolve) => {
    const takePhoto = async () => {
      try {
        const perm = await ImagePicker.requestCameraPermissionsAsync();
        if (!perm.granted) {
          Alert.alert("Permiso requerido", "Habilite el acceso a la cámara en Ajustes.");
          return resolve(null);
        }
        const r = await ImagePicker.launchCameraAsync({
          base64: true,
          quality: 0.6,
          allowsEditing: false,
        });
        if (!r.canceled && r.assets?.[0]?.base64) return resolve(await resizeRawBase64(r.assets[0].base64));
        resolve(null);
      } catch (e: any) {
        Alert.alert("Error", e?.message || "No se pudo abrir la cámara");
        resolve(null);
      }
    };
    const pickGallery = async () => {
      try {
        const perm = await ImagePicker.requestMediaLibraryPermissionsAsync();
        if (!perm.granted) {
          Alert.alert("Permiso requerido", "Habilite acceso a la galería en Ajustes.");
          return resolve(null);
        }
        const r = await ImagePicker.launchImageLibraryAsync({
          base64: true,
          quality: 0.6,
          mediaTypes: ImagePicker.MediaTypeOptions.Images,
        });
        if (!r.canceled && r.assets?.[0]?.base64) return resolve(await resizeRawBase64(r.assets[0].base64));
        resolve(null);
      } catch (e: any) {
        Alert.alert("Error", e?.message || "No se pudo abrir la galería");
        resolve(null);
      }
    };
    Alert.alert(
      "Adjuntar foto",
      "¿Desde dónde quiere obtener la imagen?",
      [
        { text: "📷 Tomar foto", onPress: takePhoto },
        { text: "🖼️ Elegir de galería", onPress: pickGallery },
        { text: "Cancelar", style: "cancel", onPress: () => resolve(null) },
      ],
      { cancelable: true, onDismiss: () => resolve(null) },
    );
  });
}



export default function GuardScreen() {
  const [tab, setTab] = useState<"home" | "bitacora" | "incidencias" | "rondines" | "produccion" | "mortandad">("home");
  const [turno, setTurno] = useState<Turno | null>(null);
  const [loading, setLoading] = useState(true);
  const [pending, setPending] = useState(0);
  const [online, setOnline] = useState(true);
  const [gpsActive, setGpsActive] = useState(false);
  const [confirmPanic, setConfirmPanic] = useState(false);
  // Holds the active setTimeout handle for the adaptive GPS loop.
  // Setting this to `null` is the signal for the loop to terminate.
  const gpsIntervalRef = useRef<any>(null);
  // Last position we ACTUALLY uploaded (used to detect movement of >=10m).
  const lastSentRef = useRef<{ lat: number; lng: number; t: number } | null>(null);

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

  const loadTurno = useCallback(async () => {
    setLoading(true);
    const res = await api.turnoActual();
    if (res.ok) setTurno(res.data);
    setLoading(false);
  }, []);

  useEffect(() => {
    loadTurno();
    const unsub = offlineQueue.subscribe((count, isOnline) => {
      setPending(count);
      setOnline(isOnline);
    });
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
  //   • Vehicle (≥6 km/h): ping every 7 s          (range 5–10 s)
  //   • On foot (moved ≥10 m, <6 km/h): every 22 s (range 15–30 s)
  //   • Static (<10 m since last upload): pause uploads; heartbeat every 5 min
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
    if (gpsActive) {
      setGpsActive(false);
      lastSentRef.current = null;
      // Tell the backend immediately so the admin's live map drops this
      // officer right away (without waiting for the 15-min stale window).
      try { await api.gpsOff(); } catch {}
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
            // Movement thresholds
            const VEHICLE_SPEED_MS = 1.67;        // 6 km/h
            const PEDESTRIAN_DIST_M = 10;         // >=10 m considered movement
            const VEHICLE_DELAY_MS = 7_000;       // mid of 5–10 s
            const PEDESTRIAN_DELAY_MS = 22_000;   // mid of 15–30 s
            const STATIC_SAMPLE_MS = 15_000;      // cheap local sampling
            const HEARTBEAT_MS = 5 * 60_000;      // 5 min while static
            const ERROR_BACKOFF_MS = 30_000;

            const tick = async () => {
              // Loop terminator: nulled ref = user toggled OFF.
              if (!gpsIntervalRef.current) return;
              let nextDelay = STATIC_SAMPLE_MS;
              try {
                const loc = await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Balanced });
                if (!gpsIntervalRef.current) return; // race-check after await
                const lat = loc.coords.latitude;
                const lng = loc.coords.longitude;
                const speed = loc.coords.speed ?? 0; // m/s
                const now = Date.now();
                const last = lastSentRef.current;
                const dist = last ? haversineMeters({ lat: last.lat, lng: last.lng }, { lat, lng }) : Infinity;

                let regime: "vehicle" | "pedestrian" | "static" | "static_heartbeat" = "static";
                let shouldSend = false;

                if (!last) {
                  // First ping always uploads so the admin map shows the
                  // officer right away.
                  regime = speed >= VEHICLE_SPEED_MS ? "vehicle" : "pedestrian";
                  shouldSend = true;
                } else if (speed >= VEHICLE_SPEED_MS) {
                  regime = "vehicle";
                  shouldSend = true;
                } else if (dist >= PEDESTRIAN_DIST_M) {
                  regime = "pedestrian";
                  shouldSend = true;
                } else if (last && now - last.t >= HEARTBEAT_MS) {
                  // Stayed put for 5+ minutes — emit a heartbeat so the
                  // map doesn't drop this officer as stale.
                  regime = "static_heartbeat";
                  shouldSend = true;
                } else {
                  regime = "static";
                  shouldSend = false;
                }

                if (shouldSend) {
                  await api.gpsPing(lat, lng, {
                    precision: loc.coords.accuracy,
                    velocidad: speed,
                    regime,
                  });
                  lastSentRef.current = { lat, lng, t: now };
                }

                nextDelay = regime === "vehicle"
                  ? VEHICLE_DELAY_MS
                  : regime === "pedestrian"
                    ? PEDESTRIAN_DELAY_MS
                    : STATIC_SAMPLE_MS;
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
            // Kick off the loop immediately (first ping ASAP).
            tick();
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
          <HomeTab
            turno={turno}
            gpsActive={gpsActive}
            onToggleGps={toggleGps}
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

function NetStatusBar({ pending, online }: { pending: number; online: boolean }) {  if (online && pending === 0) return null;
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
        <Text style={styles.heroSmall}>{turno.cliente?.nombre || "—"} · {turno.objetivo?.tipo || ""}</Text>
      </View>

      {/* Mi Turno — schedule + puesto + relevo */}
      {(turno.turno || turno.puesto || turno.relevo) ? (
        <View style={styles.shiftCard}>
          <View style={styles.shiftRow}>
            <Clock size={16} color={colors.tactical.telemetry} />
            <Text style={styles.shiftLabel}>Turno</Text>
            <Text style={styles.shiftValue} numberOfLines={1}>
              {turno.turno
                ? `${turno.turno.nombre} · ${turno.turno.hora_inicio}–${turno.turno.hora_fin} (${turno.turno.duracion_horas}h)`
                : "—"}
            </Text>
          </View>
          <View style={styles.shiftRow}>
            <MapPin size={16} color={colors.tactical.telemetry} />
            <Text style={styles.shiftLabel}>Puesto</Text>
            <Text style={styles.shiftValue} numberOfLines={1}>{turno.puesto?.nombre || "—"}</Text>
          </View>
          <View style={styles.shiftRow}>
            <UserIcon size={16} color={colors.tactical.telemetry} />
            <Text style={styles.shiftLabel}>Relevo</Text>
            <Text style={styles.shiftValue} numberOfLines={1}>
              {turno.relevo
                ? `${turno.relevo.nombre}${turno.relevo.codigo_empleado ? " · " + turno.relevo.codigo_empleado : ""}`
                : "Sin relevo asignado"}
            </Text>
          </View>
        </View>
      ) : null}

      {/* GPS toggle */}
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


// ============== Edit Text Modal (reusable for Bitácora & Incidencias) ==============
// Lets the guard fix a typo in the descripción of a record they authored.
// Calls PUT /api/v1/{resource}/{id} with just `{descripcion}`. The backend
// enforces ownership + whitelist, so this client can't bypass anything.
function EditTextModal({
  visible,
  resource,
  item,
  onClose,
}: {
  visible: boolean;
  resource: "bitacora" | "incidencias";
  item: { id: string; descripcion: string } | null;
  onClose: (changed: boolean) => void;
}) {
  const [text, setText] = useState(item?.descripcion || "");
  const [saving, setSaving] = useState(false);

  // Keep local text in sync when a different row is opened.
  useEffect(() => {
    setText(item?.descripcion || "");
  }, [item?.id, item?.descripcion]);

  const submit = async () => {
    const cleaned = text.trim();
    if (!item) return;
    if (!cleaned) {
      Alert.alert("Texto requerido", "La descripción no puede estar vacía.");
      return;
    }
    if (cleaned === (item.descripcion || "").trim()) {
      onClose(false);
      return;
    }
    setSaving(true);
    const res = await api.update(resource, item.id, { descripcion: cleaned });
    setSaving(false);
    if (res.ok) {
      onClose(true);
    } else {
      Alert.alert("No se pudo guardar", (res as any).error || "Error de red");
    }
  };

  return (
    <Modal visible={visible} animationType="slide" transparent onRequestClose={() => onClose(false)}>
      <View style={editModalStyles.backdrop}>
        <View style={editModalStyles.sheet}>
          <View style={editModalStyles.header}>
            <Text style={editModalStyles.title}>Editar descripción</Text>
            <TouchableOpacity onPress={() => onClose(false)} disabled={saving}>
              <X size={22} color={colors.text.secondary} />
            </TouchableOpacity>
          </View>
          <TextInput
            style={editModalStyles.input}
            value={text}
            onChangeText={setText}
            multiline
            placeholder="Descripción"
            placeholderTextColor={colors.text.muted}
            autoFocus
            editable={!saving}
            maxLength={2000}
          />
          <View style={editModalStyles.actions}>
            <TouchableOpacity
              style={[editModalStyles.btn, editModalStyles.btnCancel]}
              onPress={() => onClose(false)}
              disabled={saving}
            >
              <Text style={editModalStyles.btnCancelText}>Cancelar</Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={[editModalStyles.btn, editModalStyles.btnSave]}
              onPress={submit}
              disabled={saving}
            >
              {saving ? (
                <ActivityIndicator color={colors.bg.obsidian} />
              ) : (
                <Text style={editModalStyles.btnSaveText}>Guardar</Text>
              )}
            </TouchableOpacity>
          </View>
        </View>
      </View>
    </Modal>
  );
}

const editModalStyles = StyleSheet.create({
  backdrop: { flex: 1, backgroundColor: "rgba(0,0,0,0.6)", justifyContent: "flex-end" },
  sheet: {
    backgroundColor: colors.surface.card,
    borderTopLeftRadius: radius.lg,
    borderTopRightRadius: radius.lg,
    padding: spacing.lg,
    gap: spacing.md,
  },
  header: { flexDirection: "row", alignItems: "center", justifyContent: "space-between" },
  title: { color: colors.text.primary, fontWeight: "700", fontSize: 16 },
  input: {
    minHeight: 140,
    backgroundColor: colors.bg.charcoal,
    borderWidth: 1,
    borderColor: colors.surface.border,
    borderRadius: radius.md,
    padding: spacing.md,
    color: colors.text.primary,
    textAlignVertical: "top",
  },
  actions: { flexDirection: "row", gap: spacing.sm, justifyContent: "flex-end" },
  btn: { paddingHorizontal: spacing.lg, paddingVertical: spacing.sm, borderRadius: radius.md, minWidth: 100, alignItems: "center" },
  btnCancel: { borderWidth: 1, borderColor: colors.surface.border, backgroundColor: "transparent" },
  btnCancelText: { color: colors.text.secondary, fontWeight: "600" },
  btnSave: { backgroundColor: colors.tactical.telemetry },
  btnSaveText: { color: colors.bg.obsidian, fontWeight: "700" },
});

// ============== Bitácora Tab ==============
function BitacoraTab({ turno }: { turno: Turno | null }) {
  const { empresa } = useAuth();
  const tz = empresa?.timezone || null;
  const [items, setItems] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [showForm, setShowForm] = useState(false);
  const [editing, setEditing] = useState<any | null>(null);

  const fecha = turno?.fecha_operativa;
  const load = useCallback(async () => {
    if (!fecha) { setItems([]); setLoading(false); return; }
    const res = await api.list<any>("bitacora", { fecha });
    if (res.ok) setItems(res.data);
    setLoading(false);
  }, [fecha]);

  useEffect(() => { load(); }, [load]);

  return (
    <View style={{ flex: 1 }}>
      <SectionHeader title="Bitácora Digital" onAdd={() => setShowForm(true)} disabled={!turno?.asignacion} />
      {loading ? (
        <ActivityIndicator color={colors.tactical.telemetry} style={{ marginTop: 30 }} />
      ) : items.length === 0 ? (
        <Empty text="Sin registros. Cree el primero con +" />
      ) : (
        <ScrollView contentContainerStyle={styles.tabContent}>
          {items.map((it) => {
            // Auto-attendance entries ("Inicia turno…", "Finaliza turno…")
            // are system-generated and not user-editable. Only show the edit
            // button on entries the guard typed or dictated themselves.
            const canEdit = it.origen !== "sistema";
            return (
              <View key={it.id} style={styles.entryCard}>
                <View style={{ flexDirection: "row", alignItems: "center", gap: spacing.xs, marginBottom: 4 }}>
                  {it.origen === "voz" ? <Mic size={14} color={colors.tactical.telemetry} /> : <ClipboardList size={14} color={colors.text.muted} />}
                  <Text style={styles.entryMeta}>{formatDateTime(it.created_at, tz)}</Text>
                  <View style={{ flex: 1 }} />
                  {canEdit ? (
                    <TouchableOpacity
                      onPress={() => setEditing(it)}
                      hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
                      testID={`bitacora-edit-${it.id}`}
                    >
                      <Pencil size={16} color={colors.tactical.telemetry} />
                    </TouchableOpacity>
                  ) : null}
                </View>
                <Text style={styles.entryText}>{it.descripcion}</Text>
                {(() => {
                  // Display all available photos. Falls back to the legacy
                  // single `evidencia_base64` for entries created before
                  // the multi-photo migration.
                  const ev: string[] = Array.isArray(it.evidencias_base64) && it.evidencias_base64.length
                    ? it.evidencias_base64
                    : (it.evidencia_base64 ? [it.evidencia_base64] : []);
                  return ev.length ? (
                    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, marginTop: 6 }}>
                      {ev.map((p: string, idx: number) => (
                        <Image key={idx} source={{ uri: `data:image/jpeg;base64,${p}` }} style={styles.entryPhoto} />
                      ))}
                    </View>
                  ) : null;
                })()}
              </View>
            );
          })}
        </ScrollView>
      )}
      <Modal visible={showForm} animationType="slide" transparent onRequestClose={() => setShowForm(false)}>
        <BitacoraForm turno={turno} onClose={() => { setShowForm(false); load(); }} />
      </Modal>
      <EditTextModal
        visible={!!editing}
        resource="bitacora"
        item={editing}
        onClose={(changed) => { setEditing(null); if (changed) load(); }}
      />
    </View>
  );
}

function BitacoraForm({ turno, onClose }: { turno: Turno | null; onClose: () => void }) {
  const [text, setText] = useState("");
  // Up to 4 photos per entry (server enforces the cap as well). We store
  // the raw base64 strings here — they have already been resized by the
  // pickFromCameraOrGallery helper (activity preset, ~800 px / 55%).
  const [photos, setPhotos] = useState<string[]>([]);
  const [origen, setOrigen] = useState<"texto" | "voz">("texto");
  const [submitting, setSubmitting] = useState(false);
  const [recording, setRecording] = useState<Audio.Recording | null>(null);
  const [transcribing, setTranscribing] = useState(false);
  // Manual time override — only used when the assigned puesto has
  // `modificar_hora: true`. Default is the moment the modal opened so the
  // user only has to *adjust* (the common case is a few minutes earlier).
  const allowModificarHora = !!turno?.puesto?.modificar_hora;
  const [manualTime, setManualTime] = useState<string>(() => new Date().toISOString());

  const pickPhoto = async () => {
    if (photos.length >= 4) {
      Alert.alert("Límite", "Máximo 4 fotos por entrada de bitácora.");
      return;
    }
    const b64 = await pickFromCameraOrGallery();
    if (b64) setPhotos((arr) => [...arr, b64].slice(0, 4));
  };
  const removePhoto = (idx: number) => setPhotos((arr) => arr.filter((_, i) => i !== idx));

  const startRec = async () => {
    try {
      const perm = await Audio.requestPermissionsAsync();
      if (!perm.granted) {
        Alert.alert("Permiso requerido", "Habilite acceso al micrófono en Ajustes.");
        return;
      }
      await Audio.setAudioModeAsync({ allowsRecordingIOS: true, playsInSilentModeIOS: true });
      const rec = new Audio.Recording();
      // Speech-optimized config: 16 kHz mono AAC at low bitrate.
      // Whisper internally resamples to 16 kHz so going higher only wastes upload time.
      // Result: ~6-10× smaller files than HIGH_QUALITY → 6-10× faster end-to-end.
      const speechOptimized: Audio.RecordingOptions = {
        android: {
          extension: ".m4a",
          outputFormat: Audio.AndroidOutputFormat.MPEG_4,
          audioEncoder: Audio.AndroidAudioEncoder.AAC,
          sampleRate: 16000,
          numberOfChannels: 1,
          bitRate: 32000,
        },
        ios: {
          extension: ".m4a",
          outputFormat: Audio.IOSOutputFormat.MPEG4AAC,
          audioQuality: Audio.IOSAudioQuality.LOW,
          sampleRate: 16000,
          numberOfChannels: 1,
          bitRate: 32000,
          linearPCMBitDepth: 16,
          linearPCMIsBigEndian: false,
          linearPCMIsFloat: false,
        },
        web: {
          mimeType: "audio/webm",
          bitsPerSecond: 32000,
        },
      };
      await rec.prepareToRecordAsync(speechOptimized);
      await rec.startAsync();
      setRecording(rec);
      setOrigen("voz");
    } catch (e: any) {
      Alert.alert("Error", e?.message || "No se pudo iniciar la grabación");
    }
  };

  const stopRec = async () => {
    if (!recording) return;
    setTranscribing(true);
    try {
      await recording.stopAndUnloadAsync();
      const uri = recording.getURI();
      setRecording(null);
      if (!uri) throw new Error("Sin URI");
      const res = await api.transcribe(uri, "es");
      if (res.ok) {
        setText((t) => (t ? t + "\n" : "") + (res.data.text || ""));
      } else {
        Alert.alert("Transcripción", `No disponible: ${res.error}`);
      }
    } catch (e: any) {
      Alert.alert("Error", e?.message || "Fallo al transcribir");
    } finally {
      setTranscribing(false);
    }
  };

  const submit = async () => {
    if (!text.trim()) {
      Alert.alert("Validación", "La descripción es obligatoria");
      return;
    }
    setSubmitting(true);
    // Send BOTH fields: `evidencias_base64` is the new multi-photo
    // array; `evidencia_base64` (single) is kept for backwards
    // compatibility with any older client/reader that hasn't been
    // updated yet (also enforced server-side).
    const body: Record<string, any> = {
      descripcion: text.trim(),
      origen,
      evidencia_base64: photos[0] || null,
      evidencias_base64: photos,
    };
    if (allowModificarHora && manualTime) {
      body.fecha_hora = manualTime;
    }
    if (offlineQueue.isOnline()) {
      const res = await api.create("bitacora", body);
      if (!res.ok) {
        await offlineQueue.enqueue("/bitacora", body);
      }
    } else {
      await offlineQueue.enqueue("/bitacora", body);
    }
    setSubmitting(false);
    onClose();
  };

  return (
    <View style={styles.modalRoot}>
      <View style={styles.modalSheet}>
        <View style={styles.modalHeader}>
          <Text style={styles.modalTitle}>Nueva entrada · Bitácora</Text>
          <TouchableOpacity onPress={onClose}><X size={22} color={colors.text.secondary} /></TouchableOpacity>
        </View>
        <ScrollView contentContainerStyle={{ padding: spacing.md, gap: spacing.md }}>
          {allowModificarHora && (
            <View style={{ gap: 4 }}>
              <Text style={{ color: colors.text.secondary, fontSize: 12, fontWeight: "600" }}>
                Hora de la entrada
              </Text>
              <DateTimePickerField
                value={manualTime}
                onChange={(v) => setManualTime(v || new Date().toISOString())}
                mode="datetime"
                placeholder="Seleccione fecha y hora"
              />
            </View>
          )}
          <TextInput
            multiline
            style={styles.textArea}
            placeholder="Describa la novedad…"
            placeholderTextColor={colors.text.muted}
            value={text}
            onChangeText={setText}
            testID="bitacora-text"
          />
          <View style={{ flexDirection: "row", gap: spacing.sm }}>
            <TouchableOpacity
              style={[styles.actionPill, recording && { backgroundColor: colors.tactical.panic + "30", borderColor: colors.tactical.panic }]}
              onPress={recording ? stopRec : startRec}
              disabled={transcribing}
              testID="bitacora-voice"
            >
              {transcribing ? (
                <ActivityIndicator color={colors.tactical.telemetry} />
              ) : recording ? (
                <MicOff size={18} color={colors.tactical.panic} />
              ) : (
                <Mic size={18} color={colors.tactical.telemetry} />
              )}
              <Text style={styles.actionPillText}>{recording ? "Escuchando…" : transcribing ? "Convirtiendo a texto…" : "Dictar (voz → texto)"}</Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={[styles.actionPill, photos.length >= 4 && { opacity: 0.5 }]}
              onPress={pickPhoto}
              disabled={photos.length >= 4}
              testID="bitacora-photo"
            >
              <CameraIcon size={18} color={colors.tactical.telemetry} />
              <Text style={styles.actionPillText}>{`Fotos · ${photos.length}/4`}</Text>
            </TouchableOpacity>
          </View>
          {photos.length > 0 ? (
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: spacing.sm }}>
              {photos.map((p, idx) => (
                <View key={idx} style={{ position: "relative" }}>
                  <Image source={{ uri: `data:image/jpeg;base64,${p}` }} style={styles.previewPhoto} />
                  <TouchableOpacity
                    onPress={() => removePhoto(idx)}
                    style={{
                      position: "absolute", top: -6, right: -6,
                      backgroundColor: colors.tactical.panic, borderRadius: 12,
                      width: 24, height: 24, alignItems: "center", justifyContent: "center",
                      borderWidth: 2, borderColor: colors.bg.obsidian,
                    }}
                    hitSlop={8}
                  >
                    <X size={14} color="#fff" />
                  </TouchableOpacity>
                </View>
              ))}
            </View>
          ) : null}
          <TouchableOpacity
            style={[styles.submitBtn, (submitting || !text.trim()) && { opacity: 0.5 }]}
            onPress={submit}
            disabled={submitting || !text.trim()}
            testID="bitacora-submit"
          >
            {submitting ? <ActivityIndicator color={colors.bg.obsidian} /> : <Text style={styles.submitText}>Guardar entrada</Text>}
          </TouchableOpacity>
        </ScrollView>
      </View>
    </View>
  );
}

// ============== Incidencias Tab ==============
function IncidenciasTab({ turno }: { turno: Turno | null }) {
  const { empresa } = useAuth();
  const tz = empresa?.timezone || null;
  const [items, setItems] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [showForm, setShowForm] = useState(false);
  const [editing, setEditing] = useState<any | null>(null);

  const fecha = turno?.fecha_operativa;
  const load = useCallback(async () => {
    if (!fecha) { setItems([]); setLoading(false); return; }
    const res = await api.list<any>("incidencias", { fecha });
    if (res.ok) setItems(res.data);
    setLoading(false);
  }, [fecha]);
  useEffect(() => { load(); }, [load]);

  return (
    <View style={{ flex: 1 }}>
      <SectionHeader
        title="Incidencias"
        onAdd={() => setShowForm(true)}
        disabled={!turno?.asignacion}
        iconAdd={AlertTriangle}
        addLabel="Reportar"
      />
      {loading ? (
        <ActivityIndicator color={colors.tactical.telemetry} style={{ marginTop: 30 }} />
      ) : items.length === 0 ? (
        <Empty text="Sin incidencias reportadas. Toque Reportar para crear una." />
      ) : (
        <ScrollView contentContainerStyle={styles.tabContent}>
          {items.map((it) => (
            <View key={it.id} style={[styles.entryCard, { borderLeftWidth: 3, borderLeftColor: colors.tactical.warning }]}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: spacing.xs, marginBottom: 4 }}>
                <AlertTriangle size={14} color={colors.tactical.warning} />
                <Text style={styles.entryMeta}>{formatDateTime(it.created_at, tz)}</Text>
                {it.origen === "voz" ? <Mic size={12} color={colors.tactical.telemetry} /> : null}
                <View style={{ flex: 1 }} />
                <TouchableOpacity
                  onPress={() => setEditing(it)}
                  hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
                  testID={`incidencia-edit-${it.id}`}
                >
                  <Pencil size={16} color={colors.tactical.telemetry} />
                </TouchableOpacity>
              </View>
              {(it.objetivo_nombre || it.cliente_nombre) ? (
                <Text style={[styles.entryMeta, { color: colors.text.secondary }]} numberOfLines={1}>
                  {it.objetivo_nombre || ""}
                  {it.objetivo_nombre && it.cliente_nombre ? " · " : ""}
                  {it.cliente_nombre || ""}
                </Text>
              ) : null}
              <Text style={styles.entryText}>{it.descripcion}</Text>
              {(() => {
                const ev: string[] = Array.isArray(it.evidencias_base64) && it.evidencias_base64.length
                  ? it.evidencias_base64
                  : (it.evidencia_base64 ? [it.evidencia_base64] : []);
                return ev.length ? (
                  <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, marginTop: 6 }}>
                    {ev.map((p: string, idx: number) => (
                      <Image key={idx} source={{ uri: `data:image/jpeg;base64,${p}` }} style={styles.entryPhoto} />
                    ))}
                  </View>
                ) : null;
              })()}
            </View>
          ))}
        </ScrollView>
      )}
      <Modal visible={showForm} animationType="slide" transparent onRequestClose={() => setShowForm(false)}>
        <IncidenciaForm turno={turno} onClose={() => { setShowForm(false); load(); }} />
      </Modal>
      <EditTextModal
        visible={!!editing}
        resource="incidencias"
        item={editing}
        onClose={(changed) => { setEditing(null); if (changed) load(); }}
      />
    </View>
  );
}

// ============== Incidencia Form (con contexto auto + voz/texto) ==============
function IncidenciaForm({ turno, onClose }: { turno: Turno | null; onClose: () => void }) {
  const { empresa } = useAuth();
  const tz = empresa?.timezone || null;
  const [text, setText] = useState("");
  // See BitacoraForm for the rationale on multi-photo + cap.
  const [photos, setPhotos] = useState<string[]>([]);
  const pickPhoto = async () => {
    if (photos.length >= 4) {
      Alert.alert("Límite", "Máximo 4 fotos por incidencia.");
      return;
    }
    const b64 = await pickFromCameraOrGallery();
    if (b64) setPhotos((arr) => [...arr, b64].slice(0, 4));
  };
  const removePhoto = (idx: number) => setPhotos((arr) => arr.filter((_, i) => i !== idx));
  const [origen, setOrigen] = useState<"texto" | "voz">("texto");
  const [submitting, setSubmitting] = useState(false);
  const [recording, setRecording] = useState<Audio.Recording | null>(null);
  const [transcribing, setTranscribing] = useState(false);
  const [now, setNow] = useState(() => new Date());
  const [tipos, setTipos] = useState<Array<{ id: string; nombre: string }>>([]);
  const [tipoId, setTipoId] = useState<string | null>(null);
  const [tipoMenuOpen, setTipoMenuOpen] = useState(false);
  // Hora manual cuando el puesto tiene `modificar_hora`
  const allowModificarHora = !!turno?.puesto?.modificar_hora;
  const [manualTime, setManualTime] = useState<string>(() => new Date().toISOString());

  // Load tipos de incidencia for the dropdown
  useEffect(() => {
    let mounted = true;
    (async () => {
      const res = await api.list<any>("tipos-incidencia");
      if (mounted && res.ok) {
        setTipos((res.data || []).filter((t: any) => t.habilitado !== false));
      }
    })();
    return () => { mounted = false; };
  }, []);

  // Update timestamp every minute while modal is open.
  useEffect(() => {
    const t = setInterval(() => setNow(new Date()), 60_000);
    return () => clearInterval(t);
  }, []);

  const oficial = (turno as any)?.oficial || null;
  // Fallback: pull oficial info from turno.asignacion is sparse — best to derive name/code
  // from useAuth context; but turnoActual response doesn't include it. We display "(usted)"
  // and let backend snapshot the real values.
  const objetivo = turno?.objetivo;
  const cliente = turno?.cliente;

  const startRec = async () => {
    try {
      const perm = await Audio.requestPermissionsAsync();
      if (!perm.granted) {
        Alert.alert("Permiso requerido", "Habilite acceso al micrófono en Ajustes.");
        return;
      }
      await Audio.setAudioModeAsync({ allowsRecordingIOS: true, playsInSilentModeIOS: true });
      const rec = new Audio.Recording();
      const speechOptimized: Audio.RecordingOptions = {
        android: {
          extension: ".m4a",
          outputFormat: Audio.AndroidOutputFormat.MPEG_4,
          audioEncoder: Audio.AndroidAudioEncoder.AAC,
          sampleRate: 16000,
          numberOfChannels: 1,
          bitRate: 32000,
        },
        ios: {
          extension: ".m4a",
          outputFormat: Audio.IOSOutputFormat.MPEG4AAC,
          audioQuality: Audio.IOSAudioQuality.LOW,
          sampleRate: 16000,
          numberOfChannels: 1,
          bitRate: 32000,
          linearPCMBitDepth: 16,
          linearPCMIsBigEndian: false,
          linearPCMIsFloat: false,
        },
        web: { mimeType: "audio/webm", bitsPerSecond: 32000 },
      };
      await rec.prepareToRecordAsync(speechOptimized);
      await rec.startAsync();
      setRecording(rec);
      setOrigen("voz");
    } catch (e: any) {
      Alert.alert("Error", e?.message || "No se pudo iniciar la grabación");
    }
  };

  const stopRec = async () => {
    if (!recording) return;
    setTranscribing(true);
    try {
      await recording.stopAndUnloadAsync();
      const uri = recording.getURI();
      setRecording(null);
      if (!uri) throw new Error("Sin URI");
      const res = await api.transcribe(uri, "es");
      if (res.ok) {
        setText((t) => (t ? t + "\n" : "") + (res.data.text || ""));
      } else {
        Alert.alert("Transcripción", `No disponible: ${res.error}`);
      }
    } catch (e: any) {
      Alert.alert("Error", e?.message || "Fallo al transcribir");
    } finally {
      setTranscribing(false);
    }
  };

  const submit = async () => {
    if (!text.trim()) {
      Alert.alert("Validación", "La descripción del incidente es obligatoria");
      return;
    }
    if (!tipoId && tipos.length > 0) {
      Alert.alert("Validación", "Seleccione el tipo de incidencia");
      return;
    }
    setSubmitting(true);
    // Multi-photo + backwards compat — see BitacoraForm.submit.
    const body: any = {
      descripcion: text.trim(),
      origen,
      evidencia_base64: photos[0] || null,
      evidencias_base64: photos,
    };
    if (tipoId) body.tipo_incidencia_id = tipoId;
    if (allowModificarHora && manualTime) body.fecha_hora = manualTime;
    if (offlineQueue.isOnline()) {
      const res = await api.create("incidencias", body);
      if (!res.ok) await offlineQueue.enqueue("/incidencias", body);
    } else {
      await offlineQueue.enqueue("/incidencias", body);
    }
    setSubmitting(false);
    onClose();
  };

  const ContextRow = ({ icon: Icon, label, value }: { icon: any; label: string; value?: string | null }) => (
    <View style={{ flexDirection: "row", alignItems: "center", gap: spacing.sm, paddingVertical: 4 }}>
      <Icon size={14} color={colors.tactical.telemetry} />
      <Text style={[styles.entryMeta, { width: 78 }]}>{label}</Text>
      <Text style={[styles.entryText, { flex: 1, fontSize: 13 }]} numberOfLines={2}>
        {value || "—"}
      </Text>
    </View>
  );

  return (
    <View style={styles.modalRoot}>
      <View style={styles.modalSheet}>
        <View style={styles.modalHeader}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: spacing.xs }}>
            <AlertTriangle size={20} color={colors.tactical.warning} />
            <Text style={styles.modalTitle}>Nueva Incidencia</Text>
          </View>
          <TouchableOpacity onPress={onClose}><X size={22} color={colors.text.secondary} /></TouchableOpacity>
        </View>
        <ScrollView contentContainerStyle={{ padding: spacing.md, gap: spacing.md }}>
          {/* Context auto-populated card */}
          <View
            style={{
              backgroundColor: colors.bg.charcoal,
              borderWidth: 1,
              borderColor: colors.surface.border,
              borderRadius: radius.md,
              padding: spacing.sm,
            }}
          >
            <Text style={[styles.entryMeta, { marginBottom: 4, color: colors.tactical.telemetry, fontWeight: "700" }]}>
              CONTEXTO (automático)
            </Text>
            <ContextRow icon={Clock} label="Fecha/hora" value={formatDateTime(now, tz)} />
            <ContextRow icon={Building2} label="Cliente" value={cliente?.nombre} />
            <ContextRow icon={MapPin} label="Objetivo" value={objetivo?.nombre} />
            <ContextRow icon={UserIcon} label="Contacto" value={objetivo?.contacto || cliente?.contacto} />
            <ContextRow icon={Phone} label="Teléfono" value={objetivo?.telefono} />
          </View>

          {allowModificarHora && (
            <View style={{ gap: 4 }}>
              <Text style={{ color: colors.text.secondary, fontSize: 12, fontWeight: "600" }}>
                Hora del incidente
              </Text>
              <DateTimePickerField
                value={manualTime}
                onChange={(v) => setManualTime(v || new Date().toISOString())}
                mode="datetime"
                placeholder="Seleccione fecha y hora"
              />
            </View>
          )}

          <TextInput
            multiline
            style={styles.textArea}
            placeholder="Describa el incidente en detalle…"
            placeholderTextColor={colors.text.muted}
            value={text}
            onChangeText={setText}
            testID="incidencia-text"
          />
          {/* Tipo de incidencia dropdown */}
          {tipos.length > 0 && (
            <View>
              <TouchableOpacity
                style={{
                  flexDirection: "row", alignItems: "center", justifyContent: "space-between",
                  backgroundColor: colors.bg.charcoal,
                  borderWidth: 1, borderColor: tipoId ? colors.tactical.warning : colors.surface.border,
                  borderRadius: radius.md, paddingHorizontal: spacing.md, paddingVertical: spacing.sm + 2,
                }}
                onPress={() => setTipoMenuOpen((v) => !v)}
                testID="incidencia-tipo-select"
              >
                <View style={{ flexDirection: "row", alignItems: "center", gap: spacing.sm }}>
                  <AlertTriangle size={16} color={tipoId ? colors.tactical.warning : colors.text.muted} />
                  <Text style={{ color: tipoId ? colors.text.primary : colors.text.muted, fontSize: 14 }}>
                    {tipoId
                      ? (tipos.find((t) => t.id === tipoId)?.nombre || "Tipo seleccionado")
                      : "Tipo de incidencia (obligatorio)"}
                  </Text>
                </View>
                <Text style={{ color: colors.text.muted, fontSize: 12 }}>{tipoMenuOpen ? "▲" : "▼"}</Text>
              </TouchableOpacity>
              {tipoMenuOpen && (
                <View style={{
                  backgroundColor: colors.bg.charcoal,
                  borderWidth: 1, borderColor: colors.surface.border,
                  borderRadius: radius.md, marginTop: 4, overflow: "hidden",
                }}>
                  {tipos.map((t) => (
                    <TouchableOpacity
                      key={t.id}
                      style={{
                        paddingHorizontal: spacing.md, paddingVertical: spacing.sm + 2,
                        borderBottomWidth: 1, borderBottomColor: colors.surface.border,
                        backgroundColor: tipoId === t.id ? "rgba(245,158,11,0.15)" : "transparent",
                      }}
                      onPress={() => { setTipoId(t.id); setTipoMenuOpen(false); }}
                    >
                      <Text style={{ color: colors.text.primary, fontSize: 14 }}>{t.nombre}</Text>
                    </TouchableOpacity>
                  ))}
                </View>
              )}
            </View>
          )}
          <View style={{ flexDirection: "row", gap: spacing.sm }}>
            <TouchableOpacity
              style={[styles.actionPill, recording && { backgroundColor: colors.tactical.panic + "30", borderColor: colors.tactical.panic }]}
              onPress={recording ? stopRec : startRec}
              disabled={transcribing}
              testID="incidencia-voice"
            >
              {transcribing ? (
                <ActivityIndicator color={colors.tactical.telemetry} />
              ) : recording ? (
                <MicOff size={18} color={colors.tactical.panic} />
              ) : (
                <Mic size={18} color={colors.tactical.telemetry} />
              )}
              <Text style={styles.actionPillText}>{recording ? "Escuchando…" : transcribing ? "Convirtiendo a texto…" : "Dictar (voz → texto)"}</Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={[styles.actionPill, photos.length >= 4 && { opacity: 0.5 }]}
              onPress={pickPhoto}
              disabled={photos.length >= 4}
              testID="incidencia-photo"
            >
              <CameraIcon size={18} color={colors.tactical.telemetry} />
              <Text style={styles.actionPillText}>{`Fotos · ${photos.length}/4`}</Text>
            </TouchableOpacity>
          </View>
          {photos.length > 0 ? (
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: spacing.sm }}>
              {photos.map((p, idx) => (
                <View key={idx} style={{ position: "relative" }}>
                  <Image source={{ uri: `data:image/jpeg;base64,${p}` }} style={styles.previewPhoto} />
                  <TouchableOpacity
                    onPress={() => removePhoto(idx)}
                    style={{
                      position: "absolute", top: -6, right: -6,
                      backgroundColor: colors.tactical.panic, borderRadius: 12,
                      width: 24, height: 24, alignItems: "center", justifyContent: "center",
                      borderWidth: 2, borderColor: colors.bg.obsidian,
                    }}
                    hitSlop={8}
                  >
                    <X size={14} color="#fff" />
                  </TouchableOpacity>
                </View>
              ))}
            </View>
          ) : null}
          <TouchableOpacity
            style={[
              styles.submitBtn,
              { backgroundColor: colors.tactical.warning },
              (submitting || !text.trim()) && { opacity: 0.5 },
            ]}
            onPress={submit}
            disabled={submitting || !text.trim()}
            testID="incidencia-submit"
          >
            {submitting ? (
              <ActivityIndicator color={colors.bg.obsidian} />
            ) : (
              <Text style={styles.submitText}>Reportar Incidencia</Text>
            )}
          </TouchableOpacity>
        </ScrollView>
      </View>
    </View>
  );
}

// ============== Rondines QR ==============
function RondinesTab({ turno, enabled }: { turno: Turno | null; enabled: boolean }) {
  // New session-based rondín flow. The RondinSession component handles:
  //  - idle state with "INICIAR RONDÍN" button
  //  - active state with QR scan, photo capture, finalize
  //  - persistence via /rondines/sesion/activa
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
    <View style={styles.modalRoot}>
      <View style={styles.modalSheet}>
        <View style={styles.modalHeader}>
          <Text style={styles.modalTitle}>Nuevo · {title}</Text>
          <TouchableOpacity onPress={onClose}><X size={22} color={colors.text.secondary} /></TouchableOpacity>
        </View>
        <ScrollView contentContainerStyle={{ padding: spacing.md, gap: spacing.md }}>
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
    </View>
  );
}

// ============== Tiny components ==============
function SectionHeader({ title, onAdd, disabled, iconAdd, addLabel }: any) {
  const Icon = iconAdd || Plus;
  return (
    <View style={styles.sectionHeader}>
      <Text style={styles.sectionTitle}>{title}</Text>
      {onAdd ? (
        <TouchableOpacity
          onPress={onAdd}
          disabled={disabled}
          style={[styles.addBtn, disabled && { opacity: 0.4 }]}
          testID="section-add"
        >
          <Icon size={18} color={colors.bg.obsidian} />
          <Text style={styles.addText}>{addLabel || "Nuevo"}</Text>
        </TouchableOpacity>
      ) : null}
    </View>
  );
}

function Empty({ text }: { text: string }) {
  return <Text style={styles.empty}>{text}</Text>;
}

function Disabled({ text }: { text: string }) {
  return (
    <View style={styles.tabContent}>
      <View style={styles.alertCard}>
        <Text style={styles.alertText}>{text}</Text>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.bg.obsidian },
  tabContent: { padding: spacing.md, gap: spacing.md },
  netBar: { flexDirection: "row", alignItems: "center", gap: spacing.xs, paddingVertical: 6, paddingHorizontal: spacing.md },
  netBarText: { color: colors.text.primary, fontSize: 12, fontWeight: "600" },
  bottomBar: {
    flexDirection: "row",
    borderTopWidth: 1,
    borderTopColor: colors.surface.border,
    backgroundColor: colors.bg.charcoal,
    paddingBottom: 4,
  },
  bottomItem: { flex: 1, alignItems: "center", paddingVertical: spacing.sm, gap: 4 },
  bottomItemActive: { borderTopWidth: 2, borderTopColor: colors.tactical.telemetry, paddingTop: spacing.sm - 2 },
  bottomLabel: { color: colors.text.secondary, fontSize: 11 },
  bottomLabelActive: { color: colors.tactical.telemetry, fontWeight: "700" },
  sectionHeader: { flexDirection: "row", justifyContent: "space-between", alignItems: "center", padding: spacing.md, borderBottomWidth: 1, borderBottomColor: colors.surface.border },
  sectionTitle: { ...typography.h3, color: colors.text.primary },
  addBtn: { flexDirection: "row", alignItems: "center", gap: 6, backgroundColor: colors.tactical.telemetry, paddingHorizontal: spacing.md, paddingVertical: 8, borderRadius: radius.md },
  addText: { color: colors.bg.obsidian, fontWeight: "700" },
  empty: { color: colors.text.muted, textAlign: "center", marginTop: 60 },
  heroCard: { backgroundColor: colors.surface.card, borderWidth: 1, borderColor: colors.surface.border, borderRadius: radius.lg, padding: spacing.lg, gap: spacing.xs },
  heroLabel: { color: colors.text.secondary, fontSize: 10, letterSpacing: 1.5, fontWeight: "700" },
  heroValue: { color: colors.text.primary, fontSize: 22, fontWeight: "800" },
  heroSmall: { color: colors.text.muted, fontSize: 12 },
  shiftCard: { backgroundColor: colors.bg.charcoal, borderWidth: 1, borderColor: colors.surface.border, borderRadius: radius.lg, padding: spacing.md, gap: spacing.sm, marginTop: spacing.sm },
  shiftRow: { flexDirection: "row", alignItems: "center", gap: spacing.sm },
  shiftLabel: { color: colors.text.muted, fontSize: 11, letterSpacing: 0.5, width: 56, textTransform: "uppercase", fontWeight: "700" },
  shiftValue: { color: colors.text.primary, fontSize: 13, fontWeight: "600", flex: 1 },
  divider2: { height: 1, backgroundColor: colors.surface.border, marginVertical: spacing.sm },
  alertCard: { backgroundColor: colors.surface.card, borderWidth: 1, borderColor: colors.surface.border, borderRadius: radius.md, padding: spacing.lg, gap: spacing.sm, alignItems: "center" },
  alertTitle: { color: colors.text.primary, fontSize: 18, fontWeight: "700" },
  alertText: { color: colors.text.secondary, textAlign: "center", lineHeight: 22 },
  panicBtn: { backgroundColor: colors.tactical.panic, borderRadius: radius.lg, paddingVertical: spacing.xl, alignItems: "center", justifyContent: "center", gap: spacing.xs, minHeight: 180 },
  panicText: { color: colors.text.primary, fontSize: 30, fontWeight: "800", letterSpacing: 4 },
  panicSubtext: { color: "rgba(255,255,255,0.85)", fontSize: 12, letterSpacing: 1 },
  entryCard: { backgroundColor: colors.surface.card, borderWidth: 1, borderColor: colors.surface.border, borderRadius: radius.md, padding: spacing.md, gap: 4 },
  entryMeta: { color: colors.text.muted, fontSize: 11 },
  entryText: { color: colors.text.primary, fontSize: 14, lineHeight: 20 },
  entryPhoto: { width: "100%", height: 160, borderRadius: radius.sm, marginTop: spacing.xs },
  previewPhoto: { width: "100%", height: 180, borderRadius: radius.sm },
  modalRoot: { flex: 1, backgroundColor: "rgba(0,0,0,0.7)", justifyContent: "flex-end" },
  modalSheet: { backgroundColor: colors.bg.charcoal, borderTopLeftRadius: 20, borderTopRightRadius: 20, maxHeight: "92%" },
  modalHeader: { flexDirection: "row", justifyContent: "space-between", alignItems: "center", padding: spacing.md, borderBottomWidth: 1, borderBottomColor: colors.surface.border },
  modalTitle: { ...typography.h3, color: colors.text.primary },
  textArea: { backgroundColor: colors.bg.obsidian, borderWidth: 1, borderColor: colors.surface.border, borderRadius: radius.md, padding: spacing.md, color: colors.text.primary, minHeight: 110, textAlignVertical: "top", fontSize: 15 },
  input: { backgroundColor: colors.bg.obsidian, borderWidth: 1, borderColor: colors.surface.border, borderRadius: radius.md, padding: spacing.md, color: colors.text.primary, fontSize: 15 },
  fieldLabel: { color: colors.text.secondary, fontSize: 12, marginBottom: 6, fontWeight: "700", letterSpacing: 0.5 },
  actionPill: { flexDirection: "row", alignItems: "center", gap: 8, backgroundColor: colors.surface.card, borderWidth: 1, borderColor: colors.surface.border, borderRadius: radius.pill, paddingHorizontal: spacing.md, paddingVertical: 10 },
  actionPillText: { color: colors.text.primary, fontWeight: "600" },
  submitBtn: { backgroundColor: colors.tactical.telemetry, paddingVertical: spacing.md, borderRadius: radius.md, alignItems: "center", marginTop: spacing.sm },
  submitText: { color: colors.bg.obsidian, fontWeight: "800", fontSize: 16 },
  gpsBar: { flexDirection: "row", alignItems: "center", gap: spacing.xs, paddingVertical: 6, paddingHorizontal: spacing.md, backgroundColor: colors.tactical.safe + "20", borderBottomWidth: 1, borderBottomColor: colors.tactical.safe },
  gpsBarText: { color: colors.tactical.safe, fontSize: 12, fontWeight: "600" },
  gpsToggle: { flexDirection: "row", alignItems: "center", gap: spacing.sm, padding: spacing.md, borderWidth: 1, borderColor: colors.surface.border, borderRadius: radius.md, backgroundColor: colors.surface.card },
  gpsToggleTitle: { color: colors.text.primary, fontWeight: "700", fontSize: 14 },
  gpsToggleSub: { color: colors.text.muted, fontSize: 11 },
  progressBar: { width: "80%", height: 4, backgroundColor: "rgba(255,255,255,0.2)", borderRadius: 2, marginTop: spacing.sm },
  progressFill: { height: "100%", backgroundColor: colors.text.primary, borderRadius: 2 },
  // ---- Panic Confirmation Modal ----
  confirmOverlay: {
    flex: 1,
    backgroundColor: "rgba(0,0,0,0.75)",
    alignItems: "center",
    justifyContent: "center",
    padding: spacing.lg,
  },
  confirmCard: {
    width: "100%",
    maxWidth: 400,
    backgroundColor: colors.surface.card,
    borderRadius: radius.lg,
    borderWidth: 1,
    borderColor: colors.tactical.panic,
    padding: spacing.lg,
    alignItems: "center",
    gap: spacing.md,
  },
  confirmIconBox: {
    width: 72,
    height: 72,
    borderRadius: 36,
    backgroundColor: colors.tactical.panic + "20",
    borderWidth: 2,
    borderColor: colors.tactical.panic,
    alignItems: "center",
    justifyContent: "center",
  },
  confirmTitle: {
    color: colors.text.primary,
    fontSize: 20,
    fontWeight: "800",
    textAlign: "center",
    letterSpacing: 0.3,
  },
  confirmBody: {
    color: colors.text.secondary,
    fontSize: 13,
    lineHeight: 18,
    textAlign: "center",
  },
  confirmActions: {
    flexDirection: "row",
    gap: spacing.sm,
    width: "100%",
    marginTop: spacing.sm,
  },
  confirmBtn: {
    flex: 1,
    minHeight: 52,
    borderRadius: radius.md,
    alignItems: "center",
    justifyContent: "center",
  },
  confirmCancel: {
    backgroundColor: "transparent",
    borderWidth: 1,
    borderColor: colors.surface.border,
  },
  confirmCancelText: {
    color: colors.text.secondary,
    fontSize: 15,
    fontWeight: "700",
    letterSpacing: 1.5,
  },
  confirmAccept: {
    backgroundColor: colors.tactical.panic,
  },
  confirmAcceptText: {
    color: colors.text.primary,
    fontSize: 15,
    fontWeight: "800",
    letterSpacing: 1.5,
  },
});
