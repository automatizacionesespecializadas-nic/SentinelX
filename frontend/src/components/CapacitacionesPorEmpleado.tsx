/**
 * Sentinel X — Capacitaciones por Empleado
 *
 * Visualiza cada empleado con su lista de cursos activos.
 * Color coding:
 *   - VIGENTE   (verde)  → vence en > 30 días
 *   - POR VENCER (ámbar) → vence en ≤ 30 días
 *   - VENCIDA    (rojo)  → vencimiento < hoy
 *   - SIN FECHA  (gris)  → sin vencimiento registrado
 */
import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  View,
  Text,
  ScrollView,
  TextInput,
  ActivityIndicator,
  TouchableOpacity,
  RefreshControl,
  StyleSheet,
} from "react-native";
import {
  GraduationCap,
  Search,
  RefreshCw,
  CheckCircle2,
  AlertTriangle,
  XCircle,
  HelpCircle,
  ChevronDown,
  ChevronUp,
  UserCircle2,
} from "lucide-react-native";
import { api } from "@/src/api/client";
import { colors, spacing, radius } from "@/src/theme";
import { createThemedStyles } from "@/src/utils/themedStyles";

type Empleado = {
  id: string;
  nombre: string;
  codigo_empleado?: string | null;
  role?: string;
  cedula?: string | null;
  is_active?: boolean;
};

type Capacitacion = {
  id: string;
  empleado_id?: string | null;
  nombre_curso: string;
  fecha_capacitacion?: string | null;
  fecha_vencimiento?: string | null;
  observaciones?: string | null;
  habilitado: boolean;
};

type Status = "vigente" | "por_vencer" | "vencida" | "sin_fecha";

function statusOf(cap: Capacitacion): Status {
  if (!cap.fecha_vencimiento) return "sin_fecha";
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const venc = new Date(cap.fecha_vencimiento + "T00:00:00");
  const diff = Math.floor((venc.getTime() - today.getTime()) / (1000 * 60 * 60 * 24));
  if (diff < 0) return "vencida";
  if (diff <= 30) return "por_vencer";
  return "vigente";
}

function daysUntil(dateStr?: string | null): number | null {
  if (!dateStr) return null;
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const t = new Date(dateStr + "T00:00:00");
  return Math.floor((t.getTime() - today.getTime()) / (1000 * 60 * 60 * 24));
}

const STATUS_META: Record<Status, { label: string; color: string; bg: string; Icon: any }> = {
  vigente: { label: "VIGENTE", color: colors.tactical.safe, bg: "rgba(16,185,129,0.12)", Icon: CheckCircle2 },
  por_vencer: { label: "POR VENCER", color: colors.tactical.warning, bg: "rgba(245,158,11,0.12)", Icon: AlertTriangle },
  vencida: { label: "VENCIDA", color: colors.tactical.panic, bg: "rgba(239,68,68,0.12)", Icon: XCircle },
  sin_fecha: { label: "SIN FECHA", color: colors.text.muted, bg: "rgba(148,163,184,0.12)", Icon: HelpCircle },
};

export function CapacitacionesPorEmpleado() {
  const [empleados, setEmpleados] = useState<Empleado[]>([]);
  const [caps, setCaps] = useState<Capacitacion[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState<Status | "todos">("todos");
  const [expanded, setExpanded] = useState<Set<string>>(new Set());

  const load = useCallback(async () => {
    const [empRes, capRes] = await Promise.all([
      api.list("empleados"),
      api.list("capacitaciones"),
    ]);
    if (empRes.ok) setEmpleados(empRes.data || []);
    if (capRes.ok) setCaps((capRes.data || []).filter((c: Capacitacion) => c.habilitado));
    setLoading(false);
    setRefreshing(false);
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const onRefresh = useCallback(() => {
    setRefreshing(true);
    load();
  }, [load]);

  const grouped = useMemo(() => {
    const m = new Map<string, Capacitacion[]>();
    for (const c of caps) {
      const k = c.empleado_id || "__sin_asignar__";
      if (!m.has(k)) m.set(k, []);
      m.get(k)!.push(c);
    }
    // Sort each group by status (vencida → por_vencer → vigente → sin_fecha) then by date
    const order: Record<Status, number> = { vencida: 0, por_vencer: 1, vigente: 2, sin_fecha: 3 };
    for (const arr of m.values()) {
      arr.sort((a, b) => order[statusOf(a)] - order[statusOf(b)]);
    }
    return m;
  }, [caps]);

  const totals = useMemo(() => {
    const t: Record<Status, number> = { vigente: 0, por_vencer: 0, vencida: 0, sin_fecha: 0 };
    for (const c of caps) t[statusOf(c)]++;
    return t;
  }, [caps]);

  // Filter empleados by search term and status filter
  const filteredEmpleados = useMemo(() => {
    const term = search.trim().toLowerCase();
    return empleados.filter((e) => {
      if (term) {
        const hay = `${e.nombre} ${e.codigo_empleado || ""} ${e.cedula || ""}`.toLowerCase();
        if (!hay.includes(term)) return false;
      }
      if (statusFilter !== "todos") {
        const empCaps = grouped.get(e.id) || [];
        if (!empCaps.some((c) => statusOf(c) === statusFilter)) return false;
      }
      return true;
    });
  }, [empleados, search, statusFilter, grouped]);

  const unassigned = grouped.get("__sin_asignar__") || [];

  const toggleExpand = (id: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  if (loading) {
    return (
      <View style={{ flex: 1, alignItems: "center", justifyContent: "center" }}>
        <ActivityIndicator color={colors.tactical.telemetry} />
      </View>
    );
  }

  return (
    <View style={{ flex: 1 }}>
      {/* Header KPIs */}
      <View style={styles.kpiRow}>
        <KpiPill label="Vigentes" value={totals.vigente} color={colors.tactical.safe} active={statusFilter === "vigente"} onPress={() => setStatusFilter(statusFilter === "vigente" ? "todos" : "vigente")} />
        <KpiPill label="Por vencer" value={totals.por_vencer} color={colors.tactical.warning} active={statusFilter === "por_vencer"} onPress={() => setStatusFilter(statusFilter === "por_vencer" ? "todos" : "por_vencer")} />
        <KpiPill label="Vencidas" value={totals.vencida} color={colors.tactical.panic} active={statusFilter === "vencida"} onPress={() => setStatusFilter(statusFilter === "vencida" ? "todos" : "vencida")} />
        <KpiPill label="Sin fecha" value={totals.sin_fecha} color={colors.text.muted} active={statusFilter === "sin_fecha"} onPress={() => setStatusFilter(statusFilter === "sin_fecha" ? "todos" : "sin_fecha")} />
        <TouchableOpacity onPress={onRefresh} style={styles.refreshBtn}>
          <RefreshCw size={16} color={colors.text.secondary} />
        </TouchableOpacity>
      </View>

      {/* Search */}
      <View style={styles.searchBar}>
        <Search size={16} color={colors.text.muted} />
        <TextInput
          style={styles.searchInput}
          placeholder="Buscar empleado por nombre, código o cédula…"
          placeholderTextColor={colors.text.muted}
          value={search}
          onChangeText={setSearch}
        />
        {statusFilter !== "todos" && (
          <TouchableOpacity onPress={() => setStatusFilter("todos")} style={styles.clearChip}>
            <Text style={styles.clearChipTxt}>Quitar filtro: {STATUS_META[statusFilter as Status].label}  ✕</Text>
          </TouchableOpacity>
        )}
      </View>

      <ScrollView
        style={{ flex: 1 }}
        contentContainerStyle={{ padding: spacing.lg, paddingBottom: spacing.xl * 2 }}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={colors.tactical.telemetry} />}
      >
        {filteredEmpleados.length === 0 && (
          <Text style={styles.emptyText}>
            {search || statusFilter !== "todos" ? "Sin empleados que coincidan con los filtros." : "Aún no hay empleados registrados."}
          </Text>
        )}

        {filteredEmpleados.map((emp) => {
          const empCaps = grouped.get(emp.id) || [];
          const counts: Record<Status, number> = { vigente: 0, por_vencer: 0, vencida: 0, sin_fecha: 0 };
          for (const c of empCaps) counts[statusOf(c)]++;
          const isOpen = expanded.has(emp.id);
          return (
            <View key={emp.id} style={styles.card}>
              <TouchableOpacity style={styles.cardHead} onPress={() => toggleExpand(emp.id)}>
                <View style={styles.avatar}>
                  <UserCircle2 size={26} color={colors.tactical.telemetry} />
                </View>
                <View style={{ flex: 1 }}>
                  <Text style={styles.empNombre} numberOfLines={1}>{emp.nombre}</Text>
                  <Text style={styles.empMeta}>
                    {emp.codigo_empleado ? `#${emp.codigo_empleado}` : "—"}
                    {emp.cedula ? `  ·  ${emp.cedula}` : ""}
                    {emp.role ? `  ·  ${emp.role.replace("_", " ")}` : ""}
                  </Text>
                </View>
                <View style={styles.countsRow}>
                  {counts.vigente > 0 && <Badge n={counts.vigente} color={colors.tactical.safe} />}
                  {counts.por_vencer > 0 && <Badge n={counts.por_vencer} color={colors.tactical.warning} />}
                  {counts.vencida > 0 && <Badge n={counts.vencida} color={colors.tactical.panic} />}
                  {empCaps.length === 0 && <Text style={styles.emptyBadge}>Sin cursos</Text>}
                </View>
                {empCaps.length > 0 && (isOpen ? <ChevronUp size={18} color={colors.text.secondary} /> : <ChevronDown size={18} color={colors.text.secondary} />)}
              </TouchableOpacity>

              {isOpen && empCaps.length > 0 && (
                <View style={styles.cardBody}>
                  {empCaps.map((c) => {
                    const s = statusOf(c);
                    const meta = STATUS_META[s];
                    const days = daysUntil(c.fecha_vencimiento);
                    return (
                      <View key={c.id} style={styles.courseRow}>
                        <View style={[styles.courseIcon, { backgroundColor: meta.bg }]}>
                          <GraduationCap size={18} color={meta.color} />
                        </View>
                        <View style={{ flex: 1 }}>
                          <Text style={styles.courseName} numberOfLines={1}>{c.nombre_curso}</Text>
                          <Text style={styles.courseMeta}>
                            {c.fecha_capacitacion ? `Capacitado: ${c.fecha_capacitacion}` : "Sin fecha de capacitación"}
                            {c.fecha_vencimiento ? `   ·   Vence: ${c.fecha_vencimiento}` : ""}
                            {days != null ? (days >= 0 ? `   ·   ${days} días restantes` : `   ·   Vencida hace ${Math.abs(days)} días`) : ""}
                          </Text>
                          {!!c.observaciones && <Text style={styles.courseObs}>{c.observaciones}</Text>}
                        </View>
                        <View style={[styles.statusPill, { backgroundColor: meta.bg }]}>
                          <meta.Icon size={12} color={meta.color} />
                          <Text style={[styles.statusPillTxt, { color: meta.color }]}>{meta.label}</Text>
                        </View>
                      </View>
                    );
                  })}
                </View>
              )}
            </View>
          );
        })}

        {/* Unassigned trainings (no empleado_id) */}
        {unassigned.length > 0 && (
          <View style={[styles.card, { borderColor: colors.tactical.warning, borderWidth: 1 }]}>
            <View style={styles.cardHead}>
              <View style={[styles.avatar, { backgroundColor: "rgba(245,158,11,0.12)" }]}>
                <AlertTriangle size={22} color={colors.tactical.warning} />
              </View>
              <View style={{ flex: 1 }}>
                <Text style={styles.empNombre}>Capacitaciones sin empleado asignado</Text>
                <Text style={styles.empMeta}>{unassigned.length} registro(s) sin vincular</Text>
              </View>
            </View>
            <View style={styles.cardBody}>
              {unassigned.map((c) => {
                const s = statusOf(c);
                const meta = STATUS_META[s];
                return (
                  <View key={c.id} style={styles.courseRow}>
                    <View style={[styles.courseIcon, { backgroundColor: meta.bg }]}>
                      <GraduationCap size={18} color={meta.color} />
                    </View>
                    <View style={{ flex: 1 }}>
                      <Text style={styles.courseName}>{c.nombre_curso}</Text>
                      <Text style={styles.courseMeta}>
                        {c.fecha_vencimiento ? `Vence: ${c.fecha_vencimiento}` : "Sin fecha de vencimiento"}
                      </Text>
                    </View>
                    <View style={[styles.statusPill, { backgroundColor: meta.bg }]}>
                      <Text style={[styles.statusPillTxt, { color: meta.color }]}>{meta.label}</Text>
                    </View>
                  </View>
                );
              })}
            </View>
          </View>
        )}
      </ScrollView>
    </View>
  );
}

function KpiPill({ label, value, color, active, onPress }: { label: string; value: number; color: string; active: boolean; onPress: () => void }) {
  return (
    <TouchableOpacity onPress={onPress} style={[styles.kpi, active && { borderColor: color, borderWidth: 1.5 }]}>
      <Text style={[styles.kpiVal, { color }]}>{value}</Text>
      <Text style={styles.kpiLbl}>{label}</Text>
    </TouchableOpacity>
  );
}

function Badge({ n, color }: { n: number; color: string }) {
  return (
    <View style={[styles.badge, { backgroundColor: color }]}>
      <Text style={styles.badgeTxt}>{n}</Text>
    </View>
  );
}

const styles: any = createThemedStyles(() => StyleSheet.create({
  kpiRow: {
    flexDirection: "row",
    gap: spacing.sm,
    padding: spacing.lg,
    paddingBottom: spacing.sm,
    alignItems: "center",
  },
  kpi: {
    flex: 1,
    backgroundColor: colors.surface.card,
    borderRadius: radius.md,
    padding: spacing.md,
    alignItems: "center",
    borderWidth: 1,
    borderColor: colors.surface.border,
  },
  kpiVal: { fontSize: 22, fontWeight: "800" },
  kpiLbl: { fontSize: 11, color: colors.text.muted, marginTop: 2, textTransform: "uppercase", letterSpacing: 0.5 },
  refreshBtn: {
    width: 36, height: 36, borderRadius: radius.md,
    backgroundColor: colors.surface.card, borderWidth: 1, borderColor: colors.surface.border,
    alignItems: "center", justifyContent: "center",
  },
  searchBar: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
    marginHorizontal: spacing.lg,
    marginBottom: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    backgroundColor: colors.surface.card,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.surface.border,
  },
  searchInput: { flex: 1, color: colors.text.primary, fontSize: 14, outlineStyle: "none" as any },
  clearChip: { backgroundColor: "rgba(59,130,246,0.12)", paddingHorizontal: spacing.sm, paddingVertical: 4, borderRadius: 999 },
  clearChipTxt: { fontSize: 11, color: colors.tactical.telemetry, fontWeight: "600" },
  emptyText: { color: colors.text.muted, textAlign: "center", padding: spacing.xl },
  card: {
    backgroundColor: colors.surface.card,
    borderRadius: radius.md,
    marginBottom: spacing.md,
    borderWidth: 1,
    borderColor: colors.surface.border,
    overflow: "hidden",
  },
  cardHead: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.md,
    padding: spacing.md,
  },
  avatar: {
    width: 44, height: 44, borderRadius: 22,
    backgroundColor: "rgba(59,130,246,0.10)",
    alignItems: "center", justifyContent: "center",
  },
  empNombre: { fontSize: 15, fontWeight: "700", color: colors.text.primary },
  empMeta: { fontSize: 12, color: colors.text.muted, marginTop: 2 },
  countsRow: { flexDirection: "row", alignItems: "center", gap: 4 },
  badge: { minWidth: 22, height: 22, borderRadius: 11, paddingHorizontal: 6, alignItems: "center", justifyContent: "center" },
  badgeTxt: { color: "#fff", fontSize: 11, fontWeight: "800" },
  emptyBadge: { fontSize: 11, color: colors.text.muted, fontStyle: "italic" },
  cardBody: { borderTopWidth: 1, borderTopColor: colors.surface.border, paddingHorizontal: spacing.md, paddingVertical: spacing.sm },
  courseRow: {
    flexDirection: "row", alignItems: "center", gap: spacing.md,
    paddingVertical: spacing.sm,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.surface.border,
  },
  courseIcon: { width: 36, height: 36, borderRadius: radius.sm, alignItems: "center", justifyContent: "center" },
  courseName: { fontSize: 14, fontWeight: "600", color: colors.text.primary },
  courseMeta: { fontSize: 11, color: colors.text.muted, marginTop: 2 },
  courseObs: { fontSize: 11, color: colors.text.secondary, marginTop: 2, fontStyle: "italic" },
  statusPill: {
    flexDirection: "row", alignItems: "center", gap: 4,
    paddingHorizontal: spacing.sm, paddingVertical: 4, borderRadius: 999,
  },
  statusPillTxt: { fontSize: 10, fontWeight: "800", letterSpacing: 0.5 },
}));
