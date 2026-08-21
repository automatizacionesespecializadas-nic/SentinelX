/**
 * SentinelX — Backups Manager (Iter 50)
 *
 * Panel super_admin para gestionar targets de backup diario a Google Drive.
 * Se renderiza como pestaña interna dentro de DbAdminPanel.
 *
 * Features:
 *   • CRUD de targets (nombre, URI Mongo cifrado, activo/inactivo)
 *   • Ejecutar backup on-demand (con progress + resultado)
 *   • Ver historial de últimas 30 corridas
 *   • Health check (mongodump + Drive + scheduler)
 *   • Test de URI antes de crear/guardar
 *   • Estado visual: running / success / failed / never
 */
import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  Linking,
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
  Activity,
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  Cloud,
  CloudOff,
  Clock,
  Database,
  Download,
  Eye,
  HardDrive,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Settings,
  Trash2,
  X,
} from "lucide-react-native";
import { api } from "@/src/api/client";
import { useTheme } from "@/src/context/ThemeContext";
import { colors as themeColors } from "@/src/theme";
import PreviewDocsExplorer, {
  type SelectionMap,
} from "./backup/PreviewDocsExplorer";

type BackupTarget = {
  id: string;
  name: string;
  display_name: string;
  mongo_uri_masked: string;
  app_url: string | null;
  active: boolean;
  last_run_status: "success" | "failed" | "never" | "running" | "aborted" | null;
  last_run_at: string | null;
  last_run_size_bytes: number | null;
  last_run_duration_ms: number | null;
  last_run_error: string | null;
  last_run_file_name: string | null;
  last_run_remote_file_id: string | null;
  created_at: string;
  updated_at: string;
  is_running_now: boolean;
  is_restoring_now?: boolean;
};

type DriveBackup = {
  id: string;
  name: string;
  size: number;
  createdTime: string;
};

type RestoreEntry = {
  id: string;
  started_at: string;
  finished_at: string;
  duration_ms: number;
  status: string;
  source_file_id: string;
  source_file_name: string | null;
  downloaded_bytes: number;
  drop: boolean;
  admin_user_id: string;
  error: string | null;
  mongorestore_rc: number | null;
  mongorestore_stderr_tail: string | null;
};

// Iter 53 — Diff-Preview Restore
type CollectionDiff = {
  name: string;
  backup_count: number;
  prod_count: number;
  missing_in_prod: number;
  extra_in_prod: number;
  modified: number;
  identical: number;
  samples: {
    missing_in_prod?: Record<string, any>[];
    extra_in_prod?: Record<string, any>[];
    modified?: Record<string, any>[];
  };
  error?: string;
};

type RestorePreview = {
  id: string;
  target_id: string;
  target_display_name: string | null;
  drive_file_id: string;
  backup_file_name: string | null;
  status: "running" | "ready" | "failed";
  error: string | null;
  collections: CollectionDiff[];
  totals: {
    missing_in_prod: number;
    extra_in_prod: number;
    modified: number;
  };
  applied: boolean;
  applied_at: string | null;
  duration_ms: number;
  expires_at: string;
  temp_db_name?: string;
  // Iter 55.5 — Fire-and-forget apply tracking
  apply_status?: "running" | "completed" | "failed" | null;
  apply_error?: string | null;
  apply_result?: any;
  apply_started_at?: string | null;
  apply_finished_at?: string | null;
};

type BackupRun = {
  id: string;
  started_at: string;
  finished_at: string;
  duration_ms: number;
  status: string;
  file_name: string | null;
  size_bytes: number;
  remote_file_id: string | null;
  pruned_local_count: number;
  pruned_remote_count: number;
  error: string | null;
  mongodump_rc: number | null;
  mongodump_stderr_tail: string | null;
};

type HealthCheck = {
  mongodump_ok: boolean;
  mongodump_path: string | null;
  drive_ok: boolean | null;
  drive_info: any;
  drive_error: string | null;
  scheduler_running: boolean;
  scheduler_next_run: string | null;
  scheduler_timezone: string;
  backup_time_local: string;
};

const fmtBytes = (n?: number | null) => {
  if (!n || n <= 0) return "—";
  const u = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < u.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(v >= 100 ? 0 : 1)} ${u[i]}`;
};
const fmtMs = (n?: number | null) => {
  if (!n) return "—";
  if (n < 1000) return `${n}ms`;
  if (n < 60000) return `${(n / 1000).toFixed(1)}s`;
  return `${Math.floor(n / 60000)}m ${Math.floor((n % 60000) / 1000)}s`;
};
const fmtDate = (iso?: string | null) => {
  if (!iso) return "—";
  try {
    const d = new Date(iso);
    return d.toLocaleString("es-GT", {
      timeZone: "America/Guatemala",
      dateStyle: "short",
      timeStyle: "medium",
    });
  } catch {
    return iso;
  }
};

const STATUS_META: Record<
  string,
  { color: string; bg: string; icon: any; label: string }
> = {
  success: { color: "#16a34a", bg: "#16a34a20", icon: Check, label: "Éxito" },
  failed: { color: "#dc2626", bg: "#dc262620", icon: X, label: "Falló" },
  running: { color: "#3b82f6", bg: "#3b82f620", icon: Activity, label: "Corriendo" },
  aborted: { color: "#f97316", bg: "#f9731620", icon: X, label: "Abortado" },
  never: { color: "#94a3b8", bg: "#94a3b820", icon: Clock, label: "Nunca" },
};

export default function BackupsManager() {
  const { isDark } = useTheme();
  const s = styles(isDark);

  const [targets, setTargets] = useState<BackupTarget[]>([]);
  const [loading, setLoading] = useState(false);
  const [health, setHealth] = useState<HealthCheck | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busyTargetId, setBusyTargetId] = useState<string | null>(null);
  const [runResult, setRunResult] = useState<{ target: string; msg: string; ok: boolean } | null>(
    null,
  );

  // Modal state
  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<BackupTarget | null>(null);
  const [formName, setFormName] = useState("");
  const [formDisplayName, setFormDisplayName] = useState("");
  const [formUri, setFormUri] = useState("");
  const [formAppUrl, setFormAppUrl] = useState("");
  const [formActive, setFormActive] = useState(true);
  const [formSaving, setFormSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<{ ok: boolean; msg: string } | null>(null);
  const [testing, setTesting] = useState(false);

  // Delete confirmation state — Iter 50.7 usamos Modal, no Alert.alert
  // (Alert.alert es poco confiable en React Native Web, los onPress
  // callbacks a veces no disparan).
  const [deleteTarget2, setDeleteTarget2] = useState<BackupTarget | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);

  // Expanded target (para ver history/detalles)
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [historyById, setHistoryById] = useState<Record<string, BackupRun[]>>({});
  const [loadingHistoryId, setLoadingHistoryId] = useState<string | null>(null);

  // Iter 51 — Restore modal state
  const [restoreOpen, setRestoreOpen] = useState<BackupTarget | null>(null);
  const [restoreLoading, setRestoreLoading] = useState(false);
  const [restoreBackups, setRestoreBackups] = useState<DriveBackup[]>([]);
  const [restoreSelected, setRestoreSelected] = useState<DriveBackup | null>(null);
  const [restoreDrop, setRestoreDrop] = useState(false);
  const [restoreConfirmText, setRestoreConfirmText] = useState("");
  const [restoreSubmitting, setRestoreSubmitting] = useState(false);
  const [restoreError, setRestoreError] = useState<string | null>(null);
  // Iter 55.7 — Sugerencia de cambio de modo cuando el guardarraíl detecta
  // que las colecciones seleccionadas no tienen docs para el modo actual
  // pero SÍ tienen para otro modo (típico: usuario elige "recover_deleted"
  // sobre docs que en realidad están "modified" en prod).
  const [suggestedMode, setSuggestedMode] = useState<{
    mode: "recover_deleted" | "apply_modifications" | "delete_extras";
    label: string;
    count: number;
  } | null>(null);
  const [restoreHistory, setRestoreHistory] = useState<RestoreEntry[]>([]);

  // Iter 53 — Diff-Preview Restore state
  // Fases del modal: 'pick' (elegir archive) → 'analyzing' (poll) → 'diff' (ver
  // resumen y elegir modo) → 'applying' → 'done'.
  type Phase = "pick" | "analyzing" | "diff" | "applying" | "done";
  const [phase, setPhase] = useState<Phase>("pick");
  const [preview, setPreview] = useState<RestorePreview | null>(null);
  const [previewId, setPreviewId] = useState<string | null>(null);
  const [applyMode, setApplyMode] = useState<
    | "recover_deleted"
    | "apply_modifications"
    | "both"
    | "delete_extras"
    | "full_restore"
  >("recover_deleted");
  const [selectedCols, setSelectedCols] = useState<Set<string>>(new Set());
  const [applyConfirm, setApplyConfirm] = useState("");
  const [applyResult, setApplyResult] = useState<any>(null);
  const [expandedColl, setExpandedColl] = useState<string | null>(null);

  // Iter 54 — Selección granular por doc (por colección + categoría)
  // Estructura: { [collName]: { missing: Set, modified: Set, extra: Set } }
  type GranularSel = Record<
    string,
    { missing: Set<string>; modified: Set<string>; extra: Set<string> }
  >;
  const [granularSel, setGranularSel] = useState<GranularSel>({});
  const [explorerColl, setExplorerColl] = useState<string | null>(null);
  const [deleteExtrasConfirm, setDeleteExtrasConfirm] = useState("");

  // ═══════════════════════════════════════════════════════════════
  // Data loaders
  // ═══════════════════════════════════════════════════════════════
  const loadTargets = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.get<{ targets: BackupTarget[]; total: number }>(
        "/db-admin/backups/targets",
      );
      if (!res.ok) throw new Error(res.error);
      // Iter 50.9 — Detecta transición running → success/failed/aborted
      // desde el polling, y muestra el toast de resultado automáticamente
      // (porque el /run ahora es fire-and-forget y no devuelve el resultado
      // sincrónicamente).
      setTargets((prev) => {
        const prevById: Record<string, BackupTarget> = {};
        prev.forEach((p) => { prevById[p.id] = p; });
        for (const nt of res.data.targets) {
          const p = prevById[nt.id];
          if (
            p &&
            p.last_run_status === "running" &&
            nt.last_run_status &&
            nt.last_run_status !== "running"
          ) {
            const ok = nt.last_run_status === "success";
            setRunResult({
              target: nt.display_name,
              ok,
              msg: ok
                ? `Backup exitoso — ${fmtBytes(nt.last_run_size_bytes || 0)} en ${fmtMs(
                    nt.last_run_duration_ms || 0,
                  )}`
                : nt.last_run_status === "aborted"
                ? `Backup abortado — ${nt.last_run_error || "sin detalle"}`
                : `Error: ${nt.last_run_error || "desconocido"}`,
            });
          }
        }
        return res.data.targets;
      });
    } catch (e: any) {
      setError(String(e?.message || e));
    } finally {
      setLoading(false);
    }
  }, []);

  const loadHealth = useCallback(async () => {
    try {
      const res = await api.get<HealthCheck>("/db-admin/backups/health");
      if (res.ok) setHealth(res.data);
    } catch {
      /* silent */
    }
  }, []);

  useEffect(() => {
    loadTargets();
    loadHealth();
  }, [loadTargets, loadHealth]);

  // Auto-refresh AGRESIVO cada 5s — resuelve el "estado transitorio" en que
  // el pod se acaba de resumir: bootstrap instala mongodump en background,
  // y en la primera carga el health devuelve mongodump_ok=false, pero al
  // segundo poll (5s después) ya está instalado.
  //
  // Iter 50.8 — PAUSAR el auto-refresh mientras hay un modal abierto o
  // se está guardando. Esto elimina el "Failed to fetch" que ocurría cuando
  // el POST /targets colisionaba con un GET /targets del polling.
  useEffect(() => {
    if (formOpen || formSaving || deleteTarget2 !== null || restoreOpen !== null) return;
    const t = setInterval(() => {
      loadHealth();
      loadTargets();
    }, 5000);
    return () => clearInterval(t);
  }, [loadHealth, loadTargets, formOpen, formSaving, deleteTarget2, restoreOpen]);

  // ═══════════════════════════════════════════════════════════════
  // Actions
  // ═══════════════════════════════════════════════════════════════
  const openCreate = () => {
    setEditing(null);
    setFormName("");
    setFormDisplayName("");
    setFormUri("");
    setFormAppUrl("");
    setFormActive(true);
    setFormError(null);
    setTestResult(null);
    setFormOpen(true);
  };

  const openEdit = (t: BackupTarget) => {
    setEditing(t);
    setFormName(t.name);
    setFormDisplayName(t.display_name);
    setFormUri(""); // vacío = no cambiar
    setFormAppUrl(t.app_url || "");
    setFormActive(t.active);
    setFormError(null);
    setTestResult(null);
    setFormOpen(true);
  };

  const testUri = async () => {
    if (!formUri.trim()) {
      setTestResult({ ok: false, msg: "Escribe un MongoDB URI para probar" });
      return;
    }
    setTesting(true);
    setTestResult(null);
    try {
      const res = await api.post<{ ok: boolean; error?: string; host?: string; dbs?: string[] }>(
        "/db-admin/backups/test-uri",
        { mongo_uri: formUri.trim() },
      );
      if (!res.ok) throw new Error(res.error);
      if (res.data.ok) {
        setTestResult({
          ok: true,
          msg: `Conectado a ${res.data.host || "?"} — ${(res.data.dbs || []).length} DBs visibles`,
        });
      } else {
        setTestResult({ ok: false, msg: res.data.error || "Fallo al conectar" });
      }
    } catch (e: any) {
      setTestResult({ ok: false, msg: String(e?.message || e) });
    } finally {
      setTesting(false);
    }
  };

  const saveTarget = async () => {
    setFormError(null);
    setFormSaving(true);
    try {
      if (editing) {
        // PUT — solo mandamos campos cambiados
        const body: any = {
          display_name: formDisplayName,
          active: formActive,
          app_url: formAppUrl.trim() || null,
        };
        if (formUri.trim()) body.mongo_uri = formUri.trim();
        const res = await api.put<BackupTarget>(
          `/db-admin/backups/targets/${editing.id}`,
          body,
        );
        if (!res.ok) throw new Error(res.error);
      } else {
        const res = await api.post<BackupTarget>("/db-admin/backups/targets", {
          name: formName.trim(),
          display_name: formDisplayName.trim(),
          mongo_uri: formUri.trim(),
          app_url: formAppUrl.trim() || null,
          active: formActive,
        });
        if (!res.ok) throw new Error(res.error);
      }
      setFormOpen(false);
      await loadTargets();
    } catch (e: any) {
      // Iter 50.8 — Aunque el fetch falle, el backend probablemente guardó.
      // Refrescamos la lista para verificar. Si el target aparece, cerramos
      // el modal en vez de mostrar el error confusamente.
      await loadTargets();
      setFormError(String(e?.message || e));
    } finally {
      setFormSaving(false);
    }
  };

  const runBackup = async (t: BackupTarget) => {
    setBusyTargetId(t.id);
    setRunResult(null);
    // Iter 50.9 — El endpoint /run ahora es fire-and-forget: retorna 202
    // en < 100 ms con `{started:true}`. El estado real del backup se
    // refleja vía auto-refresh de `loadTargets()` cada 5 s (progreso
    // "running" → "success"/"failed"). Esto elimina el timeout de 15 s
    // del cliente HTTP que dejaba a la UI mostrando "Sin respuesta del
    // servidor" aunque el backup se completara correctamente.
    setTargets((prev) =>
      prev.map((x) => (x.id === t.id ? { ...x, last_run_status: "running" } : x)),
    );
    try {
      const res = await api.post<{
        started: boolean;
        target_id: string;
        slug: string;
        message: string;
      }>(`/db-admin/backups/targets/${t.id}/run`, {});
      if (!res.ok) throw new Error(res.error);
      setRunResult({
        target: t.display_name,
        ok: true,
        msg:
          "Backup iniciado en segundo plano. El progreso se actualiza automáticamente cada 5 s.",
      });
    } catch (e: any) {
      setRunResult({
        target: t.display_name,
        ok: false,
        msg: String(e?.message || e),
      });
    } finally {
      setBusyTargetId(null);
      // Un refresh inmediato para reflejar el estado "running" persistido.
      await loadTargets();
    }
  };

  const deleteTarget = (t: BackupTarget) => {
    // Iter 50.7 — Web-safe: abrir Modal en lugar de Alert.alert.
    setDeleteTarget2(t);
  };

  const confirmDelete = async () => {
    if (!deleteTarget2) return;
    setDeleteBusy(true);
    try {
      const res = await api.delete<any>(
        `/db-admin/backups/targets/${deleteTarget2.id}`,
      );
      if (!res.ok) {
        setError(`No se pudo eliminar: ${res.error}`);
      }
    } catch (e: any) {
      setError(String(e?.message || e));
    } finally {
      setDeleteBusy(false);
      setDeleteTarget2(null);
      await loadTargets();
    }
  };

  const toggleActive = async (t: BackupTarget) => {
    await api.put<any>(`/db-admin/backups/targets/${t.id}`, { active: !t.active });
    await loadTargets();
  };

  const abortBackup = async (t: BackupTarget) => {
    setBusyTargetId(t.id);
    try {
      const res = await api.post<{ aborted: boolean; was_running: boolean; note?: string }>(
        `/db-admin/backups/targets/${t.id}/abort`,
        {},
      );
      if (!res.ok) throw new Error(res.error);
      setRunResult({
        target: t.display_name,
        ok: true,
        msg: res.data.aborted
          ? "Backup abortado correctamente."
          : `Sin efecto: ${res.data.note || "no había proceso corriendo"}`,
      });
    } catch (e: any) {
      setRunResult({
        target: t.display_name,
        ok: false,
        msg: `No se pudo abortar: ${e?.message || e}`,
      });
    } finally {
      setBusyTargetId(null);
      await loadTargets();
    }
  };

  const loadHistory = async (targetId: string) => {
    setLoadingHistoryId(targetId);
    try {
      const res = await api.get<{ runs: BackupRun[] }>(
        `/db-admin/backups/targets/${targetId}/history`,
      );
      if (res.ok) {
        setHistoryById((prev) => ({ ...prev, [targetId]: res.data.runs }));
      }
    } finally {
      setLoadingHistoryId(null);
    }
  };

  const toggleExpand = (t: BackupTarget) => {
    const next = expandedId === t.id ? null : t.id;
    setExpandedId(next);
    if (next && !historyById[t.id]) loadHistory(t.id);
  };

  // ═══════════════════════════════════════════════════════════════
  // Iter 51/53 — Restore de backup (diff-preview + apply)
  // ═══════════════════════════════════════════════════════════════

  // Iter 55.3 — Diagnóstico del target (conectividad + permisos)
  const runDiagnose = async (t: BackupTarget) => {
    try {
      const res = await api.get<any>(
        `/db-admin/backups/targets/${t.id}/diagnose`,
      );
      if (!res.ok) {
        Alert.alert("Diagnóstico falló", res.error || "unknown");
        return;
      }
      const r = res.data;
      // Construir mensaje humano-legible
      const failedChecks = (r.checks || []).filter((c: any) => c.status === "fail");
      const collChecks = (r.checks || []).filter((c: any) =>
        c.check?.startsWith("collection_")
      );
      const collsWithData = collChecks.filter((c: any) => c.detail?.has_data);
      const collsFailing = collChecks.filter((c: any) => c.status === "fail");
      const totalDocs = collChecks.reduce(
        (acc: number, c: any) =>
          acc + (typeof c.detail?.count === "number" ? c.detail.count : 0),
        0,
      );
      const summary =
        `Target: ${r.target_name} (db=${r.uri_db_name})\n\n` +
        `📊 Resumen:\n` +
        `• Colecciones con datos: ${collsWithData.length}/${collChecks.length}\n` +
        `• Colecciones sin acceso: ${collsFailing.length}\n` +
        `• Docs totales en colecciones testeadas: ${totalDocs}\n\n` +
        `⚠️ Checks fallidos: ${failedChecks.length}\n` +
        (failedChecks.length > 0
          ? failedChecks.slice(0, 5).map((c: any) => `- ${c.check}: ${c.detail}`).join("\n") + "\n\n"
          : "\n") +
        `📝 Conclusión:\n${r.conclusion}`;
      Alert.alert("Diagnóstico del target", summary);
    } catch (e: any) {
      Alert.alert("Error diagnóstico", String(e?.message || e));
    }
  };

  const openRestore = async (t: BackupTarget) => {
    setRestoreOpen(t);
    setPhase("pick");
    setPreview(null);
    setPreviewId(null);
    setApplyMode("recover_deleted");
    setSelectedCols(new Set());
    setApplyConfirm("");
    setApplyResult(null);
    setRestoreSelected(null);
    setRestoreDrop(false);
    setRestoreConfirmText("");
    setRestoreError(null);
    setRestoreBackups([]);
    setRestoreHistory([]);
    setRestoreLoading(true);
    try {
      const [avail, hist] = await Promise.all([
        api.get<{ backups: DriveBackup[] }>(
          `/db-admin/backups/targets/${t.id}/available-restores`,
        ),
        api.get<{ restores: RestoreEntry[] }>(
          `/db-admin/backups/targets/${t.id}/restores?limit=10`,
        ),
      ]);
      if (avail.ok) setRestoreBackups(avail.data.backups);
      else setRestoreError(avail.error);
      if (hist.ok) setRestoreHistory(hist.data.restores);
    } catch (e: any) {
      setRestoreError(String(e?.message || e));
    } finally {
      setRestoreLoading(false);
    }
  };

  const closeRestore = () => {
    // Iter 53 — Si hay un preview no aplicado, descártalo (drop del temp DB)
    if (previewId && !applyResult) {
      api.delete(`/db-admin/backups/restore-preview/${previewId}`).catch(() => {});
    }
    setRestoreOpen(null);
    setPhase("pick");
    setPreview(null);
    setPreviewId(null);
    setRestoreBackups([]);
    setRestoreHistory([]);
    setRestoreSelected(null);
    setRestoreDrop(false);
    setRestoreConfirmText("");
    setRestoreError(null);
    setSelectedCols(new Set());
    setApplyConfirm("");
    setApplyResult(null);
    // Iter 54 — cleanup granular
    setGranularSel({});
    setExplorerColl(null);
    setDeleteExtrasConfirm("");
  };

  // Iter 53 — Fase 1: iniciar análisis diff-preview
  const startAnalysis = async () => {
    if (!restoreOpen || !restoreSelected) return;
    setRestoreSubmitting(true);
    setRestoreError(null);
    try {
      const res = await api.post<{ preview_id: string; message: string }>(
        `/db-admin/backups/targets/${restoreOpen.id}/restore-preview`,
        { drive_file_id: restoreSelected.id },
      );
      if (!res.ok) throw new Error(res.error);
      setPreviewId(res.data.preview_id);
      setPhase("analyzing");
    } catch (e: any) {
      setRestoreError(String(e?.message || e));
    } finally {
      setRestoreSubmitting(false);
    }
  };

  // Iter 53 — Poll del preview mientras phase === "analyzing"
  useEffect(() => {
    if (phase !== "analyzing" || !previewId) return;
    let cancelled = false;
    const pollOnce = async () => {
      try {
        const res = await api.get<RestorePreview>(
          `/db-admin/backups/restore-preview/${previewId}`,
        );
        if (cancelled) return;
        if (!res.ok) throw new Error(res.error);
        const p = res.data;
        if (p.status === "ready") {
          setPreview(p);
          // Por default, marca sólo colecciones con missing_in_prod > 0
          const initial = new Set<string>();
          p.collections.forEach((c) => {
            if (c.missing_in_prod > 0) initial.add(c.name);
          });
          setSelectedCols(initial);
          setPhase("diff");
        } else if (p.status === "failed") {
          setRestoreError(p.error || "Análisis falló");
          setPhase("pick");
        }
      } catch (e: any) {
        if (!cancelled) {
          const msg = String(e?.message || e);
          // Si el preview expiró/no existe, resetear todo el estado
          // silenciosamente (el user puede volver a analizar).
          if (
            msg.includes("Preview no encontrado") ||
            msg.includes("no encontrado o expirado") ||
            msg.includes("404")
          ) {
            setPreviewId(null);
            setPreview(null);
            setPhase("pick");
            // No mostramos error — es un cleanup silencioso
          } else {
            setRestoreError(msg);
            setPhase("pick");
          }
        }
      }
    };
    const timer = setInterval(pollOnce, 3000);
    pollOnce();
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [phase, previewId]);

  // Iter 53 — Fase 3: aplicar cambios
  // Iter 55.5 — Fire-and-forget: dispara el apply, no espera resultado
  // síncrono. El polling en useEffect abajo actualiza el estado y
  // desemboca en "done" o vuelve a "diff" con error.
  const applyPreview = async () => {
    if (!preview || !previewId) return;
    // Iter 54 — Confirmación depende del modo
    if (applyMode === "delete_extras") {
      if (applyConfirm !== "BORRAR") {
        setRestoreError("Modo peligroso: escribe exactamente 'BORRAR' en el campo de confirmación.");
        return;
      }
      if (deleteExtrasConfirm !== "CONFIRMO BORRAR") {
        setRestoreError("Segunda confirmación requerida: escribe 'CONFIRMO BORRAR'.");
        return;
      }
    } else if (applyMode !== "full_restore" && applyConfirm !== "APLICAR") {
      setRestoreError("Debes escribir exactamente 'APLICAR' para confirmar.");
      return;
    }
    setPhase("applying");
    setRestoreError(null);
    setSuggestedMode(null);
    try {
      if (applyMode === "full_restore") {
        // Reutiliza el endpoint clásico de mongorestore contra prod.
        // Este ya es fire-and-forget en el backend.
        const res = await api.post<{ started: boolean }>(
          `/db-admin/backups/targets/${preview.target_id}/restore`,
          {
            drive_file_id: preview.drive_file_id,
            drop: restoreDrop,
            confirm: "RESTAURAR",
          },
        );
        if (!res.ok) throw new Error(res.error);
        // Full restore no usa preview polling; mostramos "iniciado" directo.
        setApplyResult({ full_restore: true, drop: restoreDrop });
        setPhase("done");
      } else {
        // Iter 54 — Compilar document_ids desde la selección granular.
        const categoryForMode: Record<string, "missing" | "modified" | "extra"> = {
          recover_deleted: "missing",
          apply_modifications: "modified",
          delete_extras: "extra",
        };
        const category = categoryForMode[applyMode];

        // Iter 55.6 — Validación pre-apply: si el usuario eligió colecciones
        // sin diffs relevantes para el modo actual, prevenir el apply para
        // evitar el confuso "0 insertados" y guiar al usuario.
        if (applyMode !== "both" && applyMode !== "all_safe") {
          const cols = Array.from(selectedCols);
          const targetCollections = cols.length > 0
            ? cols
            : preview.collections.map((c) => c.name);
          const fieldForMode: Record<string, keyof CollectionDiff> = {
            recover_deleted: "missing_in_prod",
            apply_modifications: "modified",
            delete_extras: "extra_in_prod",
          };
          const field = fieldForMode[applyMode];
          const relevantCount = preview.collections
            .filter((c) => targetCollections.includes(c.name))
            .reduce((sum, c) => sum + ((c[field] as number) || 0), 0);
          if (relevantCount === 0) {
            const modeLabel: Record<string, string> = {
              recover_deleted: "recuperar (missing_in_prod)",
              apply_modifications: "sobrescribir (modified)",
              delete_extras: "borrar (extra_in_prod)",
            };
            // Iter 55.7 — Detectar si las colecciones SELECCIONADAS tienen
            // datos para OTRO modo. Ejemplo: elegí "recover_deleted" pero
            // usuarios tiene 1 modified (no missing). En ese caso sugerimos
            // "apply_modifications" con un botón directo.
            const altModes: Array<{
              mode: "recover_deleted" | "apply_modifications" | "delete_extras";
              field: keyof CollectionDiff;
              label: string;
            }> = [
              { mode: "recover_deleted", field: "missing_in_prod", label: "Sólo recuperar eliminados" },
              { mode: "apply_modifications", field: "modified", label: "Sólo sobrescribir modificados" },
              { mode: "delete_extras", field: "extra_in_prod", label: "Borrar 'nuevos en prod'" },
            ];
            let bestAlt: typeof suggestedMode = null;
            for (const alt of altModes) {
              if (alt.mode === applyMode) continue;
              const altCount = preview.collections
                .filter((c) => targetCollections.includes(c.name))
                .reduce((sum, c) => sum + ((c[alt.field] as number) || 0), 0);
              if (altCount > 0 && (!bestAlt || altCount > bestAlt.count)) {
                bestAlt = { mode: alt.mode, label: alt.label, count: altCount };
              }
            }
            setSuggestedMode(bestAlt);

            const collsWithData = preview.collections
              .filter((c) => ((c[field] as number) || 0) > 0)
              .map((c) => `${c.name} (${c[field]})`);
            const suggestion = bestAlt
              ? ` En cambio, tienen ${bestAlt.count} documento(s) para "${bestAlt.label}". Usa el botón abajo para cambiar de modo.`
              : collsWithData.length > 0
                ? ` Las colecciones con datos para este modo son: ${collsWithData.slice(0, 5).join(", ")}${collsWithData.length > 5 ? "…" : ""}.`
                : " Ninguna colección del backup tiene documentos para este modo.";
            setRestoreError(
              `Las colecciones ${cols.length > 0 ? "seleccionadas" : "del backup"} no tienen documentos para ${modeLabel[applyMode] || applyMode}.${suggestion}`,
            );
            setPhase("diff");
            return;
          }
        }

        let document_ids: Record<string, string[]> | null = null;
        if (category && Object.keys(granularSel).length > 0) {
          document_ids = {};
          for (const [coll, cats] of Object.entries(granularSel)) {
            const ids = Array.from(cats[category] || []);
            if (ids.length > 0) document_ids[coll] = ids;
          }
          if (Object.keys(document_ids).length === 0) document_ids = null;
        }
        if (applyMode === "delete_extras" && !document_ids) {
          throw new Error(
            "Debes seleccionar docs individuales para el modo 'Borrar nuevos en prod'."
          );
        }

        const payload: any = {
          mode: applyMode,
          collections: Array.from(selectedCols),
          confirm: applyMode === "delete_extras" ? "BORRAR" : "APLICAR",
        };
        if (document_ids) payload.document_ids = document_ids;
        if (applyMode === "delete_extras") payload.confirm_delete = deleteExtrasConfirm;

        // Iter 55.5 — Fire-and-forget. Recibimos `{started: true}`
        // en < 200ms y el resultado real lo lee el polling useEffect
        // observando `apply_status` en el preview record.
        const res = await api.post<{ started: boolean; preview_id: string }>(
          `/db-admin/backups/restore-preview/${previewId}/apply`,
          payload,
        );
        if (!res.ok) throw new Error(res.error);
        // No cambiamos phase aquí — el polling detectará apply_status
        // y transicionará a "done" o volverá a "diff" con error.
      }
    } catch (e: any) {
      setRestoreError(String(e?.message || e));
      setPhase("diff"); // vuelve a diff para reintentar
    }
  };

  // Iter 55.5 — Poll del apply_status mientras phase === "applying".
  // El apply corre en background en el backend porque puede tomar
  // minutos (levantar mongod embebido + restaurar archive + aplicar
  // cambios). Este polling reemplaza la espera síncrona que causaba
  // "Sin respuesta del servidor (15s)" cuando el apply era lento.
  useEffect(() => {
    if (phase !== "applying" || !previewId || applyMode === "full_restore") return;
    let cancelled = false;
    const pollOnce = async () => {
      try {
        const res = await api.get<RestorePreview>(
          `/db-admin/backups/restore-preview/${previewId}`,
        );
        if (cancelled) return;
        if (!res.ok) throw new Error(res.error);
        const p = res.data;
        // apply_status refleja el estado real del task en background
        if (p.apply_status === "completed") {
          setApplyResult(p.apply_result || { completed: true });
          setPhase("done");
        } else if (p.apply_status === "failed") {
          setRestoreError(p.apply_error || "El apply falló");
          setPhase("diff"); // vuelve a diff para permitir reintento
        }
        // Si apply_status === "running" o null → seguimos pollear
      } catch (e: any) {
        if (!cancelled) {
          const msg = String(e?.message || e);
          // Si el preview expiró/no existe, no hay error real
          if (
            msg.includes("Preview no encontrado") ||
            msg.includes("no encontrado o expirado") ||
            msg.includes("404")
          ) {
            // Silencioso: puede ser transitorio. Reintentamos en el próximo tick.
            return;
          }
          // Otros errores de red son transitorios también — no cortamos
          // el polling. El backend eventualmente reportará status.
        }
      }
    };
    const timer = setInterval(pollOnce, 3000);
    pollOnce();
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [phase, previewId, applyMode]);

  const toggleColSelected = (name: string) => {
    setSelectedCols((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  };

  // Iter 55.6 — Auto-preselección de colecciones relevantes al modo.
  // Cuando el usuario cambia el modo de aplicación, ajustamos
  // automáticamente las colecciones marcadas a las que tengan diffs
  // relevantes al modo. Esto previene el error confuso "0 insertados"
  // por seleccionar la colección incorrecta.
  //
  // Solo aplica cuando estamos en fase "diff" y hay preview cargado.
  // No se dispara al abrir el modal por primera vez (eso lo hace el
  // useEffect del análisis inicial).
  const prevApplyModeRef = React.useRef<string>(applyMode);
  useEffect(() => {
    if (phase !== "diff" || !preview) return;
    // Solo reaccionamos si el modo CAMBIÓ (no al montar)
    if (prevApplyModeRef.current === applyMode) return;
    prevApplyModeRef.current = applyMode;

    // Para "full_restore", no importa la selección
    if (applyMode === "full_restore") return;

    // Determinar qué colecciones son relevantes al modo actual
    const isRelevant = (c: CollectionDiff): boolean => {
      switch (applyMode) {
        case "recover_deleted":
          return c.missing_in_prod > 0;
        case "apply_modifications":
          return c.modified > 0;
        case "delete_extras":
          return c.extra_in_prod > 0;
        case "both":
        case "all_safe":
          return c.missing_in_prod > 0 || c.modified > 0;
        default:
          return false;
      }
    };

    const relevant = new Set<string>();
    preview.collections.forEach((c) => {
      if (isRelevant(c)) relevant.add(c.name);
    });
    setSelectedCols(relevant);
    // Iter 55.7 — Al cambiar de modo manualmente, limpiar cualquier
    // sugerencia/error del guardarraíl previo.
    setRestoreError(null);
    setSuggestedMode(null);
  }, [applyMode, phase, preview]);

  // ═══════════════════════════════════════════════════════════════
  // Render
  // ═══════════════════════════════════════════════════════════════
  const activeCount = useMemo(() => targets.filter((t) => t.active).length, [targets]);
  const okCount = useMemo(
    () => targets.filter((t) => t.last_run_status === "success").length,
    [targets],
  );
  const failCount = useMemo(
    () => targets.filter((t) => t.last_run_status === "failed").length,
    [targets],
  );

  const isSlugValid = /^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$/.test(formName.trim());
  const isUriValid =
    !formUri.trim() ||
    /^(mongodb|mongodb\+srv):\/\//.test(formUri.trim());
  const canSave = editing
    ? formDisplayName.trim().length > 0 && isUriValid
    : formDisplayName.trim().length > 0 && isSlugValid && !!formUri.trim() && isUriValid;

  return (
    <ScrollView style={s.container} contentContainerStyle={s.contentInner}>
      {/* Header */}
      <View style={s.header}>
        <Cloud size={22} color={themeColors.tactical.telemetry} />
        <Text style={s.title}>Backups automáticos</Text>
        <View style={{ flex: 1 }} />
        <Pressable
          onPress={() => {
            loadTargets();
            loadHealth();
          }}
          style={s.btnGhost}
        >
          {loading ? <ActivityIndicator size="small" /> : <RefreshCw size={14} color="#3b82f6" />}
          <Text style={s.btnGhostText}>Refrescar</Text>
        </Pressable>
        <Pressable onPress={openCreate} style={s.btnPrimary}>
          <Plus size={14} color="#fff" />
          <Text style={s.btnText}>Añadir</Text>
        </Pressable>
      </View>

      {/* Summary chips */}
      <View style={s.summaryRow}>
        <View style={s.summaryCard}>
          <HardDrive size={16} color={themeColors.tactical.telemetry} />
          <Text style={s.summaryValue}>{targets.length}</Text>
          <Text style={s.summaryLabel}>Targets</Text>
        </View>
        <View style={s.summaryCard}>
          <Activity size={16} color="#3b82f6" />
          <Text style={[s.summaryValue, { color: "#3b82f6" }]}>{activeCount}</Text>
          <Text style={s.summaryLabel}>Activos</Text>
        </View>
        <View style={s.summaryCard}>
          <Check size={16} color="#16a34a" />
          <Text style={[s.summaryValue, { color: "#16a34a" }]}>{okCount}</Text>
          <Text style={s.summaryLabel}>Éxito</Text>
        </View>
        <View style={s.summaryCard}>
          <AlertTriangle size={16} color="#dc2626" />
          <Text style={[s.summaryValue, { color: "#dc2626" }]}>{failCount}</Text>
          <Text style={s.summaryLabel}>Fallos</Text>
        </View>
      </View>

      {/* Health card */}
      {health && (
        <View style={s.healthCard}>
          <View style={s.rowTight}>
            <Settings size={14} color={isDark ? "#f8fafc" : "#0f172a"} />
            <Text style={s.healthTitle}>Estado del sistema</Text>
          </View>
          <View style={s.healthGrid}>
            <View style={s.healthItem}>
              <Text style={s.healthLabel}>mongodump</Text>
              <View style={s.rowTight}>
                {health.mongodump_ok ? (
                  <Check size={12} color="#16a34a" />
                ) : (
                  <X size={12} color="#dc2626" />
                )}
                <Text style={s.healthValue}>{health.mongodump_ok ? "OK" : "No instalado"}</Text>
              </View>
            </View>
            <View style={s.healthItem}>
              <Text style={s.healthLabel}>Google Drive</Text>
              <View style={s.rowTight}>
                {health.drive_ok ? (
                  <Cloud size={12} color="#16a34a" />
                ) : (
                  <CloudOff size={12} color="#dc2626" />
                )}
                <Text style={s.healthValue}>{health.drive_ok ? "Conectado" : "Sin acceso"}</Text>
              </View>
            </View>
            <View style={s.healthItem}>
              <Text style={s.healthLabel}>Scheduler</Text>
              <View style={s.rowTight}>
                {health.scheduler_running ? (
                  <Activity size={12} color="#16a34a" />
                ) : (
                  <X size={12} color="#dc2626" />
                )}
                <Text style={s.healthValue}>
                  {health.scheduler_running ? "Corriendo" : "Parado"}
                </Text>
              </View>
            </View>
            <View style={s.healthItem}>
              <Text style={s.healthLabel}>Próxima corrida</Text>
              <Text style={s.healthValue} numberOfLines={1}>
                {health.backup_time_local} {"("}CST{")"}
              </Text>
            </View>
          </View>
          {health.scheduler_next_run && (
            <Text style={s.healthNext}>
              Siguiente: {fmtDate(health.scheduler_next_run)}
            </Text>
          )}
          {health.drive_error && (
            <Text style={s.healthErr}>Drive error: {health.drive_error}</Text>
          )}
        </View>
      )}

      {/* Errors global */}
      {error && (
        <View style={s.errorBox}>
          <AlertTriangle size={14} color="#dc2626" />
          <Text style={s.errorText}>{error}</Text>
        </View>
      )}

      {/* Run result flash */}
      {runResult && (
        <View style={[s.errorBox, runResult.ok && s.successBox]}>
          {runResult.ok ? (
            <Check size={14} color="#16a34a" />
          ) : (
            <AlertTriangle size={14} color="#dc2626" />
          )}
          <Text style={[s.errorText, runResult.ok && { color: "#166534" }]}>
            {runResult.target}: {runResult.msg}
          </Text>
          <Pressable onPress={() => setRunResult(null)} style={{ padding: 4 }}>
            <X size={12} color="#94a3b8" />
          </Pressable>
        </View>
      )}

      {/* Targets list */}
      {targets.length === 0 && !loading && (
        <View style={s.emptyBox}>
          <Database size={40} color="#94a3b8" />
          <Text style={s.emptyTitle}>Sin targets configurados</Text>
          <Text style={s.emptySub}>
            Añade tu primera DB para respaldar diariamente a Google Drive.
          </Text>
          <Pressable onPress={openCreate} style={s.btnPrimary}>
            <Plus size={14} color="#fff" />
            <Text style={s.btnText}>Añadir primer target</Text>
          </Pressable>
        </View>
      )}

      {targets.map((t) => {
        const meta = STATUS_META[t.last_run_status || "never"] || STATUS_META.never;
        const Icon = meta.icon;
        // Iter 50.8 — is_running_now viene del backend (indica proceso vivo).
        // Fallback a last_run_status para casos legacy o zombie.
        const isRunning =
          t.is_running_now ||
          t.last_run_status === "running" ||
          busyTargetId === t.id;
        const isExpanded = expandedId === t.id;
        return (
          <View key={t.id} style={s.targetCard}>
            <View style={s.targetHeader}>
              <Pressable onPress={() => toggleExpand(t)} style={s.targetInfo}>
                {isExpanded ? (
                  <ChevronDown size={14} color="#64748b" />
                ) : (
                  <ChevronRight size={14} color="#64748b" />
                )}
                <View style={{ flex: 1 }}>
                  <View style={s.rowTight}>
                    <Text style={s.targetName}>{t.display_name}</Text>
                    <View style={[s.statusBadge, { backgroundColor: meta.bg }]}>
                      <Icon size={10} color={meta.color} />
                      <Text style={[s.statusBadgeText, { color: meta.color }]}>{meta.label}</Text>
                    </View>
                    {!t.active && (
                      <View style={s.inactiveBadge}>
                        <Text style={s.inactiveBadgeText}>Inactivo</Text>
                      </View>
                    )}
                  </View>
                  <Text style={s.targetSlug} numberOfLines={1}>
                    {t.name} · {t.mongo_uri_masked}
                  </Text>
                  {t.app_url && (
                    <TouchableOpacity
                      onPress={() => Linking.openURL(t.app_url as string)}
                      style={{ marginTop: 2 }}
                    >
                      <Text style={s.targetLink} numberOfLines={1}>
                        🔗 {t.app_url}
                      </Text>
                    </TouchableOpacity>
                  )}
                  {t.last_run_at && (
                    <Text style={s.targetMeta}>
                      Última: {fmtDate(t.last_run_at)} · {fmtBytes(t.last_run_size_bytes)} ·{" "}
                      {fmtMs(t.last_run_duration_ms)}
                    </Text>
                  )}
                  {t.last_run_error && (
                    <Text style={s.targetErr} numberOfLines={2}>
                      ❌ {t.last_run_error}
                    </Text>
                  )}
                </View>
              </Pressable>
            </View>

            <View style={s.actionsRow}>
              {isRunning ? (
                <Pressable
                  onPress={() => abortBackup(t)}
                  disabled={busyTargetId === t.id}
                  style={[s.btnMini, s.btnMiniDanger]}
                >
                  <X size={12} color="#fff" />
                  <Text style={s.btnMiniText}>Abortar</Text>
                </Pressable>
              ) : (
                <Pressable
                  onPress={() => runBackup(t)}
                  disabled={busyTargetId === t.id}
                  style={[
                    s.btnMini,
                    s.btnMiniPrimary,
                    busyTargetId === t.id && s.btnDisabled,
                  ]}
                >
                  {busyTargetId === t.id ? (
                    <ActivityIndicator size="small" color="#fff" />
                  ) : (
                    <Play size={12} color="#fff" />
                  )}
                  <Text style={s.btnMiniText}>Ejecutar</Text>
                </Pressable>
              )}
              <Pressable onPress={() => openEdit(t)} style={[s.btnMini, s.btnMiniSecondary]}>
                <Settings size={12} color="#fff" />
                <Text style={s.btnMiniText}>Editar</Text>
              </Pressable>
              <Pressable
                onPress={() => openRestore(t)}
                disabled={isRunning || !!t.is_restoring_now}
                style={[
                  s.btnMini,
                  s.btnMiniWarn,
                  (isRunning || !!t.is_restoring_now) && s.btnDisabled,
                ]}
              >
                {t.is_restoring_now ? (
                  <ActivityIndicator size="small" color="#fff" />
                ) : (
                  <RotateCcw size={12} color="#fff" />
                )}
                <Text style={s.btnMiniText}>
                  {t.is_restoring_now ? "Restaurando…" : "Restaurar"}
                </Text>
              </Pressable>
              {/* Iter 55.3 — Diagnóstico */}
              <Pressable
                onPress={() => runDiagnose(t)}
                style={[s.btnMini, { backgroundColor: "#0891b2" }]}
              >
                <Text style={s.btnMiniText}>🔍 Diag</Text>
              </Pressable>
              <Pressable onPress={() => toggleActive(t)} style={[s.btnMini, s.btnMiniGhost]}>
                <Text style={s.btnMiniGhostText}>
                  {t.active ? "Desactivar" : "Activar"}
                </Text>
              </Pressable>
              <Pressable onPress={() => deleteTarget(t)} style={[s.btnMini, s.btnMiniDanger]}>
                <Trash2 size={12} color="#fff" />
              </Pressable>
            </View>

            {/* Expanded: history */}
            {isExpanded && (
              <View style={s.historyBox}>
                <Text style={s.historyTitle}>Historial (últimas 30 corridas)</Text>
                {loadingHistoryId === t.id ? (
                  <ActivityIndicator size="small" />
                ) : (historyById[t.id] || []).length === 0 ? (
                  <Text style={s.hint}>Sin corridas todavía.</Text>
                ) : (
                  (historyById[t.id] || []).map((r) => {
                    const rm = STATUS_META[r.status] || STATUS_META.never;
                    return (
                      <View key={r.id} style={s.historyItem}>
                        <View style={s.rowTight}>
                          <View style={[s.historyDot, { backgroundColor: rm.color }]} />
                          <Text style={s.historyDate}>{fmtDate(r.started_at)}</Text>
                          <View style={{ flex: 1 }} />
                          <Text style={[s.historyStatus, { color: rm.color }]}>
                            {rm.label}
                          </Text>
                        </View>
                        <Text style={s.historyMeta}>
                          {fmtBytes(r.size_bytes)} · {fmtMs(r.duration_ms)}
                          {r.pruned_local_count ? ` · prune local: ${r.pruned_local_count}` : ""}
                          {r.pruned_remote_count
                            ? ` · prune remote: ${r.pruned_remote_count}`
                            : ""}
                        </Text>
                        {r.file_name && (
                          <Text style={s.historyFile}>📄 {r.file_name}</Text>
                        )}
                        {r.error && (
                          <Text style={s.historyError} numberOfLines={3}>
                            {r.error}
                          </Text>
                        )}
                      </View>
                    );
                  })
                )}
              </View>
            )}
          </View>
        );
      })}

      {/* Form modal — patrón backdrop-explícito para evitar cierre al clickear content */}
      <Modal
        visible={formOpen}
        transparent
        animationType="fade"
        onRequestClose={() => !formSaving && setFormOpen(false)}
      >
        <View style={s.modalOverlay} pointerEvents="box-none">
          {/* Backdrop: SOLO este captura clicks para cerrar. */}
          <Pressable
            style={StyleSheet.absoluteFill}
            onPress={() => !formSaving && setFormOpen(false)}
          />
          {/* Contenido: NO propaga clicks al backdrop. */}
          <View
            style={s.modalSheet}
            // Bloqueo doble para RN + web: pointerEvents en el wrapper
            // y stopPropagation manual en el onStartShouldSetResponder.
            onStartShouldSetResponder={() => true}
            onTouchEnd={(e) => e.stopPropagation && e.stopPropagation()}
          >
            <View style={s.rowTight}>
              <Text style={s.modalTitle}>
                {editing ? "Editar target" : "Añadir target"}
              </Text>
              <View style={{ flex: 1 }} />
              <TouchableOpacity onPress={() => setFormOpen(false)} style={{ padding: 4 }}>
                <X size={16} color={isDark ? "#f8fafc" : "#0f172a"} />
              </TouchableOpacity>
            </View>

            <Text style={s.fieldLabel}>Slug (nombre técnico, sin espacios)</Text>
            <TextInput
              value={formName}
              onChangeText={(t) => setFormName(t.toLowerCase().replace(/[^a-z0-9-]/g, ""))}
              editable={!editing}
              style={[
                s.input,
                editing && s.inputDisabled,
                formName.length > 0 && !isSlugValid && s.inputInvalid,
              ]}
              placeholder="sentinelx, tdc, mi-app..."
              placeholderTextColor="#64748b"
              autoCapitalize="none"
              autoCorrect={false}
              maxLength={32}
            />
            <Text style={s.hint}>
              Se usa como prefijo del archivo y nombre de subcarpeta en Drive.
              Solo minúsculas, números y guiones.
            </Text>

            <Text style={s.fieldLabel}>Nombre para mostrar</Text>
            <TextInput
              value={formDisplayName}
              onChangeText={setFormDisplayName}
              style={s.input}
              placeholder="SentinelX Producción"
              placeholderTextColor="#64748b"
              maxLength={100}
            />

            <Text style={s.fieldLabel}>
              MongoDB URI {editing ? "(vacío = no cambiar)" : ""}
            </Text>
            <TextInput
              value={formUri}
              onChangeText={setFormUri}
              style={[
                s.input,
                s.inputMono,
                formUri.length > 0 && !isUriValid && s.inputInvalid,
              ]}
              placeholder="mongodb+srv://user:pass@cluster.mongodb.net/"
              placeholderTextColor="#64748b"
              autoCapitalize="none"
              autoCorrect={false}
              secureTextEntry={false}
              multiline
              maxLength={800}
            />
            {editing && (
              <Text style={s.hint}>
                URI actual: <Text style={s.mono}>{editing.mongo_uri_masked}</Text>
              </Text>
            )}

            <Text style={s.fieldLabel}>URL de la app (opcional)</Text>
            <TextInput
              value={formAppUrl}
              onChangeText={setFormAppUrl}
              style={s.input}
              placeholder="https://mi-app.emergent.host"
              placeholderTextColor="#64748b"
              autoCapitalize="none"
              autoCorrect={false}
              maxLength={500}
              keyboardType="url"
            />
            <Text style={s.hint}>
              Para tener referencia rápida a la app desplegada. No afecta al backup.
            </Text>

            <View style={s.buttonRow}>
              <Pressable
                onPress={testUri}
                disabled={testing || !formUri.trim() || !isUriValid}
                style={[
                  s.btnSecondary,
                  (testing || !formUri.trim() || !isUriValid) && s.btnDisabled,
                ]}
              >
                {testing ? (
                  <ActivityIndicator size="small" color="#fff" />
                ) : (
                  <Activity size={12} color="#fff" />
                )}
                <Text style={s.btnText}>Probar conexión</Text>
              </Pressable>
            </View>

            {testResult && (
              <View style={[s.testBox, testResult.ok ? s.testBoxOk : s.testBoxFail]}>
                {testResult.ok ? (
                  <Check size={12} color="#16a34a" />
                ) : (
                  <X size={12} color="#dc2626" />
                )}
                <Text style={[s.testText, { color: testResult.ok ? "#166534" : "#dc2626" }]}>
                  {testResult.msg}
                </Text>
              </View>
            )}

            <View style={[s.row, { marginTop: 8 }]}>
              <Text style={s.label}>Activo (corre en el cron diario)</Text>
              <Switch value={formActive} onValueChange={setFormActive} />
            </View>

            {formError && (
              <View style={s.errorBox}>
                <AlertTriangle size={12} color="#dc2626" />
                <Text style={s.errorText}>{formError}</Text>
              </View>
            )}

            <View style={s.buttonRow}>
              <Pressable
                onPress={() => setFormOpen(false)}
                disabled={formSaving}
                style={s.btnSecondary}
              >
                <Text style={s.btnText}>Cancelar</Text>
              </Pressable>
              <Pressable
                onPress={saveTarget}
                disabled={formSaving || !canSave}
                style={[s.btnPrimary, (formSaving || !canSave) && s.btnDisabled]}
              >
                {formSaving ? (
                  <ActivityIndicator size="small" color="#fff" />
                ) : (
                  <Check size={12} color="#fff" />
                )}
                <Text style={s.btnText}>{editing ? "Guardar" : "Crear"}</Text>
              </Pressable>
            </View>
          </View>
        </View>
      </Modal>

      {/* Delete confirmation modal — Iter 50.7 web-safe */}
      <Modal
        visible={deleteTarget2 !== null}
        transparent
        animationType="fade"
        onRequestClose={() => !deleteBusy && setDeleteTarget2(null)}
      >
        <View style={s.modalOverlay} pointerEvents="box-none">
          <Pressable
            style={StyleSheet.absoluteFill}
            onPress={() => !deleteBusy && setDeleteTarget2(null)}
          />
          <View
            style={s.modalSheet}
            onStartShouldSetResponder={() => true}
          >
            <View style={s.rowTight}>
              <AlertTriangle size={18} color="#dc2626" />
              <Text style={s.modalTitle}>¿Eliminar target?</Text>
            </View>
            {deleteTarget2 && (
              <>
                <Text style={s.fieldLabel}>
                  Se eliminará “{deleteTarget2.display_name}” de la lista de
                  backups.
                </Text>
                <Text style={s.hint}>
                  Los archivos ya subidos a Google Drive NO se borrarán.
                </Text>
              </>
            )}
            <View style={s.buttonRow}>
              <Pressable
                onPress={() => setDeleteTarget2(null)}
                disabled={deleteBusy}
                style={s.btnSecondary}
              >
                <Text style={s.btnText}>Cancelar</Text>
              </Pressable>
              <Pressable
                onPress={confirmDelete}
                disabled={deleteBusy}
                style={[s.btnMiniDanger, { paddingHorizontal: 12, paddingVertical: 8 }]}
              >
                {deleteBusy ? (
                  <ActivityIndicator size="small" color="#fff" />
                ) : (
                  <Trash2 size={12} color="#fff" />
                )}
                <Text style={s.btnText}>Eliminar</Text>
              </Pressable>
            </View>
          </View>
        </View>
      </Modal>

      {/* Iter 53 — Modal de restore con diff-preview multi-fase */}
      <Modal
        visible={restoreOpen !== null}
        transparent
        animationType="fade"
        onRequestClose={() =>
          phase !== "analyzing" && phase !== "applying" && closeRestore()
        }
      >
        <View style={s.modalOverlay} pointerEvents="box-none">
          <Pressable
            style={StyleSheet.absoluteFill}
            onPress={() =>
              phase !== "analyzing" && phase !== "applying" && closeRestore()
            }
          />
          <View
            style={[s.modalSheet, { maxHeight: 720, maxWidth: 680 }]}
            onStartShouldSetResponder={() => true}
          >
            <View style={s.rowTight}>
              <RotateCcw size={18} color="#f59e0b" />
              <Text style={s.modalTitle}>
                Restaurar {restoreOpen?.display_name || ""}
              </Text>
            </View>

            {/* ═════════ FASE 1: PICK — Elegir backup ═════════ */}
            {phase === "pick" && (
              <>
                <Text style={s.hint}>
                  Selecciona un backup de Drive. Al presionar &quot;Analizar&quot;,
                  descargaremos el archive y lo compararemos contra producción
                  ANTES de aplicar cambios — no se toca nada aún.
                </Text>
                <ScrollView style={{ maxHeight: 420 }}>
                  {restoreLoading ? (
                    <View style={{ padding: 16, alignItems: "center" }}>
                      <ActivityIndicator />
                      <Text style={s.hint}>Cargando backups de Drive…</Text>
                    </View>
                  ) : restoreError ? (
                    // Iter 53.1 — Distinguir entre "vacío" y "error de red".
                    // El mensaje "No hay backups disponibles" previo tapaba
                    // errores reales de Drive (SSL, timeout, oauth). Ahora
                    // mostramos el error crudo para diagnosticar en prod.
                    <View
                      style={{
                        padding: 12,
                        backgroundColor: "#dc262622",
                        borderRadius: 6,
                        borderWidth: 1,
                        borderColor: "#dc2626",
                      }}
                    >
                      <Text
                        style={{
                          color: "#f87171",
                          fontSize: 12,
                          fontWeight: "700",
                        }}
                      >
                        ❌ No se pudo consultar Google Drive
                      </Text>
                      <Text
                        style={{
                          color: "#fca5a5",
                          fontSize: 11,
                          marginTop: 4,
                        }}
                        selectable
                      >
                        {restoreError}
                      </Text>
                      <Text
                        style={{
                          color: "#94a3b8",
                          fontSize: 10,
                          marginTop: 6,
                          fontStyle: "italic",
                        }}
                      >
                        Posibles causas: token OAuth expirado, error SSL
                        transitorio de Google, o el pod no tiene salida a
                        internet. Reintenta cerrando y abriendo este modal.
                      </Text>
                    </View>
                  ) : restoreBackups.length === 0 ? (
                    <Text style={[s.hint, { color: "#dc2626" }]}>
                      No hay backups disponibles en Drive para este target.
                    </Text>
                  ) : (
                    <>
                      {restoreBackups.map((b) => {
                        const sel = restoreSelected?.id === b.id;
                        return (
                          <Pressable
                            key={b.id}
                            onPress={() => setRestoreSelected(b)}
                            style={{
                              padding: 8,
                              marginVertical: 3,
                              borderRadius: 6,
                              borderWidth: 1,
                              borderColor: sel ? "#f59e0b" : "#334155",
                              backgroundColor: sel ? "#f59e0b22" : "transparent",
                            }}
                          >
                            <Text
                              style={{
                                fontSize: 12,
                                fontWeight: sel ? "700" : "400",
                                color: sel ? "#f59e0b" : "#e2e8f0",
                              }}
                            >
                              {b.name}
                            </Text>
                            <Text style={{ fontSize: 10, color: "#94a3b8" }}>
                              {fmtBytes(b.size)} ·{" "}
                              {new Date(b.createdTime).toLocaleString()}
                            </Text>
                          </Pressable>
                        );
                      })}
                    </>
                  )}
                  {restoreHistory.length > 0 && (
                    <View style={{ marginTop: 12 }}>
                      <Text style={s.fieldLabel}>Restores anteriores:</Text>
                      {restoreHistory.slice(0, 5).map((r) => (
                        <Text
                          key={r.id}
                          style={{ fontSize: 10, color: "#94a3b8", marginTop: 2 }}
                        >
                          {r.status === "success" ? "✅" : "❌"}{" "}
                          {new Date(r.started_at).toLocaleString()} ·{" "}
                          {r.source_file_name || "?"} · {r.duration_ms}ms
                        </Text>
                      ))}
                    </View>
                  )}
                  {restoreError && (
                    <View style={{ marginTop: 8, padding: 8, backgroundColor: "#dc262622", borderRadius: 6 }}>
                      <Text style={{ color: "#f87171", fontSize: 11 }}>{restoreError}</Text>
                    </View>
                  )}
                </ScrollView>
                <View style={s.buttonRow}>
                  <Pressable onPress={closeRestore} style={s.btnSecondary}>
                    <Text style={s.btnText}>Cancelar</Text>
                  </Pressable>
                  <Pressable
                    onPress={startAnalysis}
                    disabled={restoreSubmitting || !restoreSelected}
                    style={[
                      s.btnMiniWarn,
                      { paddingHorizontal: 12, paddingVertical: 8 },
                      (!restoreSelected || restoreSubmitting) && s.btnDisabled,
                    ]}
                  >
                    {restoreSubmitting ? (
                      <ActivityIndicator size="small" color="#fff" />
                    ) : (
                      <Eye size={12} color="#fff" />
                    )}
                    <Text style={s.btnText}>Analizar backup</Text>
                  </Pressable>
                </View>
              </>
            )}

            {/* ═════════ FASE 2: ANALYZING — Descarga + restore local + diff ═════════ */}
            {phase === "analyzing" && (
              <View style={{ padding: 30, alignItems: "center" }}>
                <ActivityIndicator size="large" color="#f59e0b" />
                <Text style={[s.modalTitle, { marginTop: 12 }]}>Analizando backup…</Text>
                <Text style={s.hint}>
                  Descargando desde Drive, restaurando a un DB temporal aislado, y
                  comparando cada colección contra producción. Puede tardar 30–120 s.
                </Text>
              </View>
            )}

            {/* ═════════ FASE 3: DIFF — Ver diferencias y elegir modo ═════════ */}
            {phase === "diff" && preview && (
              <>
                <Text style={s.hint}>
                  Archivo:{" "}
                  <Text style={{ color: "#f59e0b" }}>
                    {preview.backup_file_name || "?"}
                  </Text>{" "}
                  · Análisis: {(preview.duration_ms / 1000).toFixed(1)}s
                </Text>
                <View
                  style={{
                    flexDirection: "row",
                    gap: 10,
                    marginVertical: 6,
                    flexWrap: "wrap",
                  }}
                >
                  <View style={s.chip}>
                    <Text style={s.chipText}>
                      +{preview.totals.missing_in_prod} recuperables
                    </Text>
                  </View>
                  <View style={s.chip}>
                    <Text style={s.chipText}>
                      ~{preview.totals.modified} modificados
                    </Text>
                  </View>
                  <View style={s.chip}>
                    <Text style={s.chipText}>
                      {preview.totals.extra_in_prod} nuevos en prod
                    </Text>
                  </View>
                </View>

                {/* Iter 55.2 — Counts absolutos SIEMPRE visibles */}
                {(preview.totals as any).total_backup_docs != null && (
                  <View
                    style={{
                      flexDirection: "row",
                      gap: 12,
                      marginTop: 4,
                      marginBottom: 6,
                      paddingHorizontal: 8,
                      paddingVertical: 6,
                      backgroundColor: "#33415522",
                      borderRadius: 6,
                    }}
                  >
                    <Text style={{ fontSize: 10, color: "#94a3b8" }}>
                      📦 Backup: <Text style={{ color: "#e2e8f0", fontWeight: "700" }}>
                        {(preview.totals as any).total_backup_docs.toLocaleString()}
                      </Text> docs
                    </Text>
                    <Text style={{ fontSize: 10, color: "#94a3b8" }}>
                      🏭 Prod: <Text style={{ color: "#e2e8f0", fontWeight: "700" }}>
                        {(preview.totals as any).total_prod_docs.toLocaleString()}
                      </Text> docs
                    </Text>
                    <Text style={{ fontSize: 10, color: "#94a3b8" }}>
                      Δ: <Text
                        style={{
                          color:
                            (preview.totals as any).total_backup_docs !==
                            (preview.totals as any).total_prod_docs
                              ? "#f59e0b"
                              : "#10b981",
                          fontWeight: "700",
                        }}
                      >
                        {((preview.totals as any).total_prod_docs -
                          (preview.totals as any).total_backup_docs > 0 ? "+" : "")}
                        {(
                          (preview.totals as any).total_prod_docs -
                          (preview.totals as any).total_backup_docs
                        ).toLocaleString()}
                      </Text>
                    </Text>
                  </View>
                )}

                <ScrollView style={{ maxHeight: 300, marginTop: 6 }}>
                  {preview.collections
                    .filter(
                      (c) =>
                        c.missing_in_prod > 0 ||
                        c.modified > 0 ||
                        c.extra_in_prod > 0,
                    )
                    .map((c) => {
                      const checked = selectedCols.has(c.name);
                      const expanded = expandedColl === c.name;
                      return (
                        <View
                          key={c.name}
                          style={{
                            borderWidth: 1,
                            borderColor: checked ? "#f59e0b" : "#334155",
                            borderRadius: 6,
                            marginVertical: 3,
                            backgroundColor: checked ? "#f59e0b11" : "transparent",
                          }}
                        >
                          <Pressable
                            onPress={() => toggleColSelected(c.name)}
                            style={{
                              flexDirection: "row",
                              alignItems: "center",
                              padding: 8,
                              gap: 8,
                            }}
                          >
                            <Switch
                              value={checked}
                              onValueChange={() => toggleColSelected(c.name)}
                              trackColor={{ true: "#f59e0b", false: "#475569" }}
                            />
                            <Text
                              style={{
                                flex: 1,
                                fontSize: 12,
                                fontWeight: "600",
                                color: "#e2e8f0",
                              }}
                            >
                              {c.name}
                            </Text>
                            <Text style={{ fontSize: 10, color: "#10b981" }}>
                              +{c.missing_in_prod}
                            </Text>
                            <Text style={{ fontSize: 10, color: "#f59e0b" }}>
                              ~{c.modified}
                            </Text>
                            <Text style={{ fontSize: 10, color: "#94a3b8" }}>
                              /{c.extra_in_prod}
                            </Text>
                            <Pressable
                              onPress={(e) => {
                                e.stopPropagation?.();
                                setExpandedColl(expanded ? null : c.name);
                              }}
                              style={{ paddingHorizontal: 4 }}
                            >
                              {expanded ? (
                                <ChevronDown size={14} color="#94a3b8" />
                              ) : (
                                <ChevronRight size={14} color="#94a3b8" />
                              )}
                            </Pressable>
                          </Pressable>
                          {expanded && (
                            <View
                              style={{
                                paddingHorizontal: 10,
                                paddingBottom: 8,
                                borderTopWidth: 1,
                                borderTopColor: "#33415555",
                              }}
                            >
                              {c.samples?.missing_in_prod?.length ? (
                                <>
                                  <Text
                                    style={{
                                      fontSize: 10,
                                      color: "#10b981",
                                      marginTop: 4,
                                      fontWeight: "700",
                                    }}
                                  >
                                    Recuperables (muestra):
                                  </Text>
                                  {c.samples.missing_in_prod.map((d, i) => (
                                    <Text
                                      key={i}
                                      style={{ fontSize: 9, color: "#cbd5e1", marginLeft: 8 }}
                                    >
                                      • {JSON.stringify(d)}
                                    </Text>
                                  ))}
                                </>
                              ) : null}
                              {c.samples?.modified?.length ? (
                                <>
                                  <Text
                                    style={{
                                      fontSize: 10,
                                      color: "#f59e0b",
                                      marginTop: 4,
                                      fontWeight: "700",
                                    }}
                                  >
                                    Modificados (muestra):
                                  </Text>
                                  {c.samples.modified.map((d, i) => (
                                    <Text
                                      key={i}
                                      style={{ fontSize: 9, color: "#cbd5e1", marginLeft: 8 }}
                                    >
                                      • {JSON.stringify(d)}
                                    </Text>
                                  ))}
                                </>
                              ) : null}
                              {c.samples?.extra_in_prod?.length ? (
                                <>
                                  <Text
                                    style={{
                                      fontSize: 10,
                                      color: "#94a3b8",
                                      marginTop: 4,
                                      fontWeight: "700",
                                    }}
                                  >
                                    Nuevos en prod (no se tocan):
                                  </Text>
                                  {c.samples.extra_in_prod.map((d, i) => (
                                    <Text
                                      key={i}
                                      style={{ fontSize: 9, color: "#94a3b8", marginLeft: 8 }}
                                    >
                                      • {JSON.stringify(d)}
                                    </Text>
                                  ))}
                                </>
                              ) : null}
                              {/* Iter 54 — Selección granular */}
                              <Pressable
                                onPress={() => setExplorerColl(c.name)}
                                style={{
                                  marginTop: 8,
                                  padding: 8,
                                  borderRadius: 6,
                                  borderWidth: 1,
                                  borderColor: "#8b5cf6",
                                  backgroundColor: "#8b5cf611",
                                  flexDirection: "row",
                                  alignItems: "center",
                                  justifyContent: "center",
                                  gap: 6,
                                }}
                              >
                                <Eye size={12} color="#8b5cf6" />
                                <Text
                                  style={{
                                    color: "#8b5cf6",
                                    fontSize: 11,
                                    fontWeight: "700",
                                  }}
                                >
                                  Ver todos los documentos y seleccionar
                                </Text>
                              </Pressable>
                              {(() => {
                                const sel = granularSel[c.name];
                                if (!sel) return null;
                                const total =
                                  sel.missing.size +
                                  sel.modified.size +
                                  sel.extra.size;
                                if (total === 0) return null;
                                return (
                                  <Text
                                    style={{
                                      fontSize: 10,
                                      color: "#8b5cf6",
                                      marginTop: 4,
                                      textAlign: "center",
                                    }}
                                  >
                                    ✓ {sel.missing.size} recuperables · {sel.modified.size} modif · {sel.extra.size} extras seleccionados
                                  </Text>
                                );
                              })()}
                            </View>
                          )}
                        </View>
                      );
                    })}
                  {preview.collections.filter(
                    (c) => c.missing_in_prod || c.modified || c.extra_in_prod,
                  ).length === 0 && (
                    <View
                      style={{
                        padding: 10,
                        borderRadius: 8,
                        backgroundColor: "#10b98115",
                        borderColor: "#10b981",
                        borderWidth: 1,
                        marginTop: 6,
                      }}
                    >
                      <Text style={{ color: "#10b981", fontSize: 12, fontWeight: "700" }}>
                        ✅ Todo idéntico entre backup y prod.
                      </Text>
                      {/* Iter 55.2 — Diagnóstico automático + counts */}
                      {(preview as any).diagnostic && (
                        <Text
                          style={{
                            color: "#94a3b8",
                            fontSize: 10,
                            marginTop: 6,
                            lineHeight: 14,
                          }}
                        >
                          {(preview as any).diagnostic}
                        </Text>
                      )}
                      {(preview.totals as any).total_backup_docs != null && (
                        <Text style={{ color: "#64748b", fontSize: 10, marginTop: 4 }}>
                          📦 Backup: {(preview.totals as any).total_backup_docs} docs
                          {" · "}
                          🏭 Prod: {(preview.totals as any).total_prod_docs} docs
                        </Text>
                      )}
                      <Text style={{ color: "#64748b", fontSize: 9, marginTop: 6 }}>
                        💡 Tip: Si borraste registros en prod y esperabas verlos aquí,
                        verifica que el backup fue tomado ANTES del borrado. El nombre
                        del archive incluye fecha/hora: elige un backup ANTERIOR a la fecha
                        en que hiciste los cambios.
                      </Text>
                    </View>
                  )}
                </ScrollView>

                <View style={{ marginTop: 10 }}>
                  <Text style={s.fieldLabel}>Modo de aplicación:</Text>
                  {[
                    { m: "recover_deleted", l: "🟢 Sólo recuperar eliminados", d: "insert de docs faltantes en prod. Ideal para 'borré algo por error'." },
                    { m: "apply_modifications", l: "🟡 Sólo sobrescribir modificados", d: "replace_one de docs con contenido distinto. Cambios recientes en prod se pierden." },
                    { m: "both", l: "🟠 Ambos (recuperar + sobrescribir)", d: "recuperar eliminados y sobrescribir modificados." },
                    { m: "delete_extras", l: "🔴 Borrar 'nuevos en prod'", d: "PELIGROSO: borra en prod los docs que están en prod pero no en backup. Requiere selección granular + doble confirmación." },
                    { m: "full_restore", l: "🔴 Restore completo (mongorestore)", d: "restore total contra prod. Con --drop opcional." },
                  ].map((opt) => (
                    <Pressable
                      key={opt.m}
                      onPress={() => setApplyMode(opt.m as any)}
                      style={{
                        padding: 6,
                        marginTop: 3,
                        borderRadius: 6,
                        borderWidth: 1,
                        borderColor: applyMode === opt.m ? "#f59e0b" : "#33415555",
                        backgroundColor: applyMode === opt.m ? "#f59e0b22" : "transparent",
                      }}
                    >
                      <Text
                        style={{
                          fontSize: 12,
                          fontWeight: "600",
                          color: applyMode === opt.m ? "#f59e0b" : "#e2e8f0",
                        }}
                      >
                        {opt.l}
                      </Text>
                      <Text style={{ fontSize: 10, color: "#94a3b8" }}>{opt.d}</Text>
                    </Pressable>
                  ))}
                  {applyMode === "full_restore" && (
                    <View style={[s.rowTight, { marginTop: 6 }]}>
                      <Switch
                        value={restoreDrop}
                        onValueChange={setRestoreDrop}
                        trackColor={{ true: "#dc2626", false: "#475569" }}
                      />
                      <Text style={{ fontSize: 11, color: "#e2e8f0" }}>
                        {restoreDrop
                          ? "🔴 Con --drop (BORRA cada colección antes)"
                          : "🟢 Sin --drop (merge)"}
                      </Text>
                    </View>
                  )}
                </View>

                <View style={{ marginTop: 10 }}>
                  {applyMode === "delete_extras" ? (
                    <>
                      <View
                        style={{
                          backgroundColor: "#ef444422",
                          borderColor: "#ef4444",
                          borderWidth: 1,
                          padding: 8,
                          borderRadius: 6,
                          marginBottom: 8,
                        }}
                      >
                        <Text
                          style={{
                            color: "#f87171",
                            fontSize: 11,
                            fontWeight: "700",
                          }}
                        >
                          ⚠️ ACCIÓN DESTRUCTIVA
                        </Text>
                        <Text style={{ color: "#fca5a5", fontSize: 10, marginTop: 4 }}>
                          Vas a BORRAR permanentemente en producción los documentos que seleccionaste como “extras” (creados después del backup).
                          Esto NO se puede deshacer sin otro restore. Requiere doble confirmación.
                        </Text>
                      </View>
                      <Text style={s.fieldLabel}>
                        Escribe <Text style={{ color: "#ef4444" }}>BORRAR</Text> para confirmar:
                      </Text>
                      <TextInput
                        value={applyConfirm}
                        onChangeText={setApplyConfirm}
                        placeholder="BORRAR"
                        placeholderTextColor="#64748b"
                        autoCapitalize="characters"
                        style={s.input}
                      />
                      <Text style={[s.fieldLabel, { marginTop: 8 }]}>
                        Segunda confirmación (escribe{" "}
                        <Text style={{ color: "#ef4444" }}>CONFIRMO BORRAR</Text>):
                      </Text>
                      <TextInput
                        value={deleteExtrasConfirm}
                        onChangeText={setDeleteExtrasConfirm}
                        placeholder="CONFIRMO BORRAR"
                        placeholderTextColor="#64748b"
                        autoCapitalize="characters"
                        style={s.input}
                      />
                    </>
                  ) : (
                    <>
                      <Text style={s.fieldLabel}>
                        Escribe <Text style={{ color: "#f59e0b" }}>APLICAR</Text> para
                        confirmar:
                      </Text>
                      <TextInput
                        value={applyConfirm}
                        onChangeText={setApplyConfirm}
                        placeholder="APLICAR"
                        placeholderTextColor="#64748b"
                        autoCapitalize="characters"
                        style={s.input}
                      />
                    </>
                  )}
                </View>

                {restoreError && (
                  <View style={{ marginTop: 8, padding: 8, backgroundColor: "#dc262622", borderRadius: 6 }}>
                    <Text style={{ color: "#f87171", fontSize: 11 }}>{restoreError}</Text>
                    {/* Iter 55.7 — Botón inteligente: cambia de modo Y limpia el error */}
                    {suggestedMode && (
                      <Pressable
                        onPress={() => {
                          // El useEffect de auto-preselección se encargará
                          // de marcar las colecciones relevantes al nuevo modo.
                          setApplyMode(suggestedMode.mode);
                          setRestoreError(null);
                          setSuggestedMode(null);
                        }}
                        style={{
                          marginTop: 8,
                          paddingVertical: 8,
                          paddingHorizontal: 12,
                          backgroundColor: "#10b981",
                          borderRadius: 6,
                          alignSelf: "flex-start",
                        }}
                      >
                        <Text style={{ color: "#0f172a", fontSize: 12, fontWeight: "700" }}>
                          {`✨ Cambiar a "${suggestedMode.label}" (${suggestedMode.count} docs)`}
                        </Text>
                      </Pressable>
                    )}
                    {/* Iter 55.6 — Botón fallback: marcar automáticamente colecciones correctas */}
                    {!suggestedMode && restoreError.includes("no tienen documentos para") && preview && (
                      <Pressable
                        onPress={() => {
                          const relevant = new Set<string>();
                          preview.collections.forEach((c) => {
                            const has =
                              (applyMode === "recover_deleted" && c.missing_in_prod > 0) ||
                              (applyMode === "apply_modifications" && c.modified > 0) ||
                              (applyMode === "delete_extras" && c.extra_in_prod > 0) ||
                              ((applyMode === "both" || applyMode === "all_safe") &&
                                (c.missing_in_prod > 0 || c.modified > 0));
                            if (has) relevant.add(c.name);
                          });
                          setSelectedCols(relevant);
                          setRestoreError(null);
                        }}
                        style={{
                          marginTop: 8,
                          paddingVertical: 6,
                          paddingHorizontal: 10,
                          backgroundColor: "#f59e0b",
                          borderRadius: 6,
                          alignSelf: "flex-start",
                        }}
                      >
                        <Text style={{ color: "#0f172a", fontSize: 11, fontWeight: "700" }}>
                          🎯 Marcar automáticamente las colecciones correctas
                        </Text>
                      </Pressable>
                    )}
                  </View>
                )}

                <View style={s.buttonRow}>
                  <Pressable onPress={closeRestore} style={s.btnSecondary}>
                    <Text style={s.btnText}>Cancelar</Text>
                  </Pressable>
                  <Pressable
                    onPress={applyPreview}
                    disabled={(() => {
                      if (applyMode === "delete_extras") {
                        // Requiere ambas confirmaciones + selección granular de extras
                        if (applyConfirm !== "BORRAR") return true;
                        if (deleteExtrasConfirm !== "CONFIRMO BORRAR") return true;
                        const totalExtras = Object.values(granularSel).reduce(
                          (acc, s) => acc + s.extra.size,
                          0,
                        );
                        return totalExtras === 0;
                      }
                      if (applyMode === "full_restore") {
                        return applyConfirm !== "APLICAR";
                      }
                      return applyConfirm !== "APLICAR" || selectedCols.size === 0;
                    })()}
                    style={[
                      applyMode === "delete_extras"
                        ? { flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 4, backgroundColor: "#dc2626", paddingHorizontal: 12, paddingVertical: 8, borderRadius: 6 }
                        : s.btnMiniWarn,
                      { paddingHorizontal: 12, paddingVertical: 8 },
                      (() => {
                        if (applyMode === "delete_extras") {
                          const totalExtras = Object.values(granularSel).reduce(
                            (acc, s) => acc + s.extra.size,
                            0,
                          );
                          return (applyConfirm !== "BORRAR" ||
                            deleteExtrasConfirm !== "CONFIRMO BORRAR" ||
                            totalExtras === 0) && s.btnDisabled;
                        }
                        return (applyConfirm !== "APLICAR" ||
                          (applyMode !== "full_restore" && selectedCols.size === 0)) &&
                          s.btnDisabled;
                      })(),
                    ]}
                  >
                    {applyMode === "delete_extras" ? (
                      <Trash2 size={12} color="#fff" />
                    ) : (
                      <Download size={12} color="#fff" />
                    )}
                    <Text style={s.btnText}>
                      {applyMode === "delete_extras" ? "BORRAR" : "Aplicar"}
                    </Text>
                  </Pressable>
                </View>
              </>
            )}

            {/* ═════════ FASE 4: APPLYING ═════════ */}
            {phase === "applying" && (
              <View style={{ padding: 30, alignItems: "center" }}>
                <ActivityIndicator size="large" color="#f59e0b" />
                <Text style={[s.modalTitle, { marginTop: 12 }]}>Aplicando cambios…</Text>
                <Text style={s.hint}>
                  Escribiendo en producción. No cierres esta ventana.
                </Text>
                <Text style={[s.hint, { marginTop: 8, fontSize: 10, textAlign: "center", opacity: 0.7 }]}>
                  Esto puede tomar de 30 s hasta varios minutos según el tamaño del backup.
                  El proceso continúa aunque cierres accidentalmente — podrás ver el resultado
                  al reabrir el preview.
                </Text>
              </View>
            )}

            {/* ═════════ FASE 5: DONE ═════════ */}
            {phase === "done" && applyResult && (
              <>
                <View
                  style={{
                    padding: 12,
                    backgroundColor: applyResult.no_op
                      ? "#f59e0b22"
                      : "#10b98122",
                    borderRadius: 8,
                  }}
                >
                  <Text
                    style={{
                      color: applyResult.no_op ? "#f59e0b" : "#10b981",
                      fontSize: 14,
                      fontWeight: "700",
                    }}
                  >
                    {applyResult.no_op
                      ? "⚠️ Sin cambios aplicados"
                      : "✅ Restore completado"}
                  </Text>
                  {applyResult.no_op && applyResult.no_op_reason ? (
                    <Text style={{ color: "#fde68a", fontSize: 11, marginTop: 6 }}>
                      {applyResult.no_op_reason}
                    </Text>
                  ) : applyResult.full_restore ? (
                    <Text style={{ color: "#e2e8f0", fontSize: 11, marginTop: 4 }}>
                      Full mongorestore contra prod {applyResult.drop ? "con --drop" : "sin --drop"}.
                      Estado disponible en el historial del target.
                    </Text>
                  ) : (
                    <>
                      <Text style={{ color: "#e2e8f0", fontSize: 11, marginTop: 4 }}>
                        Modo: {applyResult.mode}
                      </Text>
                      <Text style={{ color: "#e2e8f0", fontSize: 11 }}>
                        Total insertados: {applyResult.totals?.inserted || 0}
                      </Text>
                      <Text style={{ color: "#e2e8f0", fontSize: 11 }}>
                        Total reemplazados: {applyResult.totals?.replaced || 0}
                      </Text>
                      {(applyResult.totals?.deleted ?? 0) > 0 && (
                        <Text style={{ color: "#e2e8f0", fontSize: 11 }}>
                          Total borrados: {applyResult.totals?.deleted}
                        </Text>
                      )}
                    </>
                  )}
                </View>
                <ScrollView style={{ maxHeight: 200, marginTop: 8 }}>
                  {applyResult.per_collection &&
                    Object.entries(applyResult.per_collection).map(
                      ([coll, res]: any) => (
                        <Text
                          key={coll}
                          style={{ fontSize: 10, color: "#cbd5e1", marginTop: 2 }}
                        >
                          {coll}:{" "}
                          {res.recover_deleted
                            ? `+${res.recover_deleted.inserted} insertados`
                            : ""}
                          {res.apply_modifications
                            ? ` ~${res.apply_modifications.replaced} reemplazados`
                            : ""}
                        </Text>
                      ),
                    )}
                </ScrollView>
                <View style={s.buttonRow}>
                  <Pressable onPress={closeRestore} style={s.btnPrimary}>
                    <Text style={s.btnText}>Cerrar</Text>
                  </Pressable>
                </View>
              </>
            )}
          </View>
        </View>

        {/* Iter 54 — Submodal Explorer granular */}
        {explorerColl && previewId && preview && (
          <PreviewDocsExplorer
            visible={!!explorerColl}
            onClose={() => setExplorerColl(null)}
            previewId={previewId}
            collName={explorerColl}
            counts={(() => {
              const c = preview.collections.find((x) => x.name === explorerColl);
              return {
                missing_in_prod: c?.missing_in_prod ?? 0,
                modified: c?.modified ?? 0,
                extra_in_prod: c?.extra_in_prod ?? 0,
              };
            })()}
            initialSelection={
              granularSel[explorerColl] ?? {
                missing: new Set(),
                modified: new Set(),
                extra: new Set(),
              }
            }
            onSelectionChange={(sel: SelectionMap) => {
              setGranularSel((prev) => ({
                ...prev,
                [explorerColl]: sel,
              }));
            }}
          />
        )}
      </Modal>
    </ScrollView>
  );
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
    rowTight: { flexDirection: "row", alignItems: "center", gap: 6 },
    row: { flexDirection: "row", alignItems: "center", gap: 8 },
    label: { color: isDark ? "#e2e8f0" : "#334155", flex: 1, fontSize: 13 },
    fieldLabel: {
      color: isDark ? "#cbd5e1" : "#475569",
      fontSize: 12,
      fontWeight: "600",
      marginTop: 8,
    },
    hint: { fontSize: 11, color: "#94a3b8", marginTop: 2 },
    mono: { fontFamily: Platform.OS === "ios" ? "Menlo" : "monospace" },
    summaryRow: { flexDirection: "row", gap: 8 },
    summaryCard: {
      flex: 1,
      backgroundColor: isDark ? "#1e293b" : "#fff",
      padding: 12,
      borderRadius: 8,
      alignItems: "center",
      gap: 2,
      borderWidth: 1,
      borderColor: isDark ? "#334155" : "#e2e8f0",
    },
    summaryValue: {
      fontSize: 20,
      fontWeight: "700",
      color: isDark ? "#f8fafc" : "#0f172a",
    },
    summaryLabel: { fontSize: 11, color: "#94a3b8" },
    healthCard: {
      backgroundColor: isDark ? "#1e293b" : "#fff",
      padding: 12,
      borderRadius: 8,
      borderWidth: 1,
      borderColor: isDark ? "#334155" : "#e2e8f0",
      gap: 6,
    },
    healthTitle: {
      fontSize: 13,
      fontWeight: "700",
      color: isDark ? "#f8fafc" : "#0f172a",
    },
    healthGrid: { flexDirection: "row", flexWrap: "wrap", gap: 12 },
    healthItem: { flex: 1, minWidth: 130, gap: 2 },
    healthLabel: { fontSize: 10, color: "#94a3b8", fontWeight: "600" },
    healthValue: {
      fontSize: 12,
      color: isDark ? "#e2e8f0" : "#334155",
      fontWeight: "500",
    },
    healthNext: { fontSize: 11, color: "#3b82f6", marginTop: 4 },
    healthErr: { fontSize: 11, color: "#dc2626", marginTop: 4 },
    targetCard: {
      backgroundColor: isDark ? "#1e293b" : "#fff",
      padding: 12,
      borderRadius: 8,
      borderWidth: 1,
      borderColor: isDark ? "#334155" : "#e2e8f0",
      gap: 8,
    },
    targetHeader: { flexDirection: "row", alignItems: "center" },
    targetInfo: { flex: 1, flexDirection: "row", gap: 6 },
    targetName: {
      fontSize: 14,
      fontWeight: "700",
      color: isDark ? "#f8fafc" : "#0f172a",
    },
    targetSlug: {
      fontSize: 11,
      color: "#94a3b8",
      marginTop: 2,
      fontFamily: Platform.OS === "ios" ? "Menlo" : "monospace",
    },
    targetLink: {
      fontSize: 11,
      color: "#3b82f6",
      textDecorationLine: "underline",
    },
    targetMeta: { fontSize: 11, color: isDark ? "#cbd5e1" : "#475569", marginTop: 2 },
    targetErr: { fontSize: 11, color: "#dc2626", marginTop: 4 },
    statusBadge: {
      flexDirection: "row",
      alignItems: "center",
      gap: 3,
      paddingHorizontal: 6,
      paddingVertical: 2,
      borderRadius: 4,
    },
    statusBadgeText: { fontSize: 10, fontWeight: "700" },
    inactiveBadge: {
      backgroundColor: "#94a3b820",
      paddingHorizontal: 6,
      paddingVertical: 2,
      borderRadius: 4,
    },
    inactiveBadgeText: { fontSize: 10, color: "#94a3b8", fontWeight: "600" },
    actionsRow: { flexDirection: "row", flexWrap: "wrap", gap: 6 },
    btnMini: {
      flexDirection: "row",
      alignItems: "center",
      gap: 4,
      paddingHorizontal: 8,
      paddingVertical: 5,
      borderRadius: 6,
    },
    btnMiniPrimary: { backgroundColor: "#3b82f6" },
    btnMiniSecondary: { backgroundColor: "#64748b" },
    btnMiniGhost: {
      backgroundColor: "transparent",
      borderWidth: 1,
      borderColor: isDark ? "#475569" : "#cbd5e1",
    },
    btnMiniDanger: { backgroundColor: "#dc2626" },
    btnMiniWarn: { backgroundColor: "#f59e0b" },
    btnMiniText: { color: "#fff", fontSize: 11, fontWeight: "600" },
    btnMiniGhostText: {
      color: isDark ? "#e2e8f0" : "#334155",
      fontSize: 11,
      fontWeight: "600",
    },
    historyBox: {
      backgroundColor: isDark ? "#0f172a" : "#f8fafc",
      padding: 8,
      borderRadius: 6,
      gap: 6,
      borderWidth: 1,
      borderColor: isDark ? "#334155" : "#e2e8f0",
    },
    historyTitle: {
      fontSize: 11,
      fontWeight: "700",
      color: isDark ? "#cbd5e1" : "#475569",
      textTransform: "uppercase",
    },
    historyItem: {
      padding: 6,
      borderLeftWidth: 2,
      borderLeftColor: "#3b82f640",
      gap: 2,
    },
    historyDot: { width: 6, height: 6, borderRadius: 3 },
    historyDate: {
      fontSize: 11,
      color: isDark ? "#f8fafc" : "#0f172a",
      fontWeight: "600",
    },
    historyStatus: { fontSize: 11, fontWeight: "700" },
    historyMeta: { fontSize: 10, color: "#94a3b8" },
    historyFile: {
      fontSize: 10,
      color: isDark ? "#cbd5e1" : "#475569",
      fontFamily: Platform.OS === "ios" ? "Menlo" : "monospace",
    },
    historyError: {
      fontSize: 10,
      color: "#dc2626",
      backgroundColor: "#dc262620",
      padding: 4,
      borderRadius: 4,
    },
    input: {
      borderWidth: 1,
      borderColor: isDark ? "#475569" : "#cbd5e1",
      padding: 10,
      borderRadius: 8,
      color: isDark ? "#f8fafc" : "#0f172a",
      backgroundColor: isDark ? "#0f172a" : "#fff",
      fontSize: 13,
    },
    inputDisabled: { opacity: 0.5, backgroundColor: isDark ? "#0f172a80" : "#f1f5f9" },
    inputInvalid: { borderColor: "#dc2626" },
    inputMono: {
      fontFamily: Platform.OS === "ios" ? "Menlo" : "monospace",
      fontSize: 11,
      minHeight: 60,
    },
    buttonRow: {
      flexDirection: "row",
      gap: 8,
      justifyContent: "flex-end",
      marginTop: 8,
      flexWrap: "wrap",
    },
    btnPrimary: {
      flexDirection: "row",
      alignItems: "center",
      gap: 6,
      backgroundColor: "#3b82f6",
      paddingHorizontal: 12,
      paddingVertical: 8,
      borderRadius: 6,
    },
    btnSecondary: {
      flexDirection: "row",
      alignItems: "center",
      gap: 6,
      backgroundColor: "#64748b",
      paddingHorizontal: 12,
      paddingVertical: 8,
      borderRadius: 6,
    },
    btnDisabled: { opacity: 0.4 },
    chip: {
      paddingHorizontal: 8,
      paddingVertical: 4,
      borderRadius: 12,
      backgroundColor: "#33415577",
      borderWidth: 1,
      borderColor: "#475569",
    },
    chipText: { fontSize: 11, color: "#e2e8f0", fontWeight: "600" },
    btnGhost: {
      flexDirection: "row",
      alignItems: "center",
      gap: 4,
      paddingHorizontal: 8,
      paddingVertical: 4,
    },
    btnText: { color: "#fff", fontWeight: "600", fontSize: 13 },
    btnGhostText: { color: "#3b82f6", fontSize: 12 },
    errorBox: {
      flexDirection: "row",
      alignItems: "flex-start",
      gap: 8,
      backgroundColor: "#dc262620",
      padding: 10,
      borderRadius: 6,
      borderWidth: 1,
      borderColor: "#dc2626",
    },
    successBox: {
      backgroundColor: "#16a34a20",
      borderColor: "#16a34a",
    },
    errorText: { color: "#dc2626", flex: 1, fontSize: 12 },
    testBox: {
      flexDirection: "row",
      alignItems: "center",
      gap: 6,
      padding: 8,
      borderRadius: 6,
      borderWidth: 1,
    },
    testBoxOk: { backgroundColor: "#16a34a20", borderColor: "#16a34a" },
    testBoxFail: { backgroundColor: "#dc262620", borderColor: "#dc2626" },
    testText: { fontSize: 12, flex: 1 },
    emptyBox: {
      alignItems: "center",
      gap: 8,
      padding: 40,
    },
    emptyTitle: {
      fontSize: 15,
      fontWeight: "700",
      color: isDark ? "#f8fafc" : "#0f172a",
    },
    emptySub: {
      fontSize: 12,
      color: "#94a3b8",
      textAlign: "center",
      marginBottom: 8,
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
      maxWidth: 520,
      maxHeight: "90%",
      borderWidth: 1,
      borderColor: isDark ? "#334155" : "#e2e8f0",
      gap: 4,
    },
    modalTitle: {
      color: isDark ? "#f8fafc" : "#0f172a",
      fontSize: 16,
      fontWeight: "700",
    },
  });
