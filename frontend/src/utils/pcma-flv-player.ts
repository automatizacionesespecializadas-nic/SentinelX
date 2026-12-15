/**
 * Reproductor de audio PCMA (G.711 a-law) desde un stream FLV progresivo.
 *
 * Por qué existe este archivo:
 *   El DVR Streamax publica el audio del canal como G.711 a-law (PCMA, PT 8).
 *   Ni HLS ni FLV encapsulados con PCMA son reproducibles nativamente en los
 *   browsers (HLS espera AAC/MP3; flv.js solo soporta AAC/MP3 también). LKM
 *   no transcodifica, así que si queremos que el operador escuche la cámara
 *   tenemos que decodificar PCMA a PCM lineal en el cliente.
 *
 * Cómo funciona:
 *   1. Fetch del FLV via ReadableStream (chunked).
 *   2. Parser FLV mínimo: header (9+4 bytes) + tags. Nos interesan los
 *      AudioTag (tipo 8). Dentro de cada AudioTag, el primer byte tiene:
 *        bits 7..4: SoundFormat   (7 = G.711 a-law)
 *        bits 3..2: SoundRate
 *        bit    1 : SoundSize
 *        bit    0 : SoundType     (0=mono, 1=stereo)
 *      Los bytes siguientes son los samples PCMA crudos.
 *   3. a-law → int16 con la LUT estándar.
 *   4. Feed al AudioContext usando un buffer sliding con scheduleBuffer en
 *      tiempo creciente, para que no haya cortes ni solapamientos.
 *
 * La tasa de muestreo del stream del Streamax es típicamente 8000 Hz
 * (telefonía G.711). Si fuese 16000, el AudioContext lo re-samplea solo
 * al rate del hardware del usuario.
 */

// Tabla de decodificación G.711 a-law → int16, generada una vez.
const ALAW_TABLE: Int16Array = (() => {
  const t = new Int16Array(256);
  for (let i = 0; i < 256; i++) {
    let aVal = i ^ 0x55;
    // En G.711 A-law, el bit 7 decodificado indica polaridad positiva.
    // Verificado con vectores estándar: 0xD5 -> +8 y 0x55 -> -8.
    let sign = (aVal & 0x80) !== 0 ? 1 : -1;
    let exp = (aVal & 0x70) >> 4;
    let mant = aVal & 0x0f;
    let sample: number;
    if (exp === 0) sample = (mant << 4) + 8;
    else sample = ((mant << 4) + 0x108) << (exp - 1);
    t[i] = sign * sample;
  }
  return t;
})();

// La ruta PCMA conserva la forma de onda original. No aplicar filtros,
 // compuerta de ruido ni supresión de muestras: entregar la señal G.711
 // decodificada sin alteraciones.

export interface PcmaPlayerHandle {
  stop: () => void;
  isPlaying: () => boolean;
}

export interface PcmaPlayerCallbacks {
  onLive?: () => void;
  onError?: (msg: string) => void;
}

/**
 * Arranca la reproducción del audio PCMA desde un FLV.
 *
 * @param flvUrl        URL del .flv de LKM (ej. https://.../b02b/1.flv).
 * @param sampleRate    Hz del stream (8000 por defecto, G.711 telefonía).
 */
export function startPcmaFlvPlayer(
  flvUrl: string,
  sampleRate: number = 8000,
  cb: PcmaPlayerCallbacks = {},
): PcmaPlayerHandle {
  let stopped = false;
  let liveNotified = false;

  // AudioContext directo: evita alterar la señal PCMA con filtros o AGC.
  const Ctx = (window as any).AudioContext || (window as any).webkitAudioContext;
  const audioCtx = new Ctx();
  const outNode: any = audioCtx.destination;

  // Jitter buffer RX de baja latencia: agrupar 80 ms evita programar
  // cientos de fuentes diminutas, pero reduce el retardo fijo del bloque.
  // No se descartan muestras ni se altera la forma de onda.
  const BATCH_SAMPLES = Math.round(sampleRate * 0.08); // 80 ms
  let pendingBuf: number[] = [];
  // Última muestra cruda entre tags FLV, únicamente para diagnóstico.
  let lastRawSample = 0;
  // Última muestra PCMA cruda: se usa solo para medir saltos entre tags,
  // nunca para modificar la forma de onda.
  // Diagnóstico RX no intrusivo: no altera los samples ni el procesamiento.
  let diagStartedAt = Date.now();
  let diagSamples = 0;
  let diagRawSumSq = 0;
  let diagCleanSumSq = 0;
  let diagRawPeak = 0;
  let diagMaxDelta = 0;
  let diagImpulsesRemoved = 0;
  let nextStartAt = audioCtx.currentTime + 0.10; // 100 ms de prebuffer

  const flushBatch = () => {
    if (stopped || pendingBuf.length < BATCH_SAMPLES) return;
    // Programar un bloque fijo y corto. Si el transporte entrega varios
    // tags juntos, no convertirlos en un único buffer gigante: mantener
    // granularidad constante facilita controlar el retardo de reproducción.
    const takeN = BATCH_SAMPLES;
    const buf = audioCtx.createBuffer(1, takeN, sampleRate);
    const ch0 = buf.getChannelData(0);
    for (let i = 0; i < takeN; i++) {
      ch0[i] = pendingBuf[i] / 32768;
    }
    pendingBuf.splice(0, takeN);
    const src = audioCtx.createBufferSource();
    src.buffer = buf;
    // Catch-up muy leve solo cuando ya existe cola programada. No se toca
    // el PCM ni se eliminan palabras; el ajuste máximo del 3% es imperceptible
    // y ayuda a recuperar pequeños atrasos de llegada sin vaciar el buffer.
    const scheduledAhead = nextStartAt - audioCtx.currentTime;
    const rate = scheduledAhead > 0.45 ? 1.03 : scheduledAhead > 0.22 ? 1.015 : 1;
    src.playbackRate.value = rate;
    src.connect(outNode);
    // Si el tiempo ideal ya pasó por jitter de red, re-sincronizamos
    // SOLO cuando el gap es grande (>80 ms). Para gaps chicos dejamos
    // que el browser haga un micro-stretch imperceptible — mucho mejor
    // que un click audible.
    const now = audioCtx.currentTime;
    if (nextStartAt < now - 0.08) {
      nextStartAt = now + 0.02;
    } else if (nextStartAt < now) {
      nextStartAt = now;
    }
    src.start(nextStartAt);
    nextStartAt += takeN / sampleRate / rate;
    if (!liveNotified) {
      liveNotified = true;
      cb.onLive?.();
    }
  };

  const feedSamples = (samples: Int16Array) => {
    if (stopped) return;
    // Conserva y programa la forma de onda PCMA original sin modificar muestras.
    for (let i = 0; i < samples.length; i++) {
      const current = samples[i];
      const delta = current - lastRawSample;
      lastRawSample = current;
      diagRawSumSq += current * current;
      diagRawPeak = Math.max(diagRawPeak, Math.abs(current));
      diagMaxDelta = Math.max(diagMaxDelta, Math.abs(delta));
      diagSamples++;
      // Copia exacta de cada muestra decodificada; solo diagnóstico.
      diagCleanSumSq += current * current;
      pendingBuf.push(current);
    }
    const diagNow = Date.now();
    if (diagSamples > 0 && diagNow - diagStartedAt >= 1000) {
      console.info("[pcma-rx]", {
        rawRms: Math.round(Math.sqrt(diagRawSumSq / diagSamples)),
        cleanedRms: Math.round(Math.sqrt(diagCleanSumSq / diagSamples)),
        rawPeak: diagRawPeak,
        maxDelta: diagMaxDelta,
        impulsesRemoved: diagImpulsesRemoved,
        samples: diagSamples,
        queuedMs: Math.round((pendingBuf.length / sampleRate) * 1000),
        scheduledAheadMs: Math.round((nextStartAt - audioCtx.currentTime) * 1000),
      });
      diagStartedAt = diagNow;
      diagSamples = 0;
      diagRawSumSq = 0;
      diagCleanSumSq = 0;
      diagRawPeak = 0;
      diagMaxDelta = 0;
      diagImpulsesRemoved = 0;
    }
    while (pendingBuf.length >= BATCH_SAMPLES) flushBatch();
  };

  // ── Parser FLV progresivo ─────────────────────────────────────────────
  // Buffer "trasero" con lo que no pudimos consumir aún.
  let tail = new Uint8Array(0);
  let headerConsumed = false;

  const append = (chunk: Uint8Array) => {
    if (tail.length === 0) {
      tail = chunk;
    } else {
      const merged = new Uint8Array(tail.length + chunk.length);
      merged.set(tail, 0);
      merged.set(chunk, tail.length);
      tail = merged;
    }
  };

  const consumeHeader = (): boolean => {
    if (tail.length < 9 + 4) return false; // header FLV + previousTagSize0
    // signature 'FLV'
    if (tail[0] !== 0x46 || tail[1] !== 0x4c || tail[2] !== 0x56) {
      cb.onError?.("FLV header inválido");
      stopped = true;
      return false;
    }
    const dataOffset =
      (tail[5] << 24) | (tail[6] << 16) | (tail[7] << 8) | tail[8];
    const need = dataOffset + 4; // + PreviousTagSize0 (uint32)
    if (tail.length < need) return false;
    tail = tail.slice(need);
    headerConsumed = true;
    return true;
  };

  const consumeTags = () => {
    while (tail.length >= 11) {
      const tagType = tail[0];
      const dataSize = (tail[1] << 16) | (tail[2] << 8) | tail[3];
      const tagTotal = 11 + dataSize + 4; // header + data + PreviousTagSize
      if (tail.length < tagTotal) return;
      // 8 = Audio, 9 = Video, 18 = Script
      if (tagType === 8 && dataSize >= 2) {
        const flags = tail[11];
        const soundFormat = (flags >> 4) & 0x0f;
        // 7 = G.711 A-law PCM (nuestra única ruta soportada acá)
        if (soundFormat === 7) {
          const flvPayload = tail.subarray(12, 11 + dataSize);
          // Streamax AD Plus can wrap each G.711 frame in the same 4-byte
          // length header used by its audio transport: 00 01 <words> 00.
          // A 324-byte JT1078 PCMA payload is commonly 4 header bytes +
          // 320 A-law samples. Those header bytes are NOT audio; decoding
          // them as A-law inserts a periodic click/noise every frame.
          // Strip only when the header self-validates against the exact
          // remaining payload length; otherwise preserve every byte.
          let payload = flvPayload;
          if (
            flvPayload.length > 4 &&
            flvPayload[0] === 0x00 &&
            flvPayload[1] === 0x01 &&
            flvPayload[3] === 0x00 &&
            flvPayload[2] * 2 === flvPayload.length - 4
          ) {
            payload = flvPayload.subarray(4);
          }
          const out = new Int16Array(payload.length);
          for (let i = 0; i < payload.length; i++) {
            out[i] = ALAW_TABLE[payload[i]];
          }
          feedSamples(out);
        }
        // Otros formatos (10=AAC, 2=MP3, 8=G.711 μ-law) los ignoramos acá:
        // este player está específicamente para PCMA. Para AAC/MP3 el
        // browser ya reproduce vía <audio src="…flv"> (en algunos casos)
        // o se usa hls.js.
      }
      tail = tail.slice(tagTotal);
    }
  };

  // ── Fetch progresivo ──────────────────────────────────────────────────
  (async () => {
    try {
      const resp = await fetch(flvUrl, { credentials: "omit" });
      if (!resp.ok || !resp.body) {
        cb.onError?.(`FLV HTTP ${resp.status}`);
        return;
      }
      const reader = resp.body.getReader();
      // Resume AudioContext si vino en estado "suspended" (autoplay policy)
      try { await audioCtx.resume(); } catch { /* noop */ }
      while (!stopped) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) {
          append(value);
          if (!headerConsumed) {
            if (!consumeHeader()) continue;
          }
          consumeTags();
        }
      }
    } catch (e: any) {
      if (!stopped) cb.onError?.(e?.message || String(e));
    }
  })();

  return {
    stop: () => {
      stopped = true;
      try { audioCtx.close(); } catch { /* noop */ }
    },
    isPlaying: () => !stopped,
  };
}
