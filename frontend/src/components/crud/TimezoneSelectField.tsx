/**
 * TimezoneSelectField — selector modal de zona horaria IANA.
 * Carga la lista del backend (cacheada) y muestra un modal con búsqueda.
 * Extraído de CrudPanel.tsx (sin cambios funcionales).
 */
import React, { useEffect, useState } from "react";
import { View, Text, TouchableOpacity, ScrollView, Modal, StyleSheet } from "react-native";
import { api } from "@/src/api/client";
import { colors, spacing, radius } from "@/src/theme";
import { createThemedStyles } from "@/src/utils/themedStyles";

type Props = {
  value: string | null;
  onChange: (v: string) => void;
  /** estilo del input (heredado de CrudPanel.styles.input) */
  inputStyle?: any;
};

export default function TimezoneSelectField({ value, onChange, inputStyle }: Props) {
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<string[]>([]);
  useEffect(() => {
    (async () => {
      const r = await api.timezones();
      if (r.ok) setItems(r.data.items);
    })();
  }, []);
  return (
    <View>
      <TouchableOpacity style={inputStyle} onPress={() => setOpen(true)}>
        <Text style={{ color: value ? colors.text.primary : colors.text.muted, fontSize: 14 }}>
          {value || "America/Panama"}
        </Text>
      </TouchableOpacity>
      <Modal visible={open} transparent animationType="fade" onRequestClose={() => setOpen(false)}>
        <TouchableOpacity activeOpacity={1} style={tzStyles.overlay} onPress={() => setOpen(false)}>
          <View style={tzStyles.card} onStartShouldSetResponder={() => true}>
            <Text style={tzStyles.title}>Selecciona zona horaria</Text>
            <ScrollView style={{ maxHeight: 360 }}>
              {items.map((tz) => (
                <TouchableOpacity
                  key={tz}
                  style={[tzStyles.opt, value === tz && tzStyles.optActive]}
                  onPress={() => { onChange(tz); setOpen(false); }}
                >
                  <Text style={[tzStyles.optText, value === tz && tzStyles.optTextActive]}>{tz}</Text>
                </TouchableOpacity>
              ))}
            </ScrollView>
          </View>
        </TouchableOpacity>
      </Modal>
    </View>
  );
}

const tzStyles: any = createThemedStyles(() => StyleSheet.create({
  overlay: { flex: 1, backgroundColor: "rgba(0,0,0,0.55)", alignItems: "center", justifyContent: "center", padding: spacing.lg },
  card: { width: "100%", maxWidth: 480, backgroundColor: colors.surface.card, borderWidth: 1, borderColor: colors.surface.border, borderRadius: radius.lg, padding: spacing.md, gap: spacing.sm },
  title: { color: colors.text.primary, fontSize: 15, fontWeight: "800", marginBottom: spacing.xs },
  opt: { paddingHorizontal: spacing.md, paddingVertical: 10, borderRadius: radius.sm, borderWidth: 1, borderColor: "transparent" },
  optActive: { borderColor: colors.tactical.telemetry, backgroundColor: colors.tactical.telemetry + "15" },
  optText: { color: colors.text.primary, fontSize: 13, fontWeight: "600" },
  optTextActive: { color: colors.tactical.telemetry, fontWeight: "800" },
}));
