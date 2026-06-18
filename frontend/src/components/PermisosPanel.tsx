/**
 * PermisosPanel — Role × Resource permission matrix editor.
 *
 * Visible only for super_admin and admin_empresa (enforced by the dashboard
 * navigation gate and the backend `/permisos` endpoint).
 *
 * Changes apply on the affected users' next login.
 */
import React, { useEffect, useMemo, useState } from "react";
import {
  View,
  Text,
  StyleSheet,
  ScrollView,
  TouchableOpacity,
  ActivityIndicator,
  Alert,
  Platform,
} from "react-native";
import { CheckSquare, Square, Save, RefreshCcw, Lock, ShieldCheck, Info } from "lucide-react-native";
import { api } from "@/src/api/client";
import { colors, spacing, radius } from "@/src/theme";
import { createThemedStyles } from "@/src/utils/themedStyles";

type Action = "view" | "create" | "edit" | "delete" | "export";

type RoleDef = { key: string; label: string };
type ResourceDef = { key: string; label: string; group: string };
type Cell = { view: boolean; create: boolean; edit: boolean; delete: boolean; export: boolean };
type Matrix = Record<string, Record<string, Cell>>;

type PermisosResponse = {
  roles: RoleDef[];
  resources: ResourceDef[];
  actions: Action[];
  permisos: Matrix;
  updated_at?: string;
};

const ACTION_LABELS: Record<Action, string> = {
  view: "V",
  create: "C",
  edit: "E",
  delete: "D",
  export: "X",
};
const ACTION_TOOLTIPS: Record<Action, string> = {
  view: "Ver",
  create: "Crear",
  edit: "Editar",
  delete: "Eliminar",
  export: "Exportar (PDF/Excel)",
};

export default function PermisosPanel() {
  const [data, setData] = useState<PermisosResponse | null>(null);
  const [matrix, setMatrix] = useState<Matrix>({});
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [activeRole, setActiveRole] = useState<string | null>(null);

  const load = async () => {
    setLoading(true);
    const res = await api.get<PermisosResponse>("/permisos");
    setLoading(false);
    if (!res.ok) {
      Alert.alert("Error", res.error || "No se pudo cargar la matriz de permisos.");
      return;
    }
    setData(res.data);
    setMatrix(JSON.parse(JSON.stringify(res.data.permisos)));
    setDirty(false);
    if (!activeRole && res.data.roles.length) {
      setActiveRole(res.data.roles[0].key);
    }
  };

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const grouped = useMemo(() => {
    if (!data) return [];
    const map = new Map<string, ResourceDef[]>();
    for (const r of data.resources) {
      const arr = map.get(r.group) || [];
      arr.push(r);
      map.set(r.group, arr);
    }
    return Array.from(map.entries()).map(([group, items]) => ({ group, items }));
  }, [data]);

  const togglePermission = (role: string, resource: string, action: Action) => {
    setMatrix((prev) => {
      const next: Matrix = { ...prev, [role]: { ...prev[role] } };
      const cell = { ...(next[role][resource] || { view: false, create: false, edit: false, delete: false, export: false }) };
      cell[action] = !cell[action];
      // Write implies read.
      if (action !== "view" && cell[action]) cell.view = true;
      // Removing view also removes write actions.
      if (action === "view" && !cell.view) {
        cell.create = false;
        cell.edit = false;
        cell.delete = false;
      }
      next[role][resource] = cell;
      return next;
    });
    setDirty(true);
  };

  const setRowAll = (role: string, value: boolean) => {
    if (!data) return;
    setMatrix((prev) => {
      const next: Matrix = { ...prev, [role]: { ...prev[role] } };
      for (const res of data.resources) {
        next[role][res.key] = { view: value, create: value, edit: value, delete: value, export: value };
      }
      return next;
    });
    setDirty(true);
  };

  const setResourceCellAll = (role: string, resource: string, value: boolean) => {
    setMatrix((prev) => ({
      ...prev,
      [role]: {
        ...prev[role],
        [resource]: { view: value, create: value, edit: value, delete: value, export: value },
      },
    }));
    setDirty(true);
  };

  const save = async () => {
    setSaving(true);
    const res = await api.put<{ ok: boolean; updated_at: string; permisos: Matrix }>(
      "/permisos",
      { permisos: matrix },
    );
    setSaving(false);
    if (!res.ok) {
      Alert.alert("Error", res.error || "No se pudo guardar.");
      return;
    }
    setMatrix(res.data.permisos);
    setDirty(false);
    if (Platform.OS === "web") {
      // Lightweight feedback without blocking the UI on web.
      try { (window as any).alert("Permisos guardados. Se aplicarán al próximo inicio de sesión de los usuarios afectados."); } catch {}
    } else {
      Alert.alert("Guardado", "Los permisos se aplicarán al próximo inicio de sesión de los usuarios afectados.");
    }
  };

  if (loading || !data || !activeRole) {
    return (
      <View style={styles.center}>
        <ActivityIndicator color={colors.tactical.telemetry} />
      </View>
    );
  }

  return (
    <View style={styles.root}>
      {/* Header */}
      <View style={styles.headerBar}>
        <View style={styles.headerTitleWrap}>
          <Lock size={22} color={colors.tactical.telemetry} />
          <View>
            <Text style={styles.title}>Permisos por Rol</Text>
            <Text style={styles.subtitle}>
              Matriz de accesos por recurso · cambios aplican al próximo login
            </Text>
          </View>
        </View>
        <View style={styles.headerActions}>
          <TouchableOpacity style={styles.btnGhost} onPress={load} disabled={saving}>
            <RefreshCcw size={16} color={colors.text.primary} />
            <Text style={styles.btnGhostText}>Recargar</Text>
          </TouchableOpacity>
          <TouchableOpacity
            style={[styles.btnPrimary, (!dirty || saving) && styles.btnDisabled]}
            onPress={save}
            disabled={!dirty || saving}
          >
            {saving ? <ActivityIndicator color="#fff" /> : <Save size={16} color="#fff" />}
            <Text style={styles.btnPrimaryText}>{saving ? "Guardando…" : "Guardar"}</Text>
          </TouchableOpacity>
        </View>
      </View>

      {/* Legend */}
      <View style={styles.legend}>
        <Info size={14} color={colors.text.tertiary} />
        <Text style={styles.legendText}>
          V = Ver · C = Crear · E = Editar · D = Eliminar · X = Exportar (PDF/Excel). Marcar cualquier acción de escritura
          activa automáticamente «Ver».
        </Text>
      </View>

      {/* Role tabs (rows) */}
      <View style={{ height: 44 }}>
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.rolesTabs}
        >
          {data.roles.map((r) => (
            <TouchableOpacity
              key={r.key}
              onPress={() => setActiveRole(r.key)}
              style={[
                styles.roleTab,
                activeRole === r.key && styles.roleTabActive,
              ]}
            >
              <ShieldCheck
                size={14}
                color={activeRole === r.key ? "#fff" : colors.text.secondary}
              />
              <Text
                style={[
                  styles.roleTabText,
                  activeRole === r.key && styles.roleTabTextActive,
                ]}
              >
                {r.label}
              </Text>
            </TouchableOpacity>
          ))}
        </ScrollView>
      </View>

      {/* Bulk row actions */}
      <View style={styles.bulkRow}>
        <Text style={styles.bulkLabel}>Rol activo: {data.roles.find((r) => r.key === activeRole)?.label}</Text>
        <View style={{ flexDirection: "row", gap: 8 }}>
          <TouchableOpacity style={styles.bulkBtn} onPress={() => setRowAll(activeRole, true)}>
            <Text style={styles.bulkBtnText}>Marcar todo</Text>
          </TouchableOpacity>
          <TouchableOpacity style={styles.bulkBtn} onPress={() => setRowAll(activeRole, false)}>
            <Text style={styles.bulkBtnText}>Limpiar todo</Text>
          </TouchableOpacity>
        </View>
      </View>

      {/* Matrix body — vertical scroll per group, 4 checkboxes per row */}
      <ScrollView style={styles.body} contentContainerStyle={{ paddingBottom: 32 }}>
        {/* Column header */}
        <View style={styles.colHeader}>
          <Text style={[styles.colHeaderCell, { flex: 2.2 }]}>Recurso</Text>
          {(data.actions as Action[]).map((a) => (
            <Text key={a} style={[styles.colHeaderCell, styles.actionCell]} numberOfLines={1}>
              {ACTION_LABELS[a]}
            </Text>
          ))}
          <Text style={[styles.colHeaderCell, styles.actionCell, { flex: 0.9 }]}>Todos</Text>
        </View>

        {grouped.map(({ group, items }) => (
          <View key={group} style={styles.groupBlock}>
            <Text style={styles.groupTitle}>{group}</Text>
            {items.map((res) => {
              const cell = matrix[activeRole]?.[res.key] || { view: false, create: false, edit: false, delete: false, export: false };
              const allOn = cell.view && cell.create && cell.edit && cell.delete;
              return (
                <View key={res.key} style={styles.row}>
                  <Text style={[styles.cellLabel, { flex: 2.2 }]}>{res.label}</Text>
                  {(data.actions as Action[]).map((a) => (
                    <TouchableOpacity
                      key={a}
                      style={[styles.checkBtn, styles.actionCell]}
                      onPress={() => togglePermission(activeRole, res.key, a)}
                      accessibilityLabel={`${ACTION_TOOLTIPS[a]} · ${res.label}`}
                    >
                      {cell[a] ? (
                        <CheckSquare size={22} color={colors.tactical.telemetry} />
                      ) : (
                        <Square size={22} color={colors.text.tertiary} />
                      )}
                    </TouchableOpacity>
                  ))}
                  <TouchableOpacity
                    style={[styles.checkBtn, styles.actionCell, { flex: 0.9 }]}
                    onPress={() => setResourceCellAll(activeRole, res.key, !allOn)}
                  >
                    <Text style={styles.toggleAllText}>{allOn ? "Quitar" : "Todo"}</Text>
                  </TouchableOpacity>
                </View>
              );
            })}
          </View>
        ))}
      </ScrollView>
    </View>
  );
}

const styles = createThemedStyles(() => StyleSheet.create({
  center: { flex: 1, justifyContent: "center", alignItems: "center" },
  root: { flex: 1, backgroundColor: colors.bg.charcoal, padding: spacing.lg, gap: spacing.md },
  headerBar: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    flexWrap: "wrap",
    gap: spacing.md,
  },
  headerTitleWrap: { flexDirection: "row", alignItems: "center", gap: spacing.sm },
  title: { fontSize: 20, fontWeight: "700", color: colors.text.primary },
  subtitle: { fontSize: 12, color: colors.text.muted, marginTop: 2 },
  headerActions: { flexDirection: "row", gap: spacing.sm },
  btnGhost: {
    flexDirection: "row",
    gap: 6,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.surface.border,
    backgroundColor: colors.surface.card,
    alignItems: "center",
  },
  btnGhostText: { color: colors.text.primary, fontWeight: "600" },
  btnPrimary: {
    flexDirection: "row",
    gap: 6,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderRadius: radius.md,
    backgroundColor: colors.tactical.telemetry,
    alignItems: "center",
  },
  btnPrimaryText: { color: "#fff", fontWeight: "700" },
  btnDisabled: { opacity: 0.5 },
  legend: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xs,
    backgroundColor: "rgba(127,127,127,0.08)",
    borderRadius: radius.sm,
  },
  legendText: { fontSize: 11, color: colors.text.muted, flex: 1 },
  rolesTabs: { flexDirection: "row", gap: spacing.sm, paddingVertical: spacing.xs, alignItems: "center" },
  roleTab: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: spacing.md,
    paddingVertical: 8,
    borderRadius: radius.pill,
    borderWidth: 1,
    borderColor: colors.surface.border,
    backgroundColor: colors.surface.card,
    minHeight: 38,
  },
  roleTabActive: {
    backgroundColor: colors.tactical.telemetry,
    borderColor: colors.tactical.telemetry,
  },
  roleTabText: { color: colors.text.secondary, fontWeight: "600", fontSize: 13 },
  roleTabTextActive: { color: "#fff" },
  bulkRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    paddingHorizontal: spacing.sm,
  },
  bulkLabel: { color: colors.text.secondary, fontWeight: "600" },
  bulkBtn: {
    paddingHorizontal: spacing.md,
    paddingVertical: 6,
    borderRadius: radius.sm,
    borderWidth: 1,
    borderColor: colors.surface.border,
    backgroundColor: colors.surface.card,
  },
  bulkBtnText: { color: colors.text.primary, fontSize: 12, fontWeight: "600" },
  body: { flex: 1, backgroundColor: colors.surface.card, borderRadius: radius.md, padding: spacing.sm },
  colHeader: {
    flexDirection: "row",
    paddingVertical: spacing.sm,
    paddingHorizontal: spacing.sm,
    borderBottomWidth: 1,
    borderBottomColor: colors.surface.border,
    alignItems: "center",
  },
  colHeaderCell: {
    color: colors.text.muted,
    fontWeight: "700",
    fontSize: 11,
    textTransform: "uppercase",
    textAlign: "center",
  },
  actionCell: { flex: 0.7, alignItems: "center", justifyContent: "center" },
  groupBlock: { marginTop: spacing.md },
  groupTitle: {
    color: colors.tactical.telemetry,
    fontWeight: "700",
    fontSize: 13,
    marginBottom: 6,
    paddingHorizontal: spacing.sm,
    textTransform: "uppercase",
  },
  row: {
    flexDirection: "row",
    alignItems: "center",
    paddingVertical: spacing.sm,
    paddingHorizontal: spacing.sm,
    borderBottomWidth: 1,
    borderBottomColor: "rgba(127,127,127,0.15)",
  },
  cellLabel: { color: colors.text.primary, fontSize: 13 },
  checkBtn: { paddingVertical: 4, alignItems: "center", justifyContent: "center" },
  toggleAllText: { color: colors.tactical.telemetry, fontWeight: "700", fontSize: 11 },
}));
