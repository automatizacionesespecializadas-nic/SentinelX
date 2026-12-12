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

// ── Reducción de ruido (todo en el navegador, no toca la cámara) ──
// G.711 es audio de telefonía (voz 300–3400 Hz). Lo que queda fuera de esa
// banda es casi siempre ruido: motor/vibración abajo, siseo del micrófono
// arriba. Además, una compuerta suave baja el volumen cuando solo hay ruido
// de fondo y lo sube cuando alguien habla.
const HIGHPASS_HZ = 150;      // corta rumble / motor
const LOWPASS_HZ = 3400;      // corta siseo (fuera de la banda de voz)
const NOISE_GATE_RMS = 0.02;  // Calibrado: el silencio medido quedó en RMS ~0.015
const GATE_ATTENUATION = 0.05; // -26 dB aprox. mientras está por debajo del umbral

// Limitador de transitorios eléctricos medidos en CH1: capturas anteriores
// registraron saltos de hasta 27.520 unidades en el canal ruidoso frente a
// 440 en el canal limpio; la voz normal mostró deltas típicos < 2.000.
// Se mantiene continuidad entre tags FLV para no dejar pasar el pico al
// inicio de cada paquete. No modifica codec, reloj ni transporte JT1078.
const SLEW_LIMIT = 4000;

// Supresión de impulsos de una sola muestra.
// Corrige picos aislados sin aplastar transitorios ni consonantes de la voz.
const SPIKE_DELTA_THRESHOLD = 6000;
const NEIGHBOR_DELTA_MAX = 2500;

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

  // AudioContext — usa el sampleRate del hardware; dejamos que el navegador
  // re-samplee al pasar el buffer, para evitar glitches.
  const Ctx = (window as any).AudioContext || (window as any).webkitAudioContext;
  const audioCtx = new Ctx();

  // Cadena: fuente → pasa-altos → pasa-bajos → ganancia (compuerta) → salida.
  // Si algo falla al crearla, se conecta directo (comportamiento anterior).
  let outNode: any = audioCtx.destination;
  let gateGain: any = null;
  try {
    const hp = audioCtx.createBiquadFilter();
    hp.type = "highpass";
    hp.frequency.value = HIGHPASS_HZ;
    hp.Q.value = 0.707;
    const lp = audioCtx.createBiquadFilter();
    lp.type = "lowpass";
    lp.frequency.value = LOWPASS_HZ;
    lp.Q.value = 0.707;
    gateGain = audioCtx.createGain();
    gateGain.gain.value = 1;
    hp.connect(lp);
    lp.connect(gateGain);
    gateGain.connect(audioCtx.destination);
    outNode = hp;
  } catch {
    outNode = audioCtx.destination;
    gateGain = null;
  }

  // Jitter buffer: acumulamos samples en chunks cortos y los disparamos
  // en bloques de ~200 ms. Esto evita los crackles que aparecían cuando
  // un solo tag FLV pequeño (160 samples = 20 ms) se scheduleaba suelto
  // y el siguiente tenía desalineación de pocos ms respecto a nextStartAt.
  const BATCH_SAMPLES = Math.round(sampleRate * 0.2); // 200 ms
  let pendingBuf: number[] = [];
  // Estado persistente entre tags: los límites por tag dejan escapar picos
  // eléctricos justo en las fronteras de paquetes FLV.
  let lastSample = 0;
  // Diagnóstico RX no intrusivo: no altera los samples ni el procesamiento.
  let diagStartedAt = Date.now();
  let diagSamples = 0;
  let diagRawSumSq = 0;
  let diagCleanSumSq = 0;
  let diagRawPeak = 0;
  let diagMaxDelta = 0;
  let diagSlewLimited = 0;
  let diagImpulsesRemoved = 0;
  let nextStartAt = audioCtx.currentTime + 0.25; // 250 ms de prebuffer

  const flushBatch = () => {
    if (stopped || pendingBuf.length < BATCH_SAMPLES) return;
    const takeN = pendingBuf.length; // tomamos todo lo acumulado
    const buf = audioCtx.createBuffer(1, takeN, sampleRate);
    const ch0 = buf.getChannelData(0);
    let sumSq = 0;
    for (let i = 0; i < takeN; i++) {
      const v = pendingBuf[i] / 32768;
      ch0[i] = v;
      sumSq += v * v;
    }
    const rms = Math.sqrt(sumSq / takeN);
    pendingBuf = [];
    const src = audioCtx.createBufferSource();
    src.buffer = buf;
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
    if (gateGain) {
      try {
        // Transición suave (60 ms) para que la compuerta no "chasquee".
        gateGain.gain.setTargetAtTime(
          rms < NOISE_GATE_RMS ? GATE_ATTENUATION : 1,
          nextStartAt,
          0.06,
        );
      } catch { /* noop */ }
    }
    src.start(nextStartAt);
    nextStartAt += takeN / sampleRate;
    if (!liveNotified) {
      liveNotified = true;
      cb.onLive?.();
    }
  };

  const feedSamples = (samples: Int16Array) => {
    if (stopped) return;
    // Limita transitorios eléctricos usando continuidad entre tags FLV.
    // Se conserva además la detección de impulsos aislados como segunda
    // protección, sin alterar el decoder G.711 ni el jitter buffer.
    let last = lastSample;
    for (let i = 0; i < samples.length; i++) {
      const current = samples[i];
      const delta = current - last;
      diagRawSumSq += current * current;
      diagRawPeak = Math.max(diagRawPeak, Math.abs(current));
      diagMaxDelta = Math.max(diagMaxDelta, Math.abs(delta));
      diagSamples++;
      let limited = current;
      if (delta > SLEW_LIMIT) limited = last + SLEW_LIMIT;
      else if (delta < -SLEW_LIMIT) limited = last - SLEW_LIMIT;
      if (limited !== current) diagSlewLimited++;

      let cleaned = limited;
      if (i > 0 && i + 1 < samples.length) {
        const previous = samples[i - 1];
        const next = samples[i + 1];
        if (
          Math.abs(limited - previous) > SPIKE_DELTA_THRESHOLD &&
          Math.abs(limited - next) > SPIKE_DELTA_THRESHOLD &&
          Math.abs(next - previous) < NEIGHBOR_DELTA_MAX
        ) {
          cleaned = Math.round((previous + next) / 2);
        }
      }
      if (cleaned !== limited) diagImpulsesRemoved++;
      diagCleanSumSq += cleaned * cleaned;
      pendingBuf.push(cleaned);
      last = cleaned;
    }
    lastSample = last;
    const diagNow = Date.now();
    if (diagSamples > 0 && diagNow - diagStartedAt >= 1000) {
      console.info("[pcma-rx]", {
        rawRms: Math.round(Math.sqrt(diagRawSumSq / diagSamples)),
        cleanedRms: Math.round(Math.sqrt(diagCleanSumSq / diagSamples)),
        rawPeak: diagRawPeak,
        maxDelta: diagMaxDelta,
        slewLimited: diagSlewLimited,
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
      diagSlewLimited = 0;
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
          const payload = tail.subarray(12, 11 + dataSize);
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
