/**
 * Sentinel X — Fase 6 panels.
 * - ExecutivePanel: KPI cards (with delta), line chart (timeseries), bar chart (top-N), heatmap.
 * - AuditPanel: filterable table of audit events.
 * - ReportsPanel: download buttons for Excel/PDF (web blob download, native share).
 *
 * Charts implemented from scratch using react-native-svg — zero external chart libs.
 */
import React, { useEffect, useMemo, useState } from "react";
import {
  View,
  Text,
  StyleSheet,
  ScrollView,
  TouchableOpacity,
  ActivityIndicator,
  TextInput,
  Platform,
  Alert,
} from "react-native";
import Svg, { Polyline, Circle, Rect, Line, Text as SvgText, G, Polygon } from "react-native-svg";
import {
  Download,
  FileSpreadsheet,
  FileText,
  Activity,
  TrendingUp,
  TrendingDown,
  Shield,
  Search,
  RefreshCw,
  Calendar,
  Building2,
  MapPin,
} from "lucide-react-native";
import { api } from "@/src/api/client";
import { useAuth } from "@/src/context/AuthContext";
import { formatDateTime } from "@/src/utils/datetime";
import { storage } from "@/src/utils/storage";
import { TOKEN_KEY } from "@/src/api/client";
import { colors, spacing, radius, typography } from "@/src/theme";
import { createThemedStyles } from "@/src/utils/themedStyles";
import {
  DatePreset,
  dateOnlyInTz,
  presetRange,
  PresetSelector,
  WebDateInput,
  RefDropdown,
} from "@/src/components/LivePanel";

const isWeb = Platform.OS === "web";

// ============================================================
// ExecutivePanel
// ============================================================
const METRICS = [
  { key: "bitacora", label: "Bitácora" },
  { key: "rondines", label: "Rondines" },
  { key: "incidencias", label: "Incidencias" },
  { key: "alertas", label: "Alertas" },
  { key: "asignaciones", label: "Asignaciones" },
];

export function ExecutivePanel() {
  const { empresa } = useAuth();
  const tz = empresa?.timezone || "America/Panama";
  const [metric, setMetric] = useState("bitacora");
  // Unified filter state — mirrors LivePanel for UX consistency.
  const [preset, setPreset] = useState<DatePreset>("mes");
  const [customDesde, setCustomDesde] = useState("");
  const [customHasta, setCustomHasta] = useState("");
  const [clienteId, setClienteId] = useState<string>("");
  const [objetivoId, setObjetivoId] = useState<string>("");
  const [refs, setRefs] = useState<{ clientes: any[]; objetivos: any[] }>({ clientes: [], objetivos: [] });
  const [loading, setLoading] = useState(true);
  const [series, setSeries] = useState<{ labels: string[]; values: number[]; total: number } | null>(null);
  const [top, setTop] = useState<{ id: string; nombre: string; count: number }[]>([]);
  const [heatmap, setHeatmap] = useState<number[][] | null>(null);
  const [kpis, setKpis] = useState<Record<string, { current: number; previous: number; delta_pct: number | null }>>({});

  // Resolve the active date range and a friendly label for the UI cards.
  const range = useMemo(() => {
    if (preset === "custom") {
      return { desde: customDesde, hasta: customHasta, label: "Personalizado" };
    }
    return presetRange(preset, tz);
  }, [preset, customDesde, customHasta, tz]);

  // Reference data (clientes, objetivos) — load once.
  useEffect(() => {
    (async () => {
      const [cli, obj] = await Promise.all([
        api.list<any>("clientes"),
        api.list<any>("objetivos"),
      ]);
      setRefs({
        clientes: cli.ok ? cli.data : [],
        objetivos: obj.ok ? obj.data : [],
      });
    })();
  }, []);

  // Cascading: clear objetivo if cliente changes and it doesn't belong.
  useEffect(() => {
    if (!clienteId || !objetivoId) return;
    const obj = refs.objetivos.find((o) => o.id === objetivoId);
    if (obj && obj.cliente_id !== clienteId) setObjetivoId("");
  }, [clienteId, objetivoId, refs.objetivos]);

  const objetivosFiltered = useMemo(
    () =>
      clienteId
        ? refs.objetivos.filter((o) => o.cliente_id === clienteId)
        : refs.objetivos,
    [clienteId, refs.objetivos],
  );

  const load = async () => {
    if (!range.desde || !range.hasta) return;
    setLoading(true);
    const opts: any = {
      desde: range.desde,
      hasta: range.hasta,
    };
    if (clienteId) opts.cliente_id = clienteId;
    if (objetivoId) opts.objetivo_id = objetivoId;
    const [ts, t, hm, kp] = await Promise.all([
      api.execTimeseries(metric, opts),
      api.execTop(metric, "objetivo", { ...opts, limit: 5 }),
      api.execHeatmap(metric, opts),
      api.execKpiTrend(opts),
    ]);
    if (ts.ok) setSeries({ labels: ts.data.labels, values: ts.data.values, total: ts.data.total });
    if (t.ok) setTop(t.data.items);
    if (hm.ok) setHeatmap(hm.data.matrix);
    if (kp.ok) setKpis(kp.data.kpis);
    setLoading(false);
  };

  useEffect(() => { load(); }, [metric, range.desde, range.hasta, clienteId, objetivoId]);

  // Short label used by KPIs and chart subtitle (e.g. "Hoy", "7d", "30d").
  const rangeLabel = useMemo(() => {
    const map: Record<string, string> = { hoy: "Hoy", ayer: "Ayer", semana: "7d", mes: "30d", custom: "Período" };
    return map[preset] || "Período";
  }, [preset]);

  return (
    <ScrollView style={{ flex: 1 }} contentContainerStyle={styles.container} showsVerticalScrollIndicator={false}>
      <View style={styles.headerRow}>
        <Text style={styles.h1}>Dashboard Ejecutivo</Text>
        <TouchableOpacity onPress={load} style={styles.refreshBtn}>
          <RefreshCw size={14} color={colors.text.secondary} />
          <Text style={styles.refreshTxt}>Refrescar</Text>
        </TouchableOpacity>
      </View>

      {/* Unified filter bar (matches LivePanel) */}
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
            icon={Building2}
            placeholder="Todos los clientes"
            value={clienteId}
            options={refs.clientes}
            onChange={setClienteId}
          />

          <RefDropdown
            icon={MapPin}
            placeholder="Todos los objetivos"
            value={objetivoId}
            options={objetivosFiltered}
            onChange={setObjetivoId}
          />
        </View>
      </View>

      {/* KPI cards */}
      <View style={styles.kpiGrid}>
        <KpiCard label={`Bitácora ${rangeLabel}`} data={kpis.bitacora} color={colors.tactical.telemetry} />
        <KpiCard label={`Rondines ${rangeLabel}`} data={kpis.rondines} color={colors.tactical.safe} />
        <KpiCard label={`Incidencias ${rangeLabel}`} data={kpis.incidencias} color={colors.tactical.warning} invertSign />
        <KpiCard label={`Asignaciones ${rangeLabel}`} data={kpis.asignaciones} color={colors.tactical.warning} />
        <KpiCard label={`Alertas Pánico ${rangeLabel}`} data={kpis.alertas} color={colors.tactical.panic} invertSign />
      </View>

      {/* Metric switcher */}
      <View style={styles.controlsRow}>
        <View style={styles.pillRow}>
          {METRICS.map(m => (
            <TouchableOpacity
              key={m.key}
              onPress={() => setMetric(m.key)}
              style={[styles.pill, metric === m.key && styles.pillActive]}
            >
              <Text style={[styles.pillTxt, metric === m.key && styles.pillTxtActive]}>{m.label}</Text>
            </TouchableOpacity>
          ))}
        </View>
      </View>

      {loading ? (
        <ActivityIndicator color={colors.tactical.telemetry} style={{ marginVertical: spacing.xl }} />
      ) : (
        <>
          {/* Timeseries chart */}
          <Card title={`Tendencia — ${labelOf(metric)}`} subtitle={`${range.desde || ""} → ${range.hasta || ""} · Total: ${series?.total ?? 0}`}>
            {series && series.values.length > 0 ? (
              <LineChart labels={series.labels} values={series.values} color={colorOf(metric)} />
            ) : <EmptyState />}
          </Card>

          {/* Top objetivos bar chart */}
          <Card title="Top 5 Objetivos" subtitle={`Por ${labelOf(metric)} en el período`}>
            {top.length > 0 ? <BarChart data={top} color={colorOf(metric)} /> : <EmptyState />}
          </Card>

          {/* Heatmap */}
          <Card title="Mapa de calor (día × hora)" subtitle="Frecuencia de eventos por hora">
            {heatmap ? <Heatmap matrix={heatmap} /> : <EmptyState />}
          </Card>
        </>
      )}
    </ScrollView>
  );
}

function labelOf(m: string) {
  return METRICS.find(x => x.key === m)?.label || m;
}
function colorOf(m: string) {
  return ({
    bitacora: colors.tactical.telemetry,
    rondines: colors.tactical.safe,
    alertas: colors.tactical.panic,
    asignaciones: colors.tactical.warning,
  } as Record<string, string>)[m] || colors.tactical.telemetry;
}

function KpiCard({ label, data, color, invertSign }: any) {
  const current = data?.current ?? 0;
  const delta = data?.delta_pct;
  const isUp = delta != null && delta >= 0;
  // For panic alerts, going up is bad → invert color logic
  const positive = invertSign ? !isUp : isUp;
  return (
    <View style={styles.kpiCard}>
      <Text style={styles.kpiLabel}>{label}</Text>
      <Text style={[styles.kpiValue, { color }]}>{current}</Text>
      {delta != null ? (
        <View style={styles.kpiDeltaRow}>
          {isUp ? (
            <TrendingUp size={12} color={positive ? colors.tactical.safe : colors.tactical.panic} />
          ) : (
            <TrendingDown size={12} color={positive ? colors.tactical.safe : colors.tactical.panic} />
          )}
          <Text style={[styles.kpiDelta, { color: positive ? colors.tactical.safe : colors.tactical.panic }]}>
            {Math.abs(delta).toFixed(1)}%
          </Text>
          <Text style={styles.kpiPrev}>vs {data?.previous}</Text>
        </View>
      ) : (
        <Text style={styles.kpiPrev}>Sin período previo</Text>
      )}
    </View>
  );
}

function Card({ title, subtitle, children }: any) {
  return (
    <View style={styles.card}>
      <Text style={styles.cardTitle}>{title}</Text>
      {subtitle ? <Text style={styles.cardSubtitle}>{subtitle}</Text> : null}
      <View style={{ marginTop: spacing.sm }}>{children}</View>
    </View>
  );
}

function EmptyState() {
  return (
    <View style={{ paddingVertical: spacing.xl, alignItems: "center" }}>
      <Text style={{ color: colors.text.muted, fontSize: 13 }}>Sin datos en el período</Text>
    </View>
  );
}

// ---------------- LineChart (SVG, responsive) ----------------
function LineChart({ labels, values, color }: { labels: string[]; values: number[]; color: string }) {
  const W = 800, H = 220, PAD = 36;
  const max = Math.max(1, ...values);
  const stepX = (W - 2 * PAD) / Math.max(1, values.length - 1);
  const points = values.map((v, i) => {
    const x = PAD + i * stepX;
    const y = H - PAD - (v / max) * (H - 2 * PAD);
    return { x, y, v, label: labels[i] };
  });
  const polyPoints = points.map(p => `${p.x},${p.y}`).join(" ");
  const areaPoly = [
    `${PAD},${H - PAD}`,
    ...points.map(p => `${p.x},${p.y}`),
    `${W - PAD},${H - PAD}`,
  ].join(" ");
  const gridY = [0, 0.25, 0.5, 0.75, 1].map(f => ({
    y: H - PAD - f * (H - 2 * PAD),
    v: Math.round(max * f),
  }));
  return (
    <View style={{ width: "100%", aspectRatio: W / H }}>
      <Svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="xMidYMid meet" width="100%" height="100%">
        {/* Grid + Y labels */}
        {gridY.map((g, i) => (
          <G key={i}>
            <Line x1={PAD} x2={W - PAD} y1={g.y} y2={g.y} stroke={colors.surface.border} strokeWidth={1} />
            <SvgText x={4} y={g.y + 4} fontSize={11} fill={colors.text.muted}>{g.v}</SvgText>
          </G>
        ))}
        {/* Area fill */}
        <Polygon points={areaPoly} fill={color} fillOpacity={0.15} />
        {/* Line */}
        <Polyline points={polyPoints} fill="none" stroke={color} strokeWidth={2.5} />
        {/* Points */}
        {points.map((p, i) => (
          <Circle key={i} cx={p.x} cy={p.y} r={3.5} fill={color} stroke={colors.bg.charcoal} strokeWidth={1.5} />
        ))}
        {/* X labels (every other to avoid clutter) */}
        {points.map((p, i) => {
          if (points.length > 10 && i % 2 !== 0 && i !== points.length - 1) return null;
          return (
            <SvgText
              key={`x-${i}`}
              x={p.x}
              y={H - 8}
              fontSize={10}
              fill={colors.text.muted}
              textAnchor="middle"
            >
              {p.label.slice(5)}
            </SvgText>
          );
        })}
      </Svg>
    </View>
  );
}

// ---------------- BarChart (horizontal) ----------------
function BarChart({ data, color }: { data: { nombre: string; count: number }[]; color: string }) {
  const max = Math.max(1, ...data.map(d => d.count));
  return (
    <View style={{ gap: spacing.sm, paddingVertical: spacing.xs }}>
      {data.map((d, i) => {
        const pct = (d.count / max) * 100;
        return (
          <View key={i} style={{ gap: 4 }}>
            <View style={{ flexDirection: "row", justifyContent: "space-between" }}>
              <Text numberOfLines={1} style={{ color: colors.text.primary, fontSize: 13, fontWeight: "600", flex: 1, marginRight: 8 }}>
                {d.nombre}
              </Text>
              <Text style={{ color, fontSize: 13, fontWeight: "700" }}>{d.count}</Text>
            </View>
            <View style={{ height: 10, backgroundColor: colors.surface.border, borderRadius: 5, overflow: "hidden" }}>
              <View style={{ height: "100%", width: `${pct}%`, backgroundColor: color }} />
            </View>
          </View>
        );
      })}
    </View>
  );
}

// ---------------- Heatmap (7×24) ----------------
function Heatmap({ matrix }: { matrix: number[][] }) {
  const labels = ["Lun", "Mar", "Mié", "Jue", "Vie", "Sáb", "Dom"];
  const max = Math.max(1, ...matrix.flat());
  const W = 700, H = 200, PADL = 32, PADT = 18;
  const cellW = (W - PADL) / 24;
  const cellH = (H - PADT) / 7;
  return (
    <View style={{ width: "100%", aspectRatio: W / H }}>
      <Svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="xMidYMid meet" width="100%" height="100%">
        {/* Hour labels (top) */}
        {Array.from({ length: 24 }).map((_, h) => (
          <SvgText key={`h-${h}`} x={PADL + h * cellW + cellW / 2} y={12} fontSize={9} fill={colors.text.muted} textAnchor="middle">
            {h % 3 === 0 ? `${h}h` : ""}
          </SvgText>
        ))}
        {/* Day labels (left) */}
        {labels.map((d, i) => (
          <SvgText key={`d-${i}`} x={2} y={PADT + i * cellH + cellH / 2 + 4} fontSize={10} fill={colors.text.muted}>
            {d}
          </SvgText>
        ))}
        {/* Cells */}
        {matrix.map((row, di) =>
          row.map((v, hi) => {
            const alpha = v === 0 ? 0.06 : 0.15 + 0.75 * (v / max);
            return (
              <Rect
                key={`c-${di}-${hi}`}
                x={PADL + hi * cellW + 0.5}
                y={PADT + di * cellH + 0.5}
                width={cellW - 1}
                height={cellH - 1}
                fill={colors.tactical.telemetry}
                fillOpacity={alpha}
              />
            );
          })
        )}
      </Svg>
    </View>
  );
}

// ============================================================
// AuditPanel
// ============================================================
// Local period pills for the Audit panel (uses the legacy days-based API).
const AUDIT_PERIODS = [
  { d: 7, label: "7d" },
  { d: 14, label: "14d" },
  { d: 30, label: "30d" },
];

export function AuditPanel() {
  const { empresa } = useAuth();
  const tz = empresa?.timezone || null;
  const [items, setItems] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [days, setDays] = useState(7);
  const [search, setSearch] = useState("");
  const [actionFilter, setActionFilter] = useState("");

  const load = async () => {
    setLoading(true);
    const r = await api.audit({ days, limit: 500 });
    if (r.ok) setItems(r.data.items);
    setLoading(false);
  };
  useEffect(() => { load(); }, [days]);

  const filtered = useMemo(() => {
    const term = search.trim().toLowerCase();
    return items.filter(it => {
      if (actionFilter && it.action !== actionFilter) return false;
      if (!term) return true;
      const hay = `${it.user_nombre} ${it.action} ${it.resource} ${it.resource_id || ""} ${describeChangedFields(it)}`.toLowerCase();
      return hay.includes(term);
    });
  }, [items, search, actionFilter]);

  const actions = useMemo(() => Array.from(new Set(items.map(i => i.action))), [items]);

  return (
    <View style={{ flex: 1 }}>
      <View style={[styles.container, { paddingBottom: 0 }]}>
        <View style={styles.headerRow}>
          <Text style={styles.h1}>Auditoría</Text>
          <TouchableOpacity onPress={load} style={styles.refreshBtn}>
            <RefreshCw size={14} color={colors.text.secondary} />
            <Text style={styles.refreshTxt}>Refrescar</Text>
          </TouchableOpacity>
        </View>

        <View style={[styles.controlsRow, { marginBottom: spacing.sm }]}>
          <View style={[styles.searchBox, { flex: 1, minWidth: 220 }]}>
            <Search size={14} color={colors.text.muted} />
            <TextInput
              placeholder="Buscar usuario, recurso, ID…"
              placeholderTextColor={colors.text.muted}
              style={styles.searchInput}
              value={search}
              onChangeText={setSearch}
            />
          </View>
          <View style={styles.pillRow}>
            {AUDIT_PERIODS.map(p => (
              <TouchableOpacity key={p.d} onPress={() => setDays(p.d)} style={[styles.pillSmall, days === p.d && styles.pillActive]}>
                <Text style={[styles.pillTxt, days === p.d && styles.pillTxtActive]}>{p.label}</Text>
              </TouchableOpacity>
            ))}
          </View>
        </View>

        <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ marginBottom: spacing.sm }}>
          <TouchableOpacity onPress={() => setActionFilter("")} style={[styles.chip, !actionFilter && styles.chipActive]}>
            <Text style={[styles.chipTxt, !actionFilter && styles.chipTxtActive]}>Todas</Text>
          </TouchableOpacity>
          {actions.map(a => (
            <TouchableOpacity key={a} onPress={() => setActionFilter(a)} style={[styles.chip, actionFilter === a && styles.chipActive]}>
              <Text style={[styles.chipTxt, actionFilter === a && styles.chipTxtActive]}>{ACTION_ES[a] || a}</Text>
            </TouchableOpacity>
          ))}
        </ScrollView>
      </View>

      {loading ? (
        <ActivityIndicator color={colors.tactical.telemetry} style={{ marginTop: spacing.xl }} />
      ) : (
        <ScrollView style={{ flex: 1 }} contentContainerStyle={{ paddingHorizontal: spacing.lg, paddingBottom: spacing.xl }}>
          <View style={styles.tableHeader}>
            <Text style={[styles.th, { flex: 1.3 }]}>Fecha y hora</Text>
            <Text style={[styles.th, { flex: 1.1 }]}>Usuario</Text>
            <Text style={[styles.th, { flex: 0.8 }]}>Acción</Text>
            <Text style={[styles.th, { flex: 1.0 }]}>Recurso</Text>
            <Text style={[styles.th, { flex: 1.3 }]}>Campos afectados</Text>
            <Text style={[styles.th, { flex: 0.6 }]}>IP</Text>
          </View>
          {filtered.length === 0 ? (
            <Text style={{ color: colors.text.muted, padding: spacing.lg, textAlign: "center" }}>
              Sin eventos en el período
            </Text>
          ) : (
            filtered.map((it, i) => {
              const fields = describeChangedFields(it);
              return (
                <View key={i} style={styles.tableRow}>
                  <Text style={[styles.td, { flex: 1.3, color: colors.text.secondary }]} numberOfLines={1}>
                    {formatDateTime(it.ts, tz)}
                  </Text>
                  <Text style={[styles.td, { flex: 1.1 }]} numberOfLines={1}>
                    {it.user_nombre}
                    <Text style={{ color: colors.text.muted, fontSize: 11 }}>  · {translateRole(it.role)}</Text>
                  </Text>
                  <View style={[{ flex: 0.8 }, styles.actionPill, actionColor(it.action)]}>
                    <Text style={styles.actionPillTxt}>{translateAction(it.action)}</Text>
                  </View>
                  <Text style={[styles.td, { flex: 1.0 }]} numberOfLines={1}>{translateResource(it.resource)}</Text>
                  <Text style={[styles.td, { flex: 1.3, color: fields === "—" ? colors.text.muted : colors.text.primary }]} numberOfLines={1}>
                    {fields}
                  </Text>
                  <Text style={[styles.td, { flex: 0.6, color: colors.text.muted }]} numberOfLines={1}>{it.ip || "—"}</Text>
                </View>
              );
            })
          )}
        </ScrollView>
      )}
    </View>
  );
}

// ---- helpers ----
const ACTION_ES: Record<string, string> = {
  login: "Inicio sesión",
  logout: "Cerrar sesión",
  create: "Crear",
  update: "Actualizar",
  delete: "Eliminar",
  toggle: "Habilitar/Deshabilitar",
  export: "Exportar",
  import: "Importar",
};
function translateAction(a: string): string {
  return ACTION_ES[a] || a;
}

const RESOURCE_ES: Record<string, string> = {
  clientes: "Clientes",
  oficiales: "Oficiales",
  objetivos: "Objetivos",
  empresas: "Empresas",
  empleados: "Empleados",
  vendedores: "Vendedores",
  tipos_objetivo: "Tipos de objetivo",
  tipos_traslado: "Tipos de traslado",
  productos: "Productos",
  armas: "Armas",
  asignaciones: "Asignaciones",
  turnos: "Turnos",
  puestos: "Puestos",
  bitacora: "Bitácora",
  rondines: "Rondines",
  incidencias: "Incidencias",
  panico: "Pánico",
  traslados: "Traslados",
  usuarios: "Usuarios",
  produccion: "Producción",
  mortandad: "Mortandad",
  auth: "Sesión",
};
function translateResource(r: string): string {
  if (!r) return "—";
  return RESOURCE_ES[r] || r;
}

const ROLE_ES: Record<string, string> = {
  super_admin: "Super Admin",
  admin_empresa: "Admin Empresa",
  supervisor: "Supervisor",
  agente_seguridad: "Oficial",
};
function translateRole(r?: string | null): string {
  if (!r) return "—";
  return ROLE_ES[r] || r;
}

const FIELD_ES: Record<string, string> = {
  nombre: "Nombre",
  habilitado: "Habilitado",
  email: "Correo",
  telefono: "Teléfono",
  direccion: "Dirección",
  cedula: "Cédula",
  cargo: "Cargo",
  comision: "Comisión",
  precio: "Precio",
  costo: "Costo",
  stock: "Stock",
  hora_inicio: "Hora inicio",
  hora_fin: "Hora fin",
  duracion_horas: "Duración (h)",
  cruza_medianoche: "Cruza medianoche",
  descripcion: "Descripción",
  fecha: "Fecha",
  estado: "Estado",
  cliente_id: "Cliente",
  objetivo_id: "Objetivo",
  oficial_id: "Oficial",
  relevo_id: "Relevo",
  turno_id: "Turno",
  puesto_id: "Puesto",
  arma_id: "Arma",
  vendedor_id: "Vendedor",
  empresa_id: "Empresa",
  tipo: "Tipo",
  color_primario: "Color",
  logo_url: "Logo",
  timezone: "Zona horaria",
  hora_inicio_turno: "Hora inicio turno",
  hora_fin_turno: "Hora fin turno",
  realiza_rondin: "Realiza rondín",
  reporta_produccion: "Reporta producción",
  reporta_mortandad: "Reporta mortandad",
  ruc: "RUC",
  contacto: "Contacto",
  ubicacion: "Ubicación",
  lat: "Latitud",
  lng: "Longitud",
  observaciones: "Observaciones",
  marca: "Marca",
  modelo: "Modelo",
  serie: "Serie",
  calibre: "Calibre",
  permiso: "Permiso",
  precio_unitario: "Precio unitario",
  unidad: "Unidad",
  dominio_empresa: "Dominio",
  rol: "Rol",
  codigo_empleado: "Código empleado",
  pin_hash: "PIN",
  fecha_nacimiento: "Fecha nacimiento",
  fecha_ingreso: "Fecha ingreso",
};
// Auto-managed timestamps that should be hidden from the diff
const HIDDEN_FIELDS = new Set(["updated_at", "created_at", "deleted_at"]);
function prettyField(k: string): string {
  return FIELD_ES[k] || k.replace(/_/g, " ");
}

function describeChangedFields(it: any): string {
  if (!it) return "—";
  const action = it.action;
  if (action === "create") {
    const after = it.after || {};
    const keys = Object.keys(after).filter(k => !HIDDEN_FIELDS.has(k));
    if (keys.length === 0) return "—";
    return keys.map(prettyField).join(", ");
  }
  if (action === "delete") return "—";
  if (action === "toggle") {
    const after = it.after || {};
    if ("habilitado" in after) {
      return `Habilitado → ${after.habilitado ? "Sí" : "No"}`;
    }
    const keys = Object.keys(after).filter(k => !HIDDEN_FIELDS.has(k));
    return keys.map(prettyField).join(", ") || "—";
  }
  if (action === "update") {
    const before = it.before || {};
    const after = it.after || {};
    const keys = Array.from(new Set([...Object.keys(before), ...Object.keys(after)]))
      .filter(k => !HIDDEN_FIELDS.has(k));
    const changed = keys.filter(k => JSON.stringify(before[k]) !== JSON.stringify(after[k]));
    if (changed.length === 0) return "—";
    return changed.map(prettyField).join(", ");
  }
  if (action === "login") {
    const ch = (it.extra || {}).channel;
    if (ch === "field") return "Móvil (PIN)";
    if (ch === "web") return "Web";
    return "—";
  }
  return "—";
}

function actionColor(action: string) {
  const m: Record<string, any> = {
    login: { backgroundColor: colors.tactical.telemetry + "30", borderColor: colors.tactical.telemetry },
    create: { backgroundColor: colors.tactical.safe + "30", borderColor: colors.tactical.safe },
    update: { backgroundColor: colors.tactical.warning + "30", borderColor: colors.tactical.warning },
    delete: { backgroundColor: colors.tactical.panic + "30", borderColor: colors.tactical.panic },
    toggle: { backgroundColor: colors.text.muted + "30", borderColor: colors.text.muted },
  };
  return m[action] || { backgroundColor: colors.surface.border, borderColor: colors.surface.border };
}

// ============================================================
// ReportsPanel
// ============================================================
const BASE_URL = process.env.EXPO_PUBLIC_BACKEND_URL;

async function downloadFile(path: string, suggestedName: string) {
  const token = await storage.secureGet<string>(TOKEN_KEY, "");
  const url = `${BASE_URL}/api/v1${path}`;
  if (isWeb) {
    try {
      const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
      if (!res.ok) {
        Alert.alert("Error", `No se pudo descargar (${res.status})`);
        return;
      }
      const blob = await res.blob();
      const dlUrl = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = dlUrl;
      a.download = suggestedName;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(dlUrl), 1500);
    } catch (e: any) {
      Alert.alert("Error", e?.message || "Falló la descarga");
    }
  } else {
    Alert.alert("Reportes", "Los reportes Excel/PDF se descargan desde la versión web/escritorio.");
  }
}

export function ReportsPanel() {
  const { empresa } = useAuth();
  const tz = empresa?.timezone || "America/Panama";
  const [days, setDays] = useState(30);
  // Compute "today" in the tenant timezone so reports default to the
  // tenant's operational day, not the browser's UTC date.
  const today = new Intl.DateTimeFormat("en-CA", {
    timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit",
  }).format(new Date());

  const reports = [
    {
      title: "Bitácora — Excel",
      desc: `Últimos ${days} días. Columnas: fecha, oficial, objetivo, tipo, descripción.`,
      icon: FileSpreadsheet,
      color: colors.tactical.safe,
      path: `/export/bitacora.xlsx?days=${days}`,
      name: `bitacora_${today}.xlsx`,
    },
    {
      title: "Bitácora — PDF",
      desc: `Reporte imprimible últimos ${days} días.`,
      icon: FileText,
      color: colors.tactical.panic,
      path: `/export/bitacora.pdf?days=${days}`,
      name: `bitacora_${today}.pdf`,
    },
    {
      title: "Incidencias — PDF",
      desc: `Alertas pánico últimos ${days} días, paisaje, con timestamps y GPS.`,
      icon: FileText,
      color: colors.tactical.panic,
      path: `/export/incidencias.pdf?days=${days}`,
      name: `incidencias_${today}.pdf`,
    },
    {
      title: "Asignaciones — Excel",
      desc: `Asignaciones del día (${today}).`,
      icon: FileSpreadsheet,
      color: colors.tactical.warning,
      path: `/export/asignaciones.xlsx?fecha=${today}`,
      name: `asignaciones_${today}.xlsx`,
    },
    {
      title: "Auditoría — Excel",
      desc: `Eventos de auditoría últimos ${days} días (hasta 5000).`,
      icon: FileSpreadsheet,
      color: colors.tactical.telemetry,
      path: `/export/audit.xlsx?days=${days}`,
      name: `auditoria_${today}.xlsx`,
    },
  ];

  return (
    <ScrollView style={{ flex: 1 }} contentContainerStyle={styles.container}>
      <View style={styles.headerRow}>
        <Text style={styles.h1}>Reportes y Exportación</Text>
      </View>

      <View style={[styles.card, { marginBottom: spacing.md }]}>
        <Text style={styles.cardTitle}>Período</Text>
        <View style={[styles.pillRow, { marginTop: spacing.xs }]}>
          {[7, 14, 30, 60, 90].map(d => (
            <TouchableOpacity key={d} onPress={() => setDays(d)} style={[styles.pillSmall, days === d && styles.pillActive]}>
              <Text style={[styles.pillTxt, days === d && styles.pillTxtActive]}>{d}d</Text>
            </TouchableOpacity>
          ))}
        </View>
        {!isWeb && (
          <Text style={{ color: colors.tactical.warning, fontSize: 12, marginTop: spacing.sm }}>
            ⚠️  Los archivos se descargan únicamente desde la versión web/escritorio.
          </Text>
        )}
      </View>

      {reports.map((r, i) => {
        const Icon = r.icon;
        return (
          <TouchableOpacity
            key={i}
            style={styles.reportCard}
            onPress={() => downloadFile(r.path, r.name)}
            activeOpacity={0.8}
          >
            <View style={[styles.reportIconBox, { borderColor: r.color, backgroundColor: r.color + "15" }]}>
              <Icon size={22} color={r.color} />
            </View>
            <View style={{ flex: 1 }}>
              <Text style={styles.reportTitle}>{r.title}</Text>
              <Text style={styles.reportDesc}>{r.desc}</Text>
            </View>
            <Download size={20} color={colors.text.secondary} />
          </TouchableOpacity>
        );
      })}
    </ScrollView>
  );
}

// ============================================================
// Styles
// ============================================================
const styles: any = createThemedStyles(() => StyleSheet.create({
  container: { padding: spacing.lg, gap: spacing.md, maxWidth: 1280, alignSelf: "center", width: "100%" },
  filterBar: { padding: spacing.sm, gap: spacing.sm, borderWidth: 1, borderColor: colors.surface.border, borderRadius: radius.md, backgroundColor: colors.bg.charcoal },
  filterRow: { flexDirection: "row", flexWrap: "wrap", gap: spacing.sm, alignItems: "center" },
  dateChip: {
    flexDirection: "row", alignItems: "center", gap: 6,
    backgroundColor: colors.surface.card, borderWidth: 1, borderColor: colors.surface.border,
    paddingHorizontal: 10, paddingVertical: 6, borderRadius: radius.sm,
    flexShrink: 0,
  },
  dateSep: { color: colors.text.muted, fontSize: 11 },
  headerRow: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: spacing.md },
  h1: { color: colors.text.primary, fontSize: 22, fontWeight: "800" },
  refreshBtn: {
    flexDirection: "row", alignItems: "center", gap: 6,
    paddingHorizontal: spacing.md, paddingVertical: 6,
    borderRadius: radius.sm, backgroundColor: colors.surface.card,
    borderWidth: 1, borderColor: colors.surface.border,
  },
  refreshTxt: { color: colors.text.secondary, fontSize: 12, fontWeight: "600" },
  kpiGrid: { flexDirection: "row", flexWrap: "wrap", gap: spacing.md },
  kpiCard: {
    flexGrow: 1, flexBasis: "18%", minWidth: 150,
    backgroundColor: colors.surface.card, borderWidth: 1, borderColor: colors.surface.border,
    borderRadius: radius.md, padding: spacing.md, gap: 4,
  },
  kpiLabel: { color: colors.text.muted, fontSize: 11, letterSpacing: 1, fontWeight: "700", textTransform: "uppercase" },
  kpiValue: { fontSize: 32, fontWeight: "800", marginTop: 2 },
  kpiDeltaRow: { flexDirection: "row", alignItems: "center", gap: 4, marginTop: 4 },
  kpiDelta: { fontSize: 12, fontWeight: "700" },
  kpiPrev: { color: colors.text.muted, fontSize: 11 },
  controlsRow: { flexDirection: "row", flexWrap: "wrap", gap: spacing.sm, alignItems: "center" },
  pillRow: { flexDirection: "row", gap: 4, backgroundColor: colors.surface.card, padding: 3, borderRadius: radius.sm, borderWidth: 1, borderColor: colors.surface.border },
  pill: { paddingHorizontal: spacing.md, paddingVertical: 6, borderRadius: 4 },
  pillSmall: { paddingHorizontal: spacing.sm, paddingVertical: 5, borderRadius: 4 },
  pillActive: { backgroundColor: colors.tactical.telemetry },
  pillTxt: { color: colors.text.secondary, fontSize: 12, fontWeight: "600" },
  pillTxtActive: { color: colors.bg.obsidian, fontWeight: "800" },
  card: {
    backgroundColor: colors.surface.card, borderWidth: 1, borderColor: colors.surface.border,
    borderRadius: radius.md, padding: spacing.md,
  },
  cardTitle: { color: colors.text.primary, fontSize: 14, fontWeight: "700" },
  cardSubtitle: { color: colors.text.muted, fontSize: 12, marginTop: 2 },
  searchBox: {
    flexDirection: "row", alignItems: "center", gap: spacing.xs,
    backgroundColor: colors.surface.card, borderWidth: 1, borderColor: colors.surface.border,
    borderRadius: radius.sm, paddingHorizontal: spacing.sm, height: 36,
  },
  searchInput: { flex: 1, color: colors.text.primary, fontSize: 13, outlineStyle: "none" as any },
  chip: {
    paddingHorizontal: spacing.md, paddingVertical: 5,
    borderRadius: radius.pill, marginRight: spacing.xs,
    backgroundColor: colors.surface.card, borderWidth: 1, borderColor: colors.surface.border,
  },
  chipActive: { backgroundColor: colors.tactical.telemetry, borderColor: colors.tactical.telemetry },
  chipTxt: { color: colors.text.secondary, fontSize: 11, fontWeight: "700", textTransform: "uppercase", letterSpacing: 0.5 },
  chipTxtActive: { color: colors.bg.obsidian },
  tableHeader: {
    flexDirection: "row", paddingVertical: spacing.sm, borderBottomWidth: 1, borderBottomColor: colors.surface.border,
    backgroundColor: colors.bg.charcoal, paddingHorizontal: spacing.sm, gap: spacing.sm,
  },
  th: { color: colors.text.muted, fontSize: 11, fontWeight: "700", letterSpacing: 0.5, textTransform: "uppercase" },
  tableRow: {
    flexDirection: "row", paddingVertical: 10, paddingHorizontal: spacing.sm,
    borderBottomWidth: 1, borderBottomColor: colors.surface.border + "55",
    alignItems: "center", gap: spacing.sm,
  },
  td: { color: colors.text.primary, fontSize: 12 },
  actionPill: {
    paddingHorizontal: 8, paddingVertical: 3, borderRadius: radius.pill,
    borderWidth: 1, alignSelf: "flex-start",
  },
  actionPillTxt: { color: colors.text.primary, fontSize: 10, fontWeight: "700", textTransform: "uppercase", letterSpacing: 0.5 },
  reportCard: {
    flexDirection: "row", alignItems: "center", gap: spacing.md,
    backgroundColor: colors.surface.card, borderWidth: 1, borderColor: colors.surface.border,
    borderRadius: radius.md, padding: spacing.md, marginBottom: spacing.sm,
  },
  reportIconBox: {
    width: 48, height: 48, borderRadius: radius.md,
    alignItems: "center", justifyContent: "center", borderWidth: 1,
  },
  reportTitle: { color: colors.text.primary, fontSize: 14, fontWeight: "700" },
  reportDesc: { color: colors.text.muted, fontSize: 12, marginTop: 2 },
}));
