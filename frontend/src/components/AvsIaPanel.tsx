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
} from "react-native";
import { Camera, Wifi, WifiOff, Play, AlertTriangle, RefreshCw, CheckCircle2, XCircle } from "lucide-react-native";
import { colors, spacing, radius, typography } from "@/src/theme";
import { getBaseUrl, TOKEN_KEY } from "@/src/api/client";
import { storage } from "@/src/utils/storage";
import { useAuth } from "@/src/context/AuthContext";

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
  last_register_at?: string | null;
  last_seen_at?: string | null;
  last_peer?: string | null;
  online: boolean;
  alias?: string | null;
  model?: string | null;
  manufacturer?: string | null;
  firmware_version?: string | null;
  iccid?: string | null;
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
  alarm_type?: number | null;        // 1=DMS 2=ADAS 3=FR 4=BSD 5=panel
  alarm_type_label?: string | null;  // "DMS (fatiga/distracción)" etc.
  alarm_level?: number | null;       // 1=baja 2=media 3=alta
  raw_hex?: string | null;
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
  // 0x0B12 — Streamax custom AI
  if (a?.source === "jt808_0x0B12" || typeof a?.alarm_type === "number") {
    switch (a?.alarm_type) {
      case 0x01: return { icon: "😴", label: "DMS · fatiga/distracción", color: "#F59E0B" };
      case 0x02: return { icon: "⚠️", label: "ADAS · colisión/carril", color: "#EF4444" };
      case 0x03: return { icon: "👤", label: "Reconocimiento facial",   color: "#3B82F6" };
      case 0x04: return { icon: "🚫", label: "BSD · punto ciego",       color: "#8B5CF6" };
      case 0x05: return { icon: "👥", label: "Panel · ocupación",        color: "#10B981" };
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
  const [loading, setLoading] = useState(false);
  const [zlmResult, setZlmResult] = useState<string | null>(null);
  // Panel de debug visible IN-SITU — en lugar de depender de Alert.alert
  // (que en React Native Web dentro de iframe puede estar bloqueado).
  const [dbgLines, setDbgLines] = useState<string[]>([]);
  const [expandedAlertIdx, setExpandedAlertIdx] = useState<number | null>(null);
  const [cfgGenOpen, setCfgGenOpen] = useState(false);
  const [renameFor, setRenameFor] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [expandedCam, setExpandedCam] = useState<string | null>(null);
  const [mergeMode, setMergeMode] = useState<{ obsolete: string } | null>(null);

  // Tenant timezone — toda hora que se muestra al usuario tiene que ir
  // en la TZ configurada en Empresa (no en la del navegador). Si la
  // empresa no tiene TZ configurada, caemos a la del browser.
  const { empresa } = useAuth();
  const tenantTz = empresa?.timezone || null;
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
    const ts = new Date().toLocaleTimeString();
    setDbgLines((prev) => [`[${ts}] ${line}`, ...prev].slice(0, 30));
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const token = await getToken();
      const [s, t, a] = await Promise.all([
        apiGet<StatusRes>("/api/avs-ia/status", token),
        apiGet<{ terminals: Terminal[] }>("/api/avs-ia/terminals", token),
        apiGet<{ alertas: AvsIaAlert[] }>("/api/avs-ia/alerts?estado=activa", token),
      ]);
      setStatus(s);
      setTerminals(t.terminals || []);
      setAlerts(a.alertas || []);
    } catch (e: any) {
      Alert.alert("Error", e?.message || String(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
    const id = setInterval(load, 8000);
    return () => clearInterval(id);
  }, [load]);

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

  const [streamPlayer, setStreamPlayer] = useState<{ terminal_id: string; hls_url: string | null; flv_url: string | null; stream_id: string | null } | null>(null);

  const startStream = async (terminal_id: string) => {
    pushDbg(`🎥 Stream → POST /api/avs-ia/stream/start terminal=${terminal_id}`);
    try {
      const token = await getToken();
      const r: any = await apiPost("/api/avs-ia/stream/start", token, {
        terminal_id,
        channel: 1,
        data_type: 0,
        stream_type: 0,
      });
      pushDbg(`✓ Stream enviado (seq=${r?.seq ?? r?.command_id}). HLS=${r?.hls_url ?? "sin ZLM_PUBLIC_URL"}`);
      if (r?.hls_url || r?.flv_url) {
        setStreamPlayer({
          terminal_id,
          hls_url: r.hls_url || null,
          flv_url: r.flv_url || null,
          stream_id: r.stream_id || null,
        });
      } else {
        Alert.alert(
          "Streaming iniciado",
          `Comando enviado pero no hay ZLM_PUBLIC_URL configurada para reproducir. Cmd id: ${r?.command_id ?? r?.seq}`,
        );
      }
    } catch (e: any) {
      pushDbg(`✗ Stream ERROR — ${e?.message || String(e)}`);
      Alert.alert("Error", e?.message || String(e));
    }
  };

  const renameTerminal = async (terminal_id: string, alias: string) => {
    pushDbg(`✏️  Rename → ${terminal_id} = "${alias}"`);
    try {
      const token = await getToken();
      const r: any = await apiPost(
        `/api/avs-ia/terminals/${encodeURIComponent(terminal_id)}/rename`,
        token,
        { alias },
      );
      pushDbg(`✓ Renombrada. modified=${r?.modified}`);
      setRenameFor(null);
      setRenameValue("");
      await load();
    } catch (e: any) {
      pushDbg(`✗ Rename ERROR — ${e?.message || String(e)}`);
      Alert.alert("Error", e?.message || String(e));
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
    if (id.length > 10) return `…${id.slice(-8)}`;
    return id;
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
          <TouchableOpacity onPress={mongoWiring} style={styles.btnGhost} testID="avs-ia-mongo-wiring">
            <Text style={styles.btnGhostText}>🧪 Diagnóstico Mongo</Text>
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
            AVS IA Panel · build v3.7 · tz={tenantTz || "browser"} · BACKEND_URL={BACKEND_URL || "(vacío!)"}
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
        <Text style={styles.sectionTitle}>Cámaras</Text>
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
          const statusLabel = t.online
            ? "ONLINE"
            : recentlyActive
            ? `ACTIVA · ${secsAgo}s`
            : "OFFLINE";
          const statusColor = t.online
            ? colors.tactical.safe
            : recentlyActive
            ? colors.tactical.telemetry
            : colors.text.muted;
          const canStartStream = t.online || recentlyActive;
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
                    {t.online ? (
                      <CheckCircle2 size={16} color={colors.tactical.safe} />
                    ) : recentlyActive ? (
                      <Wifi size={16} color={colors.tactical.telemetry} />
                    ) : (
                      <XCircle size={16} color={colors.text.muted} />
                    )}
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
                    {camAlerts.length > 0 && (
                      <View
                        style={{
                          marginLeft: spacing.sm,
                          backgroundColor: colors.tactical.panic,
                          borderRadius: 10,
                          paddingHorizontal: 8,
                          paddingVertical: 2,
                        }}
                      >
                        <Text style={{ color: "#fff", fontSize: 11, fontWeight: "700" }}>
                          {camAlerts.length} {camAlerts.length === 1 ? "alerta" : "alertas"}
                        </Text>
                      </View>
                    )}
                    {t.alias && (
                      <Text style={[styles.metaTxt, { marginLeft: spacing.xs, fontSize: 10 }]}>
                        · ID: {shortId(t.terminal_id)}
                      </Text>
                    )}
                  </View>
                  <Text style={[styles.metaTxt, { fontSize: 11 }]}>
                    {isExpanded ? "▼" : "▶"}
                  </Text>
                </View>
                <Text style={styles.termMeta}>
                  {t.last_register_at || t.last_seen_at
                    ? `Última actividad: ${fmtDateTime(t.last_seen_at || t.last_register_at)}`
                    : "Sin registros"}
                  {t.last_peer ? ` · ${t.last_peer}` : ""}
                  {t.model ? ` · ${t.model}` : ""}
                </Text>
              </TouchableOpacity>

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
              {isExpanded && !mergeMode && (
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, marginTop: spacing.sm }}>
                  <TouchableOpacity
                    onPress={() => {
                      setRenameFor(isRenaming ? null : t.terminal_id);
                      setRenameValue(t.alias || "");
                    }}
                    style={styles.btnGhost}
                    testID={`avs-ia-rename-${t.terminal_id}`}
                  >
                    <Text style={styles.btnGhostText}>{isRenaming ? "Cancelar" : "✏️ Renombrar"}</Text>
                  </TouchableOpacity>
                  {canStartStream && (
                    <TouchableOpacity
                      onPress={() => startStream(t.terminal_id)}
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
                <View style={{ flexDirection: "row", marginTop: spacing.sm, gap: 6 }}>
                  <TextInput
                    value={renameValue}
                    onChangeText={setRenameValue}
                    placeholder="Ej: Cámara 42 · camión Toyota"
                    placeholderTextColor={colors.text.muted}
                    style={{
                      flex: 1,
                      backgroundColor: colors.surface.elevated,
                      borderWidth: 1,
                      borderColor: colors.surface.border,
                      borderRadius: 6,
                      paddingHorizontal: 10,
                      paddingVertical: 8,
                      color: colors.text.primary,
                      fontSize: 13,
                    }}
                    maxLength={80}
                  />
                  <TouchableOpacity
                    onPress={() => renameTerminal(t.terminal_id, renameValue.trim())}
                    style={styles.btnPrimary}
                  >
                    <Text style={styles.btnPrimaryText}>Guardar</Text>
                  </TouchableOpacity>
                </View>
              )}

              {/* Alertas de esta cámara — se despliegan al abrir el card */}
              {isExpanded && (
                <View style={{ marginTop: spacing.sm }}>
                  <Text style={[styles.metaTxt, { marginBottom: 4, fontSize: 11 }]}>
                    <AlertTriangle size={11} color={colors.tactical.panic} />{" "}
                    Alertas activas de esta cámara: {camAlerts.length}
                  </Text>
                  {camAlerts.length === 0 ? (
                    <Text style={[styles.empty, { fontSize: 11, paddingVertical: spacing.xs }]}>
                      Sin alertas activas
                    </Text>
                  ) : (
                    camAlerts.map((a, i) => {
                      const typeInfo = _alarmTypeInfo(a);
                      const lat = typeof a?.lat === "number" ? a.lat.toFixed(6) : null;
                      const lon = typeof a?.lon === "number" ? a.lon.toFixed(6) : null;
                      const spd = typeof a?.speed_kmh === "number" ? a.speed_kmh.toFixed(1) : null;
                      const whenStr = fmtDateTime(a?.received_at);
                      const alertKey = `${t.terminal_id}_${a?.received_at ?? i}_${i}`;
                      const isAlertOpen = expandedAlertIdx === i && expandedCam === t.terminal_id;
                      return (
                        <View key={alertKey}>
                          <TouchableOpacity
                            onPress={() => setExpandedAlertIdx(isAlertOpen ? null : i)}
                            style={[
                              styles.alertCard,
                              { borderLeftColor: typeInfo.color },
                              isAlertOpen && { borderBottomLeftRadius: 0, borderBottomRightRadius: 0, marginBottom: 0 },
                            ]}
                          >
                            <View style={styles.rowBetween}>
                              <Text style={styles.alertTitle}>
                                {typeInfo.icon} {typeInfo.label}
                              </Text>
                              <Text style={styles.metaTxt}>{whenStr}</Text>
                            </View>
                            <Text style={styles.alertMeta}>
                              {typeof a?.alarm_level === "number" ? `Nivel ${a.alarm_level}` : ""}
                              {lat && lon ? ` · ${lat}, ${lon}` : ""}
                              {spd !== null ? ` · ${spd} km/h` : ""}
                              {(a as any)?.hits > 1 ? ` · ${(a as any).hits} repeticiones` : ""}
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
      {/* Player de video en modal */}
      {streamPlayer && (
        <VideoPlayerModal
          terminalId={streamPlayer.terminal_id}
          hlsUrl={streamPlayer.hls_url}
          flvUrl={streamPlayer.flv_url}
          streamId={streamPlayer.stream_id}
          onClose={() => setStreamPlayer(null)}
        />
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
}: {
  alert: AvsIaAlert;
  color: string;
  fmtDateTime: (iso: string | null | undefined) => string;
  termLabel: string;
}) {
  const rows: [string, string][] = [];
  const addRow = (k: string, v: string | number | null | undefined) => {
    if (v !== null && v !== undefined && v !== "" && v !== "?") rows.push([k, String(v)]);
  };
  addRow("Cámara", termLabel);
  addRow("Terminal ID", alert.terminal_id);
  addRow("Recibida", fmtDateTime(alert.received_at));
  addRow("Hora dispositivo", fmtDateTime(alert.device_time));
  if (typeof alert.alarm_state === "number") {
    addRow(
      "Estado",
      alert.alarm_state === 0 ? "inicio" : alert.alarm_state === 1 ? "en curso" : alert.alarm_state === 2 ? "fin" : String(alert.alarm_state),
    );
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
  if ((alert.hits ?? 1) > 1) addRow("Repeticiones", alert.hits);
  addRow("Fuente", alert.source);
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
function VideoPlayerModal({
  terminalId,
  hlsUrl,
  flvUrl,
  streamId,
  onClose,
}: {
  terminalId: string;
  hlsUrl: string | null;
  flvUrl: string | null;
  streamId: string | null;
  onClose: () => void;
}) {
  const [status, setStatus] = useState("Iniciando stream… (la cámara tarda ~3-5s en empezar a pushear)");
  const [err, setErr] = useState<string | null>(null);
  const [talkback, setTalkback] = useState<"idle" | "connecting" | "live" | "error">("idle");
  const [talkbackErr, setTalkbackErr] = useState<string | null>(null);
  const videoRef = React.useRef<any>(null);
  const hlsRef = React.useRef<any>(null);
  const pcRef = React.useRef<any>(null);
  const micStreamRef = React.useRef<any>(null);

  React.useEffect(() => {
    if (Platform.OS !== "web" || !hlsUrl) return;
    const video = videoRef.current;
    if (!video) return;
    let cancelled = false;
    let retryTimer: any = null;

    const tryPlay = (attempt: number) => {
      if (cancelled) return;
      setStatus(`Intentando conectar HLS… (intento ${attempt})`);
      // Safari/iOS soporta HLS nativo
      const canNative = video.canPlayType && video.canPlayType("application/vnd.apple.mpegurl");
      if (canNative) {
        video.src = hlsUrl;
        video.play().catch(() => {/* require user gesture */});
        setStatus("Stream en vivo (HLS nativo)");
        return;
      }
      // Chrome/Firefox: cargar hls.js dinámicamente
      const w = window as any;
      if (!w.Hls) {
        const s = w.document.createElement("script");
        s.src = "https://cdn.jsdelivr.net/npm/hls.js@1.5.17/dist/hls.min.js";
        s.onload = () => tryPlay(attempt);
        s.onerror = () => setErr("No se pudo cargar hls.js desde CDN");
        w.document.head.appendChild(s);
        return;
      }
      try {
        if (hlsRef.current) {
          hlsRef.current.destroy();
        }
        const hls = new w.Hls({ liveSyncDurationCount: 2, lowLatencyMode: true });
        hlsRef.current = hls;
        hls.loadSource(hlsUrl);
        hls.attachMedia(video);
        hls.on(w.Hls.Events.MANIFEST_PARSED, () => {
          setStatus("Stream en vivo");
          video.play().catch(() => {/* user gesture */});
        });
        hls.on(w.Hls.Events.ERROR, (_e: any, data: any) => {
          if (data?.fatal) {
            if (attempt < 10) {
              retryTimer = setTimeout(() => tryPlay(attempt + 1), 2000);
            } else {
              setErr(`HLS error: ${data?.details ?? data?.type ?? "desconocido"}`);
            }
          }
        });
      } catch (e: any) {
        setErr(`hls.js init: ${e?.message}`);
      }
    };

    // Pequeño delay inicial para darle tiempo al DVR a empezar a pushear
    retryTimer = setTimeout(() => tryPlay(1), 2500);

    return () => {
      cancelled = true;
      if (retryTimer) clearTimeout(retryTimer);
      try {
        hlsRef.current?.destroy();
      } catch {
        /* noop */
      }
    };
  }, [hlsUrl]);

  // ── Talkback (audio bidireccional server → cámara) ─────────────────
  // Flujo: usamos WHIP (WebRTC-HTTP Ingest) para publicar el micrófono
  // a ZLMediaKit. ZLM (con módulo JT1078 Talkback) convierte el Opus
  // a G.711A y lo re-emite como JT/T 1078 RTP hacia el DVR.
  const startTalkback = async () => {
    setTalkbackErr(null);
    if (Platform.OS !== "web") {
      setTalkbackErr("Solo web por ahora");
      return;
    }
    if (talkback === "live" || talkback === "connecting") return;
    setTalkback("connecting");
    try {
      // 1. Pedimos al server que active el canal JT1078 (0x9101 data_type=2)
      const token = await getToken();
      const r: any = await apiPost("/api/avs-ia/talkback/start", token, {
        terminal_id: terminalId,
        channel: 1,
      });
      const whipUrl: string | null = r?.talkback_whip_url || null;
      if (!whipUrl) {
        setTalkback("error");
        setTalkbackErr("Backend no devolvió talkback_whip_url (¿ZLM_PUBLIC_URL configurada?)");
        return;
      }
      // 2. Capturamos el micrófono
      const w = window as any;
      const stream = await w.navigator.mediaDevices.getUserMedia({ audio: true, video: false });
      micStreamRef.current = stream;
      // 3. Creamos PeerConnection y publicamos vía WHIP
      const pc = new w.RTCPeerConnection();
      pcRef.current = pc;
      stream.getAudioTracks().forEach((t: any) => pc.addTrack(t, stream));
      const offer = await pc.createOffer({ offerToReceiveAudio: false, offerToReceiveVideo: false });
      await pc.setLocalDescription(offer);
      const resp = await fetch(whipUrl, {
        method: "POST",
        headers: { "Content-Type": "application/sdp" },
        body: offer.sdp,
      });
      if (!resp.ok) {
        const t = await resp.text();
        throw new Error(`WHIP ingest HTTP ${resp.status}: ${t.slice(0, 120)}`);
      }
      const answerSdp = await resp.text();
      await pc.setRemoteDescription({ type: "answer", sdp: answerSdp });
      setTalkback("live");
    } catch (e: any) {
      setTalkback("error");
      setTalkbackErr(e?.message || String(e));
      // Limpiamos recursos
      try {
        micStreamRef.current?.getTracks?.().forEach((t: any) => t.stop());
      } catch {
        /* noop */
      }
      try {
        pcRef.current?.close?.();
      } catch {
        /* noop */
      }
      micStreamRef.current = null;
      pcRef.current = null;
    }
  };

  const stopTalkback = async () => {
    // Cerramos recursos locales primero (corta el mic al instante)
    try {
      micStreamRef.current?.getTracks?.().forEach((t: any) => t.stop());
    } catch {
      /* noop */
    }
    try {
      pcRef.current?.close?.();
    } catch {
      /* noop */
    }
    micStreamRef.current = null;
    pcRef.current = null;
    setTalkback("idle");
    // Mandamos el stop del canal JT1078 al DVR
    try {
      const token = await getToken();
      await apiPost("/api/avs-ia/talkback/stop", token, {
        terminal_id: terminalId,
        channel: 1,
      });
    } catch {
      /* noop */
    }
  };

  // Al desmontar el modal, asegurar cleanup de talkback
  React.useEffect(() => {
    return () => {
      try {
        micStreamRef.current?.getTracks?.().forEach((t: any) => t.stop());
      } catch {
        /* noop */
      }
      try {
        pcRef.current?.close?.();
      } catch {
        /* noop */
      }
    };
  }, []);

  return (
    <View
      style={{
        position: "absolute",
        left: 0, right: 0, top: 0, bottom: 0,
        backgroundColor: "rgba(0,0,0,0.85)",
        justifyContent: "center",
        alignItems: "center",
        padding: spacing.md,
      }}
    >
      <View
        style={{
          backgroundColor: colors.surface.card,
          borderRadius: 10,
          borderWidth: 1,
          borderColor: colors.tactical.telemetry,
          width: "100%",
          maxWidth: 720,
          overflow: "hidden",
        }}
      >
        <View style={{ paddingHorizontal: spacing.md, paddingVertical: spacing.sm, borderBottomWidth: 1, borderBottomColor: colors.surface.border, flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
          <View>
            <Text style={{ color: colors.tactical.telemetry, fontSize: 14, fontWeight: "700" }}>
              🎥 Video en vivo · {terminalId}
            </Text>
            <Text style={{ color: colors.text.muted, fontSize: 11 }}>
              stream_id: {streamId ?? "?"}
            </Text>
          </View>
          <TouchableOpacity onPress={onClose}>
            <Text style={{ color: colors.text.muted, fontSize: 20 }}>✕</Text>
          </TouchableOpacity>
        </View>

        {Platform.OS === "web" && hlsUrl ? (
          // En Expo Web React Native no expone <video>, usamos createElement
          // de React para inyectar el tag nativo.
          React.createElement("video", {
            ref: videoRef,
            controls: true,
            autoPlay: true,
            muted: true,
            playsInline: true,
            style: { width: "100%", maxHeight: 420, backgroundColor: "#000" },
          })
        ) : (
          <View style={{ padding: spacing.md }}>
            <Text style={{ color: colors.tactical.panic, fontSize: 12 }}>
              Reproducción solo soportada en el panel web por ahora.
              {"\n"}HLS URL: {hlsUrl ?? "(no disponible)"}
              {"\n"}FLV URL: {flvUrl ?? "(no disponible)"}
            </Text>
          </View>
        )}

        <View style={{ padding: spacing.sm, borderTopWidth: 1, borderTopColor: colors.surface.border }}>
          <Text style={{ color: err ? colors.tactical.panic : colors.text.secondary, fontSize: 12 }}>
            {err ?? status}
          </Text>
          {hlsUrl && (
            <Text selectable style={{ color: colors.text.muted, fontSize: 10, marginTop: 4 }}>
              {hlsUrl}
            </Text>
          )}

          {/* ── Audio bidireccional (push-to-talk) ── */}
          <View style={{ flexDirection: "row", alignItems: "center", marginTop: spacing.sm }}>
            <TouchableOpacity
              onPressIn={startTalkback}
              onPressOut={stopTalkback}
              disabled={Platform.OS !== "web"}
              style={{
                paddingHorizontal: spacing.md,
                paddingVertical: spacing.sm,
                borderRadius: 24,
                backgroundColor:
                  talkback === "live"
                    ? colors.tactical.panic
                    : talkback === "connecting"
                    ? colors.tactical.warning
                    : colors.tactical.telemetry,
                opacity: Platform.OS !== "web" ? 0.5 : 1,
              }}
              testID="avs-ia-talkback-btn"
            >
              <Text style={{ color: "#fff", fontWeight: "700", fontSize: 13 }}>
                {talkback === "live"
                  ? "🔴 Transmitiendo — soltá para cortar"
                  : talkback === "connecting"
                  ? "⏳ Conectando mic…"
                  : "🎤 Mantené presionado para hablar"}
              </Text>
            </TouchableOpacity>
          </View>
          {talkbackErr && (
            <Text style={{ color: colors.tactical.panic, fontSize: 11, marginTop: 4 }}>
              ✗ Talkback: {talkbackErr}
            </Text>
          )}
          {Platform.OS !== "web" && (
            <Text style={{ color: colors.text.muted, fontSize: 10, marginTop: 4 }}>
              Audio bidireccional disponible solo en el panel web por ahora.
            </Text>
          )}
        </View>
      </View>
    </View>
  );
}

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
