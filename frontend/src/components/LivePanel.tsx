/**
 * Sentinel X — Live Operations Panel
 * Real-time view of bitácora, incidencias and rondines with filters:
 *   - Date range (presets: hoy, ayer, semana, mes, custom)
 *   - Objetivo
 *   - Cliente
 * Auto-refresh every 5 minutes + manual refresh button.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  View,
  Text,
  TouchableOpacity,
  ScrollView,
  ActivityIndicator,
  Image,
  StyleSheet,
  TextInput,
  Modal,
  Platform,
} from "react-native";
import {
  RefreshCw,
  Filter,
  ClipboardList,
  AlertTriangle,
  QrCode,
  Mic,
  Calendar,
  MapPin,
  Building2,
  X,
  Search,
  Check,
  ChevronDown,
  FileSpreadsheet,
  FileText,
} from "lucide-react-native";

import { api } from "@/src/api/client";
import { useAuth } from "@/src/context/AuthContext";
import { formatDateTime, formatTime } from "@/src/utils/datetime";
import { colors, spacing, radius } from "@/src/theme";
import { createThemedStyles } from "@/src/utils/themedStyles";
import { storage } from "@/src/utils/storage";
import { TOKEN_KEY } from "@/src/api/client";
import RondinSesionDetalle from "@/src/components/RondinSesionDetalle";

type Item = { id: string; created_at: string; descripcion?: string; texto?: string;
  qr_contenido?: string; oficial_id?: string; objetivo_id?: string; cliente_id?: string;
  origen?: string; evidencia_base64?: string;
  oficial_nombre?: string; oficial_codigo?: string;
  objetivo_nombre?: string; cliente_nombre?: string;
  tipo_incidencia_id?: string; tipo_incidencia_nombre?: string };

export type DatePreset = "hoy" | "ayer" | "semana" | "mes" | "custom";

const REFRESH_MS = 5 * 60_000; // 5 minutes

/**
 * Return YYYY-MM-DD for a Date in a specific IANA timezone.
 * Critical: must use the tenant timezone, NOT the browser/UTC date.
 * Bug repro: at 18:00 Nicaragua = 00:00 UTC next day, `d.toISOString().slice(0,10)`
 * would return tomorrow, hiding today's records prematurely.
 */
export function dateOnlyInTz(d: Date, tz: string): string {
  // en-CA produces "YYYY-MM-DD" natively.
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(d);
}

export function presetRange(p: DatePreset, tz: string): { desde: string; hasta: string; label: string } {
  const today = new Date();
  const hoy = dateOnlyInTz(today, tz);
  if (p === "hoy") return { desde: hoy, hasta: hoy, label: "Hoy" };
  if (p === "ayer") {
    // Subtract 24h, then format in tenant tz. Good enough for non-DST jumps.
    const y = new Date(today.getTime() - 24 * 60 * 60 * 1000);
    const d = dateOnlyInTz(y, tz);
    return { desde: d, hasta: d, label: "Ayer" };
  }
  if (p === "semana") {
    const s = new Date(today.getTime() - 6 * 24 * 60 * 60 * 1000);
    return { desde: dateOnlyInTz(s, tz), hasta: hoy, label: "Últimos 7 días" };
  }
  // mes
  const s = new Date(today.getTime() - 29 * 24 * 60 * 60 * 1000);
  return { desde: dateOnlyInTz(s, tz), hasta: hoy, label: "Últimos 30 días" };
}

export function LivePanel({ initialTab }: { initialTab?: "bitacora" | "incidencias" | "rondines" } = {}) {
  const { empresa } = useAuth();
  const tz = empresa?.timezone || null;
  const [tab, setTab] = useState<"bitacora" | "incidencias" | "rondines">(initialTab || "bitacora");
  // Allow the parent to switch sub-tab without remounting (e.g. when the
  // user re-clicks a different KPI on the dashboard).
  useEffect(() => {
    if (initialTab && initialTab !== tab) setTab(initialTab);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialTab]);
  // For Rondines tab: open this session in the detail modal when clicked
  const [openSesionId, setOpenSesionId] = useState<string | null>(null);
  const [preset, setPreset] = useState<DatePreset>("hoy");
  const [customDesde, setCustomDesde] = useState("");
  const [customHasta, setCustomHasta] = useState("");
  const [clienteId, setClienteId] = useState<string>("");
  const [objetivoId, setObjetivoId] = useState<string>("");
  const [items, setItems] = useState<{ bitacora: Item[]; incidencias: Item[]; rondines: Item[] }>({
    bitacora: [], incidencias: [], rondines: [],
  });
  const [loading, setLoading] = useState(true);
  const [lastUpdate, setLastUpdate] = useState<Date | null>(null);
  const [refs, setRefs] = useState<{ clientes: any[]; objetivos: any[]; empleados: any[]; puestos: any[] }>({
    clientes: [], objetivos: [], empleados: [], puestos: [],
  });

  const range = useMemo(() => {
    if (preset === "custom") {
      return { desde: customDesde, hasta: customHasta };
    }
    // CRITICAL: use tenant tz (e.g. America/Managua), not browser/UTC date.
    // Without this, at 18:00 Nicaragua = 00:00 UTC next day, "Hoy" would query
    // tomorrow's date and hide today's records prematurely.
    const r = presetRange(preset, tz || "America/Panama");
    return { desde: r.desde, hasta: r.hasta };
  }, [preset, customDesde, customHasta, tz]);

  // Load reference data once
  useEffect(() => {
    (async () => {
      const [cli, obj, emp, pst] = await Promise.all([
        api.list<any>("clientes"),
        api.list<any>("objetivos"),
        api.list<any>("empleados"),
        api.list<any>("puestos"),
      ]);
      setRefs({
        clientes: cli.ok ? cli.data : [],
        objetivos: obj.ok ? obj.data : [],
        empleados: emp.ok ? emp.data : [],
        puestos: pst.ok ? pst.data : [],
      });
    })();
  }, []);

  // When cliente changes, clear objetivo if it doesn't belong to that cliente.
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

  const load = useCallback(async () => {
    if (!range.desde || !range.hasta) return;
    setLoading(true);
    const params: Record<string, string> = {
      desde: range.desde,
      hasta: range.hasta,
    };
    if (objetivoId) params.objetivo_id = objetivoId;
    if (clienteId) params.cliente_id = clienteId;
    // Build query string for the new rondines/sesiones endpoint (uses desde/hasta)
    const rondQs = new URLSearchParams();
    if (range.desde) rondQs.set("desde", range.desde);
    if (range.hasta) rondQs.set("hasta", range.hasta);
    if (objetivoId) rondQs.set("objetivo_id", objetivoId);
    const [b, i, r] = await Promise.all([
      api.list<Item>("bitacora", params),
      api.list<Item>("incidencias", params),
      api.get<any[]>(`/rondines/sesiones${rondQs.toString() ? "?" + rondQs.toString() : ""}`),
    ]);
    setItems({
      bitacora: b.ok ? b.data : [],
      incidencias: i.ok ? i.data : [],
      rondines: r.ok ? (r.data as any) : [],
    });
    setLastUpdate(new Date());
    setLoading(false);
  }, [range.desde, range.hasta, objetivoId, clienteId]);

  useEffect(() => { load(); }, [load]);

  // Auto-refresh every 5 min
  useEffect(() => {
    const t = setInterval(() => { load(); }, REFRESH_MS);
    return () => clearInterval(t);
  }, [load]);

  // Resolve names from refs (fallback when snapshot fields missing — bitacora doesn't snapshot).
  const enrich = useCallback((it: Item) => {
    // Sessions use `empleado_id` instead of `oficial_id`
    const officerId = it.oficial_id || (it as any).empleado_id;
    const oficial = refs.empleados.find((e) => e.id === officerId);
    const obj = refs.objetivos.find((o) => o.id === it.objetivo_id);
    const cli = refs.clientes.find((c) => c.id === it.cliente_id || c.id === obj?.cliente_id);
    return {
      oficial_nombre: it.oficial_nombre || oficial?.nombre || "—",
      oficial_codigo: it.oficial_codigo || oficial?.codigo_empleado,
      objetivo_nombre: it.objetivo_nombre || obj?.nombre || "—",
      cliente_nombre: it.cliente_nombre || cli?.nombre || "—",
    };
  }, [refs]);

  const list = items[tab];
  const counts = {
    bitacora: items.bitacora.length,
    incidencias: items.incidencias.length,
    rondines: items.rondines.length,
  };

  /** Build the export URL for the current tab + filters and trigger the download. */
  const downloadExport = useCallback(async (format: "xlsx" | "pdf") => {
    if (!range.desde || !range.hasta) return;
    if (Platform.OS !== "web") {
      // Native: open URL in browser (auth header workaround would need expo-file-system)
      alert("Exporte desde la versión web del panel.");
      return;
    }
    const params = new URLSearchParams({ desde: range.desde, hasta: range.hasta });
    if (clienteId) params.set("cliente_id", clienteId);
    if (objetivoId) params.set("objetivo_id", objetivoId);
    const endpoint = format === "pdf" ? `${tab}.pdf` : `${tab}.xlsx`;

    // Iter 60 (Fix PDF export) — Antes: process.env.EXPO_PUBLIC_BACKEND_URL
    // que en producción web (sentinelx.iasoft.app) puede estar vacío porque
    // el build tomó app.json extra.backendUrl en vez de la env var del sistema.
    // Ahora usamos getBaseUrl() que hace la misma resolución que api/client.ts.
    const { getBaseUrl } = await import("@/src/api/client");
    const base = getBaseUrl() || "";
    if (!base) {
      alert("No se pudo determinar la URL del backend. Contactá al administrador.");
      return;
    }
    const url = `${base}/api/v1/export/${endpoint}?${params.toString()}`;
    try {
      const token = await storage.secureGet<string>(TOKEN_KEY, "");
      const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
      if (!res.ok) {
        alert(`Error al generar reporte (${res.status})`);
        return;
      }
      const blob = await res.blob();
      const objUrl = window.URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = objUrl;
      a.download = endpoint.replace(".", `_${range.desde}_${range.hasta}.`);
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      window.URL.revokeObjectURL(objUrl);
    } catch (e: any) {
      alert(`Error: ${e?.message || e}`);
    }
  }, [tab, range.desde, range.hasta, clienteId, objetivoId]);

  return (
    <View style={styles.container}>
      {/* Top filter bar */}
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

          <View style={{ flex: 1 }} />

          <TouchableOpacity style={styles.refreshBtn} onPress={load} disabled={loading}>
            <RefreshCw size={14} color={colors.tactical.telemetry} />
            <Text style={styles.refreshText}>{loading ? "Actualizando…" : "Refrescar"}</Text>
          </TouchableOpacity>
        </View>

        <View style={styles.metaRow}>
          <Text style={styles.metaText}>
            {lastUpdate
              ? `Actualizado ${formatTime(lastUpdate, tz)} · Auto cada 5 min${tz ? ` · TZ ${tz}` : ""}`
              : "Cargando…"}
          </Text>
        </View>
      </View>

      {/* Sub-tabs */}
      <View style={styles.subTabs}>
        <SubTab label="Bitácora" icon={ClipboardList} count={counts.bitacora} active={tab === "bitacora"} onPress={() => setTab("bitacora")} />
        <SubTab label="Incidencias" icon={AlertTriangle} count={counts.incidencias} active={tab === "incidencias"} onPress={() => setTab("incidencias")} highlight={counts.incidencias > 0 ? colors.tactical.warning : undefined} />
        <SubTab label="Rondines" icon={QrCode} count={counts.rondines} active={tab === "rondines"} onPress={() => setTab("rondines")} />
        <View style={{ flex: 1 }} />
        <TouchableOpacity
          style={[styles.exportBtn, list.length === 0 && styles.exportBtnDisabled]}
          onPress={() => downloadExport("xlsx")}
          disabled={list.length === 0}
        >
          <FileSpreadsheet size={14} color={colors.tactical.safe} />
          <Text style={styles.exportTxt}>Excel</Text>
        </TouchableOpacity>
        {tab === "bitacora" || tab === "incidencias" || tab === "rondines" ? (
          <TouchableOpacity
            style={[styles.exportBtn, list.length === 0 && styles.exportBtnDisabled]}
            onPress={() => downloadExport("pdf")}
            disabled={list.length === 0}
          >
            <FileText size={14} color={colors.tactical.panic} />
            <Text style={styles.exportTxt}>PDF</Text>
          </TouchableOpacity>
        ) : null}
      </View>

      {/* Items list */}
      {loading && list.length === 0 ? (
        <ActivityIndicator color={colors.tactical.telemetry} style={{ marginTop: 40 }} />
      ) : list.length === 0 ? (
        <View style={styles.empty}>
          <Text style={styles.emptyText}>Sin registros para los filtros seleccionados</Text>
        </View>
      ) : (
        <ScrollView contentContainerStyle={styles.listContent}>
          {list.map((it) => {
            const e = enrich(it);
            const isInci = tab === "incidencias";
            const isRond = tab === "rondines";
            // For rondines tab, items are SESSIONS — render specialized card.
            if (isRond) {
              const sesion: any = it;
              const fIni = formatDateTime(sesion.fecha_inicio, tz);
              const fFin = sesion.fecha_fin ? formatDateTime(sesion.fecha_fin, tz) : null;
              const enCurso = sesion.estado === "en_curso";
              const dur = sesion.duracion_min;
              return (
                <TouchableOpacity
                  key={sesion.id}
                  onPress={() => setOpenSesionId(sesion.id)}
                  activeOpacity={0.7}
                  testID={`rondin-card-${sesion.id}`}
                  style={[
                    styles.card,
                    { borderLeftWidth: 3, borderLeftColor: enCurso ? colors.tactical.safe : colors.tactical.telemetry },
                  ]}
                >
                  <View style={styles.cardHeader}>
                    <Text style={styles.cardTime}>{fIni}{fFin ? ` → ${fFin}` : " · en curso"}</Text>
                    <QrCode size={12} color={enCurso ? colors.tactical.safe : colors.tactical.telemetry} />
                    <View style={[styles.tipoPill, enCurso && { backgroundColor: colors.tactical.safe + "30" }]}>
                      <Text style={styles.tipoPillTxt} numberOfLines={1}>
                        {enCurso ? "EN CURSO" : "FINALIZADO"}
                      </Text>
                    </View>
                  </View>
                  <Text style={styles.cardSnapshot} numberOfLines={1}>
                    {e.objetivo_nombre} · {e.cliente_nombre}
                  </Text>
                  <Text style={styles.cardSnapshot2} numberOfLines={1}>
                    {e.oficial_nombre}
                    {e.oficial_codigo ? ` · ${e.oficial_codigo}` : ""}
                  </Text>
                  <Text style={styles.cardBody}>
                    📍 {sesion.total_puntos ?? (sesion.puntos_leidos?.length || 0)} puntos
                    {" · "}📸 {sesion.total_fotos ?? (sesion.fotos?.length || 0)} fotos
                    {typeof dur === "number" ? `  ·  ⏱ ${dur} min` : ""}
                  </Text>
                  {Array.isArray(sesion.puntos_leidos) && sesion.puntos_leidos.length > 0 ? (
                    <View style={{ marginTop: 6, gap: 2 }}>
                      {sesion.puntos_leidos.slice(0, 6).map((p: any, idx: number) => (
                        <Text key={idx} style={styles.cardBody} numberOfLines={1}>
                          • {p.nombre_punto || "QR"} — {formatDateTime(p.leido_at, tz)}
                        </Text>
                      ))}
                      {sesion.puntos_leidos.length > 6 ? (
                        <Text style={[styles.cardBody, { fontStyle: "italic" }]}>
                          …y {sesion.puntos_leidos.length - 6} más
                        </Text>
                      ) : null}
                    </View>
                  ) : null}
                  <Text style={[styles.cardBody, { textAlign: "right", marginTop: 4, color: colors.tactical.telemetry, fontSize: 11 }]}>
                    Ver detalle →
                  </Text>
                </TouchableOpacity>
              );
            }
            // Pre-cómputo de isLoginSelfie para permitir que el card padre
            // reserve paddingRight y evitar solape del texto con el avatar
            // posicionado absolutamente en la esquina superior derecha.
            const _evAll: string[] = Array.isArray((it as any).evidencias_base64) && (it as any).evidencias_base64.length
              ? (it as any).evidencias_base64
              : (it.evidencia_base64 ? [it.evidencia_base64] : []);
            const _isLoginSelfie =
              _evAll.length === 1 &&
              typeof it.descripcion === "string" &&
              it.descripcion.startsWith("Inicia turno");
            return (
              <View
                key={it.id}
                style={[
                  styles.card,
                  isInci && { borderLeftWidth: 3, borderLeftColor: colors.tactical.warning },
                  _isLoginSelfie && { paddingRight: 84 },
                ]}
              >
                <View style={styles.cardHeader}>
                <Text style={styles.cardTime}>
                  {formatDateTime(it.created_at, tz)}
                </Text>
                  {it.origen === "voz" ? <Mic size={12} color={colors.tactical.telemetry} /> : null}
                  {isInci ? <AlertTriangle size={12} color={colors.tactical.warning} /> : null}
                  {isRond ? <QrCode size={12} color={colors.tactical.telemetry} /> : null}
                  {isInci && (it.tipo_incidencia_nombre || it.tipo_incidencia_id) ? (
                    <View style={styles.tipoPill}>
                      <Text style={styles.tipoPillTxt} numberOfLines={1}>
                        {it.tipo_incidencia_nombre || "Tipo"}
                      </Text>
                    </View>
                  ) : null}
                </View>
                <Text style={styles.cardSnapshot} numberOfLines={1}>
                  {e.objetivo_nombre} · {e.cliente_nombre}
                </Text>
                <Text style={styles.cardSnapshot2} numberOfLines={1}>
                  {e.oficial_nombre}
                  {e.oficial_codigo ? ` · ${e.oficial_codigo}` : ""}
                </Text>
                <Text style={styles.cardBody}>
                  {it.descripcion || it.texto || it.qr_contenido || "—"}
                </Text>
                {(() => {
                  const ev = _evAll;
                  const isLoginSelfie = _isLoginSelfie;
                  if (!ev.length) return null;
                  // Render diferenciado: la selfie de login se muestra como
                  // avatar circular pequeño (48x48) para no dominar la
                  // tarjeta; el resto de evidencias como thumbnails 140x105.
                  if (isLoginSelfie) {
                    // Selfie de verificación posicionada absolutamente en
                    // top-right de la tarjeta, con avatar + badge apilado
                    // vertical. El card padre reserva paddingRight para
                    // evitar solape con el texto (ver isLoginSelfie abajo).
                    return (
                      <View style={styles.selfieCorner} pointerEvents="none">
                        <Image
                          source={{ uri: `data:image/jpeg;base64,${ev[0]}` }}
                          style={styles.selfieAvatar}
                        />
                        <Text style={styles.selfieBadge}>Selfie</Text>
                      </View>
                    );
                  }
                  return (
                    <View style={{ marginTop: spacing.sm }}>
                      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                        {ev.slice(0, 4).map((p: string, idx: number) => (
                          <Image
                            key={idx}
                            source={{ uri: `data:image/jpeg;base64,${p}` }}
                            style={styles.cardPhoto}
                            resizeMode="contain"
                          />
                        ))}
                      </View>
                    </View>
                  );
                })()}
              </View>
            );
          })}
        </ScrollView>
      )}

      {/* Rondín session detail modal */}
      <RondinSesionDetalle
        visible={!!openSesionId}
        sesionId={openSesionId}
        tz={tz}
        refs={refs}
        onClose={() => setOpenSesionId(null)}
      />
    </View>
  );
}

// ---------- Helpers ----------
export function WebDateInput({
  value, onChange, placeholder,
}: { value: string; onChange: (v: string) => void; placeholder?: string }) {
  // On web, render a real <input type="date"> for the native browser date picker.
  // On native, fall back to a plain text input (admins use web anyway).
  if (Platform.OS === "web") {
    return React.createElement("input", {
      type: "date",
      value: value || "",
      onChange: (e: any) => onChange(e.target.value),
      style: {
        background: colors.bg.obsidian,
        color: colors.text.primary,
        border: `1px solid ${colors.surface.border}`,
        borderRadius: 4,
        padding: "4px 8px",
        fontSize: 12,
        fontFamily: "inherit",
        outline: "none",
        colorScheme: "dark",
      },
    });
  }
  return (
    <TextInput
      style={styles.dateInput}
      value={value}
      onChangeText={onChange}
      placeholder={placeholder || "YYYY-MM-DD"}
      placeholderTextColor={colors.text.muted}
    />
  );
}

export function PresetSelector({ value, onChange }: { value: DatePreset; onChange: (v: DatePreset) => void }) {
  const opts: { v: DatePreset; label: string }[] = [
    { v: "hoy", label: "Hoy" },
    { v: "ayer", label: "Ayer" },
    { v: "semana", label: "7 días" },
    { v: "mes", label: "30 días" },
    { v: "custom", label: "Personalizado" },
  ];
  return (
    <View style={{ flexDirection: "row", gap: 4 }}>
      {opts.map((o) => (
        <TouchableOpacity
          key={o.v}
          style={[styles.presetBtn, value === o.v && styles.presetBtnActive]}
          onPress={() => onChange(o.v)}
        >
          <Text style={[styles.presetText, value === o.v && styles.presetTextActive]}>{o.label}</Text>
        </TouchableOpacity>
      ))}
    </View>
  );
}

function SubTab({
  label, icon: Icon, count, active, onPress, highlight,
}: { label: string; icon: any; count: number; active: boolean; onPress: () => void; highlight?: string }) {
  return (
    <TouchableOpacity
      style={[styles.subTabBtn, active && styles.subTabBtnActive]}
      onPress={onPress}
    >
      <Icon size={14} color={active ? colors.tactical.telemetry : colors.text.secondary} />
      <Text style={[styles.subTabText, active && styles.subTabTextActive]}>{label}</Text>
      <View style={[styles.subTabBadge, highlight ? { backgroundColor: highlight + "30", borderColor: highlight } : null]}>
        <Text style={[styles.subTabBadgeText, highlight ? { color: highlight } : null]}>{count}</Text>
      </View>
    </TouchableOpacity>
  );
}

export function RefDropdown({
  icon: Icon, placeholder, value, options, onChange,
}: { icon: any; placeholder: string; value: string; options: any[]; onChange: (v: string) => void }) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const selected = options.find((o) => o.id === value);
  const filtered = useMemo(() => {
    const qq = q.trim().toLowerCase();
    return options.filter((o) => !qq || (o.nombre || "").toLowerCase().includes(qq));
  }, [options, q]);
  return (
    <>
      <TouchableOpacity style={styles.filterChip} onPress={() => { setQ(""); setOpen(true); }}>
        <Icon size={14} color={colors.tactical.telemetry} />
        <Text style={styles.chipText} numberOfLines={1}>
          {selected ? selected.nombre : placeholder}
        </Text>
        <ChevronDown size={12} color={colors.text.muted} />
      </TouchableOpacity>
      <Modal visible={open} transparent animationType="fade" onRequestClose={() => setOpen(false)}>
        <TouchableOpacity style={styles.modalBg} activeOpacity={1} onPress={() => setOpen(false)}>
          <View style={styles.modalCard} onStartShouldSetResponder={() => true}>
            <View style={styles.searchRow}>
              <Search size={14} color={colors.text.muted} />
              <TextInput
                value={q}
                onChangeText={setQ}
                style={styles.searchInput}
                placeholder={placeholder}
                placeholderTextColor={colors.text.muted}
                autoFocus
              />
            </View>
            <ScrollView style={{ maxHeight: 320 }}>
              <TouchableOpacity
                style={[styles.optRow, !value && styles.optActive]}
                onPress={() => { onChange(""); setOpen(false); }}
              >
                <Text style={styles.optDim}>— Todos —</Text>
                {!value && <Check size={14} color={colors.tactical.telemetry} />}
              </TouchableOpacity>
              {filtered.map((o) => (
                <TouchableOpacity
                  key={o.id}
                  style={[styles.optRow, value === o.id && styles.optActive]}
                  onPress={() => { onChange(o.id); setOpen(false); }}
                >
                  <Text style={[styles.optText, value === o.id && styles.optTextActive]} numberOfLines={1}>
                    {o.nombre}
                  </Text>
                  {value === o.id && <Check size={14} color={colors.tactical.telemetry} />}
                </TouchableOpacity>
              ))}
            </ScrollView>
          </View>
        </TouchableOpacity>
      </Modal>
    </>
  );
}

const styles: any = createThemedStyles(() => StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.bg.obsidian },
  filterBar: { padding: spacing.md, gap: spacing.sm, borderBottomWidth: 1, borderBottomColor: colors.surface.border, backgroundColor: colors.bg.charcoal },
  filterRow: { flexDirection: "row", flexWrap: "wrap", gap: spacing.sm, alignItems: "center" },
  filterChip: {
    flexDirection: "row", alignItems: "center", gap: 6,
    backgroundColor: colors.surface.card, borderWidth: 1, borderColor: colors.surface.border,
    paddingHorizontal: 10, paddingVertical: 6, borderRadius: radius.sm,
    maxWidth: 240,
  },
  dateChip: {
    flexDirection: "row", alignItems: "center", gap: 6,
    backgroundColor: colors.surface.card, borderWidth: 1, borderColor: colors.surface.border,
    paddingHorizontal: 10, paddingVertical: 6, borderRadius: radius.sm,
    flexShrink: 0,
  },
  chipText: { color: colors.text.primary, fontSize: 12, fontWeight: "600" },
  refreshBtn: {
    flexDirection: "row", alignItems: "center", gap: 6,
    backgroundColor: colors.tactical.telemetry + "20", borderWidth: 1, borderColor: colors.tactical.telemetry,
    paddingHorizontal: 12, paddingVertical: 6, borderRadius: radius.sm,
  },
  refreshText: { color: colors.tactical.telemetry, fontSize: 12, fontWeight: "700" },
  metaRow: { flexDirection: "row", alignItems: "center", gap: spacing.sm },
  metaText: { color: colors.text.muted, fontSize: 10, letterSpacing: 0.5 },
  presetBtn: { paddingHorizontal: 8, paddingVertical: 4, borderRadius: radius.sm },
  presetBtnActive: { backgroundColor: colors.tactical.telemetry + "30" },
  presetText: { color: colors.text.secondary, fontSize: 11, fontWeight: "600" },
  presetTextActive: { color: colors.tactical.telemetry, fontWeight: "800" },
  dateInput: {
    color: colors.text.primary, fontSize: 11, paddingHorizontal: 6, paddingVertical: 2,
    backgroundColor: colors.bg.obsidian, borderWidth: 1, borderColor: colors.surface.border,
    borderRadius: 4, width: 100,
    ...(Platform.OS === "web" ? ({ outlineStyle: "none" } as any) : {}),
  },
  dateSep: { color: colors.text.muted, fontSize: 11 },
  subTabs: { flexDirection: "row", alignItems: "center", paddingHorizontal: spacing.md, paddingVertical: spacing.sm, gap: spacing.sm, borderBottomWidth: 1, borderBottomColor: colors.surface.border },
  subTabBtn: { flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 12, paddingVertical: 6, borderRadius: radius.sm, borderWidth: 1, borderColor: "transparent" },
  subTabBtnActive: { borderColor: colors.tactical.telemetry, backgroundColor: colors.tactical.telemetry + "15" },
  subTabText: { color: colors.text.secondary, fontSize: 12, fontWeight: "600" },
  subTabTextActive: { color: colors.tactical.telemetry, fontWeight: "800" },
  subTabBadge: { paddingHorizontal: 6, paddingVertical: 1, borderRadius: 10, backgroundColor: colors.surface.card, borderWidth: 1, borderColor: colors.surface.border },
  tipoPill: {
    paddingHorizontal: 8, paddingVertical: 2, borderRadius: 999,
    backgroundColor: "rgba(245,158,11,0.15)",
    borderWidth: 1, borderColor: "rgba(245,158,11,0.45)",
    marginLeft: 4,
  },
  tipoPillTxt: { fontSize: 10, fontWeight: "700", color: colors.tactical.warning, letterSpacing: 0.3 },
  exportBtn: {
    flexDirection: "row", alignItems: "center", gap: 6,
    paddingHorizontal: spacing.sm, paddingVertical: 6,
    borderRadius: radius.sm,
    backgroundColor: colors.surface.card,
    borderWidth: 1, borderColor: colors.surface.border,
  },
  exportBtnDisabled: { opacity: 0.4 },
  exportTxt: { color: colors.text.primary, fontSize: 12, fontWeight: "600" },
  subTabBadgeText: { color: colors.text.primary, fontSize: 10, fontWeight: "700" },
  listContent: { padding: spacing.md, gap: spacing.sm },
  card: { backgroundColor: colors.surface.card, borderWidth: 1, borderColor: colors.surface.border, borderRadius: radius.md, padding: spacing.md, gap: 4 },
  cardHeader: { flexDirection: "row", alignItems: "center", gap: 6 },
  cardTime: { color: colors.text.muted, fontSize: 10, letterSpacing: 0.5, fontWeight: "700" },
  cardSnapshot: { color: colors.text.primary, fontSize: 12, fontWeight: "700" },
  cardSnapshot2: { color: colors.text.secondary, fontSize: 11 },
  cardBody: { color: colors.text.primary, fontSize: 13, lineHeight: 18, marginTop: 4 },
  // Foto compacta que muestra la imagen COMPLETA (resizeMode contain)
  // sin recortar, para visualizar evidencia en el panel en vivo.
  cardPhoto: { width: 140, height: 105, borderRadius: radius.sm, backgroundColor: "#000" },
  selfieRow: {
    marginTop: spacing.sm,
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
  },
  selfieCorner: {
    position: "absolute",
    top: spacing.sm,
    right: spacing.sm,
    alignItems: "center",
    gap: 4,
  },
  selfieAvatar: {
    width: 56,
    height: 56,
    borderRadius: 28,
    backgroundColor: "#000",
    borderWidth: 1,
    borderColor: colors.tactical.telemetry,
  },
  selfieBadge: {
    fontSize: 9,
    fontWeight: "700",
    color: colors.tactical.telemetry,
    textTransform: "uppercase",
    letterSpacing: 0.5,
    textAlign: "center",
  },
  empty: { padding: spacing.xl, alignItems: "center" },
  emptyText: { color: colors.text.muted, fontSize: 13, fontStyle: "italic" },
  modalBg: { flex: 1, backgroundColor: "rgba(0,0,0,0.55)", alignItems: "center", justifyContent: "center", padding: spacing.lg },
  modalCard: { width: "100%", maxWidth: 420, backgroundColor: colors.surface.card, borderWidth: 1, borderColor: colors.surface.border, borderRadius: radius.lg, padding: spacing.md, gap: spacing.sm },
  searchRow: { flexDirection: "row", alignItems: "center", gap: 8, backgroundColor: colors.bg.obsidian, borderWidth: 1, borderColor: colors.surface.border, borderRadius: radius.sm, paddingHorizontal: spacing.sm },
  searchInput: { flex: 1, color: colors.text.primary, fontSize: 13, paddingVertical: spacing.sm, ...(Platform.OS === "web" ? ({ outlineStyle: "none" } as any) : {}) },
  optRow: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingHorizontal: spacing.md, paddingVertical: 10, borderRadius: radius.sm, borderWidth: 1, borderColor: "transparent", gap: spacing.sm },
  optActive: { borderColor: colors.tactical.telemetry, backgroundColor: colors.tactical.telemetry + "15" },
  optText: { flex: 1, color: colors.text.primary, fontSize: 13, fontWeight: "600" },
  optTextActive: { color: colors.tactical.telemetry, fontWeight: "800" },
  optDim: { flex: 1, color: colors.text.muted, fontSize: 13, fontStyle: "italic" },
}));
