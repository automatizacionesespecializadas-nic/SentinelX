/**
 * SentinelX — Generador de `client_id` para idempotencia end-to-end.
 *
 * Caso de uso:
 *   El guardia envía una bitácora/incidencia/produccion/mortandad ONLINE.
 *   El POST llega al backend y persiste el registro, pero la respuesta se
 *   pierde en el camino (red se corta, timeout corto, operador móvil con
 *   NAT inestable). El cliente ve `res.ok=false` y encola la operación.
 *   Al recuperar red la cola re-postea el body, duplicando el registro
 *   en el audit trail.
 *
 * Mitigación:
 *   Generamos un `client_id` ANTES del primer POST y lo incluimos en el
 *   body. El backend hace `dedup_by_client_id` y devuelve el registro
 *   existente en lugar de crear un duplicado. La cola offline respeta el
 *   `client_id` del body si ya viene (`offlineQueue.ts`), asegurando que
 *   el reintento use el mismo identificador.
 *
 * Formato: UUID v4 ligero (no criptográfico, suficiente para idempotencia).
 */

export function newClientId(): string {
  // Preferir crypto.randomUUID si existe (RN 0.74+ / web moderno).
  try {
    // @ts-ignore — randomUUID existe en algunos runtimes pero no está en los types
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      // @ts-ignore
      return crypto.randomUUID();
    }
  } catch {
    // ignore
  }
  // Fallback: UUID v4 basado en Math.random (idempotencia, no seguridad).
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === "x" ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}
