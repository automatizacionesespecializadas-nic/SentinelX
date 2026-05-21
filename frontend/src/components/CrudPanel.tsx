/**
 * Sentinel X — Generic CRUD Panel.
 * Reusable list + form modal for any resource defined in /src/resources.ts.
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
  Switch,
  Platform,
  Alert,
} from "react-native";
import { Plus, Edit3, Trash2, X, Power } from "lucide-react-native";
import { api } from "@/src/api/client";
import { FieldDef, ResourceDef, RESOURCES } from "@/src/resources";
import { colors, spacing, radius, typography } from "@/src/theme";

type Props = { resource: ResourceDef };

export default function CrudPanel({ resource }: Props) {
  const [items, setItems] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [editing, setEditing] = useState<any | null>(null);
  const [showForm, setShowForm] = useState(false);
  // refs for select dropdowns (only loaded once per panel mount)
  const [refs, setRefs] = useState<Record<string, any[]>>({});

  const refResources = useMemo(
    () => [...new Set(resource.fields.filter((f) => f.type === "ref" && f.refResource).map((f) => f.refResource as string))],
    [resource],
  );

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    const res = await api.list(resource.name);
    if (res.ok) setItems(res.data);
    else setError(res.error);
    setLoading(false);
  }, [resource.name]);

  const loadRefs = useCallback(async () => {
    const next: Record<string, any[]> = {};
    for (const r of refResources) {
      const res = await api.list(r);
      if (res.ok) next[r] = res.data;
    }
    setRefs(next);
  }, [refResources]);

  useEffect(() => {
    load();
    loadRefs();
  }, [load, loadRefs]);

  const onSave = async (data: Record<string, any>) => {
    const op = editing?.id
      ? api.update(resource.name, editing.id, data)
      : api.create(resource.name, data);
    const res = await op;
    if (!res.ok) {
      Alert.alert("Error", res.error);
      return;
    }
    setShowForm(false);
    setEditing(null);
    await load();
  };

  const onDelete = (item: any) => {
    const doDelete = async () => {
      const res = await api.remove(resource.name, item.id);
      if (!res.ok) {
        Alert.alert("Error", res.error);
        return;
      }
      await load();
    };
    if (Platform.OS === "web") {
      if (confirm(`¿Eliminar "${item.nombre || item.descripcion || item.id}"?`)) doDelete();
    } else {
      Alert.alert("Confirmar", "¿Eliminar este registro?", [
        { text: "Cancelar", style: "cancel" },
        { text: "Eliminar", style: "destructive", onPress: doDelete },
      ]);
    }
  };

  const onToggle = async (item: any) => {
    const res = await api.toggle(resource.name, item.id);
    if (!res.ok) {
      Alert.alert("Error", res.error);
      return;
    }
    await load();
  };

  const listFields = resource.fields.filter((f) => !f.formOnly);

  // Column width logic: booleans are narrow/centered, refs/selects get a bit more,
  // text columns flex. Actions column is fixed.
  const colStyle = (f: FieldDef) => {
    if (f.type === "boolean") return { width: 110, alignItems: "center" as const };
    if (f.type === "select") return { width: 140 };
    if (f.type === "ref") return { width: 180 };
    // text default: long names need more space
    if (f.key === "nombre" || f.key === "descripcion") return { width: 200 };
    return { width: 150 };
  };
  const ACTIONS_WIDTH = 140;

  const renderCell = (item: any, field: FieldDef): string => {
    const v = item[field.key];
    if (v === null || v === undefined || v === "") return "—";
    if (field.type === "boolean") return v ? "✓" : "✗";
    if (field.type === "ref" && field.refResource) {
      const list = refs[field.refResource] || [];
      const ref = list.find((r) => r.id === v);
      return ref ? ref[field.refLabelKey || "nombre"] : "—";
    }
    if (field.type === "select" && field.options) {
      const opt = field.options.find((o) => o.value === v);
      return opt ? opt.label : String(v);
    }
    return String(v);
  };

  return (
    <View style={styles.container} testID={`crud-${resource.name}`}>
      <View style={styles.toolbar}>
        <Text style={styles.title}>{resource.label}</Text>
        <View style={{ flex: 1 }} />
        <Text style={styles.count}>{items.length} registros</Text>
        <TouchableOpacity
          style={styles.addBtn}
          onPress={() => {
            setEditing({});
            setShowForm(true);
          }}
          testID={`crud-${resource.name}-add`}
        >
          <Plus size={18} color={colors.bg.obsidian} />
          <Text style={styles.addText}>Nuevo</Text>
        </TouchableOpacity>
      </View>

      {error ? <Text style={styles.error}>{error}</Text> : null}
      {loading ? (
        <ActivityIndicator color={colors.tactical.telemetry} style={{ marginTop: spacing.lg }} />
      ) : items.length === 0 ? (
        <Text style={styles.empty}>Sin registros. Cree el primero con &quot;Nuevo&quot;.</Text>
      ) : (
        <ScrollView style={{ flex: 1 }} horizontal showsHorizontalScrollIndicator>
          <View>
            {/* header */}
            <View style={[styles.row, styles.headerRow]}>
              {listFields.map((f) => (
                <View key={f.key} style={[styles.cellWrap, colStyle(f)]}>
                  <Text style={styles.headerCell} numberOfLines={1}>
                    {f.label}
                  </Text>
                </View>
              ))}
              <View style={[styles.cellWrap, { width: ACTIONS_WIDTH, alignItems: "flex-end" }]}>
                <Text style={styles.headerCell}>Acciones</Text>
              </View>
            </View>
            <ScrollView>
              {items.map((item, idx) => (
                <View key={item.id} style={[styles.row, idx % 2 === 1 && styles.rowAlt]}>
                  {listFields.map((f) => (
                    <View key={f.key} style={[styles.cellWrap, colStyle(f)]}>
                      <Text
                        style={[
                          styles.cell,
                          f.type === "boolean" && styles.cellBool,
                          (f.key === "habilitado" && item.habilitado === false) ||
                          (f.key === "is_active" && item.is_active === false)
                            ? styles.cellDim
                            : null,
                        ]}
                        numberOfLines={1}
                      >
                        {renderCell(item, f)}
                      </Text>
                    </View>
                  ))}
                  <View
                    style={[
                      styles.cellWrap,
                      { width: ACTIONS_WIDTH, flexDirection: "row", justifyContent: "flex-end", gap: spacing.xs },
                    ]}
                  >
                    <TouchableOpacity
                      onPress={() => {
                        setEditing(item);
                        setShowForm(true);
                      }}
                      style={styles.actionBtn}
                      testID={`crud-${resource.name}-edit-${item.id}`}
                    >
                      <Edit3 size={16} color={colors.tactical.telemetry} />
                    </TouchableOpacity>
                    <TouchableOpacity onPress={() => onToggle(item)} style={styles.actionBtn}>
                      <Power
                        size={16}
                        color={
                          item.habilitado === false || item.is_active === false
                            ? colors.text.muted
                            : colors.tactical.safe
                        }
                      />
                    </TouchableOpacity>
                    <TouchableOpacity onPress={() => onDelete(item)} style={styles.actionBtn}>
                      <Trash2 size={16} color={colors.tactical.panic} />
                    </TouchableOpacity>
                  </View>
                </View>
              ))}
            </ScrollView>
          </View>
        </ScrollView>
      )}

      <Modal visible={showForm} animationType="fade" transparent onRequestClose={() => setShowForm(false)}>
        <View style={styles.modalOverlay}>
          <View style={styles.modalCard}>
            <CrudForm
              resource={resource}
              initial={editing || {}}
              refs={refs}
              onCancel={() => {
                setShowForm(false);
                setEditing(null);
              }}
              onSubmit={onSave}
            />
          </View>
        </View>
      </Modal>
    </View>
  );
}

function CrudForm({
  resource,
  initial,
  refs,
  onCancel,
  onSubmit,
}: {
  resource: ResourceDef;
  initial: Record<string, any>;
  refs: Record<string, any[]>;
  onCancel: () => void;
  onSubmit: (data: Record<string, any>) => void;
}) {
  const formFields = resource.fields.filter((f) => !f.listOnly);
  const [data, setData] = useState<Record<string, any>>(() => ({ ...initial }));
  const [submitting, setSubmitting] = useState(false);

  const submit = async () => {
    setSubmitting(true);
    await onSubmit(data);
    setSubmitting(false);
  };

  const setField = (k: string, v: any) => setData((d) => ({ ...d, [k]: v }));

  return (
    <View>
      <View style={styles.modalHeader}>
        <Text style={styles.modalTitle}>
          {initial?.id ? "Editar" : "Nuevo"} · {resource.label.slice(0, -1) || resource.label}
        </Text>
        <TouchableOpacity onPress={onCancel}>
          <X size={20} color={colors.text.secondary} />
        </TouchableOpacity>
      </View>

      <ScrollView style={{ maxHeight: 520 }} contentContainerStyle={{ paddingVertical: spacing.sm }}>
        {formFields.map((f) => (
          <FormField key={f.key} field={f} value={data[f.key]} onChange={(v) => setField(f.key, v)} refs={refs} />
        ))}
      </ScrollView>

      <View style={styles.modalActions}>
        <TouchableOpacity onPress={onCancel} style={styles.cancelBtn}>
          <Text style={styles.cancelText}>Cancelar</Text>
        </TouchableOpacity>
        <TouchableOpacity
          onPress={submit}
          disabled={submitting}
          style={[styles.submitBtn, submitting && { opacity: 0.5 }]}
          testID="crud-form-submit"
        >
          {submitting ? (
            <ActivityIndicator color={colors.bg.obsidian} />
          ) : (
            <Text style={styles.submitText}>Guardar</Text>
          )}
        </TouchableOpacity>
      </View>
    </View>
  );
}

function FormField({
  field,
  value,
  onChange,
  refs,
}: {
  field: FieldDef;
  value: any;
  onChange: (v: any) => void;
  refs: Record<string, any[]>;
}) {
  return (
    <View style={styles.field}>
      <Text style={styles.fieldLabel}>
        {field.label}
        {field.required ? " *" : ""}
      </Text>
      {field.type === "boolean" ? (
        <Switch
          value={!!value}
          onValueChange={onChange}
          trackColor={{ true: colors.tactical.telemetry, false: colors.surface.border }}
          testID={`form-${field.key}`}
        />
      ) : field.type === "select" && field.options ? (
        <View style={styles.selectRow}>
          {field.options.map((opt) => (
            <TouchableOpacity
              key={opt.value}
              onPress={() => onChange(opt.value)}
              style={[
                styles.selectOpt,
                value === opt.value && { backgroundColor: colors.tactical.telemetry, borderColor: colors.tactical.telemetry },
              ]}
              testID={`form-${field.key}-${opt.value}`}
            >
              <Text style={[styles.selectText, value === opt.value && { color: colors.bg.obsidian, fontWeight: "700" }]}>
                {opt.label}
              </Text>
            </TouchableOpacity>
          ))}
        </View>
      ) : field.type === "ref" && field.refResource ? (
        <View style={styles.selectRow}>
          <TouchableOpacity
            onPress={() => onChange("")}
            style={[styles.selectOpt, !value && { backgroundColor: colors.surface.border }]}
          >
            <Text style={styles.selectText}>—</Text>
          </TouchableOpacity>
          {(refs[field.refResource] || []).map((ref: any) => (
            <TouchableOpacity
              key={ref.id}
              onPress={() => onChange(ref.id)}
              style={[
                styles.selectOpt,
                value === ref.id && { backgroundColor: colors.tactical.telemetry, borderColor: colors.tactical.telemetry },
              ]}
              testID={`form-${field.key}-${ref.id}`}
            >
              <Text style={[styles.selectText, value === ref.id && { color: colors.bg.obsidian, fontWeight: "700" }]}>
                {ref[field.refLabelKey || "nombre"]}
              </Text>
            </TouchableOpacity>
          ))}
        </View>
      ) : (
        <TextInput
          style={styles.input}
          value={value == null ? "" : String(value)}
          onChangeText={onChange}
          placeholder={field.placeholder || ""}
          placeholderTextColor={colors.text.muted}
          testID={`form-${field.key}`}
        />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, padding: spacing.md },
  toolbar: { flexDirection: "row", alignItems: "center", gap: spacing.sm, marginBottom: spacing.md },
  title: { ...typography.h2, color: colors.text.primary },
  count: { color: colors.text.muted, fontSize: 12, marginRight: spacing.md },
  addBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    backgroundColor: colors.tactical.telemetry,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderRadius: radius.md,
  },
  addText: { color: colors.bg.obsidian, fontWeight: "700", fontSize: 14 },
  error: { color: colors.tactical.panic, padding: spacing.sm },
  empty: { color: colors.text.muted, textAlign: "center", marginTop: spacing.xl },
  headerRow: { backgroundColor: colors.bg.charcoal, borderBottomWidth: 1, borderBottomColor: colors.surface.border },
  headerCell: { fontWeight: "700", color: colors.text.secondary, fontSize: 11, letterSpacing: 1, textTransform: "uppercase" },
  row: { flexDirection: "row", borderBottomWidth: 1, borderBottomColor: colors.surface.border, paddingVertical: spacing.sm, alignItems: "center" },
  rowAlt: { backgroundColor: "rgba(255,255,255,0.015)" },
  cellWrap: { paddingHorizontal: spacing.md, justifyContent: "center" },
  cell: { color: colors.text.primary, fontSize: 13 },
  cellBool: { textAlign: "center", fontSize: 16, fontWeight: "700" },
  cellDim: { color: colors.text.muted },
  actionBtn: { padding: spacing.xs },
  modalOverlay: {
    flex: 1,
    backgroundColor: "rgba(0,0,0,0.7)",
    justifyContent: "center",
    alignItems: "center",
    padding: spacing.lg,
  },
  modalCard: {
    backgroundColor: colors.surface.card,
    borderWidth: 1,
    borderColor: colors.surface.border,
    borderRadius: radius.lg,
    padding: spacing.lg,
    width: "100%",
    maxWidth: 560,
  },
  modalHeader: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    marginBottom: spacing.md,
    paddingBottom: spacing.sm,
    borderBottomWidth: 1,
    borderBottomColor: colors.surface.border,
  },
  modalTitle: { ...typography.h3, color: colors.text.primary },
  modalActions: { flexDirection: "row", justifyContent: "flex-end", gap: spacing.sm, marginTop: spacing.md },
  cancelBtn: { paddingHorizontal: spacing.lg, paddingVertical: spacing.sm },
  cancelText: { color: colors.text.secondary, fontWeight: "600" },
  submitBtn: {
    backgroundColor: colors.tactical.telemetry,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm,
    borderRadius: radius.md,
    minWidth: 100,
    alignItems: "center",
  },
  submitText: { color: colors.bg.obsidian, fontWeight: "700" },
  field: { marginBottom: spacing.md },
  fieldLabel: { color: colors.text.secondary, fontSize: 12, marginBottom: 6, letterSpacing: 0.5, fontWeight: "700" },
  input: {
    backgroundColor: colors.bg.obsidian,
    borderWidth: 1,
    borderColor: colors.surface.border,
    borderRadius: radius.sm,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.sm,
    color: colors.text.primary,
    fontSize: 14,
  },
  selectRow: { flexDirection: "row", flexWrap: "wrap", gap: spacing.xs },
  selectOpt: {
    paddingHorizontal: spacing.sm,
    paddingVertical: 6,
    borderRadius: radius.sm,
    borderWidth: 1,
    borderColor: colors.surface.border,
    backgroundColor: colors.bg.obsidian,
  },
  selectText: { color: colors.text.primary, fontSize: 12 },
});
