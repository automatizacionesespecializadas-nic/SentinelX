/**
 * SentinelX — Panel de Diagnóstico GPS.
 *
 * Vista de estado del pipeline de GPS (nativo/js/híbrido) accesible desde
 * Ajustes. Permite:
 *   • Ver quién es el owner actual (nativo/hybrid/js)
 *   • Cambiar el owner sobre la marcha (persistido en AsyncStorage)
 *   • Ver salud del servicio nativo (alive, uptime, último ping)
 *   • Ver estadísticas (pings enviados, cola pendiente)
 *   • Reiniciar el servicio de tracking de forma segura
 *   • Ver el último crash JS capturado por crashGuard
 */
import React, { useCallback, useEffect, useState } from "react";
import {
  View,
  Text,
  StyleSheet,
  ScrollView,
  TouchableOpacity,
  Alert,
  ActivityIndicator,
  Platform,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { router } from "expo-router";
import AsyncStorage from "@react-native-async-storage/async-storage";
import {
  getGpsOwner,
  setGpsOwner,
  type GpsOwner,
} from "@/src/gps/gpsOwnerFlag";
import {
  getNativeFgsStatus,
  getLastPingFromNative,
  getNativeStats,
  type NativeFgsStatus,
  type NativeLastPing,
} from "@/src/gps/nativeGpsBridge";
import { getLastJsCrash, clearLastJsCrash } from "@/src/utils/crashGuard";

type PanelState = {
  owner: GpsOwner;
  fgsStatus: NativeFgsStatus;
  lastPing: NativeLastPing | null;
  stats: Record<string, any> | null;
  lastCrash: Record<string, any> | null;
  jsQueueSize: number;
  loading: boolean;
};

const OWNER_LABELS: Record<GpsOwner, { title: string; sub: string; color: string }> = {
  native: {
    title: "Solo Nativo",
    sub: "Kotlin es el único owner del GPS y envía pings. JS no toca GPS.",
    color: "#00B37E",
  },
  hybrid: {
    title: "Híbrido (recomendado)",
    sub: "Kotlin owner de GPS+pings. JS consume ubicaciones para UI.",
    color: "#00538C",
  },
  js: {
    title: "Solo JS",
    sub: "TaskManager JS es owner. Usa esto solo para debugging.",
    color: "#F0A500",
  },
};

function fmtAgo(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms)) return "—";
  if (ms < 1000) return `${ms} ms`;
  if (ms < 60_000) return `${Math.round(ms / 1000)} s`;
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)} min`;
  return `${Math.round(ms / 3_600_000)} h`;
}

function fmtCoord(v: number | null | undefined, digits = 6): string {
  if (v == null || !Number.isFinite(v)) return "—";
  return v.toFixed(digits);
}

function fmtNum(v: number | null | undefined, digits = 2, unit = ""): string {
  if (v == null || !Number.isFinite(v)) return "—";
  return `${v.toFixed(digits)}${unit ? " " + unit : ""}`;
}

async function _readJsQueueSize(): Promise<number> {
  try {
    const raw = await AsyncStorage.getItem("sentinelx_gps_queue");
    if (!raw) return 0;
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.length : 0;
  } catch {
    return 0;
  }
}

export default function GpsDiagnosticsPanel() {
  const insets = useSafeAreaInsets();
  const [state, setState] = useState<PanelState>({
    owner: "hybrid",
    fgsStatus: { alive: false, lastAliveAt: null, ageMs: null, firstPingAt: null },
    lastPing: null,
    stats: null,
    lastCrash: null,
    jsQueueSize: 0,
    loading: true,
  });

  const refresh = useCallback(async () => {
    const [owner, fgsStatus, lastPing, stats, lastCrash, jsQueueSize] = await Promise.all([
      getGpsOwner(),
      getNativeFgsStatus(),
      getLastPingFromNative(),
      getNativeStats(),
      getLastJsCrash(),
      _readJsQueueSize(),
    ]);
    setState({ owner, fgsStatus, lastPing, stats, lastCrash, jsQueueSize, loading: false });
  }, []);

  useEffect(() => {
    refresh();
    const id = setInterval(refresh, 3000);
    return () => clearInterval(id);
  }, [refresh]);

  const onChangeOwner = useCallback(async (next: GpsOwner) => {
    if (Platform.OS !== "android" && next !== "js") {
      Alert.alert("iOS", "En iOS solo hay modo JS por ahora.");
      return;
    }
    if (next === state.owner) return;
    Alert.alert(
      "Cambiar owner de GPS",
      `¿Confirmas cambiar a "${OWNER_LABELS[next].title}"?\n\nEsto solo tendrá pleno efecto tras reiniciar el tracking.`,
      [
        { text: "Cancelar", style: "cancel" },
        {
          text: "Cambiar",
          onPress: async () => {
            await setGpsOwner(next);
            await refresh();
          },
        },
      ],
    );
  }, [state.owner, refresh]);

  const onRestartTracking = useCallback(async () => {
    Alert.alert(
      "Reiniciar servicio de tracking",
      "Se detendrá y volverá a arrancar el GPS. Los pings pendientes se conservan.",
      [
        { text: "Cancelar", style: "cancel" },
        {
          text: "Reiniciar",
          onPress: async () => {
            try {
              const bg = await import("@/src/gps/backgroundTask");
              await bg.stopBackgroundGps();
              await new Promise((r) => setTimeout(r, 800));
              await bg.startBackgroundGps();
              await refresh();
              Alert.alert("Listo", "Tracking reiniciado.");
            } catch (e: any) {
              Alert.alert("Error", e?.message || "No se pudo reiniciar.");
            }
          },
        },
      ],
    );
  }, [refresh]);

  const onClearCrash = useCallback(async () => {
    await clearLastJsCrash();
    await refresh();
  }, [refresh]);

  if (state.loading) {
    return (
      <View style={[styles.container, styles.center]}>
        <ActivityIndicator size="large" />
      </View>
    );
  }

  const ownerMeta = OWNER_LABELS[state.owner];

  return (
    <ScrollView
      style={styles.container}
      contentContainerStyle={{ paddingBottom: 40, paddingTop: insets.top + 12 }}
    >
      {/* HEADER */}
      <View style={styles.headerRow}>
        <TouchableOpacity onPress={() => router.back()} style={styles.backBtn}>
          <Text style={styles.backTxt}>‹ Atrás</Text>
        </TouchableOpacity>
        <Text style={styles.headerTitle}>Diagnóstico GPS</Text>
        <TouchableOpacity onPress={refresh} style={styles.refreshBtn}>
          <Text style={styles.refreshTxt}>↻</Text>
        </TouchableOpacity>
      </View>

      {/* OWNER SELECTOR */}
      <Text style={styles.sectionTitle}>Modo de tracking</Text>
      <View style={styles.card}>
        {(Object.keys(OWNER_LABELS) as GpsOwner[]).map((o) => {
          const meta = OWNER_LABELS[o];
          const active = state.owner === o;
          return (
            <TouchableOpacity
              key={o}
              onPress={() => onChangeOwner(o)}
              style={[styles.ownerRow, active && styles.ownerRowActive]}
            >
              <View style={[styles.dot, { backgroundColor: active ? meta.color : "#333" }]} />
              <View style={{ flex: 1 }}>
                <Text style={[styles.ownerTitle, active && { color: meta.color }]}>
                  {meta.title}
                </Text>
                <Text style={styles.ownerSub}>{meta.sub}</Text>
              </View>
              {active && <Text style={styles.checkMark}>✓</Text>}
            </TouchableOpacity>
          );
        })}
      </View>

      {/* NATIVE SERVICE STATUS */}
      <Text style={styles.sectionTitle}>Servicio nativo (Kotlin)</Text>
      <View style={styles.card}>
        <Row
          label="Estado"
          value={state.fgsStatus.alive ? "✅ Vivo" : "❌ No detectado"}
          valueColor={state.fgsStatus.alive ? "#00B37E" : "#FF5C5C"}
        />
        <Row label="Último heartbeat" value={fmtAgo(state.fgsStatus.ageMs) + " atrás"} />
        <Row
          label="Primer ping"
          value={
            state.fgsStatus.firstPingAt
              ? `${new Date(state.fgsStatus.firstPingAt).toLocaleString()} (${fmtAgo(
                  Date.now() - state.fgsStatus.firstPingAt,
                )} atrás)`
              : "—"
          }
        />
        <Row
          label="Pings enviados OK"
          value={String(state.stats?.pings_sent_total ?? 0)}
        />
        <Row
          label="Pings fallidos"
          value={String(state.stats?.pings_failed_total ?? 0)}
          valueColor={(state.stats?.pings_failed_total ?? 0) > 0 ? "#F0A500" : undefined}
        />
        {/* Iter 70 — Estado de red derivado del último ping. Si el último
            ping tiene sent_ok=false, operamos en modo offline y los
            pings se acumulan en la cola nativa (archivo JSONL en disco).
            Al volver la red, el próximo ping OK dispara flushOfflineBatch. */}
        {state.lastPing != null && (
          <Row
            label="Conectividad al servidor"
            value={state.lastPing.sent_ok
              ? "✅ Enviando en vivo"
              : "📡 Offline — encolando pings"}
            valueColor={state.lastPing.sent_ok ? "#00B37E" : "#F0A500"}
          />
        )}
        {/* Cola nativa (JSONL) — pings capturados pero aún no confirmados
            por el servidor. Se drenan automáticamente en el próximo POST
            exitoso vía /gps/ping/batch. */}
        <Row
          label="Cola nativa (sin enviar)"
          value={String(state.stats?.native_queue_pending ?? 0)}
          valueColor={(state.stats?.native_queue_pending ?? 0) > 0 ? "#F0A500" : undefined}
        />
      </View>

      {/* LAST PING */}
      <Text style={styles.sectionTitle}>
        Último ping (último intento — enviado o no)
      </Text>
      <View style={styles.card}>
        {state.lastPing ? (
          <>
            <Row label="Latitud" value={fmtCoord(state.lastPing.lat)} />
            <Row label="Longitud" value={fmtCoord(state.lastPing.lng)} />
            <Row label="Precisión" value={fmtNum(state.lastPing.precision, 1, "m")} />
            <Row label="Velocidad" value={fmtNum(state.lastPing.velocidad, 2, "m/s")} />
            <Row label="Rumbo" value={fmtNum(state.lastPing.heading, 0, "°")} />
            <Row label="Régimen" value={state.lastPing.regime} />
            <Row label="Provider" value={state.lastPing.provider} />
            <Row
              label="Timestamp"
              value={
                state.lastPing.ts
                  ? new Date(state.lastPing.ts).toLocaleTimeString()
                  : "—"
              }
            />
            <Row
              label="¿Llegó al servidor?"
              value={state.lastPing.sent_ok
                ? "✅ Sí"
                : `❌ No (quedó en cola${
                    state.lastPing.server_status != null && state.lastPing.server_status !== 0
                      ? ` · HTTP ${state.lastPing.server_status}`
                      : " · sin red"
                  })`}
              valueColor={state.lastPing.sent_ok ? "#00B37E" : "#F0A500"}
            />
            <Row
              label="HTTP status"
              value={
                state.lastPing.server_status != null
                  ? String(state.lastPing.server_status)
                  : "—"
              }
            />
            <Row
              label="Mocked?"
              value={state.lastPing.mocked ? "⚠️ Sí" : "No"}
              valueColor={state.lastPing.mocked ? "#F0A500" : undefined}
            />
          </>
        ) : (
          <Text style={styles.emptyTxt}>Sin pings registrados aún.</Text>
        )}
      </View>

      {/* QUEUE (JS — bitácora/incidencias/rondines) */}
      <Text style={styles.sectionTitle}>Cola JS (bitácora, incidencias)</Text>
      <View style={styles.card}>
        <Row label="Operaciones pendientes" value={String(state.jsQueueSize)} />
        <Text style={[styles.emptyTxt, { marginTop: 4, fontSize: 11 }]}>
          Esta cola es para bitácora/incidencias offline — NO son pings GPS.
          Los pings GPS pendientes aparecen arriba como "Cola nativa".
        </Text>
      </View>

      {/* ACTIONS */}
      <TouchableOpacity style={styles.primaryBtn} onPress={onRestartTracking}>
        <Text style={styles.primaryBtnTxt}>Reiniciar servicio de tracking</Text>
      </TouchableOpacity>

      {/* LAST JS CRASH */}
      <Text style={styles.sectionTitle}>Último crash JS capturado</Text>
      <View style={styles.card}>
        {state.lastCrash ? (
          <>
            <Row label="Cuándo" value={new Date(state.lastCrash.ts).toLocaleString()} />
            <Row label="Tipo" value={String(state.lastCrash.name || "—")} />
            <Row label="Fatal" value={state.lastCrash.isFatal ? "⚠️ Sí" : "No"} />
            <View style={{ marginTop: 8 }}>
              <Text style={styles.crashLabel}>Mensaje</Text>
              <Text style={styles.crashMsg}>{String(state.lastCrash.message || "—")}</Text>
            </View>
            {state.lastCrash.stack && (
              <View style={{ marginTop: 8 }}>
                <Text style={styles.crashLabel}>Stack (primeros 800 chars)</Text>
                <Text style={styles.crashStack}>
                  {String(state.lastCrash.stack).slice(0, 800)}
                </Text>
              </View>
            )}
            <TouchableOpacity style={styles.secondaryBtn} onPress={onClearCrash}>
              <Text style={styles.secondaryBtnTxt}>Limpiar registro</Text>
            </TouchableOpacity>
          </>
        ) : (
          <Text style={styles.emptyTxt}>Sin crashes registrados. ✅</Text>
        )}
      </View>

      <Text style={styles.footer}>
        SentinelX Diagnóstico · Actualiza cada 3 s · Plataforma {Platform.OS}
      </Text>
    </ScrollView>
  );
}

function Row({
  label,
  value,
  valueColor,
}: {
  label: string;
  value: string;
  valueColor?: string;
}) {
  return (
    <View style={styles.row}>
      <Text style={styles.rowLabel}>{label}</Text>
      <Text style={[styles.rowValue, valueColor ? { color: valueColor } : null]}>
        {value}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: "#050505" },
  center: { justifyContent: "center", alignItems: "center" },
  headerRow: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderBottomWidth: 1,
    borderBottomColor: "#1a1a1a",
    marginBottom: 8,
  },
  backBtn: { paddingRight: 12, paddingVertical: 4 },
  backTxt: { color: "#00B37E", fontSize: 15, fontWeight: "600" },
  headerTitle: { flex: 1, color: "#FFF", fontSize: 18, fontWeight: "700" },
  refreshBtn: { padding: 6 },
  refreshTxt: { color: "#00B37E", fontSize: 20, fontWeight: "700" },
  sectionTitle: {
    color: "#888",
    fontSize: 11,
    fontWeight: "600",
    textTransform: "uppercase",
    letterSpacing: 1,
    paddingHorizontal: 16,
    marginTop: 20,
    marginBottom: 8,
  },
  card: {
    backgroundColor: "#0F0F0F",
    marginHorizontal: 12,
    borderRadius: 10,
    padding: 12,
    borderWidth: 1,
    borderColor: "#1a1a1a",
  },
  ownerRow: {
    flexDirection: "row",
    alignItems: "center",
    paddingVertical: 10,
    paddingHorizontal: 8,
    borderRadius: 8,
  },
  ownerRowActive: { backgroundColor: "#141414" },
  dot: { width: 10, height: 10, borderRadius: 5, marginRight: 10 },
  ownerTitle: { color: "#FFF", fontSize: 14, fontWeight: "600" },
  ownerSub: { color: "#888", fontSize: 11, marginTop: 2 },
  checkMark: { color: "#00B37E", fontSize: 18, fontWeight: "800", marginLeft: 8 },
  row: {
    flexDirection: "row",
    justifyContent: "space-between",
    paddingVertical: 6,
  },
  rowLabel: { color: "#888", fontSize: 13 },
  rowValue: { color: "#EEE", fontSize: 13, fontWeight: "600", maxWidth: "60%", textAlign: "right" },
  emptyTxt: { color: "#666", fontSize: 13, fontStyle: "italic", textAlign: "center", paddingVertical: 12 },
  primaryBtn: {
    marginHorizontal: 12,
    marginTop: 20,
    backgroundColor: "#00538C",
    paddingVertical: 12,
    borderRadius: 10,
    alignItems: "center",
  },
  primaryBtnTxt: { color: "#FFF", fontSize: 14, fontWeight: "700" },
  secondaryBtn: {
    marginTop: 12,
    backgroundColor: "#1a1a1a",
    paddingVertical: 10,
    borderRadius: 8,
    alignItems: "center",
  },
  secondaryBtnTxt: { color: "#AAA", fontSize: 12, fontWeight: "600" },
  crashLabel: { color: "#666", fontSize: 10, textTransform: "uppercase", letterSpacing: 1 },
  crashMsg: { color: "#FF5C5C", fontSize: 12, marginTop: 4 },
  crashStack: { color: "#888", fontSize: 10, marginTop: 4, fontFamily: "monospace" },
  footer: {
    color: "#444",
    fontSize: 10,
    textAlign: "center",
    marginTop: 30,
    paddingHorizontal: 20,
  },
});
