/**
 * Sentinel X — useMobileAutoRefresh
 * Auto-invoke a refresh callback every N ms, ONLY on iOS/Android.
 * Web is left untouched to avoid unnecessary load on the admin panel.
 * Pauses when the app goes to background (AppState !== "active").
 */
import { useEffect, useRef } from "react";
import { Platform, AppState, AppStateStatus } from "react-native";

export function useMobileAutoRefresh(
  fn: () => void | Promise<void>,
  intervalMs: number = 10_000,
  enabled: boolean = true,
) {
  const fnRef = useRef(fn);
  fnRef.current = fn;

  useEffect(() => {
    if (Platform.OS === "web") return;
    if (!enabled) return;

    let timer: any = null;
    const start = () => {
      if (timer) return;
      timer = setInterval(() => {
        try { fnRef.current(); } catch { /* swallow */ }
      }, intervalMs);
    };
    const stop = () => {
      if (timer) clearInterval(timer);
      timer = null;
    };

    // start immediately if app is active
    if (AppState.currentState === "active") start();

    const sub = AppState.addEventListener("change", (s: AppStateStatus) => {
      if (s === "active") start();
      else stop();
    });

    return () => {
      stop();
      sub.remove();
    };
  }, [intervalMs, enabled]);
}
