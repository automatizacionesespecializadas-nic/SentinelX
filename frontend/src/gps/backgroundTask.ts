/**

 * Sentinel X — Background GPS Tracking

 *

 * Define una TaskManager-task que recibe ubicaciones del SO incluso con la

 * pantalla bloqueada, la app en background o swipeada del recent apps.

 *

 * Filtros de drift mitigation se aplican IDÉNTICOS al ciclo foreground:

 *   - accuracy <= 100 m (permite cell-tower fallback en interiores)

 *   - velocidad implícita <= 160 km/h

 *   - distancia mínima 10 m para no inundar la API en estático

 *

 * Estado entre invocaciones: AsyncStorage (la task se ejecuta en un

 * contexto JS aislado sin acceso a hooks ni a closures de React).

 *

 * REQUIERE development build / production build — Expo Go NO soporta esto.

 */

import * as TaskManager from "expo-task-manager";

import * as Location from "expo-location";

import AsyncStorage from "@react-native-async-storage/async-storage";

import { Platform } from "react-native";

export const GPS_BG_TASK = "sentinelx-gps-bg-task";

const LAST_KEY = "sentinelx_gps_bg_last";   // último envío persistido

const FIRST_STATIC_KEY = "sentinelx_gps_bg_first_static"; // timestamp inicio estático

const ACCURACY_KEY = "sentinelx_gps_bg_accuracy"; // precisión actualmente aplicada

const TOKEN_KEY = "sentinelx_token";        // token JWT

const BASE_URL_KEY = "sentinelx_base_url";  // backend URL (se setea en login)

// === Cola persistente para resiliencia ante Doze / pérdida de red ===

// Cuando el SO apaga el módem en Doze profundo, fetch() falla aunque la

// task de TaskManager siga ejecutándose. Persistimos cada ping fallido en

// AsyncStorage y reintentamos en el próximo tick exitoso. Cap a MAX_QUEUE

// para no crecer sin límite tras horas sin red.

const QUEUE_KEY = "sentinelx_gps_queue";

const MAX_QUEUE = 50;

type QueuedPing = {

  lat: number; lng: number;

  precision?: number; velocidad?: number;

  heading?: number | null; altitude?: number | null;

  altitude_accuracy?: number | null;

  mocked?: boolean | null; provider?: string | null;

  heading_source?: string | null; regime: string;

  ts: number; // capturado en ms epoch

};

const MAX_ACCURACY_M = 300;  // acepta GPS degradado al cambiar de app (100-300m) + cell-tower

const MAX_KMH = 160;

// Cadencia adaptativa por régimen (validada con el usuario, jun-2026):

//   Vehículo: 5 s / 10 m

//   Peatón:   10 s / 7 m

//   Static escalonado (continuidad de ruta > ahorro extremo de batería):

//     0–5 min : 30 s

//     5–30 min: 60 s

//     >30 min : heartbeat cada 5 min

// El SO se configura con la cadencia MÁS AGRESIVA (5 s/5 m) para no

// perder fixes; el filtro por régimen decide qué subir realmente.

const PEDESTRIAN_DIST_M = 7;       // peatón: ≥7 m considerado movimiento

const VEHICLE_DIST_M = 10;         // vehículo: ≥10 m considerado movimiento

const VEHICLE_SPEED_MS = 1.67;

const STATIC_INIT_MS = 30_000;

const STATIC_MID_MS = 60_000;

const STATIC_HB_MS = 3 * 60_000;  // 3 min confirmado por usuario en Doze profundo

const STATIC_ESCALATE_1_MS = 5 * 60_000;

const STATIC_ESCALATE_2_MS = 30 * 60_000;

function haversine(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {

  const R = 6371e3;

  const toRad = (x: number) => (x * Math.PI) / 180;

  const dLat = toRad(b.lat - a.lat);

  const dLng = toRad(b.lng - a.lng);

  const s =

    Math.sin(dLat / 2) ** 2 +

    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;

  return 2 * R * Math.asin(Math.sqrt(s));

}

// Precisión adaptativa por régimen (alineado con foreground):

//   vehicle           → High (módem usa celdas SIM cuando no hay GNSS)

//   pedestrian        → High

//   static / heartbeat→ Balanced (ahorro)

function regimeToAccuracy(r: string): Location.LocationAccuracy {

  if (r === "vehicle") return Location.Accuracy.High;

  if (r === "pedestrian") return Location.Accuracy.High;

  return Location.Accuracy.High;

}

function bgConfig(accuracy: Location.LocationAccuracy) {

  return {

    accuracy,

    timeInterval: 5_000,

    distanceInterval: 5,

    deferredUpdatesInterval: 0,

    pausesUpdatesAutomatically: false,

    showsBackgroundLocationIndicator: true,

    activityType: Location.ActivityType.OtherNavigation as any,

    foregroundService: Platform.OS === "android" ? {

      notificationTitle: "SentinelX en patrullaje",

      notificationBody: "GPS activo.",

      notificationColor: "#00538C",

      // killServiceOnDestroy eliminado — no existe en expo-location API.

      // El service sobrevive al swipe gracias a stopWithTask="false" en AndroidManifest.xml

    } : undefined,

  };

}

/**

 * Pre-crea (idempotente) el canal Android donde Expo-location va a colgar

 * la notificación del foreground service. Indispensable porque Expo crea

 * por defecto un canal IMPORTANCE_LOW (ver LocationTaskService.kt:103)

 * que Doze suprime en ~5 min → mata el service → cero pings background.

 *

 * Truco: leyendo el source nativo de expo-location v19, el channel ID es

 * EXACTAMENTE `<appId>:<taskName>` (LocationTaskService.kt:37). Si pre-

 * creamos ese canal ANTES del primer start, cuando el SDK haga

 * `notificationManager.getNotificationChannel(id)` lo encontrará y lo

 * reusará (LocationTaskService.kt:101-106).

 *

 * IMPORTANCE_HIGH: único nivel que Samsung One UI 6+ / MIUI no puede suprimir.

 */

async function ensureGpsChannel(): Promise<boolean> {

  if (Platform.OS !== "android") return true;

  try {

    const Application = await import("expo-application");

    const Notifications = await import("expo-notifications");

    const appId = (Application as any).applicationId || "com.sentinelx.app";

    const channelId = `${appId}:${GPS_BG_TASK}`;

    await Notifications.setNotificationChannelAsync(channelId, {

      name: "GPS de patrullaje",

      description: "Mantiene activa la transmisión de ubicación en segundo plano.",

      // IMPORTANCE_HIGH (no LOW): Samsung One UI 6.1 evalúa la prioridad

      // del canal para decidir si el kernel suspende el módem del proceso

      // en Doze. Sin HIGH, el kernel mata el módem a los 5 min de pantalla

      // bloqueada (síntoma reportado: "deja de transmitir exactamente a

      // los 5 minutos"). Para evitar el banner heads-up molesto, lo

      // configuramos como visualmente discreto:

      //   • sound: null            → sin audio

      //   • enableVibrate: false   → sin vibración

      //   • enableLights: false    → sin LED de notif

      //   • showBadge: false       → sin contador en icono de la app

      // El heads-up sigue apareciendo brevemente (es comportamiento

      // intrínseco de HIGH), pero la barra de estado luce idéntica a una

      // notif persistente normal — sin ruido ni molestia continua.

      importance: Notifications.AndroidImportance.HIGH,

      enableVibrate: false,

      enableLights: false,

      showBadge: false,

      lockscreenVisibility: Notifications.AndroidNotificationVisibility.PUBLIC,

      sound: null,

    });

    return true;

  } catch {

    return false; // ← el caller sabe si falló y puede esperar al watchdog

  }

}

// ============================================================================

// COLA PERSISTENTE + ENVÍO EN LOTE  (resiliencia ante Doze / modem off)

// ============================================================================

/** Lee la cola desde AsyncStorage. Tolerante a corrupción → array vacío. */

async function readQueue(): Promise<QueuedPing[]> {

  try {

    const raw = await AsyncStorage.getItem(QUEUE_KEY);

    if (!raw) return [];

    const arr = JSON.parse(raw);

    return Array.isArray(arr) ? arr : [];

  } catch { return []; }

}

/** Escribe la cola en AsyncStorage (silencioso en caso de error). */

async function writeQueue(q: QueuedPing[]): Promise<void> {

  try { await AsyncStorage.setItem(QUEUE_KEY, JSON.stringify(q)); } catch {}

}

/**

 * Agrega un ping al final de la cola y trunca a MAX_QUEUE.

 * Si excede el cap, eliminamos los MÁS ANTIGUOS — la posición actual del

 * guarda importa más que un fix de hace 20 minutos.

 */

async function enqueuePing(p: QueuedPing): Promise<void> {

  const q = await readQueue();

  q.push(p);

  if (q.length > MAX_QUEUE) q.splice(0, q.length - MAX_QUEUE);

  await writeQueue(q);

}

/**

 * Pre-check de red usando expo-network. Si NO hay internet reachable,

 * encolamos sin gastar batería ni handshake TCP fallido. En errores del

 * módulo asumimos optimistamente que hay red (mejor intentar que perder

 * el ping silenciosamente).

 */

async function hasInternet(): Promise<boolean> {

  try {

    const Network = await import("expo-network");

    const st: any = await Network.getNetworkStateAsync();

    if (st?.isInternetReachable === false) return false;

    if (st?.isConnected === false) return false;

    return true;

  } catch { return true; }

}

// =======================================================================
// FIX DEFINITIVO: FUNCIÓN DE ENVÍO CON TIMEOUT ANTI-CONGELAMIENTO (S24)
// =======================================================================
/**
 * Ejecuta un fetch protegido con un tiempo de espera límite de 5 segundos.
 * Si Samsung One UI corta la red momentáneamente (como al colgar en WhatsApp),
 * la petición aborta limpiamente en lugar de dejar el hilo de JS colgado eternamente.
 */
async function fetchWithTimeout(url: string, options: RequestInit, timeoutMs = 5000): Promise<Response> {
  const controller = new AbortController();
  const id = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(url, {
      ...options,
      signal: controller.signal,
    });
    clearTimeout(id);
    return response;
  } catch (error: any) {
    clearTimeout(id);
    if (error.name === 'AbortError') {
      console.warn(`[SentinelX Network] Petición abortada por Timeout de ${timeoutMs}ms. Protegiendo hilos.`);
      throw new Error("NETWORK_TIMEOUT_PROTECTION");
    }
    throw error;
  }
}

/**

 * Intenta enviar TODA la cola al backend. Primer intento: endpoint batch

 * (`/api/v1/gps/ping/batch`) que envía N pings en 1 solo POST (gana 95%

 * del payload + 1 sola ventana de red, crítico en Doze). Si el backend

 * responde 404/405 (endpoint aún no desplegado), cae a envío singular

 * 1-by-1 al endpoint existente `/api/v1/gps/ping` para no bloquear la

 * compilación del APK mientras se actualiza el servidor.

 *

 * Devuelve true si TODOS los pings se enviaron OK (cola queda vacía).

 */

// =======================================================================
// FIX PROTEGIDO: VACIADO DE COLA (FLUSH) CON TIMEOUT INTEGRADO
// =======================================================================
export async function flushQueue(baseUrl: string, token: string): Promise<boolean> {
  const q = await readQueue();
  if (q.length === 0) return true;

  // ── 1) ENDPOINT BATCH PROTEGIDO (Envío masivo en un solo viaje) ──
  try {
    const res = await fetchWithTimeout(`${baseUrl}/api/v1/gps/ping/batch`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ pings: q }),
    }, 5000); // Límite estricto de 5 segundos

    if (res.ok) {
      await writeQueue([]);
      try { await AsyncStorage.setItem("sentinelx_gps_bg_lastOk", String(Date.now())); } catch {}
      return true;
    }

    if (res.status !== 404 && res.status !== 405) {
      try { await AsyncStorage.setItem("sentinelx_gps_bg_lastErr", `${Date.now()}|batch-http-${res.status}`); } catch {}
      return false;
    }
    // Si da 404/405, el servidor no tiene habilitado Batch, cae al fallback singular abajo
  } catch {
    // Si la red cae o da Timeout en el Batch, abortamos de inmediato sin bloquear la base de datos
    try { await AsyncStorage.setItem("sentinelx_gps_bg_lastErr", `${Date.now()}|batch-net-timeout`); } catch {}
    return false;
  }

  // ── 2) FALLBACK SINGULAR PROTEGIDO (Envío uno por uno si Batch no existe) ──
  const remaining: QueuedPing[] = [];
  let networkDied = false;

  for (let i = 0; i < q.length; i++) {
    if (networkDied) { 
      remaining.push(q[i]); 
      continue; 
    }
    
    const p = q[i];
    try {
      const r = await fetchWithTimeout(`${baseUrl}/api/v1/gps/ping`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          lat: p.lat, lng: p.lng,
          precision: p.precision, velocidad: p.velocidad,
          heading: p.heading, altitude: p.altitude,
          altitude_accuracy: p.altitude_accuracy,
          mocked: p.mocked, provider: p.provider,
          heading_source: p.heading_source, regime: p.regime,
        }),
      }, 5000); // Límite estricto de 5 segundos por ping

      if (r.status === 403) {
        // Cuota excedida -> descarta para no saturar
        await writeQueue([]);
        return false;
      }
      if (!r.ok) remaining.push(p);
    } catch {
      // ⚠️ EL COHETE DEFENSIVO AQUÍ ⚠️
      // Si un ping da Timeout o falla la red, guardamos este punto y activamos networkDied.
      // El bucle dejará de hacer peticiones HTTP en milisegundos y saldrá limpiamente
      // sin abrir AsyncStorage de forma concurrente, destruyendo el círculo de carga infinito.
      remaining.push(p);
      networkDied = true;
    }
  }

  await writeQueue(remaining);
  const allOk = remaining.length === 0;
  if (allOk) {
    try { await AsyncStorage.setItem("sentinelx_gps_bg_lastOk", String(Date.now())); } catch {}
  }
  return allOk;
}
//hasta aqui funcion

TaskManager.defineTask(GPS_BG_TASK, async ({ data, error }: any) => {

  if (error) return;

  const locations: Location.LocationObject[] = data?.locations || [];

  if (!locations.length) return;

  // Tomamos solo la más reciente para no inundar.

  const loc = locations[locations.length - 1];

  const accuracy = loc.coords.accuracy ?? 9999;

  if (accuracy > MAX_ACCURACY_M) return;

  const lat = loc.coords.latitude;

  const lng = loc.coords.longitude;

  const speed = loc.coords.speed ?? 0;

  // Fase 1 — telemetría GNSS adicional (heading, altitude, mocked)

  // para reconstrucción precisa de ruta + auditoría forense.

  const headingRaw = loc.coords.heading != null && loc.coords.heading >= 0 ? loc.coords.heading : null;

  const altitude = loc.coords.altitude ?? null;

  const altitudeAccuracy = loc.coords.altitudeAccuracy ?? null;

  const mocked = (loc as any).mocked === true;

  const provider = Platform.OS === "ios" ? "ios-corelocation" : "android-fused";

  const now = Date.now();

  let last: { lat: number; lng: number; t: number; acc: number } | null = null;

  try {

    const raw = await AsyncStorage.getItem(LAST_KEY);

    if (raw) last = JSON.parse(raw);

  } catch {}

  const dist = last ? haversine(last, { lat, lng }) : Infinity;

  // Derived heading: si el chip no entregó rumbo válido pero hubo

  // desplazamiento >=5 m, lo derivamos por bearing geométrico.

  let heading: number | null = headingRaw;

  let headingSource: "gnss" | "derived" | null = headingRaw != null ? "gnss" : null;

  if (heading == null && last && dist >= 5) {

    const φ1 = (last.lat * Math.PI) / 180;

    const φ2 = (lat * Math.PI) / 180;

    const Δλ = ((lng - last.lng) * Math.PI) / 180;

    const y = Math.sin(Δλ) * Math.cos(φ2);

    const x = Math.cos(φ1) * Math.sin(φ2) - Math.sin(φ1) * Math.cos(φ2) * Math.cos(Δλ);

    heading = ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;

    headingSource = "derived";

  }

  // Filtro velocidad: descartar teleports

  if (last) {

    const dtSec = Math.max(0.5, (now - last.t) / 1000);

    const impliedKmH = (dist / 1000) / (dtSec / 3600);

    if (impliedKmH > MAX_KMH) return;

  }

  // ----- Régimen escalonado (static con cadencia 30 s → 60 s → 5 min) -----

  // Leemos timestamp en que el guarda empezó a estar quieto.

  let firstStaticAt: number | null = null;

  try {

    const rawFs = await AsyncStorage.getItem(FIRST_STATIC_KEY);

    if (rawFs) firstStaticAt = JSON.parse(rawFs);

  } catch {}

  // Filtro ANTI-DRIFT (solo si actualmente estamos en static).

  // No considerar movimiento real si:

  //   - accuracy > 25 m (señal demasiado ruidosa), o

  //   - dist <= max(lastAcc, currAcc) (dentro del margen de error GPS)

  const inStatic = firstStaticAt != null;

  const lastAcc = last?.acc ?? Infinity;

  const antiDrift = inStatic && (accuracy > 200 || dist <= Math.max(lastAcc, accuracy));

  // ── CELL-TOWER / DOZE HEARTBEAT ────────────────────────────────────────────

  // Si accuracy > 30 m → GPS satelital apagado (Doze profundo), la posición

  // viene de antenas celulares (100-500 m de error). No clasificamos movimiento

  // (dist no es fiable) — enviamos heartbeat si pasaron ≥3 min desde el último

  // ping exitoso. Si no hay red, encolamos para flush cuando vuelva internet.

  const isCellTower = accuracy > 150;

  if (isCellTower) {

    if (!last || (now - last.t) >= STATIC_HB_MS) {

      const token2 = await AsyncStorage.getItem(TOKEN_KEY);

      const baseUrl2 = await AsyncStorage.getItem(BASE_URL_KEY);

      if (token2 && baseUrl2) {

        const cellPing = {

          lat, lng, precision: accuracy, velocidad: speed,

          heading: null as null, altitude, altitude_accuracy: altitudeAccuracy,

          mocked, provider, heading_source: null as null, regime: "cell_heartbeat",

        };

        try {

          const r = await fetch(`${baseUrl2}/api/v1/gps/ping`, {

            method: "POST",

            headers: { "Content-Type": "application/json", Authorization: `Bearer ${token2}` },

            body: JSON.stringify(cellPing),

          });

          if (r.ok) {

            await AsyncStorage.setItem(LAST_KEY, JSON.stringify({ lat, lng, t: now, acc: accuracy }));

            try { await AsyncStorage.setItem("sentinelx_gps_bg_lastOk", String(now)); } catch {}

          } else if (r.status === 403) {

            await Location.stopLocationUpdatesAsync(GPS_BG_TASK).catch(() => {});

          }

        } catch {

          // Sin red → encolar para flush cuando vuelva internet

          await enqueuePing({ ...cellPing, ts: now });

        }

      }

    }

    return; // No procesar como ping GPS normal — salir limpio

  }

  let regime: "vehicle" | "pedestrian" | "static_heartbeat" | "static" = "static";

  let shouldSend = false;

  if (!last) {

    regime = speed >= VEHICLE_SPEED_MS ? "vehicle" : "pedestrian";

    shouldSend = true;

    firstStaticAt = null;

  } else if (speed >= VEHICLE_SPEED_MS && dist >= VEHICLE_DIST_M && !antiDrift) {

    regime = "vehicle";

    shouldSend = true;

    firstStaticAt = null;

  } else if (dist >= PEDESTRIAN_DIST_M && !antiDrift) {

    regime = "pedestrian";

    shouldSend = true;

    firstStaticAt = null;

  } else {

    // STATIC con cadencia escalonada.

    if (firstStaticAt == null) firstStaticAt = now;

    const staticAge = now - firstStaticAt;

    const staticGap = staticAge < STATIC_ESCALATE_1_MS

      ? STATIC_INIT_MS

      : staticAge < STATIC_ESCALATE_2_MS

        ? STATIC_MID_MS

        : STATIC_HB_MS;

    if (now - last.t >= staticGap) {

      regime = staticAge >= STATIC_ESCALATE_2_MS ? "static_heartbeat" : "static";

      shouldSend = true;

    } else {

      // No upload aún — persistimos firstStaticAt y salimos.

      try { await AsyncStorage.setItem(FIRST_STATIC_KEY, JSON.stringify(firstStaticAt)); } catch {}

      return;

    }

  }

  // Reconfigurar SDK con la precisión adaptativa si cambió el régimen.

  // (vehicle→High, pedestrian→High, static/hb→Balanced)

// ── RECONFIGURACIÓN DINÁMICA ELIMINADA ──────────────────────────────────

  // El stop/start por cambio de régimen mata el GPS tras llamadas WhatsApp:

  // Android pausa el foreground service para el audio → stop() funciona pero

  // start() falla silenciosamente → GPS nunca se recupera.

  // Precisión fija Location.Accuracy.High desde startBackgroundGps() cubre todos

  // los regímenes sin necesidad de reconfigurar en runtime.

  // Persistir/limpiar firstStaticAt según corresponda.

 // Reconfiguración de precisión con guard 90s — seguro para MIUI y Samsung.
  // MIUI necesita ver actividad del service (stop+start) para no matarlo al
  // bloquear pantalla. El guard de 90s evita el race condition de Samsung
  // durante llamadas WhatsApp (el audio toma prioridad en los primeros segundos
  // del cambio — a los 90s el service ya está estable y start() no falla).
  try {
    const desiredAcc = String(regimeToAccuracy(regime));
    const storedAcc  = await AsyncStorage.getItem(ACCURACY_KEY);
    if (storedAcc !== null && storedAcc !== desiredAcc) {
      const lastReconfig = parseInt(
        (await AsyncStorage.getItem("sentinelx_gps_last_reconfig")) ?? "0", 10
      );
      if (now - lastReconfig >= 90_000) {
        await Location.stopLocationUpdatesAsync(GPS_BG_TASK).catch(() => {});
        await Location.startLocationUpdatesAsync(GPS_BG_TASK, bgConfig(regimeToAccuracy(regime)));
        await AsyncStorage.setItem(ACCURACY_KEY, desiredAcc);
        try { await AsyncStorage.setItem("sentinelx_gps_last_reconfig", String(now)); } catch {}
      }
    }
  } catch {}

  // Persistir/limpiar firstStaticAt según corresponda.

  try {

    if (firstStaticAt == null) await AsyncStorage.removeItem(FIRST_STATIC_KEY);

    else await AsyncStorage.setItem(FIRST_STATIC_KEY, JSON.stringify(firstStaticAt));

  } catch {}

  if (!shouldSend) return;

  // Resolve URL + token. Estrategia robusta:

  // 1) AsyncStorage (rápido, plano)

  // 2) Self-heal: si está vacío/corrupto, leer de SecureStore como fallback

  //    (Keychain/Keystore SÍ es accesible desde TaskManager nativo en Android)

  //    y re-escribir AsyncStorage para próximos pings.

  let token = await AsyncStorage.getItem(TOKEN_KEY);

  if (!token || token.length < 20) {

    try {

      const { storage } = await import("@/src/utils/storage");

      const fresh = await storage.secureGet<string>(TOKEN_KEY, "");

      if (fresh && fresh.length >= 20) {

        token = fresh;

        await AsyncStorage.setItem(TOKEN_KEY, fresh);

      }

    } catch {}

  }

  const baseUrl = await AsyncStorage.getItem(BASE_URL_KEY);

  if (!token || !baseUrl) {

    // Heartbeat diagnóstico para inspección post-mortem desde otra pantalla.

    try { await AsyncStorage.setItem("sentinelx_gps_bg_lastErr", `${Date.now()}|no-creds`); } catch {}

    return;

  }

  try {

    // ═══════════════════════════════════════════════════════════════

    // PATRÓN SENIOR: fast-path directo + queue como red de seguridad.

    // ═══════════════════════════════════════════════════════════════

    // 1) Intento DIRECTO primero (lo que históricamente funcionaba):

    //    - 1 fetch al endpoint singular existente.

    //    - Cero overhead de AsyncStorage en el camino feliz.

    //    - Mismo throughput de batería que la versión original.

    //

    // 2) SOLO si el fetch falla (red caída, HTTP error, timeout, Doze):

    //    - Encolamos el ping en AsyncStorage para reenvío posterior.

    //    - El watchdog (15 min) o el siguiente tick exitoso lo flushea.

    //

    // 3) En cada ping exitoso, oportunísticamente flusheamos cualquier

    //    cola pendiente — gratis, ya hay una conexión TCP abierta y

    //    los datos del SO indican que tenemos red ahora mismo.

    //

    // Esto es lo que hacen RUM agents (Datadog, Sentry, NewRelic):

    // optimistic direct, defensive enqueue. Queue es la red, no la ruta.

    const pingBody = {

      lat, lng,

      precision: accuracy,

      velocidad: speed,

      heading,

      altitude,

      altitude_accuracy: altitudeAccuracy,

      mocked,

      provider,

      heading_source: headingSource,

      regime,

    };

    let directOk = false;

    try {

      const res = await fetch(`${baseUrl}/api/v1/gps/ping`, {

        method: "POST",

        headers: {

          "Content-Type": "application/json",

          Authorization: `Bearer ${token}`,

        },

        body: JSON.stringify(pingBody),

      });

      if (res.status === 403) {

        // GPS_LIMIT_REACHED → la tenant agotó cuota. Apaga tracking y

        // vacía cola para no spamear backend.

        await Location.stopLocationUpdatesAsync(GPS_BG_TASK).catch(() => {});

        await AsyncStorage.removeItem(LAST_KEY);

        await AsyncStorage.removeItem(FIRST_STATIC_KEY);

        await AsyncStorage.removeItem(ACCURACY_KEY);

        await AsyncStorage.removeItem(QUEUE_KEY);

        return;

      }

      if (res.ok) {

        directOk = true;

        await AsyncStorage.setItem(LAST_KEY, JSON.stringify({ lat, lng, t: now, acc: accuracy }));

        try { await AsyncStorage.setItem("sentinelx_gps_bg_lastOk", String(now)); } catch {}

      } else {

        try { await AsyncStorage.setItem("sentinelx_gps_bg_lastErr", `${now}|http-${res.status}`); } catch {}

      }

    } catch (e: any) {

      try { await AsyncStorage.setItem("sentinelx_gps_bg_lastErr", `${now}|net-${String(e?.message || e).slice(0, 50)}`); } catch {}

    }

    if (directOk) {

      // Oportunismo: ya tenemos red comprobada. Si hay cola pendiente de

      // ticks previos donde la red estaba caída, flusheamos AHORA en el

      // mismo proceso. Si falla, queda para el próximo tick.

      try {

        const q = await readQueue();

        if (q.length > 0) {

          await flushQueue(baseUrl, token);

        }

      } catch { /* ignore — el ping principal ya llegó */ }

      return;

    }

    // Direct path falló (red, HTTP error, timeout). Encolamos para que

    // el siguiente tick exitoso o el watchdog lo recupere.

    await enqueuePing({ ...pingBody, ts: now });

  } catch (e: any) {

    // Catch-all defensivo: NUNCA dejamos que un error desconocido mate

    // el handler. TaskManager debe poder llamarnos de nuevo en el

    // próximo tick.

    try { await AsyncStorage.setItem("sentinelx_gps_bg_lastErr", `${now}|task-${String(e?.message || e).slice(0, 60)}`); } catch {}

  }

});

/**

 * Inicia el tracking en background. Resuelve automáticamente el token

 * desde SecureStore (donde el auth context lo persiste) y el baseUrl

 * desde `api/client`. Si pasas `opts.token`/`opts.baseUrl` los usa como

 * override (útil para tests). Si NO encuentra credenciales lanza error

 * descriptivo para que el caller lo muestre al usuario.

 */

export async function startBackgroundGps(opts?: { baseUrl?: string; token?: string }) {

  // Resolución defensiva: probamos token desde SecureStore primero

  // (origen oficial — auth context). Si fallara, usamos override.

  let token = opts?.token;

  if (!token) {

    try {

      const { storage } = await import("@/src/utils/storage");

      token = await storage.secureGet<string>(TOKEN_KEY, "");

    } catch {}

  }

  let baseUrl = opts?.baseUrl;

  if (!baseUrl) {

    try {

      const { getBaseUrl } = await import("@/src/api/client");

      baseUrl = getBaseUrl();

    } catch {}

  }

  if (!token) throw new Error("Token no disponible (SecureStore vacío — vuelve a iniciar sesión).");

  if (!baseUrl) throw new Error("EXPO_PUBLIC_BACKEND_URL no configurada en el build.");

  await AsyncStorage.setItem(BASE_URL_KEY, baseUrl);

  await AsyncStorage.setItem(TOKEN_KEY, token);

  // Pre-creamos el canal de notificación (IMPORTANCE_LOW) — IMPRESCINDIBLE

  // para que Doze (Samsung/Xiaomi) no suprima la notif y mate el service.

  // ← CANAL SIEMPRE, ANTES DE CUALQUIER RETURN

  await ensureGpsChannel();

  const already = await Location.hasStartedLocationUpdatesAsync(GPS_BG_TASK).catch(() => false);

  if (already) {

    // Aunque ya corra, re-aplicar config por si cambió la precisión

    return; // ahora sí es seguro salir

  }

  await AsyncStorage.removeItem(LAST_KEY);

  await AsyncStorage.removeItem(FIRST_STATIC_KEY);

  await AsyncStorage.removeItem(ACCURACY_KEY);

  const initialAcc = Location.Accuracy.High

  await Location.startLocationUpdatesAsync(GPS_BG_TASK, bgConfig(initialAcc));

  await AsyncStorage.setItem(ACCURACY_KEY, String(initialAcc));

  // ── REQUEST_IGNORE_BATTERY_OPTIMIZATIONS ─────────────────────────────────

  // Solicita excluir la app de la optimización de batería de Samsung One UI.

  // Sin esta aprobación el foreground service muere a los 3-5 min aunque el

  // permiso esté en AndroidManifest. El diálogo se muestra UNA sola vez.

  // Usa expo-intent-launcher que ya está incluido en Expo SDK — sin deps extra.

  if (Platform.OS === "android") {

    try {

      const already = await AsyncStorage.getItem("sentinelx_battery_opt_ok");

      if (!already) {

        const IntentLauncher = await import("expo-intent-launcher");

        const Application   = await import("expo-application");

        const appId = (Application as any).applicationId ?? "com.sentinelx.app";

        await IntentLauncher.startActivityAsync(

          "android.settings.REQUEST_IGNORE_BATTERY_OPTIMIZATIONS",

          { data: `package:${appId}` }

        );

        // Guardamos flag para no volver a preguntar en próximas sesiones

        await AsyncStorage.setItem("sentinelx_battery_opt_ok", "1");

      }

    } catch {

      // Si IntentLauncher no está disponible o falla, continuar sin bloquear

    }

  }

}

export async function stopBackgroundGps() {

  const running = await Location.hasStartedLocationUpdatesAsync(GPS_BG_TASK).catch(() => false);

  if (running) await Location.stopLocationUpdatesAsync(GPS_BG_TASK).catch(() => {});

  await AsyncStorage.removeItem(LAST_KEY);

  await AsyncStorage.removeItem(FIRST_STATIC_KEY);

  await AsyncStorage.removeItem(ACCURACY_KEY);

  await AsyncStorage.removeItem(QUEUE_KEY);

}

export async function isBackgroundGpsRunning(): Promise<boolean> {

  try {

    return await Location.hasStartedLocationUpdatesAsync(GPS_BG_TASK);

  } catch {

    return false;

  }

}

// ═══════════════════════════════════════════════════════════════════════

// CANAL REDUNDANTE — Background Task (watchdog).

// Sondea ubicación cada ~15 min INDEPENDIENTEMENTE de startLocationUpdates.

// Si el SDK de Location se "duerme" tras varios minutos de pantalla

// bloqueada (problema conocido en Android), este canal sigue enviando

// pings via AlarmManager / WorkManager nativo. Mínimo del SO: 15 min.

// ═══════════════════════════════════════════════════════════════════════

const GPS_WATCHDOG_TASK = "sentinelx-gps-watchdog";

TaskManager.defineTask(GPS_WATCHDOG_TASK, async () => {
  try {
    const [token, baseUrl] = await Promise.all([
      AsyncStorage.getItem(TOKEN_KEY),
      AsyncStorage.getItem(BASE_URL_KEY),
    ]);
    if (!token || !baseUrl) return;
    const now = Date.now();

    // ── ESTÍMULO ANTI-SUSPENSIÓN (Xiaomi MIUI / HyperOS / Samsung One UI) ─
    // Refrescar el canal de notificación demuestra actividad legítima al OS
    // y resetea el timer de muerte de MIUI sin hacer stop/start del service.
    // Esto cubre el caso Xiaomi donde el service muere al bloquear pantalla.
    await ensureGpsChannel().catch(() => {});

    // ── SELF-HEAL CONDICIONAL ────────────────────────────────────────────────
    // Solo ejecutamos stop/start si el foreground service está genuinamente
    // muerto (sin ping en 10 min). Si cell_heartbeat o el path normal están
    // funcionando, lastOk se actualiza cada 3 min y stale nunca es true.
    // NO actualizamos lastOk aquí incondicionalmente — eso ocultaría fallas
    // reales del GPS y desactivaría el self-heal permanentemente.
    try {
      const lastOk = parseInt(
        (await AsyncStorage.getItem("sentinelx_gps_bg_lastOk")) || "0", 10
      );
      const stale = Date.now() - lastOk > 10 * 60_000;
      if (stale) {
        // Service genuinamente muerto — verificar canal y reiniciar
        const channelOk = await ensureGpsChannel();
        if (channelOk) {
          const running = await Location.hasStartedLocationUpdatesAsync(GPS_BG_TASK).catch(() => false);
          if (running) {
            await Location.stopLocationUpdatesAsync(GPS_BG_TASK).catch(() => {});
          }
          const accStored = (await AsyncStorage.getItem(ACCURACY_KEY)) || String(Location.Accuracy.High);
          await Location.startLocationUpdatesAsync(
            GPS_BG_TASK,
            bgConfig(Number(accStored) as Location.LocationAccuracy)
          );
          try { await AsyncStorage.setItem("sentinelx_gps_bg_selfheal", String(now)); } catch {}
        }
      }
    } catch {}

    // ── PING DEL WATCHDOG ────────────────────────────────────────────────────
    // Captura posición actual y encola. Si hay red, flush inmediato.
    const loc = await Location.getCurrentPositionAsync({
      accuracy: Location.Accuracy.High,
    }).catch(() => null);

    if (loc) {
      const accuracy = loc.coords.accuracy ?? 9999;
      if (accuracy <= MAX_ACCURACY_M) {
        await enqueuePing({
          lat: loc.coords.latitude,
          lng: loc.coords.longitude,
          precision: accuracy,
          velocidad: loc.coords.speed ?? 0,
          heading: loc.coords.heading != null && loc.coords.heading >= 0 ? loc.coords.heading : null,
          altitude: loc.coords.altitude,
          altitude_accuracy: loc.coords.altitudeAccuracy,
          mocked: (loc as any).mocked === true,
          provider: Platform.OS === "ios" ? "ios-corelocation" : "android-fused",
          heading_source: "gnss",
          regime: "watchdog",
          ts: now,
        });
      }
    }

    if (!(await hasInternet())) return;
    const ok = await flushQueue(baseUrl, token);
    if (ok) {
      try { await AsyncStorage.setItem("sentinelx_gps_bg_watchdogOk", String(now)); } catch {}
    }
  } catch (e: any) {
    try { await AsyncStorage.setItem("sentinelx_gps_bg_lastErr", `${Date.now()}|wd-crash-${String(e?.message).slice(0,30)}`); } catch {}
  }
});


export async function startGpsWatchdog() {

  try {

    const BG = await import("expo-background-task");

    const TaskManager = await import("expo-task-manager");

    const registered = await TaskManager.isTaskRegisteredAsync(GPS_WATCHDOG_TASK).catch(() => false);

    if (!registered) {

      await BG.registerTaskAsync(GPS_WATCHDOG_TASK, { minimumInterval: 15 * 60 });

    }

  } catch {}

}

export async function stopGpsWatchdog() {

  try {

    const BG = await import("expo-background-task");

    await BG.unregisterTaskAsync(GPS_WATCHDOG_TASK);

  } catch {}

}