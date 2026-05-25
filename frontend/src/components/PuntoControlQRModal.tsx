/**
 * Sentinel X — QR preview & print modal for a Punto de Control.
 * Displays the QR (SX:PC:<empresa>:<id>) plus identifying info, and on web
 * provides a "Imprimir" button that opens a clean A4-sized print page.
 */
import React, { useEffect, useState } from "react";
import {
  View,
  Text,
  Modal,
  TouchableOpacity,
  StyleSheet,
  Platform,
  ActivityIndicator,
  ScrollView,
} from "react-native";
import QRCode from "react-native-qrcode-svg";
import { X, Printer, Building2, MapPin } from "lucide-react-native";
import { api } from "@/src/api/client";
import { colors, spacing, radius } from "@/src/theme";
import { createThemedStyles } from "@/src/utils/themedStyles";

type Props = {
  visible: boolean;
  punto: any | null;          // the punto record (id, nombre, cliente_id, objetivo_id)
  clientes?: any[];           // refs to resolve cliente name
  objetivos?: any[];          // refs to resolve objetivo name
  empresa?: any;              // current tenant
  onClose: () => void;
};

export default function PuntoControlQRModal({ visible, punto, clientes, objetivos, empresa, onClose }: Props) {
  const [qrPayload, setQrPayload] = useState<string>("");
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!visible || !punto?.id) {
      setQrPayload("");
      return;
    }
    let cancel = false;
    setLoading(true);
    (async () => {
      const res = await api.get(`/puntos-control/${punto.id}/qr-payload`);
      if (!cancel) {
        setQrPayload(res?.ok ? (res.data?.qr_payload || "") : "");
        setLoading(false);
      }
    })();
    return () => {
      cancel = true;
    };
  }, [visible, punto?.id]);

  const cliente = (clientes || []).find((c) => c.id === punto?.cliente_id);
  const objetivo = (objetivos || []).find((o) => o.id === punto?.objetivo_id);

  const onPrint = () => {
    if (Platform.OS !== "web" || !qrPayload) return;
    // Build a clean printable HTML page using QRServer (free QR png service)
    // — wraps the QR in a single-page A4 layout with the identifying info.
    const empresaName = empresa?.nombre || "Sentinel X";
    const logo = empresa?.logo_url || "";
    const qrImgUrl = `https://api.qrserver.com/v1/create-qr-code/?size=600x600&data=${encodeURIComponent(qrPayload)}`;
    const html = `<!doctype html><html><head><meta charset="utf-8"><title>QR · ${escapeHtml(punto?.nombre || "")}</title>
      <style>
        @page { size: A4; margin: 18mm; }
        * { box-sizing: border-box; }
        body { font-family: -apple-system, system-ui, Segoe UI, Roboto, sans-serif; color: #111; margin: 0; padding: 0; }
        .wrap { display: flex; flex-direction: column; align-items: center; padding: 24px; }
        .hdr { display: flex; align-items: center; gap: 12px; width: 100%; border-bottom: 2px solid #111; padding-bottom: 12px; margin-bottom: 24px; }
        .hdr img { height: 56px; }
        .hdr h1 { margin: 0; font-size: 20px; letter-spacing: 1px; }
        .qr { padding: 24px; border: 2px solid #111; border-radius: 8px; background: #fff; }
        .qr img { width: 360px; height: 360px; display: block; }
        .info { margin-top: 24px; width: 100%; max-width: 560px; }
        .info h2 { font-size: 22px; margin: 0 0 8px; text-align: center; }
        .info p { font-size: 14px; margin: 4px 0; }
        .info dl { display: grid; grid-template-columns: 140px 1fr; gap: 6px 16px; margin-top: 16px; font-size: 13px; }
        .info dt { font-weight: 700; color: #444; text-transform: uppercase; letter-spacing: 0.5px; }
        .info dd { margin: 0; }
        .foot { margin-top: 28px; font-size: 11px; color: #666; text-align: center; }
        @media print { .noprint { display: none; } }
        .noprint { margin-top: 24px; }
        .noprint button { padding: 10px 18px; font-size: 14px; cursor: pointer; }
      </style></head>
      <body>
        <div class="wrap">
          <div class="hdr">
            ${logo ? `<img src="${escapeHtml(logo)}" />` : ""}
            <h1>${escapeHtml(empresaName.toUpperCase())} · PUNTO DE CONTROL</h1>
          </div>
          <div class="qr"><img src="${qrImgUrl}" alt="QR" /></div>
          <div class="info">
            <h2>${escapeHtml(punto?.nombre || "")}</h2>
            <dl>
              ${cliente?.nombre ? `<dt>Cliente</dt><dd>${escapeHtml(cliente.nombre)}</dd>` : ""}
              ${objetivo?.nombre ? `<dt>Objetivo</dt><dd>${escapeHtml(objetivo.nombre)}</dd>` : ""}
              ${punto?.ubicacion_referencia ? `<dt>Ubicación</dt><dd>${escapeHtml(punto.ubicacion_referencia)}</dd>` : ""}
              ${punto?.descripcion ? `<dt>Descripción</dt><dd>${escapeHtml(punto.descripcion)}</dd>` : ""}
            </dl>
          </div>
          <div class="foot">ID: ${escapeHtml(punto?.id || "")}<br/>Sentinel X · Sistema de Operaciones de Seguridad</div>
          <div class="noprint"><button onclick="window.print()">🖨️ Imprimir</button></div>
        </div>
        <script>setTimeout(() => window.print(), 600);</script>
      </body></html>`;
    const w = window.open("", "_blank");
    if (w) {
      w.document.open();
      w.document.write(html);
      w.document.close();
    }
  };

  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onClose}>
      <View style={styles.overlay}>
        <View style={styles.card}>
          <View style={styles.header}>
            <Text style={styles.title}>Código QR · {punto?.nombre || ""}</Text>
            <TouchableOpacity onPress={onClose} style={styles.closeBtn} testID="qr-modal-close">
              <X size={20} color={colors.text.muted} />
            </TouchableOpacity>
          </View>

          <ScrollView contentContainerStyle={{ alignItems: "center", padding: spacing.lg }}>
            {loading ? (
              <ActivityIndicator color={colors.tactical.telemetry} size="large" />
            ) : qrPayload ? (
              <>
                <View style={styles.qrBox}>
                  <QRCode value={qrPayload} size={240} backgroundColor="#FFFFFF" color="#000000" />
                </View>
                <Text style={styles.payload} numberOfLines={2}>
                  {qrPayload}
                </Text>

                <View style={styles.info}>
                  {cliente?.nombre ? (
                    <InfoRow icon={Building2} label="Cliente" value={cliente.nombre} />
                  ) : null}
                  {objetivo?.nombre ? (
                    <InfoRow icon={MapPin} label="Objetivo" value={objetivo.nombre} />
                  ) : null}
                  {punto?.ubicacion_referencia ? (
                    <InfoRow icon={MapPin} label="Ubicación" value={punto.ubicacion_referencia} />
                  ) : null}
                  {punto?.descripcion ? (
                    <InfoRow icon={MapPin} label="Descripción" value={punto.descripcion} />
                  ) : null}
                </View>

                {Platform.OS === "web" ? (
                  <TouchableOpacity onPress={onPrint} style={styles.printBtn} testID="qr-modal-print">
                    <Printer size={18} color={colors.bg.obsidian} />
                    <Text style={styles.printBtnText}>Imprimir / Descargar PDF</Text>
                  </TouchableOpacity>
                ) : (
                  <Text style={styles.hint}>
                    Imprime este QR desde la versión web del panel para colocarlo físicamente.
                  </Text>
                )}
              </>
            ) : (
              <Text style={styles.hint}>No se pudo generar el QR.</Text>
            )}
          </ScrollView>
        </View>
      </View>
    </Modal>
  );
}

function InfoRow({ icon: Icon, label, value }: { icon: any; label: string; value: string }) {
  return (
    <View style={styles.infoRow}>
      <Icon size={14} color={colors.text.muted} />
      <Text style={styles.infoLabel}>{label}:</Text>
      <Text style={styles.infoValue} numberOfLines={2}>{value}</Text>
    </View>
  );
}

function escapeHtml(s: string): string {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const styles: any = createThemedStyles(() => StyleSheet.create({
  overlay: {
    flex: 1,
    backgroundColor: "rgba(0,0,0,0.65)",
    justifyContent: "center",
    alignItems: "center",
    padding: spacing.lg,
  },
  card: {
    width: "100%",
    maxWidth: 480,
    maxHeight: "90%",
    backgroundColor: colors.surface.card,
    borderRadius: radius.lg,
    borderWidth: 1,
    borderColor: colors.surface.border,
    overflow: "hidden",
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
    borderBottomWidth: 1,
    borderBottomColor: colors.surface.border,
  },
  title: { color: colors.text.primary, fontSize: 15, fontWeight: "700", flex: 1 },
  closeBtn: { padding: spacing.xs },
  qrBox: {
    backgroundColor: "#FFFFFF",
    padding: spacing.lg,
    borderRadius: radius.md,
  },
  payload: {
    color: colors.text.muted,
    fontSize: 11,
    fontFamily: Platform.select({ ios: "Menlo", android: "monospace", web: "monospace" }),
    marginTop: spacing.sm,
    textAlign: "center",
    paddingHorizontal: spacing.md,
  },
  info: {
    marginTop: spacing.lg,
    width: "100%",
    gap: spacing.xs,
  },
  infoRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.xs,
    paddingVertical: 2,
  },
  infoLabel: {
    color: colors.text.muted,
    fontSize: 12,
    fontWeight: "700",
  },
  infoValue: {
    color: colors.text.primary,
    fontSize: 13,
    flex: 1,
  },
  printBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
    backgroundColor: colors.tactical.telemetry,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
    borderRadius: radius.md,
    marginTop: spacing.lg,
  },
  printBtnText: { color: colors.bg.obsidian, fontSize: 14, fontWeight: "700", letterSpacing: 0.5 },
  hint: { color: colors.text.muted, fontSize: 12, textAlign: "center", marginTop: spacing.lg },
}));
