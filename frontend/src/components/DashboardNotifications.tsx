/**
 * DashboardNotifications — Semáforo individual por etiqueta.
 * Una tarjeta por indicador, color de barra lateral según estado:
 *   - Vencidas:      verde si 0, rojo si >0
 *   - ≤ 30 días:     verde si 0, naranja si >0
 *   - Cámaras:       verde si 0 reportadas, rojo si >0
 *
 * El layout mantiene la rejilla 4×N de antes. Las tarjetas en verde se
 * muestran con opacidad ligera para destacar las que requieren acción.
 */
import React, { useCallback, useEffect, useState } from "react";
import { View, Text, TouchableOpacity, StyleSheet } from "react-native";
import {
  BookOpen,
  CalendarClock,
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
  camaras_danadas?: number;
};

const POLL_MS = 60_000;

// Paleta semáforo
const SEM_OK = "#16A34A";    // verde
const SEM_WARN = "#EAB308";  // amarillo — sólo "por vencer" (≤ 30 días)
const SEM_BAD = "#DC2626";   // rojo

// kind:
//  - 'vencidas' → verde si 0, rojo si >0
//  - 'porvencer'→ verde si 0, naranja si >0
//  - 'binary'   → verde si 0, rojo si >0 (cámaras)
type SlotDef = {
  key: string;
  label: string;
  Icon: any;
  target: string;
  preset?: string;
  resource: string;
  kind: "vencidas" | "porvencer" | "binary";
  resolve: (n: Notif) => number;
};

const SLOTS: SlotDef[] = [
  // Capacitaciones
  { key: "cap_v",  label: "Capacitaciones vencidas",         Icon: BookOpen,      target: "capacitaciones", preset: "capacitaciones_vencidas", resource: "capacitaciones", kind: "vencidas",  resolve: (n) => n.capacitaciones_vencidas ?? 0 },
  { key: "cap_30", label: "Capac. vencen ≤ 30 días",         Icon: CalendarClock, target: "capacitaciones", preset: "capacitaciones_30d",      resource: "capacitaciones", kind: "porvencer", resolve: (n) => (n.capacitaciones_7d ?? 0) + (n.capacitaciones_30d ?? 0) },
  // Portaciones
  { key: "port_v",  label: "Portaciones vencidas",            Icon: ShieldAlert, target: "armas", preset: "portaciones_vencidas", resource: "armas", kind: "vencidas",  resolve: (n) => n.portaciones_vencidas ?? 0 },
  { key: "port_30", label: "Portaciones por vencer ≤ 30 días", Icon: Crosshair,  target: "armas", preset: "portaciones_30d",      resource: "armas", kind: "porvencer", resolve: (n) => n.portaciones_30d ?? 0 },
  // DAEM
  { key: "daem_v",  label: "DAEM vencidas",                   Icon: FileWarning, target: "empleados", preset: "daem_vencidas", resource: "empleados", kind: "vencidas",  resolve: (n) => n.daem_vencidas ?? 0 },
  { key: "daem_30", label: "DAEM por vencer ≤ 30 días",       Icon: FileClock,   target: "empleados", preset: "daem_30d",      resource: "empleados", kind: "porvencer", resolve: (n) => n.daem_30d ?? 0 },
  // Acreditaciones
  { key: "acr_v",  label: "Acreditaciones vencidas",          Icon: FileWarning, target: "empleados", preset: "acreditacion_vencidas", resource: "empleados", kind: "vencidas",  resolve: (n) => n.acreditacion_vencidas ?? 0 },
  { key: "acr_30", label: "Acreditación por vencer ≤ 30 días", Icon: FileClock,  target: "empleados", preset: "acreditacion_30d",      resource: "empleados", kind: "porvencer", resolve: (n) => n.acreditacion_30d ?? 0 },
  // Cámaras dañadas
  { key: "cam",    label: "Cámaras dañadas",                  Icon: Camera,      target: "camaras", resource: "camaras", kind: "binary",  resolve: (n) => n.camaras_danadas ?? 0 },
];

function statusColor(value: number, kind: SlotDef["kind"]): string {
  if (value === 0) return SEM_OK;
  if (kind === "porvencer") return SEM_WARN;
  return SEM_BAD; // vencidas | binary
}

export default function DashboardNotifications({
  onNavigate,
}: {
  onNavigate?: (target: string, preset?: string) => void;
}) {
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

  const isBypass = user?.role === "super_admin" || user?.role === "admin_empresa";
  const visibleSlots = SLOTS.filter((s) => {
    if (isBypass) return true;
    return permisos?.[s.resource]?.view === true;
  });

  if (visibleSlots.length === 0) return null;

  return (
    <View style={styles.gridWrap} testID="dashboard-notifications">
      {visibleSlots.map(({ key, label, Icon, target, preset, kind, resolve }) => {
        const n = resolve(data);
        const color = statusColor(n, kind);
        const isOk = color === SEM_OK;
        return (
          <TouchableOpacity
            key={key}
            disabled={isOk}
            style={[
              styles.chip,
              { borderLeftColor: color },
              isOk && { opacity: 0.55 },
            ]}
            onPress={() => onNavigate && onNavigate(target, preset)}
            testID={`notif-${key}`}
          >
            <Icon size={18} color={color} />
            <View style={{ marginLeft: 10, flex: 1 }}>
              <Text style={[styles.chipCount, { color }]}>{n}</Text>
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
