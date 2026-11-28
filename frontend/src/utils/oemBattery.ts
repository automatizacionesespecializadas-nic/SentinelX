/**
 * SX — OEM battery onboarding helpers
 *
 * Cada fabricante Android con skin propio (MIUI, EMUI, MagicOS, ColorOS,
 * FuntouchOS, OneUI, OxygenOS…) suma capas de "ahorro de bateria" que matan
 * servicios en primer plano aunque Android stock los respete. Esta utilidad
 * detecta la marca, expone los pasos textuales que el usuario debe seguir
 * y provee botones que abren directo el intent interno del fabricante.
 */
import * as Device from "expo-device";
import * as IntentLauncher from "expo-intent-launcher";
import { Linking, Platform } from "react-native";

export type OemBrand =
  | "xiaomi" | "samsung" | "huawei" | "honor" | "oppo" | "realme"
  | "vivo"   | "oneplus" | "motorola" | "google" | "nothing" | "generic";

export type OemAction = {
  key: string;
  label: string;
  /** Ejecuta la acción (abrir ajustes del OEM / batería / app). */
  run: () => Promise<void>;
};

export type OemGuide = {
  brand: OemBrand;
  displayName: string;
  /** Dificultad relativa — informativa para la UI. */
  severity: "alta" | "media" | "baja";
  /** Pasos textuales redactados en español neutro. */
  steps: string[];
  /** Botones de acción (intents nativos). */
  actions: OemAction[];
};

const APP_PACKAGE = "app.iasoft.sentinelx";

// Detección de marca — misma lógica que Kotlin `OemDetector.detectBrandCode`.
export function detectBrand(): OemBrand {
  if (Platform.OS !== "android") return "generic";
  const brand = (Device.brand || "").toLowerCase();
  const manuf = (Device.manufacturer || "").toLowerCase();
  const both = `${brand} ${manuf}`;
  if (/xiaomi|redmi|poco/.test(both))   return "xiaomi";
  if (/honor/.test(both))               return "honor";
  if (/huawei/.test(both))              return "huawei";
  if (/samsung/.test(both))             return "samsung";
  if (/realme/.test(both))              return "realme";
  if (/oppo/.test(both))                return "oppo";
  if (/vivo|iqoo/.test(both))           return "vivo";
  if (/oneplus/.test(both))             return "oneplus";
  if (/motorola|moto/.test(both))       return "motorola";
  if (/google|pixel/.test(both))        return "google";
  if (/nothing/.test(both))             return "nothing";
  return "generic";
}

/** Abrir una Activity de otro package (settings del OEM). Silencioso si no existe. */
async function tryStartActivityByComponent(pkg: string, cls: string): Promise<boolean> {
  try {
    await IntentLauncher.startActivityAsync("android.intent.action.MAIN", {
      packageName: pkg,
      className: cls,
      flags: 0x10000000, // FLAG_ACTIVITY_NEW_TASK
    } as any);
    return true;
  } catch {
    return false;
  }
}

/** Fallback estándar: ajustes genéricos de batería + optimización por app. */
async function openStockBatterySettings(): Promise<void> {
  try {
    await IntentLauncher.startActivityAsync(
      IntentLauncher.ActivityAction.IGNORE_BATTERY_OPTIMIZATION_SETTINGS,
    );
  } catch {
    try {
      await IntentLauncher.startActivityAsync(
        IntentLauncher.ActivityAction.APPLICATION_DETAILS_SETTINGS,
        { data: `package:${APP_PACKAGE}` } as any,
      );
    } catch {
      Linking.openSettings();
    }
  }
}

async function openAppDetails(): Promise<void> {
  try {
    await IntentLauncher.startActivityAsync(
      IntentLauncher.ActivityAction.APPLICATION_DETAILS_SETTINGS,
      { data: `package:${APP_PACKAGE}` } as any,
    );
  } catch {
    Linking.openSettings();
  }
}

// ──────────────────────────────── GUÍAS ────────────────────────────────

export function getOemGuide(brand: OemBrand): OemGuide {
  switch (brand) {
    // ═══════════════════════════ XIAOMI / REDMI / POCO (MIUI) ═══════════════════════════
    case "xiaomi":
      return {
        brand, displayName: "Xiaomi / Redmi / POCO (MIUI)", severity: "alta",
        steps: [
          "Autoarranque: Ajustes → Apps → Administrar apps → SentinelX → Autoarranque → Activar.",
          "Ahorro de batería: Ajustes → Batería y rendimiento → Ahorro de batería de apps → SentinelX → Sin restricciones.",
          "Bloqueo en tareas recientes: Abrí recientes, mantené presionada la tarjeta de SentinelX, tocá el candado 🔒.",
          "Permiso de ubicación 'Permitir siempre': Ajustes → Apps → SentinelX → Permisos → Ubicación → Permitir siempre.",
          "Opcional pero recomendado: Ajustes → Batería y rendimiento → Ahorro de MIUI → desactivá o pasá a 'Rendimiento'.",
        ],
        actions: [
          {
            key: "autostart", label: "Abrir Autoarranque",
            run: async () => {
              const ok = await tryStartActivityByComponent(
                "com.miui.securitycenter",
                "com.miui.permcenter.autostart.AutoStartManagementActivity",
              );
              if (!ok) await openAppDetails();
            },
          },
          {
            key: "battery", label: "Ahorro de batería por app",
            run: async () => {
              const ok = await tryStartActivityByComponent(
                "com.miui.powerkeeper",
                "com.miui.powerkeeper.ui.HiddenAppsConfigActivity",
              );
              if (!ok) await openStockBatterySettings();
            },
          },
          { key: "app", label: "Ajustes de la app", run: openAppDetails },
        ],
      };

    // ═══════════════════════════ HUAWEI (EMUI) ═══════════════════════════
    case "huawei":
      return {
        brand, displayName: "Huawei (EMUI / HarmonyOS)", severity: "alta",
        steps: [
          "Arranque de apps: Ajustes → Batería → Arranque de apps → SentinelX → Desactivá 'Gestionar automáticamente' → Activá los 3 switches (Autoinicio, Inicio secundario, Ejecución en segundo plano).",
          "Bloqueo en recientes: Abrí recientes, mantené presionada la tarjeta y tocá el candado 🔒.",
          "Permiso de ubicación 'Permitir siempre': Ajustes → Apps → SentinelX → Permisos → Ubicación → Permitir siempre + 'Obtener ubicación precisa'.",
          "Ignorar optimización de batería: Ajustes → Apps → SentinelX → Batería → Iniciar en segundo plano / Permitir siempre.",
          "⚠️ Huawei sin servicios Google: si tu equipo usa HMS en lugar de Google Play Services, el proveedor fusionado de ubicación puede ser menos preciso. SentinelX lo maneja igual pero avisá a tu operador.",
        ],
        actions: [
          {
            key: "protected", label: "Arranque de apps (Huawei)",
            run: async () => {
              const ok = await tryStartActivityByComponent(
                "com.huawei.systemmanager",
                "com.huawei.systemmanager.startupmgr.ui.StartupNormalAppListActivity",
              ) || await tryStartActivityByComponent(
                "com.huawei.systemmanager",
                "com.huawei.systemmanager.appcontrol.activity.StartupAppControlActivity",
              );
              if (!ok) await openStockBatterySettings();
            },
          },
          { key: "battery", label: "Optimización de batería", run: openStockBatterySettings },
          { key: "app", label: "Ajustes de la app", run: openAppDetails },
        ],
      };

    // ═══════════════════════════ HONOR (MagicOS) ═══════════════════════════
    case "honor":
      return {
        brand, displayName: "Honor (MagicOS)", severity: "alta",
        steps: [
          "Arranque de apps: Ajustes → Apps → Inicio de apps → SentinelX → Desactivá 'Administrar automáticamente' → Activá los 3 switches.",
          "Modo de rendimiento: Ajustes → Batería → Modo de rendimiento → activá 'Rendimiento' o 'Equilibrado'.",
          "Bloqueo en recientes: candado 🔒 sobre la tarjeta de SentinelX.",
          "Permiso de ubicación 'Permitir siempre' + ubicación precisa: Ajustes → Apps → SentinelX → Permisos → Ubicación.",
          "Si el equipo es MagicOS 7+: desactivá 'App freezer' y 'Ahorro inteligente' para SentinelX.",
        ],
        actions: [
          {
            key: "protected", label: "Inicio de apps (Honor)",
            run: async () => {
              const ok = await tryStartActivityByComponent(
                "com.hihonor.systemmanager",
                "com.hihonor.systemmanager.startupmgr.ui.StartupNormalAppListActivity",
              ) || await tryStartActivityByComponent(
                "com.huawei.systemmanager",
                "com.huawei.systemmanager.startupmgr.ui.StartupNormalAppListActivity",
              );
              if (!ok) await openStockBatterySettings();
            },
          },
          { key: "battery", label: "Optimización de batería", run: openStockBatterySettings },
          { key: "app", label: "Ajustes de la app", run: openAppDetails },
        ],
      };

    // ═══════════════════════════ SAMSUNG (OneUI) ═══════════════════════════
    case "samsung":
      return {
        brand, displayName: "Samsung (One UI)", severity: "media",
        steps: [
          "Ajustes → Mantenimiento del dispositivo → Batería → Límites de uso en segundo plano → Apps en reposo → asegurate que SentinelX NO esté ahí.",
          "En la misma pantalla, pasá a 'Apps en reposo profundo' → quitá SentinelX si aparece.",
          "Ajustes → Apps → SentinelX → Batería → cambiá a 'Sin restricciones'.",
          "Permiso de ubicación: Ajustes → Apps → SentinelX → Permisos → Ubicación → 'Permitir siempre' + 'Ubicación precisa' activada.",
          "Opcional: desactivá 'Optimizar uso de batería' solo para SentinelX desde el menú de 3 puntos.",
        ],
        actions: [
          {
            key: "battery", label: "Batería y cuidado del dispositivo",
            run: async () => {
              const ok = await tryStartActivityByComponent(
                "com.samsung.android.lool",
                "com.samsung.android.sm.ui.battery.BatteryActivity",
              );
              if (!ok) await openStockBatterySettings();
            },
          },
          { key: "app", label: "Ajustes de la app", run: openAppDetails },
        ],
      };

    // ═══════════════════════════ OPPO / REALME (ColorOS) ═══════════════════════════
    case "oppo":
    case "realme":
      return {
        brand, displayName: brand === "oppo" ? "OPPO (ColorOS)" : "Realme (Realme UI)", severity: "alta",
        steps: [
          "Autoarranque: Ajustes → Administración de batería → Ejecución automática → activá SentinelX.",
          "Apps en segundo plano: Ajustes → Batería → Uso de batería en segundo plano → SentinelX → Permitir.",
          "Bloqueo en recientes: candado 🔒 sobre la tarjeta.",
          "Permiso de ubicación: Ajustes → Apps → SentinelX → Permisos → Ubicación → 'Permitir siempre' + 'Ubicación precisa'.",
          "Ahorro de energía personalizado: desactivá cualquier perfil 'Ahorro' automático mientras el guardia esté en turno.",
        ],
        actions: [
          {
            key: "startup", label: "Ejecución automática",
            run: async () => {
              const ok = await tryStartActivityByComponent(
                "com.coloros.safecenter",
                "com.coloros.safecenter.startupapp.StartupAppListActivity",
              ) || await tryStartActivityByComponent(
                "com.coloros.safecenter",
                "com.coloros.privacypermissionsentry.PermissionTopActivity",
              ) || await tryStartActivityByComponent(
                "com.oppo.safe",
                "com.oppo.safe.permission.startup.StartupAppListActivity",
              );
              if (!ok) await openStockBatterySettings();
            },
          },
          { key: "battery", label: "Optimización de batería", run: openStockBatterySettings },
          { key: "app", label: "Ajustes de la app", run: openAppDetails },
        ],
      };

    // ═══════════════════════════ VIVO / iQOO ═══════════════════════════
    case "vivo":
      return {
        brand, displayName: "Vivo / iQOO (FuntouchOS / OriginOS)", severity: "alta",
        steps: [
          "Autoarranque en segundo plano: Ajustes → Batería → Consumo elevado en segundo plano → activá SentinelX.",
          "Gestor de batería: Ajustes → Batería → Fondo de alto consumo → agregá SentinelX como permitido.",
          "iManager → App Manager → Autostart → activá SentinelX.",
          "Permiso de ubicación: 'Permitir siempre' + 'Ubicación precisa' activa.",
          "Bloqueo en recientes con el candado 🔒.",
        ],
        actions: [
          {
            key: "autostart", label: "Autoarranque Vivo",
            run: async () => {
              const ok = await tryStartActivityByComponent(
                "com.iqoo.secure",
                "com.iqoo.secure.ui.phoneoptimize.BgStartUpManager",
              ) || await tryStartActivityByComponent(
                "com.vivo.permissionmanager",
                "com.vivo.permissionmanager.activity.BgStartUpManagerActivity",
              );
              if (!ok) await openStockBatterySettings();
            },
          },
          { key: "battery", label: "Optimización de batería", run: openStockBatterySettings },
          { key: "app", label: "Ajustes de la app", run: openAppDetails },
        ],
      };

    // ═══════════════════════════ ONEPLUS (OxygenOS) ═══════════════════════════
    case "oneplus":
      return {
        brand, displayName: "OnePlus (OxygenOS)", severity: "media",
        steps: [
          "Ajustes → Batería → Optimización de batería → SentinelX → 'No optimizar'.",
          "Ajustes → Apps → SentinelX → Avanzado → Batería → activá 'Permitir actividad en segundo plano'.",
          "Permiso de ubicación 'Permitir siempre' con ubicación precisa.",
          "Bloqueo en recientes (icono de candado).",
        ],
        actions: [
          { key: "battery", label: "Optimización de batería", run: openStockBatterySettings },
          { key: "app", label: "Ajustes de la app", run: openAppDetails },
        ],
      };

    // ═══════════════════════════ MOTOROLA / LENOVO ═══════════════════════════
    case "motorola":
      return {
        brand, displayName: "Motorola (My UX)", severity: "baja",
        steps: [
          "Ajustes → Apps → SentinelX → Batería → 'Sin restricciones'.",
          "Permiso de ubicación 'Permitir siempre' + ubicación precisa activa.",
          "Motorola suele respetar Android stock — con los dos pasos de arriba suele alcanzar.",
        ],
        actions: [
          { key: "battery", label: "Optimización de batería", run: openStockBatterySettings },
          { key: "app", label: "Ajustes de la app", run: openAppDetails },
        ],
      };

    // ═══════════════════════════ GOOGLE PIXEL (stock) ═══════════════════════════
    case "google":
      return {
        brand, displayName: "Google Pixel (Android stock)", severity: "baja",
        steps: [
          "Ajustes → Apps → SentinelX → Batería → 'Sin restricciones'.",
          "Permiso de ubicación 'Permitir siempre' + ubicación precisa activa.",
          "Android stock respeta FGS correctamente: con esos dos pasos suele alcanzar.",
        ],
        actions: [
          { key: "battery", label: "Optimización de batería", run: openStockBatterySettings },
          { key: "app", label: "Ajustes de la app", run: openAppDetails },
        ],
      };

    // ═══════════════════════════ NOTHING ═══════════════════════════
    case "nothing":
      return {
        brand, displayName: "Nothing Phone", severity: "baja",
        steps: [
          "Ajustes → Apps → SentinelX → Batería → 'Sin restricciones'.",
          "Permiso de ubicación 'Permitir siempre' + ubicación precisa activa.",
          "NothingOS está cerca de Android stock — basta con los dos pasos anteriores.",
        ],
        actions: [
          { key: "battery", label: "Optimización de batería", run: openStockBatterySettings },
          { key: "app", label: "Ajustes de la app", run: openAppDetails },
        ],
      };

    // ═══════════════════════════ GENÉRICO / NO DETECTADO ═══════════════════════════
    default:
      return {
        brand: "generic", displayName: "Android (genérico)", severity: "media",
        steps: [
          "Ajustes → Apps → SentinelX → Batería → 'Sin restricciones' / 'No optimizar'.",
          "Permiso de ubicación 'Permitir siempre' + ubicación precisa activa.",
          "Si tu marca tiene un gestor propio de batería o 'Phone Manager', buscá SentinelX en la lista de 'apps protegidas' o 'autoarranque' y activá todos los switches.",
          "Si el servicio se cae tras cerrar la app, probá bloquear SentinelX en 'Apps recientes' con el candado 🔒.",
        ],
        actions: [
          { key: "battery", label: "Optimización de batería", run: openStockBatterySettings },
          { key: "app", label: "Ajustes de la app", run: openAppDetails },
        ],
      };
  }
}
