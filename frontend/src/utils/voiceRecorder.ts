/**
 * SentinelX — Hook de grabación de voz (Speech-to-Text).
 *
 * Migración expo-av → expo-audio (SDK 54+).
 *
 * MOTIVO:
 *   - expo-av está deprecado en SDK 54 y será removido en SDK 55.
 *   - expo-audio está diseñado para New Architecture y expone un hook
 *     que gestiona el ciclo de vida automáticamente (sin fugas).
 *
 * API:
 *   const { recording, transcribing, startRec, stopRec } =
 *     useVoiceRecorder({
 *       onTranscribed: (text) => setFormText(prev => prev + text),
 *       onStart: () => setOrigen("voz"),
 *       language: "es",
 *     });
 *
 * El hook encapsula:
 *   1. Permiso de micrófono (mensaje contextual si falta).
 *   2. Preset custom m4a/AAC 16 kHz mono 32 kbps (óptimo para Whisper —
 *      RecordingPresets.LOW_QUALITY grabaría `.3gp AMR-NB` en Android,
 *      que Whisper NO acepta).
 *   3. Transcripción vía api.transcribe() y emisión del texto por callback.
 *   4. Reset del audio mode después de grabar.
 */
import { useCallback, useState } from "react";
import { Alert } from "react-native";
import {
  useAudioRecorder,
  AudioModule,
  setAudioModeAsync,
  IOSOutputFormat,
  AudioQuality,
  type RecordingOptions,
} from "expo-audio";
import { api } from "@/src/api/client";

export type UseVoiceRecorderOptions = {
  /** Texto transcrito. Lo típico es concatenar al campo actual. */
  onTranscribed: (text: string) => void;
  /** Se dispara cuando la grabación realmente arrancó (post-permiso). */
  onStart?: () => void;
  /** ISO-639-1 que se envía a Whisper. Default "es". */
  language?: string;
};

/**
 * Preset custom diseñado para transcripción con OpenAI Whisper:
 *   - mono, 16 kHz, 32 kbps → suficiente para voz; archivos ~40 KB/10 s.
 *   - extensión `.m4a` (AAC): Whisper lo acepta en ambas plataformas.
 *
 * NOTA: NO usar `RecordingPresets.LOW_QUALITY` — en Android graba `.3gp`
 * AMR-NB que Whisper rechaza (400 "Unsupported audio format").
 */
const SPEECH_PRESET: RecordingOptions = {
  extension: ".m4a",
  sampleRate: 16000,
  numberOfChannels: 1,
  bitRate: 32000,
  android: {
    extension: ".m4a",
    outputFormat: "mpeg4",
    audioEncoder: "aac",
  },
  ios: {
    extension: ".m4a",
    outputFormat: IOSOutputFormat.MPEG4AAC,
    audioQuality: AudioQuality.LOW,
    linearPCMBitDepth: 16,
    linearPCMIsBigEndian: false,
    linearPCMIsFloat: false,
  },
  web: {
    mimeType: "audio/webm",
    bitsPerSecond: 32000,
  },
};

export function useVoiceRecorder(opts: UseVoiceRecorderOptions) {
  const { onTranscribed, onStart, language = "es" } = opts;
  const recorder = useAudioRecorder(SPEECH_PRESET);
  const [recording, setRecording] = useState(false);
  const [transcribing, setTranscribing] = useState(false);

  const startRec = useCallback(async () => {
    try {
      const perm = await AudioModule.requestRecordingPermissionsAsync();
      if (!perm.granted) {
        Alert.alert("Permiso requerido", "Habilite acceso al micrófono en Ajustes.");
        return;
      }
      await setAudioModeAsync({
        allowsRecording: true,
        playsInSilentMode: true,
      });
      await recorder.prepareToRecordAsync();
      recorder.record();
      setRecording(true);
      onStart?.();
    } catch (e: any) {
      Alert.alert("Error", e?.message || "No se pudo iniciar la grabación");
    }
  }, [recorder, onStart]);

  const stopRec = useCallback(async () => {
    if (!recording) return;
    setTranscribing(true);
    // Limpiar estado SIEMPRE (incluso si el stop falla) para evitar que el
    // botón quede en "Escuchando..." para siempre.
    let uri: string | null | undefined;
    try {
      await recorder.stop();
      uri = recorder.uri;
    } catch (e: any) {
      Alert.alert("Error", e?.message || "Fallo al detener la grabación");
    } finally {
      setRecording(false);
      // Devolver el audio mode al estado por defecto para que la app no
      // deje la sesión de audio en "recording" tras un stop fallido.
      setAudioModeAsync({ allowsRecording: false }).catch(() => {});
    }
    if (!uri) {
      setTranscribing(false);
      return;
    }
    try {
      const res = await api.transcribe(uri, language);
      if (res.ok) {
        const text = (res.data as any)?.text || "";
        if (text) onTranscribed(text);
      } else {
        Alert.alert("Transcripción", `No disponible: ${res.error}`);
      }
    } catch (e: any) {
      Alert.alert("Error", e?.message || "Fallo al transcribir");
    } finally {
      setTranscribing(false);
    }
  }, [recorder, recording, language, onTranscribed]);

  return { recording, transcribing, startRec, stopRec };
}
