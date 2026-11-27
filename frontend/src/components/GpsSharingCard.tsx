/**
 * SentinelX — GpsSharingCard
 *
 * Iter 60 — Card compacta de "Compartir ubicación" para roles configurables
 * (supervisor, vendedor, etc.). Reutiliza la MISMA infraestructura que el
 * guardia:
 *   - FGS nativo Kotlin via signalRunToNative() / commandNativeShutdown()
 *   - Alarma lifeline de 2min + BootReceiver
 *   - Cola offline + pings /gps/ping
 *
 * Diferencias vs el toggle del guardia:
 *   - NO requiere turno activo.
 *   - Rate fijo de 30s (no adaptativo). Menos complejidad, suficiente
 *     para supervisores que se mueven en vehículo la mayor parte del tiempo.
 *   - Sin panic / sin bitácora / sin rondines — solo el toggle.
 *
 * Gating: solo se renderiza si GET /gps/can-share devuelve allowed=true.
 */
import React, { useEffect, useRef, useState, useCallback } from "react";
import { View, Text, TouchableOpacity, StyleSheet, Platform, Alert, ActivityIndicator } from "react-native";
import * as Location from "expo-location";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { api } from "@/src/api/client";
import { colors, spacing, typography, radius } from "@/src/theme";

const PING_INTERVAL_MS = 30_000;

export function GpsSharingCard() {
  const [allowed, setAllowed] = useState<boolean | null>(null);
  const [active, setActive] = useState(false);
  const [busy, setBusy] = useState(false);
  const activeRef = useRef(false);
  const intervalRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Check permiso al montar
  useEffect(() => {
    (async () => {
      try {
        const res = await api.gpsCanShare();
        setAllowed(!!(res.ok && res.data?.allowed));
      } catch {
        setAllowed(false);
      }
    })();
  }, []);

  // Hydration: si al reabrir la app el nativo seguía activo, levantar el estado
  useEffect(() => {
    if (!allowed || Platform.OS === "web") return;
    (async () => {
      try {
        const flag = await AsyncStorage.getItem("sentinelx_gps_should_run");
        if (flag === "true" || flag === '"true"') {
          setActive(true);
          activeRef.current = true;
          startPingLoop(); // reanuda JS fallback
        }
      } catch {}
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [allowed]);

  const startPingLoop = useCallback(() => {
    if (intervalRef.current) return;
    const tick = async () => {
      if (!activeRef.current) return;
      try {
        const loc = await Location.getCurrentPositionAsync({
          accuracy: Location.Accuracy.Balanced,
        });
        await api.gpsPing(loc.coords.latitude, loc.coords.longitude, {
          precision: loc.coords.accuracy ?? 0,
          velocidad: loc.coords.speed ?? 0,
          regime: "vehicle",
        }).catch(() => {});
      } catch {}
      if (activeRef.current) {
        intervalRef.current = setTimeout(tick, PING_INTERVAL_MS);
      }
    };
    intervalRef.current = setTimeout(tick, 2000); // primer ping a los 2s
  }, []);

  const stopPingLoop = useCallback(() => {
    if (intervalRef.current) {
      clearTimeout(intervalRef.current);
      intervalRef.current = null;
    }
  }, []);

  const toggle = useCallback(async () => {
    if (busy) return;
    if (active) {
      Alert.alert(
        "Dejar de compartir ubicación",
        "¿Querés detener el envío de tu ubicación?",
        [
          { text: "Cancelar", style: "cancel" },
          {
            text: "Sí, detener",
            style: "destructive",
            onPress: async () => {
              setBusy(true);
              setActive(false);
              activeRef.current = false;
              stopPingLoop();
              try {
                await AsyncStorage.setItem("sentinelx_gps_active", JSON.stringify(false));
                if (Platform.OS !== "web") {
                  const { commandNativeShutdown } = await import("@/src/gps/nativeGpsBridge");
                  await commandNativeShutdown();
                }
                await api.gpsOff().catch(() => {});
              } finally {
                setBusy(false);
              }
            },
          },
        ]
      );
      return;
    }

    // START flow
    const perm = await Location.requestForegroundPermissionsAsync();
    if (perm.status !== "granted") {
      Alert.alert("Permiso requerido", "Habilitá la ubicación en Ajustes para compartir tu posición.");
      return;
    }
    if (Platform.OS !== "web") {
      try { await Location.requestBackgroundPermissionsAsync(); } catch {}
    }
    setBusy(true);
    try {
      await AsyncStorage.setItem("sentinelx_gps_active", JSON.stringify(true));
      if (Platform.OS !== "web") {
        const { signalRunToNative } = await import("@/src/gps/nativeGpsBridge");
        await signalRunToNative(); // dispara FGS Kotlin + lifeline
      }
      setActive(true);
      activeRef.current = true;
      startPingLoop();
    } finally {
      setBusy(false);
    }
  }, [active, busy, startPingLoop, stopPingLoop]);

  if (allowed !== true) return null;

  return (
    <View style={styles.card}>
      <View style={styles.header}>
        <Text style={styles.title}>📍 Compartir ubicación</Text>
        {active && <Text style={styles.statusBadge}>EN VIVO</Text>}
      </View>
      <Text style={styles.subtitle}>
        {active
          ? "Tu ubicación se está enviando cada 30 segundos."
          : "Activá para que operaciones te vea en el mapa en tiempo real."}
      </Text>
      <TouchableOpacity
        style={[styles.btn, active ? styles.btnActive : styles.btnInactive, busy && styles.btnBusy]}
        onPress={toggle}
        disabled={busy}
      >
        {busy ? (
          <ActivityIndicator color="#fff" />
        ) : (
          <Text style={styles.btnText}>
            {active ? "⏹  Detener" : "▶  Compartir ubicación"}
          </Text>
        )}
      </TouchableOpacity>
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    backgroundColor: colors.surface.card,
    borderWidth: 1,
    borderColor: colors.surface.border,
    borderRadius: radius.md,
    padding: spacing.md,
    marginBottom: spacing.md,
  },
  header: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    marginBottom: spacing.xs,
  },
  title: {
    ...typography.h3,
    color: colors.text.primary,
  },
  statusBadge: {
    backgroundColor: "#10b981",
    color: "#fff",
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 999,
    fontSize: 10,
    fontWeight: "700",
    letterSpacing: 0.5,
  },
  subtitle: {
    ...typography.small,
    color: colors.text.secondary,
    marginBottom: spacing.sm,
  },
  btn: {
    paddingVertical: 12,
    paddingHorizontal: 20,
    borderRadius: radius.sm,
    alignItems: "center",
    justifyContent: "center",
  },
  btnInactive: { backgroundColor: colors.tactical.telemetry },
  btnActive: {
    backgroundColor: "transparent",
    borderWidth: 2,
    borderColor: "#10b981",
  },
  btnBusy: { opacity: 0.6 },
  btnText: {
    color: "#fff",
    fontSize: 15,
    fontWeight: "700",
    letterSpacing: 0.5,
  },
});
