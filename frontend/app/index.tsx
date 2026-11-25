/**
 * Sentinel X — Splash + auto-routing.
 * - Loading: shows splash
 * - No user, no tenant: -> /tenant-access
 * - No user, tenant cached: -> /login
 * - User logged in: -> /dashboard
 */
import React, { useEffect } from "react";
import { View, Text, StyleSheet, Image, ActivityIndicator } from "react-native";
import { useRouter, Redirect } from "expo-router";
import { ShieldCheck } from "lucide-react-native";
import { useAuth } from "@/src/context/AuthContext";
import { colors, spacing, typography, media } from "@/src/theme";
import { createThemedStyles } from "@/src/utils/themedStyles";

export default function Index() {
  const { user, empresa, loading } = useAuth();

  if (!loading) {
    if (user) return <Redirect href="/dashboard" />;
    if (empresa) return <Redirect href="/login" />;
    return <Redirect href="/tenant-access" />;
  }

  return (
    <View style={styles.container} testID="splash-screen">
      <Image source={{ uri: media.splashBg }} style={styles.bg} />
      <View style={styles.overlay} />
      <View style={styles.content}>
        {empresa?.logo_url ? (
          <Image
            source={{ uri: empresa.logo_url }}
            style={styles.tenantLogo}
            resizeMode="contain"
          />
        ) : (
          <ShieldCheck size={64} color={colors.tactical.telemetry} strokeWidth={1.5} />
        )}
        <Text style={styles.title}>
          {empresa?.nombre ? empresa.nombre.toUpperCase() : "SENTINEL X"}
        </Text>
        <Text style={styles.subtitle}>OPERACIONES DE SEGURIDAD</Text>
        <ActivityIndicator color={colors.tactical.telemetry} style={{ marginTop: spacing.xl }} />
      </View>
    </View>
  );
}

const styles: any = createThemedStyles(() => StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.bg.obsidian, justifyContent: "center", alignItems: "center" },
  bg: { ...(StyleSheet as any).absoluteFillObject, opacity: 0.4 },
  overlay: { ...(StyleSheet as any).absoluteFillObject, backgroundColor: "rgba(0,0,0,0.6)" },
  content: { alignItems: "center", justifyContent: "center" },
  tenantLogo: { width: 100, height: 100, marginBottom: spacing.sm },
  title: { ...typography.h1, color: colors.text.primary, marginTop: spacing.md, letterSpacing: 6, textAlign: "center" },
  subtitle: { ...typography.small, color: colors.text.secondary, letterSpacing: 4, marginTop: spacing.xs },
}));
