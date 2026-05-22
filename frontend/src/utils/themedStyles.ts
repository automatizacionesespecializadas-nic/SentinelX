/**
 * Themed styles helper — create a `styles` Proxy whose underlying StyleSheet
 * is rebuilt whenever the theme palette changes. Each call self-registers a
 * rebuilder with the ThemeContext registry.
 */
import { StyleSheet } from "react-native";

type StyleFactory<T> = () => T;

interface Registry {
  rebuilders: Array<() => void>;
}

const _registry: Registry = { rebuilders: [] };

export function registerStyleRebuilder(fn: () => void): () => void {
  _registry.rebuilders.push(fn);
  return () => {
    const i = _registry.rebuilders.indexOf(fn);
    if (i >= 0) _registry.rebuilders.splice(i, 1);
  };
}

export function rebuildAllStyles() {
  for (const fn of _registry.rebuilders) {
    try { fn(); } catch (e) { /* ignore */ }
  }
}

/** Create a themed styles Proxy that delegates to a rebuildable singleton. */
export function createThemedStyles<T extends Record<string, any>>(factory: StyleFactory<T>): T {
  const state: { current: T } = { current: factory() };
  registerStyleRebuilder(() => { state.current = factory(); });
  // Proxy delegates every key lookup to the current StyleSheet.
  return new Proxy({} as T, {
    get: (_t, k: string) => (state.current as any)[k],
    ownKeys: () => Reflect.ownKeys(state.current as any),
    getOwnPropertyDescriptor: (_t, k: string) => Object.getOwnPropertyDescriptor(state.current as any, k),
    has: (_t, k: string) => k in (state.current as any),
  });
}
