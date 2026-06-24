/* eslint-disable */
/**
 * STANDALONE validation test para la lógica del queue persistente del GPS.
 *
 * NO depende de Expo runtime — replica EXACTAMENTE las funciones
 * `enqueuePing`, `readQueue`, `writeQueue`, `flushQueue` y `hasInternet`
 * de `/app/frontend/src/gps/backgroundTask.ts` con mocks de AsyncStorage,
 * fetch y expo-network. El propósito es validar que:
 *
 *   1) Pings se ENCOLAN en AsyncStorage cuando no hay red.
 *   2) Pings se ENVÍAN al server cuando hay red (vía batch o singular).
 *   3) Cuando batch endpoint responde 404, FALLBACK a singular funciona.
 *   4) Si la red cae a mitad del flush, los pings restantes se PRESERVAN.
 *   5) El cap MAX_QUEUE=50 descarta los más antiguos.
 *   6) hasInternet() respeta isInternetReachable=false.
 *
 * Ejecutar con:  node /app/frontend/__tests__/gpsQueue.standalone.test.js
 * Exit code 0 = todo pasó; ≠0 = al menos un assert falló.
 */

const QUEUE_KEY = "sentinelx_gps_queue";
const MAX_QUEUE = 50;

// ── Mock AsyncStorage en memoria ─────────────────────────────────────
const storage = new Map();
const AsyncStorage = {
  async getItem(k) { return storage.has(k) ? storage.get(k) : null; },
  async setItem(k, v) { storage.set(k, v); },
  async removeItem(k) { storage.delete(k); },
};

// ── Mock fetch controlable ───────────────────────────────────────────
let fetchMock = null;
let fetchCallLog = [];
async function fetch(url, opts) {
  fetchCallLog.push({ url, method: opts?.method, body: opts?.body });
  if (!fetchMock) throw new Error("fetch not mocked");
  return fetchMock(url, opts);
}

// ── Mock expo-network state ──────────────────────────────────────────
let networkState = { isConnected: true, isInternetReachable: true };
const Network = {
  async getNetworkStateAsync() { return networkState; }
};

// ── Implementación REPLICADA del queue (idéntica a backgroundTask.ts) ──
async function readQueue() {
  try {
    const raw = await AsyncStorage.getItem(QUEUE_KEY);
    if (!raw) return [];
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr : [];
  } catch { return []; }
}

async function writeQueue(q) {
  try { await AsyncStorage.setItem(QUEUE_KEY, JSON.stringify(q)); } catch {}
}

async function enqueuePing(p) {
  const q = await readQueue();
  q.push(p);
  if (q.length > MAX_QUEUE) q.splice(0, q.length - MAX_QUEUE);
  await writeQueue(q);
}

async function hasInternet() {
  try {
    const st = await Network.getNetworkStateAsync();
    if (st?.isInternetReachable === false) return false;
    if (st?.isConnected === false) return false;
    return true;
  } catch { return true; }
}

async function flushQueue(baseUrl, token) {
  const q = await readQueue();
  if (q.length === 0) return true;

  try {
    const res = await fetch(`${baseUrl}/api/v1/gps/ping/batch`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ pings: q }),
    });
    if (res.ok) {
      await writeQueue([]);
      return true;
    }
    if (res.status !== 404 && res.status !== 405) return false;
  } catch { return false; }

  // Fallback singular
  const remaining = [];
  let networkDied = false;
  for (let i = 0; i < q.length; i++) {
    if (networkDied) { remaining.push(q[i]); continue; }
    const p = q[i];
    try {
      const r = await fetch(`${baseUrl}/api/v1/gps/ping`, {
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
      });
      if (r.status === 403) { await writeQueue([]); return false; }
      if (!r.ok) remaining.push(p);
    } catch {
      remaining.push(p);
      networkDied = true;
    }
  }
  await writeQueue(remaining);
  return remaining.length === 0;
}

// ── Helpers de test ──────────────────────────────────────────────────
let passed = 0, failed = 0;
function assert(cond, msg) {
  if (cond) { passed++; console.log(`  ✅ ${msg}`); }
  else { failed++; console.log(`  ❌ ${msg}`); }
}
async function reset() {
  storage.clear();
  fetchCallLog = [];
  fetchMock = null;
  networkState = { isConnected: true, isInternetReachable: true };
}
const samplePing = (i = 0) => ({
  lat: 14.0 + i * 0.001, lng: -87.0 + i * 0.001,
  precision: 10, velocidad: 5, heading: 90,
  altitude: 100, altitude_accuracy: 5,
  mocked: false, provider: "android-fused",
  heading_source: "gnss", regime: "pedestrian",
  ts: Date.now() + i,
});

// ── Tests ────────────────────────────────────────────────────────────
async function test1_enqueuePersists() {
  console.log("\n[Test 1] enqueuePing → AsyncStorage persiste ping");
  await reset();
  await enqueuePing(samplePing(1));
  const q = await readQueue();
  assert(q.length === 1, "cola tiene 1 ping tras enqueue");
  assert(q[0].lat === 14.001, "lat persistido correcto");
  assert(q[0].regime === "pedestrian", "regime persistido correcto");
}

async function test2_capMaxQueue() {
  console.log("\n[Test 2] Cap MAX_QUEUE=50 (descarta más antiguos)");
  await reset();
  for (let i = 0; i < 55; i++) await enqueuePing(samplePing(i));
  const q = await readQueue();
  assert(q.length === 50, `cola limitada a 50 (got ${q.length})`);
  assert(q[0].lat === 14.005, "el más antiguo descartado, ahora ping #5 es el primero");
  assert(q[49].lat === 14.054, "ping #54 conservado como último");
}

async function test3_batchEndpointOK() {
  console.log("\n[Test 3] Batch endpoint 200 OK → cola se vacía");
  await reset();
  for (let i = 0; i < 5; i++) await enqueuePing(samplePing(i));
  fetchMock = async (url) => {
    if (url.endsWith("/ping/batch")) return { ok: true, status: 200 };
    throw new Error("no debería llamar singular");
  };
  const ok = await flushQueue("http://test.local", "tok");
  const q = await readQueue();
  assert(ok === true, "flushQueue retorna true");
  assert(q.length === 0, "cola vacía tras batch 200");
  assert(fetchCallLog.length === 1, "solo 1 request (batch) — no llamó singular");
  assert(fetchCallLog[0].url.endsWith("/ping/batch"), "url es /ping/batch");
}

async function test4_batchEndpoint404FallbackSingular() {
  console.log("\n[Test 4] Batch responde 404 → fallback a singular envía 1-a-1");
  await reset();
  for (let i = 0; i < 3; i++) await enqueuePing(samplePing(i));
  let singularCount = 0;
  fetchMock = async (url) => {
    if (url.endsWith("/ping/batch")) return { ok: false, status: 404 };
    if (url.endsWith("/ping")) { singularCount++; return { ok: true, status: 200 }; }
    throw new Error("url inesperada");
  };
  const ok = await flushQueue("http://test.local", "tok");
  const q = await readQueue();
  assert(ok === true, "flushQueue retorna true");
  assert(q.length === 0, "cola vacía tras singular 200 x3");
  assert(singularCount === 3, `3 requests singular (got ${singularCount})`);
  // 1 batch (404) + 3 singular = 4 requests totales
  assert(fetchCallLog.length === 4, `4 requests totales (got ${fetchCallLog.length})`);
}

async function test5_networkDownPreservesQueue() {
  console.log("\n[Test 5] Red cae durante flush singular → preserva pings restantes");
  await reset();
  for (let i = 0; i < 5; i++) await enqueuePing(samplePing(i));
  let singularCount = 0;
  fetchMock = async (url) => {
    if (url.endsWith("/ping/batch")) return { ok: false, status: 404 };
    if (url.endsWith("/ping")) {
      singularCount++;
      if (singularCount <= 2) return { ok: true, status: 200 };
      throw new Error("ECONNRESET"); // 3er request falla
    }
  };
  const ok = await flushQueue("http://test.local", "tok");
  const q = await readQueue();
  assert(ok === false, "flushQueue retorna false");
  assert(q.length === 3, `3 pings restantes preservados (got ${q.length})`);
  assert(q[0].lat === 14.002, "el ping #2 que falló queda al frente");
  assert(q[2].lat === 14.004, "el último ping #4 también preservado");
}

async function test6_hasInternetDetectsOffline() {
  console.log("\n[Test 6] hasInternet() detecta offline");
  await reset();
  networkState = { isConnected: true, isInternetReachable: false };
  assert((await hasInternet()) === false, "isInternetReachable=false → hasInternet false");
  networkState = { isConnected: false, isInternetReachable: undefined };
  assert((await hasInternet()) === false, "isConnected=false → hasInternet false");
  networkState = { isConnected: true, isInternetReachable: true };
  assert((await hasInternet()) === true, "ambos true → hasInternet true");
  networkState = { isConnected: true, isInternetReachable: undefined };
  assert((await hasInternet()) === true, "isInternetReachable undefined → optimista true");
}

async function test7_offlineThenOnlineRecovery() {
  console.log("\n[Test 7] Escenario real: 5 pings offline → red vuelve → todos llegan");
  await reset();
  // Simulación: 5 ticks offline (encolan, no envían)
  for (let i = 0; i < 5; i++) {
    await enqueuePing(samplePing(i));
    networkState = { isConnected: true, isInternetReachable: false };
    const online = await hasInternet();
    assert(!online, `tick ${i} offline correctamente`);
  }
  let q = await readQueue();
  assert(q.length === 5, "5 pings acumulados en cola offline");

  // Red vuelve, batch existe
  networkState = { isConnected: true, isInternetReachable: true };
  fetchMock = async (url) => {
    if (url.endsWith("/ping/batch")) return { ok: true, status: 200 };
    throw new Error("singular no debería llamarse");
  };
  const ok = await flushQueue("http://test.local", "tok");
  q = await readQueue();
  assert(ok === true && q.length === 0, "tras volver red + 1 batch → cola vacía");
  assert(fetchCallLog[fetchCallLog.length - 1].url.endsWith("/ping/batch"), "última request fue batch");
}

async function test8_gpsLimitReachedClearsQueue() {
  console.log("\n[Test 8] HTTP 403 (GPS_LIMIT_REACHED) → vacía cola y aborta");
  await reset();
  for (let i = 0; i < 3; i++) await enqueuePing(samplePing(i));
  fetchMock = async (url) => {
    if (url.endsWith("/ping/batch")) return { ok: false, status: 404 };
    if (url.endsWith("/ping")) return { ok: false, status: 403 };
  };
  const ok = await flushQueue("http://test.local", "tok");
  const q = await readQueue();
  assert(ok === false, "retorna false en 403");
  assert(q.length === 0, "cola limpiada (no spamea backend con pings inválidos)");
}

// ── Run all ──────────────────────────────────────────────────────────
(async () => {
  console.log("════════ GPS QUEUE STANDALONE VALIDATION ════════");
  await test1_enqueuePersists();
  await test2_capMaxQueue();
  await test3_batchEndpointOK();
  await test4_batchEndpoint404FallbackSingular();
  await test5_networkDownPreservesQueue();
  await test6_hasInternetDetectsOffline();
  await test7_offlineThenOnlineRecovery();
  await test8_gpsLimitReachedClearsQueue();
  console.log("\n════════ RESULTADO ════════");
  console.log(`Total: ${passed + failed}  |  Passed: ${passed}  |  Failed: ${failed}`);
  process.exit(failed === 0 ? 0 : 1);
})();
