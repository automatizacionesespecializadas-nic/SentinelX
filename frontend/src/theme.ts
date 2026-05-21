/**
 * Sentinel X — Design tokens (tactical/command-center palette).
 * Per design_guidelines.json — dark, mission-critical.
 */
export const colors = {
  bg: {
    obsidian: "#050505",
    charcoal: "#0F0F13",
    slate: "#1A1A24",
  },
  surface: {
    card: "#121215",
    border: "#272730",
  },
  text: {
    primary: "#FFFFFF",
    secondary: "#A1A1AA",
    muted: "#71717A",
  },
  tactical: {
    panic: "#FF3B30",
    warning: "#FF9F0A",
    safe: "#34C759",
    telemetry: "#00E5FF",
  },
  tenant: {
    fallback: "#007AFF",
  },
};

export const spacing = {
  xs: 4,
  sm: 8,
  md: 16,
  lg: 24,
  xl: 32,
  xxl: 48,
};

export const radius = {
  sm: 4,
  md: 8,
  lg: 12,
  pill: 999,
};

export const typography = {
  h1: { fontSize: 32, fontWeight: "800" as const, letterSpacing: -0.5 },
  h2: { fontSize: 24, fontWeight: "700" as const, letterSpacing: -0.3 },
  h3: { fontSize: 18, fontWeight: "700" as const },
  body: { fontSize: 15, fontWeight: "500" as const },
  small: { fontSize: 13, fontWeight: "500" as const },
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
