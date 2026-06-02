/**
 * Sentinel X — Tenant-aware date/time formatting.
 * The backend stores `created_at` in UTC ISO; this util formats it
 * using the tenant's configured timezone (defaults to America/Panama).
 */
export const DEFAULT_TENANT_TZ = "America/Panama";

export function formatDateTime(
  iso: string | Date,
  tz?: string | null,
  opts: Intl.DateTimeFormatOptions = {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  },
): string {
  try {
    let d: Date;
    if (typeof iso === "string") {
      // Backend stores datetime as naive UTC (no "Z" suffix). Append "Z" so
      // JavaScript parses it as UTC rather than as local browser time.
      const normalized =
        iso.endsWith("Z") || /[+-]\d{2}:?\d{2}$/.test(iso)
          ? iso
          : iso + "Z";
      d = new Date(normalized);
    } else {
      d = iso;
    }
    return new Intl.DateTimeFormat("es", {
      ...opts,
      timeZone: tz || DEFAULT_TENANT_TZ,
    }).format(d);
  } catch {
    return String(iso);
  }
}

export function formatTime(iso: string | Date, tz?: string | null): string {
  return formatDateTime(iso, tz, {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
}

/**
 * Convert an ISO date string (YYYY-MM-DD or a full ISO datetime) to DD/MM/YYYY.
 * This does NOT do any timezone conversion — it's a pure string reshape, which
 * is the right behavior for "operational date" fields (fecha_operativa, fecha,
 * fecha_emision, fecha_vencimiento, etc.) that represent a wall-clock date.
 */
export function formatIsoDate(s: string | null | undefined): string {
  if (!s) return "";
  const head = String(s).split("T")[0].split(" ")[0];
  const parts = head.split("-");
  if (parts.length === 3 && parts[0].length === 4 && /^\d+$/.test(parts.join(""))) {
    return `${parts[2]}/${parts[1]}/${parts[0]}`;
  }
  return String(s);
}
