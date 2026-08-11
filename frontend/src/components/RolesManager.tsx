/**
 * Sentinel X — Roles Manager (Iter 34).
 *
 * UI CRUD sobre `/api/v1/roles`. Vive DENTRO del panel de Cargos como
 * pestaña separada — permite crear roles operacionales personalizados
 * por tenant sin tocar código.
 *
 * Reglas de visibilidad (enforced también en backend):
 * - super_admin ve/edita todos los roles.
 * - Cualquier otro perfil NO ve `super_admin` ni `admin_empresa`.
 * - Los roles con `es_sistema=true` sólo son visualizables (nombre y
 *   descripción sí, pero botones Editar/Eliminar quedan bloqueados).
 * - Un rol con usuarios asignados NO se puede eliminar (429 desde backend).
 */
import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  View,
  Text,
  TextInput,
  TouchableOpacity,
  StyleSheet,
  ScrollView,
  Modal,
  ActivityIndicator,
  Platform,
  Alert,
} from "react-native";
import { Plus, Edit3, Trash2, X, ShieldCheck, Search, Info, Copy } from "lucide-react-native";
import { api } from "@/src/api/client";
import { useAuth, useCan } from "@/src/context/AuthContext";
import {
  getTenantScopeParams,
  subscribeTenantScope,
} from "@/src/utils/superAdminTenantScope";
import { colors, spacing, radius, typography } from "@/src/theme";

type Role = {
  id: string;
  empresa_id: string;
  numero?: number;
  key: string;                    // opaco — no se muestra al usuario
  nombre: string;
  descripcion?: string;
  es_sistema?: boolean;
  es_predeterminado?: boolean;
  created_at?: string;
  updated_at?: string;
};

type EditingState =
  | { mode: "create" }
  | { mode: "edit"; role: Role }
  | null;

export default function RolesManager() {
  const { user } = useAuth();
  const canCreate = useCan("roles", "create");
  const canEdit = useCan("roles", "edit");
  const canDelete = useCan("roles", "delete");
  const isSuperAdmin = user?.role === "super_admin";
  const isAdminBypass = user?.role === "super_admin" || user?.role === "admin_empresa";
  const [items, setItems] = useState<Role[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [search, setSearch] = useState("");
  const [editing, setEditing] = useState<EditingState>(null);
  const [confirmDelete, setConfirmDelete] = useState<Role | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    // Iter 48 — El endpoint /roles retorna `{items:[...]}` (no un array
    // plano), por lo que usamos api.get manual. Añadimos el tenant_code
    // desde el scope global del super_admin (dropdown del header). El
    // backend lo aplica solo si el caller es super_admin.
    const scopeQs = (() => {
      try {
        const params = getTenantScopeParams();
        const entries = Object.entries(params);
        if (entries.length === 0) return "";
        return "?" + entries.map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("&");
      } catch {
        return "";
      }
    })();
    const res = await api.get<{ items: Role[] }>(`/roles${scopeQs}`);
    if (res.ok) setItems(res.data.items || []);
    else setError(res.error);
    setLoading(false);
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  // Iter 48 — Recargar cuando el super_admin cambia el filtro global del
  // dropdown de empresas del header del dashboard.
  useEffect(() => {
    if (user?.role !== "super_admin") return;
    const unsub = subscribeTenantScope(() => {
      load();
    });
    return () => {
      unsub();
    };
  }, [user?.role, load]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return items;
    return items.filter(
      (r) =>
        r.nombre.toLowerCase().includes(q) ||
        String(r.numero ?? "").includes(q) ||
        (r.descripcion || "").toLowerCase().includes(q),
    );
  }, [items, search]);

  const showAlert = (title: string, msg: string) => {
    if (Platform.OS === "web") {
      window.alert(`${title}\n\n${msg}`);
    } else {
      Alert.alert(title, msg);
    }
  };

  const onSave = async (payload: { nombre: string; descripcion: string; key?: string }) => {
    setBusy(true);
    try {
      let res;
      if (editing?.mode === "create") {
        res = await api.post<Role>("/roles", payload);
      } else if (editing?.mode === "edit") {
        res = await api.put<Role>(`/roles/${editing.role.id}`, {
          nombre: payload.nombre,
          descripcion: payload.descripcion,
        });
      } else {
        return;
      }
      if (!res.ok) {
        showAlert("No se pudo guardar", res.error);
        return;
      }
      setEditing(null);
      await load();
    } finally {
      setBusy(false);
    }
  };

  const onDelete = async (role: Role) => {
    setBusy(true);
    try {
      const res = await api.delete<{ ok: boolean }>(`/roles/${role.id}`);
      if (!res.ok) {
        showAlert("No se pudo eliminar", res.error);
        return;
      }
      setConfirmDelete(null);
      await load();
    } finally {
      setBusy(false);
    }
  };

  // Iter 48 — Duplicar rol (super_admin y admin_empresa).
  // Crea copia editable con nombre "(Copia)" y mismos permisos.
  const onDuplicate = async (role: Role) => {
    setBusy(true);
    try {
      const res = await api.post<Role>(`/roles/${role.id}/duplicate`, {});
      if (!res.ok) {
        showAlert("No se pudo duplicar", res.error);
        return;
      }
      await load();
      showAlert(
        "Rol duplicado",
        `Se creó "${res.data.nombre}" con los mismos permisos. Ya puedes personalizarlo.`,
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <View style={styles.container}>
      {/* Header */}
      <View style={styles.headerRow}>
        <View style={styles.searchBox}>
          <Search size={16} color={colors.text.muted} />
          <TextInput
            value={search}
            onChangeText={setSearch}
            placeholder="Buscar rol por nombre, Nº o descripción…"
            placeholderTextColor={colors.text.muted}
            style={styles.searchInput}
          />
        </View>
        {(isAdminBypass || canCreate) && (
          <TouchableOpacity
            style={styles.primaryBtn}
            onPress={() => setEditing({ mode: "create" })}
            activeOpacity={0.85}
            testID="roles-new-btn"
          >
            <Plus size={16} color="#FFFFFF" />
            <Text style={styles.primaryBtnText}>Nuevo rol</Text>
          </TouchableOpacity>
        )}
      </View>

      {/* Hint */}
      <View style={styles.hintRow}>
        <Info size={13} color={colors.text.muted} />
        <Text style={styles.hintText}>
          Los roles del <Text style={{ fontWeight: "700" }}>Sistema</Text> (Super Admin, Admin Empresa) y los{" "}
          <Text style={{ fontWeight: "700" }}>Predeterminados</Text> (Oficial, Supervisor, Monitoreo, Cliente…) son{" "}
          protegidos: sólo pueden modificarse por Super Admin. Usa{" "}
          <Text style={{ fontWeight: "700" }}>Duplicar</Text> para crear una versión personalizada con los mismos permisos y editarla libremente.
        </Text>
      </View>

      {/* List */}
      {loading ? (
        <View style={styles.center}>
          <ActivityIndicator color={colors.tactical.telemetry} />
        </View>
      ) : error ? (
        <View style={styles.center}>
          <Text style={styles.error}>{error}</Text>
          <TouchableOpacity onPress={load} style={styles.secondaryBtn}>
            <Text style={styles.secondaryBtnText}>Reintentar</Text>
          </TouchableOpacity>
        </View>
      ) : filtered.length === 0 ? (
        <View style={styles.center}>
          <Text style={styles.muted}>Sin roles para mostrar.</Text>
        </View>
      ) : (
        <ScrollView
          contentContainerStyle={{ paddingBottom: spacing.xl }}
          showsVerticalScrollIndicator
          style={Platform.OS === "web" ? ({ scrollbarWidth: "thin" } as any) : undefined}
        >
          {filtered.map((r) => {
            const isSystem = !!r.es_sistema;
            const isDefault = !!r.es_predeterminado && !isSystem;
            const badgeStyle = isSystem
              ? styles.badgeSystem
              : isDefault
                ? styles.badgeDefault
                : styles.badgeCustom;
            const badgeLabel = isSystem
              ? "Sistema"
              : isDefault
                ? "Predeterminado"
                : "Personalizado";
            const iconTint = isSystem
              ? colors.tactical.warning
              : isDefault
                ? colors.tactical.telemetry
                : colors.tactical.safe;
            return (
              <View key={r.id} style={styles.rowCard} testID={`role-row-${r.numero ?? r.key}`}>
                <View style={styles.rowMain}>
                  <View style={styles.rowIcon}>
                    <ShieldCheck size={18} color={iconTint} />
                  </View>
                  <View style={{ flex: 1, minWidth: 0 }}>
                    <View style={styles.titleRow}>
                      <View style={styles.numeroPill}>
                        <Text style={styles.numeroPillText}>Nº {r.numero ?? "—"}</Text>
                      </View>
                      <Text style={styles.title} numberOfLines={1}>
                        {r.nombre}
                      </Text>
                      <View style={[styles.badge, badgeStyle]}>
                        <Text style={styles.badgeText}>{badgeLabel}</Text>
                      </View>
                    </View>
                    {r.descripcion ? (
                      <Text style={styles.subtle} numberOfLines={2}>
                        {r.descripcion}
                      </Text>
                    ) : null}
                  </View>
                </View>
                <View style={styles.actions}>
                  {/* Iter 48 — Duplicar (visible para super_admin y admin_empresa
                      o cualquier usuario con permiso `roles.create`). Crea una
                      copia editable del rol origen con los mismos permisos. */}
                  {(isAdminBypass || canCreate) && (
                    <TouchableOpacity
                      disabled={busy}
                      onPress={() => onDuplicate(r)}
                      style={[styles.iconBtn, busy && styles.iconBtnDisabled]}
                      testID={`role-duplicate-${r.numero ?? r.key}`}
                    >
                      <Copy size={16} color={colors.tactical.telemetry} />
                    </TouchableOpacity>
                  )}
                  <TouchableOpacity
                    disabled={
                      isSystem ||
                      (isDefault && !isSuperAdmin) ||
                      !(isAdminBypass || canEdit)
                    }
                    onPress={() => setEditing({ mode: "edit", role: r })}
                    style={[
                      styles.iconBtn,
                      (isSystem ||
                        (isDefault && !isSuperAdmin) ||
                        !(isAdminBypass || canEdit)) &&
                        styles.iconBtnDisabled,
                    ]}
                    testID={`role-edit-${r.numero ?? r.key}`}
                  >
                    <Edit3 size={16} color={colors.text.primary} />
                  </TouchableOpacity>
                  <TouchableOpacity
                    disabled={
                      isSystem ||
                      (isDefault && !isSuperAdmin) ||
                      !(isAdminBypass || canDelete)
                    }
                    onPress={() => setConfirmDelete(r)}
                    style={[
                      styles.iconBtn,
                      (isSystem ||
                        (isDefault && !isSuperAdmin) ||
                        !(isAdminBypass || canDelete)) &&
                        styles.iconBtnDisabled,
                    ]}
                    testID={`role-delete-${r.numero ?? r.key}`}
                  >
                    <Trash2 size={16} color={colors.tactical.panic} />
                  </TouchableOpacity>
                </View>
              </View>
            );
          })}
        </ScrollView>
      )}

      {/* Create/Edit modal */}
      {editing && (
        <RoleFormModal
          state={editing}
          busy={busy}
          onClose={() => setEditing(null)}
          onSubmit={onSave}
        />
      )}

      {/* Confirm delete */}
      {confirmDelete && (
        <Modal transparent animationType="fade" visible onRequestClose={() => setConfirmDelete(null)}>
          <View style={styles.modalOverlay}>
            <View style={styles.modalCard}>
              <Text style={styles.modalTitle}>Eliminar rol</Text>
              <Text style={styles.modalBody}>
                ¿Seguro que quieres eliminar el rol{" "}
                <Text style={{ fontWeight: "700" }}>{confirmDelete.nombre}</Text>? Esta acción no se puede deshacer. Si
                hay usuarios asignados a este rol, la eliminación fallará.
              </Text>
              <View style={styles.modalActions}>
                <TouchableOpacity style={styles.secondaryBtn} onPress={() => setConfirmDelete(null)} disabled={busy}>
                  <Text style={styles.secondaryBtnText}>Cancelar</Text>
                </TouchableOpacity>
                <TouchableOpacity
                  style={[styles.dangerBtn, busy && { opacity: 0.6 }]}
                  onPress={() => onDelete(confirmDelete)}
                  disabled={busy}
                  testID="roles-confirm-delete"
                >
                  {busy ? <ActivityIndicator color="#FFF" /> : <Text style={styles.primaryBtnText}>Eliminar</Text>}
                </TouchableOpacity>
              </View>
            </View>
          </View>
        </Modal>
      )}
    </View>
  );
}

/* --------------------------------------------------------------------------
 * Modal: Create / Edit form
 * -------------------------------------------------------------------------- */
function RoleFormModal({
  state,
  busy,
  onClose,
  onSubmit,
}: {
  state: EditingState;
  busy: boolean;
  onClose: () => void;
  onSubmit: (p: { nombre: string; descripcion: string }) => Promise<void>;
}) {
  const isEdit = state?.mode === "edit";
  const initial = state?.mode === "edit" ? state.role : null;
  const [nombre, setNombre] = useState(initial?.nombre || "");
  const [descripcion, setDescripcion] = useState(initial?.descripcion || "");

  const canSave = nombre.trim().length >= 2;

  const submit = async () => {
    if (!canSave || busy) return;
    await onSubmit({
      nombre: nombre.trim(),
      descripcion: descripcion.trim(),
    });
  };

  return (
    <Modal transparent animationType="fade" visible onRequestClose={onClose}>
      <View style={styles.modalOverlay}>
        <View style={[styles.modalCard, { maxWidth: 480 }]}>
          <View style={styles.modalHeader}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: spacing.sm }}>
              <Text style={styles.modalTitle}>{isEdit ? "Editar rol" : "Nuevo rol"}</Text>
              {isEdit && initial?.numero != null && (
                <View style={styles.numeroPill}>
                  <Text style={styles.numeroPillText}>Nº {initial.numero}</Text>
                </View>
              )}
            </View>
            <TouchableOpacity onPress={onClose} style={styles.iconBtn} disabled={busy}>
              <X size={18} color={colors.text.primary} />
            </TouchableOpacity>
          </View>

          <ScrollView style={{ maxHeight: 420 }} contentContainerStyle={{ paddingVertical: spacing.xs }}>
            <Text style={styles.label}>Nombre *</Text>
            <TextInput
              value={nombre}
              onChangeText={setNombre}
              placeholder="Ej. Coordinador de Turno"
              placeholderTextColor={colors.text.muted}
              style={styles.input}
              autoFocus
              testID="role-form-nombre"
            />
            {!isEdit && (
              <Text style={styles.hintSmall}>
                El identificador se asignará automáticamente como un número correlativo del tenant.
              </Text>
            )}

            <Text style={styles.label}>Descripción</Text>
            <TextInput
              value={descripcion}
              onChangeText={setDescripcion}
              placeholder="Para qué se usa este rol y qué permisos aproximados requiere."
              placeholderTextColor={colors.text.muted}
              style={[styles.input, { minHeight: 72, textAlignVertical: "top" }]}
              multiline
              testID="role-form-desc"
            />
          </ScrollView>

          <View style={styles.modalActions}>
            <TouchableOpacity style={styles.secondaryBtn} onPress={onClose} disabled={busy}>
              <Text style={styles.secondaryBtnText}>Cancelar</Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={[styles.primaryBtn, (!canSave || busy) && { opacity: 0.6 }]}
              onPress={submit}
              disabled={!canSave || busy}
              testID="role-form-save"
            >
              {busy ? <ActivityIndicator color="#FFF" /> : <Text style={styles.primaryBtnText}>{isEdit ? "Guardar" : "Crear"}</Text>}
            </TouchableOpacity>
          </View>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, padding: spacing.md, gap: spacing.sm, backgroundColor: colors.bg.charcoal },
  headerRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
    flexWrap: "wrap",
  },
  searchBox: {
    flex: 1,
    minWidth: 220,
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
    backgroundColor: colors.surface.card,
    borderWidth: 1,
    borderColor: colors.surface.border,
    borderRadius: radius.md,
    paddingHorizontal: spacing.sm,
    height: 40,
  },
  searchInput: {
    flex: 1,
    color: colors.text.primary,
    ...typography.body,
    outlineStyle: "none" as any,
  },
  hintRow: {
    flexDirection: "row",
    gap: spacing.xs,
    alignItems: "center",
  },
  hintText: {
    flex: 1,
    color: colors.text.muted,
    ...typography.small,
  },
  hintSmall: { color: colors.text.muted, fontSize: 11, marginTop: 2, marginBottom: spacing.sm },
  center: {
    padding: spacing.xl,
    alignItems: "center",
    justifyContent: "center",
    gap: spacing.sm,
  },
  muted: { color: colors.text.muted, ...typography.body },
  error: { color: colors.tactical.panic, ...typography.body },
  rowCard: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.md,
    backgroundColor: colors.surface.card,
    borderWidth: 1,
    borderColor: colors.surface.border,
    borderRadius: radius.md,
    padding: spacing.md,
    marginBottom: spacing.sm,
  },
  rowMain: { flex: 1, flexDirection: "row", alignItems: "center", gap: spacing.sm, minWidth: 0 },
  rowIcon: {
    width: 32,
    height: 32,
    borderRadius: radius.pill,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: colors.bg.slate,
  },
  titleRow: { flexDirection: "row", alignItems: "center", gap: spacing.sm, flexWrap: "wrap" },
  title: { ...typography.h3, color: colors.text.primary, flexShrink: 1 },
  subtle: { ...typography.small, color: colors.text.secondary },
  mono: { fontFamily: Platform.OS === "ios" ? "Menlo" : "monospace", fontSize: 12 },
  numeroPill: {
    minWidth: 42,
    paddingHorizontal: spacing.sm,
    paddingVertical: 2,
    borderRadius: radius.sm,
    borderWidth: 1,
    borderColor: colors.surface.border,
    backgroundColor: colors.bg.obsidian,
    alignItems: "center",
    justifyContent: "center",
  },
  numeroPillText: {
    color: colors.text.primary,
    fontFamily: Platform.OS === "ios" ? "Menlo" : "monospace",
    fontSize: 12,
    fontWeight: "700",
    letterSpacing: 0.3,
  },
  badge: {
    borderRadius: radius.pill,
    paddingHorizontal: spacing.sm,
    paddingVertical: 2,
    borderWidth: 1,
  },
  badgeSystem: { backgroundColor: "rgba(255,159,10,0.14)", borderColor: colors.tactical.warning },
  badgeDefault: { backgroundColor: "rgba(0,229,255,0.14)", borderColor: colors.tactical.telemetry },
  badgeCustom: { backgroundColor: "rgba(52,199,89,0.14)", borderColor: colors.tactical.safe },
  badgeText: { ...typography.small, color: colors.text.primary, fontSize: 11, fontWeight: "700" },
  actions: { flexDirection: "row", gap: spacing.xs },
  iconBtn: {
    width: 36,
    height: 36,
    borderRadius: radius.md,
    alignItems: "center",
    justifyContent: "center",
    borderWidth: 1,
    borderColor: colors.surface.border,
    backgroundColor: colors.bg.slate,
  },
  iconBtnDisabled: { opacity: 0.35 },
  primaryBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.xs,
    backgroundColor: colors.tactical.telemetry,
    paddingHorizontal: spacing.md,
    height: 40,
    borderRadius: radius.md,
  },
  primaryBtnText: { color: "#FFFFFF", ...typography.body, fontWeight: "700" },
  secondaryBtn: {
    paddingHorizontal: spacing.md,
    height: 40,
    borderRadius: radius.md,
    alignItems: "center",
    justifyContent: "center",
    borderWidth: 1,
    borderColor: colors.surface.border,
    backgroundColor: colors.surface.card,
  },
  secondaryBtnText: { color: colors.text.primary, ...typography.body },
  dangerBtn: {
    paddingHorizontal: spacing.md,
    height: 40,
    borderRadius: radius.md,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: colors.tactical.panic,
    flexDirection: "row",
    gap: spacing.xs,
  },
  modalOverlay: {
    flex: 1,
    backgroundColor: "rgba(0,0,0,0.55)",
    alignItems: "center",
    justifyContent: "center",
    padding: spacing.md,
  },
  modalCard: {
    width: "100%",
    maxWidth: 440,
    backgroundColor: colors.surface.card,
    borderRadius: radius.lg,
    borderWidth: 1,
    borderColor: colors.surface.border,
    padding: spacing.md,
  },
  modalHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    marginBottom: spacing.sm,
  },
  modalTitle: { ...typography.h3, color: colors.text.primary },
  modalBody: { ...typography.body, color: colors.text.secondary, marginBottom: spacing.md },
  modalActions: {
    flexDirection: "row",
    justifyContent: "flex-end",
    gap: spacing.sm,
    marginTop: spacing.sm,
  },
  label: { ...typography.small, color: colors.text.secondary, marginBottom: 4, marginTop: spacing.sm, fontWeight: "700" },
  input: {
    backgroundColor: colors.bg.slate,
    borderWidth: 1,
    borderColor: colors.surface.border,
    borderRadius: radius.md,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.sm,
    color: colors.text.primary,
    ...typography.body,
    outlineStyle: "none" as any,
  },
});
