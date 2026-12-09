// ⚠️ CRASH GUARD — DEBE SER LO PRIMERO EN EJECUTARSE.
// Captura excepciones JS ANTES de que caigan al pipeline C++ de RN 0.81
// New Architecture (que aborta el proceso vía SIGABRT / std::terminate).
import { installCrashGuard } from "@/src/utils/crashGuard";
installCrashGuard();

// Iter 48 (Fix F) — FAILOVER MONITOR — arranca vigilancia del servicio
// nativo. Si el nativo lleva >2min sin heartbeat en modo hybrid/native,
// arranca un tracker JS de respaldo. Cuando el nativo revive, se apaga.
// Idempotente: se puede llamar múltiples veces, solo arranca una vez.
import { startFailoverMonitor } from "@/src/gps/failoverMonitor";
startFailoverMonitor();

import React, { useEffect } from "react";
import { View, ActivityIndicator, Text, StyleSheet, Image, Platform } from "react-native";
import { Stack, useRouter } from "expo-router";
import * as Linking from "expo-linking";
// Iter 58 — Emergent Managed Push setup. En web y en pushRegistration,
// `expo-notifications` se carga con require() a module scope guarded
// por Platform. Los handlers deben vivir a MODULE SCOPE, antes del
// componente, para que existan cuando llegue cualquier push.
// (Iter 58.2) Cargar con require en lugar de `await import` evita que
// Metro genere un lazy-chunk que a veces falla en preview.
let _Notifications: any = null;
if (Platform.OS !== "web") {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    _Notifications = require("expo-notifications");
    if (_Notifications?.setNotificationHandler) {
      _Notifications.setNotificationHandler({
        handleNotification: async () => ({
          shouldShowAlert: true,
          shouldPlaySound: true,
          shouldSetBadge: true,
          shouldShowBanner: true,
          shouldShowList: true,
        } as any),
      });
    }
    if (Platform.OS === "android" && _Notifications?.setNotificationChannelAsync && _Notifications?.AndroidImportance) {
      _Notifications.setNotificationChannelAsync("default", {
        name: "Default",
        importance: _Notifications.AndroidImportance.MAX,
        sound: "default",
      });
    }
  } catch {
    _Notifications = null;
  }
}

// Registro global de la background task GPS. El import por side-effect
// garantiza que TaskManager.defineTask se ejecute al arrancar la app
// (requisito de Expo: la task DEBE estar definida antes de cualquier
// llamada a startLocationUpdatesAsync).
import "@/src/gps/backgroundTask";
import { StatusBar } from "expo-status-bar";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { ShieldCheck } from "lucide-react-native";
import { AuthProvider, useAuth } from "@/src/context/AuthContext";
import { ThemeProvider, useTheme } from "@/src/context/ThemeContext";
import { RootErrorBoundary } from "@/src/components/RootErrorBoundary";
import { colors, spacing, typography, media } from "@/src/theme";
import { useTenantBranding } from "@/src/utils/useTenantBranding";

/** Splash shown while AuthContext is hydrating. Avoids early router calls. */
function BootSplash() {
  const { empresa } = useAuth();
  return (
    <View style={styles.splash} testID="splash-screen">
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
          // Sin tenant cargado → logo de SentinelX (primera apertura).
          <Image
            source={{ uri: media.logo }}
            style={styles.tenantLogo}
            resizeMode="contain"
          />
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

function RouterTree() {
  const { loading, user } = useAuth();
  const { isDark, colors: c } = useTheme();
  useTenantBranding();

  // Al terminar de hidratar, si NO hay sesión válida, apagar el FGS
  // nativo. Causa real del drenaje de batería reportado por el usuario:
  // la app arrancaba sin sesión pero el flag `sentinelx_gps_should_run`
  // seguía en SQLite de una sesión anterior (crash, OS matando la app,
  // token expirado silencioso), y el BootReceiver resucitaba el FGS
  // en cada reinicio mostrando "Ubicación protegida (modo nativo)".
  // Sin sesión no hay a quién mandar pings → no tiene sentido mantener
  // el FGS vivo. Esto respeta el contrato normal: logout limpio sigue
  // funcionando igual; este fix cubre el caso borde "sin logout".
  useEffect(() => {
    if (loading) return;
    if (user) return; // hay sesión activa → no tocamos nada
    if (Platform.OS !== "android") return;
    (async () => {
      try {
        const bg = await import("@/src/gps/backgroundTask");
        await bg.commandNativeStop().catch(() => {});
        await bg.stopBackgroundGps().catch(() => {});
      } catch {
        /* noop — fail-safe: si no podemos apagar, al menos no crash. */
      }
    })();
  }, [loading, user]);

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
  // Iter 57 — `backgroundColor` fue removido de los tipos de expo-status-bar.
  // Se mantiene funcional en Android pero el tipado estricto lo rechaza;
  // casteamos para preservar el comportamiento sin reintroducir warnings.
  return <StatusBar style={isDark ? "light" : "dark"} {...({ backgroundColor: c.bg.obsidian } as any)} />;
}

export default function RootLayout() {
  const router = useRouter();

  // Iter 58 — Push tap handlers (warm + cold start)
  useEffect(() => {
    if (Platform.OS === "web" || !_Notifications) return;
    const N = _Notifications;
    // Warm tap
    const tapSub = N.addNotificationResponseReceivedListener((response: any) => {
      const data: any = response.notification.request.content.data || {};
      const url = data.deeplink || data.action_url;
      if (!url) return;
      try {
        if (typeof url === "string" && url.startsWith("http")) Linking.openURL(url);
        else router.push(url as any);
      } catch { /* invalid route, ignore */ }
    });
    // Cold-start tap
    N.getLastNotificationResponseAsync().then((response: any) => {
      if (!response) return;
      const data: any = response.notification.request.content.data || {};
      const url = data.deeplink || data.action_url;
      if (!url) return;
      try {
        if (typeof url === "string" && url.startsWith("http")) Linking.openURL(url);
        else router.push(url as any);
      } catch { /* invalid route, ignore */ }
    }).catch(() => { /* no last response */ });

    return () => { tapSub.remove(); };
  }, [router]);

  return (
    <RootErrorBoundary>
      <SafeAreaProvider>
        <ThemeProvider>
          <AuthProvider>
            <ThemedStatusBar />
            <RouterTree />
          </AuthProvider>
        </ThemeProvider>
      </SafeAreaProvider>
    </RootErrorBoundary>
  );
}

const styles = StyleSheet.create({
  splash: { flex: 1, backgroundColor: colors.bg.obsidian, justifyContent: "center", alignItems: "center" },
  bg: { ...(StyleSheet as any).absoluteFillObject, opacity: 0.4 },
  overlay: { ...(StyleSheet as any).absoluteFillObject, backgroundColor: "rgba(0,0,0,0.6)" },
  content: { alignItems: "center", justifyContent: "center" },
  tenantLogo: { width: 100, height: 100, marginBottom: spacing.sm },
  title: { ...typography.h1, color: colors.text.primary, marginTop: spacing.md, letterSpacing: 6, textAlign: "center" },
  subtitle: { ...typography.small, color: colors.text.secondary, letterSpacing: 4, marginTop: spacing.xs },
});
