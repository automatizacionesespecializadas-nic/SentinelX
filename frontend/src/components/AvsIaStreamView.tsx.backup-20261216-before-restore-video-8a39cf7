import React, { useState, useCallback } from "react";
import {
  View,
  Text,
  TouchableOpacity,
  Platform,
  StyleSheet,
  ActivityIndicator,
  ScrollView,
} from "react-native";
import { ArrowLeft, Mic, X } from "lucide-react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { colors, spacing } from "@/src/theme";
import { getBaseUrl, TOKEN_KEY } from "@/src/api/client";
import { storage } from "@/src/utils/storage";

// El resolver LKM también puede devolver una fuente JT1078 de solo audio
// durante el arranque. Esa fuente sirve para escuchar, pero NO es un origen
// válido para el reproductor de video (HLS devuelve 500 con PCMA).
const hasVideoTrack = (tracks: unknown): boolean =>
  Array.isArray(tracks) &&
  tracks.some((track) => ["H264", "H265", "AVC", "HEVC"].includes(String(track).toUpperCase()));

/**
 * AvsIaStreamView — pantalla completa de video + talkback para una cámara.
 * Se invoca como ruta /avs-ia/stream/[terminalId] en vez de modal, así el
 * operador no tiene que scrollear ni compite con el resto del panel.
 */
export function AvsIaStreamView({
  terminalId,
  onBack,
  initialChannel = 1,
}: {
  terminalId: string;
  onBack: () => void;
  initialChannel?: number;
}) {
  const insets = useSafeAreaInsets();
  const [streamData, setStreamData] = useState<{
    hls_url: string | null;
    flv_url: string | null;
    stream_id: string | null;
    queued?: boolean;
    effective_terminal_id?: string | null;
    id_resolution?: string | null;
    command_id?: string | null;
  } | null>(null);
  const [starting, setStarting] = useState(false);
  const [status, setStatus] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [talkback, setTalkback] = useState<"idle" | "connecting" | "stopping" | "live" | "error">("idle");
  const [talkbackErr, setTalkbackErr] = useState<string | null>(null);
  const [micDevices, setMicDevices] = useState<Array<{ deviceId: string; label: string }>>([]);
  const [selectedMicId, setSelectedMicId] = useState("");
  const videoRef = React.useRef<any>(null);
  const hlsRef = React.useRef<any>(null);
  const flvRef = React.useRef<any>(null);
  const pcRef = React.useRef<any>(null);
  const micStreamRef = React.useRef<any>(null);
  // Refs específicos del talkback LKM-WS (PCM16 8k mono):
  const tbWsRef = React.useRef<any>(null);
  const tbAudioCtxRef = React.useRef<any>(null);
  const tbProcessorRef = React.useRef<any>(null);
  const tbSourceNodeRef = React.useRef<any>(null);

  // Enumerar entradas de audio para evitar que el navegador capture un
  // micrófono distinto al headset que usa el operador.
  React.useEffect(() => {
    if (Platform.OS !== "web") return;
    const mediaDevices = (navigator as any)?.mediaDevices;
    if (!mediaDevices?.enumerateDevices) return;
    let active = true;
    const refreshMicrophones = async () => {
      try {
        const devices = await mediaDevices.enumerateDevices();
        if (!active) return;
        const inputs = devices
          .filter((device: any) => device.kind === "audioinput")
          .map((device: any, index: number) => ({
            deviceId: String(device.deviceId || ""),
            label: String(device.label || `Micrófono ${index + 1}`),
          }))
          .filter((device: any) => device.deviceId);
        setMicDevices(inputs);
      } catch (error) {
        console.warn("[talkback-diag] no se pudieron enumerar micrófonos", error);
      }
    };
    void refreshMicrophones();
    mediaDevices.addEventListener?.("devicechange", refreshMicrophones);
    return () => {
      active = false;
      mediaDevices.removeEventListener?.("devicechange", refreshMicrophones);
    };
  }, []);

  // ───── Modo "Escuchar" (audio one-way: cámara → operador) ─────
  // El DVR publica audio como stream SEPARADO en LKM (ej. PCMA) con
  // SIM distinto pero mismo canal que el video. Un decoder PCMA client-side
  // procesa el FLV con Web Audio API (los browsers NO decodifican PCMA
  // nativo). NO es talkback — es solo escuchar.
  const [listenState, setListenState] = useState<"off" | "loading" | "live" | "unavailable" | "error">("off");
  const [listenErr, setListenErr] = useState<string | null>(null);
  const audioRef = React.useRef<any>(null);
  const audioHlsRef = React.useRef<any>(null);
  const pcmaHandleRef = React.useRef<any>(null);
  const listenAbortRef = React.useRef(false);

  const getToken = async (): Promise<string> =>
    (await storage.secureGet<string>(TOKEN_KEY, "")) || "";

  const apiPost = async (path: string, body: any) => {
    const BACKEND_URL = getBaseUrl() || "";
    const token = await getToken();
    const r = await fetch(`${BACKEND_URL}${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(body),
    });
    const text = await r.text();
    if (!r.ok) throw new Error(`HTTP ${r.status}: ${text.slice(0, 160)}`);
    try {
      return JSON.parse(text);
    } catch {
      return {};
    }
  };

  const apiGet = async (path: string) => {
    const BACKEND_URL = getBaseUrl() || "";
    const token = await getToken();
    const r = await fetch(`${BACKEND_URL}${path}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const text = await r.text();
    if (!r.ok) throw new Error(`HTTP ${r.status}: ${text.slice(0, 160)}`);
    try {
      return JSON.parse(text);
    } catch {
      return {};
    }
  };

  // Un stream "encontrado" en LKM NO significa que ya se pueda reproducir:
  // el m3u8 puede existir sin segmentos (DVR todavía conectando) o ser un
  // stream viejo. Solo mostramos el player cuando el playlist ya tiene
  // segmentos (#EXTINF) — así el primer click no queda en 0:00.
  const isPlaylistReady = async (url: string): Promise<boolean> => {
    try {
      const r = await fetch(url, { cache: "no-store" });
      if (!r.ok) return false;
      const t = await r.text();
      return t.includes("#EXTINF") || t.includes("#EXT-X-STREAM-INF");
    } catch {
      return false;
    }
  };

  // ───── Calidad de video (sub stream vs. main stream) ─────
  // Default: BAJA (sub stream, menos bitrate, arranca más rápido por LTE).
  // "Alta" (main stream, HD) disponible con un tap.
  const [hiQuality, setHiQuality] = useState(false);
  // Ref para leer la calidad actual dentro de callbacks memoizados (Escuchar).
  const hiQualityRef = React.useRef(false);
  hiQualityRef.current = hiQuality;
  // Trackeamos la última calidad para la que sí mandamos start_stream.
  // Si el usuario cambia Alta↔Baja, el DVR NO renegocia el stream solo
  // con mandar otro 0x9101; hay que cerrar primero con 0x9102 (ver
  // POST /stream/stop + 0x9102). Sin esto Alta y Baja mostraban igual.
  const lastSentQualityRef = React.useRef<boolean | null>(null);
  // Último canal al que se envió 0x9101; permite cerrar el stream correcto al cambiar CH.
  const lastSentChannelRef = React.useRef<number | null>(null);
  // Impide que cambios simultáneos de canal/calidad disparen dos 0x9101.
  const startInFlightRef = React.useRef(false);

  // ───── Canal físico del DVR (1-4 cámaras de la unidad) ─────
  // Los DVRs Streamax AD Plus típicamente exponen 1-4 canales según
  // el modelo. Cambiar de canal re-envía el 0x9101 con channel=N para
  // que el DVR cambie la cámara que está publicando en LKM.
  const [channel, setChannel] = useState(initialChannel === 2 ? 2 : 1);
  // El intercomunicador es un canal físico independiente del video.
  const TALKBACK_CHANNEL = 2;

  // Handler de cambio de canal: limpia el player INMEDIATAMENTE para
  // que no quede mostrando el canal viejo mientras el DVR cambia y
  // LKM republica. Sin esto, el usuario veía la misma imagen porque
  // el <video> seguía reproduciendo el m3u8 del canal anterior.
  const changeChannel = useCallback((ch: number) => {
    if (ch === channel || starting) return;
    try {
      hlsRef.current?.destroy?.();
    } catch {
      /* noop */
    }
    hlsRef.current = null;
    try { flvRef.current?.destroy?.(); } catch { /* noop */ }
    flvRef.current = null;
    setStreamData(null);
    setStatus(`Cambiando a CH ${ch}…`);
    // Al cambiar de canal, el stream se solicita en baja; sincronizar también el selector.
    setHiQuality(false);
    setChannel(ch);
  }, [channel, starting, talkback]);

  const startStream = useCallback(async () => {
    if (startInFlightRef.current) return;
    startInFlightRef.current = true;
    setStarting(true);
    setErr(null);
    // Si ya habíamos iniciado un stream con otra calidad, hay que
    // cerrarlo primero (0x9102). Sin esto, el DVR sigue pusheando con
    // el stream_type anterior y el usuario ve lo mismo.
    const prevQuality = lastSentQualityRef.current;
    const prevChannel = lastSentChannelRef.current;
    const mustClosePrevious = prevChannel !== null &&
      (prevChannel !== channel || prevQuality !== hiQuality);

    if (mustClosePrevious) {
      // Cerrar el canal/calidad realmente abiertos, no el nuevo canal solicitado.
      try { hlsRef.current?.destroy?.(); } catch { /* noop */ }
      hlsRef.current = null;
      try { flvRef.current?.destroy?.(); } catch { /* noop */ }
      flvRef.current = null;
      setStreamData(null);
      setStatus(`Cerrando stream anterior CH${prevChannel} (0x9102)…`);
      try {
        const stopResult: any = await apiPost("/api/avs-ia/stream/stop", {
          terminal_id: terminalId,
          channel: prevChannel,
          data_type: 0,
          stream_type: prevQuality ? 0 : 1,
        });
        if (stopResult?.ok === false) {
          throw new Error(stopResult?.error || "El backend no aceptó 0x9102.");
        }
      } catch (stopError: any) {
        setStatus(`No se pudo confirmar el cierre de CH${prevChannel}: ${stopError?.message || "error"}`);
        setStarting(false);
        startInFlightRef.current = false;
        return;
      }

      // Verificar brevemente que 0x9102 haya liberado la pista de VIDEO anterior.
      // La pista PCMA puede seguir viva para audio y no debe bloquear el cambio.
      // No basta con asumir que encolar 0x9102 significa que LKM ya liberó el source.
      let previousSourceGone = false;
      const releasePollDelays = [150, 250, 350];
      for (let i = 0; i < releasePollDelays.length; i++) {
        try {
          const previous: any = await apiGet(
            `/api/avs-ia/stream/resolve/${encodeURIComponent(terminalId)}?channel=${prevChannel}`,
          );
          if (!previous?.found || !hasVideoTrack(previous?.chosen_tracks)) {
            previousSourceGone = true;
            break;
          }
        } catch {
          // No convertir un fallo temporal del resolver en una espera larga.
          break;
        }
        setStatus(`Liberando video anterior CH${prevChannel}… (${i + 1}/3)`);
        await new Promise((res) => setTimeout(res, releasePollDelays[i]));
      }
      if (!previousSourceGone) {
        setStatus(`LKM aún conserva el registro anterior CH${prevChannel}; se valida estrictamente el nuevo canal CH${channel}.`);
      }
      lastSentChannelRef.current = null;
      lastSentQualityRef.current = null;
    }
    setStatus("Enviando comando 0x9101 a la cámara…");
    try {
      const r: any = await apiPost("/api/avs-ia/stream/start", {
        terminal_id: terminalId,
        channel,
        // Streamax AD Plus: solicitar A+V. Las pruebas JT808 muestran
        // rechazo de data_type=1 (solo video); A+V permite que el DVR
        // abra la sesión JT1078 y LKM descarte/transcodifique el audio
        // según el muxer sin perder el track de video.
        data_type: 0,
        // 0=main (alta/HD), 1=sub (baja, menos bitrate)
        stream_type: hiQuality ? 0 : 1,
      });
      lastSentQualityRef.current = hiQuality;
      lastSentChannelRef.current = channel;
      // Primera respuesta del backend: trae una URL "optimista" construida
      // con template ANTES de que el DVR efectivamente publique. Si la
      // seteamos en streamData, el <video> intenta cargar una URL que no
      // existe → error en pantalla la primera vez. Dejamos hls_url=null
      // hasta que /stream/resolve confirme con un stream real.
      setStreamData({
        hls_url: null,       // ← no mostrar URL hasta que LKM confirme
        flv_url: null,
        stream_id: r?.stream_id ?? null,
        queued: r?.queued === true,
        effective_terminal_id: r?.effective_terminal_id ?? null,
        id_resolution: r?.id_resolution ?? null,
        command_id: r?.command_id ?? null,
      });
      if (r?.queued) {
        setStatus(
          `Comando encolado (cmd=${r?.command_id?.slice(-6) ?? "?"}). ` +
          `Esperando que el DVR publique en LKM…`,
        );
      } else {
        setStatus("Comando enviado. Esperando que el DVR publique en LKM…");
      }

      // Pollear /stream/resolve hasta 30s con sondeo rápido al inicio. Si encontramos el stream real,
      // actualizamos la URL para que apunte al stream que LKM le dio.
      // IMPORTANTE: pasamos ?channel=N para que el resolver prefiera el
      // stream del canal pedido. Sin esto, si LKM aún tiene vivo el
      // stream del canal anterior, el resolver devolvería ese y
      // veríamos el mismo video que antes.
      let found = false;
      for (let i = 0; i < 45; i++) {
        // Sondeo rápido durante el arranque: la fuente suele aparecer en los
        // primeros segundos. Después se reduce la frecuencia para no cargar LKM.
        if (i > 0) {
          const delayMs = i <= 12 ? 250 : 750;
          await new Promise((res) => setTimeout(res, delayMs));
        }
        try {
          const rr: any = await apiGet(
            `/api/avs-ia/stream/resolve/${encodeURIComponent(terminalId)}?channel=${channel}`,
          );
          // HTTP-FLV inicia desde el GOP actual; no esperar a que HLS
          // cierre dos segmentos completos antes de mostrar video.
          if (rr?.found && hasVideoTrack(rr?.chosen_tracks) && rr?.flv_url) {
            setStreamData((prev) => ({
              ...(prev || { hls_url: null, flv_url: null, stream_id: null, queued: false, effective_terminal_id: null, id_resolution: null, command_id: null }),
              hls_url: rr?.hls_url ?? null,
              flv_url: rr.flv_url,
              stream_id: rr?.chosen_stream_path ?? prev?.stream_id ?? null,
            }));
            const sp = String(rr?.chosen_stream_path || "");
            setStatus(`🎯 Stream encontrado: ${sp} (${rr?.matched_by}). Iniciando video de baja latencia…`);
            found = true;
            break;
          }
          if (rr?.found && hasVideoTrack(rr?.chosen_tracks) && rr?.hls_url && (await isPlaylistReady(rr.hls_url))) {
            setStreamData((prev) => ({
              ...(prev || { hls_url: null, flv_url: null, stream_id: null, queued: false, effective_terminal_id: null, id_resolution: null, command_id: null }),
              hls_url: rr.hls_url,
              flv_url: rr?.flv_url ?? null,
              stream_id: rr?.chosen_stream_path ?? prev?.stream_id ?? null,
            }));
            const sp = String(rr?.chosen_stream_path || "");
            setStatus(`🎯 Stream encontrado: ${sp} (${rr?.matched_by}). Cargando reproductor HLS…`);
            found = true;
            break;
          }
          setStatus(`Esperando que el DVR publique en LKM… (${i + 1}/30s)`);
        } catch {
          // Reintentar silenciosamente
        }
      }
      if (!found) {
        setStatus(
          "⚠️ El DVR no publicó stream listo en LKM en aproximadamente 30s. Verificá el diagnóstico 🎥 Diag video del panel.",
        );
      }
    } catch (e: any) {
      setErr(e?.message || String(e));
      setStatus("");
    } finally {
      setStarting(false);
      startInFlightRef.current = false;
    }
  }, [terminalId, hiQuality, channel]);

  // Arranca el stream automáticamente al entrar a la página
  React.useEffect(() => {
    startStream();
  }, [startStream]);

  // HTTP-FLV primero para video en vivo; HLS queda como respaldo.
  React.useEffect(() => {
    if (Platform.OS !== "web" || (!streamData?.flv_url && !streamData?.hls_url)) return;
    let cancelled = false;
    let retryTimer: any = null;
    let watchdog: any = null;
    let mediaRetries = 0;
    let flvRetries = 0;
    let hlsFallbackStarted = false;
    let flvPlaying = false;
    let activeTransport: "flv" | "hls" = "flv";
    let lastCatchUpSeekAt = 0;
    const flvUrl = streamData?.flv_url;
    const hlsUrl = streamData?.hls_url;
    const video = videoRef.current;
    if (!video) return;
    const w = window as any;
    video.muted = true;

    const catchUpToLive = () => {
      // FLV usa este ajuste de borde vivo; HLS.js administra su propio live-sync.
      // No buscar mientras el navegador ya está ejecutando otro seek.
      if (activeTransport !== "flv" || video.seeking) return;
      try {
        const ranges = video.buffered;
        if (!ranges || ranges.length < 1) return;
        const last = ranges.length - 1;
        const edge = ranges.end(last);
        const start = ranges.start(last);
        // LKM puede entregar el GOP ya almacenado. Saltar ese atraso y
        // mantener la reproducción cerca del borde vivo, sin tocar el DVR.
        const lag = edge - video.currentTime;
        const now = Date.now();
        // Mantener la recuperación continua, pero impedir seeks encadenados
        // mientras MSE aún está aplicando el reposicionamiento anterior.
        if (lag > 4 && now - lastCatchUpSeekAt >= 3000) {
          lastCatchUpSeekAt = now;
          video.currentTime = Math.max(start + 0.05, edge - 2);
        }
      } catch { /* el rango puede cambiar mientras MSE actualiza */ }
    };

    video.onplaying = () => {
      flvPlaying = true;
      if (watchdog) clearTimeout(watchdog);
      setStatus("🔴 En vivo · reproduciendo");
      catchUpToLive();
    };
    video.onwaiting = () => setStatus("⏳ Buffering…");
    video.onstalled = () => setStatus("⚠️ Stream pausado (no llega buffer)");
    // No cambiar de FLV a HLS por un error genérico del elemento:
    // puede ser un evento tardío mientras MSE se está recuperando y reinicia
    // el timeline. Los errores reales de flv.js siguen gestionándose abajo.
    video.onerror = () => setStatus("⚠️ Error del reproductor");
    video.addEventListener("progress", catchUpToLive);
    video.addEventListener("loadeddata", catchUpToLive);
    video.addEventListener("canplay", catchUpToLive);
    video.addEventListener("timeupdate", catchUpToLive);

    const clearMediaSource = () => {
      try { video.pause(); } catch { /* noop */ }
      try { video.removeAttribute("src"); video.load(); } catch { /* noop */ }
    };

    const tryPlayHls = (attempt: number) => {
      if (cancelled || !hlsUrl) {
        if (!hlsUrl) setErr("No hay URL HLS disponible como respaldo del video.");
        return;
      }
      if (watchdog) clearTimeout(watchdog);
      activeTransport = "hls";
      setStatus(`Conectando HLS de respaldo… (intento ${attempt})`);
      const canNative = !!(video.canPlayType && video.canPlayType("application/vnd.apple.mpegurl"));
      const playNative = () => {
        video.src = hlsUrl;
        video.play().catch(() => {});
        setStatus("Cargando HLS nativo de respaldo…");
      };
      if (!w.Hls) {
        const sc = w.document.createElement("script");
        sc.src = "https://cdn.jsdelivr.net/npm/hls.js@1.5.17/dist/hls.min.js";
        sc.onload = () => tryPlayHls(attempt);
        sc.onerror = () => {
          if (canNative) playNative();
          else setErr("No se pudo cargar hls.js como respaldo");
        };
        w.document.head.appendChild(sc);
        return;
      }
      if (!w.Hls.isSupported()) {
        if (canNative) playNative();
        else setErr("Este navegador no soporta HLS ni HTTP-FLV");
        return;
      }
      watchdog = setTimeout(() => {
        if (!cancelled && attempt < 10) tryPlayHls(attempt + 1);
      }, 12000);
      try {
        try { hlsRef.current?.destroy?.(); } catch { /* noop */ }
        const hls = new w.Hls({
          liveSyncDuration: 3,
          liveMaxLatencyDuration: 9,
          maxBufferLength: 6,
          maxLiveSyncPlaybackRate: 1.25,
          lowLatencyMode: true,
          backBufferLength: 0,
        });
        hlsRef.current = hls;
        hls.loadSource(hlsUrl);
        hls.attachMedia(video);
        hls.on(w.Hls.Events.MANIFEST_PARSED, () => {
          setStatus("HLS de respaldo listo");
          video.play().catch(() => {});
        });
        hls.on(w.Hls.Events.ERROR, (_e: any, data: any) => {
          if (data?.fatal && data?.type === w.Hls.ErrorTypes.MEDIA_ERROR && mediaRetries++ < 2) {
            try { hls.recoverMediaError(); return; } catch { /* retry below */ }
          }
          if (data?.fatal && attempt >= 6) {
            (async () => {
              try {
                const rr: any = await apiGet(
                  `/api/avs-ia/stream/resolve/${encodeURIComponent(terminalId)}?channel=${channel}`,
                );
                if (rr?.found && hasVideoTrack(rr?.chosen_tracks) && rr?.hls_url && rr.hls_url !== hlsUrl) {
                  setStatus(`🔄 Stream republicado: ${String(rr?.chosen_stream_path || "").slice(-24)}`);
                  setStreamData((prev) => ({
                    ...(prev || { hls_url: null, flv_url: null, stream_id: null, queued: false, effective_terminal_id: null, id_resolution: null, command_id: null }),
                    hls_url: rr.hls_url,
                    flv_url: rr?.flv_url ?? prev?.flv_url ?? null,
                    stream_id: rr?.chosen_stream_path ?? prev?.stream_id ?? null,
                  }));
                  return;
                }
              } catch { /* reintentar URL actual */ }
              if (attempt < 10) retryTimer = setTimeout(() => tryPlayHls(attempt + 1), 2000);
              else setErr("El respaldo HLS no pudo recuperar el video.");
            })();
            return;
          }
          if (data?.fatal && attempt < 10) {
            retryTimer = setTimeout(() => tryPlayHls(attempt + 1), 2000);
          } else if (data?.fatal) {
            setErr("El respaldo HLS no pudo recuperar el video.");
          }
        });
      } catch (e: any) {
        setErr(`HLS fallback: ${e?.message || String(e)}`);
      }
    };

    const fallbackToHls = (reason: string) => {
      if (cancelled || hlsFallbackStarted) return;
      hlsFallbackStarted = true;
      if (watchdog) clearTimeout(watchdog);
      try { flvRef.current?.destroy?.(); } catch { /* noop */ }
      flvRef.current = null;
      clearMediaSource();
      setStatus(`HTTP-FLV no disponible (${reason}); activando respaldo HLS…`);
      tryPlayHls(1);
    };

    const startFlv = async () => {
      if (!flvUrl) { fallbackToHls("sin URL FLV"); return; }
      activeTransport = "flv";
      setStatus("Conectando HTTP-FLV de baja latencia…");
      try {
        if (!w.flvjs) {
          await new Promise<void>((resolve, reject) => {
            const existing = w.document.querySelector('script[data-sentinelx-flvjs="1"]');
            if (existing?.dataset?.loaded === "1") { resolve(); return; }
            if (existing) {
              existing.addEventListener("load", () => resolve(), { once: true });
              existing.addEventListener("error", () => reject(new Error("No se pudo cargar flv.js")), { once: true });
              return;
            }
            const script = w.document.createElement("script");
            script.src = "https://cdn.jsdelivr.net/npm/flv.js@1.6.2/dist/flv.min.js";
            script.dataset.sentinelxFlvjs = "1";
            script.onload = () => { script.dataset.loaded = "1"; resolve(); };
            script.onerror = () => reject(new Error("No se pudo cargar flv.js"));
            w.document.head.appendChild(script);
          });
        }
        if (cancelled) return;
        if (!w.flvjs?.isSupported?.()) { fallbackToHls("MSE no soportado"); return; }
        // En los cambios de canal/calidad LKM puede tardar unos instantes en
        // publicar el nuevo source. No entregar a flv.js respuestas JSON/404
        // o un stream anterior: validar primero la firma FLV real.
        const probe = await fetch(flvUrl, { cache: "no-store", credentials: "omit" });
        if (!probe.ok || !probe.body) {
          try { await probe.body?.cancel(); } catch { /* noop */ }
          fallbackToHls(`source FLV aún no disponible (HTTP ${probe.status})`);
          return;
        }
        const probeReader = probe.body.getReader();
        const probeResult = await probeReader.read();
        try { await probeReader.cancel(); } catch { /* noop */ }
        const signature = probeResult.value;
        if (!signature || signature.length < 3 || signature[0] !== 0x46 || signature[1] !== 0x4c || signature[2] !== 0x56) {
          fallbackToHls("respuesta recibida todavía no es FLV");
          return;
        }
        const player = w.flvjs.createPlayer(
          { type: "flv", url: flvUrl, isLive: true, hasAudio: false, hasVideo: true },
          {
            enableStashBuffer: false,
            stashInitialSize: 64 * 1024,
            lazyLoad: false,
            autoCleanupSourceBuffer: true,
            autoCleanupMaxBackwardDuration: 12,
            autoCleanupMinBackwardDuration: 6,
          },
        );
        flvRef.current = player;
        player.on(w.flvjs.Events.ERROR, (_type: any, detail: any) => {
          // Un error FLV aislado al cambiar de canal puede coincidir con la
          // republicación del source. Reintentar una vez HTTP-FLV antes de
          // activar HLS, cuyo primer playlist puede tardar varios segundos.
          if (!cancelled && flvRetries < 1) {
            flvRetries++;
            try { player.pause?.(); } catch { /* noop */ }
            try { player.unload?.(); } catch { /* noop */ }
            try { player.detachMediaElement?.(); } catch { /* noop */ }
            try { player.destroy?.(); } catch { /* noop */ }
            if (flvRef.current === player) flvRef.current = null;
            clearMediaSource();
            setStatus("Recuperando HTTP-FLV…");
            retryTimer = setTimeout(() => {
              if (!cancelled) void startFlv();
            }, 250);
            return;
          }
          fallbackToHls(String(detail || "error FLV"));
        });
        player.attachMediaElement(video);
        player.load();
        const playResult = video.play();
        if (playResult?.catch) playResult.catch(() => {});
        watchdog = setTimeout(() => {
          if (!cancelled && !flvPlaying) fallbackToHls("sin fotogramas en 10s");
        }, 10000);
      } catch (e: any) {
        fallbackToHls(e?.message || String(e));
      }
    };

    try { hlsRef.current?.destroy?.(); } catch { /* noop */ }
    hlsRef.current = null;
    try { flvRef.current?.destroy?.(); } catch { /* noop */ }
    flvRef.current = null;
    if (flvUrl) startFlv();
    else tryPlayHls(1);

    return () => {
      cancelled = true;
      if (retryTimer) clearTimeout(retryTimer);
      if (watchdog) clearTimeout(watchdog);
      try { hlsRef.current?.destroy?.(); } catch { /* noop */ }
      hlsRef.current = null;
      try { flvRef.current?.destroy?.(); } catch { /* noop */ }
      flvRef.current = null;
      video.removeEventListener("progress", catchUpToLive);
      video.removeEventListener("loadeddata", catchUpToLive);
      video.removeEventListener("canplay", catchUpToLive);
      video.removeEventListener("timeupdate", catchUpToLive);
      video.onplaying = null;
      video.onwaiting = null;
      video.onstalled = null;
      video.onerror = null;
    };
  }, [streamData?.flv_url, streamData?.hls_url]);

  // ── Talkback LKM-WS ─────────────────────────────────────────────
  // Flujo: getUserMedia → AudioContext/AudioWorklet → downsample a
  // 8000 Hz mono → PCM16 LE → WebSocket binario → LKM/JT1078.
  // AudioWorklet ejecuta el DSP fuera del hilo principal y sustituye
  // ScriptProcessorNode (API obsoleta), manteniendo paquetes de ~2048
  // frames de entrada para no multiplicar mensajes WebSocket.
  const startTalkback = async () => {
    setTalkbackErr(null);
    if (Platform.OS !== "web") {
      setTalkbackErr("Solo web por ahora");
      return;
    }
    if (talkback === "live" || talkback === "connecting" || talkback === "stopping") return;
    setTalkback("connecting");
    try {
      // Un único 0x9101 data_type=2 abre la sesión JT1078 de intercom.
      // NO llamar /stream/audio/start aquí: generaría otro 0x9101 y podría
      // abrir/reemplazar otra sesión en el DVR. El retorno se descubre
      // leyendo el stream que nace de ESTE mismo comando.
      // El backend consulta
      //    LKM source/list, encuentra el stream activo del canal y arma
      //    wss://.../ws/v1/jt1078/talk?source={sim/ch}&format=pcm&codec=pcma.
      const r: any = await apiPost("/api/avs-ia/talkback/start", {
        terminal_id: terminalId,
        channel: TALKBACK_CHANNEL,
        data_type: 2,
        codec: "pcma",
      });
      const wsUrl: string | null = r?.talkback_ws_url || r?.talkback_ingest_url || null;
      const isLkmWs = r?.talkback_protocol === "lkm-ws" || /\/ws\/v1\/jt1078\/talk/i.test(wsUrl || "");
      if (!wsUrl || !isLkmWs) {
        throw new Error(
          r?.talkback_not_supported_reason ||
          "Backend no devolvió una URL WS de LKM para talkback.",
        );
      }

      // El backend ya envió/encoló el único 0x9101 de intercom. Esperar en
      // paralelo a la captura del micrófono hasta que LKM publique audio
      // PCMA del mismo canal. Esta función SOLO resuelve/escucha; no manda
      // un segundo 0x9101 ni prueba data_type 3/0 durante la sesión.
      const receiveReadyPromise: Promise<boolean> =
        startListen(false, TALKBACK_CHANNEL);

      // 2) Capturar micrófono con AGC/NS/EC activos: evita feedback
      //    cuando el operador también está escuchando a la cámara.
      const w = window as any;
      const stream = await w.navigator.mediaDevices.getUserMedia({
        audio: {
          ...(selectedMicId ? { deviceId: { exact: selectedMicId } } : {}),
          // En full-duplex el audio del DVR sale por los parlantes del PC.
          // EC/NS/AGC pueden cancelar o suprimir la voz del operador como
          // si fuera eco/ruido. El procesamiento de voz se deja al DVR.
          echoCancellation: false,
          // AGC/NS ayudan cuando el nivel bruto del dispositivo es muy bajo;
          // mantenemos EC apagado para no cancelar la voz en full-duplex.
          noiseSuppression: true,
          autoGainControl: true,
          channelCount: 1,
        },
        video: false,
      });
      micStreamRef.current = stream;
      const micTrack = stream.getAudioTracks?.()[0];
      const micSettings = micTrack?.getSettings?.() || {};
      try {
        const devices = await w.navigator.mediaDevices.enumerateDevices();
        const inputs = devices
          .filter((device: any) => device.kind === "audioinput")
          .map((device: any, index: number) => ({
            deviceId: String(device.deviceId || ""),
            label: String(device.label || `Micrófono ${index + 1}`),
          }))
          .filter((device: any) => device.deviceId);
        setMicDevices(inputs);
        if (micSettings.deviceId) setSelectedMicId(String(micSettings.deviceId));
      } catch { /* el diagnóstico no debe interrumpir el audio */ }
      console.info("[talkback-diag] mic track", {
        readyState: micTrack?.readyState,
        enabled: micTrack?.enabled,
        muted: micTrack?.muted,
        sampleRate: micSettings.sampleRate,
        channelCount: micSettings.channelCount,
        deviceId: micSettings.deviceId,
        selectedDeviceId: selectedMicId,
        echoCancellation: micSettings.echoCancellation,
        noiseSuppression: micSettings.noiseSuppression,
        autoGainControl: micSettings.autoGainControl,
      });

      // 3) Abrir el WebSocket. El binaryType arraybuffer permite mandar
      //    directamente el ArrayBuffer del Int16Array sin conversión.
      //    `onerror` del WebSocket es opaco por diseño (seguridad), así
      //    que reconstruimos el motivo real a partir del `close code`:
      //    1006 = sin respuesta / handshake falló, 1008/1011 = server
      //    rechazó, etc.
      console.info("[talkback] abriendo WS →", wsUrl);
      const ws: WebSocket = new w.WebSocket(wsUrl);
      ws.binaryType = "arraybuffer";
      tbWsRef.current = ws;

      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const timer = setTimeout(() => {
          if (!settled) {
            settled = true;
            try { ws.close(); } catch { /* noop */ }
            reject(new Error("Timeout de 7s esperando WS open a LKM — el server no respondió al handshake"));
          }
        }, 7000);
        ws.onopen = () => {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            resolve();
          }
        };
        ws.onclose = (ev: any) => {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            const code = ev?.code;
            const map: Record<number, string> = {
              1006: "sin conexión / handshake falló (¿URL mala, ingress bloqueado, mixed content?)",
              1008: "server rechazó por política",
              1011: "error interno del server LKM",
              4000: "stream no encontrado en LKM (código custom)",
              4004: "canal no activo en el DVR",
            };
            const hint = code != null ? ` (code ${code}${map[code] ? " — " + map[code] : ""})` : "";
            reject(new Error(`WS cerró antes de abrir${hint}\nURL: ${wsUrl}`));
          }
        };
        ws.onerror = () => {
          // Dejamos que onclose dispare el reject con el code real.
          // Si onclose no llega, el timeout de 7s rescata.
        };
      });

      ws.onclose = (ev: any) => {
        // Si el WS cierra inesperadamente mientras estamos "live",
        // reflejamos el estado pero NO tiramos un error visible:
        // el DVR puede cerrar el canal al cerrar sesión JT/T 1078.
        if (tbWsRef.current === ws) {
          tbWsRef.current = null;
          // No consultar el estado capturado por el render que abrió el WS:
          // sería "idle" obsoleto. Si el socket cae inesperadamente, cerrar
          // visualmente la sesión duplex y notificarlo.
          setTalkback("idle");
          if (ev?.code && ev.code !== 1000 && ev.code !== 1005) {
            setTalkbackErr(`WS cerrado (code ${ev.code})`);
          }
        }
      };

      // 4) Pipeline Web Audio con AudioWorklet. El módulo procesa el
      // micrófono fuera del hilo principal y entrega PCM16 por MessagePort.
      const AudioCtx = w.AudioContext || w.webkitAudioContext;
      const audioCtx: any = new AudioCtx();
      tbAudioCtxRef.current = audioCtx;
      console.info("[talkback-diag] AudioContext", {
        state: audioCtx.state,
        sampleRate: audioCtx.sampleRate,
        baseLatency: audioCtx.baseLatency,
      });

      if (!audioCtx.audioWorklet || typeof w.AudioWorkletNode !== "function") {
        throw new Error("Este navegador no soporta AudioWorklet; actualizá Chrome/Edge para activar el talkback.");
      }

      // Código autocontenido para evitar dependencias externas o cambios
      // al bundle de video. El worklet conserva la conversión lineal que
      // ya utilizaba el talkback y emite paquetes del tamaño equivalente
      // a los 2048 frames anteriores.
      const workletSource = `
        class SentinelXTalkbackProcessor extends AudioWorkletProcessor {
          constructor() {
            super();
            this.targetRate = 8000;
            this.ratio = sampleRate / this.targetRate;
            this.batchSize = Math.max(1, Math.round(2048 * this.targetRate / sampleRate));
            this.pending = new Int16Array(this.batchSize);
            this.pendingCount = 0;
            this.carry = new Float32Array(0);
            this.blocks = 0;
          }
          process(inputs, outputs) {
            const input = inputs[0] && inputs[0][0];
            const output = outputs[0] && outputs[0][0];
            if (output) output.fill(0);
            if (!input || input.length === 0) return true;

            let inputPeak = 0;
            let inputSumSquares = 0;
            for (let n = 0; n < input.length; n++) {
              const value = input[n];
              const absolute = Math.abs(value);
              if (absolute > inputPeak) inputPeak = absolute;
              inputSumSquares += value * value;
            }

            const combined = new Float32Array(this.carry.length + input.length);
            combined.set(this.carry, 0);
            combined.set(input, this.carry.length);
            const outputLength = Math.floor(combined.length / this.ratio);
            let outputPeak = 0;
            let outputSumSquares = 0;

            for (let i = 0; i < outputLength; i++) {
              const position = i * this.ratio;
              const index0 = Math.floor(position);
              const index1 = Math.min(index0 + 1, combined.length - 1);
              const fraction = position - index0;
              const sample = combined[index0] * (1 - fraction) + combined[index1] * fraction;
              // Restaurar la ganancia 2x validada para el micrófono
              // Streamax, con limitador suave para evitar clipping digital.
              const amplified = sample * 2.0;
              const magnitude = Math.abs(amplified);
              const limitedMagnitude = magnitude <= 0.85
                ? magnitude
                : 0.85 + 0.15 * Math.tanh((magnitude - 0.85) / 0.15);
              const clamped = Math.sign(amplified) * Math.min(1, limitedMagnitude);
              const pcm = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
              const value = Math.max(-32768, Math.min(32767, Math.round(pcm)));
              const absolute = Math.abs(value);
              if (absolute > outputPeak) outputPeak = absolute;
              outputSumSquares += value * value;

              this.pending[this.pendingCount++] = value;
              if (this.pendingCount === this.batchSize) {
                const packet = this.pending;
                this.pending = new Int16Array(this.batchSize);
                this.pendingCount = 0;
                this.port.postMessage({ type: "pcm", buffer: packet.buffer }, [packet.buffer]);
              }
            }

            const consumed = outputLength * this.ratio;
            this.carry = consumed < combined.length
              ? combined.slice(Math.floor(consumed))
              : new Float32Array(0);

            if ((++this.blocks % 50) === 0) {
              this.port.postMessage({
                type: "diag",
                block: this.blocks,
                inputPeak: Number(inputPeak.toFixed(5)),
                inputRms: Number(Math.sqrt(inputSumSquares / input.length).toFixed(5)),
                outputPeak,
                outputRms: Number(Math.sqrt(outputSumSquares / Math.max(1, outputLength)).toFixed(1)),
                outputSamples: outputLength
              });
            }
            return true;
          }
        }
        registerProcessor("sentinelx-talkback-processor", SentinelXTalkbackProcessor);
      `;

      const workletBlobUrl = URL.createObjectURL(
        new Blob([workletSource], { type: "application/javascript" }),
      );
      try {
        await audioCtx.audioWorklet.addModule(workletBlobUrl);
      } finally {
        URL.revokeObjectURL(workletBlobUrl);
      }
      try { await audioCtx.resume(); } catch { /* el navegador puede mantenerlo activo */ }

      const src = audioCtx.createMediaStreamSource(stream);
      tbSourceNodeRef.current = src;
      const processor = new w.AudioWorkletNode(audioCtx, "sentinelx-talkback-processor", {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [1],
      });
      tbProcessorRef.current = processor;
      processor.port.onmessage = (event: MessageEvent) => {
        const message: any = event.data;
        if (message?.type === "pcm" && message.buffer instanceof ArrayBuffer) {
          if (tbWsRef.current?.readyState !== 1 /* OPEN */) return;
          try {
            tbWsRef.current.send(message.buffer);
          } catch {
            /* WS cerrado entre el check y el send */
          }
        } else if (message?.type === "diag") {
          console.info("[talkback-diag] PCM", {
            ...message,
            contextState: audioCtx.state,
            trackReadyState: micTrack?.readyState,
            trackEnabled: micTrack?.enabled,
            trackMuted: micTrack?.muted,
            wsReadyState: tbWsRef.current?.readyState,
          });
        }
      };

      // La salida del worklet es silencio; conectarla a destination mantiene
      // el grafo activo sin reproducir el micrófono en los parlantes del PC.
      src.connect(processor);
      processor.connect(audioCtx.destination);

      // El indicador rojo representa que el micrófono y el WebSocket
      // PC → DVR ya están listos. El retorno DVR → PC se inicializa en
      // paralelo y conserva su propio estado; no debe bloquear el PTT.
      void receiveReadyPromise.then((ready) => {
        if (!ready) console.warn("[talkback] retorno DVR → PC aún no está listo; micrófono permanece disponible");
      }).catch((err: any) => {
        console.warn("[talkback] error preparando retorno DVR → PC:", err);
      });
      setTalkback("live");
    } catch (e: any) {
      setTalkback("error");
      setTalkbackErr(e?.message || String(e));
      await _cleanupTalkback();
      stopListen();
    }
  };

  const _cleanupTalkback = async () => {
    try {
      tbProcessorRef.current?.disconnect?.();
    } catch {
      /* noop */
    }
    tbProcessorRef.current = null;
    try {
      tbSourceNodeRef.current?.disconnect?.();
    } catch {
      /* noop */
    }
    tbSourceNodeRef.current = null;
    try {
      await tbAudioCtxRef.current?.close?.();
    } catch {
      /* noop */
    }
    tbAudioCtxRef.current = null;
    try {
      if (tbWsRef.current) {
        tbWsRef.current.onclose = null;
        tbWsRef.current.close();
      }
    } catch {
      /* noop */
    }
    tbWsRef.current = null;
    try {
      micStreamRef.current?.getTracks?.().forEach((t: any) => t.stop());
    } catch {
      /* noop */
    }
    micStreamRef.current = null;
    try {
      pcRef.current?.close?.();
    } catch {
      /* noop */
    }
    pcRef.current = null;
  };

  const stopTalkback = async () => {
    if (talkback === "stopping") return;
    // Bloquear reactivación hasta que el backend haya aceptado el cierre.
    setTalkback("stopping");
    setTalkbackErr(null);
    await _cleanupTalkback();
    stopListen();
    try {
      await apiPost("/api/avs-ia/talkback/stop", {
        terminal_id: terminalId,
        channel: TALKBACK_CHANNEL,
      });
      setTalkback("idle");
    } catch (e: any) {
      setTalkback("error");
      setTalkbackErr(e?.message || String(e));
    }
  };

  // ───── Modo "Escuchar" (one-way audio cámara → operador) ─────
  const stopListen = useCallback(() => {
    listenAbortRef.current = true;
    try {
      pcmaHandleRef.current?.stop?.();
    } catch {
      /* noop */
    }
    pcmaHandleRef.current = null;
    try {
      audioHlsRef.current?.destroy?.();
    } catch {
      /* noop */
    }
    audioHlsRef.current = null;
    try {
      const a = audioRef.current;
      if (a) {
        a.pause();
        a.removeAttribute("src");
        a.load();
      }
    } catch {
      /* noop */
    }
    setListenState("off");
    setListenErr(null);
  }, []);

  const startListen = useCallback(async (requestStream = true, channelOverride?: number): Promise<boolean> => {
    if (Platform.OS !== "web") {
      setListenErr("Escuchar solo soportado en el panel web por ahora");
      setListenState("error");
      return false;
    }
    listenAbortRef.current = false;
    const audioChannel = channelOverride ?? channel;
    // Si se cambia de fuente de escucha, cerrar primero el decoder anterior.
    try { pcmaHandleRef.current?.stop?.(); } catch { /* noop */ }
    pcmaHandleRef.current = null;
    try { audioHlsRef.current?.destroy?.(); } catch { /* noop */ }
    audioHlsRef.current = null;
    try { if (audioRef.current) { audioRef.current.pause(); audioRef.current.removeAttribute("src"); audioRef.current.load(); } } catch { /* noop */ }
    setListenState("loading");
    setListenErr(null);
    try {
      // En modo duplex, /talkback/start ya envió el 0x9101 data_type=2.
      // No duplicar comandos: solo buscar el audio que llega por esa sesión.
      // El modo standalone (si se reutiliza en el futuro) solicita una sola
      // vez data_type=3, que JT/T 1078 define como monitoreo unidireccional.
      let rr: any = null;
      if (requestStream) {
        try {
          await apiPost("/api/avs-ia/stream/audio/start", {
            terminal_id: terminalId,
            channel: audioChannel,
            data_type: 3,
            stream_type: hiQualityRef.current ? 0 : 1,
          });
        } catch {
          /* El resolver confirma si el stream quedó disponible. */
        }
      }
      // 0x9101 puede quedar en cola hasta el siguiente heartbeat. En duplex
      // no se reenvía nada: esperamos hasta 35 s por audio PCMA en LKM.
      for (let i = 0; i < 35; i++) {
        if (listenAbortRef.current) return false;
        rr = await apiGet(
          `/api/avs-ia/stream/audio/${encodeURIComponent(terminalId)}?channel=${audioChannel}`,
        );
        if (rr?.found) break;
        await new Promise((res) => setTimeout(res, 1000));
      }
      if (listenAbortRef.current) return false;
      if (!rr?.found) {
        setListenState("unavailable");
        setListenErr(
          rr?.note ||
          "El DVR no empezó a publicar audio para este canal en 15s. " +
          "Verificá que el micrófono del canal esté habilitado en Veyes.",
        );
        return false;
      }
      const tracks: string[] = Array.isArray(rr.chosen_tracks) ? rr.chosen_tracks : [];
      const upper = tracks.map((t) => String(t).toUpperCase());
      const isPcma = upper.includes("PCMA") || upper.includes("G711A");
      const isPcmu = upper.includes("PCMU") || upper.includes("G711U");

      // ── Caso A: PCMA/PCMU — decoder client-side ──
      // Browsers no reproducen G.711 en HLS ni FLV. Usamos el decoder
      // propio que parsea el FLV y feedea Web Audio API.
      if ((isPcma || isPcmu) && rr.flv_url) {
        if (isPcmu) {
          setListenState("error");
          setListenErr("Codec PCMU aún no soportado; tu DVR típicamente usa PCMA");
          return false;
        }
        const { startPcmaFlvPlayer } = await import("@/src/utils/pcma-flv-player");
        try {
          pcmaHandleRef.current?.stop?.();
        } catch {
          /* noop */
        }
        let resolveReady: (ready: boolean) => void = () => {};
        const readyPromise = new Promise<boolean>((resolve) => { resolveReady = resolve; });
        pcmaHandleRef.current = startPcmaFlvPlayer(rr.flv_url, 8000, {
          onLive: () => {
            setListenState("live");
            resolveReady(true);
          },
          onError: (msg) => {
            setListenState("error");
            setListenErr(msg);
            resolveReady(false);
          },
        });
        let readyTimer: any;
        const ready = await Promise.race([
          readyPromise,
          new Promise<boolean>((resolve) => { readyTimer = setTimeout(() => resolve(false), 8000); }),
        ]);
        clearTimeout(readyTimer);
        if (!ready) {
          pcmaHandleRef.current?.stop?.();
          pcmaHandleRef.current = null;
          setListenState("error");
          setListenErr("El DVR no entregó audio PCMA reproducible en 8 segundos.");
          return false;
        }
        return true;
      }

      // ── Caso B: AAC/MP3/OPUS — hls.js estándar ──
      if (!rr.hls_url) {
        setListenState("unavailable");
        setListenErr("Audio sin URL HLS");
        return false;
      }
      const w = window as any;
      if (!w.Hls) {
        const module: any = await import("hls.js");
        w.Hls = module.default ?? module;
      }
      const a = audioRef.current;
      if (!a) {
        setListenState("error");
        setListenErr("Elemento <audio> no inicializado");
        return false;
      }
      try {
        audioHlsRef.current?.destroy?.();
      } catch {
        /* noop */
      }
      if (w.Hls && w.Hls.isSupported()) {
        const hls = new w.Hls({
          lowLatencyMode: true,
          liveSyncDurationCount: 2,
          maxBufferLength: 4,
          backBufferLength: 0,
        });
        audioHlsRef.current = hls;
        hls.loadSource(rr.hls_url);
        hls.attachMedia(a);
        hls.on(w.Hls.Events.MANIFEST_PARSED, () => {
          a.play().catch(() => {});
          setListenState("live");
        });
        hls.on(w.Hls.Events.ERROR, (_e: any, data: any) => {
          if (data?.fatal) {
            setListenState("error");
            setListenErr(`Error de audio: ${data?.details || data?.type}`);
          }
        });
      } else if (a.canPlayType && a.canPlayType("application/vnd.apple.mpegurl")) {
        a.src = rr.hls_url;
        a.play().catch(() => {});
        setListenState("live");
      } else {
        setListenState("error");
        setListenErr("Tu navegador no soporta HLS para audio");
        return false;
      }
      return true;
    } catch (e: any) {
      setListenState("error");
      setListenErr(e?.message || String(e));
      return false;
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [terminalId, channel]);

  // Si cambia el canal mientras escuchamos, cortamos y auto-reconectamos
  // al audio del canal nuevo. Si el canal nuevo no tiene audio, el estado
  // queda en "unavailable" con mensaje honesto.
  React.useEffect(() => {
    // No reiniciar un stream independiente durante la sesión JT1078 duplex.
    if (
      talkback !== "connecting" &&
      talkback !== "live" &&
      (listenState === "live" || listenState === "loading")
    ) {
      stopListen();
      // reintento diferido para que el DVR termine de publicar el audio
      // del canal nuevo (LKM tarda 2-5s en registrarlo).
      const t = setTimeout(() => {
        startListen();
      }, 2500);
      return () => clearTimeout(t);
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [channel]);

  // Cleanup al desmontar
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
      try {
        audioHlsRef.current?.destroy?.();
      } catch {
        /* noop */
      }
      // Talkback LKM-WS
      try {
        tbProcessorRef.current?.disconnect?.();
      } catch {
        /* noop */
      }
      try {
        tbSourceNodeRef.current?.disconnect?.();
      } catch {
        /* noop */
      }
      try {
        tbAudioCtxRef.current?.close?.();
      } catch {
        /* noop */
      }
      try {
        if (tbWsRef.current) {
          tbWsRef.current.onclose = null;
          tbWsRef.current.close();
        }
      } catch {
        /* noop */
      }
    };
  }, []);

  return (
    <View style={[styles.wrap, { paddingTop: insets.top }]}>
      {/* Top bar */}
      <View style={styles.topBar}>
        <TouchableOpacity onPress={onBack} style={styles.backBtn} testID="stream-back">
          <ArrowLeft size={20} color={colors.text.primary} />
          <Text style={styles.backTxt}>Volver</Text>
        </TouchableOpacity>
        <View style={{ flex: 1 }}>
          <Text style={styles.title} numberOfLines={1}>
            🎥 Video en vivo
          </Text>
          <Text style={styles.subtitle} numberOfLines={1}>
            {terminalId}
          </Text>
        </View>
      </View>

      <ScrollView contentContainerStyle={{ padding: spacing.md }}>
        {/* Player */}
        <View style={styles.playerBox}>
          {Platform.OS === "web" && (streamData?.flv_url || streamData?.hls_url) ? (
            React.createElement("video", {
              ref: videoRef,
              controls: true,
              autoPlay: true,
              muted: true,
              playsInline: true,
              style: { width: "100%", maxHeight: 520, backgroundColor: "#000" },
            })
          ) : starting ? (
            <View style={styles.center}>
              <ActivityIndicator color={colors.tactical.telemetry} />
              <Text style={styles.statusTxt}>{status || "Iniciando…"}</Text>
            </View>
          ) : (
            <View style={styles.center}>
              <Text style={styles.statusTxt}>
                {Platform.OS !== "web"
                  ? "Reproducción solo soportada en el panel web por ahora.\nHLS: " +
                    (streamData?.hls_url ?? "(no disponible)")
                  : "Esperando URL del stream…"}
              </Text>
            </View>
          )}
        </View>

        {/* Toggle calidad (Alta / Baja) + Selector canal (1-4) */}
        <View style={styles.qualityRow}>
          <Text style={styles.qualityLabel}>Calidad</Text>
          <TouchableOpacity
            onPress={() => setHiQuality(false)}
            disabled={starting || talkback === "connecting" || talkback === "live"}
            style={[styles.qualityPill, !hiQuality && styles.qualityPillActive]}
          >
            <Text style={[styles.qualityPillTxt, !hiQuality && styles.qualityPillTxtActive]}>
              Baja
            </Text>
          </TouchableOpacity>
          <TouchableOpacity
            onPress={() => setHiQuality(true)}
            disabled={starting || talkback === "connecting" || talkback === "live"}
            style={[styles.qualityPill, hiQuality && styles.qualityPillActive]}
          >
            <Text style={[styles.qualityPillTxt, hiQuality && styles.qualityPillTxtActive]}>
              Alta
            </Text>
          </TouchableOpacity>
        </View>
        <View style={styles.qualityRow}>
          <Text style={styles.qualityLabel}>Cámara</Text>
          {[1, 2, 3, 4].map((ch) => (
            <TouchableOpacity
              key={ch}
              onPress={() => changeChannel(ch)}
              disabled={starting || talkback === "connecting" || talkback === "live"}
              style={[
                styles.qualityPill,
                channel === ch && styles.qualityPillActive,
              ]}
              testID={`avs-ia-channel-${ch}`}
            >
              <Text
                style={[
                  styles.qualityPillTxt,
                  channel === ch && styles.qualityPillTxtActive,
                ]}
              >
                CH {ch}
              </Text>
            </TouchableOpacity>
          ))}
        </View>

        {/* Audio de la cámara — Escuchar (one-way) + Talkback (bidireccional) */}
        <View style={styles.listenCard}>
          <Text style={styles.talkTitle}>🎧 Audio de la cámara</Text>
          <Text style={styles.talkHelp}>
            Un solo botón mantiene simultáneamente el audio de la cámara hacia la PC y tu voz hacia el parlante del DVR.
          </Text>

          {/* Un solo control público. La recepción DVR → PC se inicia
              internamente junto con el micrófono PC → DVR; nunca se pide
              activar un segundo botón ni se deja un modo half-duplex visible. */}
          {listenState === "unavailable" && listenErr && (
            <Text style={styles.hintTxt}>Recepción DVR → PC: {listenErr}</Text>
          )}
          {listenState === "error" && listenErr && (
            <Text style={styles.errTxt}>Recepción DVR → PC: {listenErr}</Text>
          )}

          {Platform.OS === "web" && micDevices.length > 0 && React.createElement(
            "select",
            {
              value: selectedMicId,
              onChange: (event: any) => setSelectedMicId(String(event?.target?.value || "")),
              disabled: talkback === "connecting" || talkback === "live" || talkback === "stopping",
              "aria-label": "Micrófono para audio bidireccional",
              style: {
                width: "100%",
                minHeight: 38,
                marginBottom: 10,
                padding: "8px 10px",
                borderRadius: 8,
                border: "1px solid #526273",
                background: "#101d2b",
                color: "#fff",
                fontSize: 13,
              },
            },
            ...micDevices.map((device, index) => React.createElement(
              "option",
              { key: device.deviceId, value: device.deviceId },
              device.label || `Micrófono ${index + 1}`,
            )),
          )}
          {Platform.OS === "web" && micDevices.length === 0 && (
            <Text style={styles.hintTxt}>El navegador mostrará los micrófonos disponibles al conceder permiso de audio.</Text>
          )}
          {/* ÚNICO control de audio: full-duplex */}
          <TouchableOpacity
            onPress={() => talkback === "live" ? stopTalkback() : startTalkback()}
            disabled={Platform.OS !== "web" || talkback === "connecting" || talkback === "stopping"}
            style={[
              styles.listenBtn,
              {
                backgroundColor:
                  talkback === "live"
                    ? colors.tactical.panic
                    : talkback === "connecting" || talkback === "stopping"
                    ? colors.tactical.warning
                    : "#1a3a5c",
                opacity: Platform.OS !== "web" ? 0.5 : 1,
                flexDirection: "row",
                gap: 8,
              },
            ]}
            testID="talkback-btn"
          >
            <Mic size={16} color="#fff" />
            <Text style={styles.listenBtnTxt}>
              {talkback === "live"
                ? "🔴 Audio bidireccional activo — tocar para detener"
                : talkback === "connecting"
                ? "⏳ Conectando audio en ambos sentidos…"
                : talkback === "stopping"
                ? "⏳ Cerrando sesión en el DVR…"
                : "🎤 Activar audio bidireccional"}
            </Text>
          </TouchableOpacity>
          {talkbackErr && <Text style={styles.errTxt}>✗ Talkback: {talkbackErr}</Text>}
          {Platform.OS !== "web" && (
            <Text style={styles.hintTxt}>
              Audio bidireccional disponible solo en el panel web por ahora.
            </Text>
          )}

          {Platform.OS === "web" &&
            React.createElement("audio", {
              ref: audioRef,
              style: { display: "none" },
              playsInline: true,
            })}
        </View>

        {/* Status + URLs */}
        <View style={styles.statusCard}>
          <Text style={[styles.statusTxt, err && { color: colors.tactical.panic }]}>
            {err ?? status}
          </Text>
          {streamData?.queued && (
            <Text style={styles.hintTxt}>
              ⏳ El comando está en cola. Si la cámara no conecta en 30-60s, probablemente el DVR no
              está accesible desde el servidor TCP.
            </Text>
          )}
          {streamData?.hls_url && (
            <Text selectable style={styles.urlTxt}>
              {streamData.hls_url}
            </Text>
          )}
        </View>

        <TouchableOpacity onPress={startStream} style={styles.retryBtn}>
          <Text style={styles.retryTxt}>↻ Reintentar stream</Text>
        </TouchableOpacity>
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: {
    flex: 1,
    backgroundColor: colors.bg.charcoal,
  },
  topBar: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    gap: spacing.sm,
    borderBottomWidth: 1,
    borderBottomColor: colors.surface.border,
    backgroundColor: colors.surface.card,
  },
  backBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingVertical: 6,
    paddingHorizontal: 10,
  },
  backTxt: { color: colors.text.primary, fontSize: 13, fontWeight: "600" },
  title: { color: colors.tactical.telemetry, fontSize: 15, fontWeight: "700" },
  subtitle: { color: colors.text.muted, fontSize: 11 },
  playerBox: {
    backgroundColor: "#000",
    borderRadius: 10,
    overflow: "hidden",
    minHeight: 220,
  },
  center: { flex: 1, padding: spacing.lg, alignItems: "center", justifyContent: "center", gap: spacing.sm },
  qualityRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
    marginTop: spacing.md,
  },
  qualityLabel: {
    color: colors.text.muted,
    fontSize: 11,
    textTransform: "uppercase",
    letterSpacing: 0.5,
    marginRight: spacing.xs,
  },
  qualityPill: {
    paddingHorizontal: spacing.md,
    paddingVertical: 6,
    borderRadius: 999,
    borderWidth: 1,
    borderColor: colors.surface.border,
    backgroundColor: colors.surface.card,
  },
  qualityPillActive: {
    backgroundColor: colors.tactical.telemetry + "22",
    borderColor: colors.tactical.telemetry,
  },
  qualityPillTxt: { color: colors.text.secondary, fontSize: 12 },
  qualityPillTxtActive: { color: colors.tactical.telemetry, fontWeight: "700" },
  statusCard: {
    marginTop: spacing.md,
    backgroundColor: colors.surface.card,
    borderWidth: 1,
    borderColor: colors.surface.border,
    borderRadius: 10,
    padding: spacing.md,
  },
  statusTxt: { color: colors.text.secondary, fontSize: 13 },
  hintTxt: { color: colors.text.muted, fontSize: 11, marginTop: 6 },
  urlTxt: { color: colors.text.muted, fontSize: 10, marginTop: 6 },
  talkCard: {
    marginTop: spacing.md,
    backgroundColor: colors.surface.card,
    borderWidth: 1,
    borderColor: colors.surface.border,
    borderRadius: 10,
    padding: spacing.md,
  },
  talkTitle: { color: colors.text.primary, fontSize: 14, fontWeight: "700" },
  talkHelp: { color: colors.text.muted, fontSize: 12, marginTop: 4, marginBottom: spacing.sm },
  talkBtn: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
    paddingVertical: 14,
    paddingHorizontal: spacing.lg,
    borderRadius: 28,
  },
  talkBtnTxt: { color: "#fff", fontWeight: "700", fontSize: 14 },
  listenCard: {
    marginTop: spacing.md,
    backgroundColor: colors.surface.card,
    borderWidth: 1,
    borderColor: colors.surface.border,
    borderRadius: 10,
    padding: spacing.md,
  },
  listenBtn: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    paddingVertical: 12,
    paddingHorizontal: spacing.lg,
    borderRadius: 24,
    borderWidth: 1,
    borderColor: colors.surface.border,
  },
  listenBtnTxt: { color: "#fff", fontWeight: "700", fontSize: 14 },
  errTxt: { color: colors.tactical.panic, fontSize: 11, marginTop: spacing.sm },
  retryBtn: {
    marginTop: spacing.md,
    alignSelf: "center",
    paddingVertical: 8,
    paddingHorizontal: spacing.lg,
    borderRadius: 20,
    backgroundColor: colors.surface.elevated,
    borderWidth: 1,
    borderColor: colors.surface.border,
  },
  retryTxt: { color: colors.text.secondary, fontSize: 12, fontWeight: "600" },
});

// Compat: X icon import used but no longer required
export { X };
