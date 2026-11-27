/**
 * Sentinel X — Push registration helper (Iter 58).
 *
 * Emergent Managed Push (SuprSend passthrough). Usa getDevicePushTokenAsync
 * (FCM/APNs nativo, NO Expo Push).
 *
 * Importante: este módulo es seguro de llamar desde web / Expo Go — solo
 * hace un no-op sin crashear. Push real requiere dev-client o build nativo.
 */
import { Platform } from "react-native";
import { getBaseUrl, TOKEN_KEY } from "@/src/api/client";
import { storage } from "@/src/utils/storage";

type RegisterResult = {
  registered: boolean;
  reason?: string;
};

let _lastRegisteredToken: string | null = null;

export async function registerForPush(user_id: string): Promise<RegisterResult> {
  if (Platform.OS === "web") return { registered: false, reason: "web platform" };

  // Iter 58.2 — require() estático en lugar de dynamic import para evitar
  // lazy-chunks de Metro que a veces fallan en preview con "unknown module".
  let Notifications: any;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    Notifications = require("expo-notifications");
  } catch {
    return { registered: false, reason: "expo-notifications not installed" };
  }
  if (!Notifications?.getPermissionsAsync) {
    return { registered: false, reason: "expo-notifications missing api" };
  }

  // 1. Permissions FIRST
  try {
    const perm = await Notifications.getPermissionsAsync();
    let status = perm.status;
    if (status !== "granted" && perm.canAskAgain) {
      const req = await Notifications.requestPermissionsAsync();
      status = req.status;
    }
    if (status !== "granted") {
      return { registered: false, reason: `permission ${status}` };
    }
  } catch (e) {
    return { registered: false, reason: `perm error: ${(e as Error).message}` };
  }

  // 2. Native device token (NOT Expo Push token)
  let device_token: string;
  try {
    const t = await Notifications.getDevicePushTokenAsync();
    device_token = typeof t === "string" ? t : t.data;
  } catch (e) {
    return { registered: false, reason: `token error: ${(e as Error).message}` };
  }

  if (!device_token) return { registered: false, reason: "empty token" };
  if (device_token === _lastRegisteredToken) {
    // Ya registramos este token en esta sesión, skip redundante
    return { registered: true, reason: "already registered this session" };
  }

  // 3. POST to backend relay
  const BASE_URL = getBaseUrl();
  if (!BASE_URL) return { registered: false, reason: "no backend url" };

  const token = await storage.secureGet<string>(TOKEN_KEY, "");
  try {
    const resp = await fetch(`${BASE_URL}/api/register-push`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({
        user_id,
        platform: Platform.OS,
        device_token,
      }),
    });
    if (resp.ok) {
      _lastRegisteredToken = device_token;
      return { registered: true };
    }
    return { registered: false, reason: `backend ${resp.status}` };
  } catch (e) {
    return { registered: false, reason: `fetch error: ${(e as Error).message}` };
  }
}
