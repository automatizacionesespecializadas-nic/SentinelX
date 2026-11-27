/**
 * Sentinel X — Rondín session detail modal (web dashboard).
 *
 * Shown when an admin clicks a session card in the LivePanel. Displays:
 *  - Header with status (en_curso / finalizado), duration, officer
 *  - Timeline of scanned points (with timestamps + GPS if available)
 *  - Grid of documentation photos (clickable to enlarge)
 *  - Expected points vs scanned (completeness %)
 *
 * Photos are fetched on demand (the list endpoint omits them for performance).
 */
import React, { useEffect, useState } from "react";
import {
  View,
  Text,
  Modal,
  TouchableOpacity,
  StyleSheet,
  Image,
  ScrollView,
  ActivityIndicator,
  Platform,
} from "react-native";
import { X, Clock, MapPin, QrCode, Camera as CameraIcon, CheckCircle2, Circle } from "lucide-react-native";
import { api } from "@/src/api/client";
import { colors, spacing, radius } from "@/src/theme";
import { createThemedStyles } from "@/src/utils/themedStyles";
import { formatDateTime } from "@/src/utils/datetime";

type Props = {
  visible: boolean;
  sesionId: string | null;
  tz: string | null;
  refs: {
    empleados: any[];
    puestos: any[];
    objetivos: any[];
    clientes: any[];
  };
  onClose: () => void;
};

export default function RondinSesionDetalle({ visible, sesionId, tz, refs, onClose }: Props) {
  const [loading, setLoading] = useState(true);
  const [sesion, setSesion] = useState<any | null>(null);
  const [expected, setExpected] = useState<any | null>(null);
  const [zoomPhoto, setZoomPhoto] = useState<string | null>(null);

  useEffect(() => {
    if (!visible || !sesionId) {
      setSesion(null);
      setExpected(null);
      return;
    }
    let active = true;
    setLoading(true);
    (async () => {
      const [s, e] = await Promise.all([
        api.get<any>(`/rondines/sesion/${sesionId}`),
        api.get<any>(`/rondines/sesion/${sesionId}/puntos-esperados`),
      ]);
      if (active) {
        setSesion(s.ok ? s.data : null);
        setExpected(e.ok ? e.data : null);
        setLoading(false);
      }
    })();
    return () => {
      active = false;
    };
  }, [visible, sesionId]);

  if (!visible) return null;

  const ofic = sesion ? (refs.empleados || []).find((u) => u.id === sesion.empleado_id) : null;
  const obj = sesion ? (refs.objetivos || []).find((o) => o.id === sesion.objetivo_id) : null;
  const cli = sesion ? (refs.clientes || []).find((c) => c.id === sesion.cliente_id) : null;
  const puesto = sesion ? (refs.puestos || []).find((p) => p.id === sesion.puesto_id) : null;
  const enCurso = sesion?.estado === "en_curso";
  // Iter 60 (Fix crash) — Garantizar que puntos_leidos sea array antes de
  // usar .filter/.find/.length. En producción se detectó una sesión donde
  // puntos_leidos venía como objeto (no array), lo que crasheaba la UI con
  // "(l.puntos_leidos || []).filter is not a function". El fallback `|| []`
  // NO cubre ese caso porque un objeto {} es truthy.
  const puntos: any[] = Array.isArray(sesion?.puntos_leidos) ? sesion!.puntos_leidos : [];
  const totalPts = puntos.length;
  const totalEsperados = expected?.total || 0;
  const completados = expected?.completados || 0;
  const fotos: any[] = Array.isArray(sesion?.fotos) ? sesion!.fotos : [];

  return (
    <Modal visible animationType="fade" transparent onRequestClose={onClose}>
      <View style={styles.overlay}>
        <View style={styles.card}>
          {/* Header */}
          <View style={styles.header}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: spacing.sm, flex: 1 }}>
              <QrCode size={20} color={enCurso ? colors.tactical.safe : colors.tactical.telemetry} />
              <View style={{ flex: 1 }}>
                <Text style={styles.title}>
                  Sesión de Rondín {enCurso ? "· EN CURSO" : "· FINALIZADO"}
                </Text>
                <Text style={styles.subtitle} numberOfLines={1}>
                  {puesto?.nombre || "—"} · {obj?.nombre || "—"} · {cli?.nombre || "—"}
                </Text>
              </View>
            </View>
            <TouchableOpacity onPress={onClose} style={styles.closeBtn} testID="rondin-detalle-close">
              <X size={20} color={colors.text.muted} />
            </TouchableOpacity>
          </View>

          {loading ? (
            <View style={{ padding: spacing.xl, alignItems: "center" }}>
              <ActivityIndicator color={colors.tactical.telemetry} size="large" />
            </View>
          ) : !sesion ? (
            <View style={{ padding: spacing.xl, alignItems: "center" }}>
              <Text style={styles.muted}>Sesión no encontrada.</Text>
            </View>
          ) : (
            <ScrollView contentContainerStyle={{ padding: spacing.lg }}>
              {/* Summary tiles */}
              <View style={styles.tilesRow}>
                <Tile icon={Clock} label="Inicio" value={formatDateTime(sesion.fecha_inicio, tz)} />
                <Tile
                  icon={Clock}
                  label="Fin"
                  value={sesion.fecha_fin ? formatDateTime(sesion.fecha_fin, tz) : "—"}
                />
                <Tile
                  icon={Clock}
                  label="Duración"
                  value={typeof sesion.duracion_min === "number" ? `${sesion.duracion_min} min` : "—"}
                />
              </View>
              <View style={styles.tilesRow}>
                <Tile icon={QrCode} label="Puntos leídos" value={String(totalPts)} />
                <Tile
                  icon={CheckCircle2}
                  label="Completitud"
                  value={
                    totalEsperados > 0
                      ? `${completados}/${totalEsperados} (${Math.round(
                          (completados / totalEsperados) * 100,
                        )}%)`
                      : "—"
                  }
                />
                <Tile icon={CameraIcon} label="Fotos" value={String(fotos.length)} />
              </View>

              <Text style={styles.officerLine}>
                Oficial: <Text style={{ fontWeight: "700" }}>{ofic?.nombre || sesion.empleado_id}</Text>
                {ofic?.codigo_empleado ? <Text style={styles.muted}>{"  ·  "}#{ofic.codigo_empleado}</Text> : null}
              </Text>

              {/* Expected vs scanned timeline */}
              {totalEsperados > 0 || totalPts > 0 ? (
                <>
                  <Text style={styles.sectionTitle}>Puntos del recorrido</Text>
                  <View style={styles.timeline}>
                    {(expected?.esperados || []).map((p: any) => {
                      const scanned = puntos.find((s: any) => s.punto_id === p.id);
                      return (
                        <View key={p.id} style={styles.tlRow}>
                          {scanned ? (
                            <CheckCircle2 size={18} color={colors.tactical.safe} />
                          ) : (
                            <Circle size={18} color={colors.text.muted} />
                          )}
                          <View style={{ flex: 1 }}>
                            <Text style={[styles.tlName, !scanned && { color: colors.text.muted }]}>
                              {p.nombre}
                            </Text>
                            {scanned ? (
                              <Text style={styles.tlMeta}>
                                Leído {formatDateTime(scanned.leido_at, tz)}
                                {scanned.lat && scanned.lng ? `  ·  📍 ${Number(scanned.lat).toFixed(5)}, ${Number(scanned.lng).toFixed(5)}` : ""}
                              </Text>
                            ) : (
                              <Text style={styles.tlMeta}>No escaneado</Text>
                            )}
                          </View>
                        </View>
                      );
                    })}
                    {/* Free-text scans (no punto_id) */}
                    {puntos.filter((s: any) => !s.punto_id).map((s: any, idx: number) => (
                      <View key={`free-${idx}`} style={styles.tlRow}>
                        <CheckCircle2 size={18} color={colors.tactical.warning} />
                        <View style={{ flex: 1 }}>
                          <Text style={styles.tlName}>QR libre: {s.qr_codigo?.slice(0, 60)}</Text>
                          <Text style={styles.tlMeta}>{formatDateTime(s.leido_at, tz)}</Text>
                        </View>
                      </View>
                    ))}
                  </View>
                </>
              ) : null}

              {/* Photos grid */}
              {fotos.length > 0 ? (
                <>
                  <Text style={styles.sectionTitle}>Fotos de documentación ({fotos.length})</Text>
                  <View style={styles.photoGrid}>
                    {fotos.map((f: any, idx: number) => (
                      <TouchableOpacity
                        key={idx}
                        style={styles.photoTile}
                        onPress={() => setZoomPhoto(f.foto_base64)}
                        activeOpacity={0.85}
                      >
                        <Image source={{ uri: f.foto_base64 }} style={styles.photoImg} />
                        <Text style={styles.photoMeta} numberOfLines={1}>
                          {formatDateTime(f.tomada_at, tz)}
                        </Text>
                      </TouchableOpacity>
                    ))}
                  </View>
                </>
              ) : null}

              {/* GPS start/end */}
              {(sesion.lat_inicio || sesion.lat_fin) && (
                <>
                  <Text style={styles.sectionTitle}>Geolocalización</Text>
                  {sesion.lat_inicio ? (
                    <Text style={styles.gpsLine}>
                      <MapPin size={12} color={colors.text.muted} /> Inicio:{" "}
                      {Number(sesion.lat_inicio).toFixed(5)}, {Number(sesion.lng_inicio).toFixed(5)}
                    </Text>
                  ) : null}
                  {sesion.lat_fin ? (
                    <Text style={styles.gpsLine}>
                      <MapPin size={12} color={colors.text.muted} /> Fin:{" "}
                      {Number(sesion.lat_fin).toFixed(5)}, {Number(sesion.lng_fin).toFixed(5)}
                    </Text>
                  ) : null}
                </>
              )}
            </ScrollView>
          )}
        </View>
      </View>

      {/* Photo zoom modal */}
      {zoomPhoto ? (
        <Modal visible animationType="fade" transparent onRequestClose={() => setZoomPhoto(null)}>
          <TouchableOpacity
            style={styles.zoomOverlay}
            activeOpacity={1}
            onPress={() => setZoomPhoto(null)}
          >
            <Image source={{ uri: zoomPhoto }} style={styles.zoomImg} resizeMode="contain" />
          </TouchableOpacity>
        </Modal>
      ) : null}
    </Modal>
  );
}

function Tile({ icon: Icon, label, value }: { icon: any; label: string; value: string }) {
  return (
    <View style={styles.tile}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
        <Icon size={12} color={colors.text.muted} />
        <Text style={styles.tileLabel}>{label}</Text>
      </View>
      <Text style={styles.tileValue} numberOfLines={1}>{value}</Text>
    </View>
  );
}

const styles: any = createThemedStyles(() => StyleSheet.create({
  overlay: {
    flex: 1,
    backgroundColor: "rgba(0,0,0,0.65)",
    justifyContent: "center",
    alignItems: "center",
    padding: spacing.lg,
  },
  card: {
    width: "100%",
    maxWidth: 820,
    maxHeight: "92%",
    backgroundColor: colors.surface.card,
    borderRadius: radius.lg,
    borderWidth: 1,
    borderColor: colors.surface.border,
    overflow: "hidden",
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
    borderBottomWidth: 1,
    borderBottomColor: colors.surface.border,
    gap: spacing.sm,
  },
  title: { color: colors.text.primary, fontSize: 15, fontWeight: "800", letterSpacing: 0.5 },
  subtitle: { color: colors.text.secondary, fontSize: 12, marginTop: 2 },
  closeBtn: { padding: spacing.xs },
  muted: { color: colors.text.muted, fontSize: 13 },
  tilesRow: { flexDirection: "row", gap: spacing.sm, marginBottom: spacing.sm },
  tile: {
    flex: 1,
    backgroundColor: colors.surface.elevated || colors.surface.card,
    borderWidth: 1,
    borderColor: colors.surface.border,
    borderRadius: radius.md,
    padding: spacing.sm,
    gap: 4,
  },
  tileLabel: { color: colors.text.muted, fontSize: 10, fontWeight: "700", letterSpacing: 0.5 },
  tileValue: { color: colors.text.primary, fontSize: 13, fontWeight: "700" },
  officerLine: { color: colors.text.secondary, fontSize: 12, marginTop: spacing.sm, marginBottom: spacing.sm },
  sectionTitle: {
    color: colors.text.primary,
    fontSize: 13,
    fontWeight: "800",
    letterSpacing: 1,
    marginTop: spacing.lg,
    marginBottom: spacing.sm,
    textTransform: "uppercase",
  },
  timeline: { gap: spacing.xs },
  tlRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
    paddingVertical: spacing.xs,
    paddingHorizontal: spacing.sm,
    backgroundColor: colors.surface.elevated || colors.surface.card,
    borderRadius: radius.sm,
    borderLeftWidth: 2,
    borderLeftColor: colors.surface.border,
  },
  tlName: { color: colors.text.primary, fontSize: 13, fontWeight: "600" },
  tlMeta: { color: colors.text.muted, fontSize: 11, marginTop: 1 },
  photoGrid: { flexDirection: "row", flexWrap: "wrap", gap: spacing.sm },
  photoTile: { width: 140, gap: 4 },
  photoImg: { width: 140, height: 105, borderRadius: radius.sm, backgroundColor: "#000" },
  photoMeta: { color: colors.text.muted, fontSize: 10, textAlign: "center" },
  gpsLine: { color: colors.text.secondary, fontSize: 12, paddingVertical: 2 },
  zoomOverlay: {
    flex: 1,
    backgroundColor: "rgba(0,0,0,0.95)",
    justifyContent: "center",
    alignItems: "center",
    padding: spacing.lg,
  },
  zoomImg: { width: "100%", height: "100%", maxWidth: 1200, maxHeight: 900 },
}));
