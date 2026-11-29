/**
 * Sentinel X — Rondín Session block (mobile guard screen).
 *
 * Encapsulates the full lifecycle of a patrol session for the guard:
 *  - Idle state: shows green "INICIAR RONDÍN" button (only if puesto.realiza_rondin)
 *  - Active state: shows banner with elapsed time + progress (X/Y points),
 *    plus three buttons: LEER QR, TOMAR FOTO, FINALIZAR RONDÍN
 *
 * Persistence: the active session id is cached locally so the guard can close
 *   the app and resume seamlessly.
 *
 * Offline: each action attempts the network first; failures are silently retried
 *   on next interaction (no complex queue yet — backend is the source of truth).
 */
import React, { useEffect, useRef, useState } from "react";
import {
  View,
  Text,
  TouchableOpacity,
  StyleSheet,
  Alert,
  ActivityIndicator,
  Modal,
} from "react-native";
import { Play, Square, QrCode, Camera as CameraIcon, MapPin } from "lucide-react-native";
import { CameraView, useCameraPermissions } from "expo-camera";
import * as Location from "expo-location";
import { api } from "@/src/api/client";
import { colors, spacing, radius } from "@/src/theme";
import { createThemedStyles } from "@/src/utils/themedStyles";
import { useAuth } from "@/src/context/AuthContext";
import NetInfo from "@react-native-community/netinfo";
import {
  getLocalSession, createLocalSession, setServerId,
  addLocalPunto, addLocalFoto, markFinalizing,
  clearLocalSession, trySyncLocalSession,
} from "@/src/offline/rondinSync";
import { savePhotoToDisk } from "@/src/offline/photoStorage";

type Sesion = {
  id: string;
  estado: "en_curso" | "finalizado";
  fecha_inicio: string;
  puntos_leidos: Array<{ punto_id?: string; nombre_punto?: string; leido_at: string }>;
  fotos: Array<{ tomada_at: string }>;
  puesto_id?: string;
};

type Props = {
  /** True if the assigned puesto has realiza_rondin === true */
  enabled: boolean;
  /** Name of the puesto, displayed in the action card */
  puestoName?: string;
};

export default function RondinSession({ enabled, puestoName }: Props) {
  const { user } = useAuth();
  const userId = user?.id || "";
  const [sesion, setSesion] = useState<Sesion | null>(null);
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [expected, setExpected] = useState<{ total: number; completados: number }>({ total: 0, completados: 0 });
  const [scannerVisible, setScannerVisible] = useState(false);
  const [cameraVisible, setCameraVisible] = useState(false);
  const [permission, requestPermission] = useCameraPermissions();
  const cameraRef = useRef<CameraView | null>(null);
  const scanLocked = useRef(false);

  // FASE 2.1 OFFLINE — Auto-sync cuando la red vuelve.
  useEffect(() => {
    if (!userId) return;
    const unsub = NetInfo.addEventListener(async (state) => {
      const online = !!state.isConnected && state.isInternetReachable !== false;
      if (online) {
        try {
          const r = await trySyncLocalSession(userId);
          // Si el sync finaliza la sesión, recargamos desde server.
          if (r.finalized) {
            setSesion(null);
          } else if (r.startedServer || r.puntosSynced > 0 || r.fotosSynced > 0) {
            // Refrescar desde server para reflejar estado real.
            const res = await api.get<Sesion | null>("/rondines/sesion/activa");
            if (res.ok) setSesion(res.data || null);
          }
        } catch {}
      }
    });
    return () => unsub();
  }, [userId]);

  // Load active session on mount. Fallback: si no hay red o server no
  // tiene sesión, hidratar desde la sesión local offline (si existe).
  useEffect(() => {
    let active = true;
    (async () => {
      const res = await api.get<Sesion | null>("/rondines/sesion/activa");
      if (!active) return;
      if (res.ok && res.data) {
        setSesion(res.data);
        setLoading(false);
        return;
      }
      // No hay sesión online — chequear sesión local offline.
      if (userId) {
        const local = await getLocalSession(userId);
        if (local) {
          setSesion({
            id: local.server_id || local.local_id,
            estado: local.status === "finalizando" ? "finalizado" : "en_curso",
            fecha_inicio: local.started_at,
            puntos_leidos: local.puntos.map((p) => ({
              qr_codigo: p.qr_codigo, nombre_punto: p.server_nombre, leido_at: p.leido_at,
            })) as any,
            fotos: local.fotos.map((f) => ({ tomada_at: f.tomada_at })),
            puesto_id: local.puesto_id || undefined,
          });
        }
      }
      setLoading(false);
    })();
    return () => { active = false; };
  }, [userId]);

  // Refresh expected points whenever the session changes
  useEffect(() => {
    if (!sesion?.id) {
      setExpected({ total: 0, completados: 0 });
      return;
    }
    let active = true;
    (async () => {
      const res = await api.get<{ total: number; completados: number }>(`/rondines/sesion/${sesion.id}/puntos-esperados`);
      if (active && res.ok && res.data) {
        setExpected({ total: res.data.total || 0, completados: res.data.completados || 0 });
      }
    })();
    return () => {
      active = false;
    };
  }, [sesion?.id, sesion?.puntos_leidos?.length]);

  // Elapsed-time ticker
  useEffect(() => {
    if (!sesion || sesion.estado !== "en_curso") {
      setElapsedSec(0);
      return;
    }
    const start = new Date(sesion.fecha_inicio).getTime();
    const tick = () => setElapsedSec(Math.max(0, Math.floor((Date.now() - start) / 1000)));
    tick();
    const t = setInterval(tick, 1000);
    return () => clearInterval(t);
  }, [sesion]);

  async function getCoords(): Promise<{ lat?: number; lng?: number }> {
    try {
      const { status } = await Location.getForegroundPermissionsAsync();
      if (status !== "granted") {
        const req = await Location.requestForegroundPermissionsAsync();
        if (req.status !== "granted") return {};
      }
      const loc = await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Balanced });
      return { lat: loc.coords.latitude, lng: loc.coords.longitude };
    } catch {
      return {};
    }
  }

  async function ensureCameraPermission(): Promise<boolean> {
    if (permission?.granted) return true;
    if (permission && !permission.canAskAgain) {
      Alert.alert(
        "Permiso de cámara",
        "Necesitamos acceso a la cámara para escanear los QR y tomar fotos del rondín. Por favor habilítelo en Configuración.",
      );
      return false;
    }
    const res = await requestPermission();
    return !!res?.granted;
  }

  // ---- Actions ----
  const onIniciar = () => {
    Alert.alert(
      "Iniciar rondín",
      `¿Deseas iniciar el rondín ahora${puestoName ? ` en ${puestoName}` : ""}?`,
      [
        { text: "Cancelar", style: "cancel" },
        {
          text: "Iniciar",
          style: "default",
          onPress: async () => {
            setSubmitting(true);
            const coords = await getCoords();
            // FASE 2.1 OFFLINE — intento online primero; si falla, creo sesión local.
            const res = await api.post<Sesion>("/rondines/sesion/iniciar", { ...coords });
            setSubmitting(false);
            if (res.ok && res.data) {
              setSesion(res.data);
              // Limpiar cualquier sesión local huérfana previa.
              if (userId) await clearLocalSession(userId);
            } else if ((res as any).status === 0 || !(res as any).status) {
              // Red caída → crear sesión local.
              if (!userId) {
                Alert.alert("No se pudo iniciar", "Sesión no detectada.");
                return;
              }
              const local = await createLocalSession({ userId, puestoId: undefined, coords });
              setSesion({
                id: local.local_id,
                estado: "en_curso",
                fecha_inicio: local.started_at,
                puntos_leidos: [],
                fotos: [],
              });
            } else {
              Alert.alert("No se pudo iniciar", (res as any).error || "Error");
            }
          },
        },
      ],
    );
  };

  const onFinalizar = () => {
    if (!sesion) return;
    const completados = expected.completados;
    const total = expected.total;
    const faltantes = total > 0 ? total - completados : 0;
    const msg =
      total > 0
        ? `Has escaneado ${completados} de ${total} puntos. ${faltantes > 0 ? `Faltan ${faltantes} punto(s) por leer.` : "Rondín completo."}`
        : `Has registrado ${sesion.puntos_leidos.length} punto(s) y ${sesion.fotos.length} foto(s).`;
    Alert.alert(
      "Finalizar rondín",
      `${msg}\n\n¿Confirmas finalizar?`,
      [
        { text: "Cancelar", style: "cancel" },
        {
          text: "Finalizar",
          style: "destructive",
          onPress: async () => {
            setSubmitting(true);
            const coords = await getCoords();
            // FASE 2.1 OFFLINE — si la sesión local existe pero no tiene
            // server_id, marcamos como "finalizando" y dejamos que el
            // sync corra todo al volver red. Si tiene server_id, intentamos
            // POST directo; en caso de fallo, igual marcamos finalizando.
            const local = userId ? await getLocalSession(userId) : null;
            const isLocalSession = !!local && !local.server_id;

            if (!isLocalSession) {
              const res = await api.post(`/rondines/sesion/${sesion.id}/finalizar`, { ...coords });
              setSubmitting(false);
              if (res.ok) {
                setSesion(null);
                if (userId) await clearLocalSession(userId);
                return;
              }
              if ((res as any).status === 0 || !(res as any).status) {
                // red caída — marcamos finalizando local y UI limpia
                if (userId) {
                  // Si todavía no había sesión local, creamos una stub mínima para el sync.
                  if (!local) {
                    await createLocalSession({ userId, puestoId: undefined, coords: undefined });
                    await setServerId(userId, sesion.id);
                  }
                  await markFinalizing(userId, coords);
                }
                setSesion(null);
                Alert.alert("Rondín finalizado (offline)", "Se enviará al volver la conexión.");
                return;
              }
              Alert.alert("No se pudo finalizar", (res as any).error || "Error");
              return;
            }

            // Sesión local pura
            if (userId) {
              await markFinalizing(userId, coords);
              // Intento inmediato de sync (si hay red pero el /iniciar falló antes).
              try { await trySyncLocalSession(userId); } catch {}
            }
            setSubmitting(false);
            setSesion(null);
            Alert.alert("Rondín finalizado", "Se enviará al volver la conexión si no se pudo ahora.");
          },
        },
      ],
    );
  };

  const onLeerQR = async () => {
    const ok = await ensureCameraPermission();
    if (!ok) return;
    scanLocked.current = false;
    setScannerVisible(true);
  };

  const onScanned = async ({ data }: { data: string }) => {
    if (scanLocked.current || !sesion) return;
    // Prevención LOCAL de duplicados — evita ida-vuelta al backend cuando
    // el guarda escanea por error 2 veces el mismo punto en la misma sesión.
    const yaLeido = (Array.isArray(sesion.puntos_leidos) ? sesion.puntos_leidos : []).some((p: any) =>
      p?.qr_codigo === data || p?.codigo === data,
    );
    if (yaLeido) {
      scanLocked.current = true;
      setScannerVisible(false);
      Alert.alert("⚠️ QR ya leído", "Este punto de control ya fue escaneado en esta sesión. Diríjase al siguiente.");
      setTimeout(() => { scanLocked.current = false; }, 1500);
      return;
    }
    scanLocked.current = true;
    setScannerVisible(false);
    setSubmitting(true);
    const coords = await getCoords();
    // FASE 2.1 OFFLINE — si no hay red o la sesión es local (sin server_id),
    // guardamos el punto localmente. El sync se encarga al volver red.
    const local = userId ? await getLocalSession(userId) : null;
    const isLocalSession = !!local && !local.server_id;

    if (!isLocalSession) {
      const res = await api.post<{ ok: boolean; punto: any; total_puntos: number }>(
        `/rondines/sesion/${sesion.id}/punto`,
        { qr_codigo: data, ...coords },
      );
      setSubmitting(false);
      if (res.ok && res.data) {
        setSesion((s) =>
          s ? { ...s, puntos_leidos: [...(Array.isArray(s.puntos_leidos) ? s.puntos_leidos : []), res.data!.punto] } : s,
        );
        Alert.alert("✓ Punto registrado", res.data.punto?.nombre_punto ? `${res.data.punto.nombre_punto}` : `QR escaneado`);
        return;
      }
      if ((res as any).status === 409) {
        Alert.alert("⚠️ Punto ya leído", (res as any).error || "Este punto ya fue escaneado.");
        return;
      }
      // Red caída → fallback a local.
      if ((res as any).status === 0 || !(res as any).status) {
        if (userId) await addLocalPunto(userId, data, coords);
        setSesion((s) =>
          s ? { ...s, puntos_leidos: [...(s.puntos_leidos || []), { qr_codigo: data, leido_at: new Date().toISOString() } as any] } : s,
        );
        Alert.alert("✓ Punto registrado (offline)", "Se sincronizará al volver la conexión.");
        return;
      }
      Alert.alert("No se pudo registrar", (res as any).error || "Error");
      return;
    }

    // Sesión local pura (sin server_id todavía)
    if (userId) await addLocalPunto(userId, data, coords);
    setSesion((s) =>
      s ? { ...s, puntos_leidos: [...(s.puntos_leidos || []), { qr_codigo: data, leido_at: new Date().toISOString() } as any] } : s,
    );
    setSubmitting(false);
    Alert.alert("✓ Punto registrado (offline)", "Se sincronizará al volver la conexión.");
  };

  const onTomarFoto = async () => {
    const ok = await ensureCameraPermission();
    if (!ok) return;
    setCameraVisible(true);
  };

  const capturePhoto = async () => {
    if (!cameraRef.current || !sesion) return;
    setSubmitting(true);
    try {
      const photo = await cameraRef.current.takePictureAsync({
        quality: 0.5,            // medium quality (~200-400KB)
        base64: true,
        skipProcessing: true,
      });
      if (!photo?.base64) {
        setSubmitting(false);
        return;
      }
      setCameraVisible(false);
      const coords = await getCoords();
      const dataUri = `data:image/jpeg;base64,${photo.base64}`;

      // FASE 2.1 OFFLINE — chequear si estamos en sesión local o red caída.
      const local = userId ? await getLocalSession(userId) : null;
      const isLocalSession = !!local && !local.server_id;

      if (!isLocalSession) {
        const res = await api.post(`/rondines/sesion/${sesion.id}/foto`, {
          foto_base64: dataUri,
          ...coords,
        });
        setSubmitting(false);
        if (res.ok) {
          setSesion((s) => s ? { ...s, fotos: [...(s.fotos || []), { tomada_at: new Date().toISOString() }] } : s);
          Alert.alert("📸 Foto guardada", "Documentación registrada");
          return;
        }
        // Red caída → fallback local
        if ((res as any).status === 0 || !(res as any).status) {
          const localUri = await savePhotoToDisk(`rondin-foto-${Date.now()}`, { base64: photo.base64 });
          if (localUri && userId) {
            await addLocalFoto(userId, localUri, coords);
            setSesion((s) => s ? { ...s, fotos: [...(s.fotos || []), { tomada_at: new Date().toISOString() }] } : s);
            Alert.alert("📸 Foto guardada (offline)", "Se subirá al volver la conexión.");
            return;
          }
        }
        Alert.alert("No se pudo guardar", (res as any).error || "Error");
        return;
      }

      // Sesión local pura — foto a disco directo.
      const localUri = await savePhotoToDisk(`rondin-foto-${Date.now()}`, { base64: photo.base64 });
      if (localUri && userId) {
        await addLocalFoto(userId, localUri, coords);
        setSesion((s) => s ? { ...s, fotos: [...(s.fotos || []), { tomada_at: new Date().toISOString() }] } : s);
      }
      setSubmitting(false);
      Alert.alert("📸 Foto guardada (offline)", "Se subirá al volver la conexión.");
    } catch (e: any) {
      setSubmitting(false);
      Alert.alert("Error", e?.message || "No se pudo capturar la foto");
    }
  };

  // ---- Render ----
  if (loading) {
    return null;
  }

  // Idle: enabled but no active session → big green "INICIAR RONDÍN"
  if (!sesion) {
    if (!enabled) return null; // hide block entirely if puesto doesn't do rondines
    return (
      <View style={styles.idleCard}>
        <TouchableOpacity
          style={styles.startBtn}
          onPress={onIniciar}
          disabled={submitting}
          testID="rondin-iniciar"
          activeOpacity={0.85}
        >
          {submitting ? (
            <ActivityIndicator color={colors.bg.obsidian} />
          ) : (
            <>
              <Play size={26} color={colors.bg.obsidian} fill={colors.bg.obsidian} />
              <Text style={styles.startBtnText}>INICIAR RONDÍN</Text>
            </>
          )}
        </TouchableOpacity>
        <Text style={styles.idleHint}>Presione para abrir una sesión de patrullaje</Text>
      </View>
    );
  }

  // Active session
  const minutes = Math.floor(elapsedSec / 60);
  const seconds = elapsedSec % 60;
  const timeStr = `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;

  return (
    <View style={styles.activeBlock}>
      {/* Banner with progress */}
      <View style={styles.banner}>
        <View style={styles.dotLive} />
        <View style={{ flex: 1 }}>
          <Text style={styles.bannerTitle}>RONDÍN EN CURSO</Text>
          <Text style={styles.bannerStats}>
            ⏱ {timeStr} · 📍 {expected.total > 0 ? `${expected.completados} de ${expected.total}` : `${sesion.puntos_leidos.length} pts`} · 📸 {sesion.fotos.length}
          </Text>
        </View>
      </View>

      {/* Action buttons (3) */}
      <View style={styles.actionRow}>
        <TouchableOpacity
          style={[styles.actionBtn, { backgroundColor: colors.tactical.telemetry }]}
          onPress={onLeerQR}
          disabled={submitting}
          testID="rondin-leer-qr"
          activeOpacity={0.85}
        >
          <QrCode size={22} color={colors.bg.obsidian} />
          <Text style={styles.actionText}>LEER QR</Text>
        </TouchableOpacity>

        <TouchableOpacity
          style={[styles.actionBtn, { backgroundColor: colors.tactical.warning }]}
          onPress={onTomarFoto}
          disabled={submitting}
          testID="rondin-tomar-foto"
          activeOpacity={0.85}
        >
          <CameraIcon size={22} color={colors.bg.obsidian} />
          <Text style={styles.actionText}>TOMAR FOTO</Text>
        </TouchableOpacity>

        <TouchableOpacity
          style={[styles.actionBtn, { backgroundColor: colors.tactical.panic }]}
          onPress={onFinalizar}
          disabled={submitting}
          testID="rondin-finalizar"
          activeOpacity={0.85}
        >
          <Square size={22} color="#FFFFFF" fill="#FFFFFF" />
          <Text style={[styles.actionText, { color: "#FFFFFF" }]}>FINALIZAR</Text>
        </TouchableOpacity>
      </View>

      {/* QR scanner overlay */}
      <Modal visible={scannerVisible} animationType="slide" onRequestClose={() => setScannerVisible(false)}>
        <View style={{ flex: 1, backgroundColor: "#000" }}>
          <CameraView
            style={{ flex: 1 }}
            facing="back"
            barcodeScannerSettings={{ barcodeTypes: ["qr"] }}
            onBarcodeScanned={onScanned}
          />
          <View style={styles.cameraOverlay}>
            <Text style={styles.cameraHint}>Apunte al código QR del punto de control</Text>
            <TouchableOpacity style={styles.cameraCancel} onPress={() => setScannerVisible(false)}>
              <Text style={styles.cameraCancelText}>CANCELAR</Text>
            </TouchableOpacity>
          </View>
        </View>
      </Modal>

      {/* Photo capture overlay */}
      <Modal visible={cameraVisible} animationType="slide" onRequestClose={() => setCameraVisible(false)}>
        <View style={{ flex: 1, backgroundColor: "#000" }}>
          <CameraView ref={cameraRef as any} style={{ flex: 1 }} facing="back" />
          <View style={styles.cameraOverlay}>
            <Text style={styles.cameraHint}>Documentar rondín</Text>
            <View style={{ flexDirection: "row", gap: 16 }}>
              <TouchableOpacity style={styles.cameraCancel} onPress={() => setCameraVisible(false)}>
                <Text style={styles.cameraCancelText}>CANCELAR</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={[styles.cameraCancel, { backgroundColor: colors.tactical.warning, borderColor: colors.tactical.warning }]}
                onPress={capturePhoto}
                disabled={submitting}
              >
                {submitting ? (
                  <ActivityIndicator color={colors.bg.obsidian} />
                ) : (
                  <Text style={[styles.cameraCancelText, { color: colors.bg.obsidian }]}>📸 CAPTURAR</Text>
                )}
              </TouchableOpacity>
            </View>
          </View>
        </View>
      </Modal>

      {submitting && (
        <View style={styles.submittingOverlay} pointerEvents="none">
          <ActivityIndicator color={colors.tactical.telemetry} size="large" />
        </View>
      )}
    </View>
  );
}

const styles: any = createThemedStyles(() => StyleSheet.create({
  idleCard: {
    alignItems: "center",
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.md,
  },
  startBtn: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: spacing.sm,
    backgroundColor: colors.tactical.safe,
    paddingHorizontal: spacing.xl,
    paddingVertical: spacing.lg,
    borderRadius: radius.lg,
    minWidth: 240,
    minHeight: 64,
    elevation: 4,
    shadowColor: colors.tactical.safe,
    shadowOpacity: 0.4,
    shadowRadius: 8,
    shadowOffset: { width: 0, height: 4 },
  },
  startBtnText: {
    color: colors.bg.obsidian,
    fontSize: 18,
    fontWeight: "900",
    letterSpacing: 1.5,
  },
  idleHint: {
    color: colors.text.muted,
    fontSize: 11,
    marginTop: spacing.sm,
    textAlign: "center",
  },
  activeBlock: {
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    gap: spacing.sm,
  },
  banner: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
    backgroundColor: colors.tactical.safe + "22",
    borderWidth: 1,
    borderColor: colors.tactical.safe,
    borderRadius: radius.md,
    padding: spacing.md,
  },
  dotLive: {
    width: 12,
    height: 12,
    borderRadius: 6,
    backgroundColor: colors.tactical.safe,
  },
  bannerTitle: { color: colors.text.primary, fontSize: 13, fontWeight: "800", letterSpacing: 1 },
  bannerStats: { color: colors.text.secondary, fontSize: 12, marginTop: 2 },
  actionRow: {
    flexDirection: "row",
    gap: spacing.sm,
  },
  actionBtn: {
    flex: 1,
    minHeight: 76,
    paddingVertical: spacing.sm,
    borderRadius: radius.md,
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
  },
  actionText: {
    color: colors.bg.obsidian,
    fontSize: 11,
    fontWeight: "900",
    letterSpacing: 0.8,
  },
  cameraOverlay: {
    position: "absolute",
    bottom: 0,
    left: 0,
    right: 0,
    padding: spacing.lg,
    alignItems: "center",
    gap: spacing.md,
    backgroundColor: "rgba(0,0,0,0.55)",
  },
  cameraHint: { color: "#FFFFFF", fontSize: 14, textAlign: "center", fontWeight: "600" },
  cameraCancel: {
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
    borderRadius: radius.md,
    backgroundColor: "rgba(255,255,255,0.12)",
    borderWidth: 1,
    borderColor: "#FFFFFF",
  },
  cameraCancelText: { color: "#FFFFFF", fontSize: 13, fontWeight: "800", letterSpacing: 1 },
  submittingOverlay: {
    ...((StyleSheet as any).absoluteFillObject as any),
    backgroundColor: "rgba(0,0,0,0.3)",
    alignItems: "center",
    justifyContent: "center",
  },
}));
