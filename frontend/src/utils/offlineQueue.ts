/**
 * Sentinel X — Offline sync queue (Fase 2).
 *
 * Mejoras sobre la versión original:
 *  - `client_id` auto-generado y enviado en el body para idempotencia
 *    end-to-end (si el server ya creó el doc pero el 2xx se perdió en red,
 *    el reintento devuelve el doc existente en lugar de duplicar).
 *  - `userId` scope por operación → en teléfonos compartidos, las ops
 *    pendientes de un guardia NO se envían cuando otro guardia loguea.
 *    (La cola drena solo ops cuyo userId == sesión activa o sin userId.)
 *  - "Dead letter" local: si el server rechaza con 4xx !=401/429, la op
 *    se mueve a una lista separada con la razón para auditar sin ensuciar
 *    la UI del guardia.
 *  - `size()` y `subscribe` cuentan SOLO las ops del guardia activo.
 */
import NetInfo from "@react-native-community/netinfo";
import { AppState } from "react-native";
import { storage } from "@/src/utils/storage";
import { api } from "@/src/api/client";
import { uploadPhotoToKey } from "@/src/utils/upload";
import { deletePhotos, type LocalPhotoRef } from "@/src/offline/photoStorage";

const QUEUE_KEY = "sentinelx_offline_queue";
const DEADLETTER_KEY = "sentinelx_offline_deadletter";
const MAX_DEADLETTER = 200;

export type QueueOp = {
  id: string;              // local UUID (también se usa como client_id)
  path: string;            // e.g. "/bitacora"
  body: any;
  createdAt: number;
  attempts: number;
  /** User ID del guardia que creó la operación. Si está presente, la op
   *  SOLO sincroniza cuando ese userId está logueado. Teléfonos compartidos
   *  no deben sincronizar accidentalmente ops del guardia anterior con el
   *  token del nuevo. */
  userId?: string;
  /** FASE 3 — Fotos locales que deben subirse ANTES del POST principal.
   *  Al drenar: por cada foto, subimos a S3, recibimos `key`, reemplazamos
   *  el campo correspondiente del body. Tras POST exitoso, borramos los
   *  archivos locales del disco. */
  local_photos?: LocalPhotoRef[];
};

export type DeadLetterOp = QueueOp & {
  failedAt: number;
  status: number;
  reason: string;
};

type Listener = (count: number, online: boolean) => void;
const listeners = new Set<Listener>();
let online = true;
let flushing = false;
let backoffMs = 2000;
let flushingStartedAt = 0;
const FLUSHING_LOCK_TIMEOUT_MS = 60_000;

/** Usuario actualmente logueado — setear desde AuthContext. Null = sin
 *  sesión (cola NO drena para evitar enviar ops con credencial errónea). */
let activeUserId: string | null = null;

async function readQueue(): Promise<QueueOp[]> {
  const raw = await storage.getItem<string>(QUEUE_KEY, "[]");
  try { return JSON.parse(raw || "[]"); } catch { return []; }
}

async function writeQueue(q: QueueOp[]) {
  await storage.setItem(QUEUE_KEY, JSON.stringify(q));
}

async function readDeadLetter(): Promise<DeadLetterOp[]> {
  const raw = await storage.getItem<string>(DEADLETTER_KEY, "[]");
  try { return JSON.parse(raw || "[]"); } catch { return []; }
}

async function writeDeadLetter(q: DeadLetterOp[]) {
  // Cap tamaño para evitar crecimiento infinito (guardamos los más nuevos).
  const trimmed = q.length > MAX_DEADLETTER ? q.slice(-MAX_DEADLETTER) : q;
  await storage.setItem(DEADLETTER_KEY, JSON.stringify(trimmed));
}

function notify(count: number) {
  listeners.forEach((l) => { try { l(count, online); } catch {} });
}

/** Cuenta solo las ops pendientes del guardia activo (o sin dueño). */
async function countForActive(): Promise<number> {
  const q = await readQueue();
  if (!activeUserId) return q.length;
  return q.filter((op) => !op.userId || op.userId === activeUserId).length;
}

function generateId(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export const offlineQueue = {
  /** Setter desde AuthContext al crear/cerrar sesión. */
  setActiveUser(userId: string | null): void {
    activeUserId = userId;
    countForActive().then((c) => notify(c));
    if (userId && online) void offlineQueue.flush();
  },

  subscribe(l: Listener): () => void {
    listeners.add(l);
    countForActive().then((c) => l(c, online));
    return () => listeners.delete(l);
  },

  async size(): Promise<number> {
    return countForActive();
  },

  /**
   * Devuelve los items PENDIENTES para una ruta concreta (ej. "/bitacora",
   * "/incidencias"), con shape compatible con lo que el server devuelve.
   * Cada item incluye:
   *   - id = client_id de la operación (usado para deduplicar al llegar
   *     el mismo registro desde el server después del flush)
   *   - created_at = timestamp local de cuando se encoló
   *   - _pending = true (flag para que la UI pinte un badge "Pendiente")
   *   - _localPhotos = referencias a fotos aún en disco (para render local)
   *   - resto: todo el body del POST (descripcion, origen, etc.)
   *
   * Filtra por `activeUserId` para teléfonos compartidos (el feed de un
   * guardia nunca ve los pendientes de otro).
   */
  async getPendingItems(path: string): Promise<any[]> {
    const q = await readQueue();
    return q
      .filter((op) => op.path === path && (!op.userId || op.userId === activeUserId))
      .map((op) => ({
        ...op.body,
        id: op.body?.client_id || op.id,
        created_at: new Date(op.createdAt).toISOString(),
        _pending: true,
        _localPhotos: op.local_photos || [],
      }));
  },

  /**
   * Encolar una operación. Genera `client_id` y lo inyecta al body si no
   * existe, para que el backend pueda deduplicar al reintentar.
   *
   * Si la op tiene fotos capturadas sin red, pasarlas en `local_photos` —
   * la cola las sube primero (al drenar) y reemplaza el campo bodyField
   * con las keys antes de hacer el POST. Tras POST exitoso, borra las
   * fotos locales del disco (ahorro de espacio como pediste).
   */
  async enqueue(
    path: string,
    body: any,
    opts?: { local_photos?: LocalPhotoRef[] },
  ): Promise<QueueOp> {
    const id = generateId();
    const bodyWithClientId = {
      ...body,
      client_id: (body && body.client_id) || id,
    };
    const op: QueueOp = {
      id,
      path,
      body: bodyWithClientId,
      createdAt: Date.now(),
      attempts: 0,
      userId: activeUserId || undefined,
      local_photos: opts?.local_photos && opts.local_photos.length > 0 ? opts.local_photos : undefined,
    };
    const q = await readQueue();
    q.push(op);
    await writeQueue(q);
    notify(await countForActive());
    void offlineQueue.flush();
    return op;
  },

  async flush(): Promise<{ sent: number; remaining: number; failed: number }> {
    if (flushing) {
      const heldFor = Date.now() - flushingStartedAt;
      if (heldFor < FLUSHING_LOCK_TIMEOUT_MS) {
        return { sent: 0, remaining: await countForActive(), failed: 0 };
      }
      console.warn(`[offlineQueue] Lock stale ${heldFor}ms — forzando release`);
      flushing = false;
    }
    if (!online) {
      return { sent: 0, remaining: await countForActive(), failed: 0 };
    }
    // Sin sesión activa no drenamos — una op con client_id puede pertenecer
    // a otro guardia que todavía no volvió al teléfono.
    if (!activeUserId) {
      return { sent: 0, remaining: await countForActive(), failed: 0 };
    }

    flushing = true;
    flushingStartedAt = Date.now();
    try {
      let q = await readQueue();
      const dead = await readDeadLetter();
      let sent = 0;
      let failed = 0;
      const kept: QueueOp[] = [];

      for (const op of q) {
        // Teléfono compartido: no mandes ops de otro guardia con el token actual.
        if (op.userId && op.userId !== activeUserId) { kept.push(op); continue; }

        // ─── FASE 3 — Subir fotos locales antes del POST principal ───
        // Si falla la subida, la op queda en cola con las fotos todavía
        // en disco. El próximo intento de drain reintenta el upload (que
        // es idempotente del lado server porque usa content hash + path).
        let uploadFailed = false;
        if (op.local_photos && op.local_photos.length > 0) {
          const keys: string[] = [];
          for (const p of op.local_photos) {
            try {
              const res = await uploadPhotoToKey(p.localUri, p.kind, {
                cliente_id: p.cliente_id || null,
                objetivo_id: p.objetivo_id || null,
                asignacion_id: p.asignacion_id || null,
                record_id: p.record_id || op.body?.client_id || op.id,
                foto_id: p.foto_id,
              });
              if (res?.key) keys.push(res.key);
              else throw new Error("upload sin key");
            } catch (e) {
              uploadFailed = true;
              break;
            }
          }
          if (uploadFailed) {
            // Dejamos la op para el próximo flush (con las fotos locales intactas).
            op.attempts += 1;
            kept.push(op);
            continue;
          }
          // Inyectar keys en el campo correcto del body.
          const firstField = op.local_photos[0]?.bodyField || "evidencias_keys";
          if (firstField === "evidencia_key") {
            op.body.evidencia_key = keys[0];
          } else {
            op.body.evidencias_keys = [...(op.body.evidencias_keys || []), ...keys];
          }
          // Removemos cualquier base64 que pudiera haber quedado como fallback.
          delete op.body.evidencias_base64;
          delete op.body.evidencia_base64;
        }

        const res = await api.postOp(op.path, op.body);
        if (res.ok) {
          sent++;
          backoffMs = 2000;
          // ✅ POST OK — borrar fotos locales (ahorro de espacio como pediste).
          if (op.local_photos && op.local_photos.length > 0) {
            try { await deletePhotos(op.local_photos.map((p) => p.localUri)); } catch {}
          }
        } else if (res.status === 401 || res.status === 429 || res.status >= 500 || !res.status) {
          // Reintentables: auth expirado, rate limit, 5xx, timeout/net error.
          op.attempts += 1;
          kept.push(op);
        } else {
          // 4xx permanente → dead-letter con las fotos aún referenciadas para
          // que el admin pueda auditar/reprocesar manualmente si quisiera.
          dead.push({
            ...op,
            failedAt: Date.now(),
            status: res.status,
            reason: res.error || "rechazado por el servidor",
          });
          failed++;
        }
      }
      await writeQueue(kept);
      await writeDeadLetter(dead);
      notify(await countForActive());
      if (kept.some((op) => !op.userId || op.userId === activeUserId)) {
        backoffMs = Math.min(backoffMs * 2, 60_000);
        setTimeout(() => { void offlineQueue.flush(); }, backoffMs);
      }
      return { sent, remaining: kept.length, failed };
    } finally {
      flushing = false;
      flushingStartedAt = 0;
    }
  },

  /** Útil para pantallas de diagnóstico (ej: admin ve ops fallidas). */
  async getDeadLetter(): Promise<DeadLetterOp[]> {
    return readDeadLetter();
  },

  async clearDeadLetter(): Promise<void> {
    await writeDeadLetter([]);
  },

  startMonitor(): () => void {
    const unsub = NetInfo.addEventListener((state) => {
      const wasOnline = online;
      online = !!state.isConnected && state.isInternetReachable !== false;
      countForActive().then((c) => notify(c));
      if (!wasOnline && online) void offlineQueue.flush();
    });
    NetInfo.fetch().then((state) => {
      online = !!state.isConnected && state.isInternetReachable !== false;
      countForActive().then((c) => notify(c));
      if (online && activeUserId) void offlineQueue.flush();
    });
    // ──────────────────────────────────────────────────────────────────
    // Iter 65 — AppState resync.
    // Android suspende el JS runtime cuando la app vive >15-30 min en
    // background. Mientras está suspendido, los cambios de NetInfo (red
    // que vuelve) NO disparan el listener de arriba — se pierden. Cuando
    // el usuario reabre la app, `online` queda en false y la cola nunca
    // drena, aunque haya red y sesión activa (bug reportado: bitácora
    // offline no salió en 5 horas con internet).
    //
    // Fix: cada vez que AppState vuelve a "active", consultamos NetInfo
    // fresco; si hay red + sesión + ops pendientes, forzamos flush.
    // Idempotente y seguro: si no hay red o no hay sesión, no hace nada.
    // ──────────────────────────────────────────────────────────────────
    const appSub = AppState.addEventListener("change", (s) => {
      if (s !== "active") return;
      NetInfo.fetch().then((state) => {
        const wasOnline = online;
        online = !!state.isConnected && state.isInternetReachable !== false;
        countForActive().then((c) => notify(c));
        // Dispara flush tanto si cambió el estado (cubre pérdida de
        // evento durante el suspend) como si ya estaba online (cubre el
        // caso donde el listener de NetInfo se perdió el toggle).
        if (online && activeUserId) {
          if (!wasOnline) {
            console.log("[offlineQueue] AppState active: red recuperada → flush");
          } else {
            console.log("[offlineQueue] AppState active: flush resync");
          }
          void offlineQueue.flush();
        }
      }).catch(() => { /* defensive */ });
    });
    return () => { unsub(); appSub.remove(); };
  },

  isOnline(): boolean { return online; },
};
