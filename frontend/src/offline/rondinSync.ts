/**
 * Sentinel X — Rondín Session offline-first.
 *
 * Problema: una sesión de rondín depende de un `sesion_id` que el server
 * crea en `/rondines/sesion/iniciar`. Todos los POSTs posteriores
 * (`/punto`, `/foto`, `/finalizar`) usan ese id en la URL. Si el guardia
 * pierde red después de iniciar, los endpoints intermedios fallan.
 *
 * Solución local-first:
 *   - Mantenemos una sesión local en AsyncStorage con un `local_id`.
 *   - Opcionalmente guardamos `server_id` cuando `/iniciar` se completa.
 *   - Cada punto QR / foto se encola localmente con `synced: false`.
 *   - Un sincronizador dedicado corre cuando hay red:
 *       1. Si no hay server_id → POST /iniciar → guardar server_id.
 *       2. Por cada punto pendiente → POST /punto → marcar synced.
 *       3. Por cada foto pendiente → upload S3 + POST /foto → marcar synced.
 *       4. Si status=finalizando → POST /finalizar → BORRAR sesión local.
 *
 * Al finalizar exitosamente: fotos a disco se borran, sesión local se
 * elimina. Ahorro de espacio como pediste.
 */
import AsyncStorage from "@react-native-async-storage/async-storage";
import { api } from "@/src/api/client";
import { uploadPhotoToKey } from "@/src/utils/upload";
import { deletePhoto } from "./photoStorage";

const KEY = "sx_rondin_local_session_v1";

export type LocalPunto = {
  local_id: string;
  qr_codigo: string;
  lat?: number | null;
  lng?: number | null;
  leido_at: string;
  synced: boolean;
  server_punto_id?: string;    // devuelto por el backend al sincronizar
  server_nombre?: string;
};

export type LocalFoto = {
  local_id: string;
  localUri: string;            // disco
  lat?: number | null;
  lng?: number | null;
  tomada_at: string;
  synced: boolean;
};

export type LocalRondinSession = {
  local_id: string;
  server_id?: string | null;
  user_id: string;             // dueño — para teléfonos compartidos
  puesto_id?: string | null;
  started_at: string;
  coords_inicio?: { lat?: number | null; lng?: number | null };
  status: "en_curso" | "finalizando";
  puntos: LocalPunto[];
  fotos: LocalFoto[];
  finalizacion?: {
    coords_fin?: { lat?: number | null; lng?: number | null };
    finalizado_at: string;
  };
};

function uid(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

async function read(): Promise<LocalRondinSession | null> {
  try { const raw = await AsyncStorage.getItem(KEY); return raw ? JSON.parse(raw) : null; } catch { return null; }
}
async function write(s: LocalRondinSession | null): Promise<void> {
  try {
    if (s) await AsyncStorage.setItem(KEY, JSON.stringify(s));
    else await AsyncStorage.removeItem(KEY);
  } catch {}
}

export async function getLocalSession(userId: string): Promise<LocalRondinSession | null> {
  const s = await read();
  // Scope por guardia — si el teléfono se comparte, solo el dueño ve la sesión.
  if (s && s.user_id !== userId) return null;
  return s;
}

export async function createLocalSession(opts: {
  userId: string;
  puestoId?: string | null;
  coords?: { lat?: number | null; lng?: number | null };
}): Promise<LocalRondinSession> {
  const s: LocalRondinSession = {
    local_id: uid(),
    server_id: null,
    user_id: opts.userId,
    puesto_id: opts.puestoId || null,
    started_at: new Date().toISOString(),
    coords_inicio: opts.coords,
    status: "en_curso",
    puntos: [],
    fotos: [],
  };
  await write(s);
  return s;
}

/** Marca la sesión como fijada al server_id (tras un /iniciar exitoso). */
export async function setServerId(userId: string, serverId: string): Promise<void> {
  const s = await getLocalSession(userId);
  if (!s) return;
  s.server_id = serverId;
  await write(s);
}

export async function addLocalPunto(
  userId: string,
  qr_codigo: string,
  coords?: { lat?: number | null; lng?: number | null },
): Promise<LocalPunto | null> {
  const s = await getLocalSession(userId);
  if (!s) return null;
  // Dedup local — mismo QR dos veces en la misma sesión = no-op.
  if (s.puntos.some((p) => p.qr_codigo === qr_codigo)) return null;
  const p: LocalPunto = {
    local_id: uid(), qr_codigo,
    lat: coords?.lat ?? null, lng: coords?.lng ?? null,
    leido_at: new Date().toISOString(), synced: false,
  };
  s.puntos.push(p);
  await write(s);
  return p;
}

export async function addLocalFoto(
  userId: string,
  localUri: string,
  coords?: { lat?: number | null; lng?: number | null },
): Promise<LocalFoto | null> {
  const s = await getLocalSession(userId);
  if (!s) return null;
  const f: LocalFoto = {
    local_id: uid(), localUri,
    lat: coords?.lat ?? null, lng: coords?.lng ?? null,
    tomada_at: new Date().toISOString(), synced: false,
  };
  s.fotos.push(f);
  await write(s);
  return f;
}

export async function markFinalizing(
  userId: string,
  coords?: { lat?: number | null; lng?: number | null },
): Promise<void> {
  const s = await getLocalSession(userId);
  if (!s) return;
  s.status = "finalizando";
  s.finalizacion = { coords_fin: coords, finalizado_at: new Date().toISOString() };
  await write(s);
}

export async function clearLocalSession(userId: string): Promise<void> {
  const s = await getLocalSession(userId);
  if (!s) return;
  // Borrar fotos locales que pudieran haber quedado (defensa cinturón y tirantes).
  for (const f of s.fotos) { try { await deletePhoto(f.localUri); } catch {} }
  await write(null);
}

// ──────────────────────── SINCRONIZADOR ────────────────────────

let syncing = false;
let syncStartedAt = 0;
const SYNC_LOCK_TIMEOUT_MS = 90_000;

/**
 * Sincroniza la sesión local contra el server.
 * Idempotente y re-llamable: si todo ya está sincronizado, no hace nada.
 * Devuelve stats para que el caller pueda loguear/mostrar progreso.
 */
export async function trySyncLocalSession(userId: string): Promise<{
  startedServer: boolean;
  puntosSynced: number;
  fotosSynced: number;
  finalized: boolean;
  errors: string[];
}> {
  const result = { startedServer: false, puntosSynced: 0, fotosSynced: 0, finalized: false, errors: [] as string[] };

  if (syncing) {
    const held = Date.now() - syncStartedAt;
    if (held < SYNC_LOCK_TIMEOUT_MS) return result;
    // Lock stale → forzar release
    console.warn(`[rondinSync] lock stale ${held}ms — release`);
  }
  syncing = true;
  syncStartedAt = Date.now();

  try {
    const s = await getLocalSession(userId);
    if (!s) return result;

    // 1. Si no hay server_id → /iniciar
    if (!s.server_id) {
      try {
        const res = await api.post<{ id: string } & Record<string, any>>(
          "/rondines/sesion/iniciar",
          { ...(s.coords_inicio || {}) },
        );
        if (res.ok && (res.data as any)?.id) {
          s.server_id = (res.data as any).id;
          result.startedServer = true;
          await write(s);
        } else {
          result.errors.push("iniciar: " + ((res as any).error || "sin id"));
          return result; // sin server_id, no podemos avanzar
        }
      } catch (e) { result.errors.push("iniciar: " + ((e as any)?.message || "net error")); return result; }
    }

    // 2. Puntos pendientes
    for (const p of s.puntos) {
      if (p.synced) continue;
      try {
        const res = await api.post<{ ok: boolean; punto?: any }>(
          `/rondines/sesion/${s.server_id}/punto`,
          { qr_codigo: p.qr_codigo, lat: p.lat, lng: p.lng },
        );
        if (res.ok) {
          p.synced = true;
          p.server_punto_id = (res.data as any)?.punto?.id;
          p.server_nombre = (res.data as any)?.punto?.nombre_punto;
          result.puntosSynced++;
          await write(s);
        } else if ((res as any).status === 409) {
          // Duplicado del lado servidor — marcamos como sincronizado igual.
          p.synced = true;
          result.puntosSynced++;
          await write(s);
        } else if ((res as any).status >= 400 && (res as any).status < 500) {
          // Permanente — marcamos como synced para no bloquear la cola del rondín.
          p.synced = true;
          await write(s);
          result.errors.push(`punto ${p.qr_codigo}: ${(res as any).error}`);
        } else {
          result.errors.push(`punto ${p.qr_codigo}: net/5xx — reintentar`);
          return result; // reintentará en el próximo ciclo
        }
      } catch (e) {
        result.errors.push("punto: " + ((e as any)?.message || "net"));
        return result;
      }
    }

    // 3. Fotos pendientes — upload a S3 + POST /foto, luego borrar local.
    for (const f of s.fotos) {
      if (f.synced) continue;
      try {
        // Subir foto a S3
        const up = await uploadPhotoToKey(f.localUri, "rondin_foto", {
          cliente_id: null, objetivo_id: null, asignacion_id: null,
          record_id: s.server_id || undefined, foto_id: f.local_id,
        });
        const res = await api.post(`/rondines/sesion/${s.server_id}/foto`, {
          foto_key: up.key, lat: f.lat, lng: f.lng,
        });
        if (res.ok) {
          f.synced = true;
          result.fotosSynced++;
          await write(s);
          try { await deletePhoto(f.localUri); } catch {}
        } else if ((res as any).status >= 400 && (res as any).status < 500) {
          f.synced = true;      // permanente → no bloquea
          await write(s);
          try { await deletePhoto(f.localUri); } catch {}
          result.errors.push(`foto: ${(res as any).error}`);
        } else {
          result.errors.push("foto: net/5xx — reintentar");
          return result;
        }
      } catch (e) {
        result.errors.push("foto upload: " + ((e as any)?.message || "net"));
        return result;
      }
    }

    // 4. Finalización pendiente
    if (s.status === "finalizando") {
      try {
        const res = await api.post(
          `/rondines/sesion/${s.server_id}/finalizar`,
          { ...(s.finalizacion?.coords_fin || {}) },
        );
        if (res.ok) {
          result.finalized = true;
          await clearLocalSession(userId);
        } else if ((res as any).status >= 400 && (res as any).status < 500) {
          // Permanente — limpiamos igual (ya cumplió su propósito local).
          result.errors.push(`finalizar: ${(res as any).error}`);
          await clearLocalSession(userId);
        } else {
          result.errors.push("finalizar: net/5xx — reintentar");
          return result;
        }
      } catch (e) {
        result.errors.push("finalizar: " + ((e as any)?.message || "net"));
        return result;
      }
    }

    return result;
  } finally {
    syncing = false;
    syncStartedAt = 0;
  }
}
