/**
 * EmpleadosPanel — wraps the standard CrudPanel for `empleados` with:
 *  1) An intercept that turns "toggle off" into a modal asking for the
 *     baja motivo (despido, renuncia, abandono, …) so HR keeps the history.
 *  2) A second internal tab "Bajas" that lists every deactivation event
 *     with filters and XLSX / PDF export.
 *  3) Reactivation flow with optional note.
 *
 * Backend endpoints used:
 *  - POST /api/v1/empleados/{id}/dar-de-baja
 *  - POST /api/v1/empleados/{id}/reactivar
 *  - GET  /api/v1/bajas?desde&hasta&motivo&incluir_reactivadas
 *  - GET  /api/v1/export/bajas.xlsx   /  /api/v1/export/bajas.pdf
 */
import React, { useCallback, useEffect, useState } from "react";
import {
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
  Modal,
  TextInput,
  ScrollView,
  ActivityIndicator,
  Alert,
  Platform,
} from "react-native";
import {
  UserMinus,
  UserCheck,
  X,
  Filter,
  FileDown,
  FileText,
  Check,
  ChevronDown,
  KeyRound,
  Lock,
  Copy,
  Activity,
} from "lucide-react-native";
import CrudPanel, { DateTimePickerField } from "@/src/components/CrudPanel";
import { RESOURCES } from "@/src/resources";
import { api, TOKEN_KEY } from "@/src/api/client";
import { storage } from "@/src/utils/storage";
import { useAuth } from "@/src/context/AuthContext";
import { DiagnosticsToggleModal } from "@/src/components/GpsLogsPanel";
import { colors, spacing, radius, typography } from "@/src/theme";
import { createThemedStyles } from "@/src/utils/themedStyles";

const MOTIVOS: { value: string; label: string }[] = [
  { value: "despido", label: "Despido" },
  { value: "renuncia", label: "Renuncia" },
  { value: "abandono", label: "Abandono" },
  { value: "maternidad", label: "Maternidad" },
  { value: "fin_de_contrato", label: "Fin de contrato" },
  { value: "jubilacion", label: "Jubilación" },
  { value: "fallecimiento", label: "Fallecimiento" },
  { value: "otro", label: "Otro" },
];

const MOTIVO_LABELS: Record<string, string> = Object.fromEntries(
  MOTIVOS.map((m) => [m.value, m.label]),
);

function todayISO() {
  return new Date().toISOString().slice(0, 10);
}

type BajaModalState =
  | { mode: "baja"; empleado: any }
  | { mode: "reactivar"; empleado: any }
  | null;

// Credential reveal — shown ONCE after a guard's PIN is generated/regenerated
// or after a user's password is reset to the domain name. The plaintext lives
// in memory only and is wiped when the modal is dismissed.
type CredentialModalState =
  | {
      kind: "pin";
      empleado_nombre: string;
      codigo_empleado: string | null;
      value: string;
      title: string;
    }
  | {
      kind: "password";
      empleado_nombre: string;
      email: string | null;
      value: string;
      title: string;
    }
  | null;

export default function EmpleadosPanel({ presetFilter }: { presetFilter?: string | null } = {}) {
  const { empresa, user } = useAuth();
  const isSuper = user?.role === "super_admin";
  const [diagModalId, setDiagModalId] = useState<{ id: string; nombre: string } | null>(null);
  const [innerTab, setInnerTab] = useState<"activos" | "bajas">("activos");
  const [modal, setModal] = useState<BajaModalState>(null);
  // Counter to force-refresh the bajas tab after baja/reactivar actions.
  const [bajasReloadKey, setBajasReloadKey] = useState(0);
  const [credModal, setCredModal] = useState<CredentialModalState>(null);
  const [actionBusy, setActionBusy] = useState<string | null>(null);

  // Intercept toggle on CrudPanel for empleados.
  const onToggleIntercept = useCallback(async (item: any): Promise<boolean> => {
    const currentlyActive = item.is_active !== false;
    if (currentlyActive) {
      // Show the baja modal.
      setModal({ mode: "baja", empleado: item });
    } else {
      // Show reactivation confirmation.
      setModal({ mode: "reactivar", empleado: item });
    }
    // Tell CrudPanel to NOT call the default toggle endpoint.
    return false;
  }, []);

  // When a new empleado is created, the backend returns a PIN for guards.
  // Surface it once in the credentials modal so the admin can deliver it.
  const onAfterSave = useCallback((item: any, isCreate: boolean) => {
    if (!isCreate) return;
    if (item?.pin_plaintext && item?.role === "agente_seguridad") {
      setCredModal({
        kind: "pin",
        empleado_nombre: item.nombre || "—",
        codigo_empleado: item.codigo_empleado || null,
        value: item.pin_plaintext,
        title: "PIN generado",
      });
    } else if (item?.role && item.role !== "agente_seguridad") {
      // Non-guard: notify the admin that initial password = tenant domain.
      setCredModal({
        kind: "password",
        empleado_nombre: item.nombre || "—",
        email: item.email || null,
        value: (empresa?.dominio_empresa || "").toLowerCase(),
        title: "Contraseña inicial",
      });
    }
  }, [empresa?.dominio_empresa]);

  // PIN regen — only for guards.
  const onRegenPin = useCallback(async (item: any) => {
    setActionBusy(item.id);
    const res = await api.regenerarPin(item.id);
    setActionBusy(null);
    if (!res.ok) {
      Alert.alert("Error", res.error);
      return;
    }
    setCredModal({
      kind: "pin",
      empleado_nombre: item.nombre || "—",
      codigo_empleado: item.codigo_empleado || null,
      value: res.data.pin_plaintext,
      title: "PIN regenerado",
    });
  }, []);

  // Password reset — only for non-guards.
  const onResetPassword = useCallback(async (item: any) => {
    const confirmMsg = `¿Resetear la contraseña de ${item.nombre}?\n\nLa nueva contraseña será el nombre del dominio en minúsculas. El usuario deberá cambiarla en el próximo inicio de sesión.`;
    const proceed = Platform.OS === "web"
      // @ts-ignore — window only in web
      ? window.confirm(confirmMsg)
      : await new Promise<boolean>((resolve) => {
          Alert.alert("Resetear contraseña", confirmMsg, [
            { text: "Cancelar", style: "cancel", onPress: () => resolve(false) },
            { text: "Resetear", style: "destructive", onPress: () => resolve(true) },
          ]);
        });
    if (!proceed) return;
    setActionBusy(item.id);
    const res = await api.resetPasswordToDomain(item.id);
    setActionBusy(null);
    if (!res.ok) {
      Alert.alert("Error", res.error);
      return;
    }
    setCredModal({
      kind: "password",
      empleado_nombre: item.nombre || "—",
      email: item.email || null,
      value: res.data.new_password,
      title: "Contraseña reseteada",
    });
  }, []);

  // Per-row extra action buttons — depend on the employee's role.
  const renderExtraActions = useCallback((item: any) => {
    const isGuard = item.role === "agente_seguridad";
    const busy = actionBusy === item.id;
    return (
      <>
        {isGuard ? (
          <TouchableOpacity
            onPress={() => !busy && onRegenPin(item)}
            disabled={busy}
            style={[styles.extraActionBtn, busy && { opacity: 0.5 }]}
            testID={`empleado-regenerar-pin-${item.id}`}
          >
            {busy ? (
              <ActivityIndicator size="small" color={colors.tactical.warning} />
            ) : (
              <KeyRound size={16} color={colors.tactical.warning} />
            )}
          </TouchableOpacity>
        ) : (
          <TouchableOpacity
            onPress={() => !busy && onResetPassword(item)}
            disabled={busy}
            style={[styles.extraActionBtn, busy && { opacity: 0.5 }]}
            testID={`empleado-reset-password-${item.id}`}
          >
            {busy ? (
              <ActivityIndicator size="small" color={colors.tactical.warning} />
            ) : (
              <Lock size={16} color={colors.tactical.warning} />
            )}
          </TouchableOpacity>
        )}
        {isSuper && isGuard ? (
          <TouchableOpacity
            onPress={() => setDiagModalId({ id: item.id, nombre: item.nombre })}
            style={styles.extraActionBtn}
            testID={`empleado-diagnostico-${item.id}`}
          >
            <Activity size={16} color={colors.tactical.telemetry} />
          </TouchableOpacity>
        ) : null}
      </>
    );
  }, [actionBusy, onRegenPin, onResetPassword, isSuper]);

  return (
    <View style={{ flex: 1 }}>
      {/* Inner tab bar: Activos | Bajas */}
      <View style={styles.innerTabs}>
        <TouchableOpacity
          style={[styles.innerTabBtn, innerTab === "activos" && styles.innerTabBtnActive]}
          onPress={() => setInnerTab("activos")}
          testID="empleados-inner-activos"
        >
          <Text style={[styles.innerTabText, innerTab === "activos" && styles.innerTabTextActive]}>
            Empleados
          </Text>
        </TouchableOpacity>
        <TouchableOpacity
          style={[styles.innerTabBtn, innerTab === "bajas" && styles.innerTabBtnActive]}
          onPress={() => setInnerTab("bajas")}
          testID="empleados-inner-bajas"
        >
          <UserMinus
            size={14}
            color={innerTab === "bajas" ? colors.tactical.telemetry : colors.text.secondary}
          />
          <Text style={[styles.innerTabText, innerTab === "bajas" && styles.innerTabTextActive]}>
            Bajas
          </Text>
        </TouchableOpacity>
      </View>

      {innerTab === "activos" ? (
        <CrudPanel
          resource={RESOURCES.empleados}
          onToggleIntercept={onToggleIntercept}
          onChanged={() => setBajasReloadKey((k) => k + 1)}
          onAfterSave={onAfterSave}
          extraRowActions={renderExtraActions}
          presetFilter={presetFilter}
        />
      ) : (
        <BajasTab reloadKey={bajasReloadKey} />
      )}

      {/* Modal: dar de baja or reactivar */}
      <BajaModal
        state={modal}
        onClose={() => setModal(null)}
        onDone={() => {
          setModal(null);
          setBajasReloadKey((k) => k + 1);
        }}
      />

      {/* Modal: shown ONCE to reveal a freshly generated PIN or reset password */}
      <CredentialRevealModal
        state={credModal}
        onClose={() => setCredModal(null)}
      />

      {/* Modal: diagnóstico GPS (solo super_admin) */}
      {diagModalId ? (
        <DiagnosticsToggleModal
          empleadoId={diagModalId.id}
          empleadoNombre={diagModalId.nombre}
          onClose={() => setDiagModalId(null)}
        />
      ) : null}
    </View>
  );
}

// ============================================================================
// MODAL: reveal generated PIN / reset password (one-time)
// ============================================================================
function CredentialRevealModal({
  state,
  onClose,
}: {
  state: CredentialModalState;
  onClose: () => void;
}) {
  if (!state) return null;
  const isPin = state.kind === "pin";

  const copyValue = async () => {
    try {
      if (Platform.OS === "web") {
        // @ts-ignore — navigator only in web
        await navigator.clipboard.writeText(state.value);
        Alert.alert("Copiado", "Valor copiado al portapapeles.");
      } else {
        // expo-clipboard would be required for native; fallback alert.
        Alert.alert("Valor", state.value);
      }
    } catch {
      Alert.alert("Valor", state.value);
    }
  };

  return (
    <Modal visible transparent animationType="fade" onRequestClose={onClose}>
      <View style={styles.modalOverlay}>
        <View style={styles.modalCard}>
          <View style={styles.modalHeader}>
            <Text style={styles.modalTitle}>{state.title}</Text>
            <TouchableOpacity onPress={onClose} testID="cred-reveal-close">
              <X size={20} color={colors.text.secondary} />
            </TouchableOpacity>
          </View>

          <Text style={styles.modalEmpleado}>{state.empleado_nombre}</Text>
          {isPin && state.codigo_empleado ? (
            <Text style={styles.credSubLabel}>Código: {state.codigo_empleado}</Text>
          ) : null}
          {!isPin && (state as any).email ? (
            <Text style={styles.credSubLabel}>Correo: {(state as any).email}</Text>
          ) : null}

          <Text style={styles.credCaption}>
            {isPin
              ? "Comparta este PIN con el guarda. Por seguridad solo se mostrará una vez."
              : "Entregue esta contraseña al usuario. Deberá cambiarla obligatoriamente al iniciar sesión."}
          </Text>

          <View style={styles.credValueBox} testID="cred-reveal-value">
            <Text style={styles.credValueText} selectable>
              {state.value}
            </Text>
            <TouchableOpacity onPress={copyValue} style={styles.credCopyBtn} testID="cred-reveal-copy">
              <Copy size={16} color={colors.tactical.telemetry} />
            </TouchableOpacity>
          </View>

          <View style={styles.modalActions}>
            <TouchableOpacity
              style={[styles.btnPrimary, { backgroundColor: colors.tactical.telemetry }]}
              onPress={onClose}
              testID="cred-reveal-done"
            >
              <Text style={[styles.btnPrimaryText, { color: colors.bg.obsidian }]}>
                Entendido
              </Text>
            </TouchableOpacity>
          </View>
        </View>
      </View>
    </Modal>
  );
}

// ============================================================================
// MODAL: dar de baja / reactivar
// ============================================================================
function BajaModal({
  state,
  onClose,
  onDone,
}: {
  state: BajaModalState;
  onClose: () => void;
  onDone: () => void;
}) {
  const [motivo, setMotivo] = useState("despido");
  const [fechaBaja, setFechaBaja] = useState(todayISO());
  const [descripcion, setDescripcion] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [showMotivos, setShowMotivos] = useState(false);

  useEffect(() => {
    if (state) {
      setMotivo("despido");
      setFechaBaja(todayISO());
      setDescripcion("");
      setError("");
      setShowMotivos(false);
    }
  }, [state]);

  if (!state) return null;

  const empleadoNombre = state.empleado.nombre || "este empleado";
  const isBaja = state.mode === "baja";

  const submit = async () => {
    setBusy(true);
    setError("");
    try {
      if (isBaja) {
        const r = await api.post<any>(`/empleados/${state.empleado.id}/dar-de-baja`, {
          motivo,
          fecha_baja: fechaBaja,
          descripcion: descripcion.trim() || undefined,
        });
        if (!r.ok) {
          setError(r.error);
          return;
        }
      } else {
        const r = await api.post<any>(`/empleados/${state.empleado.id}/reactivar`, {
          motivo: descripcion.trim() || undefined,
        });
        if (!r.ok) {
          setError(r.error);
          return;
        }
      }
      onDone();
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal visible transparent animationType="fade" onRequestClose={onClose}>
      <View style={styles.modalOverlay}>
        <View style={styles.modalCard}>
          <View style={styles.modalHeader}>
            <Text style={styles.modalTitle}>
              {isBaja ? "Dar de baja" : "Reactivar empleado"}
            </Text>
            <TouchableOpacity onPress={onClose} disabled={busy} testID="baja-modal-close">
              <X size={20} color={colors.text.secondary} />
            </TouchableOpacity>
          </View>

          <Text style={styles.modalEmpleado}>{empleadoNombre}</Text>

          <ScrollView style={{ maxHeight: 420 }}>
            {isBaja ? (
              <>
                <Text style={styles.label}>MOTIVO *</Text>
                <TouchableOpacity
                  style={styles.selectBtn}
                  onPress={() => setShowMotivos((v) => !v)}
                  testID="baja-motivo-select"
                >
                  <Text style={styles.selectBtnText}>{MOTIVO_LABELS[motivo]}</Text>
                  <ChevronDown size={16} color={colors.text.secondary} />
                </TouchableOpacity>
                {showMotivos ? (
                  <View style={styles.selectMenu}>
                    {MOTIVOS.map((m) => {
                      const active = motivo === m.value;
                      return (
                        <TouchableOpacity
                          key={m.value}
                          onPress={() => {
                            setMotivo(m.value);
                            setShowMotivos(false);
                          }}
                          style={[styles.selectOption, active && styles.selectOptionActive]}
                          testID={`baja-motivo-${m.value}`}
                        >
                          <Text style={[styles.selectOptionText, active && styles.selectOptionTextActive]}>
                            {m.label}
                          </Text>
                          {active ? <Check size={14} color={colors.tactical.telemetry} /> : null}
                        </TouchableOpacity>
                      );
                    })}
                  </View>
                ) : null}

                <Text style={styles.label}>FECHA DE BAJA</Text>
                <TextInput
                  style={styles.input}
                  value={fechaBaja}
                  onChangeText={setFechaBaja}
                  placeholder="YYYY-MM-DD"
                  placeholderTextColor={colors.text.muted}
                  testID="baja-fecha"
                />

                <Text style={styles.label}>DESCRIPCIÓN / COMENTARIO</Text>
                <TextInput
                  style={[styles.input, { height: 100, textAlignVertical: "top" }]}
                  value={descripcion}
                  onChangeText={setDescripcion}
                  multiline
                  placeholder="Detalles adicionales (opcional)"
                  placeholderTextColor={colors.text.muted}
                  testID="baja-descripcion"
                />
              </>
            ) : (
              <>
                <Text style={styles.confirmText}>
                  ¿Desea reactivar a {empleadoNombre}? Se cerrará el registro de baja activo y el empleado podrá volver a operar.
                </Text>
                <Text style={styles.label}>NOTA (opcional)</Text>
                <TextInput
                  style={[styles.input, { height: 80, textAlignVertical: "top" }]}
                  value={descripcion}
                  onChangeText={setDescripcion}
                  multiline
                  placeholder="Por ej.: regreso de maternidad"
                  placeholderTextColor={colors.text.muted}
                  testID="reactivar-nota"
                />
              </>
            )}

            {error ? <Text style={styles.errorText}>{error}</Text> : null}
          </ScrollView>

          <View style={styles.modalActions}>
            <TouchableOpacity
              style={[styles.btnGhost]}
              onPress={onClose}
              disabled={busy}
              testID="baja-cancel"
            >
              <Text style={styles.btnGhostText}>Cancelar</Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={[styles.btnPrimary, isBaja ? styles.btnDanger : styles.btnSuccess]}
              onPress={submit}
              disabled={busy}
              testID="baja-submit"
            >
              {busy ? (
                <ActivityIndicator color="#fff" />
              ) : (
                <>
                  {isBaja ? <UserMinus size={16} color="#fff" /> : <UserCheck size={16} color="#fff" />}
                  <Text style={styles.btnPrimaryText}>
                    {isBaja ? "Confirmar baja" : "Reactivar"}
                  </Text>
                </>
              )}
            </TouchableOpacity>
          </View>
        </View>
      </View>
    </Modal>
  );
}

// ============================================================================
// BAJAS TAB — list + filters + export
// ============================================================================
function BajasTab({ reloadKey }: { reloadKey: number }) {
  const [items, setItems] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [desde, setDesde] = useState("");
  const [hasta, setHasta] = useState("");
  const [motivo, setMotivo] = useState<string>("");
  const [incluirReactivadas, setIncluirReactivadas] = useState(true);
  const [showMotivos, setShowMotivos] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    const params: string[] = [];
    if (desde) params.push(`desde=${encodeURIComponent(desde)}`);
    if (hasta) params.push(`hasta=${encodeURIComponent(hasta)}`);
    if (motivo) params.push(`motivo=${encodeURIComponent(motivo)}`);
    params.push(`incluir_reactivadas=${incluirReactivadas ? "true" : "false"}`);
    const r = await api.get<any[]>(`/bajas${params.length ? "?" + params.join("&") : ""}`);
    if (r.ok) setItems(r.data);
    else setError(r.error);
    setLoading(false);
  }, [desde, hasta, motivo, incluirReactivadas]);

  useEffect(() => {
    load();
  }, [load, reloadKey]);

  const exportFile = async (kind: "xlsx" | "pdf") => {
    const params: string[] = [];
    if (desde) params.push(`desde=${encodeURIComponent(desde)}`);
    if (hasta) params.push(`hasta=${encodeURIComponent(hasta)}`);
    if (motivo) params.push(`motivo=${encodeURIComponent(motivo)}`);
    params.push(`incluir_reactivadas=${incluirReactivadas ? "true" : "false"}`);
    const baseUrl = process.env.EXPO_PUBLIC_BACKEND_URL;
    const url = `${baseUrl}/api/v1/export/bajas.${kind}${params.length ? "?" + params.join("&") : ""}`;
    const token = await storage.secureGet<string>(TOKEN_KEY, "");
    try {
      const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
      if (!res.ok) {
        Alert.alert("Error", `No se pudo descargar (${res.status})`);
        return;
      }
      const blob = await res.blob();
      if (Platform.OS === "web") {
        // @ts-ignore — window only in web
        const dlUrl = window.URL.createObjectURL(blob);
        // @ts-ignore
        const a = window.document.createElement("a");
        a.href = dlUrl;
        a.download = `bajas.${kind}`;
        a.click();
        // @ts-ignore
        window.URL.revokeObjectURL(dlUrl);
      } else {
        Alert.alert("Descargado", `bajas.${kind} listo`);
      }
    } catch (e: any) {
      Alert.alert("Error", e?.message || "Error de red");
    }
  };

  return (
    <View style={{ flex: 1 }}>
      {/* Filters */}
      <View style={[styles.filtersBar, { zIndex: 50, position: "relative" }]}>
        <View style={styles.filterGroup}>
          <Text style={styles.filterLabel}>DESDE</Text>
          <View style={{ minWidth: 150 }}>
            <DateTimePickerField
              value={desde || null}
              onChange={(v) => setDesde((v || "").slice(0, 10))}
              mode="date"
              placeholder="Fecha inicial"
            />
          </View>
        </View>
        <View style={styles.filterGroup}>
          <Text style={styles.filterLabel}>HASTA</Text>
          <View style={{ minWidth: 150 }}>
            <DateTimePickerField
              value={hasta || null}
              onChange={(v) => setHasta((v || "").slice(0, 10))}
              mode="date"
              placeholder="Fecha final"
            />
          </View>
        </View>
        <View
          style={[
            styles.filterGroup,
            { minWidth: 160, zIndex: 1000, position: "relative", elevation: 20 },
          ]}
        >
          <Text style={styles.filterLabel}>MOTIVO</Text>
          <TouchableOpacity
            style={styles.filterSelect}
            onPress={() => setShowMotivos((v) => !v)}
            testID="bajas-motivo-filter"
          >
            <Text style={styles.filterSelectText}>
              {motivo ? MOTIVO_LABELS[motivo] : "Todos"}
            </Text>
            <ChevronDown size={14} color={colors.text.secondary} />
          </TouchableOpacity>
          {showMotivos ? (
            <View style={styles.filterMenu}>
              <TouchableOpacity
                style={styles.selectOption}
                onPress={() => {
                  setMotivo("");
                  setShowMotivos(false);
                }}
                testID="bajas-motivo-opt-todos"
              >
                <Text style={styles.selectOptionText}>Todos</Text>
              </TouchableOpacity>
              {MOTIVOS.map((m) => (
                <TouchableOpacity
                  key={m.value}
                  style={styles.selectOption}
                  onPress={() => {
                    setMotivo(m.value);
                    setShowMotivos(false);
                  }}
                  testID={`bajas-motivo-opt-${m.value}`}
                >
                  <Text style={styles.selectOptionText}>{m.label}</Text>
                </TouchableOpacity>
              ))}
            </View>
          ) : null}
        </View>
        <TouchableOpacity
          style={styles.toggleChip}
          onPress={() => setIncluirReactivadas((v) => !v)}
          testID="bajas-incluir-reactivadas"
        >
          <View style={[styles.checkbox, incluirReactivadas && styles.checkboxOn]}>
            {incluirReactivadas ? <Check size={12} color={colors.bg.obsidian} /> : null}
          </View>
          <Text style={styles.toggleChipText}>Incluir reactivadas</Text>
        </TouchableOpacity>
        <TouchableOpacity style={styles.applyBtn} onPress={load} testID="bajas-apply">
          <Filter size={14} color={colors.bg.obsidian} />
          <Text style={styles.applyBtnText}>Aplicar</Text>
        </TouchableOpacity>
        <View style={{ flex: 1 }} />
        <TouchableOpacity style={styles.exportBtn} onPress={() => exportFile("xlsx")} testID="bajas-export-xlsx">
          <FileDown size={14} color={colors.text.primary} />
          <Text style={styles.exportBtnText}>Excel</Text>
        </TouchableOpacity>
        <TouchableOpacity style={styles.exportBtn} onPress={() => exportFile("pdf")} testID="bajas-export-pdf">
          <FileText size={14} color={colors.text.primary} />
          <Text style={styles.exportBtnText}>PDF</Text>
        </TouchableOpacity>
      </View>

      {/* Table */}
      {loading ? (
        <ActivityIndicator color={colors.tactical.telemetry} style={{ marginTop: 40 }} />
      ) : error ? (
        <Text style={styles.errorBanner}>{error}</Text>
      ) : items.length === 0 ? (
        <Text style={styles.emptyText}>No hay bajas registradas con los filtros actuales.</Text>
      ) : (
        <ScrollView horizontal>
          <View>
            <View style={styles.tableHeader}>
              <Text style={[styles.th, { width: 110 }]}>Fecha</Text>
              <Text style={[styles.th, { width: 80 }]}>Código</Text>
              <Text style={[styles.th, { width: 180 }]}>Empleado</Text>
              <Text style={[styles.th, { width: 140 }]}>Cargo</Text>
              <Text style={[styles.th, { width: 140 }]}>Motivo</Text>
              <Text style={[styles.th, { width: 260 }]}>Descripción</Text>
              <Text style={[styles.th, { width: 150 }]}>Registrado por</Text>
              <Text style={[styles.th, { width: 130 }]}>Estado</Text>
            </View>
            <ScrollView>
              {items.map((it) => {
                const reactivado = !!it.reactivado_at;
                return (
                  <View key={it.id} style={styles.tr} testID={`baja-row-${it.id}`}>
                    <Text style={[styles.td, { width: 110 }]}>{it.fecha_baja || "—"}</Text>
                    <Text style={[styles.td, { width: 80 }]}>{it.empleado_codigo || "—"}</Text>
                    <Text style={[styles.td, { width: 180 }]}>{it.empleado_nombre || "—"}</Text>
                    <Text style={[styles.td, { width: 140 }]}>{it.cargo_nombre || "—"}</Text>
                    <View style={[{ width: 140, paddingHorizontal: 8, justifyContent: "center" }]}>
                      <View style={[styles.motivoChip, motivoColor(it.motivo)]}>
                        <Text style={styles.motivoChipText}>{MOTIVO_LABELS[it.motivo] || it.motivo}</Text>
                      </View>
                    </View>
                    <Text style={[styles.td, { width: 260 }]} numberOfLines={2}>{it.descripcion || "—"}</Text>
                    <Text style={[styles.td, { width: 150 }]}>{it.registrado_por_nombre || "—"}</Text>
                    <View style={[{ width: 130, paddingHorizontal: 8, justifyContent: "center" }]}>
                      <View style={[styles.estadoChip, reactivado ? styles.estadoOk : styles.estadoBaja]}>
                        <Text style={styles.estadoChipText}>{reactivado ? "Reactivado" : "Baja activa"}</Text>
                      </View>
                    </View>
                  </View>
                );
              })}
            </ScrollView>
          </View>
        </ScrollView>
      )}
    </View>
  );
}

function motivoColor(m: string) {
  switch (m) {
    case "despido":
      return { backgroundColor: "#7F1D1D" }; // red-900
    case "renuncia":
      return { backgroundColor: "#854D0E" }; // amber-900
    case "abandono":
      return { backgroundColor: "#9A3412" }; // orange-900
    case "maternidad":
      return { backgroundColor: "#831843" }; // pink-900
    case "fin_de_contrato":
      return { backgroundColor: "#1E40AF" }; // blue-900
    case "jubilacion":
      return { backgroundColor: "#3730A3" }; // indigo-900
    case "fallecimiento":
      return { backgroundColor: "#1F2937" }; // gray-900
    default:
      return { backgroundColor: "#4B5563" };
  }
}

// ============================================================================
// STYLES
// ============================================================================
const styles: any = createThemedStyles(() => StyleSheet.create({
  innerTabs: {
    flexDirection: "row",
    gap: 6,
    paddingHorizontal: spacing.md,
    paddingTop: spacing.sm,
    paddingBottom: spacing.xs,
    borderBottomWidth: 1,
    borderBottomColor: colors.surface.border,
  },
  innerTabBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: spacing.md,
    paddingVertical: 8,
    borderRadius: radius.md,
    backgroundColor: colors.surface.card,
    borderWidth: 1,
    borderColor: colors.surface.border,
  },
  innerTabBtnActive: {
    borderColor: colors.tactical.telemetry,
    backgroundColor: colors.tactical.telemetry + "15",
  },
  innerTabText: { color: colors.text.secondary, fontWeight: "700", fontSize: 13 },
  innerTabTextActive: { color: colors.tactical.telemetry },

  // Modal
  modalOverlay: {
    flex: 1,
    backgroundColor: "rgba(0,0,0,0.6)",
    alignItems: "center",
    justifyContent: "center",
    padding: spacing.lg,
  },
  modalCard: {
    width: "100%",
    maxWidth: 480,
    backgroundColor: colors.surface.card,
    borderRadius: radius.lg,
    borderWidth: 1,
    borderColor: colors.surface.border,
    padding: spacing.lg,
  },
  modalHeader: { flexDirection: "row", justifyContent: "space-between", alignItems: "center" },
  modalTitle: { ...typography.h3, color: colors.text.primary },
  modalEmpleado: { color: colors.tactical.telemetry, fontWeight: "700", marginTop: 4, marginBottom: spacing.sm },
  label: { color: colors.text.secondary, fontSize: 10, letterSpacing: 1.5, fontWeight: "700", marginTop: spacing.md, marginBottom: 4 },
  input: {
    backgroundColor: colors.bg.charcoal,
    borderWidth: 1,
    borderColor: colors.surface.border,
    borderRadius: radius.md,
    paddingHorizontal: spacing.md,
    paddingVertical: 10,
    color: colors.text.primary,
    fontSize: 14,
  },
  selectBtn: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    backgroundColor: colors.bg.charcoal,
    borderWidth: 1,
    borderColor: colors.surface.border,
    borderRadius: radius.md,
    paddingHorizontal: spacing.md,
    paddingVertical: 12,
  },
  selectBtnText: { color: colors.text.primary, fontSize: 14, fontWeight: "600" },
  selectMenu: {
    marginTop: 4,
    backgroundColor: colors.bg.charcoal,
    borderWidth: 1,
    borderColor: colors.surface.border,
    borderRadius: radius.md,
    overflow: "hidden",
  },
  selectOption: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    paddingHorizontal: spacing.md,
    paddingVertical: 10,
    borderBottomWidth: 1,
    borderBottomColor: colors.surface.border,
  },
  selectOptionActive: { backgroundColor: colors.tactical.telemetry + "20" },
  selectOptionText: { color: colors.text.primary, fontSize: 13 },
  selectOptionTextActive: { color: colors.tactical.telemetry, fontWeight: "700" },

  confirmText: { color: colors.text.primary, fontSize: 14, lineHeight: 20, marginTop: spacing.sm },
  errorText: { color: colors.tactical.panic, fontSize: 13, marginTop: spacing.sm },
  modalActions: { flexDirection: "row", gap: spacing.sm, marginTop: spacing.lg },
  btnGhost: { flex: 1, paddingVertical: 12, borderRadius: radius.md, borderWidth: 1, borderColor: colors.surface.border, alignItems: "center" },
  btnGhostText: { color: colors.text.secondary, fontWeight: "600" },
  btnPrimary: { flex: 1, paddingVertical: 12, borderRadius: radius.md, alignItems: "center", flexDirection: "row", justifyContent: "center", gap: 6 },
  btnDanger: { backgroundColor: "#B91C1C" },
  btnSuccess: { backgroundColor: "#15803D" },
  btnPrimaryText: { color: "#fff", fontWeight: "700" },

  // Filters
  filtersBar: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: spacing.sm,
    padding: spacing.md,
    borderBottomWidth: 1,
    borderBottomColor: colors.surface.border,
    alignItems: "flex-end",
  },
  filterGroup: { gap: 2 },
  filterLabel: { color: colors.text.muted, fontSize: 9, letterSpacing: 1, fontWeight: "700" },
  filterInput: {
    backgroundColor: colors.surface.card,
    borderWidth: 1,
    borderColor: colors.surface.border,
    borderRadius: radius.sm,
    paddingHorizontal: 10,
    paddingVertical: 8,
    color: colors.text.primary,
    fontSize: 13,
    minWidth: 130,
  },
  filterSelect: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    backgroundColor: colors.surface.card,
    borderWidth: 1,
    borderColor: colors.surface.border,
    borderRadius: radius.sm,
    paddingHorizontal: 10,
    paddingVertical: 8,
    minWidth: 150,
    gap: 6,
  },
  filterSelectText: { color: colors.text.primary, fontSize: 13, fontWeight: "600" },
  filterMenu: {
    position: "absolute",
    top: 56,
    left: 0,
    right: 0,
    zIndex: 9999,
    elevation: 30,
    backgroundColor: colors.surface.card,
    borderWidth: 1,
    borderColor: colors.surface.border,
    borderRadius: radius.sm,
    maxHeight: 280,
    // Web: ensure dropdown floats over the table
    // @ts-ignore
    boxShadow: "0 8px 24px rgba(0,0,0,0.45)",
  },
  toggleChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 8,
    backgroundColor: colors.surface.card,
    borderWidth: 1,
    borderColor: colors.surface.border,
    borderRadius: radius.sm,
  },
  checkbox: {
    width: 14, height: 14, borderRadius: 3,
    borderWidth: 1, borderColor: colors.surface.border,
    backgroundColor: colors.bg.charcoal,
    alignItems: "center", justifyContent: "center",
  },
  checkboxOn: { backgroundColor: colors.tactical.telemetry, borderColor: colors.tactical.telemetry },
  toggleChipText: { color: colors.text.secondary, fontSize: 12 },
  applyBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    backgroundColor: colors.tactical.telemetry,
    paddingHorizontal: spacing.md,
    paddingVertical: 8,
    borderRadius: radius.sm,
  },
  applyBtnText: { color: colors.bg.obsidian, fontWeight: "700" },
  exportBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    backgroundColor: colors.surface.card,
    borderWidth: 1,
    borderColor: colors.surface.border,
    paddingHorizontal: spacing.md,
    paddingVertical: 8,
    borderRadius: radius.sm,
  },
  exportBtnText: { color: colors.text.primary, fontWeight: "600", fontSize: 13 },

  // Table
  tableHeader: {
    flexDirection: "row",
    backgroundColor: colors.bg.charcoal,
    borderBottomWidth: 1,
    borderBottomColor: colors.surface.border,
    paddingVertical: 8,
  },
  th: { color: colors.text.secondary, fontSize: 11, fontWeight: "700", letterSpacing: 0.5, paddingHorizontal: 8 },
  tr: { flexDirection: "row", paddingVertical: 8, borderBottomWidth: 1, borderBottomColor: colors.surface.border, alignItems: "center" },
  td: { color: colors.text.primary, fontSize: 13, paddingHorizontal: 8 },
  emptyText: { color: colors.text.muted, textAlign: "center", marginTop: 40 },
  errorBanner: { color: colors.tactical.panic, textAlign: "center", margin: spacing.md },
  motivoChip: {
    alignSelf: "flex-start",
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 4,
  },
  motivoChipText: { color: "#fff", fontSize: 11, fontWeight: "700" },
  estadoChip: { alignSelf: "flex-start", paddingHorizontal: 8, paddingVertical: 4, borderRadius: 4 },
  estadoBaja: { backgroundColor: "#B91C1C" },
  estadoOk: { backgroundColor: "#15803D" },
  estadoChipText: { color: "#fff", fontSize: 11, fontWeight: "700" },

  // Extra row actions & credential reveal modal
  extraActionBtn: {
    padding: 6,
    borderRadius: radius.sm,
    backgroundColor: colors.tactical.warning + "15",
    borderWidth: 1,
    borderColor: colors.tactical.warning + "40",
    alignItems: "center",
    justifyContent: "center",
  },
  credSubLabel: { color: colors.text.secondary, fontSize: 12, marginTop: 2 },
  credCaption: {
    color: colors.text.secondary,
    fontSize: 12,
    lineHeight: 18,
    marginTop: spacing.md,
    marginBottom: spacing.sm,
  },
  credValueBox: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    backgroundColor: colors.bg.charcoal,
    borderWidth: 2,
    borderColor: colors.tactical.telemetry,
    borderRadius: radius.md,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.md,
    marginTop: spacing.sm,
  },
  credValueText: {
    color: colors.tactical.telemetry,
    fontSize: 28,
    fontWeight: "800",
    letterSpacing: 4,
    fontVariant: ["tabular-nums"],
    flex: 1,
    textAlign: "center",
  },
  credCopyBtn: {
    padding: 8,
    borderRadius: radius.sm,
  },
}));
