/**
 * DashboardNotifications — Semáforo de indicadores con vencimiento.
 * Cada tarjeta consolida (vencidas + por vencer ≤ 30d) en un único chip
 * con barra lateral coloreada según el estado:
 *   - Verde:   0 vencidas y 0 por vencer
 *   - Naranja: 0 vencidas y >0 por vencer
 *   - Rojo:    >0 vencidas (independiente de por vencer)
 *
 * Cámaras dañadas usa lógica simple binaria: verde si 0, rojo si >0.
 *
 * Filas/columnas se ajustan según el número de tarjetas permitidas por
 * la matriz de permisos del usuario (super_admin / admin_empresa bypass).
 */
import React, { useCallback, useEffect, useState } from "react";
import { View, Text, TouchableOpacity, StyleSheet } from "react-native";
import {
  BookOpen,
  ShieldAlert,
  FileWarning,
  BadgeCheck,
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
const SEM_OK = "#16A34A";     // verde — sin vencidos ni por vencer
const SEM_WARN = "#EA580C";   // naranja — sólo por vencer
const SEM_BAD = "#DC2626";    // rojo — al menos 1 vencido

type SlotDef = {
  key: string;
  label: string;
  Icon: any;
  target: string;
  resource: string;
  // Resolvers
  resolveVencidas: (n: Notif) => number;
  resolvePorVencer?: (n: Notif) => number; // ausente para indicadores binarios (cámaras)
  presetVencidas?: string;
  presetPorVencer?: string;
};

const SLOTS: SlotDef[] = [
  {
    key: "capacitaciones",
    label: "Capacitaciones",
    Icon: BookOpen,
    target: "capacitaciones",
    resource: "capacitaciones",
    resolveVencidas: (n) => n.capacitaciones_vencidas ?? 0,
    resolvePorVencer: (n) => (n.capacitaciones_7d ?? 0) + (n.capacitaciones_30d ?? 0),
  },
  {
    key: "portaciones",
    label: "Portaciones de armas",
    Icon: ShieldAlert,
    target: "armas",
    resource: "armas",
    resolveVencidas: (n) => n.portaciones_vencidas ?? 0,
    resolvePorVencer: (n) => n.portaciones_30d ?? 0,
    presetVencidas: "portaciones_vencidas",
    presetPorVencer: "portaciones_30d",
  },
  {
    key: "daem",
    label: "DAEM",
    Icon: FileWarning,
    target: "empleados",
    resource: "empleados",
    resolveVencidas: (n) => n.daem_vencidas ?? 0,
    resolvePorVencer: (n) => n.daem_30d ?? 0,
    presetVencidas: "daem_vencidas",
    presetPorVencer: "daem_30d",
  },
  {
    key: "acreditaciones",
    label: "Acreditaciones",
    Icon: BadgeCheck,
    target: "empleados",
    resource: "empleados",
    resolveVencidas: (n) => n.acreditacion_vencidas ?? 0,
    resolvePorVencer: (n) => n.acreditacion_30d ?? 0,
    presetVencidas: "acreditacion_vencidas",
    presetPorVencer: "acreditacion_30d",
  },
  {
    key: "camaras",
    label: "Cámaras dañadas",
    Icon: Camera,
    target: "camaras",
    resource: "camaras",
    resolveVencidas: (n) => n.camaras_danadas ?? 0,
    // resolvePorVencer omitido → tarjeta binaria (verde/rojo)
  },
];

function statusColor(vencidas: number, porVencer: number, binary: boolean): string {
  if (binary) return vencidas > 0 ? SEM_BAD : SEM_OK;
  if (vencidas > 0) return SEM_BAD;
  if (porVencer > 0) return SEM_WARN;
  return SEM_OK;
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
      {visibleSlots.map((slot) => {
        const { key, label, Icon, target, resolveVencidas, resolvePorVencer, presetVencidas, presetPorVencer } = slot;
        const vencidas = resolveVencidas(data);
        const porVencer = resolvePorVencer ? resolvePorVencer(data) : 0;
        const binary = !resolvePorVencer;
        const color = statusColor(vencidas, porVencer, binary);
        const muted = color === SEM_OK;
        const preset = vencidas > 0 ? presetVencidas : porVencer > 0 ? presetPorVencer : undefined;
        return (
          <TouchableOpacity
            key={key}
            disabled={muted}
            style={[
              styles.card,
              { borderLeftColor: color },
              muted && { opacity: 0.7 },
            ]}
            onPress={() => onNavigate && onNavigate(target, preset)}
            testID={`notif-${key}`}
          >
            <View style={[styles.iconWrap, { backgroundColor: `${color}22` }]}>
              <Icon size={20} color={color} />
            </View>
            <View style={{ marginLeft: 12, flex: 1 }}>
              <Text style={styles.label} numberOfLines={1}>{label}</Text>
              {binary ? (
                <View style={styles.row}>
                  <Text style={[styles.bigNum, { color }]}>{vencidas}</Text>
                  <Text style={styles.subLabel}>
                    {vencidas === 0 ? "Sin reportes" : vencidas === 1 ? "reportada" : "reportadas"}
                  </Text>
                </View>
              ) : (
                <View style={styles.row}>
                  <View style={styles.pill}>
                    <Text style={[styles.pillNum, { color: vencidas > 0 ? SEM_BAD : colors.text.muted }]}>{vencidas}</Text>
                    <Text style={styles.pillLbl}>vencidas</Text>
                  </View>
                  <View style={styles.pill}>
                    <Text style={[styles.pillNum, { color: porVencer > 0 ? SEM_WARN : colors.text.muted }]}>{porVencer}</Text>
                    <Text style={styles.pillLbl}>≤ 30 días</Text>
                  </View>
                </View>
              )}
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
    gap: 8,
  },
  card: {
    flexBasis: "19%",
    flexGrow: 1,
    minWidth: 220,
    flexDirection: "row",
    alignItems: "center",
    backgroundColor: colors.surface.card,
    borderWidth: 1,
    borderColor: colors.surface.border,
    borderLeftWidth: 5,
    borderRadius: radius.md,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  iconWrap: {
    width: 36,
    height: 36,
    borderRadius: 18,
    alignItems: "center",
    justifyContent: "center",
  },
  label: {
    color: colors.text.primary,
    fontSize: 12,
    fontWeight: "700",
    letterSpacing: 0.3,
    marginBottom: 4,
  },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  bigNum: { fontSize: 22, fontWeight: "800", lineHeight: 24 },
  subLabel: { color: colors.text.muted, fontSize: 11, fontWeight: "600" },
  pill: {
    flexDirection: "row",
    alignItems: "baseline",
    gap: 4,
  },
  pillNum: { fontSize: 18, fontWeight: "800", lineHeight: 20 },
  pillLbl: { color: colors.text.muted, fontSize: 10, fontWeight: "600", letterSpacing: 0.2 },
}));
