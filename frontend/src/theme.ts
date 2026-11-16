/**
 * Sentinel X — Design tokens (dual palette: DARK tactical + LIGHT corporate).
 * `colors` is a MUTABLE singleton: ThemeProvider replaces its inner palette
 * and force-remounts the consumer tree so StyleSheet.create() picks the new tones.
 */
export type ThemeMode = "light" | "dark";

export const DARK_COLORS = {
  mode: "dark" as ThemeMode,
  bg: { obsidian: "#050505", charcoal: "#0F0F13", slate: "#1A1A24" },
  // `elevated` is a slightly lifted surface used for sticky toolbars, chips
  // and modal footers — one notch brighter than `card` in dark mode.
  surface: { card: "#121215", border: "#272730", elevated: "#1C1C24" },
  // `tertiary` sits between `secondary` and `muted` — used for faint icons
  // and inert chips where `muted` is too dim and `secondary` too loud.
  text: { primary: "#FFFFFF", secondary: "#A1A1AA", tertiary: "#8B8B93", muted: "#71717A" },
  tactical: { panic: "#FF3B30", warning: "#FF9F0A", safe: "#34C759", telemetry: "#00E5FF" },
  tenant: { fallback: "#007AFF" },
};

export const LIGHT_COLORS = {
  mode: "light" as ThemeMode,
  bg: {
    obsidian: "#FFFFFF",     // header / nav bg
    charcoal: "#F1F5F9",     // body / page bg (slate-100)
    slate:    "#E2E8F0",     // toolbars / subtle separators (slate-200)
  },
  surface: {
    card:     "#FFFFFF",     // cards (white)
    border:   "#CBD5E1",     // (slate-300)
    elevated: "#F8FAFC",     // slate-50 — faint tint over white, matches dark
  },
  text: {
    primary:   "#0F172A",    // slate-900
    secondary: "#475569",    // slate-600
    tertiary:  "#64748B",    // slate-500 — between secondary and muted
    muted:     "#94A3B8",    // slate-400
  },
  tactical: {
    panic:     "#DC2626",    // red-600
    warning:   "#D97706",    // amber-600
    safe:      "#16A34A",    // green-600
    telemetry: "#2563EB",    // blue-600 — corporate cyan replacement
  },
  tenant: { fallback: "#2563EB" },
};

// Mutable singleton — assigned palette is replaced by ThemeProvider on theme change
const _state: { palette: typeof DARK_COLORS } = { palette: DARK_COLORS };

export const colors = new Proxy({} as typeof DARK_COLORS, {
  get(_t, k: string) {
    // @ts-ignore
    return _state.palette[k];
  },
});

export function setPalette(mode: ThemeMode) {
  _state.palette = mode === "light" ? LIGHT_COLORS : DARK_COLORS;
}

export function getCurrentMode(): ThemeMode {
  return _state.palette.mode;
}

export const spacing = {
  xs: 4, sm: 8, md: 16, lg: 24, xl: 32, xxl: 48,
};

export const radius = {
  sm: 4, md: 8, lg: 12, pill: 999,
};

export const typography = {
  h1: { fontSize: 32, fontWeight: "800" as const, letterSpacing: -0.5 },
  h2: { fontSize: 24, fontWeight: "700" as const, letterSpacing: -0.3 },
  h3: { fontSize: 18, fontWeight: "700" as const },
  body: { fontSize: 15, fontWeight: "500" as const },
  small: { fontSize: 13, fontWeight: "500" as const },
  // Short all-caps label used in form headings, metric chips and sticky
  // toolbars. Semibold at 11 px keeps it glanceable without stealing
  // attention from `body` copy underneath.
  label: { fontSize: 11, fontWeight: "600" as const, letterSpacing: 0.5 },
  mono: { fontSize: 14, fontFamily: "Courier" as const },
};

export const media = {
  splashBg:
    "https://static.prod-images.emergentagent.com/jobs/b27046cc-0089-4887-9072-f968b60c1a5d/images/623b31826b9bdba069013f0c83417a2093e0d3033fb4ecb840ea32d2e09f9edd.png",
  webLoginBg:
    "https://static.prod-images.emergentagent.com/jobs/b27046cc-0089-4887-9072-f968b60c1a5d/images/84ffc5f9cb7e5f323573dab5d0b2af2d789447e114eea36cb16cd1cb1395767a.png",
  logo:
    "https://customer-assets.emergentagent.com/job_sentinel-mobile-1/artifacts/yy8lf80k_Sentinel%20X%20Logo.png",
};
