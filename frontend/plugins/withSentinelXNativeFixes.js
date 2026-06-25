/**
 * SentinelX — Expo Config Plugin para blindar el GPS background en Android.
 *
 *   1) Endurece <service LocationTaskService /> en AndroidManifest.xml con
 *      los 4 atributos esenciales para Android 14 (idempotente).
 *   2) Inyecta diálogo de Battery Optimization en MainApplication.kt.onCreate
 *      (única vez, persistido en SharedPreferences, defensive try/catch).
 *
 * Wiring en app.json (debe ir DESPUÉS de "expo-location"):
 *   "plugins": [ ..., "expo-location", "./plugins/withSentinelXNativeFixes" ]
 */

const {
  withAndroidManifest,
  withMainApplication,
  AndroidConfig,
} = require("@expo/config-plugins");

// ─── 0) Permisos GPS background blindados ───────────────────────────────────
// Inyección defensiva en el manifest (idempotente). Aunque app.json ya los
// declara en `android.permissions`, este plugin actúa como red de seguridad
// en caso de que un plugin posterior los pise. Los permisos críticos son:
//   • WAKE_LOCK                — el service necesita poder mantener el CPU
//                                despierto para escribir pings durante Doze.
//   • RECEIVE_BOOT_COMPLETED   — si el OEM mata el proceso tras reboot, este
//                                broadcast permite que el service vuelva.
const REQUIRED_PERMISSIONS = [
  "android.permission.WAKE_LOCK",
  "android.permission.RECEIVE_BOOT_COMPLETED",
];

function withGpsPermissions(config) {
  return withAndroidManifest(config, (cfg) => {
    const manifest = cfg.modResults;
    if (!manifest.manifest) manifest.manifest = {};
    if (!manifest.manifest["uses-permission"]) {
      manifest.manifest["uses-permission"] = [];
    }
    if (!Array.isArray(manifest.manifest["uses-permission"])) {
      manifest.manifest["uses-permission"] = [manifest.manifest["uses-permission"]];
    }
    const existing = new Set(
      manifest.manifest["uses-permission"]
        .map((p) => p && p.$ && p.$["android:name"])
        .filter(Boolean)
    );
    for (const perm of REQUIRED_PERMISSIONS) {
      if (!existing.has(perm)) {
        manifest.manifest["uses-permission"].push({ $: { "android:name": perm } });
      }
    }
    return cfg;
  });
}

// ─── 1) AndroidManifest <service> hardening ─────────────────────────────────
const LOCATION_SERVICE_NAME = "expo.modules.location.LocationTaskService";

function withGpsServiceHardening(config) {
  return withAndroidManifest(config, (cfg) => {
    const manifest = cfg.modResults;
    const app = AndroidConfig.Manifest.getMainApplicationOrThrow(manifest);
    if (!app.service) app.service = [];
    if (!Array.isArray(app.service)) app.service = [app.service];

    const desiredAttrs = {
      "android:name": LOCATION_SERVICE_NAME,
      "android:foregroundServiceType": "location",
      "android:exported": "false",
      "android:stopWithTask": "false",
    };

    const existing = app.service.find(
      (s) => s && s.$ && s.$["android:name"] === LOCATION_SERVICE_NAME
    );
    if (existing) {
      existing.$ = { ...existing.$, ...desiredAttrs };
    } else {
      app.service.push({ $: desiredAttrs });
    }
    return cfg;
  });
}

// ─── 2) MainApplication.kt Battery Optimization dialog ──────────────────────
const BATT_OPT_MARKER = "// SentinelX-batt-opt-dialog v1";
const BATT_OPT_IMPORTS = [
  "import android.content.Context",
  "import android.content.Intent",
  "import android.content.SharedPreferences",
  "import android.net.Uri",
  "import android.os.PowerManager",
  "import android.provider.Settings",
];
const BATT_OPT_BLOCK = `
    ${BATT_OPT_MARKER}
    try {
      val prefs: SharedPreferences = applicationContext.getSharedPreferences(
        "sentinelx_native_prefs", Context.MODE_PRIVATE
      )
      val alreadyAsked = prefs.getBoolean("battery_opt_asked", false)
      if (!alreadyAsked) {
        val pm = applicationContext.getSystemService(Context.POWER_SERVICE) as PowerManager
        val pkg = applicationContext.packageName
        if (!pm.isIgnoringBatteryOptimizations(pkg)) {
          val intent = Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS)
          intent.data = Uri.parse("package:" + pkg)
          intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
          try { applicationContext.startActivity(intent) } catch (_: Throwable) { /* no-op */ }
        }
        prefs.edit().putBoolean("battery_opt_asked", true).apply()
      }
    } catch (_: Throwable) { /* nunca crashear por esto */ }
`;

function withBatteryOptDialog(config) {
  return withMainApplication(config, (cfg) => {
    let src = cfg.modResults.contents;
    if (src.includes(BATT_OPT_MARKER)) return cfg;
    for (const imp of BATT_OPT_IMPORTS) {
      if (!src.includes(imp)) {
        src = src.replace(/(package [^\n]+\n)/, `$1${imp}\n`);
      }
    }
    const before = src;
    src = src.replace(
      /(override\s+fun\s+onCreate\s*\(\s*\)\s*\{\s*\n\s*super\.onCreate\s*\(\s*\)\s*\n)/,
      `$1${BATT_OPT_BLOCK}\n`
    );
    if (src === before) {
      console.warn(
        "[withSentinelXNativeFixes] onCreate() no encontrado; skip battery dialog injection"
      );
    }
    cfg.modResults.contents = src;
    return cfg;
  });
}

module.exports = function withSentinelXNativeFixes(config) {
  config = withGpsPermissions(config);
  config = withGpsServiceHardening(config);
  config = withBatteryOptDialog(config);
  return config;
};
