/**
 * Sentinel X — Reporte de Horas Trabajadas.
 *
 * Conciliates planned shift (asignacion + turno) with actual attendance
 * (system bitácora entries) and renders a preview table + Excel/PDF download.
 *
 * Business rules implemented server-side; this component is presentation-only.
 */
import React, { useEffect, useMemo, useState } from "react";
import {
  View, Text, StyleSheet, ScrollView, TouchableOpacity, ActivityIndicator,
  TextInput, Linking,
} from "react-native";
import {
  Calendar, Building2, MapPin, User, FileSpreadsheet, FileText, RefreshCw,
  AlertTriangle, Briefcase,
} from "lucide-react-native";
import { api } from "@/src/api/client";
import { useAuth } from "@/src/context/AuthContext";
import { colors, spacing, radius } from "@/src/theme";
import { createThemedStyles } from "@/src/utils/themedStyles";
import {
  DatePreset, presetRange, PresetSelector, WebDateInput, RefDropdown,
} from "@/src/components/LivePanel";

export function HorasTrabajadasPanel() {
  const { empresa } = useAuth();
  const tz = empresa?.timezone || "America/Panama";

  // ---- Filters ----
  const [preset, setPreset] = useState<DatePreset>("semana");
  const [customDesde, setCustomDesde] = useState("");
  const [customHasta, setCustomHasta] = useState("");
  const [clienteId, setClienteId] = useState("");
  const [objetivoId, setObjetivoId] = useState("");
  const [puestoId, setPuestoId] = useState("");
  const [oficialId, setOficialId] = useState("");
  const [tolerance, setTolerance] = useState("15");

  // ---- Reference data ----
  const [refs, setRefs] = useState<{ clientes: any[]; objetivos: any[]; puestos: any[]; empleados: any[] }>({
    clientes: [], objetivos: [], puestos: [], empleados: [],
  });

  // ---- Result state ----
  const [loading, setLoading] = useState(false);
  const [data, setData] = useState<{ rows: any[]; totals: any } | null>(null);

  // Resolve current date range
  const range = useMemo(() => {
    if (preset === "custom") {
      return { desde: customDesde, hasta: customHasta };
    }
    return presetRange(preset, tz);
  }, [preset, customDesde, customHasta, tz]);

  // Load reference data once
  useEffect(() => {
    (async () => {
      const [cli, obj, pue, emp] = await Promise.all([
        api.list<any>("clientes"),
        api.list<any>("objetivos"),
        api.list<any>("puestos"),
        api.list<any>("empleados"),
      ]);
      setRefs({
        clientes: cli.ok ? cli.data : [],
        objetivos: obj.ok ? obj.data : [],
        puestos: pue.ok ? pue.data : [],
        empleados: emp.ok ? emp.data.filter((e: any) => e.role === "agente_seguridad") : [],
      });
    })();
  }, []);

  // Cascade: clear children when parent changes
  useEffect(() => {
    if (clienteId && objetivoId) {
      const obj = refs.objetivos.find((o) => o.id === objetivoId);
      if (obj && obj.cliente_id !== clienteId) setObjetivoId("");
    }
  }, [clienteId, objetivoId, refs.objetivos]);

  useEffect(() => {
    if (objetivoId && puestoId) {
      const p = refs.puestos.find((x) => x.id === puestoId);
      if (p && p.objetivo_id !== objetivoId) setPuestoId("");
    }
  }, [objetivoId, puestoId, refs.puestos]);

  const objetivosFiltered = useMemo(
    () => clienteId ? refs.objetivos.filter((o) => o.cliente_id === clienteId) : refs.objetivos,
    [clienteId, refs.objetivos],
  );
  const puestosFiltered = useMemo(
    () => objetivoId ? refs.puestos.filter((p) => p.objetivo_id === objetivoId) : refs.puestos,
    [objetivoId, refs.puestos],
  );

  const fetchReport = async () => {
    if (!range.desde || !range.hasta) return;
    setLoading(true);
    const tol = parseInt(tolerance, 10);
    const res = await api.horasTrabajadas({
      desde: range.desde, hasta: range.hasta,
      tolerance_min: isNaN(tol) ? 15 : Math.max(0, Math.min(120, tol)),
      cliente_id: clienteId || undefined,
      objetivo_id: objetivoId || undefined,
      puesto_id: puestoId || undefined,
      oficial_id: oficialId || undefined,
    });
    if (res.ok) setData({ rows: res.data.rows, totals: res.data.totals });
    setLoading(false);
  };

  useEffect(() => {
    fetchReport();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [range.desde, range.hasta, clienteId, objetivoId, puestoId, oficialId]);

  const buildExportUrl = async (ext: "xlsx" | "pdf") => {
    const tol = parseInt(tolerance, 10);
    const params = new URLSearchParams();
    if (range.desde) params.set("desde", range.desde);
    if (range.hasta) params.set("hasta", range.hasta);
    params.set("tolerance_min", String(isNaN(tol) ? 15 : tol));
    if (clienteId) params.set("cliente_id", clienteId);
    if (objetivoId) params.set("objetivo_id", objetivoId);
    if (puestoId) params.set("puesto_id", puestoId);
    if (oficialId) params.set("oficial_id", oficialId);
    const url = await api.exportUrl(`/reports/horas-trabajadas.${ext}?${params.toString()}`);
    Linking.openURL(url);
  };

  return (
    <ScrollView style={{ flex: 1 }} contentContainerStyle={styles.container}>
      {/* Header */}
      <View style={styles.headerRow}>
        <Text style={styles.h1}>Reporte de Horas Trabajadas</Text>
        <View style={{ flexDirection: "row", gap: spacing.sm }}>
          <TouchableOpacity onPress={fetchReport} style={styles.refreshBtn}>
            <RefreshCw size={14} color={colors.text.secondary} />
            <Text style={styles.refreshTxt}>Refrescar</Text>
          </TouchableOpacity>
          <TouchableOpacity
            onPress={() => buildExportUrl("xlsx")}
            style={[styles.exportBtn, { backgroundColor: "#27AE60" }]}
          >
            <FileSpreadsheet size={14} color="#fff" />
            <Text style={styles.exportTxt}>Excel</Text>
          </TouchableOpacity>
          <TouchableOpacity
            onPress={() => buildExportUrl("pdf")}
            style={[styles.exportBtn, { backgroundColor: "#C0392B" }]}
          >
            <FileText size={14} color="#fff" />
            <Text style={styles.exportTxt}>PDF</Text>
          </TouchableOpacity>
        </View>
      </View>

      {/* Filter bar */}
      <View style={styles.filterBar}>
        <View style={styles.filterRow}>
          <View style={styles.dateChip}>
            <Calendar size={14} color={colors.tactical.telemetry} />
            <PresetSelector value={preset} onChange={setPreset} />
            {preset === "custom" && (
              <>
                <WebDateInput value={customDesde} onChange={setCustomDesde} placeholder="Desde" />
                <Text style={styles.dateSep}>→</Text>
                <WebDateInput value={customHasta} onChange={setCustomHasta} placeholder="Hasta" />
              </>
            )}
          </View>
          <RefDropdown
            icon={Building2} placeholder="Todos los clientes"
            value={clienteId} options={refs.clientes} onChange={setClienteId}
          />
          <RefDropdown
            icon={MapPin} placeholder="Todos los objetivos"
            value={objetivoId} options={objetivosFiltered} onChange={setObjetivoId}
          />
          <RefDropdown
            icon={Briefcase} placeholder="Todos los puestos"
            value={puestoId} options={puestosFiltered} onChange={setPuestoId}
          />
          <RefDropdown
            icon={User} placeholder="Todos los oficiales"
            value={oficialId} options={refs.empleados} onChange={setOficialId}
          />
          <View style={styles.toleranceBox}>
            <Text style={styles.toleranceLabel}>Tolerancia</Text>
            <TextInput
              style={styles.toleranceInput}
              value={tolerance}
              onChangeText={(t) => setTolerance(t.replace(/[^0-9]/g, "").slice(0, 3))}
              onBlur={fetchReport}
              keyboardType="numeric"
              placeholder="15"
              placeholderTextColor={colors.text.muted}
            />
            <Text style={styles.toleranceLabel}>min</Text>
          </View>
        </View>
      </View>

      {/* Totals summary */}
      {data && (
        <View style={styles.totalsRow}>
          <SummaryCard label="Asignaciones" value={String(data.totals.asignaciones)} />
          <SummaryCard label="Hrs Teóricas" value={fmtHours(data.totals.hours_theory)} />
          <SummaryCard label="Hrs Reales" value={fmtHours(data.totals.hours_real)} />
          <SummaryCard label="Hrs Finales" value={fmtHours(data.totals.hours_final)} highlight />
          <SummaryCard label="Ausentes" value={String(data.totals.ausentes)} bg="#FFD6D6" />
          <SummaryCard label="Relevos inesperados" value={String(data.totals.relevos)} bg="#FFF4D6" />
        </View>
      )}

      {/* Detail table */}
      {loading ? (
        <ActivityIndicator color={colors.tactical.telemetry} style={{ marginTop: spacing.xl }} />
      ) : !data || data.rows.length === 0 ? (
        <View style={styles.empty}>
          <Text style={styles.emptyText}>Sin asignaciones en el período seleccionado.</Text>
        </View>
      ) : (
        <ScrollView horizontal showsHorizontalScrollIndicator>
          <View>
            <View style={[styles.tr, styles.thead]}>
              {["Fecha", "Oficial", "Objetivo", "Puesto", "Turno", "Programado", "Real",
                "H. Teor.", "H. Real", "H. Final", "Estado", "Relevo"].map((h, i) => (
                <Text key={i} style={[styles.th, columnWidths[i]]}>{h}</Text>
              ))}
            </View>
            {data.rows.map((r, idx) => {
              const isAusente = (r.estado || "").startsWith("Ausente");
              const rowStyle =
                isAusente ? { backgroundColor: "#3D1F1F" } :
                r.relevo_inesperado ? { backgroundColor: "#3D331F" } : null;
              return (
                <View key={idx} style={[styles.tr, rowStyle]}>
                  <Text style={[styles.td, columnWidths[0]]}>{fmtIso(r.fecha)}</Text>
                  <Text style={[styles.td, columnWidths[1]]} numberOfLines={1}>{r.oficial_nombre}</Text>
                  <Text style={[styles.td, columnWidths[2]]} numberOfLines={1}>{r.objetivo_nombre}</Text>
                  <Text style={[styles.td, columnWidths[3]]} numberOfLines={1}>{r.puesto_nombre}</Text>
                  <Text style={[styles.td, columnWidths[4]]} numberOfLines={1}>{r.turno_nombre}</Text>
                  <Text style={[styles.td, columnWidths[5]]}>{r.planned_start_hm}-{r.planned_end_hm}</Text>
                  <Text style={[styles.td, columnWidths[6]]}>{r.login_real_hm}-{r.logout_real_hm}</Text>
                  <Text style={[styles.td, columnWidths[7]]}>{fmtHours(r.hours_theory)}</Text>
                  <Text style={[styles.td, columnWidths[8]]}>{fmtHours(r.hours_real)}</Text>
                  <Text style={[styles.td, columnWidths[9], { fontWeight: "700" }]}>{fmtHours(r.hours_final)}</Text>
                  <View style={[styles.td, columnWidths[10], { flexDirection: "row", alignItems: "center", gap: 4 }]}>
                    {isAusente || r.relevo_inesperado ? (
                      <AlertTriangle size={12} color={isAusente ? "#FF6B6B" : "#FFA940"} />
                    ) : null}
                    <Text style={{ color: isAusente ? "#FF6B6B" : r.relevo_inesperado ? "#FFA940" : colors.text.primary, fontSize: 11 }}>
                      {r.estado}
                    </Text>
                  </View>
                  <View style={[styles.td, columnWidths[11]]}>
                    {r.relevo_nombre ? (
                      <>
                        <Text style={{ color: colors.text.primary, fontSize: 11 }} numberOfLines={1}>{r.relevo_nombre}</Text>
                        <Text style={{ color: colors.text.muted, fontSize: 10 }}>{r.relevo_login_hm}</Text>
                      </>
                    ) : (
                      <Text style={{ color: colors.text.muted, fontSize: 11 }}>—</Text>
                    )}
                  </View>
                </View>
              );
            })}
          </View>
        </ScrollView>
      )}

      {/* Alerts section */}
      {data && data.rows.some((r) => r.alerta) && (
        <View style={styles.alertsSection}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6, marginBottom: spacing.sm }}>
            <AlertTriangle size={14} color="#FFA940" />
            <Text style={styles.alertsTitle}>Alertas detectadas</Text>
          </View>
          {data.rows.filter((r) => r.alerta).map((r, idx) => (
            <Text key={idx} style={styles.alertLine}>
              • <Text style={{ fontWeight: "600" }}>{fmtIso(r.fecha)}</Text> · {r.oficial_nombre} ({r.puesto_nombre}) — {r.alerta}
            </Text>
          ))}
        </View>
      )}
    </ScrollView>
  );
}

function SummaryCard({ label, value, bg, highlight }: {
  label: string; value: string; bg?: string; highlight?: boolean;
}) {
  return (
    <View style={[styles.summaryCard, bg && { backgroundColor: bg, borderColor: bg }]}>
      <Text style={[styles.summaryLabel, bg && { color: "#3D2A0A" }]}>{label}</Text>
      <Text style={[
        styles.summaryValue,
        bg && { color: "#3D2A0A" },
        highlight && { color: colors.tactical.telemetry },
      ]}>{value}</Text>
    </View>
  );
}

function fmtHours(h: number): string {
  if (!h || h <= 0) return "0h";
  const totalMin = Math.round(h * 60);
  const H = Math.floor(totalMin / 60);
  const M = totalMin % 60;
  return M ? `${H}h ${String(M).padStart(2, "0")}m` : `${H}h`;
}

function fmtIso(s: string): string {
  if (!s) return "";
  const parts = s.split("-");
  if (parts.length !== 3) return s;
  return `${parts[2]}/${parts[1]}/${parts[0]}`;
}

const columnWidths = [
  { width: 90 },  // Fecha
  { width: 160 }, // Oficial
  { width: 150 }, // Objetivo
  { width: 140 }, // Puesto
  { width: 120 }, // Turno
  { width: 120 }, // Programado
  { width: 120 }, // Real
  { width: 80 },  // H. Teor.
  { width: 80 },  // H. Real
  { width: 90 },  // H. Final
  { width: 150 }, // Estado
  { width: 160 }, // Relevo
];

const styles: any = createThemedStyles(() => StyleSheet.create({
  container: { padding: spacing.lg, gap: spacing.md, maxWidth: 1400, alignSelf: "center", width: "100%" },
  headerRow: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: spacing.md, flexWrap: "wrap" },
  h1: { color: colors.text.primary, fontSize: 22, fontWeight: "700" },
  refreshBtn: { flexDirection: "row", alignItems: "center", gap: 6,
    paddingHorizontal: 10, paddingVertical: 6, borderRadius: radius.sm,
    borderWidth: 1, borderColor: colors.surface.border },
  refreshTxt: { color: colors.text.secondary, fontSize: 12 },
  exportBtn: { flexDirection: "row", alignItems: "center", gap: 6,
    paddingHorizontal: 12, paddingVertical: 8, borderRadius: radius.sm },
  exportTxt: { color: "#fff", fontSize: 13, fontWeight: "600" },
  filterBar: { padding: spacing.sm, gap: spacing.sm, borderWidth: 1,
    borderColor: colors.surface.border, borderRadius: radius.md,
    backgroundColor: colors.bg.charcoal },
  filterRow: { flexDirection: "row", flexWrap: "wrap", gap: spacing.sm, alignItems: "center" },
  dateChip: { flexDirection: "row", alignItems: "center", gap: 6,
    backgroundColor: colors.surface.card, borderWidth: 1, borderColor: colors.surface.border,
    paddingHorizontal: 10, paddingVertical: 6, borderRadius: radius.sm },
  dateSep: { color: colors.text.muted, fontSize: 11 },
  toleranceBox: { flexDirection: "row", alignItems: "center", gap: 4,
    backgroundColor: colors.surface.card, borderWidth: 1, borderColor: colors.surface.border,
    paddingHorizontal: 10, paddingVertical: 6, borderRadius: radius.sm },
  toleranceLabel: { color: colors.text.secondary, fontSize: 11 },
  toleranceInput: { color: colors.text.primary, fontSize: 13, width: 36,
    paddingHorizontal: 4, paddingVertical: 2, textAlign: "center",
    backgroundColor: colors.bg.obsidian, borderRadius: 4 },
  totalsRow: { flexDirection: "row", flexWrap: "wrap", gap: spacing.sm },
  summaryCard: { flexGrow: 1, flexBasis: 130, paddingVertical: spacing.sm,
    paddingHorizontal: spacing.md, borderWidth: 1, borderColor: colors.surface.border,
    borderRadius: radius.md, backgroundColor: colors.surface.card, gap: 2 },
  summaryLabel: { color: colors.text.muted, fontSize: 11, textTransform: "uppercase" },
  summaryValue: { color: colors.text.primary, fontSize: 18, fontWeight: "700" },
  empty: { padding: spacing.xl, alignItems: "center" },
  emptyText: { color: colors.text.muted },
  tr: { flexDirection: "row", borderBottomWidth: 1, borderBottomColor: colors.surface.border, paddingVertical: 6 },
  thead: { backgroundColor: colors.bg.charcoal, borderTopLeftRadius: radius.sm, borderTopRightRadius: radius.sm },
  th: { color: colors.text.secondary, fontSize: 11, fontWeight: "700",
    paddingHorizontal: 8, textTransform: "uppercase" },
  td: { color: colors.text.primary, fontSize: 12, paddingHorizontal: 8 },
  alertsSection: { padding: spacing.md, borderWidth: 1, borderColor: "#5C4E1F",
    backgroundColor: "#2D261A", borderRadius: radius.md, gap: 2 },
  alertsTitle: { color: "#FFA940", fontWeight: "700", fontSize: 13 },
  alertLine: { color: colors.text.primary, fontSize: 12, marginVertical: 1 },
}));
