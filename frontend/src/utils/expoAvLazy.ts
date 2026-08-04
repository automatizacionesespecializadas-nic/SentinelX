/**
 * SentinelX — Lazy loader para expo-av.
 *
 * MOTIVO: expo-av está deprecado en SDK 54 (será removido en SDK 55) y bajo
 * `newArchEnabled: true` su carga JS al inicializar el bundle puede tirar
 * `TypeError: undefined is not a function` en `[runtime not ready]`,
 * matando el proceso vía SIGABRT antes de que la app arranque.
 *
 * ESTA UTILIDAD carga expo-av SOLO cuando alguien realmente lo necesita
 * (típicamente al presionar "grabar"), evitando que el módulo se resuelva
 * durante la fase de require inicial de Metro.
 *
 * MIGRACIÓN FUTURA: reemplazar por expo-audio.
 */

let _audioRef: any = null;
let _loadError: any = null;

/**
 * Devuelve el namespace `Audio` de expo-av la primera vez que se llama.
 * Lanza si expo-av no puede resolverse en runtime (mejor que un SIGABRT).
 */
export function getAudio(): any {
  if (_audioRef) return _audioRef;
  if (_loadError) throw _loadError;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require("expo-av");
    _audioRef = mod?.Audio;
    if (!_audioRef) {
      _loadError = new Error(
        "expo-av: módulo cargado pero 'Audio' es undefined. Puede que expo-av no esté enlazado bajo New Architecture."
      );
      throw _loadError;
    }
    return _audioRef;
  } catch (e: any) {
    _loadError = e;
    throw e;
  }
}

/**
 * Devuelve true si expo-av se pudo resolver correctamente (lo intenta y cachea el resultado).
 * Útil para deshabilitar botones/features de grabación si el módulo no está disponible.
 */
export function isAudioAvailable(): boolean {
  try {
    getAudio();
    return true;
  } catch {
    return false;
  }
}
