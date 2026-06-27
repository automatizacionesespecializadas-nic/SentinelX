/**
 * Sentinel X — Real-time admin panels (Fase 5).
 * - GpsMapPanel: live officer positions; embeds Leaflet map on web via iframe srcdoc.
 * - PanicAlertsPanel: list of active alerts with atender/cerrar actions.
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
  const [items, setItems] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [autoRefresh, setAutoRefresh] = useState(true);

  const load = useCallback(async () => {
    // Ventana extendida a 60 minutos: queremos seguir mostrando al guarda
    // en GRIS aunque pase más de 5 min sin transmitir (modo reposo). El
    // mapa decide el color cliente-side según la antigüedad del último
    // ping. El backend YA excluye logouts explícitos (`off:true` ó
    // `regime:"offline"`), así que el marcador SOLO se borra cuando el
    // guarda apaga el GPS desde su celular.
    const r = await api.gpsActive(60);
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
    : tenantCenter; // tenant timezone → country default

  return (
    <View style={styles.container} testID="gps-map-panel">
      <View style={styles.toolbar}>
        <MapPin size={18} color={colors.tactical.telemetry} />
        <Text style={styles.title}>Mapa GPS · {items.length} activos (últ. 5 min)</Text>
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
          <LeafletMap center={center} markers={items} />
        </View>
      )}

      <ScrollView style={{ flex: 1 }}>
        {loading ? (
          <ActivityIndicator color={colors.tactical.telemetry} style={{ marginTop: 30 }} />
        ) : items.length === 0 ? (
          <Text style={styles.empty}>Sin oficiales conectados en los últimos 15 minutos.</Text>
        ) : (
          items.map((it) => (
            <View key={it.id} style={styles.gpsRow}>
              <View style={[styles.dot, { backgroundColor: colors.tactical.safe }]} />
              <View style={{ flex: 1 }}>
                <Text style={styles.gpsName}>
                  {it.nombre} {it.codigo_empleado ? `· #${it.codigo_empleado}` : ""}
                </Text>
                <Text style={styles.gpsMeta}>
                  {Number(it.lat).toFixed(5)}, {Number(it.lng).toFixed(5)} · {formatTime(it.timestamp, tz)}
                </Text>
              </View>
              {it.bateria != null && (
                <Text style={[styles.battery, Number(it.bateria) < 25 && { color: colors.tactical.panic }]}>
                  🔋 {Math.round(it.bateria)}%
                </Text>
              )}
              {it.precision != null && (
                <Text style={styles.gpsMeta}>±{Math.round(it.precision)}m</Text>
              )}
            </View>
          ))
        )}
      </ScrollView>
    </View>
  );
}

function LeafletMap({ center, markers }: { center: { lat: number; lng: number; zoom?: number }; markers: any[] }) {
  if (!isWeb) return null;
  const points = markers.map((m) => ({
    lat: m.lat,
    lng: m.lng,
    name: (m.nombre || "Oficial").replace(/'/g, "\\'"),
    code: m.codigo_empleado || "",
    // Edad del último ping en ms (UTC). Si el campo viene como string ISO
    // del backend, Date.parse devuelve epoch ms; el iframe luego decide
    // VERDE (<5 min) o GRIS (≥5 min, modo reposo) sin re-llamar al server.
    ts: m.timestamp ? Date.parse(m.timestamp) : null,
    // Accuracy (m). El supervisor lo ve en el popup para distinguir
    // tiempo real (<30 m, GNSS) vs fallback antena celular (>30 m,
    // típico en interiores/bodegas). Ambos se pintan VERDE: lo importante
    // del color es activo-vs-reposo, no la fuente de la señal.
    acc: typeof m.precision === "number" ? Math.round(m.precision) : null,
  }));
  const zoom = center.zoom ?? 8;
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
const m = L.map('map').setView([${center.lat}, ${center.lng}], ${zoom});

// Base layers — user can switch between dark street map and satellite imagery.
const streetLayer = L.tileLayer('https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png',{
  attribution:'© OSM · CARTO',
  maxZoom:19,
});
const satelliteLayer = L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',{
  attribution:'Tiles © Esri',
  maxZoom:19,
});
const hybridLabels = L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}',{
  attribution:'Labels © Esri',
  maxZoom:19,
  opacity:0.85,
});
const satelliteHybrid = L.layerGroup([satelliteLayer, hybridLabels]);
// Restore the last layer the user chose. Default to dark map. We persist
// inside localStorage (iframe srcDoc inherits the parent origin, so this
// key survives map remounts caused by data refreshes).
let savedLayer = 'street';
try { savedLayer = localStorage.getItem('sx_gps_layer') || 'street'; } catch(_) {}
const baseLayers = { 'Mapa': streetLayer, 'Satélite': satelliteHybrid };
(savedLayer === 'satellite' ? satelliteHybrid : streetLayer).addTo(m);

L.control.layers(
  baseLayers,
  null,
  { position: 'topright', collapsed: false }
).addTo(m);

// Persist any subsequent change so the choice survives the next refresh.
m.on('baselayerchange', function(e){
  try { localStorage.setItem('sx_gps_layer', e.name === 'Satélite' ? 'satellite' : 'street'); } catch(_) {}
});

const data = ${JSON.stringify(points)};
// ───── Semáforo visual de estado de marcador ─────
//   🟢 VERDE  (#22C55E) → ping ACTIVO (<5 min). Incluye:
//      • Tiempo real GNSS exterior (acc <30 m, lag <15 s)
//      • Antena celular indoor   (acc >30 m, hardware usa torres SIM)
//      Para el supervisor lo importante es activo-vs-reposo; la fuente
//      (GPS/Wi-Fi/celular) la deduce del valor de accuracy en el popup.
//   🔘 GRIS  (#9aa6b2) → modo REPOSO: ≥5 min sin ping nuevo. El marcador
//      QUEDA FIJO en su última posición conocida — no se borra. Solo se
//      elimina si el guarda apaga el GPS desde su celular (backend ya
//      filtra off:true / regime:"offline").
const STALE_MS = 5 * 60 * 1000;
const NOW_MS = Date.now();
function paintMarker(p){
  const ageMs = (p.ts != null) ? (NOW_MS - p.ts) : Infinity;
  const stale = ageMs >= STALE_MS;
  const color = stale ? '#9aa6b2' : '#22C55E';
  const glow  = stale ? 'rgba(154,166,178,0.45)' : 'rgba(34,197,94,0.85)';
  const html  = '<div style="width:14px;height:14px;border-radius:50%;background:'
              + color + ';border:2px solid #050505;box-shadow:0 0 8px ' + glow + '"></div>';
  const icon  = L.divIcon({ className:'', html });
  const accTxt = (p.acc != null) ? '<br>± ' + p.acc + ' m' : '';
  const ageMin = isFinite(ageMs) ? Math.round(ageMs / 60000) : null;
  const stateTxt = stale
    ? '<br><span style="color:#9aa6b2;font-weight:700">Reposo · ' + (ageMin != null ? ageMin + ' min sin ping' : 'sin datos recientes') + '</span>'
    : '<br><span style="color:#22C55E;font-weight:700">Activo</span>';
  return L.marker([p.lat, p.lng], { icon }).bindPopup('<b>' + p.name + '</b><br>#' + p.code + accTxt + stateTxt);
}
data.forEach(p => { paintMarker(p).addTo(m); });
if(data.length>1){m.fitBounds(data.map(p=>[p.lat,p.lng]),{padding:[40,40]})}
</script></body></html>`;
  return (
    // Force the iframe to remount whenever the marker set changes (different
    // officers, positions, or empty → non-empty). This is necessary because
    // browsers do not reliably reload an iframe when its `srcDoc` attribute
    // changes in place. Without the key, turning GPS off in the mobile app
    // would leave the previous marker rendered until the user manually
    // refreshed the page.
    // @ts-ignore — react-native-web allows raw HTML in View with dangerouslySetInnerHTML via web
    <iframe
      key={
        // Incluimos timestamp por marker → cuando llega ping nuevo, el
        // iframe se remonta para reflejar la posición fresca. Y aunque
        // el guarda no transmita, el bucket de 60s fuerza un remount/min
        // para que el semáforo verde→gris se actualice solo al cumplir
        // los 5 min de inactividad.
        (points.map((p) => `${p.lat.toFixed(5)},${p.lng.toFixed(5)},${p.code},${p.ts || 0}`).join("|") || "empty")
        + "@" + Math.floor(Date.now() / 60000)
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
  // Per-alert mute state. NEW alerts are never in this set, so by default
  // they trigger the siren (always-on for fresh incidents). When the user
  // mutes a specific alert, only that one stops contributing to the audio.
  // Persisted in localStorage so a page refresh keeps the silenced alerts
  // silenced (until they pass to atendida/cerrada and get auto-pruned).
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
  // Persist any change to mutedIds.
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

  // Active count drives the alarm — we always look at the "activa" subset
  // regardless of the current filter, so per-alert mute toggles keep
  // working the same whether the admin is viewing "Todas" or only "Activas".
  const activeCount = items.filter((x) => x.estado === "activa").length;
  // Audible = active AND not muted by the operator. New alerts are never
  // pre-muted (mutedIds starts empty), so they ALWAYS contribute sound
  // when they arrive — the user explicitly silences each one.
  const audibleCount = items.filter(
    (x) => x.estado === "activa" && !mutedIds.has(x.id),
  ).length;
  // Garbage-collect mutedIds: drop any id that is no longer active in the
  // current dataset, so a re-opened alert (rare) starts un-muted again.
  useEffect(() => {
    setMutedIds((prev) => {
      if (prev.size === 0) return prev;
      const activeIds = new Set(
        items.filter((x) => x.estado === "activa").map((x) => x.id),
      );
      let changed = false;
      const next = new Set<string>();
      prev.forEach((id) => {
        if (activeIds.has(id)) next.add(id);
        else changed = true;
      });
      return changed ? next : prev;
    });
  }, [items]);
  // Start / stop / mute the alarm based on activeCount + muted flag.
  // We synthesize the siren via Web Audio API (no external file/CDN), so
  // it works offline and never has 404s. Frequency oscillates between
  // 600 Hz and 900 Hz every 500 ms for a classic 2-tone alarm.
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
        gain.gain.value = 0.0001;          // start silent to avoid pop
        osc.connect(gain).connect(ctx.destination);
        osc.start();
        // Ramp to audible (-15 dB ≈ 0.18) so it's clearly heard without being painful.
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
