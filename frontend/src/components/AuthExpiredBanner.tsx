/**
 * AuthExpiredBanner (SIX SIGMA Iter 41 → Iter 42)
 * ═══════════════════════════════════════════════════════════════════════
 * Banner persistente que se muestra cuando el GPS pipeline detecta HTTP 401
 * durante un turno de guardia. Root cause: JWT expiraba silenciosamente
 * durante turnos largos y todos los pings subsiguientes eran rechazados
 * sin notificar al usuario.
 *
 * COMPORTAMIENTO:
 *   • Lectura de `sentinelx_auth_expired` (AsyncStorage) en 3 momentos:
 *       1. Al montar (una sola vez)
 *       2. Cuando la app pasa de background/inactive → active (AppState)
 *       3. Cuando otro código emite el evento local `auth-expired-flag-changed`
 *   • Si el flag existe y su timestamp es reciente (<24h), muestra banner rojo.
 *   • Tap → invoca `logout()` del AuthContext y redirige a `/login`.
 *   • Tras re-auth exitosa, `setSession` en AuthContext limpia el flag.
 *
 * DIFERENCIA vs. Iter 41 (ELIMINACIÓN de setInterval):
 *   • Iter 41 usaba `setInterval(15_000)` → 5,760 wakes JS/día
 *   • Iter 42: cero timers periódicos. Solo reacciona a eventos.
 *   • Motivación: reducir "activity score" en HyperOS SecurityCenter que
 *     estaba clasificando la app como restricted y ejecutando FORCE STOP.
 *   • Riesgo: el banner podría tardar en aparecer si el user tiene la app
 *     abierta en foreground y ocurre un 401 durante ese uso. Mitigación:
 *     el `markAuthExpired()` en backgroundTask puede emitir un DeviceEventEmitter
 *     event si el pipeline detecta 401 mientras la app está viva → captura
 *     instantánea; ver `useAuthExpiredEventListener` abajo.
 *
 * DISEÑO:
 *   • Zero-cost cuando no hay flag: no renderiza (return null).
 *   • Sin timers periódicos → cero footprint idle.
 *   • Idempotente: el flag se refresca cada vez que el pipeline detecta 401,
 *     pero el evento AUTH_EXPIRED en logs está throttled a 60s en el pipeline.
 *   • Sin dependencias externas: solo React Native + AsyncStorage + expo-router.
 */

import React, { useCallback, useEffect, useState } from "react";
import { View, Text, TouchableOpacity, StyleSheet, Platform, AppState, DeviceEventEmitter } from "react-native";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { AlertCircle, LogIn } from "lucide-react-native";
import { useRouter } from "expo-router";
import { useAuth } from "@/src/context/AuthContext";

const AUTH_EXPIRED_KEY = "sentinelx_auth_expired";
// Iter 42: nombre del evento local que el pipeline GPS puede emitir para
// notificar al banner sin depender del polling.
const AUTH_EXPIRED_EVENT = "sentinelx:auth-expired-flag-changed";
// Flag "vencido" tras 24h para evitar mostrar banners fantasma después
// de una reinstalación o migración de storage.
const FLAG_STALE_MS = 24 * 60 * 60_000;

export function AuthExpiredBanner() {
  const [expired, setExpired] = useState<boolean>(false);
  const [busy, setBusy] = useState<boolean>(false);
  const router = useRouter();
  const { logout } = useAuth();

  const readFlag = useCallback(async () => {
    try {
      const raw = await AsyncStorage.getItem(AUTH_EXPIRED_KEY);
      if (!raw) {
        setExpired(false);
        return;
      }
      const ts = parseInt(raw, 10);
      if (!ts || Number.isNaN(ts)) {
        setExpired(false);
        return;
      }
      const age = Date.now() - ts;
      if (age > FLAG_STALE_MS) {
        // Flag muy viejo — probablemente stale (reinstall/migración).
        // Auto-limpiamos para no molestar al usuario con banners fantasma.
        try { await AsyncStorage.removeItem(AUTH_EXPIRED_KEY); } catch {}
        setExpired(false);
        return;
      }
      setExpired(true);
    } catch {
      setExpired(false);
    }
  }, []);

  useEffect(() => {
    // 1. Lectura inicial al montar
    readFlag();

    // 2. Escuchar cambios de AppState: cuando la app pasa a foreground,
    // releer el flag por si cambió mientras estábamos en background.
    const subAppState = AppState.addEventListener("change", (state) => {
      if (state === "active") {
        readFlag();
      }
    });

    // 3. Escuchar eventos locales del pipeline GPS: cuando markAuthExpired()
    // se ejecuta desde el background task, emite este evento; el banner lo
    // capta y actualiza sin necesidad de polling.
    const subEvent = DeviceEventEmitter.addListener(AUTH_EXPIRED_EVENT, () => {
      readFlag();
    });

    return () => {
      subAppState.remove();
      subEvent.remove();
    };
  }, [readFlag]);

  const handleReauth = useCallback(async () => {
    if (busy) return;
    setBusy(true);
    try {
      // Limpiar el flag INMEDIATAMENTE para no dejar la UI colgada si el
      // logout/router tarda un poco. Si el user cancela el login, el
      // próximo 401 del pipeline reescribirá el flag.
      try { await AsyncStorage.removeItem(AUTH_EXPIRED_KEY); } catch {}
      // Logout deja el TENANT_KEY intacto → login screen conoce la empresa.
      await logout();
      // Navegar a login (replace para no dejar la ruta previa en el stack).
      router.replace("/login");
    } finally {
      setBusy(false);
    }
  }, [busy, logout, router]);

  if (!expired) return null;

  return (
    <TouchableOpacity
      onPress={handleReauth}
      activeOpacity={0.85}
      style={styles.banner}
      testID="auth-expired-banner"
    >
      <AlertCircle size={16} color="#fff" />
      <View style={styles.textCol}>
        <Text style={styles.title}>Tu sesión ha expirado</Text>
        <Text style={styles.subtitle}>
          El GPS no puede enviar ubicaciones. Toca para volver a iniciar sesión.
        </Text>
      </View>
      <LogIn size={16} color="#fff" />
    </TouchableOpacity>
  );
}

const styles = StyleSheet.create({
  banner: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    backgroundColor: "#dc2626", // rojo tactical
    paddingHorizontal: 14,
    paddingVertical: 10,
    // iOS y Android tienen padding vertical distinto por default
    ...Platform.select({
      ios: { paddingVertical: 12 },
      android: { paddingVertical: 10 },
    }),
  },
  textCol: {
    flex: 1,
  },
  title: {
    color: "#fff",
    fontSize: 13,
    fontWeight: "700",
  },
  subtitle: {
    color: "#fee2e2",
    fontSize: 11,
    marginTop: 1,
  },
});
