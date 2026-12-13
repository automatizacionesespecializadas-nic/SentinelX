/**
 * Sentinel X — Role-based dashboard placeholders (Fase 1).
 * Routes:
 *  - super_admin     → SuperAdmin panel (web priority)
 *  - admin_empresa   → Admin Empresa dashboard
 *  - supervisor      → Supervisor dashboard
 *  - agente_seguridad → Guard mobile home with prominent Panic button preview
 *
 * Web blocks agente_seguridad from access (mobile-only).
 */
import React, { useEffect, useState } from "react";
import {
  View,
  Text,
  StyleSheet,
  ScrollView,
  TouchableOpacity,
  Platform,
  Alert,
  ActivityIndicator,
  Modal,
  TextInput,
  useWindowDimensions,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { useRouter, Redirect } from "expo-router";
import {
  ShieldCheck,
  LogOut,
  Users,
  Building2,
  Activity,
  AlertTriangle,
  MapPin,
  ClipboardList,
  Siren,
  Bell,
  BellOff,
  Camera,
  QrCode,
  Mic,
  LayoutGrid,
  UserCircle2,
  Briefcase,
  Tag,
  Calendar,
  ListTodo,
  Crosshair,
  Package,
  Truck,
  BarChart3,
  Clock,
  ScrollText,
  FileDown,
  Sun,
  Moon,
  Monitor,
  Database,
  HardDrive,
  GraduationCap,
  RefreshCw,
  Lock,
  KeyRound,
  Target,
} from "lucide-react-native";
import { useAuth } from "@/src/context/AuthContext";
import { useTheme } from "@/src/context/ThemeContext";
import { colors, spacing, typography, radius, media } from "@/src/theme";
import { createThemedStyles } from "@/src/utils/themedStyles";
import { api } from "@/src/api/client";
import { Image } from "react-native";
import CrudPanel from "@/src/components/CrudPanel";
import TenantScopeSelector from "@/src/components/TenantScopeSelector";
import { NotificationBell } from "@/src/components/NotificationBell";
import { NotificationSettingsPanel } from "@/src/components/NotificationSettings";
import { AvsIaPanel } from "@/src/components/AvsIaPanel";
import { RESOURCES } from "@/src/resources";
import GuardScreen from "@/src/components/GuardScreen";
import { GpsMapPanel, PanicAlertsPanel } from "@/src/components/RealtimePanels";
import { HistorialGpsPanel } from "@/src/components/HistorialGpsPanel";
import { ExecutivePanel, AuditPanel, ReportsPanel } from "@/src/components/ExecutivePanels";
import { GpsLogsPanel } from "@/src/components/GpsLogsPanel";
import { HorasTrabajadasPanel } from "@/src/components/HorasTrabajadasPanel";
import { LivePanel } from "@/src/components/LivePanel";
import { CapacitacionesPorEmpleado } from "@/src/components/CapacitacionesPorEmpleado";
import EmpleadosPanel from "@/src/components/EmpleadosPanel";
import PermisosPanel from "@/src/components/PermisosPanel";
import RolesManager from "@/src/components/RolesManager";
import DbAdminPanel from "@/src/components/DbAdminPanel";
import DashboardNotifications from "@/src/components/DashboardNotifications";
import { GpsSharingCard } from "@/src/components/GpsSharingCard";
import PanicNotifier, { isPanicNotifMuted, setPanicNotifMuted } from "@/src/components/PanicNotifier";
import AvsIaAlertNotifier, { getAvsIaEventChannel } from "@/src/components/AvsIaAlertNotifier";

const isWeb = Platform.OS === "web";

export default function Dashboard() {
  const { mode } = useTheme();
  const [, force] = useState(0);
  React.useEffect(() => { force((n) => n + 1); }, [mode]);
  const router = useRouter();
  const { user, empresa, loading, logout } = useAuth();

  if (loading) {
    return (
      <SafeAreaView style={[styles.container, { justifyContent: "center", alignItems: "center" }]}>
        <ActivityIndicator color={colors.tactical.telemetry} />
      </SafeAreaView>
    );
  }
  if (!user || !empresa) {
    return <Redirect href="/" />;
  }

  // Web blocks agente_seguridad
  if (isWeb && user.role === "agente_seguridad") {
    return (
      <SafeAreaView style={styles.container}>
        <View style={styles.blockBox}>
          <AlertTriangle size={48} color={colors.tactical.warning} />
          <Text style={styles.blockTitle}>Acceso no permitido</Text>
          <Text style={styles.blockText}>
            Los oficiales operan exclusivamente desde la aplicación móvil.
          </Text>
          <TouchableOpacity style={styles.logoutBtn} onPress={logout} testID="logout-button">
            <LogOut size={18} color={colors.text.primary} />
            <Text style={styles.logoutText}>Cerrar sesión</Text>
          </TouchableOpacity>
        </View>
      </SafeAreaView>
    );
  }

  const onLogout = async () => {
    const empresaNombre = empresa?.nombre || "este tenant";
    if (Platform.OS === "web") {
      // RN Alert.alert on web does not show modals on some browsers — use confirm().
      // @ts-ignore — window is web-only
      const ok = typeof window !== "undefined" && window.confirm
        ? window.confirm(`¿Realmente desea cerrar sesión de ${empresaNombre}?`)
        : true;
      if (!ok) return;
      await logout();
      router.replace("/tenant-access");
      return;
    }
    Alert.alert(
      "Cerrar sesión",
      `¿Realmente desea cerrar sesión de ${empresaNombre}?`,
      [
        { text: "Cancelar", style: "cancel" },
        {
          text: "Cerrar sesión",
          style: "destructive",
          onPress: async () => {
            // For guards: write the "Finaliza turno" attendance line
            // before discarding the token. Silent best-effort.
            if (user?.role === "agente_seguridad") {
              try { await api.fieldLogout(); } catch {}
              // Apagar GPS background de forma limpia.
              try {
                const bg = await import("@/src/gps/backgroundTask");
                await bg.stopBackgroundGps().catch(() => {});
                await bg.stopGpsWatchdog().catch(() => {});
              } catch {}
            }
            await logout();
            // MOBILE: ir a /login para que el tenant se conserve (UX
            // continuo). WEB: ir a /tenant-access (cross-tenant safety).
            router.replace(Platform.OS === "web" ? "/tenant-access" : "/login");
          },
        },
      ],
    );
  };

  // Roles que ven el panel admin completo o limitado (no son guardias mobile).
  // - gerente: equivalente a admin_empresa.
  // - jefe: ve Operaciones + Vivo/GPS/Pánico.
  // - monitoreo: solo Vivo/GPS/Pánico.
  // - cliente: solo Vivo + Reportes (scoped a su cliente_id).
  const isAdminLike = [
    "super_admin", "admin_empresa", "supervisor",
    "gerente", "jefe", "monitoreo", "rrhh", "cliente",
  ].includes(user.role);

  // Force the user to change their password if the backend flagged them
  // (admin reset to domain name). Modal cannot be dismissed without a
  // successful change.
  const forceChangePwd = !!user.must_change_password && isAdminLike;

  return (
    <SafeAreaView style={styles.container} testID={`dashboard-${user.role}`}>
      <Header empresa={empresa} user={user} onLogout={onLogout} />
      {isAdminLike ? (
        <AdminTabsView role={user.role} />
      ) : (
        <GuardScreen />
      )}
      {forceChangePwd ? <ForceChangePasswordModal onLogout={onLogout} /> : null}
    </SafeAreaView>
  );
}

// ============================================================================
// FORCE CHANGE PASSWORD MODAL
// Shown blocking the dashboard when user.must_change_password === true,
// typically right after an admin reset to the tenant domain.
// User cannot dismiss it without changing the password OR logging out.
// ============================================================================
function ForceChangePasswordModal({ onLogout }: { onLogout: () => void }) {
  const { refreshUser } = useAuth();
  const [currentPwd, setCurrentPwd] = useState("");
  const [newPwd, setNewPwd] = useState("");
  const [confirmPwd, setConfirmPwd] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const submit = async () => {
    if (!currentPwd || !newPwd || !confirmPwd) {
      setError("Complete todos los campos");
      return;
    }
    if (newPwd !== confirmPwd) {
      setError("La nueva contraseña y su repetición no coinciden");
      return;
    }
    if (newPwd.length < 8) {
      setError("Mínimo 8 caracteres");
      return;
    }
    if (!/[A-Z]/.test(newPwd)) {
      setError("Debe contener al menos una mayúscula");
      return;
    }
    if (!/[0-9]/.test(newPwd)) {
      setError("Debe contener al menos un número");
      return;
    }
    setBusy(true);
    setError("");
    const res = await api.changePassword(currentPwd, newPwd);
    setBusy(false);
    if (!res.ok) {
      setError(res.error);
      return;
    }
    await refreshUser();
  };

  return (
    <Modal visible transparent animationType="fade" onRequestClose={() => { /* cannot dismiss */ }}>
      <View style={forcePwdStyles.overlay}>
        <View style={forcePwdStyles.card}>
          <View style={forcePwdStyles.iconWrap}>
            <KeyRound size={28} color={colors.tactical.warning} />
          </View>
          <Text style={forcePwdStyles.title}>Debe cambiar su contraseña</Text>
          <Text style={forcePwdStyles.caption}>
            Su contraseña fue restablecida por un administrador. Por seguridad debe
            elegir una nueva contraseña antes de continuar.
          </Text>

          <Text style={forcePwdStyles.label}>CONTRASEÑA ACTUAL</Text>
          <View style={forcePwdStyles.inputRow}>
            <Lock size={16} color={colors.text.muted} />
            <TextInput
              style={forcePwdStyles.input}
              value={currentPwd}
              onChangeText={(t) => { setCurrentPwd(t); setError(""); }}
              placeholder="Contraseña asignada por el admin"
              placeholderTextColor={colors.text.muted}
              secureTextEntry
              testID="force-change-current"
            />
          </View>

          <Text style={forcePwdStyles.label}>NUEVA CONTRASEÑA</Text>
          <View style={forcePwdStyles.inputRow}>
            <Lock size={16} color={colors.text.muted} />
            <TextInput
              style={forcePwdStyles.input}
              value={newPwd}
              onChangeText={(t) => { setNewPwd(t); setError(""); }}
              placeholder="Min. 8 caracteres, 1 mayúscula, 1 número"
              placeholderTextColor={colors.text.muted}
              secureTextEntry
              testID="force-change-new"
            />
          </View>

          <Text style={forcePwdStyles.label}>REPETIR NUEVA CONTRASEÑA</Text>
          <View style={forcePwdStyles.inputRow}>
            <Lock size={16} color={colors.text.muted} />
            <TextInput
              style={forcePwdStyles.input}
              value={confirmPwd}
              onChangeText={(t) => { setConfirmPwd(t); setError(""); }}
              placeholder="Repita la contraseña"
              placeholderTextColor={colors.text.muted}
              secureTextEntry
              onSubmitEditing={submit}
              returnKeyType="go"
              testID="force-change-confirm"
            />
          </View>

          {error ? <Text style={forcePwdStyles.error} testID="force-change-error">{error}</Text> : null}

          <TouchableOpacity
            style={[forcePwdStyles.primary, busy && { opacity: 0.5 }]}
            onPress={submit}
            disabled={busy}
            testID="force-change-submit"
          >
            {busy ? (
              <ActivityIndicator color={colors.bg.obsidian} />
            ) : (
              <Text style={forcePwdStyles.primaryText}>Cambiar contraseña</Text>
            )}
          </TouchableOpacity>

          <TouchableOpacity onPress={onLogout} style={forcePwdStyles.logoutLink} testID="force-change-logout">
            <Text style={forcePwdStyles.logoutText}>Cerrar sesión</Text>
          </TouchableOpacity>
        </View>
      </View>
    </Modal>
  );
}

const forcePwdStyles: any = createThemedStyles(() => StyleSheet.create({
  overlay: {
    flex: 1,
    backgroundColor: "rgba(0,0,0,0.92)",
    alignItems: "center",
    justifyContent: "center",
    padding: spacing.lg,
  },
  card: {
    width: "100%",
    maxWidth: 460,
    backgroundColor: colors.surface.card,
    borderWidth: 1,
    borderColor: colors.tactical.warning + "60",
    borderRadius: radius.lg,
    padding: spacing.lg,
    alignItems: "stretch",
  },
  iconWrap: {
    alignSelf: "center",
    width: 56,
    height: 56,
    borderRadius: 28,
    backgroundColor: colors.tactical.warning + "20",
    alignItems: "center",
    justifyContent: "center",
    marginBottom: spacing.md,
  },
  title: { color: colors.text.primary, fontSize: 18, fontWeight: "800", textAlign: "center" },
  caption: { color: colors.text.secondary, fontSize: 13, lineHeight: 19, textAlign: "center", marginTop: spacing.sm, marginBottom: spacing.md },
  label: { color: colors.text.secondary, fontSize: 11, letterSpacing: 1.2, fontWeight: "700", marginTop: spacing.sm, marginBottom: 4 },
  inputRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
    backgroundColor: colors.bg.charcoal,
    borderWidth: 1,
    borderColor: colors.surface.border,
    borderRadius: radius.md,
    paddingHorizontal: spacing.md,
    minHeight: 48,
  },
  input: { flex: 1, color: colors.text.primary, fontSize: 15 },
  error: { color: colors.tactical.panic, fontSize: 13, marginTop: spacing.sm, textAlign: "center" },
  primary: {
    backgroundColor: colors.tactical.telemetry,
    paddingVertical: spacing.md,
    borderRadius: radius.md,
    alignItems: "center",
    marginTop: spacing.lg,
  },
  primaryText: { color: colors.bg.obsidian, fontSize: 15, fontWeight: "800", letterSpacing: 0.5 },
  logoutLink: { alignSelf: "center", padding: spacing.sm, marginTop: spacing.sm },
  logoutText: { color: colors.text.muted, fontSize: 12, textDecorationLine: "underline" },
}));

// ---------------- Admin tabs (Web + Mobile) ----------------
type TabDef = { key: string; label: string; icon: any; roles?: string[]; group: string };

// Role groups for permission gating
const _FULL_ADMIN = ["super_admin", "admin_empresa", "gerente"];
const _ADMIN_WRITE = [..._FULL_ADMIN, "supervisor"];
const _LIVE_VIEW = [..._ADMIN_WRITE, "jefe", "monitoreo", "cliente"];
const _LIVE_NO_CLIENTE = [..._ADMIN_WRITE, "jefe", "monitoreo"];   // monitoreo+jefe+admins
const _OPS_VIEW = [..._ADMIN_WRITE, "jefe"];
const _REPORTS_VIEW = [..._ADMIN_WRITE, "cliente"];

// 5 functional groups for cleaner navigation
const GROUPS = [
  { key: "dashboard", label: "Dashboard", icon: LayoutGrid },
  { key: "operaciones", label: "Operaciones", icon: Activity },
  { key: "catalogos", label: "Catálogos", icon: Database },
  { key: "activos", label: "Activos", icon: Package },
  { key: "reportes", label: "Reportes", icon: BarChart3 },
  { key: "permisos", label: "Permisos", icon: Lock },
];

const ADMIN_TABS: TabDef[] = [
  // Dashboard — every dashboard user can see the overview
  { key: "overview", label: "Resumen", icon: LayoutGrid, group: "dashboard" },
  // Operaciones (live, day-to-day)
  { key: "live", label: "En Vivo", icon: Activity, group: "operaciones", roles: _LIVE_VIEW },
  { key: "bitacora", label: "Bitácora", icon: ListTodo, group: "operaciones", roles: _OPS_VIEW },
  { key: "incidencias", label: "Incidencias", icon: Siren, group: "operaciones", roles: _OPS_VIEW },
  { key: "asignaciones", label: "Asignaciones", icon: ListTodo, group: "operaciones", roles: _OPS_VIEW },
  { key: "gps-map", label: "Mapa GPS", icon: MapPin, group: "operaciones", roles: _LIVE_NO_CLIENTE },
  { key: "historial-gps", label: "Historial GPS", icon: MapPin, group: "operaciones", roles: _LIVE_NO_CLIENTE },
  { key: "panico", label: "Pánico", icon: Siren, group: "operaciones", roles: _LIVE_NO_CLIENTE },
  // Catálogos (master data — change rarely)
  { key: "empresas", label: "Empresas", icon: Building2, group: "catalogos", roles: ["super_admin"] },
  { key: "clientes", label: "Clientes", icon: Building2, group: "catalogos", roles: _FULL_ADMIN },
  { key: "objetivos", label: "Objetivos", icon: MapPin, group: "catalogos", roles: _FULL_ADMIN },
  { key: "empleados", label: "Empleados", icon: UserCircle2, group: "catalogos", roles: _FULL_ADMIN },
  { key: "cargos", label: "Cargos", icon: Briefcase, group: "catalogos", roles: _FULL_ADMIN },
  { key: "roles", label: "Roles", icon: ShieldCheck, group: "catalogos", roles: _FULL_ADMIN },
  { key: "vendedores", label: "Vendedores", icon: Users, group: "catalogos", roles: _FULL_ADMIN },
  { key: "turnos", label: "Turnos", icon: Calendar, group: "catalogos", roles: _FULL_ADMIN },
  { key: "puestos", label: "Puestos", icon: MapPin, group: "operaciones", roles: _FULL_ADMIN },
  { key: "puntos-control", label: "Puntos de Control", icon: QrCode, group: "operaciones", roles: _FULL_ADMIN },
  { key: "tipos-incidencia", label: "Tipos Incidencia", icon: Tag, group: "operaciones", roles: _FULL_ADMIN },
  { key: "tipos-arma", label: "Tipos de Arma", icon: Crosshair, group: "operaciones", roles: _FULL_ADMIN },
  { key: "tipos-objetivo", label: "Tipos de Objetivo", icon: Target, group: "catalogos", roles: _FULL_ADMIN },
  { key: "capacitaciones", label: "Capacitaciones", icon: GraduationCap, group: "catalogos", roles: _FULL_ADMIN },
  { key: "cap-empleado", label: "Capac. por Empleado", icon: UserCircle2, group: "catalogos", roles: _FULL_ADMIN },
  // Activos (custodia / inventory)
  { key: "armas", label: "Armas", icon: Crosshair, group: "activos", roles: _FULL_ADMIN },
  { key: "nylon", label: "Nylon", icon: Package, group: "activos", roles: _FULL_ADMIN },
  { key: "traslados", label: "Traslados", icon: Truck, group: "activos", roles: _ADMIN_WRITE },
  { key: "camaras", label: "Cámaras", icon: Camera, group: "activos", roles: _ADMIN_WRITE },
  // Iter 78 (follow-up) — Módulo AVS IA JT808. Vive en Operaciones
  // porque las cámaras AVS IA son parte del flujo en vivo del Centro
  // de Monitoreo (alertas en tiempo real, video en vivo, GPS),
  // no un recurso de custodia/inventario.
  { key: "avs_ia", label: "AVS IA", icon: Camera, group: "operaciones", roles: ["super_admin", "admin_empresa"] },
  // Reportes (analytics / read-only). Cliente can see (scoped to cliente_id).
  { key: "ejecutivo", label: "Ejecutivo", icon: BarChart3, group: "reportes", roles: _REPORTS_VIEW },
  { key: "horas-trabajadas", label: "Horas Trabajadas", icon: Clock, group: "reportes", roles: _REPORTS_VIEW },
  { key: "auditoria", label: "Auditoría", icon: ScrollText, group: "reportes", roles: _ADMIN_WRITE },
  { key: "logs-gps", label: "Logs GPS", icon: Activity, group: "reportes", roles: ["super_admin"] },
  // Permisos — matriz de accesos (solo super_admin y admin_empresa)
  { key: "permisos", label: "Permisos", icon: Lock, group: "permisos", roles: ["super_admin", "admin_empresa"] },
  // Iter 58 — Configuración de notificaciones (admin del tenant)
  { key: "notif-config", label: "Notificaciones", icon: Bell, group: "permisos", roles: ["super_admin", "admin_empresa"] },
  // SIX SIGMA Iter 40 — DB Admin dashboard (super_admin only)
  { key: "db-admin", label: "DB Admin", icon: HardDrive, group: "permisos", roles: ["super_admin"] },
];

function AdminTabsView({ role }: { role: string }) {
  const { permisos } = useAuth();
  // Effective gate: the Permisos matrix has precedence over the legacy
  // `roles` whitelist. If the matrix knows the resource, it decides;
  // otherwise we fall back to the legacy gate (for tabs that are NOT in
  // the matrix catalog, like overview / ejecutivo / horas-trabajadas).
  const isBypass = role === "super_admin" || role === "admin_empresa";
  const visibleTabs = ADMIN_TABS.filter((t) => {
    if (isBypass) return !t.roles || t.roles.includes(role);
    const cell = permisos?.[t.key];
    if (cell) {
      // Matrix RULES — ignore the legacy roles whitelist completely.
      return cell.view === true;
    }
    // Not in matrix → legacy fallback.
    if (t.roles && !t.roles.includes(role)) return false;
    return true;
  });
  // Default: open Dashboard → overview
  const [group, setGroup] = useState("dashboard");
  const [tab, setTab] = useState("overview");
  const [stats, setStats] = useState<Record<string, number>>({});

  // Visible groups: only those that have at least one visible tab
  const visibleGroups = GROUPS.filter((g) => visibleTabs.some((t) => t.group === g.key));
  const groupTabs = visibleTabs.filter((t) => t.group === group);

  // When switching group, jump to its first tab
  const switchGroup = (g: string) => {
    setGroup(g);
    const first = visibleTabs.find((t) => t.group === g);
    if (first) setTab(first.key);
  };

  useEffect(() => {
    let active = true;
    const load = async () => {
      const r = await api.dashboardStats();
      if (active && r.ok) setStats(r.data);
    };
    load();
    // 10s refresh on iOS/Android, 30s on web (less aggressive for desktop admins).
    const intervalMs = Platform.OS === "web" ? 30_000 : 10_000;
    const id = setInterval(load, intervalMs);
    return () => { active = false; clearInterval(id); };
  }, []);

  // Manual refresh trigger for the Refresh button next to the logout.
  const [refreshing, setRefreshing] = useState(false);
  // When navigating to the LivePanel via an Incidencias/Rondines KPI, we
  // also want to open the matching sub-tab inside it.
  const [liveInitialTab, setLiveInitialTab] = useState<"bitacora" | "incidencias" | "rondines">("bitacora");
  const refreshAll = async () => {
    setRefreshing(true);
    try {
      const r = await api.dashboardStats();
      if (r.ok) setStats(r.data);
    } finally {
      setRefreshing(false);
    }
  };

  // Active preset filter applied to a CRUD panel right after a deep-link
  // navigation (e.g. clicking a notification chip "Armas por vencer 30d").
  // Cleared whenever the user manually switches tab/group.
  const [presetFilter, setPresetFilter] = useState<string | null>(null);

  // Navigate to a specific tab (and parent group). Used by:
  //  - clicking a KPI card on the overview
  //  - clicking a notification banner chip (with optional `preset` to
  //    pre-filter the destination CRUD list, e.g. expired permits only).
  const navigateToTab = (target: string, preset?: string) => {
    // Allow callers to encode a preset in the target string ("tab::preset")
    // so the dashboard tiles can pass a filter without changing the
    // navigation contract — used e.g. by the "Oficiales activos" KPI.
    if (target.includes("::")) {
      const [tgt, pre] = target.split("::");
      target = tgt;
      preset = preset || pre;
    }
    setPresetFilter(preset || null);
    // Special targets: deep-link inside LivePanel.
    if (target === "live-incidencias") {
      setLiveInitialTab("incidencias");
      setGroup("operaciones");
      setTab("live");
      return;
    }
    if (target === "live-rondines") {
      setLiveInitialTab("rondines");
      setGroup("operaciones");
      setTab("live");
      return;
    }
    if (target === "live") {
      setLiveInitialTab("bitacora");
    }
    const t = ADMIN_TABS.find((x) => x.key === target);
    if (t) {
      setGroup(t.group);
      setTab(t.key);
    }
  };
  return (
    <View style={{ flex: 1 }}>
      {/* Aviso emergente de Pánico (global) — sólo visible para roles con
          permiso `notif_panico.view` (super_admin/admin_empresa hacen bypass).
          Cada usuario puede silenciarlo con el ícono campana del header.   */}
      <PanicNotifier
        onOpen={() => {
          setPresetFilter(null);
          setGroup("operaciones");
          setTab("panico");
        }}
      />
      {/* Aviso emergente de alertas IA/ADAS/DMS/FR. Mismo gating que
          pánico (notif_panico.view). Click "Ver cámara" → abre el panel
          AVS IA en Operaciones, igual que pánico abre la lista. */}
      <AvsIaAlertNotifier
        onOpen={(alert) => {
          const terminalId = String(alert?.terminal_id || "").trim();
          if (!terminalId) return;
          router.push({
            pathname: "/avs-ia/stream/[terminalId]",
            params: { terminalId, channel: String(getAvsIaEventChannel(alert)) },
          });
        }}
      />
      {/* Top-level group nav */}
      <View style={styles.groupBar}>
        {visibleGroups.map((g) => {
          const Icon = g.icon;
          const active = group === g.key;
          return (
            <TouchableOpacity
              key={g.key}
              onPress={() => switchGroup(g.key)}
              style={[styles.groupBtn, active && styles.groupBtnActive]}
              testID={`group-${g.key}`}
            >
              <Icon size={18} color={active ? colors.tactical.telemetry : colors.text.secondary} />
              <Text style={[styles.groupText, active && styles.groupTextActive]}>{g.label}</Text>
            </TouchableOpacity>
          );
        })}
      </View>

      {/* Sub-tabs within selected group (only if more than one tab) */}
      {groupTabs.length > 1 ? (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          style={styles.tabsBar}
          contentContainerStyle={styles.tabsContent}
        >
          {groupTabs.map((t) => {
            const Icon = t.icon;
            const active = tab === t.key;
            return (
              <TouchableOpacity
                key={t.key}
                onPress={() => { setPresetFilter(null); setTab(t.key); }}
                style={[styles.tabBtn, active && styles.tabBtnActive]}
                testID={`tab-${t.key}`}
              >
                <Icon size={16} color={active ? colors.tactical.telemetry : colors.text.secondary} />
                <Text style={[styles.tabText, active && styles.tabTextActive]}>{t.label}</Text>
              </TouchableOpacity>
            );
          })}
        </ScrollView>
      ) : null}

      <View style={{ flex: 1 }}>
        {tab === "overview" ? (
          <ScrollView
            contentContainerStyle={styles.content}
            showsVerticalScrollIndicator={true}
            style={Platform.OS === "web" ? ({ scrollbarWidth: "thin" } as any) : undefined}
          >
            <View style={styles.adminHeaderRow}>
              <View style={styles.adminHeaderSpacer} />
              <Text style={styles.adminHeaderTitle} testID="dashboard-title">
                {role === "super_admin" ? "Control Global SaaS"
                  : role === "supervisor" ? "Panel de Supervisión"
                  : "Panel Administrativo"}
              </Text>
              <TouchableOpacity
                onPress={refreshAll}
                disabled={refreshing}
                style={styles.refreshBtn}
                testID="dashboard-refresh"
                activeOpacity={0.7}
              >
                <RefreshCw size={14} color={colors.text.primary} style={refreshing ? { opacity: 0.5 } : undefined} />
                <Text style={styles.refreshBtnText}>{refreshing ? "Actualizando…" : "Refrescar"}</Text>
              </TouchableOpacity>
            </View>
            {role !== "cliente" && <DashboardNotifications onNavigate={navigateToTab} />}
            {/* Iter 60 — GpsSharingCard se auto-renderiza solo si el usuario
                tiene permiso (check interno a /gps/can-share). Para guardias
                ya está en GuardScreen. Esto agrega el toggle para supervisor
                / vendedor / etc. cuando admin los habilita en settings. */}
            {role !== "cliente" && role !== "agente_seguridad" && <GpsSharingCard />}
            {/* DashboardNotifications muestra alertas admin (capacitaciones,
                DAEM, portaciones, pánico). Los clientes solo ven KPIs
                operacionales de sus servicios — sin banners admin. */}
            {role === "super_admin" && <SuperAdminPanel stats={stats} onNavigate={navigateToTab} />}
            {/* Roles que NO son super_admin usan el dashboard dinámico,
                generado en base a la matriz de Permisos por Rol. */}
            {role !== "super_admin" && role !== "agente_seguridad" && (
              <DynamicDashboard
                stats={stats}
                permisos={permisos}
                role={role}
                onNavigate={navigateToTab}
              />
            )}
          </ScrollView>
        ) : tab === "live" ? (
          <LivePanel initialTab={liveInitialTab} />
        ) : tab === "gps-map" ? (
          <GpsMapPanel />
        ) : tab === "historial-gps" ? (
          <HistorialGpsPanel />
        ) : tab === "panico" ? (
          <PanicAlertsPanel />
        ) : tab === "ejecutivo" ? (
          <ExecutivePanel />
        ) : tab === "horas-trabajadas" ? (
          <HorasTrabajadasPanel />
        ) : tab === "auditoria" ? (
          <AuditPanel />
        ) : tab === "logs-gps" ? (
          <GpsLogsPanel />
        ) : tab === "reportes" ? (
          <ReportsPanel />
        ) : tab === "cap-empleado" ? (
          <CapacitacionesPorEmpleado />
        ) : tab === "empleados" ? (
          <EmpleadosPanel presetFilter={presetFilter} />
        ) : tab === "cargos" ? (
          <CrudPanel resource={RESOURCES.cargos} presetFilter={presetFilter} />
        ) : tab === "roles" ? (
          <RolesManager />
        ) : tab === "permisos" ? (
          <PermisosPanel />
        ) : tab === "db-admin" ? (
          <DbAdminPanel />
        ) : tab === "notif-config" ? (
          <NotificationSettingsPanel />
        ) : tab === "avs_ia" ? (
          <AvsIaPanel />
        ) : RESOURCES[tab] ? (
          <CrudPanel resource={RESOURCES[tab]} presetFilter={presetFilter} />
        ) : (
          <View />
        )}
      </View>
    </View>
  );
}

// ---------------- Header ----------------
function Header({ empresa, user, onLogout }: any) {
  const tenantColor = empresa.color_primario || colors.tactical.telemetry;
  const logoUri = empresa.logo_url || media.logo;
  const router = useRouter();
  const { mode, setMode, isDark } = useTheme();
  const [themeOpen, setThemeOpen] = useState(false);
  const { permisos } = useAuth();
  // Iter 58.3 — Viewport breakpoint para colocar logout en headerLeft en
  // narrow (<560px) y evitar que el wrap del contenedor de acciones lo
  // empuje fuera del viewport visible en móvil.
  const { width: winWidth } = useWindowDimensions();
  const isNarrow = winWidth < 560;
  const canNotifPanic =
    user?.role === "super_admin" || user?.role === "admin_empresa" ||
    permisos?.notif_panico?.view === true;
  // Estado local del toggle de silencio (sincronizado con localStorage).
  const [panicMuted, setPanicMutedState] = useState<boolean>(isPanicNotifMuted());
  // ---- Cuotas del tenant en vivo (X/Y) ----
  // Se oculta en super_admin (no tiene tenant) y se refresca cada 30 s.
  const [limits, setLimits] = useState<null | {
    users: { current: number; limit: number; percent: number; unlimited: boolean };
    gps_live: { current: number; limit: number; percent: number; unlimited: boolean };
  }>(null);
  useEffect(() => {
    if (user?.role === "super_admin") return; // sin tenant, sin contador
    let mounted = true;
    const load = async () => {
      try {
        const res = await api.get<any>("/tenant/limits");
        if (mounted && res.ok && res.data) {
          setLimits(res.data);
        }
      } catch {
        /* silenciar — el polling reintenta */
      }
    };
    load();
    const id = setInterval(load, 30_000);
    return () => { mounted = false; clearInterval(id); };
  }, [user?.role]);
  useEffect(() => {
    if (Platform.OS !== "web") return;
    const onChange = () => setPanicMutedState(isPanicNotifMuted());
    window.addEventListener("sx_panic_notif_change", onChange);
    return () => window.removeEventListener("sx_panic_notif_change", onChange);
  }, []);
  // Color semáforo por consumo de cuota
  const quotaColor = (pct: number, unlimited: boolean) => {
    if (unlimited) return colors.text.muted;
    if (pct >= 100) return colors.tactical.panic;
    if (pct >= 80) return colors.tactical.warning;
    return colors.tactical.safe;
  };
  return (
    <View style={[styles.header, { borderBottomColor: colors.surface.border }]}>
      <View style={styles.headerLeft}>
        <View style={[styles.tenantBadge, { backgroundColor: tenantColor + "20", borderColor: tenantColor }]}>
          <Image source={{ uri: logoUri }} style={{ width: 32, height: 32, borderRadius: 6 }} resizeMode="contain" />
        </View>
        <View style={styles.headerLeftTextWrap}>
          <Text style={styles.headerTenant} numberOfLines={1}>
            {empresa.nombre}
          </Text>
          <Text style={styles.headerRole} numberOfLines={1}>
            {roleLabel(user.role)} · {user.nombre}
          </Text>
        </View>
        {/* Iter 58.3 — Logout SOLO en narrow (<560px): anclado al headerLeft
            para garantizar visibilidad en móvil (admin_empresa con quota pills
            lo empujaba fuera del viewport). En desktop sigue a la derecha. */}
        {isNarrow && (
          <TouchableOpacity
            onPress={onLogout}
            style={[styles.iconBtn, { marginLeft: "auto" }]}
            testID="header-logout-mobile"
            accessibilityLabel="Cerrar sesión"
            hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
          >
            <LogOut size={20} color={colors.text.secondary} />
          </TouchableOpacity>
        )}
      </View>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 4, rowGap: 6, flexShrink: 1, flexWrap: "wrap", justifyContent: "flex-end" }}>
        {/* Iter 48 — Filtro global de tenant activo (SOLO super_admin).
            Aplica a Roles, Clientes, Empleados, Objetivos, Cargos, Turnos y
            demás catálogos. El componente se auto-oculta para otros roles. */}
        <TenantScopeSelector />
        {/* Iter 58 — Campana de notificaciones (feed in-app) */}
        <NotificationBell />
        {/* Contadores de cuota del tenant (X/Y usuarios + X/Y GPS activos) */}
        {user?.role !== "super_admin" && Platform.OS === "web" && (
          <View style={styles.quotaWrap} testID="header-quota">
            <View style={[styles.quotaPill, { borderColor: quotaColor(limits?.users.percent ?? 0, !!limits?.users.unlimited) }]}>
              <Users size={14} color={quotaColor(limits?.users.percent ?? 0, !!limits?.users.unlimited)} />
              <Text
                style={[styles.quotaText, { color: quotaColor(limits?.users.percent ?? 0, !!limits?.users.unlimited) }]}
                testID="quota-users"
              >
                {!limits
                  ? "…"
                  : limits.users.unlimited
                    ? `${limits.users.current}`
                    : `${limits.users.current}/${limits.users.limit}`}
              </Text>
            </View>
            <View style={[styles.quotaPill, { borderColor: quotaColor(limits?.gps_live.percent ?? 0, !!limits?.gps_live.unlimited) }]}>
              <MapPin size={14} color={quotaColor(limits?.gps_live.percent ?? 0, !!limits?.gps_live.unlimited)} />
              <Text
                style={[styles.quotaText, { color: quotaColor(limits?.gps_live.percent ?? 0, !!limits?.gps_live.unlimited) }]}
                testID="quota-gps"
              >
                {!limits
                  ? "…"
                  : limits.gps_live.unlimited
                    ? `${limits.gps_live.current}`
                    : `${limits.gps_live.current}/${limits.gps_live.limit}`}
              </Text>
            </View>
          </View>
        )}
        {canNotifPanic && (
          <TouchableOpacity
            onPress={() => { const m = !panicMuted; setPanicNotifMuted(m); setPanicMutedState(m); }}
            style={styles.iconBtn}
            testID="header-panic-notif-toggle"
          >
            {panicMuted
              ? <BellOff size={20} color={colors.text.muted} />
              : <Bell size={20} color={colors.tactical.panic} />}
          </TouchableOpacity>
        )}
        {Platform.OS === "web" && (
          <TouchableOpacity onPress={() => setThemeOpen(true)} style={styles.iconBtn} testID="header-theme">
            {isDark ? <Moon size={20} color={colors.text.secondary} /> : <Sun size={20} color={colors.text.secondary} />}
          </TouchableOpacity>
        )}
        {Platform.OS === "android" && (
          <TouchableOpacity
            onPress={() => router.push("/gps-diagnostics" as any)}
            style={styles.iconBtn}
            testID="header-gps-diag"
          >
            <Activity size={20} color={colors.text.secondary} />
          </TouchableOpacity>
        )}
        {/* Iter 58.3 — Logout en desktop queda a la derecha extremo.
            En narrow se renderiza desde headerLeft (ver arriba). */}
        {!isNarrow && (
          <TouchableOpacity onPress={onLogout} style={styles.iconBtn} testID="header-logout" accessibilityLabel="Cerrar sesión">
            <LogOut size={20} color={colors.text.secondary} />
          </TouchableOpacity>
        )}
      </View>

      {/* Theme picker modal */}
      <Modal visible={themeOpen} transparent animationType="fade" onRequestClose={() => setThemeOpen(false)}>
        <TouchableOpacity style={styles.themeOverlay} activeOpacity={1} onPress={() => setThemeOpen(false)}>
          <View style={styles.themeCard} onStartShouldSetResponder={() => true}>
            <Text style={styles.themeTitle}>Apariencia</Text>
            <Text style={styles.themeSubtitle}>Elige el tema visual del panel</Text>
            <View style={styles.themeOptions}>
              <TouchableOpacity
                style={[styles.themeOption, !isDark && styles.themeOptionActive]}
                onPress={() => { setMode("light"); setThemeOpen(false); }}
                testID="theme-light"
              >
                <View style={[styles.themeSwatchLight]}>
                  <View style={styles.swatchHeaderLight} />
                  <View style={styles.swatchBodyLight}>
                    <View style={styles.swatchCardLight} />
                    <View style={[styles.swatchCardLight, { width: "45%" }]} />
                  </View>
                </View>
                <View style={styles.themeOptionRow}>
                  <Sun size={14} color={!isDark ? colors.tactical.telemetry : colors.text.secondary} />
                  <Text style={[styles.themeOptionLabel, !isDark && { color: colors.tactical.telemetry }]}>Modo Claro</Text>
                </View>
                {!isDark && <Text style={styles.themeActiveBadge}>ACTIVO</Text>}
              </TouchableOpacity>
              <TouchableOpacity
                style={[styles.themeOption, isDark && styles.themeOptionActive]}
                onPress={() => { setMode("dark"); setThemeOpen(false); }}
                testID="theme-dark"
              >
                <View style={[styles.themeSwatchDark]}>
                  <View style={styles.swatchHeaderDark} />
                  <View style={styles.swatchBodyDark}>
                    <View style={styles.swatchCardDark} />
                    <View style={[styles.swatchCardDark, { width: "45%" }]} />
                  </View>
                </View>
                <View style={styles.themeOptionRow}>
                  <Moon size={14} color={isDark ? colors.tactical.telemetry : colors.text.secondary} />
                  <Text style={[styles.themeOptionLabel, isDark && { color: colors.tactical.telemetry }]}>Modo Oscuro</Text>
                </View>
                {isDark && <Text style={styles.themeActiveBadge}>ACTIVO</Text>}
              </TouchableOpacity>
            </View>
          </View>
        </TouchableOpacity>
      </Modal>
    </View>
  );
}

function roleLabel(r: string) {
  return {
    super_admin: "SUPER ADMIN",
    admin_empresa: "ADMIN EMPRESA",
    supervisor: "SUPERVISOR",
    agente_seguridad: "OFICIAL",
  }[r] || r.toUpperCase();
}

// ---------------- Panels ----------------
function SuperAdminPanel({ stats, onNavigate }: { stats: Record<string, number>; onNavigate?: (key: string) => void }) {
  const v = (k: string) => (stats[k] != null ? String(stats[k]) : "—");
  const go = (k: string) => onNavigate ? () => onNavigate(k) : undefined;
  return (
    <>
      <View style={styles.grid}>
        <StatCard icon={Building2} label="Empresas activas" value={v("empresas_activas")} color={colors.tactical.telemetry} testID="stat-empresas" onPress={go("empresas")} />
        <StatCard icon={Users} label="Usuarios totales" value={v("usuarios_totales")} color={colors.tactical.safe} testID="stat-usuarios" onPress={go("empleados")} />
        <StatCard icon={Activity} label="GPS activos" value={v("gps_activos")} color={colors.tactical.warning} testID="stat-gps" onPress={go("gps-map")} />
      </View>

      <SectionTitle title="Operación consolidada" subtitle="Indicadores agregados de todos los tenants" />
      <View style={styles.grid}>
        <StatCard icon={UserCircle2} label="Empleados" value={v("empleados")} color={colors.tactical.safe} testID="stat-empleados" onPress={go("empleados")} />
        <StatCard icon={Users} label="Oficiales activos" value={v("oficiales_activos")} color={colors.tactical.telemetry} testID="stat-oficiales" onPress={go("empleados")} />
        <StatCard icon={Building2} label="Clientes" value={v("clientes")} color={colors.tactical.telemetry} testID="stat-clientes" onPress={go("clientes")} />
        <StatCard icon={MapPin} label="Objetivos" value={v("objetivos")} color={colors.tactical.safe} testID="stat-objetivos" onPress={go("objetivos")} />
        <StatCard icon={MapPin} label="Puestos" value={v("puestos")} color={colors.tactical.warning} testID="stat-puestos" onPress={go("puestos")} />
        <StatCard icon={ListTodo} label="Asignaciones hoy" value={v("asignaciones_hoy")} color={colors.tactical.safe} testID="stat-asignaciones" onPress={go("asignaciones")} />
        <StatCard icon={Crosshair} label="Armas asignadas" value={v("armas_asignadas")} color={colors.tactical.warning} testID="stat-armas" onPress={go("armas")} />
        <StatCard icon={Truck} label="Traslados activos" value={v("traslados_activos")} color={colors.tactical.telemetry} testID="stat-traslados" onPress={go("traslados")} />
        <StatCard icon={ClipboardList} label="Bitácora hoy" value={v("bitacora_hoy")} color={colors.text.secondary} testID="stat-bitacora" onPress={go("live")} />
        <StatCard icon={ClipboardList} label="Rondines hoy" value={v("rondines_hoy")} color={colors.tactical.warning} testID="stat-rondines" onPress={go("live-rondines")} />
        <StatCard icon={AlertTriangle} label="Incidencias total" value={v("incidencias_total")} color={colors.tactical.panic} testID="stat-incidencias" onPress={go("live-incidencias")} />
        <StatCard icon={GraduationCap} label="Capacitaciones" value={v("capacitaciones")} color={colors.tactical.telemetry} testID="stat-capacitaciones" onPress={go("capacitaciones")} />
      </View>
    </>
  );
}

/**
 * DynamicDashboard — panel único basado en la matriz de permisos.
 *
 * Reemplaza AdminPanel + SupervisorPanel + ClientePanel.
 * SuperAdminPanel se mantiene aparte porque incluye KPIs cross-tenant
 * que NO están en la matriz por-empresa (ej. "Empresas activas").
 *
 * Cada KPI declara su `resource` (clave del catálogo de permisos) y se
 * muestra sólo si `user.permisos[resource].view === true`.
 *
 * Para agregar un KPI nuevo: añadir una entrada a KPI_CATALOG.
 * Para esconder/mostrarlo a un rol: cambiar la matriz desde el panel
 * "Permisos" (los cambios aplican al próximo login del usuario).
 */
type KpiSpec = {
  key: string;          // clave en stats
  resource: string;     // clave en el catálogo de permisos (RESOURCE_CATALOG backend)
  label: string;
  icon: any;
  color: string;
  target: string;       // tab al que navega al hacer click
  preset?: string;      // filtro opcional para EmpleadosPanel u otros
};

const KPI_CATALOG: KpiSpec[] = [
  { key: "objetivos",                 resource: "objetivos",    label: "Objetivos",                 icon: MapPin,          color: colors.tactical.telemetry, target: "objetivos" },
  { key: "puestos",                   resource: "puestos",      label: "Puestos",                   icon: MapPin,          color: colors.tactical.warning,   target: "puestos" },
  { key: "puestos_sin_asignacion_hoy",resource: "puestos",      label: "Puestos sin asignación hoy",icon: AlertTriangle,   color: colors.tactical.panic,     target: "puestos" },
  { key: "empleados",                 resource: "empleados",    label: "Empleados",                 icon: UserCircle2,     color: colors.tactical.safe,      target: "empleados" },
  { key: "oficiales_activos",         resource: "empleados",    label: "Oficiales activos",         icon: Users,           color: colors.tactical.safe,      target: "empleados", preset: "oficiales_activos" },
  { key: "asignaciones_hoy",          resource: "asignaciones", label: "Asignaciones hoy",          icon: ListTodo,        color: colors.tactical.safe,      target: "asignaciones" },
  { key: "bitacora_hoy",              resource: "bitacora",     label: "Bitácora hoy",              icon: ClipboardList,   color: colors.text.secondary,     target: "live" },
  { key: "rondines_hoy",              resource: "bitacora",     label: "Rondines hoy",              icon: ClipboardList,   color: colors.tactical.warning,   target: "live-rondines" },
  { key: "incidencias_total",         resource: "incidencias",  label: "Incidencias",               icon: AlertTriangle,   color: colors.tactical.panic,     target: "live-incidencias" },
  { key: "traslados_activos",         resource: "traslados",    label: "Traslados activos",         icon: Truck,           color: colors.tactical.telemetry, target: "traslados" },
  { key: "armas_asignadas",           resource: "armas",        label: "Armas asignadas",           icon: Crosshair,       color: colors.tactical.warning,   target: "armas", preset: "armas_asignadas" },
  { key: "gps_activos",               resource: "gps-map",      label: "GPS activos",               icon: Activity,        color: colors.tactical.telemetry, target: "gps-map" },
  { key: "capacitaciones",            resource: "capacitaciones",label:"Capacitaciones",            icon: GraduationCap,   color: colors.tactical.warning,   target: "capacitaciones" },
  { key: "clientes",                  resource: "clientes",     label: "Clientes",                  icon: Building2,       color: colors.tactical.telemetry, target: "clientes" },
  // RRHH / catálogos
  { key: "cargos",                    resource: "cargos",       label: "Cargos",                    icon: Briefcase,       color: colors.tactical.telemetry, target: "cargos" },
  { key: "turnos",                    resource: "turnos",       label: "Turnos",                    icon: Clock,           color: colors.tactical.warning,   target: "turnos" },
  { key: "vendedores",                resource: "vendedores",   label: "Vendedores",                icon: UserCircle2,     color: colors.tactical.safe,      target: "vendedores" },
];

function DynamicDashboard({
  stats,
  permisos,
  role,
  onNavigate,
}: {
  stats: Record<string, number>;
  permisos: any;
  role: string;
  onNavigate?: (key: string) => void;
}) {
  const v = (k: string) => (stats[k] != null ? String(stats[k]) : "—");
  const go = (k: string, preset?: string) =>
    onNavigate ? () => onNavigate(preset ? `${k}::${preset}` : k) : undefined;
  // admin_empresa y super_admin tienen bypass (todos los KPIs visibles).
  const isBypass = role === "super_admin" || role === "admin_empresa";
  const visible = KPI_CATALOG.filter(kpi => {
    if (isBypass) return true;
    return permisos?.[kpi.resource]?.view === true;
  });
  const isCliente = role === "cliente";
  return (
    <>
      {isCliente && (
        <SectionTitle
          title="Operación de tu empresa"
          subtitle="Indicadores filtrados a tus objetivos y servicios"
        />
      )}
      <View style={styles.grid}>
        {visible.map(kpi => (
          <StatCard
            key={kpi.key}
            icon={kpi.icon}
            label={kpi.label}
            value={v(kpi.key)}
            color={kpi.color}
            testID={`stat-${kpi.key}`}
            onPress={go(kpi.target, kpi.preset)}
          />
        ))}
      </View>
    </>
  );
}

function GuardPanel() {
  const onPanic = () => {
    Alert.alert("Botón de Pánico", "Funcionalidad completa disponible en Fase 5 (GPS + alertas push).");
  };
  return (
    <>
      <SectionTitle title="Centro de Operaciones" subtitle="Bienvenido a su turno" />

      {/* PANIC BUTTON */}
      <TouchableOpacity
        style={styles.panicBtn}
        onPress={onPanic}
        activeOpacity={0.85}
        testID="panic-button"
      >
        <Siren size={48} color={colors.text.primary} strokeWidth={2} />
        <Text style={styles.panicText}>PÁNICO</Text>
        <Text style={styles.panicSubtext}>Mantenga 3 segundos para alertar</Text>
      </TouchableOpacity>

      <View style={styles.grid}>
        <ActionCard icon={ClipboardList} label="Bitácora" testID="action-bitacora" />
        <ActionCard icon={QrCode} label="Rondines QR" testID="action-rondines" />
        <ActionCard icon={Camera} label="Evidencias" testID="action-evidencias" />
        <ActionCard icon={Mic} label="Reportar voz" testID="action-voz" />
      </View>

      <ComingSoon
        title="Próximamente (Fase 3-5)"
        items={[
          "Marcar asistencia / fichaje",
          "Bitácora con transcripción de voz",
          "Escaneo QR de rondines",
          "Botón de pánico con GPS",
          "Compartir ubicación en segundo plano",
        ]}
      />
    </>
  );
}

// ---------------- Sub-components ----------------
function SectionTitle({ title, subtitle }: { title: string; subtitle: string }) {
  return (
    <View style={styles.sectionTitle}>
      <Text style={styles.sectionTitleText}>{title}</Text>
      <Text style={styles.sectionSubtitle}>{subtitle}</Text>
    </View>
  );
}

function StatCard({ icon: Icon, label, value, color, testID, onPress }: any) {
  const content = (
    <>
      <View style={[styles.statIconBox, { backgroundColor: color + "20", borderColor: color }]}>
        <Icon size={20} color={color} strokeWidth={2} />
      </View>
      <Text style={styles.statValue}>{value}</Text>
      <Text style={styles.statLabel}>{label}</Text>
    </>
  );
  if (onPress) {
    return (
      <TouchableOpacity style={styles.statCard} testID={testID} onPress={onPress} activeOpacity={0.7}>
        {content}
      </TouchableOpacity>
    );
  }
  return (
    <View style={styles.statCard} testID={testID}>
      {content}
    </View>
  );
}

function ActionCard({ icon: Icon, label, testID }: any) {
  return (
    <TouchableOpacity style={styles.actionCard} testID={testID} activeOpacity={0.7}>
      <Icon size={28} color={colors.tactical.telemetry} strokeWidth={1.8} />
      <Text style={styles.actionLabel}>{label}</Text>
    </TouchableOpacity>
  );
}

function ComingSoon({ title, items }: { title: string; items: string[] }) {
  return (
    <View style={styles.comingSoon} testID="coming-soon-panel">
      <Text style={styles.csTitle}>{title}</Text>
      {items.map((it, i) => (
        <Text key={i} style={styles.csItem}>
          · {it}
        </Text>
      ))}
    </View>
  );
}

// ---------------- Styles ----------------
const makeStyles = (c: typeof colors) => StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.bg.obsidian },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
    borderBottomWidth: 1,
    // Iter 54.2 — Permitir envolver el header en narrow (< ~500px web).
    // Sin esto, los quota pills del tenant admin se montaban sobre el
    // nombre de la empresa en móvil.
    flexWrap: "wrap",
    rowGap: spacing.sm,
  },
  headerLeft: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
    // Ancho mínimo generoso evita que el nombre del tenant quede en "U..."
    // y permite que el header envuelva a 2 filas en narrow (<480px) en
    // vez de superponer los quota pills sobre el texto.
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: 200,
    minWidth: 180,
  },
  headerLeftTextWrap: {
    flex: 1,
    minWidth: 0,
  },
  tenantBadge: {
    width: 44,
    height: 44,
    borderRadius: radius.md,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  headerTenant: { ...typography.h3, color: colors.text.primary },
  headerRole: { ...typography.small, color: colors.text.muted, letterSpacing: 0.5 },
  iconBtn: { padding: spacing.sm },
  quotaWrap: { flexDirection: "row", alignItems: "center", gap: 6, marginRight: 4 },
  quotaPill: {
    flexDirection: "row", alignItems: "center", gap: 4,
    paddingHorizontal: 8, paddingVertical: 4,
    borderRadius: 999, borderWidth: 1, backgroundColor: "transparent",
  },
  quotaText: { ...typography.small, fontWeight: "700", fontVariant: ["tabular-nums"] },
  content: { padding: spacing.md, gap: spacing.sm, maxWidth: 1200, alignSelf: "center", width: "100%" },
  topRow: { flexDirection: "row", alignItems: "center", gap: spacing.sm, marginBottom: -4 },
  adminHeaderRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: spacing.sm,
    paddingTop: spacing.sm,
    paddingBottom: spacing.xs,
  },
  adminHeaderTitle: {
    color: colors.text.primary,
    fontSize: 18,
    fontWeight: "800",
    letterSpacing: 0.3,
    textAlign: "center",
  },
  adminHeaderSpacer: {
    width: 110,
  },
  refreshBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 12,
    paddingVertical: 8,
    backgroundColor: colors.surface.card,
    borderWidth: 1,
    borderColor: colors.surface.border,
    borderRadius: radius.md,
    flexShrink: 0,
  },
  refreshBtnText: { color: colors.text.primary, fontSize: 12, fontWeight: "700", letterSpacing: 0.3 },
  sectionTitle: { marginBottom: spacing.sm },
  sectionTitleText: { ...typography.h2, color: colors.text.primary },
  sectionSubtitle: { ...typography.small, color: colors.text.secondary, marginTop: 2 },
  grid: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: spacing.sm,
    marginVertical: spacing.xs,
  },
  statCard: {
    flexGrow: 1,
    flexBasis: isWeb ? "23%" : "47%",
    minWidth: 140,
    backgroundColor: colors.surface.card,
    borderWidth: 1,
    borderColor: colors.surface.border,
    borderRadius: radius.md,
    paddingHorizontal: spacing.md,
    paddingVertical: 14,
    gap: 4,
  },
  statIconBox: {
    width: 36,
    height: 36,
    borderRadius: radius.sm,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  statValue: { color: colors.text.primary, fontSize: 24, fontWeight: "800", marginTop: 4 },
  statLabel: { color: colors.text.muted, fontSize: 12 },
  actionCard: {
    flexGrow: 1,
    flexBasis: "47%",
    minWidth: 140,
    minHeight: 100,
    backgroundColor: colors.surface.card,
    borderWidth: 1,
    borderColor: colors.surface.border,
    borderRadius: radius.md,
    padding: spacing.md,
    alignItems: "center",
    justifyContent: "center",
    gap: spacing.sm,
  },
  actionLabel: { color: colors.text.primary, fontSize: 14, fontWeight: "600" },
  panicBtn: {
    backgroundColor: colors.tactical.panic,
    borderRadius: radius.lg,
    paddingVertical: spacing.xl,
    alignItems: "center",
    justifyContent: "center",
    gap: spacing.xs,
    marginVertical: spacing.md,
    shadowColor: colors.tactical.panic,
    shadowOpacity: 0.4,
    shadowRadius: 12,
    shadowOffset: { width: 0, height: 4 },
    elevation: 8,
    minHeight: 160,
  },
  panicText: { color: colors.text.primary, fontSize: 28, fontWeight: "800", letterSpacing: 4 },
  panicSubtext: { color: "rgba(255,255,255,0.85)", fontSize: 12, letterSpacing: 1 },
  comingSoon: {
    backgroundColor: colors.surface.card,
    borderWidth: 1,
    borderColor: colors.surface.border,
    borderRadius: radius.md,
    padding: spacing.md,
    marginTop: spacing.md,
  },
  csTitle: { color: colors.text.primary, fontSize: 14, fontWeight: "700", marginBottom: spacing.sm },
  csItem: { color: colors.text.secondary, fontSize: 13, lineHeight: 22 },
  blockBox: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    padding: spacing.xl,
    gap: spacing.md,
  },
  blockTitle: { ...typography.h2, color: colors.text.primary, textAlign: "center" },
  blockText: { ...typography.body, color: colors.text.secondary, textAlign: "center", maxWidth: 400 },
  logoutBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
    backgroundColor: colors.surface.card,
    borderWidth: 1,
    borderColor: colors.surface.border,
    borderRadius: radius.md,
    marginTop: spacing.md,
  },
  logoutText: { color: colors.text.primary, fontSize: 14, fontWeight: "600" },
  tabsBar: {
    maxHeight: 52,
    borderBottomWidth: 1,
    borderBottomColor: colors.surface.border,
    backgroundColor: colors.bg.charcoal,
  },
  tabsContent: { paddingHorizontal: spacing.md, paddingRight: spacing.xl, gap: spacing.xs, alignItems: "center" },
  groupBar: {
    flexDirection: "row",
    paddingHorizontal: spacing.md,
    paddingTop: spacing.sm,
    paddingBottom: spacing.sm,
    gap: spacing.xs,
    backgroundColor: colors.bg.obsidian,
    borderBottomWidth: 1,
    borderBottomColor: colors.surface.border,
    flexWrap: "wrap",
  },
  groupBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.surface.border,
    backgroundColor: colors.surface.card,
  },
  groupBtnActive: {
    backgroundColor: colors.tactical.telemetry + "20",
    borderColor: colors.tactical.telemetry,
  },
  groupText: { color: colors.text.secondary, fontSize: 13, fontWeight: "700", letterSpacing: 0.3 },
  groupTextActive: { color: colors.tactical.telemetry, fontWeight: "800" },
  tabBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderRadius: radius.sm,
    height: 40,
  },
  tabBtnActive: {
    backgroundColor: colors.tactical.telemetry,
    borderWidth: 1,
    borderColor: colors.tactical.telemetry,
  },
  tabText: { color: colors.text.secondary, fontSize: 13, fontWeight: "600" },
  tabTextActive: { color: colors.bg.obsidian, fontWeight: "800" },
  // ---- Theme picker modal ----
  themeOverlay: {
    flex: 1, backgroundColor: "rgba(0,0,0,0.55)",
    alignItems: "flex-end", justifyContent: "flex-start",
    paddingTop: 70, paddingRight: 14,
  },
  themeCard: {
    width: 360, maxWidth: "94%",
    backgroundColor: colors.surface.card,
    borderWidth: 1, borderColor: colors.surface.border,
    borderRadius: radius.lg, padding: spacing.lg,
    shadowColor: "#000", shadowOpacity: 0.18, shadowRadius: 12, shadowOffset: { width: 0, height: 8 },
  },
  themeTitle: { color: colors.text.primary, fontSize: 16, fontWeight: "800" },
  themeSubtitle: { color: colors.text.muted, fontSize: 12, marginTop: 2, marginBottom: spacing.md },
  themeOptions: { flexDirection: "row", gap: spacing.sm },
  themeOption: {
    flex: 1, padding: spacing.sm, borderRadius: radius.md,
    borderWidth: 1.5, borderColor: colors.surface.border,
    backgroundColor: colors.bg.charcoal,
    alignItems: "stretch",
  },
  themeOptionActive: { borderColor: colors.tactical.telemetry, backgroundColor: colors.tactical.telemetry + "10" },
  themeOptionRow: { flexDirection: "row", alignItems: "center", gap: 6, marginTop: spacing.sm },
  themeOptionLabel: { color: colors.text.primary, fontSize: 13, fontWeight: "700" },
  themeActiveBadge: { color: colors.tactical.telemetry, fontSize: 10, fontWeight: "800", letterSpacing: 1, marginTop: 4 },
  // Light swatch
  themeSwatchLight: { height: 78, borderRadius: 6, overflow: "hidden", borderWidth: 1, borderColor: "#E2E8F0", backgroundColor: "#F1F5F9" },
  swatchHeaderLight: { height: 18, backgroundColor: "#FFFFFF", borderBottomWidth: 1, borderBottomColor: "#E2E8F0" },
  swatchBodyLight: { flex: 1, padding: 6, gap: 4 },
  swatchCardLight: { height: 12, borderRadius: 3, backgroundColor: "#FFFFFF", borderWidth: 1, borderColor: "#E2E8F0" },
  // Dark swatch
  themeSwatchDark: { height: 78, borderRadius: 6, overflow: "hidden", borderWidth: 1, borderColor: "#272730", backgroundColor: "#050505" },
  swatchHeaderDark: { height: 18, backgroundColor: "#0F0F13", borderBottomWidth: 1, borderBottomColor: "#272730" },
  swatchBodyDark: { flex: 1, padding: 6, gap: 4 },
  swatchCardDark: { height: 12, borderRadius: 3, backgroundColor: "#121215", borderWidth: 1, borderColor: "#272730" },
});

// Themed styles: auto-rebuilt on theme change via shared registry.
const styles: any = createThemedStyles(() => makeStyles(colors));
