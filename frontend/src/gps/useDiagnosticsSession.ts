/**
 * SentinelX — useDiagnosticsSession hook (Fase 4).
 *
 * Poll ligero cada 60s a `/gps/diagnostics/my-status` para saber si
 * el super_admin habilitó la captura de logs para ESTE guardia.
 *
 *   is_active === true  → startPusher(session_id)
 *   is_active === false → stopPusher()
 *
 * Diseño defensivo para gama baja:
 *   • Poll cada 60s (no cada 10s como turno). Trade-off: latencia de
 *     activación ≤60s, casi imperceptible para un debug session.
 *   • Un solo poll al mount + interval → cero listeners globales.
 *   • Falla de red → simplemente skip ese ciclo, reintenta en 60s.
 *   • Cleanup en unmount → detiene interval + pusher.
 */

import { useEffect, useRef, useState } from "react";

import { api } from "@/src/api/client";
import {
  startPusher,
  stopPusher,
  isPusherActive,
  getActiveSessionId,
} from "@/src/gps/diagnosticsPusher";

const POLL_INTERVAL_MS = 60_000;

type MyStatus = {
  is_active: boolean;
  enabled_until: string | null;
  session_id: string | null;
};

export function useDiagnosticsSession(enabled: boolean = true): {
  isActive: boolean;
  sessionId: string | null;
  enabledUntil: string | null;
} {
  const [state, setState] = useState<MyStatus>({
    is_active: false,
    enabled_until: null,
    session_id: null,
  });
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const enabledRef = useRef(enabled);

  useEffect(() => {
    enabledRef.current = enabled;
  }, [enabled]);

  useEffect(() => {
    let cancelled = false;

    async function poll() {
      if (!enabledRef.current || cancelled) return;
      try {
        const res = await api.get<MyStatus>("/gps/diagnostics/my-status");
        if (!res.ok || cancelled) return;
        const st = res.data;
        setState(st);

        if (st.is_active && st.session_id) {
          // startPusher es idempotente — solo actúa si cambió el session_id.
          if (getActiveSessionId() !== st.session_id) {
            startPusher(st.session_id);
          }
        } else if (isPusherActive()) {
          stopPusher();
        }
      } catch {
        // silencio — reintenta próximo tick
      }
    }

    // Kickoff inmediato + interval.
    poll();
    timerRef.current = setInterval(poll, POLL_INTERVAL_MS);

    return () => {
      cancelled = true;
      if (timerRef.current) {
        clearInterval(timerRef.current);
        timerRef.current = null;
      }
      // NO detenemos el pusher aquí: puede seguir enviando desde otro
      // mount del hook. Solo lo detiene el backend con 403 cuando expira
      // o el propio hook detecta is_active=false.
    };
  }, []);

  return {
    isActive: state.is_active,
    sessionId: state.session_id,
    enabledUntil: state.enabled_until,
  };
}
