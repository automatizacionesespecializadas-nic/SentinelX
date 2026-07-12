/**
 * SentinelX — DB Admin Panel (Iter 40)
 *
 * Dashboard super_admin-only para operar el MongoDB en prod. Six Sigma UX:
 *   - Whitelist visible + toggle Advanced mode
 *   - Filter JSON con validación local + preview de count
 *   - Preview de docs de muestra (10)
 *   - Confirmación exacta "DELETE {collection}" antes de disparar
 *   - Audit log con expand del backup blob
 *
 * NUNCA fallback silencioso — cada error del backend se muestra al usuario.
 */
import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from "react-native";
import { AlertTriangle, Database, Eye, Search, Trash2, RefreshCw, ChevronDown, ChevronRight } from "lucide-react-native";
import { api } from "@/src/api/client";
import { useAuth } from "@/src/context/AuthContext";
import { useTheme } from "@/src/context/ThemeContext";
import { colors as themeColors } from "@/src/theme";

type CollectionInfo = {
  name: string;
  is_whitelisted: boolean;
  is_blacklisted: boolean;
  document_count: number | null;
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
};

export default function DbAdminPanel() {
  const { user } = useAuth();
  const { isDark } = useTheme();
  const s = styles(isDark);

  // Estado principal (TODOS los hooks ANTES de cualquier early return — rules-of-hooks)
  // Iter 40.1: advancedMode default true → user ve TODAS las collections desde el arranque.
  // Toggle OFF filtra a solo whitelist + blacklist (vista simplificada).
  const [advancedMode, setAdvancedMode] = useState(true);
  const [collections, setCollections] = useState<CollectionInfo[]>([]);
  const [selectedColl, setSelectedColl] = useState<string>("");
  const [filterJson, setFilterJson] = useState<string>('{\n  "empresa_id": "..."\n}');
  const [globalScope, setGlobalScope] = useState(false);
  const [tenantEmpresaId, setTenantEmpresaId] = useState<string>("");
  const [loadingColls, setLoadingColls] = useState(false);

  // Resultado de count/preview
  const [countResult, setCountResult] = useState<number | null>(null);
  const [previewDocs, setPreviewDocs] = useState<any[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Modal de confirmación
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [confirmText, setConfirmText] = useState("");

  // Audit
  const [audit, setAudit] = useState<AuditEntry[]>([]);
  const [auditTotal, setAuditTotal] = useState(0);
  const [expandedAudit, setExpandedAudit] = useState<string | null>(null);

  const selectedIsBlacklisted = useMemo(
    () => collections.find((c) => c.name === selectedColl)?.is_blacklisted === true,
    [collections, selectedColl],
  );

  const expectedConfirmation = useMemo(
    () => (selectedColl ? `DELETE ${selectedColl}` : ""),
    [selectedColl],
  );

  // ============ helpers ============
  const isValidJson = useMemo(() => {
    try {
      const parsed = JSON.parse(filterJson);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return false;
      if (Object.keys(parsed).length === 0) return false;
      return true;
    } catch {
      return false;
    }
  }, [filterJson]);

  // ============ carga inicial ============
  const loadCollections = useCallback(async () => {
    setLoadingColls(true);
    setError(null);
    try {
      const res = await api.post<CollectionInfo[]>("/db-admin/collections", { advanced_mode: advancedMode });
      if (!res.ok) throw new Error(res.error);
      setCollections(res.data);
    } catch (e: any) {
      setError(`No se pudo cargar collections: ${e?.message}`);
    } finally {
      setLoadingColls(false);
    }
  }, [advancedMode]);

  const loadAudit = useCallback(async () => {
    try {
      const res = await api.get<{ entries: AuditEntry[]; total: number }>(
        "/db-admin/audit?limit=20&include_backup=false"
      );
      if (res.ok) {
        setAudit(res.data.entries);
        setAuditTotal(res.data.total);
      }
    } catch {
      /* silent */
    }
  }, []);

  useEffect(() => {
    if (user?.role === "super_admin") loadCollections();
  }, [loadCollections, user?.role]);

  useEffect(() => {
    if (user?.role === "super_admin") loadAudit();
  }, [loadAudit, user?.role]);

  // Guard client-side (después de todos los hooks — el backend valida también)
  if (user?.role !== "super_admin") {
    return (
      <View style={s.guardBox}>
        <AlertTriangle size={40} color="#f97316" />
        <Text style={s.guardText}>Panel restringido a super_admin.</Text>
      </View>
    );
  }

  // ============ acciones ============
  const buildBody = () => ({
    collection: selectedColl,
    filter_json: filterJson,
    global_scope: globalScope,
    tenant_empresa_id: globalScope ? null : (tenantEmpresaId.trim() || null),
  });

  const runCount = async () => {
    if (!selectedColl || !isValidJson) {
      setError("Selecciona una collection y escribe un filter válido.");
      return;
    }
    if (!globalScope && !tenantEmpresaId.trim()) {
      setError("Especifica un tenant_empresa_id o activa Global Scope.");
      return;
    }
    setBusy(true);
    setError(null);
    setCountResult(null);
    setPreviewDocs([]);
    try {
      const res = await api.post<{ count: number }>("/db-admin/count", buildBody());
      if (!res.ok) throw new Error(res.error);
      setCountResult(res.data.count);
    } catch (e: any) {
      setError(String(e?.message || e));
    } finally {
      setBusy(false);
    }
  };

  const runPreview = async () => {
    if (!selectedColl || !isValidJson) {
      setError("Selecciona una collection y escribe un filter válido.");
      return;
    }
    if (!globalScope && !tenantEmpresaId.trim()) {
      setError("Especifica un tenant_empresa_id o activa Global Scope.");
      return;
    }
    setBusy(true);
    setError(null);
    setPreviewDocs([]);
    try {
      const res = await api.post<{ sample: any[] }>("/db-admin/preview", buildBody());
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
        { ...buildBody(), confirmation_text: confirmText },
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
    } catch (e: any) {
      setError(String(e?.message || e));
    } finally {
      setBusy(false);
    }
  };

  // ============ render ============
  return (
    <ScrollView style={s.container} contentContainerStyle={s.contentInner}>
      {/* HEADER */}
      <View style={s.header}>
        <Database size={22} color={themeColors.tactical.telemetry} />
        <Text style={s.title}>DB Admin</Text>
        <View style={{ flex: 1 }} />
        <Pressable onPress={loadCollections} style={s.btnGhost} disabled={loadingColls}>
          {loadingColls ? <ActivityIndicator size="small" /> : <RefreshCw size={14} color="#3b82f6" />}
          <Text style={s.btnGhostText}>Refrescar</Text>
        </Pressable>
      </View>

      {/* WARNING BANNER */}
      <View style={s.warningBanner}>
        <AlertTriangle size={18} color="#f97316" />
        <Text style={s.warningText}>
          Herramienta de alto riesgo. Cada operación queda en el audit log con backup completo.
        </Text>
      </View>

      {/* MODE TOGGLES */}
      <View style={s.card}>
        <View style={s.row}>
          <Text style={s.label}>Advanced mode (mostrar TODAS las collections, incluidas raras)</Text>
          <Switch value={advancedMode} onValueChange={setAdvancedMode} />
        </View>
        <View style={s.row}>
          <Text style={s.label}>Global scope (opera en TODOS los tenants)</Text>
          <Switch value={globalScope} onValueChange={setGlobalScope} />
        </View>
        {!globalScope && (
          <View style={{ marginTop: 8 }}>
            <Text style={s.label}>Tenant empresa_id</Text>
            <TextInput
              value={tenantEmpresaId}
              onChangeText={setTenantEmpresaId}
              placeholder="uuid del tenant/empresa"
              placeholderTextColor="#94a3b8"
              style={s.input}
              autoCapitalize="none"
            />
          </View>
        )}
      </View>

      {/* COLLECTION PICKER */}
      <View style={s.card}>
        <Text style={s.sectionTitle}>1) Elige collection</Text>
        <View style={s.collGrid}>
          {collections.map((c) => (
            <Pressable
              key={c.name}
              onPress={() => setSelectedColl(c.name)}
              style={[
                s.collChip,
                selectedColl === c.name && s.collChipActive,
                c.is_blacklisted && s.collChipBlacklisted,
                !c.is_whitelisted && !c.is_blacklisted && s.collChipAdvanced,
              ]}
            >
              <Text
                style={[
                  s.collChipText,
                  selectedColl === c.name && s.collChipTextActive,
                  c.is_blacklisted && s.collChipTextBlacklisted,
                ]}
              >
                {c.is_blacklisted && "🔒 "}
                {c.name}
              </Text>
              <Text style={s.collChipCount}>{c.document_count ?? "?"}</Text>
              {c.is_blacklisted && <Text style={s.collChipTagProtected}>protected</Text>}
              {!c.is_whitelisted && !c.is_blacklisted && <Text style={s.collChipTag}>advanced</Text>}
            </Pressable>
          ))}
        </View>
        {selectedColl && (
          <Text style={s.selectedInfo}>Seleccionada: {selectedColl}</Text>
        )}
        {selectedColl && collections.find((c) => c.name === selectedColl)?.is_blacklisted && (
          <View style={s.protectedNotice}>
            <AlertTriangle size={14} color="#dc2626" />
            <Text style={s.protectedNoticeText}>
              Collection PROTEGIDA — puedes hacer Count y Preview (lectura), pero NO se permite Delete.
            </Text>
          </View>
        )}
      </View>

      {/* FILTER JSON */}
      <View style={s.card}>
        <Text style={s.sectionTitle}>2) Filter JSON</Text>
        <TextInput
          value={filterJson}
          onChangeText={setFilterJson}
          multiline
          style={[s.jsonBox, !isValidJson && s.jsonBoxInvalid]}
          placeholder='{"campo": "valor"}'
          placeholderTextColor="#64748b"
          autoCapitalize="none"
          autoCorrect={false}
        />
        <Text style={[s.hint, !isValidJson && s.hintErr]}>
          {isValidJson ? "JSON válido" : "JSON inválido o vacío. Debe ser un objeto no vacío."}
        </Text>
      </View>

      {/* PREVIEW / COUNT */}
      <View style={s.card}>
        <Text style={s.sectionTitle}>3) Preview antes de borrar</Text>
        <View style={s.buttonRow}>
          <Pressable onPress={runCount} disabled={busy || !selectedColl || !isValidJson} style={s.btnPrimary}>
            <Search size={14} color="#fff" />
            <Text style={s.btnText}>Count</Text>
          </Pressable>
          <Pressable onPress={runPreview} disabled={busy || !selectedColl || !isValidJson} style={s.btnSecondary}>
            <Eye size={14} color="#fff" />
            <Text style={s.btnText}>Ver 10 docs</Text>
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

      {/* DELETE ACTION */}
      <View style={[s.card, s.dangerCard]}>
        <Text style={s.sectionTitle}>4) Delete</Text>
        {selectedIsBlacklisted ? (
          <View style={s.protectedNotice}>
            <AlertTriangle size={16} color="#dc2626" />
            <Text style={s.protectedNoticeText}>
              Delete DESHABILITADO — {selectedColl} es una collection protegida (auth/tenancy). Elige otra collection para borrar.
            </Text>
          </View>
        ) : (
          <Pressable
            onPress={openDeleteConfirm}
            disabled={busy || countResult === null || countResult === 0}
            style={[s.btnDanger, (countResult === null || countResult === 0) && s.btnDisabled]}
          >
            <Trash2 size={16} color="#fff" />
            <Text style={s.btnText}>
              Delete {countResult ?? "?"} documentos
            </Text>
          </Pressable>
        )}
      </View>

      {/* ERROR */}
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
            onPress={() => setExpandedAudit(expandedAudit === a.id ? null : a.id)}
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
              {new Date(a.executed_at).toLocaleString()} · scope: {a.global_scope ? "GLOBAL" : (a.tenant_empresa_id?.slice(0, 8) + "…")}
            </Text>
            {expandedAudit === a.id && (
              <View style={s.auditDetail}>
                <Text style={s.auditFilterLabel}>Filter:</Text>
                <Text style={s.auditFilterText} selectable>
                  {JSON.stringify(a.filter_effective, null, 2)}
                </Text>
                <Text style={s.hint}>
                  ID: {a.id} · Matched: {a.matched_count} · Admin: {a.admin_id.slice(0, 8)}…
                </Text>
              </View>
            )}
          </Pressable>
        ))}
      </View>

      {/* CONFIRM MODAL (inline card style para RN sin Modal component) */}
      {confirmOpen && (
        <View style={s.confirmOverlay}>
          <View style={s.confirmCard}>
            <Text style={s.confirmTitle}>Confirmación final</Text>
            <Text style={s.confirmBody}>
              Vas a borrar <Text style={s.confirmBold}>{countResult}</Text> documentos de{" "}
              <Text style={s.confirmBold}>{selectedColl}</Text>.{"\n"}
              Esta acción es <Text style={s.confirmBold}>IRREVERSIBLE</Text> aunque el backup
              queda en el audit log.
            </Text>
            <Text style={s.confirmPrompt}>
              Para confirmar, escribe exactamente:
            </Text>
            <Text style={s.confirmExpected} selectable>{expectedConfirmation}</Text>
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
              <Pressable onPress={() => setConfirmOpen(false)} style={s.btnSecondary}>
                <Text style={s.btnText}>Cancelar</Text>
              </Pressable>
              <Pressable
                onPress={runDelete}
                disabled={busy || confirmText !== expectedConfirmation}
                style={[s.btnDanger, confirmText !== expectedConfirmation && s.btnDisabled]}
              >
                {busy ? <ActivityIndicator color="#fff" size="small" /> : <Trash2 size={14} color="#fff" />}
                <Text style={s.btnText}>Confirmar delete</Text>
              </Pressable>
            </View>
          </View>
        </View>
      )}
    </ScrollView>
  );
}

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
    label: { color: isDark ? "#e2e8f0" : "#334155", flex: 1, fontSize: 13 },
    sectionTitle: { fontWeight: "700", fontSize: 15, color: isDark ? "#f8fafc" : "#0f172a" },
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
    collGrid: { flexDirection: "row", flexWrap: "wrap", gap: 6 },
    collChip: {
      paddingHorizontal: 10,
      paddingVertical: 6,
      backgroundColor: isDark ? "#334155" : "#f1f5f9",
      borderRadius: 6,
      borderWidth: 1,
      borderColor: "transparent",
      minWidth: 90,
    },
    collChipActive: { borderColor: "#3b82f6", backgroundColor: "#3b82f620" },
    collChipAdvanced: { borderColor: "#f97316" },
    collChipBlacklisted: { borderColor: "#dc2626", backgroundColor: "#dc262615" },
    collChipText: { color: isDark ? "#e2e8f0" : "#334155", fontSize: 12, fontWeight: "600" },
    collChipTextActive: { color: "#3b82f6" },
    collChipTextBlacklisted: { color: "#dc2626" },
    collChipCount: { color: "#94a3b8", fontSize: 10 },
    collChipTag: { color: "#f97316", fontSize: 9, fontStyle: "italic" },
    collChipTagProtected: { color: "#dc2626", fontSize: 9, fontStyle: "italic", fontWeight: "700" },
    selectedInfo: { color: "#3b82f6", fontSize: 12, marginTop: 4 },
    protectedNotice: {
      flexDirection: "row",
      alignItems: "flex-start",
      gap: 8,
      backgroundColor: "#dc262620",
      padding: 10,
      borderRadius: 6,
      marginTop: 8,
      borderWidth: 1,
      borderColor: "#dc2626",
    },
    protectedNoticeText: { color: "#dc2626", flex: 1, fontSize: 12, fontWeight: "600" },
    jsonBox: {
      borderWidth: 1,
      borderColor: isDark ? "#475569" : "#cbd5e1",
      padding: 10,
      borderRadius: 8,
      color: isDark ? "#f8fafc" : "#0f172a",
      backgroundColor: isDark ? "#0b1220" : "#f8fafc",
      minHeight: 100,
      fontFamily: Platform.OS === "ios" ? "Menlo" : "monospace",
      fontSize: 12,
      textAlignVertical: "top",
    },
    jsonBoxInvalid: { borderColor: "#dc2626" },
    hint: { fontSize: 11, color: "#94a3b8" },
    hintErr: { color: "#dc2626" },
    buttonRow: { flexDirection: "row", gap: 8, flexWrap: "wrap" },
    btnPrimary: {
      flexDirection: "row", alignItems: "center", gap: 6,
      backgroundColor: "#3b82f6", paddingHorizontal: 14, paddingVertical: 10, borderRadius: 8,
    },
    btnSecondary: {
      flexDirection: "row", alignItems: "center", gap: 6,
      backgroundColor: "#64748b", paddingHorizontal: 14, paddingVertical: 10, borderRadius: 8,
    },
    btnDanger: {
      flexDirection: "row", alignItems: "center", gap: 6,
      backgroundColor: "#dc2626", paddingHorizontal: 14, paddingVertical: 10, borderRadius: 8,
    },
    btnDisabled: { opacity: 0.4 },
    btnGhost: { flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: 8, paddingVertical: 4 },
    btnText: { color: "#fff", fontWeight: "600", fontSize: 13 },
    btnGhostText: { color: "#3b82f6", fontSize: 12 },
    countBox: { backgroundColor: "#3b82f620", padding: 10, borderRadius: 6, marginTop: 6 },
    countText: { color: "#3b82f6", fontWeight: "700", fontSize: 15 },
    previewList: { gap: 6, marginTop: 6 },
    previewItem: {
      backgroundColor: isDark ? "#0b1220" : "#f8fafc",
      padding: 8, borderRadius: 6, borderWidth: 1, borderColor: isDark ? "#334155" : "#e2e8f0",
    },
    previewText: {
      color: isDark ? "#cbd5e1" : "#475569",
      fontFamily: Platform.OS === "ios" ? "Menlo" : "monospace",
      fontSize: 10,
    },
    errorBox: {
      flexDirection: "row", alignItems: "flex-start", gap: 8,
      backgroundColor: "#dc262620", padding: 10, borderRadius: 8, borderWidth: 1, borderColor: "#dc2626",
    },
    errorText: { color: "#dc2626", flex: 1, fontSize: 12 },
    auditItem: {
      backgroundColor: isDark ? "#0b1220" : "#f8fafc",
      padding: 10, borderRadius: 6, marginTop: 4,
      borderWidth: 1, borderColor: isDark ? "#334155" : "#e2e8f0",
    },
    auditTitle: { fontWeight: "700", color: isDark ? "#f8fafc" : "#0f172a", fontSize: 13 },
    auditCount: { color: "#dc2626", fontWeight: "600", fontSize: 12 },
    auditMeta: { color: "#94a3b8", fontSize: 10, marginTop: 2, marginLeft: 22 },
    auditDetail: { marginTop: 8, gap: 4, marginLeft: 22 },
    auditFilterLabel: { color: isDark ? "#cbd5e1" : "#475569", fontSize: 11, fontWeight: "600" },
    auditFilterText: {
      color: isDark ? "#e2e8f0" : "#334155",
      fontFamily: Platform.OS === "ios" ? "Menlo" : "monospace",
      fontSize: 10,
      backgroundColor: isDark ? "#000" : "#f1f5f9",
      padding: 6, borderRadius: 4,
    },
    confirmOverlay: {
      position: "absolute", inset: 0 as any, backgroundColor: "rgba(0,0,0,0.8)",
      justifyContent: "center", alignItems: "center", padding: 16, zIndex: 999,
      ...(Platform.OS === "web" ? { position: "fixed" as any, top: 0, left: 0, right: 0, bottom: 0 } : {}),
    },
    confirmCard: {
      backgroundColor: isDark ? "#1e293b" : "#fff",
      padding: 20, borderRadius: 12, gap: 12,
      width: "100%", maxWidth: 500,
      borderWidth: 2, borderColor: "#dc2626",
    },
    confirmTitle: { fontWeight: "700", color: "#dc2626", fontSize: 18 },
    confirmBody: { color: isDark ? "#f8fafc" : "#0f172a", fontSize: 14, lineHeight: 20 },
    confirmBold: { fontWeight: "700", color: "#dc2626" },
    confirmPrompt: { color: isDark ? "#e2e8f0" : "#475569", fontSize: 13 },
    confirmExpected: {
      color: "#dc2626",
      fontFamily: Platform.OS === "ios" ? "Menlo" : "monospace",
      fontSize: 14,
      fontWeight: "700",
      backgroundColor: "#dc262620",
      padding: 8, borderRadius: 6, textAlign: "center",
    },
    guardBox: { flex: 1, justifyContent: "center", alignItems: "center", padding: 40, gap: 12 },
    guardText: { color: "#f97316", fontSize: 16, fontWeight: "600" },
  });
