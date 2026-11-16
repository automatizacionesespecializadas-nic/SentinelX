/**
 * EditTextModal — modal para editar la descripción y las fotos de un
 * registro de Bitácora o Incidencias.
 *
 * Características:
 *  - Edita descripción (PUT {descripcion})
 *  - Permite ver, eliminar y agregar fotos (máx. 4)
 *  - Las fotos existentes y las recién tomadas se envían en
 *    `evidencias_base64`; también espejea la primera en `evidencia_base64`
 *    para compatibilidad con clientes legacy.
 *  - Llama PUT /api/v1/{resource}/{id} con whitelist (backend).
 */
import React, { useEffect, useState } from "react";
import {
  View, Text, TextInput, TouchableOpacity, StyleSheet, Modal,
  ActivityIndicator, Alert, ScrollView, Image, KeyboardAvoidingView, Platform,
} from "react-native";
import { X, Camera as CameraIcon } from "lucide-react-native";
import { api } from "@/src/api/client";
import { colors, spacing, radius } from "@/src/theme";
import { pickFromCameraOrGallery } from "./shared";

type Item = {
  id: string;
  descripcion: string;
  evidencias_base64?: string[];
  evidencia_base64?: string | null;
};

type Props = {
  visible: boolean;
  resource: "bitacora" | "incidencias";
  item: Item | null;
  onClose: (changed: boolean) => void;
};

const MAX_PHOTOS = 4;

export default function EditTextModal({ visible, resource, item, onClose }: Props) {
  const [text, setText] = useState(item?.descripcion || "");
  const [photos, setPhotos] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setText(item?.descripcion || "");
    const initial = Array.isArray(item?.evidencias_base64) && item.evidencias_base64.length
      ? item.evidencias_base64
      : (item?.evidencia_base64 ? [item.evidencia_base64] : []);
    setPhotos(initial.filter(Boolean).slice(0, MAX_PHOTOS));
  }, [item?.id, item?.descripcion, item?.evidencias_base64, item?.evidencia_base64]);

  const pickPhoto = async () => {
    if (photos.length >= MAX_PHOTOS) {
      Alert.alert("Límite", `Máximo ${MAX_PHOTOS} fotos por entrada.`);
      return;
    }
    // EditTextModal es admin-edit (poco frecuente). Pedimos base64
    // explícitamente porque el backend PUT admin aún acepta data URI.
    const p = await pickFromCameraOrGallery({ includeBase64: true });
    if (p?.base64) setPhotos((arr) => [...arr, p.base64 as string].slice(0, MAX_PHOTOS));
  };
  const removePhoto = (idx: number) => setPhotos((arr) => arr.filter((_, i) => i !== idx));

  const submit = async () => {
    const cleaned = text.trim();
    if (!item) return;
    if (!cleaned) {
      Alert.alert("Texto requerido", "La descripción no puede estar vacía.");
      return;
    }
    setSaving(true);
    // Quitamos cualquier prefijo "data:..." que pudiera quedar para enviar
    // sólo el raw base64 esperado por el backend.
    const cleanPhotos = photos.map((p) => {
      const i = p.indexOf(",");
      return i >= 0 && p.startsWith("data:") ? p.slice(i + 1) : p;
    });
    const body: Record<string, any> = {
      descripcion: cleaned,
      evidencias_base64: cleanPhotos,
      evidencia_base64: cleanPhotos[0] || null,
    };
    const res = await api.update(resource, item.id, body);
    setSaving(false);
    if (res.ok) onClose(true);
    else Alert.alert("No se pudo guardar", (res as any).error || "Error de red");
  };

  return (
    <Modal visible={visible} animationType="slide" transparent onRequestClose={() => onClose(false)}>
      <KeyboardAvoidingView
        style={editModalStyles.backdrop}
        behavior={Platform.OS === "ios" ? "padding" : "height"}
      >
        <View style={editModalStyles.sheet}>
          <View style={editModalStyles.header}>
            <Text style={editModalStyles.title}>Editar {resource === "incidencias" ? "incidencia" : "bitácora"}</Text>
            <TouchableOpacity onPress={() => onClose(false)} disabled={saving}>
              <X size={22} color={colors.text.secondary} />
            </TouchableOpacity>
          </View>
          <ScrollView
            contentContainerStyle={{ gap: spacing.md }}
            keyboardShouldPersistTaps="handled"
            keyboardDismissMode="on-drag"
          >
            <TextInput
              style={editModalStyles.input}
              value={text} onChangeText={setText}
              multiline placeholder="Descripción"
              placeholderTextColor={colors.text.muted}
              autoFocus editable={!saving} maxLength={2000}
            />

            {/* Sección de fotos */}
            <View style={{ gap: 6 }}>
              <Text style={editModalStyles.sectionLabel}>
                Fotos · {photos.length}/{MAX_PHOTOS}
              </Text>
              {photos.length > 0 && (
                <View style={editModalStyles.photoGrid}>
                  {photos.map((p, idx) => {
                    const uri = p.startsWith("data:") ? p : `data:image/jpeg;base64,${p}`;
                    return (
                      <View key={idx} style={editModalStyles.photoCell}>
                        <Image source={{ uri }} style={editModalStyles.photo} resizeMode="contain" />
                        <TouchableOpacity
                          onPress={() => removePhoto(idx)}
                          style={editModalStyles.photoDelete}
                          hitSlop={8}
                          disabled={saving}
                          testID={`edit-photo-remove-${idx}`}
                        >
                          <X size={14} color="#fff" />
                        </TouchableOpacity>
                      </View>
                    );
                  })}
                </View>
              )}
              <TouchableOpacity
                style={[editModalStyles.pickBtn, (photos.length >= MAX_PHOTOS || saving) && { opacity: 0.4 }]}
                onPress={pickPhoto}
                disabled={photos.length >= MAX_PHOTOS || saving}
                testID="edit-photo-add"
              >
                <CameraIcon size={16} color={colors.tactical.telemetry} />
                <Text style={editModalStyles.pickBtnText}>
                  {photos.length >= MAX_PHOTOS ? "Límite alcanzado" : "Agregar foto"}
                </Text>
              </TouchableOpacity>
            </View>
          </ScrollView>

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
      </KeyboardAvoidingView>
    </Modal>
  );
}

const editModalStyles = StyleSheet.create({
  backdrop: { flex: 1, backgroundColor: "rgba(0,0,0,0.6)", justifyContent: "flex-end" },
  sheet: {
    backgroundColor: colors.surface.card,
    borderTopLeftRadius: radius.lg, borderTopRightRadius: radius.lg,
    padding: spacing.lg, gap: spacing.md, maxHeight: "92%",
  },
  header: { flexDirection: "row", alignItems: "center", justifyContent: "space-between" },
  title: { color: colors.text.primary, fontWeight: "700", fontSize: 16 },
  input: {
    minHeight: 100,
    backgroundColor: colors.bg.charcoal,
    borderWidth: 1, borderColor: colors.surface.border,
    borderRadius: radius.md, padding: spacing.md,
    color: colors.text.primary, textAlignVertical: "top",
  },
  sectionLabel: { color: colors.text.secondary, fontSize: 12, fontWeight: "700", letterSpacing: 0.3 },
  photoGrid: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  photoCell: {
    position: "relative",
    width: 100, height: 100,
    borderRadius: radius.sm,
    backgroundColor: "#000",
    overflow: "hidden",
    borderWidth: 1, borderColor: colors.surface.border,
  },
  photo: { width: "100%", height: "100%" },
  photoDelete: {
    position: "absolute" as any, top: 4, right: 4,
    width: 22, height: 22, borderRadius: 11,
    backgroundColor: colors.tactical.panic,
    alignItems: "center", justifyContent: "center",
    borderWidth: 1, borderColor: "#fff",
  },
  pickBtn: {
    flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 8,
    paddingVertical: 10,
    borderRadius: radius.md,
    borderWidth: 1, borderColor: colors.tactical.telemetry,
    backgroundColor: colors.tactical.telemetry + "12",
  },
  pickBtnText: { color: colors.tactical.telemetry, fontWeight: "700", fontSize: 13 },
  actions: { flexDirection: "row", gap: spacing.sm, justifyContent: "flex-end" },
  btn: { paddingHorizontal: spacing.lg, paddingVertical: spacing.sm, borderRadius: radius.md, minWidth: 100, alignItems: "center" },
  btnCancel: { borderWidth: 1, borderColor: colors.surface.border, backgroundColor: "transparent" },
  btnCancelText: { color: colors.text.secondary, fontWeight: "600" },
  btnSave: { backgroundColor: colors.tactical.telemetry },
  btnSaveText: { color: colors.bg.obsidian, fontWeight: "700" },
});
