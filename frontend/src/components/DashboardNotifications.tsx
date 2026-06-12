/**
 * DashboardNotifications — fixed 4×2 grid of alert chips above the
 * "Panel Administrativo" header. Layout never scrolls; cells that have
 * a zero counter render as muted placeholders so the grid stays aligned.
 * KPI cards below are intentionally untouched.
 */
import React, { useCallback, useEffect, useState } from "react";
import { View, Text, TouchableOpacity, StyleSheet } from "react-native";
import {
  AlertTriangle,
  BookOpen,
  CalendarClock,
  UserX,
  Crosshair,
  ShieldAlert,
  FileWarning,
  FileClock,
  Camera,
} from "lucide-react-native";
import { api } from "@/src/api/client";
import { useAuth } from "@/src/context/AuthContext";
import { colors, spacing, radius } from "@/src/theme";
import { createThemedStyles } from "@/src/utils/themedStyles";

type Notif = {
  capacitaciones_vencidas: number;
  capacitaciones_7d: number;
  capacitaciones_30d: number;
  panico_activas: number;
  puestos_sin_asignacion_hoy: number;
  portaciones_vencidas?: number;
  portaciones_30d?: number;
  daem_vencidas?: number;
  daem_30d?: number;
  acreditacion_vencidas?: number;
  acreditacion_30d?: number;
};

const POLL_MS = 60_000;

// Fixed slot order — 8 cells in a 4×2 grid (4 above, 4 below).
// Each item declares its color, label and resolver. Cells with n=0 are
// rendered as muted placeholders so the matrix stays aligned at all times.
type SlotDef = {
  key: string;
  label: string;
  color: string;
  Icon: any;
  target: string;
  preset?: string;          // preset filter key applied on the destination CRUD list
  resource: string;         // permission catalog key — banner shown only if user has view
  resolve: (n: Notif) => number;
};
const SLOTS: SlotDef[] = [
  { key: "panic", label: "Pánico sin atender", color: "#B91C1C", Icon: AlertTriangle, target: "panico", resource: "panico", resolve: (n) => n.panico_activas },
  { key: "cap_v", label: "Capacitaciones vencidas", color: "#991B1B", Icon: BookOpen, target: "capacitaciones", resource: "capacitaciones", resolve: (n) => n.capacitaciones_vencidas },
  { key: "cap_30", label: "Capac. vencen ≤ 30 días", color: "#A16207", Icon: CalendarClock, target: "capacitaciones", resource: "capacitaciones", resolve: (n) => n.capacitaciones_30d + n.capacitaciones_7d },
  { key: "asg", label: "Puestos sin asignación hoy", color: "#1D4ED8", Icon: UserX, target: "puestos", preset: "puestos_sin_asignacion_hoy", resource: "puestos", resolve: (n) => n.puestos_sin_asignacion_hoy },
  { key: "port_v", label: "Portaciones vencidas", color: "#7F1D1D", Icon: ShieldAlert, target: "armas", preset: "portaciones_vencidas", resource: "armas", resolve: (n) => n.portaciones_vencidas ?? 0 },
  { key: "port_30", label: "Armas por vencer ≤ 30 días", color: "#92400E", Icon: Crosshair, target: "armas", preset: "portaciones_30d", resource: "armas", resolve: (n) => n.portaciones_30d ?? 0 },
  { key: "daem_v", label: "DAEM vencidas", color: "#9F1239", Icon: FileWarning, target: "empleados", preset: "daem_vencidas", resource: "empleados", resolve: (n) => n.daem_vencidas ?? 0 },
  { key: "daem_30", label: "DAEM por vencer ≤ 30 días", color: "#C2410C", Icon: FileClock, target: "empleados", preset: "daem_30d", resource: "empleados", resolve: (n) => n.daem_30d ?? 0 },
  { key: "acr_v", label: "Acreditaciones vencidas", color: "#5B21B6", Icon: FileWarning, target: "empleados", preset: "acreditacion_vencidas", resource: "empleados", resolve: (n) => n.acreditacion_vencidas ?? 0 },
  { key: "acr_30", label: "Acreditación por vencer ≤ 30 días", color: "#7C3AED", Icon: FileClock, target: "empleados", preset: "acreditacion_30d", resource: "empleados", resolve: (n) => n.acreditacion_30d ?? 0 },
  { key: "cam", label: "Cámaras dañadas", color: "#B91C1C", Icon: Camera, target: "camaras", resource: "camaras", resolve: (n) => (n as any).camaras_danadas ?? 0 },
];

export default function DashboardNotifications({ onNavigate }: { onNavigate?: (target: string, preset?: string) => void }) {
  const { user, permisos } = useAuth();
  const [data, setData] = useState<Notif | null>(null);

  const load = useCallback(async () => {
    const r = await api.get<Notif>("/dashboard/notifications");
    if (r.ok) setData(r.data);
  }, []);

  useEffect(() => {
    load();
    const id = setInterval(load, POLL_MS);
    return () => clearInterval(id);
  }, [load]);

  if (!data) return null;

  // Filter banners by the same permission matrix used for the KPI grid.
  // super_admin and admin_empresa bypass the matrix (always see everything).
  const isBypass = user?.role === "super_admin" || user?.role === "admin_empresa";
  const visibleSlots = SLOTS.filter((s) => {
    if (isBypass) return true;
    return permisos?.[s.resource]?.view === true;
  });

  // If no banner is allowed for this user, render nothing (don't take up vertical space).
  if (visibleSlots.length === 0) return null;

  return (
    <View style={styles.gridWrap} testID="dashboard-notifications">
      {visibleSlots.map(({ key, label, color, Icon, target, preset, resolve }) => {
        const n = resolve(data);
        const muted = n === 0;
        return (
          <TouchableOpacity
            key={key}
            disabled={muted}
            style={[
              styles.chip,
              { borderLeftColor: muted ? colors.surface.border : color },
              muted && { opacity: 0.45 },
            ]}
            onPress={() => onNavigate && onNavigate(target, preset)}
            testID={`notif-${key}`}
          >
            <Icon size={18} color={muted ? colors.text.muted : color} />
            <View style={{ marginLeft: 10, flex: 1 }}>
              <Text style={[styles.chipCount, { color: muted ? colors.text.muted : color }]}>{n}</Text>
              <Text style={styles.chipLabel} numberOfLines={1}>{label}</Text>
            </View>
          </TouchableOpacity>
        );
      })}
    </View>
  );
}

const styles = createThemedStyles(() => StyleSheet.create({
  gridWrap: {
    flexDirection: "row",
    flexWrap: "wrap",
    paddingHorizontal: spacing.sm,
    paddingTop: 0,
    paddingBottom: 4,
    gap: 6,
  },
  chip: {
    flexBasis: "23.5%",
    flexGrow: 1,
    minWidth: 200,
    flexDirection: "row",
    alignItems: "center",
    backgroundColor: colors.surface.card,
    borderWidth: 1,
    borderColor: colors.surface.border,
    borderLeftWidth: 4,
    borderRadius: radius.md,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  chipCount: { fontSize: 19, fontWeight: "800", lineHeight: 22 },
  chipLabel: { color: colors.text.secondary, fontSize: 11, fontWeight: "600", letterSpacing: 0.3 },
}));
