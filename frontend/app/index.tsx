/**
 * Sentinel X — Splash + auto-routing.
 * - Loading: shows splash
 * - No user, no tenant: -> /tenant-access
 * - No user, tenant cached: -> /login
 * - User logged in: -> /dashboard
 */
import React, { useEffect } from "react";
import { View, Text, StyleSheet, Image, ActivityIndicator } from "react-native";
import { useRouter } from "expo-router";
import { ShieldCheck } from "lucide-react-native";
import { useAuth } from "@/src/context/AuthContext";
import { colors, spacing, typography, media } from "@/src/theme";

export default function Index() {
  const router = useRouter();
  const { user, empresa, loading } = useAuth();

  useEffect(() => {
    if (loading) return;
    if (user) {
      router.replace("/dashboard");
    } else if (empresa) {
      router.replace("/login");
    } else {
      router.replace("/tenant-access");
    }
  }, [loading, user, empresa, router]);

  return (
    <View style={styles.container} testID="splash-screen">
      <Image source={{ uri: media.splashBg }} style={styles.bg} />
      <View style={styles.overlay} />
      <View style={styles.content}>
        <ShieldCheck size={64} color={colors.tactical.telemetry} strokeWidth={1.5} />
        <Text style={styles.title}>SENTINEL X</Text>
        <Text style={styles.subtitle}>OPERACIONES DE SEGURIDAD</Text>
        <ActivityIndicator color={colors.tactical.telemetry} style={{ marginTop: spacing.xl }} />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.bg.obsidian, justifyContent: "center", alignItems: "center" },
  bg: { ...StyleSheet.absoluteFillObject, opacity: 0.4 },
  overlay: { ...StyleSheet.absoluteFillObject, backgroundColor: "rgba(0,0,0,0.6)" },
  content: { alignItems: "center", justifyContent: "center" },
  title: { ...typography.h1, color: colors.text.primary, marginTop: spacing.md, letterSpacing: 6 },
  subtitle: { ...typography.small, color: colors.text.secondary, letterSpacing: 4, marginTop: spacing.xs },
});
