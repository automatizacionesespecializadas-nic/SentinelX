/**
 * NotificationSettings.tsx — Iter 58
 * Panel de configuración de notificaciones del tenant (admin-only).
 *   - Toggle global
 *   - Canales (in-app, push, email)
 *   - Cadencia de vencimientos (anticipación / cadencia / final)
 *   - Umbral GPS sin ping (min)
 *   - Targets por tipo (checklist de cargos)
 */
import React, { useEffect, useState, useCallback } from "react";
import {
  View, Text, StyleSheet, ScrollView, Switch, TouchableOpacity,
  TextInput, ActivityIndicator, Alert,
} from "react-native";
import { useTheme } from "@/src/context/ThemeContext";
import {
  notificationsApi, NotificationSettings as NSettings,
  CARGOS_LABELS, TIPO_LABELS,
} from "@/src/api/notifications";

// Roles del sistema que pueden compartir ubicación GPS.
// `agente_seguridad` queda SIEMPRE permitido (lo marcamos locked en la UI)
// porque es el flujo original del guardia y se protege contra desactivarlo
// por error. `cliente` no se expone — no tiene sentido rastrearlo.
const GPS_SHAREABLE_ROLES: Array<{ key: string; label: string; locked?: boolean }> = [
  { key: "agente_seguridad", label: "Oficial / Guardia", locked: true },
  { key: "supervisor",       label: "Supervisor" },
  { key: "monitoreo",        label: "Monitoreo" },
  { key: "jefe",             label: "Jefe" },
  { key: "gerente",          label: "Gerente" },
  { key: "rrhh",             label: "RRHH" },
  { key: "admin_empresa",    label: "Admin Empresa" },
];

export function NotificationSettingsPanel() {
  const { colors } = useTheme();
  const [settings, setSettings] = useState<NSettings | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);

  const load = useCallback(async () => {
    const r = await notificationsApi.getSettings();
    if (r.ok) setSettings(r.data);
    setLoading(false);
  }, []);

  useEffect(() => { load(); }, [load]);

  const patch = useCallback((p: Partial<NSettings>) => {
    setSettings((prev) => (prev ? { ...prev, ...p } : prev));
    setDirty(true);
  }, []);

  const toggleCargo = useCallback((tipo: string, cargo: string) => {
    setSettings((prev) => {
      if (!prev) return prev;
      const current = prev.targets[tipo] || [];
      const next = current.includes(cargo)
        ? current.filter((c) => c !== cargo)
        : [...current, cargo];
      return { ...prev, targets: { ...prev.targets, [tipo]: next } };
    });
    setDirty(true);
  }, []);

  const toggleGpsRole = useCallback((role: string) => {
    setSettings((prev) => {
      if (!prev) return prev;
      const current = prev.gps_roles_permitidos || ["agente_seguridad"];
      // agente_seguridad siempre presente — no se puede remover desde la UI.
      if (role === "agente_seguridad") return prev;
      const next = current.includes(role)
        ? current.filter((r) => r !== role)
        : [...current, role];
      // Garantizamos que guardia siempre esté incluido (idempotente).
      if (!next.includes("agente_seguridad")) next.unshift("agente_seguridad");
      return { ...prev, gps_roles_permitidos: next };
    });
    setDirty(true);
  }, []);

  const save = useCallback(async () => {
    if (!settings) return;
    setSaving(true);
    const r = await notificationsApi.updateSettings({
      enabled: settings.enabled,
      channels: settings.channels,
      vencimiento_anticipacion_dias: settings.vencimiento_anticipacion_dias,
      vencimiento_cadencia_dias: settings.vencimiento_cadencia_dias,
      vencimiento_final_dias: settings.vencimiento_final_dias,
      gps_sin_ping_minutos: settings.gps_sin_ping_minutos,
      gps_roles_permitidos: settings.gps_roles_permitidos || ["agente_seguridad"],
      offline_cache_dias: Number(settings.offline_cache_dias ?? 3),
      velocidad_max_habilitado: Boolean(settings.velocidad_max_habilitado),
      velocidad_max_kmh: Number(settings.velocidad_max_kmh ?? 80),
      targets: settings.targets,
    });
    setSaving(false);
    if (r.ok) {
      setDirty(false);
      Alert.alert("Guardado", "Configuración de notificaciones actualizada.");
    } else {
      Alert.alert("Error", r.error || "No se pudo guardar.");
    }
  }, [settings]);

  if (loading || !settings) {
    return <ActivityIndicator style={{ padding: 40 }} color={colors.tactical.telemetry} />;
  }

  const groups: Record<string, string[]> = {};
  Object.entries(TIPO_LABELS).forEach(([tipo, info]) => {
    if (!groups[info.group]) groups[info.group] = [];
    groups[info.group].push(tipo);
  });

  return (
    <ScrollView style={{ flex: 1 }}>
      <View style={styles.wrapper}>
        {/* GENERAL */}
        <Section title="General" colors={colors}>
          <Row
            label="Notificaciones activas"
            hint="Desactivar pausa todos los envíos"
            colors={colors}
            right={
              <Switch
                value={settings.enabled}
                onValueChange={(v) => patch({ enabled: v })}
                trackColor={{ true: colors.tactical.telemetry }}
              />
            }
          />
        </Section>

        {/* CANALES */}
        <Section title="Canales de entrega" colors={colors}>
          <Row label="App (campana + feed)" colors={colors} right={
            <Switch value={settings.channels.in_app}
              onValueChange={(v) => patch({ channels: { ...settings.channels, in_app: v } })}
              trackColor={{ true: colors.tactical.telemetry }} />
          }/>
          <Row label="Push notifications" hint="Requiere build nativo" colors={colors} right={
            <Switch value={settings.channels.push}
              onValueChange={(v) => patch({ channels: { ...settings.channels, push: v } })}
              trackColor={{ true: colors.tactical.telemetry }} />
          }/>
          <Row label="Email" hint="Pendiente de integración Resend" colors={colors} right={
            <Switch value={settings.channels.email} disabled
              onValueChange={(v) => patch({ channels: { ...settings.channels, email: v } })}
              trackColor={{ true: colors.tactical.telemetry }} />
          }/>
        </Section>

        {/* CADENCIA */}
        <Section title="Cadencia de vencimientos" colors={colors}>
          <NumberRow
            label="Anticipación (días)"
            hint="Empiezo a avisar X días antes"
            value={settings.vencimiento_anticipacion_dias}
            onChange={(n) => patch({ vencimiento_anticipacion_dias: n })}
            colors={colors}
          />
          <NumberRow
            label="Cada N días (cadencia)"
            hint="Durante la ventana larga"
            value={settings.vencimiento_cadencia_dias}
            onChange={(n) => patch({ vencimiento_cadencia_dias: n })}
            colors={colors}
          />
          <NumberRow
            label="Alerta diaria los últimos (días)"
            hint="Últimos X días, aviso diario"
            value={settings.vencimiento_final_dias}
            onChange={(n) => patch({ vencimiento_final_dias: n })}
            colors={colors}
          />
          <NumberRow
            label="GPS sin ping (minutos)"
            hint="Umbral para alertar guardia inactivo"
            value={settings.gps_sin_ping_minutos}
            onChange={(n) => patch({ gps_sin_ping_minutos: n })}
            colors={colors}
          />
        </Section>

        {/* ROLES AUTORIZADOS A COMPARTIR GPS */}
        <Section title="Compartir ubicación · roles autorizados" colors={colors}>
          <View style={{ padding: 12, gap: 8 }}>
            <Text style={{ color: colors.text.muted, fontSize: 12, lineHeight: 18 }}>
              Los usuarios con los roles marcados verán el botón <Text style={{ fontWeight: "700", color: colors.text.secondary }}>“Compartir ubicación”</Text> en su dashboard y aparecerán en el mapa GPS en vivo, incluso sin turno asignado. Las alertas de GPS sin ping e inactividad prolongada también los cubrirán.
            </Text>
            <View style={styles.cargoRow}>
              {GPS_SHAREABLE_ROLES.map((r) => {
                const active = (settings.gps_roles_permitidos || ["agente_seguridad"]).includes(r.key);
                const locked = r.locked;
                return (
                  <TouchableOpacity
                    key={r.key}
                    onPress={() => !locked && toggleGpsRole(r.key)}
                    disabled={locked}
                    style={[
                      styles.cargoChip,
                      {
                        backgroundColor: active ? colors.tactical.telemetry + "22" : "transparent",
                        borderColor: active ? colors.tactical.telemetry : colors.surface.border,
                        opacity: locked ? 0.75 : 1,
                      },
                    ]}
                  >
                    <Text style={{
                      fontSize: 12,
                      color: active ? colors.tactical.telemetry : colors.text.secondary,
                      fontWeight: active ? "600" : "500",
                    }}>
                      {active ? "✓ " : ""}{r.label}{locked ? "  🔒" : ""}
                    </Text>
                  </TouchableOpacity>
                );
              })}
            </View>
            <Text style={{ color: colors.text.muted, fontSize: 11, fontStyle: "italic" }}>
              🔒 El rol Oficial / Guardia no se puede desactivar — es el flujo base del sistema.
            </Text>
          </View>
        </Section>

        {/* MODO OFFLINE */}
        <Section title="Modo offline · TTL del cache local" colors={colors}>
          <View style={{ padding: 12, gap: 6 }}>
            <Text style={{ color: colors.text.muted, fontSize: 12, lineHeight: 18 }}>
              Cuántos días puede un guardia entrar a la app <Text style={{ fontWeight: "700", color: colors.text.secondary }}>sin red</Text> usando sus credenciales cacheadas en el dispositivo. Pasado ese plazo sin lograr un login online, el cache expira y el guardia debe conectarse al menos una vez para re-habilitarse.
            </Text>
            <Text style={{ color: colors.text.muted, fontSize: 11, lineHeight: 16, fontStyle: "italic", marginTop: 2 }}>
              Más corto = más seguro si despiden a un empleado y no entregan el teléfono. Más largo = más tolerancia a zonas remotas. Default 3 días.
            </Text>
          </View>
          <NumberRow
            label="Días de cache offline"
            hint="Rango permitido: 1 a 30 días"
            value={Number(settings.offline_cache_dias ?? 3)}
            onChange={(n) => patch({ offline_cache_dias: Math.max(1, Math.min(30, n)) } as any)}
            colors={colors}
          />
        </Section>

        {/* EXCESO DE VELOCIDAD */}
        <Section title="Alerta de exceso de velocidad (vehículos)" colors={colors}>
          <View style={{ padding: 12, gap: 6 }}>
            <Text style={{ color: colors.text.muted, fontSize: 12, lineHeight: 18 }}>
              Si un guardia en vehículo supera el <Text style={{ fontWeight: "700", color: colors.text.secondary }}>umbral configurado</Text>, se genera una notificación para monitoreo y operaciones. Hay cooldown de 5 minutos por guardia para evitar spam en viajes largos.
            </Text>
            <Text style={{ color: colors.text.muted, fontSize: 11, lineHeight: 16, fontStyle: "italic", marginTop: 2 }}>
              Deshabilitado por defecto. Prendelo solo si tu equipo usa vehículos.
            </Text>
          </View>
          <View style={{ padding: 12, flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
            <Text style={{ color: colors.text.primary, fontSize: 14, fontWeight: "600" }}>
              Habilitar alerta por velocidad
            </Text>
            <Switch
              value={Boolean(settings.velocidad_max_habilitado)}
              onValueChange={(v) => patch({ velocidad_max_habilitado: v } as any)}
            />
          </View>
          <NumberRow
            label="Umbral (km/h)"
            hint="Rango permitido: 20 a 200 km/h"
            value={Number(settings.velocidad_max_kmh ?? 80)}
            onChange={(n) => patch({ velocidad_max_kmh: Math.max(20, Math.min(200, n)) } as any)}
            colors={colors}
          />
          <NumberRow
            label="Margen de tolerancia (km/h)"
            hint="Compensa el retraso típico del GPS (2-3 km/h menos que velocidad real). Dispara a (umbral − margen)."
            value={Number(settings.velocidad_max_margen_kmh ?? 2)}
            onChange={(n) => patch({ velocidad_max_margen_kmh: Math.max(0, Math.min(10, n)) } as any)}
            colors={colors}
          />
          <NumberRow
            label="Duración mínima del exceso (segundos)"
            hint="Evita falsas alarmas por picos puntuales del GPS. Con pings cada 15s, el valor efectivo mínimo real es ~15s."
            value={Number(settings.velocidad_max_duracion_s ?? 5)}
            onChange={(n) => patch({ velocidad_max_duracion_s: Math.max(0, Math.min(120, n)) } as any)}
            colors={colors}
          />
          {/* Destinatarios — chips in-situ para que el admin resuelva
              todo desde un mismo lugar sin bajar hasta "Operaciones
              críticas" (donde también aparece el mismo selector). */}
          <View style={{ padding: 12, borderTopWidth: 1, borderTopColor: colors.surface.border }}>
            <Text style={{ color: colors.text.primary, fontSize: 13, fontWeight: "600", marginBottom: 6 }}>
              ¿Quién recibe esta alerta?
            </Text>
            <Text style={{ color: colors.text.muted, fontSize: 11, marginBottom: 10 }}>
              Las notificaciones llegan a los usuarios con las "Funciones de notificación"
              marcadas. Un usuario sin ninguna de estas funciones no recibirá la alerta,
              aunque sea admin.
            </Text>
            <View style={styles.cargoRow}>
              {Object.entries(CARGOS_LABELS).map(([cargo, label]) => {
                const active = (settings.targets?.gps_exceso_velocidad || []).includes(cargo);
                return (
                  <TouchableOpacity
                    key={cargo}
                    onPress={() => toggleCargo("gps_exceso_velocidad", cargo)}
                    style={[
                      styles.cargoChip,
                      {
                        backgroundColor: active ? colors.tactical.telemetry + "22" : "transparent",
                        borderColor: active ? colors.tactical.telemetry : colors.surface.border,
                      },
                    ]}
                  >
                    <Text style={{
                      fontSize: 12,
                      color: active ? colors.tactical.telemetry : colors.text.secondary,
                      fontWeight: active ? "600" : "500",
                    }}>
                      {label}
                    </Text>
                  </TouchableOpacity>
                );
              })}
            </View>
            {(settings.targets?.gps_exceso_velocidad || []).length === 0 ? (
              <Text style={{ color: colors.tactical.warning, fontSize: 11, marginTop: 8, fontWeight: "600" }}>
                ⚠ Sin destinatarios marcados — la alerta se generará pero nadie la recibirá.
              </Text>
            ) : null}
          </View>
        </Section>

        {/* TARGETS por tipo */}
        {Object.entries(groups).map(([groupName, tipos]) => (
          <Section key={groupName} title={groupName} colors={colors}>
            {tipos.map((tipo) => (
              <View key={tipo} style={styles.tipoBlock}>
                <Text style={[styles.tipoTitle, { color: colors.text.primary }]}>
                  {TIPO_LABELS[tipo].label}
                </Text>
                <View style={styles.cargoRow}>
                  {Object.entries(CARGOS_LABELS).map(([cargo, label]) => {
                    const active = (settings.targets[tipo] || []).includes(cargo);
                    return (
                      <TouchableOpacity
                        key={cargo}
                        onPress={() => toggleCargo(tipo, cargo)}
                        style={[
                          styles.cargoChip,
                          {
                            backgroundColor: active ? colors.tactical.telemetry + "22" : "transparent",
                            borderColor: active ? colors.tactical.telemetry : colors.surface.border,
                          },
                        ]}
                      >
                        <Text style={{
                          fontSize: 12,
                          color: active ? colors.tactical.telemetry : colors.text.secondary,
                          fontWeight: active ? "600" : "500",
                        }}>
                          {label}
                        </Text>
                      </TouchableOpacity>
                    );
                  })}
                </View>
              </View>
            ))}
          </Section>
        ))}

        {/* SAVE */}
        <TouchableOpacity
          disabled={!dirty || saving}
          onPress={save}
          style={[styles.saveBtn, {
            backgroundColor: dirty && !saving ? colors.tactical.telemetry : colors.surface.border,
          }]}
        >
          {saving ? (
            <ActivityIndicator color="#fff" />
          ) : (
            <Text style={styles.saveText}>
              {dirty ? "Guardar cambios" : "Sin cambios pendientes"}
            </Text>
          )}
        </TouchableOpacity>
      </View>
    </ScrollView>
  );
}

function Section({ title, children, colors }: { title: string; children: React.ReactNode; colors: any }) {
  return (
    <View style={styles.section}>
      <Text style={[styles.sectionTitle, { color: colors.text.secondary }]}>
        {title.toUpperCase()}
      </Text>
      <View style={[styles.sectionBody, { backgroundColor: colors.surface.elevated, borderColor: colors.surface.border }]}>
        {children}
      </View>
    </View>
  );
}

function Row({ label, hint, right, colors }: { label: string; hint?: string; right: React.ReactNode; colors: any }) {
  return (
    <View style={styles.row}>
      <View style={{ flex: 1 }}>
        <Text style={[styles.rowLabel, { color: colors.text.primary }]}>{label}</Text>
        {hint ? <Text style={[styles.rowHint, { color: colors.text.tertiary }]}>{hint}</Text> : null}
      </View>
      {right}
    </View>
  );
}

function NumberRow({ label, hint, value, onChange, colors }: {
  label: string; hint?: string; value: number; onChange: (n: number) => void; colors: any;
}) {
  const [txt, setTxt] = useState(String(value));
  useEffect(() => { setTxt(String(value)); }, [value]);
  return (
    <Row
      label={label}
      hint={hint}
      colors={colors}
      right={
        <TextInput
          keyboardType="number-pad"
          value={txt}
          onChangeText={(v) => {
            setTxt(v);
            const n = parseInt(v, 10);
            if (!Number.isNaN(n) && n >= 0 && n < 1000) onChange(n);
          }}
          style={[styles.numInput, {
            color: colors.text.primary,
            borderColor: colors.surface.border,
            backgroundColor: colors.bg.charcoal,
          }]}
        />
      }
    />
  );
}

const styles = StyleSheet.create({
  wrapper: { padding: 16, gap: 16 },
  section: { gap: 8 },
  sectionTitle: { fontSize: 11, fontWeight: "700", letterSpacing: 0.6 },
  sectionBody: { borderRadius: 10, borderWidth: StyleSheet.hairlineWidth, overflow: "hidden" },
  row: {
    flexDirection: "row", alignItems: "center",
    padding: 14, gap: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: "rgba(127,127,127,0.1)",
  },
  rowLabel: { fontSize: 14, fontWeight: "500" },
  rowHint: { fontSize: 11, marginTop: 2 },
  numInput: {
    minWidth: 64, paddingHorizontal: 10, paddingVertical: 6,
    borderRadius: 8, borderWidth: StyleSheet.hairlineWidth,
    fontSize: 14, textAlign: "center",
  },
  tipoBlock: { padding: 12, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: "rgba(127,127,127,0.1)" },
  tipoTitle: { fontSize: 13, fontWeight: "600", marginBottom: 8 },
  cargoRow: { flexDirection: "row", flexWrap: "wrap", gap: 6 },
  cargoChip: {
    paddingHorizontal: 10, paddingVertical: 5,
    borderRadius: 999, borderWidth: 1,
  },
  saveBtn: {
    marginTop: 8, borderRadius: 10, padding: 14, alignItems: "center",
  },
  saveText: { color: "#fff", fontWeight: "700", fontSize: 14 },
});
