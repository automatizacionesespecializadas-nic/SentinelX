/**
 * SentinelX — Preview Docs Explorer (Iter 54, Fase B)
 * ═══════════════════════════════════════════════════
 * Submodal que se abre desde BackupsManager cuando el super_admin
 * expande una colección del preview y quiere:
 *   • Ver TODOS los docs paginados (no solo los 10 samples)
 *   • Buscar por texto
 *   • Seleccionar granularmente cuáles docs recuperar/revertir/borrar
 *   • Abrir el detalle side-by-side (backup vs prod) de UN doc
 *
 * Estado que devuelve al parent (via onSelectionChange):
 *   {
 *     [category: "missing"|"modified"|"extra"]: Set<doc_id_string>
 *   }
 *
 * Design: full-screen modal (dentro del modal padre "Restaurar"),
 * con Tabs para las 3 categorías + lista virtualizada + buscador.
 */
import React, { useCallback, useEffect, useState } from "react";
import {
  ActivityIndicator,
  FlatList,
  Modal,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import {
  ChevronLeft,
  ChevronRight,
  Eye,
  Search,
  Trash2,
  X,
} from "lucide-react-native";
import { api } from "@/src/api/client";
import DocDetailModal from "./DocDetailModal";

type Category = "missing" | "modified" | "extra";

type Doc = Record<string, any>;

type PageResponse = {
  docs: Doc[];
  total: number;
  page: number;
  limit: number;
  total_pages: number;
  category: string;
  coll: string;
  ids_truncated: boolean;
};

export type SelectionMap = {
  missing: Set<string>;
  modified: Set<string>;
  extra: Set<string>;
};

type Props = {
  visible: boolean;
  onClose: () => void;
  previewId: string;
  collName: string;
  counts: {
    missing_in_prod: number;
    modified: number;
    extra_in_prod: number;
  };
  initialSelection?: SelectionMap;
  onSelectionChange: (sel: SelectionMap) => void;
};

const CATEGORY_META: Record<
  Category,
  { label: string; color: string; icon: string }
> = {
  missing: { label: "Recuperables", color: "#10b981", icon: "🟢" },
  modified: { label: "Modificados", color: "#f59e0b", icon: "🟡" },
  extra: { label: "Nuevos en prod", color: "#ef4444", icon: "🔴" },
};

const PAGE_SIZE = 20;

export default function PreviewDocsExplorer({
  visible,
  onClose,
  previewId,
  collName,
  counts,
  initialSelection,
  onSelectionChange,
}: Props) {
  const [activeTab, setActiveTab] = useState<Category>("missing");
  const [search, setSearch] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [page, setPage] = useState(1);
  const [data, setData] = useState<PageResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [selection, setSelection] = useState<SelectionMap>(
    initialSelection ?? {
      missing: new Set(),
      modified: new Set(),
      extra: new Set(),
    },
  );

  const [detailDocId, setDetailDocId] = useState<string | null>(null);

  // Debounce search (300ms) para no saturar el backend
  useEffect(() => {
    const t = setTimeout(() => setDebouncedSearch(search.trim()), 300);
    return () => clearTimeout(t);
  }, [search]);

  const fetchPage = useCallback(async () => {
    if (!visible) return;
    setLoading(true);
    setError(null);
    try {
      const params = new URLSearchParams({
        category: activeTab,
        page: String(page),
        limit: String(PAGE_SIZE),
      });
      if (debouncedSearch) params.set("search", debouncedSearch);
      const res = await api.get<PageResponse>(
        `/db-admin/backups/restore-preview/${previewId}/collections/${encodeURIComponent(
          collName,
        )}/docs?${params.toString()}`,
      );
      if (!res.ok) throw new Error(res.error);
      setData(res.data);
    } catch (e: any) {
      setError(String(e?.message || e));
      setData(null);
    } finally {
      setLoading(false);
    }
  }, [activeTab, page, debouncedSearch, previewId, collName, visible]);

  useEffect(() => {
    fetchPage();
  }, [fetchPage]);

  // Reset página cuando cambia tab o search
  useEffect(() => {
    setPage(1);
  }, [activeTab, debouncedSearch]);

  const toggleDoc = useCallback(
    (docId: string) => {
      setSelection((prev) => {
        const next = { ...prev };
        const s = new Set(next[activeTab]);
        if (s.has(docId)) s.delete(docId);
        else s.add(docId);
        next[activeTab] = s;
        onSelectionChange(next);
        return next;
      });
    },
    [activeTab, onSelectionChange],
  );

  const toggleAllInPage = useCallback(() => {
    if (!data?.docs?.length) return;
    setSelection((prev) => {
      const next = { ...prev };
      const s = new Set(next[activeTab]);
      const pageIds = data.docs.map((d) => String(d._id));
      const allSelected = pageIds.every((id) => s.has(id));
      pageIds.forEach((id) => {
        if (allSelected) s.delete(id);
        else s.add(id);
      });
      next[activeTab] = s;
      onSelectionChange(next);
      return next;
    });
  }, [data, activeTab, onSelectionChange]);

  const clearSelection = useCallback(() => {
    setSelection((prev) => {
      const next = { ...prev, [activeTab]: new Set<string>() };
      onSelectionChange(next);
      return next;
    });
  }, [activeTab, onSelectionChange]);

  const selectAllInCategory = useCallback(async () => {
    // Trae TODOS los ids de la categoría actual (bulk). Solo primeras 5000.
    setLoading(true);
    try {
      // Fetch todas las páginas necesarias hasta obtener todo (max 5000)
      const allIds: string[] = [];
      let curPage = 1;
      let totalPages = 1;
      const bigLimit = 100;
      do {
        const params = new URLSearchParams({
          category: activeTab,
          page: String(curPage),
          limit: String(bigLimit),
        });
        if (debouncedSearch) params.set("search", debouncedSearch);
        const res = await api.get<PageResponse>(
          `/db-admin/backups/restore-preview/${previewId}/collections/${encodeURIComponent(
            collName,
          )}/docs?${params.toString()}`,
        );
        if (!res.ok) throw new Error(res.error);
        res.data.docs.forEach((d) => allIds.push(String(d._id)));
        totalPages = res.data.total_pages;
        curPage++;
      } while (curPage <= totalPages && allIds.length < 5000);

      setSelection((prev) => {
        const next = { ...prev };
        next[activeTab] = new Set(allIds);
        onSelectionChange(next);
        return next;
      });
    } catch (e: any) {
      setError(String(e?.message || e));
    } finally {
      setLoading(false);
    }
  }, [activeTab, debouncedSearch, previewId, collName, onSelectionChange]);

  const currentSel = selection[activeTab];
  const meta = CATEGORY_META[activeTab];

  const catCount =
    activeTab === "missing"
      ? counts.missing_in_prod
      : activeTab === "modified"
      ? counts.modified
      : counts.extra_in_prod;

  const renderDocSummary = (doc: Doc) => {
    // Muestra los 3 campos más relevantes del doc en una fila compacta
    const keys = [
      "nombre",
      "name",
      "titulo",
      "title",
      "codigo",
      "codigo_empleado",
      "email",
      "descripcion",
      "descripcion_corta",
    ];
    const parts: string[] = [];
    for (const k of keys) {
      if (doc[k] != null) {
        const v = String(doc[k]);
        parts.push(`${k}: ${v.slice(0, 40)}`);
        if (parts.length >= 3) break;
      }
    }
    return parts.length > 0 ? parts.join(" · ") : "(sin campos identificables)";
  };

  return (
    <Modal
      visible={visible}
      transparent
      animationType="slide"
      onRequestClose={onClose}
    >
      <View style={s.overlay}>
        <View style={s.container}>
          {/* Header */}
          <View style={s.header}>
            <Pressable onPress={onClose} style={s.iconBtn} hitSlop={8}>
              <ChevronLeft size={22} color="#94a3b8" />
            </Pressable>
            <View style={{ flex: 1 }}>
              <Text style={s.headerTitle}>{collName}</Text>
              <Text style={s.headerSubtitle}>
                Selección granular de documentos
              </Text>
            </View>
            <Pressable onPress={onClose} style={s.iconBtn} hitSlop={8}>
              <X size={20} color="#94a3b8" />
            </Pressable>
          </View>

          {/* Tabs */}
          <View style={s.tabs}>
            {(["missing", "modified", "extra"] as Category[]).map((cat) => {
              const m = CATEGORY_META[cat];
              const n =
                cat === "missing"
                  ? counts.missing_in_prod
                  : cat === "modified"
                  ? counts.modified
                  : counts.extra_in_prod;
              const selCount = selection[cat].size;
              const isActive = activeTab === cat;
              return (
                <Pressable
                  key={cat}
                  onPress={() => setActiveTab(cat)}
                  style={[
                    s.tab,
                    isActive && { borderBottomColor: m.color, borderBottomWidth: 2 },
                  ]}
                >
                  <Text
                    style={[
                      s.tabLabel,
                      isActive && { color: m.color, fontWeight: "700" },
                    ]}
                  >
                    {m.icon} {m.label}
                  </Text>
                  <Text style={s.tabCount}>
                    {n}
                    {selCount > 0 && (
                      <Text style={{ color: m.color }}>  ✓{selCount}</Text>
                    )}
                  </Text>
                </Pressable>
              );
            })}
          </View>

          {/* Search bar */}
          <View style={s.searchRow}>
            <View style={s.searchWrap}>
              <Search size={14} color="#64748b" />
              <TextInput
                style={s.searchInput}
                placeholder="Buscar en cualquier campo…"
                placeholderTextColor="#64748b"
                value={search}
                onChangeText={setSearch}
              />
              {!!search && (
                <Pressable onPress={() => setSearch("")} hitSlop={8}>
                  <X size={14} color="#64748b" />
                </Pressable>
              )}
            </View>
          </View>

          {/* Bulk actions */}
          <View style={s.bulkRow}>
            <Pressable onPress={toggleAllInPage} style={s.bulkBtn}>
              <Text style={s.bulkBtnText}>Página</Text>
            </Pressable>
            <Pressable
              onPress={selectAllInCategory}
              style={s.bulkBtn}
              disabled={catCount > 5000}
            >
              <Text style={s.bulkBtnText}>
                Todos ({catCount > 5000 ? "5000 max" : catCount})
              </Text>
            </Pressable>
            <Pressable
              onPress={clearSelection}
              style={[s.bulkBtn, { backgroundColor: "#33415555" }]}
            >
              <Trash2 size={12} color="#94a3b8" />
              <Text style={s.bulkBtnText}> Limpiar</Text>
            </Pressable>
            <View style={{ flex: 1 }} />
            <Text style={s.bulkCount}>
              {currentSel.size} seleccionados
            </Text>
          </View>

          {/* Lista */}
          <View style={{ flex: 1 }}>
            {loading && (
              <View style={s.center}>
                <ActivityIndicator color={meta.color} />
                <Text style={s.dim}>Cargando…</Text>
              </View>
            )}
            {!loading && error && (
              <View style={s.center}>
                <Text style={s.errorText}>❌ {error}</Text>
              </View>
            )}
            {!loading && !error && data && (
              <>
                {data.ids_truncated && (
                  <View style={s.warnBanner}>
                    <Text style={s.warnText}>
                      ⚠️ Esta categoría tiene más de 5000 docs. Solo se
                      muestran los primeros 5000. Usa la búsqueda para
                      filtrar.
                    </Text>
                  </View>
                )}
                {data.docs.length === 0 ? (
                  <View style={s.center}>
                    <Text style={s.dim}>
                      {debouncedSearch
                        ? `Sin resultados para "${debouncedSearch}"`
                        : "No hay documentos en esta categoría."}
                    </Text>
                  </View>
                ) : (
                  <FlatList
                    data={data.docs}
                    keyExtractor={(d) => String(d._id)}
                    renderItem={({ item: doc }) => {
                      const docId = String(doc._id);
                      const isSel = currentSel.has(docId);
                      return (
                        <Pressable
                          onPress={() => toggleDoc(docId)}
                          style={[
                            s.docRow,
                            isSel && {
                              borderColor: meta.color,
                              backgroundColor: meta.color + "15",
                            },
                          ]}
                        >
                          <View
                            style={[
                              s.checkbox,
                              isSel && {
                                backgroundColor: meta.color,
                                borderColor: meta.color,
                              },
                            ]}
                          >
                            {isSel && (
                              <Text style={s.checkmark}>✓</Text>
                            )}
                          </View>
                          <View style={{ flex: 1 }}>
                            <Text style={s.docId}>_id: {docId}</Text>
                            <Text style={s.docSummary}>
                              {renderDocSummary(doc)}
                            </Text>
                          </View>
                          <Pressable
                            onPress={(e) => {
                              e.stopPropagation?.();
                              setDetailDocId(docId);
                            }}
                            style={s.detailBtn}
                            hitSlop={8}
                          >
                            <Eye size={14} color="#94a3b8" />
                          </Pressable>
                        </Pressable>
                      );
                    }}
                    ItemSeparatorComponent={() => <View style={{ height: 4 }} />}
                    contentContainerStyle={{ padding: 8 }}
                  />
                )}
              </>
            )}
          </View>

          {/* Pagination */}
          {data && data.total_pages > 1 && (
            <View style={s.pagination}>
              <Pressable
                onPress={() => setPage((p) => Math.max(1, p - 1))}
                disabled={page <= 1}
                style={[s.pageBtn, page <= 1 && { opacity: 0.3 }]}
              >
                <ChevronLeft size={16} color="#e2e8f0" />
              </Pressable>
              <Text style={s.pageText}>
                Página {page} de {data.total_pages} ({data.total} docs)
              </Text>
              <Pressable
                onPress={() =>
                  setPage((p) => Math.min(data.total_pages, p + 1))
                }
                disabled={page >= data.total_pages}
                style={[
                  s.pageBtn,
                  page >= data.total_pages && { opacity: 0.3 },
                ]}
              >
                <ChevronRight size={16} color="#e2e8f0" />
              </Pressable>
            </View>
          )}
        </View>

        {/* Doc detail modal */}
        {detailDocId && (
          <DocDetailModal
            visible={!!detailDocId}
            onClose={() => setDetailDocId(null)}
            previewId={previewId}
            collName={collName}
            docId={detailDocId}
          />
        )}
      </View>
    </Modal>
  );
}

const s = StyleSheet.create({
  overlay: {
    flex: 1,
    backgroundColor: "#000000dd",
    justifyContent: "flex-end",
  },
  container: {
    backgroundColor: "#0f172a",
    borderTopLeftRadius: 16,
    borderTopRightRadius: 16,
    height: "90%",
    borderWidth: 1,
    borderColor: "#334155",
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    padding: 12,
    gap: 8,
    borderBottomWidth: 1,
    borderBottomColor: "#334155",
  },
  headerTitle: { fontSize: 15, fontWeight: "700", color: "#e2e8f0" },
  headerSubtitle: { fontSize: 10, color: "#64748b" },
  iconBtn: {
    padding: 4,
  },
  tabs: {
    flexDirection: "row",
    borderBottomWidth: 1,
    borderBottomColor: "#334155",
  },
  tab: {
    flex: 1,
    padding: 10,
    alignItems: "center",
    borderBottomWidth: 2,
    borderBottomColor: "transparent",
  },
  tabLabel: { fontSize: 11, color: "#94a3b8" },
  tabCount: { fontSize: 10, color: "#64748b", marginTop: 2 },
  searchRow: { padding: 8 },
  searchWrap: {
    flexDirection: "row",
    alignItems: "center",
    backgroundColor: "#1e293b",
    borderRadius: 8,
    borderWidth: 1,
    borderColor: "#334155",
    paddingHorizontal: 10,
    paddingVertical: 6,
    gap: 6,
  },
  searchInput: {
    flex: 1,
    color: "#e2e8f0",
    fontSize: 12,
    padding: 0,
  },
  bulkRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 8,
    paddingBottom: 6,
  },
  bulkBtn: {
    flexDirection: "row",
    alignItems: "center",
    backgroundColor: "#1e293b",
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 6,
    borderWidth: 1,
    borderColor: "#334155",
    gap: 2,
  },
  bulkBtnText: { fontSize: 10, color: "#e2e8f0", fontWeight: "600" },
  bulkCount: { fontSize: 10, color: "#94a3b8" },
  center: {
    flex: 1,
    justifyContent: "center",
    alignItems: "center",
    padding: 20,
    gap: 6,
  },
  dim: { fontSize: 11, color: "#64748b" },
  errorText: { fontSize: 11, color: "#ef4444", textAlign: "center" },
  warnBanner: {
    backgroundColor: "#f59e0b22",
    borderColor: "#f59e0b",
    borderWidth: 1,
    padding: 6,
    margin: 8,
    borderRadius: 6,
  },
  warnText: { fontSize: 10, color: "#f59e0b" },
  docRow: {
    flexDirection: "row",
    alignItems: "center",
    padding: 10,
    backgroundColor: "#1e293b",
    borderRadius: 8,
    borderWidth: 1,
    borderColor: "#334155",
    gap: 10,
  },
  checkbox: {
    width: 18,
    height: 18,
    borderRadius: 4,
    borderWidth: 1.5,
    borderColor: "#64748b",
    justifyContent: "center",
    alignItems: "center",
  },
  checkmark: { color: "#0f172a", fontWeight: "800", fontSize: 12 },
  docId: {
    fontSize: 10,
    color: "#64748b",
    fontFamily: "monospace",
  },
  docSummary: { fontSize: 11, color: "#e2e8f0", marginTop: 2 },
  detailBtn: {
    padding: 4,
    borderRadius: 4,
    backgroundColor: "#33415588",
  },
  pagination: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    padding: 8,
    gap: 12,
    borderTopWidth: 1,
    borderTopColor: "#334155",
  },
  pageBtn: {
    padding: 6,
    backgroundColor: "#1e293b",
    borderRadius: 6,
    borderWidth: 1,
    borderColor: "#334155",
  },
  pageText: { fontSize: 11, color: "#e2e8f0" },
});
