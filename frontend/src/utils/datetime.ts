/**
 * Sentinel X — Tenant-aware date/time formatting.
 * The backend stores `created_at` in UTC ISO; this util formats it
 * using the tenant's configured timezone (defaults to America/Panama).
 */
/**
 * Normalize a backend ISO datetime string for safe parsing.
 *
 * The backend stores datetimes as naive UTC (no "Z" suffix). Per the
 * ECMAScript spec, `new Date("2026-06-03T16:56")` is interpreted as
 * BROWSER-LOCAL time, which produces different absolute instants in
 * different timezones. Appending "Z" forces UTC interpretation.
 *
 * Pure dates (YYYY-MM-DD) are returned as-is.
 */
export function normalizeIsoToUtc(s: string): string {
  if (typeof s !== "string") return s;
  // Pure date (no time component) → don't touch.
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  // Already has explicit TZ marker (Z or ±HH:MM).
  if (/[Zz]$/.test(s) || /[+-]\d{2}:?\d{2}$/.test(s)) return s;
  // Has a time component but no TZ → force UTC.
  if (s.includes("T") || s.includes(" ")) return s + "Z";
  return s;
}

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
      d = new Date(normalizeIsoToUtc(iso));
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
