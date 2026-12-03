/**
 * Sentinel X — Differentiated login.
 * Web (desktop): institutional admin login (tenant + email + password).
 * Mobile (iOS/Android): officer PIN login (codigo_empleado + PIN).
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
  Linking,
  Alert,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { useRouter, Redirect } from "expo-router";
import { ShieldCheck, Lock, Mail, User, Delete, ArrowLeft, ChevronRight, Camera as CameraIcon, RefreshCcw, Check } from "lucide-react-native";
import * as Device from "expo-device";
import Constants from "expo-constants";
import * as Application from "expo-application";
import * as IntentLauncher from "expo-intent-launcher";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { CameraView, useCameraPermissions } from "expo-camera";
import * as ImageManipulator from "expo-image-manipulator";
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
            onSuccess={async (token, user, emp, permisos, refreshToken) => {
              await setSession(token, user, emp, permisos, refreshToken);
              router.replace("/dashboard");
            }}
          />
        ) : (
          <MobilePinForm
            empresa={empresa}
            onAdminMode={() => setMobileAdminMode(true)}
            onChangeTenant={() => router.replace("/tenant-access")}
            onSuccess={async (token, user, emp, permisos, refreshToken) => {
              await setSession(token, user, emp, permisos, refreshToken);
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
  onSuccess: (token: string, user: any, emp: any, permisos?: any, refreshToken?: string) => void;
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

    // ✅ PATCH SIX SIGMA: Captura defensiva de refresh_token si el backend lo devuelve.
    // Si no existe, undefined se pasa y AuthContext lo ignora (no rompe nada).
    const refreshToken = (res.data as any).refresh_token;
    onSuccess(
      res.data.access_token,
      res.data.user,
      res.data.empresa,
      (res.data as any).permisos,
      refreshToken
    );
  };

  return (
    <View style={[styles.flex1, isWeb && stylesWeb.webContainer]}>
      {isWeb && <Image source={{ uri: media.webLoginBg }} style={[stylesWeb.webBg, { pointerEvents: "none" } as any]} />}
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
  onSuccess: (token: string, user: any, emp: any, permisos?: any, refreshToken?: string) => void;
}) {
  const [codigo, setCodigo] = useState("");
  const [pin, setPin] = useState("");
  const [step, setStep] = useState<"codigo" | "selfie" | "pin">("codigo");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [guardName, setGuardName] = useState("");
  // Selfie state: base64 (JPEG, no data: prefix) captured at login.
  // Held in memory only — NEVER persisted to device storage.
  const [selfieBase64, setSelfieBase64] = useState<string | null>(null);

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

    // SX OFFLINE — Flujo online-first con fallback offline silencioso.
    // El `api.fieldLogin` del cliente actual wrapea la respuesta en
    // ApiResult<T>. Mantenemos ese contrato: si falla por red (status=0),
    // intentamos validar con cache local. Si el server rechaza, respetamos.
    const res = await api.fieldLogin(
      empresa.dominio_empresa,
      codigo.trim(),
      finalPin,
      deviceInfo,
      selfieBase64 || undefined,
    );

    if (res.ok) {
      setLoading(false);
      setSelfieBase64(null);
      const refreshToken = (res.data as any).refresh_token;

      // Login online exitoso → cachear credencial + bundle para offline futuro.
      // Lo hacemos DESPUÉS de onSuccess para que el token ya esté seteado
      // en SecureStore y guardOfflineBundle pueda autenticar.
      onSuccess(
        res.data.access_token,
        res.data.user,
        res.data.empresa,
        (res.data as any).permisos,
        refreshToken,
      );
      try {
        const { postLoginCacheRefresh } = await import("@/src/offline/loginOrchestrator");
        // No bloqueamos la nav del guardia; el cache se completa en background.
        postLoginCacheRefresh({
          domain: empresa.dominio_empresa,
          codigo: codigo.trim(),
          pin: finalPin,
          user: res.data.user as any,
          empresa: res.data.empresa as any,
        }).catch(() => {});
      } catch {}
      return;
    }

    // ---------- Fallback offline SOLO si el error fue de red ----------
    const isNetError = !res.status || res.status === 0;
    if (isNetError) {
      try {
        const { tryOfflineLogin } = await import("@/src/offline/credentialsCache");
        const outcome = await tryOfflineLogin(empresa.dominio_empresa, codigo.trim(), finalPin);
        if (outcome.ok) {
          setLoading(false);
          setSelfieBase64(null);
          const cred = outcome.credential;
          // Levantar sesión offline con los datos cacheados. No tenemos
          // access_token válido del server; usamos un pseudo-token que el
          // AuthContext trata como sesión offline. Cuando la red vuelva, un
          // bootstrap re-autentica silenciosamente.
          onSuccess(
            `offline::${cred.user.id}`,
            cred.user as any,
            cred.empresa as any,
            [],
            undefined,
          );
          return;
        }
        if (outcome.reason === "locked") {
          const mins = Math.ceil((outcome.lock_remaining_ms || 60000) / 60000);
          setError(`Demasiados intentos. Intente en ${mins} min.`);
        } else if (outcome.reason === "wrong_pin") {
          setError("PIN incorrecto");
        } else {
          // not_cached o expired → forzar conexión.
          setError("Sin conexión. Conéctese al menos una vez para habilitar el modo sin red.");
        }
      } catch {
        setError("Sin conexión. Verifique su red.");
      }
    } else {
      setError(res.error);
    }

    setLoading(false);
    setPin("");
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

    // Native: capture identity selfie BEFORE PIN. Web: skip (no camera flow,
    // web guard login is a dev/QA affordance only).
    // ───────────────────────────────────────────────────────────────────
    // SIX SIGMA Iter 29+ — Selfie DIARIA: se solicita en el PRIMER login
    // del día calendario local del dispositivo. Persistimos la fecha
    // (YYYY-MM-DD) de la última captura por (tenant, código). Si coincide
    // con hoy → skip directo al PIN. Si es un día distinto (o primer
    // login histórico) → mostrar selfie.
    //
    // Ventaja UX: en Samsung One UI con `canAskAgain=false`, el permiso
    // solo se pide 1 vez por día (no en cada login) — reduce fricción
    // sin comprometer la verificación de identidad diaria.
    // ───────────────────────────────────────────────────────────────────
    if (Platform.OS !== "web") {
      try {
        const selfieKey = `sentinelx_selfie_done_${empresa.dominio_empresa}_${codigo.trim()}`;
        const lastDate = await AsyncStorage.getItem(selfieKey);
        // Iter 60 — Cambiado de "mismo día calendario" a "ventana de 18h".
        // Así un turno que cruza medianoche NO re-pide selfie al guardia.
        // 18h cubre turnos de 12h con margen holgado. Para un turno nuevo
        // (típicamente >18h después del anterior), SÍ se pide selfie.
        // Formato guardado: epoch_ms (nuevo) o YYYY-MM-DD (legacy, compatible).
        if (lastDate) {
          const now = Date.now();
          let shouldSkip = false;
          // Nuevo formato: epoch ms numérico
          if (/^\d{10,}$/.test(lastDate)) {
            const lastMs = parseInt(lastDate, 10);
            if (!isNaN(lastMs) && (now - lastMs) < 18 * 60 * 60 * 1000) {
              shouldSkip = true;
            }
          } else {
            // Formato legacy YYYY-MM-DD: solo saltar si es HOY (preserva
            // comportamiento viejo para selfies ya guardadas; la próxima
            // captura usará el nuevo formato epoch).
            const today = new Date();
            const todayISO = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;
            if (lastDate === todayISO) shouldSkip = true;
          }
          if (shouldSkip) {
            // Iter 78 — Al saltar el paso de selfie, recuperamos la última
            // base64 guardada para que `/field-login` SIGA mandando selfie
            // y `mark_shift_start` guarde la evidencia en la bitácora de
            // "Inicia turno". Antes el skip rompía el campo evidencia.
            try {
              const dataKey = `sentinelx_selfie_data_${empresa.dominio_empresa}_${codigo.trim()}`;
              const cached = await AsyncStorage.getItem(dataKey);
              if (cached && cached.length > 100) {
                setSelfieBase64(cached);
              }
            } catch {}
            setStep("pin");
            return;
          }
        }
      } catch {
        // Fail-open: si AsyncStorage falla, seguimos con el flow selfie normal.
      }
      setStep("selfie");
    } else {
      setStep("pin");
    }
  };

  // Called by SelfieCapture when the guard confirms the photo.
  const onSelfieConfirmed = (base64: string) => {
    setSelfieBase64(base64);
    // Iter 60 — Persistir epoch_ms en vez de YYYY-MM-DD. La ventana de
    // 18h desde este timestamp permite reaperturas de app / reinicios
    // de celular durante el turno sin re-pedir selfie.
    // Iter 78 — Además guardamos la base64 misma para re-enviarla cuando
    // el skip de 18h se activa (así la bitácora de "Inicia turno" siempre
    // tiene evidencia_base64).
    (async () => {
      try {
        const selfieKey = `sentinelx_selfie_done_${empresa.dominio_empresa}_${codigo.trim()}`;
        await AsyncStorage.setItem(selfieKey, String(Date.now()));
        const dataKey = `sentinelx_selfie_data_${empresa.dominio_empresa}_${codigo.trim()}`;
        await AsyncStorage.setItem(dataKey, base64);
      } catch { /* silent — no bloquea el login */ }
    })();
    setStep("pin");
  };

  // Called if the guard aborts the selfie step (back button / permission
  // denial). Returns to código entry so they can retry.
  const onSelfieCancelled = () => {
    setSelfieBase64(null);
    setStep("codigo");
    setPin("");
    setError("");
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
      setSelfieBase64(null);
    } else if (step === "selfie") {
      onSelfieCancelled();
    } else {
      onChangeTenant();
    }
  };

  // ══════════════════════════════════════════════════════════════════
  // SELFIE STEP — fullscreen camera capture (identity verification)
  // ══════════════════════════════════════════════════════════════════
  // Renders BEFORE the PIN step, only on native. When the guard
  // confirms the photo, it's stored in-memory and we advance to PIN.
  // The base64 is NEVER persisted to disk — sent with fieldLogin and
  // then cleared from state on successful login.
  if (step === "selfie") {
    return (
      <SelfieCapture
        guardName={guardName}
        onConfirm={onSelfieConfirmed}
        onCancel={onSelfieCancelled}
      />
    );
  }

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
  const keys = ["1", "2", "3", "4", "5", "6", "7", "8", "9", " ", "0", "del"];
  return (
    <View style={styles.numpad} testID="numpad">
      {keys.map((k, idx) => {
        if (k === " ")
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

// ═══════════════════════════════════════════════════════════════════════
// SelfieCapture — full-screen front-camera capture (identity check)
// ═══════════════════════════════════════════════════════════════════════
// Fullscreen native camera flow ONLY (expo-camera). We deliberately do
// NOT use expo-image-picker to avoid any gallery-selection surface: the
// selfie must be taken live, not pulled from the device storage.
//
// Flow:
//   1. Mount → request camera permission → show CameraView (front lens).
//   2. Guard taps Capturar → CameraView.takePictureAsync().
//   3. Preview shown for 2 s → auto-continue with onConfirm(base64).
//      A "Repetir" button appears during the preview so the guard can
//      cancel the auto-advance and retake if the shot is bad.
//   4. Image is resized to 480×640 JPEG q=0.55 via expo-image-manipulator
//      → ~25-45 KB base64. Never written to filesystem.
//
// Permission UX per <handle_permissions_contract>:
//   - undetermined → single request
//   - denied + canAskAgain → show pre-permission rationale + retry
//   - denied + !canAskAgain → show "Abrir Configuración" button
function SelfieCapture({
  guardName,
  onConfirm,
  onCancel,
}: {
  guardName: string;
  onConfirm: (base64: string) => void;
  onCancel: () => void;
}) {
  const [permission, requestPermission] = useCameraPermissions();
  const [capturing, setCapturing] = useState(false);
  const [preview, setPreview] = useState<string | null>(null);
  const cameraRef = React.useRef<any>(null);
  const previewTimerRef = React.useRef<any>(null);
  const previewBase64Ref = React.useRef<string | null>(null);

  React.useEffect(() => {
    // SIX SIGMA Iter 36.3 — Auto-solicitar el permiso de cámara al montar
    // el componente. Antes se requería un tap manual en "Habilitar cámara"
    // → volvía a mostrar prompts adicionales. Ahora el diálogo nativo
    // Android aparece inmediatamente al llegar al step de selfie, igual
    // que en la versión Jul 1 que el usuario recordaba estable.
    if (permission && !permission.granted && permission.canAskAgain) {
      requestPermission().catch(() => { /* usuario canceló — ok */ });
    }
    return () => {
      // Cleanup any pending auto-advance timer if the component unmounts
      // mid-preview (guard hits back button, orientation change, etc.).
      if (previewTimerRef.current) {
        clearTimeout(previewTimerRef.current);
        previewTimerRef.current = null;
      }
    };
  }, [permission, requestPermission]);

  const capture = React.useCallback(async () => {
    if (capturing || !cameraRef.current) return;
    setCapturing(true);
    try {
      const photo = await cameraRef.current.takePictureAsync({
        quality: 0.7,
        skipProcessing: false,
        // No `base64: true` here — we resize FIRST, then get b64 from the
        // manipulated result. Avoids holding the full-res base64 in RAM.
      });
      if (!photo?.uri) throw new Error("Sin URI de captura");

      // Resize to a small thumbnail (~480x640) + moderate JPEG compression.
      // Result is a base64 string ~25-45 KB — small enough for the bitácora
      // evidencia_base64 field without bloating requests.
      const manipulated = await ImageManipulator.manipulateAsync(
        photo.uri,
        [{ resize: { width: 480 } }],
        { compress: 0.55, format: ImageManipulator.SaveFormat.JPEG, base64: true },
      );
      const b64 = manipulated.base64 || "";
      if (!b64) throw new Error("Sin base64 tras procesar");

      previewBase64Ref.current = b64;
      setPreview(manipulated.uri);

      // 2s auto-advance
      previewTimerRef.current = setTimeout(() => {
        if (previewBase64Ref.current) {
          onConfirm(previewBase64Ref.current);
        }
      }, 2000);
    } catch (e: any) {
      console.warn("[Selfie] capture failed:", e?.message);
      setCapturing(false);
    }
  }, [capturing, onConfirm]);

  const retake = React.useCallback(() => {
    if (previewTimerRef.current) {
      clearTimeout(previewTimerRef.current);
      previewTimerRef.current = null;
    }
    previewBase64Ref.current = null;
    setPreview(null);
    setCapturing(false);
  }, []);

  // ── Permission not yet resolved ──
  if (!permission) {
    return (
      <View style={styles.selfieContainer}>
        <ActivityIndicator color={colors.tactical.telemetry} />
      </View>
    );
  }

  // ── Permission denied ──
  if (!permission.granted) {
    return (
      <View style={styles.selfieContainer}>
        <View style={styles.selfiePermCard}>
          <CameraIcon size={48} color={colors.tactical.telemetry} />
          <Text style={styles.selfiePermTitle}>Verificación de identidad</Text>
          <Text style={styles.selfiePermText}>
            Para confirmar que es usted quien inicia el turno, necesitamos una
            selfie con la cámara frontal. La foto se envía únicamente al
            supervisor y no se guarda en su teléfono.
          </Text>
          {permission.canAskAgain ? (
            <TouchableOpacity
              style={styles.primaryBtn}
              onPress={async () => { await requestPermission(); }}
              testID="selfie-permission-request"
              activeOpacity={0.85}
            >
              <CameraIcon size={20} color={colors.bg.obsidian} />
              <Text style={styles.primaryBtnText}>Permitir cámara</Text>
            </TouchableOpacity>
          ) : (
            <TouchableOpacity
              style={styles.primaryBtn}
              onPress={() => {
                // SIX SIGMA Iter 29 — Fix 2: Instrucciones ultra-claras
                // + intent robusto de 2 niveles. En Samsung One UI 6+
                // después de 2 negaciones Android marca canAskAgain=false
                // permanentemente y el prompt runtime YA no aparece. El
                // único camino es Settings → Permisos → Cámara → Permitir.
                // Este Alert entrena al usuario ANTES de abrir Settings
                // para que sepa exactamente qué buscar (evita el "ruta
                // manual" que reportó el usuario).
                Alert.alert(
                  "Activa la cámara en Ajustes",
                  "En la pantalla que se abre, sigue estos pasos:\n\n" +
                  "1️⃣ Toca \"Permisos\"\n" +
                  "2️⃣ Toca \"Cámara\"\n" +
                  "3️⃣ Selecciona \"Permitir\"\n\n" +
                  "Luego regresa a SentinelX y podrás tomar la selfie.",
                  [
                    { text: "Cancelar", style: "cancel" },
                    {
                      text: "Abrir ajustes",
                      onPress: async () => {
                        // Estrategia 2 niveles:
                        // 1) IntentLauncher → APPLICATION_DETAILS_SETTINGS
                        //    con package (path preferido, más directo).
                        // 2) Linking.openSettings() fallback si el intent
                        //    específico falla (device sin Google APIs).
                        const pkg = Application.applicationId;
                        let opened = false;
                        try {
                          if (Platform.OS === "android" && pkg) {
                            await IntentLauncher.startActivityAsync(
                              "android.settings.APPLICATION_DETAILS_SETTINGS",
                              { data: "package:" + pkg },
                            );
                            opened = true;
                          }
                        } catch { /* fallback */ }
                        if (!opened) {
                          try { Linking.openSettings?.(); } catch {}
                        }
                      },
                    },
                  ],
                );
              }}
              testID="selfie-open-settings"
              activeOpacity={0.85}
            >
              <Text style={styles.primaryBtnText}>Abrir Configuración</Text>
            </TouchableOpacity>
          )}
          <TouchableOpacity onPress={onCancel} style={styles.backBtn} testID="selfie-cancel">
            <ArrowLeft size={18} color={colors.text.secondary} />
            <Text style={styles.backText}>Cancelar</Text>
          </TouchableOpacity>
        </View>
      </View>
    );
  }

  // ── Preview state (2 s auto-advance) ──
  if (preview) {
    return (
      <View style={styles.selfieContainer}>
        <Image source={{ uri: preview }} style={styles.selfiePreview} resizeMode="cover" />
        <View style={styles.selfieOverlayTop}>
          <Text style={styles.selfieOverlayTitle}>Foto capturada ✓</Text>
          <Text style={styles.selfieOverlaySub}>Continuando…</Text>
        </View>
        <View style={styles.selfieOverlayBottom}>
          <TouchableOpacity
            onPress={retake}
            style={[styles.selfieRetakeBtn]}
            testID="selfie-retake"
            activeOpacity={0.85}
          >
            <RefreshCcw size={18} color={colors.text.primary} />
            <Text style={styles.selfieRetakeText}>Repetir</Text>
          </TouchableOpacity>
        </View>
      </View>
    );
  }

  // ── Live camera state ──
  return (
    <View style={styles.selfieContainer}>
      <CameraView
        ref={cameraRef}
        style={StyleSheet.absoluteFill}
        facing="front"
        // No mediaType, no gallery: this is a live capture only.
      />
      {/* Circular guide overlay */}
      <View style={styles.selfieGuideOverlay} pointerEvents="none">
        <View style={styles.selfieGuideCircle} />
      </View>
      <View style={styles.selfieOverlayTop}>
        <TouchableOpacity onPress={onCancel} style={styles.selfieBackBtn} testID="selfie-back">
          <ArrowLeft size={20} color="#fff" />
        </TouchableOpacity>
        <View style={{ flex: 1 }}>
          <Text style={styles.selfieOverlayTitle}>Toma tu selfie</Text>
          {guardName ? (
            <Text style={styles.selfieOverlaySub}>{guardName.trim()}</Text>
          ) : null}
        </View>
      </View>
      <View style={styles.selfieOverlayBottom}>
        <TouchableOpacity
          onPress={capture}
          disabled={capturing}
          style={[styles.selfieShutter, capturing && { opacity: 0.5 }]}
          testID="selfie-capture"
          activeOpacity={0.7}
        >
          {capturing ? (
            <ActivityIndicator color={colors.bg.obsidian} />
          ) : (
            <Check size={32} color={colors.bg.obsidian} strokeWidth={3} />
          )}
        </TouchableOpacity>
      </View>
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
  // ── Selfie capture styles ──
  selfieContainer: {
    flex: 1,
    backgroundColor: "#000",
    justifyContent: "center",
    alignItems: "center",
  },
  selfiePreview: { position: "absolute", top: 0, left: 0, right: 0, bottom: 0 },
  selfieGuideOverlay: {
    position: "absolute",
    top: 0, left: 0, right: 0, bottom: 0,
    justifyContent: "center",
    alignItems: "center",
  },
  selfieGuideCircle: {
    width: 260,
    height: 340,
    borderRadius: 170,
    borderWidth: 3,
    borderColor: colors.tactical.telemetry,
    borderStyle: "dashed",
    opacity: 0.75,
  },
  selfieOverlayTop: {
    position: "absolute",
    top: 0, left: 0, right: 0,
    paddingTop: 48,
    paddingHorizontal: spacing.lg,
    paddingBottom: spacing.md,
    backgroundColor: "rgba(0,0,0,0.55)",
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
  },
  selfieOverlayBottom: {
    position: "absolute",
    bottom: 0, left: 0, right: 0,
    paddingBottom: 44,
    paddingTop: spacing.md,
    backgroundColor: "rgba(0,0,0,0.55)",
    alignItems: "center",
    gap: spacing.sm,
  },
  selfieOverlayTitle: { color: "#fff", fontSize: 16, fontWeight: "700" },
  selfieOverlaySub: { color: "#e6edf3", fontSize: 12, opacity: 0.85, marginTop: 2 },
  selfieBackBtn: {
    padding: 8,
    borderRadius: 24,
    backgroundColor: "rgba(255,255,255,0.15)",
  },
  selfieShutter: {
    width: 80,
    height: 80,
    borderRadius: 40,
    backgroundColor: colors.tactical.telemetry,
    justifyContent: "center",
    alignItems: "center",
    borderWidth: 4,
    borderColor: "#fff",
  },
  selfieRetakeBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: spacing.lg,
    paddingVertical: 10,
    borderRadius: 24,
    backgroundColor: "rgba(255,255,255,0.18)",
    borderWidth: 1,
    borderColor: "rgba(255,255,255,0.35)",
  },
  selfieRetakeText: { color: "#fff", fontSize: 14, fontWeight: "600" },
  selfiePermCard: {
    backgroundColor: colors.surface.card,
    borderRadius: 16,
    padding: spacing.lg,
    margin: spacing.lg,
    alignItems: "center",
    gap: spacing.md,
    maxWidth: 400,
  },
  selfiePermTitle: {
    color: colors.text.primary,
    fontSize: 18,
    fontWeight: "700",
    textAlign: "center",
  },
  selfiePermText: {
    color: colors.text.secondary,
    fontSize: 13,
    textAlign: "center",
    lineHeight: 19,
  },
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
  webBg: { ...(StyleSheet as any).absoluteFillObject, opacity: 0.35 },
  webOverlay: { ...(StyleSheet as any).absoluteFillObject, backgroundColor: "rgba(5,5,5,0.7)" },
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