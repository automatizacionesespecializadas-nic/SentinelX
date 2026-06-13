/**
 * PanicNotifier — Aviso emergente global cuando llega un pánico nuevo.
 *
 * - Monta sólo si el rol del usuario tiene `notif_panico.view` activado en
 *   la matriz de permisos (super_admin / admin_empresa hacen bypass).
 * - Polling cada 10s a /panico?estado=activa. Detecta IDs nuevos comparando
 *   contra un set persistido en localStorage (`sx_panic_seen_ids`).
 * - Para cada ID nuevo agrega un toast en la esquina superior derecha con
 *   ícono de sirena, nombre del oficial, observaciones y timestamp.
 * - Sonido corto de aviso (1.5 s, tono ascendente) cuando llega uno nuevo.
 * - Cada usuario puede silenciar/activar los avisos con `togglePanicNotifEnabled`,
 *   estado en localStorage (`sx_panic_notif_muted` → '1' = muteado).
 *
 * Para silenciar: usar el helper `usePanicNotifEnabled()` en la cabecera.
 */
import React, { useCallback, useEffect, useRef, useState } from "react";
import { View, Text, TouchableOpacity, StyleSheet, Platform } from "react-native";
import { Siren, X, ExternalLink } from "lucide-react-native";
import { api } from "@/src/api/client";
import { useAuth } from "@/src/context/AuthContext";
import { colors, spacing, radius } from "@/src/theme";
import { createThemedStyles } from "@/src/utils/themedStyles";
import { formatTime } from "@/src/utils/datetime";

const SEEN_KEY = "sx_panic_seen_ids";
const MUTE_KEY = "sx_panic_notif_muted";
const POLL_MS = 10_000;
const TOAST_TTL_MS = 30_000;
const MAX_TOASTS = 4;

type Alerta = {
  id: string;
  oficial_nombre?: string;
  empleado_id?: string;
  observaciones?: string | null;
  lat?: number | null;
  lng?: number | null;
  estado: string;
  created_at: string;
};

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
    // Cap a las 500 IDs más recientes para evitar crecimiento ilimitado.
    const arr = Array.from(s).slice(-500);
    localStorage.setItem(SEEN_KEY, JSON.stringify(arr));
  } catch {}
}

// ----- hook público para el toggle del header -----
export function isPanicNotifMuted(): boolean {
  if (Platform.OS !== "web") return false;
  try { return localStorage.getItem(MUTE_KEY) === "1"; } catch { return false; }
}
export function setPanicNotifMuted(muted: boolean) {
  if (Platform.OS !== "web") return;
  try {
    localStorage.setItem(MUTE_KEY, muted ? "1" : "0");
    // emit evento para que el componente reaccione sin recargar
    window.dispatchEvent(new Event("sx_panic_notif_change"));
  } catch {}
}

// ----- chime corto (Web Audio API) -----
function playChime() {
  if (Platform.OS !== "web") return;
  try {
    const Ctx = (window as any).AudioContext || (window as any).webkitAudioContext;
    if (!Ctx) return;
    const ctx = new Ctx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = "sine";
    osc.frequency.setValueAtTime(880, ctx.currentTime);
    osc.frequency.exponentialRampToValueAtTime(1320, ctx.currentTime + 0.18);
    osc.frequency.exponentialRampToValueAtTime(660, ctx.currentTime + 0.45);
    gain.gain.setValueAtTime(0.0001, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.22, ctx.currentTime + 0.04);
    gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.7);
    osc.connect(gain).connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.75);
    setTimeout(() => { try { ctx.close(); } catch {} }, 900);
  } catch {}
}

export default function PanicNotifier({
  onOpen,
}: {
  /** Callback cuando el usuario hace click en "Ver" → navegar al tab pánico. */
  onOpen?: () => void;
}) {
  const { user, permisos } = useAuth();
  const [toasts, setToasts] = useState<Alerta[]>([]);
  const seenRef = useRef<Set<string>>(readSeen());
  const [muted, setMuted] = useState<boolean>(isPanicNotifMuted());
  const firstLoadRef = useRef<boolean>(true);

  // Reaccionar a cambios del toggle en el header (mismo tab o entre tabs).
  useEffect(() => {
    if (Platform.OS !== "web") return;
    const onChange = () => setMuted(isPanicNotifMuted());
    window.addEventListener("sx_panic_notif_change", onChange);
    window.addEventListener("storage", onChange);
    return () => {
      window.removeEventListener("sx_panic_notif_change", onChange);
      window.removeEventListener("storage", onChange);
    };
  }, []);

  // Gating por permiso. super_admin y admin_empresa bypass.
  const isBypass = user?.role === "super_admin" || user?.role === "admin_empresa";
  const canSee = isBypass || permisos?.notif_panico?.view === true;

  const load = useCallback(async () => {
    if (!canSee) return;
    const r = await api.listPanico("activa");
    if (!r.ok) return;
    const items: Alerta[] = Array.isArray(r.data) ? r.data : [];
    const seen = seenRef.current;
    const fresh: Alerta[] = [];
    for (const it of items) {
      if (!seen.has(it.id)) {
        fresh.push(it);
        seen.add(it.id);
      }
    }
    // Primer ciclo: marcar todas las activas como "ya vistas" sin
    // disparar toast. Esto evita un torrente al iniciar sesión cuando
    // ya hay pánicos abiertos. A partir del 2do ciclo SÍ se notifica.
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
    // FIFO de toasts (los más recientes arriba).
    setToasts((prev) => {
      const merged = [...fresh.reverse(), ...prev];
      return merged.slice(0, MAX_TOASTS);
    });
    // Auto-dismiss de cada toast a los 30s.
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
    <View pointerEvents="box-none" style={styles.layer} testID="panic-notifier">
      {toasts.map((a) => (
        <View key={a.id} style={styles.toast} testID={`panic-toast-${a.id}`}>
          <View style={styles.iconWrap}>
            <Siren size={22} color="#FFFFFF" />
          </View>
          <View style={{ flex: 1, marginLeft: 10 }}>
            <Text style={styles.title}>¡PÁNICO ACTIVO!</Text>
            <Text style={styles.body} numberOfLines={1}>
              {a.oficial_nombre || "Oficial"}
              {a.observaciones ? ` · ${a.observaciones}` : ""}
            </Text>
            <Text style={styles.meta}>{formatTime(a.created_at)}</Text>
            <View style={styles.actionsRow}>
              <TouchableOpacity
                style={styles.openBtn}
                onPress={() => {
                  onOpen && onOpen();
                  setToasts((prev) => prev.filter((t) => t.id !== a.id));
                }}
              >
                <ExternalLink size={12} color="#FFFFFF" />
                <Text style={styles.openBtnText}>Ver detalle</Text>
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
      ))}
    </View>
  );
}

const styles = createThemedStyles(() => StyleSheet.create({
  layer: {
    position: "absolute" as any,
    top: 70,
    right: 16,
    zIndex: 9999,
    elevation: 9999,
    gap: 8,
    width: 360,
  },
  toast: {
    flexDirection: "row",
    alignItems: "flex-start",
    backgroundColor: colors.surface.card,
    borderWidth: 1,
    borderColor: "#7F1D1D",
    borderLeftWidth: 5,
    borderLeftColor: "#DC2626",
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
    backgroundColor: "#DC2626",
    alignItems: "center",
    justifyContent: "center",
  },
  title: {
    color: "#DC2626",
    fontSize: 13,
    fontWeight: "800",
    letterSpacing: 0.5,
  },
  body: {
    color: colors.text.primary,
    fontSize: 13,
    fontWeight: "600",
    marginTop: 2,
  },
  meta: {
    color: colors.text.muted,
    fontSize: 11,
    marginTop: 2,
  },
  actionsRow: {
    flexDirection: "row",
    marginTop: 8,
  },
  openBtn: {
    flexDirection: "row",
    alignItems: "center",
    backgroundColor: "#DC2626",
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: radius.sm,
    gap: 4,
  },
  openBtnText: { color: "#FFFFFF", fontSize: 11, fontWeight: "700" },
  closeBtn: { padding: 4, marginLeft: 4 },
}));
