/**
 * SentinelX — Centralised image resize / compression helper.
 *
 * Two presets shape what gets persisted to MongoDB. Profile-style images
 * (tenant logos, employee photos, DAEM/portación/acreditación scans) are
 * downscaled aggressively to a small square-ish thumbnail since they're
 * always displayed as small UI thumbnails. Operational evidence (rondines,
 * incidencias, bitácora photos) keeps a bit more resolution because the
 * admin sometimes pinches to inspect detail (vehicle plates, IDs, etc.).
 *
 * Why this matters:
 *   - Mongo round-trips: avoiding 4 MB blobs lets the dashboard load in
 *     <300 ms even on slow connections.
 *   - Bandwidth: officers in the field typically upload over 3G/4G.
 *   - Disk: a tenant with 500 employees would otherwise consume ~2 GB
 *     just for ID photos. With resize → ~50 MB.
 */
import { ImageManipulator, SaveFormat } from "expo-image-manipulator";

export type ResizePreset = "profile" | "activity";

interface ResizeConfig {
  /** Largest side, in pixels. Aspect ratio is preserved. */
  maxSide: number;
  /** JPEG compression 0..1 (lower = smaller file, lower quality). */
  quality: number;
}

const PRESETS: Record<ResizePreset, ResizeConfig> = {
  // Profile docs: logos, employee photo, DAEM/portación/acreditación scans.
  // Always shown as small thumbnails (≤120 px in the UI), so 512 px max
  // gives admins room to zoom on detail pages without bloating storage.
  profile: { maxSide: 512, quality: 0.7 },
  // Operational evidence (rondín / incidencia / bitácora). User asked for
  // "entre baja y media" → 800 px @ 55% JPEG gives ~50–120 KB per photo.
  activity: { maxSide: 800, quality: 0.55 },
};

/**
 * Resize a base64-encoded image to the chosen preset. Accepts either a
 * raw base64 payload or a full `data:image/...;base64,...` URI; always
 * returns a fully-formed data URI (image/jpeg). Falls back to the input
 * unchanged if the manipulator throws (e.g. unsupported codec on an old
 * device) so callers never receive `null`.
 */
export async function resizeBase64(
  input: string,
  preset: ResizePreset = "profile",
): Promise<string> {
  const { maxSide, quality } = PRESETS[preset];
  // ImageManipulator can read either a file:// URI or a data: URI; if the
  // caller passed bare base64, prepend the data-URI header.
  const dataUri = input.startsWith("data:") ? input : `data:image/jpeg;base64,${input}`;
  try {
    const ctx = ImageManipulator.manipulate(dataUri);
    // resize({ width: maxSide }) preserves aspect ratio. The manipulator
    // will only DOWNSCALE; if the source is already smaller it's a no-op.
    ctx.resize({ width: maxSide });
    const image = await ctx.renderAsync();
    const result = await image.saveAsync({
      compress: quality,
      format: SaveFormat.JPEG,
      base64: true,
    });
    // Free the in-memory texture immediately — important on iOS where
    // multiple uploads can pile up. `dispose` is optional and only exists
    // on newer manipulator builds; cast and no-op silently otherwise.
    (image as any).dispose?.();
    return `data:image/jpeg;base64,${result.base64}`;
  } catch (_) {
    // Surface the original on any failure so the upload still works,
    // just without the resize benefit.
    return dataUri;
  }
}
