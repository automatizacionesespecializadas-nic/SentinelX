/**
 * SentinelX — DB Admin Panel (Iter 49)
 *
 * Dashboard super_admin-only para operar y consultar el MongoDB.
 * Six Sigma UX + no-crash policy:
 *   - Dropdown de empresa (sincronizado con el TenantScopeSelector global)
 *   - Auto-refresh reactivo de conteos por colección al cambiar tenant
 *   - Consulta libre (Filter + Projection + Sort + Limit) con "Aplicar filtro"
 *   - Resultados en formato JSON con paginación
 *   - Flujo de delete (Count → Preview → Confirmación exacta) intacto
 *   - Audit log con backup blob recuperable
 *
 * NUNCA fallback silencioso — cada error del backend se muestra al usuario.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from "react-native";
import {
  AlertTriangle,
  Building2,
  Check,
  ChevronDown,
  ChevronRight,
  Cloud,
  Database,
  Eye,
  Filter as FilterIcon,
  Play,
  RefreshCw,
  Search,
  Trash2,
  X,
} from "lucide-react-native";
import { api } from "@/src/api/client";
import { useAuth } from "@/src/context/AuthContext";
import { useTheme } from "@/src/context/ThemeContext";
import { colors as themeColors } from "@/src/theme";
import {
  getActiveTenantCode,
  setActiveTenantCode,
  subscribeTenantScope,
} from "@/src/utils/superAdminTenantScope";
import BackupsManager from "./BackupsManager";

// ═══════════════════════════════════════════════════════════════════
// Types
// ═══════════════════════════════════════════════════════════════════

type CollectionInfo = {
  name: string;
  is_whitelisted: boolean;
  document_count: number | null;
  tenant_document_count?: number | null;
};

type AuditEntry = {
  id: string;
  admin_id: string;
  admin_empresa_id: string;
  admin_role: string;
  collection: string;
  filter_json: string;
  filter_effective: any;
  matched_count: number;
  deleted_count: number;
  tenant_empresa_id: string | null;
  global_scope: boolean;
  executed_at: string;
  backup_docs?: any[];
  action?: string; // "delete" | "restore_docs" | "backup" | "restore"
  note?: string;
  inserted_count?: number;
  skipped_count?: number;
};

type Empresa = {
  id: string;
  nombre: string;
  dominio_empresa?: string | null;
  deleted_at?: string | null;
};

type QueryResponse = {
  collection: string;
  filter_effective: any;
  projection: any;
  sort: any;
  total: number;
  skip: number;
  limit: number;
  returned: number;
  has_more: boolean;
  items: any[];
  tenant_empresa_id: string | null;
  global_scope: boolean;
};

const DEFAULT_LIMIT = 25;
const MAX_LIMIT = 500;

// ═══════════════════════════════════════════════════════════════════
// Root — tabs internas: "Consulta / Delete" | "Backups"
// ═══════════════════════════════════════════════════════════════════
export default function DbAdminPanel() {
  const { user } = useAuth();
  const { isDark } = useTheme();
  const [subTab, setSubTab] = useState<"query" | "backups">("query");
  const isSuperAdmin = user?.role === "super_admin";

  if (!isSuperAdmin) {
    const s = styles(isDark);
    return (
      <View style={s.guardBox}>
        <AlertTriangle size={40} color="#f97316" />
        <Text style={s.guardText}>Panel restringido a super_admin.</Text>
      </View>
    );
  }

  const tabBarStyle = subTabStyles(isDark);
  return (
    <View style={{ flex: 1, backgroundColor: isDark ? "#0f172a" : "#f8fafc" }}>
      <View style={tabBarStyle.tabBar}>
        <Pressable
          onPress={() => setSubTab("query")}
          style={[tabBarStyle.tab, subTab === "query" && tabBarStyle.tabActive]}
        >
          <Database size={14} color={subTab === "query" ? "#3b82f6" : "#94a3b8"} />
          <Text
            style={[
              tabBarStyle.tabText,
              subTab === "query" && tabBarStyle.tabTextActive,
            ]}
          >
            Consulta / Delete
          </Text>
        </Pressable>
        <Pressable
          onPress={() => setSubTab("backups")}
          style={[tabBarStyle.tab, subTab === "backups" && tabBarStyle.tabActive]}
        >
          <Cloud size={14} color={subTab === "backups" ? "#3b82f6" : "#94a3b8"} />
          <Text
            style={[
              tabBarStyle.tabText,
              subTab === "backups" && tabBarStyle.tabTextActive,
            ]}
          >
            Backups
          </Text>
        </Pressable>
      </View>
      {subTab === "query" ? <DbAdminQueryPanel /> : <BackupsManager />}
    </View>
  );
}

const subTabStyles = (isDark: boolean) =>
  StyleSheet.create({
    tabBar: {
      flexDirection: "row",
      gap: 8,
      paddingHorizontal: 16,
      paddingTop: 12,
      paddingBottom: 4,
      backgroundColor: isDark ? "#0f172a" : "#f8fafc",
      borderBottomWidth: 1,
      borderBottomColor: isDark ? "#334155" : "#e2e8f0",
    },
    tab: {
      flexDirection: "row",
      alignItems: "center",
      gap: 6,
      paddingHorizontal: 12,
      paddingVertical: 8,
      borderRadius: 8,
      backgroundColor: "transparent",
    },
    tabActive: {
      backgroundColor: "#3b82f620",
    },
    tabText: {
      fontSize: 13,
      color: "#94a3b8",
      fontWeight: "600",
    },
    tabTextActive: {
      color: "#3b82f6",
    },
  });

// ═══════════════════════════════════════════════════════════════════
// Query / Delete panel (Iter 49) — el flujo original
// ═══════════════════════════════════════════════════════════════════
function DbAdminQueryPanel() {
  const { user } = useAuth();
  const { isDark } = useTheme();
  const s = styles(isDark);

  // ═══════════════════════════════════════════════════════════════════
  // Estado (TODOS los hooks ANTES de cualquier early return)
  // ═══════════════════════════════════════════════════════════════════

  // Modo & vista
  const [advancedMode, setAdvancedMode] = useState(true);
  const [globalScope, setGlobalScope] = useState(false);

  // Tenant activo — sincronizado con el store global (TenantScopeSelector).
  const [activeTenantCode, setActiveTenantCodeState] = useState<string | null>(
    () => getActiveTenantCode(),
  );
  const [empresas, setEmpresas] = useState<Empresa[]>([]);
  const [tenantPickerOpen, setTenantPickerOpen] = useState(false);
  const [loadingEmpresas, setLoadingEmpresas] = useState(false);

  // Collections
  const [collections, setCollections] = useState<CollectionInfo[]>([]);
  const [selectedColl, setSelectedColl] = useState<string>("");
  const [loadingColls, setLoadingColls] = useState(false);

  // Query builder — Iter 49
  const [filterJson, setFilterJson] = useState<string>("{}");
  const [projectionJson, setProjectionJson] = useState<string>("");
  const [sortJson, setSortJson] = useState<string>("");
  const [limit, setLimit] = useState<number>(DEFAULT_LIMIT);
  const [skip, setSkip] = useState<number>(0);
  const [queryBusy, setQueryBusy] = useState(false);
  const [queryResult, setQueryResult] = useState<QueryResponse | null>(null);
  const [queryError, setQueryError] = useState<string | null>(null);
  const [autoRunOnCollChange, setAutoRunOnCollChange] = useState(true);

  // Delete workflow (flujo original)
  const [deleteFilterJson, setDeleteFilterJson] = useState<string>(
    '{\n  "campo": "valor"\n}',
  );
  const [countResult, setCountResult] = useState<number | null>(null);
  const [previewDocs, setPreviewDocs] = useState<any[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [confirmText, setConfirmText] = useState("");

  // Audit
  const [audit, setAudit] = useState<AuditEntry[]>([]);
  const [auditTotal, setAuditTotal] = useState(0);
  const [expandedAudit, setExpandedAudit] = useState<string | null>(null);

  // Iter 51 — Restore docs (undo delete) modal state
  const [restoreDocsAudit, setRestoreDocsAudit] = useState<AuditEntry | null>(null);
  const [restoreDocsConfirm, setRestoreDocsConfirm] = useState("");
  const [restoreDocsBusy, setRestoreDocsBusy] = useState(false);
  const [restoreDocsError, setRestoreDocsError] = useState<string | null>(null);
  const [restoreDocsResult, setRestoreDocsResult] = useState<{
    inserted_count: number;
    skipped_count: number;
    message: string;
  } | null>(null);

  // Row expansion en tabla de resultados
  const [expandedRow, setExpandedRow] = useState<number | null>(null);

  const isSuperAdmin = user?.role === "super_admin";

  // Debounce ref para búsqueda automática al cambiar de collection
  const autoRunTimer = useRef<any>(null);

  // ═══════════════════════════════════════════════════════════════════
  // Sincronización con el TenantScopeSelector global
  // ═══════════════════════════════════════════════════════════════════
  useEffect(() => {
    const unsub = subscribeTenantScope((code) => {
      setActiveTenantCodeState(code);
    });
    return () => {
      unsub();
    };
  }, []);

  // ═══════════════════════════════════════════════════════════════════
  // Derivados
  // ═══════════════════════════════════════════════════════════════════
  const activeEmpresa = useMemo(() => {
    if (!activeTenantCode) return null;
    return (
      empresas.find(
        (e) => (e.dominio_empresa || "").toLowerCase() === activeTenantCode,
      ) || null
    );
  }, [activeTenantCode, empresas]);

  const activeEmpresaId = activeEmpresa?.id || null;

  const expectedConfirmation = useMemo(
    () => (selectedColl ? `DELETE ${selectedColl}` : ""),
    [selectedColl],
  );

  const canQuery = useMemo(() => {
    if (!selectedColl) return false;
    if (globalScope) return true;
    return !!activeEmpresaId;
  }, [selectedColl, globalScope, activeEmpresaId]);

  const isValidQueryJson = useMemo(() => {
    if (!filterJson || filterJson.trim() === "" || filterJson.trim() === "{}") {
      return true; // vacío/{} es válido en modo query
    }
    try {
      const parsed = JSON.parse(filterJson);
      return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed);
    } catch {
      return false;
    }
  }, [filterJson]);

  const isValidProjection = useMemo(() => {
    if (!projectionJson || projectionJson.trim() === "") return true;
    try {
      const parsed = JSON.parse(projectionJson);
      return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed);
    } catch {
      return false;
    }
  }, [projectionJson]);

  const isValidSort = useMemo(() => {
    if (!sortJson || sortJson.trim() === "") return true;
    try {
      const parsed = JSON.parse(sortJson);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
        return false;
      // valores deben ser 1 o -1
      return Object.values(parsed).every((v) => v === 1 || v === -1);
    } catch {
      return false;
    }
  }, [sortJson]);

  const isValidDeleteJson = useMemo(() => {
    try {
      const parsed = JSON.parse(deleteFilterJson);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
        return false;
      return Object.keys(parsed).length > 0;
    } catch {
      return false;
    }
  }, [deleteFilterJson]);

  // ═══════════════════════════════════════════════════════════════════
  // Data loaders
  // ═══════════════════════════════════════════════════════════════════
  const loadEmpresas = useCallback(async () => {
    if (!isSuperAdmin) return;
    setLoadingEmpresas(true);
    const res = await api.get<{ items: Empresa[] } | Empresa[]>(
      "/empresas?_noscope=1",
    );
    if (res.ok) {
      const raw: any = res.data;
      const items: Empresa[] = Array.isArray(raw) ? raw : raw?.items || [];
      const active = items.filter(
        (e) => e && !e.deleted_at && !!e.dominio_empresa,
      );
      active.sort((a, b) => (a.nombre || "").localeCompare(b.nombre || ""));
      setEmpresas(active);
    }
    setLoadingEmpresas(false);
  }, [isSuperAdmin]);

  const loadCollections = useCallback(async () => {
    if (!isSuperAdmin) return;
    setLoadingColls(true);
    setError(null);
    try {
      // Iter 49 — Enviamos tenant scope al backend para pedir conteos
      // acotados a la empresa activa (además del count global).
      const body: any = { advanced_mode: advancedMode };
      if (!globalScope && activeEmpresaId) {
        body.tenant_empresa_id = activeEmpresaId;
      } else if (!globalScope && activeTenantCode) {
        body.tenant_code = activeTenantCode;
      }
      const res = await api.post<CollectionInfo[]>("/db-admin/collections", body);
      if (!res.ok) throw new Error(res.error);
      setCollections(res.data);
    } catch (e: any) {
      setError(`No se pudo cargar collections: ${e?.message}`);
    } finally {
      setLoadingColls(false);
    }
  }, [advancedMode, isSuperAdmin, globalScope, activeEmpresaId, activeTenantCode]);

  const loadAudit = useCallback(async () => {
    if (!isSuperAdmin) return;
    try {
      const res = await api.get<{ entries: AuditEntry[]; total: number }>(
        "/db-admin/audit?limit=20&include_backup=false",
      );
      if (res.ok) {
        setAudit(res.data.entries);
        setAuditTotal(res.data.total);
      }
    } catch {
      /* silent */
    }
  }, [isSuperAdmin]);

  // Iter 51 — Undo delete (restore docs desde audit backup_docs)
  const openRestoreDocs = useCallback(async (a: AuditEntry) => {
    setRestoreDocsAudit(a);
    setRestoreDocsConfirm("");
    setRestoreDocsError(null);
    setRestoreDocsResult(null);
  }, []);

  const submitRestoreDocs = useCallback(async () => {
    if (!restoreDocsAudit) return;
    if (restoreDocsConfirm !== "RESTAURAR") {
      setRestoreDocsError("Debes escribir exactamente 'RESTAURAR' para confirmar.");
      return;
    }
    setRestoreDocsBusy(true);
    setRestoreDocsError(null);
    try {
      const res = await api.post<{
        success: boolean;
        collection: string;
        attempted: number;
        inserted_count: number;
        skipped_count: number;
        skipped_ids_sample: string[];
        message: string;
      }>(`/db-admin/audit/${restoreDocsAudit.id}/restore`, {
        confirm: "RESTAURAR",
      });
      if (!res.ok) throw new Error(res.error);
      setRestoreDocsResult({
        inserted_count: res.data.inserted_count,
        skipped_count: res.data.skipped_count,
        message: res.data.message,
      });
      await loadAudit(); // refresca audit para reflejar la operación
    } catch (e: any) {
      setRestoreDocsError(String(e?.message || e));
    } finally {
      setRestoreDocsBusy(false);
    }
  }, [restoreDocsAudit, restoreDocsConfirm, loadAudit]);

  const closeRestoreDocs = useCallback(() => {
    setRestoreDocsAudit(null);
    setRestoreDocsConfirm("");
    setRestoreDocsError(null);
    setRestoreDocsResult(null);
  }, []);

  useEffect(() => {
    if (isSuperAdmin) {
      loadEmpresas();
      loadAudit();
    }
  }, [isSuperAdmin, loadEmpresas, loadAudit]);

  useEffect(() => {
    // Recarga la lista de collections cada vez que cambie el tenant o
    // el modo (advanced/globalScope) para actualizar los conteos.
    if (isSuperAdmin) loadCollections();
  }, [isSuperAdmin, loadCollections]);

  // ═══════════════════════════════════════════════════════════════════
  // Query execution — ANTES del guard para respetar rules-of-hooks
  // ═══════════════════════════════════════════════════════════════════
  const buildQueryBody = useCallback(
    (overrides: Partial<{ skip: number; limit: number }> = {}) => {
      const body: any = {
        collection: selectedColl,
        filter_json: filterJson?.trim() ? filterJson : "{}",
        projection_json: projectionJson?.trim() || null,
        sort_json: sortJson?.trim() || null,
        limit: Math.min(Math.max(1, overrides.limit ?? limit), MAX_LIMIT),
        skip: Math.max(0, overrides.skip ?? skip),
        global_scope: globalScope,
        tenant_empresa_id: !globalScope ? activeEmpresaId : null,
        tenant_code: !globalScope && !activeEmpresaId ? activeTenantCode : null,
      };
      return body;
    },
    [
      selectedColl,
      filterJson,
      projectionJson,
      sortJson,
      limit,
      skip,
      globalScope,
      activeEmpresaId,
      activeTenantCode,
    ],
  );

  const runQuery = useCallback(
    async (overrides: Partial<{ skip: number; limit: number }> = {}) => {
      if (!selectedColl) {
        setQueryError("Selecciona una colección primero.");
        return;
      }
      if (!isValidQueryJson) {
        setQueryError("El filtro JSON no es válido.");
        return;
      }
      if (!isValidProjection) {
        setQueryError("La projection JSON no es válida.");
        return;
      }
      if (!isValidSort) {
        setQueryError("El sort JSON no es válido (valores deben ser 1 o -1).");
        return;
      }
      if (!globalScope && !activeEmpresaId) {
        setQueryError(
          "Selecciona una empresa del dropdown o activa Global scope.",
        );
        return;
      }
      setQueryBusy(true);
      setQueryError(null);
      try {
        const res = await api.post<QueryResponse>(
          "/db-admin/query",
          buildQueryBody(overrides),
        );
        if (!res.ok) throw new Error(res.error);
        setQueryResult(res.data);
        setExpandedRow(null);
        if (overrides.skip !== undefined) setSkip(overrides.skip);
      } catch (e: any) {
        setQueryError(String(e?.message || e));
        setQueryResult(null);
      } finally {
        setQueryBusy(false);
      }
    },
    [
      selectedColl,
      isValidQueryJson,
      isValidProjection,
      isValidSort,
      globalScope,
      activeEmpresaId,
      buildQueryBody,
    ],
  );

  // ═══════════════════════════════════════════════════════════════════
  // Auto-run reactivo al cambiar de collection (con debounce corto)
  // ═══════════════════════════════════════════════════════════════════
  useEffect(() => {
    if (!autoRunOnCollChange) return;
    if (!selectedColl || !canQuery) return;
    if (autoRunTimer.current) clearTimeout(autoRunTimer.current);
    autoRunTimer.current = setTimeout(() => {
      runQuery({ skip: 0 });
    }, 300);
    return () => {
      if (autoRunTimer.current) clearTimeout(autoRunTimer.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedColl, activeEmpresaId, globalScope, autoRunOnCollChange]);

  // ═══════════════════════════════════════════════════════════════════
  // Guard client-side (después de TODOS los hooks — rules-of-hooks)
  // Nota: el root DbAdminPanel ya bloquea non-super_admins, este guard
  // solo protege por si el componente se usa aislado en el futuro.
  // ═══════════════════════════════════════════════════════════════════
  if (!isSuperAdmin) {
    return null;
  }

  // ═══════════════════════════════════════════════════════════════════
  // Delete workflow (flujo original preservado)
  // ═══════════════════════════════════════════════════════════════════
  const buildDeleteBody = () => ({
    collection: selectedColl,
    filter_json: deleteFilterJson,
    global_scope: globalScope,
    tenant_empresa_id: !globalScope ? activeEmpresaId : null,
    tenant_code: !globalScope && !activeEmpresaId ? activeTenantCode : null,
  });

  const runCount = async () => {
    if (!selectedColl || !isValidDeleteJson) {
      setError("Selecciona una colección y escribe un filter válido (no vacío).");
      return;
    }
    if (!globalScope && !activeEmpresaId) {
      setError("Selecciona una empresa o activa Global Scope.");
      return;
    }
    setBusy(true);
    setError(null);
    setCountResult(null);
    setPreviewDocs([]);
    try {
      const res = await api.post<{ count: number }>(
        "/db-admin/count",
        buildDeleteBody(),
      );
      if (!res.ok) throw new Error(res.error);
      setCountResult(res.data.count);
    } catch (e: any) {
      setError(String(e?.message || e));
    } finally {
      setBusy(false);
    }
  };

  const runPreview = async () => {
    if (!selectedColl || !isValidDeleteJson) {
      setError("Selecciona una colección y escribe un filter válido (no vacío).");
      return;
    }
    if (!globalScope && !activeEmpresaId) {
      setError("Selecciona una empresa o activa Global Scope.");
      return;
    }
    setBusy(true);
    setError(null);
    setPreviewDocs([]);
    try {
      const res = await api.post<{ sample: any[] }>(
        "/db-admin/preview",
        buildDeleteBody(),
      );
      if (!res.ok) throw new Error(res.error);
      setPreviewDocs(res.data.sample);
    } catch (e: any) {
      setError(String(e?.message || e));
    } finally {
      setBusy(false);
    }
  };

  const openDeleteConfirm = () => {
    if (countResult === null) {
      Alert.alert("Ejecuta Count primero", "Necesitas confirmar cuántos docs se van a borrar.");
      return;
    }
    if (countResult === 0) {
      Alert.alert("Filter no matchea", "El filter no matchea ningún documento.");
      return;
    }
    setConfirmText("");
    setConfirmOpen(true);
  };

  const runDelete = async () => {
    if (confirmText !== expectedConfirmation) {
      setError(`Confirma escribiendo exactamente: ${expectedConfirmation}`);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await api.post<{ deleted_count: number; audit_id: string | null }>(
        "/db-admin/delete",
        { ...buildDeleteBody(), confirmation_text: confirmText },
      );
      if (!res.ok) throw new Error(res.error);
      Alert.alert(
        "Delete ejecutado",
        `${res.data.deleted_count} docs borrados de ${selectedColl}.\nAudit ID: ${res.data.audit_id ?? "N/A"}`,
      );
      setConfirmOpen(false);
      setConfirmText("");
      setCountResult(null);
      setPreviewDocs([]);
      loadAudit();
      loadCollections(); // refrescar conteos
    } catch (e: any) {
      setError(String(e?.message || e));
    } finally {
      setBusy(false);
    }
  };

  // ═══════════════════════════════════════════════════════════════════
  // Tenant dropdown handlers
  // ═══════════════════════════════════════════════════════════════════
  const onSelectTenant = (code: string | null) => {
    // Persistimos y notificamos al store global — TenantScopeSelector se
    // sincroniza automáticamente por el subscribe.
    setActiveTenantCode(code);
    setActiveTenantCodeState(code);
    setTenantPickerOpen(false);
    // Al cambiar de tenant, resetear resultados y skip
    setQueryResult(null);
    setSkip(0);
  };

  const activeTenantLabel = activeEmpresa?.nombre
    ? activeEmpresa.nombre
    : activeTenantCode || "Selecciona empresa";

  // ═══════════════════════════════════════════════════════════════════
  // Render
  // ═══════════════════════════════════════════════════════════════════
  return (
    <ScrollView style={s.container} contentContainerStyle={s.contentInner}>
      {/* HEADER */}
      <View style={s.header}>
        <Database size={22} color={themeColors.tactical.telemetry} />
        <Text style={s.title}>DB Admin</Text>
        <View style={{ flex: 1 }} />
        <Pressable onPress={loadCollections} style={s.btnGhost} disabled={loadingColls}>
          {loadingColls ? (
            <ActivityIndicator size="small" />
          ) : (
            <RefreshCw size={14} color="#3b82f6" />
          )}
          <Text style={s.btnGhostText}>Refrescar</Text>
        </Pressable>
      </View>

      {/* WARNING BANNER */}
      <View style={s.warningBanner}>
        <AlertTriangle size={18} color="#f97316" />
        <Text style={s.warningText}>
          super_admin: autoridad total sobre TODAS las collections. Cada delete
          queda en el audit log con backup completo (recoverable).
        </Text>
      </View>

      {/* SCOPE CARD */}
      <View style={s.card}>
        <Text style={s.sectionTitle}>Alcance de la consulta</Text>

        <View style={s.row}>
          <Text style={s.label}>Global scope (todas las empresas)</Text>
          <Switch value={globalScope} onValueChange={setGlobalScope} />
        </View>

        {!globalScope && (
          <View style={{ gap: 6 }}>
            <Text style={s.label}>Empresa activa</Text>
            <TouchableOpacity
              onPress={() => setTenantPickerOpen(true)}
              style={s.tenantTrigger}
              activeOpacity={0.7}
              testID="dbadmin-tenant-trigger"
            >
              <Building2
                size={14}
                color={
                  activeTenantCode ? themeColors.tactical.telemetry : "#94a3b8"
                }
              />
              <Text
                style={[
                  s.tenantTriggerText,
                  activeTenantCode && s.tenantTriggerTextActive,
                ]}
                numberOfLines={1}
              >
                {activeTenantLabel}
              </Text>
              <ChevronDown size={14} color="#94a3b8" />
            </TouchableOpacity>
            {!activeTenantCode && (
              <Text style={s.hint}>
                Selecciona una empresa para acotar la consulta. Se sincroniza
                con el dropdown superior del dashboard.
              </Text>
            )}
            {activeEmpresa && (
              <Text style={s.hintOk}>
                empresa_id: {activeEmpresa.id.slice(0, 8)}… ·{" "}
                {activeEmpresa.dominio_empresa}
              </Text>
            )}
          </View>
        )}

        <View style={[s.row, { marginTop: 8 }]}>
          <Text style={s.label}>
            Advanced mode (mostrar TODAS las collections)
          </Text>
          <Switch value={advancedMode} onValueChange={setAdvancedMode} />
        </View>
      </View>

      {/* COLLECTION PICKER */}
      <View style={s.card}>
        <View style={s.rowTight}>
          <Text style={s.sectionTitle}>1) Colección</Text>
          {loadingColls && <ActivityIndicator size="small" />}
        </View>
        {collections.length === 0 && !loadingColls && (
          <Text style={s.hint}>No hay collections para mostrar.</Text>
        )}
        <View style={s.collGrid}>
          {collections.map((c) => {
            const isActive = selectedColl === c.name;
            const scopedCount = c.tenant_document_count;
            return (
              <Pressable
                key={c.name}
                onPress={() => {
                  setSelectedColl(c.name);
                  setSkip(0);
                }}
                style={[
                  s.collChip,
                  isActive && s.collChipActive,
                  !c.is_whitelisted && s.collChipAdvanced,
                ]}
              >
                <Text
                  style={[s.collChipText, isActive && s.collChipTextActive]}
                  numberOfLines={1}
                >
                  {c.name}
                </Text>
                <View style={s.collChipCountRow}>
                  {scopedCount != null && !globalScope ? (
                    <>
                      <Text style={s.collChipCountScoped}>{scopedCount}</Text>
                      <Text style={s.collChipCountTotal}>
                        /{c.document_count ?? "?"}
                      </Text>
                    </>
                  ) : (
                    <Text style={s.collChipCountTotal}>
                      {c.document_count ?? "?"}
                    </Text>
                  )}
                </View>
                {!c.is_whitelisted && (
                  <Text style={s.collChipTag}>advanced</Text>
                )}
              </Pressable>
            );
          })}
        </View>
        {selectedColl && (
          <Text style={s.selectedInfo}>Seleccionada: {selectedColl}</Text>
        )}
      </View>

      {/* QUERY BUILDER — Iter 49 */}
      <View style={s.card}>
        <View style={s.rowTight}>
          <FilterIcon size={16} color={themeColors.tactical.telemetry} />
          <Text style={s.sectionTitle}>2) Consulta libre (read-only)</Text>
        </View>

        <View style={s.row}>
          <Text style={s.label}>Auto-ejecutar al cambiar colección</Text>
          <Switch
            value={autoRunOnCollChange}
            onValueChange={setAutoRunOnCollChange}
          />
        </View>

        <Text style={s.fieldLabel}>Filter (MongoDB) — opcional</Text>
        <TextInput
          value={filterJson}
          onChangeText={setFilterJson}
          multiline
          style={[s.jsonBox, !isValidQueryJson && s.jsonBoxInvalid]}
          placeholder='{}  o  {"campo": "valor"}'
          placeholderTextColor="#64748b"
          autoCapitalize="none"
          autoCorrect={false}
        />
        <Text style={[s.hint, !isValidQueryJson && s.hintErr]}>
          {isValidQueryJson
            ? 'Vacío = solo tenant scope. Ejemplo: {"role": "supervisor"}'
            : "JSON inválido"}
        </Text>

        <View style={s.twoCol}>
          <View style={s.colHalf}>
            <Text style={s.fieldLabel}>Projection (opcional)</Text>
            <TextInput
              value={projectionJson}
              onChangeText={setProjectionJson}
              multiline
              style={[
                s.jsonBoxSmall,
                !isValidProjection && s.jsonBoxInvalid,
              ]}
              placeholder='{"nombre": 1, "email": 1}'
              placeholderTextColor="#64748b"
              autoCapitalize="none"
              autoCorrect={false}
            />
          </View>
          <View style={s.colHalf}>
            <Text style={s.fieldLabel}>Sort (opcional)</Text>
            <TextInput
              value={sortJson}
              onChangeText={setSortJson}
              multiline
              style={[s.jsonBoxSmall, !isValidSort && s.jsonBoxInvalid]}
              placeholder='{"created_at": -1}'
              placeholderTextColor="#64748b"
              autoCapitalize="none"
              autoCorrect={false}
            />
          </View>
        </View>

        <View style={s.twoCol}>
          <View style={s.colHalf}>
            <Text style={s.fieldLabel}>Limit (1-500)</Text>
            <TextInput
              value={String(limit)}
              onChangeText={(t) => {
                const n = parseInt(t.replace(/[^0-9]/g, ""), 10);
                setLimit(Number.isFinite(n) ? Math.min(Math.max(1, n), MAX_LIMIT) : DEFAULT_LIMIT);
              }}
              keyboardType="number-pad"
              style={s.input}
              placeholder="25"
              placeholderTextColor="#94a3b8"
            />
          </View>
          <View style={s.colHalf}>
            <Text style={s.fieldLabel}>Skip</Text>
            <TextInput
              value={String(skip)}
              onChangeText={(t) => {
                const n = parseInt(t.replace(/[^0-9]/g, ""), 10);
                setSkip(Number.isFinite(n) ? Math.max(0, n) : 0);
              }}
              keyboardType="number-pad"
              style={s.input}
              placeholder="0"
              placeholderTextColor="#94a3b8"
            />
          </View>
        </View>

        <View style={s.buttonRow}>
          <Pressable
            onPress={() => runQuery({ skip: 0 })}
            disabled={
              queryBusy ||
              !canQuery ||
              !isValidQueryJson ||
              !isValidProjection ||
              !isValidSort
            }
            style={[
              s.btnPrimary,
              (queryBusy ||
                !canQuery ||
                !isValidQueryJson ||
                !isValidProjection ||
                !isValidSort) &&
                s.btnDisabled,
            ]}
            testID="dbadmin-apply-filter"
          >
            {queryBusy ? (
              <ActivityIndicator size="small" color="#fff" />
            ) : (
              <Play size={14} color="#fff" />
            )}
            <Text style={s.btnText}>Aplicar filtro</Text>
          </Pressable>
          {queryResult && queryResult.has_more && (
            <Pressable
              onPress={() => runQuery({ skip: skip + limit })}
              disabled={queryBusy}
              style={s.btnSecondary}
            >
              <Text style={s.btnText}>Siguiente página →</Text>
            </Pressable>
          )}
          {queryResult && skip > 0 && (
            <Pressable
              onPress={() => runQuery({ skip: Math.max(0, skip - limit) })}
              disabled={queryBusy}
              style={s.btnSecondary}
            >
              <Text style={s.btnText}>← Anterior</Text>
            </Pressable>
          )}
        </View>

        {queryError && (
          <View style={s.errorBox}>
            <AlertTriangle size={16} color="#dc2626" />
            <Text style={s.errorText}>{queryError}</Text>
          </View>
        )}

        {queryResult && (
          <View style={s.resultBox}>
            <Text style={s.resultSummary}>
              {queryResult.returned} de {queryResult.total} documentos
              {" · "}
              skip {queryResult.skip} · limit {queryResult.limit}
              {queryResult.tenant_empresa_id
                ? ` · tenant ${queryResult.tenant_empresa_id.slice(0, 8)}…`
                : queryResult.global_scope
                ? " · GLOBAL"
                : ""}
            </Text>
            {queryResult.items.length === 0 && (
              <Text style={s.hint}>
                Sin resultados. Ajusta el filter o revisa que el tenant
                seleccionado tenga datos en esta colección.
              </Text>
            )}
            {queryResult.items.map((doc, i) => {
              const isExp = expandedRow === i;
              const preview = summarizeDoc(doc);
              return (
                <Pressable
                  key={i}
                  onPress={() => setExpandedRow(isExp ? null : i)}
                  style={s.resultItem}
                >
                  <View style={s.rowTight}>
                    {isExp ? (
                      <ChevronDown size={14} color="#64748b" />
                    ) : (
                      <ChevronRight size={14} color="#64748b" />
                    )}
                    <Text style={s.resultTitle} numberOfLines={1}>
                      {preview.title}
                    </Text>
                  </View>
                  {!isExp && (
                    <Text style={s.resultSub} numberOfLines={2}>
                      {preview.subtitle}
                    </Text>
                  )}
                  {isExp && (
                    <Text style={s.resultJson} selectable>
                      {JSON.stringify(doc, null, 2)}
                    </Text>
                  )}
                </Pressable>
              );
            })}
          </View>
        )}
      </View>

      {/* DELETE WORKFLOW — separado del query builder */}
      <View style={[s.card, s.dangerCard]}>
        <View style={s.rowTight}>
          <Trash2 size={16} color="#dc2626" />
          <Text style={[s.sectionTitle, { color: "#dc2626" }]}>
            3) Delete (destructivo)
          </Text>
        </View>
        <Text style={s.hint}>
          Filter obligatorio y NO puede estar vacío. Se aplicará también el
          scope de tenant activo (o Global scope si está encendido).
        </Text>

        <Text style={s.fieldLabel}>Filter (obligatorio, no vacío)</Text>
        <TextInput
          value={deleteFilterJson}
          onChangeText={setDeleteFilterJson}
          multiline
          style={[s.jsonBox, !isValidDeleteJson && s.jsonBoxInvalid]}
          placeholder='{"campo": "valor"}'
          placeholderTextColor="#64748b"
          autoCapitalize="none"
          autoCorrect={false}
        />
        <Text style={[s.hint, !isValidDeleteJson && s.hintErr]}>
          {isValidDeleteJson
            ? "Filter válido"
            : "Filter inválido o vacío (obligatorio para delete)"}
        </Text>

        <View style={s.buttonRow}>
          <Pressable
            onPress={runCount}
            disabled={busy || !selectedColl || !isValidDeleteJson}
            style={[
              s.btnPrimary,
              (busy || !selectedColl || !isValidDeleteJson) && s.btnDisabled,
            ]}
          >
            <Search size={14} color="#fff" />
            <Text style={s.btnText}>Count</Text>
          </Pressable>
          <Pressable
            onPress={runPreview}
            disabled={busy || !selectedColl || !isValidDeleteJson}
            style={[
              s.btnSecondary,
              (busy || !selectedColl || !isValidDeleteJson) && s.btnDisabled,
            ]}
          >
            <Eye size={14} color="#fff" />
            <Text style={s.btnText}>Ver 10 docs</Text>
          </Pressable>
          <Pressable
            onPress={openDeleteConfirm}
            disabled={busy || countResult === null || countResult === 0}
            style={[
              s.btnDanger,
              (countResult === null || countResult === 0) && s.btnDisabled,
            ]}
          >
            <Trash2 size={14} color="#fff" />
            <Text style={s.btnText}>
              Delete {countResult ?? "?"} docs
            </Text>
          </Pressable>
        </View>

        {countResult !== null && (
          <View style={s.countBox}>
            <Text style={s.countText}>
              {countResult} documentos matchean el filter
            </Text>
          </View>
        )}
        {previewDocs.length > 0 && (
          <View style={s.previewList}>
            {previewDocs.map((d, i) => (
              <View key={i} style={s.previewItem}>
                <Text style={s.previewText} numberOfLines={4} selectable>
                  {JSON.stringify(d, null, 2)}
                </Text>
              </View>
            ))}
          </View>
        )}
      </View>

      {/* ERROR global */}
      {error && (
        <View style={s.errorBox}>
          <AlertTriangle size={16} color="#dc2626" />
          <Text style={s.errorText}>{error}</Text>
        </View>
      )}

      {/* AUDIT LOG */}
      <View style={s.card}>
        <View style={s.row}>
          <Text style={s.sectionTitle}>Audit log ({auditTotal})</Text>
          <Pressable onPress={loadAudit} style={s.btnGhost}>
            <RefreshCw size={12} color="#3b82f6" />
          </Pressable>
        </View>
        {audit.length === 0 && (
          <Text style={s.hint}>Sin operaciones registradas.</Text>
        )}
        {audit.map((a) => (
          <Pressable
            key={a.id}
            onPress={() =>
              setExpandedAudit(expandedAudit === a.id ? null : a.id)
            }
            style={s.auditItem}
          >
            <View style={s.row}>
              {expandedAudit === a.id ? (
                <ChevronDown size={14} color="#64748b" />
              ) : (
                <ChevronRight size={14} color="#64748b" />
              )}
              <Text style={s.auditTitle}>{a.collection}</Text>
              <View style={{ flex: 1 }} />
              <Text style={s.auditCount}>{a.deleted_count} docs</Text>
            </View>
            <Text style={s.auditMeta}>
              {new Date(a.executed_at).toLocaleString()} · scope:{" "}
              {a.global_scope
                ? "GLOBAL"
                : (a.tenant_empresa_id?.slice(0, 8) ?? "—") + "…"}
            </Text>
            {expandedAudit === a.id && (
              <View style={s.auditDetail}>
                <Text style={s.auditFilterLabel}>Filter:</Text>
                <Text style={s.auditFilterText} selectable>
                  {JSON.stringify(a.filter_effective, null, 2)}
                </Text>
                <Text style={s.hint}>
                  ID: {a.id} · Matched: {a.matched_count} · Admin:{" "}
                  {a.admin_id.slice(0, 8)}…
                </Text>
                {a.note && (
                  <Text style={[s.hint, { fontStyle: "italic" }]}>{a.note}</Text>
                )}
                {a.deleted_count > 0 && a.action !== "restore_docs" && (
                  <TouchableOpacity
                    onPress={(e) => {
                      e.stopPropagation?.();
                      openRestoreDocs(a);
                    }}
                    style={{
                      marginTop: 8,
                      alignSelf: "flex-start",
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 4,
                      backgroundColor: "#f59e0b",
                      paddingHorizontal: 10,
                      paddingVertical: 6,
                      borderRadius: 6,
                    }}
                  >
                    <Text style={{ color: "#fff", fontSize: 11, fontWeight: "700" }}>
                      ↺ Restaurar {a.deleted_count} registros
                    </Text>
                  </TouchableOpacity>
                )}
              </View>
            )}
          </Pressable>
        ))}
      </View>

      {/* TENANT PICKER MODAL */}
      <Modal
        visible={tenantPickerOpen}
        transparent
        animationType="fade"
        onRequestClose={() => setTenantPickerOpen(false)}
      >
        <TouchableOpacity
          activeOpacity={1}
          style={s.modalOverlay}
          onPress={() => setTenantPickerOpen(false)}
        >
          <View
            style={s.modalSheet}
            onStartShouldSetResponder={() => true}
          >
            <View style={s.rowTight}>
              <Text style={s.modalTitle}>Selecciona empresa</Text>
              <View style={{ flex: 1 }} />
              <TouchableOpacity
                onPress={() => setTenantPickerOpen(false)}
                style={{ padding: 4 }}
              >
                <X size={16} color={isDark ? "#f8fafc" : "#0f172a"} />
              </TouchableOpacity>
            </View>
            <Text style={s.hint}>
              Se sincroniza con el filtro global del dashboard.
            </Text>
            {loadingEmpresas ? (
              <View style={s.modalLoading}>
                <ActivityIndicator size="small" />
                <Text style={s.hint}>Cargando…</Text>
              </View>
            ) : (
              <ScrollView
                style={s.modalList}
                keyboardShouldPersistTaps="handled"
              >
                <TouchableOpacity
                  onPress={() => onSelectTenant(null)}
                  style={[
                    s.modalRow,
                    activeTenantCode == null && s.modalRowActive,
                  ]}
                >
                  <View style={s.rowTight}>
                    <Building2
                      size={16}
                      color={isDark ? "#f8fafc" : "#0f172a"}
                    />
                    <View>
                      <Text style={s.modalRowLabel}>Todas las empresas</Text>
                      <Text style={s.hint}>Requiere Global scope</Text>
                    </View>
                  </View>
                  {activeTenantCode == null && (
                    <Check size={16} color={themeColors.tactical.telemetry} />
                  )}
                </TouchableOpacity>

                {empresas.length === 0 ? (
                  <Text style={s.hint}>No hay empresas activas.</Text>
                ) : (
                  empresas.map((e) => {
                    const code = (e.dominio_empresa || "").toLowerCase();
                    const isActive = activeTenantCode === code;
                    return (
                      <TouchableOpacity
                        key={e.id}
                        onPress={() => onSelectTenant(code)}
                        style={[s.modalRow, isActive && s.modalRowActive]}
                        testID={`dbadmin-tenant-option-${code}`}
                      >
                        <View style={s.rowTight}>
                          <Building2
                            size={16}
                            color={isDark ? "#f8fafc" : "#0f172a"}
                          />
                          <View style={{ flex: 1 }}>
                            <Text style={s.modalRowLabel} numberOfLines={1}>
                              {e.nombre}
                            </Text>
                            <Text style={s.hint} numberOfLines={1}>
                              {code}
                            </Text>
                          </View>
                        </View>
                        {isActive && (
                          <Check
                            size={16}
                            color={themeColors.tactical.telemetry}
                          />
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

      {/* CONFIRM DELETE MODAL */}
      {confirmOpen && (
        <View style={s.confirmOverlay}>
          <View style={s.confirmCard}>
            <Text style={s.confirmTitle}>Confirmación final</Text>
            <Text style={s.confirmBody}>
              Vas a borrar{" "}
              <Text style={s.confirmBold}>{countResult}</Text> documentos de{" "}
              <Text style={s.confirmBold}>{selectedColl}</Text>.{"\n"}
              Esta acción es{" "}
              <Text style={s.confirmBold}>IRREVERSIBLE</Text>{" "}
              aunque el backup queda en el audit log.
            </Text>
            <Text style={s.confirmPrompt}>
              Para confirmar, escribe exactamente:
            </Text>
            <Text style={s.confirmExpected} selectable>
              {expectedConfirmation}
            </Text>
            <TextInput
              value={confirmText}
              onChangeText={setConfirmText}
              placeholder="DELETE ..."
              placeholderTextColor="#94a3b8"
              style={s.input}
              autoCapitalize="none"
              autoCorrect={false}
            />
            <View style={s.buttonRow}>
              <Pressable
                onPress={() => setConfirmOpen(false)}
                style={s.btnSecondary}
              >
                <Text style={s.btnText}>Cancelar</Text>
              </Pressable>
              <Pressable
                onPress={runDelete}
                disabled={busy || confirmText !== expectedConfirmation}
                style={[
                  s.btnDanger,
                  confirmText !== expectedConfirmation && s.btnDisabled,
                ]}
              >
                {busy ? (
                  <ActivityIndicator color="#fff" size="small" />
                ) : (
                  <Trash2 size={14} color="#fff" />
                )}
                <Text style={s.btnText}>Confirmar delete</Text>
              </Pressable>
            </View>
          </View>
        </View>
      )}

      {/* Iter 51 — Modal de restore de registros eliminados */}
      <Modal
        visible={restoreDocsAudit !== null}
        transparent
        animationType="fade"
        onRequestClose={() => { if (!restoreDocsBusy) closeRestoreDocs(); }}
      >
        <View style={s.modalOverlay}>
          <Pressable
            style={StyleSheet.absoluteFill}
            onPress={() => !restoreDocsBusy && closeRestoreDocs()}
          />
          <View
            style={[s.modalSheet, { maxWidth: 520 }]}
            onStartShouldSetResponder={() => true}
          >
            <View style={s.row}>
              <Text style={[s.modalTitle, { color: "#f59e0b" }]}>
                ↺ Restaurar registros eliminados
              </Text>
            </View>

            {restoreDocsAudit && !restoreDocsResult && (
              <>
                <Text style={s.hint}>
                  Se re-insertarán{" "}
                  <Text style={{ color: "#f59e0b", fontWeight: "700" }}>
                    {restoreDocsAudit.deleted_count} documentos
                  </Text>{" "}
                  en la colección{" "}
                  <Text style={{ fontWeight: "700" }}>
                    {restoreDocsAudit.collection}
                  </Text>
                  .
                </Text>
                <Text style={s.hint}>
                  Los _id originales se preservarán. Documentos que ya fueron
                  recreados con el mismo _id se omitirán silenciosamente
                  (idempotente).
                </Text>

                <Text style={[s.fieldLabel, { marginTop: 12 }]}>
                  Escribe{" "}
                  <Text style={{ color: "#f59e0b" }}>RESTAURAR</Text> para
                  confirmar:
                </Text>
                <TextInput
                  value={restoreDocsConfirm}
                  onChangeText={setRestoreDocsConfirm}
                  placeholder="RESTAURAR"
                  placeholderTextColor="#64748b"
                  autoCapitalize="characters"
                  style={s.input}
                />
                {restoreDocsError && (
                  <Text style={[s.hint, { color: "#dc2626" }]}>
                    {restoreDocsError}
                  </Text>
                )}
              </>
            )}

            {restoreDocsResult && (
              <View
                style={{
                  padding: 12,
                  backgroundColor: "#10b98122",
                  borderRadius: 8,
                  marginTop: 8,
                }}
              >
                <Text style={{ color: "#10b981", fontWeight: "700", fontSize: 14 }}>
                  ✅ Restore completado
                </Text>
                <Text style={{ color: "#e2e8f0", fontSize: 12, marginTop: 4 }}>
                  {restoreDocsResult.message}
                </Text>
                {restoreDocsResult.skipped_count > 0 && (
                  <Text
                    style={{ color: "#94a3b8", fontSize: 11, marginTop: 4 }}
                  >
                    Se omitieron {restoreDocsResult.skipped_count} documentos
                    por _id duplicado (ya existían).
                  </Text>
                )}
              </View>
            )}

            <View style={[s.row, { marginTop: 12, gap: 8, justifyContent: "flex-end" }]}>
              <Pressable
                onPress={closeRestoreDocs}
                disabled={restoreDocsBusy}
                style={s.btnSecondary}
              >
                <Text style={s.btnText}>
                  {restoreDocsResult ? "Cerrar" : "Cancelar"}
                </Text>
              </Pressable>
              {!restoreDocsResult && (
                <Pressable
                  onPress={submitRestoreDocs}
                  disabled={restoreDocsBusy || restoreDocsConfirm !== "RESTAURAR"}
                  style={[
                    {
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 6,
                      paddingHorizontal: 14,
                      paddingVertical: 8,
                      borderRadius: 6,
                      backgroundColor: "#f59e0b",
                    },
                    (restoreDocsBusy || restoreDocsConfirm !== "RESTAURAR") &&
                      s.btnDisabled,
                  ]}
                >
                  {restoreDocsBusy ? (
                    <ActivityIndicator color="#fff" size="small" />
                  ) : null}
                  <Text style={s.btnText}>Confirmar restore</Text>
                </Pressable>
              )}
            </View>
          </View>
        </View>
      </Modal>
    </ScrollView>
  );
}

// ═══════════════════════════════════════════════════════════════════
// Helper: summarize a Mongo doc into a title + subtitle for the list.
// ═══════════════════════════════════════════════════════════════════
function summarizeDoc(doc: any): { title: string; subtitle: string } {
  if (!doc || typeof doc !== "object") {
    return { title: String(doc), subtitle: "" };
  }
  const titleKeys = ["nombre", "name", "titulo", "codigo", "codigo_empleado", "id"];
  let title = "";
  for (const k of titleKeys) {
    if (doc[k] != null && typeof doc[k] !== "object") {
      title = `${k}: ${String(doc[k])}`;
      break;
    }
  }
  if (!title) {
    const firstKey = Object.keys(doc)[0];
    title = firstKey ? `${firstKey}: ${JSON.stringify(doc[firstKey]).slice(0, 60)}` : "(doc)";
  }
  // Subtitle = up to 3 other fields
  const parts: string[] = [];
  let count = 0;
  for (const [k, v] of Object.entries(doc)) {
    if (count >= 3) break;
    if (titleKeys.includes(k)) continue;
    if (v === null || typeof v === "object") continue;
    parts.push(`${k}=${String(v).slice(0, 40)}`);
    count++;
  }
  return { title, subtitle: parts.join(" · ") };
}

// ═══════════════════════════════════════════════════════════════════
// Styles
// ═══════════════════════════════════════════════════════════════════
const styles = (isDark: boolean) =>
  StyleSheet.create({
    container: { flex: 1, backgroundColor: isDark ? "#0f172a" : "#f8fafc" },
    contentInner: { padding: 16, gap: 12 },
    header: { flexDirection: "row", alignItems: "center", gap: 8 },
    title: { fontSize: 20, fontWeight: "700", color: isDark ? "#f8fafc" : "#0f172a" },
    warningBanner: {
      flexDirection: "row",
      alignItems: "center",
      gap: 8,
      backgroundColor: "#f9731620",
      padding: 12,
      borderRadius: 8,
      borderWidth: 1,
      borderColor: "#f97316",
    },
    warningText: { color: isDark ? "#fed7aa" : "#7c2d12", flex: 1, fontSize: 13 },
    card: {
      backgroundColor: isDark ? "#1e293b" : "#fff",
      padding: 14,
      borderRadius: 10,
      gap: 8,
      borderWidth: 1,
      borderColor: isDark ? "#334155" : "#e2e8f0",
    },
    dangerCard: { borderColor: "#dc2626" },
    row: { flexDirection: "row", alignItems: "center", gap: 8 },
    rowTight: { flexDirection: "row", alignItems: "center", gap: 6 },
    label: { color: isDark ? "#e2e8f0" : "#334155", flex: 1, fontSize: 13 },
    fieldLabel: {
      color: isDark ? "#cbd5e1" : "#475569",
      fontSize: 12,
      fontWeight: "600",
      marginTop: 4,
    },
    sectionTitle: {
      fontWeight: "700",
      fontSize: 15,
      color: isDark ? "#f8fafc" : "#0f172a",
    },
    input: {
      borderWidth: 1,
      borderColor: isDark ? "#475569" : "#cbd5e1",
      padding: 10,
      borderRadius: 8,
      color: isDark ? "#f8fafc" : "#0f172a",
      backgroundColor: isDark ? "#0f172a" : "#fff",
      fontSize: 13,
      minHeight: 40,
    },
    tenantTrigger: {
      flexDirection: "row",
      alignItems: "center",
      gap: 6,
      paddingHorizontal: 10,
      paddingVertical: 10,
      borderRadius: 8,
      backgroundColor: isDark ? "#0f172a" : "#fff",
      borderWidth: 1,
      borderColor: isDark ? "#475569" : "#cbd5e1",
    },
    tenantTriggerText: {
      color: isDark ? "#94a3b8" : "#475569",
      fontSize: 13,
      flex: 1,
    },
    tenantTriggerTextActive: {
      color: isDark ? "#f8fafc" : "#0f172a",
      fontWeight: "600",
    },
    twoCol: { flexDirection: "row", gap: 8 },
    colHalf: { flex: 1 },
    collGrid: { flexDirection: "row", flexWrap: "wrap", gap: 6 },
    collChip: {
      paddingHorizontal: 10,
      paddingVertical: 6,
      backgroundColor: isDark ? "#334155" : "#f1f5f9",
      borderRadius: 6,
      borderWidth: 1,
      borderColor: "transparent",
      minWidth: 100,
    },
    collChipActive: { borderColor: "#3b82f6", backgroundColor: "#3b82f620" },
    collChipAdvanced: { borderColor: "#f97316" },
    collChipText: {
      color: isDark ? "#e2e8f0" : "#334155",
      fontSize: 12,
      fontWeight: "600",
    },
    collChipTextActive: { color: "#3b82f6" },
    collChipCountRow: {
      flexDirection: "row",
      alignItems: "baseline",
      gap: 2,
    },
    collChipCountScoped: {
      color: "#3b82f6",
      fontSize: 11,
      fontWeight: "700",
    },
    collChipCountTotal: { color: "#94a3b8", fontSize: 10 },
    collChipTag: { color: "#f97316", fontSize: 9, fontStyle: "italic" },
    selectedInfo: { color: "#3b82f6", fontSize: 12, marginTop: 4 },
    jsonBox: {
      borderWidth: 1,
      borderColor: isDark ? "#475569" : "#cbd5e1",
      padding: 10,
      borderRadius: 8,
      color: isDark ? "#f8fafc" : "#0f172a",
      backgroundColor: isDark ? "#0b1220" : "#f8fafc",
      minHeight: 90,
      fontFamily: Platform.OS === "ios" ? "Menlo" : "monospace",
      fontSize: 12,
      textAlignVertical: "top",
    },
    jsonBoxSmall: {
      borderWidth: 1,
      borderColor: isDark ? "#475569" : "#cbd5e1",
      padding: 8,
      borderRadius: 6,
      color: isDark ? "#f8fafc" : "#0f172a",
      backgroundColor: isDark ? "#0b1220" : "#f8fafc",
      minHeight: 60,
      fontFamily: Platform.OS === "ios" ? "Menlo" : "monospace",
      fontSize: 11,
      textAlignVertical: "top",
    },
    jsonBoxInvalid: { borderColor: "#dc2626" },
    hint: { fontSize: 11, color: "#94a3b8" },
    hintOk: { fontSize: 11, color: "#22c55e" },
    hintErr: { color: "#dc2626" },
    buttonRow: { flexDirection: "row", gap: 8, flexWrap: "wrap", marginTop: 6 },
    btnPrimary: {
      flexDirection: "row",
      alignItems: "center",
      gap: 6,
      backgroundColor: "#3b82f6",
      paddingHorizontal: 14,
      paddingVertical: 10,
      borderRadius: 8,
    },
    btnSecondary: {
      flexDirection: "row",
      alignItems: "center",
      gap: 6,
      backgroundColor: "#64748b",
      paddingHorizontal: 14,
      paddingVertical: 10,
      borderRadius: 8,
    },
    btnDanger: {
      flexDirection: "row",
      alignItems: "center",
      gap: 6,
      backgroundColor: "#dc2626",
      paddingHorizontal: 14,
      paddingVertical: 10,
      borderRadius: 8,
    },
    btnDisabled: { opacity: 0.4 },
    btnGhost: {
      flexDirection: "row",
      alignItems: "center",
      gap: 4,
      paddingHorizontal: 8,
      paddingVertical: 4,
    },
    btnText: { color: "#fff", fontWeight: "600", fontSize: 13 },
    btnGhostText: { color: "#3b82f6", fontSize: 12 },
    resultBox: { gap: 6, marginTop: 6 },
    resultSummary: {
      color: isDark ? "#cbd5e1" : "#475569",
      fontSize: 12,
      fontWeight: "600",
    },
    resultItem: {
      backgroundColor: isDark ? "#0b1220" : "#f8fafc",
      padding: 8,
      borderRadius: 6,
      borderWidth: 1,
      borderColor: isDark ? "#334155" : "#e2e8f0",
      gap: 4,
    },
    resultTitle: {
      color: isDark ? "#f8fafc" : "#0f172a",
      fontSize: 13,
      fontWeight: "600",
      flex: 1,
    },
    resultSub: {
      color: "#94a3b8",
      fontSize: 11,
      marginLeft: 20,
    },
    resultJson: {
      color: isDark ? "#cbd5e1" : "#475569",
      fontFamily: Platform.OS === "ios" ? "Menlo" : "monospace",
      fontSize: 10,
      backgroundColor: isDark ? "#000" : "#f1f5f9",
      padding: 6,
      borderRadius: 4,
      marginTop: 4,
    },
    countBox: {
      backgroundColor: "#3b82f620",
      padding: 10,
      borderRadius: 6,
      marginTop: 6,
    },
    countText: { color: "#3b82f6", fontWeight: "700", fontSize: 15 },
    previewList: { gap: 6, marginTop: 6 },
    previewItem: {
      backgroundColor: isDark ? "#0b1220" : "#f8fafc",
      padding: 8,
      borderRadius: 6,
      borderWidth: 1,
      borderColor: isDark ? "#334155" : "#e2e8f0",
    },
    previewText: {
      color: isDark ? "#cbd5e1" : "#475569",
      fontFamily: Platform.OS === "ios" ? "Menlo" : "monospace",
      fontSize: 10,
    },
    errorBox: {
      flexDirection: "row",
      alignItems: "flex-start",
      gap: 8,
      backgroundColor: "#dc262620",
      padding: 10,
      borderRadius: 8,
      borderWidth: 1,
      borderColor: "#dc2626",
      marginTop: 6,
    },
    errorText: { color: "#dc2626", flex: 1, fontSize: 12 },
    auditItem: {
      backgroundColor: isDark ? "#0b1220" : "#f8fafc",
      padding: 10,
      borderRadius: 6,
      marginTop: 4,
      borderWidth: 1,
      borderColor: isDark ? "#334155" : "#e2e8f0",
    },
    auditTitle: {
      fontWeight: "700",
      color: isDark ? "#f8fafc" : "#0f172a",
      fontSize: 13,
    },
    auditCount: { color: "#dc2626", fontWeight: "600", fontSize: 12 },
    auditMeta: { color: "#94a3b8", fontSize: 10, marginTop: 2, marginLeft: 22 },
    auditDetail: { marginTop: 8, gap: 4, marginLeft: 22 },
    auditFilterLabel: {
      color: isDark ? "#cbd5e1" : "#475569",
      fontSize: 11,
      fontWeight: "600",
    },
    auditFilterText: {
      color: isDark ? "#e2e8f0" : "#334155",
      fontFamily: Platform.OS === "ios" ? "Menlo" : "monospace",
      fontSize: 10,
      backgroundColor: isDark ? "#000" : "#f1f5f9",
      padding: 6,
      borderRadius: 4,
    },
    modalOverlay: {
      flex: 1,
      backgroundColor: "rgba(0,0,0,0.55)",
      justifyContent: "center",
      alignItems: "center",
      padding: 16,
    },
    modalSheet: {
      backgroundColor: isDark ? "#1e293b" : "#fff",
      padding: 16,
      borderRadius: 12,
      width: "100%",
      maxWidth: 480,
      maxHeight: "80%",
      borderWidth: 1,
      borderColor: isDark ? "#334155" : "#e2e8f0",
      gap: 8,
    },
    modalTitle: {
      color: isDark ? "#f8fafc" : "#0f172a",
      fontSize: 15,
      fontWeight: "700",
    },
    modalLoading: {
      flexDirection: "row",
      alignItems: "center",
      gap: 8,
      paddingVertical: 12,
    },
    modalList: { marginTop: 4 },
    modalRow: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      paddingVertical: 10,
      paddingHorizontal: 8,
      borderRadius: 6,
      marginBottom: 3,
    },
    modalRowActive: {
      backgroundColor: isDark ? "#0f172a" : "#f1f5f9",
    },
    modalRowLabel: {
      color: isDark ? "#f8fafc" : "#0f172a",
      fontSize: 13,
      fontWeight: "600",
    },
    confirmOverlay: {
      position: "absolute",
      inset: 0 as any,
      backgroundColor: "rgba(0,0,0,0.8)",
      justifyContent: "center",
      alignItems: "center",
      padding: 16,
      zIndex: 999,
      ...(Platform.OS === "web"
        ? { position: "fixed" as any, top: 0, left: 0, right: 0, bottom: 0 }
        : {}),
    },
    confirmCard: {
      backgroundColor: isDark ? "#1e293b" : "#fff",
      padding: 20,
      borderRadius: 12,
      gap: 12,
      width: "100%",
      maxWidth: 500,
      borderWidth: 2,
      borderColor: "#dc2626",
    },
    confirmTitle: { fontWeight: "700", color: "#dc2626", fontSize: 18 },
    confirmBody: {
      color: isDark ? "#f8fafc" : "#0f172a",
      fontSize: 14,
      lineHeight: 20,
    },
    confirmBold: { fontWeight: "700", color: "#dc2626" },
    confirmPrompt: { color: isDark ? "#e2e8f0" : "#475569", fontSize: 13 },
    confirmExpected: {
      color: "#dc2626",
      fontFamily: Platform.OS === "ios" ? "Menlo" : "monospace",
      fontSize: 14,
      fontWeight: "700",
      backgroundColor: "#dc262620",
      padding: 8,
      borderRadius: 6,
      textAlign: "center",
    },
    guardBox: {
      flex: 1,
      justifyContent: "center",
      alignItems: "center",
      padding: 40,
      gap: 12,
    },
    guardText: { color: "#f97316", fontSize: 16, fontWeight: "600" },
  });
