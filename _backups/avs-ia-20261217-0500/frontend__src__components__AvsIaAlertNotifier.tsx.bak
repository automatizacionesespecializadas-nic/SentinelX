/**
 * AvsIaAlertNotifier — Popup emergente para alertas de IA/ADAS/DMS/FR.
 *
 * Imita el patrón de ``PanicNotifier``:
 *   - Polling cada 10s a ``/api/avs-ia/alerts?estado=activa``.
 *   - Toast en la esquina superior derecha para cada ID nuevo.
 *   - Sonido corto + mute toggle por usuario (``sx_avs_ia_notif_muted``).
 *   - Click "Ver cámara" → navega a Operaciones → AVS IA.
 *   - El texto principal usa ``alarm_type_label`` (ya decodificado en
 *     el backend a nombres humanos: "Fatiga", "Uso del teléfono",
 *     "Colisión frontal", "Fumar", "Distracción", etc).
 *
 * Diferencias visuales con pánico:
 *   - Color ámbar/naranja en lugar de rojo (no es pánico de persona).
 *   - Ícono de cámara en vez de sirena.
 *   - Prefijo "ALERTA IA" en el título.
 */
import React, { useCallback, useEffect, useRef, useState } from "react";
import { View, Text, TouchableOpacity, StyleSheet, Platform, Linking, Alert } from "react-native";
import { AlertTriangle, X, ExternalLink, Video } from "lucide-react-native";
import { api } from "@/src/api/client";
import { useAuth } from "@/src/context/AuthContext";
import { colors, radius } from "@/src/theme";
import { createThemedStyles } from "@/src/utils/themedStyles";
import { formatTime } from "@/src/utils/datetime";

const SEEN_KEY = "sx_avs_ia_seen_ids";
const MUTE_KEY = "sx_avs_ia_notif_muted";
const POLL_MS = 10_000;
const TOAST_TTL_MS = 45_000;
const MAX_TOASTS = 3;

type AvsAlert = {
  id: string;
  terminal_id: string;
  alarm_type_label?: string | null;
  alarm_bits_decoded?: string[] | null;
  lat?: number | null;
  lon?: number | null;
  speed_kmh?: number | null;
  estado: string;
  received_at?: string | null;
  device_time?: string | null;
  source?: string | null;
  evidence_status?: "pending" | "uploaded" | "failed" | null;
  photo_key?: string | null;
};


/**
 * Identificador visual del DVR: son los mismos seis dígitos impresos en la SIM.
 * La SIM muestra los siete últimos dígitos del Terminal ID omitiendo el último;
 * por eso se toman los seis inmediatamente anteriores al dígito final.
 */
export function getAvsIaTerminalSuffix(terminalId: string | null | undefined): string {
  const digits = String(terminalId || "").replace(/\D/g, "");
  return digits.slice(-7, -1);
}

/** Canal físico por categoría: DMS/FR = cabina CH2; ADAS = frontal CH1. */
export function getAvsIaEventChannel(alert: {
  alarm_type?: number | null;
  event_category?: string | null;
  alarm_type_label?: string | null;
  notification_title?: string | null;
}): number {
  const category = String(alert?.event_category || "").toLowerCase();
  const label = String(alert?.alarm_type_label || alert?.notification_title || "").toLowerCase();
  const type = Number(alert?.alarm_type);
  if (type === 2 || category.includes("adas") || label.includes("adas")) return 1;
  if (type === 1 || type === 3 || category.includes("dms") ||
      category.includes("facial") || category === "fr" ||
      label.includes("dms") || label.includes("facial") ||
      label.includes("reconocimiento facial")) return 2;
  // Mantener compatibilidad con alertas antiguas sin clasificación fiable.
  return 2;
}

// ----- helpers de persistencia -----
function readSeen(): Set<string> {
  if (Platform.OS !== "web") return new Set();
  try {
    const raw = localStorage.getItem(SEEN_KEY);
    return new Set(raw ? (JSON.parse(raw) as string[]) : []);
  } catch { return new Set(); }
}
function writeSeen(s: Set<string>) {
  if (Platform.OS !== "web") return;
  try {
    const arr = Array.from(s).slice(-500);
    localStorage.setItem(SEEN_KEY, JSON.stringify(arr));
  } catch {}
}

// Mismo tono ascendente que el pánico (más corto, menos invasivo).
async function openAlertEvidence(alertId: string, kind: "photo" | "video") {
  // Abrir la pestaña dentro del gesto del usuario evita que el navegador
  // bloquee la URL firmada que llega después de consultar la API.
  const popup = Platform.OS === "web" ? window.open("about:blank", "_blank") : null;
  try {
    // El botón del popup también inicia la recuperación bajo demanda.
    // El endpoint es idempotente: si el MP4 ya está en Bucket responde already_available.
    if (kind === "video") {
      const requested = await api.post(
        `/api/avs-ia/alerts/${encodeURIComponent(alertId)}/request-video`,
        {},
      );
      if (!requested.ok) {
        throw new Error(requested.error || "No se pudo solicitar el video");
      }
    }
    let result: any = null;
    let lastError: any = null;
    for (let attempt = 0; attempt < 16; attempt += 1) {
      try {
        const response = await api.get<{ url: string }>(
          `/api/avs-ia/alerts/${encodeURIComponent(alertId)}/evidence-url?kind=${kind}&slot=completo`
        );
        if (response.ok && response.data?.url) {
          result = response.data;
          break;
        }
        const message = String((response as any)?.error || (response as any)?.message || "");
        const pending = !response.ok && ((response as any)?.status === 404 ||
          message.toLowerCase().includes("todavía no está disponible") ||
          message.toLowerCase().includes("todavia no esta disponible"));
        if (!pending) throw new Error(message || "No se pudo obtener el enlace de evidencia");
        lastError = new Error(kind === "photo" ? "La foto todavía no está disponible" : "El video todavía no está disponible");
      } catch (error: any) {
        lastError = error;
        const message = String(error?.message || error || "").toLowerCase();
        const pending = message.includes("404") || message.includes("todavía no está disponible") ||
          message.includes("todavia no esta disponible");
        if (!pending || attempt === 15) throw error;
      }
      if (attempt < 15) await new Promise(resolve => setTimeout(resolve, 2000));
    }
    if (!result?.url) throw lastError || new Error("La evidencia todavía no está disponible");
    if (popup) popup.location.href = result.url;
    else await Linking.openURL(result.url);
  } catch (error: any) {
    if (popup) popup.close();
    const message = error?.message || (kind === "photo" ? "La foto todavía no está disponible" : "El video todavía no está disponible");
    if (Platform.OS === "web") window.alert(message);
    else Alert.alert("Evidencia de alerta", message);
  }
}

function playChime() {
  if (Platform.OS !== "web") return;
  try {
    const AC = (window as any).AudioContext || (window as any).webkitAudioContext;
    if (!AC) return;
    const ctx = new AC();
    const o = ctx.createOscillator();
    const g = ctx.createGain();
    o.connect(g);
    g.connect(ctx.destination);
    o.type = "triangle";
    o.frequency.setValueAtTime(580, ctx.currentTime);
    o.frequency.exponentialRampToValueAtTime(860, ctx.currentTime + 0.4);
    g.gain.setValueAtTime(0.15, ctx.currentTime);
    g.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.5);
    o.start();
    o.stop(ctx.currentTime + 0.5);
  } catch {}
}

// Hooks públicos para el toggle del header (gemelos de los de pánico).
export function isAvsIaNotifMuted(): boolean {
  if (Platform.OS !== "web") return false;
  try { return localStorage.getItem(MUTE_KEY) === "1"; } catch { return false; }
}
export function setAvsIaNotifMuted(muted: boolean) {
  if (Platform.OS !== "web") return;
  try {
    if (muted) localStorage.setItem(MUTE_KEY, "1");
    else localStorage.removeItem(MUTE_KEY);
    window.dispatchEvent(new Event("sx_avs_ia_notif_change"));
  } catch {}
}

export default function AvsIaAlertNotifier({ onOpen }: { onOpen?: (alert: AvsAlert) => void }) {
  const { user, permisos } = useAuth();
  const [toasts, setToasts] = useState<AvsAlert[]>([]);
  const [muted, setMuted] = useState<boolean>(isAvsIaNotifMuted());
  const seenRef = useRef<Set<string>>(readSeen());
  const firstLoadRef = useRef<boolean>(true);

  useEffect(() => {
    if (Platform.OS !== "web") return;
    const onChange = () => setMuted(isAvsIaNotifMuted());
    window.addEventListener("sx_avs_ia_notif_change", onChange);
    window.addEventListener("storage", onChange);
    return () => {
      window.removeEventListener("sx_avs_ia_notif_change", onChange);
      window.removeEventListener("storage", onChange);
    };
  }, []);

  // Gating por rol. super_admin y admin_empresa bypass.
  // Los demás necesitan ``notif_panico.view`` (reutilizamos el mismo
  // permiso del Centro de Monitoreo — quien ve pánicos también ve
  // alertas IA del flujo operativo).
  const isBypass = user?.role === "super_admin" || user?.role === "admin_empresa";
  const canSee = isBypass || permisos?.notif_panico?.view === true;

  const load = useCallback(async () => {
    if (!canSee) return;
    const r = await api.get<{ alertas: AvsAlert[] }>("/api/avs-ia/alerts?estado=activa&limit=50");
    if (!r.ok) return;
    const items: AvsAlert[] = Array.isArray(r.data?.alertas) ? r.data.alertas : [];
    const seen = seenRef.current;
    const fresh: AvsAlert[] = [];
    for (const it of items) {
      if (!seen.has(it.id)) {
        fresh.push(it);
        seen.add(it.id);
      }
    }
    // Primer ciclo: silencio — solo marcamos como vistas.
    if (firstLoadRef.current) {
      firstLoadRef.current = false;
      writeSeen(seen);
      return;
    }
    if (fresh.length === 0) {
      writeSeen(seen);
      return;
    }
    writeSeen(seen);
    if (!muted) playChime();
    setToasts((prev) => {
      const merged = [...fresh.reverse(), ...prev];
      return merged.slice(0, MAX_TOASTS);
    });
    fresh.forEach((a) => {
      setTimeout(() => {
        setToasts((prev) => prev.filter((t) => t.id !== a.id));
      }, TOAST_TTL_MS);
    });
  }, [canSee, muted]);

  useEffect(() => {
    if (!canSee) return;
    load();
    const id = setInterval(load, POLL_MS);
    return () => clearInterval(id);
  }, [load, canSee]);

  if (!canSee || toasts.length === 0) return null;

  return (
    <View pointerEvents="box-none" style={styles.layer} testID="avs-ia-notifier">
      {toasts.map((a) => {
        const label = a.alarm_type_label || "Evento IA";
        const terminalShort = getAvsIaTerminalSuffix(a.terminal_id) || "?";
        const hasGps = typeof a.lat === "number" && typeof a.lon === "number";
        return (
          <View key={a.id} style={styles.toast} testID={`avs-ia-toast-${a.id}`}>
            <View style={styles.iconWrap}>
              <AlertTriangle size={20} color="#FFFFFF" />
            </View>
            <View style={{ flex: 1, marginLeft: 10 }}>
              <Text style={styles.title}>⚠ ALERTA IA</Text>
              <Text style={styles.body} numberOfLines={2}>
                {label}
                <Text style={styles.cam}> · Cámara {terminalShort}</Text>
              </Text>
              {hasGps && (
                <Text style={styles.meta}>
                  📍 {a.lat?.toFixed(5)}, {a.lon?.toFixed(5)}
                  {typeof a.speed_kmh === "number" ? ` · ${Math.round(a.speed_kmh)} km/h` : ""}
                </Text>
              )}
              <Text style={styles.meta}>
                {a.received_at ? formatTime(a.received_at) : ""}
              </Text>
              <View style={styles.actionsRow}>
                <TouchableOpacity
                  style={styles.openBtn}
                  onPress={() => {
                    onOpen && onOpen(a);
                    setToasts((prev) => prev.filter((t) => t.id !== a.id));
                  }}
                >
                  <ExternalLink size={12} color="#FFFFFF" />
                  <Text style={styles.openBtnText}>Ver cámara</Text>
                </TouchableOpacity>
                <TouchableOpacity
                  style={[styles.videoBtn, { backgroundColor: "#0F766E" }]}
                  onPress={() => openAlertEvidence(a.id, "photo")}
                >
                  <Video size={11} color="#FFFFFF" />
                  <Text style={styles.videoBtnText}>Ver foto</Text>
                </TouchableOpacity>
                <TouchableOpacity
                  style={styles.videoBtn}
                  onPress={() => openAlertEvidence(a.id, "video")}
                >
                  <Video size={11} color="#FFFFFF" />
                  <Text style={styles.videoBtnText}>Ver video</Text>
                </TouchableOpacity>
              </View>
            </View>
            <TouchableOpacity
              onPress={() => setToasts((prev) => prev.filter((t) => t.id !== a.id))}
              hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
              style={styles.closeBtn}
            >
              <X size={16} color={colors.text.muted} />
            </TouchableOpacity>
          </View>
        );
      })}
    </View>
  );
}

const AMBAR = "#F59E0B";
const AMBAR_DARK = "#B45309";

const styles = createThemedStyles(() => StyleSheet.create({
  layer: {
    position: "absolute" as any,
    // Debajo del PanicNotifier (pánico siempre tiene prioridad visual).
    top: 320,
    right: 16,
    zIndex: 9998,
    elevation: 9998,
    gap: 8,
    width: 360,
  },
  toast: {
    flexDirection: "row",
    alignItems: "flex-start",
    backgroundColor: colors.surface.card,
    borderWidth: 1,
    borderColor: AMBAR_DARK,
    borderLeftWidth: 5,
    borderLeftColor: AMBAR,
    borderRadius: radius.md,
    paddingHorizontal: 12,
    paddingVertical: 10,
    shadowColor: "#000",
    shadowOffset: { width: 0, height: 6 },
    shadowOpacity: 0.35,
    shadowRadius: 10,
  },
  iconWrap: {
    width: 36,
    height: 36,
    borderRadius: 8,
    backgroundColor: AMBAR,
    alignItems: "center",
    justifyContent: "center",
  },
  title: {
    color: AMBAR,
    fontSize: 12,
    fontWeight: "800",
    letterSpacing: 0.5,
  },
  body: {
    color: colors.text.primary,
    fontSize: 13,
    fontWeight: "600",
    marginTop: 2,
  },
  cam: {
    color: colors.text.muted,
    fontWeight: "400",
  },
  meta: {
    color: colors.text.muted,
    fontSize: 11,
    marginTop: 2,
  },
  actionsRow: {
    flexDirection: "row",
    alignItems: "center",
    marginTop: 8,
    gap: 6,
  },
  openBtn: {
    flexDirection: "row",
    alignItems: "center",
    backgroundColor: AMBAR,
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: radius.sm,
    gap: 4,
  },
  openBtnText: { color: "#FFFFFF", fontSize: 11, fontWeight: "700" },
  ghostBtn: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: radius.sm,
    borderWidth: 1,
    borderColor: colors.surface.border,
    gap: 4,
    opacity: 0.6,
  },
  ghostBtnText: { color: colors.text.muted, fontSize: 10, fontWeight: "600" },
  videoBtn: { flexDirection: "row", alignItems: "center", backgroundColor: "#2563EB", paddingHorizontal: 10, paddingVertical: 4, borderRadius: radius.sm, gap: 4 },
  videoBtnText: { color: "#FFFFFF", fontSize: 11, fontWeight: "700" },
  closeBtn: { padding: 4, marginLeft: 4 },
}));
