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
  ActivityIndicator,
  StyleSheet,
  Alert,
  Platform,
} from "react-native";
import { Camera, Wifi, WifiOff, Play, AlertTriangle, RefreshCw, CheckCircle2, XCircle } from "lucide-react-native";
import { colors, spacing, radius, typography } from "@/src/theme";
import { getBaseUrl, TOKEN_KEY } from "@/src/api/client";
import { storage } from "@/src/utils/storage";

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
  last_peer?: string | null;
  online: boolean;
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
  const [alertDetail, setAlertDetail] = useState<AvsIaAlert | null>(null);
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

  const startStream = async (terminal_id: string) => {
    try {
      const token = await getToken();
      const r: any = await apiPost("/api/avs-ia/stream/start", token, {
        terminal_id,
        channel: 1,
        data_type: 0,
        stream_type: 0,
      });
      Alert.alert(
        "Streaming iniciado",
        `Comando 0x9101 enviado.\nServer: ${r.server_ip}:${r.tcp_port}\nSeq: ${r.seq}`,
      );
    } catch (e: any) {
      Alert.alert("Error", e?.message || String(e));
    }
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
            AVS IA Panel · build v3.0 · BACKEND_URL={BACKEND_URL || "(vacío!)"}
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

      {/* Alertas IA (activas) */}
      <View style={styles.sectionHdr}>
        <AlertTriangle size={16} color={colors.tactical.panic} />
        <Text style={styles.sectionTitle}>Alertas IA activas</Text>
        <Text style={styles.sectionBadge}>{alerts.length}</Text>
      </View>
      {alerts.length === 0 ? (
        <Text style={styles.empty}>Sin alertas activas</Text>
      ) : (
        alerts.map((a, i) => {
          // Elegimos icono + color según tipo de alerta
          const typeInfo = _alarmTypeInfo(a);
          const lat = typeof a?.lat === "number" ? a.lat.toFixed(6) : null;
          const lon = typeof a?.lon === "number" ? a.lon.toFixed(6) : null;
          const spd = typeof a?.speed_kmh === "number" ? a.speed_kmh.toFixed(1) : null;
          let whenStr = "";
          try {
            whenStr = a?.received_at ? new Date(a.received_at).toLocaleString() : "";
          } catch {
            whenStr = String(a?.received_at ?? "");
          }
          // Mostramos un identificador LEGIBLE para la cámara
          const termLabel = a?.terminal_id?.startsWith("unknown-")
            ? "cámara anónima"
            : a?.terminal_id ?? "?";
          return (
            <TouchableOpacity
              key={`${a?.terminal_id ?? "?"}_${a?.received_at ?? i}_${i}`}
              onPress={() => setAlertDetail(a)}
              style={[styles.alertCard, { borderLeftColor: typeInfo.color }]}
              testID={`avs-ia-alert-${i}`}
            >
              <View style={styles.rowBetween}>
                <Text style={styles.alertTitle}>
                  {typeInfo.icon} {typeInfo.label}
                </Text>
                <Text style={styles.metaTxt}>{whenStr}</Text>
              </View>
              <Text style={styles.alertMeta}>
                {termLabel}
                {typeof a?.alarm_level === "number" ? ` · nivel ${a.alarm_level}` : ""}
                {lat && lon ? ` · ${lat}, ${lon}` : ""}
                {spd !== null ? ` · ${spd} km/h` : ""}
              </Text>
              <Text style={[styles.metaTxt, { fontSize: 10, marginTop: 2 }]}>
                Toca para ver detalle completo
              </Text>
            </TouchableOpacity>
          );
        })
      )}

      {/* Terminales */}
      <View style={styles.sectionHdr}>
        <Camera size={16} color={colors.text.secondary} />
        <Text style={styles.sectionTitle}>Terminales registrados</Text>
        <Text style={styles.sectionBadge}>{terminals.length}</Text>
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
        terminals.map((t) => (
          <View key={t.terminal_id} style={styles.termCard}>
            <View style={styles.rowBetween}>
              <View style={styles.rowAlign}>
                {t.online ? (
                  <CheckCircle2 size={16} color={colors.tactical.safe} />
                ) : (
                  <XCircle size={16} color={colors.text.muted} />
                )}
                <Text style={styles.termId}>{t.terminal_id}</Text>
                <Text
                  style={{
                    color: t.online ? colors.tactical.safe : colors.text.muted,
                    fontSize: 11,
                    fontWeight: "700",
                    marginLeft: spacing.xs,
                  }}
                >
                  {t.online ? "ONLINE" : "OFFLINE"}
                </Text>
              </View>
              {t.online && (
                <TouchableOpacity
                  onPress={() => startStream(t.terminal_id)}
                  style={styles.btnPrimary}
                  testID={`avs-ia-stream-${t.terminal_id}`}
                >
                  <Play size={12} color="#fff" />
                  <Text style={styles.btnPrimaryText}>Iniciar video</Text>
                </TouchableOpacity>
              )}
            </View>
            <Text style={styles.termMeta}>
              {t.last_register_at
                ? `Último registro: ${new Date(t.last_register_at).toLocaleString()}`
                : "Sin registros"}
              {t.last_peer ? ` · ${t.last_peer}` : ""}
            </Text>
          </View>
        ))
      )}

      {/* Modal de detalle de alerta */}
      {alertDetail && (
        <AlertDetailModal
          alert={alertDetail}
          onClose={() => setAlertDetail(null)}
        />
      )}
    </ScrollView>
  );
}

// ─────────────────────────────────────────────────────────────────────────
// Modal de detalle de alerta — muestra todo lo que sabemos del evento IA
// ─────────────────────────────────────────────────────────────────────────
function AlertDetailModal({ alert, onClose }: { alert: AvsIaAlert; onClose: () => void }) {
  const info = _alarmTypeInfo(alert);
  // Mostramos solo los campos que tienen VALOR real — un detalle más compacto
  // que lista 12 filas vacías no aporta nada.
  const rows: [string, string][] = [];
  const addRow = (k: string, v: string | number | null | undefined) => {
    if (v !== null && v !== undefined && v !== "" && v !== "?") rows.push([k, String(v)]);
  };
  addRow("Terminal", alert.terminal_id);
  addRow("Recibida", alert.received_at ? new Date(alert.received_at).toLocaleString() : null);
  addRow("Hora dispositivo", alert.device_time ? new Date(alert.device_time).toLocaleString() : null);
  if (typeof alert.alarm_state === "number") {
    addRow("Estado", alert.alarm_state === 0 ? "inicio" : alert.alarm_state === 1 ? "en curso" : alert.alarm_state === 2 ? "fin" : String(alert.alarm_state));
  }
  if (typeof alert.alarm_level === "number") {
    addRow("Nivel", alert.alarm_level === 1 ? "baja" : alert.alarm_level === 2 ? "media" : alert.alarm_level === 3 ? "alta" : String(alert.alarm_level));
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
        position: "absolute",
        left: 0,
        right: 0,
        top: 0,
        bottom: 0,
        backgroundColor: "rgba(0,0,0,0.65)",
        justifyContent: "center",
        alignItems: "center",
        padding: spacing.lg,
      }}
    >
      <View
        style={{
          backgroundColor: colors.surface.card,
          borderRadius: 10,
          borderWidth: 1,
          borderColor: info.color,
          borderLeftWidth: 4,
          width: "100%",
          maxWidth: 420,
          maxHeight: "80%",
          overflow: "hidden",
        }}
      >
        <View
          style={{
            paddingHorizontal: spacing.md,
            paddingVertical: spacing.sm,
            borderBottomWidth: 1,
            borderBottomColor: colors.surface.border,
          }}
        >
          <Text style={{ color: info.color, fontSize: 14, fontWeight: "700" }}>
            {info.icon} {info.label}
          </Text>
        </View>
        <ScrollView style={{ padding: spacing.md }}>
          {rows.map(([k, v]) => (
            <View key={k} style={{ flexDirection: "row", marginBottom: 6 }}>
              <Text style={{ color: colors.text.muted, fontSize: 11, width: 110 }}>{k}</Text>
              <Text style={{ color: colors.text.primary, fontSize: 12, flex: 1 }} selectable>
                {v}
              </Text>
            </View>
          ))}
          {alert.raw_hex && (
            <>
              <Text style={{ color: colors.text.muted, fontSize: 10, marginTop: spacing.xs, marginBottom: 2 }}>
                Payload (hex)
              </Text>
              <Text
                selectable
                style={{
                  fontFamily: Platform.select({ ios: "Menlo", android: "monospace", default: "monospace" }) as any,
                  fontSize: 9,
                  color: colors.text.secondary,
                  backgroundColor: colors.surface.elevated,
                  padding: 6,
                  borderRadius: 4,
                }}
              >
                {alert.raw_hex}
              </Text>
            </>
          )}
        </ScrollView>
        <TouchableOpacity
          onPress={onClose}
          style={{
            paddingVertical: spacing.sm,
            backgroundColor: colors.surface.elevated,
            borderTopWidth: 1,
            borderTopColor: colors.surface.border,
            alignItems: "center",
          }}
        >
          <Text style={{ color: colors.text.primary, fontSize: 13, fontWeight: "600" }}>Cerrar</Text>
        </TouchableOpacity>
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
