/**
 * SentinelX — React error boundary con fallback visual mínimo.
 *
 * Objetivo: prevenir que un error durante el render de cualquier subárbol
 * derribe todo el proceso (React 19 + RN 0.81 New Architecture es más
 * agresivo lanzando errores no atrapados al pipeline C++ nativo).
 */
import React from "react";
import { View, Text, ScrollView, TouchableOpacity, StyleSheet } from "react-native";

type State = { hasError: boolean; error: any };
type Props = { children: React.ReactNode; onError?: (err: any, info: any) => void };

export class RootErrorBoundary extends React.Component<Props, State> {
  state: State = { hasError: false, error: null };

  static getDerivedStateFromError(error: any): State {
    return { hasError: true, error };
  }

  componentDidCatch(error: any, info: any): void {
    try {
      console.error("[SentinelX RootErrorBoundary] caught error", error?.message, info?.componentStack);
    } catch {}
    try {
      this.props.onError?.(error, info);
    } catch {}
  }

  handleReload = () => {
    this.setState({ hasError: false, error: null });
  };

  render(): React.ReactNode {
    if (!this.state.hasError) return this.props.children;
    const msg = this.state.error?.message || String(this.state.error);
    const stack = (this.state.error?.stack || "").toString();
    return (
      <View style={styles.container}>
        <ScrollView contentContainerStyle={styles.scroll}>
          <Text style={styles.title}>SentinelX se encontró con un error</Text>
          <Text style={styles.msg}>{msg}</Text>
          {!!stack && <Text style={styles.stack}>{stack.slice(0, 3000)}</Text>}
          <TouchableOpacity style={styles.btn} onPress={this.handleReload}>
            <Text style={styles.btnTxt}>Reintentar</Text>
          </TouchableOpacity>
        </ScrollView>
      </View>
    );
  }
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: "#050505" },
  scroll: { padding: 24, paddingTop: 80 },
  title: { color: "#FF5C5C", fontSize: 18, fontWeight: "700", marginBottom: 16 },
  msg: { color: "#FFFFFF", fontSize: 14, marginBottom: 16 },
  stack: { color: "#AAAAAA", fontSize: 11, fontFamily: "monospace", marginBottom: 24 },
  btn: {
    backgroundColor: "#00538C",
    paddingVertical: 12,
    paddingHorizontal: 24,
    borderRadius: 6,
    alignSelf: "flex-start",
  },
  btnTxt: { color: "#FFFFFF", fontWeight: "700" },
});
