import React from "react";
import { View, ActivityIndicator, Text, StyleSheet, Image } from "react-native";
import { Stack } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { ShieldCheck } from "lucide-react-native";
import { AuthProvider, useAuth } from "@/src/context/AuthContext";
import { ThemeProvider, useTheme } from "@/src/context/ThemeContext";
import { colors, spacing, typography, media } from "@/src/theme";

/** Splash shown while AuthContext is hydrating. Avoids early router calls. */
function BootSplash() {
  return (
    <View style={styles.splash} testID="splash-screen">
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

function RouterTree() {
  const { loading } = useAuth();
  const { isDark, colors: c } = useTheme();
  if (loading) return <BootSplash />;
  return (
    <Stack
      screenOptions={{
        headerShown: false,
        contentStyle: { backgroundColor: c.bg.obsidian },
        animation: "fade",
      }}
    />
  );
}

function ThemedStatusBar() {
  const { isDark, colors: c } = useTheme();
  return <StatusBar style={isDark ? "light" : "dark"} backgroundColor={c.bg.obsidian} />;
}

export default function RootLayout() {
  return (
    <SafeAreaProvider>
      <ThemeProvider>
        <AuthProvider>
          <ThemedStatusBar />
          <RouterTree />
        </AuthProvider>
      </ThemeProvider>
    </SafeAreaProvider>
  );
}

const styles = StyleSheet.create({
  splash: { flex: 1, backgroundColor: colors.bg.obsidian, justifyContent: "center", alignItems: "center" },
  bg: { ...StyleSheet.absoluteFillObject, opacity: 0.4 },
  overlay: { ...StyleSheet.absoluteFillObject, backgroundColor: "rgba(0,0,0,0.6)" },
  content: { alignItems: "center", justifyContent: "center" },
  title: { ...typography.h1, color: colors.text.primary, marginTop: spacing.md, letterSpacing: 6 },
  subtitle: { ...typography.small, color: colors.text.secondary, letterSpacing: 4, marginTop: spacing.xs },
});
