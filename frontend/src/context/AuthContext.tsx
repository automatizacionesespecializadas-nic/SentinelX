/**
 * Sentinel X — Auth context with token persistence.
 */
import React, { createContext, useContext, useEffect, useState, ReactNode } from "react";
import { storage } from "@/src/utils/storage";
import { api, TOKEN_KEY, TENANT_KEY, EmpresaPublic, UsuarioPublic } from "@/src/api/client";
import { offlineQueue } from "@/src/utils/offlineQueue";

type AuthState = {
  user: UsuarioPublic | null;
  empresa: EmpresaPublic | null;
  loading: boolean;
  setSession: (token: string, user: UsuarioPublic, empresa: EmpresaPublic) => Promise<void>;
  setTenant: (empresa: EmpresaPublic) => Promise<void>;
  logout: () => Promise<void>;
};

const AuthCtx = createContext<AuthState | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<UsuarioPublic | null>(null);
  const [empresa, setEmpresa] = useState<EmpresaPublic | null>(null);
  const [loading, setLoading] = useState(true);

  // bootstrap: read token, hydrate session
  useEffect(() => {
    (async () => {
      const token = await storage.secureGet<string>(TOKEN_KEY, "");
      if (token) {
        // Active session — load empresa from the server (source of truth),
        // never from local cache to prevent showing stale/cross-tenant data.
        const res = await api.me();
        if (res.ok) {
          setUser(res.data.user);
          setEmpresa(res.data.empresa);
          await storage.setItem(TENANT_KEY, JSON.stringify(res.data.empresa));
        } else {
          // Token invalid/expired — clear everything and force fresh start.
          await storage.secureRemove(TOKEN_KEY);
          await storage.removeItem(TENANT_KEY);
        }
      } else {
        // CRITICAL multi-tenant safety: with NO active session, never load the
        // cached tenant. Otherwise the splash/login would expose one tenant's
        // branding (logo, name, colors) to a user about to log into a DIFFERENT
        // tenant on the same device. The user must re-enter the domain.
        await storage.removeItem(TENANT_KEY);
        setEmpresa(null);
      }
      setLoading(false);
    })();
    // start offline queue monitor (NetInfo + auto-sync)
    const unsub = offlineQueue.startMonitor();
    return () => { unsub(); };
  }, []);

  const setSession = async (token: string, u: UsuarioPublic, e: EmpresaPublic) => {
    await storage.secureSet(TOKEN_KEY, token);
    await storage.setItem(TENANT_KEY, JSON.stringify(e));
    setUser(u);
    setEmpresa(e);
  };

  const setTenant = async (e: EmpresaPublic) => {
    await storage.setItem(TENANT_KEY, JSON.stringify(e));
    setEmpresa(e);
  };

  const logout = async () => {
    // CRITICAL multi-tenant safety: clear BOTH token and tenant cache.
    // Keeping the empresa cached after logout would expose one tenant's
    // branding to a user about to log into a different tenant on the same
    // device/browser. Force them back to the domain entry screen.
    await storage.secureRemove(TOKEN_KEY);
    await storage.removeItem(TENANT_KEY);
    setUser(null);
    setEmpresa(null);
  };

  return (
    <AuthCtx.Provider value={{ user, empresa, loading, setSession, setTenant, logout }}>
      {children}
    </AuthCtx.Provider>
  );
}

export function useAuth(): AuthState {
  const ctx = useContext(AuthCtx);
  if (!ctx) throw new Error("useAuth must be inside AuthProvider");
  return ctx;
}
