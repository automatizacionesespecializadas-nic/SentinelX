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
  /** Precisión GPS en metros (accuracy del dispositivo) — radios dinámicos OSRM. */
  precision?: number | null;
  velocidad?: number | null;
};

/** Convert a JS Date → local-time string suitable for <input type="datetime-local"> */
function toLocalInput(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** Convert "YYYY-MM-DDTHH:MM" interpretado en `tz` → ISO-8601 UTC.
 *  Si no hay tz disponible, usa la del browser (comportamiento previo).
 *  Algoritmo DST-safe: tratamos el wall-clock como UTC para obtener un
 *  candidato, leemos cómo se ve en `tz`, y aplicamos la delta como offset.
 */
function localInputToIsoUtc(local: string, tz?: string | null): string {
  if (!tz) return new Date(local).toISOString();
  try {
    const normalized = local.length === 16 ? local + ":00" : local;
    const candidateMs = Date.parse(normalized + "Z");
    if (isNaN(candidateMs)) return new Date(local).toISOString();
    const fmt = new Intl.DateTimeFormat("en-CA", {
      timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
    });
    const parts = fmt.formatToParts(new Date(candidateMs));
    const get = (t: string) => parts.find((p) => p.type === t)?.value || "00";
    const hh = get("hour") === "24" ? "00" : get("hour");
    const tzWall = `${get("year")}-${get("month")}-${get("day")}T${hh}:${get("minute")}:${get("second")}Z`;
    const tzWallMs = Date.parse(tzWall);
    if (isNaN(tzWallMs)) return new Date(candidateMs).toISOString();
    return new Date(candidateMs + (candidateMs - tzWallMs)).toISOString();
  } catch { return new Date(local).toISOString(); }
}

export function HistorialGpsPanel() {
  const { user, empresa } = useAuth();
  const tenantTz = empresa?.timezone || null;
  // Filter state — default to "last 24 h" ending now.
  const now = useMemo(() => new Date(), []);
  const yest = useMemo(() => new Date(now.getTime() - 24 * 60 * 60 * 1000), [now]);
  // Defaults: last 24 h ending now, EXPRESADO en la zona horaria del tenant
  // (no del browser). Usamos toLocaleString para obtener wall-clock en tz.
  const tzFmt = (d: Date) => {
    if (!tenantTz) return toLocalInput(d);
    try {
      const fmt = new Intl.DateTimeFormat("en-CA", {
        timeZone: tenantTz, year: "numeric", month: "2-digit", day: "2-digit",
        hour: "2-digit", minute: "2-digit", hour12: false,
      });
      const parts = fmt.formatToParts(d);
      const g = (t: string) => parts.find((p) => p.type === t)?.value || "00";
      const hh = g("hour") === "24" ? "00" : g("hour");
      return `${g("year")}-${g("month")}-${g("day")}T${hh}:${g("minute")}`;
    } catch { return toLocalInput(d); }
  };
  const [empleados, setEmpleados] = useState<Empleado[]>([]);
  const [empleadoId, setEmpleadoId] = useState<string>("");
  const [desde, setDesde] = useState<string>(() => tzFmt(yest));
  const [hasta, setHasta] = useState<string>(() => tzFmt(now));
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
      desde: localInputToIsoUtc(desde, tenantTz),
      hasta: localInputToIsoUtc(hasta, tenantTz),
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
    // CSV con campos completos (F4): permite auditar offline la calidad
    // de cada punto. `precision` (accuracy en metros) y `velocidad`
    // (m/s) son las dos señales clave para entender por qué OSRM
    // pudo o no proyectar correctamente cada coordenada.
    const lines = [
      "fecha_hora,latitud,longitud,regime,precision_m,velocidad_ms",
      ...data.items.map((p) => {
        const [lng, lat] = p.ubicacion.coordinates;
        const prec = typeof p.precision === "number" ? p.precision.toFixed(1) : "";
        const vel = typeof p.velocidad === "number" ? p.velocidad.toFixed(2) : "";
        return `${p.fecha_hora},${lat},${lng},${p.regime || ""},${prec},${vel}`;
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
        <HistorialMap items={data.items} tenantTz={tenantTz} />
      ) : data ? (
        <View style={styles.empty}>
          <Text style={styles.warn}>Sin datos en el rango seleccionado.</Text>
        </View>
      ) : null}
    </ScrollView>
  );
}

// ---------------- Leaflet renderer ----------------
function HistorialMap({ items, tenantTz }: { items: Punto[]; tenantTz: string | null }) {
  const points = items.map((p) => ({
    lat: p.ubicacion.coordinates[1],
    lng: p.ubicacion.coordinates[0],
    t: p.fecha_hora,
    r: p.regime || "",
    // Precisión (accuracy del GPS). Si el dispositivo no la envía,
    // usamos 8 m como fallback razonable.
    acc: typeof p.precision === "number" && p.precision > 0 ? p.precision : 8,
  }));
  const [snappedPath, setSnappedPath] = React.useState<number[][] | null>(null);
  const [stops, setStops] = React.useState<{ lat: number; lng: number; mins: number; t0: string; t1: string }[]>([]);
  React.useEffect(() => {
    let cancelled = false;
    (async () => {
      if (points.length < 2) return;
      // ───────────────────────────────────────────────────────────────
      // CAPA 2 (Pre-OSRM): Pulido de la traza antes del map-matching.
      // Tres pasos:
      //   (a) Anti-zigzag: descarta puntos cuyo rumbo cambia >150° en
      //       tramos cortos (<80 m). Físicamente imposible para un auto;
      //       siempre es jitter del GPS que, sin filtrar, hacía que OSRM
      //       proyectara al carril contrario → "ida y vuelta" falsa.
      //   (b) Stop collapse: cuando el guarda está parado (radio 20 m
      //       y duración >2 min) conservamos solo el primer y último
      //       punto. Elimina las nubes de jitter en paradas que
      //       parecían "vueltas pequeñas" en el mapa.
      //   (c) Segmentación: dividimos la traza en sub-rutas si hay un
      //       gap >120 s o >500 m. Evita que OSRM/match invente un
      //       puente entre dos tramos discontinuos.
      // ───────────────────────────────────────────────────────────────
      const R_EARTH = 6371000;
      const toRad = (d: number) => (d * Math.PI) / 180;
      const hav = (la1: number, lo1: number, la2: number, lo2: number) => {
        const dLat = toRad(la2 - la1), dLon = toRad(lo2 - lo1);
        const a = Math.sin(dLat / 2) ** 2 +
          Math.cos(toRad(la1)) * Math.cos(toRad(la2)) * Math.sin(dLon / 2) ** 2;
        return 2 * R_EARTH * Math.asin(Math.sqrt(a));
      };
      const brg = (la1: number, lo1: number, la2: number, lo2: number) => {
        const φ1 = toRad(la1), φ2 = toRad(la2), Δλ = toRad(lo2 - lo1);
        const y = Math.sin(Δλ) * Math.cos(φ2);
        const x = Math.cos(φ1) * Math.sin(φ2) - Math.sin(φ1) * Math.cos(φ2) * Math.cos(Δλ);
        return (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
      };
      // (a) Anti-zigzag: vehicle/pedestrian no giran 180° en <80 m.
      let arr = points.slice();
      if (arr.length >= 3) {
        const out0: typeof arr = [arr[0]];
        for (let i = 1; i < arr.length - 1; i++) {
          const a = out0[out0.length - 1], b = arr[i], c = arr[i + 1];
          const d1 = hav(a.lat, a.lng, b.lat, b.lng);
          const d2 = hav(b.lat, b.lng, c.lat, c.lng);
          if (d1 > 5 && d2 > 5 && (d1 < 80 || d2 < 80)) {
            const h1 = brg(a.lat, a.lng, b.lat, b.lng);
            const h2 = brg(b.lat, b.lng, c.lat, c.lng);
            let dh = Math.abs(h1 - h2);
            if (dh > 180) dh = 360 - dh;
            if (dh > 150) continue; // descartar b — jitter
          }
          out0.push(b);
        }
        out0.push(arr[arr.length - 1]);
        arr = out0;
      }
      // (b) Stop collapse: paradas reales se reducen a 2 anclas.
      const stopList: { lat: number; lng: number; mins: number; t0: string; t1: string }[] = [];
      if (arr.length >= 2) {
        const collapsed: typeof arr = [];
        let i = 0;
        while (i < arr.length) {
          let j = i;
          while (
            j + 1 < arr.length &&
            hav(arr[i].lat, arr[i].lng, arr[j + 1].lat, arr[j + 1].lng) < 20
          ) j++;
          const dur = (new Date(arr[j].t).getTime() - new Date(arr[i].t).getTime()) / 1000;
          if (j > i && dur > 120) {
            collapsed.push(arr[i]);
            collapsed.push(arr[j]);
            // Centro aproximado del cluster para marcador "Parada".
            let cLat = 0, cLng = 0;
            for (let k = i; k <= j; k++) { cLat += arr[k].lat; cLng += arr[k].lng; }
            const n = j - i + 1;
            stopList.push({
              lat: cLat / n,
              lng: cLng / n,
              mins: Math.round(dur / 60),
              t0: arr[i].t,
              t1: arr[j].t,
            });
          } else {
            for (let k = i; k <= j; k++) collapsed.push(arr[k]);
          }
          i = j + 1;
        }
        arr = collapsed;
      }
      if (!cancelled) setStops(stopList);
      // (b2) Kalman 1D ligero sobre lat/lon (suaviza ping-pong lateral
      // entre carriles que OSRM proyectaría a calle opuesta). Aplicamos
      // un filtro alpha-beta simple: el "estado" se mezcla con la
      // observación según una ganancia derivada de accuracy. Puntos con
      // mejor accuracy pesan más (ganancia alta); puntos imprecisos
      // pesan menos (ganancia baja → conserva trayectoria previa).
      if (arr.length >= 3) {
        const k: typeof arr = [arr[0]];
        let stLat = arr[0].lat, stLng = arr[0].lng;
        for (let i = 1; i < arr.length; i++) {
          const p = arr[i];
          const a = typeof p.acc === "number" ? p.acc : 8;
          // Ganancia: accuracy 4m → 0.85 (confiar), 30m → 0.30 (suavizar).
          const gain = Math.min(0.85, Math.max(0.30, 1.05 - a / 35));
          stLat = stLat + gain * (p.lat - stLat);
          stLng = stLng + gain * (p.lng - stLng);
          k.push({ ...p, lat: stLat, lng: stLng });
        }
        arr = k;
      }
      // (b3) Douglas-Peucker (tolerancia 3 m): elimina puntos casi
      // colineales que no aportan información topológica pero sí
      // generan oportunidades para que OSRM se equivoque lateralmente.
      const dpTol = 3; // metros
      const perpDist = (p: any, a: any, b: any) => {
        // Distancia perpendicular punto-a-segmento en metros.
        const dAB = hav(a.lat, a.lng, b.lat, b.lng);
        if (dAB < 0.5) return hav(p.lat, p.lng, a.lat, a.lng);
        const dAP = hav(a.lat, a.lng, p.lat, p.lng);
        const dBP = hav(b.lat, b.lng, p.lat, p.lng);
        // Heron's formula → altura del triángulo.
        const s = (dAB + dAP + dBP) / 2;
        const area2 = Math.max(0, s * (s - dAB) * (s - dAP) * (s - dBP));
        return (2 * Math.sqrt(area2)) / dAB;
      };
      const dpSimplify = (pts: any[]): any[] => {
        if (pts.length < 3) return pts;
        const keep = new Array(pts.length).fill(false);
        keep[0] = true;
        keep[pts.length - 1] = true;
        const stack: [number, number][] = [[0, pts.length - 1]];
        while (stack.length) {
          const [i0, i1] = stack.pop()!;
          let maxD = 0, maxI = -1;
          for (let i = i0 + 1; i < i1; i++) {
            const d = perpDist(pts[i], pts[i0], pts[i1]);
            if (d > maxD) { maxD = d; maxI = i; }
          }
          if (maxD > dpTol && maxI > -1) {
            keep[maxI] = true;
            stack.push([i0, maxI], [maxI, i1]);
          }
        }
        return pts.filter((_, i) => keep[i]);
      };
      arr = dpSimplify(arr);
      const cleaned = arr;
      // (c) Segmentación en discontinuidades temporales/espaciales.
      const segments: (typeof cleaned)[] = [];
      if (cleaned.length >= 2) {
        let cur: typeof cleaned = [cleaned[0]];
        for (let i = 1; i < cleaned.length; i++) {
          const prev = cleaned[i - 1], p = cleaned[i];
          const dt = (new Date(p.t).getTime() - new Date(prev.t).getTime()) / 1000;
          const d = hav(prev.lat, prev.lng, p.lat, p.lng);
          if (dt > 300 || d > 2000) {
            // Solo cortar en discontinuidades OBVIAS: gap >5 min o
            // teleport >2 km. Pausas naturales del recorrido (peatón
            // quieto, semáforo, esquina) NO deben fragmentar el
            // segmento — fragmentar destruye el contexto que OSRM/match
            // necesita para Viterbi y genera "líneas rectas inventadas"
            // entre tramos consecutivos. Umbrales subidos tras
            // observación empírica del recorrido 21-jun-2026.
            if (cur.length >= 2) segments.push(cur);
            cur = [p];
          } else {
            cur.push(p);
          }
        }
        if (cur.length >= 2) segments.push(cur);
      }
      // Configuración que el usuario aprobó como "la más precisa":
      // batches grandes para preservar contexto + radio dinámico + tidy=true
      // + fallback a Route cuando Match falla.
      const BATCH = 80;
      const out: number[][] = [];
      const fetchMatch = async (slice: any[]) => {
        const coords = slice.map((p) => p.lng + "," + p.lat).join(";");
        const ts = slice.map((p) => Math.floor(new Date(p.t).getTime() / 1000)).join(";");
        // RADIOS DINÁMICOS por punto: usa la `accuracy` real del GPS del
        // dispositivo, clamped a [4, 20] m. Esto fuerza a OSRM a:
        //   - pegarse a la calle del giro real cuando la señal es buena
        //     (radio ≤ 6 m → no puede saltar a una avenida paralela)
        //   - tolerar puntos imprecisos sin descartarlos cuando hay deriva.
        const rad = slice.map((p: any) => {
          const a = typeof p.acc === "number" ? p.acc : 8;
          return String(Math.min(20, Math.max(4, Math.round(a))));
        }).join(";");
        const url = `https://router.project-osrm.org/match/v1/driving/${coords}?geometries=geojson&overview=full&tidy=true&gaps=split&radiuses=${rad}&timestamps=${ts}`;
        try {
          const r = await fetch(url);
          if (!r.ok) return null;
          const j = await r.json();
          if (j.code !== "Ok" || !j.matchings?.length) return null;
          // CAPA F1 (Confidence-aware): si un matching tiene confidence
          // bajo (<0.5), OSRM está adivinando — sustituimos su geometría
          // por la línea cruda entre los tracepoints reales para no
          // dibujar invenciones. Confianza alta (≥0.5) se respeta.
          const acc: number[][] = [];
          for (const m of j.matchings) {
            const confidence = typeof m.confidence === "number" ? m.confidence : 0;
            if (confidence >= 0.5 && m.geometry?.coordinates?.length) {
              for (const c of m.geometry.coordinates) acc.push([c[1], c[0]]);
            } else {
              // Línea cruda de fallback en este sub-matching.
              acc.push(...slice.map((p: any) => [p.lat, p.lng]));
            }
          }
          return acc;
        } catch { return null; }
      };
      const fetchRoute = async (slice: any[]) => {
        const sample: any[] = [];
        const step = Math.max(1, Math.ceil(slice.length / 50));
        for (let i = 0; i < slice.length; i += step) sample.push(slice[i]);
        if (sample[sample.length - 1] !== slice[slice.length - 1]) sample.push(slice[slice.length - 1]);
        const coords = sample.map((p: any) => p.lng + "," + p.lat).join(";");
        const url = `https://router.project-osrm.org/route/v1/driving/${coords}?geometries=geojson&overview=full`;
        try {
          const r = await fetch(url);
          if (!r.ok) return null;
          const j = await r.json();
          if (j.code !== "Ok" || !j.routes?.length) return null;
          return j.routes[0].geometry.coordinates.map((c: number[]) => [c[1], c[0]]);
        } catch { return null; }
      };
      for (const seg of segments) {
        for (let i = 0; i < seg.length; i += BATCH) {
          const slice = seg.slice(i, i + BATCH);
          let segOut = await fetchMatch(slice);
          if (!segOut || segOut.length < 2) segOut = await fetchRoute(slice);
          if (segOut && segOut.length >= 2) out.push(...segOut);
          else out.push(...slice.map((p) => [p.lat, p.lng]));
        }
      }
      if (!cancelled && out.length >= 2) setSnappedPath(out);
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items]);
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
/* Toggle modo crudo (F3) */
#modeToggle{position:absolute;top:10px;right:60px;z-index:1000;background:#0f1418;
  border:1px solid #1f2933;color:#e6edf3;padding:6px 12px;border-radius:6px;
  font:12px system-ui,-apple-system,sans-serif;cursor:pointer;font-weight:600;
  box-shadow:0 2px 8px rgba(0,0,0,0.5);}
#modeToggle:hover{background:#1f2933;border-color:#00E5FF;}
#modeToggle.raw{background:#F1C40F;color:#050505;border-color:#F1C40F;}
</style></head><body>
<div id="map" style="position:absolute;top:0;left:0;right:0;bottom:88px;"></div>
<div class="legend">
  <div><span class="dot" style="background:#22C55E"></span>Inicio</div>
  <div><span class="dot" style="background:#EF4444"></span>Fin</div>
  <div><span class="dot" style="background:#00E5FF"></span>Posición actual</div>
  <div><span style="display:inline-block;width:14px;height:2px;background:#00E5FF;margin-right:6px;vertical-align:middle;"></span>Snap a calle</div>
  <div><span style="display:inline-block;width:14px;height:2px;background:#9aa6b2;margin-right:6px;vertical-align:middle;border-top:1px dashed #9aa6b2;"></span>GPS crudo</div>
</div>
<button id="modeToggle">🔬 Modo crudo</button>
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
const STOPS = ${JSON.stringify(stops || [])};
const SNAPPED = ${JSON.stringify(snappedPath || [])};
const TENANT_TZ = ${JSON.stringify(tenantTz || null)};
const latlngs = data.map(p => [p.lat, p.lng]);

// Formateador de fecha/hora EN ZONA HORARIA DEL TENANT (no del browser).
// Si el tenant no tiene tz configurada, cae a la del navegador.
function fmtTime(iso) {
  try {
    const d = new Date(iso);
    if (TENANT_TZ) {
      return d.toLocaleString('es-PA', {
        timeZone: TENANT_TZ,
        dateStyle: 'short',
        timeStyle: 'medium',
      });
    }
    return d.toLocaleString('es-PA', { dateStyle: 'short', timeStyle: 'medium' });
  } catch (_) { return iso; }
}

// Línea de ruta: SNAPPED si OSRM la calculó, si no el path crudo.
const pathForLine = (SNAPPED && SNAPPED.length >= 2) ? SNAPPED : latlngs;
// CAPA F2 — Híbrida: SIEMPRE dibujamos la traza CRUDA (gris tenue,
// punteada) por debajo. Sirve de "ground truth" auditable: el usuario
// puede confirmar visualmente si OSRM proyectó correctamente.
const rawLine = L.polyline(latlngs, {
  color:'#9aa6b2', weight:2, opacity:0.65, dashArray:'4 4'
}).addTo(m);
let snapLine = L.polyline(pathForLine, {color:'#00E5FF', weight:4, opacity:0.85}).addTo(m);
let fullLine = snapLine; // alias para playback marker logic

// CAPA F3 — Toggle Modo Crudo: alterna visibilidad del snap.
let rawMode = false;
const modeBtn = document.getElementById('modeToggle');
modeBtn.addEventListener('click', () => {
  rawMode = !rawMode;
  if (rawMode) {
    m.removeLayer(snapLine);
    rawLine.setStyle({color:'#00E5FF', weight:4, opacity:0.85, dashArray:null});
    modeBtn.textContent = '🛣️ Modo snap';
    modeBtn.classList.add('raw');
  } else {
    snapLine.addTo(m);
    rawLine.setStyle({color:'#9aa6b2', weight:2, opacity:0.65, dashArray:'4 4'});
    modeBtn.textContent = '🔬 Modo crudo';
    modeBtn.classList.remove('raw');
  }
});

// Marcadores de paradas (clusters >2min en radio 20m) — popup con tz tenant.
STOPS.forEach(s => {
  const html = '<div style="background:#F1C40F;color:#050505;border-radius:50%;'
    + 'width:30px;height:30px;display:flex;align-items:center;justify-content:center;'
    + 'font-weight:800;font-size:10px;border:2px solid #050505;'
    + 'box-shadow:0 0 8px rgba(241,196,15,0.8)">' + s.mins + 'm</div>';
  const icon = L.divIcon({ className:'', html, iconSize:[30,30], iconAnchor:[15,15] });
  L.marker([s.lat, s.lng], {icon}).addTo(m)
    .bindPopup('<b>Parada · ' + s.mins + ' min</b><br>' + fmtTime(s.t0) + '<br>→ ' + fmtTime(s.t1));
});

// Marcadores Inicio + Fin (popups con hora en zona del tenant).
L.circleMarker(latlngs[0], {radius:7, color:'#22C55E', fillColor:'#22C55E', fillOpacity:0.95, weight:2})
  .addTo(m).bindPopup('<b>Inicio</b><br>' + fmtTime(data[0].t));
if (data.length > 1) {
  L.circleMarker(latlngs[data.length-1], {radius:7, color:'#EF4444', fillColor:'#EF4444', fillOpacity:0.95, weight:2})
    .addTo(m).bindPopup('<b>Fin</b><br>' + fmtTime(data[data.length-1].t));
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

function regimeBadge(r) {
  if (!r) return '';
  const cls = (r === 'vehicle' || r === 'pedestrian' || r === 'static_heartbeat') ? r : '';
  return '<span class="regimeBadge ' + cls + '">' + r + '</span>';
}

function render(i) {
  idx = Math.max(0, Math.min(data.length - 1, i));
  // Posición proporcional sobre la ruta cyan (snap-to-road).
  // No usamos latlngs[idx] porque podría caer fuera de la calle.
  const ratio = data.length > 1 ? idx / (data.length - 1) : 0;
  const k = Math.min(pathForLine.length - 1, Math.floor(ratio * (pathForLine.length - 1)));
  nowMarker.setLatLng(pathForLine[k]);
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
    // Force a clean iframe remount on every new dataset so the polyline
    // does not stack on top of the previous query.
    // @ts-ignore
    <iframe
      key={`${points[0].t}|${points[points.length - 1].t}|${points.length}`}
      // @ts-ignore — srcDoc is the standard way to inline HTML into an iframe
      srcDoc={html}
      style={{ width: "100%", height: 620, border: `1px solid ${colors.surface.border}`, borderRadius: 8, marginTop: spacing.md }}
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
