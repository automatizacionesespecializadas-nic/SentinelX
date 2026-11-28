/**
 * Sentinel X — OEM Setup Screen
 *
 * Onboarding por marca para desactivar los killers de batería agresivos
 * (MIUI, EMUI, MagicOS, ColorOS, FuntouchOS, OneUI, OxygenOS).
 * Se muestra opcionalmente desde el GuardScreen / dashboard.
 */
import React, { useMemo, useState, useCallback } from "react";
import {
  View, Text, StyleSheet, ScrollView, TouchableOpacity, Platform,
  Alert,
} from "react-native";
import { Stack, router } from "expo-router";
import { SafeAreaView } from "react-native-safe-area-context";
import { ChevronLeft, Battery, Zap, AlertTriangle, CheckCircle2, ExternalLink } from "lucide-react-native";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { colors, spacing, radius, typography } from "@/src/theme";
import { detectBrand, getOemGuide, type OemBrand } from "@/src/utils/oemBattery";

const ACK_KEY = "sx_oem_onboarding_acked_v1";

const BRAND_OPTIONS: { code: OemBrand; label: string }[] = [
  { code: "xiaomi", label: "Xiaomi / Redmi / POCO" },
  { code: "samsung", label: "Samsung" },
  { code: "huawei", label: "Huawei" },
  { code: "honor", label: "Honor" },
  { code: "oppo", label: "OPPO" },
  { code: "realme", label: "Realme" },
  { code: "vivo", label: "Vivo / iQOO" },
  { code: "oneplus", label: "OnePlus" },
  { code: "motorola", label: "Motorola" },
  { code: "google", label: "Google Pixel" },
  { code: "nothing", label: "Nothing" },
  { code: "generic", label: "Otro / No sé" },
];

export default function OemSetupScreen() {
  const detected = useMemo(() => detectBrand(), []);
  const [brand, setBrand] = useState<OemBrand>(detected);
  const [picker, setPicker] = useState(false);
  const guide = useMemo(() => getOemGuide(brand), [brand]);

  const sevStyle = useMemo(() => {
    if (guide.severity === "alta") return { color: colors.tactical.panic, label: "Alta" };
    if (guide.severity === "media") return { color: colors.tactical.warning, label: "Media" };
    return { color: colors.tactical.safe, label: "Baja" };
  }, [guide.severity]);

  const markDone = useCallback(async () => {
    try {
      // SX — Setear AMBAS banderas que la app consulta para decidir si
      // mostrar el aviso de configuración:
      //   - `sx_oem_onboarding_acked_v1` → tracking propio de esta pantalla
      //   - `sentinelx_battery_opt_ok`   → bandera que mira el banner del
      //     GuardScreen (PermissionGuideBanner). Sin esto, el usuario
      //     completaba el onboarding y el banner seguía apareciendo.
      // AsyncStorage sobrevive a cerrar app, reboot y matar proceso. Solo
      // se limpia con "Borrar datos" o desinstalar/reinstalar. Comportamiento
      // explícitamente pedido por el usuario.
      await Promise.all([
        AsyncStorage.setItem(ACK_KEY, "1"),
        AsyncStorage.setItem("sentinelx_battery_opt_ok", "1"),
      ]);
    } catch {}
    Alert.alert(
      "Listo",
      "Marcamos tu dispositivo como configurado. No volveremos a pedir estos pasos salvo que borres los datos de la app o la reinstales. Si el servicio se te corta igual, podés volver a esta pantalla cuando quieras.",
      [{ text: "OK", onPress: () => router.back() }],
    );
  }, []);

  if (Platform.OS === "ios") {
    return (
      <SafeAreaView style={styles.container}>
        <Stack.Screen options={{ title: "Ajustes recomendados" }} />
        <View style={{ padding: spacing.md }}>
          <Text style={styles.iosNote}>
            En iOS, Sentinel X no necesita configuración adicional por marca.
            El sistema ya respeta el servicio en primer plano siempre que
            el permiso de ubicación esté en <Text style={{ fontWeight: "700" }}>“Siempre”</Text>.
          </Text>
          <TouchableOpacity style={styles.primaryBtn} onPress={() => router.back()}>
            <Text style={styles.primaryBtnText}>Entendido</Text>
          </TouchableOpacity>
        </View>
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView style={styles.container} edges={["top"]}>
      <Stack.Screen options={{ title: "Ajustes recomendados" }} />

      {/* HEADER */}
      <View style={styles.header}>
        <TouchableOpacity onPress={() => router.back()} style={styles.backBtn} hitSlop={12}>
          <ChevronLeft size={22} color={colors.text.primary} />
        </TouchableOpacity>
        <Text style={styles.headerTitle}>Mantener GPS activo</Text>
        <View style={{ width: 22 }} />
      </View>

      <ScrollView contentContainerStyle={{ padding: spacing.md, paddingBottom: 40, gap: spacing.md }}>
        {/* Intro */}
        <View style={styles.introCard}>
          <Zap size={20} color={colors.tactical.telemetry} />
          <Text style={styles.introText}>
            Algunos fabricantes aplican “ahorro de batería” agresivo que mata el
            servicio de GPS aunque Sentinel X siga corriendo correctamente. Estos
            pasos aseguran que el servicio no se detenga durante el turno.
          </Text>
        </View>

        {/* Selector de marca */}
        <View style={styles.brandCard}>
          <Text style={styles.brandCardLabel}>Marca detectada</Text>
          <TouchableOpacity style={styles.brandPicker} onPress={() => setPicker((v) => !v)}>
            <Text style={styles.brandPickerText}>{guide.displayName}</Text>
            <Text style={styles.brandPickerChevron}>{picker ? "▲" : "▼"}</Text>
          </TouchableOpacity>
          {picker && (
            <View style={styles.brandList}>
              {BRAND_OPTIONS.map((b) => {
                const active = b.code === brand;
                return (
                  <TouchableOpacity
                    key={b.code}
                    onPress={() => { setBrand(b.code); setPicker(false); }}
                    style={[
                      styles.brandItem,
                      active && { backgroundColor: colors.tactical.telemetry + "22" },
                    ]}
                  >
                    <Text style={[styles.brandItemText, active && { color: colors.tactical.telemetry, fontWeight: "700" }]}>
                      {b.label}
                    </Text>
                    {b.code === detected && (
                      <Text style={styles.brandDetectedTag}>  ← detectado</Text>
                    )}
                  </TouchableOpacity>
                );
              })}
            </View>
          )}
        </View>

        {/* Severidad */}
        <View style={[styles.sevCard, { borderColor: sevStyle.color + "88" }]}>
          <AlertTriangle size={18} color={sevStyle.color} />
          <Text style={[styles.sevText, { color: colors.text.primary }]}>
            Intervención requerida:{" "}
            <Text style={{ color: sevStyle.color, fontWeight: "700" }}>{sevStyle.label}</Text>
          </Text>
        </View>

        {/* Acciones (botones que abren directo el intent del OEM) */}
        {guide.actions.length > 0 && (
          <View style={styles.section}>
            <Text style={styles.sectionTitle}>Atajos directos</Text>
            <Text style={styles.sectionHint}>
              Tocá un botón para abrir directo el ajuste. Si el modelo no expone
              esa pantalla, abre los ajustes de la app como respaldo.
            </Text>
            <View style={{ gap: 8, marginTop: 8 }}>
              {guide.actions.map((a) => (
                <TouchableOpacity
                  key={a.key}
                  style={styles.actionBtn}
                  onPress={async () => {
                    try { await a.run(); } catch { /* silent */ }
                  }}
                >
                  <Battery size={16} color={colors.tactical.telemetry} />
                  <Text style={styles.actionBtnText}>{a.label}</Text>
                  <ExternalLink size={14} color={colors.text.muted} />
                </TouchableOpacity>
              ))}
            </View>
          </View>
        )}

        {/* Steps */}
        <View style={styles.section}>
          <Text style={styles.sectionTitle}>Pasos a seguir</Text>
          <View style={{ gap: 10, marginTop: 8 }}>
            {guide.steps.map((s, i) => (
              <View key={i} style={styles.stepRow}>
                <View style={styles.stepNumber}>
                  <Text style={styles.stepNumberText}>{i + 1}</Text>
                </View>
                <Text style={styles.stepText}>{s}</Text>
              </View>
            ))}
          </View>
        </View>

        {/* Done */}
        <TouchableOpacity style={styles.primaryBtn} onPress={markDone}>
          <CheckCircle2 size={18} color="#fff" />
          <Text style={styles.primaryBtnText}>Ya lo hice — ocultar este aviso</Text>
        </TouchableOpacity>

        <Text style={styles.footerHint}>
          Marca · <Text style={{ color: colors.text.secondary }}>{brand}</Text>  ·  No volveremos a pedir estos pasos salvo que borres los datos de la app o la reinstales.
        </Text>
      </ScrollView>
    </SafeAreaView>
  );
}

/** Helper reusable: ¿se mostró ya el onboarding? */
export async function wasOemOnboardingAcked(): Promise<boolean> {
  try {
    const v = await AsyncStorage.getItem(ACK_KEY);
    return v === "1";
  } catch { return false; }
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.bg.obsidian },
  header: {
    flexDirection: "row", alignItems: "center", justifyContent: "space-between",
    paddingHorizontal: spacing.md, paddingVertical: spacing.sm,
    borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.surface.border,
  },
  backBtn: { padding: 4 },
  headerTitle: { color: colors.text.primary, fontSize: 16, fontWeight: "700" },

  introCard: {
    flexDirection: "row", gap: spacing.sm, padding: spacing.md,
    backgroundColor: colors.surface.elevated, borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth, borderColor: colors.surface.border,
    alignItems: "flex-start",
  },
  introText: { color: colors.text.secondary, fontSize: 13, lineHeight: 19, flex: 1 },

  brandCard: {
    padding: spacing.md, backgroundColor: colors.surface.elevated,
    borderRadius: radius.md, borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.surface.border, gap: 8,
  },
  brandCardLabel: {
    color: colors.text.muted, fontSize: 10, fontWeight: "700", letterSpacing: 0.5,
  },
  brandPicker: {
    flexDirection: "row", alignItems: "center", justifyContent: "space-between",
    paddingVertical: 10, paddingHorizontal: 12,
    borderRadius: radius.sm, borderWidth: 1, borderColor: colors.surface.border,
    backgroundColor: colors.bg.charcoal,
  },
  brandPickerText: { color: colors.text.primary, fontSize: 14, fontWeight: "600" },
  brandPickerChevron: { color: colors.text.muted, fontSize: 12 },
  brandList: {
    borderRadius: radius.sm, borderWidth: 1, borderColor: colors.surface.border,
    backgroundColor: colors.bg.charcoal, overflow: "hidden",
  },
  brandItem: {
    paddingVertical: 10, paddingHorizontal: 12,
    borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.surface.border,
    flexDirection: "row", alignItems: "center",
  },
  brandItemText: { color: colors.text.secondary, fontSize: 13 },
  brandDetectedTag: { color: colors.tactical.safe, fontSize: 11, fontStyle: "italic" },

  sevCard: {
    flexDirection: "row", alignItems: "center", gap: 8,
    paddingHorizontal: spacing.md, paddingVertical: 10,
    borderRadius: radius.md, borderWidth: 1,
    backgroundColor: colors.surface.elevated,
  },
  sevText: { fontSize: 13 },

  section: {
    padding: spacing.md, backgroundColor: colors.surface.elevated,
    borderRadius: radius.md, borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.surface.border,
  },
  sectionTitle: { color: colors.text.primary, fontSize: 14, fontWeight: "700" },
  sectionHint: { color: colors.text.muted, fontSize: 12, marginTop: 4, lineHeight: 17 },

  actionBtn: {
    flexDirection: "row", alignItems: "center", gap: 10,
    paddingHorizontal: 12, paddingVertical: 12, borderRadius: radius.sm,
    backgroundColor: colors.tactical.telemetry + "15",
    borderWidth: 1, borderColor: colors.tactical.telemetry + "55",
  },
  actionBtnText: { color: colors.text.primary, fontSize: 13, fontWeight: "600", flex: 1 },

  stepRow: { flexDirection: "row", alignItems: "flex-start", gap: 10 },
  stepNumber: {
    width: 22, height: 22, borderRadius: 11,
    backgroundColor: colors.tactical.telemetry + "33",
    alignItems: "center", justifyContent: "center",
  },
  stepNumberText: { color: colors.tactical.telemetry, fontSize: 11, fontWeight: "700" },
  stepText: { color: colors.text.secondary, fontSize: 13, lineHeight: 19, flex: 1 },

  primaryBtn: {
    flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 8,
    paddingVertical: 14, borderRadius: radius.md,
    backgroundColor: colors.tactical.telemetry,
  },
  primaryBtnText: { color: "#fff", fontSize: 14, fontWeight: "700" },

  iosNote: {
    color: colors.text.secondary, fontSize: 14, lineHeight: 21,
    padding: spacing.md,
  },

  footerHint: {
    color: colors.text.muted, fontSize: 11, textAlign: "center", marginTop: 8,
  },
});
