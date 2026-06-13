/**
 * DateTime helpers — funciones puras para convertir entre representaciones:
 *   - "wall clock" en la TZ del tenant (lo que el usuario lee/escribe)
 *   - ISO 8601 UTC (lo que guardamos en backend)
 *
 * Extraído de CrudPanel.tsx para reuso y para reducir el tamaño del archivo
 * principal sin alterar la lógica. La lógica DST-safe permanece intacta.
 */
import { normalizeIsoToUtc } from "@/src/utils/datetime";

/** ISO 8601 (o YYYY-MM-DD) → valor para <input type="datetime-local" | "date"> en hora local del browser. */
export function toLocalInputValue(iso: string, dateOnly: boolean): string {
  try {
    // Si el valor ya es una fecha pura (YYYY-MM-DD), respetar tal cual para
    // evitar el bug UTC→local que mueve la fecha un día atrás en TZ negativas.
    if (dateOnly && typeof iso === "string") {
      const m = iso.match(/^(\d{4}-\d{2}-\d{2})/);
      if (m) return m[1];
    }
    const d = new Date(iso);
    if (isNaN(d.getTime())) return "";
    const pad = (n: number) => String(n).padStart(2, "0");
    const ymd = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    if (dateOnly) return ymd;
    return `${ymd}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  } catch { return ""; }
}

/**
 * Wall clock del tenant (independiente del browser).
 * Backend manda strings UTC naive (sin "Z"); normalizamos antes de proyectar.
 */
export function toTenantInputValue(iso: string, dateOnly: boolean, tz: string | null): string {
  if (!tz) return toLocalInputValue(iso, dateOnly);
  try {
    if (dateOnly && typeof iso === "string") {
      const m = iso.match(/^(\d{4}-\d{2}-\d{2})/);
      if (m) return m[1];
    }
    const d = new Date(normalizeIsoToUtc(iso));
    if (isNaN(d.getTime())) return "";
    const fmt = new Intl.DateTimeFormat("en-CA", {
      timeZone: tz,
      year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", hour12: false,
    });
    const parts = fmt.formatToParts(d);
    const get = (t: string) => parts.find((p) => p.type === t)?.value || "00";
    const hh = get("hour") === "24" ? "00" : get("hour");
    const ymd = `${get("year")}-${get("month")}-${get("day")}`;
    if (dateOnly) return ymd;
    return `${ymd}T${hh}:${get("minute")}`;
  } catch { return toLocalInputValue(iso, dateOnly); }
}

/**
 * Convierte un wall-clock (YYYY-MM-DDTHH:mm) interpretado en `tz` a un
 * UTC ISO instant. DST-safe para una sola corrección.
 */
export function tenantWallClockToUtcIso(wall: string, tz: string | null): string {
  if (!tz) return new Date(wall).toISOString();
  try {
    const normalized = wall.length === 16 ? wall + ":00" : wall;
    const candidateUtcMs = Date.parse(normalized + "Z");
    if (isNaN(candidateUtcMs)) return new Date(wall).toISOString();
    const fmt = new Intl.DateTimeFormat("en-CA", {
      timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
    });
    const parts = fmt.formatToParts(new Date(candidateUtcMs));
    const get = (t: string) => parts.find((p) => p.type === t)?.value || "00";
    const hh = get("hour") === "24" ? "00" : get("hour");
    const tzWall = `${get("year")}-${get("month")}-${get("day")}T${hh}:${get("minute")}:${get("second")}Z`;
    const tzWallMs = Date.parse(tzWall);
    if (isNaN(tzWallMs)) return new Date(candidateUtcMs).toISOString();
    const offsetMs = candidateUtcMs - tzWallMs;
    return new Date(candidateUtcMs + offsetMs).toISOString();
  } catch { return new Date(wall).toISOString(); }
}
