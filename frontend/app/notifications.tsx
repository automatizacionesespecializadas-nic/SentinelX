/**
 * app/notifications.tsx — Iter 58
 * Feed de notificaciones del usuario.
 */
import React, { useCallback, useEffect, useState } from "react";
import {
  View, Text, StyleSheet, FlatList, TouchableOpacity, RefreshControl,
  ActivityIndicator, SafeAreaView, Platform, StatusBar as RNStatusBar,
} from "react-native";
import { useRouter, Stack } from "expo-router";
import {
  Bell, ChevronLeft, Check, CheckCheck, AlertTriangle,
  AlertCircle, Info, Clock, FileWarning,
} from "lucide-react-native";
import { notificationsApi, Notification, TIPO_LABELS } from "@/src/api/notifications";
import { useTheme } from "@/src/context/ThemeContext";

function formatTime(iso?: string | null) {
  if (!iso) return "";
  const d = new Date(iso);
  const now = new Date();
  const diffMs = now.getTime() - d.getTime();
  const diffMin = Math.floor(diffMs / 60000);
  if (diffMin < 1) return "ahora";
  if (diffMin < 60) return `hace ${diffMin} min`;
  const diffH = Math.floor(diffMin / 60);
  if (diffH < 24) return `hace ${diffH} h`;
  const diffD = Math.floor(diffH / 24);
  if (diffD < 7) return `hace ${diffD} d`;
  return d.toLocaleDateString();
}

function iconForTipo(tipo: string, severity: string, color: string) {
  const size = 20;
  if (tipo === "panico") return <AlertCircle size={size} color={color} />;
  if (tipo.startsWith("venc_")) return <Clock size={size} color={color} />;
  if (tipo === "rondin_vencido") return <FileWarning size={size} color={color} />;
  if (tipo === "gps_sin_ping") return <AlertTriangle size={size} color={color} />;
  if (tipo === "gps_exceso_velocidad") return <AlertTriangle size={size} color={color} />;
  if (tipo === "incidencia_critica") return <AlertCircle size={size} color={color} />;
  if (tipo.startsWith("turno_")) return <Info size={size} color={color} />;
  return <Bell size={size} color={color} />;
}

export default function NotificationsScreen() {
  const router = useRouter();
  const { colors } = useTheme();
  const [items, setItems] = useState<Notification[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [onlyUnread, setOnlyUnread] = useState(false);

  const load = useCallback(async () => {
    const r = await notificationsApi.list({ limit: 80, only_unread: onlyUnread });
    if (r.ok) setItems(r.data.items);
    setLoading(false);
    setRefreshing(false);
  }, [onlyUnread]);

  useEffect(() => { load(); }, [load]);

  const onRefresh = useCallback(() => {
    setRefreshing(true);
    load();
  }, [load]);

  const handleTap = useCallback(async (n: Notification) => {
    if (!n.read_at) {
      await notificationsApi.markRead(n.id);
      setItems((prev) => prev.map((x) =>
        x.id === n.id ? { ...x, read_at: new Date().toISOString() } : x
      ));
    }
    if (n.action_url) {
      try { router.push(n.action_url as any); } catch { /* invalid route */ }
    }
  }, [router]);

  const handleMarkAllRead = useCallback(async () => {
    await notificationsApi.markAllRead();
    setItems((prev) => prev.map((x) =>
      x.read_at ? x : { ...x, read_at: new Date().toISOString() }
    ));
  }, []);

  const unreadCount = items.filter((n) => !n.read_at).length;

  const severityColor = (sev: string) =>
    sev === "critical" ? colors.tactical.panic :
    sev === "warning" ? "#f59e0b" :
    colors.tactical.telemetry;

  return (
    <SafeAreaView style={[styles.safe, { backgroundColor: colors.bg.charcoal }]}>
      <Stack.Screen options={{ headerShown: false }} />
      {/* Header */}
      <View style={[styles.header, {
        backgroundColor: colors.surface.elevated,
        borderBottomColor: colors.surface.border,
        paddingTop: (Platform.OS === "android" ? (RNStatusBar.currentHeight || 0) : 0) + 8,
      }]}>
        <TouchableOpacity onPress={() => router.back()} hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}>
          <ChevronLeft size={24} color={colors.text.primary} />
        </TouchableOpacity>
        <View style={styles.headerCenter}>
          <Text style={[styles.headerTitle, { color: colors.text.primary }]}>Notificaciones</Text>
          {unreadCount > 0 && (
            <Text style={[styles.headerSub, { color: colors.text.secondary }]}>
              {unreadCount} sin leer
            </Text>
          )}
        </View>
        <TouchableOpacity
          disabled={unreadCount === 0}
          onPress={handleMarkAllRead}
          hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
          style={{ opacity: unreadCount > 0 ? 1 : 0.4 }}
        >
          <CheckCheck size={22} color={colors.tactical.telemetry} />
        </TouchableOpacity>
      </View>

      {/* Filter chip */}
      <View style={styles.chipRow}>
        <TouchableOpacity
          onPress={() => setOnlyUnread(false)}
          style={[styles.chip, !onlyUnread && { backgroundColor: colors.tactical.telemetry + "22", borderColor: colors.tactical.telemetry }]}
        >
          <Text style={{ color: !onlyUnread ? colors.tactical.telemetry : colors.text.secondary, fontSize: 12, fontWeight: "600" }}>
            Todas
          </Text>
        </TouchableOpacity>
        <TouchableOpacity
          onPress={() => setOnlyUnread(true)}
          style={[styles.chip, onlyUnread && { backgroundColor: colors.tactical.telemetry + "22", borderColor: colors.tactical.telemetry }]}
        >
          <Text style={{ color: onlyUnread ? colors.tactical.telemetry : colors.text.secondary, fontSize: 12, fontWeight: "600" }}>
            Solo no leídas
          </Text>
        </TouchableOpacity>
      </View>

      {loading ? (
        <View style={styles.loading}>
          <ActivityIndicator color={colors.tactical.telemetry} />
        </View>
      ) : items.length === 0 ? (
        <View style={styles.empty}>
          <Bell size={48} color={colors.text.tertiary} />
          <Text style={[styles.emptyText, { color: colors.text.secondary }]}>
            {onlyUnread ? "No tienes notificaciones sin leer" : "No hay notificaciones aún"}
          </Text>
        </View>
      ) : (
        <FlatList
          data={items}
          keyExtractor={(it) => it.id}
          refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={colors.tactical.telemetry} />}
          contentContainerStyle={{ paddingBottom: 40 }}
          renderItem={({ item }) => {
            const sColor = severityColor(item.severity);
            const label = TIPO_LABELS[item.tipo]?.label || item.tipo;
            return (
              <TouchableOpacity
                onPress={() => handleTap(item)}
                style={[
                  styles.card,
                  {
                    backgroundColor: item.read_at ? colors.bg.charcoal : colors.surface.elevated,
                    borderLeftColor: sColor,
                  },
                ]}
              >
                <View style={[styles.iconBox, { backgroundColor: sColor + "22" }]}>
                  {iconForTipo(item.tipo, item.severity, sColor)}
                </View>
                <View style={{ flex: 1 }}>
                  <View style={styles.cardTopRow}>
                    <Text
                      numberOfLines={1}
                      style={[styles.cardTitle, {
                        color: colors.text.primary,
                        fontWeight: item.read_at ? "500" : "700",
                      }]}
                    >
                      {item.title}
                    </Text>
                    {!item.read_at && (
                      <View style={[styles.dotUnread, { backgroundColor: colors.tactical.telemetry }]} />
                    )}
                  </View>
                  <Text
                    numberOfLines={2}
                    style={[styles.cardMsg, { color: colors.text.secondary }]}
                  >
                    {item.message}
                  </Text>
                  <View style={styles.cardFootRow}>
                    <Text style={[styles.cardTipo, { color: colors.text.tertiary }]}>
                      {label}
                    </Text>
                    <Text style={[styles.cardTime, { color: colors.text.tertiary }]}>
                      {formatTime(item.created_at)}
                    </Text>
                  </View>
                </View>
              </TouchableOpacity>
            );
          }}
        />
      )}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1 },
  header: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 16,
    paddingBottom: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: 12,
  },
  headerCenter: { flex: 1 },
  headerTitle: { fontSize: 17, fontWeight: "700" },
  headerSub: { fontSize: 12, marginTop: 2 },
  chipRow: { flexDirection: "row", gap: 8, padding: 12 },
  chip: {
    paddingHorizontal: 14, paddingVertical: 6,
    borderRadius: 999,
    borderWidth: 1, borderColor: "rgba(127,127,127,0.3)",
  },
  loading: { flex: 1, alignItems: "center", justifyContent: "center" },
  empty: { flex: 1, alignItems: "center", justifyContent: "center", gap: 12 },
  emptyText: { fontSize: 14 },
  card: {
    flexDirection: "row",
    padding: 14,
    marginHorizontal: 12,
    marginBottom: 8,
    borderRadius: 10,
    borderLeftWidth: 4,
    gap: 12,
    alignItems: "flex-start",
  },
  iconBox: {
    width: 36, height: 36, borderRadius: 18,
    alignItems: "center", justifyContent: "center",
  },
  cardTopRow: {
    flexDirection: "row", alignItems: "center", gap: 8, marginBottom: 2,
  },
  cardTitle: { flex: 1, fontSize: 14 },
  dotUnread: { width: 8, height: 8, borderRadius: 4 },
  cardMsg: { fontSize: 13, lineHeight: 18 },
  cardFootRow: {
    flexDirection: "row", justifyContent: "space-between",
    marginTop: 6,
  },
  cardTipo: { fontSize: 11, fontWeight: "500" },
  cardTime: { fontSize: 11 },
});
