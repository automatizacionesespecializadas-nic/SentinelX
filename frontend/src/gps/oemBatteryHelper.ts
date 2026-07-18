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
import { File, Paths } from "expo-file-system";
import { logEvent } from "@/src/gps/diagnosticsLogger";

/** Marcas Xiaomi (todas usan MIUI/HyperOS). */
const XIAOMI_BRANDS = ["xiaomi", "redmi", "poco"];
/** Marcas Huawei (usan EMUI/HarmonyOS con packages `com.huawei.*`). */
const HUAWEI_BRANDS = ["huawei"];
/** Marcas Honor post-split (2020+, usan MagicOS con packages `com.hihonor.*`).
 *  Honor pre-split (2019 e inferior) usaba EMUI y packages `com.huawei.*`;
 *  el fallback progresivo cubre ambos casos. */
const HONOR_BRANDS = ["honor", "hihonor"];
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
  // ORDEN IMPORTA: Honor debe evaluarse ANTES que Huawei porque un dispositivo
  // Honor moderno puede reportar "HUAWEI/HONOR" en algunas ROMs — el match
  // más específico gana. Sin este orden, Honor caería a la config Huawei y
  // usaríamos `com.huawei.*` que no existe en MagicOS 7+.
  if (HONOR_BRANDS.some((x) => raw.includes(x))) return "honor";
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
        // MIUI/HyperOS: usar actions IMPLÍCITAS que sobreviven a los
        // renombrados de Activities entre versiones. HyperOS (Android 15)
        // rompió los ClassNames explícitos que funcionaban en MIUI 14.
        // Genérico Android como fallback global.
        batteryIntents: [
          {
            // MIUI PowerKeeper — target directo sobre nuestra app.
            packageName: "com.miui.powerkeeper",
            className: "com.miui.powerkeeper.ui.HiddenAppsConfigActivity",
            extra: { package_name: pkg, package_label: "Sentinel X" },
            label: "MIUI PowerKeeper (HiddenAppsConfig)",
          },
          {
            // HyperOS action implícita para configurar apps sin restricciones.
            action: "miui.intent.action.POWER_HIDE_MODE_APP_LIST",
            label: "MIUI/HyperOS POWER_HIDE_MODE_APP_LIST (implicit)",
          },
          {
            packageName: "com.miui.securitycenter",
            className: "com.miui.powercenter.PowerSettings",
            label: "MIUI SecurityCenter PowerSettings",
          },
        ],
        autostartIntents: [
          {
            // Action MIUI implícita — más resiliente que ClassName.
            action: "miui.intent.action.OP_AUTO_START",
            label: "MIUI/HyperOS OP_AUTO_START (implicit)",
          },
          {
            packageName: "com.miui.securitycenter",
            className: "com.miui.permcenter.autostart.AutoStartManagementActivity",
            label: "MIUI Autostart Management (explicit)",
          },
        ],
      };

    case "samsung":
      return {
        brand,
        needsAutostart: false,  // Samsung no tiene autostart panel separado; Battery Care basta.
        batteryIntents: [
          {
            // SIX SIGMA Iter 36 — Samsung One UI 6+/Android 14+ bloquea
            // intents con `packageName+className` hacia Device Care por
            // package-visibility. Usamos action IMPLÍCITA que Samsung
            // publica: Google la routea automáticamente al panel adecuado.
            action: "com.samsung.android.sm.ACTION_BATTERY",
            label: "Samsung — ACTION_BATTERY (implicit)",
          },
          {
            // Fallback: componente explícito (funciona en tablets antiguas
            // y ROMs Samsung custom donde la action implicit no está
            // resuelta).
            packageName: "com.samsung.android.lool",
            className: "com.samsung.android.sm.ui.battery.BatteryActivity",
            label: "Samsung Device Care — Battery (explicit)",
          },
          {
            packageName: "com.samsung.android.sm",
            className: "com.samsung.android.sm.ui.battery.BatteryActivity",
            label: "Samsung SmartManager Battery (legacy)",
          },
        ],
        autostartIntents: [],
      };

    case "huawei":
      return {
        brand,
        needsAutostart: true,  // EMUI/HarmonyOS Protected Apps
        // SIX SIGMA Iter 36.2 — Huawei EMUI (v10-11) y HarmonyOS 2-4.
        // Todos los packages usan `com.huawei.*`. Estos componentes están
        // documentados como estables desde 2018; HarmonyOS 4 mantuvo compat
        // (a diferencia de Honor MagicOS post-split que renombró todo a
        // `com.hihonor.*`).
        batteryIntents: [
          {
            packageName: "com.huawei.systemmanager",
            className: "com.huawei.systemmanager.power.ui.HwPowerManagerActivity",
            label: "Huawei PowerManager (EMUI)",
          },
          {
            packageName: "com.huawei.systemmanager",
            className: "com.huawei.systemmanager.optimize.bootstart.BootStartActivity",
            label: "Huawei BootStart Manager",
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
          {
            packageName: "com.huawei.systemmanager",
            className: "com.huawei.systemmanager.appcontrol.activity.StartupAppControlActivity",
            label: "Huawei Startup App Control (EMUI legacy)",
          },
        ],
      };

    case "honor":
      return {
        brand,
        needsAutostart: true,  // MagicOS Protected Apps
        // SIX SIGMA Iter 36.2 — Honor post-split (2020+) con MagicOS 5-8.
        // Packages migraron de `com.huawei.*` a `com.hihonor.*` cuando
        // Honor se separó de Huawei. Estrategia de fallback:
        //   1) Componentes `com.hihonor.*` (MagicOS 5+, Honor Magic4/5/6/90/100/200)
        //   2) Componentes `com.huawei.*` legacy (Honor Magic UI 4.x pre-split
        //      y algunos modelos entry-level 2020-2021 que heredaron el binario)
        //   3) Genérico Google
        batteryIntents: [
          {
            packageName: "com.hihonor.systemmanager",
            className: "com.hihonor.systemmanager.power.ui.HwPowerManagerActivity",
            label: "Honor PowerManager (MagicOS)",
          },
          {
            packageName: "com.hihonor.systemmanager",
            className: "com.hihonor.systemmanager.optimize.bootstart.BootStartActivity",
            label: "Honor BootStart Manager",
          },
          // Legacy Huawei fallback — Honor pre-split y modelos entry-level.
          {
            packageName: "com.huawei.systemmanager",
            className: "com.huawei.systemmanager.power.ui.HwPowerManagerActivity",
            label: "Honor PowerManager (legacy Huawei EMUI)",
          },
        ],
        autostartIntents: [
          {
            packageName: "com.hihonor.systemmanager",
            className: "com.hihonor.systemmanager.optimize.process.ProtectActivity",
            label: "Honor Protected Apps (MagicOS)",
          },
          {
            packageName: "com.hihonor.systemmanager",
            className: "com.hihonor.systemmanager.startupmgr.ui.StartupNormalAppListActivity",
            label: "Honor Startup Manager (MagicOS)",
          },
          // Legacy Huawei fallback.
          {
            packageName: "com.huawei.systemmanager",
            className: "com.huawei.systemmanager.optimize.process.ProtectActivity",
            label: "Honor Protected Apps (legacy Huawei EMUI)",
          },
          {
            packageName: "com.huawei.systemmanager",
            className: "com.huawei.systemmanager.startupmgr.ui.StartupNormalAppListActivity",
            label: "Honor Startup Manager (legacy Huawei HarmonyOS)",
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
    // SIX SIGMA Iter 42 — Fix #10 (Item G del análisis forense):
    // ExpoIntentLauncher.startActivityAsync exige que `activityAction`
    // sea un string NO VACÍO. El fallback `?? ""` producía la excepción
    // "Argument 'activityAction' must be a non-empty string!" observada
    // en logs de Xiaomi (2x) y Samsung (2x) al abrir el prompt OEM.
    //
    // Solución: cuando el intent solo especifica packageName+className
    // (sin action), usar `Intent.ACTION_MAIN` que es el action estándar
    // para lanzar una activity específica de otra app. Esto es lo que
    // Android espera cuando quieres apuntar a una activity by-component
    // sin una acción semántica específica.
    const resolvedAction = intent.action && intent.action.length > 0
      ? intent.action
      : "android.intent.action.MAIN";
    await IntentLauncher.startActivityAsync(resolvedAction, params);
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

/**
 * SIX SIGMA Iter 36 — Bridge nativo→JS del estado REAL de la exención.
 *
 * El plugin nativo (`withSentinelXNativeFixes.js`) escribe en cada onCreate()
 * de MainApplication + en cada tick del GpsReviverWorker un JSON a
 * `filesDir/battery_opt_state.txt`. Este archivo es el mismo directorio que
 * `Paths.document` en expo-file-system SDK 54, así que podemos leer el
 * estado real de `PowerManager.isIgnoringBatteryOptimizations()` sin
 * necesitar un módulo nativo full-blown.
 *
 * Semántica de retorno:
 *   - `true`  → confirmado exento (no molestar al usuario).
 *   - `false` → confirmado NO exento (podemos preguntar).
 *   - `null`  → estado desconocido (archivo aún no escrito por nativo, o
 *               plataforma web/iOS). Fail-open: caller decide qué hacer.
 */
export async function isIgnoringBatteryOptimizations(): Promise<boolean | null> {
  if (Platform.OS !== "android") return null;
  try {
    const file = new File(Paths.document, "battery_opt_state.txt");
    if (!file.exists) return null;
    // SIX SIGMA Sprint 1 (Issue 3) — ROOT CAUSE FIX: expo-file-system 19.x
    // (SDK 54) cambió File.text() de síncrono a Promise<string>. Sin await,
    // JSON.parse recibía un objeto Promise → SyntaxError → catch → null →
    // battery_status "unknown" PERPETUO en campo. El await restaura el
    // contrato original.
    const raw = await file.text();
    const parsed = JSON.parse(raw);
    const v = parsed?.is_ignoring;
    if (typeof v === "boolean") return v;
    return null;
  } catch {
    return null;
  }
}

/**
 * SIX SIGMA Iter 44 — Wrapper "nunca-null" para telemetría.
 *
 * `isIgnoringBatteryOptimizations()` devuelve `null` cuando el archivo
 * `battery_opt_state.txt` aún no fue escrito por el hook nativo
 * (`GpsReviverWorker.kt` corre cada 90 s aprox). Empíricamente vimos en
 * los logs de Cristobal Ruiz (Xiaomi HyperOS, 2026-07-14) el evento
 * `OEM_RESTRICTION_STATUS` con `battery_ignoring_opt: null`, que es
 * inútil para correlacionar con `PROCESS_EXIT_REASON`.
 *
 * Este helper devuelve SIEMPRE un string ("granted"|"denied"|"unknown")
 * — nunca `null`. Correlacionable, dashboard-friendly, Six-Sigma-friendly.
 */
export async function getBatteryOptimizationStatus(): Promise<"granted" | "denied" | "unknown"> {
  const v = await isIgnoringBatteryOptimizations().catch(() => null);
  if (v === true) return "granted";
  if (v === false) return "denied";
  return "unknown";
}

/**
 * SIX SIGMA Sprint 1 (Issue 3) — Forensia del bridge nativo→JS.
 *
 * En campo, `battery_status` retorna "unknown" permanente (trust_score
 * inutilizado). Hipótesis a auditar: discrepancia entre el path donde
 * Kotlin escribe (`context.filesDir`) y el que JS lee (`Paths.document`
 * de expo-file-system SDK 54). Este diagnóstico expone:
 *   - exists: ¿JS ve el archivo?
 *   - dir_uri: directorio EXACTO que JS está resolviendo (comparable con
 *     el `stateFile.absolutePath` que ahora loguea el Kotlin vía adb).
 *   - raw_len / parse_ok: ¿el contenido es legible y JSON válido?
 *   - checked_at_age_ms: frescura del último write nativo.
 *
 * Se adjunta al evento OEM_RESTRICTION_STATUS (rate-limited 30 min) —
 * costo marginal cero. Nunca lanza.
 */
export type BatteryOptFileDiag = {
  exists: boolean;
  dir_uri: string | null;
  raw_len: number;
  parse_ok: boolean;
  checked_at_age_ms: number | null;
};

export async function getBatteryOptStateDiagnostics(): Promise<BatteryOptFileDiag | null> {
  if (Platform.OS !== "android") return null;
  try {
    let dirUri: string | null = null;
    try {
      dirUri = (Paths.document as any)?.uri ?? String(Paths.document);
    } catch { /* dirUri queda null */ }
    const file = new File(Paths.document, "battery_opt_state.txt");
    if (!file.exists) {
      return { exists: false, dir_uri: dirUri, raw_len: 0, parse_ok: false, checked_at_age_ms: null };
    }
    let raw = "";
    try { raw = await file.text(); } catch { /* raw queda "" */ }
    let parseOk = false;
    let age: number | null = null;
    try {
      const p = JSON.parse(raw);
      parseOk = typeof p?.is_ignoring === "boolean";
      if (typeof p?.checked_at === "number") age = Date.now() - p.checked_at;
    } catch { /* parseOk queda false */ }
    return {
      exists: true,
      dir_uri: dirUri,
      raw_len: raw.length,
      parse_ok: parseOk,
      checked_at_age_ms: age,
    };
  } catch {
    return null;
  }
}

/** Retorna true si el OEM detectado tiene un panel de autostart separado
 *  que también debemos pedirle al usuario que active (además de batería). */
export function needsAutostartFlow(): boolean {
  return _configFor(_canonicalBrand()).needsAutostart;
}

/**
 * Abre el panel de exención de batería.
 *
 * SIX SIGMA Iter 36.3 — ORDEN INVERTIDO respecto a Iter 35:
 * El prompt NATIVO estándar de Google (`REQUEST_IGNORE_BATTERY_OPTIMIZATIONS`
 * con `data=package:xxx`) es el ÚNICO que muestra el diálogo nativo Android
 * "¿Permitir a SentinelX ignorar la optimización de batería? [Denegar] [Permitir]".
 * Los deep-links OEM abren un full-panel en Settings donde el usuario tiene
 * que scrollear y encontrar la app en una lista — UX significativamente peor.
 *
 * Prioridad correcta:
 *   1) Google native dialog (single-tap "Permitir" concede la exención)
 *   2) Google IGNORE_BATTERY_OPTIMIZATION_SETTINGS (lista general)
 *   3) OEM-específicos (para casos donde Google no llega o para el
 *      "second layer" de OEMs como Samsung Sleeping Apps / MIUI Autostart)
 *   4) Linking.openSettings()
 *
 * Retorna `true` si algún intent tuvo éxito, `false` si TODOS fallaron.
 */
export async function openBatteryOptimizationSettings(): Promise<boolean> {
  if (Platform.OS !== "android") return false;
  const brand = _canonicalBrand();
  const config = _configFor(brand);
  const pkg = _pkg();

  // 1) PRIMERO: Google native single-tap dialog.
  const genericScoped: OEMIntent = {
    action: "android.settings.REQUEST_IGNORE_BATTERY_OPTIMIZATIONS",
    data: "package:" + pkg,
    label: "Android Native Dialog — REQUEST_IGNORE_BATTERY_OPTIMIZATIONS",
  };
  if (await _tryIntent(genericScoped, "battery", brand)) return true;

  // 2) Google lista general (algunos OEMs bloquean el dialog scoped).
  const genericList: OEMIntent = {
    action: "android.settings.IGNORE_BATTERY_OPTIMIZATION_SETTINGS",
    label: "Android Settings — IGNORE_BATTERY_OPTIMIZATION_SETTINGS (list)",
  };
  if (await _tryIntent(genericList, "battery", brand)) return true;

  // 3) OEM-específicos (fallback para "second layer" en Samsung Sleeping
  //    Apps / MIUI Autostart donde el genérico Google no alcanza).
  for (const intent of config.batteryIntents) {
    if (await _tryIntent(intent, "battery", brand)) return true;
  }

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
