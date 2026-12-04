/**
 * SentinelX — Pantalla de detalle de alerta de pánico.
 *
 * Iter 59 (Fix) — Antes esta ruta no existía. Al tocar una notificación
 * de pánico, `router.push("/panico/{id}")` caía en "Unmatched Route".
 * Ahora: muestra los datos de la alerta, su estado, ubicación, y permite
 * atender/cerrar si el usuario tiene rol admin/operaciones/monitoreo.
 */
import React, { useEffect, useState, useCallback } from "react";
import {
  View,
  Text,
  StyleSheet,
  ScrollView,
  ActivityIndicator,
  Pressable,
  Platform,
  Linking,
  Alert,
} from "react-native";
import { useLocalSearchParams, useRouter, Stack } from "expo-router";
import { SafeAreaView } from "react-native-safe-area-context";
import { colors } from "@/src/theme";
import { api } from "@/src/api/client";
import { useAuth } from "@/src/context/AuthContext";
import { PanicCloseModal } from "@/src/components/PanicCloseModal";

type PanicAlert = {
  id: string;
  oficial_id?: string;
  empleado_id?: string;
  oficial_nombre?: string;
  oficial_codigo?: string;
  lat: number;
  lng: number;
  accuracy?: number | null;
  estado: "activa" | "atendida" | "cerrada" | string;
  created_at: string;
  atendida_at?: string | null;
  cerrada_at?: string | null;
  // Iter 78 (follow-up) — Comentario redactado al cerrar la alerta.
  comentario_cierre?: string | null;
  atendida_por?: string | null;
  cerrada_por?: string | null;
};

function fmtDate(iso?: string | null): string {
  if (!iso) return "—";
  try {
    const d = new Date(iso);
    return d.toLocaleString("es-CL", {
      day: "2-digit", month: "2-digit", year: "numeric",
      hour: "2-digit", minute: "2-digit", second: "2-digit",
    });
  } catch { return iso; }
}

export default function PanicDetailScreen() {
  const router = useRouter();
  const { user } = useAuth();
  const { id } = useLocalSearchParams<{ id: string }>();
  const [alert, setAlert] = useState<PanicAlert | null>(null);
  const [loading, setLoading] = useState(true);
  const [actionBusy, setActionBusy] = useState<"atender" | "cerrar" | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Iter 78 (follow-up) — Modal de cierre con comentario obligatorio.
  const [showCloseModal, setShowCloseModal] = useState(false);

  const load = useCallback(async () => {
    if (!id) return;
    setLoading(true);
    setError(null);
    try {
      // No hay endpoint GET /panico/{id} directo — usamos la lista y filtramos.
      const res = await api.listPanico();
      if (res.ok) {
        const found = (res.data as PanicAlert[]).find((a) => a.id === id);
        if (found) setAlert(found);
        else setError("Alerta no encontrada o pertenece a otra empresa.");
      } else {
        setError(res.error || "No se pudo cargar la alerta.");
      }
    } catch (e: any) {
      setError(e?.message || "Error desconocido");
    } finally {
      setLoading(false);
    }
  }, [id]);

  useEffect(() => { load(); }, [load]);

  const canManage = user && ["super_admin", "admin_empresa", "monitoreo", "operaciones"].includes(user.role as string);

  const onAtender = async () => {
    if (!alert) return;
    setActionBusy("atender");
    try {
      const res = await api.atenderPanico(alert.id);
      if (res.ok) await load();
      else Alert.alert("Error", res.error || "No se pudo atender.");
    } finally {
      setActionBusy(null);
    }
  };

  const onCerrar = () => {
    // Iter 78 (follow-up) — Abrir modal para que el operador redacte
    // un comentario describiendo lo sucedido y cómo se evacuó. El
    // cierre real se hace desde `handleConfirmClose`.
    if (!alert) return;
    setShowCloseModal(true);
  };

  const handleConfirmClose = async (comentario: string) => {
    if (!alert) return;
    setActionBusy("cerrar");
    try {
      const res = await api.cerrarPanico(alert.id, comentario);
      if (res.ok) {
        setShowCloseModal(false);
        await load();
      } else {
        // Re-lanzamos para que el modal muestre el error server-side
        // (p. ej. "comentario mínimo 10 caracteres").
        throw new Error(res.error || "No se pudo cerrar.");
      }
    } finally {
      setActionBusy(null);
    }
  };

  const openInMaps = () => {
    if (!alert) return;
    const url = Platform.select({
      ios: `maps:0,0?q=${alert.lat},${alert.lng}`,
      android: `geo:0,0?q=${alert.lat},${alert.lng}(Alerta)`,
      default: `https://www.google.com/maps/search/?api=1&query=${alert.lat},${alert.lng}`,
    });
    Linking.openURL(url as string).catch(() => {
      Linking.openURL(`https://www.google.com/maps/search/?api=1&query=${alert.lat},${alert.lng}`);
    });
  };

  const styles = makeStyles(colors);

  if (loading) {
    return (
      <SafeAreaView style={styles.container}>
        <Stack.Screen options={{ title: "Alerta de pánico", headerShown: false }} />
        <View style={styles.center}>
          <ActivityIndicator size="large" color={colors.tactical.panic} />
          <Text style={styles.loadingText}>Cargando alerta…</Text>
        </View>
      </SafeAreaView>
    );
  }

  if (error || !alert) {
    return (
      <SafeAreaView style={styles.container}>
        <Stack.Screen options={{ title: "Alerta de pánico", headerShown: false }} />
        <View style={styles.header}>
          <Pressable onPress={() => router.replace("/dashboard" as any)} style={styles.backBtn}>
            <Text style={styles.backText}>← Volver al dashboard</Text>
          </Pressable>
        </View>
        <View style={styles.center}>
          <Text style={styles.errorIcon}>⚠️</Text>
          <Text style={styles.errorTitle}>Alerta no disponible</Text>
          <Text style={styles.errorMsg}>{error || "No se encontró información."}</Text>
        </View>
      </SafeAreaView>
    );
  }

  const estadoColor =
    alert.estado === "activa" ? colors.tactical.panic :
    alert.estado === "atendida" ? "#f59e0b" :
    "#10b981";

  return (
    <SafeAreaView style={styles.container}>
      <Stack.Screen options={{ title: "Alerta de pánico", headerShown: false }} />
      <View style={styles.header}>
        <Pressable onPress={() => router.replace("/dashboard" as any)} style={styles.backBtn}>
          <Text style={styles.backText}>← Dashboard</Text>
        </Pressable>
        <View style={[styles.estadoBadge, { backgroundColor: estadoColor }]}>
          <Text style={styles.estadoText}>{alert.estado.toUpperCase()}</Text>
        </View>
      </View>

      <ScrollView style={styles.body} contentContainerStyle={{ paddingBottom: 40 }}>
        <View style={styles.titleRow}>
          <Text style={styles.titleIcon}>🚨</Text>
          <Text style={styles.title}>Alerta de pánico</Text>
        </View>

        <View style={styles.card}>
          <Text style={styles.cardLabel}>Oficial</Text>
          <Text style={styles.cardValue}>
            {alert.oficial_nombre || "—"}
            {alert.oficial_codigo ? `  ·  #${alert.oficial_codigo}` : ""}
          </Text>
        </View>

        <View style={styles.card}>
          <Text style={styles.cardLabel}>Ubicación</Text>
          <Text style={styles.cardValue}>
            {alert.lat.toFixed(6)}, {alert.lng.toFixed(6)}
          </Text>
          {alert.accuracy != null && (
            <Text style={styles.cardSub}>Precisión ±{Math.round(alert.accuracy)}m</Text>
          )}
          <Pressable onPress={openInMaps} style={styles.mapBtn}>
            <Text style={styles.mapBtnText}>📍 Abrir en mapa</Text>
          </Pressable>
        </View>

        <View style={styles.card}>
          <Text style={styles.cardLabel}>Línea de tiempo</Text>
          <Text style={styles.timelineRow}>
            <Text style={styles.timelineDot}>🔴 </Text>
            <Text style={styles.timelineLabel}>Disparada: </Text>
            <Text style={styles.timelineValue}>{fmtDate(alert.created_at)}</Text>
          </Text>
          {alert.atendida_at && (
            <Text style={styles.timelineRow}>
              <Text style={styles.timelineDot}>🟡 </Text>
              <Text style={styles.timelineLabel}>Atendida: </Text>
              <Text style={styles.timelineValue}>{fmtDate(alert.atendida_at)}</Text>
            </Text>
          )}
          {alert.cerrada_at && (
            <Text style={styles.timelineRow}>
              <Text style={styles.timelineDot}>🟢 </Text>
              <Text style={styles.timelineLabel}>Cerrada: </Text>
              <Text style={styles.timelineValue}>{fmtDate(alert.cerrada_at)}</Text>
            </Text>
          )}
        </View>

        {/* Iter 78 (follow-up) — Comentario de cierre (lo redactado por
            el operador al cerrar la alerta). Solo visible cuando la
            alerta está cerrada y tiene texto. */}
        {alert.estado === "cerrada" && (alert as any).comentario_cierre ? (
          <View style={styles.section}>
            <Text style={styles.sectionTitle}>Reporte de cierre</Text>
            <Text style={styles.reportText}>
              {(alert as any).comentario_cierre}
            </Text>
          </View>
        ) : null}

        {canManage && alert.estado !== "cerrada" && (
          <View style={styles.actionsRow}>
            {alert.estado === "activa" && (
              <Pressable
                onPress={onAtender}
                disabled={actionBusy != null}
                style={[styles.actionBtn, styles.actionAtender, actionBusy && styles.actionBtnBusy]}
              >
                {actionBusy === "atender"
                  ? <ActivityIndicator color="#fff" />
                  : <Text style={styles.actionBtnText}>✅ Marcar atendida</Text>}
              </Pressable>
            )}
            <Pressable
              onPress={onCerrar}
              disabled={actionBusy != null}
              style={[styles.actionBtn, styles.actionCerrar, actionBusy && styles.actionBtnBusy]}
            >
              {actionBusy === "cerrar"
                ? <ActivityIndicator color="#fff" />
                : <Text style={styles.actionBtnText}>🏁 Cerrar alerta</Text>}
            </Pressable>
          </View>
        )}
      </ScrollView>
      <PanicCloseModal
        visible={showCloseModal}
        alertLabel={alert ? `Alerta #${alert.id.slice(0, 8)}` : undefined}
        onCancel={() => setShowCloseModal(false)}
        onConfirm={handleConfirmClose}
      />
    </SafeAreaView>
  );
}

function makeStyles(colors: any) {
  return StyleSheet.create({
    container: { flex: 1, backgroundColor: colors.bg.primary },
    center: { flex: 1, justifyContent: "center", alignItems: "center", padding: 24 },
    loadingText: { marginTop: 12, color: colors.text.secondary, fontSize: 14 },
    header: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      paddingHorizontal: 16,
      paddingVertical: 12,
      borderBottomWidth: 1,
      borderBottomColor: colors.surface.border,
    },
    backBtn: { padding: 8 },
    backText: { color: colors.accent.primary, fontSize: 15, fontWeight: "600" },
    estadoBadge: { paddingHorizontal: 12, paddingVertical: 6, borderRadius: 999 },
    estadoText: { color: "#fff", fontSize: 11, fontWeight: "700", letterSpacing: 0.5 },
    body: { flex: 1, padding: 16 },
    titleRow: { flexDirection: "row", alignItems: "center", marginBottom: 16 },
    titleIcon: { fontSize: 32, marginRight: 12 },
    title: { fontSize: 24, fontWeight: "700", color: colors.text.primary },
    card: {
      backgroundColor: colors.bg.secondary,
      borderRadius: 12,
      padding: 16,
      marginBottom: 12,
      borderWidth: 1,
      borderColor: colors.surface.border,
    },
    cardLabel: {
      fontSize: 11,
      fontWeight: "700",
      color: colors.text.secondary,
      letterSpacing: 0.5,
      marginBottom: 6,
      textTransform: "uppercase",
    },
    cardValue: { fontSize: 16, color: colors.text.primary, fontWeight: "500" },
    cardSub: { fontSize: 13, color: colors.text.secondary, marginTop: 4 },
    mapBtn: {
      marginTop: 12,
      paddingVertical: 10,
      paddingHorizontal: 14,
      backgroundColor: colors.accent.primary,
      borderRadius: 8,
      alignSelf: "flex-start",
    },
    mapBtnText: { color: colors.bg.primary, fontWeight: "700", fontSize: 13 },
    timelineRow: { fontSize: 14, marginVertical: 4, lineHeight: 22 },
    timelineDot: { fontSize: 12 },
    timelineLabel: { color: colors.text.secondary, fontWeight: "600" },
    timelineValue: { color: colors.text.primary },
    actionsRow: { marginTop: 16, gap: 10 },
    actionBtn: {
      paddingVertical: 14,
      paddingHorizontal: 20,
      borderRadius: 10,
      alignItems: "center",
      justifyContent: "center",
    },
    actionAtender: { backgroundColor: "#f59e0b" },
    actionCerrar: { backgroundColor: "#10b981" },
    actionBtnBusy: { opacity: 0.6 },
    actionBtnText: { color: "#fff", fontSize: 15, fontWeight: "700" },
    section: {
      marginTop: 16,
      padding: 14,
      backgroundColor: colors.surface.card,
      borderRadius: 10,
      borderWidth: 1,
      borderColor: colors.surface.border,
    },
    sectionTitle: {
      fontSize: 12,
      fontWeight: "700",
      color: colors.text.secondary,
      letterSpacing: 0.5,
      textTransform: "uppercase",
      marginBottom: 8,
    },
    reportText: { fontSize: 14, color: colors.text.primary, lineHeight: 20 },
    errorIcon: { fontSize: 48, marginBottom: 12 },
    errorTitle: { fontSize: 20, fontWeight: "700", color: colors.text.primary, marginBottom: 8 },
    errorMsg: { fontSize: 14, color: colors.text.secondary, textAlign: "center" },
  });
}
