/**
 * Sentinel X — Historial GPS: construcción del trazado (sin React, sin DOM).
 *
 * Convierte los pings crudos de un oficial en una lista ORDENADA de líneas a
 * dibujar. Se ejecuta en el navegador (HistorialGpsPanel) y también en Node
 * para pruebas, por eso no importa nada de React Native.
 *
 * Correcciones (soporte, 2026-12-05) frente a la versión anterior:
 *  1. Los pings "offline" guardados en (0,0) ya no entran al trazado (antes
 *     ensanchaban el mapa al mundo entero y metían líneas falsas).
 *  2. Qué tramos van a OSRM se decide por el MOVIMIENTO MEDIDO entre pings,
 *     no por la etiqueta `regime` del teléfono (el Redmi/Samsung marcan como
 *     "static" muchos pings que en realidad van en movimiento).
 *  3. Los lotes de 10 puntos (límite del OSRM público) se solapan 1 punto, así
 *     cada tramo empata con el siguiente: sin cortes ni "puentes" largos.
 *  4. Las sub-rutas que devuelve OSRM se conservan EN ORDEN (antes las extra se
 *     agregaban al final del recorrido y generaban picos de ida y vuelta).
 *  5. Cada sub-ruta se valida contra los puntos que realmente cubre (antes se
 *     comparaba contra el lote entero y se descartaba casi siempre).
 *  6. Los rumbos (bearings) solo se envían si el GPS los midió a velocidad real;
 *     un rumbo calculado entre dos pings con ruido hacía fallar el matching.
 *  7. Los huecos sin pings se rellenan desde los puntos LIMPIOS, nunca desde un
 *     punto descartado (antes un ping erróneo generaba una ruta inventada de ida
 *     y vuelta), y la ruta inferida se dibuja punteada para distinguirla.
 */

export type LatLng = [number, number];

export type TrackPoint = {
  lat: number;
  lng: number;
  t: string;
  r: string;
  acc: number;
  hdg: number | null;
  v: number | null; // km/h
  queued: boolean;
  mocked: boolean;
};

export type CleanPoint = TrackPoint & { i: number; ms: number };

export type StopMarker = { lat: number; lng: number; mins: number; t0: string; t1: string };

export type SnapSeg = { coords: LatLng[]; conf: number; rawCoords?: LatLng[] };

export type DrawKind = "matched" | "raw" | "inferred" | "nodata";
export type DrawLine = { coords: LatLng[]; kind: DrawKind; tip?: string };

export type FetchJson = (url: string) => Promise<any | null>;

export const TRACK_CONFIG = {
  ACC_MAX_M: 50,
  SPIKE_JUMP_MIN_M: 80,
  SPIKE_RATIO: 3,
  MAX_SPEED_MS: 60, // > 216 km/h entre dos pings = posición imposible
  STOP_RADIUS_M: 20,
  STOP_MIN_S: 120,
  MOVING_MIN_MS: 1.5, // 5.4 km/h medidos entre pings
  GAP_M: 300, // salto mayor (y sin pings > GAP_MIN_S) = hueco sin pings
  GAP_MIN_S: 60,
  GAP_ALWAYS_M: 3000,
  STILL_SIMPLIFY_M: 20, // ruido GPS con el oficial quieto: no se dibuja
  OSRM_BATCH: 10, // límite duro del servidor público /match
  OSRM_URL: "https://router.project-osrm.org",
  MIN_CONF: 0.5,
  MIN_RATIO: 0.5,
  MAX_RATIO: 1.7,
  JOIN_MAX_M: 60, // unión recta máxima entre piezas contiguas
  CONCURRENCY: 4,
  // [soporte 2026-12-06] "ganchos": ida y vuelta corta y angosta (rebote GPS en
  // un cruce o U-turn falso del snap OSRM). Se reemplaza por el tramo recto.
  SPUR_MAX_M: 120, // largo máximo de cada pata del gancho
  SPUR_CLOSE_M: 25, // el gancho vuelve a menos de esto de donde salió
  SPUR_MIN_M: 30, // ganchos más cortos que esto no se notan: se ignoran
  SPUR_WIDTH_M: 4, // área / largo máximo (≈ separación media ida-vuelta 8 m); cuadras y rotondas dan más
  // [soporte 2026-12-06b] oficial quieto con GPS impreciso (precisión 20-30 m): la
  // deriva de varios minutos dibujaba zigzags dentro del predio. Se toma como ruido
  // todo lo que queda dentro de NOISE_ACC_X × precisión (tope NOISE_MAX_M).
  STILL_NOISE_ACC_X: 4,
  STILL_NOISE_MAX_M: 120,
};

const R_EARTH = 6371000;
const toRad = (d: number) => (d * Math.PI) / 180;

export function haversineM(la1: number, lo1: number, la2: number, lo2: number): number {
  const dLat = toRad(la2 - la1);
  const dLon = toRad(lo2 - lo1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(la1)) * Math.cos(toRad(la2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R_EARTH * Math.asin(Math.sqrt(a));
}

const dist = (a: { lat: number; lng: number }, b: { lat: number; lng: number }) =>
  haversineM(a.lat, a.lng, b.lat, b.lng);
const distLL = (a: LatLng, b: LatLng) => haversineM(a[0], a[1], b[0], b[1]);

export function lineLengthM(coords: LatLng[]): number {
  let L = 0;
  for (let k = 1; k < coords.length; k++) L += distLL(coords[k - 1], coords[k]);
  return L;
}

/** A real position fix (not the (0,0) "sharing off" marker, not mocked, finite). */
export function isRealFix(p: { lat: number; lng: number; mocked?: boolean }): boolean {
  if (!Number.isFinite(p.lat) || !Number.isFinite(p.lng)) return false;
  if (Math.abs(p.lat) > 90 || Math.abs(p.lng) > 180) return false;
  if (Math.abs(p.lat) < 1e-6 && Math.abs(p.lng) < 1e-6) return false;
  if (p.mocked === true) return false;
  return true;
}

/**
 * Filters + stop collapse. Returns the cleaned points (with their original
 * index `i`), the stop markers, and the set of original indices that survived
 * the filters (used by the playback marker to skip bad pings).
 */
export function cleanTrack(points: TrackPoint[]): { cleaned: CleanPoint[]; stops: StopMarker[]; keptIdx: number[] } {
  const C = TRACK_CONFIG;
  let arr: CleanPoint[] = [];
  points.forEach((p, i) => {
    if (!isRealFix(p)) return;
    if (typeof p.acc === "number" && p.acc > C.ACC_MAX_M) return;
    const ms = new Date(p.t).getTime();
    if (!Number.isFinite(ms)) return;
    arr.push({ ...p, i, ms });
  });
  // Spike geométrico multi-pass (igual que antes).
  for (let pass = 0; pass < 3 && arr.length >= 3; pass++) {
    const before = arr.length;
    const kept: CleanPoint[] = [arr[0]];
    for (let k = 1; k < arr.length - 1; k++) {
      const prev = kept[kept.length - 1];
      const cur = arr[k];
      const next = arr[k + 1];
      const d1 = dist(prev, cur);
      const d2 = dist(cur, next);
      const dSkip = dist(prev, next);
      const isSpike = d1 + d2 > C.SPIKE_RATIO * Math.max(dSkip, 1) && Math.min(d1, d2) > C.SPIKE_JUMP_MIN_M;
      if (!isSpike) kept.push(cur);
    }
    kept.push(arr[arr.length - 1]);
    arr = kept;
    if (arr.length === before) break;
  }
  // Velocidad imposible respecto del último punto aceptado. Si los pings siguientes
  // coinciden entre sí y no con el último aceptado, el erróneo era ese último
  // (p. ej. una posición vieja al iniciar el servicio), no los nuevos.
  if (arr.length >= 2) {
    const speed = (a: CleanPoint, b: CleanPoint) => dist(a, b) / Math.max(1, (b.ms - a.ms) / 1000);
    const kept: CleanPoint[] = [arr[0]];
    for (let k = 1; k < arr.length; k++) {
      const prev = kept[kept.length - 1];
      if (speed(prev, arr[k]) <= C.MAX_SPEED_MS) { kept.push(arr[k]); continue; }
      const n1 = arr[k + 1];
      const n2 = arr[k + 2];
      const newOnesAgree = !!n1 && speed(arr[k], n1) <= C.MAX_SPEED_MS && speed(prev, n1) > C.MAX_SPEED_MS &&
        (!n2 || speed(n1, n2) <= C.MAX_SPEED_MS);
      if (!newOnesAgree) continue; // arr[k] is the outlier
      kept.pop(); // the kept point was the outlier
      while (kept.length && speed(kept[kept.length - 1], arr[k]) > C.MAX_SPEED_MS) kept.pop();
      kept.push(arr[k]);
    }
    arr = kept;
  }
  const keptIdx = arr.map((p) => p.i);
  // Stop collapse: una parada real (>2 min dentro de 20 m) queda en 2 anclas.
  const stops: StopMarker[] = [];
  const collapsed: CleanPoint[] = [];
  let i = 0;
  while (i < arr.length) {
    let j = i;
    while (j + 1 < arr.length && dist(arr[i], arr[j + 1]) < C.STOP_RADIUS_M) j++;
    const dur = (arr[j].ms - arr[i].ms) / 1000;
    if (j > i && dur > C.STOP_MIN_S) {
      collapsed.push(arr[i]);
      collapsed.push(arr[j]);
      let cLat = 0;
      let cLng = 0;
      for (let k = i; k <= j; k++) {
        cLat += arr[k].lat;
        cLng += arr[k].lng;
      }
      const n = j - i + 1;
      stops.push({ lat: cLat / n, lng: cLng / n, mins: Math.round(dur / 60), t0: arr[i].t, t1: arr[j].t });
    } else {
      for (let k = i; k <= j; k++) collapsed.push(arr[k]);
    }
    i = j + 1;
  }
  return { cleaned: collapsed, stops, keptIdx };
}

/** Douglas-Peucker (metres, local equirectangular projection). */
export function simplifyM(coords: LatLng[], tolM: number): LatLng[] {
  if (coords.length <= 2) return coords.slice();
  const lat0 = toRad(coords[0][0]);
  const xy = coords.map((c) => [toRad(c[1]) * Math.cos(lat0) * R_EARTH, toRad(c[0]) * R_EARTH]);
  const keep = new Array(coords.length).fill(false);
  keep[0] = keep[coords.length - 1] = true;
  const stack: [number, number][] = [[0, coords.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop() as [number, number];
    let best = -1;
    let bestD = 0;
    const [ax, ay] = xy[a];
    const [bx, by] = xy[b];
    const L2 = (bx - ax) ** 2 + (by - ay) ** 2;
    for (let k = a + 1; k < b; k++) {
      const [px, py] = xy[k];
      let t = L2 > 0 ? ((px - ax) * (bx - ax) + (py - ay) * (by - ay)) / L2 : 0;
      t = Math.max(0, Math.min(1, t));
      const dd = Math.hypot(px - (ax + t * (bx - ax)), py - (ay + t * (by - ay)));
      if (dd > bestD) { bestD = dd; best = k; }
    }
    if (best > 0 && bestD > tolM) {
      keep[best] = true;
      stack.push([a, best], [best, b]);
    }
  }
  return coords.filter((_, k) => keep[k]);
}

/** Officer not moving (or crawling): the shape without the GPS jitter around the spot. */
function stillCoords(pts: CleanPoint[]): LatLng[] {
  const ll = pts.map((p) => [p.lat, p.lng] as LatLng);
  // Median, not mean: a few drifted fixes must not pull the centre off the spot.
  const med = (v: number[]) => v.slice().sort((x, y) => x - y)[Math.floor(v.length / 2)];
  const cLat = med(ll.map((c) => c[0]));
  const cLng = med(ll.map((c) => c[1]));
  const acc = medianAcc(pts);
  // Inside the GPS uncertainty of one spot = noise: keep only where it began and ended.
  const noiseRadius = Math.max(40, Math.min(TRACK_CONFIG.STILL_NOISE_MAX_M, TRACK_CONFIG.STILL_NOISE_ACC_X * acc));
  const stationary = ll.every((c) => haversineM(c[0], c[1], cLat, cLng) <= noiseRadius);
  if (stationary) return [ll[0], ll[ll.length - 1]];
  // Wider than that (e.g. a foot patrol around the site): keep its shape, minus jitter.
  return simplifyM(medianSmooth(ll), Math.max(TRACK_CONFIG.STILL_SIMPLIFY_M, acc));
}

type Piece =
  | { kind: "move"; pts: CleanPoint[] }
  | { kind: "still"; pts: CleanPoint[] }
  | { kind: "gap"; from: CleanPoint; to: CleanPoint };

/** Is the hop a→b real movement? Uses the GPS speed when present, else distance/time. */
function hopMoving(a: CleanPoint, b: CleanPoint): boolean {
  const d = dist(a, b);
  // A jump smaller than the GPS uncertainty of both fixes is noise, not movement.
  if (d <= Math.max(15, 0.75 * ((a.acc || 8) + (b.acc || 8)))) return false;
  const dt = Math.max(1, (b.ms - a.ms) / 1000);
  const measured = d / dt;
  const reported = typeof b.v === "number" ? b.v / 3.6 : null;
  return measured >= TRACK_CONFIG.MOVING_MIN_MS || (reported !== null && reported >= TRACK_CONFIG.MOVING_MIN_MS);
}

function medianAcc(pts: CleanPoint[]): number {
  const a = pts.map((p) => p.acc || 8).sort((x, y) => x - y);
  return a[Math.floor(a.length / 2)];
}

/** Short "moving" blips that go nowhere are GPS noise around a stop. */
function demoteBlips(pieces: Piece[]): Piece[] {
  const out: Piece[] = [];
  for (const pc of pieces) {
    let cur: Piece = pc;
    if (pc.kind === "move" && pc.pts.length <= 5 && dist(pc.pts[0], pc.pts[pc.pts.length - 1]) < Math.max(100, 3 * medianAcc(pc.pts))) {
      cur = { kind: "still", pts: pc.pts };
    }
    const prev = out[out.length - 1];
    if (prev && prev.kind === "still" && cur.kind === "still") {
      prev.pts = prev.pts.concat(cur.pts.slice(prev.pts[prev.pts.length - 1] === cur.pts[0] ? 1 : 0));
    } else if (prev && prev.kind === "move" && cur.kind === "move") {
      prev.pts = prev.pts.concat(cur.pts.slice(prev.pts[prev.pts.length - 1] === cur.pts[0] ? 1 : 0));
    } else {
      out.push(cur.kind === "gap" ? cur : cur.kind === "move" ? { kind: "move", pts: cur.pts.slice() } : { kind: "still", pts: cur.pts.slice() });
    }
  }
  return out;
}

/** Running median (window 5) — removes isolated GPS jumps, keeps sustained movement. */
export function medianSmooth(coords: LatLng[]): LatLng[] {
  if (coords.length < 5) return coords.slice();
  const med = (v: number[]) => v.slice().sort((x, y) => x - y)[Math.floor(v.length / 2)];
  return coords.map((c, k) => {
    if (k === 0 || k === coords.length - 1) return c;
    const w = coords.slice(Math.max(0, k - 2), Math.min(coords.length, k + 3));
    return [med(w.map((p) => p[0])), med(w.map((p) => p[1]))] as LatLng;
  });
}

/**
 * Splits the cleaned track into chronological pieces: moving runs (sent to
 * OSRM), still runs (drawn as recorded) and gaps (jump > GAP_M, no pings).
 * Consecutive pieces share their boundary point so the drawing is continuous.
 */
export function splitPieces(cleaned: CleanPoint[]): Piece[] {
  const out: Piece[] = [];
  if (cleaned.length === 0) return out;
  let cur: CleanPoint[] = [cleaned[0]];
  let curKind: "move" | "still" | null = null;
  const flush = () => {
    if (cur.length >= 2 && curKind) out.push(curKind === "move" ? { kind: "move", pts: cur } : { kind: "still", pts: cur });
  };
  for (let k = 1; k < cleaned.length; k++) {
    const a = cleaned[k - 1];
    const b = cleaned[k];
    const hop = dist(a, b);
    const hopS = (b.ms - a.ms) / 1000;
    const hopSpeed = hop / Math.max(1, hopS);
    const drivingPace = hopSpeed >= 3 && hopSpeed <= 40; // sparse pings while driving: still matchable
    if (hop > TRACK_CONFIG.GAP_ALWAYS_M || (hop > TRACK_CONFIG.GAP_M && hopS > TRACK_CONFIG.GAP_MIN_S && !drivingPace)) {
      flush();
      out.push({ kind: "gap", from: a, to: b });
      cur = [b];
      curKind = null;
      continue;
    }
    const kind: "move" | "still" = hopMoving(a, b) ? "move" : "still";
    if (curKind === null || kind === curKind) {
      curKind = kind;
      cur.push(b);
    } else {
      flush();
      cur = [a, b]; // boundary point shared with the previous piece
      curKind = kind;
    }
  }
  flush();
  return absorbPauses(demoteBlips(out));
}

/**
 * [soporte 2026-12-06b] A pause shorter than a stop (semáforo, portón, < STOP_MIN_S)
 * between two moving runs is part of the drive: send it to OSRM with them, so it
 * snaps to the road instead of being drawn as a raw stub into the next lot.
 */
function absorbPauses(pieces: Piece[]): Piece[] {
  const out: Piece[] = [];
  for (let k = 0; k < pieces.length; k++) {
    const pc = pieces[k];
    const prev = out[out.length - 1];
    const next = pieces[k + 1];
    if (pc.kind === "still" && prev && prev.kind === "move" && next && next.kind === "move" &&
        (pc.pts[pc.pts.length - 1].ms - pc.pts[0].ms) / 1000 < TRACK_CONFIG.STOP_MIN_S) {
      const joined = prev.pts.concat(pc.pts.slice(1), next.pts.slice(1));
      prev.pts = joined;
      k++; // next is merged too
      continue;
    }
    out.push(pc);
  }
  return out;
}

function batchesWithOverlap(pts: CleanPoint[], size: number): CleanPoint[][] {
  const out: CleanPoint[][] = [];
  let start = 0;
  while (start < pts.length - 1) {
    const end = Math.min(pts.length, start + size);
    out.push(pts.slice(start, end));
    if (end >= pts.length) break;
    start = end - 1; // 1-point overlap: next batch begins where this one ends
  }
  return out;
}

type MatchResult = { pieces: { coords: LatLng[]; matched: boolean; conf: number }[] };

function osrmMatchUrl(slice: CleanPoint[], withBearings: boolean, wideRadius: boolean): string {
  const C = TRACK_CONFIG;
  const coords = slice.map((p) => p.lng.toFixed(6) + "," + p.lat.toFixed(6)).join(";");
  const ts = slice.map((p) => Math.floor(p.ms / 1000)).join(";");
  const rad = slice
    // Phones often report an optimistic accuracy (5-6 m); below 10 m OSRM drops real points.
    .map((p) => String(wideRadius ? 40 : Math.min(30, Math.max(10, Math.round(p.acc || 8)))))
    .join(";");
  let url =
    C.OSRM_URL + "/match/v1/driving/" + coords +
    "?geometries=geojson&overview=full&tidy=false&radiuses=" + rad + "&timestamps=" + ts +
    (wideRadius ? "&gaps=ignore" : "&gaps=split");
  if (withBearings) {
    const bear = slice
      .map((p) => (typeof p.hdg === "number" && typeof p.v === "number" && p.v >= 10 ? Math.round(p.hdg) + ",45" : ""))
      .join(";");
    if (bear.replace(/;/g, "").length > 0) url += "&bearings=" + bear;
  }
  return url;
}

/**
 * Map-matches one batch. Returns ordered pieces that together cover the batch
 * from its first to its last point: OSRM geometry where the matching is
 * trustworthy, the recorded points where it is not.
 */
async function matchBatch(slice: CleanPoint[], fetchJson: FetchJson): Promise<MatchResult> {
  const C = TRACK_CONFIG;
  const raw: LatLng[] = slice.map((p) => [p.lat, p.lng]);
  const attempt = async (withBearings: boolean, wide: boolean) => {
    const j = await fetchJson(osrmMatchUrl(slice, withBearings, wide));
    if (!j || j.code !== "Ok" || !Array.isArray(j.matchings) || !Array.isArray(j.tracepoints)) return null;
    return j;
  };
  let j = await attempt(true, false);
  const coveredShare = (r: any) =>
    r.tracepoints.filter((tp: any, k: number) => tp && (r.matchings[tp.matchings_index]?.confidence ?? 0) >= C.MIN_CONF).length / slice.length;
  const weak = (r: any) => !r || r.matchings.every((m: any) => (m.confidence ?? 0) < C.MIN_CONF) || coveredShare(r) < 0.6;
  if (weak(j)) {
    const j2 = await attempt(false, true);
    if (j2 && (!j || coveredShare(j2) > coveredShare(j))) j = j2;
  }
  if (!j) return { pieces: [{ coords: raw, matched: false, conf: -1 }] };
  // Which trace points does each matching cover?
  const cover: number[][] = j.matchings.map(() => []);
  j.tracepoints.forEach((tp: any, k: number) => {
    if (tp && typeof tp.matchings_index === "number" && cover[tp.matchings_index]) cover[tp.matchings_index].push(k);
  });
  const pieces: MatchResult["pieces"] = [];
  let next = 0; // next trace index not yet drawn
  j.matchings.forEach((m: any, mi: number) => {
    const idx = cover[mi];
    if (!idx.length || !m.geometry?.coordinates?.length) return;
    const first = idx[0];
    const last = idx[idx.length - 1];
    if (first < next) return; // safety: never go backwards in time
    const geom: LatLng[] = m.geometry.coordinates.map((c: number[]) => [c[1], c[0]] as LatLng);
    const covered = raw.slice(first, last + 1);
    const Lr = lineLengthM(covered);
    const Lo = lineLengthM(geom);
    const conf = typeof m.confidence === "number" ? m.confidence : 0;
    const ratioOk = Lr < 15 ? Lo < 60 : Lo / Lr >= C.MIN_RATIO && Lo / Lr <= C.MAX_RATIO;
    // recorded points before this matching (not covered by any matching)
    // Recorded points between the previous matching and this one (also when OSRM
    // returns two matchings back to back: the hop between them must still be drawn).
    if (first > next || (next > 0 && first === next)) {
      pieces.push({ coords: raw.slice(Math.max(0, next - 1), first + 1), matched: false, conf: -1 });
    }
    if (conf >= C.MIN_CONF && ratioOk && geom.length >= 2) {
      pieces.push({ coords: geom, matched: true, conf });
    } else {
      pieces.push({ coords: covered.length >= 2 ? covered : raw.slice(first, Math.min(raw.length, first + 2)), matched: false, conf });
    }
    next = last + 1;
  });
  if (next < raw.length) pieces.push({ coords: raw.slice(Math.max(0, next - 1)), matched: false, conf: -1 });
  if (!pieces.length) pieces.push({ coords: raw, matched: false, conf: -1 });
  // Unmatched stretches with long hops between pings: follow the roads through
  // the recorded points, but only if that route has the same length as the trip.
  for (const p of pieces) {
    if (p.matched || p.coords.length < 2) continue;
    let maxHop = 0;
    for (let k = 1; k < p.coords.length; k++) maxHop = Math.max(maxHop, distLL(p.coords[k - 1], p.coords[k]));
    if (maxHop < 120) continue;
    const via = await routeThrough(p.coords, fetchJson);
    if (via) { p.coords = via; p.matched = true; p.conf = 0.5; continue; }
    p.coords = await roadifyHops(p.coords, fetchJson);
  }
  return { pieces };
}

/** Each long hop (>= 120 m) between two recorded points follows the road, only when
 *  that road is about as long as the straight hop (no invented detours). */
async function roadifyHops(coords: LatLng[], fetchJson: FetchJson): Promise<LatLng[]> {
  if (coords.length < 2) return coords;
  const fixed: LatLng[] = [coords[0]];
  for (let k = 1; k < coords.length; k++) {
    const a = coords[k - 1];
    const b = coords[k];
    const hop = distLL(a, b);
    let seg: LatLng[] | null = null;
    if (hop >= 120) seg = await routeThrough([a, b], fetchJson, Math.max(1.4 * hop, hop + 150));
    if (seg) fixed.push(...seg.slice(1), b);
    else fixed.push(b);
  }
  return fixed;
}

async function routeThrough(coords: LatLng[], fetchJson: FetchJson, maxLenM?: number): Promise<LatLng[] | null> {
  const url =
    TRACK_CONFIG.OSRM_URL + "/route/v1/driving/" +
    coords.map((c) => c[1].toFixed(6) + "," + c[0].toFixed(6)).join(";") +
    "?geometries=geojson&overview=full&continue_straight=true";
  const j = await fetchJson(url);
  const geo = j && j.code === "Ok" && j.routes && j.routes[0] && j.routes[0].geometry;
  if (!geo || !geo.coordinates || geo.coordinates.length < 2) return null;
  const out: LatLng[] = geo.coordinates.map((c: number[]) => [c[1], c[0]] as LatLng);
  const Lr = lineLengthM(coords);
  const Lo = lineLengthM(out);
  if (Lr <= 0 || Lo / Lr < 0.7 || Lo > (maxLenM ?? 1.5 * Lr)) return null;
  // Every recorded point must sit close to the road route (no shortcuts through blocks).
  for (const c of coords) {
    let best = Infinity;
    for (const q of out) { const d = distLL(c, q); if (d < best) best = d; if (best < 40) break; }
    if (best > 60) return null;
  }
  return out;
}

async function routeBetween(a: CleanPoint, b: CleanPoint, fetchJson: FetchJson): Promise<LatLng[] | null> {
  const url =
    TRACK_CONFIG.OSRM_URL + "/route/v1/driving/" +
    a.lng.toFixed(6) + "," + a.lat.toFixed(6) + ";" + b.lng.toFixed(6) + "," + b.lat.toFixed(6) +
    "?geometries=geojson&overview=full";
  const j = await fetchJson(url);
  const geo = j && j.code === "Ok" && j.routes && j.routes[0] && j.routes[0].geometry;
  if (!geo || !geo.coordinates || geo.coordinates.length < 2) return null;
  const coords: LatLng[] = geo.coordinates.map((c: number[]) => [c[1], c[0]] as LatLng);
  const straight = dist(a, b);
  const L = lineLengthM(coords);
  // A detour much longer than the straight line is a guess, not the real path.
  if (L > Math.max(1.8 * straight, straight + 300)) return null;
  // The route must be drivable in roughly the time that passed between the pings.
  const elapsed = Math.max(1, (b.ms - a.ms) / 1000);
  const dur = typeof j.routes[0].duration === "number" ? j.routes[0].duration : 0;
  if (dur > elapsed * 2.5 + 60) return null;
  return coords;
}

async function runPool<T>(tasks: (() => Promise<T>)[], conc: number, isCancelled: () => boolean): Promise<T[]> {
  const out: T[] = new Array(tasks.length);
  let k = 0;
  const workers = Array.from({ length: Math.max(1, conc) }, async () => {
    while (k < tasks.length) {
      if (isCancelled()) return;
      const my = k++;
      out[my] = await tasks[my]();
    }
  });
  await Promise.all(workers);
  return out;
}

function pushLine(lines: DrawLine[], coords: LatLng[], kind: DrawKind, tip?: string) {
  if (!coords || coords.length < 2) return;
  const prev = lines[lines.length - 1];
  if (prev) {
    const pe = prev.coords[prev.coords.length - 1];
    const gap = distLL(pe, coords[0]);
    // Tiny offset between a snapped end and the next piece: close it.
    if (gap > 0.5 && gap <= TRACK_CONFIG.JOIN_MAX_M) {
      if (prev.kind === kind) prev.coords.push(coords[0]);
      else coords = [pe, ...coords];
    }
    if (prev.kind === kind && prev.tip === tip && gap <= TRACK_CONFIG.JOIN_MAX_M) {
      prev.coords.push(...coords.slice(distLL(prev.coords[prev.coords.length - 1], coords[0]) < 0.5 ? 1 : 0));
      return;
    }
  }
  lines.push({ coords: coords.slice(), kind, tip });
}

/** Área (m²) del polígono coords[j..k] cerrado k→j, en metros locales (shoelace). */
function loopAreaM2(coords: LatLng[], j: number, k: number): number {
  const lat0 = coords[j][0], lng0 = coords[j][1];
  const ky = toRad(1) * R_EARTH, kx = ky * Math.cos(toRad(lat0));
  let a = 0;
  for (let i = j; i <= k; i++) {
    const n = i === k ? j : i + 1;
    const x1 = (coords[i][1] - lng0) * kx, y1 = (coords[i][0] - lat0) * ky;
    const x2 = (coords[n][1] - lng0) * kx, y2 = (coords[n][0] - lat0) * ky;
    a += x1 * y2 - x2 * y1;
  }
  return Math.abs(a) / 2;
}

/**
 * Quita "ganchos": tramos que salen y regresan casi al mismo punto (≤ SPUR_CLOSE_M)
 * con forma angosta (área ≤ SPUR_WIDTH_M × largo). Una vuelta a la manzana o una
 * rotonda tienen área grande y se conservan. El gancho se reemplaza por la recta j→k.
 */
export function removeSpurs(coords: LatLng[]): LatLng[] {
  const C = TRACK_CONFIG;
  if (!coords || coords.length < 3) return coords ? coords.slice() : [];
  const n = coords.length;
  const cum: number[] = [0];
  for (let i = 1; i < n; i++) cum.push(cum[i - 1] + distLL(coords[i - 1], coords[i]));
  // ¿j..k es solo la punta de una ida y vuelta más larga (calle sin salida real)?
  // Si ~SPUR_CLOSE_M antes de j y ~SPUR_CLOSE_M después de k siguen juntos, sí: no se toca.
  const isTipOfLongerRetrace = (j: number, k: number): boolean => {
    let a = j, b = k;
    while (a > 0 && cum[j] - cum[a] < C.SPUR_CLOSE_M) a--;
    while (b < n - 1 && cum[b] - cum[k] < C.SPUR_CLOSE_M) b++;
    if (a === j || b === k) return false;
    return distLL(coords[a], coords[b]) < C.SPUR_CLOSE_M;
  };
  const out: LatLng[] = [];
  let j = 0;
  while (j < n) {
    out.push(coords[j]);
    let L = 0, best = -1;
    for (let k = j + 1; k < n; k++) {
      L = cum[k] - cum[j];
      if (L > 2 * C.SPUR_MAX_M) break;
      if (k < j + 2) continue;
      const d = distLL(coords[j], coords[k]);
      if (d > C.SPUR_CLOSE_M || L < Math.max(C.SPUR_MIN_M, 3 * d)) continue;
      if (loopAreaM2(coords, j, k) > C.SPUR_WIDTH_M * L) continue;
      if (isTipOfLongerRetrace(j, k)) continue;
      best = k;
    }
    j = best > 0 ? best : j + 1;
  }
  return out;
}

export type BuildResult = { lines: DrawLine[]; snapSegs: SnapSeg[]; stats: Record<string, number> };

/**
 * Full pipeline: pieces → OSRM matching (ordered) → ordered draw lines.
 * `forensic` (super_admin): no inferred routes; gaps stay as straight dashed lines.
 */
export async function buildDrawLines(
  cleaned: CleanPoint[],
  fetchJson: FetchJson,
  opts: { forensic: boolean; isCancelled?: () => boolean },
): Promise<BuildResult> {
  const isCancelled = opts.isCancelled || (() => false);
  const pieces = splitPieces(cleaned);
  type Job = { pieceIdx: number; run: () => Promise<any> };
  const jobs: Job[] = [];
  const perPiece: any[][] = pieces.map(() => []);
  pieces.forEach((pc, pi) => {
    if (pc.kind === "still") {
      jobs.push({ pieceIdx: pi, run: async () => { perPiece[pi][0] = await roadifyHops(stillCoords(pc.pts), fetchJson); } });
    } else if (pc.kind === "move") {
      batchesWithOverlap(pc.pts, TRACK_CONFIG.OSRM_BATCH).forEach((b, bi) => {
        jobs.push({ pieceIdx: pi, run: async () => { perPiece[pi][bi] = await matchBatch(b, fetchJson); } });
      });
    } else if (pc.kind === "gap" && !opts.forensic) {
      jobs.push({ pieceIdx: pi, run: async () => { perPiece[pi][0] = await routeBetween(pc.from, pc.to, fetchJson); } });
    }
  });
  await runPool(jobs.map((j) => j.run), TRACK_CONFIG.CONCURRENCY, isCancelled);

  const lines: DrawLine[] = [];
  const snapSegs: SnapSeg[] = [];
  const stats: Record<string, number> = { pieces: pieces.length, osrmBatches: 0, matchedPieces: 0, rawPieces: 0, gaps: 0, inferred: 0, nodata: 0 };
  pieces.forEach((pc, pi) => {
    if (pc.kind === "still") {
      // Officer not moving (or crawling in traffic): see stillCoords().
      pushLine(lines, (perPiece[pi][0] as LatLng[]) || stillCoords(pc.pts), "raw");
      stats.rawPieces++;
    } else if (pc.kind === "move") {
      (perPiece[pi] as MatchResult[]).forEach((res) => {
        stats.osrmBatches++;
        if (!res) return;
        res.pieces.forEach((p) => {
          snapSegs.push({ coords: p.coords, conf: p.matched ? p.conf : p.conf === -1 ? -1 : p.conf, rawCoords: undefined });
          if (p.matched) stats.matchedPieces++;
          else stats.rawPieces++;
          pushLine(lines, p.coords, p.matched ? "matched" : "raw");
        });
      });
    } else {
      stats.gaps++;
      const mins = Math.max(0, Math.round((pc.to.ms - pc.from.ms) / 60000));
      const km = (dist(pc.from, pc.to) / 1000).toFixed(1);
      const route = perPiece[pi][0] as LatLng[] | null | undefined;
      if (route && !opts.forensic) {
        stats.inferred++;
        pushLine(lines, route, "inferred", "Ruta inferida — sin pings " + mins + " min (~" + km + " km)");
      } else {
        stats.nodata++;
        pushLine(lines, [[pc.from.lat, pc.from.lng], [pc.to.lat, pc.to.lng]], "nodata", "Sin pings " + mins + " min (~" + km + " km)");
      }
    }
  });
  // [soporte 2026-12-06] quitar ganchos de ida y vuelta (ver removeSpurs)
  stats.spursRemoved = 0;
  for (const l of lines) {
    if (l.kind === "nodata") continue;
    const c = removeSpurs(l.coords);
    if (c.length !== l.coords.length) { stats.spursRemoved++; l.coords = c; }
  }
  return { lines, snapSegs, stats };
}

/** fetch() wrapper: JSON or null, retries once on HTTP 429/5xx. */
const OSRM_CACHE = new Map<string, any>(); // same query again = no new requests
const OSRM_CACHE_MAX = 3000;

/** fetch() wrapper: JSON or null. 8 s timeout, cached by URL, retries on HTTP 429/5xx. */
export function makeFetchJson(
  fetchImpl: (u: string, init?: { signal?: any }) => Promise<any>,
  timeoutMs = 8000,
): FetchJson {
  return async (url: string) => {
    if (OSRM_CACHE.has(url)) return OSRM_CACHE.get(url);
    for (let attempt = 0; attempt < 3; attempt++) {
      const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
      const timer = setTimeout(() => ctrl && ctrl.abort(), timeoutMs);
      try {
        const r = await fetchImpl(url, ctrl ? { signal: ctrl.signal } : undefined);
        let out: any = null;
        if (r.ok) out = await r.json();
        else if (r.status === 400) {
          try { out = await r.json(); } catch { out = null; } // NoMatch / TooBig: a real answer
        } else if (r.status !== 429 && r.status < 500) return null;
        if (r.ok || r.status === 400) {
          if (OSRM_CACHE.size >= OSRM_CACHE_MAX) OSRM_CACHE.delete(OSRM_CACHE.keys().next().value as string);
          OSRM_CACHE.set(url, out);
          return out;
        }
      } catch {
        /* network error or timeout: retry */
      } finally {
        clearTimeout(timer);
      }
      await new Promise((res) => setTimeout(res, 800 * (attempt + 1)));
    }
    return null;
  };
}
