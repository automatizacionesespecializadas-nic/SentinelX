/**
 * Sentinel X — Tenant access screen.
 * Manual domain entry (QR scanning is a placeholder for Fase 1, will be enabled
 * when expo-camera is added). Resolves tenant by domain, then routes to /login.
 */
import React, { useState, useEffect } from "react";
import {
  View,
  Text,
  TextInput,
  TouchableOpacity,
  StyleSheet,
  Image,
  ActivityIndicator,
  KeyboardAvoidingView,
  Platform,
  Alert,
  Modal,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { useRouter } from "expo-router";
import { QrCode, ChevronRight, X } from "lucide-react-native";
import { CameraView, useCameraPermissions } from "expo-camera";
import * as Linking from "expo-linking";
import { api } from "@/src/api/client";
import { useAuth } from "@/src/context/AuthContext";
import { colors, spacing, typography, radius, media } from "@/src/theme";
import { createThemedStyles } from "@/src/utils/themedStyles";

export default function TenantAccess() {
  const router = useRouter();
  const { setTenant, clearTenant } = useAuth();
  const [domain, setDomain] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [scanning, setScanning] = useState(false);
  const [perm, requestPerm] = useCameraPermissions();

  // El tenant se conserva en TENANT_KEY entre sesiones. Si el usuario
  // llega aquí (botón "Cambiar empresa"), significa que QUIERE elegir otra
  // empresa — limpiamos el cache para evitar branding stale, pero NO
  // tocamos token (logout previo ya lo limpió o el usuario no tenía sesión).
  useEffect(() => {
    (async () => {
      try { await clearTenant(); } catch { /* no-op */ }
    })();
    // We intentionally run once on mount.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /**
   * Subdomain → tenant auto-detection (web only).
   *
   * Pattern:  https://<tenant>.sentinelx-app.com/tenant-access
   * Effect:   resolves the tenant from the URL and skips this screen entirely,
   *           landing the user directly on /login with the correct branding.
   *
   * Why this list of reserved subdomains: they are NOT customer tenants — they
   * are either platform-level hosts or marketing endpoints. Trying to resolve
   * them would surface a confusing "tenant not found" error to the operator.
   */
  // SX OFFLINE — Prefill del último dominio usado. Acelera el reingreso
  // del guardia (y es crítico cuando entra sin red: ya no tiene que escribir
  // de memoria el dominio de su empresa). Solo aplica en mobile — en web
  // el autoDetect por subdominio tiene prioridad.
  useEffect(() => {
    if (Platform.OS === "web") return;
    (async () => {
      try {
        const { getLastDomain } = await import("@/src/offline/domainCache");
        const last = await getLastDomain();
        if (last) setDomain(last);
      } catch {}
    })();
  }, []);

  useEffect(() => {
    if (Platform.OS !== "web") return;
    if (typeof window === "undefined" || !window.location) return;
    const host = window.location.hostname.toLowerCase();
    // Only enable auto-detection on the customer-facing apex.
    // Preview / *.emergent.host / localhost / IPs fall through to manual entry.
    const APEX = "sentinelx-app.com";
    if (!host.endsWith("." + APEX)) return;
    const sub = host.slice(0, host.length - APEX.length - 1); // strip ".sentinelx-app.com"
    // Reserved / platform subdomains we never treat as tenants.
    const RESERVED = new Set(["www", "app", "api", "admin", "console", "status"]);
    // Defensive: only single-label subdomains (e.g. "ultraseguridad"), never
    // chained ones like "x.y.sentinelx-app.com" — those are not tenant URLs.
    if (!sub || sub.includes(".") || RESERVED.has(sub)) return;
    // Kick off the resolve. Errors fall through to the manual form so the
    // operator can correct the URL or contact support.
    setDomain(sub);
    resolveAndGo(sub);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const resolveAndGo = async (d: string) => {
    setLoading(true);
    setError("");
    const res = await api.resolveTenant(d);
    setLoading(false);
    if (!res.ok) {
      setError(res.error);
      return;
    }
    await setTenant(res.data);
    // Guardamos el dominio localmente — acelera próximas aperturas y es
    // la primera cosa requerida para el login offline (sin esto, el guardia
    // no sabría qué dominio poner si la red se cayó entre sesiones).
    try {
      const { setLastDomain } = await import("@/src/offline/domainCache");
      await setLastDomain(d);
    } catch {}
    router.replace("/login");
  };

  const onContinue = async () => {
    const d = domain.trim().toLowerCase();
    if (!d) {
      setError("Ingrese el dominio de su empresa");
      return;
    }
    await resolveAndGo(d);
  };

  const onScanQR = async () => {
    if (Platform.OS === "web") {
      Alert.alert(
        "Escaneo QR",
        "El escaneo QR está disponible en la app móvil. Use el dominio manual.",
      );
      return;
    }
    if (!perm) return;
    if (!perm.granted) {
      if (!perm.canAskAgain) {
        Alert.alert(
          "Permiso de cámara denegado",
          "Habilítelo en los ajustes del dispositivo para escanear códigos QR.",
          [
            { text: "Cancelar", style: "cancel" },
            { text: "Abrir ajustes", onPress: () => Linking.openSettings() },
          ],
        );
        return;
      }
      const r = await requestPerm();
      if (!r.granted) return;
    }
    setScanning(true);
  };

  const onScanned = ({ data }: { data: string }) => {
    setScanning(false);
    if (!data) return;
    // QR payload may be a JSON like {"dominio":"agsprotect"} or just "agsprotect" or full URL
    let d = data.trim();
    try {
      const parsed = JSON.parse(d);
      if (parsed?.dominio_empresa) d = parsed.dominio_empresa;
      else if (parsed?.dominio) d = parsed.dominio;
    } catch {
      // not JSON — try parsing as URL e.g. https://miempresa.sentinelx.app
      const m = d.match(/^https?:\/\/([^./]+)\./);
      if (m) d = m[1];
    }
    d = d.toLowerCase().replace(/\s/g, "");
    resolveAndGo(d);
  };

  return (
    <SafeAreaView style={styles.container} testID="tenant-access-screen">
      <KeyboardAvoidingView
        behavior={Platform.OS === "ios" ? "padding" : "height"}
        style={{ flex: 1 }}
      >
        <View style={styles.header}>
          <Image source={{ uri: media.logo }} style={{ width: 190, height: 190 }} resizeMode="contain" />
        </View>

        <View style={styles.body}>
          <Text style={styles.title}>Acceso a su Empresa</Text>

          <TouchableOpacity
            style={styles.qrButton}
            onPress={onScanQR}
            testID="scan-qr-button"
            activeOpacity={0.8}
          >
            <QrCode size={28} color={colors.bg.obsidian} strokeWidth={2.2} />
            <Text style={styles.qrText}>Escanear código QR</Text>
          </TouchableOpacity>

          <View style={styles.divider}>
            <View style={styles.dividerLine} />
            <Text style={styles.dividerText}>o ingrese manualmente</Text>
            <View style={styles.dividerLine} />
          </View>

          <Text style={styles.label}>DOMINIO DE EMPRESA</Text>
          <View style={styles.inputRow}>
            <TextInput
              style={styles.input}
              placeholder="miempresa"
              placeholderTextColor={colors.text.muted}
              value={domain}
              onChangeText={(t) => {
                setDomain(t);
                setError("");
              }}
              autoCapitalize="none"
              autoCorrect={false}
              autoComplete="organization"
              testID="tenant-domain-input"
            />
          </View>
          {error ? (
            <Text style={styles.error} testID="tenant-error">
              {error}
            </Text>
          ) : null}

          <TouchableOpacity
            style={[styles.continueBtn, !domain && styles.continueBtnDisabled]}
            onPress={onContinue}
            disabled={loading || !domain}
            testID="tenant-continue-button"
            activeOpacity={0.8}
          >
            {loading ? (
              <ActivityIndicator color={colors.text.primary} />
            ) : (
              <>
                <Text style={styles.continueText}>Continuar</Text>
                <ChevronRight size={20} color={colors.text.primary} />
              </>
            )}
          </TouchableOpacity>
        </View>

        <Text style={styles.footer}>v1.0 · Operaciones de seguridad inteligente</Text>
      </KeyboardAvoidingView>

      {/* QR scanner modal */}
      <Modal visible={scanning} animationType="slide" onRequestClose={() => setScanning(false)}>
        <View style={styles.scannerContainer}>
          {Platform.OS !== "web" ? (
            <CameraView
              style={StyleSheet.absoluteFill}
              facing="back"
              barcodeScannerSettings={{ barcodeTypes: ["qr"] }}
              onBarcodeScanned={onScanned}
            />
          ) : null}
          <View style={styles.scannerOverlay} pointerEvents="none">
            <View style={styles.scannerFrame}>
              <View style={[styles.scannerCorner, { top: 0, left: 0, borderTopWidth: 4, borderLeftWidth: 4 }]} />
              <View style={[styles.scannerCorner, { top: 0, right: 0, borderTopWidth: 4, borderRightWidth: 4 }]} />
              <View style={[styles.scannerCorner, { bottom: 0, left: 0, borderBottomWidth: 4, borderLeftWidth: 4 }]} />
              <View style={[styles.scannerCorner, { bottom: 0, right: 0, borderBottomWidth: 4, borderRightWidth: 4 }]} />
            </View>
            <Text style={styles.scannerHint}>Apunte la cámara al código QR de su empresa</Text>
          </View>
          <TouchableOpacity style={styles.scannerClose} onPress={() => setScanning(false)} testID="qr-close">
            <X size={28} color={colors.text.primary} />
          </TouchableOpacity>
        </View>
      </Modal>
    </SafeAreaView>
  );
}

const styles: any = createThemedStyles(() => StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.bg.obsidian },
  header: { alignItems: "center", paddingTop: spacing.xl, gap: spacing.sm },
  brand: { ...typography.h2, color: colors.text.primary, letterSpacing: 4 },
  body: { flex: 1, padding: spacing.lg, justifyContent: "center", maxWidth: 480, width: "100%", alignSelf: "center" },
  title: { fontSize: 18, fontWeight: "700", color: colors.text.primary, marginBottom: spacing.xl, letterSpacing: 0.2, textAlign: "center" },
  qrButton: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: spacing.sm,
    backgroundColor: colors.tactical.telemetry,
    paddingVertical: spacing.md,
    borderRadius: radius.md,
    minHeight: 56,
  },
  qrText: { color: colors.bg.obsidian, fontSize: 16, fontWeight: "700", letterSpacing: 0.5 },
  divider: { flexDirection: "row", alignItems: "center", marginVertical: spacing.xl, gap: spacing.sm },
  dividerLine: { flex: 1, height: 1, backgroundColor: colors.surface.border },
  dividerText: { color: colors.text.muted, fontSize: 12, letterSpacing: 1 },
  label: { color: colors.text.secondary, fontSize: 11, letterSpacing: 1.5, marginBottom: spacing.xs, fontWeight: "700" },
  inputRow: {
    flexDirection: "row",
    alignItems: "center",
    backgroundColor: colors.surface.card,
    borderWidth: 1,
    borderColor: colors.surface.border,
    borderRadius: radius.md,
    paddingHorizontal: spacing.md,
    minHeight: 52,
    gap: spacing.xs,
  },
  input: { flex: 1, color: colors.text.primary, fontSize: 15, fontWeight: "600", minWidth: 0 },
  suffix: { color: colors.text.secondary, fontSize: 14, fontWeight: "600", flexShrink: 0 },
  error: { color: colors.tactical.panic, fontSize: 13, marginTop: spacing.sm },
  continueBtn: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: spacing.xs,
    backgroundColor: colors.tactical.telemetry,
    paddingVertical: spacing.md,
    borderRadius: radius.md,
    marginTop: spacing.xl,
    minHeight: 56,
  },
  continueBtnDisabled: { opacity: 0.4 },
  continueText: { color: colors.bg.obsidian, fontSize: 16, fontWeight: "700", letterSpacing: 0.5 },
  footer: { color: colors.text.muted, fontSize: 11, textAlign: "center", paddingBottom: spacing.md, letterSpacing: 1 },
  // ---- QR Scanner ----
  scannerContainer: { flex: 1, backgroundColor: "#000" },
  scannerOverlay: { ...((StyleSheet as any).absoluteFillObject as any), alignItems: "center", justifyContent: "center", backgroundColor: "rgba(0,0,0,0.35)" },
  scannerFrame: { width: 260, height: 260, position: "relative" },
  scannerCorner: { position: "absolute", width: 38, height: 38, borderColor: colors.tactical.telemetry },
  scannerHint: { color: colors.text.primary, fontSize: 14, fontWeight: "600", marginTop: spacing.xl, paddingHorizontal: spacing.lg, textAlign: "center" },
  scannerClose: { position: "absolute", top: 50, right: 20, width: 44, height: 44, alignItems: "center", justifyContent: "center", backgroundColor: "rgba(0,0,0,0.6)", borderRadius: 22 },
}));
