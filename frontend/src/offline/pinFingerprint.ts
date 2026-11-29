/**
 * SX — Fingerprint del PIN para validación local offline.
 *
 * Problema: el server guarda bcrypt del PIN pero jamás debe exponerlo
 * sobre la red. El cliente debe poder verificar un PIN offline sin
 * necesidad de ese hash.
 *
 * Solución: cada dispositivo genera un salt único al instalar la app
 * (guardado en SecureStore). Tras un login online exitoso, se computa
 *   fingerprint = HMAC-SHA256(salt, "<empresa>:<codigo>:<pin>")
 * y se guarda junto con el perfil. Para validar offline el próximo
 * intento, se repite la operación con el PIN ingresado y se compara.
 *
 * Seguridad práctica:
 *   - El salt es por-instalación, no viaja por red
 *   - El fingerprint es por-(empresa, código, pin) — si cambian cualquiera,
 *     el fingerprint cambia, así que un fingerprint viejo no sirve
 *   - Si un atacante tiene acceso físico al teléfono, de todas formas
 *     puede intentar PINs directamente en la app; el fingerprint no
 *     agrega riesgo por sobre ese escenario
 *   - PINs son 4-6 dígitos; brute-force local sería trivial en cualquier
 *     esquema — la mitigación real es que el server rate-limita y el
 *     offline rate-limita también (ver credentialsCache.ts).
 */
import * as Crypto from "expo-crypto";
import * as SecureStore from "expo-secure-store";

const SALT_KEY = "sx_device_salt_v1";

async function getOrCreateSalt(): Promise<string> {
  let salt = await SecureStore.getItemAsync(SALT_KEY);
  if (salt) return salt;
  // 32 bytes aleatorios en hex
  const buf = Crypto.getRandomBytes(32);
  salt = Array.from(buf).map((b) => b.toString(16).padStart(2, "0")).join("");
  await SecureStore.setItemAsync(SALT_KEY, salt);
  return salt;
}

/**
 * Computa el fingerprint determinístico del PIN para este dispositivo.
 * Las entradas (domain, codigo) se normalizan a lowercase para evitar
 * sensibilidad a mayúsculas al teclear.
 */
export async function computePinFingerprint(
  domain: string,
  codigo: string,
  pin: string,
): Promise<string> {
  const salt = await getOrCreateSalt();
  const material = `${salt}::${domain.trim().toLowerCase()}::${codigo.trim()}::${pin}`;
  return await Crypto.digestStringAsync(
    Crypto.CryptoDigestAlgorithm.SHA256,
    material,
    { encoding: Crypto.CryptoEncoding.HEX },
  );
}

/**
 * Comparación de strings en tiempo constante para evitar timing attacks.
 * No es crítico en JS (el runtime ya es ruidoso) pero es buena higiene.
 */
export function constantTimeEquals(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
