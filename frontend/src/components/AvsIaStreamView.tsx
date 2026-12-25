import React, { useState, useCallback, useEffect } from "react";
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
    video_codec?: string | null;
  } | null>(null);
  const [starting, setStarting] = useState(false);
  const [sessionExpired, setSessionExpired] = useState(false);
  const [sessionWarning, setSessionWarning] = useState(false);
  const [status, setStatus] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [talkback, setTalkback] = useState<"idle" | "connecting" | "stopping" | "live" | "error">("idle");
  const [talkbackErr, setTalkbackErr] = useState<string | null>(null);
  const talkbackStateRef = React.useRef(talkback);
  talkbackStateRef.current = talkback;
  const videoRef = React.useRef<any>(null);
  const hlsRef = React.useRef<any>(null);
  const flvRef = React.useRef<any>(null);
  const jessibucaRef = React.useRef<any>(null);
  const jessibucaContainerRef = React.useRef<any>(null);
  const [jessibucaFallback, setJessibucaFallback] = useState(false);
  const pcRef = React.useRef<any>(null);
  const micStreamRef = React.useRef<any>(null);
  // Refs específicos del talkback LKM-WS (PCM16 8k mono):
  const tbWsRef = React.useRef<any>(null);
  const tbAudioCtxRef = React.useRef<any>(null);
  const tbProcessorRef = React.useRef<any>(null);
  const tbSourceNodeRef = React.useRef<any>(null);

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

  useEffect(() => {
    setJessibucaFallback(false);
  }, [streamData?.stream_id]);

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
  const [availableChannels, setAvailableChannels] = useState<number[]>([1, 2, 3, 4]);
  const [isN9Pro, setIsN9Pro] = useState(false);
  const isN9ProRef = React.useRef(false);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const result: any = await apiGet(
          "/api/avs-ia/stream/channels?terminal_id=" + encodeURIComponent(terminalId),
        );
        const channels = Array.isArray(result?.channels)
          ? result.channels.map((value: unknown) => Number(value))
              .filter((value: number) => Number.isInteger(value) && value >= 1 && value <= 64)
          : [];
        if (!cancelled) {
          const detectedN9 = result?.is_n9 === true || String(result?.model || "").toUpperCase().includes("N9");
          isN9ProRef.current = detectedN9;
          setIsN9Pro(detectedN9);
        }
        if (!cancelled && channels.length) {
          setAvailableChannels(channels);
          if (!channels.includes(channel)) setChannel(channels[0]);
        }
      } catch {
        // Fallback deliberado: conserva el selector existente para Streamax
        // si el endpoint de capacidades no está disponible.
      }
    })();
    return () => { cancelled = true; };
  }, [terminalId]);


  // Handler de cambio de canal: limpia el player INMEDIATAMENTE para
  // que no quede mostrando el canal viejo mientras el DVR cambia y
  // LKM republica. Sin esto, el usuario veía la misma imagen porque
  // el <video> seguía reproduciendo el m3u8 del canal anterior.
  const changeChannel = useCallback((ch: number) => {
    if (sessionExpired || ch === channel || starting || talkback === "connecting" || talkback === "stopping" || talkback === "live") return;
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
  }, [channel, starting, talkback, sessionExpired]);

  const startStream = useCallback(async () => {
    if (sessionExpired || startInFlightRef.current) return;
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

      // Consultar inmediatamente si 0x9102 ya liberó la fuente anterior.
      // Los intervalos progresivos detectan antes la liberación sin esperar 1.5 s fijos.
      let previousSourceGone = false;
      const releasePollDelays = [200, 300, 400, 500, 750, 750, 750, 750];
      for (let i = 0; i < releasePollDelays.length; i++) {
        try {
          const previous: any = await apiGet(
            `/api/avs-ia/stream/resolve/${encodeURIComponent(terminalId)}?channel=${prevChannel}`,
          );
          if (!previous?.found) {
            previousSourceGone = true;
            break;
          }
        } catch {
          // Sin respuesta del resolver no podemos asegurar que la fuente vieja se liberó.
          previousSourceGone = false;
          break;
        }
        setStatus(`Esperando liberar CH${prevChannel}… (${i + 1}/16)`);
        await new Promise((res) => setTimeout(res, releasePollDelays[i] ?? 1000));
      }
      // LKM puede conservar temporalmente el registro JT1078 aunque el
      // DVR ya haya recibido 0x9102. No convertir esa retención en un bloqueo:
      // el siguiente resolve sigue exigiendo el canal solicitado y nunca
      // debe aceptar el canal anterior como sustituto.
      if (!previousSourceGone) {
        setStatus(
          `LKM aún conserva el registro anterior CH${prevChannel}; se continúa con la nueva solicitud CH${channel} y se validará estrictamente ese canal.`,
        );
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

      // Pollear /stream/resolve hasta 20s. Si encontramos el stream real,
      // actualizamos la URL para que apunte al stream que LKM le dio.
      // IMPORTANTE: pasamos ?channel=N para que el resolver prefiera el
      // stream del canal pedido. Sin esto, si LKM aún tiene vivo el
      // stream del canal anterior, el resolver devolvería ese y
      // veríamos el mismo video que antes.
      let found = false;
      for (let i = 0; i < 45; i++) {
        // Sondeo adaptativo: más frecuente al inicio para tomar el primer
        // publish apenas LKM lo registra, sin aumentar la carga durante esperas largas.
        if (i > 0) {
          // Perfil de baja latencia exclusivo del N9 Pro: detectar la
          // publicación JT1078 con sondeos más cortos. Streamax conserva
          // exactamente sus intervalos originales.
          const pollDelay = isN9ProRef.current
            ? (i <= 24 ? 180 : i <= 40 ? 350 : 800)
            : (i <= 8 ? 300 : i <= 18 ? 600 : 1000);
          await new Promise((res) => setTimeout(res, pollDelay));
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
              video_codec: (rr?.chosen_tracks || []).find((track: string) => ["H264", "H265", "AVC", "HEVC"].includes(String(track).toUpperCase())) ?? null,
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
              video_codec: (rr?.chosen_tracks || []).find((track: string) => ["H264", "H265", "AVC", "HEVC"].includes(String(track).toUpperCase())) ?? null,
            }));
            const sp = String(rr?.chosen_stream_path || "");
            setStatus(`🎯 Stream encontrado: ${sp} (${rr?.matched_by}). Cargando reproductor HLS…`);
            found = true;
            break;
          }
          setStatus(`Esperando que el DVR publique en LKM… (${i + 1}/45s)`);
        } catch {
          // Reintentar silenciosamente
        }
      }
      if (!found) {
        setStatus(
          "⚠️ El DVR no publicó stream listo en LKM en 45s. Verificá el diagnóstico 🎥 Diag video del panel.",
        );
      }
    } catch (e: any) {
      setErr(e?.message || String(e));
      setStatus("");
    } finally {
      setStarting(false);
      startInFlightRef.current = false;
    }
  }, [terminalId, hiQuality, channel, sessionExpired]);

  // Arranca el stream automáticamente al entrar a la página
  React.useEffect(() => {
    startStream();
  }, [startStream]);

  // La revisión en vivo tiene una duración máxima de 5 minutos por sesión.
  // A los 4:30 se avisa; a los 5:00 se cierran audio, talkback y video.
  React.useEffect(() => {
    const warningTimer = setTimeout(() => setSessionWarning(true), 4 * 60 * 1000 + 30 * 1000);
    const expiryTimer = setTimeout(async () => {
      setSessionExpired(true);
      setSessionWarning(false);
      setStatus("Sesión finalizada: la revisión en vivo alcanzó el límite máximo de 5 minutos.");
      setStreamData(null);
      try { hlsRef.current?.destroy?.(); } catch { /* noop */ }
      hlsRef.current = null;
      try { flvRef.current?.destroy?.(); } catch { /* noop */ }
      flvRef.current = null;
      stopListen();
      const activeTalkback = talkbackStateRef.current;
      if (activeTalkback === "live" || activeTalkback === "connecting" || activeTalkback === "error") {
        setTalkback("stopping");
        await _cleanupTalkback();
        try {
          await apiPost("/api/avs-ia/talkback/stop", { terminal_id: terminalId, channel: 2 });
          setTalkback("idle");
        } catch (e: any) {
          setTalkback("error");
          setTalkbackErr(e?.message || "No se pudo confirmar el cierre del talkback.");
        }
      }
      const activeChannel = lastSentChannelRef.current;
      if (activeChannel !== null) {
        try {
          await apiPost("/api/avs-ia/stream/stop", {
            terminal_id: terminalId,
            channel: activeChannel,
            data_type: 0,
            stream_type: lastSentQualityRef.current ? 0 : 1,
          });
        } catch (e: any) {
          setErr(`La sesión terminó, pero no se pudo confirmar el cierre del video: ${e?.message || "error"}`);
        }
        lastSentChannelRef.current = null;
        lastSentQualityRef.current = null;
      }
    }, 5 * 60 * 1000);
    return () => { clearTimeout(warningTimer); clearTimeout(expiryTimer); };
  }, []);

  // HTTP-FLV primero para video en vivo; HLS queda como respaldo.
  React.useEffect(() => {
    if (Platform.OS !== "web" || (!streamData?.flv_url && !streamData?.hls_url)) return;
    let cancelled = false;
    let retryTimer: any = null;
    let watchdog: any = null;
    let mediaRetries = 0;
    let hlsFallbackStarted = false;
    let flvPlaying = false;
    let jessibucaPlaying = false;
    let jessibucaFallbackStarted = false;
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
    // Si el elemento de video entra en error mientras FLV/MSE está activo,
    // detener FLV inmediatamente. Dejarlo vivo provoca nuevos appendBuffer
    // contra un MediaElement que ya tiene error y degrada la reproducción.
    video.onerror = () => {
      if (cancelled) return;
      const mediaError = video.error;
      const errorDetail = mediaError
        ? `MediaError code=${mediaError.code}${mediaError.message ? `: ${mediaError.message}` : ""}`
        : "error nativo del elemento de video";
      if (activeTransport === "flv") {
        fallbackToHls(errorDetail);
        return;
      }
      setStatus(`⚠️ Error del reproductor HLS (${errorDetail})`);
    };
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
        const existing = w.document.querySelector('script[data-sentinelx-hlsjs="1"]');
        if (existing?.dataset?.loaded === "1") {
          tryPlayHls(attempt);
          return;
        }
        const sc = existing || w.document.createElement("script");
        if (!existing) {
          sc.src = "https://cdn.jsdelivr.net/npm/hls.js@1.7.5/dist/hls.min.js";
          sc.dataset.sentinelxHlsjs = "1";
        }
        sc.onload = () => { sc.dataset.loaded = "1"; tryPlayHls(attempt); };
        sc.onerror = () => {
          if (canNative) playNative();
          else setErr("No se pudo cargar hls.js como respaldo");
        };
        if (!existing) w.document.head.appendChild(sc);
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
        // H.265/N9 Pro uses standard HLS with ~2-second TS segments (not LL-HLS).
        // Keep a segment-aligned live target and let hls.js catch up smoothly;
        // never seek the video element repeatedly, which causes repeated/frozen frames.
        const isH265Live = ["H265", "HEVC"].includes(
          String(streamData?.video_codec || "").toUpperCase(),
        );
        const hls = new w.Hls(isH265Live ? {
          liveSyncDuration: 1,
          liveMaxLatencyDuration: 3,
          maxBufferLength: 2,
          maxMaxBufferLength: 3,
          maxLiveSyncPlaybackRate: 1.25,
          maxBufferHole: 0.2,
          maxFragLookUpTolerance: 0.1,
          startFragPrefetch: true,
          lowLatencyMode: false,
          backBufferLength: 0,
        } : {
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

    const fallbackJessibucaToHls = (reason: string) => {
      if (cancelled || jessibucaFallbackStarted) return;
      jessibucaFallbackStarted = true;
      if (watchdog) clearTimeout(watchdog);
      const player = jessibucaRef.current;
      jessibucaRef.current = null;
      try { void player?.destroy?.(); } catch { /* noop */ }
      setStatus(`WS-FLV N9 no disponible (${reason}); activando respaldo HLS…`);
      setJessibucaFallback(true);
    };

    const startJessibuca = async () => {
      const container = jessibucaContainerRef.current;
      if (!flvUrl || !container) {
        fallbackJessibucaToHls(!flvUrl ? "sin URL FLV" : "contenedor no disponible");
        return;
      }
      setStatus("Conectando WS-FLV H.265 · búfer objetivo 250 ms…");
      try {
        if (typeof w.Jessibuca !== "function") {
          await new Promise<void>((resolve, reject) => {
            const existing = w.document.querySelector('script[data-sentinelx-jessibuca="1"]');
            if (existing?.dataset?.loaded === "1" && typeof w.Jessibuca === "function") {
              resolve();
              return;
            }
            const script = existing || w.document.createElement("script");
            if (!existing) {
              script.src = "/jessibuca/jessibuca.js";
              script.dataset.sentinelxJessibuca = "1";
            }
            script.onload = () => {
              script.dataset.loaded = "1";
              typeof w.Jessibuca === "function"
                ? resolve()
                : reject(new Error("Jessibuca no expuso su constructor"));
            };
            script.onerror = () => reject(new Error("No se pudo cargar Jessibuca"));
            if (!existing) w.document.head.appendChild(script);
            else {
              script.addEventListener("load", () => {
                typeof w.Jessibuca === "function"
                  ? resolve()
                  : reject(new Error("Jessibuca no expuso su constructor"));
              }, { once: true });
              script.addEventListener("error", () => reject(new Error("No se pudo cargar Jessibuca")), { once: true });
            }
          });
        }
        if (cancelled) return;
        if (typeof w.Jessibuca !== "function") throw new Error("Constructor Jessibuca no disponible");
        const player = new w.Jessibuca({
          container,
          decoder: "/jessibuca/decoder.js",
          videoBuffer: 0.15,
          videoBufferDelay: 0.1,
          hasAudio: false,
          isResize: true,
          useMSE: false,
          useWCS: false,
          autoWasm: true,
          timeout: 10,
          heartTimeout: 8,
          heartTimeoutReplay: false,
          loadingTimeout: 10,
          loadingTimeoutReplay: false,
          controlAutoHide: true,
          debug: false,
          operateBtns: { fullscreen: false, screenshot: false, play: false, audio: false, record: false },
        });
        jessibucaRef.current = player;
        player.on("start", () => {
          jessibucaPlaying = true;
          if (watchdog) clearTimeout(watchdog);
          setStatus("🔴 N9 en vivo · WS-FLV H.265 · búfer 250 ms");
        });
        player.on("error", (error: any) => {
          fallbackJessibucaToHls(String(error || "error de decodificación/transporte"));
        });
        player.on("timeout", (type: any) => {
          fallbackJessibucaToHls(String(type || "timeout"));
        });
        const wsUrl = flvUrl.replace(/^https:/i, "wss:").replace(/^http:/i, "ws:");
        watchdog = setTimeout(() => {
          if (!cancelled && !jessibucaPlaying) fallbackJessibucaToHls("sin primer fotograma en 15s");
        }, 15000);
        await player.play(wsUrl);
      } catch (e: any) {
        fallbackJessibucaToHls(e?.message || String(e));
      }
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
    const videoCodec = String(streamData?.video_codec || "").toUpperCase();
    if (isN9Pro && (videoCodec === "H265" || videoCodec === "HEVC") && !jessibucaFallback) {
      startJessibuca();
    } else if (videoCodec === "H265" || videoCodec === "HEVC") {
      setStatus("Códec H.265 detectado · iniciando HLS de respaldo…");
      tryPlayHls(1);
    } else if (flvUrl) {
      startFlv();
    } else {
      tryPlayHls(1);
    }

    return () => {
      cancelled = true;
      if (retryTimer) clearTimeout(retryTimer);
      if (watchdog) clearTimeout(watchdog);
      try { hlsRef.current?.destroy?.(); } catch { /* noop */ }
      hlsRef.current = null;
      try { flvRef.current?.destroy?.(); } catch { /* noop */ }
      flvRef.current = null;
      const jessibuca = jessibucaRef.current;
      jessibucaRef.current = null;
      try { void jessibuca?.destroy?.(); } catch { /* noop */ }
      video.removeEventListener("progress", catchUpToLive);
      video.removeEventListener("loadeddata", catchUpToLive);
      video.removeEventListener("canplay", catchUpToLive);
      video.removeEventListener("timeupdate", catchUpToLive);
      if (hlsCatchUpHandler) video.removeEventListener("timeupdate", hlsCatchUpHandler);
      video.onplaying = null;
      video.onwaiting = null;
      video.onstalled = null;
      video.onerror = null;
    };
  }, [streamData?.flv_url, streamData?.hls_url, streamData?.video_codec, isN9Pro, jessibucaFallback]);

  // Precargar HLS.js mientras el N9 espera su primer publish JT1078.
  // Evita sumar la descarga del reproductor después de encontrar el stream.
  // No se ejecuta para Streamax ni modifica su arranque.
  useEffect(() => {
    if (!isN9Pro || Platform.OS !== "web") return;
    const w = window as any;
    if (w.Hls || w.document.querySelector('script[data-sentinelx-hlsjs="1"]')) return;
    const script = w.document.createElement("script");
    script.src = "https://cdn.jsdelivr.net/npm/hls.js@1.7.5/dist/hls.min.js";
    script.dataset.sentinelxHlsjs = "1";
    script.onload = () => { script.dataset.loaded = "1"; };
    script.onerror = () => { script.dataset.failed = "1"; };
    w.document.head.appendChild(script);
  }, [isN9Pro]);

  // ── Talkback LKM-WS ─────────────────────────────────────────────
  // Flujo: getUserMedia → AudioContext/AudioWorklet → downsample a
  // 8000 Hz mono → PCM16 LE → WebSocket binario → LKM/JT1078.
  // AudioWorklet ejecuta el DSP fuera del hilo principal y sustituye
  // ScriptProcessorNode (API obsoleta), manteniendo paquetes de ~2048
  // frames de entrada para no multiplicar mensajes WebSocket.
  const startTalkback = async () => {
    if (sessionExpired) return;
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
        channel: 2,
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
        listenState === "live" ? Promise.resolve(true) : startListen(false);

      // 2) Capturar micrófono con AGC/NS/EC activos: evita feedback
      //    cuando el operador también está escuchando a la cámara.
      const w = window as any;
      const stream = await w.navigator.mediaDevices.getUserMedia({
        audio: {
          // En full-duplex el audio del DVR sale por los parlantes del PC.
          // EC/NS/AGC pueden cancelar o suprimir la voz del operador como
          // si fuera eco/ruido. El procesamiento de voz se deja al DVR.
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
          channelCount: 1,
        },
        video: false,
      });
      micStreamRef.current = stream;
      const micTrack = stream.getAudioTracks?.()[0];
      const micSettings = micTrack?.getSettings?.() || {};
      console.info("[talkback-diag] mic track", {
        readyState: micTrack?.readyState,
        enabled: micTrack?.enabled,
        muted: micTrack?.muted,
        sampleRate: micSettings.sampleRate,
        channelCount: micSettings.channelCount,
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

      // Confirmar que ambos sentidos ya están activos antes de marcar LIVE.
      const receiveReady = await receiveReadyPromise;
      if (!receiveReady) {
        throw new Error("No se pudo establecer el retorno DVR → PC. La transmisión PC → DVR se canceló para no dejar una sesión incompleta.");
      }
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
        channel: 2,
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

  const startListen = useCallback(async (requestStream = true): Promise<boolean> => {
    if (sessionExpired) return false;
    if (Platform.OS !== "web") {
      setListenErr("Escuchar solo soportado en el panel web por ahora");
      setListenState("error");
      return false;
    }
    listenAbortRef.current = false;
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
            channel,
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
          `/api/avs-ia/stream/audio/${encodeURIComponent(terminalId)}?channel=${channel}`,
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
          new Promise<boolean>((resolve) => { readyTimer = setTimeout(() => resolve(false), 12000); }),
        ]);
        clearTimeout(readyTimer);
        if (!ready) {
          pcmaHandleRef.current?.stop?.();
          pcmaHandleRef.current = null;
          setListenState("error");
          setListenErr("LKM no entregó muestras PCMA reproducibles en 12 segundos.");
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
  }, [terminalId, channel, sessionExpired]);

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
        {sessionWarning && !sessionExpired && (
          <View style={styles.statusCard}>
            <Text style={styles.hintTxt}>La revisión en vivo finalizará en 30 segundos.</Text>
          </View>
        )}
        {sessionExpired && (
          <View style={styles.statusCard}>
            <Text style={styles.talkTitle}>Sesión finalizada</Text>
            <Text style={styles.statusTxt}>La revisión en vivo alcanzó el límite máximo de 5 minutos. Para continuar, inicia una nueva sesión.</Text>
          </View>
        )}
        {/* Player */}
        <View style={styles.playerBox}>
          {Platform.OS === "web" && (streamData?.flv_url || streamData?.hls_url) ? (
            <View style={{ width: "100%", height: 260, backgroundColor: "#000" }}>
              {isN9Pro && ["H265", "HEVC"].includes(String(streamData?.video_codec || "").toUpperCase()) && !jessibucaFallback
                ? React.createElement("div", {
                    ref: jessibucaContainerRef,
                    style: { width: "100%", height: "100%", backgroundColor: "#000", overflow: "hidden" },
                  })
                : null}
              {React.createElement("video", {
                ref: videoRef,
                // Mantener el video nativo para Streamax y como respaldo HLS del N9.
                controls: false,
                autoPlay: true,
                muted: true,
                playsInline: true,
                onDoubleClick: () => {
                  const video = videoRef.current;
                  if (video?.requestFullscreen) video.requestFullscreen().catch(() => {});
                },
                style: {
                  width: "100%",
                  maxHeight: 520,
                  height: "100%",
                  backgroundColor: "#000",
                  cursor: "pointer",
                  display: isN9Pro && ["H265", "HEVC"].includes(String(streamData?.video_codec || "").toUpperCase()) && !jessibucaFallback ? "none" : "block",
                },
              })}
            </View>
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
          {availableChannels.map((ch) => (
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

          {/* ÚNICO control de audio: full-duplex */}
          <TouchableOpacity
            onPress={() => talkback === "live" ? stopTalkback() : startTalkback()}
            disabled={sessionExpired || Platform.OS !== "web" || talkback === "connecting" || talkback === "stopping"}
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

        <TouchableOpacity onPress={startStream} disabled={sessionExpired} style={styles.retryBtn}>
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
