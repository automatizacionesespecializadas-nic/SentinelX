/**
 * IncidenciasTab — reporte de incidencias del guardia. Incluye:
 *   - Lista con eliminación suave (PUT descripción)
 *   - Formulario con dictado por voz, hasta 4 fotos, hora manual (si
 *     el puesto lo permite), y dropdown de Tipo de incidencia.
 */
import React, { useCallback, useEffect, useState } from "react";
import {
  View, Text, TextInput, TouchableOpacity, ScrollView, Modal,
  ActivityIndicator, Alert, Image, KeyboardAvoidingView, Platform,
} from "react-native";
import {
  Mic, MicOff, Camera as CameraIcon, X, AlertTriangle, MapPin,
  Building2, Phone, Clock, User as UserIcon, Pencil,
} from "lucide-react-native";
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
import { colors, spacing, radius } from "@/src/theme";
import { Turno, guardStyles as styles, pickFromCameraOrGallery } from "./shared";
import SectionHeader from "./SectionHeader";
import EditTextModal from "./EditTextModal";

export default function IncidenciasTab({ turno }: { turno: Turno | null }) {
  const { empresa } = useAuth();
  const tz = empresa?.timezone || null;
  const [items, setItems] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [showForm, setShowForm] = useState(false);
  const [editing, setEditing] = useState<any | null>(null);

  const fecha = turno?.fecha_operativa;
  const load = useCallback(async () => {
    const [res, pending] = await Promise.all([
      fecha ? api.list<any>("incidencias", { fecha }) : Promise.resolve({ ok: true, data: [] } as any),
      offlineQueue.getPendingItems("/incidencias"),
    ]);
    const serverItems = res.ok ? (res.data || []) : [];
    const serverClientIds = new Set<string>(
      serverItems.map((x: any) => x.client_id || x.id).filter(Boolean),
    );
    const notYetSynced = pending.filter((p: any) => !serverClientIds.has(p.id));
    setItems([...notYetSynced.reverse(), ...serverItems]);
    setLoading(false);
  }, [fecha]);
  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    const unsub = offlineQueue.subscribe(() => { load(); });
    return () => unsub();
  }, [load]);

  return (
    <View style={{ flex: 1 }}>
      <SectionHeader
        title="Incidencias"
        onAdd={() => setShowForm(true)}
        disabled={!turno?.asignacion}
        iconAdd={AlertTriangle}
        addLabel="Reportar"
      />
      {loading ? (
        <ActivityIndicator color={colors.tactical.telemetry} style={{ marginTop: 30 }} />
      ) : items.length === 0 ? (
        <Text style={styles.empty}>Sin incidencias reportadas. Toque Reportar para crear una.</Text>
      ) : (
        <ScrollView contentContainerStyle={styles.tabContent}>
          {items.map((it) => {
            const isPending = (it as any)._pending === true;
            return (
            <View key={it.id} style={[
              styles.entryCard,
              { borderLeftWidth: 3, borderLeftColor: colors.tactical.warning },
              isPending && { opacity: 0.85 },
            ]}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: spacing.xs, marginBottom: 4 }}>
                <AlertTriangle size={14} color={colors.tactical.warning} />
                <Text style={styles.entryMeta}>{formatDateTime(it.created_at, tz)}</Text>
                {it.origen === "voz" ? <Mic size={12} color={colors.tactical.telemetry} /> : null}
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
                {!isPending ? (
                  <TouchableOpacity
                    onPress={() => setEditing(it)}
                    hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
                    testID={`incidencia-edit-${it.id}`}
                  >
                    <Pencil size={16} color={colors.tactical.telemetry} />
                  </TouchableOpacity>
                ) : null}
              </View>
              {(it.objetivo_nombre || it.cliente_nombre) ? (
                <Text style={[styles.entryMeta, { color: colors.text.secondary }]} numberOfLines={1}>
                  {it.objetivo_nombre || ""}
                  {it.objetivo_nombre && it.cliente_nombre ? " · " : ""}
                  {it.cliente_nombre || ""}
                </Text>
              ) : null}
              <Text style={styles.entryText}>{it.descripcion}</Text>
              {(() => {
                if (isPending) {
                  const locals: any[] = (it as any)._localPhotos || [];
                  if (locals.length) {
                    return (
                      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, marginTop: 6 }}>
                        {locals.map((p: any, idx: number) => (
                          <Image
                            key={idx}
                            source={{ uri: p.localUri }}
                            style={styles.entryPhotoSmall}
                            resizeMode="contain"
                          />
                        ))}
                      </View>
                    );
                  }
                  return null;
                }
                // Iter 56.2 — Preferir URLs presigned (S3) sobre base64 legacy.
                const urls: string[] = Array.isArray(it.evidencias_url) && it.evidencias_url.length
                  ? it.evidencias_url
                  : (it.evidencia_url ? [it.evidencia_url] : []);
                if (urls.length) {
                  return (
                    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, marginTop: 6 }}>
                      {urls.map((u: string, idx: number) => (
                        <Image
                          key={idx}
                          source={{ uri: u }}
                          style={styles.entryPhotoSmall}
                          resizeMode="contain"
                        />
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
                      <Image
                        key={idx}
                        source={{ uri: `data:image/jpeg;base64,${p}` }}
                        style={styles.entryPhotoSmall}
                        resizeMode="contain"
                      />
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
        <IncidenciaForm turno={turno} onClose={() => { setShowForm(false); load(); }} />
      </Modal>
      <EditTextModal
        visible={!!editing}
        resource="incidencias"
        item={editing}
        onClose={(changed) => { setEditing(null); if (changed) load(); }}
      />
    </View>
  );
}

function IncidenciaForm({ turno, onClose }: { turno: Turno | null; onClose: () => void }) {
  const { empresa } = useAuth();
  const tz = empresa?.timezone || null;
  const [text, setText] = useState("");
  // Iter 56.2 — PickedPhoto con uri para subir binario a S3.
  const [photos, setPhotos] = useState<PickedPhoto[]>([]);
  const pickPhoto = async () => {
    if (photos.length >= 4) { Alert.alert("Límite", "Máximo 4 fotos por incidencia."); return; }
    const p = await pickFromCameraOrGallery({ includeBase64: !offlineQueue.isOnline() });
    if (p) setPhotos((arr) => [...arr, p].slice(0, 4));
  };
  const removePhoto = (idx: number) => setPhotos((arr) => arr.filter((_, i) => i !== idx));
  const [origen, setOrigen] = useState<"texto" | "voz">("texto");
  const [submitting, setSubmitting] = useState(false);
  const [now, setNow] = useState(() => new Date());
  const [tipos, setTipos] = useState<Array<{ id: string; nombre: string }>>([]);
  const [tipoId, setTipoId] = useState<string | null>(null);
  const [tipoMenuOpen, setTipoMenuOpen] = useState(false);
  const allowModificarHora = !!turno?.puesto?.modificar_hora;
  const [manualTime, setManualTime] = useState<string>(() => new Date().toISOString());

  // Hook de voz (expo-audio). Reemplaza el flujo anterior basado en
  // expo-av + lazy loader; el hook maneja permisos, lifecycle y
  // transcripción en una sola llamada.
  const { recording, transcribing, startRec, stopRec } = useVoiceRecorder({
    onTranscribed: (txt) => setText((prev) => (prev ? prev + "\n" : "") + txt),
    onStart: () => setOrigen("voz"),
    language: "es",
  });

  useEffect(() => {
    let mounted = true;
    (async () => {
      const res = await api.list<any>("tipos-incidencia");
      if (mounted && res.ok) setTipos((res.data || []).filter((t: any) => t.habilitado !== false));
    })();
    return () => { mounted = false; };
  }, []);

  useEffect(() => {
    const t = setInterval(() => setNow(new Date()), 60_000);
    return () => clearInterval(t);
  }, []);

  const objetivo = turno?.objetivo;
  const cliente = turno?.cliente;

  const submit = async () => {
    if (!text.trim()) { Alert.alert("Validación", "La descripción del incidente es obligatoria"); return; }
    if (!tipoId && tipos.length > 0) { Alert.alert("Validación", "Seleccione el tipo de incidencia"); return; }
    setSubmitting(true);
    // Iter 70 — client_id idempotencia end-to-end (ver BitacoraTab).
    const client_id = newClientId();
    const body: any = { descripcion: text.trim(), origen, client_id };
    if (tipoId) body.tipo_incidencia_id = tipoId;
    if (allowModificarHora && manualTime) body.fecha_hora = manualTime;

    // Iter 56.2 → FASE 3 OFFLINE: fotos a disco en vez de base64 en cola.
    // Iter 70 — Compresión + subida en paralelo (ver BitacoraTab para detalle).
    const keys: string[] = [];
    const localPhotoRefs: import("@/src/offline/photoStorage").LocalPhotoRef[] = [];
    if (photos.length) {
      if (offlineQueue.isOnline()) {
        const timestamp = Date.now();
        const results = await Promise.all(
          photos.map(async (ph, i) => {
            try {
              const compressedUri = await compressPhoto(ph.uri, ph.width, ph.height);
              const r = await uploadPhotoToKey(compressedUri, "incidencia_foto", {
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
        results.sort((a, b) => a.index - b.index);
        for (const r of results) {
          if (r.ok) {
            keys.push(r.key);
          } else {
            const { savePhotoToDisk } = await import("@/src/offline/photoStorage");
            const localUri = await savePhotoToDisk(`evidencia-${r.index}`, {
              base64: r.photo.base64, uri: r.photo.uri,
            });
            if (localUri) {
              localPhotoRefs.push({
                localUri, kind: "incidencia_foto", foto_id: `evidencia-${r.index}`,
                bodyField: "evidencias_keys", index: r.index,
                cliente_id: turno?.cliente?.id || null,
                objetivo_id: turno?.objetivo?.id || null,
                asignacion_id: turno?.asignacion?.id || null,
              });
            }
          }
        }
      } else {
        const { savePhotoToDisk } = await import("@/src/offline/photoStorage");
        for (let i = 0; i < photos.length; i++) {
          const ph = photos[i];
          const localUri = await savePhotoToDisk(`evidencia-${i}`, { base64: ph.base64, uri: ph.uri });
          if (localUri) {
            localPhotoRefs.push({
              localUri, kind: "incidencia_foto", foto_id: `evidencia-${i}`,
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

    // Iter 71 — Mismo fix que BitacoraTab: siempre POST directo si online.
    if (offlineQueue.isOnline()) {
      const res = await api.create("incidencias", body);
      if (!res.ok) {
        await offlineQueue.enqueue("/incidencias", body, { local_photos: localPhotoRefs });
      }
    } else {
      await offlineQueue.enqueue("/incidencias", body, { local_photos: localPhotoRefs });
    }
    setSubmitting(false);
    onClose();
  };

  const ContextRow = ({ icon: Icon, label, value }: { icon: any; label: string; value?: string | null }) => (
    <View style={{ flexDirection: "row", alignItems: "center", gap: spacing.sm, paddingVertical: 4 }}>
      <Icon size={14} color={colors.tactical.telemetry} />
      <Text style={[styles.entryMeta, { width: 78 }]}>{label}</Text>
      <Text style={[styles.entryText, { flex: 1, fontSize: 13 }]} numberOfLines={2}>
        {value || "—"}
      </Text>
    </View>
  );

  return (
    <KeyboardAvoidingView
      style={styles.modalRoot}
      behavior={Platform.OS === "ios" ? "padding" : "height"}
    >
      <View style={styles.modalSheet}>
        <View style={styles.modalHeader}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: spacing.xs }}>
            <AlertTriangle size={20} color={colors.tactical.warning} />
            <Text style={styles.modalTitle}>Nueva Incidencia</Text>
          </View>
          <TouchableOpacity onPress={onClose}><X size={22} color={colors.text.secondary} /></TouchableOpacity>
        </View>
        <ScrollView
          contentContainerStyle={{ padding: spacing.md, gap: spacing.md }}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="on-drag"
        >
          <View style={{
            backgroundColor: colors.bg.charcoal,
            borderWidth: 1, borderColor: colors.surface.border,
            borderRadius: radius.md, padding: spacing.sm,
          }}>
            <Text style={[styles.entryMeta, { marginBottom: 4, color: colors.tactical.telemetry, fontWeight: "700" }]}>
              CONTEXTO (automático)
            </Text>
            <ContextRow icon={Clock} label="Fecha/hora" value={formatDateTime(now, tz)} />
            <ContextRow icon={Building2} label="Cliente" value={cliente?.nombre} />
            <ContextRow icon={MapPin} label="Objetivo" value={objetivo?.nombre} />
            <ContextRow icon={UserIcon} label="Contacto" value={objetivo?.contacto || cliente?.contacto} />
            <ContextRow icon={Phone} label="Teléfono" value={objetivo?.telefono} />
          </View>

          {allowModificarHora && (
            <View style={{ gap: 4 }}>
              <Text style={{ color: colors.text.secondary, fontSize: 12, fontWeight: "600" }}>Hora del incidente</Text>
              <DateTimePickerField
                value={manualTime}
                onChange={(v) => setManualTime(v || new Date().toISOString())}
                mode="datetime" placeholder="Seleccione fecha y hora"
              />
            </View>
          )}

          <TextInput
            multiline style={styles.textArea}
            placeholder="Describa el incidente en detalle…" placeholderTextColor={colors.text.muted}
            value={text} onChangeText={setText} testID="incidencia-text"
          />
          {tipos.length > 0 && (
            <View>
              <TouchableOpacity
                style={{
                  flexDirection: "row", alignItems: "center", justifyContent: "space-between",
                  backgroundColor: colors.bg.charcoal,
                  borderWidth: 1, borderColor: tipoId ? colors.tactical.warning : colors.surface.border,
                  borderRadius: radius.md, paddingHorizontal: spacing.md, paddingVertical: spacing.sm + 2,
                }}
                onPress={() => setTipoMenuOpen((v) => !v)} testID="incidencia-tipo-select"
              >
                <View style={{ flexDirection: "row", alignItems: "center", gap: spacing.sm }}>
                  <AlertTriangle size={16} color={tipoId ? colors.tactical.warning : colors.text.muted} />
                  <Text style={{ color: tipoId ? colors.text.primary : colors.text.muted, fontSize: 14 }}>
                    {tipoId
                      ? (tipos.find((t) => t.id === tipoId)?.nombre || "Tipo seleccionado")
                      : "Tipo de incidencia (obligatorio)"}
                  </Text>
                </View>
                <Text style={{ color: colors.text.muted, fontSize: 12 }}>{tipoMenuOpen ? "▲" : "▼"}</Text>
              </TouchableOpacity>
              {tipoMenuOpen && (
                <View style={{
                  backgroundColor: colors.bg.charcoal,
                  borderWidth: 1, borderColor: colors.surface.border,
                  borderRadius: radius.md, marginTop: 4, overflow: "hidden",
                }}>
                  {tipos.map((t) => (
                    <TouchableOpacity
                      key={t.id}
                      style={{
                        paddingHorizontal: spacing.md, paddingVertical: spacing.sm + 2,
                        borderBottomWidth: 1, borderBottomColor: colors.surface.border,
                        backgroundColor: tipoId === t.id ? "rgba(245,158,11,0.15)" : "transparent",
                      }}
                      onPress={() => { setTipoId(t.id); setTipoMenuOpen(false); }}
                    >
                      <Text style={{ color: colors.text.primary, fontSize: 14 }}>{t.nombre}</Text>
                    </TouchableOpacity>
                  ))}
                </View>
              )}
            </View>
          )}
          <View style={{ flexDirection: "row", gap: spacing.sm }}>
            <TouchableOpacity
              style={[styles.actionPill, recording && { backgroundColor: colors.tactical.panic + "30", borderColor: colors.tactical.panic }]}
              onPress={recording ? stopRec : startRec} disabled={transcribing} testID="incidencia-voice"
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
              onPress={pickPhoto} disabled={photos.length >= 4} testID="incidencia-photo"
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
            style={[
              styles.submitBtn,
              { backgroundColor: colors.tactical.warning },
              (submitting || !text.trim()) && { opacity: 0.5 },
            ]}
            onPress={submit} disabled={submitting || !text.trim()} testID="incidencia-submit"
          >
            {submitting
              ? <ActivityIndicator color={colors.bg.obsidian} />
              : <Text style={styles.submitText}>Reportar Incidencia</Text>}
          </TouchableOpacity>
        </ScrollView>
      </View>
    </KeyboardAvoidingView>
  );
}
