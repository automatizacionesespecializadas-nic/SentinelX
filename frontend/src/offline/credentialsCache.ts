/**
 * SX — Cache de credenciales offline (multi-guardia).
 *
 * El teléfono puede ser compartido entre varios guardias (ej: equipo de la
 * garita). El cache guarda una LISTA de credenciales keyed por
 * `${empresa}:${codigo}` — nunca se sobreescribe la de un guardia con la
 * de otro. Cada entry tiene su propia expiración.
 *
 * TTL configurable desde Settings de Notificaciones → `offline_cache_dias`.
 * Default 3 días.
 *
 * Storage: SecureStore (iOS Keychain / Android Keystore). Sobrevive cerrar
 * app, reboot, actualizaciones. Solo se borra con "Borrar datos" o
 * desinstalar.
 */
import * as SecureStore from "expo-secure-store";
import {
  computePinFingerprint, constantTimeEquals,
} from "./pinFingerprint";

const KEY = "sx_offline_creds_v1";
const MAX_WRONG_ATTEMPTS = 5;
const LOCK_MINUTES = 15;

type Attempts = { count: number; first_at: number };

export type OfflineCredential = {
  domain: string;
  codigo: string;
  fingerprint: string;
  user: {
    id: string;
    codigo_empleado: string;
    nombre: string;
    role: string;
    telefono?: string | null;
    foto_url?: string | null;
  };
  empresa: {
    id: string;
    nombre: string;
    dominio_empresa: string;
    logo_url?: string | null;
  };
  /** Epoch ms de expiración. Si Date.now() > expires_at, se descarta. */
  expires_at: number;
  /** Epoch ms del último login online exitoso. */
  last_online_at: number;
  /** Intentos fallidos offline (anti-brute-force local). */
  attempts?: Attempts;
};

async function readAll(): Promise<Record<string, OfflineCredential>> {
  try {
    const raw = await SecureStore.getItemAsync(KEY);
    if (!raw) return {};
    return JSON.parse(raw);
  } catch { return {}; }
}

async function writeAll(map: Record<string, OfflineCredential>): Promise<void> {
  try { await SecureStore.setItemAsync(KEY, JSON.stringify(map)); } catch {}
}

function keyOf(domain: string, codigo: string): string {
  return `${domain.trim().toLowerCase()}::${codigo.trim()}`;
}

/**
 * Guarda o actualiza las credenciales de un guardia tras un login online
 * exitoso. Reinicia el contador de intentos fallidos.
 */
export async function saveOfflineCredential(opts: {
  domain: string;
  codigo: string;
  pin: string;
  user: OfflineCredential["user"];
  empresa: OfflineCredential["empresa"];
  cache_dias: number;
}): Promise<void> {
  const map = await readAll();
  const fingerprint = await computePinFingerprint(opts.domain, opts.codigo, opts.pin);
  const now = Date.now();
  const entry: OfflineCredential = {
    domain: opts.domain.trim().toLowerCase(),
    codigo: opts.codigo.trim(),
    fingerprint,
    user: opts.user,
    empresa: opts.empresa,
    expires_at: now + Math.max(1, opts.cache_dias) * 24 * 60 * 60 * 1000,
    last_online_at: now,
    attempts: { count: 0, first_at: 0 },
  };
  map[keyOf(opts.domain, opts.codigo)] = entry;
  await writeAll(map);
}

/**
 * Intenta validar un PIN offline.
 * Retorna la credencial si matchea y no está expirada ni bloqueada.
 * Retorna null + razón si no.
 */
export type OfflineLoginOutcome =
  | { ok: true; credential: OfflineCredential }
  | { ok: false; reason: "not_cached" | "expired" | "locked" | "wrong_pin"; lock_remaining_ms?: number };

export async function tryOfflineLogin(
  domain: string, codigo: string, pin: string,
): Promise<OfflineLoginOutcome> {
  const map = await readAll();
  const k = keyOf(domain, codigo);
  const entry = map[k];
  if (!entry) return { ok: false, reason: "not_cached" };

  const now = Date.now();
  if (now > entry.expires_at) {
    delete map[k];
    await writeAll(map);
    return { ok: false, reason: "expired" };
  }

  // Lock anti-brute-force local: 5 intentos fallidos en 15 min → bloqueo
  const atts = entry.attempts || { count: 0, first_at: 0 };
  const lockWindowMs = LOCK_MINUTES * 60 * 1000;
  if (atts.count >= MAX_WRONG_ATTEMPTS && (now - atts.first_at) < lockWindowMs) {
    return {
      ok: false,
      reason: "locked",
      lock_remaining_ms: lockWindowMs - (now - atts.first_at),
    };
  }
  if (atts.count >= MAX_WRONG_ATTEMPTS) {
    // Ventana expiró — reset
    entry.attempts = { count: 0, first_at: 0 };
  }

  const candidate = await computePinFingerprint(domain, codigo, pin);
  if (constantTimeEquals(candidate, entry.fingerprint)) {
    entry.attempts = { count: 0, first_at: 0 };
    map[k] = entry;
    await writeAll(map);
    return { ok: true, credential: entry };
  }

  // PIN incorrecto
  if (!entry.attempts) entry.attempts = { count: 0, first_at: now };
  if (entry.attempts.count === 0) entry.attempts.first_at = now;
  entry.attempts.count += 1;
  map[k] = entry;
  await writeAll(map);
  return { ok: false, reason: "wrong_pin" };
}

/** Elimina la credencial de un guardia (ej: desvinculación forzada). */
export async function deleteOfflineCredential(domain: string, codigo: string): Promise<void> {
  const map = await readAll();
  delete map[keyOf(domain, codigo)];
  await writeAll(map);
}

/** Lista todas las credenciales cacheadas (para pantalla de debug/admin). */
export async function listOfflineCredentials(): Promise<OfflineCredential[]> {
  const map = await readAll();
  return Object.values(map);
}

/** Purga credenciales expiradas. Se llama al abrir la app. */
export async function purgeExpired(): Promise<number> {
  const map = await readAll();
  const now = Date.now();
  let removed = 0;
  for (const [k, v] of Object.entries(map)) {
    if (now > v.expires_at) { delete map[k]; removed += 1; }
  }
  if (removed > 0) await writeAll(map);
  return removed;
}
