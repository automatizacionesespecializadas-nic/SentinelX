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
      const cachedTenant = await storage.getItem<string>(TENANT_KEY, "");
      let initialEmpresa: EmpresaPublic | null = null;
      if (cachedTenant) {
        try {
          initialEmpresa = JSON.parse(cachedTenant);
          // Show cached version immediately so UI doesn't flash, but it will
          // be refreshed against the DB below.
          setEmpresa(initialEmpresa);
        } catch {}
      }
      if (token) {
        const res = await api.me();
        if (res.ok) {
          setUser(res.data.user);
          setEmpresa(res.data.empresa);
          await storage.setItem(TENANT_KEY, JSON.stringify(res.data.empresa));
        } else {
          await storage.secureRemove(TOKEN_KEY);
        }
      } else if (initialEmpresa?.dominio_empresa) {
        // No active session, but we have a cached tenant from a previous
        // visit. Re-resolve it against the DB so a renamed/logo-updated
        // tenant shows fresh data, and a deleted tenant gets cleared.
        const fresh = await api.resolveTenant(initialEmpresa.dominio_empresa);
        if (fresh.ok) {
          setEmpresa(fresh.data);
          await storage.setItem(TENANT_KEY, JSON.stringify(fresh.data));
        } else {
          // Tenant no longer exists / was disabled → clear cache to force
          // the user back to the domain entry screen.
          setEmpresa(null);
          await storage.removeItem(TENANT_KEY);
        }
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
    await storage.secureRemove(TOKEN_KEY);
    setUser(null);
    // keep empresa cached so login screen has branding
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
