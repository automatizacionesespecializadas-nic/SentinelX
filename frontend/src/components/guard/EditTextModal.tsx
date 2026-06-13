/**
 * EditTextModal — modal reutilizable para editar la descripción de un
 * registro de Bitácora o Incidencia. Llama PUT /api/v1/{resource}/{id}
 * con sólo {descripcion}. El backend valida ownership + whitelist.
 */
import React, { useEffect, useState } from "react";
import { View, Text, TextInput, TouchableOpacity, StyleSheet, Modal, ActivityIndicator, Alert } from "react-native";
import { X } from "lucide-react-native";
import { api } from "@/src/api/client";
import { colors, spacing, radius } from "@/src/theme";

type Props = {
  visible: boolean;
  resource: "bitacora" | "incidencias";
  item: { id: string; descripcion: string } | null;
  onClose: (changed: boolean) => void;
};

export default function EditTextModal({ visible, resource, item, onClose }: Props) {
  const [text, setText] = useState(item?.descripcion || "");
  const [saving, setSaving] = useState(false);

  useEffect(() => { setText(item?.descripcion || ""); }, [item?.id, item?.descripcion]);

  const submit = async () => {
    const cleaned = text.trim();
    if (!item) return;
    if (!cleaned) {
      Alert.alert("Texto requerido", "La descripción no puede estar vacía.");
      return;
    }
    if (cleaned === (item.descripcion || "").trim()) {
      onClose(false);
      return;
    }
    setSaving(true);
    const res = await api.update(resource, item.id, { descripcion: cleaned });
    setSaving(false);
    if (res.ok) onClose(true);
    else Alert.alert("No se pudo guardar", (res as any).error || "Error de red");
  };

  return (
    <Modal visible={visible} animationType="slide" transparent onRequestClose={() => onClose(false)}>
      <View style={editModalStyles.backdrop}>
        <View style={editModalStyles.sheet}>
          <View style={editModalStyles.header}>
            <Text style={editModalStyles.title}>Editar descripción</Text>
            <TouchableOpacity onPress={() => onClose(false)} disabled={saving}>
              <X size={22} color={colors.text.secondary} />
            </TouchableOpacity>
          </View>
          <TextInput
            style={editModalStyles.input}
            value={text} onChangeText={setText}
            multiline placeholder="Descripción"
            placeholderTextColor={colors.text.muted}
            autoFocus editable={!saving} maxLength={2000}
          />
          <View style={editModalStyles.actions}>
            <TouchableOpacity
              style={[editModalStyles.btn, editModalStyles.btnCancel]}
              onPress={() => onClose(false)} disabled={saving}
            >
              <Text style={editModalStyles.btnCancelText}>Cancelar</Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={[editModalStyles.btn, editModalStyles.btnSave]}
              onPress={submit} disabled={saving}
            >
              {saving
                ? <ActivityIndicator color={colors.bg.obsidian} />
                : <Text style={editModalStyles.btnSaveText}>Guardar</Text>}
            </TouchableOpacity>
          </View>
        </View>
      </View>
    </Modal>
  );
}

const editModalStyles = StyleSheet.create({
  backdrop: { flex: 1, backgroundColor: "rgba(0,0,0,0.6)", justifyContent: "flex-end" },
  sheet: {
    backgroundColor: colors.surface.card,
    borderTopLeftRadius: radius.lg, borderTopRightRadius: radius.lg,
    padding: spacing.lg, gap: spacing.md,
  },
  header: { flexDirection: "row", alignItems: "center", justifyContent: "space-between" },
  title: { color: colors.text.primary, fontWeight: "700", fontSize: 16 },
  input: {
    minHeight: 140,
    backgroundColor: colors.bg.charcoal,
    borderWidth: 1, borderColor: colors.surface.border,
    borderRadius: radius.md, padding: spacing.md,
    color: colors.text.primary, textAlignVertical: "top",
  },
  actions: { flexDirection: "row", gap: spacing.sm, justifyContent: "flex-end" },
  btn: { paddingHorizontal: spacing.lg, paddingVertical: spacing.sm, borderRadius: radius.md, minWidth: 100, alignItems: "center" },
  btnCancel: { borderWidth: 1, borderColor: colors.surface.border, backgroundColor: "transparent" },
  btnCancelText: { color: colors.text.secondary, fontWeight: "600" },
  btnSave: { backgroundColor: colors.tactical.telemetry },
  btnSaveText: { color: colors.bg.obsidian, fontWeight: "700" },
});
