/**
 * Sentinel X — Tenant-aware browser branding (web only).
 *
 * Updates the browser tab favicon and document title to match the
 * currently active tenant (empresa.logo_url + empresa.nombre).
 * On native this is a no-op.
 */
import { useEffect } from "react";
import { Platform } from "react-native";
import { useAuth } from "@/src/context/AuthContext";

const DEFAULT_TITLE = "Sentinel X — Operaciones de Seguridad";

function setFavicon(href: string) {
  if (Platform.OS !== "web" || typeof document === "undefined") return;
  // Remove existing icon links to avoid stale entries
  const existing = document.querySelectorAll(
    'link[rel="icon"], link[rel="shortcut icon"], link[rel="apple-touch-icon"]'
  );
  existing.forEach((el) => el.parentNode?.removeChild(el));
  // Inject the new icon
  const link = document.createElement("link");
  link.rel = "icon";
  link.href = href;
  document.head.appendChild(link);
  // Apple touch icon for iOS home-screen pinning
  const apple = document.createElement("link");
  apple.rel = "apple-touch-icon";
  apple.href = href;
  document.head.appendChild(apple);
}

function setTitle(t: string) {
  if (Platform.OS !== "web" || typeof document === "undefined") return;
  document.title = t;
}

export function useTenantBranding() {
  const { empresa } = useAuth();
  useEffect(() => {
    if (Platform.OS !== "web") return;
    if (empresa?.logo_url) {
      setFavicon(empresa.logo_url);
    }
    if (empresa?.nombre) {
      setTitle(`${empresa.nombre} · Sentinel X`);
    } else {
      setTitle(DEFAULT_TITLE);
    }
  }, [empresa?.id, empresa?.logo_url, empresa?.nombre]);
}
