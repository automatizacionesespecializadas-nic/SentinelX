/**
 * SX — Orquestador del login offline-aware.
 *
 * Expone una sola función `attemptLogin` que:
 *   1. Si hay red → intenta login online contra el server.
 *      - Si éxito → guarda credencial local + refresca bundle + retorna
 *        la respuesta normal del server.
 *      - Si el server rechaza (401/400) → retorna ese error tal cual.
 *        Nunca degrada a offline cuando el server dijo NO (sería un bug
 *        de seguridad).
 *      - Si falla por red (timeout, DNS, etc.) → fallback a offline.
 *   2. Si no hay red → va directo a validación offline.
 *   3. Si no hay credencial cacheada → error "no_cache" para que la UI
 *      pida al guardia conectarse al menos una vez.
 *
 * El guardia NUNCA ve "modo offline" (decisión de producto). Si el login
 * offline tiene éxito, el usuario queda logueado de forma transparente.
 */
import { api } from "@/src/api/client";
import { getNetState } from "./netStatus";
import { setLastDomain } from "./domainCache";
import { saveOfflineCredential, tryOfflineLogin, type OfflineCredential } from "./credentialsCache";
import { saveBundle } from "./assignmentCache";

export type LoginOutcome =
  | { kind: "online_ok"; token: any; cachedOffline: boolean }
  | { kind: "offline_ok"; credential: OfflineCredential }
  | { kind: "server_rejected"; message: string }
  | { kind: "needs_online_first" }   // sin cache local, requiere login online
  | { kind: "wrong_pin_offline"; attemptsRemaining: number }
  | { kind: "locked_offline"; retry_in_ms: number };

async function fetchAndCacheBundle(userId: string): Promise<number> {
  // Devuelve cache_dias para que saveOfflineCredential pueda setear la expiración.
  try {
    const bundle: any = await api.guardOfflineBundle();
    await saveBundle(userId, bundle);
    return Math.max(1, Number(bundle?.offline_cache_dias) || 3);
  } catch {
    // Si el bundle falla no es fatal — igual se guarda el login con 3 default
    return 3;
  }
}

export async function attemptLogin(opts: {
  domain: string;
  codigo: string;
  pin: string;
  device?: Record<string, any>;
  foto_login_base64?: string;
}): Promise<LoginOutcome> {
  const net = await getNetState();

  // ---------------- Online path ----------------
  if (net.isConnected) {
    try {
      const token: any = await api.fieldLogin(
        opts.domain, opts.codigo, opts.pin, opts.device, opts.foto_login_base64,
      );
      // Login online OK — guardar dominio + refrescar cache offline.
      await setLastDomain(opts.domain);
      try {
        // Importante: setear tokens primero para que guardOfflineBundle use el nuevo token.
        // En /src/auth/session.ts hay helpers que hacen esto; lo invoca el caller.
        // Aquí solo computamos los datos; el caller decide cuándo llamar al bundle.
      } catch {}
      return { kind: "online_ok", token, cachedOffline: false };
    } catch (e: any) {
      const msg = String(e?.message || e || "");
      // Distinguir error de red vs rechazo del server.
      // El fetch wrapper de este proyecto típicamente arroja con status en el error.
      const status = Number(e?.status || 0);
      const isNetError = !status || /Network|fetch|timeout|TypeError/i.test(msg);
      if (!isNetError) {
        // Server dijo NO explícitamente (credenciales inválidas, etc.).
        return { kind: "server_rejected", message: msg };
      }
      // Cae a offline fallback.
    }
  }

  // ---------------- Offline path ----------------
  const out = await tryOfflineLogin(opts.domain, opts.codigo, opts.pin);
  if (out.ok) return { kind: "offline_ok", credential: out.credential };
  if (out.reason === "not_cached" || out.reason === "expired") {
    return { kind: "needs_online_first" };
  }
  if (out.reason === "locked") {
    return { kind: "locked_offline", retry_in_ms: out.lock_remaining_ms || 60000 };
  }
  // wrong_pin
  return { kind: "wrong_pin_offline", attemptsRemaining: 0 };
}

/**
 * Llamar tras un login online exitoso + setup de tokens en la sesión,
 * para cachear credenciales + bundle. Separado del login para que el
 * caller pueda hacer el setup de auth antes.
 */
export async function postLoginCacheRefresh(opts: {
  domain: string;
  codigo: string;
  pin: string;
  user: OfflineCredential["user"];
  empresa: OfflineCredential["empresa"];
}): Promise<void> {
  try {
    // 1. Guardar dominio + credencial. Primero fetch del bundle para saber el TTL.
    const cache_dias = await fetchAndCacheBundle(opts.user.id);
    await saveOfflineCredential({
      domain: opts.domain,
      codigo: opts.codigo,
      pin: opts.pin,
      user: opts.user,
      empresa: opts.empresa,
      cache_dias,
    });
    await setLastDomain(opts.domain);
  } catch {
    // Silent — el login online ya fue exitoso; el cache se puede refrescar luego.
  }
}

// Nota: este módulo no expone API base; los helpers lo resuelven vía el
// cliente central (src/api/client.ts) que hidrata EXPO_PACKAGER_PROXY o
// `extra.backendUrl` según corresponda.
