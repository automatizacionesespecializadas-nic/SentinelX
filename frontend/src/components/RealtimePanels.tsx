/**
 * Sentinel X — Real-time admin panels (Fase 5).
 * - GpsMapPanel: live officer positions; embeds Leaflet map on web via iframe srcdoc.
 * - PanicAlertsPanel: list of active alerts with atender/cerrar actions.
 *
 * FIXES (jun-2026):
 *   FIX-1: NOW_MS ahora se recalcula dentro del iframe via setInterval cada 30s.
 *           Antes era una constante fija en el template string — el semáforo
 *           nunca cambiaba de verde a gris porque nadie volvía a evaluar el tiempo.
 *
 *   FIX-2: api.gpsActive(60) → api.gpsActive(10). Ventana reducida a 10 min:
 *           suficiente para cubrir el heartbeat de 3 min + margen de red.
 *           Con 60 min, los guardas "offline" seguían apareciendo demasiado tiempo.
 *           El backend YA filtra regime:"offline", así que 10 min es seguro.
 *
 *   FIX-3: El iframe recalcula colores cada 30s con setInterval interno.
 *           Cada marcador tiene su propio layer y se repinta sin remontar el mapa,
 *           preservando el zoom/posición que el admin tenía.
 *
 *   FIX-4: Toolbar muestra "últimos 5 min" (activos) no "últimos 60 min".
 *
 *   TIMEZONE: El panel respeta el timezone del tenant via `tz` en formatTime/
 *             formatDateTime — no se tocó esa lógica.
 */
import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  View,
  Text,
  StyleSheet,
  ScrollView,
  TouchableOpacity,
  Platform,
  ActivityIndicator,
  Alert,
  useWindowDimensions,
} from "react-native";
import { Siren, MapPin, RefreshCw, CheckCircle2, XCircle, Volume2, VolumeX } from "lucide-react-native";
import { api } from "@/src/api/client";
import { useAuth } from "@/src/context/AuthContext";
import { formatDateTime, formatTime } from "@/src/utils/datetime";
import { getMapCenter } from "@/src/utils/mapCenters";
import { colors, spacing, radius, typography } from "@/src/theme";
import { createThemedStyles } from "@/src/utils/themedStyles";

const isWeb = Platform.OS === "web";

// ============== GPS Map Panel ==============
export function GpsMapPanel() {
  const { empresa } = useAuth();
  const tz = empresa?.timezone || null;
  const [items, setItems] = useState<any[]>([]);  const [loading, setLoading] = useState(true);
  const [autoRefresh, setAutoRefresh] = useState(true);

  const load = useCallback(async () => {
    // FIX-2: ventana reducida a 10 min. El backend filtra regime:"offline",
    // así que solo llegan guardas que genuinamente siguen transmitiendo.
    // 10 min cubre heartbeat de 3 min + margen de red holgado.
    const r = await api.gpsActive(10);
    if (r.ok) setItems(r.data);
    setLoading(false);
  }, []);

  useEffect(() => {
    load();
    if (!autoRefresh) return;
    const id = setInterval(load, 15_000);
    return () => clearInterval(id);
  }, [load, autoRefresh]);

  const tenantCenter = getMapCenter(tz);
  const center = items.length > 0
    ? { lat: items[0].lat, lng: items[0].lng, zoom: 13 }
    : tenantCenter;

  // Conteo de activos reales: ping en los últimos 5 min
  const activeCount = items.filter((it) => {
    if (!it.timestamp) return false;
    return Date.now() - Date.parse(it.timestamp) < 5 * 60 * 1000;
  }).length;

  // ═══ Grid responsive de tarjetas (equivalente a Tailwind
  //   grid-cols-1 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-4 p-4)
  // Breakpoints alineados con Tailwind: <640=1 col, 640-768=2, 768-1024=3, ≥1024=4.
  const { width: winW } = useWindowDimensions();
  const cols = winW >= 1024 ? 4 : winW >= 768 ? 3 : winW >= 640 ? 2 : 1;
  const GRID_GAP = 16;
  const GRID_PAD = 16;
  // Ancho útil para repartir entre las columnas, restando padding lateral
  // del contenedor y los gaps internos entre celdas.
  const cardWidth = Math.max(
    140,
    (Math.min(winW, 1600) - GRID_PAD * 2 - GRID_GAP * (cols - 1)) / cols
  );

  return (
    <View style={styles.container} testID="gps-map-panel">
      <View style={styles.toolbar}>
        <MapPin size={18} color={colors.tactical.telemetry} />
        {/* FIX-4: mostrar activos reales (<5 min), no total de la ventana */}
        <Text style={styles.title}>Mapa GPS · {activeCount} activos (últ. 5 min)</Text>
        <View style={{ flex: 1 }} />
        <TouchableOpacity onPress={() => setAutoRefresh((v) => !v)} style={styles.smallBtn}>
          <Text style={{ color: autoRefresh ? colors.tactical.safe : colors.text.muted, fontSize: 12 }}>
            {autoRefresh ? "● Auto-actualizar 15s" : "○ Manual"}
          </Text>
        </TouchableOpacity>
        <TouchableOpacity onPress={load} style={styles.smallBtn} testID="gps-refresh">
          <RefreshCw size={16} color={colors.tactical.telemetry} />
        </TouchableOpacity>
      </View>

      {isWeb && (
        <View style={styles.mapWrap}>
          <LeafletMap center={center} markers={items} tz={tz} />
        </View>
      )}

      <ScrollView style={{ flex: 1 }} contentContainerStyle={styles.gridScroll}>
        {loading ? (
          <ActivityIndicator color={colors.tactical.telemetry} style={{ marginTop: 30 }} />
        ) : items.length === 0 ? (
          <Text style={styles.empty}>Sin oficiales conectados en los últimos 10 minutos.</Text>
        ) : (
          <View style={[styles.grid, { gap: GRID_GAP, padding: GRID_PAD }]}>
            {items.map((it) => {
              const ageMs = it.timestamp ? Date.now() - Date.parse(it.timestamp) : Infinity;
              const stale = ageMs >= 5 * 60 * 1000;
              // Cyan = activo; gris = reposo. Cyan se alinea con el color
              // del marcador en el mapa (#00E5FF = colors.tactical.telemetry).
              const accent = stale ? "#9aa6b2" : colors.tactical.telemetry;
              return (
                <View
                  key={it.id}
                  style={[styles.guardCard, { minWidth: Math.max(220, cardWidth), maxWidth: cardWidth }]}
                  testID={`guard-card-${it.codigo_empleado || it.id}`}
                >
                  {/* Fila TOP: dot de vida + nombre · #código */}
                  <View style={styles.cardRowTop}>
                    <View style={[styles.dot, { backgroundColor: accent }]} />
                    <Text style={styles.cardName} numberOfLines={1}>
                      {it.nombre}
                      {it.codigo_empleado ? ` · #${it.codigo_empleado}` : ""}
                    </Text>
                  </View>

                  {/* Fila MIDDLE: geo · hora · ±precisión con separadores */}
                  <View style={styles.cardRowMid}>
                    <Text style={styles.cardMeta} numberOfLines={1}>
                      {Number(it.lat).toFixed(5)}, {Number(it.lng).toFixed(5)}
                    </Text>
                    <View style={styles.cardMetaRow}>
                      <Text style={styles.cardMetaMuted}>
                        {formatTime(it.timestamp, tz)}
                      </Text>
                      <Text style={styles.cardSep}>|</Text>
                      <Text style={styles.cardMetaMuted}>
                        {it.precision != null ? `±${Math.round(it.precision)}m` : "—"}
                      </Text>
                    </View>
                  </View>

                  {/* Fila BOTTOM: solo estado */}
                  <View style={styles.cardRowBottom}>
                    <Text style={[styles.cardState, { color: accent }]}>
                      {stale ? "● Reposo" : "● Activo"}
                    </Text>
                  </View>

                  {/* Batería opcional: pequeño badge superpuesto sin romper el layout */}
                  {it.bateria != null && (
                    <Text
                      style={[
                        styles.cardBattery,
                        Number(it.bateria) < 25 && { color: colors.tactical.panic },
                      ]}
                    >
                      🔋 {Math.round(it.bateria)}%
                    </Text>
                  )}
                </View>
              );
            })}
          </View>
        )}
      </ScrollView>
    </View>
  );
}

function LeafletMap({
  center,
  markers,
  tz,
}: {
  center: { lat: number; lng: number; zoom?: number };
  markers: any[];
  tz: string | null;
}) {
  if (!isWeb) return null;

  const points = markers.map((m) => ({
    lat: m.lat,
    lng: m.lng,
    name: (m.nombre || "Oficial").replace(/'/g, "\\'"),
    code: m.codigo_empleado || "",
    ts: m.timestamp ? Date.parse(m.timestamp) : null,
    acc: typeof m.precision === "number" ? Math.round(m.precision) : null,
  }));

  const zoom = center.zoom ?? 8;

  // FIX-1 + FIX-3: el iframe ahora tiene un setInterval interno que
  // recalcula NOW_MS cada 30s y repinta TODOS los marcadores sin remontar
  // el mapa (preserva zoom y posición). Antes NOW_MS era una constante
  // fija en el template — el semáforo nunca cambiaba de color.
  const html = `<!DOCTYPE html><html><head>
<link rel="stylesheet" href="https://unpkg.com/leaflet@1.9.4/dist/leaflet.css" />
<style>
html,body,#map{margin:0;padding:0;height:100%;background:#050505;}
.leaflet-control-layers{background:#0f1418 !important;color:#e6edf3 !important;border:1px solid #1f2933 !important;}
.leaflet-control-layers-expanded{padding:8px 12px !important;}
.leaflet-control-layers label{color:#e6edf3 !important;font-family:system-ui,-apple-system,sans-serif;font-size:12px;}
</style>
</head><body><div id="map"></div>
<script src="https://unpkg.com/leaflet@1.9.4/dist/leaflet.js"></script>
<script>
const mapObj = L.map('map').setView([${center.lat}, ${center.lng}], ${zoom});

const streetLayer = L.tileLayer('https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png',{
  attribution:'© OSM · CARTO', maxZoom:19,
});
const satelliteLayer = L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',{
  attribution:'Tiles © Esri', maxZoom:19,
});
const hybridLabels = L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}',{
  attribution:'Labels © Esri', maxZoom:19, opacity:0.85,
});
const satelliteHybrid = L.layerGroup([satelliteLayer, hybridLabels]);
let savedLayer = 'street';
try { savedLayer = localStorage.getItem('sx_gps_layer') || 'street'; } catch(_) {}
const baseLayers = { 'Mapa': streetLayer, 'Satélite': satelliteHybrid };
(savedLayer === 'satellite' ? satelliteHybrid : streetLayer).addTo(mapObj);
L.control.layers(baseLayers, null, { position: 'topright', collapsed: false }).addTo(mapObj);
mapObj.on('baselayerchange', function(e){
  try { localStorage.setItem('sx_gps_layer', e.name === 'Satélite' ? 'satellite' : 'street'); } catch(_) {}
});

const STALE_MS = 5 * 60 * 1000;
const data = ${JSON.stringify(points)};

// Mapa de markers activos para poder repintarlos sin remontar el mapa
const markerLayers = {};

function buildIcon(stale) {
  const color = stale ? '#9aa6b2' : '#00E5FF';
  const glow  = stale ? 'rgba(154,166,178,0.45)' : 'rgba(0, 229, 255, 0.85)';
  const html  = '<div style="width:14px;height:14px;border-radius:50%;background:'
              + color + ';border:2px solid #050505;box-shadow:0 0 8px ' + glow + '"></div>';
  return L.divIcon({ className:'', html });
}

function buildPopup(p, stale, nowMs) {
  const accTxt = (p.acc != null) ? '<br>± ' + p.acc + ' m' : '';
  const ageMs  = (p.ts != null) ? (nowMs - p.ts) : Infinity;
  const ageMin = isFinite(ageMs) ? Math.round(ageMs / 60000) : null;
  const stateTxt = stale
    ? '<br><span style="color:#9aa6b2;font-weight:700">🔘 Reposo · ' + (ageMin != null ? ageMin + ' min sin ping' : 'sin datos') + '</span>'
    : '<br><span style="color:#00E5FF;font-weight:700">● Activo</span>';
  return '<b>' + p.name + '</b><br>#' + p.code + accTxt + stateTxt;
}

// Pintar marcadores iniciales
function paintAll(nowMs) {
  data.forEach(function(p) {
    const stale = (p.ts != null) ? (nowMs - p.ts) >= STALE_MS : true;
    if (markerLayers[p.code]) {
      // Actualizar ícono y popup sin recrear el marker (preserva posición del mapa)
      markerLayers[p.code].setIcon(buildIcon(stale));
      markerLayers[p.code].setPopupContent(buildPopup(p, stale, nowMs));
    } else {
      const mk = L.marker([p.lat, p.lng], { icon: buildIcon(stale) })
        .bindPopup(buildPopup(p, stale, nowMs))
        .addTo(mapObj);
      markerLayers[p.code] = mk;
    }
  });
}

// Pintura inicial
paintAll(Date.now());

if (data.length > 1) {
  mapObj.fitBounds(data.map(function(p){ return [p.lat, p.lng]; }), { padding:[40,40] });
}

// FIX-1: recalcular colores cada 30s con NOW_MS fresco.
// Antes el color se calculaba UNA vez al montar y nunca cambiaba.
setInterval(function() {
  paintAll(Date.now());
}, 30000);

</script></body></html>`;

  return (
    <iframe
      key={
        // Remontar solo cuando cambian los marcadores (nuevos guardas o
        // posiciones). El setInterval interno maneja el cambio de color
        // sin necesidad de remontar cada minuto.
        (points.map((p) => `${p.lat.toFixed(5)},${p.lng.toFixed(5)},${p.code},${p.ts || 0}`).join("|") || "empty")
      }
      // @ts-ignore
      srcDoc={html}
      style={{ width: "100%", height: 360, border: "1px solid " + colors.surface.border, borderRadius: 8 }}
      title="GPS Map"
    />
  );
}

// ============== Panic Alerts Panel ==============
export function PanicAlertsPanel() {
  const { empresa } = useAuth();
  const tz = empresa?.timezone || null;
  const [items, setItems] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState<"activa" | "atendida" | "cerrada" | "">("activa");
  const MUTE_STORAGE_KEY = "sx_panico_muted_ids";
  const [mutedIds, setMutedIds] = useState<Set<string>>(() => {
    if (Platform.OS !== "web") return new Set();
    try {
      const raw = localStorage.getItem(MUTE_STORAGE_KEY);
      if (!raw) return new Set();
      const arr = JSON.parse(raw);
      return new Set(Array.isArray(arr) ? arr : []);
    } catch {
      return new Set();
    }
  });
  useEffect(() => {
    if (Platform.OS !== "web") return;
    try { localStorage.setItem(MUTE_STORAGE_KEY, JSON.stringify(Array.from(mutedIds))); } catch {}
  }, [mutedIds]);
  const audioRef = useRef<any>(null);

  const load = useCallback(async () => {
    setLoading(true);
    const r = await api.listPanico(filter || undefined);
    if (r.ok) setItems(r.data);
    setLoading(false);
  }, [filter]);

  useEffect(() => {
    load();
    const id = setInterval(load, 10_000);
    return () => clearInterval(id);
  }, [load]);

  const activeCount = items.filter((x) => x.estado === "activa").length;
  const audibleCount = items.filter(
    (x) => x.estado === "activa" && !mutedIds.has(x.id),
  ).length;
  useEffect(() => {
    setMutedIds((prev) => {
      if (prev.size === 0) return prev;
      const activeIds = new Set(items.filter((x) => x.estado === "activa").map((x) => x.id));
      let changed = false;
      const next = new Set<string>();
      prev.forEach((id) => { if (activeIds.has(id)) next.add(id); else changed = true; });
      return changed ? next : prev;
    });
  }, [items]);

  useEffect(() => {
    if (Platform.OS !== "web") return;
    type SirenHandle = { ctx: AudioContext; osc: OscillatorNode; gain: GainNode; timer: any };
    const stop = () => {
      const h: SirenHandle | null = audioRef.current;
      if (!h) return;
      try { h.osc.stop(); } catch {}
      try { clearInterval(h.timer); } catch {}
      try { h.ctx.close(); } catch {}
      audioRef.current = null;
    };
    if (audibleCount > 0) {
      try {
        const Ctx = (window as any).AudioContext || (window as any).webkitAudioContext;
        if (!Ctx) return;
        const ctx = new Ctx();
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = "square";
        osc.frequency.value = 600;
        gain.gain.value = 0.0001;
        osc.connect(gain).connect(ctx.destination);
        osc.start();
        gain.gain.exponentialRampToValueAtTime(0.18, ctx.currentTime + 0.05);
        let high = false;
        const timer = setInterval(() => {
          osc.frequency.setValueAtTime(high ? 600 : 900, ctx.currentTime);
          high = !high;
        }, 500);
        audioRef.current = { ctx, osc, gain, timer } as SirenHandle;
      } catch {}
    } else {
      stop();
    }
    return stop;
  }, [audibleCount]);

  const atender = async (id: string) => {
    const r = await api.atenderPanico(id);
    if (!r.ok) return Alert.alert("Error", r.error);
    await load();
  };
  const cerrar = async (id: string) => {
    const r = await api.cerrarPanico(id);
    if (!r.ok) return Alert.alert("Error", r.error);
    await load();
  };

  return (
    <View style={styles.container} testID="panic-alerts-panel">
      <View style={styles.toolbar}>
        <Siren size={18} color={colors.tactical.panic} />
        <Text style={styles.title}>Alertas de Pánico</Text>
        <View style={{ flex: 1 }} />
        {(["activa", "atendida", "cerrada", ""] as const).map((f) => (
          <TouchableOpacity
            key={f || "todas"}
            onPress={() => setFilter(f)}
            style={[styles.filterChip, filter === f && styles.filterChipActive]}
            testID={`panic-filter-${f || "all"}`}
          >
            <Text style={[styles.filterText, filter === f && styles.filterTextActive]}>
              {f ? f.toUpperCase() : "TODAS"}
            </Text>
          </TouchableOpacity>
        ))}
      </View>
      {activeCount > 0 && filter === "activa" && (
        <View style={styles.alertBanner}>
          <Siren size={16} color={colors.tactical.panic} />
          <Text style={styles.alertBannerText}>{activeCount} alerta(s) activa(s) requieren atención inmediata</Text>
        </View>
      )}
      <ScrollView style={{ flex: 1 }}>
        {loading ? (
          <ActivityIndicator color={colors.tactical.telemetry} style={{ marginTop: 30 }} />
        ) : items.length === 0 ? (
          <Text style={styles.empty}>Sin alertas en este filtro.</Text>
        ) : (
          items.map((a) => (
            <View
              key={a.id}
              style={[
                styles.alertCard,
                a.estado === "activa" && { borderColor: colors.tactical.panic, borderWidth: 2 },
              ]}
            >
              <View style={{ flexDirection: "row", alignItems: "center", gap: spacing.sm, marginBottom: 4 }}>
                <Siren
                  size={18}
                  color={
                    a.estado === "activa"
                      ? colors.tactical.panic
                      : a.estado === "atendida"
                        ? colors.tactical.warning
                        : colors.tactical.safe
                  }
                />
                <Text style={styles.alertTitle}>
                  {a.oficial_nombre || "Oficial"} {a.oficial_codigo ? `· #${a.oficial_codigo}` : ""}
                </Text>
                <View style={{ flex: 1 }} />
                <Text style={[styles.alertEstado, { color: a.estado === "activa" ? colors.tactical.panic : colors.text.secondary }]}>
                  {a.estado.toUpperCase()}
                </Text>
              </View>
              <Text style={styles.alertMeta}>
                {formatDateTime(a.created_at, tz)}
                {a.lat && a.lng ? ` · ${Number(a.lat).toFixed(5)}, ${Number(a.lng).toFixed(5)}` : " · sin GPS"}
              </Text>
              {a.atendida_at && <Text style={styles.alertMeta}>Atendida: {formatDateTime(a.atendida_at, tz)}</Text>}
              {a.cerrada_at && <Text style={styles.alertMeta}>Cerrada: {formatDateTime(a.cerrada_at, tz)}</Text>}
              {a.estado !== "cerrada" && (
                <View style={{ flexDirection: "row", gap: spacing.sm, marginTop: spacing.sm }}>
                  {a.estado === "activa" && (
                    <TouchableOpacity onPress={() => atender(a.id)} style={styles.btnWarn} testID={`atender-${a.id}`}>
                      <CheckCircle2 size={16} color={colors.bg.obsidian} />
                      <Text style={styles.btnWarnText}>Atender</Text>
                    </TouchableOpacity>
                  )}
                  <TouchableOpacity onPress={() => cerrar(a.id)} style={styles.btnGhost} testID={`cerrar-${a.id}`}>
                    <XCircle size={16} color={colors.text.secondary} />
                    <Text style={styles.btnGhostText}>Cerrar</Text>
                  </TouchableOpacity>
                  {a.lat && a.lng && isWeb && (
                    <TouchableOpacity
                      onPress={() => window.open(`https://www.google.com/maps?q=${a.lat},${a.lng}`, "_blank")}
                      style={styles.btnGhost}
                    >
                      <MapPin size={16} color={colors.tactical.telemetry} />
                      <Text style={[styles.btnGhostText, { color: colors.tactical.telemetry }]}>Ver mapa</Text>
                    </TouchableOpacity>
                  )}
                  {a.estado === "activa" && Platform.OS === "web" && (
                    <TouchableOpacity
                      onPress={() => setMutedIds((prev) => {
                        const next = new Set(prev);
                        if (next.has(a.id)) next.delete(a.id);
                        else next.add(a.id);
                        return next;
                      })}
                      style={styles.btnGhost}
                      testID={`audio-toggle-${a.id}`}
                      accessibilityLabel={mutedIds.has(a.id) ? "Activar audio" : "Silenciar esta alerta"}
                    >
                      {mutedIds.has(a.id) ? (
                        <>
                          <VolumeX size={16} color={colors.text.muted} />
                          <Text style={[styles.btnGhostText, { color: colors.text.muted }]}>Audio off</Text>
                        </>
                      ) : (
                        <>
                          <Volume2 size={16} color={colors.tactical.panic} />
                          <Text style={[styles.btnGhostText, { color: colors.tactical.panic }]}>Audio on</Text>
                        </>
                      )}
                    </TouchableOpacity>
                  )}
                </View>
              )}
            </View>
          ))
        )}
      </ScrollView>
    </View>
  );
}

const styles: any = createThemedStyles(() => StyleSheet.create({
  container: { flex: 1, padding: spacing.md },
  toolbar: { flexDirection: "row", alignItems: "center", gap: spacing.sm, marginBottom: spacing.md, flexWrap: "wrap" },
  title: { ...typography.h3, color: colors.text.primary },
  smallBtn: { padding: spacing.xs, borderRadius: radius.sm },
  empty: { color: colors.text.muted, textAlign: "center", marginTop: 40 },
  mapWrap: { marginBottom: spacing.md },
  gpsRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
    padding: spacing.sm,
    borderBottomWidth: 1,
    borderBottomColor: colors.surface.border,
  },
  dot: { width: 10, height: 10, borderRadius: 5 },
  gpsName: { color: colors.text.primary, fontSize: 14, fontWeight: "600" },
  gpsMeta: { color: colors.text.muted, fontSize: 11 },
  battery: { color: colors.text.secondary, fontSize: 12, marginHorizontal: spacing.sm },
  // ───── Grid responsive de tarjetas de agentes (semáforo cian) ─────
  // Equivalente Tailwind: grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3
  //                       lg:grid-cols-4 gap-4 p-4
  // gap + padding se inyectan inline en el render para mantenerlos
  // sincronizados con GRID_GAP / GRID_PAD del componente.
  gridScroll: { paddingBottom: spacing.lg },
  grid: { flexDirection: "row", flexWrap: "wrap", alignItems: "flex-start", alignContent: "flex-start" },
  guardCard: {
    backgroundColor: colors.surface.card,
    borderWidth: 1,
    borderColor: colors.surface.border,
    borderRadius: radius.md,
    padding: spacing.md,
    minHeight: 110,
    justifyContent: "space-between",
    flexGrow: 1,   // se estira para ocupar todo el ancho disponible en la fila
    flexShrink: 1, // se encoge si hay muchos cards
  },
  cardRowTop: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
  },
  cardName: {
    color: colors.text.primary,
    fontSize: 14,
    fontWeight: "700",
    flex: 1,
  },
  cardRowMid: {
    marginTop: spacing.xs,
  },
  cardMeta: {
    color: colors.text.secondary,
    fontSize: 12,
    fontVariant: ["tabular-nums"],
  },
  cardMetaMuted: {
    color: colors.text.muted,
    fontSize: 11,
  },
  cardMetaRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    marginTop: 3,
  },
  cardSep: {
    color: colors.surface.border,
    fontSize: 11,
    opacity: 0.6,
  },
  cardRowBottom: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    marginTop: spacing.sm,
    paddingTop: spacing.xs,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.surface.border,
  },
  cardState: {
    fontSize: 12,
    fontWeight: "700",
    letterSpacing: 0.3,
  },
  cardAcc: {
    color: colors.text.muted,
    fontSize: 12,
    fontVariant: ["tabular-nums"],
  },
  cardBattery: {
    position: "absolute",
    top: spacing.xs,
    right: spacing.sm,
    color: colors.text.secondary,
    fontSize: 10,
    fontWeight: "600",
  },
  filterChip: {
    paddingHorizontal: spacing.sm,
    paddingVertical: 4,
    borderRadius: radius.pill,
    borderWidth: 1,
    borderColor: colors.surface.border,
  },
  filterChipActive: { backgroundColor: colors.tactical.telemetry, borderColor: colors.tactical.telemetry },
  filterText: { color: colors.text.secondary, fontSize: 11, fontWeight: "700", letterSpacing: 0.5 },
  filterTextActive: { color: colors.bg.obsidian },
  alertBanner: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.xs,
    backgroundColor: colors.tactical.panic + "20",
    borderWidth: 1,
    borderColor: colors.tactical.panic,
    borderRadius: radius.md,
    padding: spacing.sm,
    marginBottom: spacing.md,
  },
  alertBannerText: { color: colors.tactical.panic, fontWeight: "700" },
  alertCard: {
    backgroundColor: colors.surface.card,
    borderWidth: 1,
    borderColor: colors.surface.border,
    borderRadius: radius.md,
    padding: spacing.md,
    marginBottom: spacing.sm,
  },
  alertTitle: { color: colors.text.primary, fontSize: 15, fontWeight: "700" },
  alertEstado: { fontSize: 11, fontWeight: "800", letterSpacing: 1 },
  alertMeta: { color: colors.text.muted, fontSize: 12 },
  btnWarn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    backgroundColor: colors.tactical.warning,
    paddingHorizontal: spacing.md,
    paddingVertical: 8,
    borderRadius: radius.sm,
  },
  btnWarnText: { color: colors.bg.obsidian, fontWeight: "700" },
  btnGhost: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: spacing.md,
    paddingVertical: 8,
    borderRadius: radius.sm,
    borderWidth: 1,
    borderColor: colors.surface.border,
  },
  btnGhostText: { color: colors.text.secondary, fontWeight: "600" },
}));
