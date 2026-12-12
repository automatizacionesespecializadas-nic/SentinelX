/**
 * Sentinel X — Real-time admin panels (Fase 5) — SIX SIGMA v4
 *
 * GpsMapPanel: live officer positions; embeds Leaflet map on web via iframe srcdoc.
 * PanicAlertsPanel: list of active alerts with atender/cerrar actions.
 *
 * ══════════════════════════════════════════════════════════════════════════
 * SIX SIGMA v4 FIXES (jul-2026)
 * ═══════════════════════════════════════════════════════════════════════════
 * SS4-1: Cards dinámicas con ancho 100% de pantalla (sin límites artificiales)
 *        - Eliminado Math.min(winW, 1600) que limitaba expansión
 *        - Eliminado Math.max(180, ...) que rompía layout en mobile
 *        - Considerado scrollbar vertical (~17px en web)
 *        - Cálculo geométrico exacto: cardWidth = (availableW - gaps) / cols
 *
 * SS4-2: Etiquetas de dispositivo (modelo/marca) visibles solo para super_admin
 *        - Validación de rol desde useAuth()
 *        - Campo opcional: it.modelo_dispositivo / it.marca_dispositivo
 *        - Texto pequeño (10px) con ícono 📱
 *
 * SS4-3: Grid responsive con breakpoints dinámicos + MAX 3 columnas
 *        - <480px: 1 columna (mobile)
 *        - 480-799px: 2 columnas (tablet)
 *        - ≥800px: 3 columnas (hard cap por UX request)
 *        - Fill-row: cuando items < maxCols, se usan menos columnas para
 *          que cada card se expanda al 100% del row disponible (no hay
 *          slots vacíos residuales).
 */
import React, { useCallback, useEffect, useRef, useState, useMemo } from "react";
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
import { api, getBaseUrl, TOKEN_KEY } from "@/src/api/client";
import { storage } from "@/src/utils/storage";
import { useAuth } from "@/src/context/AuthContext";
import { formatDateTime, formatTime } from "@/src/utils/datetime";
import { getMapCenter } from "@/src/utils/mapCenters";
import { colors, spacing, radius, typography } from "@/src/theme";
import { createThemedStyles } from "@/src/utils/themedStyles";
import { PanicCloseModal } from "@/src/components/PanicCloseModal";

const isWeb = Platform.OS === "web";

// SX — Paleta de roles (debe coincidir con la que inyecta el iframe Leaflet).
// Operaciones distingue a primera vista: guardia vs supervisor vs vendedor vs otros.
const ROLE_PALETTE: Record<string, { color: string; label: string }> = {
  agente_seguridad: { color: "#00E5FF", label: "Guardia" },
  supervisor:        { color: "#FFC107", label: "Supervisor" },
  vendedor:          { color: "#AB47BC", label: "Vendedor" },
  monitoreo:         { color: "#4DB6AC", label: "Monitoreo" },
  admin_empresa:     { color: "#FF7043", label: "Admin" },
};
function paletteFor(role?: string | null) {
  const key = (role || "").toLowerCase();
  return ROLE_PALETTE[key] || { color: "#9E9E9E", label: key || "Otro" };
}

// ═══════════════════════════════════════════════════════════════════════════
// SS4-3: Breakpoints responsive dinámicos — MAX 5 columnas × 3 filas por página
// ═══════════════════════════════════════════════════════════════════════════
// Retorna el número MÁXIMO de columnas para un ancho dado. El renderer
// después combina esto con `items.length` para hacer que las cards llenen
// el ancho disponible incluso cuando hay menos items que columnas máximas.
// Iter 78 (follow-up) — Grid fijo 2 columnas × 3 filas = 6 cards por
// página. Si hay más guardias, entra la paginación automática. Las
// cards se estiran al ancho disponible: cardWidth = (availableW - gap) / 2
// → el tamaño es dinámico según la pantalla / resolución, pero el
// NÚMERO de columnas queda siempre en 2 para preservar la lectura.
const MAX_ROWS_PER_PAGE = 3;
const MAX_COLS_HARD = 2;
function getMaxColumnsForWidth(_width: number, _gap: number = 12): number {
  // Siempre 2 columnas (grid fijo). El ancho de cada card se calcula
  // en el llamador con cardWidth = (availableW - GAP) / 2.
  return MAX_COLS_HARD;
}

// ═══════════════════════════════════════════════════════════════════════════
// SS4-2: Helper para detectar super_admin
// ══════════════════════════════════════════════════════════════════════════
function isSuperAdmin(user: any, empresa: any): boolean {
  const rol = user?.rol || user?.role || empresa?.rol || empresa?.role;
  if (!rol) return false;
  const rolStr = String(rol).toLowerCase();
  return rolStr === "super_admin" || rolStr === "superadmin" || rolStr === "super admin";
}

// ═══════════════════════════════════════════════════════════════════════════
// SS4-2: Helper para extraer modelo/marca del dispositivo
// ═══════════════════════════════════════════════════════════════════════════
function getDeviceModel(item: any): string | null {
  // Prioridad: last_device (nuevo, upsert en field-login) → legacy fields.
  const ld = item.last_device || item.device || {};
  const modelo =
    ld.model || ld.modelo || item.modelo_dispositivo || item.device_model || item.modelo || null;
  const marca =
    ld.brand || ld.marca || item.marca_dispositivo || item.device_brand || item.marca || item.brand || null;
  if (marca && modelo) return `${marca} ${modelo}`;
  if (modelo) return modelo;
  if (marca) return marca;
  return null;
}

// ═══════════════════════════════════════════════════════════════════════════
// SIX SIGMA — Duración conectado en HH:MM:SS (super_admin panel)
// ═══════════════════════════════════════════════════════════════════════════
// Formatea milliseconds → HH:MM:SS. Robusto a valores negativos (clock drift
// leve entre cliente/servidor) → cae a "00:00:00". Cap superior: 99h para
// mantener el ancho visual del card estable.
function formatConnectedDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "00:00:00";
  const totalSec = Math.floor(ms / 1000);
  const h = Math.min(99, Math.floor(totalSec / 3600));
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  const pad = (n: number) => n.toString().padStart(2, "0");
  return `${pad(h)}:${pad(m)}:${pad(s)}`;
}

// ============== GPS Map Panel ==============
export function GpsMapPanel() {
  const { empresa, user } = useAuth();
  const tz = empresa?.timezone || null;
  const [items, setItems] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [autoRefresh, setAutoRefresh] = useState(true);
  // Página actual de la grilla (0-indexed). Se resetea a 0 cuando el pool
  // se recompacta por debajo del total de la página actual.
  const [page, setPage] = useState<number>(0);

  // Iter 78 (follow-up) — Filtro + follow estilo Waze.
  // Cuando `focusedCode !== null`, el mapa muestra SOLO ese guardia y
  // sigue su posición centrándola en cada actualización (manteniendo el
  // zoom actual del operador). Si es null, se muestran todos.
  const [focusedCode, setFocusedCode] = useState<string | null>(null);

  // SS4-2: Detectar si el usuario es super_admin
  const superAdmin = useMemo(() => isSuperAdmin(user, empresa), [user, empresa]);

  // SIX SIGMA — Tick de 1 s para animar el contador HH:MM:SS de tiempo
  // conectado. Sólo se activa cuando hay super_admin viendo el panel;
  // en otros roles renderNow queda estático (ahorra re-renders).
  const [renderNow, setRenderNow] = useState<number>(() => Date.now());
  useEffect(() => {
    if (!superAdmin) return;
    const id = setInterval(() => setRenderNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [superAdmin]);

  const load = useCallback(async () => {
    // Iter 76 — Pedimos 24h de lookback (1440 min). El backend filtra por
    // `gps_sharing=true` → el marker se mantiene visible mientras el
    // guardia esté compartiendo aunque pase un gap sin pings. Se pinta
    // "Sin señal · Xmin" cuando el último ping es >3min.
    const r = await api.gpsActive(1440);
    if (r.ok) setItems(r.data);
    setLoading(false);
  }, []);

  // AVS IA — Cámaras DVR con GPS para pintar en el mismo mapa.
  // Endpoint dedicado /api/avs-ia/live-map combina avs_ia_terminals +
  // última fila de telemetry. Filtra GPS inválidos y >24h de silencio.
  //
  // CRÍTICO: el cliente `api.get` del módulo client.ts inyecta el prefijo
  // `/api/v1`, pero este endpoint vive en `/api/avs-ia` (sin v1). Si
  // usáramos `api.get("/avs-ia/live-map")` el request iría a
  // `/api/v1/avs-ia/live-map` y nunca cargaría cámaras. Por eso acá
  // hacemos fetch directo con el baseUrl y el prefijo correcto.
  const [avsCameras, setAvsCameras] = useState<any[]>([]);
  const loadCameras = useCallback(async () => {
    try {
      const base = getBaseUrl() || "";
      const token = await storage.secureGet<string>(TOKEN_KEY, "");
      const r = await fetch(`${base}/api/avs-ia/live-map`, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
      if (!r.ok) return;
      const js = await r.json().catch(() => null);
      if (Array.isArray(js?.cameras)) {
        setAvsCameras(js.cameras);
      }
    } catch {
      // Falla silenciosa: si el endpoint AVS IA no está, el mapa sigue
      // funcionando con solo los guardias. No queremos romper monitoreo.
    }
  }, []);
  useEffect(() => {
    loadCameras();
    if (!autoRefresh) return;
    const id = setInterval(loadCameras, 10_000);
    return () => clearInterval(id);
  }, [loadCameras, autoRefresh]);

  useEffect(() => {
    load();
    if (!autoRefresh) return;
    // Iter 78 (follow-up) — Polling adaptativo:
    //   • 4 s cuando el operador está siguiendo a UN guardia específico
    //     (follow mode) → queremos que el marker se mueva lo antes posible.
    //   • 7 s cuando muestra a todos → carga normal.
    // Ir más bajo (3 s) no agrega valor porque el FGS Kotlin manda ping
    // cada 15 s; verías la misma coord repetida varias veces sin cambio.
    const intervalMs = focusedCode ? 4_000 : 7_000;
    const id = setInterval(load, intervalMs);
    return () => clearInterval(id);
  }, [load, autoRefresh, focusedCode]);

  const tenantCenter = getMapCenter(tz);
  const center =
    items.length > 0
      ? { lat: items[0].lat, lng: items[0].lng, zoom: 13 }
      : avsCameras.length > 0
      ? { lat: avsCameras[0].lat, lng: avsCameras[0].lng, zoom: 13 }
      : tenantCenter;

  const activeCount = items.filter((it) => {
    if (!it.timestamp) return false;
    return Date.now() - Date.parse(it.timestamp) < 5 * 60 * 1000;
  }).length;

  // ═══════════════════════════════════════════════════════════════
  // SIX SIGMA — Estabilidad de posiciones
  // ═══════════════════════════════════════════════════════════════
  // El backend `/gps/active` retorna guardias ordenados por timestamp
  // descendente, lo que causaba que las cards ROTARAN cada 15s cuando
  // los pings cambiaban de orden. La UX correcta: cada guardia mantiene
  // su posición desde que aparece hasta que se desconecta.
  //
  // Regla acordada con el cliente:
  //   • Guardia nuevo → posición final (append)
  //   • Guardia que ya estaba → misma posición mientras siga en el pool
  //   • Guardia que se desconecta → se remueve; los siguientes se corren
  //     hacia la izquierda para rellenar el hueco (compactación)
  //
  // ═══════════════════════════════════════════════════════════════
  // SIX SIGMA — Slot-map MONOTÓNICO: cada guardia recibe su slot al
  // primer avistamiento y lo CONSERVA durante toda la sesión del
  // navegador. Nunca se remueve un slot; si un guardia se desconecta
  // temporalmente, su posición queda RESERVADA (no compactada) para
  // cuando reaparezca. Los guardias NUEVOS reciben el siguiente slot
  // libre (al final). Esto elimina la rotación reportada por el
  // operador: si A registró primero y B después, A SIEMPRE se
  // renderizará antes que B mientras ambos estén presentes.
  //
  // Bug previo: `orderRef.current.filter(id => idsInResponse.has(id))`
  // removía ids que faltaran 1 tick del fetch → al reaparecer se
  // agregaban al FINAL → rotación visible. Además la mutación dentro
  // del useMemo era impura (React Strict Mode invoca 2× en dev).
  //
  // Ahora: sólo AGREGAMOS (nunca removemos). Idempotente: si el memo
  // corre 2×, el segundo pase encuentra los ids ya asignados y
  // no cambia nada. Nueva llave estable: slotMap.size = next_slot.
  // ═══════════════════════════════════════════════════════════════
  const slotMapRef = useRef<Map<string, number>>(new Map());
  const idOf = useCallback((it: any): string | null => {
    return it?.user_id || it?.oficial_id || it?.id || null;
  }, []);
  const orderedItems = useMemo(() => {
    // Asignar slot a IDs nuevos (monotónico, jamás se remueve).
    for (const it of items) {
      const id = idOf(it);
      if (id && !slotMapRef.current.has(id)) {
        slotMapRef.current.set(id, slotMapRef.current.size);
      }
    }
    // Ordenar por slot ascendente. Si un ID no tiene slot (imposible tras
    // el loop anterior), va al final. Array.sort de V8 es estable.
    return items.slice().sort((a, b) => {
      const sa = slotMapRef.current.get(idOf(a) as string) ?? Infinity;
      const sb = slotMapRef.current.get(idOf(b) as string) ?? Infinity;
      return sa - sb;
    });
  }, [items, idOf]);

  // ═══════════════════════════════════════════════════════════════
  // SIX SIGMA — Grid responsive basado en el ANCHO REAL del contenedor
  // (no de la ventana). Mide via onLayout del ScrollView y detecta
  // scroll vertical real para reservar espacio de scrollbar solo cuando
  // hay overflow.
  // ═══════════════════════════════════════════════════════════════
  const [containerW, setContainerW] = useState<number>(0);
  const [hasVerticalScroll, setHasVerticalScroll] = useState<boolean>(false);
  const containerHeightRef = useRef<number>(0);
  const GRID_GAP = 12;
  const GRID_PAD = 16;

  // Reserva scrollbar SOLO en web y SOLO si hay overflow real.
  const scrollbarWidth = Platform.OS === "web" && hasVerticalScroll ? 14 : 0;
  const availableW = Math.max(0, containerW - (GRID_PAD * 2) - scrollbarWidth);
  const maxCols = containerW > 0 ? getMaxColumnsForWidth(availableW, GRID_GAP) : 5;

  // ═══════════════════════════════════════════════════════════════
  // Paginación: MAX_ROWS_PER_PAGE (3) × maxCols → cards por página.
  // Estabilidad: cuando la data se recompacta y la página actual queda
  // vacía, cae automáticamente a la última página válida.
  // ═══════════════════════════════════════════════════════════════
  const pageSize = maxCols * MAX_ROWS_PER_PAGE;
  const totalPages = Math.max(1, Math.ceil(orderedItems.length / pageSize));
  useEffect(() => {
    if (page >= totalPages) setPage(Math.max(0, totalPages - 1));
  }, [page, totalPages]);
  const pagedItems = orderedItems.slice(page * pageSize, (page + 1) * pageSize);

  // Fill-row: si en la página actual hay menos items que columnas máximas,
  // usamos menos columnas para que cada card se expanda al 100% del row
  // disponible (elimina slots vacíos residuales). Mínimo 1 col.
  const cols = Math.max(1, Math.min(pagedItems.length || 1, maxCols));
  const cardWidth = cols > 0 && availableW > 0
    ? (availableW - (GRID_GAP * (cols - 1))) / cols
    : 0;

  return (
    <View style={styles.container} testID="gps-map-panel">
      <View style={styles.toolbar}>
        <MapPin size={18} color={colors.tactical.telemetry} />
        <Text style={styles.title}>
          Mapa GPS · {activeCount} activos (últ. 5 min)
        </Text>
        <View style={{ flex: 1 }} />
        <TouchableOpacity
          onPress={() => setAutoRefresh((v) => !v)}
          style={styles.smallBtn}
        >
          <Text
            style={{
              color: autoRefresh ? colors.tactical.safe : colors.text.muted,
              fontSize: 12,
            }}
          >
            {autoRefresh
              ? focusedCode
                ? "● Siguiendo 4s"
                : "● Auto-actualizar 7s"
              : "○ Manual"}
          </Text>
        </TouchableOpacity>
        <TouchableOpacity onPress={load} style={styles.smallBtn} testID="gps-refresh">
          <RefreshCw size={16} color={colors.tactical.telemetry} />
        </TouchableOpacity>
      </View>

      {/* Iter 78 (follow-up) — Selector de "seguir guardia". Dropdown con
          la lista de guardias activos. Al elegir uno, el mapa oculta los
          demás y centra automáticamente ese marker (estilo Waze). Sólo
          se muestra en web y cuando hay al menos 1 guardia. */}
      {isWeb && items.length > 0 && (
        <View style={styles.followRow}>
          <Text style={styles.followLabel}>Seguir:</Text>
          <View style={styles.followSelectWrap}>
            {/* @ts-ignore react-native-web acepta <select> nativo */}
            <select
              value={focusedCode ?? ""}
              onChange={(e: any) => setFocusedCode(e.target.value || null)}
              style={{
                background: colors.surface.elevated,
                color: colors.text.primary,
                border: "1px solid " + colors.surface.border,
                borderRadius: 6,
                padding: "6px 10px",
                fontSize: 13,
                cursor: "pointer",
                width: "100%",
              }}
            >
              <option value="">— Todos los guardias —</option>
              {items
                .filter((it) => it.lat && it.lng)
                .map((it) => (
                  <option
                    key={it.codigo_empleado || it.id}
                    value={it.codigo_empleado || ""}
                  >
                    {(it.nombre || "Sin nombre") +
                      (it.codigo_empleado ? " · " + it.codigo_empleado : "")}
                  </option>
                ))}
            </select>
          </View>
          {focusedCode && (
            <TouchableOpacity
              onPress={() => setFocusedCode(null)}
              style={styles.smallBtn}
              testID="gps-follow-clear"
            >
              <Text style={{ color: colors.text.secondary, fontSize: 12 }}>
                Ver todos
              </Text>
            </TouchableOpacity>
          )}
        </View>
      )}

      {isWeb && (
        <View style={styles.mapWrap}>
          <LeafletMap
            center={center}
            markers={items}
            tz={tz}
            focusCode={focusedCode}
            cameras={avsCameras}
          />
        </View>
      )}

      <ScrollView
        style={{ flex: 1 }}
        contentContainerStyle={styles.gridScroll}
        onLayout={(e) => {
          const w = e.nativeEvent.layout.width;
          const h = e.nativeEvent.layout.height;
          if (Math.abs(w - containerW) > 0.5) setContainerW(w);
          // Guardamos altura viewport para detectar overflow al llegar contentSize.
          (containerHeightRef as any).current = h;
        }}
        onContentSizeChange={(_w, h) => {
          const vpH = (containerHeightRef as any).current || 0;
          const overflow = h > vpH + 1;
          if (overflow !== hasVerticalScroll) setHasVerticalScroll(overflow);
        }}
      >
        {loading ? (
          <ActivityIndicator color={colors.tactical.telemetry} style={{ marginTop: 30 }} />
        ) : items.length === 0 ? (
          <Text style={styles.empty}>
            Sin oficiales conectados en los últimos 10 minutos.
          </Text>
        ) : (
          <>
            {/* Iter 78 (follow-up) — Quitamos el `padding: GRID_PAD`
                inline. Ese padding YA se restaba en `availableW`
                (línea ~249), así que aplicarlo acá también era doble y
                hacía que las 2 cards no cupieran en la misma fila por
                ~32 px → wrap a 1 columna. El margen externo queda ahora
                a cargo del `container` superior. */}
            <View style={[styles.grid, { gap: GRID_GAP }]}>
              {pagedItems.map((it) => {
                const ageMs = it.timestamp
                  ? Date.now() - Date.parse(it.timestamp)
                  : Infinity;
                // Iter 71 — Lógica alineada con el mapa:
                //   - 'exceso' si el backend marcó exceso_velocidad
                //   - 'sin_senal' si el último ping > 3 min
                //   - 'estatico' si el backend reporta static_since_min >= 15
                //   - 'en_linea' por defecto (al arranque, en movimiento, etc.)
                const sinSenal = ageMs >= 3 * 60 * 1000;
                const exceso = !sinSenal && (it as any).exceso_velocidad === true;
                const kmhNow = typeof (it as any).velocidad === "number"
                  ? (it as any).velocidad * 3.6
                  : null;
                const staticMin = typeof (it as any).static_since_min === "number"
                  ? (it as any).static_since_min
                  : 0;
                // Iter 75 — Umbral 1 → 3 km/h: ver stateOf() para razón.
                const moving = kmhNow != null && kmhNow >= 3;
                const estatico = !sinSenal && !exceso && !moving && staticMin >= 15;
                const state = exceso ? "exceso" : sinSenal ? "sin_senal" : estatico ? "estatico" : "en_linea";
                const accent = exceso
                  ? "#FF1744"
                  : sinSenal
                    ? "#FF9800"
                    : estatico
                      ? "#78909C"
                      : colors.tactical.telemetry;
                const stateLabel = exceso
                  ? "⚠ EXCESO"
                  : sinSenal
                    ? `📡 Sin señal · ${Math.round(ageMs / 60000)}m`
                    : estatico
                      ? `⏸ Estático · ${staticMin}m`
                      : "● En línea";

                // SS4-2: Solo super_admin ve el modelo/marca
                const deviceModel = superAdmin ? getDeviceModel(it) : null;

                // SIX SIGMA — Tiempo total conectado (HH:MM:SS) sólo para
                // super_admin. Calculado desde `session_started_at` (backend
                // detecta inicio de sesión GPS continua con tolerancia de 15
                // min entre pings) hasta el tick actual (renderNow). Se
                // repinta cada 1s vía renderNow para animar los segundos.
                const connectedFor: string | null = (superAdmin && it.session_started_at)
                  ? formatConnectedDuration(renderNow - Date.parse(it.session_started_at))
                  : null;

                return (
                  <View
                    key={it.codigo_empleado || it.id}
                    style={[styles.guardCard, { width: cardWidth }]}
                    testID={`guard-card-${it.codigo_empleado || it.id}`}
                  >
                    {/* Fila TOP: dot de vida + nombre · #código + rol (si ≠ guardia) */}
                    <View style={styles.cardRowTop}>
                      <View style={[styles.dot, { backgroundColor: accent }]} />
                      <Text style={styles.cardName} numberOfLines={1}>
                        {it.nombre}
                        {it.codigo_empleado ? ` · #${it.codigo_empleado}` : ""}
                      </Text>
                      {it.role && it.role !== "agente_seguridad" && (() => {
                        const pal = paletteFor(it.role);
                        return (
                          <View
                            style={[
                              styles.rolePill,
                              {
                                backgroundColor: pal.color + "22",
                                borderColor: pal.color + "66",
                              },
                            ]}
                          >
                            <Text style={[styles.rolePillText, { color: pal.color }]}>
                              {pal.label}
                            </Text>
                          </View>
                        );
                      })()}
                    </View>

                    {/* Fila MIDDLE: geo · hora · ±precisión */}
                    <View style={styles.cardRowMid}>
                      <Text style={styles.cardMeta} numberOfLines={1}>
                        {Number(it.lat).toFixed(5)}, {Number(it.lng).toFixed(5)}
                      </Text>
                      <View style={styles.cardMetaRow}>
                        <Text style={styles.cardMetaMuted}>
                          {formatTime(it.timestamp, tz)}
                        </Text>
                        <Text style={styles.cardMetaMuted}>
                          {it.precision != null
                            ? `±${Math.round(it.precision)}m`
                            : "—"}
                        </Text>
                      </View>
                    </View>

                    {/* Iter 70 — Badge de estado operativo. Para operaciones
                        es la señal más rápida de qué pasa con cada guardia:
                        en línea (color del rol), en reposo (gris), sin señal
                        (naranja), o exceso de velocidad (rojo). */}
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 6, marginTop: 4 }}>
                      <Text
                        style={{
                          color: accent,
                          fontSize: 11,
                          fontWeight: "700",
                          backgroundColor: accent + "18",
                          borderWidth: 1,
                          borderColor: accent + "55",
                          paddingVertical: 2,
                          paddingHorizontal: 6,
                          borderRadius: 6,
                        }}
                      >
                        {stateLabel}
                      </Text>
                      {/* Iter 74 — Velocidad en km/h oculta en la card por
                          decisión de producto (la frecuencia de ping HTTP
                          es cada 15 s, lo que hace que el valor se vea
                          "a saltos" vs apps tipo Waze a 1 Hz). Se mantiene
                          el cálculo porque el estado "en_linea" vs "estatico"
                          sigue dependiendo del régimen de movimiento. */}
                    </View>

                    {/* SS4-2: Modelo/marca del dispositivo (solo super_admin) */}
                    {deviceModel && (
                      <Text style={styles.cardDeviceModel} numberOfLines={1}>
                        📱 {deviceModel}
                      </Text>
                    )}

                    {/* Tiempo total conectado (solo super_admin) */}
                    {connectedFor && (
                      <Text style={styles.cardConnected} numberOfLines={1}>
                        ⏱ {connectedFor}
                      </Text>
                    )}

                    {/* Batería opcional */}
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

            {/* Paginación: solo se muestra si hay más de una página. */}
            {totalPages > 1 && (
              <View style={styles.paginator} testID="gps-paginator">
                <TouchableOpacity
                  onPress={() => setPage((p) => Math.max(0, p - 1))}
                  disabled={page === 0}
                  style={[
                    styles.paginatorBtn,
                    page === 0 && styles.paginatorBtnDisabled,
                  ]}
                  testID="gps-page-prev"
                >
                  <Text
                    style={[
                      styles.paginatorBtnText,
                      page === 0 && styles.paginatorBtnTextDisabled,
                    ]}
                  >
                    ‹ Anterior
                  </Text>
                </TouchableOpacity>
                <Text style={styles.paginatorCounter} testID="gps-page-counter">
                  {page + 1} / {totalPages}
                </Text>
                <TouchableOpacity
                  onPress={() =>
                    setPage((p) => Math.min(totalPages - 1, p + 1))
                  }
                  disabled={page >= totalPages - 1}
                  style={[
                    styles.paginatorBtn,
                    page >= totalPages - 1 && styles.paginatorBtnDisabled,
                  ]}
                  testID="gps-page-next"
                >
                  <Text
                    style={[
                      styles.paginatorBtnText,
                      page >= totalPages - 1 && styles.paginatorBtnTextDisabled,
                    ]}
                  >
                    Siguiente ›
                  </Text>
                </TouchableOpacity>
              </View>
            )}
          </>
        )}
      </ScrollView>
    </View>
  );
}

function LeafletMap({
  center,
  markers,
  tz,
  focusCode,
  cameras,
}: {
  center: { lat: number; lng: number; zoom?: number };
  markers: any[];
  tz: string | null;
  // Iter 78 (follow-up) — Si está seteado, el mapa oculta los demás
  // markers y recentra en cada actualización del guardia con ese código
  // (modo "follow" estilo Waze).
  focusCode?: string | null;
  // AVS IA — Cámaras DVR (misma proyección, ícono distinto)
  cameras?: any[];
}) {
  if (!isWeb) return null;

  const points = markers.map((m) => ({
    lat: m.lat,
    lng: m.lng,
    name: (m.nombre || "Oficial").replace(/'/g, "\\'"),
    code: m.codigo_empleado || "",
    role: (m.role || "").replace(/'/g, "\\'"),
    ts: m.timestamp ? Date.parse(m.timestamp) : null,
    acc: typeof m.precision === "number" ? Math.round(m.precision) : null,
    // FASE 5 — velocidad convertida a km/h (m/s * 3.6).
    kmh: typeof (m as any).velocidad === "number" && (m as any).velocidad >= 0
      ? Math.round((m as any).velocidad * 3.6)
      : null,
    // Iter 66 — flag de exceso: viene del backend si la empresa tiene
    // la alerta habilitada y la velocidad >= umbral. Marcador rojo.
    exceso: (m as any).exceso_velocidad === true,
    umbral: typeof (m as any).umbral_kmh === "number" ? (m as any).umbral_kmh : null,
    // Iter 70 — Régimen reportado por el FGS móvil. Usado para distinguir
    // "en reposo" (guardia parado con pings lentos pero vivos) de
    // "en línea" (guardia moviéndose) y de "sin señal" (sin pings).
    regime: typeof (m as any).regime === "string" ? (m as any).regime : null,
    // Iter 71 — Minutos que el guardia lleva estático (sin moverse >20m).
    // El backend calcula esto con una ventana de 25 min de pings. Umbral
    // visual: >= 15 min → marker gris "Estático". Al arranque sin
    // histórico, el backend devuelve 0 → mapa por defecto "En línea".
    static_since_min: typeof (m as any).static_since_min === "number"
      ? (m as any).static_since_min : 0,
  }));

  const zoom = center.zoom ?? 8;

  const html = `<!DOCTYPE html><html><head>
<link rel="stylesheet" href="https://unpkg.com/leaflet@1.9.4/dist/leaflet.css" />
<style>
html,body,#map{margin:0;padding:0;height:100%;background:#050505;}
.leaflet-control-layers{background:#0f1418 !important;color:#e6edf3 !important;border:1px solid #1f2933 !important;}
.leaflet-control-layers-expanded{padding:8px 12px !important;}
.leaflet-control-layers label{color:#e6edf3 !important;font-family:system-ui,-apple-system,sans-serif;font-size:12px;}
/* SentinelX: OpenStreetMap tiles invertidos → aspecto dark sin requerir API key (reemplazo de Carto). */
.sx-dark-tile{filter:invert(1) hue-rotate(180deg) brightness(0.95) contrast(0.9) saturate(0.8);}
.leaflet-container{background:#0a0f14;}
.leaflet-control-attribution{background:rgba(5,5,5,0.7) !important;color:#9aa6b2 !important;}
.leaflet-control-attribution a{color:#00E5FF !important;}
/* Iter 70 — Pulso para markers "sin señal" (naranja). Atrae la vista de
   operaciones sin ser tan agresivo como el exceso de velocidad (rojo). */
@keyframes sxPulse {
  0%   { transform: scale(1);   opacity: 1;    }
  50%  { transform: scale(1.3); opacity: 0.6;  }
  100% { transform: scale(1);   opacity: 1;    }
}
.sx-pulse { animation: sxPulse 1.4s ease-in-out infinite; }
</style>
</head><body><div id="map"></div>
<script src="https://unpkg.com/leaflet@1.9.4/dist/leaflet.js"></script>
<script>
const mapObj = L.map('map').setView([${center.lat}, ${center.lng}], ${zoom});
// Iter 78 (follow-up) — Persistencia de zoom+pan del operador.
// Antes, cada 15s el polling de /gps/active disparaba un remount del
// iframe (su key depende de la lista de códigos de guardias). En cada
// remount volvíamos a setView([center], zoom=13) → el mapa saltaba al
// inicio. Ahora: guardamos lat/lng/zoom en localStorage cada vez que el
// operador hace pan o zoom (con un debounce corto). Al remount, si hay
// una vista guardada reciente (<24h), la restauramos y NO ejecutamos
// fitBounds. Si no hay o es muy vieja, usamos el center/fitBounds como
// comportamiento por defecto.
let __restoredView = false;
try {
  const raw = localStorage.getItem('sx_gps_view_v1');
  if (raw) {
    const v = JSON.parse(raw);
    if (v && typeof v.lat === 'number' && typeof v.lng === 'number' &&
        typeof v.zoom === 'number' && typeof v.ts === 'number' &&
        (Date.now() - v.ts) < 24 * 60 * 60 * 1000) {
      mapObj.setView([v.lat, v.lng], v.zoom);
      __restoredView = true;
    }
  }
} catch(e){}
let __saveViewT = null;
const __saveView = function(){
  if (__saveViewT) clearTimeout(__saveViewT);
  __saveViewT = setTimeout(function(){
    try {
      const c = mapObj.getCenter();
      localStorage.setItem('sx_gps_view_v1', JSON.stringify({
        lat: c.lat, lng: c.lng, zoom: mapObj.getZoom(), ts: Date.now()
      }));
    } catch(e){}
  }, 300);
};
mapObj.on('moveend zoomend', __saveView);
// Iter 59 — Proveedor free sin API key. Carto exige key ahora; OSM estándar es libre
// y aplicamos filtro CSS (invert+hue-rotate) solo a esta capa para lograr el look dark
// original. La capa satélite (Esri) queda intacta porque no lleva la clase sx-dark-tile.
const streetLayer = L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png',{
  attribution:'© OpenStreetMap', maxZoom:19, className:'sx-dark-tile',
});
const satelliteLayer = L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',{
  attribution:'Tiles © Esri', maxZoom:19,
});
const hybridLabels = L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}',{
  attribution:'Labels © Esri', maxZoom:19, opacity:0.85,
});
const satelliteHybrid = L.layerGroup([satelliteLayer, hybridLabels]);
let savedLayer = 'street';
try { savedLayer = localStorage.getItem('sx_gps_layer') || 'street'; } catch(e){}
const baseLayers = { 'Mapa': streetLayer, 'Satélite': satelliteHybrid };
(savedLayer === 'satellite' ? satelliteHybrid : streetLayer).addTo(mapObj);
L.control.layers(baseLayers, null, { position: 'topright', collapsed: false }).addTo(mapObj);
mapObj.on('baselayerchange', function(e){
  try { localStorage.setItem('sx_gps_layer', e.name === 'Satélite' ? 'satellite' : 'street'); } catch(e){}
});
const STALE_MS = 3 * 60 * 1000; // Iter 70 — "Sin señal" tras 3 min sin ping
// Iter 78 (follow-up) — Antes "data" era const y se congelaba en el HTML
// inicial del iframe. Como el "key" del iframe solo cambia cuando entran
// o salen guardias, los markers quedaban "pegados" en su posición
// inicial y nunca se movían aunque llegaran pings nuevos. Ahora "data"
// es mutable y se actualiza vía postMessage desde React cada vez que
// cambia "points". El iframe queda estable (no se recrea) → zoom/pan
// del operador se preserva Y los markers se mueven casi en tiempo real.
let data = ${JSON.stringify(points)};
const markerLayers = {};
// Paleta por rol — operaciones distingue de un vistazo guardia vs supervisor vs
// vendedor vs otros. Guardia conserva el cyan histórico; roles no-guardia usan
// colores distintos y una forma diamante para diferenciarse incluso en blanco/negro.
const ROLE_STYLE = {
  agente_seguridad: { color: '#00E5FF', glow: 'rgba(0, 229, 255, 0.85)', shape: 'circle', label: 'Guardia' },
  supervisor:        { color: '#FFC107', glow: 'rgba(255, 193, 7, 0.85)', shape: 'diamond', label: 'Supervisor' },
  vendedor:          { color: '#AB47BC', glow: 'rgba(171, 71, 188, 0.85)', shape: 'diamond', label: 'Vendedor' },
  monitoreo:         { color: '#4DB6AC', glow: 'rgba(77, 182, 172, 0.85)', shape: 'diamond', label: 'Monitoreo' },
  admin_empresa:     { color: '#FF7043', glow: 'rgba(255, 112, 67, 0.85)',  shape: 'diamond', label: 'Admin' },
};
function styleFor(role) {
  return ROLE_STYLE[role] || { color: '#9E9E9E', glow: 'rgba(158,158,158,0.75)', shape: 'diamond', label: role || 'Otro' };
}
// Iter 71 — Deriva el estado visual del guardia:
//   • 'exceso'    → velocidad > umbral (rojo + pulse)
//   • 'sin_senal' → último ping > 3 min (naranja pulsante)
//   • 'estatico'  → 15+ min en la misma posición (gris apagado)
//   • 'en_linea'  → todo lo demás (color del rol, incluye arranque reciente)
//
// REGLAS:
//   - Al INICIO del turno (sesión recién arrancada, sin histórico) →
//     static_since_min = 0 → 'en_linea' por defecto. Nunca empezar en gris.
//   - Si la velocidad calculada es >= 1 km/h → siempre 'en_linea', sin
//     importar static_since_min (si se está moviendo, no es estático).
//   - Para pintar 'estatico' pedimos EVIDENCIA SÓLIDA: 15 min o más sin
//     moverse >20 m. El backend lo computa en /gps/active con una query
//     sobre los últimos 25 min de pings del guardia.
function stateOf(p, nowMs) {
  const age = (p.ts != null) ? (nowMs - p.ts) : Infinity;
  if (age >= STALE_MS) return 'sin_senal';
  if (p.exceso === true) return 'exceso';
  const kmh = (typeof p.kmh === 'number') ? p.kmh : null;
  // Iter 75 — Umbral subido de 1 → 3 km/h. El fallback por distancia del
  // backend puede calcular 1-2 km/h por acumulación de jitter GPS (fixes
  // oscilando ±5m) cuando el guardia está realmente parado. Caminata
  // lenta real es ≥ 5 km/h; el guardia parado da ≤ 2 km/h de puro
  // ruido del chip. 3 es el punto medio seguro.
  if (kmh != null && kmh >= 3) return 'en_linea';
  const staticMin = (typeof p.static_since_min === 'number') ? p.static_since_min : 0;
  if (staticMin >= 15) return 'estatico';
  return 'en_linea';
}
function buildIcon(state, role) {
  const s = styleFor(role);
  let color, glow, border, dim, pulseCls = '';
  if (state === 'exceso') {
    color = '#FF1744'; glow = 'rgba(255,23,68,0.95)'; border = '3px solid #000'; dim = '17px';
  } else if (state === 'sin_senal') {
    color = '#FF9800'; glow = 'rgba(255,152,0,0.95)'; border = '2px solid #000'; dim = '15px';
    pulseCls = 'sx-pulse';
  } else if (state === 'estatico') {
    color = '#78909C'; glow = 'rgba(120,144,156,0.55)'; border = '2px solid #050505'; dim = '13px';
  } else {
    color = s.color; glow = s.glow; border = '2px solid #050505'; dim = '14px';
  }
  let html;
  const inner = '<div class="' + pulseCls + '" style="width:' + dim + ';height:' + dim + ';background:' + color + ';border:' + border + ';box-shadow:0 0 10px ' + glow + ';';
  if (s.shape === 'diamond') {
    html = inner + 'transform:rotate(45deg)"></div>';
  } else {
    html = inner + 'border-radius:50%"></div>';
  }
  return L.divIcon({ className:'', html: html, iconSize:[22,22], iconAnchor:[11,11] });
}
function buildPopup(p, state, nowMs) {
  const s = styleFor(p.role);
  const roleBadge = '<span style="display:inline-block;background:' + s.color + '22;color:' + s.color + ';border:1px solid ' + s.color + '66;border-radius:8px;padding:1px 6px;font-size:10px;margin-left:6px;vertical-align:middle">' + s.label + '</span>';
  const accTxt = (p.acc != null) ? '<br>±' + p.acc + 'm' : '';
  // Iter 74 — Velocidad km/h oculta del popup por decisión de producto.
  // El cálculo se mantiene porque el estado 'exceso' / coloración roja
  // del marker depende de la lógica de exceso_velocidad en backend.
  const kmhTxt = '';
  const umbralTxt = '';
  const ageMs = (p.ts != null) ? (nowMs - p.ts) : Infinity;
  const ageMin = isFinite(ageMs) ? Math.round(ageMs / 60000) : null;
  let stateTxt;
  if (state === 'sin_senal') {
    stateTxt = '<br><span style="color:#FF9800;font-weight:700">📡 Sin señal · ' + (ageMin != null ? ageMin + ' min' : 'sin datos') + '</span>'
      + '<br><span style="color:#9aa6b2;font-size:10px">Última posición conocida — al recuperar red se sincroniza la ruta.</span>';
  } else if (state === 'estatico') {
    stateTxt = '<br><span style="color:#B0BEC5;font-weight:700">⏸ Estático</span>'
      + (ageMin != null && ageMin > 0 ? '<br><span style="color:#9aa6b2;font-size:10px">último ping hace ' + ageMin + ' min</span>' : '');
  } else if (state === 'exceso') {
    stateTxt = '<br><span style="color:#FF1744;font-weight:700">⚠ EXCESO DE VELOCIDAD</span>';
  } else {
    stateTxt = '<br><span style="color:' + s.color + ';font-weight:700">● En línea</span>';
  }
  return '<b>' + p.name + '</b>' + roleBadge + '<br>#' + p.code + accTxt + kmhTxt + umbralTxt + stateTxt;
}
function paintAll(nowMs) {
  const currentCodes = {};
  // Iter 78 (follow-up) — Si hay focus, filtramos la data a solo ese
  // guardia. El resto de markers se eliminan debajo por el loop de
  // currentCodes. Al mismo tiempo recentramos el mapa en su posición
  // si el operador NO está pausando el follow (ver window.__sx_follow_paused).
  const focusCode = window.__sx_focus || null;
  const paintData = focusCode ? data.filter(function(p){ return p.code === focusCode; }) : data;
  paintData.forEach(function(p) {
    currentCodes[p.code] = true;
    const state = stateOf(p, nowMs);
    const stale = state === 'sin_senal';
    if (markerLayers[p.code]) {
      const mk = markerLayers[p.code];
      const cur = mk.getLatLng();
      const dx = p.lat - cur.lat, dy = p.lng - cur.lng;
      // ~ metros (aprox lat 1deg = 111km)
      const distApproxM = Math.hypot(dx*111000, dy*111000*Math.cos(cur.lat*Math.PI/180));
      if (distApproxM > 150 || stale || state === 'estatico') {
        // Salto grande o guardia inactivo: teleport sin animación.
        if (mk._animRaf) cancelAnimationFrame(mk._animRaf);
        mk._animRaf = null;
        mk.setLatLng([p.lat, p.lng]);
      } else {
        // Animación suave de 1500 ms con easing.
        if (mk._animRaf) cancelAnimationFrame(mk._animRaf);
        const fromLat = cur.lat, fromLng = cur.lng;
        const toLat = p.lat, toLng = p.lng;
        const t0 = performance.now();
        const ANIM_MS = 1500;
        function step(now) {
          const t = Math.min(1, (now - t0) / ANIM_MS);
          // easeInOutQuad
          const e = t < 0.5 ? 2*t*t : 1 - Math.pow(-2*t+2, 2)/2;
          mk.setLatLng([fromLat + (toLat-fromLat)*e, fromLng + (toLng-fromLng)*e]);
          if (t < 1) mk._animRaf = requestAnimationFrame(step);
          else mk._animRaf = null;
        }
        mk._animRaf = requestAnimationFrame(step);
      }
      mk.setIcon(buildIcon(state, p.role));
      mk.setPopupContent(buildPopup(p, state, nowMs));
    } else {
      const mk = L.marker([p.lat, p.lng], { icon: buildIcon(state, p.role) })
        .bindPopup(buildPopup(p, state, nowMs))
        .addTo(mapObj);
      markerLayers[p.code] = mk;
    }
  });
  Object.keys(markerLayers).forEach(function(code) {
    if (!currentCodes[code]) {
      mapObj.removeLayer(markerLayers[code]);
      delete markerLayers[code];
    }
  });
  // Iter 78 (follow-up) — Auto-recentrar al guardia en modo follow.
  // Solo si hay un focus activo, el guardia existe en el pintado, y
  // el operador NO ha arrastrado/zoomeado (pausa manual).
  if (focusCode && !window.__sx_follow_paused) {
    const target = paintData.find(function(p){ return p.code === focusCode; });
    if (target) {
      try { mapObj.panTo([target.lat, target.lng], { animate: true, duration: 0.6 }); } catch(e){}
    }
  }
}
paintAll(Date.now());
// Leyenda compacta — solo se renderiza si hay al menos un rol distinto a guardia
// en el set actual de marcadores. Mantiene el mapa limpio para tenants que no
// usaron la configuración de roles GPS permitidos.
(function legend() {
  const rolesPresent = {};
  data.forEach(function(p){ rolesPresent[p.role || 'otro'] = true; });
  const keys = Object.keys(rolesPresent).filter(function(r){ return r && r !== 'agente_seguridad'; });
  if (keys.length === 0) return;
  // Siempre incluimos guardia si está presente, para que la leyenda sea honesta.
  if (rolesPresent['agente_seguridad']) keys.unshift('agente_seguridad');
  const legendCtl = L.control({ position: 'bottomright' });
  legendCtl.onAdd = function() {
    const div = L.DomUtil.create('div');
    div.style.cssText = 'background:rgba(15,20,24,0.88);border:1px solid #1f2933;border-radius:8px;padding:8px 10px;color:#e6edf3;font:12px system-ui,-apple-system,sans-serif;line-height:1.5;';
    let html = '<div style="font-weight:700;margin-bottom:4px;color:#9aa6b2;font-size:10px;letter-spacing:0.5px;">ROLES</div>';
    keys.forEach(function(k){
      const s = styleFor(k);
      const dot = s.shape === 'diamond'
        ? '<span style="display:inline-block;width:10px;height:10px;background:' + s.color + ';transform:rotate(45deg);margin-right:8px;vertical-align:middle"></span>'
        : '<span style="display:inline-block;width:10px;height:10px;border-radius:50%;background:' + s.color + ';margin-right:8px;vertical-align:middle"></span>';
      html += '<div>' + dot + s.label + '</div>';
    });
    div.innerHTML = html;
    return div;
  };
  legendCtl.addTo(mapObj);
})();
// ═══════════════════════════════════════════════════════════════
// AVS IA — Cámaras vehiculares DVR (ícono distinto, mismo mapa)
// ═══════════════════════════════════════════════════════════════
let camData = [];
const camLayers = {};
function buildCamIcon(hasAlarm, stale) {
  const color = hasAlarm ? '#FF1744' : '#FF6B35';
  const glow  = hasAlarm ? 'rgba(255,23,68,0.9)' : 'rgba(255,107,53,0.75)';
  const dim   = stale ? '20px' : '24px';
  const op    = stale ? '0.55' : '1';
  const pulse = hasAlarm ? 'sx-pulse' : '';
  const html  = '<div class="' + pulse + '" style="width:' + dim + ';height:' + dim +
    ';background:' + color + ';border:2px solid #050505;border-radius:5px;' +
    'box-shadow:0 0 10px ' + glow + ';opacity:' + op +
    ';display:flex;align-items:center;justify-content:center;' +
    'font-size:13px;line-height:1;color:#fff">📷</div>';
  return L.divIcon({ className:'', html: html, iconSize:[26,26], iconAnchor:[13,13] });
}
function escapeCamText(value) {
  return String(value == null ? '' : value).replace(/[&<>"']/g, function(ch) {
    return ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[ch];
  });
}
function buildCamPopup(c, nowMs) {
  const terminal = String(c.terminal_id || '');
  const suffix = escapeCamText(c.terminal_suffix || terminal.slice(-6) || '------');
  const name = escapeCamText(c.alias || ('DVR ' + suffix));
  const plateValue = c.vehicle_plate || c.placa || '';
  const placa = plateValue ? ('<br><span style="color:#9aa6b2">Placa: ' + escapeCamText(plateValue) + '</span>') : '';
  const driver = c.driver_name ? ('<br><span style="color:#9aa6b2">Conductor: ' + escapeCamText(c.driver_name) + (c.driver_code ? ' · ' + escapeCamText(c.driver_code) : '') + '</span>') : '';
  const vin = c.vin ? ('<br><span style="color:#9aa6b2">VIN: ' + escapeCamText(c.vin) + '</span>') : '';
  const terminalLine = '<br><span style="color:#9aa6b2;font-size:10px">Terminal ID: …' + suffix + '</span>';
  const ageSec = (typeof c.seconds_since_last_gps === 'number') ? c.seconds_since_last_gps : null;
  let ageTxt = '';
  if (ageSec != null) {
    if (ageSec < 60)      ageTxt = 'hace ' + ageSec + 's';
    else if (ageSec < 3600) ageTxt = 'hace ' + Math.round(ageSec/60) + ' min';
    else                   ageTxt = 'hace ' + Math.round(ageSec/3600) + ' h';
  }
  const stale = ageSec != null && ageSec > 300;
  const hasAlarm = c.alarm_flag && c.alarm_flag !== 0;
  let stateBadge;
  if (hasAlarm)      stateBadge = '<br><span style="color:#FF1744;font-weight:700">⚠ Alerta activa (flag 0x' + Number(c.alarm_flag).toString(16).toUpperCase() + ')</span>';
  else if (stale)    stateBadge = '<br><span style="color:#FF9800;font-weight:700">📡 Sin señal GPS · ' + ageTxt + '</span>';
  else               stateBadge = '<br><span style="color:#FF6B35;font-weight:700">● Transmitiendo</span>';
  const kmh = (typeof c.speed_kmh === 'number') ? '<br>Velocidad: ' + Math.round(c.speed_kmh) + ' km/h' : '';
  const srcBadge = '<span style="display:inline-block;background:#FF6B3522;color:#FF6B35;border:1px solid #FF6B3566;border-radius:8px;padding:1px 6px;font-size:10px;margin-left:6px;vertical-align:middle">Cámara DVR</span>';
  return '<b>' + name + '</b>' + srcBadge + placa + terminalLine + driver + vin + kmh + stateBadge +
    (ageTxt && !stale ? '<br><span style="color:#9aa6b2;font-size:10px">último GPS ' + ageTxt + '</span>' : '');
}
function paintCams(nowMs) {
  const currentIds = {};
  camData.forEach(function(c) {
    const key = String(c.terminal_id);
    currentIds[key] = true;
    const ageSec = (typeof c.seconds_since_last_gps === 'number') ? c.seconds_since_last_gps : null;
    const stale    = ageSec != null && ageSec > 300;
    const hasAlarm = c.alarm_flag && c.alarm_flag !== 0;
    if (camLayers[key]) {
      const mk = camLayers[key];
      const cur = mk.getLatLng();
      const dx = c.lat - cur.lat, dy = c.lng - cur.lng;
      const distApproxM = Math.hypot(dx*111000, dy*111000*Math.cos(cur.lat*Math.PI/180));
      if (distApproxM > 150 || stale) {
        if (mk._animRaf) cancelAnimationFrame(mk._animRaf);
        mk._animRaf = null;
        mk.setLatLng([c.lat, c.lng]);
      } else if (distApproxM > 0.5) {
        if (mk._animRaf) cancelAnimationFrame(mk._animRaf);
        const fromLat = cur.lat, fromLng = cur.lng;
        const toLat = c.lat, toLng = c.lng;
        const t0 = performance.now();
        const ANIM_MS = 1500;
        function stepCam(now){
          const t = Math.min(1,(now-t0)/ANIM_MS);
          const e = t<0.5?2*t*t:1-Math.pow(-2*t+2,2)/2;
          mk.setLatLng([fromLat+(toLat-fromLat)*e, fromLng+(toLng-fromLng)*e]);
          if (t<1) mk._animRaf = requestAnimationFrame(stepCam);
          else mk._animRaf = null;
        }
        mk._animRaf = requestAnimationFrame(stepCam);
      }
      mk.setIcon(buildCamIcon(hasAlarm, stale));
      mk.setPopupContent(buildCamPopup(c, nowMs));
      if (mk.getTooltip()) mk.setTooltipContent(escapeCamText((c.alias || "DVR") + " · " + (c.vehicle_plate || c.placa || "Sin placa") + " · …" + (c.terminal_suffix || String(c.terminal_id).slice(-6))));
    } else {
      const tooltip = escapeCamText((c.alias || "DVR") + " · " + (c.vehicle_plate || c.placa || "Sin placa") + " · …" + (c.terminal_suffix || String(c.terminal_id).slice(-6)));
      const mk = L.marker([c.lat, c.lng], { icon: buildCamIcon(hasAlarm, stale) })
        .bindPopup(buildCamPopup(c, nowMs))
        .bindTooltip(tooltip, { direction: 'top', offset: [0, -12] })
        .addTo(mapObj);
      camLayers[key] = mk;
    }
  });
  Object.keys(camLayers).forEach(function(k){
    if (!currentIds[k]) {
      mapObj.removeLayer(camLayers[k]);
      delete camLayers[k];
    }
  });
}
window.addEventListener('message', function(evt){
  const msg = evt && evt.data;
  if (!msg || msg.type !== 'sx_cams_update') return;
  if (Array.isArray(msg.data)) camData = msg.data;
  try { paintCams(Date.now()); } catch(e){}
});
if (data.length > 1 && !__restoredView) {
  mapObj.fitBounds(data.map(function(p){ return [p.lat, p.lng]; }), { padding:[40,40] });
} else if (data.length === 1 && !__restoredView) {
  // Iter 78 (follow-up) — Si arranca con 1 solo marker, centramos en él
  // con un zoom "útil" (14 es un buen compromiso para cuadra/vecindario).
  mapObj.setView([data[0].lat, data[0].lng], 14);
}
// Iter 78 (follow-up) — Conteo previo de markers para decidir cuándo
// auto-centrar en siguientes updates. Reglas:
//   - prev=0 y nuevo>=1          → centrar (fitBounds o setView).
//   - prev>1 y nuevo===1         → centrar en el único sin cambiar zoom
//                                   (operador lo decide después si se aleja).
//   - cualquier otro cambio      → NO tocar vista (respetar operador).
let __prevCount = data.length;
setInterval(function() { paintAll(Date.now()); }, 30000);

// Iter 78 (follow-up) — Canal de actualización en vivo.
// Cada vez que /gps/active trae un ping nuevo, el host hace
// postMessage({type:'sx_gps_update', data:[...]}). Repinta los
// markers (con animación de 1.5 s heredada) sin re-crear el iframe
// → zoom/pan del operador se preserva y el movimiento parece "en vivo".
window.addEventListener('message', function(evt) {
  const msg = evt && evt.data;
  if (!msg || msg.type !== 'sx_gps_update') return;
  const prevCount = __prevCount;
  if (Array.isArray(msg.data)) {
    data = msg.data;
    __prevCount = msg.data.length;
  }
  if (msg.focus !== undefined) window.__sx_focus = msg.focus;

  // Iter 78 (follow-up) — Auto-centrado al llegar un update.
  // Solo recentrar si el operador NO está manipulando manualmente el
  // mapa (follow_paused es false por default; se setea a true al drag
  // o zoom del operador).
  try {
    if (!window.__sx_focus && !window.__sx_follow_paused) {
      const n = data.length;
      // Si llega el PRIMER marker (prevCount 0 → n>=1) → centrar.
      if (prevCount === 0 && n >= 1) {
        if (n === 1) {
          mapObj.setView([data[0].lat, data[0].lng], Math.max(mapObj.getZoom(), 14));
        } else {
          mapObj.fitBounds(data.map(function(p){ return [p.lat,p.lng]; }), { padding:[40,40] });
        }
      }
      // Si pasó de varios a UNO → centrar en ese sin cambiar zoom.
      else if (prevCount > 1 && n === 1) {
        mapObj.panTo([data[0].lat, data[0].lng], { animate: true, duration: 0.6 });
      }
    }
  } catch(e){}

  try { paintAll(Date.now()); } catch(e){}
});
// Iter 78 (follow-up) — Si el operador mueve o zoomea el mapa, suspendemos
// el auto-centrado hasta que lo reactive (toca "Centrar" o selecciona
// de nuevo al guardia). Evita pelear con el gesto del operador.
window.__sx_follow_paused = false;
mapObj.on('dragstart zoomstart', function(){ window.__sx_follow_paused = true; });
window.addEventListener('message', function(evt) {
  const msg = evt && evt.data;
  if (msg && msg.type === 'sx_gps_recenter') window.__sx_follow_paused = false;
});
</script></body></html>`;

  // Iter 78 (follow-up) — Ref al iframe para empujar actualizaciones
  // de posiciones por postMessage sin re-crear el map. El html inicial
  // se congela en el primer render (con `JSON.stringify(points)`); todas
  // las actualizaciones siguientes viajan por el canal 'sx_gps_update'.
  // Usamos un useMemo para que el html se compute UNA sola vez y el
  // iframe no remonte; `points` posteriores solo disparan el effect de
  // postMessage.
  const iframeRef = React.useRef<any>(null);
  const htmlInitial = React.useMemo(() => html, []); // eslint-disable-line react-hooks/exhaustive-deps

  React.useEffect(() => {
    try {
      const w = iframeRef.current?.contentWindow;
      if (w && typeof w.postMessage === "function") {
        w.postMessage(
          { type: "sx_gps_update", data: points, focus: focusCode ?? null },
          "*",
        );
      }
    } catch {}
  }, [points, focusCode]);

  // AVS IA — Empujamos cámaras por postMessage. El iframe queda intacto
  // (no se recrea) y las cámaras aparecen/se mueven como marcadores
  // distintos junto a los guardias.
  const camPoints = React.useMemo(
    () =>
      (cameras ?? [])
        .filter((c: any) => typeof c?.lat === "number" && typeof c?.lng === "number")
        .map((c: any) => ({
          terminal_id: String(c.terminal_id ?? ""),
          lat: c.lat,
          lng: c.lng,
          alias: c.alias ?? null,
          placa: c.placa ?? null,
          speed_kmh: typeof c.speed_kmh === "number" ? c.speed_kmh : null,
          alarm_flag: typeof c.alarm_flag === "number" ? c.alarm_flag : 0,
          seconds_since_last_gps:
            typeof c.seconds_since_last_gps === "number" ? c.seconds_since_last_gps : null,
        })),
    [cameras],
  );
  React.useEffect(() => {
    try {
      const w = iframeRef.current?.contentWindow;
      if (w && typeof w.postMessage === "function") {
        w.postMessage({ type: "sx_cams_update", data: camPoints }, "*");
      }
    } catch {}
  }, [camPoints]);

  // Iter 78 (follow-up) — Al cambiar el guardia a seguir, levantamos la
  // pausa del follow (por si el operador había arrastrado antes) y
  // forzamos un recentrado inmediato con el próximo paintAll.
  React.useEffect(() => {
    if (!focusCode) return;
    try {
      const w = iframeRef.current?.contentWindow;
      if (w && typeof w.postMessage === "function") {
        w.postMessage({ type: "sx_gps_recenter" }, "*");
      }
    } catch {}
  }, [focusCode]);

  return (
    <iframe
      ref={iframeRef}
      // Iter 78 (follow-up) — key estable: el iframe NO se recrea cuando
      // cambian los pings. Las actualizaciones viajan por postMessage.
      // Antes `key={points.map(...).sort().join("|")}` recreaba el iframe
      // al entrar/salir guardias y provocaba parpadeo + pérdida del zoom.
      key="sx-gps-map"
      // @ts-ignore
      srcDoc={htmlInitial}
      style={{
        width: "100%",
        height: 360,
        border: "1px solid " + colors.surface.border,
        borderRadius: 8,
      }}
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
    try {
      localStorage.setItem(MUTE_STORAGE_KEY, JSON.stringify(Array.from(mutedIds)));
    } catch {}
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
    (x) => x.estado === "activa" && !mutedIds.has(x.id)
  ).length;

  useEffect(() => {
    setMutedIds((prev) => {
      if (prev.size === 0) return prev;
      const activeIds = new Set(items.filter((x) => x.estado === "activa").map((x) => x.id));
      let changed = false;
      const next = new Set<string>();
      prev.forEach((id) => {
        if (activeIds.has(id)) next.add(id);
        else changed = true;
      });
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

  const cerrar = async (id: string, comentario: string) => {
    const r = await api.cerrarPanico(id, comentario);
    if (!r.ok) throw new Error(r.error || "No se pudo cerrar la alerta");
    await load();
  };

  // Iter 78 (follow-up) — Modal de cierre con comentario obligatorio.
  // El `closingAlert` guarda la alerta que el operador tocó "Cerrar";
  // cuando confirma, se llama a `cerrar(id, comentario)`; en éxito se
  // limpia y se refresca.
  const [closingAlert, setClosingAlert] = useState<any | null>(null);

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
          <Text style={styles.alertBannerText}>
            {activeCount} alerta(s) activa(s) requieren atención inmediata
          </Text>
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
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: spacing.sm,
                  marginBottom: 4,
                }}
              >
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
                  {a.oficial_nombre || "Oficial"}{" "}
                  {a.oficial_codigo ? `· #${a.oficial_codigo}` : ""}
                </Text>
                <View style={{ flex: 1 }} />
                <Text
                  style={[
                    styles.alertEstado,
                    { color: a.estado === "activa" ? colors.tactical.panic : colors.text.secondary },
                  ]}
                >
                  {a.estado.toUpperCase()}
                </Text>
              </View>
              <Text style={styles.alertMeta}>
                {formatDateTime(a.created_at, tz)}
                {a.lat && a.lng
                  ? ` · ${Number(a.lat).toFixed(5)}, ${Number(a.lng).toFixed(5)}`
                  : " · sin GPS"}
              </Text>
              {a.atendida_at && (
                <Text style={styles.alertMeta}>
                  Atendida: {formatDateTime(a.atendida_at, tz)}
                </Text>
              )}
              {a.cerrada_at && (
                <Text style={styles.alertMeta}>
                  Cerrada: {formatDateTime(a.cerrada_at, tz)}
                </Text>
              )}
              {a.estado !== "cerrada" && (
                <View style={{ flexDirection: "row", gap: spacing.sm, marginTop: spacing.sm }}>
                  {a.estado === "activa" && (
                    <TouchableOpacity
                      onPress={() => atender(a.id)}
                      style={styles.btnWarn}
                      testID={`atender-${a.id}`}
                    >
                      <CheckCircle2 size={16} color={colors.bg.obsidian} />
                      <Text style={styles.btnWarnText}>Atender</Text>
                    </TouchableOpacity>
                  )}
                  <TouchableOpacity
                    onPress={() => setClosingAlert(a)}
                    style={styles.btnGhost}
                    testID={`cerrar-${a.id}`}
                  >
                    <XCircle size={16} color={colors.text.secondary} />
                    <Text style={styles.btnGhostText}>Cerrar</Text>
                  </TouchableOpacity>
                  {a.lat && a.lng && isWeb && (
                    <TouchableOpacity
                      onPress={() =>
                        window.open(
                          `https://www.google.com/maps?q=${a.lat},${a.lng}`,
                          "_blank"
                        )
                      }
                      style={styles.btnGhost}
                    >
                      <MapPin size={16} color={colors.tactical.telemetry} />
                      <Text style={[styles.btnGhostText, { color: colors.tactical.telemetry }]}>
                        Ver mapa
                      </Text>
                    </TouchableOpacity>
                  )}
                  {a.estado === "activa" && Platform.OS === "web" && (
                    <TouchableOpacity
                      onPress={() =>
                        setMutedIds((prev) => {
                          const next = new Set(prev);
                          if (next.has(a.id)) next.delete(a.id);
                          else next.add(a.id);
                          return next;
                        })
                      }
                      style={styles.btnGhost}
                      testID={`audio-toggle-${a.id}`}
                      accessibilityLabel={
                        mutedIds.has(a.id) ? "Activar audio" : "Silenciar esta alerta"
                      }
                    >
                      {mutedIds.has(a.id) ? (
                        <>
                          <VolumeX size={16} color={colors.text.muted} />
                          <Text style={[styles.btnGhostText, { color: colors.text.muted }]}>
                            Audio off
                          </Text>
                        </>
                      ) : (
                        <>
                          <Volume2 size={16} color={colors.tactical.panic} />
                          <Text style={[styles.btnGhostText, { color: colors.tactical.panic }]}>
                            Audio on
                          </Text>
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

      <PanicCloseModal
        visible={!!closingAlert}
        alertLabel={
          closingAlert
            ? `${closingAlert.oficial_nombre || closingAlert.oficial_id || "Guardia"} · ${formatDateTime(closingAlert.created_at, tz)}`
            : undefined
        }
        onCancel={() => setClosingAlert(null)}
        onConfirm={async (comentario) => {
          if (!closingAlert) return;
          await cerrar(closingAlert.id, comentario);
          setClosingAlert(null);
        }}
      />
    </View>
  );
}

const styles: any = createThemedStyles(() =>
  StyleSheet.create({
    container: { flex: 1, padding: spacing.md },
    toolbar: {
      flexDirection: "row",
      alignItems: "center",
      gap: spacing.sm,
      marginBottom: spacing.md,
      flexWrap: "wrap",
    },
    title: { ...typography.h3, color: colors.text.primary },
    smallBtn: { padding: spacing.xs, borderRadius: radius.sm },
    empty: { color: colors.text.muted, textAlign: "center", marginTop: 40 },
    mapWrap: { marginBottom: spacing.md },
    followRow: {
      flexDirection: "row",
      alignItems: "center",
      gap: spacing.sm,
      marginBottom: spacing.sm,
    },
    followLabel: {
      color: colors.text.secondary,
      fontSize: 12,
      fontWeight: "600",
    },
    followSelectWrap: { flex: 1, maxWidth: 360 },
    gridScroll: { paddingBottom: spacing.lg },
    grid: {
      flexDirection: "row",
      flexWrap: "wrap",
    },
    guardCard: {
      backgroundColor: colors.surface.card,
      borderWidth: 1,
      borderColor: colors.surface.border,
      borderRadius: radius.md,
      padding: spacing.md,
      minHeight: 100,
      justifyContent: "space-between",
    },
    cardRowTop: { flexDirection: "row", alignItems: "center", gap: spacing.sm },
    cardName: { color: colors.text.primary, fontSize: 14, fontWeight: "700", flex: 1 },
    rolePill: {
      paddingHorizontal: 6,
      paddingVertical: 1,
      borderRadius: 8,
      borderWidth: 1,
    },
    rolePillText: { fontSize: 10, fontWeight: "700", letterSpacing: 0.3 },
    dot: { width: 10, height: 10, borderRadius: 5 },
    cardRowMid: { marginTop: spacing.xs },
    cardMeta: { color: colors.text.secondary, fontSize: 12, fontVariant: ["tabular-nums"] },
    cardMetaMuted: { color: colors.text.muted, fontSize: 11 },
    cardMetaRow: { flexDirection: "row", alignItems: "center", gap: 8, marginTop: 3 },
    cardDeviceModel: {
      color: colors.text.muted,
      fontSize: 10,
      fontWeight: "500",
      marginTop: 4,
      fontVariant: ["tabular-nums"],
    },
    cardConnected: {
      color: colors.tactical.telemetry,
      fontSize: 11,
      fontWeight: "700",
      marginTop: 2,
      fontVariant: ["tabular-nums"],
      letterSpacing: 0.4,
    },
    cardBattery: {
      position: "absolute",
      top: spacing.xs,
      right: spacing.sm,
      color: colors.text.secondary,
      fontSize: 10,
      fontWeight: "600",
    },
    paginator: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "center",
      gap: spacing.md,
      paddingVertical: spacing.sm,
      paddingHorizontal: spacing.md,
    },
    paginatorBtn: {
      paddingHorizontal: spacing.md,
      paddingVertical: 6,
      borderRadius: radius.sm,
      borderWidth: 1,
      borderColor: colors.tactical.telemetry,
      backgroundColor: colors.tactical.telemetry + "15",
    },
    paginatorBtnDisabled: {
      borderColor: colors.surface.border,
      backgroundColor: "transparent",
    },
    paginatorBtnText: {
      color: colors.tactical.telemetry,
      fontSize: 12,
      fontWeight: "700",
      letterSpacing: 0.3,
    },
    paginatorBtnTextDisabled: {
      color: colors.text.muted,
    },
    paginatorCounter: {
      color: colors.text.primary,
      fontSize: 12,
      fontWeight: "700",
      fontVariant: ["tabular-nums"],
      minWidth: 48,
      textAlign: "center",
    },
    filterChip: {
      paddingHorizontal: spacing.sm,
      paddingVertical: 4,
      borderRadius: radius.pill,
      borderWidth: 1,
      borderColor: colors.surface.border,
    },
    filterChipActive: {
      backgroundColor: colors.tactical.telemetry,
      borderColor: colors.tactical.telemetry,
    },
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
  })
);