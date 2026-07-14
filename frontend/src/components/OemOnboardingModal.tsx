/**
 * OemOnboardingModal (SIX SIGMA Iter 42 — Fix #15)
 * ═══════════════════════════════════════════════════════════════════════
 * Modal bloqueante que aparece en el PRIMER inicio del guardia en un
 * dispositivo con OEM manager agresivo (Xiaomi/HyperOS, Samsung One UI,
 * Huawei/EMUI, Honor/MagicOS, Oppo/ColorOS, Vivo/FuntouchOS).
 *
 * Root cause del kill nocturno + FORCE STOP + password prompt:
 *   • HyperOS SecurityCenter ejecuta FORCE STOP + wipe de app data
 *   • One UI mueve app a "Deep Sleeping Apps" tras horas de inactividad
 *   • Estas restricciones NO se pueden esquivar solo con código — el
 *     usuario DEBE configurar manualmente los toggles OEM específicos.
 *
 * Este onboarding EXPLICA al guardia exactamente qué hacer, y no le
 * permite continuar hasta que confirme haberlo hecho.
 *
 * FLUJO:
 *   1. Al montar, chequea si el dispositivo es OEM problemático
 *   2. Chequea flag `sentinelx_oem_onboarding_completed_v1`
 *   3. Si problemático + no completado → muestra modal bloqueante
 *   4. Usuario lee instrucciones específicas de su marca
 *   5. Botón "Abrir configuración" dispara los deeplinks OEM (via
 *      openBatteryOptOem del oemBatteryHelper — que activa Fix #10)
 *   6. Al volver, checkbox "Ya lo configuré" se habilita
 *   7. Botón "Continuar" solo funciona con el check marcado
 *   8. Escribe el flag y desmonta
 *
 * IMPORTANTE:
 *   • Version-gated: si cambiamos las instrucciones, incrementar "_v1"
 *   • Solo aparece a guardias que HAYAN iniciado GPS (o al primer login)
 *   • Sin native build: 100% JS + deeplinks OEM existentes
 *   • TODO futuro: agregar screenshots reales que provee el operador
 */

import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  View,
  Text,
  TouchableOpacity,
  Modal,
  ScrollView,
  StyleSheet,
  Platform,
} from "react-native";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { AlertTriangle, CheckCircle2, ExternalLink, ShieldCheck } from "lucide-react-native";
import { getOemBrand, openBatteryOptimizationSettings, openAutostartSettings } from "@/src/gps/oemBatteryHelper";

const ONBOARDING_KEY = "sentinelx_oem_onboarding_completed_v1";

// Marcas que requieren onboarding específico. Motorola/Sony/Nothing/Pixel
// no lo necesitan (usan AOSP puro que respeta foregroundServiceType).
const OEM_BRANDS_REQUIRING_ONBOARDING = new Set([
  "xiaomi",
  "samsung",
  "huawei",
  "honor",
  "oppo",
  "vivo",
]);

type BrandInstructions = {
  brand: string;
  displayName: string;
  criticality: "critical" | "high" | "medium";
  steps: string[];
  requiresAutostart: boolean;
};

function getInstructionsFor(brand: string): BrandInstructions | null {
  switch (brand) {
    case "xiaomi":
      return {
        brand,
        displayName: "Xiaomi / Redmi / POCO (HyperOS / MIUI)",
        criticality: "critical",
        requiresAutostart: true,
        steps: [
          "1. Toca «Abrir Batería» → busca «SentinelX» → selecciona «Sin restricciones».",
          "2. Toca «Abrir Autostart» → activa el switch de SentinelX (color azul).",
          "3. En Ajustes → Apps → SentinelX → asegúrate de que «Ejecutar en segundo plano» esté ACTIVADO.",
          "4. Ve a HyperOS SecurityCenter → Cleaner → excluye SentinelX de la limpieza automática.",
        ],
      };
    case "samsung":
      return {
        brand,
        displayName: "Samsung Galaxy (One UI)",
        criticality: "high",
        requiresAutostart: false,
        steps: [
          "1. Toca «Abrir Batería» → busca «SentinelX» → selecciona «Sin restricciones» (Unrestricted).",
          "2. Ajustes → Batería y cuidado del dispositivo → Batería → Límites de uso en segundo plano.",
          "3. Verifica que SentinelX NO esté en la lista «Apps que duermen» ni «Apps en suspensión profunda».",
          "4. Si aparece, tócala y selecciona «Quitar».",
        ],
      };
    case "huawei":
    case "honor":
      return {
        brand,
        displayName: brand === "honor" ? "Honor (MagicOS)" : "Huawei (EMUI / HarmonyOS)",
        criticality: "critical",
        requiresAutostart: true,
        steps: [
          "1. Toca «Abrir Batería» → busca «SentinelX» → activa «Sin restricciones».",
          "2. Toca «Abrir Autostart» → activa los 3 switches (Auto-launch, Secondary launch, Run in background).",
          "3. En Ajustes → Batería → Optimización de batería → SentinelX → No permitir.",
        ],
      };
    case "oppo":
      return {
        brand,
        displayName: "Oppo / Realme / OnePlus (ColorOS)",
        criticality: "high",
        requiresAutostart: true,
        steps: [
          "1. Toca «Abrir Batería» → busca «SentinelX» → activa «Permitir ejecutar en segundo plano».",
          "2. Toca «Abrir Autostart» → activa el switch de SentinelX.",
          "3. Ajustes → Batería → Ahorro inteligente → Excepciones → agrega SentinelX.",
        ],
      };
    case "vivo":
      return {
        brand,
        displayName: "Vivo / iQOO (FuntouchOS / OriginOS)",
        criticality: "high",
        requiresAutostart: true,
        steps: [
          "1. Toca «Abrir Batería» → busca «SentinelX» → «Alto consumo permitido».",
          "2. Toca «Abrir Autostart» → activa el switch de SentinelX.",
          "3. Ajustes → Batería → Administrar consumo → SentinelX → «Permitir todo».",
        ],
      };
    default:
      return null;
  }
}

export function OemOnboardingModal() {
  const [visible, setVisible] = useState<boolean>(false);
  const [ready, setReady] = useState<boolean>(false);
  const [instructions, setInstructions] = useState<BrandInstructions | null>(null);
  const [openedBattery, setOpenedBattery] = useState<boolean>(false);
  const [openedAutostart, setOpenedAutostart] = useState<boolean>(false);
  const [confirmed, setConfirmed] = useState<boolean>(false);
  const [busy, setBusy] = useState<boolean>(false);

  // Chequeo inicial: OEM problemático + no completado
  useEffect(() => {
    (async () => {
      if (Platform.OS !== "android") { setReady(true); return; }
      try {
        const done = await AsyncStorage.getItem(ONBOARDING_KEY);
        if (done === "1") { setReady(true); return; }
        const brand = getOemBrand();
        if (!OEM_BRANDS_REQUIRING_ONBOARDING.has(brand)) {
          // Marca no problemática → marcar como completado silencioso
          await AsyncStorage.setItem(ONBOARDING_KEY, "1");
          setReady(true);
          return;
        }
        const inst = getInstructionsFor(brand);
        if (!inst) { setReady(true); return; }
        setInstructions(inst);
        setVisible(true);
        setReady(true);
      } catch {
        setReady(true);
      }
    })();
  }, []);

  const handleOpenBattery = useCallback(async () => {
    if (busy) return;
    setBusy(true);
    try {
      await openBatteryOptimizationSettings();
      setOpenedBattery(true);
    } catch {
      // el deeplink OEM ya reporta al log; si falla, permitimos avanzar
      setOpenedBattery(true);
    } finally {
      setBusy(false);
    }
  }, [busy]);

  const handleOpenAutostart = useCallback(async () => {
    if (busy) return;
    setBusy(true);
    try {
      await openAutostartSettings();
      setOpenedAutostart(true);
    } catch {
      setOpenedAutostart(true);
    } finally {
      setBusy(false);
    }
  }, [busy]);

  const canContinue = useMemo(() => {
    if (!instructions) return false;
    if (!openedBattery) return false;
    if (instructions.requiresAutostart && !openedAutostart) return false;
    return confirmed;
  }, [instructions, openedBattery, openedAutostart, confirmed]);

  const handleContinue = useCallback(async () => {
    try {
      await AsyncStorage.setItem(ONBOARDING_KEY, "1");
    } catch {}
    setVisible(false);
  }, []);

  if (!ready || !visible || !instructions) return null;

  const critColor =
    instructions.criticality === "critical" ? "#dc2626"
    : instructions.criticality === "high" ? "#f97316"
    : "#eab308";

  return (
    <Modal
      visible={visible}
      transparent
      animationType="fade"
      statusBarTranslucent
      onRequestClose={() => { /* bloqueante */ }}
    >
      <View style={styles.overlay}>
        <View style={styles.card}>
          <View style={[styles.header, { backgroundColor: critColor }]}>
            <ShieldCheck size={22} color="#fff" />
            <View style={{ flex: 1 }}>
              <Text style={styles.headerTitle}>Configuración obligatoria</Text>
              <Text style={styles.headerSubtitle}>{instructions.displayName}</Text>
            </View>
          </View>

          <ScrollView style={styles.body} contentContainerStyle={{ padding: 16 }}>
            <View style={styles.warnBox}>
              <AlertTriangle size={16} color={critColor} />
              <Text style={[styles.warnText, { color: critColor }]}>
                Tu dispositivo restringe apps en segundo plano por defecto.
                Sin estos ajustes, SentinelX dejará de rastrear tu ubicación
                durante turnos largos y podrías perder tu registro operativo.
              </Text>
            </View>

            <Text style={styles.sectionTitle}>Pasos a seguir:</Text>
            {instructions.steps.map((step, i) => (
              <Text key={i} style={styles.step}>{step}</Text>
            ))}

            <View style={styles.actionsRow}>
              <TouchableOpacity
                onPress={handleOpenBattery}
                disabled={busy}
                style={[styles.actionBtn, openedBattery && styles.actionBtnDone]}
              >
                {openedBattery ? <CheckCircle2 size={16} color="#16a34a" /> : <ExternalLink size={16} color="#3b82f6" />}
                <Text style={[styles.actionText, openedBattery && { color: "#16a34a" }]}>
                  {openedBattery ? "Batería abierta" : "Abrir Batería"}
                </Text>
              </TouchableOpacity>

              {instructions.requiresAutostart && (
                <TouchableOpacity
                  onPress={handleOpenAutostart}
                  disabled={busy}
                  style={[styles.actionBtn, openedAutostart && styles.actionBtnDone]}
                >
                  {openedAutostart ? <CheckCircle2 size={16} color="#16a34a" /> : <ExternalLink size={16} color="#3b82f6" />}
                  <Text style={[styles.actionText, openedAutostart && { color: "#16a34a" }]}>
                    {openedAutostart ? "Autostart abierto" : "Abrir Autostart"}
                  </Text>
                </TouchableOpacity>
              )}
            </View>

            {openedBattery && (!instructions.requiresAutostart || openedAutostart) && (
              <TouchableOpacity
                onPress={() => setConfirmed(!confirmed)}
                style={styles.checkboxRow}
              >
                <View style={[styles.checkbox, confirmed && styles.checkboxOn]}>
                  {confirmed && <CheckCircle2 size={14} color="#fff" />}
                </View>
                <Text style={styles.checkboxText}>
                  He configurado todos los pasos correctamente.
                </Text>
              </TouchableOpacity>
            )}
          </ScrollView>

          <View style={styles.footer}>
            <TouchableOpacity
              onPress={handleContinue}
              disabled={!canContinue}
              style={[styles.continueBtn, !canContinue && styles.continueBtnDisabled]}
            >
              <Text style={styles.continueBtnText}>Continuar</Text>
            </TouchableOpacity>
          </View>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  overlay: {
    flex: 1,
    backgroundColor: "rgba(0,0,0,0.85)",
    justifyContent: "center",
    alignItems: "center",
    padding: 20,
  },
  card: {
    width: "100%",
    maxWidth: 480,
    maxHeight: "90%",
    backgroundColor: "#fff",
    borderRadius: 14,
    overflow: "hidden",
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    padding: 14,
  },
  headerTitle: { color: "#fff", fontSize: 15, fontWeight: "700" },
  headerSubtitle: { color: "#fff", fontSize: 12, opacity: 0.9 },
  body: { maxHeight: 500 },
  warnBox: {
    flexDirection: "row",
    gap: 8,
    padding: 10,
    backgroundColor: "#fef2f2",
    borderRadius: 8,
    marginBottom: 12,
    borderWidth: 1,
    borderColor: "#fecaca",
  },
  warnText: { flex: 1, fontSize: 12, lineHeight: 17 },
  sectionTitle: { fontSize: 13, fontWeight: "700", color: "#334155", marginBottom: 8, marginTop: 4 },
  step: { fontSize: 13, color: "#475569", lineHeight: 20, marginBottom: 6 },
  actionsRow: { flexDirection: "row", gap: 8, marginTop: 12, flexWrap: "wrap" },
  actionBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    borderWidth: 1,
    borderColor: "#3b82f6",
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    minHeight: 40,
  },
  actionBtnDone: { borderColor: "#16a34a", backgroundColor: "#f0fdf4" },
  actionText: { color: "#3b82f6", fontSize: 12, fontWeight: "600" },
  checkboxRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    marginTop: 16,
    padding: 10,
    backgroundColor: "#f8fafc",
    borderRadius: 8,
  },
  checkbox: {
    width: 22,
    height: 22,
    borderRadius: 5,
    borderWidth: 2,
    borderColor: "#94a3b8",
    justifyContent: "center",
    alignItems: "center",
  },
  checkboxOn: { backgroundColor: "#16a34a", borderColor: "#16a34a" },
  checkboxText: { flex: 1, fontSize: 13, color: "#334155" },
  footer: { padding: 14, borderTopWidth: 1, borderTopColor: "#e2e8f0" },
  continueBtn: {
    backgroundColor: "#16a34a",
    borderRadius: 10,
    paddingVertical: 12,
    alignItems: "center",
    minHeight: 44,
  },
  continueBtnDisabled: { backgroundColor: "#cbd5e1" },
  continueBtnText: { color: "#fff", fontSize: 14, fontWeight: "700" },
});
