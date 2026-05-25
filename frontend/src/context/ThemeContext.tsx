/**
 * Sentinel X — Theme context.
 * Persists mode in AsyncStorage. Mutates the singleton in theme.ts and triggers
 * a forced re-mount of children via the `key` prop so StyleSheet.create() picks
 * up new palette values.
 */
import React, { createContext, useCallback, useContext, useEffect, useState } from "react";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { Platform } from "react-native";
import { setPalette, LIGHT_COLORS, DARK_COLORS, ThemeMode } from "@/src/theme";
import { rebuildAllStyles } from "@/src/utils/themedStyles";

const STORAGE_KEY = "@sentinelx/theme";

type Ctx = {
  mode: ThemeMode;
  colors: typeof DARK_COLORS;
  isDark: boolean;
  setMode: (m: ThemeMode) => Promise<void>;
  toggle: () => Promise<void>;
  ready: boolean;
};

const ThemeCtx = createContext<Ctx | null>(null);

function applyWebClass(mode: ThemeMode) {
  if (Platform.OS !== "web") return;
  try {
    const doc = (globalThis as any)?.document;
    if (!doc?.documentElement) return;
    doc.documentElement.classList.toggle("dark", mode === "dark");
    doc.documentElement.classList.toggle("light", mode === "light");
    // Also reflect color-scheme so native form controls follow the theme
    doc.documentElement.style.colorScheme = mode;
    doc.body.style.backgroundColor = mode === "light" ? LIGHT_COLORS.bg.charcoal : DARK_COLORS.bg.obsidian;
  } catch {}
}

export function ThemeProvider({ children }: { children: React.ReactNode }) {
  // Mobile (iOS/Android) is locked to DARK — tactical guard UI.
  const isMobile = Platform.OS !== "web";
  const [mode, setModeState] = useState<ThemeMode>(isMobile ? "dark" : "light");
  const [ready, setReady] = useState(false);

  // Initial hydration
  useEffect(() => {
    (async () => {
      try {
        if (isMobile) {
          setPalette("dark");
          rebuildAllStyles();
          applyWebClass("dark");
          setModeState("dark");
          return;
        }
        const stored = await AsyncStorage.getItem(STORAGE_KEY);
        // Default to DARK on web (institutional tactical UI). Users can switch to light explicitly.
        const m: ThemeMode = stored === "light" ? "light" : "dark";
        setPalette(m);
        rebuildAllStyles();
        applyWebClass(m);
        setModeState(m);
      } catch {
        setPalette(isMobile ? "dark" : "light");
        rebuildAllStyles();
        applyWebClass(isMobile ? "dark" : "light");
      } finally {
        setReady(true);
      }
    })();
  }, []);

  const setMode = useCallback(async (m: ThemeMode) => {
    if (isMobile) return; // locked
    setPalette(m);
    rebuildAllStyles();
    applyWebClass(m);
    try { await AsyncStorage.setItem(STORAGE_KEY, m); } catch {}
    setModeState(m);
  }, [isMobile]);

  const toggle = useCallback(async () => {
    if (isMobile) return;
    await setMode(mode === "dark" ? "light" : "dark");
  }, [mode, setMode, isMobile]);

  const value: Ctx = {
    mode,
    colors: mode === "light" ? LIGHT_COLORS : DARK_COLORS,
    isDark: mode === "dark",
    setMode,
    toggle,
    ready,
  };

  if (!ready) return null;

  // key forces re-mount of the entire subtree when theme flips → StyleSheet.create
  // runs again with the new palette values (Proxy reads from singleton).
  return (
    <ThemeCtx.Provider value={value}>
      <React.Fragment key={mode}>{children}</React.Fragment>
    </ThemeCtx.Provider>
  );
}

export function useTheme(): Ctx {
  const ctx = useContext(ThemeCtx);
  if (!ctx) {
    // Fallback (when used outside provider — shouldn't happen)
    return {
      mode: "light",
      colors: LIGHT_COLORS,
      isDark: false,
      setMode: async () => {},
      toggle: async () => {},
      ready: true,
    };
  }
  return ctx;
}
