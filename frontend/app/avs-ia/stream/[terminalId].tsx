import React from "react";
import { useLocalSearchParams, useRouter } from "expo-router";
import { View, Text } from "react-native";
import { AvsIaStreamView } from "@/src/components/AvsIaStreamView";
import { colors } from "@/src/theme";

export default function AvsIaStreamScreen() {
  const router = useRouter();
  const params = useLocalSearchParams<{ terminalId: string; channel?: string }>();
  const terminalId = String(params.terminalId || "").trim();
  const initialChannel = Number(params.channel) === 2 ? 2 : 1;

  if (!terminalId) {
    return (
      <View style={{ flex: 1, backgroundColor: colors.bg.charcoal, alignItems: "center", justifyContent: "center" }}>
        <Text style={{ color: colors.text.primary }}>Falta el ID del terminal</Text>
      </View>
    );
  }

  return (
    <AvsIaStreamView
      terminalId={decodeURIComponent(terminalId)}
      initialChannel={initialChannel}
      onBack={() => {
        if (router.canGoBack()) router.back();
        else router.replace("/dashboard");
      }}
    />
  );
}
