/**
 * SectionHeader / Empty / Disabled — mínimos compartidos del GuardScreen.
 */
import React from "react";
import { View, Text, TouchableOpacity } from "react-native";
import { Plus } from "lucide-react-native";
import { colors } from "@/src/theme";
import { guardStyles as styles } from "./shared";

export default function SectionHeader({ title, onAdd, disabled, iconAdd, addLabel }: any) {
  const Icon = iconAdd || Plus;
  return (
    <View style={styles.sectionHeader}>
      <Text style={styles.sectionTitle}>{title}</Text>
      {onAdd ? (
        <TouchableOpacity
          onPress={onAdd}
          disabled={disabled}
          style={[styles.addBtn, disabled && { opacity: 0.4 }]}
          testID="section-add"
        >
          <Icon size={18} color={colors.bg.obsidian} />
          <Text style={styles.addText}>{addLabel || "Nuevo"}</Text>
        </TouchableOpacity>
      ) : null}
    </View>
  );
}

export function Empty({ text }: { text: string }) {
  return <Text style={styles.empty}>{text}</Text>;
}

export function Disabled({ text }: { text: string }) {
  return (
    <View style={styles.tabContent}>
      <View style={styles.alertCard}>
        <Text style={styles.alertText}>{text}</Text>
      </View>
    </View>
  );
}
