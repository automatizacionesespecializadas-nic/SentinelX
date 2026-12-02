/**
 * SentinelX — Helper universal para subir archivos binarios al backend.
 *
 * Reemplaza el flujo legacy donde el guardia convertía la foto a `data:
 * image/jpeg;base64,...` y la metía en el JSON del POST (foto se duplicaba
 * en memoria y crecía ~33% por el base64).
 *
 * Diseño:
 *   - Nativo (iOS/Android): leemos el archivo local (`file://...`) con
 *     `fetch` de `expo/fetch` que maneja file:// correctamente y produce
 *     un `Blob` directamente. No tocamos la foto como string base64.
 *   - Web: `fetch(uri)` sobre `blob:` o `data:` URIs produce un Blob
 *     nativo del navegador.
 *   - Nunca seteamos `Content-Type` manualmente — `FormData` agrega la
 *     boundary correcta.
 *   - Nunca usamos `form.append(field, { uri, name, type } as any)` que
 *     es el patrón viejo de react-native: en el runtime moderno
 *     (expo/fetch) lanza `Unsupported FormDataPart implementation`.
 *
 * Expone también `uploadPhotoToKey()`, un wrapper que sube la foto y
 * devuelve el `key` S3 listo para incluir en el payload POST del guardia.
 */
import { Platform } from "react-native";
import { fetch as expoFetch } from "expo/fetch";
import { storage } from "@/src/utils/storage";
import { getBaseUrl, TOKEN_KEY } from "@/src/api/client";

export type UploadFormOptions = {
  /** Campos de texto extra que acompañan al archivo. */
  fields?: Record<string, string | undefined | null>;
  /** URI local del archivo. `file://...` (nativo) o `blob:...`/`data:...` (web). */
  fileUri: string;
  /** Nombre del campo multipart donde va el archivo. Default "file". */
  fileField?: string;
  /** Nombre de archivo que ve el server. */
  filename?: string;
  /** Mime type. Si se omite, lo deducimos de la extensión (default jpeg). */
  mimeType?: string;
  /** Headers extra (ej. Authorization). `Content-Type` NO se setea aquí. */
  headers?: Record<string, string>;
};

/** Convierte una URI local a Blob usando el fetcher correcto de cada plataforma.
 *  Fuerza `type` al mime indicado — `expo/fetch` sobre `file://` suele devolver
 *  Blobs con `type=""`, lo que hace que el multipart envíe `Content-Type:
 *  application/octet-stream` y el backend responda 415 (bug visto en fotos
 *  offline que se quedaban reencoladas al drenar).
 */
async function uriToBlob(uri: string, mime: string): Promise<Blob> {
  if (Platform.OS === "web") {
    // En web los URIs son blob:... o data:...; el `fetch` nativo los maneja bien.
    const r = await fetch(uri);
    const b = await r.blob();
    // Si el browser no infirió un type útil, lo normalizamos al esperado.
    return b.type ? b : new Blob([b], { type: mime });
  }
  // En iOS/Android, `expo/fetch` maneja `file://` sin extra permissions.
  const r = await expoFetch(uri);
  const b = (await r.blob()) as unknown as Blob;
  // ¡Clave!: envolver el Blob para garantizar el content-type correcto.
  return new Blob([b], { type: mime });
}

function guessMime(uri: string, fallback = "image/jpeg"): string {
  const m = uri.toLowerCase().match(/\.(jpe?g|png|gif|webp|heic|heif|pdf)(?:\?|#|$)/);
  if (!m) return fallback;
  const ext = m[1];
  if (ext === "jpg" || ext === "jpeg") return "image/jpeg";
  if (ext === "png") return "image/png";
  if (ext === "gif") return "image/gif";
  if (ext === "webp") return "image/webp";
  if (ext === "heic") return "image/heic";
  if (ext === "heif") return "image/heif";
  if (ext === "pdf") return "application/pdf";
  return fallback;
}

/**
 * Sube un archivo a `${API_BASE}${path}` vía multipart/form-data y devuelve
 * el JSON parseado. El campo "Authorization" se agrega automáticamente
 * desde el token guardado.
 */
export async function uploadForm<T = any>(
  path: string,
  opts: UploadFormOptions,
): Promise<T> {
  const { fields = {}, fileUri, fileField = "file", filename, mimeType, headers = {} } = opts;
  const mime = mimeType || guessMime(fileUri);
  const blob = await uriToBlob(fileUri, mime);
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) {
    if (v !== undefined && v !== null && v !== "") form.append(k, String(v));
  }
  // El 3er argumento de `append` es el filename que verá el server.
  form.append(fileField, blob as any, filename || `photo.${mime.split("/")[1] || "jpg"}`);

  // Obtenemos el token del cliente API (ya maneja persistencia + tenant).
  const token = await storage
    .secureGet<string>(TOKEN_KEY, "")
    .catch(() => "");
  const authHeaders: Record<string, string> = token
    ? { Authorization: `Bearer ${token}` }
    : {};

  const baseUrl = getBaseUrl() || "";
  const url = `${baseUrl}${path}`;
  // Hard timeout 30 s — sin esto una red flaky dejaba el upload colgado
  // indefinidamente y el lock de la cola offline retenido 60 s por op.
  const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), 30_000) : null;
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { ...authHeaders, ...headers },
      body: form as any,
      signal: controller?.signal,
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => "");
      throw new Error(`Upload ${res.status}: ${txt.slice(0, 200)}`);
    }
    return (await res.json()) as T;
  } catch (e: any) {
    if (e?.name === "AbortError") {
      throw new Error("Upload timeout (30s)");
    }
    throw e;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Helper específico para fotos de guardia (bitácora / incidencias / rondín /
// mortandad). Agrupa todos los campos que espera `/api/v1/files/upload`.
// ─────────────────────────────────────────────────────────────────────────────

export type GuardPhotoKind =
  | "bitacora_foto"
  | "incidencia_foto"
  | "rondin_foto"
  | "generic";

export type UploadPhotoContext = {
  cliente_id?: string | null;
  objetivo_id?: string | null;
  asignacion_id?: string | null;
  /** ID del registro padre (bitácora / incidencia / rondín) para la ruta S3.
   * Puede ser un UUID generado del lado cliente que luego se envía al POST
   * principal, o uno derivado del contexto. */
  record_id?: string | null;
  /** Discriminador por foto (ej. "evidencia", "evidencia-0", "evidencia-1"). */
  foto_id: string;
};

/**
 * Sube una foto local a S3 y devuelve el `key` para incluir en el payload
 * del POST principal. Si falla, lanza el error (caller decide fallback a
 * base64).
 */
export async function uploadPhotoToKey(
  uri: string,
  kind: GuardPhotoKind,
  ctx: UploadPhotoContext,
): Promise<{ key: string; url?: string; size: number }> {
  const fields: Record<string, string | undefined | null> = {
    kind,
    cliente_id: ctx.cliente_id || undefined,
    objetivo_id: ctx.objetivo_id || undefined,
    asignacion_id: ctx.asignacion_id || undefined,
    foto_id: ctx.foto_id,
  };
  // Mapea `record_id` al campo específico que espera el backend.
  if (kind === "bitacora_foto") fields.bitacora_id = ctx.record_id || undefined;
  if (kind === "incidencia_foto") fields.incidencia_id = ctx.record_id || undefined;
  if (kind === "rondin_foto") fields.rondin_id = ctx.record_id || undefined;

  const r = await uploadForm<{ key: string; url?: string; size: number }>(
    "/api/v1/files/upload",
    { fileUri: uri, fields, filename: `${ctx.foto_id}.jpg`, mimeType: "image/jpeg" },
  );
  return r;
}
