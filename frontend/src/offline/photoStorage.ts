/**
 * Sentinel X — Fotos offline con almacenamiento en disco.
 *
 * Problema que resuelve:
 *   - La cola offline guardaba fotos como `evidencia_base64` dentro del body.
 *   - 20 fotos encoladas sin red = AsyncStorage inflado + riesgo de OOM.
 *
 * Solución:
 *   1. Cuando el guardia saca una foto sin red, el base64 se copia a disco
 *      en el document directory interno (`sentinelx_photos/`).
 *   2. El op de la cola NO guarda el base64 — guarda SOLO la URI local de la
 *      foto + los campos que la describen (field name, kind, record_id).
 *   3. Al drenar la cola:
 *        a. Para cada foto local referenciada, leer del disco y subir a S3
 *           vía /files/upload → recibimos `key`.
 *        b. Reemplazar `local_photos` por `evidencias_keys` en el body.
 *        c. Enviar el POST normal al endpoint de la operación.
 *        d. Si el POST sale OK → BORRAR las fotos locales del disco.
 *           Si falla con 4xx permanente → mover al dead-letter con las fotos
 *           aún referenciadas para auditoría (se podrán limpiar manualmente).
 *   4. Cada 24 h, un cleanup barre fotos huérfanas (en disco pero sin
 *      referencia activa en la cola ni en el dead-letter).
 */
import * as FileSystem from "expo-file-system/legacy";
import { Platform } from "react-native";

export type GuardPhotoKind = "bitacora_foto" | "incidencia_foto" | "rondin_foto" | "generic";

export type LocalPhotoRef = {
  localUri: string;
  foto_id: string;           // discriminator (ej. "evidencia-0")
  kind: GuardPhotoKind;
  /** Nombre del campo final en el body de la operación. Ej: "evidencias_keys".
   *  La cola reemplaza este campo con el array de keys tras subir. */
  bodyField: "evidencias_keys" | "evidencia_key";
  /** Si bodyField es una colección, qué índice ocupa esta foto. */
  index?: number;
  /** Contexto de ruta S3 — se resuelve al drenar. Si no se proveen aquí, el
   *  caller debe asegurarse de inyectarlos antes del upload (ej. desde
   *  la asignación activa). */
  cliente_id?: string | null;
  objetivo_id?: string | null;
  asignacion_id?: string | null;
  record_id?: string | null;
};

// ─────────────────────── Directorio de fotos ───────────────────────

const PHOTO_DIR = `${FileSystem.documentDirectory || ""}sentinelx_photos/`;

async function ensureDir(): Promise<void> {
  if (!FileSystem.documentDirectory) return; // web
  try {
    const info = await FileSystem.getInfoAsync(PHOTO_DIR);
    if (!info.exists) {
      await FileSystem.makeDirectoryAsync(PHOTO_DIR, { intermediates: true });
    }
  } catch {}
}

/**
 * Persiste una foto (base64 o uri) en disco y devuelve su URI local estable.
 * Nombre del archivo: `${foto_id}_${timestamp}.jpg`.
 */
export async function savePhotoToDisk(
  foto_id: string,
  opts: { base64?: string | null; uri?: string | null },
): Promise<string | null> {
  if (Platform.OS === "web") return null;         // web no soporta este flujo
  if (!FileSystem.documentDirectory) return null;
  await ensureDir();

  const fname = `${foto_id.replace(/[^\w.-]+/g, "_")}_${Date.now()}.jpg`;
  const dest = `${PHOTO_DIR}${fname}`;

  try {
    if (opts.base64) {
      await FileSystem.writeAsStringAsync(dest, opts.base64, {
        encoding: FileSystem.EncodingType.Base64,
      });
      return dest;
    }
    if (opts.uri) {
      // Si la uri viene de la cámara/galería (típico `file:///...`), copiamos.
      await FileSystem.copyAsync({ from: opts.uri, to: dest });
      return dest;
    }
  } catch (e) {
    // Si falla el write, caller usa fallback (base64 en body) — no bloqueamos.
    console.warn("[photoStorage] savePhotoToDisk falló:", (e as any)?.message);
  }
  return null;
}

/** Borra una foto local. Silencioso si no existe (idempotente). */
export async function deletePhoto(localUri: string): Promise<void> {
  if (!localUri || Platform.OS === "web") return;
  try {
    const info = await FileSystem.getInfoAsync(localUri);
    if (info.exists) await FileSystem.deleteAsync(localUri, { idempotent: true });
  } catch {}
}

/** Borra múltiples fotos (batch). */
export async function deletePhotos(uris: string[]): Promise<void> {
  await Promise.all((uris || []).map((u) => deletePhoto(u)));
}

/**
 * Cleanup: borra fotos del directorio que no estén referenciadas por
 * ninguna URI pasada (de la cola + dead-letter). Se llama cada 24 h.
 */
export async function cleanOrphans(activeUris: string[]): Promise<number> {
  if (Platform.OS === "web" || !FileSystem.documentDirectory) return 0;
  await ensureDir();
  try {
    const files = await FileSystem.readDirectoryAsync(PHOTO_DIR);
    const activeSet = new Set(activeUris);
    let removed = 0;
    for (const f of files) {
      const full = `${PHOTO_DIR}${f}`;
      if (!activeSet.has(full)) {
        try { await FileSystem.deleteAsync(full, { idempotent: true }); removed++; } catch {}
      }
    }
    return removed;
  } catch { return 0; }
}

/**
 * Lee una foto del disco como base64 (fallback cuando el upload directo
 * desde file:// uri falla — ej. si expo-file-system no se llevó bien con
 * el upload multipart por alguna versión de SDK).
 */
export async function readAsBase64(localUri: string): Promise<string | null> {
  if (Platform.OS === "web") return null;
  try {
    return await FileSystem.readAsStringAsync(localUri, {
      encoding: FileSystem.EncodingType.Base64,
    });
  } catch { return null; }
}
