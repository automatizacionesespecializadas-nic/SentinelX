/**
 * Sentinel X — Módulo compartido para los tabs del GuardScreen.
 * Centraliza el tipo `Turno`, los styles, y los helpers de foto.
 */
import { Alert, StyleSheet } from "react-native";
import * as ImagePicker from "expo-image-picker";
import { resizeBase64 } from "@/src/utils/imageResize";
import { colors, spacing, radius, typography } from "@/src/theme";

export type Turno = {
  fecha_operativa: string;
  asignacion: any | null;
  objetivo: any | null;
  cliente: any | null;
  turno?: { nombre: string; hora_inicio: string; hora_fin: string; duracion_horas: number; cruza_medianoche?: boolean } | null;
  puesto?: { nombre: string; descripcion?: string | null; realiza_rondin?: boolean; reporta_mortandad?: boolean; reporta_produccion?: boolean; modificar_hora?: boolean } | null;
  relevo?: { nombre: string; codigo_empleado?: string | null; telefono?: string | null } | null;
  proximo_turno?: {
    fecha: string;
    turno?: { nombre?: string; hora_inicio?: string; hora_fin?: string } | null;
    objetivo?: { nombre?: string } | null;
    cliente?: { nombre?: string } | null;
  } | null;
};

/** Resultado del picker: `uri` local para upload binario a S3, `base64` opcional
 * como fallback (sólo se incluye si el caller lo pide explícitamente). */
export type PickedPhoto = {
  uri: string;           // `file://...` en nativo; `blob:` o `data:` en web
  base64: string | null; // base64 raw sin prefijo; null si no se solicitó
  width?: number;
  height?: number;
};

/** Resize base64 raw devolviendo raw (sin prefijo data:). */
export async function resizeRawBase64(raw: string): Promise<string> {
  const dataUri = await resizeBase64(raw, "activity");
  const i = dataUri.indexOf(",");
  return i >= 0 ? dataUri.slice(i + 1) : raw;
}

/** Diálogo de elección entre cámara y galería para tomar foto.
 *
 *  Iter 56.2 — Devuelve un `PickedPhoto` con `uri` listo para `uploadForm`.
 *  El `base64` se omite por defecto para evitar duplicar la imagen en
 *  memoria; si el caller necesita fallback a base64 (p.ej. porque el
 *  bucket S3 no está disponible), puede pasar `{ includeBase64: true }`.
 */
export async function pickFromCameraOrGallery(
  options?: { includeBase64?: boolean },
): Promise<PickedPhoto | null> {
  const includeBase64 = !!options?.includeBase64;
  return new Promise<PickedPhoto | null>((resolve) => {
    const takePhoto = async () => {
      try {
        const perm = await ImagePicker.requestCameraPermissionsAsync();
        if (!perm.granted) {
          Alert.alert("Permiso requerido", "Habilite el acceso a la cámara en Ajustes.");
          return resolve(null);
        }
        const r = await ImagePicker.launchCameraAsync({
          base64: includeBase64,
          quality: 0.6,
          allowsEditing: false,
        });
        if (r.canceled || !r.assets?.[0]) return resolve(null);
        const asset = r.assets[0];
        const base64 = includeBase64 && asset.base64 ? await resizeRawBase64(asset.base64) : null;
        resolve({ uri: asset.uri, base64, width: asset.width, height: asset.height });
      } catch (e: any) {
        Alert.alert("Error", e?.message || "No se pudo abrir la cámara");
        resolve(null);
      }
    };
    const pickGallery = async () => {
      try {
        const perm = await ImagePicker.requestMediaLibraryPermissionsAsync();
        if (!perm.granted) {
          Alert.alert("Permiso requerido", "Habilite acceso a la galería en Ajustes.");
          return resolve(null);
        }
        const r = await ImagePicker.launchImageLibraryAsync({
          base64: includeBase64,
          quality: 0.6,
          mediaTypes: ImagePicker.MediaTypeOptions.Images,
        });
        if (r.canceled || !r.assets?.[0]) return resolve(null);
        const asset = r.assets[0];
        const base64 = includeBase64 && asset.base64 ? await resizeRawBase64(asset.base64) : null;
        resolve({ uri: asset.uri, base64, width: asset.width, height: asset.height });
      } catch (e: any) {
        Alert.alert("Error", e?.message || "No se pudo abrir la galería");
        resolve(null);
      }
    };
    Alert.alert(
      "Adjuntar foto",
      "¿Desde dónde quiere obtener la imagen?",
      [
        { text: "📷 Tomar foto", onPress: takePhoto },
        { text: "🖼️ Elegir de galería", onPress: pickGallery },
        { text: "Cancelar", style: "cancel", onPress: () => resolve(null) },
      ],
      { cancelable: true, onDismiss: () => resolve(null) },
    );
  });
}

/** Styles compartidos por GuardScreen y sus tabs/forms extraídos. */
export const guardStyles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.bg.obsidian },
  tabContent: { padding: spacing.md, gap: spacing.md },
  netBar: { flexDirection: "row", alignItems: "center", gap: spacing.xs, paddingVertical: 6, paddingHorizontal: spacing.md },
  netBarText: { color: colors.text.primary, fontSize: 12, fontWeight: "600" },
  bottomBar: {
    flexDirection: "row",
    borderTopWidth: 1, borderTopColor: colors.surface.border,
    backgroundColor: colors.bg.charcoal,
    paddingBottom: 4,
  },
  bottomItem: { flex: 1, alignItems: "center", paddingVertical: spacing.sm, gap: 4 },
  bottomItemActive: { borderTopWidth: 2, borderTopColor: colors.tactical.telemetry, paddingTop: spacing.sm - 2 },
  bottomLabel: { color: colors.text.secondary, fontSize: 11 },
  bottomLabelActive: { color: colors.tactical.telemetry, fontWeight: "700" },
  sectionHeader: { flexDirection: "row", justifyContent: "space-between", alignItems: "center", padding: spacing.md, borderBottomWidth: 1, borderBottomColor: colors.surface.border },
  sectionTitle: { ...typography.h3, color: colors.text.primary },
  addBtn: { flexDirection: "row", alignItems: "center", gap: 6, backgroundColor: colors.tactical.telemetry, paddingHorizontal: spacing.md, paddingVertical: 8, borderRadius: radius.md },
  addText: { color: colors.bg.obsidian, fontWeight: "700" },
  empty: { color: colors.text.muted, textAlign: "center", marginTop: 60 },
  heroCard: { backgroundColor: colors.surface.card, borderWidth: 1, borderColor: colors.surface.border, borderRadius: radius.lg, padding: spacing.lg, gap: spacing.xs },
  heroLabel: { color: colors.text.secondary, fontSize: 10, letterSpacing: 1.5, fontWeight: "700" },
  heroValue: { color: colors.text.primary, fontSize: 22, fontWeight: "800" },
  heroSmall: { color: colors.text.muted, fontSize: 12 },
  shiftCard: { backgroundColor: colors.bg.charcoal, borderWidth: 1, borderColor: colors.surface.border, borderRadius: radius.lg, padding: spacing.md, gap: spacing.sm, marginTop: spacing.sm },
  shiftRow: { flexDirection: "row", alignItems: "center", gap: spacing.sm },
  shiftLabel: { color: colors.text.muted, fontSize: 11, letterSpacing: 0.5, width: 56, textTransform: "uppercase", fontWeight: "700" },
  shiftValue: { color: colors.text.primary, fontSize: 13, fontWeight: "600", flex: 1 },
  divider2: { height: 1, backgroundColor: colors.surface.border, marginVertical: spacing.sm },
  alertCard: { backgroundColor: colors.surface.card, borderWidth: 1, borderColor: colors.surface.border, borderRadius: radius.md, padding: spacing.lg, gap: spacing.sm, alignItems: "center" },
  alertTitle: { color: colors.text.primary, fontSize: 18, fontWeight: "700" },
  alertText: { color: colors.text.secondary, textAlign: "center", lineHeight: 22 },
  panicBtn: { backgroundColor: colors.tactical.panic, borderRadius: radius.lg, paddingVertical: spacing.xl, alignItems: "center", justifyContent: "center", gap: spacing.xs, minHeight: 180 },
  panicText: { color: colors.text.primary, fontSize: 30, fontWeight: "800", letterSpacing: 4 },
  panicSubtext: { color: "rgba(255,255,255,0.85)", fontSize: 12, letterSpacing: 1 },
  entryCard: { backgroundColor: colors.surface.card, borderWidth: 1, borderColor: colors.surface.border, borderRadius: radius.md, padding: spacing.md, gap: 4 },
  entryMeta: { color: colors.text.muted, fontSize: 11 },
  entryText: { color: colors.text.primary, fontSize: 14, lineHeight: 20 },
  entryPhoto: { width: "100%", height: 160, borderRadius: radius.sm, marginTop: spacing.xs },
  /** Miniatura compacta que muestra la imagen completa (resizeMode contain).
   *  Usada en la lista de Incidencias para visualizar evidencia sin recortar. */
  entryPhotoSmall: { width: 120, height: 90, borderRadius: radius.sm, backgroundColor: "#000" },
  previewPhoto: { width: "100%", height: 180, borderRadius: radius.sm },
  modalRoot: { flex: 1, backgroundColor: "rgba(0,0,0,0.7)", justifyContent: "flex-end" },
  modalSheet: { backgroundColor: colors.bg.charcoal, borderTopLeftRadius: 20, borderTopRightRadius: 20, maxHeight: "92%" },
  modalHeader: { flexDirection: "row", justifyContent: "space-between", alignItems: "center", padding: spacing.md, borderBottomWidth: 1, borderBottomColor: colors.surface.border },
  modalTitle: { ...typography.h3, color: colors.text.primary },
  textArea: { backgroundColor: colors.bg.obsidian, borderWidth: 1, borderColor: colors.surface.border, borderRadius: radius.md, padding: spacing.md, color: colors.text.primary, minHeight: 110, textAlignVertical: "top", fontSize: 15 },
  input: { backgroundColor: colors.bg.obsidian, borderWidth: 1, borderColor: colors.surface.border, borderRadius: radius.md, padding: spacing.md, color: colors.text.primary, fontSize: 15 },
  fieldLabel: { color: colors.text.secondary, fontSize: 12, marginBottom: 6, fontWeight: "700", letterSpacing: 0.5 },
  actionPill: { flexDirection: "row", alignItems: "center", gap: 8, backgroundColor: colors.surface.card, borderWidth: 1, borderColor: colors.surface.border, borderRadius: radius.pill, paddingHorizontal: spacing.md, paddingVertical: 10 },
  actionPillText: { color: colors.text.primary, fontWeight: "600" },
  submitBtn: { backgroundColor: colors.tactical.telemetry, paddingVertical: spacing.md, borderRadius: radius.md, alignItems: "center", marginTop: spacing.sm },
  submitText: { color: colors.bg.obsidian, fontWeight: "800", fontSize: 16 },
  gpsBar: { flexDirection: "row", alignItems: "center", gap: spacing.xs, paddingVertical: 6, paddingHorizontal: spacing.md, backgroundColor: colors.tactical.safe + "20", borderBottomWidth: 1, borderBottomColor: colors.tactical.safe },
  gpsBarText: { color: colors.tactical.safe, fontSize: 12, fontWeight: "600" },
  gpsToggle: { flexDirection: "row", alignItems: "center", gap: spacing.sm, padding: spacing.md, borderWidth: 1, borderColor: colors.surface.border, borderRadius: radius.md, backgroundColor: colors.surface.card },
  gpsToggleTitle: { color: colors.text.primary, fontWeight: "700", fontSize: 14 },
  gpsToggleSub: { color: colors.text.muted, fontSize: 11 },
  progressBar: { width: "80%", height: 4, backgroundColor: "rgba(255,255,255,0.2)", borderRadius: 2, marginTop: spacing.sm },
  progressFill: { height: "100%", backgroundColor: colors.text.primary, borderRadius: 2 },
  confirmOverlay: { flex: 1, backgroundColor: "rgba(0,0,0,0.75)", alignItems: "center", justifyContent: "center", padding: spacing.lg },
  confirmCard: { width: "100%", maxWidth: 400, backgroundColor: colors.surface.card, borderRadius: radius.lg, borderWidth: 1, borderColor: colors.tactical.panic, padding: spacing.lg, alignItems: "center", gap: spacing.md },
  confirmIconBox: { width: 72, height: 72, borderRadius: 36, backgroundColor: colors.tactical.panic + "20", borderWidth: 2, borderColor: colors.tactical.panic, alignItems: "center", justifyContent: "center" },
  confirmTitle: { color: colors.text.primary, fontSize: 20, fontWeight: "800", textAlign: "center", letterSpacing: 0.3 },
  confirmBody: { color: colors.text.secondary, fontSize: 13, lineHeight: 18, textAlign: "center" },
  confirmActions: { flexDirection: "row", gap: spacing.sm, width: "100%", marginTop: spacing.sm },
  confirmBtn: { flex: 1, minHeight: 52, borderRadius: radius.md, alignItems: "center", justifyContent: "center" },
  confirmCancel: { backgroundColor: "transparent", borderWidth: 1, borderColor: colors.surface.border },
  confirmCancelText: { color: colors.text.secondary, fontSize: 15, fontWeight: "700", letterSpacing: 1.5 },
  confirmAccept: { backgroundColor: colors.tactical.panic },
  confirmAcceptText: { color: colors.text.primary, fontSize: 15, fontWeight: "800", letterSpacing: 1.5 },
});
