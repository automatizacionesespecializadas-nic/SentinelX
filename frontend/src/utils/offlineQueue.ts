/**
 * Sentinel X — Offline sync queue.
 * Stores operational POST requests (bitacora, rondines, etc.) when offline,
 * auto-flushes when network returns. Exponential retry on failures.
 */
import NetInfo from "@react-native-community/netinfo";
import { storage } from "@/src/utils/storage";
import { api } from "@/src/api/client";

const QUEUE_KEY = "sentinelx_offline_queue";

export type QueueOp = {
  id: string;
  path: string;     // e.g. "/bitacora"
  body: any;
  createdAt: number;
  attempts: number;
};

type Listener = (count: number, online: boolean) => void;
const listeners = new Set<Listener>();
let online = true;
let flushing = false;
let backoffMs = 2000;
// SIX SIGMA v6 FQ-6 — timeout guard sobre el lock `flushing`.
// Sin este guard, si `flush()` cuelga en un fetch sin timeout (VoIP mid-request),
// el lock queda locked FOREVER y bitácora/rondines dejan de sincronizar.
// Mismo patrón que FQ-4 en backgroundTask.ts para consistencia arquitectónica.
let flushingStartedAt = 0;
const FLUSHING_LOCK_TIMEOUT_MS = 60_000;

async function readQueue(): Promise<QueueOp[]> {
  const raw = await storage.getItem<string>(QUEUE_KEY, "[]");
  try {
    return JSON.parse(raw || "[]");
  } catch {
    return [];
  }
}

async function writeQueue(q: QueueOp[]) {
  await storage.setItem(QUEUE_KEY, JSON.stringify(q));
}

function notify(count: number) {
  listeners.forEach((l) => {
    try { l(count, online); } catch {}
  });
}

export const offlineQueue = {
  subscribe(l: Listener): () => void {
    listeners.add(l);
    readQueue().then((q) => l(q.length, online));
    return () => listeners.delete(l);
  },

  async size(): Promise<number> {
    const q = await readQueue();
    return q.length;
  },

  async enqueue(path: string, body: any): Promise<QueueOp> {
    const op: QueueOp = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      path,
      body,
      createdAt: Date.now(),
      attempts: 0,
    };
    const q = await readQueue();
    q.push(op);
    await writeQueue(q);
    notify(q.length);
    // trigger flush
    void offlineQueue.flush();
    return op;
  },

  async flush(): Promise<{ sent: number; remaining: number }> {
    // SIX SIGMA v6 FQ-6 — Timeout guard sobre el lock global.
    // Si `flushing` lleva > 60s activo, la operación previa colgó
    // (network hang sin timeout interno). Forzamos liberación para
    // evitar deadlock perpetuo.
    if (flushing) {
      const heldFor = Date.now() - flushingStartedAt;
      if (heldFor < FLUSHING_LOCK_TIMEOUT_MS) {
        const q = await readQueue();
        return { sent: 0, remaining: q.length };
      }
      // Lock stale → forzar liberación
      console.warn(`[offlineQueue] Lock stale ${heldFor}ms — forcing release`);
      flushing = false;
    }
    if (!online) {
      const q = await readQueue();
      return { sent: 0, remaining: q.length };
    }
    flushing = true;
    flushingStartedAt = Date.now();
    try {
      let q = await readQueue();
      let sent = 0;
      const kept: QueueOp[] = [];
      for (const op of q) {
        const res = await api.postOp(op.path, op.body);
        if (res.ok) {
          sent++;
          backoffMs = 2000; // reset backoff
        } else if (res.status >= 400 && res.status < 500 && res.status !== 401 && res.status !== 429) {
          // permanent client error → drop (do NOT keep forever)
          sent++; // count as processed
        } else {
          op.attempts += 1;
          kept.push(op);
        }
      }
      await writeQueue(kept);
      notify(kept.length);
      if (kept.length > 0) {
        // schedule retry with exponential backoff
        backoffMs = Math.min(backoffMs * 2, 60_000);
        setTimeout(() => { void offlineQueue.flush(); }, backoffMs);
      }
      return { sent, remaining: kept.length };
    } finally {
      flushing = false;
      flushingStartedAt = 0;
    }
  },

  startMonitor(): () => void {
    const unsub = NetInfo.addEventListener((state) => {
      const wasOnline = online;
      online = !!state.isConnected && state.isInternetReachable !== false;
      readQueue().then((q) => notify(q.length));
      if (!wasOnline && online) {
        // came back online → flush
        void offlineQueue.flush();
      }
    });
    // initial check
    NetInfo.fetch().then((state) => {
      online = !!state.isConnected && state.isInternetReachable !== false;
      readQueue().then((q) => notify(q.length));
      if (online) void offlineQueue.flush();
    });
    return () => unsub();
  },

  isOnline(): boolean {
    return online;
  },
};
