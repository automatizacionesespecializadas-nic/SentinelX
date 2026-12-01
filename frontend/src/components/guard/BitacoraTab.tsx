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
// Grabación de voz vía expo-audio (migrado desde expo-av en SDK 54).
import { useVoiceRecorder } from "@/src/utils/voiceRecorder";
import { uploadPhotoToKey } from "@/src/utils/upload";
import { compressPhoto } from "@/src/utils/imageCompress";
import { newClientId } from "@/src/utils/clientId";
import type { PickedPhoto } from "./shared";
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
    const [res, pending] = await Promise.all([
      fecha ? api.list<any>("bitacora", { fecha }) : Promise.resolve({ ok: true, data: [] } as any),
      offlineQueue.getPendingItems("/bitacora"),
    ]);
    const serverItems = res.ok ? (res.data || []) : [];
    // Deduplicar por client_id: si el servidor ya tiene el registro, el
    // pending equivalente se oculta (porque el próximo flush lo borrará).
    const serverClientIds = new Set<string>(
      serverItems.map((x: any) => x.client_id || x.id).filter(Boolean),
    );
    const notYetSynced = pending.filter((p: any) => !serverClientIds.has(p.id));
    // Pendientes arriba (más recientes), luego servidor.
    setItems([...notYetSynced.reverse(), ...serverItems]);
    setLoading(false);
  }, [fecha]);
  useEffect(() => { load(); }, [load]);
  // Cada cambio en la cola (enqueue / flush exitoso / dead-letter) dispara
  // re-render de la lista para que el badge "Pendiente" aparezca/desaparezca
  // sin necesidad de recargar manualmente.
  useEffect(() => {
    const unsub = offlineQueue.subscribe(() => { load(); });
    return () => unsub();
  }, [load]);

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
            const isPending = (it as any)._pending === true;
            const canEdit = it.origen !== "sistema" && !isPending;
            return (
              <View key={it.id} style={[
                styles.entryCard,
                isPending && { borderLeftWidth: 3, borderLeftColor: colors.tactical.warning, opacity: 0.85 },
              ]}>
                <View style={{ flexDirection: "row", alignItems: "center", gap: spacing.xs, marginBottom: 4 }}>
                  {it.origen === "voz" ? <Mic size={14} color={colors.tactical.telemetry} /> : <ClipboardList size={14} color={colors.text.muted} />}
                  <Text style={styles.entryMeta}>{formatDateTime(it.created_at, tz)}</Text>
                  {isPending ? (
                    <View style={{
                      backgroundColor: colors.tactical.warning + "33",
                      borderWidth: 1, borderColor: colors.tactical.warning,
                      paddingHorizontal: 6, paddingVertical: 1, borderRadius: 4,
                    }}>
                      <Text style={{ color: colors.tactical.warning, fontSize: 10, fontWeight: "700" }}>
                        PENDIENTE
                      </Text>
                    </View>
                  ) : null}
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
                  // Pendientes: renderizar fotos locales (file://...) del disco.
                  if (isPending) {
                    const locals: any[] = (it as any)._localPhotos || [];
                    if (locals.length) {
                      return (
                        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, marginTop: 6 }}>
                          {locals.map((p: any, idx: number) => (
                            <Image key={idx} source={{ uri: p.localUri }} style={styles.entryPhoto} />
                          ))}
                        </View>
                      );
                    }
                    return null;
                  }
                  // Iter 56.2 — Preferir URLs presigned (S3). Fallback a
                  // base64 legacy solo si el bucket falló en la creación.
                  const urls: string[] = Array.isArray(it.evidencias_url) && it.evidencias_url.length
                    ? it.evidencias_url
                    : (it.evidencia_url ? [it.evidencia_url] : []);
                  if (urls.length) {
                    return (
                      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, marginTop: 6 }}>
                        {urls.map((u: string, idx: number) => (
                          <Image key={idx} source={{ uri: u }} style={styles.entryPhoto} />
                        ))}
                      </View>
                    );
                  }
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
  // Iter 56.2 — Guardamos PickedPhoto (uri local) en vez de base64 crudo.
  // El binario sube directo a S3 en el submit, sin pasar por base64 en el
  // payload JSON. Reduce uso de memoria ~33% por foto.
  const [photos, setPhotos] = useState<PickedPhoto[]>([]);
  const [origen, setOrigen] = useState<"texto" | "voz">("texto");
  const [submitting, setSubmitting] = useState(false);
  const allowModificarHora = !!turno?.puesto?.modificar_hora;
  const [manualTime, setManualTime] = useState<string>(() => new Date().toISOString());

  // Hook de voz (expo-audio). Concatena el texto transcrito a la
  // descripción existente y marca `origen=voz` apenas inicia.
  const { recording, transcribing, startRec, stopRec } = useVoiceRecorder({
    onTranscribed: (txt) => setText((prev) => (prev ? prev + "\n" : "") + txt),
    onStart: () => setOrigen("voz"),
    language: "es",
  });

  const pickPhoto = async () => {
    if (photos.length >= 4) { Alert.alert("Límite", "Máximo 4 fotos por entrada de bitácora."); return; }
    // includeBase64 opcional: solo si estamos offline. Si estamos online
    // vamos a subir binary vía uploadForm, sin necesidad de base64.
    const p = await pickFromCameraOrGallery({ includeBase64: !offlineQueue.isOnline() });
    if (p) setPhotos((arr) => [...arr, p].slice(0, 4));
  };
  const removePhoto = (idx: number) => setPhotos((arr) => arr.filter((_, i) => i !== idx));

  const submit = async () => {
    if (!text.trim()) { Alert.alert("Validación", "La descripción es obligatoria"); return; }
    setSubmitting(true);
    // Iter 70 — client_id para idempotencia end-to-end.
    // Si el POST online persiste pero la respuesta se pierde, la cola
    // offline re-envía con el MISMO client_id → backend hace dedup y
    // devuelve el registro existente en lugar de duplicar.
    const client_id = newClientId();
    const body: Record<string, any> = { descripcion: text.trim(), origen, client_id };
    if (allowModificarHora && manualTime) body.fecha_hora = manualTime;

    // Iter 56.2 → FASE 3 OFFLINE:
    //   - ONLINE: pre-upload fotos a S3 y pasamos solo `evidencias_keys`.
    //   - OFFLINE: persistimos fotos en DISCO (no base64 inflando AsyncStorage)
    //     y pasamos referencias `local_photos` a la cola; ésta se encarga de
    //     subirlas y borrar el archivo local tras POST exitoso.
    //
    // Iter 70 — Optimización de subida online:
    //   1. Comprimimos cada foto a máx 1280 px / JPEG 0.7 antes de subir
    //      (típicamente baja de 1-3 MB a 150-300 KB).
    //   2. Subimos las 4 fotos EN PARALELO (Promise.all) en lugar de
    //      secuencialmente. Antes: 4 fotos ≈ 60-120 s con 4G flaky.
    //      Ahora: ≈ 15-20 s total. El guardia deja de pensar que la app
    //      está colgada.
    const keys: string[] = [];
    const localPhotoRefs: import("@/src/offline/photoStorage").LocalPhotoRef[] = [];
    if (photos.length) {
      if (offlineQueue.isOnline()) {
        const timestamp = Date.now();
        // Subimos en paralelo. Cada promesa retorna { ok, key?, fallback? }.
        const results = await Promise.all(
          photos.map(async (ph, i) => {
            try {
              // Comprimir antes de subir (no bloquea si falla).
              const compressedUri = await compressPhoto(ph.uri, ph.width, ph.height);
              const r = await uploadPhotoToKey(compressedUri, "bitacora_foto", {
                cliente_id: turno?.cliente?.id || null,
                objetivo_id: turno?.objetivo?.id || null,
                asignacion_id: turno?.asignacion?.id || null,
                foto_id: `evidencia-${i}-${timestamp}`,
              });
              return { ok: true as const, index: i, key: r.key };
            } catch {
              return { ok: false as const, index: i, photo: ph };
            }
          }),
        );
        // Ordenamos por índice para preservar el orden que el guardia eligió.
        results.sort((a, b) => a.index - b.index);
        for (const r of results) {
          if (r.ok) {
            keys.push(r.key);
          } else {
            // Falla upload online: la pasamos como local_photo para que
            // la cola reintente en background. NO base64 directo.
            const { savePhotoToDisk } = await import("@/src/offline/photoStorage");
            const localUri = await savePhotoToDisk(`evidencia-${r.index}`, {
              base64: r.photo.base64, uri: r.photo.uri,
            });
            if (localUri) {
              localPhotoRefs.push({
                localUri, kind: "bitacora_foto", foto_id: `evidencia-${r.index}`,
                bodyField: "evidencias_keys", index: r.index,
                cliente_id: turno?.cliente?.id || null,
                objetivo_id: turno?.objetivo?.id || null,
                asignacion_id: turno?.asignacion?.id || null,
              });
            }
          }
        }
      } else {
        // OFFLINE puro — a disco.
        const { savePhotoToDisk } = await import("@/src/offline/photoStorage");
        for (let i = 0; i < photos.length; i++) {
          const ph = photos[i];
          const localUri = await savePhotoToDisk(`evidencia-${i}`, { base64: ph.base64, uri: ph.uri });
          if (localUri) {
            localPhotoRefs.push({
              localUri, kind: "bitacora_foto", foto_id: `evidencia-${i}`,
              bodyField: "evidencias_keys", index: i,
              cliente_id: turno?.cliente?.id || null,
              objetivo_id: turno?.objetivo?.id || null,
              asignacion_id: turno?.asignacion?.id || null,
            });
          }
        }
      }
    }
    if (keys.length) {
      body.evidencia_key = keys[0];
      body.evidencias_keys = keys;
    }

    // Iter 71 — Fix "PENDIENTE" indebido cuando está online:
    //   Antes: si CUALQUIER foto fallaba la subida, toda la bitácora se
    //   enviaba a la cola offline → aparecía como PENDIENTE aunque el
    //   guardia tuviera red. Operativamente malo: el texto / metadata
    //   se podría haber publicado inmediatamente.
    //   Ahora: si estamos online siempre intentamos POST directo con
    //   las keys que SÍ subieron. Si el POST directo falla a su vez
    //   (red cayó en ese instante), recién ahí caemos a la cola con
    //   local_photos preservado para reintento en background.
    if (offlineQueue.isOnline()) {
      const res = await api.create("bitacora", body);
      if (!res.ok) {
        await offlineQueue.enqueue("/bitacora", body, { local_photos: localPhotoRefs });
      }
    } else {
      await offlineQueue.enqueue("/bitacora", body, { local_photos: localPhotoRefs });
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
                  <Image source={{ uri: p.uri }} style={styles.previewPhoto} />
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
