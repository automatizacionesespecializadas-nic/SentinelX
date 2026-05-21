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
      if (cachedTenant) {
        try {
          setEmpresa(JSON.parse(cachedTenant));
        } catch {}
      }
      if (token) {
        const res = await api.me();
        if (res.ok) {
          setUser(res.data.user);
          setEmpresa(res.data.empresa);
        } else {
          await storage.secureRemove(TOKEN_KEY);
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
