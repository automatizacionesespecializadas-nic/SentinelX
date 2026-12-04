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
  /** Fase 1 — telemetría GNSS adicional. */
  heading?: number | null;
  altitude?: number | null;
  altitude_accuracy?: number | null;
  mocked?: boolean | null;
  provider?: string | null;
  heading_source?: "gnss" | "derived" | null;
  /** Punto llegado vía cola offline (Doze Mode / sin red). Lo pintamos gris. */
  queued?: boolean | null;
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
    // CSV completo con TODA la telemetría GNSS persistida en historial_gps.
    // Permite auditoría forense y reprocesamiento offline (snap-to-road,
    // detección de spoofing, análisis de continuidad de ruta).
    const fmt = (v: any) => {
      if (v === null || v === undefined) return "";
      if (typeof v === "number") return Number.isFinite(v) ? String(v) : "";
      if (typeof v === "boolean") return v ? "true" : "false";
      return String(v).replace(/[\r\n,]/g, " ");
    };
    const header = [
      "fecha_hora", "latitud", "longitud", "regime",
      "precision_m", "velocidad_ms", "velocidad_kmh", "heading", "heading_source",
      "altitude_m", "altitude_accuracy_m", "mocked", "provider",
    ].join(",");
    const lines = [
      header,
      ...data.items.map((p) => {
        const [lng, lat] = p.ubicacion.coordinates;
        // FASE 5 — exportamos ambas: m/s (crudo) + km/h (operacional).
        const kmh = typeof p.velocidad === "number" ? Math.round(p.velocidad * 3.6 * 10) / 10 : null;
        return [
          fmt(p.fecha_hora),
          fmt(lat),
          fmt(lng),
          fmt(p.regime),
          fmt(p.precision),
          fmt(p.velocidad),
          fmt(kmh),
          fmt(p.heading),
          fmt(p.heading_source),
          fmt(p.altitude),
          fmt(p.altitude_accuracy),
          fmt(p.mocked),
          fmt(p.provider),
        ].join(",");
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
      {/* ══════════════════════════════════════════════════════════════
          SIX SIGMA Iter 32 — Header UNIFICADO
          Combina título + subtítulo + filtros + acciones en una sola
          fila compacta (row en desktop, wrap en móvil) para maximizar
          el espacio del mapa. Reducción neta: ~180 px de alto → ~90 px.
          ══════════════════════════════════════════════════════════════ */}
      <View style={styles.headerBar}>
        <View style={styles.headerTitleBlock}>
          <View style={styles.headerRow}>
            <MapPin size={18} color={colors.tactical.telemetry} />
            <Text style={styles.title}>Historial GPS</Text>
          </View>
          <Text style={styles.subtitle}>Recorrido auditado por empleado</Text>
        </View>

        <View style={styles.filtersInline}>
          <View style={styles.field}>
            <Text style={styles.label}>Empleado</Text>
            {isWeb ? (
              // @ts-ignore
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
              <Search size={14} color={colors.bg.obsidian} />
            )}
            <Text style={styles.primaryText}>{busy ? "Consultando…" : "Consultar"}</Text>
          </TouchableOpacity>
          {data && data.items.length > 0 ? (
            <TouchableOpacity style={styles.secondaryBtn} onPress={exportCsv}>
              <Download size={14} color={colors.text.primary} />
              <Text style={styles.secondaryText}>CSV</Text>
            </TouchableOpacity>
          ) : null}
        </View>
      </View>

      {/* Summary — compacto (chips en línea, ~30% del alto anterior) */}
      {data ? (
        <View style={styles.summary}>
          <View style={styles.summaryItem}>
            <Text style={styles.summaryNum}>{data.total}</Text>
            <Text style={styles.summaryLabel}>Puntos</Text>
          </View>
          <View style={styles.summaryItem}>
            <Text style={styles.summaryNumName} numberOfLines={1}>{data.nombre || "—"}</Text>
            <Text style={styles.summaryLabel}>Empleado</Text>
          </View>
          {data.truncated ? (
            <View style={[styles.summaryItem, { backgroundColor: "rgba(241,196,15,0.18)" }]}>
              <Text style={[styles.summaryNum, { color: "#F1C40F", fontSize: 12 }]}>Truncado</Text>
              <Text style={styles.summaryLabel}>Reduzca rango</Text>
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
// ───── Modo Auditoría: segmento OSRM con su confidence ─────────────────
// Cada matching de OSRM trae su `confidence` (0–1). Conservamos cada
// segmento por separado para poder colorearlo según confianza y permitir
// análisis offline (Verde≥0.9, Amarillo≥0.7, Rojo<0.7). conf=-1 indica
// fallback de /route (sin confidence calculable).
//
// Iter 27 (SIX SIGMA — filtro por longitud): añadimos `rawCoords` con
// los puntos crudos del batch que generó este segmento. En el modo
// híbrido usamos la razón L_osrm/L_raw para detectar "invenciones" que
// pasan el filtro de confidence pero geométricamente son atajos falsos
// o rodeos alucinados.
type SnapSeg = {
  coords: [number, number][];
  conf: number;
  rawCoords?: [number, number][];
};

function HistorialMap({ items, tenantTz }: { items: Punto[]; tenantTz: string | null }) {
  // SIX SIGMA (Iter 25) — necesitamos el rol para decidir UX.
  // super_admin: 3 toggles (raw/snap/compare) para debug.
  // otros roles: sin toggle, capa más precisa auto-elegida.
  const { user } = useAuth();
  const points = items.map((p) => ({
    lat: p.ubicacion.coordinates[1],
    lng: p.ubicacion.coordinates[0],
    t: p.fecha_hora,
    r: p.regime || "",
    acc: typeof p.precision === "number" && p.precision > 0 ? p.precision : 8,
    hdg: typeof p.heading === "number" && p.heading >= 0 ? p.heading : null,
    // FASE 5 — velocidad en km/h (redondeada a entero). m/s → km/h es *3.6.
    v: typeof p.velocidad === "number" && p.velocidad >= 0 ? Math.round(p.velocidad * 3.6) : null,
    queued: (p as any).queued === true,
    mocked: (p as any).mocked === true,
  }));
  const [snappedSegs, setSnappedSegs] = React.useState<SnapSeg[] | null>(null);
  const [stops, setStops] = React.useState<{ lat: number; lng: number; mins: number; t0: string; t1: string }[]>([]);
  React.useEffect(() => {
    let cancelled = false;
    (async () => {
      if (points.length < 2) return;
      // Pulido mínimo de la traza antes del map-matching:
      //   (b) Stop collapse: cuando el guarda está parado (radio 20 m
      //       y duración >2 min) conservamos solo el primer y último
      //       punto del cluster y emitimos un marcador "Parada Xm"
      //       (amarillo) en el mapa.
      const R_EARTH = 6371000;
      const toRad = (d: number) => (d * Math.PI) / 180;
      const hav = (la1: number, lo1: number, la2: number, lo2: number) => {
        const dLat = toRad(la2 - la1), dLon = toRad(lo2 - lo1);
        const a = Math.sin(dLat / 2) ** 2 +
          Math.cos(toRad(la1)) * Math.cos(toRad(la2)) * Math.sin(dLon / 2) ** 2;
        return 2 * R_EARTH * Math.asin(Math.sqrt(a));
      };
      // ─────────────────────────────────────────────────────────────────
      // Iter 66 — FILTRO DE OUTLIERS pre-stop-collapse (endurecido).
      // Problema reportado: en Redmi/MIUI el Fused emite rachas de 4-10
      // pings con precisión 50-200 m que arman "diagonales" cruzando
      // manzanas fuera de la calle. El filtro de Iter 64 (accuracy≤100 m
      // + spike una pasada) solo cazaba picos aislados, no cadenas.
      //
      // Fix:
      //   1. Accuracy cap más estricto: 50 m (deriva real en GNSS abierto
      //      está siempre <20 m; si viene 50-200 es triangulación cell/wifi
      //      disfrazada de "fused").
      //   2. Mocked descartado.
      //   3. Spike geométrico multi-pass (hasta 3 iteraciones): cada pasada
      //      quita los outliers "en la punta" de una cadena, exponiendo al
      //      siguiente candidato. Converge en 1-3 vueltas y luego se corta.
      //
      // Siguen siendo límites seguros: un coche a 100 km/h durante 10 s
      // avanza 278 m — no se filtra porque va recto, no es spike.
      // ─────────────────────────────────────────────────────────────────
      // Iter 78 (follow-up) — Comparación con versión anterior:
      // 1) ACC_MAX_M subido 50 → 80. Datos reales (6 h Dic 3-4): 95 %
      //    de los pings del Redmi tienen precision ≤ 50 m; otro 3 %
      //    cae en 50-80 m. Rechazarlos era contribuir a los "cortes"
      //    reportados en zonas con cobertura intermitente. 80 m sigue
      //    siendo seguro: triangulación cell/wifi suele devolver
      //    100-500 m, no 50-80.
      // 2) stop collapse: antes colapsaba a 2 anclas cualquier parada
      //    > 120 s. Subido a 300 s. Con 120 s, un semáforo largo o
      //    tráfico detenido 2-3 min quedaba convertido en línea
      //    recta — perdíamos el detalle de la ruta en el tramo
      //    anterior y posterior. 5 min ya es una PARADA real (puesto
      //    de control, visita, rotación).
      let arr = points.slice();
      const ACC_MAX_M = 80;
      const SPIKE_JUMP_MIN_M = 80;
      const SPIKE_RATIO = 3;
      // 1) accuracy / mocked
      arr = arr.filter((p) => {
        if ((p as any).mocked === true) return false;
        if (typeof p.acc === "number" && p.acc > ACC_MAX_M) return false;
        return true;
      });
      // 2) spike geométrico multi-pass
      for (let pass = 0; pass < 3 && arr.length >= 3; pass++) {
        const before = arr.length;
        const kept: typeof arr = [arr[0]];
        for (let i = 1; i < arr.length - 1; i++) {
          const prev = arr[i - 1];
          const cur = arr[i];
          const next = arr[i + 1];
          const d1 = hav(prev.lat, prev.lng, cur.lat, cur.lng);
          const d2 = hav(cur.lat, cur.lng, next.lat, next.lng);
          const dSkip = hav(prev.lat, prev.lng, next.lat, next.lng);
          const isSpike =
            d1 + d2 > SPIKE_RATIO * Math.max(dSkip, 1) &&
            Math.min(d1, d2) > SPIKE_JUMP_MIN_M;
          if (!isSpike) kept.push(cur);
        }
        kept.push(arr[arr.length - 1]);
        arr = kept;
        if (arr.length === before) break; // converge, no más outliers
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
          // Iter 78 (follow-up) — Subido de 120 s a 300 s. Solo paradas
          // reales (≥ 5 min: puesto, visita, rotación) se colapsan a 2
          // anclas. Semáforos largos y tráfico detenido de 2-3 min
          // quedan íntegros en la polyline → menos "cortes" visibles.
          if (j > i && dur > 300) {
            collapsed.push(arr[i]);
            collapsed.push(arr[j]);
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
      const cleaned = arr;
      // Iter 27 — CONFIG SIX SIGMA (raíz confirmada empíricamente):
      //
      //  1) El servidor OSRM PÚBLICO (router.project-osrm.org) tiene
      //     un límite duro de ~11 puntos por request /match/v1. Con
      //     12+ devuelve HTTP 400 "Too many trace coordinates". Por eso
      //     el 100% de batches del historial caían al fallback /route
      //     (líneas rectas inventadas). Fix: BATCH = 10.
      //
      //  2) Puntos con regime=static / static_heartbeat / cell_heartbeat
      //     / pedestrian generan confidence ≈ 0.000 en el matching
      //     (OSRM no puede inferir carretera cuando el guardia está
      //     parado o caminando por callejones). Puntos regime=vehicle
      //     dan confidence 0.9+ consistentemente. Fix: sólo enviar a
      //     OSRM los puntos vehicle, los demás se dibujan sólo como
      //     línea cruda.
      //
      //  3) Con 160+ requests seriales el matching tardaba 3-4 min.
      //     Fix: paralelismo controlado de 4 requests en vuelo.
      const BATCH = 10;
      const OSRM_CONCURRENCY = 8;
      const OSRM_REGIMES = new Set(["vehicle"]); // sólo estos van a OSRM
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
        // BEARINGS (Fase 1): rumbo + tolerancia por punto. Si el chip GNSS
        // reportó heading lo usamos; si no, lo derivamos del segmento
        // anterior (proxy). Esto evita que OSRM proyecte al carril opuesto
        // o tome una calle perpendicular ⇒ elimina la mayoría de
        // "líneas rectas inventadas" y "ida-y-vueltas falsas".
        // Tolerancia 60° → permite curvas reales sin ser excesivamente
        // estricto. El primer punto va sin restricción (sin contexto).
        const bearingFromPrev = (i: number): number | null => {
          if (i === 0) return null;
          const a = slice[i - 1], b = slice[i];
          const dLat = b.lat - a.lat, dLng = b.lng - a.lng;
          if (Math.abs(dLat) < 1e-6 && Math.abs(dLng) < 1e-6) return null;
          const φ1 = (a.lat * Math.PI) / 180;
          const φ2 = (b.lat * Math.PI) / 180;
          const Δλ = ((b.lng - a.lng) * Math.PI) / 180;
          const y = Math.sin(Δλ) * Math.cos(φ2);
          const x = Math.cos(φ1) * Math.sin(φ2) - Math.sin(φ1) * Math.cos(φ2) * Math.cos(Δλ);
          return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
        };
        const bear = slice.map((p: any, i: number) => {
          let h: number | null = typeof p.hdg === "number" ? p.hdg : null;
          if (h == null) h = bearingFromPrev(i);
          // Formato OSRM: "bearing,tolerance" o "" si no hay dato.
          return h == null ? "" : `${Math.round(h)},60`;
        }).join(";");
        const url = `https://router.project-osrm.org/match/v1/driving/${coords}?geometries=geojson&overview=full&tidy=true&gaps=split&radiuses=${rad}&bearings=${bear}&timestamps=${ts}`;
        try {
          const r = await fetch(url);
          if (!r.ok) return null;
          const j = await r.json();
          if (j.code !== "Ok" || !j.matchings?.length) return null;
          const segs: SnapSeg[] = [];
          const rawCoords: [number, number][] = slice.map((p: any) => [p.lat, p.lng]);
          for (const m of j.matchings) {
            const conf = typeof m.confidence === "number" ? m.confidence : 0;
            if (m.geometry?.coordinates?.length) {
              segs.push({
                coords: m.geometry.coordinates.map((c: number[]) => [c[1], c[0]] as [number, number]),
                conf,
                rawCoords,
              });
            }
          }
          return segs.length ? segs : null;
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
          const coords = j.routes[0].geometry.coordinates.map((c: number[]) => [c[1], c[0]] as [number, number]);
          // conf=-1 marca fallback (Route no expone confidence).
          return [{ coords, conf: -1 }] as SnapSeg[];
        } catch { return null; }
      };
      // Iter 27 — CONSTRUCCIÓN DE BATCHES INTELIGENTES:
      //   - Puntos vehicle contiguos → van a /match/v1 en batches de 10.
      //   - Puntos non-vehicle (static/pedestrian/heartbeat) → NO se
      //     envían a OSRM (confidence garantizada ≈ 0). Se dibujan solo
      //     como línea cruda con conf=-1 (fallback silencioso).
      type Batch = { pts: any[]; goesToOsrm: boolean };
      const batches: Batch[] = [];
      let cur: any[] = [];
      let curVehicle = false;
      for (const p of cleaned) {
        const isVeh = OSRM_REGIMES.has(p.r);
        if (cur.length && curVehicle !== isVeh) {
          batches.push({ pts: cur, goesToOsrm: curVehicle });
          cur = [];
        }
        cur.push(p);
        curVehicle = isVeh;
        // Vehicle batches se cortan a BATCH puntos (límite OSRM público).
        if (curVehicle && cur.length >= BATCH) {
          batches.push({ pts: cur, goesToOsrm: true });
          cur = [];
        }
      }
      if (cur.length) batches.push({ pts: cur, goesToOsrm: curVehicle });

      // Procesar en paralelo con concurrency controlada. Los índices se
      // preservan (out[i] corresponde a batches[i]) para mantener el
      // orden cronológico del recorrido.
      const out: SnapSeg[] = new Array(batches.length);
      let idx = 0;
      const workers = Array.from({ length: OSRM_CONCURRENCY }, async () => {
        while (true) {
          const my = idx++;
          if (my >= batches.length) break;
          if (cancelled) break;
          const b = batches[my];
          const rawCoords: [number, number][] = b.pts.map((p: any) => [p.lat, p.lng] as [number, number]);
          // Iter 32 (Fix D) — Micro-batches de 1 punto crashean OSRM
          // (HTTP 400 "coordinates" con un solo lng,lat). Los tratamos
          // como fallback directo — un solo punto no es una ruta.
          if (b.pts.length < 2) {
            out[my] = { coords: rawCoords, conf: -1, rawCoords };
            continue;
          }
          if (!b.goesToOsrm) {
            // Non-vehicle → sólo crudo, sin llamar a OSRM.
            out[my] = { coords: rawCoords, conf: -1, rawCoords };
            continue;
          }
          let segs = await fetchMatch(b.pts);
          if (!segs || segs.length === 0) segs = await fetchRoute(b.pts);
          if (segs && segs.length) {
            // Aseguramos rawCoords para el ratio-check del hybrid.
            segs[0].rawCoords = rawCoords;
            out[my] = segs[0];
            for (let k = 1; k < segs.length; k++) {
              segs[k].rawCoords = rawCoords;
              out.push(segs[k]);
            }
          } else {
            out[my] = { coords: rawCoords, conf: -1, rawCoords };
          }
        }
      });
      await Promise.all(workers);
      const finalOut = out.filter(Boolean);
      if (!cancelled && finalOut.length) setSnappedSegs(finalOut);
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items]);
  if (!isWeb) return null;
  const first = points[0];

  // ═══════════════════════════════════════════════════════════════════════
  // SIX SIGMA — UX por rol (Iter 25 / 26)
  // ─────────────────────────────────────────────────────────────────────
  // TODOS los roles arrancan en modo "hybrid" — línea GPS cruda plata
  // como base + segmentos OSRM cyan solo con confianza ≥ 0.7 encima.
  // Esto pinta lo más real posible: donde OSRM confía, corrige el zig-zag
  // del GPS; donde OSRM inventa (conf<0.7 o fallback), se descarta y
  // queda visible la ruta cruda del guardia.
  //
  // super_admin: 4 botones (Híbrido / Solo GPS crudo / Solo OSRM /
  //   Comparación) para auditar cualquier ruta.
  // otros roles: sin toggle; se muestra sólo "hybrid".
  // ═══════════════════════════════════════════════════════════════════════
  const isSuperAdmin = user?.role === "super_admin";
  const defaultMode = "hybrid" as "raw" | "snap" | "compare" | "hybrid";

  const html = `<!DOCTYPE html><html><head>
<link rel="stylesheet" href="https://unpkg.com/leaflet@1.9.4/dist/leaflet.css" />
<style>
html,body{margin:0;padding:0;height:100%;background:#050505;font-family:system-ui,-apple-system,sans-serif;color:#e6edf3;position:relative;overflow:hidden;}
/* SIX SIGMA (Iter 25) — el bottom del mapa se ajusta al layout:
   - super_admin: 132px (44 controlBar + 88 playback)
   - otros roles: 88px (solo playback) */
#map{position:absolute;top:0;left:0;right:0;bottom:${isSuperAdmin ? 132 : 88}px;}
.leaflet-control-layers{background:#0f1418 !important;color:#e6edf3 !important;border:1px solid #1f2933 !important;}
.leaflet-control-layers-expanded{padding:8px 12px !important;}
.leaflet-control-layers label{color:#e6edf3 !important;font-size:12px;}
/* Iter 59 — OSM tiles invertidos → look dark sin requerir API key (reemplazo de Carto). */
.sx-dark-tile{filter:invert(1) hue-rotate(180deg) brightness(0.95) contrast(0.9) saturate(0.8);}
.leaflet-container{background:#0a0f14;}
.leaflet-control-attribution{background:rgba(5,5,5,0.7) !important;color:#9aa6b2 !important;}
.leaflet-control-attribution a{color:#00E5FF !important;}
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
/* Modo Auditoría — barra CONDICIONAL debajo del mapa (solo super_admin) */
#controlBar{position:absolute;bottom:88px;left:0;right:0;height:44px;background:#0f1418;
  border-top:1px solid #1f2933;box-sizing:border-box;padding:6px 14px;
  display:flex;align-items:center;gap:8px;}
#controlBar .cb-label{color:#9aa6b2;font-size:11px;text-transform:uppercase;letter-spacing:1px;
  margin-right:6px;}
.audit-btn{background:#1f2933;border:1px solid #2c3540;color:#e6edf3;padding:6px 12px;
  border-radius:6px;font:12px system-ui,-apple-system,sans-serif;cursor:pointer;font-weight:600;}
.audit-btn:hover{border-color:#00E5FF;}
.audit-btn.active{background:#00E5FF;color:#050505;border-color:#00E5FF;}
</style></head><body>
<div id="map"></div>
<div class="legend">
  <div><span class="dot" style="background:#22C55E"></span>Inicio</div>
  <div><span class="dot" style="background:#EF4444"></span>Fin</div>
  <div><span class="dot" style="background:#00E5FF"></span>Posición actual</div>
</div>
${isSuperAdmin ? `<div id="controlBar">
  <span class="cb-label">Modo auditoría</span>
  <button class="audit-btn${defaultMode === "hybrid" ? " active" : ""}" id="btnHybrid">Híbrido</button>
  <button class="audit-btn${defaultMode === "raw" ? " active" : ""}" id="btnRaw">Solo GPS crudo</button>
  <button class="audit-btn${defaultMode === "snap" ? " active" : ""}" id="btnSnap">Solo OSRM</button>
  <button class="audit-btn${defaultMode === "compare" ? " active" : ""}" id="btnCompare">Comparación</button>
</div>` : ""}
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
// SIX SIGMA — Zoom máximo cliente-side (F-D)
// ─────────────────────────────────────────────────────
// Los proveedores de tiles sólo tienen resolución nativa hasta z=19.
// Sin maxNativeZoom, al pasar z=19 Leaflet muestra "Map data not yet
// available". Con maxNativeZoom=19 + maxZoom=22, Leaflet PIDE tiles a
// nivel 19 y los ESCALA client-side (upscaling suave) hasta z=22.
// Coherente con el comportamiento del panel Mapa GPS (RealtimePanels).
const TILE_OPTS_STREET = {attribution:'© OpenStreetMap', maxNativeZoom:19, maxZoom:22, className:'sx-dark-tile'};
const TILE_OPTS_SAT = {attribution:'Tiles © Esri', maxNativeZoom:19, maxZoom:22};
const TILE_OPTS_LABELS = {attribution:'Labels © Esri', maxNativeZoom:19, maxZoom:22, opacity:0.85};

// SIX SIGMA — Persistir view entre remounts del iframe (F-E)
// ─────────────────────────────────────────────────────────
// Al cambiar el rango de fechas o auto-refresh, el iframe se remonta
// (key={} en el componente padre). Antes: fitBounds pisaba el zoom del
// operador. Ahora: guardamos [lat, lng, zoom] en sessionStorage por
// oficial y lo restauramos si existe. Fallback: fitBounds sobre trace.
const VIEW_STATE_KEY = 'sentinelx_hist_view';
// Iter 78 (follow-up) — "routeKey" liga la vista guardada a la búsqueda
// específica. Si el operador hace una NUEVA búsqueda (otra fecha, otro
// oficial, rango distinto), la vista anterior YA NO es aplicable → el
// mapa debe centrarse con fitBounds en la nueva ruta. Antes el sessionStorage
// sobrevivía al remount y restauraba un center que caía fuera de la nueva
// ruta → el operador tenía que buscar manualmente dónde estaba la nueva
// polyline en el mapa.
const routeKey = '${points[0].t}|${points[points.length - 1].t}|${points.length}';
let restoredView = null;
try {
  const raw = sessionStorage.getItem(VIEW_STATE_KEY);
  if (raw) {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.lat === 'number' && typeof parsed.lng === 'number'
        && typeof parsed.zoom === 'number' && parsed.zoom >= 1 && parsed.zoom <= 22
        && parsed.routeKey === routeKey) {  // ← SOLO si la búsqueda es la misma
      restoredView = parsed;
    }
  }
} catch (_) { /* view state corrupt */ }
const initialCenter = restoredView ? [restoredView.lat, restoredView.lng] : [${first.lat}, ${first.lng}];
const initialZoom = restoredView ? restoredView.zoom : 14;

const m = L.map('map').setView(initialCenter, initialZoom);
// Iter 59 — OpenStreetMap estándar (gratis, sin API key). El look dark se logra
// via className 'sx-dark-tile' + filter CSS, aplicado solo a esta capa.
// Carto exigió API key → ya no es viable sin registrarse. OSM es libre.
const street = L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', TILE_OPTS_STREET);
const sat = L.layerGroup([
  L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', TILE_OPTS_SAT),
  L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}', TILE_OPTS_LABELS),
]);
street.addTo(m);
// SIX SIGMA v7 (Iter 26) — Default en Satélite por request del usuario.
sat.addTo(m);
street.remove();
L.control.layers({'Mapa':street,'Satélite':sat}, null, {position:'topright',collapsed:true}).addTo(m);

// Persistir view en cada movimiento/zoom (throttle 300ms).
let _viewSaveTimer = null;
m.on('moveend zoomend', () => {
  if (_viewSaveTimer) clearTimeout(_viewSaveTimer);
  _viewSaveTimer = setTimeout(() => {
    try {
      const c = m.getCenter();
      sessionStorage.setItem(VIEW_STATE_KEY, JSON.stringify({
        lat: c.lat, lng: c.lng, zoom: m.getZoom(),
        // Iter 78 (follow-up) — Guardamos la clave de la búsqueda junto
        // con la vista. Al abrir una búsqueda distinta, el restore
        // detecta que routeKey no coincide y hace fitBounds limpio.
        routeKey: routeKey,
      }));
    } catch (_) { /* quota/private mode */ }
  }, 300);
});

const data = ${JSON.stringify(points)};
const STOPS = ${JSON.stringify(stops || [])};
const SNAP_SEGS = ${JSON.stringify(snappedSegs || [])};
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

// ═══ MODO AUDITORÍA ═══════════════════════════════════════════════════
// Color por confidence del matching OSRM:
//   conf >= 0.9  → Verde   (alta confianza)
//   conf >= 0.7  → Amarillo
//   conf <  0.7  → Rojo    (OSRM dudó: posible invento)
//   conf == -1   → Gris    (fallback /route, sin confidence)
function colorForConf(c) {
  if (c === -1) return '#9aa6b2';
  if (c >= 0.9) return '#22C55E';
  if (c >= 0.7) return '#F1C40F';
  return '#EF4444';
}

// Capa cruda (siempre creada; visible por defecto).
const rawLine = L.polyline(latlngs, {
  color:'#9aa6b2', weight:2, opacity:0.85, dashArray:'4 4'
}).addTo(m);

// Capa snap OSRM coloreada por confidence (cada segmento es una polyline).
const snapLayer = L.layerGroup();
// SIX SIGMA F-F — Filtrar OSRM low-confidence.
// ─────────────────────────────────────────────────────────
// Cuando OSRM devuelve un segmento con conf < 0.5 significa que dudó
// entre múltiples carreteras candidatas. En la práctica esos segmentos
// son "invenciones" que trazan líneas rectas a caminos inexistentes o
// callejones sin registrar. Al NO agregar esos segmentos, el rawLine
// (dashed gris, ya en el mapa) queda visible como puntos crudos
// conectados — reflejando la realidad SIN inventos. Este es el "modo
// híbrido conservador" acordado con el usuario.
const OSRM_MIN_CONF = 0.5;
let confSummary = { high:0, mid:0, low:0, fallback:0, dropped:0 };
SNAP_SEGS.forEach(seg => {
  if (!seg.coords || seg.coords.length < 2) return;
  if (seg.conf === -1) confSummary.fallback++;
  else if (seg.conf >= 0.9) confSummary.high++;
  else if (seg.conf >= 0.7) confSummary.mid++;
  else confSummary.low++;
  // F-F: descartar segmentos con confidence < OSRM_MIN_CONF (probables
  // invenciones). El rawLine dashed permanece visible en su lugar.
  if (seg.conf !== -1 && seg.conf < OSRM_MIN_CONF) {
    confSummary.dropped++;
    return;
  }
  const color = colorForConf(seg.conf);
  const pl = L.polyline(seg.coords, { color, weight:4, opacity:0.9 });
  const tip = seg.conf === -1
    ? 'OSRM fallback /route (sin confidence)'
    : 'Confidence OSRM: ' + (seg.conf*100).toFixed(0) + '%';
  pl.bindTooltip(tip, { sticky:true, direction:'top' });
  pl.addTo(snapLayer);
});
snapLayer.addTo(m);

// ═══ MODO HÍBRIDO SIX SIGMA v3 (Iter 28) — MEJOR-DE-DOS POR SEGMENTO ═══
// El usuario pidió explícitamente: por cada tramo del recorrido
// **elegir UNA sola línea** (la mejor). Nada de superponer crudo+OSRM.
//
// REGLAS (aplicadas segmento por segmento):
//   ACEPTAR OSRM (pintar en cyan) si:
//     - seg.conf >= HYBRID_MIN_CONF (0.5), Y
//     - ratio L_osrm / L_raw ∈ [0.5, 1.7] (evita atajos/rodeos inventados).
//   ACEPTAR CRUDO (pintar en plata) si:
//     - conf === -1 (fallback route/v1 o non-vehicle), O
//     - conf < HYBRID_MIN_CONF, O
//     - ratio fuera de rango.
//
// El resultado es UN SOLO TRAZADO CONTINUO donde en cada tramo se ve
// SOLO el que gana el duelo — sin duplicación, sin líneas fantasma.
const HYBRID_MIN_CONF = 0.5;
const HYBRID_MIN_RATIO = 0.5;
const HYBRID_MAX_RATIO = 1.7;

const R_EARTH = 6371000;
const _toRad = d => (d * Math.PI) / 180;
function haversineM(la1, lo1, la2, lo2) {
  const dLat = _toRad(la2 - la1), dLon = _toRad(lo2 - lo1);
  const a = Math.sin(dLat / 2) ** 2 +
    Math.cos(_toRad(la1)) * Math.cos(_toRad(la2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R_EARTH * Math.asin(Math.sqrt(a));
}
function polylineLengthM(coords) {
  let L = 0;
  for (let i = 1; i < coords.length; i++) {
    L += haversineM(coords[i-1][0], coords[i-1][1], coords[i][0], coords[i][1]);
  }
  return L;
}

const hybridLayer = L.layerGroup();
const hybridStats = { total: SNAP_SEGS.length, useOsrm: 0, useRaw: 0, rejConf: 0, rejRatio: 0, rejFallback: 0 };
let prevEnd = null;  // último punto pintado (para conectar segmentos)

// Iter 32 (Fix bug D orden) — __pbCyanCoords se inicializa AQUÍ, antes
// del forEach que puede empujar coords a él. Antes se inicializaba
// después del hybridLayer.eachLayer y fallaba con "Cannot read
// properties of undefined (reading 'push')".
window.__pbCyanCoords = [];

// Iter 30 — para non-super_admin, cuando dibujamos un rawCoords que
// contiene saltos > GAP_HIDE_M (500 m), NO lo pintamos como línea recta:
// el gap-fill lo va a rellenar con la ruta OSRM inferida. Sólo super_admin
// ve la línea recta cruda (verdad forense sobre drops).
const GAP_HIDE_M_HDR = 500;
const _IS_SUPER_ADMIN_INIT = ${isSuperAdmin};

function drawPolylineSkippingGaps(coords, opts, layer) {
  // Chunkea coords en sub-polylines cortando cuando la distancia entre
  // dos puntos consecutivos > GAP_HIDE_M_HDR. Devuelve el último punto
  // realmente pintado para que el "puente" siga funcionando.
  let chunk = [coords[0]];
  let lastDrawn = null;
  for (let i = 1; i < coords.length; i++) {
    const d = haversineM(coords[i-1][0], coords[i-1][1], coords[i][0], coords[i][1]);
    if (d > GAP_HIDE_M_HDR) {
      if (chunk.length >= 2) {
        L.polyline(chunk, opts).addTo(layer);
        lastDrawn = chunk[chunk.length - 1];
      }
      chunk = [coords[i]];
    } else {
      chunk.push(coords[i]);
    }
  }
  if (chunk.length >= 2) {
    L.polyline(chunk, opts).addTo(layer);
    lastDrawn = chunk[chunk.length - 1];
  }
  return lastDrawn || coords[coords.length - 1];
}

SNAP_SEGS.forEach(seg => {
  if (!seg.coords || seg.coords.length < 2) return;

  // ─── DECISIÓN: OSRM o crudo? (mejor-de-dos) ───
  let useOsrm = false;
  if (seg.conf >= HYBRID_MIN_CONF && seg.rawCoords && seg.rawCoords.length >= 2) {
    const Lo = polylineLengthM(seg.coords);
    const Lr = polylineLengthM(seg.rawCoords);
    if (Lr > 0) {
      const ratio = Lo / Lr;
      if (ratio >= HYBRID_MIN_RATIO && ratio <= HYBRID_MAX_RATIO) {
        useOsrm = true;
      } else {
        hybridStats.rejRatio++;
      }
    }
  } else if (seg.conf === -1) {
    hybridStats.rejFallback++;
  } else if (seg.conf < HYBRID_MIN_CONF) {
    hybridStats.rejConf++;
  }

  // ─── DIBUJAR SÓLO UNA CAPA (no ambas) ───
  const coordsToDraw = useOsrm ? seg.coords : (seg.rawCoords || seg.coords);
  const color = useOsrm ? '#00E5FF' : '#e6edf3';
  const weight = useOsrm ? 4 : 3;

  // Puente entre segmentos consecutivos.
  const first = coordsToDraw[0];
  if (prevEnd && (prevEnd[0] !== first[0] || prevEnd[1] !== first[1])) {
    const gap = haversineM(prevEnd[0], prevEnd[1], first[0], first[1]);
    // V3+C — puente ampliado a 800 m en cyan sólido uniforme (para
    // el cliente todo se ve como un único trazado, sin distinciones).
    if (gap < 800) {
      L.polyline([prevEnd, first], { color: '#00E5FF', weight: 4, opacity: 0.95 }).addTo(hybridLayer);
    }
  }

  // Dibujado: OSRM en una sola polyline; crudo chunkeado para no pintar
  // saltos > 500 m en non-super_admin.
  // Iter 31 — para non-super_admin, si el seg es un batch VEHICLE
  // rechazado (conf>=0 significa que vino de match, no fallback ni
  // non-vehicle), NO pintamos el rawCoords blanco — lo va a rellenar
  // el rerouting async más abajo con route/v1.
  let endPt;
  const isRejectedVehicle = !useOsrm && seg.conf >= 0;
  if (useOsrm || _IS_SUPER_ADMIN_INIT) {
    const pl = L.polyline(coordsToDraw, { color, weight, opacity: 0.95 });
    if (useOsrm) pl.bindTooltip('OSRM ' + (seg.conf*100).toFixed(0) + '% conf', { sticky:true, direction:'top' });
    pl.addTo(hybridLayer);
    endPt = coordsToDraw[coordsToDraw.length - 1];
    // Iter 32 — agregar SOLO las coords que se ven en cyan al pool del playback
    if (useOsrm) coordsToDraw.forEach(c => window.__pbCyanCoords.push(c));
  } else if (isRejectedVehicle) {
    // V3 — Sin rerouting: los batches vehicle rechazados por conf/ratio
    // se pintan como rawCoords en el mismo cyan sólido que el resto del
    // trayecto — el cliente NO debe ver distinción visual entre "OSRM
    // confiable" y "batch rechazado". La auditoría está en super_admin.
    const rejOpts = { color: '#00E5FF', weight: 4, opacity: 0.95 };
    endPt = drawPolylineSkippingGaps(coordsToDraw, rejOpts, hybridLayer);
    coordsToDraw.forEach(c => window.__pbCyanCoords.push(c));
  } else {
    // Iter 33 — Para non-super_admin, TODO el trazado va en cyan sólido
    // uniforme. Los non-vehicle (pedestrian/static/heartbeat) también
    // se pintan cyan sólido para coherencia visual del cliente.
    const nonVehOpts = { color: '#00E5FF', weight: 4, opacity: 0.95 };
    endPt = drawPolylineSkippingGaps(coordsToDraw, nonVehOpts, hybridLayer);
    // Añadir estas coords al pool cyan para el playback (Fix 2 de Iter 31).
    coordsToDraw.forEach(c => window.__pbCyanCoords.push(c));
  }

  if (useOsrm) hybridStats.useOsrm++; else hybridStats.useRaw++;
  prevEnd = endPt;
});
try { window.HYBRID_STATS = hybridStats; window.SNAP_SEGS = SNAP_SEGS; } catch(_){}
console.log('[Modo Híbrido v3 — mejor-de-dos]', hybridStats);

// ═══ GAP FILL (Opción A) — SÓLO PARA NON-SUPER_ADMIN ══════════════════
// Iter 29 — El usuario reportó una línea recta larga en Ticuantepe.
// Análisis empírico del CSV real: hay UN gap de 7.4 km / 13 min sin
// pings entre dos puntos vehicle consecutivos — típico de un drop del
// foreground service durante una llamada WhatsApp. Para audiencias
// operativas (admin, gerente, supervisor) preferimos INFERIR la ruta
// más probable con OSRM route/v1 punto-a-punto, así el mapa se ve
// completo y no engaña con una línea recta imposible.
//
// Super_admin NO recibe esta corrección — mantiene la línea recta
// cruda para poder detectar visualmente los gaps y auditar el drop.
const IS_SUPER_ADMIN_HDR = ${isSuperAdmin};
const GAP_THRESHOLD_M = 300;

if (!IS_SUPER_ADMIN_HDR) {
  // ─── (A) Gaps entre pings consecutivos con d > 300 m ───
  const gaps = [];
  for (let i = 1; i < latlngs.length; i++) {
    const [la1, lo1] = latlngs[i-1];
    const [la2, lo2] = latlngs[i];
    const d = haversineM(la1, lo1, la2, lo2);
    if (d > GAP_THRESHOLD_M) gaps.push({ from: latlngs[i-1], to: latlngs[i], gapM: d });
  }
  if (gaps.length) {
    console.log('[GAP FILL] gaps detectados:', gaps.length);
    // Fetches concurrentes (máx 4 en vuelo). Cada gap → OSRM route/v1
    // con 2 endpoints → dibujar la ruta inferida en cyan encima del
    // hybridLayer, con tooltip que aclara que es INFERIDA (no medida).
    (async () => {
      const CONC = 8;
      let gIdx = 0;
      const workers = Array.from({length: CONC}, async () => {
        while (gIdx < gaps.length) {
          const my = gIdx++;
          const g = gaps[my];
          const url = 'https://router.project-osrm.org/route/v1/driving/' +
            g.from[1] + ',' + g.from[0] + ';' + g.to[1] + ',' + g.to[0] +
            '?geometries=geojson&overview=full';
          try {
            const r = await fetch(url);
            if (!r.ok) continue;
            const j = await r.json();
            const geo = j.routes && j.routes[0] && j.routes[0].geometry;
            if (geo && geo.coordinates && geo.coordinates.length >= 2) {
              const coords = geo.coordinates.map(c => [c[1], c[0]]);
              const pl = L.polyline(coords, { color:'#00E5FF', weight:4, opacity:0.9 });
              pl.bindTooltip(
                'Ruta inferida — sin pings ~' + (g.gapM/1000).toFixed(1) + ' km',
                { sticky:true, direction:'top' }
              );
              pl.addTo(hybridLayer);
              // Añadir al pool cyan para que el marker del playback siga la ruta
              coords.forEach(c => window.__pbCyanCoords.push(c));
            }
          } catch(_) {}
        }
      });
      await Promise.all(workers);
      console.log('[GAP FILL] completado');
    })();
  }

  // V3 — Rerouting de batches vehicle rechazados DESACTIVADO.
  // Motivo: agregaba 20-30 fetches OSRM extra (~10 s de latencia).
  // En su lugar, esos batches se pintan como rawCoords en cyan tenue
  // en el forEach principal, y el puente de 800 m elimina cortes.
}

// Resumen en consola para análisis offline.
console.log('[Modo Auditoría] Confidence por segmento:', confSummary, 'segs:', SNAP_SEGS.length);

// Alias para playback marker (usa la capa snap si existe, si no la cruda).
let fullLine = rawLine;

// ═══ MODO AUDITORÍA — controles de visibilidad de capas ═══════════════
// SIX SIGMA (Iter 25) — UX por rol.
// IS_SUPER_ADMIN=true  → los 3 botones existen y son clickeables (debug).
// IS_SUPER_ADMIN=false → los botones NO existen en DOM; setMode() se
//   invoca UNA VEZ al inicio con la capa más precisa disponible.
const IS_SUPER_ADMIN = ${isSuperAdmin};
const DEFAULT_MODE = ${JSON.stringify(defaultMode)};

function setBtnActive(id) {
  const el = document.getElementById(id);
  if (el) el.classList.add('active');
}
function setBtnInactive(ids) {
  ids.forEach(id => {
    const el = document.getElementById(id);
    if (el) el.classList.remove('active');
  });
}

function setMode(mode){
  setBtnInactive(['btnRaw','btnSnap','btnCompare','btnHybrid']);
  // Reset todas las capas primero
  if(m.hasLayer(rawLine)) m.removeLayer(rawLine);
  if(m.hasLayer(snapLayer)) m.removeLayer(snapLayer);
  if(m.hasLayer(hybridLayer)) m.removeLayer(hybridLayer);

  if(mode==='raw'){
    setBtnActive('btnRaw');
    rawLine.setStyle({color:'#00E5FF', weight:4, opacity:0.95, dashArray:null});
    rawLine.addTo(m);
  } else if(mode==='snap'){
    setBtnActive('btnSnap');
    snapLayer.addTo(m);
  } else if(mode==='hybrid'){
    // Iter 28 — modo "mejor-de-dos": el hybridLayer ya contiene TODO
    // el trazado (mezcla de OSRM cyan + crudo plata por segmento).
    // NO se dibuja rawLine encima — el usuario pidió UNA sola línea.
    setBtnActive('btnHybrid');
    hybridLayer.addTo(m);
  } else {
    setBtnActive('btnCompare');
    rawLine.setStyle({color:'#9aa6b2', weight:2, opacity:0.85, dashArray:'4 4'});
    rawLine.addTo(m);
    snapLayer.addTo(m);
  }
}

// Attach listeners SOLO si los botones existen (super_admin path).
if (IS_SUPER_ADMIN) {
  const btnHybrid = document.getElementById('btnHybrid');
  const btnRaw = document.getElementById('btnRaw');
  const btnSnap = document.getElementById('btnSnap');
  const btnCompare = document.getElementById('btnCompare');
  if (btnHybrid) btnHybrid.addEventListener('click', () => setMode('hybrid'));
  if (btnRaw) btnRaw.addEventListener('click', () => setMode('raw'));
  if (btnSnap) btnSnap.addEventListener('click', () => setMode('snap'));
  if (btnCompare) btnCompare.addEventListener('click', () => setMode('compare'));
}
// Aplicar el modo inicial.
setMode(DEFAULT_MODE);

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

// ═══ Puntos OFFLINE (queued=true) ══════════════════════════════════════
// Los pings buffereados en el cliente (Doze Mode / sin red) llegaron en
// batch retrasado. Los pintamos como dots GRIS encima del trazo para que
// el cliente vea de un vistazo qué tramos NO eran tiempo real. No los
// añadimos al inicio/fin porque allí ya hay marcadores propios.
let offlineCount = 0;
data.forEach((p, idx) => {
  if (!p.queued) return;
  if (idx === 0 || idx === data.length - 1) return; // ya hay marker Inicio/Fin
  offlineCount++;
  L.circleMarker([p.lat, p.lng], {
    radius: 4, color: '#9aa6b2', fillColor: '#9aa6b2',
    fillOpacity: 0.95, weight: 1.5,
  }).addTo(m).bindTooltip('Punto offline (cola del dispositivo)<br>' + fmtTime(p.t),
    { sticky: true, direction: 'top' });
});
if (offlineCount > 0) {
  console.log('[Historial GPS] Puntos offline (queued):', offlineCount, '/', data.length);
}

// Marcador "Posición actual" — se mueve con el playback.
const nowIcon = L.divIcon({className:'',
  html:'<div style="width:18px;height:18px;border-radius:50%;background:#00E5FF;border:3px solid #050505;box-shadow:0 0 12px #00E5FF"></div>',
  iconSize:[18,18], iconAnchor:[9,9]});
const nowMarker = L.marker(latlngs[0], {icon: nowIcon}).addTo(m);

// F-E: sólo fitBounds si NO hay view restaurado desde sessionStorage.
// Esto preserva el zoom del operador entre auto-refreshes/remounts.
if (!restoredView) {
  m.fitBounds(fullLine.getBounds(), {padding:[40,40], animate:false, noMoveStart:true});
} else {
  console.log('[Historial GPS] View restaurado desde sessionStorage: z=' + m.getZoom());
}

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
  // Iter 31 (Fix 2) — Proyectar el marker sobre la línea cyan cuando
  // existe. Así el círculo recorre la carretera OSRM en vez de saltar
  // en línea recta entre puntos crudos.
  //
  // Regla: si el punto cyan más cercano al raw está a < 200 m,
  // usamos el punto cyan. Si no, usamos el raw (el guardia estaba
  // fuera de carretera, ej. patrullando peatonal).
  //
  // super_admin: NO se proyecta — mantiene la verdad forense del raw.
  let pos = latlngs[idx];
  if (!_IS_SUPER_ADMIN_INIT && window.__pbCyanCoords && window.__pbCyanCoords.length) {
    const raw = latlngs[idx];
    let bestD = Infinity, best = null;
    const arr = window.__pbCyanCoords;
    for (let k = 0; k < arr.length; k++) {
      const d = haversineM(raw[0], raw[1], arr[k][0], arr[k][1]);
      if (d < bestD) { bestD = d; best = arr[k]; if (bestD < 5) break; }
    }
    if (best && bestD < 200) pos = best;
  }
  nowMarker.setLatLng(pos);
  scrub.value = String(idx);
  // FASE 5 — mostrar velocidad en km/h junto a la hora cuando está disponible.
  const kmhTxt = (typeof data[idx].v === 'number') ? ('  ·  ' + data[idx].v + ' km/h') : '';
  timeLabel.textContent = fmtTime(data[idx].t) + kmhTxt;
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
      // Iter 60 — Mapa a altura responsive para análisis en desktop.
      // En web: calc(100vh - 280px) = aprox 70-80% del viewport descontando
      // header, filtros, stats cards, barra de playback y padding.
      // En native: altura fija 640px (suficiente para mobile).
      style={{
        width: "100%",
        height: Platform.OS === "web" ? ("calc(100vh - 280px)" as any) : 640,
        minHeight: 400,
        border: `1px solid ${colors.surface.border}`,
        borderRadius: 8,
        marginTop: spacing.md,
      }}
      title="Historial GPS Map"
    />
  );
}

// ---------------- Styles ----------------
// SIX SIGMA Iter 32 — Inputs compactos para caber en el header-bar.
const inputStyle: any = {
  background: "#0f1418",
  color: "#e6edf3",
  border: "1px solid #1f2933",
  padding: "6px 8px",
  borderRadius: 6,
  fontSize: 12,
  fontFamily: "system-ui,-apple-system,sans-serif",
  minWidth: 155,
  height: 34,
  boxSizing: "border-box",
};
const selectStyle: any = { ...inputStyle, minWidth: 200 };

const styles = StyleSheet.create({
  container: { flex: 1, padding: spacing.md },

  // ══════════════════════════════════════════════════════════════
  // SIX SIGMA Iter 32 — Header UNIFICADO (título + filtros en una fila)
  // Diseño responsivo: en pantallas anchas, título a la izquierda y
  // filtros a la derecha en la misma fila. En pantallas angostas
  // (< 900 px por flexWrap) los filtros bajan debajo del título.
  // ══════════════════════════════════════════════════════════════
  headerBar: {
    flexDirection: "row",
    alignItems: "flex-end",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: spacing.md,
    marginBottom: spacing.sm,
    backgroundColor: colors.surface.elevated,
    borderWidth: 1,
    borderColor: colors.surface.border,
    borderRadius: radius.md,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  headerTitleBlock: {
    flexShrink: 0,
    gap: 2,
    paddingBottom: 2,
  },
  headerRow: { flexDirection: "row", alignItems: "center", gap: 6 },
  title: { ...typography.h2, color: colors.text.primary, fontSize: 18 },
  subtitle: { color: colors.text.muted, fontSize: 11, lineHeight: 15 },
  filtersInline: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "flex-end",
    gap: spacing.sm,
    flexGrow: 1,
    justifyContent: "flex-end",
  },
  field: { gap: 3 },
  label: { ...typography.label, color: colors.text.secondary, fontSize: 10, textTransform: "uppercase", letterSpacing: 0.8 },
  primaryBtn: {
    flexDirection: "row", alignItems: "center", gap: 5,
    backgroundColor: colors.tactical.telemetry,
    paddingHorizontal: spacing.sm + 2, paddingVertical: 8,
    borderRadius: radius.md, alignSelf: "flex-end",
    height: 34,
  },
  primaryText: { color: colors.bg.obsidian, fontWeight: "700", fontSize: 12 },
  secondaryBtn: {
    flexDirection: "row", alignItems: "center", gap: 5,
    backgroundColor: colors.surface.elevated,
    borderWidth: 1, borderColor: colors.surface.border,
    paddingHorizontal: spacing.sm + 2, paddingVertical: 8,
    borderRadius: radius.md, alignSelf: "flex-end",
    height: 34,
  },
  secondaryText: { color: colors.text.primary, fontWeight: "600", fontSize: 11 },

  // Summary chips — reducidos ~40% en altura para más espacio al mapa.
  summary: {
    flexDirection: "row", gap: spacing.sm, marginBottom: spacing.sm,
  },
  summaryItem: {
    flex: 1, alignItems: "center", paddingVertical: spacing.sm - 2,
    backgroundColor: colors.surface.elevated,
    borderWidth: 1, borderColor: colors.surface.border,
    borderRadius: radius.md,
  },
  summaryNum: { ...typography.h2, color: colors.text.primary, fontSize: 18 },
  summaryNumName: { ...typography.h2, color: colors.text.primary, fontSize: 14, paddingHorizontal: 8 },
  summaryLabel: { color: colors.text.muted, fontSize: 10, textTransform: "uppercase", letterSpacing: 0.8, marginTop: 1 },
  empty: {
    padding: spacing.lg, alignItems: "center", borderRadius: radius.md,
    backgroundColor: colors.surface.elevated, borderWidth: 1, borderColor: colors.surface.border,
  },
  warn: { color: colors.text.secondary, fontSize: 13 },
});

export default HistorialGpsPanel;
