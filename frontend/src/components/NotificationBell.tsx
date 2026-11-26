/**
 * NotificationBell.tsx — Iter 58
 * Campana con badge de no-leídos. Poll cada 30s mientras está visible.
 * Tap → abre /notifications.
 */
import React, { useEffect, useRef, useState, useCallback } from "react";
import { View, Text, StyleSheet, TouchableOpacity, AppState } from "react-native";
import { Bell } from "lucide-react-native";
import { useRouter } from "expo-router";
import { notificationsApi } from "@/src/api/notifications";
import { useTheme } from "@/src/context/ThemeContext";

type Props = {
  size?: number;
  color?: string;
  pollIntervalMs?: number;
};

export function NotificationBell({ size = 22, color, pollIntervalMs = 30000 }: Props) {
  const router = useRouter();
  const { colors } = useTheme();
  const [unread, setUnread] = useState(0);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const refresh = useCallback(async () => {
    try {
      const r = await notificationsApi.unreadCount();
      if (r.ok) setUnread(r.data.unread || 0);
    } catch {
      // silent
    }
  }, []);

  useEffect(() => {
    refresh();
    timerRef.current = setInterval(refresh, pollIntervalMs);
    const sub = AppState.addEventListener("change", (s) => {
      if (s === "active") refresh();
    });
    return () => {
      if (timerRef.current) clearInterval(timerRef.current);
      sub.remove();
    };
  }, [refresh, pollIntervalMs]);

  const effectiveColor = color || colors.text.secondary;
  const badgeBg = colors.tactical.panic || "#ef4444";

  return (
    <TouchableOpacity
      accessibilityRole="button"
      accessibilityLabel="Notificaciones"
      hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
      onPress={() => router.push("/notifications")}
      style={styles.btn}
    >
      <Bell size={size} color={effectiveColor} />
      {unread > 0 && (
        <View style={[styles.badge, { backgroundColor: badgeBg }]}>
          <Text style={styles.badgeText}>{unread > 99 ? "99+" : String(unread)}</Text>
        </View>
      )}
    </TouchableOpacity>
  );
}

const styles = StyleSheet.create({
  btn: { padding: 6, position: "relative" },
  badge: {
    position: "absolute",
    top: 0,
    right: 0,
    minWidth: 18,
    height: 18,
    borderRadius: 9,
    paddingHorizontal: 4,
    alignItems: "center",
    justifyContent: "center",
  },
  badgeText: { color: "#fff", fontSize: 10, fontWeight: "700" },
});
