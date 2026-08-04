/**
 * BitacoraTab — lista y formulario de entradas de bitácora del guardia.
 * Soporta dictado por voz (Whisper), hasta 4 fotos por entrada, override
 * de hora manual (cuando el puesto tiene `modificar_hora: true`), y
 * encolado offline.
 */
import React, { useCallback, useEffect, useState } from "react";
import {
  View, Text, TextInput, TouchableOpacity, ScrollView, Modal,
  ActivityIndicator, Alert, Image, KeyboardAvoidingView, Platform,
} from "react-native";
import { ClipboardList, Mic, MicOff, Camera as CameraIcon, X, Pencil } from "lucide-react-native";
// ⚠️ expo-av se carga LAZY para evitar un crash "TypeError: undefined is not a function"
// en [runtime not ready] al iniciar bajo New Architecture (SDK 54).
import { getAudio } from "@/src/utils/expoAvLazy";
import { api } from "@/src/api/client";
import { useAuth } from "@/src/context/AuthContext";
import { formatDateTime } from "@/src/utils/datetime";
import { offlineQueue } from "@/src/utils/offlineQueue";
import { DateTimePickerField } from "@/src/components/CrudPanel";
import { colors, spacing } from "@/src/theme";
import { Turno, guardStyles as styles, pickFromCameraOrGallery } from "./shared";
import EditTextModal from "./EditTextModal";

type SectionHeaderProps = { title: string; onAdd?: () => void; disabled?: boolean; iconAdd?: any; addLabel?: string };
import SectionHeader from "./SectionHeader";

export default function BitacoraTab({ turno }: { turno: Turno | null }) {
  const { empresa } = useAuth();
  const tz = empresa?.timezone || null;
  const [items, setItems] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [showForm, setShowForm] = useState(false);
  const [editing, setEditing] = useState<any | null>(null);

  const fecha = turno?.fecha_operativa;
  const load = useCallback(async () => {
    if (!fecha) { setItems([]); setLoading(false); return; }
    const res = await api.list<any>("bitacora", { fecha });
    if (res.ok) setItems(res.data);
    setLoading(false);
  }, [fecha]);
  useEffect(() => { load(); }, [load]);

  return (
    <View style={{ flex: 1 }}>
      <SectionHeader title="Bitácora Digital" onAdd={() => setShowForm(true)} disabled={!turno?.asignacion} />
      {loading ? (
        <ActivityIndicator color={colors.tactical.telemetry} style={{ marginTop: 30 }} />
      ) : items.length === 0 ? (
        <Text style={styles.empty}>Sin registros. Cree el primero con +</Text>
      ) : (
        <ScrollView contentContainerStyle={styles.tabContent}>
          {items.map((it) => {
            const canEdit = it.origen !== "sistema";
            return (
              <View key={it.id} style={styles.entryCard}>
                <View style={{ flexDirection: "row", alignItems: "center", gap: spacing.xs, marginBottom: 4 }}>
                  {it.origen === "voz" ? <Mic size={14} color={colors.tactical.telemetry} /> : <ClipboardList size={14} color={colors.text.muted} />}
                  <Text style={styles.entryMeta}>{formatDateTime(it.created_at, tz)}</Text>
                  <View style={{ flex: 1 }} />
                  {canEdit ? (
                    <TouchableOpacity
                      onPress={() => setEditing(it)}
                      hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
                      testID={`bitacora-edit-${it.id}`}
                    >
                      <Pencil size={16} color={colors.tactical.telemetry} />
                    </TouchableOpacity>
                  ) : null}
                </View>
                <Text style={styles.entryText}>{it.descripcion}</Text>
                {(() => {
                  const ev: string[] = Array.isArray(it.evidencias_base64) && it.evidencias_base64.length
                    ? it.evidencias_base64
                    : (it.evidencia_base64 ? [it.evidencia_base64] : []);
                  return ev.length ? (
                    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, marginTop: 6 }}>
                      {ev.map((p: string, idx: number) => (
                        <Image key={idx} source={{ uri: `data:image/jpeg;base64,${p}` }} style={styles.entryPhoto} />
                      ))}
                    </View>
                  ) : null;
                })()}
              </View>
            );
          })}
        </ScrollView>
      )}
      <Modal visible={showForm} animationType="slide" transparent onRequestClose={() => setShowForm(false)}>
        <BitacoraForm turno={turno} onClose={() => { setShowForm(false); load(); }} />
      </Modal>
      <EditTextModal
        visible={!!editing}
        resource="bitacora"
        item={editing}
        onClose={(changed) => { setEditing(null); if (changed) load(); }}
      />
    </View>
  );
}

function BitacoraForm({ turno, onClose }: { turno: Turno | null; onClose: () => void }) {
  const [text, setText] = useState("");
  const [photos, setPhotos] = useState<string[]>([]);
  const [origen, setOrigen] = useState<"texto" | "voz">("texto");
  const [submitting, setSubmitting] = useState(false);
  const [recording, setRecording] = useState<any | null>(null); // Audio.Recording (lazy)
  const [transcribing, setTranscribing] = useState(false);
  const allowModificarHora = !!turno?.puesto?.modificar_hora;
  const [manualTime, setManualTime] = useState<string>(() => new Date().toISOString());

  const pickPhoto = async () => {
    if (photos.length >= 4) { Alert.alert("Límite", "Máximo 4 fotos por entrada de bitácora."); return; }
    const b64 = await pickFromCameraOrGallery();
    if (b64) setPhotos((arr) => [...arr, b64].slice(0, 4));
  };
  const removePhoto = (idx: number) => setPhotos((arr) => arr.filter((_, i) => i !== idx));

  const startRec = async () => {
    try {
      const Audio: any = getAudio();
      const perm = await Audio.requestPermissionsAsync();
      if (!perm.granted) { Alert.alert("Permiso requerido", "Habilite acceso al micrófono en Ajustes."); return; }
      await Audio.setAudioModeAsync({ allowsRecordingIOS: true, playsInSilentModeIOS: true });
      const rec = new Audio.Recording();
      const speechOptimized: any = {
        android: { extension: ".m4a", outputFormat: Audio.AndroidOutputFormat.MPEG_4, audioEncoder: Audio.AndroidAudioEncoder.AAC, sampleRate: 16000, numberOfChannels: 1, bitRate: 32000 },
        ios: { extension: ".m4a", outputFormat: Audio.IOSOutputFormat.MPEG4AAC, audioQuality: Audio.IOSAudioQuality.LOW, sampleRate: 16000, numberOfChannels: 1, bitRate: 32000, linearPCMBitDepth: 16, linearPCMIsBigEndian: false, linearPCMIsFloat: false },
        web: { mimeType: "audio/webm", bitsPerSecond: 32000 },
      };
      await rec.prepareToRecordAsync(speechOptimized);
      await rec.startAsync();
      setRecording(rec);
      setOrigen("voz");
    } catch (e: any) { Alert.alert("Error", e?.message || "No se pudo iniciar la grabación"); }
  };

  const stopRec = async () => {
    if (!recording) return;
    setTranscribing(true);
    try {
      await recording.stopAndUnloadAsync();
      const uri = recording.getURI();
      setRecording(null);
      if (!uri) throw new Error("Sin URI");
      const res = await api.transcribe(uri, "es");
      if (res.ok) setText((t) => (t ? t + "\n" : "") + (res.data.text || ""));
      else Alert.alert("Transcripción", `No disponible: ${res.error}`);
    } catch (e: any) { Alert.alert("Error", e?.message || "Fallo al transcribir"); }
    finally { setTranscribing(false); }
  };

  const submit = async () => {
    if (!text.trim()) { Alert.alert("Validación", "La descripción es obligatoria"); return; }
    setSubmitting(true);
    const body: Record<string, any> = {
      descripcion: text.trim(), origen,
      evidencia_base64: photos[0] || null,
      evidencias_base64: photos,
    };
    if (allowModificarHora && manualTime) body.fecha_hora = manualTime;
    if (offlineQueue.isOnline()) {
      const res = await api.create("bitacora", body);
      if (!res.ok) await offlineQueue.enqueue("/bitacora", body);
    } else {
      await offlineQueue.enqueue("/bitacora", body);
    }
    setSubmitting(false);
    onClose();
  };

  return (
    <KeyboardAvoidingView
      style={styles.modalRoot}
      behavior={Platform.OS === "ios" ? "padding" : "height"}
    >
      <View style={styles.modalSheet}>
        <View style={styles.modalHeader}>
          <Text style={styles.modalTitle}>Nueva entrada · Bitácora</Text>
          <TouchableOpacity onPress={onClose}><X size={22} color={colors.text.secondary} /></TouchableOpacity>
        </View>
        <ScrollView
          contentContainerStyle={{ padding: spacing.md, gap: spacing.md }}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="on-drag"
        >
          {allowModificarHora && (
            <View style={{ gap: 4 }}>
              <Text style={{ color: colors.text.secondary, fontSize: 12, fontWeight: "600" }}>Hora de la entrada</Text>
              <DateTimePickerField
                value={manualTime}
                onChange={(v) => setManualTime(v || new Date().toISOString())}
                mode="datetime" placeholder="Seleccione fecha y hora"
              />
            </View>
          )}
          <TextInput
            multiline style={styles.textArea}
            placeholder="Describa la novedad…" placeholderTextColor={colors.text.muted}
            value={text} onChangeText={setText} testID="bitacora-text"
          />
          <View style={{ flexDirection: "row", gap: spacing.sm }}>
            <TouchableOpacity
              style={[styles.actionPill, recording && { backgroundColor: colors.tactical.panic + "30", borderColor: colors.tactical.panic }]}
              onPress={recording ? stopRec : startRec} disabled={transcribing} testID="bitacora-voice"
            >
              {transcribing
                ? <ActivityIndicator color={colors.tactical.telemetry} />
                : recording ? <MicOff size={18} color={colors.tactical.panic} />
                : <Mic size={18} color={colors.tactical.telemetry} />}
              <Text style={styles.actionPillText}>
                {recording ? "Escuchando…" : transcribing ? "Convirtiendo a texto…" : "Dictar (voz → texto)"}
              </Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={[styles.actionPill, photos.length >= 4 && { opacity: 0.5 }]}
              onPress={pickPhoto} disabled={photos.length >= 4} testID="bitacora-photo"
            >
              <CameraIcon size={18} color={colors.tactical.telemetry} />
              <Text style={styles.actionPillText}>{`Fotos · ${photos.length}/4`}</Text>
            </TouchableOpacity>
          </View>
          {photos.length > 0 ? (
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: spacing.sm }}>
              {photos.map((p, idx) => (
                <View key={idx} style={{ position: "relative" }}>
                  <Image source={{ uri: `data:image/jpeg;base64,${p}` }} style={styles.previewPhoto} />
                  <TouchableOpacity
                    onPress={() => removePhoto(idx)}
                    style={{
                      position: "absolute", top: -6, right: -6,
                      backgroundColor: colors.tactical.panic, borderRadius: 12,
                      width: 24, height: 24, alignItems: "center", justifyContent: "center",
                      borderWidth: 2, borderColor: colors.bg.obsidian,
                    }}
                    hitSlop={8}
                  >
                    <X size={14} color="#fff" />
                  </TouchableOpacity>
                </View>
              ))}
            </View>
          ) : null}
          <TouchableOpacity
            style={[styles.submitBtn, (submitting || !text.trim()) && { opacity: 0.5 }]}
            onPress={submit} disabled={submitting || !text.trim()} testID="bitacora-submit"
          >
            {submitting
              ? <ActivityIndicator color={colors.bg.obsidian} />
              : <Text style={styles.submitText}>Guardar entrada</Text>}
          </TouchableOpacity>
        </ScrollView>
      </View>
    </KeyboardAvoidingView>
  );
}
