/**
 * Sentinel X — Auth context with token persistence.
 * Versión Final Six Sigma: Con validación de BASE_URL y persistencia defensiva de refresh_token.
 */
import React, { createContext, useContext, useEffect, useState, ReactNode } from "react";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { Platform } from "react-native";
import { storage } from "@/src/utils/storage";
import { api, TOKEN_KEY, TENANT_KEY, EmpresaPublic, UsuarioPublic, registerAuthLostHandler } from "@/src/api/client";
import { offlineQueue } from "@/src/utils/offlineQueue";

type CrudAction = "view" | "create" | "edit" | "delete";
export type PermisosMap = Record<string, Record<CrudAction, boolean>>;

type AuthState = {
  user: UsuarioPublic | null;
  empresa: EmpresaPublic | null;
  permisos: PermisosMap;
  loading: boolean;
  setSession: (token: string, user: UsuarioPublic, empresa: EmpresaPublic, permisos?: PermisosMap, refreshToken?: string) => Promise<void>;
  setTenant: (empresa: EmpresaPublic) => Promise<void>;
  clearTenant: () => Promise<void>;
  logout: () => Promise<void>;
  refreshUser: () => Promise<void>;
};

const AuthCtx = createContext<AuthState | null>(null);

// First-launch marker — lives in AsyncStorage which IS wiped on app
// uninstall (unlike SecureStore/Keychain on iOS, which can survive a
// reinstall and silently log the user back into a stale tenant).
// If this key is missing on boot we treat it as a fresh install and
// proactively wipe any orphaned token sitting in the OS keychain.
const INSTALL_MARKER_KEY = "sentinelx_install_marker";

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<UsuarioPublic | null>(null);
  const [empresa, setEmpresa] = useState<EmpresaPublic | null>(null);
  const [permisos, setPermisos] = useState<PermisosMap>({});
  const [loading, setLoading] = useState(true);

  // bootstrap: read token, hydrate session
  useEffect(() => {
    (async () => {
      // Detect fresh installs (iOS Keychain can survive uninstall). If the
      // install marker is missing, this is the first boot after a reinstall
      // or a profile reset — wipe any token that may have leaked through
      // the OS keychain so the user starts clean.
      try {
        const marker = await AsyncStorage.getItem(INSTALL_MARKER_KEY);
        if (!marker) {
          await storage.secureRemove(TOKEN_KEY);
          await storage.removeItem(TENANT_KEY);
          await AsyncStorage.setItem(INSTALL_MARKER_KEY, String(Date.now()));
        }
      } catch {
        /* best-effort; never block boot */
      }

      const token = await storage.secureGet<string>(TOKEN_KEY, "");
      if (token) {
        // Optimistic hydration: a valid token implies the cached tenant
        // belongs to that session, so we can safely paint the splash with
        // its branding (logo + name) BEFORE the /auth/me network call
        // returns. This makes the tab favicon and BootSplash show the
        // tenant identity instantly on refresh instead of a generic shield.
        try {
          const cached = await storage.getItem(TENANT_KEY, "");
          if (cached) {
            const parsed = JSON.parse(cached) as EmpresaPublic;
            if (parsed && parsed.id) setEmpresa(parsed);
          }
        } catch { /* ignore corrupt cache */ }

        // Active session — load empresa from the server (source of truth),
        // never from local cache to prevent showing stale/cross-tenant data.
        const res = await api.me();
        if (res.ok) {
          setUser(res.data.user);
          setEmpresa(res.data.empresa);
          setPermisos((res.data as any).permisos || {});
          // FASE 2 OFFLINE — también al bootstrap post-rehidratación.
          try { offlineQueue.setActiveUser(res.data.user.id); } catch {}
          await storage.setItem(TENANT_KEY, JSON.stringify(res.data.empresa));
        } else if (res.status === 401 || res.status === 403) {
          // SIX SIGMA Iter 36 (P0) — Discriminar entre token INVALIDADO
          // (401/403 servidor rechaza) y error TRANSITORIO (status=0 red
          // caída, timeout OkHttp zombie, doze mode post-relaunch).
          //
          // ANTES: cualquier `!res.ok` borraba el token, causando forced
          // re-login cuando el device relanzaba la app con red flaky
          // (WiFi handshake, cellular attach). El usuario reportaba
          // "cerró sesión sola" 3-4h después del login.
          //
          // AHORA: solo borramos si el servidor RESPONDIÓ y dijo "no auth".
          // En cualquier otro caso (network error, timeout, 5xx transitorio)
          // preservamos el token + tenant cache y dejamos que refreshUser()
          // reintente en foreground events. La UI hidrata con el cache
          // optimista ya pintado, y el usuario NO ve login.
          await storage.secureRemove(TOKEN_KEY);
          try { await AsyncStorage.removeItem(TOKEN_KEY); } catch {}
          await storage.removeItem(TENANT_KEY);
          setEmpresa(null);
        } else {
          // status === 0 (network / timeout) o 5xx transitorio → hidratar
          // sesión desde /me caché local (user/empresa/permisos previos)
          // para NO botar al usuario al login. La sig. llamada real a
          // cualquier endpoint reintentará y devolverá datos frescos.
          try {
            const cachedUserRaw = await storage.getItem("sentinelx_me_cache", "");
            if (cachedUserRaw) {
              const cachedMe = JSON.parse(cachedUserRaw);
              if (cachedMe?.user) setUser(cachedMe.user);
              if (cachedMe?.empresa) setEmpresa(cachedMe.empresa);
              if (cachedMe?.permisos) setPermisos(cachedMe.permisos);
            }
          } catch { /* si el cache está corrupto, seguimos con sólo tenant */ }
        }
      } else {
        // CRITICAL multi-tenant safety: with NO active session, never load the
        // cached tenant. Otherwise the splash/login would expose one tenant's
        // branding (logo, name, colors) to a user about to log into a DIFFERENT
        // tenant on the same device. The user must re-enter the domain.
        await storage.removeItem(TENANT_KEY);
        setEmpresa(null);
      }

      // CRITICAL multi-tenant safety — subdomain check.
      // If the URL host is `<tenant>.sentinelx-app.com` and there is a
      // cached session, ensure the cached tenant matches that subdomain.
      // Otherwise the user might land on tenant B's URL while still
      // carrying tenant A's token — which would let them see tenant A's
      // data on tenant B's domain. Force a logout to remove that path.
      try {
        if (typeof window !== "undefined" && window.location) {
          const host = (window.location.hostname || "").toLowerCase();
          const APEX = "sentinelx-app.com";
          if (host.endsWith("." + APEX)) {
            const sub = host.slice(0, host.length - APEX.length - 1);
            const RESERVED = new Set(["www", "app", "api", "admin", "console", "status"]);
            if (sub && !sub.includes(".") && !RESERVED.has(sub)) {
              const token2 = await storage.secureGet<string>(TOKEN_KEY, "");
              if (token2) {
                // Pull the freshly-hydrated tenant code from /me (already
                // set above). If it doesn't match the URL subdomain, hard
                // reset the session before any UI renders.
                const currentDom = (
                  await storage.getItem(TENANT_KEY, "").then(c => (c ? JSON.parse(c).dominio_empresa : ""))
                ).toString().toLowerCase();
                if (currentDom && currentDom !== sub) {
                  await storage.secureRemove(TOKEN_KEY);
                  await storage.removeItem(TENANT_KEY);
                  setUser(null);
                  setEmpresa(null);
                }
              }
            }
          }
        }
      } catch { /* never block boot for this guard */ }

      setLoading(false);
    })();

    // start offline queue monitor (NetInfo + auto-sync)
    const unsub = offlineQueue.startMonitor();
    return () => { unsub(); };
  }, []);

  const setSession = async (token: string, u: UsuarioPublic, e: EmpresaPublic, p?: PermisosMap, refreshToken?: string) => {
    await storage.secureSet(TOKEN_KEY, token);
    // Mirror del token a AsyncStorage SOLO en native. La tarea GPS
    // background corre en un runtime nativo distinto y no puede leer
    // SecureStore (Keychain/Keystore). En web NO hacemos mirror porque
    // `secureSet` ya usa AsyncStorage internamente y `JSON.stringify`a el
    // valor — duplicar el setItem aquí (sin stringify) sobreescribe la
    // misma key con un valor inválido para JSON.parse → token se pierde
    // → todas las APIs devuelven 401 → dashboard sale vacío.
    if (Platform.OS !== "web") {
      try { await AsyncStorage.setItem(TOKEN_KEY, token); } catch {}
    }
    await storage.setItem(TENANT_KEY, JSON.stringify(e));
    // SIX SIGMA Iter 41 — Al re-autenticarse, limpiar el flag de sesión
    // expirada (escrito por el GPS pipeline en `backgroundTask.ts` cuando
    // detecta HTTP 401). Sin esto, el banner de "Sesión expirada" persistiría
    // en la UI aunque el user ya haya vuelto a iniciar sesión.
    try { await AsyncStorage.removeItem("sentinelx_auth_expired"); } catch {}

    // ✅ CRÍTICO: Persistir BASE_URL para backgroundTask (contexto JS aislado
    // sin acceso a getBaseUrl). El FGS nativo lee esta key tras un restart
    // del proceso (Doze mode, OOM killer, reboot).
    // 🆕 PATCH SIX SIGMA: Validación de integridad antes de persistir.
    if (Platform.OS !== "web") {
      try {
        const { getBaseUrl } = await import("@/src/api/client");
        const baseUrl = getBaseUrl();
        
        // ✅ POKA-YOKE: Solo persistir si es una URL válida (http/https).
        // Si getBaseUrl() retorna undefined/null/"" por un bug de .env,
        // NO persistimos basura que el backgroundTask usaría ciegamente.
        if (baseUrl && (baseUrl.startsWith("http://") || baseUrl.startsWith("https://"))) {
          await AsyncStorage.setItem("sentinelx_base_url", baseUrl);
        } else {
          console.warn("[AuthContext] ⚠️ BASE_URL inválida detectada, no se persistirá:", baseUrl);
        }
      } catch (e) {
        console.warn("[AuthContext] Fallo al persistir BASE_URL:", e);
      }
    }

    // Iter 66 — Persistir refresh_token en TODAS las plataformas.
    // Antes el bloque era `Platform.OS !== "web"` pensando solo en el
    // Kotlin FGS. Ahora el cliente JS también necesita el refresh_token
    // para hacer silent-refresh cuando el access expira (60 min) sin
    // echar al usuario de sesión. En web el refresh_token queda en
    // localStorage (vía AsyncStorage adapter) — tradeoff XSS aceptado
    // para evitar el pánico de "token inválido" en cada reload.
    //
    // 🛡️ POKA-YOKE DEFENSIVO: Solo persistir si:
    //   1. refreshToken existe y es una cadena no vacía.
    //   2. Tiene longitud razonable (>20 chars, típicamente JWT).
    if (refreshToken && typeof refreshToken === "string" && refreshToken.length > 20) {
      try {
        await storage.secureSet("sentinelx_refresh_token", refreshToken);
        // Iter 77 — ADEMÁS de SecureStore, duplicar en AsyncStorage
        // porque el Kotlin FGS lee de `catalystLocalStorage` (RKStorage/
        // AsyncStorage), NO de Keystore. Sin esto, a los 60 min del JWT
        // el refresh falla con cachedRefreshToken=null → los pings se
        // apilan en cola nativa y el marker deja de actualizarse hasta
        // que el user reabra la app. Es el bug que causó "pings se
        // detienen a los exactos 60 min con ~250-320 pings".
        // Tradeoff seguridad: el access_token ya vive en AsyncStorage,
        // el refresh_token aquí es consistente con esa decisión.
        if (Platform.OS !== "web") {
          try {
            await AsyncStorage.setItem("sentinelx_refresh_token", refreshToken);
          } catch (e) {
            console.warn("[AuthContext] ⚠️ Fallo mirror refresh_token a AsyncStorage:", e);
          }
        }
        console.log("[AuthContext] ✅ refresh_token persistido (SecureStore + AsyncStorage para FGS)");
      } catch (e) {
        console.warn("[AuthContext] ⚠️ Fallo al persistir refresh_token:", e);
      }
    } else if (!refreshToken) {
      console.warn("[AuthContext] ⚠️ Backend no devolvió refresh_token. Silent-refresh y FGS no funcionarán.");
    }

    setUser(u);
    setEmpresa(e);
    setPermisos(p || {});
    // FASE 2 OFFLINE — informar a la cola quién es el guardia activo.
    // Scope: ops encoladas por este guardia solo se envían con SU token.
    // Si el teléfono lo usa después otro, la cola NO drena las ops del
    // anterior con el token nuevo.
    try { offlineQueue.setActiveUser(u.id); } catch {}

    // Iter 58 — Registro de push token (best-effort, no bloquea login).
    // Import ESTÁTICO (no `await import`) para evitar lazy-chunks que
    // Metro a veces no resuelve en preview tras instalar expo-notifications.
    // El módulo pushRegistration ya es seguro en web (no-op).
    try {
      const { registerForPush } = require("@/src/utils/pushRegistration");
      registerForPush(u.id).catch(() => { /* silent */ });
    } catch { /* module not available */ }
  };

  const setTenant = async (e: EmpresaPublic) => {
    await storage.setItem(TENANT_KEY, JSON.stringify(e));
    setEmpresa(e);
  };

  // ══════════════════════════════════════════════════════════════════════
  // SIX SIGMA: logout blindado con limpieza de GPS
  // Evita el "botón verde fantasma" y la fuga de datos entre sesiones.
  // ══════════════════════════════════════════════════════════════════════
  const logout = async () => {
    // 1. Detener el GPS explícitamente antes de borrar el token
    if (Platform.OS !== "web") {
      try {
        const bg = await import("@/src/gps/backgroundTask");
        await bg.stopBackgroundGps().catch((e: any) => {
          console.warn("[AuthContext] Error deteniendo GPS background:", e?.message);
        });
        await bg.stopGpsWatchdog().catch((e: any) => {
          console.warn("[AuthContext] Error deteniendo GPS watchdog:", e?.message);
        });
        // Iter 48 (Fix C) — El logout SÍ debe apagar el servicio nativo.
        // Usa el nuevo comando con TTL (60s) para evitar el deadlock del iter 47.
        await bg.commandNativeStop().catch((e: any) => {
          console.warn("[AuthContext] Error comandando stop al nativo:", e?.message);
        });
      } catch (e: any) {
        console.warn("[AuthContext] Fallo crítico al importar/detener GPS en logout:", e?.message);
      }
    }

    // 2. Multi-tenant: limpiamos el TOKEN, pero PRESERVAMOS el cache de tenant
    // (TENANT_KEY) para que cuando el usuario reabra la app no tenga que
    // volver a teclear el dominio de su empresa. La pantalla de tenant-access
    // detecta el cache y va directo a login. Si quiere cambiar de empresa,
    // hay un botón explícito "Cambiar empresa" que llama a clearTenant().
    await storage.secureRemove(TOKEN_KEY);
    // Iter 66 — refresh_token también se limpia vía secureRemove (funciona
    // en web+native). El entry de AsyncStorage.multiRemove abajo queda como
    // belt-and-braces por si Platform native tenía mirror paralelo.
    try { await storage.secureRemove("sentinelx_refresh_token"); } catch {}
    // Iter 77 — También limpiar el mirror de AsyncStorage (ver setSession).
    try { await AsyncStorage.removeItem("sentinelx_refresh_token"); } catch {}
    try { await AsyncStorage.removeItem(TOKEN_KEY); } catch {}
    try { await storage.removeItem("sentinelx_me_cache"); } catch {}

    // 3. Limpieza de seguridad de flags de GPS (Defensa en profundidad)
    // Esto garantiza que al iniciar sesión de nuevo, el sistema parta de
    // un estado limpio y evalúe correctamente si debe usar el modo nativo.
    try {
      await AsyncStorage.multiRemove([
        "sentinelx_gps_active",          // Resetear estado visual del botón
        "sentinelx_use_native_fgs",      // Forzar re-evaluación del modo nativo en el próximo login
        "sentinelx_gps_bg_lastOk",       // Limpiar timestamp de último ping
        "sentinelx_pending_off",         // Evitar flush stale en el próximo login
        "sentinelx_auth_expired",        // Limpiar banner de expiración
        "sentinelx_gps_retry_urgent",    // Evitar reintentos de sesión anterior
        "sentinelx_gps_bg_selfheal",     // Limpiar contador de self-heals previos
        "sentinelx_gps_bg_lastErr",      // Limpiar errores de sesión anterior
        "sentinelx_base_url",            // ✅ CRÍTICO: Evitar URL stale de tenant anterior
        "sentinelx_refresh_token"        // ✅ NUEVO: Evitar fuga de refresh_token entre sesiones
      ]);
    } catch (e: any) {
      console.warn("[AuthContext] Error limpiando flags de GPS en logout:", e?.message);
    }

    // 4. Resetear estado de React
    setUser(null);
    setPermisos({});
    // FASE 2 OFFLINE — desconectar el active user. La cola deja de drenar
    // ops hasta que otro guardia loguee. Las ops pendientes quedan en
    // storage: el próximo login del MISMO guardia las drenará cuando
    // haya red.
    try { offlineQueue.setActiveUser(null); } catch {}
    // Conservamos `empresa` y `TENANT_KEY` intactos para UX multi-tenant.
  };

  /** Olvida el tenant cacheado (usado desde la pantalla de domain entry). */
  const clearTenant = async () => {
    await storage.removeItem(TENANT_KEY);
    setEmpresa(null);
  };

  // Iter 66 — Registrar el handler global que el client.ts invoca cuando
  // el refresh_token también expira (401 definitivo del endpoint /auth/refresh).
  // Esto hace que la UI muestre login en vez de quedarse con pantalla vacía
  // y requests fallando silenciosamente. Se re-registra cada vez que logout
  // cambia de identidad (en la práctica una sola vez, pero es un ref estable
  // igualmente).
  useEffect(() => {
    registerAuthLostHandler(async () => {
      try { await logout(); } catch {}
    });
  }, []);

  const refreshUser = async () => {
    // Re-pull /auth/me so any server-side flag changes (must_change_password
    // toggled off, etc.) propagate to the rest of the UI immediately.
    const res = await api.me();
    if (res.ok) {
      setUser(res.data.user);
      setEmpresa(res.data.empresa);
      setPermisos((res.data as any).permisos || {});
      // SIX SIGMA Iter 36 (P0) — Actualiza cache offline de /me.
      try {
        await storage.setItem("sentinelx_me_cache", JSON.stringify({
          user: res.data.user,
          empresa: res.data.empresa,
          permisos: (res.data as any).permisos || {},
        }));
      } catch {}
    }
  };

  return (
    <AuthCtx.Provider value={{ user, empresa, permisos, loading, setSession, setTenant, clearTenant, logout, refreshUser }}>
      {children}
    </AuthCtx.Provider>
  );
}

export function useAuth(): AuthState {
  const ctx = useContext(AuthCtx);
  if (!ctx) throw new Error("useAuth must be inside AuthProvider");
  return ctx;
}

/**
 * Check whether the current user is allowed to perform an action on a resource.
 *
 * Resolution order:
 *   1. super_admin and admin_empresa always allowed (full bypass).
 *   2. If the permisos map contains the resource, use the cell value.
 *   3. Default DENY (safer than allow when the backend was bumped but the user
 *      hasn't logged out/in yet).
 *
 * Example:  if (can("empleados", "create")) { ...show button... }
 */
export function useCan(resource: string, action: CrudAction = "view"): boolean {
  const { user, permisos } = useAuth();
  if (!user) return false;
  if (user.role === "super_admin" || user.role === "admin_empresa") return true;
  const cell = permisos?.[resource];
  if (!cell) return false;
  return Boolean(cell[action]);
}