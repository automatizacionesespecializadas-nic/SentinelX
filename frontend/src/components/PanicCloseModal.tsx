/**
 * Iter 78 (follow-up) — Modal de cierre de alerta de pánico.
 *
 * Al cerrar un pánico se debe redactar OBLIGATORIAMENTE un comentario
 * con lo sucedido y cómo se evacuó/resolvió. El backend lo valida
 * (mínimo 10 caracteres) y lo persiste en `alertas_panico.comentario_cierre`
 * junto con `cerrada_por` para auditoría.
 *
 * Usado desde:
 *   • RealtimePanels.tsx (panel web de operaciones).
 *   • app/panico/[id].tsx (detalle móvil que abre el guardia / supervisor).
 */
import React, { useState } from "react";
import {
  Modal,
  View,
  Text,
  TextInput,
  TouchableOpacity,
  ActivityIndicator,
  StyleSheet,
  Platform,
  KeyboardAvoidingView,
  ScrollView,
} from "react-native";
import { XCircle } from "lucide-react-native";
import { colors, spacing, radius, typography } from "@/src/theme";

export interface PanicCloseModalProps {
  visible: boolean;
  onCancel: () => void;
  onConfirm: (comentario: string) => Promise<void> | void;
  /** ID visible de la alerta (para el header). Opcional. */
  alertLabel?: string;
}

const MIN_LEN = 10;
const MAX_LEN = 2000;

export function PanicCloseModal({
  visible,
  onCancel,
  onConfirm,
  alertLabel,
}: PanicCloseModalProps) {
  const [comentario, setComentario] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const handleCancel = () => {
    if (busy) return;
    setComentario("");
    setError("");
    onCancel();
  };

  const handleConfirm = async () => {
    const trimmed = comentario.trim();
    if (trimmed.length < MIN_LEN) {
      setError(
        `Escribí al menos ${MIN_LEN} caracteres describiendo lo sucedido y cómo se evacuó.`,
      );
      return;
    }
    setError("");
    setBusy(true);
    try {
      await onConfirm(trimmed);
      // En éxito, el padre cierra el modal — acá solo limpiamos para
      // la próxima apertura.
      setComentario("");
    } catch (e: any) {
      setError(e?.message || "No se pudo cerrar la alerta. Intentá de nuevo.");
    } finally {
      setBusy(false);
    }
  };

  const remaining = MAX_LEN - comentario.length;

  return (
    <Modal
      visible={visible}
      transparent
      animationType="fade"
      onRequestClose={handleCancel}
    >
      <KeyboardAvoidingView
        behavior={Platform.OS === "ios" ? "padding" : undefined}
        style={styles.backdrop}
      >
        <View style={styles.card}>
          <View style={styles.header}>
            <Text style={styles.title}>Cerrar alerta de pánico</Text>
            <TouchableOpacity
              onPress={handleCancel}
              disabled={busy}
              style={styles.closeBtn}
              accessibilityLabel="Cancelar"
            >
              <XCircle size={20} color={colors.text.muted} />
            </TouchableOpacity>
          </View>

          {alertLabel ? (
            <Text style={styles.subtitle}>{alertLabel}</Text>
          ) : null}

          <ScrollView
            style={{ maxHeight: 340 }}
            keyboardShouldPersistTaps="handled"
          >
            <Text style={styles.label}>
              Describí lo sucedido y cómo se evacuó/resolvió
            </Text>
            <TextInput
              value={comentario}
              onChangeText={(t) => {
                if (t.length <= MAX_LEN) setComentario(t);
                if (error) setError("");
              }}
              placeholder="Ej: Alarma activada por intento de ingreso al puesto A. Supervisor acudió en 3 min, se solicitó apoyo policial, situación controlada 00:15. Evacuación no requerida."
              placeholderTextColor={colors.text.muted}
              multiline
              numberOfLines={6}
              editable={!busy}
              style={styles.input}
              autoFocus
              testID="panic-close-comentario"
            />
            <Text style={styles.counter}>
              {comentario.trim().length} / {MIN_LEN} mínimo · {remaining} restantes
            </Text>
            {error ? <Text style={styles.error}>{error}</Text> : null}
          </ScrollView>

          <View style={styles.actions}>
            <TouchableOpacity
              onPress={handleCancel}
              disabled={busy}
              style={[styles.btnGhost, busy && { opacity: 0.5 }]}
              testID="panic-close-cancel"
            >
              <Text style={styles.btnGhostText}>Cancelar</Text>
            </TouchableOpacity>
            <TouchableOpacity
              onPress={handleConfirm}
              disabled={busy || comentario.trim().length < MIN_LEN}
              style={[
                styles.btnPrimary,
                (busy || comentario.trim().length < MIN_LEN) && { opacity: 0.6 },
              ]}
              testID="panic-close-confirm"
            >
              {busy ? (
                <ActivityIndicator color="#fff" size="small" />
              ) : (
                <Text style={styles.btnPrimaryText}>Cerrar alerta</Text>
              )}
            </TouchableOpacity>
          </View>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: "rgba(0,0,0,0.65)",
    justifyContent: "center",
    alignItems: "center",
    padding: spacing.md,
  },
  card: {
    width: "100%",
    maxWidth: 560,
    backgroundColor: colors.surface.card,
    borderRadius: radius.lg,
    borderWidth: 1,
    borderColor: colors.surface.border,
    padding: spacing.lg,
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    marginBottom: spacing.xs,
  },
  title: {
    ...(typography.h3 as object),
    color: colors.text.primary,
  },
  subtitle: {
    ...(typography.small as object),
    color: colors.text.secondary,
    marginBottom: spacing.sm,
  },
  closeBtn: {
    padding: spacing.xs,
  },
  label: {
    ...(typography.small as object),
    color: colors.text.secondary,
    marginTop: spacing.sm,
    marginBottom: spacing.xs,
  },
  input: {
    minHeight: 130,
    borderWidth: 1,
    borderColor: colors.surface.border,
    borderRadius: radius.md,
    padding: spacing.sm,
    color: colors.text.primary,
    backgroundColor: colors.surface.elevated,
    textAlignVertical: "top",
    fontSize: 14,
    lineHeight: 20,
  },
  counter: {
    ...(typography.small as object),
    color: colors.text.muted,
    marginTop: 6,
  },
  error: {
    ...(typography.small as object),
    color: colors.tactical.panic,
    marginTop: spacing.xs,
  },
  actions: {
    flexDirection: "row",
    justifyContent: "flex-end",
    gap: spacing.sm,
    marginTop: spacing.md,
  },
  btnGhost: {
    paddingVertical: spacing.sm,
    paddingHorizontal: spacing.md,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.surface.border,
  },
  btnGhostText: {
    color: colors.text.secondary,
    fontWeight: "600",
  },
  btnPrimary: {
    paddingVertical: spacing.sm,
    paddingHorizontal: spacing.md,
    borderRadius: radius.md,
    backgroundColor: colors.tactical.panic,
    minWidth: 130,
    alignItems: "center",
  },
  btnPrimaryText: {
    color: "#fff",
    fontWeight: "700",
  },
});
