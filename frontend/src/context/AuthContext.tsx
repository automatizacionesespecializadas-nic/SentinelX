/**
 * Sentinel X — Auth context with token persistence.
 */
import React, { createContext, useContext, useEffect, useState, ReactNode } from "react";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { Platform } from "react-native";
import { storage } from "@/src/utils/storage";
import { api, TOKEN_KEY, TENANT_KEY, EmpresaPublic, UsuarioPublic } from "@/src/api/client";
import { offlineQueue } from "@/src/utils/offlineQueue";

type CrudAction = "view" | "create" | "edit" | "delete";
export type PermisosMap = Record<string, Record<CrudAction, boolean>>;

type AuthState = {
  user: UsuarioPublic | null;
  empresa: EmpresaPublic | null;
  permisos: PermisosMap;
  loading: boolean;
  setSession: (token: string, user: UsuarioPublic, empresa: EmpresaPublic, permisos?: PermisosMap) => Promise<void>;
  setTenant: (empresa: EmpresaPublic) => Promise<void>;
  clearTenant: () => Promise<void>;
  logout: () => Promise<void>;
  refreshUser: () => Promise<void>;
};

const AuthCtx = createContext<AuthState | null>(null);

// First-launch marker — lives in AsyncStorage which IS wiped on app
// uninstall (unlike SecureStore/Keychain on iOS, which can survive a
// reinstall and silently log the user back into a stale tenant).
const INSTALL_MARKER_KEY = "sentinelx_install_marker";

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<UsuarioPublic | null>(null);
  const [empresa, setEmpresa] = useState<EmpresaPublic | null>(null);
  const [permisos, setPermisos] = useState<PermisosMap>({});
  const [loading, setLoading] = useState(true);

  // bootstrap: read token, hydrate session
  useEffect(() => {
    (async () => {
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
        try {
          const cached = await storage.getItem(TENANT_KEY);
          if (cached) {
            const parsed = JSON.parse(cached) as EmpresaPublic;
            if (parsed && parsed.id) setEmpresa(parsed);
          }
        } catch { /* ignore corrupt cache */ }
        
        const res = await api.me();
        if (res.ok) {
          setUser(res.data.user);
          setEmpresa(res.data.empresa);
          setPermisos((res.data as any).permisos || {});
          await storage.setItem(TENANT_KEY, JSON.stringify(res.data.empresa));
        } else if (res.status === 401 || res.status === 403) {
          await storage.secureRemove(TOKEN_KEY);
          try { await AsyncStorage.removeItem(TOKEN_KEY); } catch {}
          await storage.removeItem(TENANT_KEY);
          setEmpresa(null);
        } else {
          try {
            const cachedUserRaw = await storage.getItem("sentinelx_me_cache");
            if (cachedUserRaw) {
              const cachedMe = JSON.parse(cachedUserRaw);
              if (cachedMe?.user) setUser(cachedMe.user);
              if (cachedMe?.empresa) setEmpresa(cachedMe.empresa);
              if (cachedMe?.permisos) setPermisos(cachedMe.permisos);
            }
          } catch { /* si el cache está corrupto, seguimos con sólo tenant */ }
        }
      } else {
        await storage.removeItem(TENANT_KEY);
        setEmpresa(null);
      }
      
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
                const currentDom = (
                  await storage.getItem(TENANT_KEY).then(c => (c ? JSON.parse(c).dominio_empresa : ""))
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
    
    const unsub = offlineQueue.startMonitor();
    return () => { unsub(); };
  }, []);

  const setSession = async (token: string, u: UsuarioPublic, e: EmpresaPublic, p?: PermisosMap) => {
    await storage.secureSet(TOKEN_KEY, token);
    if (Platform.OS !== "web") {
      try { await AsyncStorage.setItem(TOKEN_KEY, token); } catch {}
    }
    await storage.setItem(TENANT_KEY, JSON.stringify(e));
    try { await AsyncStorage.removeItem("sentinelx_auth_expired"); } catch {}
    // Persistir BASE_URL para backgroundTask (contexto JS aislado sin acceso a getBaseUrl)
    if (Platform.OS !== "web") {
      try {
        const { getBaseUrl } = await import("@/src/api/client");
        await AsyncStorage.setItem("sentinelx_base_url", getBaseUrl());
      } catch {}
    }
    setUser(u);
    setEmpresa(e);
    setPermisos(p || {});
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
      } catch (e: any) {
        console.warn("[AuthContext] Fallo crítico al importar/detener GPS en logout:", e?.message);
      }
    }

    // 2. Multi-tenant: limpiamos el TOKEN, pero PRESERVAMOS el cache de tenant
    await storage.secureRemove(TOKEN_KEY);
    try { await AsyncStorage.removeItem(TOKEN_KEY); } catch {}
    try { await storage.removeItem("sentinelx_me_cache"); } catch {}
    
    // 3. Limpieza de seguridad de flags de GPS (Defensa en profundidad)
    try {
      await AsyncStorage.multiRemove([
        "sentinelx_gps_active",
        "sentinelx_use_native_fgs",
        "sentinelx_gps_bg_lastOk",
        "sentinelx_pending_off",
        "sentinelx_auth_expired",
        "sentinelx_gps_retry_urgent",  // evita flush stale en el próximo login
        "sentinelx_gps_bg_selfheal",   // limpiar contador de self-heals previos
        "sentinelx_gps_bg_lastErr",    // limpiar errores de sesión anterior
        "sentinelx_base_url"           // evitar URL stale de tenant anterior
      ]);
    } catch (e: any) {
      console.warn("[AuthContext] Error limpiando flags de GPS en logout:", e?.message);
    }

    // 4. Resetear estado de React
    setUser(null);
    setPermisos({});
    // Conservamos `empresa` y `TENANT_KEY` intactos.
  };

  /** Olvida el tenant cacheado (usado desde la pantalla de domain entry). */
  const clearTenant = async () => {
    await storage.removeItem(TENANT_KEY);
    setEmpresa(null);
  };

  const refreshUser = async () => {
    const res = await api.me();
    if (res.ok) {
      setUser(res.data.user);
      setEmpresa(res.data.empresa);
      setPermisos((res.data as any).permisos || {});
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
 */
export function useCan(resource: string, action: CrudAction = "view"): boolean {
  const { user, permisos } = useAuth();
  if (!user) return false;
  if (user.role === "super_admin" || user.role === "admin_empresa") return true;
  const cell = permisos?.[resource];
  if (!cell) return false;
  return Boolean(cell[action]);
}