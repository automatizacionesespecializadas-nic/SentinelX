/**
 * SentinelX — Super Admin Tenant Scope
 * ----------------------------------------------------------------------------
 * Iter 48 — Estado global del filtro "Empresa activa" para super_admin.
 *
 * El super_admin usa el dropdown "Empresa" del header del dashboard para
 * filtrar los catálogos (Roles, Clientes, Empleados, Objetivos, Cargos,
 * Turnos, etc.) por un tenant específico o por "Todas las empresas".
 *
 * Persistencia:
 *   - Web / PWA  → localStorage (sesión + reload del navegador).
 *   - Native     → no aplica (el token nativo ya scopea al tenant).
 *
 * Cambios se propagan mediante un `EventEmitter` in-process para que los
 * componentes suscritos (CrudPanel, RolesManager, EmpleadosPanel, etc.)
 * recarguen su lista automáticamente cuando el super_admin cambie el
 * dropdown.
 */

const STORAGE_KEY = "sentinelx_super_admin_tenant_scope";

type Listener = (code: string | null) => void;
const listeners = new Set<Listener>();

function _read(): string | null {
  try {
    if (typeof window === "undefined" || !window.localStorage) return null;
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const clean = raw.trim().toLowerCase();
    return clean.length > 0 ? clean : null;
  } catch {
    return null;
  }
}

function _write(code: string | null): void {
  try {
    if (typeof window === "undefined" || !window.localStorage) return;
    if (code == null) window.localStorage.removeItem(STORAGE_KEY);
    else window.localStorage.setItem(STORAGE_KEY, code);
  } catch {
    /* no-op */
  }
}

/** Retorna el `tenant_code` activo o `null` si "Todas las empresas". */
export function getActiveTenantCode(): string | null {
  return _read();
}

/** Cambia el tenant activo y notifica a todos los suscriptores. */
export function setActiveTenantCode(code: string | null): void {
  _write(code);
  const val = _read();
  for (const cb of listeners) {
    try {
      cb(val);
    } catch {
      /* no-op */
    }
  }
}

/**
 * Suscripción a cambios del scope. Retorna función de unsubscribe.
 * Uso típico desde componentes que quieren recargar la lista al cambiar
 * el dropdown del header.
 */
export function subscribeTenantScope(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/**
 * Devuelve los query params a añadir a las llamadas de listado del
 * super_admin: `{ tenant_code: <valor> }` si hay filtro activo, o `{}`
 * si es "Todas las empresas" (cross-tenant).
 */
export function getTenantScopeParams(): Record<string, string> {
  const code = getActiveTenantCode();
  return code ? { tenant_code: code } : {};
}
