/**
 * ImagePickerField — selector de imagen con preview circular.
 * Web: galería; Native: galería o cámara.
 * Comprime/redimensiona en cliente con resizeBase64("profile") antes de
 * devolver el base64 (mantiene los payloads del CRUD pequeños).
 *
 * Extraído de CrudPanel.tsx sin cambios funcionales.
 */
import React, { useState } from "react";
import {
  View, Text, TouchableOpacity, StyleSheet, Image, ActivityIndicator,
  Platform, Alert,
} from "react-native";
import * as ImagePicker from "expo-image-picker";
import { Image as ImageIcon, Camera, FolderOpen, X } from "lucide-react-native";
import { resizeBase64 } from "@/src/utils/imageResize";
import { colors, spacing, radius } from "@/src/theme";

type Props = {
  value: string | null;
  onChange: (v: string | null) => void;
  label?: string;
};

export default function ImagePickerField({ value, onChange }: Props) {
  const [busy, setBusy] = useState(false);

  const pickFromLibrary = async () => {
    setBusy(true);
    try {
      const perm = await ImagePicker.requestMediaLibraryPermissionsAsync();
      if (!perm.granted) {
        Alert.alert("Permiso requerido", "Habilite el acceso a fotos para seleccionar una imagen.");
        return;
      }
      const res = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ImagePicker.MediaTypeOptions.Images,
        allowsEditing: true, aspect: [1, 1], quality: 0.7, base64: true,
      });
      if (!res.canceled && res.assets?.[0]?.base64) {
        const out = await resizeBase64(res.assets[0].base64, "profile");
        onChange(out);
      }
    } finally { setBusy(false); }
  };

  const takePhoto = async () => {
    setBusy(true);
    try {
      const perm = await ImagePicker.requestCameraPermissionsAsync();
      if (!perm.granted) {
        Alert.alert("Permiso requerido", "Habilite el acceso a la cámara para tomar una foto.");
        return;
      }
      const res = await ImagePicker.launchCameraAsync({
        allowsEditing: true, aspect: [1, 1], quality: 0.7, base64: true,
      });
      if (!res.canceled && res.assets?.[0]?.base64) {
        const out = await resizeBase64(res.assets[0].base64, "profile");
        onChange(out);
      }
    } finally { setBusy(false); }
  };

  return (
    <View style={imgPickerStyles.container}>
      <View style={imgPickerStyles.preview}>
        {value ? (
          <Image source={{ uri: value }} style={imgPickerStyles.thumb} resizeMode="cover" />
        ) : (
          <View style={imgPickerStyles.placeholder}>
            <ImageIcon size={28} color={colors.text.muted} />
          </View>
        )}
      </View>
      <View style={imgPickerStyles.actions}>
        <TouchableOpacity style={imgPickerStyles.btn} onPress={pickFromLibrary} disabled={busy}>
          <FolderOpen size={14} color={colors.text.primary} />
          <Text style={imgPickerStyles.btnText}>Galería</Text>
        </TouchableOpacity>
        {Platform.OS !== "web" && (
          <TouchableOpacity style={imgPickerStyles.btn} onPress={takePhoto} disabled={busy}>
            <Camera size={14} color={colors.text.primary} />
            <Text style={imgPickerStyles.btnText}>Cámara</Text>
          </TouchableOpacity>
        )}
        {value && (
          <TouchableOpacity style={[imgPickerStyles.btn, imgPickerStyles.btnDanger]} onPress={() => onChange(null)} disabled={busy}>
            <X size={14} color={colors.tactical.panic} />
            <Text style={[imgPickerStyles.btnText, { color: colors.tactical.panic }]}>Quitar</Text>
          </TouchableOpacity>
        )}
        {busy && <ActivityIndicator size="small" color={colors.tactical.telemetry} />}
      </View>
    </View>
  );
}

const imgPickerStyles = StyleSheet.create({
  container: { flexDirection: "row", gap: spacing.md, alignItems: "center" },
  preview: {
    width: 88, height: 88,
    borderRadius: radius.md,
    backgroundColor: colors.bg.charcoal,
    borderWidth: 1, borderColor: colors.surface.border,
    overflow: "hidden",
    alignItems: "center", justifyContent: "center",
  },
  thumb: { width: "100%", height: "100%" },
  placeholder: { alignItems: "center", justifyContent: "center" },
  actions: { flex: 1, flexDirection: "row", flexWrap: "wrap", gap: 6, alignItems: "center" },
  btn: {
    flexDirection: "row", alignItems: "center", gap: 5,
    paddingHorizontal: spacing.md, paddingVertical: 7,
    borderRadius: radius.sm,
    backgroundColor: colors.surface.card,
    borderWidth: 1, borderColor: colors.surface.border,
  },
  btnDanger: { borderColor: colors.tactical.panic + "55" },
  btnText: { color: colors.text.primary, fontSize: 12, fontWeight: "700" },
});
