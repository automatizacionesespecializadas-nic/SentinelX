/**


 * Sentinel X — API client wrapper around fetch.
 * Auto-attaches JWT token from secure storage.
 */
import Constants from "expo-constants";
import { Platform } from "react-native";
import { fetch as expoFetch } from "expo/fetch";
import { storage } from "@/src/utils/storage";
import { getTenantScopeParams } from "@/src/utils/superAdminTenantScope";

// Iter 58.6 — Resolución del backend URL con PRIORIDAD INVERTIDA:
//   1. `Constants.expoConfig.extra.backendUrl` (USER-controlled en app.json)
//      → tiene PRIORIDAD sobre la env var del sistema. Lo que pongas acá
//      es lo que el APK usa, incluso si Emergent inyectó otra EXPO_PUBLIC_BACKEND_URL.
//   2. `process.env.EXPO_PUBLIC_BACKEND_URL` (system, inyectada por Emergent
//      en el preview). Es el fallback si no declaraste `extra.backendUrl`.
//   3. undefined con warn claro.
//
// Esto permite al user sobrescribir el valor system (preview URL) con
// su URL de producción (ej: Railway) sin tocar los secrets de Emergent.
const _extraUrl = (Constants.expoConfig?.extra as any)?.backendUrl as string | undefined;
const _envUrl = process.env.EXPO_PUBLIC_BACKEND_URL;
const BASE_URL: string | undefined =
  (_extraUrl && _extraUrl.startsWith("http")) ? _extraUrl :
  (_envUrl && _envUrl !== "undefined" && _envUrl.startsWith("http")) ? _envUrl :
  undefined;

if (!BASE_URL) {
  // Log claro y temprano para debug de EAS builds
  // eslint-disable-next-line no-console
  console.warn(
    "[api/client] BASE_URL is undefined. " +
    "Set EXPO_PUBLIC_BACKEND_URL in .env (committed) or eas.json env, " +
    "or declare `expo.extra.backendUrl` in app.json."
  );
}
// Exposed for modules that run outside the standard fetch flow (e.g.
// the background TaskManager handler, which captures the URL at the
// time `startBackgroundGps()` is invoked and stores it in AsyncStorage
// so subsequent native wakeups can read it without bundling env vars).
export function getBaseUrl(): string | undefined { return BASE_URL; }
const API_PREFIX = "/api/v1";

export const TOKEN_KEY = "sentinelx_token";
export const REFRESH_TOKEN_KEY = "sentinelx_refresh_token";
export const TENANT_KEY = "sentinelx_tenant";

export type ApiResult<T> = { ok: true; data: T } | { ok: false; error: string; status: number; code?: string };

// ═══════════════════════════════════════════════════════════════════════
// Iter 66 — JWT silent refresh (single-flight)
// ═══════════════════════════════════════════════════════════════════════
// Problema anterior: access token duraba 60 min y el cliente JS no
// refrescaba automáticamente. Al expirar, cualquier request devolvía
// 401 y el usuario quedaba deslogueado — "token inválido" al abrir
// la app después de un rato.
//
// Diseño del fix (del playbook integration_expert):
//   1. En cada request autenticado que recibe 401, dispara refresh
//      UNA sola vez (single-flight) y reintenta el request original
//      una sola vez.
//   2. Si N requests paralelos reciben 401 al mismo tiempo, todos
//      esperan el MISMO refresh — no se hacen N llamadas a /auth/refresh.
//   3. Si el refresh falla con 401 definitivo → logout (el refresh
//      token también expiró o fue revocado). Si falla con 5xx/timeout
//      → NO logout (puede ser red flaky; se reintenta en la próxima).
//   4. Compatible con el refresh Kotlin existente (no rota el refresh
//      token). Backend no invalida el refresh al usarlo, así que JS y
//      Kotlin pueden refrescar en paralelo sin colisión.
// ═══════════════════════════════════════════════════════════════════════

let _refreshInFlight: Promise<string | null> | null = null;
// Callback opcional que AuthContext registra para ejecutar logout global
// (limpiar user/empresa/permisos + redirigir a login) cuando el refresh
// token queda definitivamente inválido. Se setea al construir el provider.
let _onAuthLost: (() => Promise<void> | void) | null = null;
export function registerAuthLostHandler(fn: () => Promise<void> | void) {
  _onAuthLost = fn;
}

async function _performRefresh(): Promise<string | null> {
  try {
    const refreshToken = await hardTimeout(
      storage.secureGet<string>(REFRESH_TOKEN_KEY, ""),
      3_000,
      "secureGet-refresh",
    ).catch(() => "");
    if (!refreshToken || typeof refreshToken !== "string" || refreshToken.length < 20) {
      return null;
    }
    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    const t = controller ? setTimeout(() => controller.abort(), 15_000) : null;
    try {
      const res = await fetch(`${BASE_URL}${API_PREFIX}/auth/refresh`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ refreshToken }),
        signal: controller?.signal,
      });
      if (res.status === 401) {
        // Refresh token definitivamente rechazado — logout real.
        try { await storage.secureRemove(TOKEN_KEY); } catch {}
        try { await storage.secureRemove(REFRESH_TOKEN_KEY); } catch {}
        if (_onAuthLost) { try { await _onAuthLost(); } catch {} }
        return null;
      }
      if (!res.ok) {
        // 5xx / red flaky → mantenemos tokens, próximo intento re-tratará.
        return null;
      }
      const data: any = await res.json().catch(() => null);
      // Backend devuelve {access_token} (OAuth-style) pero mantenemos
      // fallback a {token} por retrocompat con versiones anteriores.
      const newToken = data?.access_token || data?.token;
      if (!newToken) return null;
      try { await storage.secureSet(TOKEN_KEY, newToken); } catch {}
      // Iter 77 — Mantener el mirror del access_token en AsyncStorage
      // sincronizado, para que el FGS Kotlin (que lee de RKStorage/
      // AsyncStorage) use el token refrescado y no uno vencido.
      try {
        if (Platform.OS !== "web") {
          const AsyncStorage = (await import("@react-native-async-storage/async-storage")).default;
          await AsyncStorage.setItem(TOKEN_KEY, newToken);
        }
      } catch {}
      return newToken;
    } finally {
      if (t) clearTimeout(t);
    }
  } catch {
    // Errores de red → no borramos nada, reintentamos la próxima vez.
    return null;
  }
}

function _refreshAccessToken(): Promise<string | null> {
  if (!_refreshInFlight) {
    _refreshInFlight = _performRefresh().finally(() => { _refreshInFlight = null; });
  }
  return _refreshInFlight;
}

/**
 * Race a promise against a hard timeout using pure-JS setTimeout.
 *
 * PROBLEMA QUE RESUELVE:
 * En Android, tras eventos que alteran el estado del stack de red
 * (llamada VoIP de WhatsApp/Telegram/Meet, transición Doze, cambio de
 * red WiFi↔celular en Samsung One UI), el pool de conexiones OkHttp
 * que React Native usa internamente puede quedar en estado zombie.
 * En ese caso:
 *   - `fetch()` nunca resuelve NI rechaza (deadlock nativo).
 *   - `AbortController.abort()` a veces NO propaga al OkHttp en ese
 *     estado — el signal se dispara en JS-land pero el nativo lo
 *     ignora, y el await del fetch queda colgado para siempre.
 *
 * SecureStore.getItemAsync y AsyncStorage.getItem sufren un problema
 * análogo: si el proceso fue suspendido mid-transaction, el módulo
 * nativo puede no completar la operación y el await se cuelga.
 *
 * FIX:
 * setTimeout en Hermes es 100% JS-land, no depende de ningún módulo
 * nativo. SIEMPRE dispara en el tiempo prometido, incluso si todo el
 * resto del proceso está esperando por I/O nativo. Al racear la
 * promesa problemática contra un setTimeout que rechaza, GARANTIZAMOS
 * que el await escapa en `ms` milisegundos.
 *
 * La promesa nativa queda huérfana en memoria hasta que el GC la
 * limpia — es un leak pequeño y controlado, mucho mejor tradeoff que
 * tener la UI/GPS pipeline congelada indefinidamente.
 */
function hardTimeout<T>(p: Promise<T>, ms: number, label = "hard-timeout"): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`HARD_TIMEOUT[${label}] after ${ms}ms`));
    }, ms);
    p.then(
      (v) => { clearTimeout(timer); resolve(v); },
      (e) => { clearTimeout(timer); reject(e); },
    );
  });
}

async function request<T>(
  method: string,
  path: string,
  body?: object,
  auth: boolean = false,
  _isRetry: boolean = false,
): Promise<ApiResult<T>> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (auth) {
    // Hard timeout de 3s en la lectura del token: si SecureStore está
    // deadlocked tras suspensión del proceso, tratamos como "sin
    // token" y el backend responderá 401. Mucho mejor que colgar.
    const token = await hardTimeout(
      storage.secureGet<string>(TOKEN_KEY, ""),
      3_000,
      "secureGet-token",
    ).catch(() => "");
    if (token) headers.Authorization = `Bearer ${token}`;
  }
  // Doble protección: AbortController (limpieza correcta del native
  // fetch cuando funciona) + hardTimeout (escape garantizado cuando
  // el abort no propaga por OkHttp zombie). El hardTimeout está en
  // 15s — suficiente para APIs sanas, corto para no bloquear la UI.
  // Antes eran 60s con solo AbortController; ese timing dejaba
  // spinners infinitos tras llamadas WhatsApp mientras OkHttp
  // ignoraba el abort signal.
  const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
  const timeoutId = controller ? setTimeout(() => controller.abort(), 15_000) : null;
  try {
    const res = await hardTimeout(
      fetch(`${BASE_URL}${path.startsWith("/api/") ? path : `${API_PREFIX}${path}`}`, {
        method,
        headers,
        body: body ? JSON.stringify(body) : undefined,
        signal: controller?.signal,
      }),
      15_000,
      `fetch:${method}:${path}`,
    );
    const text = await res.text();
    let data: any = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = { detail: text };
    }
    if (!res.ok) {
      // ──────────────────────────────────────────────────────────────
      // Iter 66 — Silent refresh on 401.
      // Solo intenta refresh si: (a) request era autenticado, (b) no es
      // un reintento previo, (c) el path no es /auth/refresh en sí,
      // (d) status es exactamente 401. El refresh usa single-flight
      // para no estampidar 20 refreshes si 20 requests expiran a la vez.
      // ──────────────────────────────────────────────────────────────
      if (
        res.status === 401 &&
        auth &&
        !_isRetry &&
        !path.startsWith("/auth/refresh")
      ) {
        const newToken = await _refreshAccessToken();
        if (newToken) {
          // Retry ONCE con el token nuevo. El flag _isRetry corta la
          // recursión: si el retry también da 401, no vuelve a refrescar.
          return request<T>(method, path, body, auth, true);
        }
        // Si _refreshAccessToken devolvió null → sin refresh token o
        // refresh definitivamente rechazado. El handler de _onAuthLost
        // ya se encargó del logout. Devolvemos el 401 al caller.
      }
      let errMsg: string = "Error desconocido";
      const detail = data?.detail;
      if (typeof detail === "string") {
        errMsg = detail;
      } else if (Array.isArray(detail)) {
        errMsg = detail
          .map((d: any) => {
            if (typeof d === "string") return d;
            const loc = Array.isArray(d?.loc) ? d.loc.slice(1).join(".") : "";
            return `${loc ? loc + ": " : ""}${d?.msg || JSON.stringify(d)}`;
          })
          .join(" · ");
      } else if (detail && typeof detail === "object") {
        errMsg = detail.message || detail.msg || JSON.stringify(detail);
      }
      return { ok: false, error: errMsg, status: res.status, code: data?.detail?.code };
    }
    return { ok: true, data: data as T };
  } catch (e: any) {
    if (e?.name === "AbortError" || /HARD_TIMEOUT/.test(e?.message || "")) {
      return { ok: false, error: "Sin respuesta del servidor (15s). Reintenta o verifica tu conexión.", status: 0 };
    }
    return { ok: false, error: e?.message || "Error de red", status: 0 };
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
  }
}

// Iter 48 — Query params del tenant activo del super_admin (dropdown del
// header del dashboard). En cualquier otro rol/plataforma retorna {} y el
// backend ignora silenciosamente el parámetro. La fuente ÚNICA de verdad
// es `superAdminTenantScope`, así todas las llamadas de listado quedan
// acotadas al mismo tenant sin acoplarse al subdominio del navegador.
function _getTenantContextParams(): Record<string, string> {
  try {
    return getTenantScopeParams();
  } catch {
    return {};
  }
}

export const api = {
  resolveTenant: (dominio: string) =>
    request<EmpresaPublic>("GET", `/tenants/resolve/${encodeURIComponent(dominio)}`),
  adminLogin: (tenant_code: string, email: string, password: string) =>
    request<TokenResponse>("POST", "/auth/admin-login", { tenant_code, email, password }),
  fieldLogin: (
    tenant_code: string,
    codigo_empleado: string,
    pin: string,
    device?: Record<string, any>,
    foto_login_base64?: string,
  ) =>
    request<TokenResponse>("POST", "/auth/field-login", {
      tenant_code,
      codigo_empleado,
      pin,
      ...(device ? { device } : {}),
      ...(foto_login_base64 ? { foto_login_base64 } : {}),
    }),
  fieldPrecheck: (tenant_code: string, codigo_empleado: string) =>
    request<{ nombre: string }>("POST", "/auth/field-precheck", { tenant_code, codigo_empleado }),
  me: () => request<TokenResponse>("GET", "/auth/me", undefined, true),

  // Bundle offline del guardia — devuelve asignación completa, puesto,
  // turno, puntos de rondín, cliente, empresa. Se cachea localmente para
  // que la app funcione sin red.
  guardOfflineBundle: () =>
    request<any>("GET", "/guard/offline-bundle", undefined, true),

  // Iter 48 (Fix vista super_admin multi-tenant) — Autoinyecta el
  // `tenant_code` derivado del subdominio de la PWA (ej.
  // `ultraseguridad.sentinelx-app.com`). El backend lo aplica sólo cuando
  // el caller es super_admin; para otros roles se ignora silenciosamente.
  // De este modo, TODAS las llamadas de listado (roles, clientes, empleados,
  // objetivos, cargos, turnos, tipos-incidencia, capacitaciones, vendedores)
  // quedan acotadas al tenant activo sin tocar cada componente.
  // FASE 2 — Generic CRUD (auth required)
  list: <T = any>(resource: string, params?: Record<string, string>) => {
    const auto = _getTenantContextParams();
    const merged = { ...auto, ...(params || {}) };
    const qs = Object.keys(merged).length > 0
      ? "?" + Object.entries(merged).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("&")
      : "";
    return request<T[]>("GET", `/${resource}${qs}`, undefined, true);
  },
  create: <T = any>(resource: string, body: object) =>
    request<T>("POST", `/${resource}`, body, true),
  update: <T = any>(resource: string, id: string, body: object) =>
    request<T>("PUT", `/${resource}/${id}`, body, true),
  remove: (resource: string, id: string) =>
    request<{ ok: boolean }>("DELETE", `/${resource}/${id}`, undefined, true),
  toggle: <T = any>(resource: string, id: string) =>
    request<T>("PATCH", `/${resource}/${id}/toggle`, undefined, true),
  fechaOperativa: () =>
    request<{ fecha_operativa: string; hora_inicio_turno: string; now_utc: string }>(
      "GET",
      "/fecha-operativa",
      undefined,
      true,
    ),
  dashboardStats: () => request<Record<string, number>>("GET", "/dashboard/stats", undefined, true),
  // Generic helpers for ad-hoc endpoints not covered by list/create/update/etc.
  get: <T = any>(path: string) => request<T>("GET", path, undefined, true),
  delete: <T = any>(path: string) => request<T>("DELETE", path, undefined, true),
  post: <T = any>(path: string, body?: object) => request<T>("POST", path, body, true),
  put: <T = any>(path: string, body?: object) => request<T>("PUT", path, body, true),

  // ---------- Password management ----------
  // Public: change password from login screen (no auth required).
  changePasswordPublic: (
    tenant_code: string,
    email: string,
    current_password: string,
    new_password: string,
  ) =>
    request<{ ok: boolean }>("POST", "/auth/change-password", {
      tenant_code,
      email,
      current_password,
      new_password,
    }),
  // Authenticated: change password while logged in (force-change modal etc.)
  changePassword: (current_password: string, new_password: string) =>
    request<{ ok: boolean }>(
      "POST",
      "/auth/change-password-auth",
      { current_password, new_password },
      true,
    ),
  // Admin: reset a user's password to the tenant domain (lowercase).
  resetPasswordToDomain: (user_id: string) =>
    request<{ ok: boolean; new_password: string; must_change_password: boolean }>(
      "POST",
      `/auth/reset-password/${user_id}`,
      undefined,
      true,
    ),
  // Admin: regenerate a guard's 5-digit PIN.
  regenerarPin: (empleado_id: string) =>
    request<{ ok: boolean; pin_plaintext: string }>(
      "POST",
      `/empleados/${empleado_id}/regenerar-pin`,
      undefined,
      true,
    ),

  // FASE 3 — Guard operations
  turnoActual: () =>
    request<{ fecha_operativa: string; asignacion: any; objetivo: any; cliente: any }>(
      "GET",
      "/oficial/turno-actual",
      undefined,
      true,
    ),

  // Iter 68 — Lockdown de asignaciones.
  // Las asignaciones nacen locked=true. Solo gerente/admin_empresa/
  // super_admin (y DISTINTOS al creador) pueden desbloquear.
  unlockAsignacion: (id: string) =>
    request<{ ok: boolean; locked: boolean; unlocked_by: string; unlocked_at: string }>(
      "POST",
      `/asignaciones/${id}/unlock`,
      undefined,
      true,
    ),
  lockAsignacion: (id: string) =>
    request<{ ok: boolean; locked: boolean }>(
      "POST",
      `/asignaciones/${id}/lock`,
      undefined,
      true,
    ),
  previewDiasAsignacion: (turno_id: string, fecha: string, fecha_fin?: string) =>
    request<{
      requires_rest: boolean;
      dias_laborables: string[];
      dias_descanso: string[];
      total_dias_rango: number;
      total_laborables: number;
      total_descanso: number;
    }>(
      "POST",
      "/asignaciones/preview-dias",
      { turno_id, fecha, fecha_fin },
      true,
    ),
  // Generic ops post for offline-replay
  postOp: <T = any>(path: string, body: object) =>
    request<T>("POST", path, body, true),

  // Whisper transcription (multipart). Returns transcript text.
  //
  // IMPORTANTE: NO usar el patrón `fd.append("file", { uri, name, type })` —
  // el runtime de expo/fetch (nuevo networking de Expo SDK 54+) lo rechaza
  // con "Unsupported FormDataPart implementation" en dispositivo real,
  // aunque la preview web lo acepte. Convertimos el file:// a Blob con
  // expo/fetch inline (evitamos import dinámico de upload.ts que crearía
  // dependencia circular client.ts ⇄ upload.ts).
  transcribe: async (
    audioUri: string,
    language = "es",
  ): Promise<ApiResult<{ text: string; language: string }>> => {
    try {
      const parts = audioUri.split(".");
      const extRaw = (parts[parts.length - 1] || "m4a").toLowerCase().split("?")[0];
      const ext = extRaw.length > 0 && extRaw.length <= 5 ? extRaw : "m4a";
      const mimeMap: Record<string, string> = {
        m4a: "audio/mp4", mp4: "audio/mp4", aac: "audio/aac",
        webm: "audio/webm", wav: "audio/wav", "3gp": "audio/3gpp",
        ogg: "audio/ogg", mp3: "audio/mpeg",
      };
      const mime = mimeMap[ext] || "audio/mp4";

      // Lectura del archivo → Blob usando expo/fetch (maneja file:// en nativo).
      let blob: Blob;
      if (Platform.OS === "web") {
        const r = await fetch(audioUri);
        blob = await r.blob();
      } else {
        blob = (await (await expoFetch(audioUri)).blob()) as unknown as Blob;
      }

      const form = new FormData();
      form.append("file", blob as any, `voz.${ext}`);
      form.append("language", language);

      const token = await storage.secureGet<string>(TOKEN_KEY, "");
      const res = await fetch(`${BASE_URL}${API_PREFIX}/bitacora/transcribe`, {
        method: "POST",
        body: form as any,
        headers: { Authorization: token ? `Bearer ${token}` : "", "X-Audio-Mime": mime },
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) return { ok: false, error: data?.detail || "Error", status: res.status };
      return { ok: true, data };
    } catch (e: any) {
      return { ok: false, error: e?.message || "Error de red", status: 0 };
    }
  },

  // FASE 5 — Real-time GPS + Pánico + Push
  gpsPing: (lat: number, lng: number, extra: Record<string, any> = {}) =>
    request<{ ok: boolean; id: string; timestamp: string }>("POST", "/gps/ping", { lat, lng, ...extra }, true),
  gpsOff: () => request<{ ok: boolean }>("POST", "/gps/off", {}, true),
  // Iter 68 — reactiva el flag autoritativo tras un /gps/off previo.
  // Debe llamarse SIEMPRE que el guardia prenda "Compartir ubicación",
  // antes del primer ping. Idempotente.
  gpsOn: () => request<{ ok: boolean }>("POST", "/gps/on", {}, true),
  // Iter 60 — ¿Este usuario puede compartir ubicación? (supervisor/vendedor/etc.)
  gpsCanShare: () => request<{ allowed: boolean; role: string }>("GET", "/gps/can-share", undefined, true),
  // Guard taps Cerrar sesión → writes the "Finaliza turno" attendance line.
  fieldLogout: () => request<{ ok: boolean }>("POST", "/auth/field-logout", {}, true),
  // Iter 76 — Default 1440 min (24h). Combinado con el filtro de
  // `gps_sharing=true` en backend, el marker NO desaparece mientras el
  // guardia esté compartiendo, aunque pase un gap de 15-60 min sin pings
  // por Doze/MIUI/pérdida de red (se pinta "Sin señal" en vez de ocultarse).
  gpsActive: (minutes = 1440) =>
    request<any[]>("GET", `/gps/active?minutes=${minutes}`, undefined, true),
  // Historical GPS track for a single user (audit / provider trail).
  historialGps: (
    usuarioId: string,
    opts: { desde?: string; hasta?: string; limit?: number } = {},
  ) => {
    const qs = new URLSearchParams();
    if (opts.desde) qs.set("desde", opts.desde);
    if (opts.hasta) qs.set("hasta", opts.hasta);
    if (opts.limit) qs.set("limit", String(opts.limit));
    const q = qs.toString();
    return request<{
      usuario_id: string;
      nombre: string | null;
      codigo_empleado: string | null;
      desde: string;
      hasta: string;
      total: number;
      truncated: boolean;
      items: { usuario_id: string; ubicacion: { type: string; coordinates: [number, number] }; fecha_hora: string; regime?: string }[];
    }>("GET", `/historial-gps/${encodeURIComponent(usuarioId)}${q ? `?${q}` : ""}`, undefined, true);
  },
  panico: (lat?: number, lng?: number, observaciones?: string) =>
    request<any>("POST", "/panico", { lat, lng, observaciones }, true),
  listPanico: (estado?: string) =>
    request<any[]>("GET", `/panico${estado ? `?estado=${estado}` : ""}`, undefined, true),
  atenderPanico: (id: string) =>
    request<{ ok: boolean }>("PATCH", `/panico/${id}/atender`, undefined, true),
  cerrarPanico: (id: string, comentario: string) =>
    request<{ ok: boolean }>("PATCH", `/panico/${id}/cerrar`, { comentario }, true),
  pushRegister: (expo_token: string, platform: string) =>
    request<{ ok: boolean }>("POST", "/push/register", { expo_token, platform }, true),

  // FASE 6 — Executive analytics
  execTimeseries: (
    metric: string,
    opts: { days?: number; desde?: string; hasta?: string; cliente_id?: string; objetivo_id?: string } = {},
  ) => {
    const qs = new URLSearchParams({ metric });
    if (opts.days != null) qs.set("days", String(opts.days));
    if (opts.desde) qs.set("desde", opts.desde);
    if (opts.hasta) qs.set("hasta", opts.hasta);
    if (opts.cliente_id) qs.set("cliente_id", opts.cliente_id);
    if (opts.objetivo_id) qs.set("objetivo_id", opts.objetivo_id);
    return request<{ metric: string; days: number; labels: string[]; values: number[]; total: number }>(
      "GET", `/exec/timeseries?${qs.toString()}`, undefined, true,
    );
  },
  execTop: (
    metric: string,
    dim: "objetivo" | "oficial" | "cliente",
    opts: { days?: number; desde?: string; hasta?: string; cliente_id?: string; objetivo_id?: string; limit?: number } = {},
  ) => {
    const qs = new URLSearchParams({ metric, dim });
    if (opts.days != null) qs.set("days", String(opts.days));
    if (opts.desde) qs.set("desde", opts.desde);
    if (opts.hasta) qs.set("hasta", opts.hasta);
    if (opts.cliente_id) qs.set("cliente_id", opts.cliente_id);
    if (opts.objetivo_id) qs.set("objetivo_id", opts.objetivo_id);
    qs.set("limit", String(opts.limit ?? 5));
    return request<{ metric: string; dim: string; days: number; items: { id: string; nombre: string; count: number }[] }>(
      "GET", `/exec/top?${qs.toString()}`, undefined, true,
    );
  },
  execHeatmap: (
    metric: string,
    opts: { days?: number; desde?: string; hasta?: string; cliente_id?: string; objetivo_id?: string } = {},
  ) => {
    const qs = new URLSearchParams({ metric });
    if (opts.days != null) qs.set("days", String(opts.days));
    if (opts.desde) qs.set("desde", opts.desde);
    if (opts.hasta) qs.set("hasta", opts.hasta);
    if (opts.cliente_id) qs.set("cliente_id", opts.cliente_id);
    if (opts.objetivo_id) qs.set("objetivo_id", opts.objetivo_id);
    return request<{ metric: string; days: number; days_labels: string[]; matrix: number[][] }>(
      "GET", `/exec/heatmap?${qs.toString()}`, undefined, true,
    );
  },
  execKpiTrend: (
    opts: { days?: number; desde?: string; hasta?: string; cliente_id?: string; objetivo_id?: string } = {},
  ) => {
    const qs = new URLSearchParams();
    if (opts.days != null) qs.set("days", String(opts.days));
    if (opts.desde) qs.set("desde", opts.desde);
    if (opts.hasta) qs.set("hasta", opts.hasta);
    if (opts.cliente_id) qs.set("cliente_id", opts.cliente_id);
    if (opts.objetivo_id) qs.set("objetivo_id", opts.objetivo_id);
    return request<{ days: number; kpis: Record<string, { current: number; previous: number; delta_pct: number | null }> }>(
      "GET", `/exec/kpi-trend?${qs.toString()}`, undefined, true,
    );
  },

  // FASE 6 — Audit
  audit: (params: { days?: number; action?: string; resource?: string; user_id?: string; limit?: number } = {}) => {
    const qs = Object.entries(params)
      .filter(([, v]) => v !== undefined && v !== "")
      .map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`)
      .join("&");
    return request<{ count: number; items: any[] }>("GET", `/audit${qs ? "?" + qs : ""}`, undefined, true);
  },
  auditSummary: (days = 7) =>
    request<{ total: number; days: number; breakdown: { action: string; resource: string; count: number }[] }>(
      "GET",
      `/audit/summary?days=${days}`,
      undefined,
      true,
    ),

  // FASE 6+ — Timezones (Empresa form)
  timezones: () =>
    request<{ items: string[] }>("GET", "/timezones", undefined, true),

  // ---- Horas Trabajadas Report ----
  horasTrabajadas: (opts: {
    desde?: string; hasta?: string; days?: number;
    oficial_id?: string; puesto_id?: string;
    cliente_id?: string; objetivo_id?: string;
    tolerance_min?: number;
  } = {}) => {
    const qs = new URLSearchParams();
    if (opts.desde) qs.set("desde", opts.desde);
    if (opts.hasta) qs.set("hasta", opts.hasta);
    if (opts.days != null) qs.set("days", String(opts.days));
    if (opts.oficial_id) qs.set("oficial_id", opts.oficial_id);
    if (opts.puesto_id) qs.set("puesto_id", opts.puesto_id);
    if (opts.cliente_id) qs.set("cliente_id", opts.cliente_id);
    if (opts.objetivo_id) qs.set("objetivo_id", opts.objetivo_id);
    if (opts.tolerance_min != null) qs.set("tolerance_min", String(opts.tolerance_min));
    return request<{
      filters: any;
      rows: any[];
      totals: {
        asignaciones: number; hours_theory: number; hours_real: number;
        hours_final: number; relevos: number; ausentes: number;
      };
    }>("GET", `/reports/horas-trabajadas?${qs.toString()}`, undefined, true);
  },

  // FASE 6 — Exports (returns URL with token for window.open)
  exportUrl: async (path: string): Promise<string> => {
    const token = await storage.secureGet<string>(TOKEN_KEY, "");
    return `${BASE_URL}${API_PREFIX}${path}${path.includes("?") ? "&" : "?"}token=${encodeURIComponent(token ?? "")}`;
  },

  /** Bulk-import employees from an XLSX file (FormData upload). */
  importEmpleados: async (
    file: File | Blob,
    filename: string = "empleados.xlsx",
  ): Promise<ApiResult<{
    created: number;
    skipped: number;
    errors: { row: number; codigo: string; message: string }[];
    pins: { codigo: string; nombre: string; pin: string }[];
  }>> => importBulk(file, filename, "/export/empleados/import"),

  /** Bulk-import assignments from an XLSX file (FormData upload). */
  importAsignaciones: async (
    file: File | Blob,
    filename: string = "asignaciones.xlsx",
  ): Promise<ApiResult<{
    created: number;
    skipped: number;
    errors: { row: number; oficial: string; message: string }[];
  }>> => importBulk(file, filename, "/export/asignaciones/import"),

  importClientes: (file: File | Blob, filename: string = "clientes.xlsx") =>
    importBulk(file, filename, "/export/clientes/import"),
  importObjetivos: (file: File | Blob, filename: string = "objetivos.xlsx") =>
    importBulk(file, filename, "/export/objetivos/import"),
  importPuestos: (file: File | Blob, filename: string = "puestos.xlsx") =>
    importBulk(file, filename, "/export/puestos/import"),
  importPuntosControl: (file: File | Blob, filename: string = "puntos_control.xlsx") =>
    importBulk(file, filename, "/export/puntos-control/import"),
};

// Helper compartido para imports XLSX (empleados, asignaciones, etc.)
async function importBulk(file: File | Blob, filename: string, endpoint: string): Promise<ApiResult<any>> {
  const token = await storage.secureGet<string>(TOKEN_KEY, "");
  const fd = new FormData();
  fd.append("file", file as any, filename);
  try {
    const res = await fetch(`${BASE_URL}${API_PREFIX}${endpoint}`, {
      method: "POST",
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      body: fd,
    });
    const text = await res.text();
    let data: any = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = { detail: text }; }
    if (!res.ok) {
      const detail = data?.detail;
      const msg = typeof detail === "string" ? detail : (Array.isArray(detail) ? detail.map((d:any)=>d?.msg||JSON.stringify(d)).join(" · ") : "Error al importar");
      return { ok: false, error: msg, status: res.status };
    }
    return { ok: true, data };
  } catch (e: any) {
    return { ok: false, error: e?.message || "Error de red", status: 0 };
  }
}

// ---------------- Types ----------------
export type EmpresaPublic = {
  id: string;
  nombre: string;
  dominio_empresa: string;
  logo_url: string | null;
  color_primario: string | null;
  qr_payload: string;
  timezone: string | null;
};

export type UsuarioPublic = {
  id: string;
  empresa_id: string;
  nombre: string;
  role: "super_admin" | "admin_empresa" | "supervisor" | "agente_seguridad";
  email: string | null;
  codigo_empleado: string | null;
  foto_url: string | null;
  must_change_password?: boolean;
};

export type TokenResponse = {
  access_token: string;
  token_type: string;
  user: UsuarioPublic;
  empresa: EmpresaPublic;
};