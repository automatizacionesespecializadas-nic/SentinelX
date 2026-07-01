/**
 * Sentinel X — Differentiated login.
 * - Web (desktop): institutional admin login (tenant + email + password).
 * - Mobile (iOS/Android): officer PIN login (codigo_empleado + PIN).
 * On mobile, an "Acceso administrativo" link allows admins to use email/password too.
 */
import React, { useEffect, useState } from "react";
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
  ScrollView,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { useRouter, Redirect } from "expo-router";
import { ShieldCheck, Lock, Mail, User, Delete, ArrowLeft, ChevronRight } from "lucide-react-native";
import * as Device from "expo-device";
import Constants from "expo-constants";
import { api } from "@/src/api/client";
import { useAuth } from "@/src/context/AuthContext";
import { colors, spacing, typography, radius, media } from "@/src/theme";
import { createThemedStyles } from "@/src/utils/themedStyles";

const isWeb = Platform.OS === "web";

export default function Login() {
  const router = useRouter();
  const { empresa, loading, setSession } = useAuth();
  const [mobileAdminMode, setMobileAdminMode] = useState(false);

  if (loading) {
    return (
      <SafeAreaView style={[styles.container, { justifyContent: "center", alignItems: "center" }]}>
        <ActivityIndicator color={colors.tactical.telemetry} />
      </SafeAreaView>
    );
  }
  if (!empresa) {
    return <Redirect href="/tenant-access" />;
  }

  // Decide which UI: web shows admin; mobile shows PIN unless toggled
  const showAdminForm = isWeb || mobileAdminMode;

  return (
    <SafeAreaView style={styles.container} testID="login-screen">
      <KeyboardAvoidingView
        behavior={Platform.OS === "ios" ? "padding" : undefined}
        style={{ flex: 1 }}
      >
        {showAdminForm ? (
          <AdminLoginForm
            empresa={empresa}
            onBack={isWeb ? () => router.replace("/tenant-access") : () => setMobileAdminMode(false)}
            onSuccess={async (token, user, emp, permisos) => {
              await setSession(token, user, emp, permisos);
              router.replace("/dashboard");
            }}
          />
        ) : (
          <MobilePinForm
            empresa={empresa}
            onAdminMode={() => setMobileAdminMode(true)}
            onChangeTenant={() => router.replace("/tenant-access")}
            onSuccess={async (token, user, emp, permisos) => {
              await setSession(token, user, emp, permisos);
              router.replace("/dashboard");
            }}
          />
        )}
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

// ====================== ADMIN (Web / Mobile-Admin) ======================
function AdminLoginForm({
  empresa,
  onBack,
  onSuccess,
}: {
  empresa: any;
  onBack: () => void;
  onSuccess: (token: string, user: any, emp: any, permisos?: any) => void;
}) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [showChangePwd, setShowChangePwd] = useState(false);

  const submit = async () => {
    if (!email || !password) {
      setError("Complete todos los campos");
      return;
    }
    setLoading(true);
    setError("");
    const res = await api.adminLogin(empresa.dominio_empresa, email.trim(), password);
    setLoading(false);
    if (!res.ok) {
      setError(res.error);
      return;
    }
    onSuccess(res.data.access_token, res.data.user, res.data.empresa, (res.data as any).permisos);
  };

  return (
    <View style={[styles.flex1, isWeb && stylesWeb.webContainer]}>
      {isWeb && <Image source={{ uri: media.webLoginBg }} style={stylesWeb.webBg} pointerEvents="none" />}
      {isWeb && <View style={stylesWeb.webOverlay} pointerEvents="none" />}

      <ScrollView
        contentContainerStyle={[styles.scrollContent, isWeb && stylesWeb.webCard]}
        keyboardShouldPersistTaps="handled"
      >
        <TouchableOpacity onPress={onBack} style={styles.backBtn} testID="login-back-button">
          <ArrowLeft size={20} color={colors.text.secondary} />
          <Text style={styles.backText}>Cambiar empresa</Text>
        </TouchableOpacity>

        <View style={styles.brandRow}>
          {empresa.logo_url ? (
            <Image source={{ uri: empresa.logo_url }} style={{ width: 72, height: 72, borderRadius: 12 }} resizeMode="contain" />
          ) : (
            <ShieldCheck size={48} color={colors.tactical.telemetry} strokeWidth={1.5} />
          )}
          <Text style={styles.tenantName}>{empresa.nombre}</Text>
          <Text style={styles.tenantDomain}>{empresa.dominio_empresa}.sentinelx.app</Text>
        </View>

        <Text style={styles.bigTitle}>Acceso Institucional</Text>

        <Text style={styles.label}>CORREO ELECTRÓNICO</Text>
        <View style={styles.inputContainer}>
          <Mail size={18} color={colors.text.muted} />
          <TextInput
            style={styles.inputFlat}
            placeholder="usuario@empresa.com"
            placeholderTextColor={colors.text.muted}
            value={email}
            onChangeText={(t) => {
              setEmail(t);
              setError("");
            }}
            keyboardType="email-address"
            autoCapitalize="none"
            autoCorrect={false}
            autoComplete="email"
            textContentType="emailAddress"
            testID="admin-email-input"
          />
        </View>

        <Text style={styles.label}>CONTRASEÑA</Text>
        <View style={styles.inputContainer}>
          <Lock size={18} color={colors.text.muted} />
          <TextInput
            style={styles.inputFlat}
            placeholder="••••••••"
            placeholderTextColor={colors.text.muted}
            value={password}
            onChangeText={(t) => {
              setPassword(t);
              setError("");
            }}
            secureTextEntry
            autoComplete="current-password"
            textContentType="password"
            onSubmitEditing={submit}
            returnKeyType="go"
            testID="admin-password-input"
          />
        </View>

        {error ? (
          <Text style={styles.errorText} testID="admin-login-error">
            {error}
          </Text>
        ) : null}

        <TouchableOpacity
          style={[styles.primaryBtn, (!email || !password) && styles.btnDisabled]}
          onPress={submit}
          disabled={loading || !email || !password}
          testID="admin-login-submit"
          activeOpacity={0.85}
        >
          {loading ? (
            <ActivityIndicator color={colors.bg.obsidian} />
          ) : (
            <>
              <Text style={styles.primaryBtnText}>Iniciar sesión</Text>
              <ChevronRight size={20} color={colors.bg.obsidian} />
            </>
          )}
        </TouchableOpacity>

        <TouchableOpacity
          style={styles.changePwdLink}
          onPress={() => setShowChangePwd(true)}
          testID="change-password-link"
        >
          <Text style={styles.changePwdLinkText}>¿Cambiar contraseña?</Text>
        </TouchableOpacity>

        <Text style={styles.footerSmall}>
          Transformando la operación tradicional de seguridad en una operación totalmente digital
        </Text>
      </ScrollView>

      <ChangePasswordModal
        visible={showChangePwd}
        tenantCode={empresa.dominio_empresa}
        initialEmail={email}
        onClose={() => setShowChangePwd(false)}
      />
    </View>
  );
}

// ====================== CHANGE PASSWORD MODAL ======================
function ChangePasswordModal({
  visible,
  tenantCode,
  initialEmail,
  onClose,
}: {
  visible: boolean;
  tenantCode: string;
  initialEmail: string;
  onClose: () => void;
}) {
  const [email, setEmail] = useState(initialEmail);
  const [currentPwd, setCurrentPwd] = useState("");
  const [newPwd, setNewPwd] = useState("");
  const [confirmPwd, setConfirmPwd] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [success, setSuccess] = useState(false);

  // Keep email in sync if the parent's input changes while the modal is closed
  useEffect(() => {
    if (visible) {
      setEmail(initialEmail);
      setCurrentPwd("");
      setNewPwd("");
      setConfirmPwd("");
      setError("");
      setSuccess(false);
    }
  }, [visible, initialEmail]);

  const submit = async () => {
    if (!email || !currentPwd || !newPwd || !confirmPwd) {
      setError("Complete todos los campos");
      return;
    }
    if (newPwd !== confirmPwd) {
      setError("La nueva contraseña y su repetición no coinciden");
      return;
    }
    if (newPwd.length < 8) {
      setError("La nueva contraseña debe tener al menos 8 caracteres");
      return;
    }
    if (!/[A-Z]/.test(newPwd)) {
      setError("La nueva contraseña debe contener al menos una mayúscula");
      return;
    }
    if (!/[0-9]/.test(newPwd)) {
      setError("La nueva contraseña debe contener al menos un número");
      return;
    }
    setBusy(true);
    setError("");
    const res = await api.changePasswordPublic(tenantCode, email.trim(), currentPwd, newPwd);
    setBusy(false);
    if (!res.ok) {
      setError(res.error);
      return;
    }
    setSuccess(true);
  };

  if (!visible) return null;

  return (
    <View style={changePwdStyles.overlay}>
      <View style={changePwdStyles.card}>
        <View style={changePwdStyles.header}>
          <Text style={changePwdStyles.title}>Cambiar contraseña</Text>
          <TouchableOpacity onPress={onClose} disabled={busy} testID="change-pwd-close">
            <ArrowLeft size={20} color={colors.text.secondary} />
          </TouchableOpacity>
        </View>

        {success ? (
          <View style={{ alignItems: "center", paddingVertical: spacing.xl }}>
            <Text style={changePwdStyles.successTitle}>¡Contraseña actualizada!</Text>
            <Text style={changePwdStyles.successCaption}>
              Ya puede iniciar sesión con la nueva contraseña.
            </Text>
            <TouchableOpacity
              style={[styles.primaryBtn, { marginTop: spacing.lg, alignSelf: "stretch" }]}
              onPress={onClose}
              testID="change-pwd-done"
            >
              <Text style={styles.primaryBtnText}>Volver al inicio de sesión</Text>
            </TouchableOpacity>
          </View>
        ) : (
          <>
            <Text style={changePwdStyles.caption}>
              Confirme su correo, ingrese la contraseña actual y elija una nueva.
              Mínimo 8 caracteres, al menos 1 mayúscula y 1 número.
            </Text>

            <Text style={changePwdStyles.label}>CORREO</Text>
            <TextInput
              style={changePwdStyles.input}
              value={email}
              onChangeText={(t) => { setEmail(t); setError(""); }}
              placeholder="usuario@empresa.com"
              placeholderTextColor={colors.text.muted}
              autoCapitalize="none"
              autoCorrect={false}
              keyboardType="email-address"
              autoComplete="email"
              testID="change-pwd-email"
            />

            <Text style={changePwdStyles.label}>CONTRASEÑA ACTUAL</Text>
            <TextInput
              style={changePwdStyles.input}
              value={currentPwd}
              onChangeText={(t) => { setCurrentPwd(t); setError(""); }}
              placeholder="••••••••"
              placeholderTextColor={colors.text.muted}
              secureTextEntry
              autoComplete="current-password"
              testID="change-pwd-current"
            />

            <Text style={changePwdStyles.label}>NUEVA CONTRASEÑA</Text>
            <TextInput
              style={changePwdStyles.input}
              value={newPwd}
              onChangeText={(t) => { setNewPwd(t); setError(""); }}
              placeholder="••••••••"
              placeholderTextColor={colors.text.muted}
              secureTextEntry
              autoComplete="new-password"
              testID="change-pwd-new"
            />

            <Text style={changePwdStyles.label}>REPETIR NUEVA CONTRASEÑA</Text>
            <TextInput
              style={changePwdStyles.input}
              value={confirmPwd}
              onChangeText={(t) => { setConfirmPwd(t); setError(""); }}
              placeholder="••••••••"
              placeholderTextColor={colors.text.muted}
              secureTextEntry
              autoComplete="new-password"
              onSubmitEditing={submit}
              returnKeyType="go"
              testID="change-pwd-confirm"
            />

            {error ? <Text style={changePwdStyles.error} testID="change-pwd-error">{error}</Text> : null}

            <TouchableOpacity
              style={[styles.primaryBtn, busy && styles.btnDisabled, { marginTop: spacing.lg }]}
              onPress={submit}
              disabled={busy}
              testID="change-pwd-submit"
            >
              {busy ? (
                <ActivityIndicator color={colors.bg.obsidian} />
              ) : (
                <Text style={styles.primaryBtnText}>Cambiar contraseña</Text>
              )}
            </TouchableOpacity>
          </>
        )}
      </View>
    </View>
  );
}

// ====================== MOBILE PIN ======================
function MobilePinForm({
  empresa,
  onAdminMode,
  onChangeTenant,
  onSuccess,
}: {
  empresa: any;
  onAdminMode: () => void;
  onChangeTenant: () => void;
  onSuccess: (token: string, user: any, emp: any, permisos?: any) => void;
}) {
  const [codigo, setCodigo] = useState("");
  const [pin, setPin] = useState("");
  const [step, setStep] = useState<"codigo" | "pin">("codigo");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [guardName, setGuardName] = useState("");

  const submit = async (finalPin: string) => {
    setLoading(true);
    setError("");
    // Capture device fingerprint (best-effort, non-blocking on failure).
    let deviceInfo: Record<string, any> | undefined;
    try {
      deviceInfo = {
        model: Device.modelName || undefined,
        brand: Device.brand || undefined,
        os_version: Device.osVersion || undefined,
        app_version: Constants.expoConfig?.version || undefined,
      };
    } catch {
      deviceInfo = undefined;
    }
    const res = await api.fieldLogin(empresa.dominio_empresa, codigo.trim(), finalPin, deviceInfo);
    setLoading(false);
    if (!res.ok) {
      setError(res.error);
      setPin("");
      return;
    }
    onSuccess(res.data.access_token, res.data.user, res.data.empresa, (res.data as any).permisos);
  };

  const onDigit = (d: string) => {
    if (loading) return;
    if (step === "codigo") {
      if (codigo.length >= 6) return;
      const next = codigo + d;
      setCodigo(next);
      setError("");
      setGuardName("");
    } else {
      if (pin.length >= 6) return;
      const next = pin + d;
      setPin(next);
      setError("");
      if (next.length === 5) {
        submit(next);
      }
    }
  };

  const onDelete = () => {
    if (step === "codigo") setCodigo(codigo.slice(0, -1));
    else setPin(pin.slice(0, -1));
    setError("");
  };

  const onNext = async () => {
    if (codigo.length < 1) {
      setError("Ingrese su código de empleado");
      return;
    }
    // Validate código exists in this tenant BEFORE asking for the PIN.
    // Avoids the user typing the PIN only to be told "credenciales inválidas"
    // because of a typo or wrong tenant.
    setLoading(true);
    setError("");
    const res = await api.fieldPrecheck(empresa.dominio_empresa, codigo.trim());
    setLoading(false);
    if (!res.ok) {
      setError(res.error || "Código de empleado no válido");
      return;
    }
    setGuardName(res.data.nombre || "");
    setStep("pin");
  };

  const onBackToCodigo = () => {
    setStep("codigo");
    setPin("");
    setError("");
  };

  const onBackStep = () => {
    if (step === "pin") {
      setStep("codigo");
      setPin("");
      setError("");
    } else {
      onChangeTenant();
    }
  };

  return (
    <View style={styles.pinContainer} testID="mobile-pin-login">
      {/* Header */}
      <View style={styles.pinHeader}>
        <TouchableOpacity onPress={onBackStep} style={styles.backBtn} testID="pin-back-button">
          <ArrowLeft size={20} color={colors.text.secondary} />
          <Text style={styles.backText}>{step === "codigo" ? "Cambiar empresa" : "Atrás"}</Text>
        </TouchableOpacity>
        <Text style={styles.pinTenantName}>{empresa.nombre}</Text>
        <Text style={styles.pinTenantDomain}>{empresa.dominio_empresa}.sentinelx.app</Text>
      </View>

      {/* Display */}
      <View style={styles.pinBody}>
        {step === "codigo" ? (
          <>
            <User size={32} color={colors.tactical.telemetry} strokeWidth={1.5} />
            <Text style={styles.pinTitle}>Código de empleado</Text>
            <View style={styles.codeDisplay}>
              <Text style={styles.codeText} testID="codigo-display">
                {codigo || "—"}
              </Text>
            </View>
          </>
        ) : (
          <>
            <Lock size={32} color={colors.tactical.telemetry} strokeWidth={1.5} />
            <Text style={styles.pinTitle}>PIN de acceso</Text>
            {guardName ? (
              <Text style={[styles.pinSubtitle, { color: colors.tactical.telemetry, fontWeight: "600" }]}>
                Hola, {guardName.trim()}
              </Text>
            ) : null}
            <Text style={styles.pinSubtitle}>Ingrese su Pin</Text>
            <View style={styles.pinDots}>
              {[0, 1, 2, 3, 4].map((i) => (
                <View
                  key={i}
                  style={[
                    styles.pinDot,
                    pin.length > i && { backgroundColor: colors.tactical.telemetry },
                  ]}
                />
              ))}
            </View>
          </>
        )}
        {error ? (
          <Text style={styles.pinError} testID="pin-error">
            {error}
          </Text>
        ) : null}
        {loading ? <ActivityIndicator color={colors.tactical.telemetry} style={{ marginTop: spacing.md }} /> : null}
      </View>

      {/* Numpad */}
      <NumPad onDigit={onDigit} onDelete={onDelete} />

      {step === "codigo" && (
        <TouchableOpacity
          style={[styles.primaryBtn, !codigo && styles.btnDisabled, { marginHorizontal: spacing.lg }]}
          onPress={onNext}
          disabled={!codigo}
          testID="codigo-next-button"
          activeOpacity={0.85}
        >
          <Text style={styles.primaryBtnText}>Continuar</Text>
          <ChevronRight size={20} color={colors.bg.obsidian} />
        </TouchableOpacity>
      )}

      <TouchableOpacity onPress={onAdminMode} style={styles.adminLink} testID="admin-mode-link">
        <Text style={styles.adminLinkText}>Acceso administrativo (Email + contraseña)</Text>
      </TouchableOpacity>
    </View>
  );
}

function NumPad({ onDigit, onDelete }: { onDigit: (d: string) => void; onDelete: () => void }) {
  const keys = ["1", "2", "3", "4", "5", "6", "7", "8", "9", "", "0", "del"];
  return (
    <View style={styles.numpad} testID="numpad">
      {keys.map((k, idx) => {
        if (k === "")
          return <View key={idx} style={styles.numKey} />;
        if (k === "del")
          return (
            <TouchableOpacity
              key={idx}
              style={styles.numKey}
              onPress={onDelete}
              testID="numpad-delete"
              activeOpacity={0.6}
            >
              <Delete size={28} color={colors.text.primary} />
            </TouchableOpacity>
          );
        return (
          <TouchableOpacity
            key={idx}
            style={styles.numKey}
            onPress={() => onDigit(k)}
            testID={`numpad-${k}`}
            activeOpacity={0.6}
          >
            <Text style={styles.numKeyText}>{k}</Text>
          </TouchableOpacity>
        );
      })}
    </View>
  );
}

// ====================== STYLES ======================
const styles: any = createThemedStyles(() => StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.bg.obsidian },
  flex1: { flex: 1 },
  scrollContent: { padding: spacing.lg, gap: spacing.sm, maxWidth: 480, width: "100%", alignSelf: "center" },
  backBtn: { flexDirection: "row", alignItems: "center", gap: spacing.xs, paddingVertical: spacing.sm, alignSelf: "flex-start" },
  backText: { color: colors.text.secondary, fontSize: 13 },
  brandRow: { flexDirection: "column", alignItems: "center", gap: 2, marginTop: spacing.xs, marginBottom: spacing.sm },
  tenantName: { fontSize: 18, fontWeight: "800", color: colors.text.primary, textAlign: "center", marginTop: spacing.xs, letterSpacing: 0.5 },
  tenantDomain: { fontSize: 11, color: colors.text.muted, textAlign: "center" },
  bigTitle: { fontSize: 18, fontWeight: "700", color: colors.text.primary, marginTop: spacing.sm, textAlign: "center" },
  bigSubtitle: { fontSize: 12, color: colors.text.secondary, marginBottom: spacing.md, textAlign: "center" },
  label: { color: colors.text.secondary, fontSize: 11, letterSpacing: 1.5, marginTop: spacing.sm, marginBottom: spacing.xs, fontWeight: "700" },
  inputContainer: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
    backgroundColor: colors.surface.card,
    borderWidth: 1,
    borderColor: colors.surface.border,
    borderRadius: radius.md,
    paddingHorizontal: spacing.md,
    minHeight: 56,
  },
  inputFlat: { flex: 1, color: colors.text.primary, fontSize: 16, fontWeight: "500" },
  errorText: { color: colors.tactical.panic, fontSize: 13, marginTop: spacing.sm },
  primaryBtn: {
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
  btnDisabled: { opacity: 0.4 },
  primaryBtnText: { color: colors.bg.obsidian, fontSize: 16, fontWeight: "700", letterSpacing: 0.5 },
  footerSmall: { color: colors.text.muted, fontSize: 11, textAlign: "center", marginTop: spacing.lg, lineHeight: 16 },

  // PIN
  pinContainer: { flex: 1, paddingBottom: spacing.md },
  pinHeader: { paddingHorizontal: spacing.lg, paddingTop: spacing.sm, alignItems: "flex-start" },
  pinTenantName: { ...typography.h3, color: colors.text.primary, marginTop: spacing.sm },
  pinTenantDomain: { ...typography.small, color: colors.text.muted },
  pinBody: { flex: 1, alignItems: "center", justifyContent: "center", padding: spacing.lg },
  pinTitle: { ...typography.h2, color: colors.text.primary, marginTop: spacing.md },
  pinSubtitle: { ...typography.small, color: colors.text.secondary, marginTop: spacing.xs },
  codeDisplay: {
    marginTop: spacing.xl,
    paddingHorizontal: spacing.xl,
    paddingVertical: spacing.lg,
    backgroundColor: colors.surface.card,
    borderWidth: 1,
    borderColor: colors.surface.border,
    borderRadius: radius.md,
    minWidth: 200,
    alignItems: "center",
  },
  codeText: { color: colors.text.primary, fontSize: 32, fontWeight: "700", letterSpacing: 4, fontVariant: ["tabular-nums"] },
  pinDots: { flexDirection: "row", gap: spacing.md, marginTop: spacing.xl },
  pinDot: {
    width: 16,
    height: 16,
    borderRadius: 8,
    backgroundColor: colors.surface.card,
    borderWidth: 1.5,
    borderColor: colors.surface.border,
  },
  pinError: { color: colors.tactical.panic, fontSize: 14, marginTop: spacing.lg },
  numpad: {
    flexDirection: "row",
    flexWrap: "wrap",
    paddingHorizontal: spacing.lg,
    gap: spacing.sm,
    justifyContent: "center",
  },
  numKey: {
    width: "30%",
    aspectRatio: 1.5,
    maxHeight: 72,
    backgroundColor: colors.surface.card,
    borderWidth: 1,
    borderColor: colors.surface.border,
    borderRadius: radius.md,
    alignItems: "center",
    justifyContent: "center",
  },
  numKeyText: { color: colors.text.primary, fontSize: 28, fontWeight: "600" },
  adminLink: { alignSelf: "center", padding: spacing.md, marginTop: spacing.sm },
  adminLinkText: { color: colors.tactical.telemetry, fontSize: 13, fontWeight: "600" },

  changePwdLink: { alignSelf: "center", paddingVertical: spacing.sm, marginTop: spacing.xs },
  changePwdLinkText: { color: colors.tactical.telemetry, fontSize: 13, fontWeight: "600", textDecorationLine: "underline" },
}));

const changePwdStyles: any = createThemedStyles(() => StyleSheet.create({
  overlay: {
    position: "absolute",
    top: 0, left: 0, right: 0, bottom: 0,
    backgroundColor: "rgba(0,0,0,0.85)",
    alignItems: "center",
    justifyContent: "center",
    padding: spacing.lg,
    zIndex: 100,
  },
  card: {
    width: "100%",
    maxWidth: 460,
    backgroundColor: colors.surface.card,
    borderWidth: 1,
    borderColor: colors.surface.border,
    borderRadius: radius.lg,
    padding: spacing.lg,
  },
  header: { flexDirection: "row", justifyContent: "space-between", alignItems: "center", marginBottom: spacing.sm },
  title: { fontSize: 18, fontWeight: "800", color: colors.text.primary },
  caption: { color: colors.text.secondary, fontSize: 12, lineHeight: 18, marginBottom: spacing.md },
  label: { color: colors.text.secondary, fontSize: 11, letterSpacing: 1.2, fontWeight: "700", marginTop: spacing.sm, marginBottom: 4 },
  input: {
    backgroundColor: colors.bg.charcoal,
    borderWidth: 1,
    borderColor: colors.surface.border,
    borderRadius: radius.md,
    paddingHorizontal: spacing.md,
    paddingVertical: 12,
    color: colors.text.primary,
    fontSize: 15,
  },
  error: { color: colors.tactical.panic, fontSize: 13, marginTop: spacing.sm },
  successTitle: { color: colors.tactical.safe, fontSize: 18, fontWeight: "800" },
  successCaption: { color: colors.text.secondary, fontSize: 13, marginTop: spacing.sm, textAlign: "center" },
}));

const stylesWeb: any = createThemedStyles(() => StyleSheet.create({
  webContainer: { flex: 1, justifyContent: "center", alignItems: "center" },
  webBg: { ...StyleSheet.absoluteFillObject, opacity: 0.35 },
  webOverlay: { ...StyleSheet.absoluteFillObject, backgroundColor: "rgba(5,5,5,0.7)" },
  webCard: {
    backgroundColor: colors.surface.card,
    borderWidth: 1,
    borderColor: colors.surface.border,
    borderRadius: radius.lg,
    padding: spacing.xl,
    width: "92%",
    maxWidth: 480,
    marginVertical: spacing.xl,
  },
}));
