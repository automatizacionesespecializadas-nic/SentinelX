/**
 * Iter 78 (follow-up) — AVS IA panel (JT/T 808-2013).
 *
 * Panel aislado del core de SentinelX. Muestra:
 *   • Estado del servidor TCP (puerto 6015) y cuántos terminales están
 *     online en este momento.
 *   • Lista de terminales registrados (histórico desde Mongo) con
 *     indicador de ONLINE / OFFLINE según si el writer TCP sigue activo.
 *   • Alertas IA/ADAS/DMS/FR generadas por los eventos 0x0200 con
 *     `alarm_flag != 0` → visibles aquí y escalables al Centro de
 *     Monitoreo (igual flujo que pánico).
 *   • Botón para pedir ping de ZLMediaKit (`/api/test-zlm`).
 *   • Por cada terminal online: botón "Iniciar streaming" que envía
 *     0x9101 al terminal con host/puerto de ZLM.
 *
 * NO modifica ningún endpoint, panel ni estado del core. Toda la data
 * vive en collections dedicadas: `telemetry`, `avs_ia_terminals`,
 * `avs_ia_alertas`.
 */
import React, { useCallback, useEffect, useState } from "react";
import {
  View,
  Text,
  ScrollView,
  TouchableOpacity,
  TextInput,
  ActivityIndicator,
  StyleSheet,
  Alert,
  Platform,
  Linking,
} from "react-native";
import { Camera, Wifi, WifiOff, Play, AlertTriangle, RefreshCw, CheckCircle2, XCircle, Trash2, Power, Pencil } from "lucide-react-native";
import { colors, spacing, radius, typography } from "@/src/theme";
import { getBaseUrl, TOKEN_KEY } from "@/src/api/client";
import { storage } from "@/src/utils/storage";
import { useAuth } from "@/src/context/AuthContext";
import { useRouter } from "expo-router";
import SearchableRefSelect from "@/src/components/crud/SearchableRefSelect";
import { getAvsIaEventChannel, getAvsIaTerminalSuffix } from "@/src/components/AvsIaAlertNotifier";

// CRÍTICO: reutilizamos el resolver centralizado del api/client.ts.
// Antes esto usaba `Constants.expoConfig.extra.EXPO_BACKEND_URL` o
// `process.env.EXPO_BACKEND_URL` — ambas variables NO EXISTEN (la real
// es `EXPO_PUBLIC_BACKEND_URL`), lo que dejaba BACKEND_URL vacío y los
// `fetch("/api/avs-ia/...")` se resolvían contra el dominio actual del
// frontend. Railway (static web) devolvía el index.html con status 200
// + content-type text/html, y por eso los botones daban "no-JSON".
const BACKEND_URL = getBaseUrl() || "";

// Log temprano: si BACKEND_URL está vacío, los botones no funcionarán
// porque fetch("/api/...") resolverá contra el propio frontend.
console.log("[AvsIaPanel] BACKEND_URL =", BACKEND_URL || "(EMPTY → fetch será relativo!)");

interface Terminal {
  terminal_id: string;
  dvr_id?: string | null;
  last_register_at?: string | null;
  last_seen_at?: string | null;
  last_peer?: string | null;
  online: boolean;
  alias?: string | null;
  model?: string | null;
  manufacturer?: string | null;
  firmware_version?: string | null;
  iccid?: string | null;
  vehicle_plate?: string | null;
  vin?: string | null;
  driver_id?: string | null;
  driver_name?: string | null;
  driver_code?: string | null;
  active_iccid?: string | null;
  active_terminal_id?: string | null;
  active_sim_display_id?: string | null;
  sim_display_id?: string | null;
  sim_count?: number;
  sim_terminals?: Array<{
    terminal_id: string;
    iccid?: string | null;
    sim_display_id?: string | null;
    is_current?: boolean;
    online?: boolean;
    last_seen_at?: string | null;
  }>;
  enabled?: boolean;
  deleted_at?: string | null;
}

interface AvsIaAlert {
  id?: string;  // Iter 78 (follow-up) — id string del ObjectId para cerrar.
  terminal_id: string;
  alarm_flag?: number | null;        // solo presente si vino de 0x0200
  lat?: number | null;
  lon?: number | null;
  speed_kmh?: number | null;
  device_time?: string | null;
  received_at: string;
  estado: string;
  hits?: number;
  // Campos propios de alertas 0x0B12 (DMS/ADAS/FR/BSD)
  source?: string;                   // ej. "jt808_0x0B12"
  alarm_id?: number | null;
  alarm_state?: number | null;       // 0=inicio, 1=en curso, 2=fin
  event_status?: string | null;
  alarm_type?: number | null;        // 1=DMS 2=ADAS 3=FR 4=BSD 5=panel
  alarm_type_label?: string | null;  // nombre legible del evento
  notification_title?: string | null;
  event_category?: string | null;
  event_code?: string | null;       // código JT808/TLV original decodificado
  alarm_level?: number | null;       // 1=baja 2=media 3=alta
  raw_hex?: string | null;
  evidence_status?: "pending" | "uploaded" | "failed" | null;
  evidence_content_type?: string | null;
  photo_key?: string | null;
  video_status?: string | null;
  video_transfer_bytes?: number | null;
  video_transfer_total_bytes?: number | null;
  video_completo_key?: string | null;
  video_antes_key?: string | null;
  video_despues_key?: string | null;
  video_requested_at?: string | null;
  video_query_requested_at?: string | null;
  video_resource_query_at?: string | null;
}

interface StatusRes {
  tcp_server_up: boolean;
  active_terminals: string[];
  count: number;
  mode?: "monolithic" | "distributed";
  standalone_last_seen_sec_ago?: number;
}

async function apiGet<T>(path: string, token: string | null): Promise<T> {
  const url = `${BACKEND_URL}${path}`;
  let r: Response;
  try {
    r = await fetch(url, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
  } catch (netErr: any) {
    throw new Error(`NET_FAIL: ${netErr?.message || String(netErr)}`);
  }
  const text = await r.text();
  const ctype = r.headers.get("content-type") || "?";
  if (!r.ok) {
    const snippet = text.trim().startsWith("<")
      ? `HTTP ${r.status} ${r.statusText || ""} (${ctype})`.trim()
      : `HTTP ${r.status}: ${text.slice(0, 200)}`;
    throw new Error(snippet);
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    // Si llegamos acá, status=2xx pero body no es JSON. Reportamos los
    // primeros bytes para poder diagnosticar: HTML del ingress? vacío?
    const preview = (text || "").slice(0, 160).replace(/\s+/g, " ");
    throw new Error(
      `HTTP ${r.status} no-JSON ctype=${ctype} body[${(text || "").length}b]="${preview}"`,
    );
  }
}

async function apiPut<T>(path: string, token: string | null, body: any): Promise<T> {
  const r = await fetch(`${BACKEND_URL}${path}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
  const text = await r.text();
  if (!r.ok) {
    let detail = text;
    try { const parsed = JSON.parse(text); detail = parsed.detail || parsed.message || text; } catch {}
    throw new Error(`HTTP ${r.status}: ${detail.slice(0, 240)}`);
  }
  try { return JSON.parse(text) as T; } catch { throw new Error("El servidor respondió con un formato no válido."); }
}

async function apiPatch<T>(path: string, token: string | null, body: any): Promise<T> {
  const r = await fetch(`${BACKEND_URL}${path}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
  const text = await r.text();
  if (!r.ok) {
    let detail = text;
    try { const parsed = JSON.parse(text); detail = parsed.detail || parsed.message || text; } catch {}
    throw new Error(`HTTP ${r.status}: ${detail.slice(0, 240)}`);
  }
  return JSON.parse(text) as T;
}

async function apiDelete<T>(path: string, token: string | null): Promise<T> {
  const r = await fetch(`${BACKEND_URL}${path}`, {
    method: "DELETE",
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  const text = await r.text();
  if (!r.ok) {
    let detail = text;
    try { const parsed = JSON.parse(text); detail = parsed.detail || parsed.message || text; } catch {}
    throw new Error(`HTTP ${r.status}: ${detail.slice(0, 240)}`);
  }
  return JSON.parse(text) as T;
}

async function apiPost<T>(path: string, token: string | null, body: any): Promise<T> {
  let r: Response;
  try {
    r = await fetch(`${BACKEND_URL}${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(body),
    });
  } catch (netErr: any) {
    throw new Error(`NET_FAIL: ${netErr?.message || String(netErr)}`);
  }
  const text = await r.text();
  const ctype = r.headers.get("content-type") || "?";
  if (!r.ok) {
    const snippet = text.trim().startsWith("<")
      ? `HTTP ${r.status} ${r.statusText || ""} (${ctype})`.trim()
      : `HTTP ${r.status}: ${text.slice(0, 200)}`;
    throw new Error(snippet);
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    const preview = (text || "").slice(0, 160).replace(/\s+/g, " ");
    throw new Error(
      `HTTP ${r.status} no-JSON ctype=${ctype} body[${(text || "").length}b]="${preview}"`,
    );
  }
}

async function getToken(): Promise<string | null> {
  try {
    // CRÍTICO: AuthContext guarda el token con storage.secureSet (cifrado
    // con una clave simétrica + padding). Si leyéramos con
    // AsyncStorage.getItem obtendríamos el CIPHERTEXT en base64 → el
    // backend intenta decodificar el JWT y falla con
    // "Invalid crypto padding". Debemos usar el MISMO helper secureGet
    // que AuthContext para que la cadena se descifre correctamente.
    const t = await storage.secureGet<string>(TOKEN_KEY, "");
    return t || null;
  } catch {
    return null;
  }
}

// Icono + color + etiqueta legible según el tipo de alerta.
// Soporta tanto alertas 0x0200 (GPS con bit de alarma) como 0x0B12
// (DMS/ADAS/FR/BSD/panel ocupación de Streamax).
function _alarmTypeInfo(a: AvsIaAlert): { icon: string; label: string; color: string } {
  // El backend ya entrega la etiqueta decodificada del evento. Priorizarla
  // evita que este panel reemplace "Fatiga"/"Conductor ausente" por una
  // categoría numérica antigua como "Panel · ocupación".
  if (a?.alarm_type_label && !["desconocida", "unknown"].includes(a.alarm_type_label.trim().toLowerCase())) {
    const label = a.alarm_type_label.trim();
    const lower = label.toLowerCase();
    if (lower.includes("fatiga") || lower.includes("bostezo") || lower.includes("somnolencia")) {
      return { icon: "😴", label, color: "#F59E0B" };
    }
    if (lower.includes("conductor ausente") || lower.includes("sin conductor")) {
      return { icon: "👤", label: "Conductor ausente", color: "#EF4444" };
    }
    if (lower.includes("cintur") || lower.includes("seatbelt")) {
      return { icon: "🦺", label: "Cinturón de seguridad", color: "#EF4444" };
    }
    return { icon: "🤖", label, color: "#EF4444" };
  }
  // 0x0B12 — Streamax custom AI
  if (a?.source === "jt808_0x0B12" || typeof a?.alarm_type === "number") {
    switch (a?.alarm_type) {
      case 0x01: return { icon: "😴", label: "DMS · fatiga/distracción", color: "#F59E0B" };
      case 0x02: return { icon: "⚠️", label: "ADAS · colisión/carril", color: "#EF4444" };
      case 0x03: return { icon: "👤", label: "Reconocimiento facial",   color: "#3B82F6" };
      case 0x04: return { icon: "🚫", label: "BSD · punto ciego",       color: "#8B5CF6" };
      case 0x05: return { icon: "👤", label: "Conductor ausente",       color: "#EF4444" };
      case 0x64: return { icon: "😴", label: "DMS extendido",           color: "#F59E0B" };
      case 0x65: return { icon: "⚠️", label: "ADAS extendido",          color: "#EF4444" };
      default:
        return {
          icon: "🤖",
          label: a?.alarm_type_label || `Alerta IA tipo 0x${(a?.alarm_type ?? 0).toString(16).toUpperCase()}`,
          color: "#EF4444",
        };
    }
  }
  // 0x0200 — GPS con alarm_flag
  if (typeof a?.alarm_flag === "number" && a.alarm_flag !== 0) {
    return {
      icon: "📍",
      label: `GPS · alarma 0x${a.alarm_flag.toString(16).padStart(8, "0").toUpperCase()}`,
      color: "#EF4444",
    };
  }
  return { icon: "🔔", label: "Alerta", color: "#6B7280" };
}

export function AvsIaPanel() {
  const [status, setStatus] = useState<StatusRes | null>(null);
  const [terminals, setTerminals] = useState<Terminal[]>([]);
  const [alerts, setAlerts] = useState<AvsIaAlert[]>([]);
  const [alertDateFrom, setAlertDateFrom] = useState("");
  const [alertDateTo, setAlertDateTo] = useState("");
  const [alertPlateFilter, setAlertPlateFilter] = useState("");
  const [alertDriverFilter, setAlertDriverFilter] = useState("");
  const [alertTotalCount, setAlertTotalCount] = useState(0);
  const [appliedAlertFilters, setAppliedAlertFilters] = useState({ fecha_desde: "", fecha_hasta: "", placa: "", conductor: "" });
  const [loading, setLoading] = useState(false);
  const [zlmResult, setZlmResult] = useState<string | null>(null);
  // Panel de debug visible IN-SITU — en lugar de depender de Alert.alert
  // (que en React Native Web dentro de iframe puede estar bloqueado).
  const [dbgLines, setDbgLines] = useState<string[]>([]);
  const [expandedAlertId, setExpandedAlertId] = useState<string | null>(null);
  const [videoRequestBusyId, setVideoRequestBusyId] = useState<string | null>(null);
  const [videoConfirmBusyId, setVideoConfirmBusyId] = useState<string | null>(null);
  const [cfgGenOpen, setCfgGenOpen] = useState(false);
  const [renameFor, setRenameFor] = useState<string | null>(null);
  const [editDvrValues, setEditDvrValues] = useState({ alias: "", vehicle_plate: "", vin: "", driver_id: "" });
  const [drivers, setDrivers] = useState<any[]>([]);
  const [clients, setClients] = useState<any[]>([]);
  const [dvrActionBusy, setDvrActionBusy] = useState<string | null>(null);
  const [deleteConfirmFor, setDeleteConfirmFor] = useState<string | null>(null);
  const [expandedCam, setExpandedCam] = useState<string | null>(null);
  const [mergeMode, setMergeMode] = useState<{ obsolete: string } | null>(null);
  const [variantIdx, setVariantIdx] = useState(0);
  const [dvrLinkOpen, setDvrLinkOpen] = useState(false);
  const [dvrIdInput, setDvrIdInput] = useState("");
  const [dvrNameInput, setDvrNameInput] = useState("");
  const [dvrPlateInput, setDvrPlateInput] = useState("");
  const [dvrVinInput, setDvrVinInput] = useState("");
  const [dvrDriverIdInput, setDvrDriverIdInput] = useState("");
  const [existingDvrIdInput, setExistingDvrIdInput] = useState("");
  const [dvrLinking, setDvrLinking] = useState(false);
  const [dvrLinkMessage, setDvrLinkMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [dvrResolvedTerminal, setDvrResolvedTerminal] = useState<any>(null);
  const [dvrValidating, setDvrValidating] = useState(false);

  // Tenant timezone — toda hora que se muestra al usuario tiene que ir
  // en la TZ configurada en Empresa (no en la del navegador). Si la
  // empresa no tiene TZ configurada, caemos a la del browser.
  const { empresa } = useAuth();
  const tenantTz = empresa?.timezone || null;
  const tenantToday = (tz: string | null) => {
    const parts = new Intl.DateTimeFormat("en-CA", { timeZone: tz || undefined, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date());
    const pick = (type: string) => parts.find((p) => p.type === type)?.value || "";
    return `${pick("year")}-${pick("month")}-${pick("day")}`;
  };
  useEffect(() => {
    const today = tenantToday(tenantTz);
    setAlertDateFrom(today);
    setAlertDateTo(today);
    setAppliedAlertFilters({ fecha_desde: today, fecha_hasta: today, placa: "", conductor: "" });
  }, [tenantTz]);
  const fmtDateTime = useCallback(
    (iso: string | null | undefined) => {
      if (!iso) return "";
      try {
        const d = new Date(iso);
        if (isNaN(d.getTime())) return String(iso);
        return new Intl.DateTimeFormat("es-PA", {
          timeZone: tenantTz || undefined,
          year: "numeric",
          month: "2-digit",
          day: "2-digit",
          hour: "2-digit",
          minute: "2-digit",
          second: "2-digit",
          hour12: false,
        }).format(d);
      } catch {
        return String(iso);
      }
    },
    [tenantTz],
  );
  const pushDbg = useCallback((line: string) => {
    // Hora en TZ del tenant (no del navegador) también en el panel de debug
    const ts = new Intl.DateTimeFormat("es-PA", {
      timeZone: tenantTz || undefined,
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    }).format(new Date());
    setDbgLines((prev) => [`[${ts}] ${line}`, ...prev].slice(0, 30));
  }, [tenantTz]);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const token = await getToken();
      const [s, t, a, d, c] = await Promise.all([
        apiGet<StatusRes>("/api/avs-ia/status", token),
        apiGet<{ terminals: Terminal[] }>("/api/avs-ia/terminals", token),
        apiGet<{ alertas: AvsIaAlert[]; total_count?: number }>(
          `/api/avs-ia/alerts?${[
            "limit=500",
            appliedAlertFilters.fecha_desde ? `fecha_desde=${encodeURIComponent(appliedAlertFilters.fecha_desde)}` : "",
            appliedAlertFilters.fecha_hasta ? `fecha_hasta=${encodeURIComponent(appliedAlertFilters.fecha_hasta)}` : "",
            appliedAlertFilters.placa ? `placa=${encodeURIComponent(appliedAlertFilters.placa)}` : "",
            appliedAlertFilters.conductor ? `conductor=${encodeURIComponent(appliedAlertFilters.conductor)}` : "",
          ].filter(Boolean).join("&")}`,
          token,
        ),
        apiGet<any[]>("/api/avs-ia/drivers", token).catch(() => []),
        apiGet<any[]>("/api/v1/clientes", token).catch(() => []),
      ]);
      setStatus(s);
      setTerminals(t.terminals || []);
      setAlerts(a.alertas || []);
      setAlertTotalCount(Number(a.total_count ?? (a.alertas || []).length));
      setDrivers(Array.isArray(d) ? d : []);
      setClients(Array.isArray(c) ? c.filter((x) => x?.habilitado !== false) : []);
    } catch (e: any) {
      Alert.alert("Error", e?.message || String(e));
    } finally {
      setLoading(false);
    }
  }, [appliedAlertFilters]);

  useEffect(() => {
    load();
    const id = setInterval(load, 8000);
    return () => clearInterval(id);
  }, [load]);

  const validateDvrSimDigits = async () => {
    const digits = dvrIdInput.replace(/\D/g, "");
    setDvrResolvedTerminal(null);
    setDvrLinkMessage(null);
    if (!/^\d{6}$|^\d{7,20}$/.test(digits)) {
      setDvrLinkMessage({ ok: false, text: "Ingresá los 6 dígitos del SIM o el Terminal ID JT808 completo (6 a 20 dígitos)." });
      return;
    }
    setDvrValidating(true);
    try {
      const token = await getToken();
      const resolverPath = digits.length === 6
        ? "/api/avs-ia/terminals/resolve-by-sim?digits=" + encodeURIComponent(digits)
        : "/api/avs-ia/terminals/resolve-by-terminal-id?terminal_id=" + encodeURIComponent(digits);
      let result: any = await apiGet(resolverPath, token);
      // Un identificador JT808 de seis dígitos también es válido; si no
      // coincide con un SIM, intentamos la búsqueda exacta como Terminal ID.
      if (!result?.ok && result?.status === "not_found" && digits.length === 6) {
        result = await apiGet(
          "/api/avs-ia/terminals/resolve-by-terminal-id?terminal_id=" + encodeURIComponent(digits),
          token,
        );
      }
      if (!result?.ok || result?.status !== "matched" || !result?.terminal_id) {
        setDvrLinkMessage({ ok: false, text: result?.message || "No se pudo validar el DVR." });
        return;
      }
      setDvrResolvedTerminal(result);
      setDvrLinkMessage({
        ok: true,
        text: `DVR encontrado y validado: \${result.terminal_id}\${result.model ? " · " + result.model : ""}\${result.vehicle_plate ? " · Placa " + result.vehicle_plate : ""}\${digits.length === 6 ? " · SIM" : " · Terminal ID"}`,
      });
    } catch (e: any) {
      setDvrLinkMessage({ ok: false, text: (e?.message || String(e)).replace(/^HTTP \d+: /, "") });
    } finally {
      setDvrValidating(false);
    }
  };

  const linkDvrToTenant = async () => {
    // La búsqueda usa seis dígitos, pero la asignación siempre usa el
    // Terminal ID completo devuelto y validado por el backend.
    const terminalId = String(dvrResolvedTerminal?.terminal_id || "").trim();
    if (!terminalId) {
      setDvrLinkMessage({ ok: false, text: "Primero validá el identificador para confirmar el Terminal ID completo." });
      return;
    }
    setDvrLinking(true);
    setDvrLinkMessage(null);
    try {
      const token = await getToken();
      const result: any = await apiPut(
        `/api/avs-ia/terminals/${encodeURIComponent(terminalId)}/assignment`,
        token,
        {
          alias: dvrNameInput.trim(), vehicle_plate: dvrPlateInput.trim(),
          vin: dvrVinInput.trim(), driver_id: dvrDriverIdInput || null,
          existing_dvr_id: existingDvrIdInput || null,
        },
      );
      setDvrLinkMessage({
        ok: true,
        text: result?.linked_to_existing_dvr
          ? `SIM asociada al grabador existente ${result?.dvr_id || existingDvrIdInput} · ${result?.terminal_id || terminalId}.`
          : `¡Nuevo grabador creado! ${result?.dvr_id || "DVR registrado"} · ${result?.terminal_id || terminalId} quedó asignado a tu empresa.`,
      });
      setDvrIdInput("");
      setDvrNameInput("");
      setDvrPlateInput("");
      setDvrVinInput("");
      setDvrDriverIdInput("");
      setExistingDvrIdInput("");
      setDvrLinkOpen(false);
      await load();
    } catch (e: any) {
      const message = e?.message || String(e);
      setDvrLinkMessage({ ok: false, text: message.replace(/^HTTP \d+: /, "") });
    } finally {
      setDvrLinking(false);
    }
  };

  const kickAll = async () => {
    pushDbg("🔌 Kick → POST /api/avs-ia/debug/kick-all …");
    try {
      const token = await getToken();
      const r: any = await apiPost("/api/avs-ia/debug/kick-all", token, {});
      pushDbg(`✓ Kick OK — command_id=${r?.command_id ?? "?"} queued=${r?.queued}`);
      Alert.alert(
        "Kick enviado",
        `Comando encolado. En <3s el standalone cerrará los sockets y las cámaras reconectarán enviando un nuevo 0x0100.\n\ncommand_id: ${r?.command_id ?? "?"}`,
      );
    } catch (e: any) {
      const msg = e?.message || String(e);
      pushDbg(`✗ Kick ERROR — ${msg}`);
      Alert.alert("Error", msg);
    }
  };

  const mongoWiring = async () => {
    pushDbg("🧪 Diagnóstico → GET /api/avs-ia/debug/mongo-wiring …");
    try {
      const token = await getToken();
      const r: any = await apiGet("/api/avs-ia/debug/mongo-wiring", token);
      const b = r?.backend_mongo || {};
      const hb = r?.standalone_heartbeat || {};
      const cp = r?.commands_pending || {};
      const ft = r?.frame_trace || {};
      pushDbg(
        `✓ Mongo: host=${b.host}:${b.port ?? "?"} db=${b.db_name} | hb=${hb.present}` +
        ` age=${hb.seconds_ago}s fresh=${hb.fresh_lt_60s} | pend=${cp.pending}/${cp.total}` +
        ` | 0x0100 count=${ft.count_0x0100}`,
      );
      pushDbg(`   VERDICT: ${r?.verdict ?? "?"}`);
      const msg = [
        `VERDICT: ${r?.verdict ?? "?"}`,
        "",
        "— BACKEND HTTP (este proceso) —",
        `host: ${b.host}:${b.port ?? "?"}`,
        `db:   ${b.db_name}`,
        `MONGO_PUBLIC_URL activo: ${b.override_public_url_active}`,
        `RAILWAY_DB_NAME activo:  ${b.override_railway_db_name_active}`,
        "",
        "— HEARTBEAT standalone —",
        `present: ${hb.present}`,
        `seconds_ago: ${hb.seconds_ago ?? "?"}`,
        `fresh_lt_60s: ${hb.fresh_lt_60s ?? "?"}`,
        `pid: ${hb.pid ?? "?"}  count: ${hb.count ?? "?"}`,
        "",
        "— QUEUE (commands_pending) —",
        `total: ${cp.total}   pending: ${cp.pending}`,
        `last: ${cp.last_command ? JSON.stringify(cp.last_command).slice(0, 180) : "none"}`,
        "",
        "— FRAME TRACE —",
        `total: ${ft.total}   count_0x0100: ${ft.count_0x0100}`,
      ].join("\n");
      Alert.alert("Diagnóstico Mongo", msg);
      console.log("[AVS IA] mongo-wiring:", JSON.stringify(r, null, 2));
    } catch (e: any) {
      const msg = e?.message || String(e);
      pushDbg(`✗ Diagnóstico ERROR — ${msg}`);
      Alert.alert("Error", msg);
    }
  };

  const identityResolve = async () => {
    pushDbg("🪪 Identity → GET /api/avs-ia/debug/identity-resolve?peer_ip=100.64.0.1 …");
    try {
      const token = await getToken();
      const r: any = await apiGet("/api/avs-ia/debug/identity-resolve?peer_ip=100.64.0.1", token);
      const c = r?.counts || {};
      const w = r?.would_resolve_to || {};
      pushDbg(
        `✓ canonical=${c.canonical_live} unknown=${c.unknown_marker} ` +
        `sup=${c.superseded} → resuelve a: ${w.terminal_id} (modo=${w.mode})`,
      );
      pushDbg(`   handler_has_fallback=${r?.handler_has_fallback}`);
      const msg = [
        `Resuelve a: ${w.terminal_id}  (${w.mode})`,
        "",
        `Canónicas: ${c.canonical_live}`,
        `Unknowns:  ${c.unknown_marker}`,
        `Obsoletos: ${c.superseded}`,
        "",
        `Handler con fallback nuevo: ${r?.handler_has_fallback ? "SÍ" : "NO ← falta redeployar standalone"}`,
        "",
        (r?.canonical_terminals || []).map(
          (t: any) => `  • ${t.terminal_id} ${t.alias ? `(${t.alias})` : ""} peer=${t.last_peer || "?"}`,
        ).join("\n"),
        "",
        r?.hint ? `⚠ ${r.hint}` : "",
      ].filter(Boolean).join("\n");
      Alert.alert("Diagnóstico de identidad", msg);
      console.log("[AVS IA] identity-resolve:", JSON.stringify(r, null, 2));
    } catch (e: any) {
      const msg = e?.message || String(e);
      pushDbg(`✗ Identity ERROR — ${msg}`);
      Alert.alert("Error", msg);
    }
  };

  const healerRunOnce = async () => {
    pushDbg("🩺 Healer manual → POST /api/avs-ia/debug/healer-run-once …");
    try {
      const token = await getToken();
      const r: any = await apiPost("/api/avs-ia/debug/healer-run-once", token, {});
      const migs = r?.migrations || [];
      const migrated = migs.filter((m: any) => m.alerts !== undefined && m.target);
      pushDbg(
        `✓ Healer manual → canon=${(r?.canonicals_found || []).length} ` +
        `unk=${r?.unknowns_found} migrated=${migrated.length}`,
      );
      const summary = [
        `Canónicas: ${(r?.canonicals_found || []).length}`,
        `Unknowns: ${r?.unknowns_found}`,
        `Migraciones ejecutadas: ${migrated.length}`,
        "",
        ...migrated.slice(0, 10).map(
          (m: any) =>
            `• ${m.u_id?.slice(-20)} → ${m.target?.slice(-10)}  ` +
            `al=${m.alerts} tel=${m.telemetry} sup=${m.superseded_modified}`,
        ),
        migs.length > migrated.length
          ? `\n${migs.length - migrated.length} sin destino (ver consola)`
          : "",
      ].filter(Boolean).join("\n");
      Alert.alert("Healer: resultado", summary);
      console.log("[AVS IA] healer-run-once:", JSON.stringify(r, null, 2));
      await load();
    } catch (e: any) {
      pushDbg(`✗ Healer ERROR — ${e?.message || String(e)}`);
      Alert.alert("Error", e?.message || String(e));
    }
  };

  const streamTryVariant = async (
    termId: string,
    channel: number,
    dataType: number,
    streamType: number,
    label: string,
  ) => {
    if (!termId) return;
    pushDbg(`🧪 ${label} → stream-try ch=${channel} dt=${dataType} st=${streamType}…`);
    try {
      const token = await getToken();
      const qs = `channel=${channel}&data_type=${dataType}&stream_type=${streamType}`;
      const r: any = await apiPost(
        `/api/avs-ia/debug/stream-try/${encodeURIComponent(termId)}?${qs}`,
        token,
        {},
      );
      pushDbg(`✓ ${label}: encolado id=${(r?.command_id || "").slice(-6)}. Esperá ~5s y volvé a correr Diag video.`);
    } catch (e: any) {
      pushDbg(`✗ ${label} ERROR — ${e?.message || String(e)}`);
    }
  };

  const videoPipelineDiag = async (termId: string) => {
    if (!termId) return;
    pushDbg(`🎥 Diag video → GET /api/avs-ia/debug/video-pipeline/${termId.slice(-10)} …`);
    try {
      const token = await getToken();
      const r: any = await apiGet(`/api/avs-ia/debug/video-pipeline/${encodeURIComponent(termId)}`, token);
      pushDbg(`${r?.verdict || "(sin veredicto)"}`);
      const steps = (r?.steps || []) as any[];
      const stepsTxt = steps.map((s) => {
        const mark = s.ok ? "✅" : "❌";
        return `${mark} ${s.step}. ${s.name}`;
      }).join("\n");
      const cs = r?.cmd_summary || {};
      // Extra: paquete hex enviado + actividad post-envío
      const latestResult = (r?.steps?.[1]?.latest?.result) || {};
      const pktHex = latestResult.packet_hex || "";
      const bodyHex = latestResult.body_hex || "";
      const postActivity = (r?.steps || []).find((s: any) => s?.name === "dvr_activity_after_send") || {};
      const afterMsg = postActivity.msg_id_counts
        ? Object.entries(postActivity.msg_id_counts).map(([k, v]) => `${k}×${v}`).join(" ")
        : "";
      const cmdTxt = [
        `  status=${cs.status || "?"}`,
        cs.no_connection ? "  no_connection=true (el dispatcher no halló writer)" : "",
        cs.error ? `  error=${cs.error}` : "",
        cs.sent_at ? `  sent_at=${cs.sent_at}` : "",
        bodyHex ? `  body_hex=${bodyHex}` : "",
        pktHex ? `  pkt_hex=${pktHex.slice(0, 80)}${pktHex.length > 80 ? "…" : ""}` : "",
      ].filter(Boolean).join("\n");
      const afterTxt = postActivity.available
        ? `  frames después del envío: ${postActivity.frames_after_send || 0}${afterMsg ? ` (${afterMsg})` : ""}`
        : "  (sin datos de actividad post-envío)";
      Alert.alert(
        "Diagnóstico de video",
        [
          `${r?.verdict || ""}`,
          "",
          stepsTxt,
          "",
          "Último comando:",
          cmdTxt || "  (ninguno)",
          "",
          "Actividad post-envío:",
          afterTxt,
          "",
          `Siguiente paso:\n${r?.next_action || ""}`,
        ].join("\n").trim(),
      );
      console.log("[AVS IA] video-pipeline:", JSON.stringify(r, null, 2));
    } catch (e: any) {
      pushDbg(`✗ Diag video ERROR — ${e?.message || String(e)}`);
      Alert.alert("Error", e?.message || String(e));
    }
  };

  const dbIdentity = async () => {
    pushDbg("🗄️ DB identity → GET /api/avs-ia/debug/db-identity …");
    try {
      const token = await getToken();
      const r: any = await apiGet("/api/avs-ia/debug/db-identity", token);
      pushDbg(`✓ DB: ${r?.db_name} · collections=${r?.collections_count}`);
      Alert.alert(
        "Identidad de la DB",
        `Nombre: ${r?.db_name}\nMongoDB: ${r?.mongo_version}\nColecciones: ${r?.collections_count}\nDatos: ${Math.round((r?.data_size_bytes || 0) / 1024)} KB`,
      );
    } catch (e: any) {
      pushDbg(`✗ DB ERROR — ${e?.message || String(e)}`);
    }
  };

  const alertSamples = async () => {
    pushDbg("🔬 Muestras alertas → GET /api/avs-ia/debug/alert-samples …");
    try {
      const token = await getToken();
      const r: any = await apiGet("/api/avs-ia/debug/alert-samples?limit=50", token);
      const sigs = r?.unique_signatures || [];
      pushDbg(`✓ ${r?.count_returned} alertas · ${sigs.length} firmas únicas`);
      const msg = sigs.map(
        (s: any) => `• [${s.keys}] ×${s.count}\n   ${JSON.stringify(s.sample)}`,
      ).join("\n\n");
      Alert.alert(
        "Muestras de alertas (payloads reales)",
        msg || "No hay alertas con raw_json guardado todavía.",
      );
      console.log("[AVS IA] alert-samples:", JSON.stringify(r, null, 2));
    } catch (e: any) {
      pushDbg(`✗ Muestras ERROR — ${e?.message || String(e)}`);
      Alert.alert("Error", e?.message || String(e));
    }
  };

  const forceIdentity = async () => {
    pushDbg("🎯 Forzar identidad → POST /api/avs-ia/debug/force-identity …");
    try {
      const token = await getToken();
      const r: any = await apiPost("/api/avs-ia/debug/force-identity", token, {});
      if (r?.ok) {
        pushDbg(
          `✓ Forzado → canonical=${r.canonical} ` +
          `alertas=${r.alertas_actualizadas} tele=${r.telemetria_actualizada} ` +
          `sup=${r.terminales_marcados_obsoletos}`,
        );
        Alert.alert(
          "Identidad forzada",
          `Todas las conexiones huérfanas ahora apuntan a:\n${r.canonical}\n\n` +
          `Alertas re-etiquetadas: ${r.alertas_actualizadas}\n` +
          `Telemetría re-etiquetada: ${r.telemetria_actualizada}\n` +
          `Unknowns marcados obsoletos: ${r.terminales_marcados_obsoletos}\n\n` +
          `⚠ IMPORTANTE: ${r.important_note}`,
        );
        await load();
      } else {
        pushDbg(`⚠ Forzar rechazado — ${r?.error} found=${JSON.stringify(r?.found)}`);
        Alert.alert("No se pudo forzar", r?.error ?? "error desconocido");
      }
    } catch (e: any) {
      pushDbg(`✗ Forzar ERROR — ${e?.message || String(e)}`);
      Alert.alert("Error", e?.message || String(e));
    }
  };

  const debugLastRegister = async () => {
    pushDbg("🔍 0x0100 → GET /api/avs-ia/frame-trace?msg_id=0x0100 …");
    await _dumpLastFrame("0x0100");
  };

  const debugUnknownMsgs = async () => {
    pushDbg("🕵️  Last frames → GET /api/avs-ia/frame-trace?limit=15 …");
    try {
      const token = await getToken();
      const r: any = await apiGet("/api/avs-ia/frame-trace?limit=15", token);
      const items: any[] = r?.items || [];
      if (items.length === 0) {
        pushDbg("⚠ no hay tramas en Mongo todavía");
        return;
      }
      // Agrupamos por msg_id para ver qué tipos de mensaje envía la cámara
      const byId: Record<string, number> = {};
      items.forEach((f: any) => {
        const id = f.msg_id || "?";
        byId[id] = (byId[id] || 0) + 1;
      });
      pushDbg(`✓ tipos vistos (últimos ${items.length}): ${JSON.stringify(byId)}`);
      // Muestro body_hex de cualquier msg_id que NO sea 0x0200 ni 0x0002
      // (los conocidos sin identidad). Nos interesan los custom.
      const customFrames = items.filter(
        (f: any) => f.msg_id && !["0x0200", "0x0002"].includes(f.msg_id),
      );
      for (const f of customFrames.slice(0, 5)) {
        const hex = f.body_hex || "";
        pushDbg(`   ${f.msg_id} len=${hex.length / 2}b peer=${f.peer}`);
        if (hex) {
          try {
            const bytes: number[] = [];
            for (let i = 0; i < hex.length; i += 2) bytes.push(parseInt(hex.slice(i, i + 2), 16));
            const ascii = bytes.map((b) => (b >= 32 && b < 127 ? String.fromCharCode(b) : ".")).join("");
            pushDbg(`      hex=${hex.slice(0, 120)}${hex.length > 120 ? "…" : ""}`);
            pushDbg(`      ascii="${ascii.slice(0, 80)}"`);
          } catch {
            /* ignore */
          }
        }
      }
      console.log("[AVS IA] last frames:", JSON.stringify(items, null, 2));
    } catch (e: any) {
      pushDbg(`✗ last-frames ERROR — ${e?.message || String(e)}`);
    }
  };

  const debugRawProbe = async () => {
    pushDbg("🧬 Raw TCP → GET /api/avs-ia/debug/raw-probe …");
    try {
      const token = await getToken();
      const r: any = await apiGet("/api/avs-ia/debug/raw-probe?since_minutes=180&limit=50", token);
      const items: any[] = r?.items || [];
      pushDbg(`✓ Raw probe: ${r?.count ?? items.length} sesiones · colección=${r?.collection}`);
      items.slice(0, 15).forEach((s: any) => {
        const at = s.started_at ? new Date(s.started_at).toLocaleTimeString() : "?";
        const hex = String(s.sample_hex || "");
        pushDbg(`   ${at} peer=${s.peer_ip}:${s.peer_port} bytes=${s.bytes_received} chunks=${s.chunks_received} reason=${s.close_reason}`);
        if (hex) pushDbg(`      HEX ${hex.slice(0, 160)}${hex.length > 160 ? "…" : ""}`);
      });
      console.log("[AVS IA] raw-probe-10064:", JSON.stringify(r, null, 2));
      const summary = items.slice(0, 10).map((s: any) =>
        `${s.started_at || "?"} | ${s.peer_ip}:${s.peer_port} | ${s.bytes_received} bytes | ${s.close_reason}\n${s.sample_hex || "(sin payload)"}`
      ).join("\n\n");
      Alert.alert(
        "Muestras TCP crudas",
        items.length ? summary.slice(0, 3500) : "No hay sesiones capturadas en las últimas 3 horas.\n\nRevisa la consola para el resultado completo.",
      );
    } catch (e: any) {
      const msg = e?.message || String(e);
      pushDbg(`✗ Raw probe ERROR — ${msg}`);
      Alert.alert("Error al leer raw probe", msg);
    }
  };

  async function _dumpLastFrame(msgId: string) {
    try {
      const token = await getToken();
      const r: any = await apiGet(
        `/api/avs-ia/frame-trace?msg_id=${encodeURIComponent(msgId)}&limit=1`,
        token,
      );
      const frame = (r?.items && r.items[0]) || null;
      if (!frame) {
        pushDbg(`⚠ ${msgId}: no hay tramas aún (hacé Kick primero)`);
        return;
      }
      const reg = frame.register_body_parsed || {};
      pushDbg(
        `✓ ${msgId} body_len=${(frame.body_hex || "").length / 2} ` +
        `layout=${reg.layout ?? "null"} id=${reg.resolved_terminal_id ?? "null"}`,
      );
      // Partimos el body_hex en chunks para que se lea completo en el
      // panel (sin truncar con "…").
      const hex = frame.body_hex || "";
      for (let i = 0; i < hex.length; i += 80) {
        pushDbg(`   body[${i}..]=${hex.slice(i, i + 80)}`);
      }
      // ASCII tentativo del body (útil para ver "MDVR" y similares)
      try {
        const bytes: number[] = [];
        for (let i = 0; i < hex.length; i += 2) bytes.push(parseInt(hex.slice(i, i + 2), 16));
        const ascii = bytes
          .map((b) => (b >= 32 && b < 127 ? String.fromCharCode(b) : "."))
          .join("");
        pushDbg(`   ascii="${ascii}"`);
      } catch {
        /* ignore */
      }
      const summary = [
        `peer: ${frame.peer ?? "?"}`,
        `received_at: ${frame.received_at ?? "?"}`,
        `length_total: ${frame.length_total}`,
        `msg_props_hex: ${frame.msg_props_hex}`,
        `body_len: ${(frame.body_hex || "").length / 2}`,
        "",
        "— register_body_parsed —",
        `layout: ${reg.layout ?? "null"}`,
        `resolved_terminal_id: ${reg.resolved_terminal_id ?? "null"}`,
        `manufacturer: ${reg.manufacturer ?? "null"}`,
        `model: ${reg.model ?? "null"}`,
        `vehicle_plate: ${reg.vehicle_plate ?? "null"}`,
        `cand_2013_id: ${reg.cand_2013_id ?? "null"}`,
        `cand_2011_id: ${reg.cand_2011_id ?? "null"}`,
        "",
        "— body_hex (copia esto) —",
        frame.body_hex || "(vacío)",
      ].join("\n");
      Alert.alert(`Último ${msgId}`, summary);
      console.log(`[AVS IA] ${msgId} full dump:`, JSON.stringify(frame, null, 2));
    } catch (e: any) {
      const msg = e?.message || String(e);
      pushDbg(`✗ ${msgId} ERROR — ${msg}`);
      Alert.alert("Error", msg);
    }
  }

  const testZlm = async () => {
    setZlmResult("…");
    try {
      const token = await getToken();
      const r: any = await apiGet("/api/test-zlm", token);
      setZlmResult(
        r.ok ? `✓ ZLM OK (${r.status_code})` : `✗ ZLM status=${r.status_code}`,
      );
    } catch (e: any) {
      setZlmResult(`✗ ${e?.message || String(e)}`);
    } finally {
      // Auto-ocultar el resultado después de 8s para no dejar un error
      // visual permanente en el panel.
      setTimeout(() => setZlmResult(null), 8000);
    }
  };

  const router = useRouter();
  const openAlertEvidence = async (alertId: string, kind: "photo" | "video" = "video") => {
    // La cámara puede terminar de subir la foto unos segundos DESPUÉS de crear
    // la alerta. Abrimos la pestaña inmediatamente para evitar el bloqueador
    // de popups y reintentamos únicamente mientras la evidencia siga pendiente.
    const popup = Platform.OS === "web" ? window.open("about:blank", "_blank") : null;
    if (popup) {
      const isPhoto = kind === "photo";
      popup.document.title = isPhoto ? "Foto del evento" : "Preparando video";
      popup.document.body.style.cssText = "margin:0;background:#0f172a;color:#fff;font:16px system-ui;display:grid;place-items:center;min-height:100vh;text-align:center";
      popup.document.body.textContent = isPhoto
        ? "Preparando fotografía del evento…"
        : "Preparando video del evento… El reproductor se abrirá automáticamente cuando termine la carga.";
    }
    try {
      const token = await getToken();
      const endpoint = `/api/avs-ia/alerts/${encodeURIComponent(alertId)}/evidence-url?kind=${kind}`;
      let result: any = null;
      let lastError: any = null;
      for (let attempt = 0; attempt < 16; attempt += 1) {
        try {
          result = await apiGet(endpoint, token);
          if (result?.url) break;
          throw new Error("El servidor no devolvió el enlace de evidencia");
        } catch (err: any) {
          lastError = err;
          const message = String(err?.message || err || "").toLowerCase();
          const isPending = message.includes("404") ||
            message.includes("todavía no está disponible") ||
            message.includes("todavia no esta disponible");
          if (!isPending || attempt === 15) throw err;
          await new Promise(resolve => setTimeout(resolve, 2000));
        }
      }
      if (!result?.url) throw lastError || new Error("La evidencia todavía no está disponible");
      if (popup) {
        const mediaUrl = JSON.stringify(String(result.url));
        const isPhoto = kind === "photo";
        const pageTitle = isPhoto ? "Fotografía del evento" : "Video del evento";
        const mediaMarkup = isPhoto
          ? `<img id="event-photo" alt="Fotografía del evento" src=${mediaUrl}>`
          : `<video id="event-video" controls autoplay playsinline preload="metadata"></video>`;
        const mediaScript = isPhoto
          ? `const photo=document.getElementById('event-photo');
photo.addEventListener('load',()=>{status.textContent='';});
photo.addEventListener('error',()=>{status.textContent='No se pudo cargar la fotografía. El archivo puede estar dañado o no estar disponible.';fallback.style.display='block';});`
          : `const video=document.getElementById('event-video');
video.src=src;
video.addEventListener('loadedmetadata',()=>{status.textContent='Video listo';});
video.addEventListener('canplay',()=>{status.textContent='';});
video.addEventListener('error',()=>{status.textContent='No se pudo reproducir el video. Puede ser un problema de lectura o un códec no compatible con este navegador.';fallback.style.display='block';});`;
        popup.document.open();
        popup.document.write(`<!doctype html>
<html lang="es">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${pageTitle}</title>
<style>
*{box-sizing:border-box}body{margin:0;background:#0b1220;color:#f8fafc;font:15px system-ui,sans-serif;min-height:100vh;display:flex;flex-direction:column}
header{padding:14px 18px;background:#111c2e;border-bottom:1px solid #263449;font-weight:700}
main{flex:1;display:grid;place-items:center;padding:18px}
.viewer{width:min(1100px,100%);text-align:center}
img,video{display:block;width:100%;max-height:calc(100vh - 130px);background:#000;object-fit:contain;border-radius:8px}
img{height:auto;max-height:calc(100vh - 130px)}
video{aspect-ratio:16/9}
#status{color:#cbd5e1;margin:12px 0;text-align:center}#fallback{display:none;margin:12px auto 0;padding:9px 14px;border:0;border-radius:6px;background:#334155;color:white;cursor:pointer}
</style>
</head>
<body>
<header>${pageTitle} · AVS-IA</header>
<main><section class="viewer">
${mediaMarkup}
<div id="status">${isPhoto ? "Cargando fotografía…" : "Cargando video…"}</div>
<button id="fallback" type="button">Abrir archivo directamente</button>
</section></main>
<script>
const src=${mediaUrl};
const status=document.getElementById('status');
const fallback=document.getElementById('fallback');
${mediaScript}
fallback.addEventListener('click',()=>window.location.href=src);
</script>
</body>
</html>`);
        popup.document.close();
      } else {
        await Linking.openURL(result.url);
      }
    } catch (e: any) {
      if (popup) popup.close();
      Alert.alert("Evidencia de alerta", e?.message || `La ${kind === "photo" ? "foto" : "evidencia"} todavía no está disponible`);
    }
  };

  const requestAlertVideo = async (alertId: string) => {
    // Evitar reenvíos mientras el flujo ya está en curso. El estado se conserva
    // en la alerta y se refresca con el polling normal del panel.
    const currentAlert = alerts.find((item) => String(item.id) === alertId);
    if (["query_pending", "download_queued", "download_sent", "ftp_transferring", "ftp_received"].includes(String(currentAlert?.video_status || ""))) return;
    setVideoRequestBusyId(alertId);
    try {
      const token = await getToken();
      const result: any = await apiPost(
        `/api/avs-ia/alerts/${encodeURIComponent(alertId)}/request-video`,
        token,
        {},
      );
      const nextStatus = result?.already_available ? "uploaded" : String(result?.video_status || "download_queued");
      setAlerts((current) => current.map((item) => String(item.id) === alertId
        ? { ...item, video_status: nextStatus, video_transfer_bytes: 0, video_transfer_total_bytes: 0 }
        : item));
      if (result?.already_available) {
        pushDbg(`✓ El video del evento ${alertId} ya está en Bucket`);
      } else {
        pushDbg(`↻ Solicitud de video encolada para evento ${alertId} · DVR ${result?.terminal_id || "asociado"} · CH${result?.channel || "?"}`);
      }
    } catch (e: any) {
      const message = e?.message || String(e);
      pushDbg(`✗ No se pudo solicitar el video ${alertId}: ${message}`);
      Alert.alert("No se pudo solicitar el video", message);
    } finally {
      setVideoRequestBusyId((current) => current === alertId ? null : current);
    }
  };

  const confirmAlertVideo = async (alertId: string) => {
    // ftp_received significa que el DVR terminó el envío, no que el objeto
    // ya esté disponible en Bucket. Este botón consulta la disponibilidad real
    // y mantiene la ventana de video abierta mientras termina la ingestión.
    setVideoConfirmBusyId(alertId);
    try {
      await openAlertEvidence(alertId, "video");
      await load();
    } finally {
      setVideoConfirmBusyId((current) => current === alertId ? null : current);
    }
  };

  const startStream = (terminal_id: string, channel = 1) => {
    // Navegamos a la página dedicada /avs-ia/stream/[terminalId] en vez de
    // abrir un modal. La página se encarga de llamar al endpoint, mostrar
    // el video y el botón de talkback a pantalla completa — sin obligar
    // al operador a scrollear buscando el modal.
    pushDbg(`🎥 Abriendo pantalla de video para ${terminal_id}`);
    router.push({
      pathname: "/avs-ia/stream/[terminalId]",
      params: { terminalId: terminal_id, channel: String(channel) },
    });
  };

  const renameTerminal = async (terminal_id: string) => {
    pushDbg(`✏️ Editar ficha DVR → ${terminal_id}`);
    try {
      const token = await getToken();
      await apiPut(
        `/api/avs-ia/terminals/${encodeURIComponent(terminal_id)}/details`,
        token,
        editDvrValues,
      );
      pushDbg(`✓ Ficha actualizada: ${terminal_id}`);
      setRenameFor(null);
      await load();
    } catch (e: any) {
      pushDbg(`✗ Editar ficha ERROR — ${e?.message || String(e)}`);
      Alert.alert("Error", e?.message || String(e));
    }
  };

  const toggleDvrEnabled = async (terminal: Terminal) => {
    const next = terminal.enabled === false;
    setDvrActionBusy(terminal.terminal_id);
    try {
      const token = await getToken();
      await apiPatch(`/api/avs-ia/terminals/${encodeURIComponent(terminal.terminal_id)}/status`, token, { enabled: next });
      pushDbg(`${next ? "✓ DVR habilitado" : "⏸ DVR inhabilitado"}: ${terminal.terminal_id}`);
      await load();
    } catch (e: any) {
      Alert.alert("No se pudo cambiar el estado", e?.message || String(e));
    } finally {
      setDvrActionBusy(null);
    }
  };

  const deleteDvr = async (terminal: Terminal) => {
    setDvrActionBusy(terminal.terminal_id);
    try {
      const token = await getToken();
      await apiDelete(`/api/avs-ia/terminals/${encodeURIComponent(terminal.terminal_id)}`, token);
      pushDbg(`✓ DVR retirado de tu empresa: ${terminal.terminal_id}`);
      setDeleteConfirmFor(null);
      setExpandedCam(null);
      await load();
    } catch (e: any) {
      pushDbg(`✗ Eliminar DVR ERROR — ${e?.message || String(e)}`);
      Alert.alert("No se pudo eliminar", e?.message || String(e));
    } finally {
      setDvrActionBusy(null);
    }
  };

  const mergeInto = async (keepId: string, obsoleteId: string) => {
    pushDbg(`🔗 Merge → mover ${obsoleteId} → ${keepId}`);
    try {
      const token = await getToken();
      const r: any = await apiPost(
        `/api/avs-ia/terminals/${encodeURIComponent(keepId)}/merge-from/${encodeURIComponent(obsoleteId)}`,
        token,
        {},
      );
      pushDbg(`✓ Merge OK — alertas=${r?.alertas_movidas} tele=${r?.telemetria_movida}`);
      Alert.alert(
        "Cámaras fusionadas",
        `${r?.alertas_movidas ?? 0} alertas y ${r?.telemetria_movida ?? 0} puntos de telemetría movidos a:\n${keepId}`,
      );
      setMergeMode(null);
      await load();
    } catch (e: any) {
      pushDbg(`✗ Merge ERROR — ${e?.message || String(e)}`);
      Alert.alert("Error", e?.message || String(e));
    }
  };

  const backfillUnknown = async () => {
    pushDbg("🧹 Backfill → POST /api/avs-ia/debug/backfill-unknown …");
    try {
      const token = await getToken();
      const r: any = await apiPost("/api/avs-ia/debug/backfill-unknown", token, {});
      if (r?.ok) {
        pushDbg(
          `✓ Backfill → canonical=${r.canonical} ` +
          `alertas=${r.alertas_actualizadas} tele=${r.telemetria_actualizada} ` +
          `sup=${r.terminales_marcados_obsoletos}`,
        );
        Alert.alert(
          "Re-etiquetado completo",
          `Las alertas y telemetría ahora apuntan a:\n${r.canonical}\n\n` +
          `Alertas actualizadas: ${r.alertas_actualizadas}\n` +
          `Telemetría actualizada: ${r.telemetria_actualizada}`,
        );
        await load();
      } else {
        pushDbg(`⚠ Backfill rechazado — ${r?.error ?? "?"}  found=${JSON.stringify(r?.found)}`);
        Alert.alert(
          "No se pudo re-etiquetar",
          r?.error === "need_exactly_one_canonical_terminal"
            ? `Hay ${(r?.found || []).length} cámaras reales registradas. Para evitar mezclar datos entre cámaras, renombrá cada una con alias en el panel y las alertas viejas quedarán correctamente asociadas por socket.`
            : (r?.error || "error desconocido"),
        );
      }
    } catch (e: any) {
      pushDbg(`✗ Backfill ERROR — ${e?.message || String(e)}`);
      Alert.alert("Error", e?.message || String(e));
    }
  };

  // Mapa terminal_id → datos del terminal para resolver etiqueta
  // amigable en las alertas (alias humano si existe, si no ICCID corto,
  // si no "cámara pendiente de ID").
  const termsByIdRef = React.useRef<Record<string, Terminal>>({});
  termsByIdRef.current = React.useMemo(() => {
    const m: Record<string, Terminal> = {};
    for (const t of terminals) if (t?.terminal_id) m[t.terminal_id] = t;
    return m;
  }, [terminals]);

  const shortId = (id: string | null | undefined): string => {
    if (!id) return "?";
    if (id.startsWith("unknown-")) return "cámara pendiente de ID";
    return getAvsIaTerminalSuffix(id) || "?";
  };
  const labelForTerminalId = (id: string | null | undefined): string => {
    if (!id) return "cámara ?";
    const t = termsByIdRef.current[id];
    if (t?.alias) return t.alias;
    return shortId(id);
  };

  return (
    <ScrollView style={styles.container} contentContainerStyle={{ paddingBottom: 60 }}>
      {/* Header */}
      <View style={styles.header}>
        <Camera size={24} color={colors.tactical.telemetry} />
        <Text style={styles.title}>AVS IA — JT808 (ADAS · DMS · FR)</Text>
        <TouchableOpacity onPress={load} style={styles.iconBtn} testID="avs-ia-refresh">
          <RefreshCw size={18} color={colors.text.secondary} />
        </TouchableOpacity>
      </View>

      {/* Status card */}
      <View style={styles.card}>
        <View style={styles.rowBetween}>
          <View style={styles.rowAlign}>
            {status?.tcp_server_up ? (
              <Wifi size={18} color={colors.tactical.safe} />
            ) : (
              <WifiOff size={18} color={colors.tactical.panic} />
            )}
            <Text style={styles.statusTxt}>
              Servidor TCP (puerto 6015):{" "}
              <Text
                style={{
                  color: status?.tcp_server_up
                    ? colors.tactical.safe
                    : colors.tactical.panic,
                  fontWeight: "700",
                }}
              >
                {status?.tcp_server_up ? "ONLINE" : "OFFLINE"}
              </Text>
              {status?.mode === "distributed" && status.tcp_server_up && (
                <Text style={styles.metaTxt}>
                  {"  "}· servicio AVS IA (visto hace {status.standalone_last_seen_sec_ago ?? 0}s)
                </Text>
              )}
            </Text>
          </View>
          <Text style={styles.metaTxt}>
            Terminales conectados: <Text style={styles.strong}>{status?.count ?? 0}</Text>
          </Text>
        </View>

        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: spacing.xs, marginTop: spacing.sm }}>
          <TouchableOpacity onPress={testZlm} style={styles.btnGhost} testID="avs-ia-test-zlm">
            <Text style={styles.btnGhostText}>Probar ZLMediaKit</Text>
          </TouchableOpacity>
          <TouchableOpacity onPress={debugLastRegister} style={styles.btnGhost} testID="avs-ia-debug-0100">
            <Text style={styles.btnGhostText}>🔍 Último 0x0100</Text>
          </TouchableOpacity>
          <TouchableOpacity onPress={debugUnknownMsgs} style={styles.btnGhost} testID="avs-ia-debug-unknown">
            <Text style={styles.btnGhostText}>🕵️ Mensajes raros</Text>
          </TouchableOpacity>
          <TouchableOpacity onPress={kickAll} style={styles.btnGhost} testID="avs-ia-kick-all">
            <Text style={styles.btnGhostText}>🔌 Kick cámaras</Text>
          </TouchableOpacity>
          <TouchableOpacity onPress={debugRawProbe} style={styles.btnGhost} testID="avs-ia-raw-probe">
            <Text style={styles.btnGhostText}>🧬 Muestras TCP crudas</Text>
          </TouchableOpacity>
          <TouchableOpacity onPress={mongoWiring} style={styles.btnGhost} testID="avs-ia-mongo-wiring">
            <Text style={styles.btnGhostText}>🧪 Diagnóstico Mongo</Text>
          </TouchableOpacity>
          <TouchableOpacity onPress={identityResolve} style={styles.btnGhost} testID="avs-ia-identity-resolve">
            <Text style={styles.btnGhostText}>🪪 Identidad</Text>
          </TouchableOpacity>
          <TouchableOpacity onPress={alertSamples} style={styles.btnGhost} testID="avs-ia-alert-samples">
            <Text style={styles.btnGhostText}>🔬 Ver payloads</Text>
          </TouchableOpacity>
          <TouchableOpacity onPress={healerRunOnce} style={styles.btnGhost} testID="avs-ia-healer-run">
            <Text style={styles.btnGhostText}>🩺 Healer ahora</Text>
          </TouchableOpacity>
          <TouchableOpacity
            onPress={() => {
              // Diagnostica el video de la primera cámara canónica si existe
              const firstCanonical = (terminals || []).find(
                (t: any) => t?.terminal_id && !String(t.terminal_id).startsWith("unknown-")
              );
              if (!firstCanonical) {
                Alert.alert("Diagnóstico de video", "No hay cámara canónica identificada aún.");
                return;
              }
              videoPipelineDiag(firstCanonical.terminal_id);
            }}
            style={styles.btnGhost}
            testID="avs-ia-video-pipeline"
          >
            <Text style={styles.btnGhostText}>🎥 Diag video</Text>
          </TouchableOpacity>
          <TouchableOpacity
            onPress={() => {
              const firstCanonical = (terminals || []).find(
                (t: any) => t?.terminal_id && !String(t.terminal_id).startsWith("unknown-")
              );
              if (!firstCanonical) {
                Alert.alert("Probar variante", "No hay cámara canónica.");
                return;
              }
              const tid = firstCanonical.terminal_id;
              const variants = [
                { ch: 1, dt: 1, st: 0, label: "V-main ch1" },
                { ch: 1, dt: 1, st: 1, label: "V-sub ch1" },
                { ch: 0, dt: 0, st: 0, label: "A+V ch0" },
                { ch: 2, dt: 0, st: 0, label: "A+V ch2 (cabin)" },
                { ch: 1, dt: 0, st: 1, label: "A+V sub ch1" },
                { ch: 1, dt: 2, st: 0, label: "Audio only ch1" },
              ];
              const v = variants[variantIdx % variants.length];
              pushDbg(`🧪 Probando variante ${variantIdx + 1}/${variants.length}: ${v.label}`);
              streamTryVariant(tid, v.ch, v.dt, v.st, v.label);
              setVariantIdx(variantIdx + 1);
            }}
            style={styles.btnGhost}
            testID="avs-ia-stream-try"
          >
            <Text style={styles.btnGhostText}>🧪 Variante ({(variantIdx % 6) + 1}/6)</Text>
          </TouchableOpacity>
          <TouchableOpacity onPress={dbIdentity} style={styles.btnGhost} testID="avs-ia-db-identity">
            <Text style={styles.btnGhostText}>🗄️ DB info</Text>
          </TouchableOpacity>
          <TouchableOpacity
            onPress={() => {
              Alert.alert(
                "Forzar identidad",
                "Esto marca TODAS las conexiones 'unknown-*' como la única cámara real registrada, y re-etiqueta sus alertas/telemetría. Útil cuando una cámara aparece como 'cámara pendiente de ID' aunque ya la habías identificado antes.\n\n¿Continuar?",
                [
                  { text: "Cancelar", style: "cancel" },
                  { text: "Forzar", style: "destructive", onPress: forceIdentity },
                ],
              );
            }}
            style={[styles.btnGhost, { borderColor: colors.tactical.warning }]}
            testID="avs-ia-force-identity"
          >
            <Text style={[styles.btnGhostText, { color: colors.tactical.warning }]}>🎯 Forzar identidad</Text>
          </TouchableOpacity>
          <TouchableOpacity
            onPress={() => setCfgGenOpen((v) => !v)}
            style={styles.btnGhost}
            testID="avs-ia-config-xml"
          >
            <Text style={styles.btnGhostText}>🛠 Generar config.xml</Text>
          </TouchableOpacity>
          {zlmResult && (
            <Text
              style={{
                color: zlmResult.startsWith("✓")
                  ? colors.tactical.safe
                  : colors.tactical.panic,
                fontSize: 12,
                alignSelf: "center",
              }}
            >
              {zlmResult}
            </Text>
          )}
        </View>

        {/* Marker visible de deploy + panel in-situ de debug. No depende
            de Alert.alert (que puede no renderizar en RN Web iframe). */}
        <View
          style={{
            marginTop: spacing.sm,
            padding: spacing.sm,
            backgroundColor: colors.surface.card,
            borderRadius: 6,
            borderWidth: 1,
            borderColor: colors.surface.border,
          }}
          testID="avs-ia-dbg-panel"
        >
          <Text style={[styles.metaTxt, { marginBottom: 4 }]}>
            AVS IA Panel · build v4.8 · tz={tenantTz || "browser"} · retry-until-canonical · BACKEND_URL={BACKEND_URL || "(vacío!)"}
          </Text>
          {dbgLines.length === 0 ? (
            <Text style={[styles.empty, { fontSize: 11 }]}>
              (vacío — tocá cualquier botón de arriba para ver el resultado acá)
            </Text>
          ) : (
            dbgLines.map((l, i) => (
              <Text
                key={i}
                style={{
                  fontFamily: Platform.select({ ios: "Menlo", android: "monospace", default: "monospace" }) as any,
                  fontSize: 10,
                  color: l.includes("✗") ? colors.tactical.panic : colors.text.secondary,
                  marginBottom: 2,
                }}
                selectable
              >
                {l}
              </Text>
            ))
          )}
        </View>
      </View>

      {/* ═══════════════════════════════════════════════════════
          CÁMARAS CON ALERTAS — UX jerárquica
          Cada cámara muestra: nombre, estado, contador de alertas.
          Al tocarla se despliegan sus alertas. Mucho más limpio que
          tener una lista global de alertas suelta del contexto de
          qué cámara disparó cada una.
         ═══════════════════════════════════════════════════════ */}
      <View style={styles.sectionHdr}>
        <Camera size={16} color={colors.text.secondary} />
        <Text style={styles.sectionTitle}>DVR</Text>
        <Text style={styles.sectionBadge}>{terminals.length}</Text>
        {alerts.some((a) => a?.terminal_id?.startsWith("unknown-")) && (
          <TouchableOpacity
            onPress={backfillUnknown}
            style={[styles.btnGhost, { marginLeft: "auto", paddingVertical: 4, paddingHorizontal: 8 }]}
            testID="avs-ia-backfill-unknown"
          >
            <Text style={[styles.btnGhostText, { fontSize: 11 }]}>🧹 Re-etiquetar</Text>
          </TouchableOpacity>
        )}
      </View>

      <View style={{ marginTop: spacing.sm, marginBottom: spacing.md }}>
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
          <TouchableOpacity
            onPress={() => { setDvrLinkOpen((v) => !v); setDvrLinkMessage(null); }}
            style={[styles.btnPrimary, { alignSelf: "flex-start", flexDirection: "row", alignItems: "center", gap: 8 }]}
            testID="avs-ia-add-dvr"
          >
            <Camera size={15} color="#fff" />
            <Text style={styles.btnPrimaryText}>{dvrLinkOpen ? "Cerrar formulario" : "＋ Agregar DVR a mi empresa"}</Text>
          </TouchableOpacity>
          <View style={{ backgroundColor: colors.tactical.panic, borderRadius: 14, paddingHorizontal: 10, paddingVertical: 6 }}>
            <Text style={{ color: "#fff", fontSize: 12, fontWeight: "800" }}>{alertTotalCount} {alertTotalCount === 1 ? "alerta" : "alertas"}</Text>
          </View>
        </View>
        <View style={{ marginTop: spacing.sm, padding: spacing.sm, borderRadius: 10, borderWidth: 1, borderColor: colors.surface.border, backgroundColor: colors.surface.card, gap: 8 }}>
          <Text style={[styles.metaTxt, { fontWeight: "700", color: colors.text.primary }]}>Filtrar alertas</Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            <View style={{ flex: 1, minWidth: 135 }}>
              <Text style={[styles.metaTxt, { marginBottom: 3 }]}>Desde</Text>
              {Platform.OS === "web" ? React.createElement("input", {
                type: "date",
                lang: "es-NI",
                value: alertDateFrom,
                onChange: (event: any) => setAlertDateFrom(event.target.value),
                "aria-label": "Fecha desde",
                style: { width: "100%", minWidth: 0, boxSizing: "border-box", backgroundColor: colors.surface.elevated, border: `1px solid ${colors.surface.border}`, borderRadius: 7, padding: "8px 9px", color: colors.text.primary, fontSize: 13, fontFamily: "inherit", minHeight: 38 }
              }) : <TextInput value={alertDateFrom} onChangeText={setAlertDateFrom} placeholder="DD/MM/AAAA" autoCapitalize="none" style={{ backgroundColor: colors.surface.elevated, borderWidth: 1, borderColor: colors.surface.border, borderRadius: 7, paddingHorizontal: 9, paddingVertical: 8, color: colors.text.primary, fontSize: 13 }} />}
            </View>
            <View style={{ flex: 1, minWidth: 135 }}>
              <Text style={[styles.metaTxt, { marginBottom: 3 }]}>Hasta</Text>
              {Platform.OS === "web" ? React.createElement("input", {
                type: "date",
                lang: "es-NI",
                value: alertDateTo,
                onChange: (event: any) => setAlertDateTo(event.target.value),
                "aria-label": "Fecha hasta",
                style: { width: "100%", minWidth: 0, boxSizing: "border-box", backgroundColor: colors.surface.elevated, border: `1px solid ${colors.surface.border}`, borderRadius: 7, padding: "8px 9px", color: colors.text.primary, fontSize: 13, fontFamily: "inherit", minHeight: 38 }
              }) : <TextInput value={alertDateTo} onChangeText={setAlertDateTo} placeholder="AAAA-MM-DD" autoCapitalize="none" style={{ backgroundColor: colors.surface.elevated, borderWidth: 1, borderColor: colors.surface.border, borderRadius: 7, paddingHorizontal: 9, paddingVertical: 8, color: colors.text.primary, fontSize: 13 }} />}
            </View>
            <View style={{ flex: 1, minWidth: 135 }}>
              <Text style={[styles.metaTxt, { marginBottom: 3 }]}>Placa</Text>
              <TextInput value={alertPlateFilter} onChangeText={setAlertPlateFilter} placeholder="Buscar placa" placeholderTextColor={colors.text.muted} autoCapitalize="characters" style={{ backgroundColor: colors.surface.elevated, borderWidth: 1, borderColor: colors.surface.border, borderRadius: 7, paddingHorizontal: 9, paddingVertical: 8, color: colors.text.primary, fontSize: 13 }} />
            </View>
            <View style={{ flex: 1, minWidth: 135 }}>
              <Text style={[styles.metaTxt, { marginBottom: 3 }]}>Conductor</Text>
              <TextInput value={alertDriverFilter} onChangeText={setAlertDriverFilter} placeholder="Buscar conductor" placeholderTextColor={colors.text.muted} autoCapitalize="words" style={{ backgroundColor: colors.surface.elevated, borderWidth: 1, borderColor: colors.surface.border, borderRadius: 7, paddingHorizontal: 9, paddingVertical: 8, color: colors.text.primary, fontSize: 13 }} />
            </View>
          </View>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            <TouchableOpacity onPress={() => setAppliedAlertFilters({ fecha_desde: alertDateFrom.trim(), fecha_hasta: alertDateTo.trim(), placa: alertPlateFilter.trim(), conductor: alertDriverFilter.trim() })} disabled={loading} style={styles.btnPrimary}>
              <Text style={styles.btnPrimaryText}>{loading ? "Consultando…" : "Aplicar filtros"}</Text>
            </TouchableOpacity>
            <TouchableOpacity onPress={() => { const today = tenantToday(tenantTz); setAlertDateFrom(today); setAlertDateTo(today); setAlertPlateFilter(""); setAlertDriverFilter(""); setAppliedAlertFilters({ fecha_desde: today, fecha_hasta: today, placa: "", conductor: "" }); }} style={styles.btnGhost}>
              <Text style={styles.btnGhostText}>Limpiar · Hoy</Text>
            </TouchableOpacity>
            <Text style={[styles.metaTxt, { marginLeft: "auto" }]}>{alertTotalCount} resultados</Text>
          </View>
        </View>
        {dvrLinkOpen && (
          <View style={{ marginTop: spacing.sm, padding: spacing.md, borderRadius: 10, borderWidth: 1, borderColor: colors.surface.border, backgroundColor: colors.surface.card }}>
            <Text style={[styles.sectionTitle, { marginBottom: 4 }]}>Registrar DVR / vehículo en mi empresa</Text>
            <Text style={[styles.metaTxt, { marginBottom: spacing.sm }]}>
              Ingresá los 6 dígitos identificadores del SIM (sin el último dígito que no aparece impreso). Validaremos que coincidan con un Terminal ID recibido por AVS-IA antes de permitir el registro. Solo aparecerán empleados cuyo rol o cargo sea Conductor.
            </Text>
            <View style={{ marginBottom: spacing.sm }}>
              <Text style={[styles.metaTxt, { marginBottom: 5, fontWeight: "700", color: colors.text.primary }]}>
                Identidad del grabador
              </Text>
              <SearchableRefSelect
                value={existingDvrIdInput}
                options={terminals.filter((item) => !!item.dvr_id).map((item) => ({
                  id: item.dvr_id,
                  nombre: `${item.dvr_id} · ${item.alias || item.terminal_id.slice(-6)}`,
                }))}
                labelKey="nombre"
                placeholder="Crear DVR nuevo o asociar a uno existente…"
                onChange={(value) => {
                  const selectedId = String(value || "");
                  setExistingDvrIdInput(selectedId);
                  const selected = terminals.find((item) => item.dvr_id === selectedId);
                  if (selected) {
                    setDvrNameInput(selected.alias || "");
                    setDvrPlateInput(selected.vehicle_plate || "");
                    setDvrVinInput(selected.vin || "");
                    setDvrDriverIdInput(selected.driver_id || "");
                  }
                }}
                testID="avs-ia-existing-dvr-select"
              />
              <Text style={[styles.metaTxt, { marginTop: 5 }]}>
                Podés identificar el equipo con los 6 dígitos del SIM o con el Terminal ID JT808 completo. Si no hay ICCID, el Terminal ID será el identificador de registro; nunca se asociará automáticamente por placa.
              </Text>
            </View>
            {[
              { label: "SIM (6 dígitos) o Terminal ID JT808 (6–20 dígitos)", value: dvrIdInput, setter: (value: string) => { setDvrIdInput(value.replace(/\D/g, "").slice(0, 20)); setDvrResolvedTerminal(null); setDvrLinkMessage(null); }, placeholder: "Ej. 123456 o 088127000001", required: true, autoCap: "none" as const },
              { label: "Marca y modelo del vehículo", value: dvrNameInput, setter: setDvrNameInput, placeholder: "Ej. Suzuki Dzire", required: true, autoCap: "words" as const },
              { label: "Placa del vehículo", value: dvrPlateInput, setter: setDvrPlateInput, placeholder: "Ej. M 123456", required: false, autoCap: "characters" as const },
              { label: "VIN del vehículo", value: dvrVinInput, setter: setDvrVinInput, placeholder: "Número de chasis / VIN", required: false, autoCap: "characters" as const },
            ].map((field) => (
              <View key={field.label} style={{ marginBottom: spacing.sm }}>
                <Text style={[styles.metaTxt, { marginBottom: 5, fontWeight: "700", color: colors.text.primary }]}>{field.label}{field.required ? " *" : ""}</Text>
                <TextInput
                  value={field.value}
                  onChangeText={field.setter}
                  placeholder={field.placeholder}
                  placeholderTextColor={colors.text.muted}
                  autoCapitalize={field.autoCap}
                  autoCorrect={false}
                  editable={!dvrLinking}
                  style={{ backgroundColor: colors.surface.elevated, color: colors.text.primary, borderWidth: 1, borderColor: colors.surface.border, borderRadius: 8, paddingHorizontal: 12, paddingVertical: 11, fontSize: 14 }}
                />
              </View>
            ))}
            <View style={{ marginBottom: spacing.sm }}>
              <Text style={[styles.metaTxt, { marginBottom: 5, fontWeight: "700", color: colors.text.primary }]}>Conductor asignado</Text>
              <SearchableRefSelect
                value={dvrDriverIdInput}
                options={drivers}
                labelKey="nombre"
                placeholder={drivers.length ? "Seleccionar conductor…" : "No hay empleados con rol o cargo Conductor"}
                onChange={(value) => setDvrDriverIdInput(String(value || ""))}
                testID="avs-ia-driver-select"
              />
              {dvrDriverIdInput ? (
                <Text style={[styles.metaTxt, { marginTop: 4 }]}>
                  {drivers.find((d) => d.id === dvrDriverIdInput)?.codigo_empleado || "Empleado seleccionado"}
                </Text>
              ) : null}
            </View>
            {dvrLinkMessage && (
              <View style={{ padding: 10, borderRadius: 8, marginBottom: spacing.sm, backgroundColor: dvrLinkMessage.ok ? "#DCFCE7" : "#FEE2E2", borderWidth: 1, borderColor: dvrLinkMessage.ok ? "#86EFAC" : "#FCA5A5" }}>
                <Text style={{ color: dvrLinkMessage.ok ? "#166534" : "#991B1B", fontSize: 13, fontWeight: "600" }}>
                  {dvrLinkMessage.ok ? "✓ " : "⚠ "}{dvrLinkMessage.text}
                </Text>
              </View>
            )}
            <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8, marginBottom: spacing.sm }}>
              <TouchableOpacity
                onPress={validateDvrSimDigits}
                disabled={dvrValidating || dvrLinking || dvrIdInput.replace(/\D/g, "").length !== 6}
                style={[styles.btnGhost, { opacity: dvrValidating || dvrLinking || dvrIdInput.replace(/\D/g, "").length !== 6 ? 0.55 : 1 }]}
                testID="avs-ia-validate-sim"
              >
                {dvrValidating ? <ActivityIndicator size="small" color={colors.text.primary} /> : <Text style={styles.btnGhostText}>Validar</Text>}
              </TouchableOpacity>
              {dvrResolvedTerminal ? (
                <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                  <CheckCircle2 size={18} color="#16A34A" />
                  <Text style={{ color: "#15803D", fontSize: 12, fontWeight: "700" }}>Terminal ID validado</Text>
                </View>
              ) : null}
            </View>
            <TouchableOpacity
              onPress={linkDvrToTenant}
              disabled={dvrLinking || dvrValidating || !dvrResolvedTerminal?.terminal_id || !dvrNameInput.trim()}
              style={[styles.btnPrimary, { alignSelf: "flex-start", opacity: dvrLinking || dvrValidating || !dvrResolvedTerminal?.terminal_id || !dvrNameInput.trim() ? 0.55 : 1, flexDirection: "row", alignItems: "center", gap: 8 }]}
              testID="avs-ia-link-dvr"
            >
              {dvrLinking ? <ActivityIndicator size="small" color="#fff" /> : <CheckCircle2 size={15} color="#fff" />}
              <Text style={styles.btnPrimaryText}>{dvrLinking ? "Vinculando DVR…" : "Agregar DVR a mi empresa"}</Text>
            </TouchableOpacity>
          </View>
        )}
      </View>

      {loading && terminals.length === 0 ? (
        <ActivityIndicator color={colors.tactical.telemetry} style={{ marginTop: spacing.md }} />
      ) : terminals.length === 0 ? (
        <Text style={styles.empty}>
          Aún no se ha registrado ninguna cámara. Configurá la cámara con host=
          <Text style={styles.strong}>este servidor</Text> y puerto{" "}
          <Text style={styles.strong}>6015</Text> (JT808-2013).
        </Text>
      ) : (
        terminals.map((t) => {
          const display = t.alias || shortId(t.terminal_id);
          const isRenaming = renameFor === t.terminal_id;
          const isExpanded = expandedCam === t.terminal_id;
          const recentlyActive = (t as any).recently_active === true;
          const secsAgo = (t as any).seconds_since_last_frame;
          const disabled = t.enabled === false;
          const statusLabel = disabled
            ? "INHABILITADO"
            : t.online
            ? "ONLINE"
            : recentlyActive
            ? `ACTIVA · ${secsAgo}s`
            : "OFFLINE";
          const statusColor = disabled
            ? colors.text.muted
            : t.online
            ? colors.tactical.safe
            : recentlyActive
            ? colors.tactical.telemetry
            : colors.text.muted;
          const canStartStream = !disabled && (t.online || recentlyActive);
          const camAlerts = alerts.filter((a) => a?.terminal_id === t.terminal_id);
          const isPending = t.terminal_id?.startsWith("unknown-");
          return (
            <View key={t.terminal_id} style={styles.termCard}>
              {/* Header fila: estado + nombre + contador + acciones */}
              <TouchableOpacity
                onPress={() => setExpandedCam(isExpanded ? null : t.terminal_id)}
                activeOpacity={0.7}
              >
                <View style={styles.rowBetween}>
                  <View style={[styles.rowAlign, { flex: 1, flexWrap: "wrap" }]}>
                    <Text style={styles.termId}>{display}</Text>
                    <Text
                      style={{
                        color: statusColor,
                        fontSize: 11,
                        fontWeight: "700",
                        marginLeft: spacing.xs,
                      }}
                    >
                      {statusLabel}
                    </Text>
                    {t.dvr_id ? (
                      <Text style={[styles.metaTxt, { marginLeft: spacing.sm, fontSize: 11, fontWeight: "800", color: colors.tactical.telemetry }]}>
                        DVR-ID: {t.dvr_id}
                      </Text>
                    ) : null}
                    {(t.active_iccid || t.sim_terminals?.find((sim) => sim.is_current)?.iccid || (t.active_terminal_id === t.terminal_id ? t.iccid : null)) ? (
                      <Text style={[styles.metaTxt, { marginLeft: spacing.sm, fontSize: 11, fontWeight: "700" }]}>
                        SIM activa: {t.active_sim_display_id || t.sim_terminals?.find((sim) => sim.is_current)?.sim_display_id || shortId(t.active_iccid || t.sim_terminals?.find((sim) => sim.is_current)?.iccid || t.iccid || "")}
                      </Text>
                    ) : null}
                  </View>
                  <View style={[styles.rowAlign, { gap: spacing.sm }]}>
                    <Text style={[styles.metaTxt, { fontSize: 11 }]}>{isExpanded ? "▼" : "▶"}</Text>
                    {camAlerts.length > 0 && (
                      <View
                        style={{
                          backgroundColor: colors.tactical.panic,
                          borderRadius: 10,
                          paddingHorizontal: 8,
                          paddingVertical: 3,
                        }}
                      >
                        <Text style={{ color: "#fff", fontSize: 11, fontWeight: "700" }}>
                          {camAlerts.length} {camAlerts.length === 1 ? "alerta" : "alertas"}
                        </Text>
                      </View>
                    )}
                  </View>
                </View>
                <Text style={styles.termMeta}>
                  {t.last_register_at || t.last_seen_at
                    ? `Última actividad: ${fmtDateTime(t.last_seen_at || t.last_register_at)}`
                    : "Sin registros"}
                  {t.last_peer ? ` · ${t.last_peer}` : ""}
                  {t.model ? ` · ${t.model}` : ""}
                  {t.vehicle_plate ? ` · Placa: ${t.vehicle_plate}` : ""}
                  {t.vin ? ` · VIN: ${t.vin}` : ""}
                  {t.driver_name ? ` · Conductor: ${t.driver_name}${t.driver_code ? " (" + t.driver_code + ")" : ""}` : ""}
                </Text>
              </TouchableOpacity>

              {(t.sim_terminals || []).some((sim) => !sim.is_current && sim.terminal_id !== t.active_terminal_id) && isExpanded && (
                <View style={{ marginTop: spacing.sm, padding: spacing.sm, borderWidth: 1, borderColor: colors.surface.border, borderRadius: 8 }}>
                  <Text style={[styles.metaTxt, { fontWeight: "800", marginBottom: 5 }]}>
                    SIM históricas
                  </Text>
                  {(t.sim_terminals || []).filter((sim) => !sim.is_current && sim.terminal_id !== t.active_terminal_id).map((sim) => (
                    <Text key={sim.terminal_id} style={[styles.metaTxt, { marginBottom: 3 }]}>
                      • {sim.sim_display_id || shortId(sim.iccid || sim.terminal_id)}
                      {sim.online ? " · En línea" : ""}
                    </Text>
                  ))}
                </View>
              )}

              {/* Si estamos eligiendo este terminal como destino de un merge */}
              {mergeMode && mergeMode.obsolete !== t.terminal_id && !isPending && (
                <TouchableOpacity
                  onPress={() => mergeInto(t.terminal_id, mergeMode.obsolete)}
                  style={[styles.btnPrimary, { marginTop: spacing.sm, alignSelf: "flex-start" }]}
                >
                  <Text style={styles.btnPrimaryText}>→ Fusionar {`"${shortId(mergeMode.obsolete)}"`} en esta</Text>
                </TouchableOpacity>
              )}

              {/* Botones de acción cuando expandida */}
              {!mergeMode && (
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, marginTop: spacing.sm }}>
                  <TouchableOpacity
                    onPress={() => {
                      setRenameFor(isRenaming ? null : t.terminal_id);
                      setEditDvrValues({
                        alias: t.alias || "",
                        vehicle_plate: t.vehicle_plate || "",
                        vin: t.vin || "",
                        driver_id: t.driver_id || "",
                      });
                    }}
                    style={styles.btnDvrAction}
                    testID={`avs-ia-rename-${t.terminal_id}`}
                  >
                    <Pencil size={13} color={colors.text.secondary} />
                    <Text style={styles.btnDvrActionText}>{isRenaming ? "Cancelar edición" : "Editar ficha"}</Text>
                  </TouchableOpacity>
                  <TouchableOpacity
                    onPress={() => toggleDvrEnabled(t)}
                    disabled={dvrActionBusy === t.terminal_id}
                    style={styles.btnDvrAction}
                    testID={`avs-ia-toggle-${t.terminal_id}`}
                  >
                    <Power size={13} color={disabled ? colors.tactical.safe : colors.text.secondary} />
                    <Text style={styles.btnDvrActionText}>{dvrActionBusy === t.terminal_id ? "Procesando…" : disabled ? "Habilitar DVR" : "Inhabilitar DVR"}</Text>
                  </TouchableOpacity>
                  <TouchableOpacity
                    onPress={() => setDeleteConfirmFor(deleteConfirmFor === t.terminal_id ? null : t.terminal_id)}
                    disabled={dvrActionBusy === t.terminal_id}
                    style={[styles.btnDvrAction, { borderColor: colors.tactical.panic }]}
                    testID={`avs-ia-delete-${t.terminal_id}`}
                  >
                    <Trash2 size={13} color={colors.tactical.panic} />
                    <Text style={[styles.btnDvrActionText, { color: colors.tactical.panic }]}>Eliminar</Text>
                  </TouchableOpacity>
                  {deleteConfirmFor === t.terminal_id && (
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 6, padding: 8, borderWidth: 1, borderColor: colors.tactical.panic, borderRadius: 8 }}>
                      <Text style={[styles.metaTxt, { flex: 1 }]}>Retirar DVR de tu empresa. Se conservan alertas e historial.</Text>
                      <TouchableOpacity onPress={() => setDeleteConfirmFor(null)} style={styles.btnGhost}>
                        <Text style={styles.btnGhostText}>Cancelar</Text>
                      </TouchableOpacity>
                      <TouchableOpacity onPress={() => deleteDvr(t)} disabled={dvrActionBusy === t.terminal_id} style={[styles.btnGhost, { backgroundColor: colors.tactical.panic }]}>
                        <Text style={[styles.btnGhostText, { color: "#fff" }]}>{dvrActionBusy === t.terminal_id ? "Eliminando…" : "Confirmar"}</Text>
                      </TouchableOpacity>
                    </View>
                  )}
                  {canStartStream && (
                    <TouchableOpacity
                      onPress={() => startStream(t.terminal_id, 2)}
                      style={styles.btnPrimary}
                      testID={`avs-ia-stream-${t.terminal_id}`}
                    >
                      <Play size={12} color="#fff" />
                      <Text style={styles.btnPrimaryText}>Iniciar video</Text>
                    </TouchableOpacity>
                  )}
                  {isPending && (
                    <TouchableOpacity
                      onPress={() => {
                        setMergeMode({ obsolete: t.terminal_id });
                        pushDbg(`🔗 Modo fusión: elegí una cámara real donde mover los datos de "${shortId(t.terminal_id)}"`);
                      }}
                      style={[styles.btnGhost, { borderColor: colors.tactical.telemetry }]}
                    >
                      <Text style={[styles.btnGhostText, { color: colors.tactical.telemetry }]}>🔗 Fusionar con otra</Text>
                    </TouchableOpacity>
                  )}
                </View>
              )}
              {mergeMode?.obsolete === t.terminal_id && (
                <View style={{ marginTop: spacing.sm, flexDirection: "row", gap: 6, alignItems: "center" }}>
                  <Text style={[styles.metaTxt, { flex: 1 }]}>
                    👆 Elegí abajo la cámara real donde mover los datos
                  </Text>
                  <TouchableOpacity onPress={() => setMergeMode(null)} style={styles.btnGhost}>
                    <Text style={styles.btnGhostText}>Cancelar</Text>
                  </TouchableOpacity>
                </View>
              )}
              {isRenaming && (
                <View style={{ marginTop: spacing.sm, padding: spacing.sm, borderWidth: 1, borderColor: colors.surface.border, borderRadius: 8, gap: 8 }}>
                  {[
                    { key: "alias", label: "Marca y modelo del vehículo", placeholder: "Ej. Suzuki Dzire", max: 80 },
                    { key: "vehicle_plate", label: "Placa", placeholder: "Ej. M 123456", max: 20 },
                    { key: "vin", label: "VIN", placeholder: "Número de chasis / VIN", max: 32 },
                  ].map((field) => (
                    <View key={field.key}>
                      <Text style={[styles.metaTxt, { marginBottom: 4, fontWeight: "700" }]}>{field.label}</Text>
                      <TextInput
                        value={(editDvrValues as any)[field.key]}
                        onChangeText={(value) => setEditDvrValues((prev) => ({ ...prev, [field.key]: value }))}
                        placeholder={field.placeholder}
                        placeholderTextColor={colors.text.muted}
                        autoCapitalize="characters"
                        autoCorrect={false}
                        keyboardType="default"
                        maxLength={field.max}
                        style={{ backgroundColor: colors.surface.elevated, borderWidth: 1, borderColor: colors.surface.border, borderRadius: 6, paddingHorizontal: 10, paddingVertical: 8, color: colors.text.primary, fontSize: 13 }}
                      />
                    </View>
                  ))}
                  <Text style={[styles.metaTxt, { fontWeight: "700" }]}>Conductor</Text>
                  <SearchableRefSelect
                    value={editDvrValues.driver_id}
                    options={drivers}
                    labelKey="nombre"
                    placeholder="Seleccionar conductor…"
                    onChange={(value) => setEditDvrValues((prev) => ({ ...prev, driver_id: String(value || "") }))}
                    testID={`avs-ia-edit-driver-${t.terminal_id}`}
                  />
                  <TouchableOpacity
                    onPress={() => renameTerminal(t.terminal_id)}
                    disabled={dvrActionBusy === t.terminal_id}
                    style={[styles.btnPrimary, { alignSelf: "flex-start", marginTop: 4 }]}
                  >
                    <Text style={styles.btnPrimaryText}>{dvrActionBusy === t.terminal_id ? "Guardando…" : "Guardar cambios"}</Text>
                  </TouchableOpacity>
                </View>
              )}

              {/* Eventos individuales de esta cámara — cada uno conserva su propia evidencia */}
              {isExpanded && (
                <View style={{ marginTop: spacing.sm }}>
                  <Text style={[styles.metaTxt, { marginBottom: 4, fontSize: 11 }]}>
                    <AlertTriangle size={11} color={colors.tactical.panic} />{" "}
                    Eventos individuales: {camAlerts.length}
                  </Text>
                  {camAlerts.length === 0 ? (
                    <Text style={[styles.empty, { fontSize: 11, paddingVertical: spacing.xs }]}>
                      Sin eventos registrados
                    </Text>
                  ) : (
                    camAlerts.map((a, i) => {
                      const typeInfo = _alarmTypeInfo(a);
                      const lat = typeof a?.lat === "number" ? a.lat.toFixed(6) : null;
                      const lon = typeof a?.lon === "number" ? a.lon.toFixed(6) : null;
                      const spd = typeof a?.speed_kmh === "number" ? a.speed_kmh.toFixed(1) : null;
                      const whenStr = fmtDateTime(a?.received_at);
                      const alertKey = a.id || `${t.terminal_id}_${a?.received_at ?? "sin-fecha"}_${a?.alarm_id ?? "sin-alarm-id"}_${i}`;
                      const isAlertOpen = expandedAlertId === alertKey && expandedCam === t.terminal_id;
                      return (
                        <View key={alertKey}>
                          <TouchableOpacity
                            onPress={() => setExpandedAlertId(isAlertOpen ? null : alertKey)}
                            style={[
                              styles.alertCard,
                              { borderLeftColor: typeInfo.color },
                              isAlertOpen && { borderBottomLeftRadius: 0, borderBottomRightRadius: 0, marginBottom: 0 },
                            ]}
                          >
                            <View style={styles.rowBetween}>
                              <Text style={styles.alertTitle}>
                                {typeInfo.icon} {a?.notification_title || typeInfo.label}
                              </Text>
                              <Text style={styles.metaTxt}>{whenStr}</Text>
                            </View>
                            <Text style={styles.alertMeta}>
                              {typeof a?.alarm_level === "number" ? `Nivel ${a.alarm_level}` : ""}
                              {a?.event_code ? ` · Código ${a.event_code}` : ""}
                              {lat && lon ? ` · ${lat}, ${lon}` : ""}
                              {spd !== null ? ` · ${spd} km/h` : ""}
                            </Text>
                            <Text style={[styles.metaTxt, { fontSize: 10, marginTop: 2 }]}>
                              {isAlertOpen ? "▼ Ocultar detalle" : "▶ Ver detalle"}
                            </Text>
                          </TouchableOpacity>
                          {isAlertOpen && (
                            <AlertInlineDetail
                              alert={a}
                              color={typeInfo.color}
                              fmtDateTime={fmtDateTime}
                              termLabel={display}
                              onViewPhoto={() => a.id && openAlertEvidence(a.id, "photo")}
                              onViewVideo={() => a.id && openAlertEvidence(a.id, "video")}
                              onRequestVideo={() => a.id && requestAlertVideo(a.id)}
                              onConfirmVideo={() => a.id && confirmAlertVideo(a.id)}
                              requestVideoBusy={videoRequestBusyId === a.id}
                              videoConfirmBusy={videoConfirmBusyId === a.id}
                              onViewCamera={() => startStream(t.terminal_id, getAvsIaEventChannel(a))}
                              cameraChannel={getAvsIaEventChannel(a)}
                            />
                          )}
                        </View>
                      );
                    })
                  )}
                </View>
              )}
            </View>
          );
        })
      )}

      {/* Formulario de generación de config.xml */}
      {cfgGenOpen && (
        <ConfigXmlGenerator onClose={() => setCfgGenOpen(false)} />
      )}
    </ScrollView>
  );
}

// ─────────────────────────────────────────────────────────────────────────
// Detalle inline de alerta — se expande dentro del card tocado, sin overlay
// ─────────────────────────────────────────────────────────────────────────
function AlertInlineDetail({
  alert,
  color,
  fmtDateTime,
  termLabel,
  onViewPhoto,
  onViewVideo,
  onRequestVideo,
  onConfirmVideo,
  requestVideoBusy,
  videoConfirmBusy,
  onViewCamera,
  cameraChannel,
}: {
  alert: AvsIaAlert;
  color: string;
  fmtDateTime: (iso: string | null | undefined) => string;
  termLabel: string;
  onViewPhoto: () => void;
  onViewVideo: () => void;
  onRequestVideo: () => void;
  onConfirmVideo: () => void;
  requestVideoBusy: boolean;
  videoConfirmBusy: boolean;
  onViewCamera: () => void;
  cameraChannel: number;
}) {
  const rows: [string, string][] = [];
  const addRow = (k: string, v: string | number | null | undefined) => {
    if (v !== null && v !== undefined && v !== "" && v !== "?") rows.push([k, String(v)]);
  };
  addRow("ID de evento", alert.id);
  addRow("Vehículo", termLabel);
  addRow("Identificador DVR", getAvsIaTerminalSuffix(alert.terminal_id) || "?");
  addRow("Recibida", fmtDateTime(alert.received_at));
  if (typeof alert.alarm_state === "number") {
    addRow(
      "Estado del evento",
      alert.alarm_state === 0 ? "Inicio" : alert.alarm_state === 1 ? "En curso" : alert.alarm_state === 2 ? "Finalizado" : String(alert.alarm_state),
    );
  } else if (alert.event_status) {
    addRow("Estado del evento", alert.event_status === "START" ? "Inicio" : alert.event_status === "END" ? "Finalizado" : alert.event_status === "PUNTUAL" ? "Detección puntual" : alert.event_status);
  }
  if (typeof alert.alarm_level === "number") {
    addRow(
      "Nivel",
      alert.alarm_level === 1 ? "baja" : alert.alarm_level === 2 ? "media" : alert.alarm_level === 3 ? "alta" : String(alert.alarm_level),
    );
  }
  addRow("Alarm ID", alert.alarm_id);
  if (typeof alert.lat === "number" && typeof alert.lon === "number") {
    addRow("Ubicación", `${alert.lat.toFixed(6)}, ${alert.lon.toFixed(6)}`);
  }
  if (typeof alert.speed_kmh === "number") addRow("Velocidad", `${alert.speed_kmh.toFixed(1)} km/h`);
  if (alert.source === "jt808_0x0B12") {
    addRow("Origen", "Grabador Streamax · evento de IA");
  } else if (alert.source) {
    addRow("Origen", alert.source);
  }
  return (
    <View
      style={{
        backgroundColor: colors.surface.elevated,
        borderLeftWidth: 4,
        borderLeftColor: color,
        borderBottomLeftRadius: 6,
        borderBottomRightRadius: 6,
        padding: spacing.sm,
        marginBottom: spacing.sm,
      }}
    >
      {rows.map(([k, v]) => (
        <View key={k} style={{ flexDirection: "row", marginBottom: 3 }}>
          <Text style={{ color: colors.text.muted, fontSize: 11, width: 110 }}>{k}</Text>
          <Text style={{ color: colors.text.primary, fontSize: 12, flex: 1 }} selectable>
            {v}
          </Text>
        </View>
      ))}
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, marginTop: spacing.sm }}>
        <TouchableOpacity
          onPress={onViewCamera}
          style={{ backgroundColor: "#D97706", borderRadius: 6, paddingHorizontal: 12, paddingVertical: 8 }}
        >
          <Text style={{ color: "#FFFFFF", fontSize: 12, fontWeight: "700" }}>Ver cámara CH{cameraChannel}</Text>
        </TouchableOpacity>
        <TouchableOpacity
          onPress={onViewPhoto}
          style={{ backgroundColor: "#0F766E", borderRadius: 6, paddingHorizontal: 12, paddingVertical: 8 }}
        >
          <Text style={{ color: "#FFFFFF", fontSize: 12, fontWeight: "700" }}>Ver foto</Text>
        </TouchableOpacity>
        {(() => {
          // El operador puede solicitar el clip mientras no esté disponible.
          // Cuando el DVR confirma FTP, verificamos la ingestión; al estar en Bucket, reproducimos.
          const videoReady = alert.video_status === "uploaded" && !!alert.video_completo_key;
          const stage = String(alert.video_status || "");
          const inFlight = ["query_pending", "download_queued", "download_sent", "ftp_transferring", "ftp_received"].includes(stage);
          const receivedBytes = Math.max(0, Number(alert.video_transfer_bytes || 0));
          const totalBytes = Math.max(0, Number(alert.video_transfer_total_bytes || 0));
          // If the DVR announces a total, use the real byte ratio. Otherwise
          // the bar advances monotonically with actual bytes received and
          // stays below 95% until MyStorage confirms the final MP4.
          const transferProgress = totalBytes > 0
            ? Math.min(94, Math.round((receivedBytes / totalBytes) * 94))
            : receivedBytes > 0
              ? Math.min(90, Math.max(8, Math.round(8 + Math.log2(receivedBytes / 65536 + 1) * 8)))
              : 6;
          const progress = videoReady ? 100
            : stage === "ftp_received" ? 95
            : stage === "ftp_transferring" ? transferProgress
            : stage === "download_sent" ? 6
            : stage === "download_queued" ? 4
            : stage === "query_pending" ? 3
            : requestVideoBusy ? 3 : 0;
          const label = videoReady
            ? "Ver video"
            : stage === "waiting_event_end"
              ? "Solicitar evento"
              : inFlight
                ? "Video solicitado"
              : stage === "ftp_failed" || stage === "download_failed"
                ? "Reintentar video"
                : stage === "ftp_not_configured"
                  ? "FTP no configurado"
                  : requestVideoBusy
                    ? "Solicitando…"
                    : "Solicitar Video";
          const action = videoReady ? onViewVideo : (stage === "ftp_received" ? onConfirmVideo : onRequestVideo);
          const disabled = requestVideoBusy || videoConfirmBusy || inFlight || stage === "ftp_not_configured";
          return (
            <TouchableOpacity
              onPress={action}
              disabled={disabled}
              style={{ backgroundColor: videoReady ? "#15803D" : "#64748B", borderRadius: 6, paddingHorizontal: 12, paddingVertical: 8, minWidth: 132, overflow: "hidden", opacity: disabled && !videoReady ? 0.88 : 1 }}
              testID={`avs-ia-alert-video-${alert.id || "unknown"}`}
            >
              {progress > 0 && !videoReady && (
                <View pointerEvents="none" style={{ position: "absolute", left: 0, top: 0, bottom: 0, width: `${progress}%`, backgroundColor: "#16A34A", opacity: 0.95 }} />
              )}
              <Text style={{ color: "#FFFFFF", fontSize: 12, fontWeight: "700", textAlign: "center" }}>{label}</Text>
            </TouchableOpacity>
          );
        })()}
      </View>
      {alert.raw_hex && (
        <>
          <Text style={{ color: colors.text.muted, fontSize: 10, marginTop: 6, marginBottom: 2 }}>
            Payload (hex)
          </Text>
          <Text
            selectable
            style={{
              fontFamily: Platform.select({ ios: "Menlo", android: "monospace", default: "monospace" }) as any,
              fontSize: 9,
              color: colors.text.secondary,
              backgroundColor: colors.surface.card,
              padding: 6,
              borderRadius: 4,
            }}
          >
            {alert.raw_hex}
          </Text>
        </>
      )}
    </View>
  );
}

// ─────────────────────────────────────────────────────────────────────────
// Generador de config.xml para Streamax AD Plus — Fase 2H
// El user llena 4 campos, confirmamos, y descargamos XML listo para subir
// al DVR por USB (FAT32). Al insertarlo, el DVR auto-importa y reinicia.
// ─────────────────────────────────────────────────────────────────────────
function ConfigXmlGenerator({ onClose }: { onClose: () => void }) {
  const [phone, setPhone] = useState("010001");
  const [deviceId, setDeviceId] = useState("AD001");
  const [plate, setPlate] = useState("");
  const [serverIp, setServerIp] = useState("iriguchi.proxy.rlwy.net");
  const [serverPort, setServerPort] = useState("20541");
  const [xml, setXml] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  // Toma un string arbitrario (serial con letras, IMEI con separadores, etc.)
  // y devuelve solo sus dígitos. Trunca a 20 porque es el max del campo BCD.
  const digitsOnly = (s: string) => s.replace(/\D/g, "").slice(0, 20);

  const generate = async () => {
    setErr(null);
    setXml(null);
    const cleanPhone = digitsOnly(phone);
    if (cleanPhone.length < 6) {
      setErr("Terminal Phone Number necesita ≥ 6 dígitos después de limpiar letras y símbolos");
      return;
    }
    try {
      const token = await getToken();
      const r: any = await apiPost("/api/avs-ia/generate-config-xml", token, {
        terminal_phone_number: cleanPhone,
        device_id: deviceId.trim(),
        vehicle_plate: plate.trim(),
        server_ip: serverIp.trim(),
        server_port: parseInt(serverPort, 10),
      });
      setXml(r?.xml || "");
    } catch (e: any) {
      setErr(e?.message || String(e));
    }
  };

  const download = () => {
    if (!xml) return;
    try {
      // Web: crea un Blob y dispara descarga programática. En RN nativo este
      // helper no corre, pero el XML queda visible para copy-paste.
      const w = window as unknown as { Blob: any; URL: any; document: any };
      const blob = new w.Blob([xml], { type: "application/xml" });
      const url = w.URL.createObjectURL(blob);
      const a = w.document.createElement("a");
      a.href = url;
      a.download = "config.xml";
      a.click();
      w.URL.revokeObjectURL(url);
    } catch (e: any) {
      setErr(`No pude descargar: ${e?.message}`);
    }
  };

  return (
    <View
      style={{
        marginTop: spacing.md,
        padding: spacing.md,
        backgroundColor: colors.surface.card,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: colors.tactical.telemetry,
      }}
    >
      <View style={styles.rowBetween}>
        <Text style={{ ...(typography.h3 as object), color: colors.tactical.telemetry }}>
          🛠 Generar config.xml para Streamax AD Plus
        </Text>
        <TouchableOpacity onPress={onClose}>
          <Text style={{ color: colors.text.muted, fontSize: 18 }}>✕</Text>
        </TouchableOpacity>
      </View>
      <Text style={[styles.metaTxt, { marginBottom: spacing.sm }]}>
        Pegalo en la raíz de un USB FAT32 e insertalo en el DVR. En 30s se auto-importa y reinicia.
      </Text>

      {[
        { label: "Terminal Phone Number (6-20 dígitos — podés usar Serial, IMEI o tu propio ID)", value: phone, set: setPhone, hint: "ej. 010001 · o 866425049123456 (IMEI) · o SMX2508156000 (Serial)" },
        { label: "Device ID (alfanum)", value: deviceId, set: setDeviceId, hint: "ej. AD001" },
        { label: "Vehicle Plate", value: plate, set: setPlate, hint: "ej. ABC123" },
        { label: "Server IP (host JT808)", value: serverIp, set: setServerIp, hint: "iriguchi.proxy.rlwy.net" },
        { label: "Server Port", value: serverPort, set: setServerPort, hint: "20541" },
      ].map((f) => (
        <View key={f.label} style={{ marginBottom: 6 }}>
          <Text style={{ color: colors.text.muted, fontSize: 11 }}>{f.label}</Text>
          <TextInput
            value={f.value}
            onChangeText={f.set}
            placeholder={f.hint}
            placeholderTextColor={colors.text.tertiary}
            style={{
              borderWidth: 1,
              borderColor: colors.surface.border,
              borderRadius: 4,
              padding: 6,
              color: colors.text.primary,
              fontSize: 13,
              marginTop: 2,
            }}
          />
        </View>
      ))}
      <Text style={{ color: colors.text.muted, fontSize: 10, marginTop: 4, marginBottom: 2 }}>
        💡 Al generar, limpiamos letras/guiones del Phone Number para dejar solo dígitos (compatible BCD).
      </Text>

      <TouchableOpacity
        onPress={generate}
        style={[styles.btnPrimary, { marginTop: spacing.sm, alignSelf: "flex-start" }]}
      >
        <Text style={styles.btnPrimaryText}>Generar XML</Text>
      </TouchableOpacity>

      {err && (
        <Text style={{ color: colors.tactical.panic, fontSize: 12, marginTop: spacing.sm }}>
          ✗ {err}
        </Text>
      )}

      {xml && (
        <>
          <Text style={{ color: colors.tactical.safe, fontSize: 12, marginTop: spacing.sm }}>
            ✓ XML generado
          </Text>
          <Text
            selectable
            style={{
              fontFamily: Platform.select({ ios: "Menlo", android: "monospace", default: "monospace" }) as any,
              fontSize: 10,
              color: colors.text.secondary,
              backgroundColor: colors.surface.elevated,
              padding: spacing.sm,
              borderRadius: 4,
              marginTop: 6,
              maxHeight: 220,
            }}
          >
            {xml}
          </Text>
          <TouchableOpacity
            onPress={download}
            style={[styles.btnPrimary, { marginTop: spacing.sm, alignSelf: "flex-start" }]}
          >
            <Text style={styles.btnPrimaryText}>⬇ Descargar config.xml</Text>
          </TouchableOpacity>
        </>
      )}
    </View>
  );
}

// ─────────────────────────────────────────────────────────────────────────
// Video player modal — reproduce HLS del ZLMediaKit (publicado por la
// cámara tras recibir el 0x9101). Solo web usando hls.js; en nativo
// quedaría a implementar con expo-video (no bloqueante para MVP).
// ─────────────────────────────────────────────────────────────────────────

const styles = StyleSheet.create({
  container: { flex: 1, padding: spacing.md },
  header: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
    marginBottom: spacing.md,
  },
  title: {
    ...(typography.h3 as object),
    color: colors.text.primary,
    flex: 1,
  },
  iconBtn: { padding: spacing.xs },
  card: {
    backgroundColor: colors.surface.card,
    borderRadius: radius.md,
    padding: spacing.md,
    borderWidth: 1,
    borderColor: colors.surface.border,
    marginBottom: spacing.md,
  },
  rowBetween: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: spacing.sm,
  },
  rowAlign: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.xs,
  },
  statusTxt: {
    color: colors.text.secondary,
    fontSize: 13,
  },
  metaTxt: {
    color: colors.text.muted,
    fontSize: 12,
  },
  strong: { color: colors.text.primary, fontWeight: "700" },
  sectionHdr: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.xs,
    marginTop: spacing.md,
    marginBottom: spacing.sm,
  },
  sectionTitle: {
    color: colors.text.secondary,
    fontWeight: "700",
    fontSize: 13,
    textTransform: "uppercase",
    letterSpacing: 0.5,
  },
  sectionBadge: {
    color: colors.text.muted,
    fontSize: 12,
    backgroundColor: colors.surface.elevated,
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 10,
  },
  empty: {
    color: colors.text.muted,
    fontSize: 12,
    fontStyle: "italic",
    textAlign: "center",
    paddingVertical: spacing.md,
  },
  alertCard: {
    backgroundColor: colors.surface.elevated,
    borderRadius: radius.sm,
    padding: spacing.sm,
    borderLeftWidth: 3,
    borderLeftColor: colors.tactical.panic,
    marginBottom: spacing.xs,
  },
  alertTitle: { color: colors.text.primary, fontWeight: "600", fontSize: 13 },
  alertMeta: { color: colors.text.muted, fontSize: 11, marginTop: 2 },
  termCard: {
    backgroundColor: colors.surface.card,
    borderRadius: radius.sm,
    padding: spacing.sm,
    borderWidth: 1,
    borderColor: colors.surface.border,
    marginBottom: spacing.xs,
  },
  termId: {
    color: colors.text.primary,
    fontSize: 14,
    fontWeight: "700",
    fontFamily: "monospace",
  },
  termMeta: {
    color: colors.text.muted,
    fontSize: 11,
    marginTop: 4,
  },
  btnGhost: {
    paddingVertical: 6,
    paddingHorizontal: spacing.sm,
    borderRadius: radius.sm,
    borderWidth: 1,
    borderColor: colors.surface.border,
  },
  btnGhostText: { color: colors.text.secondary, fontSize: 12, fontWeight: "600" },
  btnDvrAction: {
    width: 132,
    minHeight: 34,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    paddingVertical: 6,
    paddingHorizontal: 8,
    borderRadius: radius.sm,
    borderWidth: 1,
    borderColor: colors.surface.border,
  },
  btnDvrActionText: {
    color: colors.text.secondary,
    fontSize: 12,
    fontWeight: "600",
    textAlign: "center",
  },
  btnPrimary: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingVertical: 6,
    paddingHorizontal: 10,
    borderRadius: radius.sm,
    backgroundColor: colors.tactical.telemetry,
  },
  btnPrimaryText: { color: "#fff", fontSize: 12, fontWeight: "700" },
});
