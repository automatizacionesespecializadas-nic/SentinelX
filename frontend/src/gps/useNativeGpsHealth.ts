/**
 * SentinelX — Hook para consumir la salud real del servicio nativo Kotlin.
 *
 * Iter 48 (Fix E). Sustituye el estado ficticio "gpsActive" (que solo
 * indicaba si JS pensaba que había un turno abierto) por el estado
 * verificado del pipeline nativo (heartbeat, failover activo, alive).
 *
 * Usage:
 *   const health = useNativeGpsHealth();  // polling cada 15s
 *   health.state === "alive"          → ✅ nativo enviando
 *   health.state === "failover"       → 🟡 JS de respaldo activo
 *   health.state === "stale"          → ⚠️ pausado, esperando reinicio
 *   health.state === "down"           → ❌ sin tracking activo
 *   health.state === "disabled"       → ⚪ modo "js" o iOS (nativo no aplica)
 *   health.ageMs                      → ms desde el último heartbeat (o Infinity)
 *   health.ownerLabel                 → "Nativo" | "Híbrido" | "JS" | "iOS"
 */
import { useEffect, useState, useCallback, useRef } from "react";
import { AppState, Platform } from "react-native";
import { getGpsOwner, type GpsOwner } from "@/src/gps/gpsOwnerFlag";
import { getNativeFgsStatus } from "@/src/gps/nativeGpsBridge";
import { isFailoverActive } from "@/src/gps/failoverMonitor";

export type NativeHealthState =
  | "alive"       // heartbeat <60s
  | "warning"     // heartbeat 60-120s
  | "failover"    // JS respaldo activo
  | "stale"       // heartbeat >120s, sin failover aún
  | "down"        // sin heartbeat en absoluto o >5min
  | "disabled";   // modo js/iOS

export type NativeGpsHealth = {
  state: NativeHealthState;
  ageMs: number;
  owner: GpsOwner;
  ownerLabel: string;
  color: string;
  emoji: string;
  msg: string;
};

const POLL_INTERVAL_MS = 15_000;

function labelFor(owner: GpsOwner): string {
  if (Platform.OS !== "android") return "iOS";
  switch (owner) {
    case "native": return "Nativo";
    case "hybrid": return "Híbrido";
    case "js": return "JS";
  }
}

function computeState(owner: GpsOwner, ageMs: number, failoverOn: boolean): NativeHealthState {
  if (Platform.OS !== "android") return "disabled";
  if (owner === "js") return "disabled";
  // Iter 59 (Fix) — Si el nativo revivió (heartbeat <60s) PERO la flag
  // sentinelx_failover_js_active quedó residual de una sesión anterior,
  // priorizamos "alive" y dejamos que el failoverMonitor apague JS en el
  // próximo tick (30s). Antes: la UI mostraba "respaldo JS activo"
  // inmediatamente aunque el nativo estuviera corriendo bien.
  if (Number.isFinite(ageMs) && ageMs < 60_000) return "alive";
  if (failoverOn) return "failover";
  if (!Number.isFinite(ageMs)) return "down";
  if (ageMs < 120_000) return "warning";
  if (ageMs < 300_000) return "stale";
  return "down";
}

function metaFor(state: NativeHealthState, ageMs: number): { color: string; emoji: string; msg: string } {
  switch (state) {
    case "alive":
      return { color: "#00B37E", emoji: "✅", msg: "Tracking activo · enviando en vivo" };
    case "warning":
      return { color: "#F0A500", emoji: "⚠️", msg: `Retraso en tracking · último ping hace ${Math.round(ageMs/1000)}s` };
    case "failover":
      return { color: "#F0A500", emoji: "🔄", msg: "Respaldo JS activo · nativo temporalmente inactivo" };
    case "stale":
      return { color: "#FF8A3D", emoji: "⏸️", msg: `Tracking pausado · esperando reinicio (${Math.round(ageMs/60_000)}min)` };
    case "down":
      return { color: "#FF5C5C", emoji: "❌", msg: "Sin tracking · toque para reiniciar" };
    case "disabled":
      return { color: "#888", emoji: "⚪", msg: "Modo JS · tracking por app" };
  }
}

export function useNativeGpsHealth(): NativeGpsHealth {
  const [state, setState] = useState<NativeGpsHealth>({
    state: "disabled",
    ageMs: Infinity,
    owner: "hybrid",
    ownerLabel: labelFor("hybrid"),
    color: "#888",
    emoji: "⚪",
    msg: "Consultando…",
  });
  const mounted = useRef(true);

  const refresh = useCallback(async () => {
    try {
      const [owner, status, failoverOn] = await Promise.all([
        getGpsOwner(),
        getNativeFgsStatus(),
        isFailoverActive(),
      ]);
      const ageMs = status.ageMs ?? Number.POSITIVE_INFINITY;
      const s = computeState(owner, ageMs, failoverOn);
      const meta = metaFor(s, ageMs);
      if (!mounted.current) return;
      setState({
        state: s,
        ageMs,
        owner,
        ownerLabel: labelFor(owner),
        ...meta,
      });
    } catch {
      // silencioso — vale la pena mostrar el último estado
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    refresh();
    const id = setInterval(refresh, POLL_INTERVAL_MS);
    const sub = AppState.addEventListener("change", (s) => {
      if (s === "active") refresh();
    });
    return () => {
      mounted.current = false;
      clearInterval(id);
      sub.remove();
    };
  }, [refresh]);

  return state;
}
