/**
 * Sentinel X — Cargos Panel (Iter 34).
 *
 * Wrapper que agrupa dos pestañas relacionadas:
 *   1. "Cargos"  — CRUD tradicional de cargos de empleado (`resources.cargos`)
 *   2. "Roles"   — CRUD dinámico de roles del sistema (`/api/v1/roles`)
 *
 * La pestaña "Roles" solo aparece si el usuario tiene permiso `roles.view`
 * (o es super_admin / admin_empresa, que bypass automático).
 */
import React, { useMemo, useState } from "react";
import { View, Text, TouchableOpacity, StyleSheet } from "react-native";
import { Briefcase, ShieldCheck } from "lucide-react-native";
import CrudPanel from "@/src/components/CrudPanel";
import RolesManager from "@/src/components/RolesManager";
import { RESOURCES } from "@/src/resources";
import { useAuth, useCan } from "@/src/context/AuthContext";
import { colors, spacing, radius, typography } from "@/src/theme";

type Tab = "cargos" | "roles";

export default function CargosPanel({ presetFilter }: { presetFilter?: string | null }) {
  const { user } = useAuth();
  const canViewRoles = useCan("roles", "view");
  const isAdminBypass = user?.role === "super_admin" || user?.role === "admin_empresa";
  const showRolesTab = isAdminBypass || canViewRoles;

  const [tab, setTab] = useState<Tab>("cargos");

  const tabs = useMemo(() => {
    const arr: { key: Tab; label: string; icon: any; testID: string }[] = [
      { key: "cargos", label: "Cargos", icon: Briefcase, testID: "cargos-tab-cargos" },
    ];
    if (showRolesTab) {
      arr.push({ key: "roles", label: "Roles del Sistema", icon: ShieldCheck, testID: "cargos-tab-roles" });
    }
    return arr;
  }, [showRolesTab]);

  return (
    <View style={styles.wrap}>
      {tabs.length > 1 && (
        <View style={styles.tabBar}>
          {tabs.map((t) => {
            const active = tab === t.key;
            const Icon = t.icon;
            return (
              <TouchableOpacity
                key={t.key}
                onPress={() => setTab(t.key)}
                activeOpacity={0.85}
                style={[styles.tabBtn, active && styles.tabBtnActive]}
                testID={t.testID}
              >
                <Icon size={15} color={active ? colors.text.primary : colors.text.secondary} />
                <Text style={[styles.tabText, active && styles.tabTextActive]}>{t.label}</Text>
              </TouchableOpacity>
            );
          })}
        </View>
      )}

      <View style={styles.content}>
        {tab === "cargos" ? (
          <CrudPanel resource={RESOURCES.cargos} presetFilter={presetFilter} />
        ) : (
          <RolesManager />
        )}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { flex: 1, backgroundColor: colors.bg.charcoal },
  tabBar: {
    flexDirection: "row",
    gap: spacing.xs,
    paddingHorizontal: spacing.md,
    paddingTop: spacing.md,
    paddingBottom: spacing.xs,
    borderBottomWidth: 1,
    borderBottomColor: colors.surface.border,
    backgroundColor: colors.bg.obsidian,
  },
  tabBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.xs,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: "transparent",
    backgroundColor: "transparent",
  },
  tabBtnActive: {
    backgroundColor: colors.bg.slate,
    borderColor: colors.surface.border,
  },
  tabText: { ...typography.body, color: colors.text.secondary, fontWeight: "600" },
  tabTextActive: { color: colors.text.primary },
  content: { flex: 1 },
});
