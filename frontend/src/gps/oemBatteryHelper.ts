/**
 * Sentinel X — OEM Battery / Autostart Deep-Link Helper (Iter 35 · Fase 1).
 *
 * Google's `REQUEST_IGNORE_BATTERY_OPTIMIZATIONS` intent lleva al usuario a
 * la pantalla GENÉRICA de Android donde debe navegar 2-3 pantallas para
 * conceder la exención. En OEMs agresivos (Xiaomi/MIUI, Samsung One UI,
 * Huawei EMUI, OPPO/ColorOS, Vivo) existen paneles PROPIOS con settings
 * adicionales (Autostart en MIUI, Adaptive Battery en Samsung, Protected
 * Apps en EMUI...) que NO se abren desde el intent estándar.
 *
 * Este helper detecta el fabricante y trata de abrir el panel exacto de
 * primer nivel — con fallback progresivo al intent genérico si el
 * componente OEM no existe (ej. dispositivo con MIUI vaciado por ROM
 * custom, One UI sin SmartManager en tablets antiguas, etc.).
 *
 * Six Sigma:
 *   - Zero-throw: cada intento envuelto en try/catch individual.
 *   - Observable: cada intento loguea BATTERY_OPT_OEM_DEEPLINK_{OPENED|FAILED}
 *     con el componente que se probó para poder auditar tasa de éxito por
 *     OEM en el dashboard.
 *   - Sin cambio de contrato: mantiene la misma superficie que la lógica
 *     anterior (openBatteryOptimizationSettings retorna boolean).
 */
import { Platform, Linking } from "react-native";
import * as Device from "expo-device";
import * as Application from "expo-application";
import * as IntentLauncher from "expo-intent-launcher";
import { logEvent } from "@/src/gps/diagnosticsLogger";

/** Marcas Xiaomi (todas usan MIUI/HyperOS). */
const XIAOMI_BRANDS = ["xiaomi", "redmi", "poco"];
/** Marcas Huawei (usan EMUI/HarmonyOS). */
const HUAWEI_BRANDS = ["huawei", "honor"];
/** Marcas BBK (OPPO, Realme, OnePlus, Vivo, iQOO) — ColorOS/FuntouchOS. */
const OPPO_BRANDS = ["oppo", "realme", "oneplus"];
const VIVO_BRANDS = ["vivo", "iqoo"];

/** Un intent a probar en orden. Todos los campos son opcionales — al menos
 *  se requiere `action` O (`packageName` + `className`). */
type OEMIntent = {
  action?: string;
  packageName?: string;
  className?: string;
  data?: string;
  extra?: Record<string, any>;
  /** Etiqueta legible para telemetría / logs. */
  label: string;
};

/** Configuración por OEM con intents de batería + autostart. */
type OEMConfig = {
  brand: string;                  // canónico (xiaomi, samsung, huawei, oppo, vivo, generic)
  needsAutostart: boolean;        // true solo para MIUI/ColorOS/FuntouchOS/EMUI
  batteryIntents: OEMIntent[];    // intentos ordenados de mejor a peor
  autostartIntents: OEMIntent[];  // idem para autostart
};

function _canonicalBrand(): string {
  const raw = ((Device.manufacturer || Device.brand || "") + "").toLowerCase().trim();
  if (!raw) return "generic";
  if (XIAOMI_BRANDS.some((x) => raw.includes(x))) return "xiaomi";
  if (raw.includes("samsung")) return "samsung";
  if (HUAWEI_BRANDS.some((x) => raw.includes(x))) return "huawei";
  if (OPPO_BRANDS.some((x) => raw.includes(x))) return "oppo";
  if (VIVO_BRANDS.some((x) => raw.includes(x))) return "vivo";
  return raw; // fabricante desconocido — usaremos fallback genérico.
}

function _pkg(): string {
  return Application.applicationId || "com.sentinelx.app";
}

function _configFor(brand: string): OEMConfig {
  const pkg = _pkg();
  switch (brand) {
    case "xiaomi":
      return {
        brand,
        needsAutostart: true,
        // MIUI PowerKeeper > SecurityCenter PowerCenter (genérico Android como fallback global).
        batteryIntents: [
          {
            packageName: "com.miui.powerkeeper",
            className: "com.miui.powerkeeper.ui.HiddenAppsConfigActivity",
            extra: { package_name: pkg, package_label: "Sentinel X" },
            label: "MIUI PowerKeeper (HiddenAppsConfig)",
          },
          {
            packageName: "com.miui.securitycenter",
            className: "com.miui.powercenter.PowerSettings",
            label: "MIUI SecurityCenter PowerSettings",
          },
        ],
        autostartIntents: [
          {
            packageName: "com.miui.securitycenter",
            className: "com.miui.permcenter.autostart.AutoStartManagementActivity",
            label: "MIUI Autostart Management",
          },
        ],
      };

    case "samsung":
      return {
        brand,
        needsAutostart: false,  // Samsung no tiene autostart panel separado; Battery Care basta.
        batteryIntents: [
          {
            // Device Care (Android 9+ / One UI moderno)
            packageName: "com.samsung.android.lool",
            className: "com.samsung.android.sm.ui.battery.BatteryActivity",
            label: "Samsung Device Care — Battery",
          },
          {
            // SmartManager (One UI legacy)
            packageName: "com.samsung.android.sm",
            className: "com.samsung.android.sm.ui.battery.BatteryActivity",
            label: "Samsung SmartManager Battery",
          },
        ],
        autostartIntents: [],
      };

    case "huawei":
      return {
        brand,
        needsAutostart: true,  // EMUI Protected Apps
        batteryIntents: [
          {
            packageName: "com.huawei.systemmanager",
            className: "com.huawei.systemmanager.power.ui.HwPowerManagerActivity",
            label: "Huawei PowerManager",
          },
        ],
        autostartIntents: [
          {
            packageName: "com.huawei.systemmanager",
            className: "com.huawei.systemmanager.optimize.process.ProtectActivity",
            label: "Huawei Protected Apps",
          },
          {
            packageName: "com.huawei.systemmanager",
            className: "com.huawei.systemmanager.startupmgr.ui.StartupNormalAppListActivity",
            label: "Huawei Startup Manager (HarmonyOS)",
          },
        ],
      };

    case "oppo":
      return {
        brand,
        needsAutostart: true,  // ColorOS Autostart
        batteryIntents: [],
        autostartIntents: [
          {
            packageName: "com.coloros.safecenter",
            className: "com.coloros.safecenter.startupapp.StartupAppListActivity",
            label: "ColorOS Startup Manager",
          },
          {
            packageName: "com.oppo.safe",
            className: "com.oppo.safe.permission.startup.StartupAppListActivity",
            label: "OPPO Safe Startup Manager",
          },
          {
            packageName: "com.coloros.oppoguardelf",
            className: "com.coloros.powermanager.fuelgaue.PowerUsageModelActivity",
            label: "ColorOS Power Usage",
          },
        ],
      };

    case "vivo":
      return {
        brand,
        needsAutostart: true,  // FuntouchOS Bg Startup Manager
        batteryIntents: [],
        autostartIntents: [
          {
            packageName: "com.iqoo.secure",
            className: "com.iqoo.secure.ui.phoneoptimize.BgStartUpManager",
            label: "iQOO Bg Startup",
          },
          {
            packageName: "com.vivo.permissionmanager",
            className: "com.vivo.permissionmanager.activity.BgStartUpManagerActivity",
            label: "Vivo Bg Startup Manager",
          },
        ],
      };

    default:
      return { brand: brand || "generic", needsAutostart: false, batteryIntents: [], autostartIntents: [] };
  }
}

async function _tryIntent(intent: OEMIntent, purpose: "battery" | "autostart", brand: string): Promise<boolean> {
  try {
    const params: Record<string, any> = {};
    if (intent.packageName) params.packageName = intent.packageName;
    if (intent.className) params.className = intent.className;
    if (intent.data) params.data = intent.data;
    if (intent.extra) params.extra = intent.extra;
    await IntentLauncher.startActivityAsync(intent.action ?? "", params);
    logEvent("BATTERY_OPT_OEM_DEEPLINK_OPENED", {
      brand,
      target: purpose,
      component: `${intent.packageName ?? ""}${intent.className ? "/" + intent.className : intent.action ?? ""}`,
      label: intent.label,
    }).catch(() => {});
    return true;
  } catch (e: any) {
    logEvent("BATTERY_OPT_OEM_DEEPLINK_FAILED", {
      brand,
      target: purpose,
      component: `${intent.packageName ?? ""}${intent.className ? "/" + intent.className : intent.action ?? ""}`,
      label: intent.label,
      err: (e?.message || String(e)).slice(0, 160),
    }).catch(() => {});
    return false;
  }
}

/** Retorna la marca canónica detectada (para UI: elegir textos, iconos). */
export function getOemBrand(): string {
  return _canonicalBrand();
}

/** Retorna true si el OEM detectado tiene un panel de autostart separado
 *  que también debemos pedirle al usuario que active (además de batería). */
export function needsAutostartFlow(): boolean {
  return _configFor(_canonicalBrand()).needsAutostart;
}

/**
 * Abre el panel de exención de batería más específico posible al OEM
 * detectado, con cadena de fallback:
 *   OEM-específico #1 → OEM-específico #2 → REQUEST_IGNORE_BATTERY_OPTIMIZATIONS
 *   → IGNORE_BATTERY_OPTIMIZATION_SETTINGS → Linking.openSettings().
 *
 * Retorna `true` si algún intent tuvo éxito, `false` si TODOS fallaron.
 */
export async function openBatteryOptimizationSettings(): Promise<boolean> {
  if (Platform.OS !== "android") return false;
  const brand = _canonicalBrand();
  const config = _configFor(brand);

  // 1) Intents OEM-específicos (si aplica).
  for (const intent of config.batteryIntents) {
    if (await _tryIntent(intent, "battery", brand)) return true;
  }

  // 2) Fallback genérico Android: pedir exención para NUESTRO package.
  const pkg = _pkg();
  const genericScoped: OEMIntent = {
    action: "android.settings.REQUEST_IGNORE_BATTERY_OPTIMIZATIONS",
    data: "package:" + pkg,
    label: "Android Generic — REQUEST_IGNORE_BATTERY_OPTIMIZATIONS (scoped)",
  };
  if (await _tryIntent(genericScoped, "battery", brand)) return true;

  // 3) Fallback genérico Android: lista general (usuario elige la app).
  const genericList: OEMIntent = {
    action: "android.settings.IGNORE_BATTERY_OPTIMIZATION_SETTINGS",
    label: "Android Generic — IGNORE_BATTERY_OPTIMIZATION_SETTINGS (list)",
  };
  if (await _tryIntent(genericList, "battery", brand)) return true;

  // 4) Último recurso: ajustes de la app.
  try {
    await Linking.openSettings();
    logEvent("BATTERY_OPT_OEM_DEEPLINK_OPENED", {
      brand,
      target: "battery",
      component: "linking:openSettings",
      label: "React Native Linking — openSettings",
    }).catch(() => {});
    return true;
  } catch (e: any) {
    logEvent("BATTERY_OPT_OEM_DEEPLINK_FAILED", {
      brand,
      target: "battery",
      component: "linking:openSettings",
      label: "React Native Linking — openSettings",
      err: (e?.message || String(e)).slice(0, 160),
    }).catch(() => {});
    return false;
  }
}

/**
 * Abre el panel de Autostart / Startup Manager específico del OEM.
 * Solo aplica en Xiaomi/MIUI, Huawei/EMUI, OPPO/ColorOS y Vivo/FuntouchOS.
 * En Samsung/Google/etc. retorna `false` sin efecto secundario.
 */
export async function openAutostartSettings(): Promise<boolean> {
  if (Platform.OS !== "android") return false;
  const brand = _canonicalBrand();
  const config = _configFor(brand);
  if (config.autostartIntents.length === 0) return false;
  for (const intent of config.autostartIntents) {
    if (await _tryIntent(intent, "autostart", brand)) return true;
  }
  return false;
}
