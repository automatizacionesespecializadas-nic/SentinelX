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
import { Plus, Edit3, Trash2, X, Power, AlertTriangle, Search, QrCode, Download, Upload, FileSpreadsheet, Calendar as CalendarIcon, Lock, Unlock } from "lucide-react-native";
import { api } from "@/src/api/client";
import { useAuth } from "@/src/context/AuthContext";
import { subscribeTenantScope } from "@/src/utils/superAdminTenantScope";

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
import TimezoneSelectField from "@/src/components/crud/TimezoneSelectField";
import SearchableRefSelect from "@/src/components/crud/SearchableRefSelect";
import ImagePickerField from "@/src/components/crud/ImagePickerField";
import {
  toLocalInputValue,
  toTenantInputValue,
  tenantWallClockToUtcIso,
} from "@/src/components/crud/dateHelpers";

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
  // Iter 68 — Lockdown de asignaciones. Solo super_admin/admin_empresa/
  // gerente pueden habilitar edición (unlock). El resto, aunque tenga
  // perm `edit`, NO ve el lápiz mientras está bloqueada.
  const isAssignmentsResource = resource.name === "asignaciones";
  const role = String(user?.role || "");
  const canUnlock = role === "super_admin" || role === "admin_empresa" || role === "gerente";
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
  // Import/Export XLSX: visible para empleados y asignaciones cuando el
  // usuario tiene permiso de crear (super_admin / admin_empresa bypass).
  // Mapea cada recurso a sus paths del backend de export/import.
  const importExportConfig: Record<string, { exportPath: string; templatePath: string; importFn: (f: File) => Promise<any> }> = {
    empleados: {
      exportPath: "/export/empleados.xlsx",
      templatePath: "/export/empleados-template.xlsx",
      importFn: (f: File) => api.importEmpleados(f, f.name),
    },
    asignaciones: {
      exportPath: "/export/asignaciones.xlsx",
      templatePath: "/export/asignaciones-template.xlsx",
      importFn: (f: File) => api.importAsignaciones(f, f.name),
    },
    clientes: {
      exportPath: "/export/clientes.xlsx",
      templatePath: "/export/clientes-template.xlsx",
      importFn: (f: File) => api.importClientes(f, f.name),
    },
    objetivos: {
      exportPath: "/export/objetivos.xlsx",
      templatePath: "/export/objetivos-template.xlsx",
      importFn: (f: File) => api.importObjetivos(f, f.name),
    },
    puestos: {
      exportPath: "/export/puestos.xlsx",
      templatePath: "/export/puestos-template.xlsx",
      importFn: (f: File) => api.importPuestos(f, f.name),
    },
    "puntos-control": {
      exportPath: "/export/puntos-control.xlsx",
      templatePath: "/export/puntos-control-template.xlsx",
      importFn: (f: File) => api.importPuntosControl(f, f.name),
    },
  };
  const showImportExport = (
    !!importExportConfig[resource.name] && (isAdminBypass || canCreate)
  );
  const ieConfig = importExportConfig[resource.name];
  const [importBusy, setImportBusy] = useState(false);
  const [importResult, setImportResult] = useState<null | {
    created: number; skipped: number;
    errors: { row: number; codigo?: string; oficial?: string; message: string }[];
    pins?: { codigo: string; nombre: string; pin: string }[];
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
      // Iter 70 — Para `empleados` pedimos payload ligero (ref=1) que NO
      // requiere permiso `empleados:view`. Así roles como monitoreo /
      // operaciones pueden resolver `oficial_id → nombre` en el grid de
      // asignaciones aunque no tengan permiso para ver PII de empleados.
      // Para otros refs (clientes, objetivos, turnos, puestos) seguimos
      // con el listado normal.
      const params = r === "empleados" ? { ref: "1" } : undefined;
      const res = await api.list(r, params);
      if (res.ok) next[r] = res.data;
    }
    setRefs(next);
  }, [refResources]);

  useEffect(() => {
    load();
    loadRefs();
  }, [load, loadRefs]);

  // Iter 48 — Recargar cuando el super_admin cambia el filtro global de
  // empresa del header. No-op para otros roles (nadie más dispara cambios
  // en el scope). El listener es lightweight y se desmonta con el efecto.
  useEffect(() => {
    if (user?.role !== "super_admin") return;
    const unsub = subscribeTenantScope(() => {
      load();
      loadRefs();
    });
    return () => {
      unsub();
    };
  }, [user?.role, load, loadRefs]);

  // ----- Import/Export handlers (resource-aware) -----
  // Helper común: descarga el archivo vía fetch (no window.open) para poder
  // interceptar 403 y mostrar un Alert amigable en vez de la pantalla raw
  // JSON del backend `{"detail":"No tienes permiso..."}`.
  const downloadFile = useCallback(async (path: string, fallbackName: string) => {
    if (Platform.OS !== "web") {
      Alert.alert("Disponible solo en Web", "Esta descarga está habilitada en la versión web.");
      return;
    }
    try {
      const url = await api.exportUrl(path);
      const res = await fetch(url);
      if (res.status === 403) {
        Alert.alert(
          "Sin permiso",
          "No tienes permiso para esta acción. Solicita al administrador que la habilite en la matriz de Permisos.",
        );
        return;
      }
      if (!res.ok) {
        Alert.alert("Error", `No se pudo descargar el archivo (${res.status}).`);
        return;
      }
      // Inferir nombre del header `Content-Disposition`; si no, usar fallback.
      const cd = res.headers.get("Content-Disposition") || "";
      const match = cd.match(/filename="?([^";]+)"?/i);
      const filename = match ? match[1] : fallbackName;
      const blob = await res.blob();
      const blobUrl = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = blobUrl;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(blobUrl), 5_000);
    } catch (e: any) {
      Alert.alert("Error", e?.message || "Error al descargar el archivo.");
    }
  }, []);

  const handleExport = useCallback(async () => {
    if (!ieConfig) return;
    await downloadFile(ieConfig.exportPath, `${resource.name}.xlsx`);
  }, [ieConfig, resource.name, downloadFile]);

  const handleDownloadTemplate = useCallback(async () => {
    if (!ieConfig) return;
    await downloadFile(ieConfig.templatePath, `${resource.name}_plantilla.xlsx`);
  }, [ieConfig, resource.name, downloadFile]);

  const handlePickImportFile = useCallback(() => {
    if (Platform.OS !== "web") {
      Alert.alert("Importar", "La importación está disponible en la versión web.");
      return;
    }
    fileInputRef.current?.click();
  }, []);

  const handleImportFile = useCallback(async (file: File) => {
    if (!ieConfig) return;
    setImportBusy(true);
    setImportResult(null);
    const res = await ieConfig.importFn(file);
    setImportBusy(false);
    if (!res.ok) {
      Alert.alert("Error al importar", res.error);
      return;
    }
    setImportResult(res.data);
    await load();
    onChanged?.();
  }, [ieConfig, load, onChanged]);


  const onSave = async (data: Record<string, any>) => {
    const isCreate = !editing?.id;
    const op = editing?.id
      ? api.update(resource.name, editing.id, data)
      : api.create(resource.name, data);
    const res = await op;
    if (!res.ok) {
      // Errores de cuota del tenant (USER_LIMIT_REACHED / GPS_LIMIT_REACHED)
      // se muestran con un título específico para que el usuario sepa
      // que es una restricción comercial, no un bug.
      const code = (res as any).code;
      const isLimit = code === "USER_LIMIT_REACHED" || code === "GPS_LIMIT_REACHED";
      Alert.alert(isLimit ? "Límite alcanzado" : "Error", res.error);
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
  // NIVEL SENIOR: anchos optimizados por TIPO de dato para maximizar densidad
  // visual y reducir scroll horizontal innecesario en Web.
  const colStyle = (f: FieldDef) => {
    if (f.type === "boolean") return { width: 90, alignItems: "center" as const };
    // Iter 48 (Fix UX Six-Sigma) — datetime ampliado 140→200 para que quepa
    // "DD/MM/YYYY, HH:MM:SS" sin truncar (usuario reportó "10/07/2026, 16:5…").
    if (f.type === "datetime") return { width: 200 };
    if (f.type === "date") return { width: 110 };
    if (f.type === "select") return { width: 130 };
    if (f.type === "ref") return { width: 160 };
    // Overrides finos por nombre conocido (UX-driven, no afecta DB ni form).
    const k = f.key;
    // Iter 48 (Fix UX Six-Sigma) — empresa_nombre / empresa amplio para que
    // quepa el nombre completo (usuario reportó "Seguridad El Pu…").
    if (k === "empresa_nombre" || k === "empresa") return { width: 200 };
    if (k === "nombre") return { width: 200 };
    if (k === "descripcion" || k === "observaciones") return { width: 200 };
    if (k === "telefono" || k === "contacto_telefono" || k === "telefono_contacto") return { width: 110 };
    if (k === "ruc" || k === "cedula" || k === "codigo_empleado" || k === "codigo") return { width: 120 };
    if (k === "seguro_social" || k === "daem_codigo" || k === "acreditacion_codigo") return { width: 130 };
    if (k === "correo" || k === "email") return { width: 180 };
    if (k === "marca" || k === "modelo") return { width: 130 };
    if (k === "ubicacion_fisica" || k === "ubicacion_referencia") return { width: 160 };
    // default text
    return { width: 140 };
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
        {showImportExport ? (
          <>
            <TouchableOpacity
              style={styles.secondaryBtn}
              onPress={handleExport}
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
      ) : Platform.OS === "web" ? (
        /* ---- WEB: UN solo contenedor con scroll en AMBOS ejes ----
           Esto garantiza que el scrollbar VERTICAL nativo del navegador
           quede pegado al borde derecho del VIEWPORT VISIBLE (no al final
           del contenido horizontal). El header se mantiene sticky para que
           el usuario nunca pierda el contexto al scrollear. */
        <View
          style={{
            flex: 1,
            minHeight: 0,
            overflowX: "auto",
            overflowY: "auto",
            scrollbarWidth: "thin",
          } as any}
        >
          <View>
            {/* header sticky */}
            <View
              style={[
                styles.row,
                styles.headerRow,
                { position: "sticky", top: 0, zIndex: 2, backgroundColor: colors.bg.charcoal } as any,
              ]}
            >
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
                  {/* Iter 68 — Asignaciones bloqueadas: ocultar el
                      lápiz y, si el usuario es super_admin/admin_empresa/
                      gerente, mostrar en su lugar el botón 🔓 Unlock. */}
                  {isAssignmentsResource && item.locked !== false ? (
                    canUnlock ? (
                      <TouchableOpacity
                        ref={(n) => setTitleAttr(n, "Habilitar edición")}
                        onPress={async () => {
                          try {
                            const res = await api.unlockAsignacion(item.id);
                            if (res.ok) {
                              // Refrescar la lista para que `locked` llegue a false.
                              await load();
                            } else {
                              setError(res.error || "No se pudo desbloquear");
                            }
                          } catch (e: any) {
                            setError(e?.message || "Error al desbloquear");
                          }
                        }}
                        style={[styles.actionBtn, { backgroundColor: colors.tactical.warning + "22", borderColor: colors.tactical.warning + "66", borderWidth: 1 }]}
                        testID={`crud-${resource.name}-unlock-${item.id}`}
                        accessibilityLabel="Habilitar edición"
                      >
                        <Unlock size={16} color={colors.tactical.warning} />
                      </TouchableOpacity>
                    ) : (
                      // Rol común + asignación bloqueada → indicador 🔒 inerte,
                      // para que el usuario sepa que está esperando desbloqueo.
                      <View
                        style={[styles.actionBtn, { opacity: 0.6 }]}
                        accessibilityLabel="Bloqueada — solicite habilitación"
                      >
                        <Lock size={16} color={colors.text.muted} />
                      </View>
                    )
                  ) : (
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
                  )}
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
          </View>
        </View>
      ) : (
        /* ---- NATIVE (iOS/Android): ScrollViews anidados RN-compatibles ---- */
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
            <ScrollView showsVerticalScrollIndicator={true}>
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
        onRequestClose={() => { if (!confirmBusy) setConfirm(null); }}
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
                        Fila {e.row}{(e.codigo || e.oficial) ? ` · ${e.codigo || e.oficial}` : ""}: {e.message}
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
    if (submitting) return; // Guard against double-submission (re-entrancy).
    setSubmitting(true);
    try {
      await onSubmit(data);
    } catch (e) {
      // Defensive: si onSubmit lanza una excepción inesperada (red, parser,
      // etc.) NUNCA dejamos el botón en estado "cargando" eterno. El
      // try/finally garantiza que el spinner siempre se apague, incluso si
      // el modal padre decide no cerrarse.
      console.error("[CrudForm] submit failed:", e);
    } finally {
      setSubmitting(false);
    }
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
      ) : field.type === "multiselect" && field.options ? (
        // Iter 58 — Multiselect con chips togglables. value = string[]
        <View style={styles.selectRow}>
          {field.options.map((opt: any) => {
            const arr: string[] = Array.isArray(value) ? value : [];
            const active = arr.includes(opt.value);
            return (
              <TouchableOpacity
                key={opt.value}
                onPress={() => {
                  const next = active ? arr.filter((v) => v !== opt.value) : [...arr, opt.value];
                  onChange(next);
                }}
                style={[
                  styles.selectOpt,
                  active && { backgroundColor: colors.tactical.telemetry, borderColor: colors.tactical.telemetry },
                ]}
                testID={`form-${field.key}-${opt.value}`}
              >
                <Text style={[styles.selectText, active && { color: colors.bg.obsidian, fontWeight: "700" }]}>
                  {opt.label}
                </Text>
              </TouchableOpacity>
            );
          })}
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
        <TimezoneSelectField value={value} onChange={onChange} inputStyle={styles.input} />
      ) : field.type === "time" ? (
        // Web: native HTML time picker. Forzamos formato 24 h
        // independiente de la configuración regional del SO mediante
        // `lang="en-GB"` (locale que usa 24 h universalmente en todos
        // los navegadores modernos). Esto evita que aparezca AM/PM en
        // PCs con locale 12 h o "--:--:--" en algunas combinaciones.
        // Native fallback: TextInput plano HH:MM:SS.
        Platform.OS === "web" ? (
          React.createElement("input", {
            type: "time",
            lang: "en-GB",
            step: 60, // sólo HH:MM (sin segundos) — match modelo Turno HH:MM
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
          onChangeText={(t) => {
            // Iter 52 — Autocapitaliza a UPPER en tiempo real cuando el schema
            // lo pide (evita que el usuario tenga que hacer shift). El backend
            // también normaliza como defensa en profundidad.
            let v = t;
            if (field.autoCapitalize === "characters") {
              v = v.toUpperCase();
            }
            if (field.maxLength) v = v.slice(0, field.maxLength);
            onChange(v);
          }}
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
          autoCapitalize={
            field.type === "password"
              ? "none"
              : field.autoCapitalize || undefined
          }
          autoCorrect={field.type === "password" ? false : undefined}
          testID={`form-${field.key}`}
        />
      )}
      {field.help ? <Text style={styles.fieldHelp}>{field.help}</Text> : null}
    </View>
  );
}

// SearchableRefSelect extraído a /src/components/crud/SearchableRefSelect.tsx

// ImagePickerField extraído a /src/components/crud/ImagePickerField.tsx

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
    // === Fecha pura (YYYY-MM-DD) ===
    // El navegador IGNORA `lang="en-GB"` para `<input type="date">` y usa el
    // locale del SO (Chrome muestra MM/DD/AAAA en PCs con locale US, lo que
    // rompe consistencia con el grid en DD/MM/AAAA). Solución: input de texto
    // enmascarado + calendario nativo oculto que se abre via showPicker().
    // Para `datetime-local` SÍ mantenemos input nativo con `lang="en-GB"`
    // (mismo patrón ya usado en `type="time"`).
    if (mode === "date") {
      return <WebDateOnlyInput value={value} onChange={onChange} tz={tz} />;
    }
    return (
      <View>
        {/* @ts-ignore — datetime-local nativo (mode === "datetime"). */}
        <input
          type="datetime-local"
          lang="en-GB"
          value={value ? toTenantInputValue(value, false, tz) : ""}
          onChange={(e: any) => {
            const v = e.target.value;
            if (!v) return onChange(null);
            const iso = tenantWallClockToUtcIso(v, tz);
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
            colorScheme: "dark",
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

// ============== WebDateOnlyInput (web-only, date-only) ==============
// Garantiza visualización DD/MM/AAAA INDEPENDIENTE del locale del SO y del
// idioma del navegador. Mantenemos el calendario nativo del navegador
// (`<input type="date">` oculto + showPicker()) para conservar la UX del
// picker estándar; pero el campo visible es texto enmascarado, así que
// jamás aparece MM/DD/AAAA aunque el SO esté en inglés US.
function WebDateOnlyInput({
  value,
  onChange,
  tz,
}: {
  value: string | null;
  onChange: (v: string | null) => void;
  tz: string | null;
}) {
  const ymd = value ? toTenantInputValue(value, true, tz) : "";
  const display = (() => {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd);
    return m ? `${m[3]}/${m[2]}/${m[1]}` : "";
  })();
  const pickerRef = React.useRef<any>(null);
  const [text, setText] = React.useState<string>(display);
  // Si el `value` cambia desde afuera (p.ej. selección por calendario),
  // refleja el valor formateado en el campo visible.
  React.useEffect(() => {
    setText(display);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ymd]);

  const commit = (raw: string) => {
    const digits = raw.replace(/[^\d]/g, "");
    if (digits.length === 0) { onChange(null); return; }
    if (digits.length !== 8) return; // incompleto: deja que el usuario siga tipeando
    const dd = digits.slice(0, 2);
    const mm = digits.slice(2, 4);
    const yyyy = digits.slice(4, 8);
    const d = Number(dd), m = Number(mm), y = Number(yyyy);
    if (m < 1 || m > 12 || d < 1 || d > 31 || y < 1900 || y > 2999) return;
    const dt = new Date(y, m - 1, d);
    if (dt.getFullYear() !== y || dt.getMonth() !== m - 1 || dt.getDate() !== d) return;
    onChange(`${yyyy}-${mm}-${dd}`);
  };

  return (
    <View style={{ position: "relative" }}>
      {/* @ts-ignore — input de texto enmascarado dd/mm/aaaa */}
      <input
        type="text"
        inputMode="numeric"
        placeholder="dd/mm/aaaa"
        value={text}
        onChange={(e: any) => {
          const v = String(e.target.value || "");
          const digits = v.replace(/[^\d]/g, "").slice(0, 8);
          let formatted = digits;
          if (digits.length > 4) formatted = `${digits.slice(0, 2)}/${digits.slice(2, 4)}/${digits.slice(4)}`;
          else if (digits.length > 2) formatted = `${digits.slice(0, 2)}/${digits.slice(2)}`;
          setText(formatted);
          commit(formatted);
        }}
        onBlur={() => commit(text)}
        style={{
          backgroundColor: colors.surface.card,
          color: colors.text.primary,
          border: `1px solid ${colors.surface.border}`,
          borderRadius: radius.sm,
          padding: 8,
          paddingRight: 36,
          fontSize: 14,
          fontFamily: "inherit",
          outline: "none",
          width: "100%",
          boxSizing: "border-box",
        } as any}
      />
      {/* @ts-ignore — botón de calendario (tema oscuro consistente) */}
      <button
        type="button"
        aria-label="Abrir calendario"
        onClick={() => {
          const el = pickerRef.current as any;
          if (!el) return;
          try {
            if (typeof el.showPicker === "function") el.showPicker();
            else el.click();
          } catch { try { el.click(); } catch { /* ignore */ } }
        }}
        style={{
          position: "absolute",
          right: 6,
          top: "50%",
          transform: "translateY(-50%)",
          background: "transparent",
          border: "none",
          cursor: "pointer",
          padding: 4,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          lineHeight: 0,
        } as any}
      >
        <CalendarIcon size={16} color={colors.tactical.telemetry} />
      </button>
      {/* @ts-ignore — input nativo oculto, sólo se usa para abrir el picker */}
      <input
        ref={pickerRef}
        type="date"
        lang="en-GB"
        value={ymd}
        onChange={(e: any) => onChange(e.target.value || null)}
        style={{
          position: "absolute",
          right: 0,
          top: 0,
          width: 1,
          height: 1,
          opacity: 0,
          pointerEvents: "none",
        } as any}
        tabIndex={-1}
      />
    </View>
  );
}

// Date helpers (toLocalInputValue, toTenantInputValue, tenantWallClockToUtcIso)
// y TimezoneSelectField fueron extraídos a /src/components/crud/.

// imgPickerStyles eliminado: pertenece ahora a /src/components/crud/ImagePickerField.tsx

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
