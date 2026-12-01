/**
 * SentinelX — compresión de imágenes antes de subir.
 *
 * Problema histórico:
 *   expo-image-picker con quality:0.6 todavía devuelve archivos de ~1–3 MB
 *   en cámaras modernas (teléfonos Redmi/Samsung actuales sacan JPEG a
 *   ~12 MP). Subir 4 fotos a S3 sobre 4G flaky toma ~20–40 s por foto y
 *   deja al guardia pensando que la app está colgada.
 *
 * Solución:
 *   Antes del upload redimensionamos a máx 1280 px por el lado largo
 *   y recomprimimos a JPEG 0.7. Resultado típico: 150–300 KB por foto
 *   sin pérdida visible para auditoría de bitácora.
 *
 * Fallback:
 *   Si expo-image-manipulator falla por cualquier razón (OOM, uri
 *   inválido, formato raro) devolvemos el URI original para NO bloquear
 *   el guardado. La bitácora igual se puede guardar con la foto grande.
 */
import { manipulateAsync, SaveFormat } from "expo-image-manipulator";

const MAX_DIMENSION = 1280;
const JPEG_QUALITY = 0.7;

export async function compressPhoto(
  uri: string,
  width?: number | null,
  height?: number | null,
): Promise<string> {
  try {
    const w = width || 0;
    const h = height || 0;
    // Si es pequeña, sólo recomprimimos sin resize (ahorra memoria).
    if (w > 0 && h > 0 && w <= MAX_DIMENSION && h <= MAX_DIMENSION) {
      const r = await manipulateAsync(uri, [], {
        compress: JPEG_QUALITY,
        format: SaveFormat.JPEG,
      });
      return r.uri || uri;
    }
    // Resize por el lado largo preservando aspect ratio.
    const longSide = Math.max(w, h);
    const scale = longSide > 0 ? MAX_DIMENSION / longSide : 1;
    const actions = longSide > 0
      ? [
          {
            resize: {
              width: Math.round((w || MAX_DIMENSION) * scale),
              height: Math.round((h || MAX_DIMENSION) * scale),
            },
          },
        ]
      : [{ resize: { width: MAX_DIMENSION } }];
    const r = await manipulateAsync(uri, actions as any, {
      compress: JPEG_QUALITY,
      format: SaveFormat.JPEG,
    });
    return r.uri || uri;
  } catch {
    // No bloqueamos el upload si el manipulator falla.
    return uri;
  }
}
