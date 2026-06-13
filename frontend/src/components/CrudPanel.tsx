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
  Pressable,
  StyleSheet,
  ScrollView,
  Modal,
  ActivityIndicator,
  Switch,
  Platform,
  Alert,
  Image,
} from "react-native";
import * as ImagePicker from "expo-image-picker";
import { resizeBase64 } from "@/src/utils/imageResize";
import { Plus, Edit3, Trash2, X, Power, AlertTriangle, Image as ImageIcon, Camera, FolderOpen, ChevronDown, Search, Check, QrCode, Download, Upload, FileSpreadsheet } from "lucide-react-native";
import { api } from "@/src/api/client";
import { useAuth } from "@/src/context/AuthContext";

// --- Web tooltip helper ------------------------------------------------------
// react-native-web doesn't forward the HTML `title` attribute on
// TouchableOpacity, so we set it through a ref on web. No-op on native.
function setTitleAttr(node: any, title?: string) {
  if (Platform.OS !== "web" || !node) return;
  try {
    const dom = (node as any) as HTMLElement;
    if (title) dom.setAttribute("title", title);
    else dom.removeAttribute("title");
  } catch {}
}
import { formatDateTime, normalizeIsoToUtc } from "@/src/utils/datetime";
import { FieldDef, ResourceDef, RESOURCES } from "@/src/resources";
import { colors, spacing, radius, typography } from "@/src/theme";
import { createThemedStyles } from "@/src/utils/themedStyles";
import PuntoControlQRModal from "@/src/components/PuntoControlQRModal";

type Props = {
  resource: ResourceDef;
  /** Optional hook to intercept the toggle action.
   * Return true to PROCEED with the default backend toggle, or false to
   * SKIP it (e.g. when the parent handled it via a custom workflow).
   * Receives the current item so the parent knows whether it is being
   * deactivated or reactivated.
   */
  onToggleIntercept?: (item: any) => Promise<boolean>;
  /** Fired after a successful CRUD operation (create / update / toggle /
   * delete). Lets the parent refresh sibling data such as a Bajas tab. */
  onChanged?: () => void;
  /** Optional hook fired immediately after a create/update succeeds so the
   * parent can react (e.g. show the auto-generated PIN). Receives the
   * server response and whether this was a creation. */
  onAfterSave?: (item: any, isCreate: boolean) => void;
  /** Optional extra action buttons rendered at the start of each row's
   * action cell. Receives the row item; returns null to render nothing. */
  extraRowActions?: (item: any) => React.ReactNode;
  /** Pre-filter the loaded items by a named preset (e.g. "portaciones_vencidas"
   * or "daem_30d"). Used for deep-linking from dashboard notifications. */
  presetFilter?: string | null;
};

type ConfirmState = {
  type: "delete" | "toggle";
  item: any;
} | null;

export default function CrudPanel({ resource, onToggleIntercept, onChanged, onAfterSave, extraRowActions, presetFilter }: Props) {
  const { user, empresa, permisos } = useAuth();
  const tz = empresa?.timezone || null;
  // Permission gate for this resource (bypass for super_admin / admin_empresa).
  const isAdminBypass = user?.role === "super_admin" || user?.role === "admin_empresa";
  const resPerms = permisos?.[resource.name];
  const canCreate = isAdminBypass || (resPerms ? resPerms.create === true : true);
  const canEdit = isAdminBypass || (resPerms ? resPerms.edit === true : true);
  const canDelete = isAdminBypass || (resPerms ? resPerms.delete === true : true);
  const [items, setItems] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [editing, setEditing] = useState<any | null>(null);
  const [showForm, setShowForm] = useState(false);
  const [confirm, setConfirm] = useState<ConfirmState>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);
  // refs for select dropdowns (only loaded once per panel mount)
  const [refs, setRefs] = useState<Record<string, any[]>>({});
  // Search filter (text-based, matches against text/select/ref labels)
  const [search, setSearch] = useState("");
  // QR modal (only used when resource.name === "puntos-control")
  const [qrPunto, setQrPunto] = useState<any | null>(null);
  // Empleados import/export: visible when the user has create permission
  // on empleados (super_admin / admin_empresa always do, and any role
  // explicitly granted `create` via the Permisos matrix — e.g. RRHH).
  const showEmpImportExport = (
    resource.name === "empleados" && (isAdminBypass || canCreate)
  );
  const [importBusy, setImportBusy] = useState(false);
  const [importResult, setImportResult] = useState<null | {
    created: number; skipped: number;
    errors: { row: number; codigo: string; message: string }[];
    pins: { codigo: string; nombre: string; pin: string }[];
  }>(null);
  const fileInputRef = React.useRef<any>(null);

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

  // ----- Empleados import/export handlers (after `load` is declared) -----
  const handleExportEmpleados = useCallback(async () => {
    const url = await api.exportUrl("/export/empleados.xlsx");
    if (Platform.OS === "web") {
      window.open(url, "_blank");
    } else {
      Alert.alert("Exportar", "La exportación a Excel está disponible en la versión web.");
    }
  }, []);

  const handleDownloadTemplate = useCallback(async () => {
    const url = await api.exportUrl("/export/empleados-template.xlsx");
    if (Platform.OS === "web") {
      window.open(url, "_blank");
    } else {
      Alert.alert("Plantilla", "La descarga de plantilla está disponible en la versión web.");
    }
  }, []);

  const handlePickImportFile = useCallback(() => {
    if (Platform.OS !== "web") {
      Alert.alert("Importar", "La importación está disponible en la versión web.");
      return;
    }
    fileInputRef.current?.click();
  }, []);

  const handleImportFile = useCallback(async (file: File) => {
    setImportBusy(true);
    setImportResult(null);
    const res = await api.importEmpleados(file, file.name);
    setImportBusy(false);
    if (!res.ok) {
      Alert.alert("Error al importar", res.error);
      return;
    }
    setImportResult(res.data);
    // Refresh the list so newly imported employees appear immediately
    await load();
    onChanged?.();
  }, [load, onChanged]);


  const onSave = async (data: Record<string, any>) => {
    const isCreate = !editing?.id;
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
    if (onAfterSave) onAfterSave(res.data, isCreate);
    if (onChanged) onChanged();
  };

  const onDelete = (item: any) => setConfirm({ type: "delete", item });
  const onToggle = async (item: any) => {
    if (onToggleIntercept) {
      const proceed = await onToggleIntercept(item);
      if (!proceed) {
        // Parent handled this transition itself. Refresh to pick up changes.
        await load();
        if (onChanged) onChanged();
        return;
      }
    }
    setConfirm({ type: "toggle", item });
  };

  const runConfirm = async () => {
    if (!confirm) return;
    setConfirmBusy(true);
    try {
      const res =
        confirm.type === "delete"
          ? await api.remove(resource.name, confirm.item.id)
          : await api.toggle(resource.name, confirm.item.id);
      if (!res.ok) {
        Alert.alert("Error", res.error);
        return;
      }
      setConfirm(null);
      await load();
      if (onChanged) onChanged();
    } finally {
      setConfirmBusy(false);
    }
  };

  const listFields: FieldDef[] = (() => {
    const baseFields = resource.fields.filter((f) => !f.formOnly);
    // For super_admin viewing tenant-scoped CRUDs (NOT the empresas catalog itself),
    // prepend a virtual "Empresa" column.
    if (user?.role === "super_admin" && resource.name !== "empresas") {
      return [
        { key: "empresa_nombre", label: "Empresa", type: "text" } as FieldDef,
        ...baseFields,
      ];
    }
    return baseFields;
  })();

  // Filter items by the search term. Matches against text/select/ref/number
  // fields and the resolved label of ref fields. Empty term ⇒ all items.
  // For the `puestos_sin_asignacion_hoy` preset we need to know which
  // puestos already have an asignación for today. We fetch that list
  // once when the preset becomes active and cache it as a Set; the
  // filter predicate consumes it synchronously inside the useMemo
  // below. We do NOT cache across presets to keep memory bounded.
  const [assignedTodaySet, setAssignedTodaySet] = useState<Set<string>>(new Set());
  useEffect(() => {
    if (presetFilter !== "puestos_sin_asignacion_hoy") {
      if (assignedTodaySet.size) setAssignedTodaySet(new Set());
      return;
    }
    let cancelled = false;
    (async () => {
      const r = await api.list("asignaciones");
      if (cancelled || !r.ok) return;
      // Local date string — matches the format that asignacion.fecha is
      // stored as (tenant-local "YYYY-MM-DD") when created from the UI.
      const today = new Date().toLocaleDateString("en-CA"); // "YYYY-MM-DD"
      const ids = new Set<string>();
      for (const a of r.data as any[]) {
        if (a.fecha === today && a.habilitado !== false && a.puesto_id) ids.add(a.puesto_id);
      }
      setAssignedTodaySet(ids);
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [presetFilter]);

  const filteredItems = useMemo(() => {
    const term = search.trim().toLowerCase();
    let base = items;
    // Preset filter (deep-link from dashboard notification chips).
    // The preset is a named, hard-coded predicate so the same chip always
    // yields the same subset and no extra API contract is needed.
    if (presetFilter) {
      const today = new Date().toISOString().slice(0, 10);
      const in30 = new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10);
      const presets: Record<string, (it: any) => boolean> = {
        // Active officers — matches the dashboard tile by role + is_active.
        oficiales_activos: (it) =>
          it.role === "agente_seguridad" && it.is_active !== false,
        // Assigned weapons — matches the dashboard tile by estado.
        armas_asignadas: (it) => it.estado === "asignada",
        // Puestos with NO asignación for today (tenant-local date). The
        // membership set was hydrated by the side-effect above.
        puestos_sin_asignacion_hoy: (it) =>
          it.habilitado !== false && !assignedTodaySet.has(it.id),
        portaciones_vencidas: (it) =>
          !!it.fecha_vencimiento_portacion && it.fecha_vencimiento_portacion < today,
        portaciones_30d: (it) =>
          !!it.fecha_vencimiento_portacion &&
          it.fecha_vencimiento_portacion >= today &&
          it.fecha_vencimiento_portacion <= in30,
        daem_vencidas: (it) =>
          !!it.daem &&
          it.is_active !== false &&
          !!it.daem_fecha_vencimiento &&
          it.daem_fecha_vencimiento < today,
        daem_30d: (it) =>
          !!it.daem &&
          it.is_active !== false &&
          !!it.daem_fecha_vencimiento &&
          it.daem_fecha_vencimiento >= today &&
          it.daem_fecha_vencimiento <= in30,
        acreditacion_vencidas: (it) =>
          !!it.acreditacion &&
          it.is_active !== false &&
          !!it.acreditacion_fecha_vencimiento &&
          it.acreditacion_fecha_vencimiento < today,
        acreditacion_30d: (it) =>
          !!it.acreditacion &&
          it.is_active !== false &&
          !!it.acreditacion_fecha_vencimiento &&
          it.acreditacion_fecha_vencimiento >= today &&
          it.acreditacion_fecha_vencimiento <= in30,
        capacitaciones_vencidas: (it) =>
          it.habilitado !== false &&
          !!it.fecha_vencimiento &&
          it.fecha_vencimiento < today,
        capacitaciones_30d: (it) =>
          it.habilitado !== false &&
          !!it.fecha_vencimiento &&
          it.fecha_vencimiento >= today &&
          it.fecha_vencimiento <= in30,
      };
      const pred = presets[presetFilter];
      if (pred) base = base.filter(pred);
    }
    if (!term) return base;
    return base.filter((item) => {
      if (String(item.id || "").toLowerCase().includes(term)) return true;
      for (const f of resource.fields) {
        const v = item[f.key];
        if (v === null || v === undefined || v === "") continue;
        if (f.type === "ref" && f.refResource) {
          const list = refs[f.refResource] || [];
          const ref = list.find((r) => r.id === v);
          const label = ref ? String(ref[f.refLabelKey || "nombre"] || "") : "";
          if (label.toLowerCase().includes(term)) return true;
        } else if (
          f.type === "text" || f.type === "number" || f.type === "select"
        ) {
          if (String(v).toLowerCase().includes(term)) return true;
        }
      }
      // Also search snapshot fields commonly used (e.g., empresa_nombre)
      if (String(item.empresa_nombre || "").toLowerCase().includes(term)) return true;
      return false;
    });
  }, [items, search, refs, resource, presetFilter, assignedTodaySet]);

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
  const ACTIONS_WIDTH = extraRowActions ? 200 : 140;

  const renderCell = (item: any, field: FieldDef): string => {
    const v = item[field.key];
    if (v === null || v === undefined || v === "") return "—";
    if (field.type === "boolean") return v ? "✓" : "✗";
    if (field.type === "datetime") {
      return formatDateTime(v, tz);
    }
    if (field.type === "date") {
      // Stored as YYYY-MM-DD; render as DD/MM/YYYY without TZ conversion
      // to avoid shifting the operational date.
      const s = String(v).slice(0, 10);
      const parts = s.split("-");
      if (parts.length === 3) return `${parts[2]}/${parts[1]}/${parts[0]}`;
      return s;
    }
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
        <View style={styles.searchBox} testID={`crud-${resource.name}-search`}>
          <Search size={14} color={colors.text.muted} />
          <TextInput
            style={styles.searchInput}
            placeholder="Buscar…"
            placeholderTextColor={colors.text.muted}
            value={search}
            onChangeText={setSearch}
          />
          {search ? (
            <TouchableOpacity onPress={() => setSearch("")} hitSlop={8}>
              <X size={14} color={colors.text.muted} />
            </TouchableOpacity>
          ) : null}
        </View>
        <Text style={styles.count}>
          {search
            ? `${filteredItems.length} / ${items.length}`
            : `${items.length} registros`}
        </Text>
        {showEmpImportExport ? (
          <>
            <TouchableOpacity
              style={styles.secondaryBtn}
              onPress={handleExportEmpleados}
              testID="emp-export-btn"
            >
              <Download size={16} color={colors.text.primary} />
              <Text style={styles.secondaryText}>Exportar</Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={styles.secondaryBtn}
              onPress={handleDownloadTemplate}
              testID="emp-template-btn"
            >
              <FileSpreadsheet size={16} color={colors.text.primary} />
              <Text style={styles.secondaryText}>Plantilla</Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={styles.secondaryBtn}
              onPress={handlePickImportFile}
              disabled={importBusy}
              testID="emp-import-btn"
            >
              {importBusy ? (
                <ActivityIndicator size="small" color={colors.text.primary} />
              ) : (
                <Upload size={16} color={colors.text.primary} />
              )}
              <Text style={styles.secondaryText}>
                {importBusy ? "Importando…" : "Importar"}
              </Text>
            </TouchableOpacity>
            {Platform.OS === "web" ? (
              // Hidden native file input; only used on web for XLSX picking.
              // @ts-ignore - rendering a raw <input> on react-native-web.
              <input
                ref={fileInputRef}
                type="file"
                accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
                style={{ display: "none" }}
                onChange={(e: any) => {
                  const f = e.target.files?.[0];
                  if (f) handleImportFile(f);
                  // Reset so picking the same file twice still triggers onChange
                  e.target.value = "";
                }}
              />
            ) : null}
          </>
        ) : null}
        <TouchableOpacity
          ref={(n) => setTitleAttr(n, !canCreate ? "No tienes permiso para crear" : undefined)}
          style={[
            styles.addBtn,
            resource.noCreate && { display: "none" },
            !canCreate && { opacity: 0.45 },
          ]}
          onPress={() => {
            setEditing({});
            setShowForm(true);
          }}
          testID={`crud-${resource.name}-add`}
          disabled={resource.noCreate || !canCreate}
          accessibilityLabel={!canCreate ? "Sin permiso para crear" : "Nuevo"}
        >
          <Plus size={18} color={colors.bg.obsidian} />
          <Text style={styles.addText}>Nuevo</Text>
        </TouchableOpacity>
      </View>

      {error ? <Text style={styles.error}>{error}</Text> : null}
      {loading ? (
        <ActivityIndicator color={colors.tactical.telemetry} style={{ marginTop: spacing.lg }} />
      ) : filteredItems.length === 0 ? (
        <Text style={styles.empty}>
          {search
            ? `Sin resultados para "${search}".`
            : "Sin registros. Cree el primero con \"Nuevo\"."}
        </Text>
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
              {filteredItems.map((item, idx) => (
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
                    {extraRowActions ? extraRowActions(item) : null}
                    {resource.name === "puntos-control" && (
                      <TouchableOpacity
                        onPress={() => setQrPunto(item)}
                        style={styles.actionBtn}
                        testID={`crud-${resource.name}-qr-${item.id}`}
                      >
                        <QrCode size={16} color={colors.tactical.warning} />
                      </TouchableOpacity>
                    )}
                    <TouchableOpacity
                      ref={(n) => setTitleAttr(n, !canEdit ? "No tienes permiso para editar" : "Editar")}
                      onPress={() => {
                        setEditing(item);
                        setShowForm(true);
                      }}
                      style={[styles.actionBtn, !canEdit && { opacity: 0.35 }]}
                      testID={`crud-${resource.name}-edit-${item.id}`}
                      disabled={!canEdit}
                      accessibilityLabel={!canEdit ? "Sin permiso para editar" : "Editar"}
                    >
                      <Edit3 size={16} color={colors.tactical.telemetry} />
                    </TouchableOpacity>
                    <TouchableOpacity
                      ref={(n) => setTitleAttr(n, !canEdit ? "No tienes permiso para activar/desactivar" : "Activar / Desactivar")}
                      onPress={() => onToggle(item)}
                      style={[styles.actionBtn, !canEdit && { opacity: 0.35 }]}
                      testID={`crud-${resource.name}-toggle-${item.id}`}
                      disabled={!canEdit}
                      accessibilityLabel={!canEdit ? "Sin permiso para activar/desactivar" : "Activar / Desactivar"}
                    >
                      <Power
                        size={16}
                        color={
                          item.habilitado === false || item.is_active === false
                            ? colors.text.muted
                            : colors.tactical.safe
                        }
                      />
                    </TouchableOpacity>
                    <TouchableOpacity
                      ref={(n) => setTitleAttr(n, !canDelete ? "No tienes permiso para eliminar" : "Eliminar")}
                      onPress={() => onDelete(item)}
                      style={[styles.actionBtn, !canDelete && { opacity: 0.35 }]}
                      testID={`crud-${resource.name}-delete-${item.id}`}
                      disabled={!canDelete}
                      accessibilityLabel={!canDelete ? "Sin permiso para eliminar" : "Eliminar"}
                    >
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

      {/* Confirmation modal — delete & enable/disable */}
      <Modal
        visible={confirm !== null}
        transparent
        animationType="fade"
        onRequestClose={() => !confirmBusy && setConfirm(null)}
      >
        <View style={styles.modalOverlay}>
          {confirm && (
            <View
              style={[
                styles.confirmCard,
                confirm.type === "delete"
                  ? { borderColor: colors.tactical.panic }
                  : confirm.item.habilitado === false
                  ? { borderColor: colors.tactical.safe }
                  : { borderColor: colors.tactical.warning },
              ]}
            >
              <View
                style={[
                  styles.confirmIcon,
                  confirm.type === "delete"
                    ? { backgroundColor: colors.tactical.panic + "20", borderColor: colors.tactical.panic }
                    : confirm.item.habilitado === false
                    ? { backgroundColor: colors.tactical.safe + "20", borderColor: colors.tactical.safe }
                    : { backgroundColor: colors.tactical.warning + "20", borderColor: colors.tactical.warning },
                ]}
              >
                {confirm.type === "delete" ? (
                  <Trash2 size={32} color={colors.tactical.panic} />
                ) : confirm.item.habilitado === false ? (
                  <Power size={32} color={colors.tactical.safe} />
                ) : (
                  <AlertTriangle size={32} color={colors.tactical.warning} />
                )}
              </View>
              <Text style={styles.confirmTitle}>
                {confirm.type === "delete"
                  ? "¿Eliminar registro?"
                  : confirm.item.habilitado === false
                  ? "¿Habilitar este registro?"
                  : "¿Deshabilitar este registro?"}
              </Text>
              <Text style={styles.confirmName} numberOfLines={2}>
                {confirm.item.nombre || confirm.item.descripcion || confirm.item.codigo_empleado || confirm.item.id}
              </Text>
              <Text style={styles.confirmBody}>
                {confirm.type === "delete"
                  ? "Esta acción marcará el registro como eliminado. Podrá ser restaurado por un super administrador."
                  : confirm.item.habilitado === false
                  ? "El registro volverá a estar disponible para asignaciones y operaciones."
                  : "El registro quedará oculto en listas operativas hasta que vuelva a habilitarlo."}
              </Text>
              <View style={styles.confirmActions}>
                <TouchableOpacity
                  style={[styles.confirmBtn, styles.confirmCancel]}
                  onPress={() => setConfirm(null)}
                  disabled={confirmBusy}
                  testID="confirm-cancel"
                >
                  <Text style={styles.confirmCancelText}>CANCELAR</Text>
                </TouchableOpacity>
                <TouchableOpacity
                  style={[
                    styles.confirmBtn,
                    confirm.type === "delete"
                      ? { backgroundColor: colors.tactical.panic }
                      : confirm.item.habilitado === false
                      ? { backgroundColor: colors.tactical.safe }
                      : { backgroundColor: colors.tactical.warning },
                    confirmBusy && { opacity: 0.6 },
                  ]}
                  onPress={runConfirm}
                  disabled={confirmBusy}
                  testID="confirm-accept"
                >
                  {confirmBusy ? (
                    <ActivityIndicator color={colors.bg.obsidian} />
                  ) : (
                    <Text style={styles.confirmAcceptText}>
                      {confirm.type === "delete"
                        ? "SÍ, ELIMINAR"
                        : confirm.item.habilitado === false
                        ? "SÍ, HABILITAR"
                        : "SÍ, DESHABILITAR"}
                    </Text>
                  )}
                </TouchableOpacity>
              </View>
            </View>
          )}
        </View>
      </Modal>

      {/* QR preview & print modal — only used by puntos-control */}
      {resource.name === "puntos-control" && (
        <PuntoControlQRModal
          visible={!!qrPunto}
          punto={qrPunto}
          clientes={refs.clientes}
          objetivos={refs.objetivos}
          empresa={empresa}
          onClose={() => setQrPunto(null)}
        />
      )}

      {/* Empleados import result modal */}
      <Modal visible={!!importResult} transparent animationType="fade" onRequestClose={() => setImportResult(null)}>
        <View style={styles.modalOverlay}>
          <View style={[styles.modalCard, { maxWidth: 560, width: "92%" }]}>
            <View style={styles.modalHeader}>
              <Text style={styles.modalTitle}>Resumen de importación</Text>
              <TouchableOpacity onPress={() => setImportResult(null)} hitSlop={10}>
                <X size={20} color={colors.text.primary} />
              </TouchableOpacity>
            </View>
            <ScrollView style={{ maxHeight: 480 }}>
              <View style={styles.importSummaryRow}>
                <View style={[styles.importBadge, { backgroundColor: "rgba(46,204,113,0.18)" }]}>
                  <Text style={[styles.importBadgeNum, { color: "#2ECC71" }]}>{importResult?.created ?? 0}</Text>
                  <Text style={styles.importBadgeLabel}>Creados</Text>
                </View>
                <View style={[styles.importBadge, { backgroundColor: "rgba(241,196,15,0.18)" }]}>
                  <Text style={[styles.importBadgeNum, { color: "#F1C40F" }]}>{importResult?.skipped ?? 0}</Text>
                  <Text style={styles.importBadgeLabel}>Omitidos</Text>
                </View>
              </View>

              {importResult?.pins && importResult.pins.length > 0 ? (
                <View style={styles.importSection}>
                  <Text style={styles.importSectionTitle}>PINs generados (Oficiales)</Text>
                  <Text style={styles.importHint}>
                    Anote estos PINs — no se vuelven a mostrar luego de cerrar este aviso.
                  </Text>
                  {importResult.pins.map((p) => (
                    <View key={p.codigo} style={styles.importErrorRow}>
                      <Text style={styles.importErrorMsg}>{p.codigo} · {p.nombre}</Text>
                      <Text style={[styles.importErrorMsg, { color: colors.tactical.telemetry, fontWeight: "700" }]}>PIN {p.pin}</Text>
                    </View>
                  ))}
                </View>
              ) : null}

              {importResult?.errors && importResult.errors.length > 0 ? (
                <View style={styles.importSection}>
                  <Text style={styles.importSectionTitle}>Filas omitidas</Text>
                  {importResult.errors.map((e, i) => (
                    <View key={i} style={styles.importErrorRow}>
                      <Text style={styles.importErrorMsg}>
                        Fila {e.row}{e.codigo ? ` · ${e.codigo}` : ""}: {e.message}
                      </Text>
                    </View>
                  ))}
                </View>
              ) : null}
            </ScrollView>
            <View style={styles.modalActions}>
              <TouchableOpacity style={styles.addBtn} onPress={() => setImportResult(null)}>
                <Text style={styles.addText}>Cerrar</Text>
              </TouchableOpacity>
            </View>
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
  const isEditing = !!initial?.id;
  const formFields = resource.fields.filter(
    (f) => !f.listOnly && !(f.createOnly && isEditing),
  );
  const [data, setData] = useState<Record<string, any>>(() => ({ ...initial }));
  const [submitting, setSubmitting] = useState(false);

  const submit = async () => {
    setSubmitting(true);
    await onSubmit(data);
    setSubmitting(false);
  };

  // Cascade-clear: when a parent field with dependent ref children changes,
  // wipe any descendant `ref` value that is no longer valid for the new
  // parent (avoids submitting stale FK ids like a puesto from another objetivo).
  const setField = (k: string, v: any) => {
    setData((d) => {
      const next = { ...d, [k]: v };
      for (const f of resource.fields) {
        if (f.type === "ref" && f.filterBy?.source === k && next[f.key]) {
          // Decide whether the existing value still belongs to the new parent.
          const list = refs[f.refResource || ""] || [];
          const cur = list.find((r) => r.id === next[f.key]);
          if (!cur || cur[f.filterBy.refKey] !== v) next[f.key] = null;
        }
      }
      return next;
    });
  };

  return (
    <View>
      <View style={styles.modalHeader}>
        <Text style={styles.modalTitle}>
          {initial?.id ? "Editar" : "Nuevo"} · {
            resource.singular
              ?? (resource.label.endsWith("iones")
                  ? resource.label.replace(/iones$/, "ión")
                  : resource.label.endsWith("s")
                    ? resource.label.slice(0, -1)
                    : resource.label)
          }
        </Text>
        <TouchableOpacity onPress={onCancel}>
          <X size={20} color={colors.text.secondary} />
        </TouchableOpacity>
      </View>

      <ScrollView style={{ maxHeight: 520 }} contentContainerStyle={{ paddingVertical: spacing.sm }}>
        {formFields.map((f) => {
          // Honor conditional visibility (e.g. DAEM master toggle gating its
          // photo / dates fields).
          if (f.showWhen) {
            const dep = data[f.showWhen.key];
            // `equals`: render only when dep matches the value (default).
            // `notEquals`: render only when dep does NOT match.
            if (f.showWhen.equals !== undefined && dep !== f.showWhen.equals) return null;
            if (f.showWhen.notEquals !== undefined && dep === f.showWhen.notEquals) return null;
          }
          return (
            <FormField key={f.key} field={f} value={data[f.key]} onChange={(v) => setField(f.key, v)} refs={refs} data={data} />
          );
        })}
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
  data,
}: {
  field: FieldDef;
  value: any;
  onChange: (v: any) => void;
  refs: Record<string, any[]>;
  data?: Record<string, any>;
}) {
  const { user } = useAuth();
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
          {field.options
            // Hide role options flagged `superAdminOnly: true` unless the
            // currently-logged-in user is a super_admin. Prevents a
            // tenant admin from creating super_admins from the empleados
            // form. Server-side validation should still enforce this.
            .filter((opt: any) => !opt.superAdminOnly || user?.role === "super_admin")
            .map((opt) => (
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
        <SearchableRefSelect
          value={value}
          options={
            field.filterBy
              ? (refs[field.refResource] || []).filter((r) => {
                  // Cascade-filter: only include refs whose `refKey` matches
                  // the value currently held by the source field.
                  const src = (data || {})[field.filterBy!.source];
                  if (!src) return false; // no parent → no options
                  return r[field.filterBy!.refKey] === src;
                })
              : refs[field.refResource] || []
          }
          labelKey={field.refLabelKey || "nombre"}
          placeholder={
            field.filterBy && !((data || {})[field.filterBy.source])
              ? `Seleccione primero ${field.filterBy.source.replace(/_id$/, "")}…`
              : `Buscar ${field.label.toLowerCase()}…`
          }
          testID={`form-${field.key}`}
          onChange={onChange}
        />
      ) : field.type === "image" ? (
        <ImagePickerField value={value} onChange={onChange} label={field.label} />
      ) : field.type === "datetime" ? (
        <DateTimePickerField value={value} onChange={onChange} mode="datetime" placeholder={field.placeholder} />
      ) : field.type === "date" ? (
        <DateTimePickerField value={value} onChange={onChange} mode="date" placeholder={field.placeholder} />
      ) : field.type === "timezone" ? (
        <TimezoneSelectField value={value} onChange={onChange} />
      ) : field.type === "time" ? (
        // Web: native HTML time picker with seconds support (step=1).
        // Native fallback: plain text input HH:MM:SS.
        Platform.OS === "web" ? (
          React.createElement("input", {
            type: "time",
            step: 1, // enable seconds
            value: value || "",
            onChange: (e: any) => onChange(e.target.value),
            style: {
              background: colors.bg.obsidian,
              color: colors.text.primary,
              border: `1px solid ${colors.surface.border}`,
              borderRadius: 6,
              padding: "12px 14px",
              fontSize: 14,
              lineHeight: "20px",
              fontFamily: "inherit",
              outline: "none",
              colorScheme: "dark",
              width: "100%",
              boxSizing: "border-box",
              minHeight: 44,
            },
          })
        ) : (
          <TextInput
            style={styles.input}
            value={value == null ? "" : String(value)}
            onChangeText={onChange}
            placeholder="HH:MM:SS"
            placeholderTextColor={colors.text.muted}
          />
        )
      ) : (
        <TextInput
          style={styles.input}
          value={value == null ? "" : String(value)}
          onChangeText={(t) => onChange(field.maxLength ? t.slice(0, field.maxLength) : t)}
          placeholder={field.placeholder || ""}
          placeholderTextColor={colors.text.muted}
          maxLength={field.maxLength}
          // Password fields: mask input and disable suggestions/autofill from
          // bleeding the value (especially the previous admin's password) into
          // a new-tenant form. `new-password` autocomplete hint also tells
          // browsers not to autofill an existing password.
          secureTextEntry={field.type === "password"}
          autoComplete={field.type === "password" ? "new-password" : undefined}
          textContentType={field.type === "password" ? "newPassword" : undefined}
          autoCapitalize={field.type === "password" ? "none" : undefined}
          autoCorrect={field.type === "password" ? false : undefined}
          testID={`form-${field.key}`}
        />
      )}
      {field.help ? <Text style={styles.fieldHelp}>{field.help}</Text> : null}
    </View>
  );
}

// ============== SearchableRefSelect ==============
// A searchable dropdown menu for "ref" fields (clientes, cargos, empleados, objetivos…).
// Cross-platform: opens a modal with a search input that filters options live as you type.
function SearchableRefSelect({
  value,
  options,
  labelKey,
  placeholder,
  testID,
  onChange,
}: {
  value: any;
  options: any[];
  labelKey: string;
  placeholder?: string;
  testID?: string;
  onChange: (v: any) => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");

  const selected = useMemo(
    () => options.find((o) => o.id === value),
    [options, value],
  );

  // Filter active options (don't show disabled records unless already selected)
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return options
      .filter((o) => {
        // include selected even if disabled, so user can see/keep current value
        if (o.id === value) return true;
        if (o.habilitado === false || o.is_active === false) return false;
        if (!q) return true;
        const label = String(o[labelKey] ?? "").toLowerCase();
        const codigo = String(o.codigo_empleado ?? o.codigo ?? o.ruc ?? "").toLowerCase();
        return label.includes(q) || codigo.includes(q);
      })
      // selected first, then alphabetical
      .sort((a, b) => {
        if (a.id === value) return -1;
        if (b.id === value) return 1;
        return String(a[labelKey] ?? "").localeCompare(String(b[labelKey] ?? ""));
      });
  }, [options, query, labelKey, value]);

  const openModal = () => {
    setQuery("");
    setOpen(true);
  };

  return (
    <View>
      <TouchableOpacity
        style={refSelectStyles.trigger}
        onPress={openModal}
        testID={testID}
        activeOpacity={0.7}
      >
        <Text
          style={[
            refSelectStyles.triggerText,
            !selected && refSelectStyles.triggerPlaceholder,
          ]}
          numberOfLines={1}
        >
          {selected ? selected[labelKey] : placeholder || "Seleccionar…"}
        </Text>
        <ChevronDown size={16} color={colors.text.muted} />
      </TouchableOpacity>

      <Modal
        visible={open}
        transparent
        animationType="fade"
        onRequestClose={() => setOpen(false)}
      >
        <View style={refSelectStyles.overlay}>
          {/* Backdrop sibling - clicking it closes the modal.
              Placed BEHIND the card so clicks inside the card don't bubble to it.
              This fixes the issue on react-native-web where TouchableOpacity
              nesting caused the modal to close when clicking the search input. */}
          <Pressable
            style={StyleSheet.absoluteFill}
            onPress={() => setOpen(false)}
          />
          <View style={refSelectStyles.card}>
            <View style={refSelectStyles.searchRow}>
              <Search size={16} color={colors.text.muted} />
              <TextInput
                style={refSelectStyles.searchInput}
                value={query}
                onChangeText={setQuery}
                placeholder={placeholder || "Buscar…"}
                placeholderTextColor={colors.text.muted}
                autoFocus
                testID={`${testID}-search`}
              />
              {query.length > 0 && (
                <TouchableOpacity onPress={() => setQuery("")} hitSlop={8}>
                  <X size={16} color={colors.text.muted} />
                </TouchableOpacity>
              )}
            </View>

            <Text style={refSelectStyles.count}>
              {filtered.length} {filtered.length === 1 ? "resultado" : "resultados"}
            </Text>

            <ScrollView
              style={{ maxHeight: 320 }}
              keyboardShouldPersistTaps="handled"
            >
              {/* Clear selection option */}
              <TouchableOpacity
                style={[refSelectStyles.opt, !value && refSelectStyles.optActive]}
                onPress={() => {
                  onChange("");
                  setOpen(false);
                }}
              >
                <Text style={refSelectStyles.optDim}>— Sin selección —</Text>
                {!value && <Check size={16} color={colors.tactical.telemetry} />}
              </TouchableOpacity>

              {filtered.length === 0 ? (
                <Text style={refSelectStyles.empty}>Sin coincidencias</Text>
              ) : (
                filtered.map((opt) => {
                  const isSelected = opt.id === value;
                  const disabled = opt.habilitado === false || opt.is_active === false;
                  return (
                    <TouchableOpacity
                      key={opt.id}
                      style={[
                        refSelectStyles.opt,
                        isSelected && refSelectStyles.optActive,
                      ]}
                      onPress={() => {
                        onChange(opt.id);
                        setOpen(false);
                      }}
                      testID={`${testID}-opt-${opt.id}`}
                    >
                      <View style={{ flex: 1 }}>
                        <Text
                          style={[
                            refSelectStyles.optText,
                            isSelected && refSelectStyles.optTextActive,
                            disabled && { color: colors.text.muted },
                          ]}
                          numberOfLines={1}
                        >
                          {opt[labelKey]}
                          {disabled ? "  (deshabilitado)" : ""}
                        </Text>
                        {(opt.codigo_empleado || opt.codigo || opt.ruc) && (
                          <Text style={refSelectStyles.optMeta} numberOfLines={1}>
                            {opt.codigo_empleado || opt.codigo || opt.ruc}
                          </Text>
                        )}
                      </View>
                      {isSelected && (
                        <Check size={16} color={colors.tactical.telemetry} />
                      )}
                    </TouchableOpacity>
                  );
                })
              )}
            </ScrollView>
          </View>
        </View>
      </Modal>
    </View>
  );
}

const refSelectStyles: any = createThemedStyles(() => StyleSheet.create({
  trigger: {
    flexDirection: "row",
    alignItems: "center",
    backgroundColor: colors.bg.obsidian,
    borderWidth: 1,
    borderColor: colors.surface.border,
    borderRadius: radius.sm,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.sm,
    minHeight: 40,
    gap: spacing.xs,
  },
  triggerText: {
    flex: 1,
    color: colors.text.primary,
    fontSize: 14,
  },
  triggerPlaceholder: {
    color: colors.text.muted,
  },
  overlay: {
    flex: 1,
    backgroundColor: "rgba(0,0,0,0.55)",
    alignItems: "center",
    justifyContent: "center",
    padding: spacing.lg,
  },
  card: {
    width: "100%",
    maxWidth: 480,
    backgroundColor: colors.surface.card,
    borderWidth: 1,
    borderColor: colors.surface.border,
    borderRadius: radius.lg,
    padding: spacing.md,
    gap: spacing.sm,
  },
  searchRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
    backgroundColor: colors.bg.obsidian,
    borderWidth: 1,
    borderColor: colors.surface.border,
    borderRadius: radius.sm,
    paddingHorizontal: spacing.sm,
    paddingVertical: 4,
  },
  searchInput: {
    flex: 1,
    color: colors.text.primary,
    fontSize: 14,
    paddingVertical: spacing.sm,
    ...(Platform.OS === "web" ? ({ outlineStyle: "none" } as any) : {}),
  },
  count: {
    color: colors.text.muted,
    fontSize: 11,
    letterSpacing: 0.5,
    paddingHorizontal: spacing.xs,
  },
  opt: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: 10,
    borderRadius: radius.sm,
    borderWidth: 1,
    borderColor: "transparent",
  },
  optActive: {
    borderColor: colors.tactical.telemetry,
    backgroundColor: colors.tactical.telemetry + "15",
  },
  optText: {
    color: colors.text.primary,
    fontSize: 13,
    fontWeight: "600",
  },
  optTextActive: {
    color: colors.tactical.telemetry,
    fontWeight: "800",
  },
  optDim: {
    flex: 1,
    color: colors.text.muted,
    fontSize: 13,
    fontStyle: "italic",
  },
  optMeta: {
    color: colors.text.muted,
    fontSize: 11,
    marginTop: 2,
  },
  empty: {
    color: colors.text.muted,
    textAlign: "center",
    paddingVertical: spacing.lg,
    fontStyle: "italic",
  },
}));

function ImagePickerField({ value, onChange, label }: { value: string | null; onChange: (v: string | null) => void; label: string }) {
  const [busy, setBusy] = useState(false);
  const pickFromLibrary = async () => {
    setBusy(true);
    try {
      const perm = await ImagePicker.requestMediaLibraryPermissionsAsync();
      if (!perm.granted) {
        Alert.alert("Permiso requerido", "Habilite el acceso a fotos para seleccionar una imagen.");
        return;
      }
      const res = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ImagePicker.MediaTypeOptions.Images,
        allowsEditing: true,
        aspect: [1, 1],
        quality: 0.7,
        base64: true,
      });
      if (!res.canceled && res.assets?.[0]?.base64) {
        // Resize before storing so the form payload stays small.
        // Profile preset (≤512 px, 70% JPEG) is sized for the thumbnail
        // and detail-zoom use cases in CrudPanel.
        const out = await resizeBase64(res.assets[0].base64, "profile");
        onChange(out);
      }
    } finally {
      setBusy(false);
    }
  };
  const takePhoto = async () => {
    setBusy(true);
    try {
      const perm = await ImagePicker.requestCameraPermissionsAsync();
      if (!perm.granted) {
        Alert.alert("Permiso requerido", "Habilite el acceso a la cámara para tomar una foto.");
        return;
      }
      const res = await ImagePicker.launchCameraAsync({
        allowsEditing: true,
        aspect: [1, 1],
        quality: 0.7,
        base64: true,
      });
      if (!res.canceled && res.assets?.[0]?.base64) {
        const out = await resizeBase64(res.assets[0].base64, "profile");
        onChange(out);
      }
    } finally {
      setBusy(false);
    }
  };
  return (
    <View style={imgPickerStyles.container}>
      <View style={imgPickerStyles.preview}>
        {value ? (
          <Image source={{ uri: value }} style={imgPickerStyles.thumb} resizeMode="cover" />
        ) : (
          <View style={imgPickerStyles.placeholder}>
            <ImageIcon size={28} color={colors.text.muted} />
          </View>
        )}
      </View>
      <View style={imgPickerStyles.actions}>
        <TouchableOpacity style={imgPickerStyles.btn} onPress={pickFromLibrary} disabled={busy}>
          <FolderOpen size={14} color={colors.text.primary} />
          <Text style={imgPickerStyles.btnText}>Galería</Text>
        </TouchableOpacity>
        {Platform.OS !== "web" && (
          <TouchableOpacity style={imgPickerStyles.btn} onPress={takePhoto} disabled={busy}>
            <Camera size={14} color={colors.text.primary} />
            <Text style={imgPickerStyles.btnText}>Cámara</Text>
          </TouchableOpacity>
        )}
        {value && (
          <TouchableOpacity style={[imgPickerStyles.btn, imgPickerStyles.btnDanger]} onPress={() => onChange(null)} disabled={busy}>
            <X size={14} color={colors.tactical.panic} />
            <Text style={[imgPickerStyles.btnText, { color: colors.tactical.panic }]}>Quitar</Text>
          </TouchableOpacity>
        )}
        {busy && <ActivityIndicator size="small" color={colors.tactical.telemetry} />}
      </View>
    </View>
  );
}


// ============== DateTimePickerField (web: input, native: modal picker) ==============
export function DateTimePickerField({
  value, onChange, mode = "datetime", placeholder,
}: { value: string | null; onChange: (v: string | null) => void; mode?: "date" | "datetime"; placeholder?: string }) {
  const { empresa } = useAuth();
  const tz = empresa?.timezone || null;
  const [showPicker, setShowPicker] = useState(false);

  // Parse incoming value (ISO 8601 with or without time, or YYYY-MM-DD)
  const asDate = (): Date => {
    if (!value) return new Date();
    try {
      // Pure date YYYY-MM-DD must be created in LOCAL time to avoid the
      // UTC midnight → previous-day shift in negative timezones.
      if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
        const [y, m, dd] = value.split("-").map(Number);
        return new Date(y, m - 1, dd);
      }
      const d = new Date(value);
      return isNaN(d.getTime()) ? new Date() : d;
    } catch { return new Date(); }
  };

  const pretty = value
    ? mode === "datetime"
      ? formatDateTime(value, tz, {
          day: "2-digit", month: "2-digit", year: "numeric",
          hour: "2-digit", minute: "2-digit", hour12: false,
        })
      : String(value).slice(0, 10)
    : "";

  if (Platform.OS === "web") {
    return (
      <View>
        {/* @ts-ignore — native HTML input on web */}
        <input
          type={mode === "date" ? "date" : "datetime-local"}
          value={value ? toTenantInputValue(value, mode === "date", tz) : ""}
          onChange={(e: any) => {
            const v = e.target.value;
            if (!v) return onChange(null);
            // For pure date, pass as-is.
            // For datetime: treat input value as TENANT-local wall clock and
            // convert to UTC ISO using the tenant timezone.
            const iso = mode === "date" ? v : tenantWallClockToUtcIso(v, tz);
            onChange(iso);
          }}
          style={{
            backgroundColor: colors.surface.card,
            color: colors.text.primary,
            border: `1px solid ${colors.surface.border}`,
            borderRadius: radius.sm,
            padding: 8,
            fontSize: 14,
            fontFamily: "inherit",
            outline: "none",
          } as any}
        />
      </View>
    );
  }

  // Native: tap to open picker modal
  const Picker = require("@react-native-community/datetimepicker").default;
  return (
    <View>
      <TouchableOpacity style={styles.input} onPress={() => setShowPicker(true)}>
        <Text style={{ color: value ? colors.text.primary : colors.text.muted, fontSize: 14 }}>
          {pretty || placeholder || (mode === "date" ? "Seleccionar fecha" : "Seleccionar fecha y hora")}
        </Text>
      </TouchableOpacity>
      {showPicker && (
        <Picker
          value={asDate()}
          mode={mode === "date" ? "date" : "datetime"}
          display={Platform.OS === "ios" ? "spinner" : "default"}
          onChange={(_e: any, d?: Date) => {
            setShowPicker(false);
            if (d) onChange(d.toISOString());
          }}
        />
      )}
    </View>
  );
}

function toLocalInputValue(iso: string, dateOnly: boolean): string {
  try {
    // If value is already a pure date (YYYY-MM-DD) or starts with a date,
    // honour it as-is to avoid the UTC→local off-by-one bug (a "2026-05-23"
    // gets parsed as UTC midnight, then shifted backwards in negative TZ).
    if (dateOnly && typeof iso === "string") {
      const m = iso.match(/^(\d{4}-\d{2}-\d{2})/);
      if (m) return m[1];
    }
    const d = new Date(iso);
    if (isNaN(d.getTime())) return "";
    const pad = (n: number) => String(n).padStart(2, "0");
    const ymd = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    if (dateOnly) return ymd;
    return `${ymd}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  } catch { return ""; }
}

// ----- Tenant-timezone aware helpers (for datetime-local inputs) -----
// Returns the wall-clock value (YYYY-MM-DDTHH:mm) that an HTML
// datetime-local input should display so it shows the TENANT's local time,
// regardless of the browser timezone.
function toTenantInputValue(iso: string, dateOnly: boolean, tz: string | null): string {
  if (!tz) return toLocalInputValue(iso, dateOnly);
  try {
    // Pure date strings: respect as-is.
    if (dateOnly && typeof iso === "string") {
      const m = iso.match(/^(\d{4}-\d{2}-\d{2})/);
      if (m) return m[1];
    }
    // CRITICAL: backend sends naive UTC strings (no "Z"). Without normalization
    // `new Date()` parses them as browser-local, causing wrong wall-clock.
    const d = new Date(normalizeIsoToUtc(iso));
    if (isNaN(d.getTime())) return "";
    const fmt = new Intl.DateTimeFormat("en-CA", {
      timeZone: tz,
      year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", hour12: false,
    });
    const parts = fmt.formatToParts(d);
    const get = (t: string) => parts.find((p) => p.type === t)?.value || "00";
    // en-CA returns hour "24" instead of "00" for midnight in some browsers.
    const hh = get("hour") === "24" ? "00" : get("hour");
    const ymd = `${get("year")}-${get("month")}-${get("day")}`;
    if (dateOnly) return ymd;
    return `${ymd}T${hh}:${get("minute")}`;
  } catch { return toLocalInputValue(iso, dateOnly); }
}

// Convert a wall-clock string (YYYY-MM-DDTHH:mm) interpreted in `tz`
// into a UTC ISO instant. The trick: pretend the wall clock is UTC to get a
// candidate, measure how that candidate looks in `tz`, then correct by the
// delta. This is DST-safe for one round of adjustment (sufficient for all
// non-Lord-Howe zones).
function tenantWallClockToUtcIso(wall: string, tz: string | null): string {
  if (!tz) return new Date(wall).toISOString();
  try {
    const normalized = wall.length === 16 ? wall + ":00" : wall;
    // 1) Treat `wall` as if it were UTC → candidate UTC instant.
    const candidateUtcMs = Date.parse(normalized + "Z");
    if (isNaN(candidateUtcMs)) return new Date(wall).toISOString();
    // 2) Read that instant back through `tz`.
    const fmt = new Intl.DateTimeFormat("en-CA", {
      timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
    });
    const parts = fmt.formatToParts(new Date(candidateUtcMs));
    const get = (t: string) => parts.find((p) => p.type === t)?.value || "00";
    const hh = get("hour") === "24" ? "00" : get("hour");
    const tzWall = `${get("year")}-${get("month")}-${get("day")}T${hh}:${get("minute")}:${get("second")}Z`;
    const tzWallMs = Date.parse(tzWall);
    if (isNaN(tzWallMs)) return new Date(candidateUtcMs).toISOString();
    // 3) Delta is the tz offset. Apply it to candidate → real UTC instant.
    const offsetMs = candidateUtcMs - tzWallMs;
    return new Date(candidateUtcMs + offsetMs).toISOString();
  } catch { return new Date(wall).toISOString(); }
}

// ============== TimezoneSelectField ==============
function TimezoneSelectField({ value, onChange }: { value: string | null; onChange: (v: string) => void }) {
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<string[]>([]);
  useEffect(() => {
    (async () => {
      const r = await api.timezones();
      if (r.ok) setItems(r.data.items);
    })();
  }, []);
  const filtered = items;
  return (
    <View>
      <TouchableOpacity style={styles.input} onPress={() => setOpen(true)}>
        <Text style={{ color: value ? colors.text.primary : colors.text.muted, fontSize: 14 }}>
          {value || "America/Panama"}
        </Text>
      </TouchableOpacity>
      <Modal visible={open} transparent animationType="fade" onRequestClose={() => setOpen(false)}>
        <TouchableOpacity activeOpacity={1} style={tzStyles.overlay} onPress={() => setOpen(false)}>
          <View style={tzStyles.card} onStartShouldSetResponder={() => true}>
            <Text style={tzStyles.title}>Selecciona zona horaria</Text>
            <ScrollView style={{ maxHeight: 360 }}>
              {filtered.map((tz) => (
                <TouchableOpacity
                  key={tz}
                  style={[tzStyles.opt, value === tz && tzStyles.optActive]}
                  onPress={() => { onChange(tz); setOpen(false); }}
                >
                  <Text style={[tzStyles.optText, value === tz && tzStyles.optTextActive]}>{tz}</Text>
                </TouchableOpacity>
              ))}
            </ScrollView>
          </View>
        </TouchableOpacity>
      </Modal>
    </View>
  );
}

const tzStyles: any = createThemedStyles(() => StyleSheet.create({
  overlay: { flex: 1, backgroundColor: "rgba(0,0,0,0.55)", alignItems: "center", justifyContent: "center", padding: spacing.lg },
  card: { width: "100%", maxWidth: 480, backgroundColor: colors.surface.card, borderWidth: 1, borderColor: colors.surface.border, borderRadius: radius.lg, padding: spacing.md, gap: spacing.sm },
  title: { color: colors.text.primary, fontSize: 15, fontWeight: "800", marginBottom: spacing.xs },
  opt: { paddingHorizontal: spacing.md, paddingVertical: 10, borderRadius: radius.sm, borderWidth: 1, borderColor: "transparent" },
  optActive: { borderColor: colors.tactical.telemetry, backgroundColor: colors.tactical.telemetry + "15" },
  optText: { color: colors.text.primary, fontSize: 13, fontWeight: "600" },
  optTextActive: { color: colors.tactical.telemetry, fontWeight: "800" },
}));

const imgPickerStyles = StyleSheet.create({
  container: { flexDirection: "row", gap: spacing.md, alignItems: "center" },
  preview: {
    width: 88,
    height: 88,
    borderRadius: radius.md,
    backgroundColor: colors.bg.charcoal,
    borderWidth: 1,
    borderColor: colors.surface.border,
    overflow: "hidden",
    alignItems: "center",
    justifyContent: "center",
  },
  thumb: { width: "100%", height: "100%" },
  placeholder: { alignItems: "center", justifyContent: "center" },
  actions: { flex: 1, flexDirection: "row", flexWrap: "wrap", gap: 6, alignItems: "center" },
  btn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: spacing.md,
    paddingVertical: 7,
    borderRadius: radius.sm,
    backgroundColor: colors.surface.card,
    borderWidth: 1,
    borderColor: colors.surface.border,
  },
  btnDanger: { borderColor: colors.tactical.panic + "55" },
  btnText: { color: colors.text.primary, fontSize: 12, fontWeight: "700" },
});

const styles: any = createThemedStyles(() => StyleSheet.create({
  container: { flex: 1, padding: spacing.md },
  toolbar: { flexDirection: "row", alignItems: "center", gap: spacing.sm, marginBottom: spacing.md },
  title: { ...typography.h2, color: colors.text.primary },
  searchBox: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
    maxWidth: 380,
    minWidth: 180,
    backgroundColor: colors.surface.card,
    borderWidth: 1,
    borderColor: colors.surface.border,
    borderRadius: radius.md,
    paddingHorizontal: spacing.sm,
    paddingVertical: 6,
    marginLeft: spacing.sm,
  },
  searchInput: {
    flex: 1,
    color: colors.text.primary,
    fontSize: 13,
    paddingVertical: 2,
    outlineStyle: "none" as any,
  },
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
  secondaryBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    backgroundColor: colors.surface.elevated,
    borderWidth: 1,
    borderColor: colors.surface.border,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderRadius: radius.md,
    marginRight: spacing.sm,
  },
  secondaryText: { color: colors.text.primary, fontWeight: "600", fontSize: 13 },
  // Empleados import result modal
  importSummaryRow: { flexDirection: "row", gap: spacing.md, marginVertical: spacing.md },
  importBadge: {
    flex: 1, alignItems: "center", paddingVertical: spacing.md,
    borderRadius: radius.md,
  },
  importBadgeNum: { fontSize: 28, fontWeight: "800" },
  importBadgeLabel: { color: colors.text.secondary, fontSize: 12, marginTop: 2, textTransform: "uppercase", letterSpacing: 1 },
  importSection: {
    marginTop: spacing.md, paddingTop: spacing.sm,
    borderTopWidth: 1, borderTopColor: colors.surface.border,
  },
  importSectionTitle: { ...typography.h3, color: colors.text.primary, marginBottom: spacing.xs, fontSize: 14 },
  importHint: { color: colors.text.muted, fontSize: 12, marginBottom: spacing.sm },
  importErrorRow: {
    flexDirection: "row", justifyContent: "space-between", alignItems: "center",
    paddingVertical: 6, borderBottomWidth: 1, borderBottomColor: "rgba(255,255,255,0.05)",
    gap: spacing.sm,
  },
  importErrorMsg: { color: colors.text.secondary, fontSize: 12, flexShrink: 1 },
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
  fieldHelp: { color: colors.text.muted, fontSize: 11, marginTop: 4 },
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
  // ---- Confirm modal ----
  confirmCard: {
    width: "100%",
    maxWidth: 420,
    backgroundColor: colors.surface.card,
    borderRadius: radius.lg,
    borderWidth: 2,
    padding: spacing.lg,
    alignItems: "center",
    gap: spacing.sm,
  },
  confirmIcon: {
    width: 72,
    height: 72,
    borderRadius: 36,
    alignItems: "center",
    justifyContent: "center",
    borderWidth: 2,
    marginBottom: spacing.xs,
  },
  confirmTitle: {
    color: colors.text.primary,
    fontSize: 19,
    fontWeight: "800",
    textAlign: "center",
    letterSpacing: 0.2,
  },
  confirmName: {
    color: colors.tactical.telemetry,
    fontSize: 14,
    fontWeight: "700",
    textAlign: "center",
    paddingHorizontal: spacing.md,
  },
  confirmBody: {
    color: colors.text.secondary,
    fontSize: 13,
    lineHeight: 18,
    textAlign: "center",
    marginBottom: spacing.sm,
  },
  confirmActions: {
    flexDirection: "row",
    gap: spacing.sm,
    width: "100%",
  },
  confirmBtn: {
    flex: 1,
    minHeight: 48,
    borderRadius: radius.md,
    alignItems: "center",
    justifyContent: "center",
  },
  confirmCancel: {
    backgroundColor: "transparent",
    borderWidth: 1,
    borderColor: colors.surface.border,
  },
  confirmCancelText: {
    color: colors.text.secondary,
    fontSize: 13,
    fontWeight: "700",
    letterSpacing: 1.2,
  },
  confirmAcceptText: {
    color: colors.bg.obsidian,
    fontSize: 13,
    fontWeight: "800",
    letterSpacing: 1.2,
  },
}));
