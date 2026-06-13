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
        Recorrido auditado por empleado.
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
  const points = items.map((p) => ({
    lat: p.ubicacion.coordinates[1],
    lng: p.ubicacion.coordinates[0],
    t: p.fecha_hora,
    r: p.regime || "",
  }));
  // Modo de visualización:
  //   - "raw"  → trazo GPS crudo (FIEL al recorrido real, default)
  //   - "snap" → ruta ajustada a calles vía OSRM (más limpio, puede divergir)
  const [mode, setMode] = React.useState<"raw" | "snap">("raw");
  const [snappedPath, setSnappedPath] = React.useState<number[][] | null>(null);
  React.useEffect(() => {
    // Sólo computar snap si el usuario lo solicita.
    if (mode !== "snap") return;
    if (snappedPath && snappedPath.length >= 2) return;
    let cancelled = false;
    (async () => {
      if (points.length < 2) return;
      // PRECISIÓN MÁXIMA: pre-filtrar duplicados >= 4 m (antes 6 m) para
      // preservar más detalle del trazo real sin desbordar OSRM.
      const haversine = (a: any, b: any) => {
        const R = 6371000;
        const toR = (x: number) => (x * Math.PI) / 180;
        const dLat = toR(b.lat - a.lat);
        const dLng = toR(b.lng - a.lng);
        const s = Math.sin(dLat / 2) ** 2 +
                  Math.cos(toR(a.lat)) * Math.cos(toR(b.lat)) * Math.sin(dLng / 2) ** 2;
        return 2 * R * Math.asin(Math.sqrt(s));
      };
      const cleaned: any[] = [];
      for (const p of points) {
        if (cleaned.length === 0) { cleaned.push(p); continue; }
        if (haversine(cleaned[cleaned.length - 1], p) >= 4) cleaned.push(p);
      }
      if (cleaned[cleaned.length - 1] !== points[points.length - 1]) {
        cleaned.push(points[points.length - 1]);
      }
      // CLAVE: batches PEQUEÑOS con OVERLAP. Match es más preciso con pocos
      // puntos a la vez (evita "saltos" a calles paralelas en tramos largos).
      // Overlap de 4 puntos = continuidad entre segmentos sin huecos.
      const BATCH = 30;
      const OVERLAP = 4;
      const out: number[][] = [];
      const fetchMatch = async (slice: any[]) => {
        const coords = slice.map((p) => p.lng + "," + p.lat).join(";");
        const ts = slice.map((p) => Math.floor(new Date(p.t).getTime() / 1000)).join(";");
        // Radio 15 m: muy ajustado → OSRM SOLO snap si está muy seguro;
        // si no, devuelve NoMatch y caemos al trazo crudo (más fiel).
        // SIN `tidy=true`: tidy elimina puntos "ruidosos" y suaviza curvas
        // reales (deriva la ruta hacia atajos imaginarios). Mejor preservar.
        const rad = slice.map(() => "15").join(";");
        const url = `https://router.project-osrm.org/match/v1/driving/${coords}?geometries=geojson&overview=full&gaps=split&radiuses=${rad}&timestamps=${ts}`;
        try {
          const r = await fetch(url);
          if (!r.ok) return null;
          const j = await r.json();
          if (j.code !== "Ok" || !j.matchings?.length) return null;
          // Confianza promedio: si <0.5, descartamos el match (es probable
          // que OSRM esté forzando una ruta poco fiable).
          const confidences = j.matchings.map((m: any) => m.confidence ?? 1);
          const avgConf = confidences.reduce((a: number, b: number) => a + b, 0) / confidences.length;
          if (avgConf < 0.5) return null;
          const acc: number[][] = [];
          for (const m of j.matchings) {
            if (m.geometry?.coordinates) {
              for (const c of m.geometry.coordinates) acc.push([c[1], c[0]]);
            }
          }
          return acc;
        } catch { return null; }
      };
      // CAMBIO IMPORTANTE: eliminamos el fallback a OSRM Route (calculaba
      // el camino MÁS CORTO entre puntos muestreados, no la ruta real
      // recorrida → causaba "inventos" de calles distintas).
      // Cuando Match falla, usamos los puntos GPS CRUDOS de ese tramo.
      for (let i = 0; i < cleaned.length; i += (BATCH - OVERLAP)) {
        const slice = cleaned.slice(i, Math.min(cleaned.length, i + BATCH));
        if (slice.length < 2) {
          out.push(...slice.map((p) => [p.lat, p.lng]));
          break;
        }
        const seg = await fetchMatch(slice);
        if (seg && seg.length >= 2) {
          // En batches con overlap, evitar duplicar el último tramo solapado.
          const skip = (i > 0 && out.length > 0) ? Math.min(5, seg.length - 1) : 0;
          out.push(...seg.slice(skip));
        } else {
          // Match falló o baja confianza → preservar trazo crudo (fiel).
          const skip = (i > 0 && out.length > 0) ? Math.min(OVERLAP, slice.length - 1) : 0;
          out.push(...slice.slice(skip).map((p) => [p.lat, p.lng]));
        }
      }
      if (!cancelled && out.length >= 2) setSnappedPath(out);
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items, mode]);
  if (!isWeb) return null;
  const first = points[0];
  const html = `<!DOCTYPE html><html><head>
<link rel="stylesheet" href="https://unpkg.com/leaflet@1.9.4/dist/leaflet.css" />
<style>
html,body{margin:0;padding:0;height:100%;background:#050505;font-family:system-ui,-apple-system,sans-serif;color:#e6edf3;}
#map{position:absolute;top:0;left:0;right:0;bottom:88px;}
.leaflet-control-layers{background:#0f1418 !important;color:#e6edf3 !important;border:1px solid #1f2933 !important;}
.leaflet-control-layers-expanded{padding:8px 12px !important;}
.leaflet-control-layers label{color:#e6edf3 !important;font-size:12px;}
.legend{position:absolute;top:10px;left:10px;z-index:1000;background:#0f1418;border:1px solid #1f2933;
  padding:8px 12px;border-radius:6px;font:12px system-ui,-apple-system,sans-serif;}
.legend .dot{display:inline-block;width:10px;height:10px;border-radius:50%;margin-right:6px;vertical-align:middle;}
/* Playback bar */
#playback{position:absolute;bottom:0;left:0;right:0;height:88px;background:#0f1418;
  border-top:1px solid #1f2933;padding:10px 14px;box-sizing:border-box;display:flex;flex-direction:column;gap:6px;}
.row{display:flex;align-items:center;gap:10px;}
#playBtn{background:#00E5FF;color:#050505;border:none;border-radius:6px;font-weight:700;
  padding:6px 14px;cursor:pointer;font-size:13px;min-width:88px;}
#playBtn:hover{filter:brightness(1.1);}
#playBtn.playing{background:#F1C40F;}
#timeLabel{font-family:monospace;font-size:13px;color:#00E5FF;min-width:200px;}
#progressInfo{color:#9aa6b2;font-size:11px;}
#scrub{flex:1;-webkit-appearance:none;appearance:none;height:6px;background:#1f2933;border-radius:3px;outline:none;}
#scrub::-webkit-slider-thumb{-webkit-appearance:none;appearance:none;width:18px;height:18px;
  border-radius:50%;background:#00E5FF;cursor:pointer;border:2px solid #050505;box-shadow:0 0 6px #00E5FF;}
#scrub::-moz-range-thumb{width:18px;height:18px;border-radius:50%;background:#00E5FF;
  cursor:pointer;border:2px solid #050505;}
.speedBtn{background:#1f2933;color:#e6edf3;border:1px solid #2c3540;padding:3px 9px;
  border-radius:4px;font-size:11px;cursor:pointer;}
.speedBtn.active{background:#00E5FF;color:#050505;border-color:#00E5FF;font-weight:700;}
.regimeBadge{padding:2px 8px;border-radius:4px;font-size:10px;text-transform:uppercase;letter-spacing:1px;}
.regimeBadge.vehicle{background:rgba(0,229,255,0.22);color:#00E5FF;}
.regimeBadge.pedestrian{background:rgba(46,204,113,0.22);color:#2ECC71;}
.regimeBadge.static_heartbeat{background:rgba(241,196,15,0.22);color:#F1C40F;}
</style></head><body>
<div id="map" style="position:absolute;top:0;left:0;right:0;bottom:88px;"></div>
<div class="legend">
  <div><span class="dot" style="background:#22C55E"></span>Inicio</div>
  <div><span class="dot" style="background:#EF4444"></span>Fin</div>
  <div><span class="dot" style="background:#00E5FF"></span>Posición actual</div>
</div>
<div id="playback">
  <div class="row">
    <button id="playBtn">▶ Reproducir</button>
    <input id="scrub" type="range" min="0" max="0" value="0" step="1" />
    <span id="timeLabel">—</span>
  </div>
  <div class="row">
    <span id="progressInfo">0 / 0</span>
    <span id="regimeLabel"></span>
    <div style="flex:1"></div>
    <span style="color:#9aa6b2;font-size:11px;">Velocidad:</span>
    <button class="speedBtn" data-speed="1">1x</button>
    <button class="speedBtn active" data-speed="4">4x</button>
    <button class="speedBtn" data-speed="16">16x</button>
    <button class="speedBtn" data-speed="64">64x</button>
  </div>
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
const SNAPPED = ${JSON.stringify(snappedPath || [])};
const latlngs = data.map(p => [p.lat, p.lng]);

// Línea de ruta. RAW por defecto (fiel al recorrido). Si el usuario
// activa "Snap-to-road" y OSRM responde con confianza, se usa esa versión.
const pathForLine = ${JSON.stringify(mode === "snap")} && (SNAPPED && SNAPPED.length >= 2) ? SNAPPED : latlngs;
let fullLine = L.polyline(pathForLine, {color:'#00E5FF', weight:3, opacity:0.55}).addTo(m);

// Trail amarillo hasta la posición actual del playback.
let trail = L.polyline([pathForLine[0]], {color:'#FFD60A', weight:5, opacity:0.95}).addTo(m);

// Marcadores Inicio + Fin
L.circleMarker(latlngs[0], {radius:7, color:'#22C55E', fillColor:'#22C55E', fillOpacity:0.95, weight:2})
  .addTo(m).bindPopup('<b>Inicio</b><br>' + data[0].t);
if (data.length > 1) {
  L.circleMarker(latlngs[data.length-1], {radius:7, color:'#EF4444', fillColor:'#EF4444', fillOpacity:0.95, weight:2})
    .addTo(m).bindPopup('<b>Fin</b><br>' + data[data.length-1].t);
}

// Marcador "Posición actual" — se mueve con el playback.
const nowIcon = L.divIcon({className:'',
  html:'<div style="width:18px;height:18px;border-radius:50%;background:#00E5FF;border:3px solid #050505;box-shadow:0 0 12px #00E5FF"></div>',
  iconSize:[18,18], iconAnchor:[9,9]});
const nowMarker = L.marker(latlngs[0], {icon: nowIcon}).addTo(m);

m.fitBounds(fullLine.getBounds(), {padding:[40,40]});

// ----- Controlador de Playback -----
const scrub = document.getElementById('scrub');
const playBtn = document.getElementById('playBtn');
const timeLabel = document.getElementById('timeLabel');
const progressInfo = document.getElementById('progressInfo');
const regimeLabel = document.getElementById('regimeLabel');
scrub.max = String(data.length - 1);

let idx = 0;
let playing = false;
let speed = 4;
let timer = null;

function fmtTime(iso) {
  try {
    const d = new Date(iso);
    return d.toLocaleString('es-PA', {dateStyle:'short', timeStyle:'medium'});
  } catch(_) { return iso; }
}

function regimeBadge(r) {
  if (!r) return '';
  const cls = (r === 'vehicle' || r === 'pedestrian' || r === 'static_heartbeat') ? r : '';
  return '<span class="regimeBadge ' + cls + '">' + r + '</span>';
}

function render(i) {
  idx = Math.max(0, Math.min(data.length - 1, i));
  const slice = latlngs.slice(0, idx + 1);
  trail.setLatLngs(slice);
  nowMarker.setLatLng(latlngs[idx]);
  scrub.value = String(idx);
  timeLabel.textContent = fmtTime(data[idx].t);
  progressInfo.textContent = (idx + 1) + ' / ' + data.length;
  regimeLabel.innerHTML = regimeBadge(data[idx].r);
}

function play() {
  if (playing) return;
  if (idx >= data.length - 1) idx = 0;
  playing = true;
  playBtn.textContent = '⏸ Pausa';
  playBtn.classList.add('playing');
  timer = setInterval(() => {
    if (idx >= data.length - 1) { pause(); return; }
    render(idx + 1);
  }, Math.max(20, 1000 / speed));
}

function pause() {
  playing = false;
  playBtn.textContent = '▶ Reproducir';
  playBtn.classList.remove('playing');
  if (timer) { clearInterval(timer); timer = null; }
}

playBtn.addEventListener('click', () => { playing ? pause() : play(); });
scrub.addEventListener('input', (e) => { pause(); render(parseInt(e.target.value || '0', 10)); });

document.querySelectorAll('.speedBtn').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.speedBtn').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    speed = parseInt(btn.dataset.speed, 10);
    if (playing) { pause(); play(); }
  });
});

render(0);
</script></body></html>`;

  return (
    <View>
      {/* Toggle de modo de visualización */}
      <View style={{ flexDirection: "row", gap: 8, alignItems: "center", marginTop: spacing.md }}>
        <Text style={{ color: colors.text.secondary, fontSize: 12, fontWeight: "600", letterSpacing: 0.5 }}>MODO:</Text>
        <TouchableOpacity
          onPress={() => setMode("raw")}
          style={{
            paddingHorizontal: 12, paddingVertical: 6, borderRadius: 6,
            borderWidth: 1,
            borderColor: mode === "raw" ? colors.tactical.telemetry : colors.surface.border,
            backgroundColor: mode === "raw" ? colors.tactical.telemetry + "20" : "transparent",
          }}
        >
          <Text style={{ color: mode === "raw" ? colors.tactical.telemetry : colors.text.secondary, fontSize: 12, fontWeight: "700" }}>
            Trazo crudo (fiel)
          </Text>
        </TouchableOpacity>
        <TouchableOpacity
          onPress={() => setMode("snap")}
          style={{
            paddingHorizontal: 12, paddingVertical: 6, borderRadius: 6,
            borderWidth: 1,
            borderColor: mode === "snap" ? colors.tactical.telemetry : colors.surface.border,
            backgroundColor: mode === "snap" ? colors.tactical.telemetry + "20" : "transparent",
          }}
        >
          <Text style={{ color: mode === "snap" ? colors.tactical.telemetry : colors.text.secondary, fontSize: 12, fontWeight: "700" }}>
            Snap a calles (suavizado)
          </Text>
        </TouchableOpacity>
        <Text style={{ color: colors.text.muted, fontSize: 11, flex: 1 }} numberOfLines={1}>
          {mode === "raw"
            ? "Muestra los puntos GPS exactos registrados — sin transformación."
            : "Ajusta la ruta a calles vía OSRM; puede divergir en zonas con baja precisión."}
        </Text>
      </View>
      {/* Force a clean iframe remount on every new dataset OR mode change. */}
      {/* @ts-ignore */}
      <iframe
        key={`${points[0].t}|${points[points.length - 1].t}|${points.length}|${mode}`}
        // @ts-ignore — srcDoc is the standard way to inline HTML into an iframe
        srcDoc={html}
        style={{ width: "100%", height: 620, border: `1px solid ${colors.surface.border}`, borderRadius: 8, marginTop: spacing.sm }}
        title="Historial GPS Map"
      />
    </View>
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
