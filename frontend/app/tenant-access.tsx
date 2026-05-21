/**
 * Sentinel X — Tenant access screen.
 * Manual domain entry (QR scanning is a placeholder for Fase 1, will be enabled
 * when expo-camera is added). Resolves tenant by domain, then routes to /login.
 */
import React, { useState } from "react";
import {
  View,
  Text,
  TextInput,
  TouchableOpacity,
  StyleSheet,
  ActivityIndicator,
  KeyboardAvoidingView,
  Platform,
  Alert,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { useRouter } from "expo-router";
import { QrCode, ShieldCheck, ChevronRight } from "lucide-react-native";
import { api } from "@/src/api/client";
import { useAuth } from "@/src/context/AuthContext";
import { colors, spacing, typography, radius } from "@/src/theme";

export default function TenantAccess() {
  const router = useRouter();
  const { setTenant } = useAuth();
  const [domain, setDomain] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  const onContinue = async () => {
    const d = domain.trim().toLowerCase();
    if (!d) {
      setError("Ingrese el dominio de su empresa");
      return;
    }
    setLoading(true);
    setError("");
    const res = await api.resolveTenant(d);
    setLoading(false);
    if (!res.ok) {
      setError(res.error);
      return;
    }
    await setTenant(res.data);
    router.replace("/login");
  };

  const onScanQR = () => {
    Alert.alert(
      "Escaneo QR",
      "El escaneo QR estará disponible en la próxima actualización. Use el dominio manual.",
    );
  };

  return (
    <SafeAreaView style={styles.container} testID="tenant-access-screen">
      <KeyboardAvoidingView
        behavior={Platform.OS === "ios" ? "padding" : "height"}
        style={{ flex: 1 }}
      >
        <View style={styles.header}>
          <ShieldCheck size={40} color={colors.tactical.telemetry} strokeWidth={1.5} />
          <Text style={styles.brand}>SENTINEL X</Text>
        </View>

        <View style={styles.body}>
          <Text style={styles.title}>Acceso a su Empresa</Text>
          <Text style={styles.subtitle}>
            Escanee el código QR de su organización o ingrese el dominio asignado.
          </Text>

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
              placeholder="agsprotect"
              placeholderTextColor={colors.text.muted}
              value={domain}
              onChangeText={(t) => {
                setDomain(t);
                setError("");
              }}
              autoCapitalize="none"
              autoCorrect={false}
              testID="tenant-domain-input"
            />
            <Text style={styles.suffix}>.sentinelx.app</Text>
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

        <Text style={styles.footer}>v1.0 · Operaciones de seguridad privada</Text>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.bg.obsidian },
  header: { alignItems: "center", paddingTop: spacing.xl, gap: spacing.sm },
  brand: { ...typography.h2, color: colors.text.primary, letterSpacing: 4 },
  body: { flex: 1, padding: spacing.lg, justifyContent: "center", maxWidth: 480, width: "100%", alignSelf: "center" },
  title: { ...typography.h1, color: colors.text.primary, marginBottom: spacing.sm },
  subtitle: { ...typography.body, color: colors.text.secondary, marginBottom: spacing.xl, lineHeight: 22 },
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
    minHeight: 56,
  },
  input: { flex: 1, color: colors.text.primary, fontSize: 16, fontWeight: "600" },
  suffix: { color: colors.text.muted, fontSize: 14 },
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
});
