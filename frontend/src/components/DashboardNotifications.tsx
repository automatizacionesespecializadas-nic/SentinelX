/**
 * DashboardNotifications — top banner with KPI-style alerts:
 *  - 🚨 alertas de pánico activas (rojo)
 *  - 📜 capacitaciones vencidas (rojo)
 *  - ⏰ capacitaciones vencen ≤ 7 días (naranja)
 *  - 🗓 capacitaciones vencen ≤ 30 días (amarillo)
 *  - 👤 puestos sin asignación hoy (azul)
 * Each card opens its associated section when tapped.
 * The whole banner hides when nothing is pending.
 */
import React, { useCallback, useEffect, useState } from "react";
import { View, Text, TouchableOpacity, ScrollView, StyleSheet } from "react-native";
import { AlertTriangle, BookOpen, Clock, CalendarClock, UserX, Crosshair, ShieldAlert } from "lucide-react-native";
import { api } from "@/src/api/client";
import { colors, spacing, radius } from "@/src/theme";

type Notif = {
  capacitaciones_vencidas: number;
  capacitaciones_7d: number;
  capacitaciones_30d: number;
  panico_activas: number;
  puestos_sin_asignacion_hoy: number;
  portaciones_vencidas?: number;
  portaciones_30d?: number;
};

const POLL_MS = 60_000; // 1 min

export default function DashboardNotifications({ onNavigate }: { onNavigate?: (target: string) => void }) {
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
  const items: { key: string; n: number; label: string; color: string; Icon: any; target: string }[] = [];
  if (data.panico_activas > 0) items.push({
    key: "panic", n: data.panico_activas, label: "Pánico sin atender",
    color: "#B91C1C", Icon: AlertTriangle, target: "panico",
  });
  if (data.capacitaciones_vencidas > 0) items.push({
    key: "cap_v", n: data.capacitaciones_vencidas, label: "Capacitaciones vencidas",
    color: "#991B1B", Icon: BookOpen, target: "capacitaciones",
  });
  if (data.capacitaciones_7d > 0) items.push({
    key: "cap_7", n: data.capacitaciones_7d, label: "Vencen ≤ 7 días",
    color: "#C2410C", Icon: Clock, target: "capacitaciones",
  });
  if (data.capacitaciones_30d > 0) items.push({
    key: "cap_30", n: data.capacitaciones_30d, label: "Vencen ≤ 30 días",
    color: "#A16207", Icon: CalendarClock, target: "capacitaciones",
  });
  if (data.puestos_sin_asignacion_hoy > 0) items.push({
    key: "asg", n: data.puestos_sin_asignacion_hoy, label: "Puestos sin asignación hoy",
    color: "#1D4ED8", Icon: UserX, target: "asignaciones",
  });
  if ((data.portaciones_vencidas ?? 0) > 0) items.push({
    key: "port_v", n: data.portaciones_vencidas!, label: "Portaciones vencidas",
    color: "#7F1D1D", Icon: ShieldAlert, target: "armas",
  });
  if ((data.portaciones_30d ?? 0) > 0) items.push({
    key: "port_30", n: data.portaciones_30d!, label: "Portaciones vencen ≤ 30 días",
    color: "#92400E", Icon: Crosshair, target: "armas",
  });

  if (items.length === 0) return null;

  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      style={styles.bar}
      contentContainerStyle={styles.barContent}
      testID="dashboard-notifications"
    >
      {items.map(({ key, n, label, color, Icon, target }) => (
        <TouchableOpacity
          key={key}
          style={[styles.chip, { borderLeftColor: color }]}
          onPress={() => onNavigate && onNavigate(target)}
          testID={`notif-${key}`}
        >
          <Icon size={18} color={color} />
          <View style={{ marginLeft: 10 }}>
            <Text style={[styles.chipCount, { color }]}>{n}</Text>
            <Text style={styles.chipLabel}>{label}</Text>
          </View>
        </TouchableOpacity>
      ))}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  bar: { maxHeight: 78 },
  barContent: {
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    gap: spacing.sm,
  },
  chip: {
    flexDirection: "row",
    alignItems: "center",
    backgroundColor: colors.surface.card,
    borderWidth: 1,
    borderColor: colors.surface.border,
    borderLeftWidth: 4,
    borderRadius: radius.md,
    paddingHorizontal: 14,
    paddingVertical: 10,
    minWidth: 200,
  },
  chipCount: { fontSize: 22, fontWeight: "800", lineHeight: 24 },
  chipLabel: { color: colors.text.secondary, fontSize: 11, fontWeight: "600", letterSpacing: 0.3 },
});
