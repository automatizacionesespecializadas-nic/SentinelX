/**
 * Sentinel X — Historial GPS (audit-grade per-user track)
 *
 * Web-only panel for admin/supervisor roles to inspect a single
 * employee's historical GPS trail over a date range, plotted as a
 * polyline on a Leaflet map (free OpenStreetMap tiles).
 *
 * Tenant isolation is enforced server-side by GET /historial-gps/{id},
 * which validates that the requested usuario_id belongs to the caller's
 * empresa_id before returning any data. This panel just orchestrates the
 * UI; no client-side filtering can compromise multi-tenancy.
 */
import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
  ScrollView,
  ActivityIndicator,
  Platform,
  Alert,
} from "react-native";
import { Search, MapPin, Download } from "lucide-react-native";

import { api } from "@/src/api/client";
import { useAuth } from "@/src/context/AuthContext";
import { colors, spacing, radius, typography } from "@/src/theme";

const isWeb = Platform.OS === "web";

type Empleado = {
  id: string;
  nombre: string;
  codigo_empleado?: string | null;
  role?: string;
};

type Punto = {
  usuario_id: string;
  ubicacion: { type: string; coordinates: [number, number] };
  fecha_hora: string;
  regime?: string;
};

/** Convert a JS Date → local-time string suitable for <input type="datetime-local"> */
function toLocalInput(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** Convert a "YYYY-MM-DDTHH:MM" local string → ISO-8601 UTC for the API. */
function localInputToIsoUtc(local: string): string {
  // new Date("YYYY-MM-DDTHH:MM") is interpreted as local time by browsers.
  return new Date(local).toISOString();
}

export function HistorialGpsPanel() {
  const { user } = useAuth();
  // Filter state — default to "last 24 h" ending now.
  const now = useMemo(() => new Date(), []);
  const yest = useMemo(() => new Date(now.getTime() - 24 * 60 * 60 * 1000), [now]);
  const [empleados, setEmpleados] = useState<Empleado[]>([]);
  const [empleadoId, setEmpleadoId] = useState<string>("");
  const [desde, setDesde] = useState<string>(toLocalInput(yest));
  const [hasta, setHasta] = useState<string>(toLocalInput(now));
  const [busy, setBusy] = useState(false);
  const [data, setData] = useState<{
    nombre: string | null;
    codigo: string | null;
    total: number;
    truncated: boolean;
    items: Punto[];
  } | null>(null);

  // Load employees the user can pick from
  useEffect(() => {
    (async () => {
      const r = await api.list("empleados");
      if (r.ok) {
        const filtered = (r.data as Empleado[]).filter(
          (e) => e.role !== "super_admin" && e.role !== "cliente",
        );
        setEmpleados(filtered);
        if (filtered.length > 0 && !empleadoId) setEmpleadoId(filtered[0].id);
      }
    })();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const consultar = useCallback(async () => {
    if (!empleadoId) {
      Alert.alert("Validación", "Seleccione un empleado.");
      return;
    }
    setBusy(true);
    const r = await api.historialGps(empleadoId, {
      desde: localInputToIsoUtc(desde),
      hasta: localInputToIsoUtc(hasta),
      limit: 10000,
    });
    setBusy(false);
    if (!r.ok) {
      Alert.alert("Error", r.error || "No se pudo obtener el historial.");
      setData(null);
      return;
    }
    setData({
      nombre: r.data.nombre,
      codigo: r.data.codigo_empleado,
      total: r.data.total,
      truncated: r.data.truncated,
      items: r.data.items,
    });
  }, [empleadoId, desde, hasta]);

  const exportCsv = useCallback(() => {
    if (!data || data.items.length === 0) return;
    const lines = [
      "fecha_hora,latitud,longitud,regime",
      ...data.items.map((p) => {
        const [lng, lat] = p.ubicacion.coordinates;
        return `${p.fecha_hora},${lat},${lng},${p.regime || ""}`;
      }),
    ].join("\n");
    if (!isWeb) return;
    const blob = new Blob([lines], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `historial_${data.codigo || empleadoId}_${desde}_${hasta}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }, [data, empleadoId, desde, hasta]);

  // Operative roles cannot see this panel — extra UX guard
  // (server-side require_roles is the real enforcer).
  const allowedRole = ["super_admin", "admin_empresa", "gerente", "supervisor"].includes(user?.role || "");
  if (!allowedRole) {
    return (
      <View style={styles.container}>
        <Text style={styles.warn}>No tiene permisos para consultar el historial GPS.</Text>
      </View>
    );
  }

  return (
    <ScrollView style={styles.container} contentContainerStyle={{ paddingBottom: 32 }}>
      <View style={styles.headerRow}>
        <MapPin size={20} color={colors.tactical.telemetry} />
        <Text style={styles.title}>Historial GPS</Text>
      </View>
      <Text style={styles.subtitle}>
        Recorrido auditado por empleado. Datos persistidos en la colección{" "}
        <Text style={{ color: colors.tactical.telemetry, fontFamily: "monospace" }}>historial_gps</Text>{" "}
        — aislados por tenant.
      </Text>

      {/* Filters */}
      <View style={styles.filters}>
        <View style={styles.field}>
          <Text style={styles.label}>Empleado</Text>
          {isWeb ? (
            // @ts-ignore — native <select> works perfectly on web and avoids
            // hauling a 3rd-party picker into the bundle for one screen.
            <select
              value={empleadoId}
              onChange={(e: any) => setEmpleadoId(e.target.value)}
              style={selectStyle}
            >
              {empleados.map((e) => (
                <option key={e.id} value={e.id}>
                  {e.nombre}{e.codigo_empleado ? ` · #${e.codigo_empleado}` : ""}
                </option>
              ))}
            </select>
          ) : (
            <Text style={styles.warn}>Disponible solo en versión web.</Text>
          )}
        </View>
        <View style={styles.field}>
          <Text style={styles.label}>Desde</Text>
          {isWeb ? (
            // @ts-ignore
            <input type="datetime-local" value={desde} onChange={(e: any) => setDesde(e.target.value)} style={inputStyle} />
          ) : null}
        </View>
        <View style={styles.field}>
          <Text style={styles.label}>Hasta</Text>
          {isWeb ? (
            // @ts-ignore
            <input type="datetime-local" value={hasta} onChange={(e: any) => setHasta(e.target.value)} style={inputStyle} />
          ) : null}
        </View>
        <TouchableOpacity style={styles.primaryBtn} onPress={consultar} disabled={busy}>
          {busy ? (
            <ActivityIndicator size="small" color={colors.bg.obsidian} />
          ) : (
            <Search size={16} color={colors.bg.obsidian} />
          )}
          <Text style={styles.primaryText}>{busy ? "Consultando…" : "Consultar"}</Text>
        </TouchableOpacity>
        {data && data.items.length > 0 ? (
          <TouchableOpacity style={styles.secondaryBtn} onPress={exportCsv}>
            <Download size={16} color={colors.text.primary} />
            <Text style={styles.secondaryText}>Exportar CSV</Text>
          </TouchableOpacity>
        ) : null}
      </View>

      {/* Summary */}
      {data ? (
        <View style={styles.summary}>
          <View style={styles.summaryItem}>
            <Text style={styles.summaryNum}>{data.total}</Text>
            <Text style={styles.summaryLabel}>Puntos</Text>
          </View>
          <View style={styles.summaryItem}>
            <Text style={styles.summaryNum}>{data.nombre || "—"}</Text>
            <Text style={styles.summaryLabel}>Empleado</Text>
          </View>
          {data.truncated ? (
            <View style={[styles.summaryItem, { backgroundColor: "rgba(241,196,15,0.18)" }]}>
              <Text style={[styles.summaryNum, { color: "#F1C40F", fontSize: 14 }]}>Truncado</Text>
              <Text style={styles.summaryLabel}>Reduzca el rango</Text>
            </View>
          ) : null}
        </View>
      ) : null}

      {/* Map */}
      {data && data.items.length > 0 ? (
        <HistorialMap items={data.items} />
      ) : data ? (
        <View style={styles.empty}>
          <Text style={styles.warn}>Sin datos en el rango seleccionado.</Text>
        </View>
      ) : null}
    </ScrollView>
  );
}

// ---------------- Leaflet renderer ----------------
function HistorialMap({ items }: { items: Punto[] }) {
  if (!isWeb) return null;
  const points = items.map((p) => ({
    lat: p.ubicacion.coordinates[1],
    lng: p.ubicacion.coordinates[0],
    t: p.fecha_hora,
    r: p.regime || "",
  }));
  const first = points[0];
  const html = `<!DOCTYPE html><html><head>
<link rel="stylesheet" href="https://unpkg.com/leaflet@1.9.4/dist/leaflet.css" />
<style>
html,body,#map{margin:0;padding:0;height:100%;background:#050505;}
.leaflet-control-layers{background:#0f1418 !important;color:#e6edf3 !important;border:1px solid #1f2933 !important;}
.leaflet-control-layers-expanded{padding:8px 12px !important;}
.leaflet-control-layers label{color:#e6edf3 !important;font-family:system-ui,-apple-system,sans-serif;font-size:12px;}
.legend{position:absolute;bottom:10px;left:10px;z-index:1000;background:#0f1418;border:1px solid #1f2933;color:#e6edf3;
  padding:8px 12px;border-radius:6px;font:12px system-ui,-apple-system,sans-serif;}
.legend .dot{display:inline-block;width:10px;height:10px;border-radius:50%;margin-right:6px;vertical-align:middle;}
</style></head><body><div id="map"></div>
<div class="legend">
  <div><span class="dot" style="background:#22C55E"></span>Inicio</div>
  <div><span class="dot" style="background:#EF4444"></span>Fin</div>
  <div><span class="dot" style="background:#00E5FF"></span>Punto intermedio</div>
</div>
<script src="https://unpkg.com/leaflet@1.9.4/dist/leaflet.js"></script>
<script>
const m = L.map('map').setView([${first.lat}, ${first.lng}], 14);
const street = L.tileLayer('https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png',{attribution:'© OSM · CARTO',maxZoom:19});
const sat = L.layerGroup([
  L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',{attribution:'Tiles © Esri',maxZoom:19}),
  L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}',{attribution:'Labels © Esri',maxZoom:19,opacity:0.85}),
]);
street.addTo(m);
L.control.layers({'Mapa':street,'Satélite':sat}, null, {position:'topright',collapsed:true}).addTo(m);

const data = ${JSON.stringify(points)};
// Polyline (the track)
const latlngs = data.map(p => [p.lat, p.lng]);
const line = L.polyline(latlngs, {color:'#00E5FF', weight:3, opacity:0.85}).addTo(m);

// Start marker (green)
L.circleMarker(latlngs[0], {radius:8, color:'#22C55E', fillColor:'#22C55E', fillOpacity:0.95, weight:2})
  .addTo(m).bindPopup('<b>Inicio</b><br>' + data[0].t);

// End marker (red) — only if there is more than one point
if (data.length > 1) {
  const lastIdx = data.length - 1;
  L.circleMarker(latlngs[lastIdx], {radius:8, color:'#EF4444', fillColor:'#EF4444', fillOpacity:0.95, weight:2})
    .addTo(m).bindPopup('<b>Fin</b><br>' + data[lastIdx].t);
}

// Intermediate dots (sampled — never more than ~150 to keep the map snappy)
const step = Math.max(1, Math.floor(data.length / 150));
for (let i = step; i < data.length - 1; i += step) {
  L.circleMarker(latlngs[i], {radius:3, color:'#00E5FF', fillColor:'#00E5FF', fillOpacity:0.7, weight:0})
    .addTo(m).bindPopup('<b>' + data[i].t + '</b><br>' + (data[i].r || ''));
}

m.fitBounds(line.getBounds(), {padding:[40,40]});
</script></body></html>`;

  return (
    // Force a clean iframe remount on every new dataset so the polyline
    // does not stack on top of the previous query.
    // @ts-ignore
    <iframe
      key={`${points[0].t}|${points[points.length - 1].t}|${points.length}`}
      // @ts-ignore — srcDoc is the standard way to inline HTML into an iframe
      srcDoc={html}
      style={{ width: "100%", height: 520, border: `1px solid ${colors.surface.border}`, borderRadius: 8, marginTop: spacing.md }}
      title="Historial GPS Map"
    />
  );
}

// ---------------- Styles ----------------
const inputStyle: any = {
  background: "#0f1418",
  color: "#e6edf3",
  border: "1px solid #1f2933",
  padding: "8px 10px",
  borderRadius: 6,
  fontSize: 13,
  fontFamily: "system-ui,-apple-system,sans-serif",
  minWidth: 180,
};
const selectStyle: any = { ...inputStyle, minWidth: 240 };

const styles = StyleSheet.create({
  container: { flex: 1, padding: spacing.md },
  headerRow: { flexDirection: "row", alignItems: "center", gap: spacing.sm, marginBottom: spacing.xs },
  title: { ...typography.h2, color: colors.text.primary },
  subtitle: { color: colors.text.muted, fontSize: 12, marginBottom: spacing.md, lineHeight: 18 },
  filters: {
    flexDirection: "row", flexWrap: "wrap", alignItems: "flex-end",
    gap: spacing.md, marginBottom: spacing.md,
    backgroundColor: colors.surface.elevated,
    borderWidth: 1, borderColor: colors.surface.border,
    borderRadius: radius.md, padding: spacing.md,
  },
  field: { gap: 4 },
  label: { ...typography.label, color: colors.text.secondary, fontSize: 12, textTransform: "uppercase", letterSpacing: 1 },
  primaryBtn: {
    flexDirection: "row", alignItems: "center", gap: 6,
    backgroundColor: colors.tactical.telemetry,
    paddingHorizontal: spacing.md, paddingVertical: spacing.sm,
    borderRadius: radius.md, alignSelf: "flex-end",
  },
  primaryText: { color: colors.bg.obsidian, fontWeight: "700", fontSize: 14 },
  secondaryBtn: {
    flexDirection: "row", alignItems: "center", gap: 6,
    backgroundColor: colors.surface.elevated,
    borderWidth: 1, borderColor: colors.surface.border,
    paddingHorizontal: spacing.md, paddingVertical: spacing.sm,
    borderRadius: radius.md, alignSelf: "flex-end",
  },
  secondaryText: { color: colors.text.primary, fontWeight: "600", fontSize: 13 },
  summary: {
    flexDirection: "row", gap: spacing.md, marginBottom: spacing.md,
  },
  summaryItem: {
    flex: 1, alignItems: "center", paddingVertical: spacing.md,
    backgroundColor: colors.surface.elevated,
    borderWidth: 1, borderColor: colors.surface.border,
    borderRadius: radius.md,
  },
  summaryNum: { ...typography.h2, color: colors.text.primary },
  summaryLabel: { color: colors.text.muted, fontSize: 12, textTransform: "uppercase", letterSpacing: 1, marginTop: 2 },
  empty: {
    padding: spacing.lg, alignItems: "center", borderRadius: radius.md,
    backgroundColor: colors.surface.elevated, borderWidth: 1, borderColor: colors.surface.border,
  },
  warn: { color: colors.text.secondary, fontSize: 13 },
});

export default HistorialGpsPanel;
