/**
 * SentinelX — GPS Logs Panel (Fase 5).
 *
 * Vista super_admin para consumir la colección `diagnostic_logs`:
 *   • Sidebar de sesiones (activas primero).
 *   • Timeline de eventos con filtros (tipo, texto, rango).
 *   • Auto-refresh 10s cuando la sesión seleccionada está activa.
 *   • Exportar JSON de la sesión completa.
 *
 * RBAC: el propio backend valida super_admin en /sessions y /logs;
 * este panel solo se muestra si el rol del usuario matchea.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  View,
  Text,
  TextInput,
  TouchableOpacity,
  ActivityIndicator,
  ScrollView,
  Platform,
  Alert,
} from "react-native";
import {
  RefreshCw,
  Search,
  Download,
  Circle,
  Activity,
  AlertTriangle,
  ShieldOff,
  Wifi,
  ArrowUpCircle,
  Trash2,
} from "lucide-react-native";

import { api } from "@/src/api/client";
import { useAuth } from "@/src/context/AuthContext";
import { colors, spacing, radius, typography } from "@/src/theme";
import { formatDateTime } from "@/src/utils/datetime";

// ═══════════════════════════════════════════════════════════════════════
// Tipos
// ═══════════════════════════════════════════════════════════════════════
type Session = {
  session_id: string;
  empleado_id: string;
  empleado_nombre: string;
  tenant_id: string;
  device: { model?: string; os_version?: string; app_version?: string; build_number?: number };
  start_ts: number;
  end_ts: number;
  event_count: number;
  is_active: boolean;
};

type LogEvent = {
  session_id: string;
  empleado_id: string;
  empleado_nombre: string;
  event_type: string;
  event_data: Record<string, any>;
  event_ts: number;
  received_at: string;
  device?: any;
  is_backfill?: boolean;
};

const EVENT_TYPES = [
  "WATCHDOG_RUN",
  "ZOMBIE_DETECTED",
  "SELF_HEAL_ATTEMPT",
  "NETWORK_ERROR",
  "QUEUE_FLUSH",
  "FGS_START",
  "FGS_STOP",
  "FGS_ZOMBIE_RESET",
  "AUTH_403",
  "APP_STATE_CHANGE",
  // SIX SIGMA v6 — eventos nuevos de forensics (Iter 22).
  "TASK_MANAGER_CRASH",
  "GPS_LIMIT_REACHED_TEMP",
  "FLUSH_LOCK_TIMEOUT",
  "NET_RECOVERED_FLUSH",
  "PROCESS_EXIT_REASON",
  "REVIVE_FGS_TIMEOUT_1",
  "REVIVE_FGS_TIMEOUT_2",
  "FG_TICK_403_TOLERATED",
  // SIX SIGMA v7 FASE A (Iter 23) — Native crash capture forensics.
  "NATIVE_CRASH",
  // SIX SIGMA v7 (Iter 24) — Telemetría de red.
  "NET_INFO_INITIAL",
  "NET_INFO_CHANGE",
  "PING_HEALTH",
];

function eventIcon(type: string) {
  switch (type) {
    case "ZOMBIE_DETECTED":
    case "FGS_ZOMBIE_RESET":
      return { Comp: AlertTriangle, color: colors.tactical.warning };
    case "AUTH_403":
      return { Comp: ShieldOff, color: colors.tactical.panic };
    case "NETWORK_ERROR":
      return { Comp: Wifi, color: colors.tactical.panic };
    case "QUEUE_FLUSH":
    case "NET_RECOVERED_FLUSH":
    case "NET_INFO_INITIAL":
    case "NET_INFO_CHANGE":
    case "PING_HEALTH":
      return { Comp: ArrowUpCircle, color: colors.tactical.telemetry };
    case "WATCHDOG_RUN":
    case "SELF_HEAL_ATTEMPT":
      return { Comp: Activity, color: colors.tactical.telemetry };
    // SIX SIGMA v6 — íconos para eventos forensics.
    case "TASK_MANAGER_CRASH":
    case "PROCESS_EXIT_REASON":
    case "FLUSH_LOCK_TIMEOUT":
    // SIX SIGMA v7 FASE A — Native crash capturado por UncaughtExceptionHandler.
    // Este es el evento MÁS CRÍTICO — el stack trace nativo del crash real.
    case "NATIVE_CRASH":
      return { Comp: AlertTriangle, color: colors.tactical.panic };
    case "GPS_LIMIT_REACHED_TEMP":
    case "FG_TICK_403_TOLERATED":
    case "REVIVE_FGS_TIMEOUT_1":
    case "REVIVE_FGS_TIMEOUT_2":
      return { Comp: AlertTriangle, color: colors.tactical.warning };
    default:
      return { Comp: Circle, color: colors.text.secondary };
  }
}

// ═══════════════════════════════════════════════════════════════════════
// Componente principal
// ═══════════════════════════════════════════════════════════════════════
export function GpsLogsPanel() {
  const { user, empresa } = useAuth();
  const tz = empresa?.timezone || null;
  const isSuper = user?.role === "super_admin";

  const [sessions, setSessions] = useState<Session[]>([]);
  const [selectedSid, setSelectedSid] = useState<string | null>(null);
  const [logs, setLogs] = useState<LogEvent[]>([]);
  const [loadingSessions, setLoadingSessions] = useState(true);
  const [loadingLogs, setLoadingLogs] = useState(false);
  const [search, setSearch] = useState("");
  const [typeFilter, setTypeFilter] = useState<string>("");
  const [activeOnly, setActiveOnly] = useState(false);
  const autoRefreshRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const selectedSession = useMemo(
    () => sessions.find((s) => s.session_id === selectedSid) || null,
    [sessions, selectedSid]
  );

  const loadSessions = useCallback(async () => {
    setLoadingSessions(true);
    const qs = activeOnly ? "?active_only=true" : "";
    const res = await api.get<{ count: number; items: Session[] }>(
      `/gps/diagnostics/sessions${qs}`
    );
    if (res.ok) {
      setSessions(res.data.items);
      // Auto-selecciona la primera activa (o la primera del listado)
      if (!selectedSid && res.data.items.length > 0) {
        const firstActive = res.data.items.find((s) => s.is_active);
        setSelectedSid((firstActive || res.data.items[0]).session_id);
      }
    }
    setLoadingSessions(false);
  }, [activeOnly, selectedSid]);

  const loadLogs = useCallback(async (sid: string) => {
    setLoadingLogs(true);
    const params = new URLSearchParams({ session_id: sid, limit: "1000" });
    if (typeFilter) params.set("event_type", typeFilter);
    const res = await api.get<{ count: number; items: LogEvent[] }>(
      `/gps/diagnostics/logs?${params.toString()}`
    );
    if (res.ok) setLogs(res.data.items);
    setLoadingLogs(false);
  }, [typeFilter]);

  // SIX SIGMA — Eliminar sesión (super_admin, sesiones NO activas).
  // ─────────────────────────────────────────────────────────────
  // Backend valida `is_active` y devuelve 409 si sigue activa. Al éxito
  // deseleccionamos la sesión y refrescamos la lista. UI usa Alert.alert
  // en móvil y window.confirm en web (RN Web fallback).
  const deleteSession = useCallback(async (sid: string, nombre: string) => {
    const msg = `¿Eliminar todos los logs de la sesión de ${nombre}? Esta acción no se puede deshacer.`;
    const proceed = await new Promise<boolean>((resolve) => {
      if (Platform.OS === "web") {
        resolve(typeof window !== "undefined" && window.confirm(msg));
      } else {
        Alert.alert(
          "Confirmar eliminación",
          msg,
          [
            { text: "Cancelar", style: "cancel", onPress: () => resolve(false) },
            { text: "Eliminar", style: "destructive", onPress: () => resolve(true) },
          ],
          { cancelable: true, onDismiss: () => resolve(false) },
        );
      }
    });
    if (!proceed) return;
    const res = await api.delete<{ ok: boolean; deleted: number }>(
      `/gps/diagnostics/sessions/${encodeURIComponent(sid)}`
    );
    if (res.ok) {
      // Deseleccionar y refrescar la lista.
      setSelectedSid(null);
      setLogs([]);
      loadSessions();
    } else {
      const errMsg = (res as any)?.error || "No se pudo eliminar.";
      if (Platform.OS === "web") {
        if (typeof window !== "undefined") window.alert(errMsg);
      } else {
        Alert.alert("Error", errMsg);
      }
    }
  }, [loadSessions]);

  useEffect(() => {
    if (isSuper) loadSessions();
  }, [isSuper, loadSessions]);

  useEffect(() => {
    if (selectedSid) loadLogs(selectedSid);
    else setLogs([]);
  }, [selectedSid, loadLogs]);

  // Auto-refresh 10s solo si la sesión seleccionada está activa
  useEffect(() => {
    if (autoRefreshRef.current) {
      clearInterval(autoRefreshRef.current);
      autoRefreshRef.current = null;
    }
    if (selectedSession?.is_active && selectedSid) {
      autoRefreshRef.current = setInterval(() => {
        loadLogs(selectedSid);
      }, 10_000);
    }
    return () => {
      if (autoRefreshRef.current) {
        clearInterval(autoRefreshRef.current);
        autoRefreshRef.current = null;
      }
    };
  }, [selectedSession?.is_active, selectedSid, loadLogs]);

  const filteredLogs = useMemo(() => {
    const term = search.trim().toLowerCase();
    if (!term) return logs;
    return logs.filter((l) => {
      const hay = `${l.event_type} ${JSON.stringify(l.event_data)}`.toLowerCase();
      return hay.includes(term);
    });
  }, [logs, search]);

  const exportJson = useCallback(() => {
    if (!selectedSession) return;
    const payload = {
      session: selectedSession,
      exported_at: new Date().toISOString(),
      events: logs,
    };
    const json = JSON.stringify(payload, null, 2);
    if (Platform.OS === "web") {
      try {
        const w: any = window as any;
        const blob = new Blob([json], { type: "application/json" });
        const url = w.URL.createObjectURL(blob);
        const a = w.document.createElement("a");
        a.href = url;
        a.download = `gps-logs-${selectedSession.empleado_nombre.replace(/\s+/g, "_")}-${selectedSid?.slice(0, 8)}.json`;
        w.document.body.appendChild(a);
        a.click();
        w.document.body.removeChild(a);
        w.URL.revokeObjectURL(url);
      } catch (e) {
        console.warn("export failed:", e);
      }
    }
  }, [selectedSession, logs, selectedSid]);

  if (!isSuper) {
    return (
      <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: spacing.xl }}>
        <Text style={{ color: colors.text.muted, textAlign: "center" }}>
          Este panel es exclusivo del rol super_admin.
        </Text>
      </View>
    );
  }

  const styles = getStyles();

  return (
    <View style={styles.container}>
      {/* Header */}
      <View style={styles.header}>
        <Text style={styles.title}>Logs GPS</Text>
        <View style={{ flexDirection: "row", gap: spacing.sm }}>
          <TouchableOpacity
            onPress={() => setActiveOnly((v) => !v)}
            style={[styles.pill, activeOnly && styles.pillActive]}
          >
            <Text style={[styles.pillTxt, activeOnly && styles.pillTxtActive]}>
              {activeOnly ? "Solo activas" : "Todas"}
            </Text>
          </TouchableOpacity>
          <TouchableOpacity onPress={loadSessions} style={styles.iconBtn}>
            <RefreshCw size={14} color={colors.text.secondary} />
            <Text style={styles.iconBtnTxt}>Refrescar</Text>
          </TouchableOpacity>
        </View>
      </View>

      {/* Split view: sesiones | timeline */}
      <View style={styles.body}>
        {/* ── Sidebar sesiones ── */}
        <View style={styles.sidebar}>
          <Text style={styles.sectionLabel}>Sesiones ({sessions.length})</Text>
          {loadingSessions ? (
            <ActivityIndicator color={colors.tactical.telemetry} style={{ marginTop: spacing.md }} />
          ) : sessions.length === 0 ? (
            <Text style={styles.emptyTxt}>Sin sesiones registradas todavía.</Text>
          ) : (
            <ScrollView style={{ flex: 1 }}>
              {sessions.map((s) => (
                <TouchableOpacity
                  key={s.session_id}
                  onPress={() => setSelectedSid(s.session_id)}
                  style={[
                    styles.sessionCard,
                    selectedSid === s.session_id && styles.sessionCardActive,
                  ]}
                >
                  {/* Fila 1: dot + nombre + [event count] + trash */}
                  <View style={styles.sessionRow1}>
                    <View style={styles.sessionRow1Left}>
                      <Circle
                        size={8}
                        color={s.is_active ? colors.tactical.safe : colors.text.muted}
                        fill={s.is_active ? colors.tactical.safe : colors.text.muted}
                      />
                      <Text style={styles.sessionName} numberOfLines={1}>
                        {s.empleado_nombre}
                      </Text>
                    </View>
                    <View style={styles.sessionRow1Right}>
                      <Text
                        style={[
                          styles.eventCountBadge,
                          s.is_active && styles.eventCountBadgeActive,
                        ]}
                      >
                        {s.event_count}
                      </Text>
                      {!s.is_active && (
                        <TouchableOpacity
                          onPress={(e: any) => {
                            e?.stopPropagation?.();
                            deleteSession(s.session_id, s.empleado_nombre || "esta sesión");
                          }}
                          style={styles.sidebarTrashBtn}
                          testID={`delete-session-sidebar-${s.session_id}`}
                          hitSlop={{ top: 6, bottom: 6, left: 6, right: 6 }}
                        >
                          <Trash2 size={12} color={colors.tactical.panic} />
                        </TouchableOpacity>
                      )}
                    </View>
                  </View>

                  {/* Fila 2: modelo del dispositivo */}
                  <Text style={styles.sessionDeviceModel} numberOfLines={1}>
                    {s.device?.model || "?"}
                  </Text>

                  {/* Fila 3: fechas inicio → fin en TZ del tenant */}
                  <Text style={styles.sessionDates} numberOfLines={1}>
                    {formatDateTime(new Date(s.start_ts).toISOString(), tz)}
                    {" → "}
                    {s.is_active
                      ? "en curso"
                      : (s.end_ts
                          ? formatDateTime(new Date(s.end_ts).toISOString(), tz)
                          : "—")}
                  </Text>
                </TouchableOpacity>
              ))}
            </ScrollView>
          )}
        </View>

        {/* ── Timeline ── */}
        <View style={styles.timeline}>
          {selectedSession ? (
            <>
              <View style={styles.timelineHeader}>
                <View style={{ flex: 1 }}>
                  <Text style={styles.timelineTitle} numberOfLines={1}>
                    {selectedSession.empleado_nombre}
                    {selectedSession.is_active ? (
                      <Text style={{ color: colors.tactical.safe, fontSize: 12 }}>  · ACTIVA</Text>
                    ) : null}
                  </Text>
                  <Text style={styles.timelineSubtitle} numberOfLines={1}>
                    {selectedSession.device?.model || "?"} · {selectedSession.device?.os_version || "?"} · v{selectedSession.device?.app_version || "?"} (build {selectedSession.device?.build_number || "?"})
                  </Text>
                </View>
                <TouchableOpacity onPress={exportJson} style={styles.iconBtn}>
                  <Download size={14} color={colors.text.secondary} />
                  <Text style={styles.iconBtnTxt}>Exportar JSON</Text>
                </TouchableOpacity>
                {!selectedSession.is_active && (
                  <TouchableOpacity
                    onPress={() => deleteSession(
                      selectedSession.session_id,
                      selectedSession.empleado_nombre || "esta sesión",
                    )}
                    style={[styles.iconBtn, { marginLeft: 6, borderColor: colors.tactical.panic }]}
                    testID="delete-session-btn"
                  >
                    <Trash2 size={14} color={colors.tactical.panic} />
                    <Text style={[styles.iconBtnTxt, { color: colors.tactical.panic }]}>Eliminar</Text>
                  </TouchableOpacity>
                )}
              </View>

              {/* Filtros */}
              <View style={styles.filtersRow}>
                <View style={styles.searchBox}>
                  <Search size={14} color={colors.text.muted} />
                  <TextInput
                    value={search}
                    onChangeText={setSearch}
                    placeholder="Buscar en eventos…"
                    placeholderTextColor={colors.text.muted}
                    style={styles.searchInput}
                  />
                </View>
                <ScrollView horizontal showsHorizontalScrollIndicator={false}>
                  <TouchableOpacity
                    onPress={() => setTypeFilter("")}
                    style={[styles.chip, !typeFilter && styles.chipActive]}
                  >
                    <Text style={[styles.chipTxt, !typeFilter && styles.chipTxtActive]}>Todos</Text>
                  </TouchableOpacity>
                  {EVENT_TYPES.map((t) => (
                    <TouchableOpacity
                      key={t}
                      onPress={() => setTypeFilter(t)}
                      style={[styles.chip, typeFilter === t && styles.chipActive]}
                    >
                      <Text style={[styles.chipTxt, typeFilter === t && styles.chipTxtActive]}>{t}</Text>
                    </TouchableOpacity>
                  ))}
                </ScrollView>
              </View>

              {/* Timeline events */}
              {loadingLogs ? (
                <ActivityIndicator color={colors.tactical.telemetry} style={{ marginTop: spacing.xl }} />
              ) : (
                <ScrollView style={{ flex: 1 }} contentContainerStyle={{ paddingBottom: spacing.xl }}>
                  {filteredLogs.length === 0 ? (
                    <Text style={styles.emptyTxt}>Sin eventos que mostrar.</Text>
                  ) : (
                    filteredLogs.map((ev, i) => {
                      const { Comp, color } = eventIcon(ev.event_type);
                      const iso = new Date(ev.event_ts).toISOString();
                      return (
                        <View key={i} style={styles.eventRow}>
                          <View style={styles.eventIcon}>
                            <Comp size={16} color={color} />
                          </View>
                          <View style={{ flex: 1 }}>
                            <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 6 }}>
                              <Text style={[styles.eventType, { color }]} numberOfLines={1}>
                                {ev.event_type}
                              </Text>
                              <Text style={styles.eventTs}>{formatDateTime(iso, tz)}</Text>
                            </View>
                            <Text style={styles.eventData} numberOfLines={2}>
                              {JSON.stringify(ev.event_data)}
                            </Text>
                          </View>
                        </View>
                      );
                    })
                  )}
                </ScrollView>
              )}
            </>
          ) : (
            <View style={{ flex: 1, alignItems: "center", justifyContent: "center" }}>
              <Text style={styles.emptyTxt}>Selecciona una sesión para ver sus eventos.</Text>
            </View>
          )}
        </View>
      </View>
    </View>
  );
}

// ═══════════════════════════════════════════════════════════════════════
// Styles
// ═══════════════════════════════════════════════════════════════════════
function getStyles() {
  return {
    container: { flex: 1 as const, padding: spacing.lg },
    header: {
      flexDirection: "row" as const,
      justifyContent: "space-between" as const,
      alignItems: "center" as const,
      marginBottom: spacing.md,
    },
    title: { ...typography.h1, color: colors.text.primary },
    body: { flex: 1 as const, flexDirection: "row" as const, gap: spacing.md },
    sidebar: {
      width: 300,
      backgroundColor: colors.surface.card,
      borderRadius: radius.md,
      padding: spacing.md,
      borderWidth: 1,
      borderColor: colors.surface.border,
    },
    sectionLabel: {
      ...typography.small,
      color: colors.text.muted,
      textTransform: "uppercase" as const,
      marginBottom: spacing.sm,
    },
    sessionCard: {
      backgroundColor: colors.bg.charcoal,
      borderRadius: radius.sm,
      padding: spacing.sm,
      marginBottom: spacing.xs,
      borderWidth: 1,
      borderColor: "transparent",
    },
    sessionCardActive: { borderColor: colors.tactical.telemetry },
    sessionName: { ...typography.body, color: colors.text.primary, fontWeight: "600" as const, flex: 1 as const },
    sessionMeta: { ...typography.small, color: colors.text.muted, marginTop: 2 },
    // SIX SIGMA v6 — Sidebar card rediseñado (Iter 22).
    sessionRow1: {
      flexDirection: "row" as const,
      alignItems: "center" as const,
      justifyContent: "space-between" as const,
      gap: 6,
    },
    sessionRow1Left: {
      flexDirection: "row" as const,
      alignItems: "center" as const,
      gap: 6,
      flex: 1 as const,
      minWidth: 0,
    },
    sessionRow1Right: {
      flexDirection: "row" as const,
      alignItems: "center" as const,
      gap: 6,
      flexShrink: 0,
    },
    eventCountBadge: {
      ...typography.small,
      fontSize: 11,
      color: colors.text.muted,
      backgroundColor: colors.bg.charcoal,
      borderWidth: 1,
      borderColor: colors.surface.border,
      paddingHorizontal: 6,
      paddingVertical: 1,
      borderRadius: radius.sm,
      fontVariant: ["tabular-nums"] as any,
      minWidth: 26,
      textAlign: "center" as const,
    },
    eventCountBadgeActive: {
      color: colors.tactical.safe,
      borderColor: colors.tactical.safe,
    },
    sessionDeviceModel: {
      ...typography.small,
      fontSize: 10,
      color: colors.text.muted,
      marginTop: 4,
      letterSpacing: 0.2,
    },
    sessionDates: {
      ...typography.small,
      fontSize: 10,
      color: colors.text.muted,
      marginTop: 2,
      opacity: 0.85,
    },
    sidebarTrashBtn: {
      padding: 4,
      borderRadius: radius.sm,
      backgroundColor: "transparent",
      opacity: 0.75,
    },
    timeline: {
      flex: 1 as const,
      backgroundColor: colors.surface.card,
      borderRadius: radius.md,
      padding: spacing.md,
      borderWidth: 1,
      borderColor: colors.surface.border,
    },
    timelineHeader: {
      flexDirection: "row" as const,
      alignItems: "center" as const,
      marginBottom: spacing.md,
      gap: spacing.md,
    },
    timelineTitle: { ...typography.h2, color: colors.text.primary },
    timelineSubtitle: { ...typography.small, color: colors.text.muted },
    filtersRow: { marginBottom: spacing.md, gap: spacing.sm },
    searchBox: {
      flexDirection: "row" as const,
      alignItems: "center" as const,
      gap: 6,
      backgroundColor: colors.bg.charcoal,
      borderRadius: radius.sm,
      paddingHorizontal: spacing.sm,
      paddingVertical: 6,
      borderWidth: 1,
      borderColor: colors.surface.border,
    },
    searchInput: { flex: 1, color: colors.text.primary, fontSize: 13, outlineStyle: "none" as any },
    chip: {
      paddingHorizontal: spacing.sm,
      paddingVertical: 4,
      borderRadius: radius.sm,
      backgroundColor: colors.bg.charcoal,
      borderWidth: 1,
      borderColor: colors.surface.border,
      marginRight: spacing.xs,
    },
    chipActive: { backgroundColor: colors.tactical.telemetry, borderColor: colors.tactical.telemetry },
    chipTxt: { ...typography.small, color: colors.text.secondary },
    chipTxtActive: { color: colors.bg.charcoal, fontWeight: "600" as const },
    pill: {
      paddingHorizontal: spacing.sm,
      paddingVertical: 4,
      borderRadius: radius.sm,
      backgroundColor: colors.bg.charcoal,
      borderWidth: 1,
      borderColor: colors.surface.border,
    },
    pillActive: { backgroundColor: colors.tactical.telemetry, borderColor: colors.tactical.telemetry },
    pillTxt: { ...typography.small, color: colors.text.secondary },
    pillTxtActive: { color: colors.bg.charcoal, fontWeight: "600" as const },
    iconBtn: {
      flexDirection: "row" as const,
      alignItems: "center" as const,
      gap: 4,
      paddingHorizontal: spacing.sm,
      paddingVertical: 4,
      borderRadius: radius.sm,
      backgroundColor: colors.bg.charcoal,
      borderWidth: 1,
      borderColor: colors.surface.border,
    },
    iconBtnTxt: { ...typography.small, color: colors.text.secondary },
    eventRow: {
      flexDirection: "row" as const,
      gap: spacing.sm,
      padding: spacing.sm,
      marginBottom: 4,
      backgroundColor: colors.bg.charcoal,
      borderRadius: radius.sm,
      borderLeftWidth: 3,
      borderLeftColor: colors.surface.border,
    },
    eventIcon: { width: 24, alignItems: "center" as const, justifyContent: "center" as const },
    eventType: { ...typography.body, fontWeight: "600" as const, fontSize: 13 },
    eventTs: { ...typography.small, color: colors.text.muted, fontSize: 11 },
    eventData: { ...typography.small, color: colors.text.secondary, marginTop: 2, fontFamily: Platform.OS === "web" ? "monospace" : undefined },
    emptyTxt: { color: colors.text.muted, textAlign: "center" as const, padding: spacing.lg },
  };
}

// ═══════════════════════════════════════════════════════════════════════
// Modal para habilitar/deshabilitar diagnósticos desde EmpleadosPanel
// Se exporta también para reutilizar. Recibe empleado_id + nombre.
// ═══════════════════════════════════════════════════════════════════════
export function DiagnosticsToggleModal({
  empleadoId,
  empleadoNombre,
  onClose,
}: {
  empleadoId: string;
  empleadoNombre: string;
  onClose: () => void;
}) {
  const [status, setStatus] = useState<{ is_active: boolean; enabled_until: string | null; session_id: string | null } | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const { empresa } = useAuth();
  const tz = empresa?.timezone || null;

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    const res = await api.get<any>(`/gps/diagnostics/status/${empleadoId}`);
    if (res.ok) setStatus(res.data);
    else setError(res.error || "Error al cargar estado");
    setLoading(false);
  }, [empleadoId]);

  useEffect(() => { load(); }, [load]);

  const enable = async (hours: number) => {
    setBusy(true);
    setError("");
    const res = await api.post<any>("/gps/diagnostics/enable", {
      empleado_id: empleadoId,
      duration_hours: hours,
    });
    if (!res.ok) setError(res.error || "Error");
    await load();
    setBusy(false);
  };

  const disable = async () => {
    setBusy(true);
    setError("");
    const res = await api.post<any>("/gps/diagnostics/disable", {
      empleado_id: empleadoId,
    });
    if (!res.ok) setError(res.error || "Error");
    await load();
    setBusy(false);
  };

  return (
    <View style={{
      position: "absolute", top: 0, left: 0, right: 0, bottom: 0,
      backgroundColor: "rgba(0,0,0,0.6)", alignItems: "center", justifyContent: "center", zIndex: 999,
    }}>
      <View style={{
        width: 420, maxWidth: "90%", backgroundColor: colors.surface.card,
        borderRadius: radius.md, padding: spacing.lg,
        borderWidth: 1, borderColor: colors.surface.border,
      }}>
        <Text style={{ ...typography.h2, color: colors.text.primary, marginBottom: spacing.xs }}>
          Diagnóstico GPS
        </Text>
        <Text style={{ ...typography.small, color: colors.text.muted, marginBottom: spacing.md }}>
          {empleadoNombre}
        </Text>

        {loading ? (
          <ActivityIndicator color={colors.tactical.telemetry} />
        ) : status?.is_active ? (
          <>
            <View style={{
              padding: spacing.sm, backgroundColor: colors.bg.charcoal,
              borderRadius: radius.sm, marginBottom: spacing.md,
              borderLeftWidth: 3, borderLeftColor: colors.tactical.safe,
            }}>
              <Text style={{ color: colors.tactical.safe, fontWeight: "600", fontSize: 13 }}>
                ACTIVO
              </Text>
              <Text style={{ ...typography.small, color: colors.text.secondary, marginTop: 2 }}>
                Hasta: {status.enabled_until ? formatDateTime(status.enabled_until, tz) : "?"}
              </Text>
              <Text style={{ ...typography.small, color: colors.text.muted, marginTop: 2, fontFamily: Platform.OS === "web" ? "monospace" : undefined }}>
                Session: {status.session_id?.slice(0, 8)}…
              </Text>
            </View>
            <TouchableOpacity
              onPress={disable}
              disabled={busy}
              style={{
                paddingVertical: spacing.sm, borderRadius: radius.sm,
                backgroundColor: colors.tactical.panic, alignItems: "center",
                opacity: busy ? 0.5 : 1,
              }}
            >
              <Text style={{ color: "#fff", fontWeight: "600" }}>
                {busy ? "Apagando…" : "Deshabilitar ahora"}
              </Text>
            </TouchableOpacity>
          </>
        ) : (
          <>
            <Text style={{ ...typography.body, color: colors.text.secondary, marginBottom: spacing.md }}>
              Habilitar captura de logs por:
            </Text>
            <View style={{ flexDirection: "row", gap: spacing.xs, flexWrap: "wrap" }}>
              {[1, 6, 12, 24].map((h) => (
                <TouchableOpacity
                  key={h}
                  onPress={() => enable(h)}
                  disabled={busy}
                  style={{
                    flex: 1, minWidth: 80,
                    paddingVertical: spacing.sm, borderRadius: radius.sm,
                    backgroundColor: colors.tactical.telemetry, alignItems: "center",
                    opacity: busy ? 0.5 : 1,
                  }}
                >
                  <Text style={{ color: colors.bg.charcoal, fontWeight: "600" }}>
                    {h}h
                  </Text>
                </TouchableOpacity>
              ))}
            </View>
          </>
        )}

        {error ? (
          <Text style={{ color: colors.tactical.panic, fontSize: 12, marginTop: spacing.sm }}>
            {error}
          </Text>
        ) : null}

        <TouchableOpacity
          onPress={onClose}
          style={{ marginTop: spacing.md, alignSelf: "center" }}
        >
          <Text style={{ color: colors.text.muted }}>Cerrar</Text>
        </TouchableOpacity>
      </View>
    </View>
  );
}

export default GpsLogsPanel;
