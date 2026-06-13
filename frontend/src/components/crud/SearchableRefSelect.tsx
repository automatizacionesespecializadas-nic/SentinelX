/**
 * SearchableRefSelect — dropdown buscable para campos "ref"
 * (clientes, cargos, empleados, objetivos, etc.).
 *
 * - Modal con input de búsqueda en vivo
 * - Filtra opciones por label y por código (codigo_empleado | codigo | ruc)
 * - Mantiene la selección actual visible incluso si está deshabilitada
 * - Cross-platform (RN + react-native-web)
 *
 * Extraído de CrudPanel.tsx sin alterar la lógica funcional.
 */
import React, { useMemo, useState } from "react";
import {
  View, Text, TextInput, TouchableOpacity, Pressable,
  StyleSheet, ScrollView, Modal, Platform,
} from "react-native";
import { ChevronDown, Search, Check, X } from "lucide-react-native";
import { colors, spacing, radius } from "@/src/theme";
import { createThemedStyles } from "@/src/utils/themedStyles";

type Props = {
  value: any;
  options: any[];
  labelKey: string;
  placeholder?: string;
  testID?: string;
  onChange: (v: any) => void;
};

export default function SearchableRefSelect({
  value, options, labelKey, placeholder, testID, onChange,
}: Props) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");

  const selected = useMemo(
    () => options.find((o) => o.id === value),
    [options, value],
  );

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return options
      .filter((o) => {
        if (o.id === value) return true;
        if (o.habilitado === false || o.is_active === false) return false;
        if (!q) return true;
        const label = String(o[labelKey] ?? "").toLowerCase();
        const codigo = String(o.codigo_empleado ?? o.codigo ?? o.ruc ?? "").toLowerCase();
        return label.includes(q) || codigo.includes(q);
      })
      .sort((a, b) => {
        if (a.id === value) return -1;
        if (b.id === value) return 1;
        return String(a[labelKey] ?? "").localeCompare(String(b[labelKey] ?? ""));
      });
  }, [options, query, labelKey, value]);

  const openModal = () => { setQuery(""); setOpen(true); };

  return (
    <View>
      <TouchableOpacity
        style={refSelectStyles.trigger}
        onPress={openModal}
        testID={testID}
        activeOpacity={0.7}
      >
        <Text
          style={[refSelectStyles.triggerText, !selected && refSelectStyles.triggerPlaceholder]}
          numberOfLines={1}
        >
          {selected ? selected[labelKey] : placeholder || "Seleccionar…"}
        </Text>
        <ChevronDown size={16} color={colors.text.muted} />
      </TouchableOpacity>

      <Modal
        visible={open}
        transparent
        animationType="fade"
        onRequestClose={() => setOpen(false)}
      >
        <View style={refSelectStyles.overlay}>
          {/* Backdrop separado del card para que clicks dentro no cierren el modal en RNW. */}
          <Pressable style={StyleSheet.absoluteFill} onPress={() => setOpen(false)} />
          <View style={refSelectStyles.card}>
            <View style={refSelectStyles.searchRow}>
              <Search size={16} color={colors.text.muted} />
              <TextInput
                style={refSelectStyles.searchInput}
                value={query}
                onChangeText={setQuery}
                placeholder={placeholder || "Buscar…"}
                placeholderTextColor={colors.text.muted}
                autoFocus
                testID={`${testID}-search`}
              />
              {query.length > 0 && (
                <TouchableOpacity onPress={() => setQuery("")} hitSlop={8}>
                  <X size={16} color={colors.text.muted} />
                </TouchableOpacity>
              )}
            </View>

            <Text style={refSelectStyles.count}>
              {filtered.length} {filtered.length === 1 ? "resultado" : "resultados"}
            </Text>

            <ScrollView style={{ maxHeight: 320 }} keyboardShouldPersistTaps="handled">
              <TouchableOpacity
                style={[refSelectStyles.opt, !value && refSelectStyles.optActive]}
                onPress={() => { onChange(""); setOpen(false); }}
              >
                <Text style={refSelectStyles.optDim}>— Sin selección —</Text>
                {!value && <Check size={16} color={colors.tactical.telemetry} />}
              </TouchableOpacity>

              {filtered.length === 0 ? (
                <Text style={refSelectStyles.empty}>Sin coincidencias</Text>
              ) : (
                filtered.map((opt) => {
                  const isSelected = opt.id === value;
                  const disabled = opt.habilitado === false || opt.is_active === false;
                  return (
                    <TouchableOpacity
                      key={opt.id}
                      style={[refSelectStyles.opt, isSelected && refSelectStyles.optActive]}
                      onPress={() => { onChange(opt.id); setOpen(false); }}
                      testID={`${testID}-opt-${opt.id}`}
                    >
                      <View style={{ flex: 1 }}>
                        <Text
                          style={[
                            refSelectStyles.optText,
                            isSelected && refSelectStyles.optTextActive,
                            disabled && { color: colors.text.muted },
                          ]}
                          numberOfLines={1}
                        >
                          {opt[labelKey]}{disabled ? "  (deshabilitado)" : ""}
                        </Text>
                        {(opt.codigo_empleado || opt.codigo || opt.ruc) && (
                          <Text style={refSelectStyles.optMeta} numberOfLines={1}>
                            {opt.codigo_empleado || opt.codigo || opt.ruc}
                          </Text>
                        )}
                      </View>
                      {isSelected && <Check size={16} color={colors.tactical.telemetry} />}
                    </TouchableOpacity>
                  );
                })
              )}
            </ScrollView>
          </View>
        </View>
      </Modal>
    </View>
  );
}

const refSelectStyles: any = createThemedStyles(() => StyleSheet.create({
  trigger: {
    flexDirection: "row", alignItems: "center",
    backgroundColor: colors.bg.obsidian,
    borderWidth: 1, borderColor: colors.surface.border,
    borderRadius: radius.sm,
    paddingHorizontal: spacing.sm, paddingVertical: spacing.sm,
    minHeight: 40, gap: spacing.xs,
  },
  triggerText: { flex: 1, color: colors.text.primary, fontSize: 14 },
  triggerPlaceholder: { color: colors.text.muted },
  overlay: {
    flex: 1, backgroundColor: "rgba(0,0,0,0.55)",
    alignItems: "center", justifyContent: "center", padding: spacing.lg,
  },
  card: {
    width: "100%", maxWidth: 480, backgroundColor: colors.surface.card,
    borderWidth: 1, borderColor: colors.surface.border,
    borderRadius: radius.lg, padding: spacing.md, gap: spacing.sm,
  },
  searchRow: {
    flexDirection: "row", alignItems: "center", gap: spacing.sm,
    backgroundColor: colors.bg.obsidian,
    borderWidth: 1, borderColor: colors.surface.border,
    borderRadius: radius.sm, paddingHorizontal: spacing.sm, paddingVertical: 4,
  },
  searchInput: {
    flex: 1, color: colors.text.primary, fontSize: 14, paddingVertical: spacing.sm,
    ...(Platform.OS === "web" ? ({ outlineStyle: "none" } as any) : {}),
  },
  count: { color: colors.text.muted, fontSize: 11, letterSpacing: 0.5, paddingHorizontal: spacing.xs },
  opt: {
    flexDirection: "row", alignItems: "center", gap: spacing.sm,
    paddingHorizontal: spacing.md, paddingVertical: 10,
    borderRadius: radius.sm, borderWidth: 1, borderColor: "transparent",
  },
  optActive: { borderColor: colors.tactical.telemetry, backgroundColor: colors.tactical.telemetry + "15" },
  optText: { color: colors.text.primary, fontSize: 13, fontWeight: "600" },
  optTextActive: { color: colors.tactical.telemetry, fontWeight: "800" },
  optDim: { flex: 1, color: colors.text.muted, fontSize: 13, fontStyle: "italic" },
  optMeta: { color: colors.text.muted, fontSize: 11, marginTop: 2 },
  empty: { color: colors.text.muted, textAlign: "center", paddingVertical: spacing.lg, fontStyle: "italic" },
}));
