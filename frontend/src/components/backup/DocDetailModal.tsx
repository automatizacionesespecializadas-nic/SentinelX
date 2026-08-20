/**
 * SentinelX — Doc Detail Modal (Iter 54, Fase B)
 * ═══════════════════════════════════════════════
 * Modal que muestra el detalle side-by-side de UN documento:
 *   • Columna izquierda: doc del BACKUP
 *   • Columna derecha:   doc de PROD
 *   • Lista de campos con diff highlighted:
 *       verde=agregado en prod, rojo=quitado en prod, amarillo=modificado
 *
 * Se abre desde PreviewDocsExplorer al hacer clic en 👁 de un doc.
 */
import React, { useEffect, useState } from "react";
import {
  ActivityIndicator,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { X } from "lucide-react-native";
import { api } from "@/src/api/client";

type DiffField = {
  field: string;
  backup: any;
  prod: any;
  change: "modified" | "added_in_prod" | "removed_in_prod";
};

type DocDetail = {
  coll: string;
  doc_id: string;
  backup: Record<string, any> | null;
  prod: Record<string, any> | null;
  diff_fields: DiffField[];
  status: "missing_in_prod" | "extra_in_prod" | "modified" | "identical";
};

type Props = {
  visible: boolean;
  onClose: () => void;
  previewId: string;
  collName: string;
  docId: string;
};

const STATUS_META: Record<
  DocDetail["status"],
  { label: string; color: string; explain: string }
> = {
  missing_in_prod: {
    label: "🟢 Borrado en producción",
    color: "#10b981",
    explain: "Este documento existe en el backup pero fue borrado de prod.",
  },
  extra_in_prod: {
    label: "🔴 Nuevo en producción",
    color: "#ef4444",
    explain: "Este documento fue creado después del backup.",
  },
  modified: {
    label: "🟡 Modificado en producción",
    color: "#f59e0b",
    explain: "El contenido del doc cambió entre backup y prod.",
  },
  identical: {
    label: "⚪ Idéntico",
    color: "#64748b",
    explain: "Backup y prod son iguales.",
  },
};

const CHANGE_COLORS: Record<DiffField["change"], string> = {
  modified: "#f59e0b",
  added_in_prod: "#22c55e",
  removed_in_prod: "#ef4444",
};

const CHANGE_ICONS: Record<DiffField["change"], string> = {
  modified: "🟡",
  added_in_prod: "➕",
  removed_in_prod: "➖",
};

function jsonStringify(v: any): string {
  if (v === null || v === undefined) return "—";
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  try {
    return JSON.stringify(v, null, 2);
  } catch {
    return String(v);
  }
}

export default function DocDetailModal({
  visible,
  onClose,
  previewId,
  collName,
  docId,
}: Props) {
  const [data, setData] = useState<DocDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!visible) return;
    let cancelled = false;
    (async () => {
      setLoading(true);
      setError(null);
      try {
        const res = await api.get<DocDetail>(
          `/db-admin/backups/restore-preview/${previewId}/collections/${encodeURIComponent(
            collName,
          )}/docs/${encodeURIComponent(docId)}`,
        );
        if (cancelled) return;
        if (!res.ok) throw new Error(res.error);
        setData(res.data);
      } catch (e: any) {
        if (!cancelled) setError(String(e?.message || e));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [visible, previewId, collName, docId]);

  const statusMeta = data ? STATUS_META[data.status] : null;

  return (
    <Modal
      visible={visible}
      transparent
      animationType="fade"
      onRequestClose={onClose}
    >
      <View style={s.overlay}>
        <View style={s.container}>
          <View style={s.header}>
            <View style={{ flex: 1 }}>
              <Text style={s.headerTitle}>Detalle del documento</Text>
              <Text style={s.headerSubtitle}>
                {collName} · <Text style={s.mono}>{docId}</Text>
              </Text>
            </View>
            <Pressable onPress={onClose} style={s.iconBtn} hitSlop={8}>
              <X size={20} color="#94a3b8" />
            </Pressable>
          </View>

          {loading && (
            <View style={s.center}>
              <ActivityIndicator color="#f59e0b" />
              <Text style={s.dim}>Cargando…</Text>
            </View>
          )}
          {!loading && error && (
            <View style={s.center}>
              <Text style={s.errorText}>❌ {error}</Text>
            </View>
          )}

          {!loading && !error && data && statusMeta && (
            <ScrollView style={{ flex: 1 }}>
              {/* Status banner */}
              <View
                style={[
                  s.statusBanner,
                  { backgroundColor: statusMeta.color + "22", borderColor: statusMeta.color },
                ]}
              >
                <Text style={[s.statusLabel, { color: statusMeta.color }]}>
                  {statusMeta.label}
                </Text>
                <Text style={s.statusExplain}>{statusMeta.explain}</Text>
              </View>

              {/* Diff fields */}
              {data.diff_fields.length > 0 && (
                <View style={s.section}>
                  <Text style={s.sectionTitle}>
                    Campos con diferencias ({data.diff_fields.length})
                  </Text>
                  {data.diff_fields.map((df, i) => (
                    <View
                      key={i}
                      style={[
                        s.diffRow,
                        { borderLeftColor: CHANGE_COLORS[df.change] },
                      ]}
                    >
                      <Text
                        style={[
                          s.diffField,
                          { color: CHANGE_COLORS[df.change] },
                        ]}
                      >
                        {CHANGE_ICONS[df.change]} {df.field}
                      </Text>
                      <View style={s.diffContent}>
                        <View style={s.diffCol}>
                          <Text style={s.diffColLabel}>Backup</Text>
                          <Text style={s.diffValue}>
                            {jsonStringify(df.backup)}
                          </Text>
                        </View>
                        <View style={s.diffCol}>
                          <Text style={s.diffColLabel}>Producción</Text>
                          <Text style={s.diffValue}>
                            {jsonStringify(df.prod)}
                          </Text>
                        </View>
                      </View>
                    </View>
                  ))}
                </View>
              )}

              {/* Full JSON side-by-side */}
              <View style={s.section}>
                <Text style={s.sectionTitle}>JSON completo</Text>
                <View style={s.sideBySide}>
                  <View style={s.jsonCol}>
                    <Text style={s.jsonColLabel}>📦 Backup</Text>
                    <View style={s.jsonBlock}>
                      <Text style={s.jsonText}>
                        {data.backup
                          ? JSON.stringify(data.backup, null, 2)
                          : "(no existe)"}
                      </Text>
                    </View>
                  </View>
                  <View style={s.jsonCol}>
                    <Text style={s.jsonColLabel}>🏭 Producción</Text>
                    <View style={s.jsonBlock}>
                      <Text style={s.jsonText}>
                        {data.prod
                          ? JSON.stringify(data.prod, null, 2)
                          : "(no existe)"}
                      </Text>
                    </View>
                  </View>
                </View>
              </View>
            </ScrollView>
          )}

          <View style={s.footer}>
            <Pressable onPress={onClose} style={s.closeBtn}>
              <Text style={s.closeBtnText}>Cerrar</Text>
            </Pressable>
          </View>
        </View>
      </View>
    </Modal>
  );
}

const s = StyleSheet.create({
  overlay: {
    flex: 1,
    backgroundColor: "#000000dd",
    justifyContent: "center",
    alignItems: "center",
    padding: 8,
  },
  container: {
    backgroundColor: "#0f172a",
    borderRadius: 12,
    width: "100%",
    maxWidth: 900,
    height: "90%",
    borderWidth: 1,
    borderColor: "#334155",
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    padding: 12,
    borderBottomWidth: 1,
    borderBottomColor: "#334155",
    gap: 8,
  },
  headerTitle: { fontSize: 14, fontWeight: "700", color: "#e2e8f0" },
  headerSubtitle: { fontSize: 10, color: "#64748b", marginTop: 2 },
  mono: { fontFamily: "monospace", color: "#94a3b8" },
  iconBtn: { padding: 4 },
  center: {
    flex: 1,
    justifyContent: "center",
    alignItems: "center",
    padding: 40,
    gap: 8,
  },
  dim: { fontSize: 11, color: "#64748b" },
  errorText: { fontSize: 11, color: "#ef4444", textAlign: "center" },
  statusBanner: {
    padding: 10,
    borderRadius: 8,
    borderWidth: 1,
    margin: 10,
  },
  statusLabel: { fontSize: 13, fontWeight: "700" },
  statusExplain: { fontSize: 11, color: "#94a3b8", marginTop: 4 },
  section: { padding: 10 },
  sectionTitle: {
    fontSize: 12,
    fontWeight: "700",
    color: "#e2e8f0",
    marginBottom: 6,
  },
  diffRow: {
    backgroundColor: "#1e293b",
    padding: 8,
    marginBottom: 6,
    borderRadius: 6,
    borderLeftWidth: 3,
  },
  diffField: {
    fontSize: 11,
    fontWeight: "700",
    marginBottom: 4,
  },
  diffContent: {
    flexDirection: "row",
    gap: 8,
  },
  diffCol: { flex: 1 },
  diffColLabel: {
    fontSize: 9,
    color: "#64748b",
    fontWeight: "600",
  },
  diffValue: {
    fontSize: 10,
    color: "#e2e8f0",
    fontFamily: "monospace",
    marginTop: 2,
  },
  sideBySide: {
    flexDirection: "row",
    gap: 8,
  },
  jsonCol: { flex: 1 },
  jsonColLabel: {
    fontSize: 10,
    fontWeight: "600",
    color: "#94a3b8",
    marginBottom: 4,
  },
  jsonBlock: {
    backgroundColor: "#020617",
    borderRadius: 6,
    padding: 8,
    borderWidth: 1,
    borderColor: "#33415566",
  },
  jsonText: {
    fontSize: 9,
    color: "#e2e8f0",
    fontFamily: "monospace",
  },
  footer: {
    padding: 10,
    borderTopWidth: 1,
    borderTopColor: "#334155",
    alignItems: "flex-end",
  },
  closeBtn: {
    backgroundColor: "#334155",
    paddingHorizontal: 16,
    paddingVertical: 8,
    borderRadius: 6,
  },
  closeBtnText: { color: "#e2e8f0", fontWeight: "600", fontSize: 12 },
});
