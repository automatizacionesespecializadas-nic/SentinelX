/**
 * SentinelX — Tenant Scope Selector (Super Admin only)
 * ----------------------------------------------------------------------------
 * Iter 48 — Dropdown en el header del dashboard que permite al super_admin
 * filtrar todos los catálogos por un tenant específico o por "Todas las
 * empresas". La selección se persiste en localStorage vía
 * `superAdminTenantScope` y se propaga in-process para que las pantallas
 * suscritas recarguen automáticamente.
 *
 * Placement: dentro del header del dashboard, junto al menú de perfil.
 * Visibilidad: SOLO cuando `user.role === "super_admin"`. Cualquier otro
 *              rol simplemente no lo ve.
 */

import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  View,
  Text,
  TouchableOpacity,
  Modal,
  ScrollView,
  StyleSheet,
  ActivityIndicator,
} from "react-native";
import { Building2, Check, ChevronDown, X } from "lucide-react-native";
import { api } from "@/src/api/client";
import { useAuth } from "@/src/context/AuthContext";
import {
  getActiveTenantCode,
  setActiveTenantCode,
  subscribeTenantScope,
} from "@/src/utils/superAdminTenantScope";
import { colors, spacing, radius, typography } from "@/src/theme";

type Empresa = {
  id: string;
  nombre: string;
  nombre_comercial?: string | null;
  dominio_empresa?: string | null;
  deleted_at?: string | null;
};

const ALL_OPTION_VALUE: string | null = null;
const ALL_OPTION_LABEL = "Todas las empresas";

export default function TenantScopeSelector() {
  const { user } = useAuth();
  const [open, setOpen] = useState(false);
  const [empresas, setEmpresas] = useState<Empresa[]>([]);
  const [loading, setLoading] = useState(false);
  const [activeCode, setActiveCodeState] = useState<string | null>(() =>
    getActiveTenantCode(),
  );

  // Sync local state con el store global (por si otro componente
  // cambia el scope programáticamente).
  useEffect(() => {
    const unsub = subscribeTenantScope((code) => {
      setActiveCodeState(code);
    });
    return () => {
      unsub();
    };
  }, []);

  const loadEmpresas = useCallback(async () => {
    if (user?.role !== "super_admin") return;
    setLoading(true);
    // Fetch DIRECTO al backend sin autoinyectar el tenant scope
    // (queremos ver TODAS las empresas siempre en el dropdown).
    const res = await api.get<{ items: Empresa[] } | Empresa[]>(
      "/empresas?_noscope=1",
    );
    if (res.ok) {
      const items = Array.isArray(res.data)
        ? res.data
        : (res.data as any).items || [];
      const active = items.filter(
        (e: Empresa) => e && !e.deleted_at && !!e.dominio_empresa,
      );
      // Orden alfabético por nombre para UX
      active.sort((a: Empresa, b: Empresa) =>
        (a.nombre || "").localeCompare(b.nombre || ""),
      );
      setEmpresas(active);
    }
    setLoading(false);
  }, [user?.role]);

  useEffect(() => {
    loadEmpresas();
  }, [loadEmpresas]);

  // Recargar la lista si el usuario abre el modal (por si se añadieron
  // empresas mientras estaba viendo otra pestaña).
  useEffect(() => {
    if (open) loadEmpresas();
  }, [open, loadEmpresas]);

  const activeLabel = useMemo(() => {
    if (!activeCode) return ALL_OPTION_LABEL;
    const found = empresas.find(
      (e) => (e.dominio_empresa || "").toLowerCase() === activeCode,
    );
    return found?.nombre || activeCode;
  }, [activeCode, empresas]);

  // Solo el super_admin ve este dropdown.
  if (user?.role !== "super_admin") return null;

  const isFiltered = activeCode != null;

  const onSelect = (code: string | null) => {
    setActiveTenantCode(code);
    setActiveCodeState(code);
    setOpen(false);
  };

  return (
    <>
      <TouchableOpacity
        onPress={() => setOpen(true)}
        style={[styles.trigger, isFiltered && styles.triggerFiltered]}
        activeOpacity={0.7}
        testID="tenant-scope-selector-trigger"
      >
        <Building2
          size={14}
          color={isFiltered ? colors.tactical.telemetry : colors.text.muted}
        />
        <Text
          style={[styles.triggerText, isFiltered && styles.triggerTextFiltered]}
          numberOfLines={1}
        >
          {activeLabel}
        </Text>
        <ChevronDown size={14} color={colors.text.muted} />
      </TouchableOpacity>

      <Modal
        visible={open}
        transparent
        animationType="fade"
        onRequestClose={() => setOpen(false)}
      >
        <TouchableOpacity
          activeOpacity={1}
          style={styles.overlay}
          onPress={() => setOpen(false)}
        >
          <View style={styles.sheet} onStartShouldSetResponder={() => true}>
            <View style={styles.sheetHeader}>
              <Text style={styles.sheetTitle}>Filtrar por empresa</Text>
              <TouchableOpacity onPress={() => setOpen(false)} style={styles.closeBtn}>
                <X size={16} color={colors.text.primary} />
              </TouchableOpacity>
            </View>
            <Text style={styles.sheetHint}>
              Aplica a Roles, Clientes, Empleados, Objetivos, Cargos, Turnos y
              demás catálogos.
            </Text>

            {loading ? (
              <View style={styles.loadingRow}>
                <ActivityIndicator size="small" color={colors.tactical.telemetry} />
                <Text style={styles.loadingText}>Cargando empresas…</Text>
              </View>
            ) : (
              <ScrollView style={styles.list} keyboardShouldPersistTaps="handled">
                {/* Opción "Todas las empresas" */}
                <TouchableOpacity
                  onPress={() => onSelect(ALL_OPTION_VALUE)}
                  style={[styles.row, activeCode == null && styles.rowActive]}
                  testID="tenant-scope-option-all"
                >
                  <View style={styles.rowLeft}>
                    <Building2 size={16} color={colors.text.primary} />
                    <View>
                      <Text style={styles.rowLabel}>{ALL_OPTION_LABEL}</Text>
                      <Text style={styles.rowSubLabel}>Vista cross-tenant</Text>
                    </View>
                  </View>
                  {activeCode == null && (
                    <Check size={16} color={colors.tactical.telemetry} />
                  )}
                </TouchableOpacity>

                {empresas.length === 0 ? (
                  <Text style={styles.emptyText}>
                    No hay empresas disponibles para filtrar.
                  </Text>
                ) : (
                  empresas.map((e) => {
                    const code = (e.dominio_empresa || "").toLowerCase();
                    const isActive = activeCode === code;
                    return (
                      <TouchableOpacity
                        key={e.id}
                        onPress={() => onSelect(code)}
                        style={[styles.row, isActive && styles.rowActive]}
                        testID={`tenant-scope-option-${code}`}
                      >
                        <View style={styles.rowLeft}>
                          <Building2 size={16} color={colors.text.primary} />
                          <View style={{ flex: 1 }}>
                            <Text style={styles.rowLabel} numberOfLines={1}>
                              {e.nombre}
                            </Text>
                            <Text style={styles.rowSubLabel} numberOfLines={1}>
                              {e.dominio_empresa || "—"}
                            </Text>
                          </View>
                        </View>
                        {isActive && (
                          <Check size={16} color={colors.tactical.telemetry} />
                        )}
                      </TouchableOpacity>
                    );
                  })
                )}
              </ScrollView>
            )}
          </View>
        </TouchableOpacity>
      </Modal>
    </>
  );
}

const styles = StyleSheet.create({
  trigger: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: spacing.sm,
    paddingVertical: 6,
    borderRadius: radius.md,
    backgroundColor: colors.background.elevated,
    borderWidth: 1,
    borderColor: colors.border.subtle,
    maxWidth: 220,
  },
  triggerFiltered: {
    borderColor: colors.tactical.telemetry,
    backgroundColor: colors.background.tertiary,
  },
  triggerText: {
    ...typography.caption,
    color: colors.text.primary,
    flexShrink: 1,
  },
  triggerTextFiltered: {
    color: colors.tactical.telemetry,
    fontWeight: "700",
  },
  overlay: {
    flex: 1,
    backgroundColor: "rgba(0,0,0,0.55)",
    justifyContent: "center",
    alignItems: "center",
    paddingHorizontal: spacing.md,
  },
  sheet: {
    width: "100%",
    maxWidth: 480,
    maxHeight: "80%",
    backgroundColor: colors.background.elevated,
    borderRadius: radius.lg,
    borderWidth: 1,
    borderColor: colors.border.subtle,
    padding: spacing.md,
  },
  sheetHeader: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    marginBottom: spacing.xs,
  },
  sheetTitle: {
    ...typography.h3,
    color: colors.text.primary,
  },
  sheetHint: {
    ...typography.caption,
    color: colors.text.muted,
    marginBottom: spacing.sm,
  },
  closeBtn: {
    padding: 4,
  },
  loadingRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
    paddingVertical: spacing.md,
  },
  loadingText: {
    ...typography.body,
    color: colors.text.muted,
  },
  list: {
    marginTop: spacing.xs,
  },
  row: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    paddingVertical: 10,
    paddingHorizontal: spacing.sm,
    borderRadius: radius.md,
    marginBottom: 4,
  },
  rowActive: {
    backgroundColor: colors.background.tertiary,
  },
  rowLeft: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
    flexShrink: 1,
  },
  rowLabel: {
    ...typography.body,
    color: colors.text.primary,
    fontWeight: "600",
  },
  rowSubLabel: {
    ...typography.caption,
    color: colors.text.muted,
  },
  emptyText: {
    ...typography.caption,
    color: colors.text.muted,
    textAlign: "center",
    paddingVertical: spacing.md,
  },
});
