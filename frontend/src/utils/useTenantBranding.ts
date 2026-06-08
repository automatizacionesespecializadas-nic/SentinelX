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

/**
 * Some tenants have uploaded a PNG but labelled it as image/jpeg (or
 * vice-versa). Browsers can be picky about favicons with the wrong MIME
 * type and will silently drop them. We sniff the actual format from the
 * base64 payload's magic bytes and rewrite the data URL prefix so the
 * <link> tag carries the correct type.
 */
function fixDataUrlMime(href: string): { href: string; type: string } {
  const m = /^data:[^;]*;base64,([A-Za-z0-9+/=]+)/.exec(href);
  if (!m) return { href, type: "" };
  const head = m[1].slice(0, 16);
  let type = "image/png";
  if (head.startsWith("iVBOR")) type = "image/png";          // PNG
  else if (head.startsWith("/9j/")) type = "image/jpeg";     // JPEG
  else if (head.startsWith("R0lG")) type = "image/gif";      // GIF
  else if (head.startsWith("UklGR")) type = "image/webp";    // WebP
  else if (head.startsWith("PHN2") || head.startsWith("PD94")) type = "image/svg+xml"; // SVG
  // Rebuild URL with the actual mime so picky browsers accept it.
  return { href: `data:${type};base64,${m[1]}`, type };
}

function setFavicon(href: string) {
  if (Platform.OS !== "web" || typeof document === "undefined") return;
  const { href: cleanHref, type } = fixDataUrlMime(href);
  // Remove existing icon links to avoid stale entries
  const existing = document.querySelectorAll(
    'link[rel="icon"], link[rel="shortcut icon"], link[rel="apple-touch-icon"]'
  );
  existing.forEach((el) => el.parentNode?.removeChild(el));
  // Inject the new icon
  const link = document.createElement("link");
  link.rel = "icon";
  if (type) link.type = type;
  link.href = cleanHref;
  document.head.appendChild(link);
  // Apple touch icon for iOS home-screen pinning
  const apple = document.createElement("link");
  apple.rel = "apple-touch-icon";
  apple.href = cleanHref;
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
