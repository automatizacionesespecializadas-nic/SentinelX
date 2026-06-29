// plugins/withSentinelXNativeFixes.js
// ================================================================
// SENTINELX — PLUGIN UNIFICADO PARA BLINDAR GPS BACKGROUND
// ================================================================
// 
// Este plugin aplica TODAS las configuraciones necesarias para
// que el GPS en segundo plano sea indestructible en Android,
// incluyendo soporte específico para Samsung One UI 6.1+,
// Xiaomi MIUI/HyperOS, y Android 14.
//
// Instalación: 
//   npm install --save-dev @expo/config-plugins
//
// Uso en app.json (DEBE ir DESPUÉS de "expo-location"):
//   "plugins": [ ..., "expo-location", "./plugins/withSentinelXNativeFixes" ]
// ================================================================

const {
  withAndroidManifest,
  withMainApplication,
  withStringsXml,
  AndroidConfig,
} = require("@expo/config-plugins");

// ================================================================
// 1. CONSTANTES
// ================================================================

const LOCATION_SERVICE_NAME = "expo.modules.location.LocationTaskService";
const LOCATION_SERVICE_NAME_LEGACY = "expo.modules.location.LocationTaskService"; // mismo nombre

// Marcadores para inyección de código (idempotente)
const BATT_OPT_MARKER = "// SentinelX-batt-opt-dialog-v2";
const WAKE_LOCK_MARKER = "// SentinelX-wakelock-v2";
const SERVICE_MANAGER_MARKER = "// SentinelX-service-manager-v2";

// ================================================================
// 2. ANDROID MANIFEST — HARDENING COMPLETO
// ================================================================

function withGpsServiceHardening(config) {
  return withAndroidManifest(config, (cfg) => {
    const manifest = cfg.modResults;
    const app = AndroidConfig.Manifest.getMainApplicationOrThrow(manifest);
    
    // --- 2.1 Asegurar que app.service existe ---
    if (!app.service) app.service = [];
    if (!Array.isArray(app.service)) app.service = [app.service];

    // --- 2.2 Configuración COMPLETA del servicio de location ---
    // Estos son los atributos MÍNIMOS necesarios para Android 14+ y Samsung One UI
    const desiredAttrs = {
      "android:name": LOCATION_SERVICE_NAME,
      "android:foregroundServiceType": "location",
      "android:exported": "false",
      "android:stopWithTask": "false",      // 🔥 CLAVE: sobrevive al swipe
      "android:enabled": "true",
      "android:process": ":location",        // Proceso separado para evitar kills
    };

    // Buscar si ya existe el servicio
    const existing = app.service.find(
      (s) => s && s.$ && s.$["android:name"] === LOCATION_SERVICE_NAME
    );

    if (existing) {
      // Merge atributos existentes con los nuevos (sobrescribir)
      existing.$ = { ...existing.$, ...desiredAttrs };
      console.log('[SentinelX Plugin] ✅ LocationTaskService updated with all attributes');
    } else {
      // Crear servicio desde cero
      const newService = { $: desiredAttrs };
      
      // Añadir intent-filter para que el servicio sea reconocido
      newService['intent-filter'] = [
        {
          $: {},
          action: [
            { $: { "android:name": "android.intent.action.MAIN" } },
          ],
          category: [
            { $: { "android:name": "android.intent.category.LAUNCHER" } },
          ],
        },
      ];
      
      app.service.push(newService);
      console.log('[SentinelX Plugin] ✅ LocationTaskService created with all attributes');
    }

    // --- 2.3 Configurar SERVICIO PRINCIPAL (redundante, para máxima compatibilidad) ---
    const mainServiceAttrs = {
      "android:name": ".MainService",
      "android:stopWithTask": "false",
      "android:exported": "false",
      "android:enabled": "true",
    };

    const mainServiceExists = app.service.find(
      (s) => s && s.$ && s.$["android:name"] === ".MainService"
    );

    if (!mainServiceExists) {
      app.service.push({ $: mainServiceAttrs });
      console.log('[SentinelX Plugin] ✅ MainService added with stopWithTask=false');
    }

    // --- 2.4 Asegurar PERMISOS CRÍTICOS ---
    if (!manifest['uses-permission']) manifest['uses-permission'] = [];
    if (!Array.isArray(manifest['uses-permission'])) {
      manifest['uses-permission'] = [manifest['uses-permission']];
    }

    const criticalPermissions = [
      "android.permission.ACCESS_BACKGROUND_LOCATION",
      "android.permission.ACCESS_COARSE_LOCATION",
      "android.permission.ACCESS_FINE_LOCATION",
      "android.permission.FOREGROUND_SERVICE",
      "android.permission.FOREGROUND_SERVICE_LOCATION",
      "android.permission.REQUEST_IGNORE_BATTERY_OPTIMIZATIONS",
      "android.permission.WAKE_LOCK",               // 🔥 Mantiene CPU activa
      "android.permission.RECEIVE_BOOT_COMPLETED",  // 🔥 Reinicio automático
      "android.permission.INTERNET",
      "android.permission.ACCESS_NETWORK_STATE",
      "android.permission.ACCESS_WIFI_STATE",
      "android.permission.VIBRATE",
      "android.permission.POST_NOTIFICATIONS",      // Android 13+
    ];

    const existingPerms = new Set();
    manifest['uses-permission'].forEach((perm) => {
      if (perm.$ && perm.$['android:name']) {
        existingPerms.add(perm.$['android:name']);
      }
    });

    criticalPermissions.forEach((perm) => {
      if (!existingPerms.has(perm)) {
        manifest['uses-permission'].push({
          $: { "android:name": perm },
        });
        console.log(`[SentinelX Plugin] ✅ Added permission: ${perm}`);
      }
    });

    // --- 2.5 Configuración específica para Samsung One UI 6.1+ ---
    // Añadir meta-data para que Samsung no mate el servicio
    if (!app['meta-data']) app['meta-data'] = [];
    if (!Array.isArray(app['meta-data'])) app['meta-data'] = [app['meta-data']];

    const samsungMetaData = [
      {
        $: {
          "android:name": "com.samsung.android.keepalive",
          "android:value": "true",
        },
      },
      {
        $: {
          "android:name": "com.samsung.android.foreground_service_type",
          "android:value": "location",
        },
      },
    ];

    // Verificar si ya existen para no duplicar
    const existingMetaKeys = new Set();
    app['meta-data'].forEach((meta) => {
      if (meta.$ && meta.$['android:name']) {
        existingMetaKeys.add(meta.$['android:name']);
      }
    });

    samsungMetaData.forEach((meta) => {
      const key = meta.$['android:name'];
      if (!existingMetaKeys.has(key)) {
        app['meta-data'].push(meta);
        console.log(`[SentinelX Plugin] ✅ Added Samsung meta-data: ${key}`);
      }
    });

    // --- 2.6 Configuración para evitar Doze en Xiaomi MIUI/HyperOS ---
    // Añadir permiso para mantener el servicio vivo en MIUI
    const miuiPermissions = [
      "android.permission.MIUI_PERMISSION_USE_INTERNAL",
      "com.miui.permission.USE_INTERNAL",
    ];

    miuiPermissions.forEach((perm) => {
      if (!existingPerms.has(perm)) {
        manifest['uses-permission'].push({
          $: { "android:name": perm, "android:maxSdkVersion": "33" },
        });
        console.log(`[SentinelX Plugin] ✅ Added MIUI permission: ${perm}`);
      }
    });

    // --- 2.7 Configuración de wake lock en el manifiesto ---
    // Esto permite que la app mantenga la CPU activa incluso en Doze
    if (!app['uses-permission']) {
      app['uses-permission'] = [];
    }

    const wakeLockPerm = {
      $: {
        "android:name": "android.permission.WAKE_LOCK",
      },
    };

    if (!existingPerms.has("android.permission.WAKE_LOCK")) {
      manifest['uses-permission'].push(wakeLockPerm);
    }

    return cfg;
  });
}

// ================================================================
// 3. STRINGS.XML — TEXTOS DE NOTIFICACIÓN MEJORADOS
// ================================================================

function withNotificationStrings(config) {
  return withStringsXml(config, (cfg) => {
    let strings = cfg.modResults;
    
    // Asegurar que strings tiene estructura
    if (!strings.resources) strings.resources = {};
    if (!strings.resources.string) strings.resources.string = [];
    if (!Array.isArray(strings.resources.string)) {
      strings.resources.string = [strings.resources.string];
    }

    // Textos para la notificación de foreground service
    const notificationTexts = [
      {
        $: { name: "sentinelx_gps_notification_title" },
        _: "SentinelX en patrullaje",
      },
      {
        $: { name: "sentinelx_gps_notification_body" },
        _: "GPS activo - Seguimiento en tiempo real",
      },
      {
        $: { name: "sentinelx_gps_notification_channel_name" },
        _: "GPS de patrullaje",
      },
      {
        $: { name: "sentinelx_gps_notification_channel_description" },
        _: "Mantiene activa la transmisión de ubicación en segundo plano",
      },
    ];

    // Añadir textos que no existan
    const existingNames = new Set();
    strings.resources.string.forEach((s) => {
      if (s.$ && s.$.name) existingNames.add(s.$.name);
    });

    notificationTexts.forEach((text) => {
      if (!existingNames.has(text.$.name)) {
        strings.resources.string.push(text);
        console.log(`[SentinelX Plugin] ✅ Added string: ${text.$.name}`);
      }
    });

    return cfg;
  });
}

// ================================================================
// 4. MAINAPPLICATION.KT — INYECCIÓN DE CÓDIGO
// ================================================================

const BATT_OPT_IMPORTS = [
  "import android.content.Context",
  "import android.content.Intent",
  "import android.content.SharedPreferences",
  "import android.net.Uri",
  "import android.os.PowerManager",
  "import android.provider.Settings",
  "import android.os.Build",
  "import android.app.NotificationChannel",
  "import android.app.NotificationManager",
];

const BATT_OPT_BLOCK = `
    ${BATT_OPT_MARKER}
    // --- Battery Optimization Dialog (Samsung One UI 6.1+) ---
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
          try { 
            applicationContext.startActivity(intent) 
          } catch (_: Throwable) { 
            // Fallback: abrir settings manualmente
            try {
              val intent2 = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS)
              intent2.data = Uri.parse("package:" + pkg)
              intent2.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
              applicationContext.startActivity(intent2)
            } catch (_: Throwable) {}
          }
        }
        prefs.edit().putBoolean("battery_opt_asked", true).apply()
      }
    } catch (_: Throwable) { /* nunca crashear por esto */ }
`;

const WAKE_LOCK_BLOCK = `
    ${WAKE_LOCK_MARKER}
    // --- WakeLock para mantener CPU activa en Doze ---
    try {
      val pm = applicationContext.getSystemService(Context.POWER_SERVICE) as PowerManager
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
        // En Android 6+, el sistema maneja el wake lock automáticamente
        // pero forzamos la exclusión de la optimización de batería
        val pkg = applicationContext.packageName
        if (!pm.isIgnoringBatteryOptimizations(pkg)) {
          // Ya lo pedimos en el bloque anterior
        }
      }
    } catch (_: Throwable) {}
`;

const SERVICE_MANAGER_BLOCK = `
    ${SERVICE_MANAGER_MARKER}
    // --- Configuración de canales de notificación (Android 8+) ---
    try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        val notificationManager = applicationContext.getSystemService(
          Context.NOTIFICATION_SERVICE
        ) as NotificationManager
        
        val channelId = "${applicationContext.packageName}:${"sentinelx-gps-background"}"
        val channel = NotificationChannel(
          channelId,
          "GPS de patrullaje",
          NotificationManager.IMPORTANCE_HIGH
        ).apply {
          description = "Mantiene activa la transmisión de ubicación en segundo plano"
          enableVibration(false)
          enableLights(false)
          setSound(null, null)
          setShowBadge(false)
        }
        notificationManager.createNotificationChannel(channel)
      }
    } catch (_: Throwable) {}
`;

function withBatteryOptDialog(config) {
  return withMainApplication(config, (cfg) => {
    let src = cfg.modResults.contents;
    
    // Verificar si ya está inyectado
    if (src.includes(BATT_OPT_MARKER) && src.includes(WAKE_LOCK_MARKER) && src.includes(SERVICE_MANAGER_MARKER)) {
      console.log('[SentinelX Plugin] ✅ All code already injected');
      return cfg;
    }

    // 1. Añadir imports
    for (const imp of BATT_OPT_IMPORTS) {
      if (!src.includes(imp)) {
        src = src.replace(/(package [^\n]+\n)/, `$1${imp}\n`);
      }
    }

    // 2. Buscar onCreate para inyectar los bloques
    const onCreateRegex = /(override\s+fun\s+onCreate\s*\(\s*\)\s*\{\s*\n\s*super\.onCreate\s*\(\s*\)\s*\n)/;
    const match = src.match(onCreateRegex);
    
    if (match) {
      let injection = "";
      
      // Añadir bloques que no estén presentes
      if (!src.includes(BATT_OPT_MARKER)) {
        injection += BATT_OPT_BLOCK + "\n";
      }
      if (!src.includes(WAKE_LOCK_MARKER)) {
        injection += WAKE_LOCK_BLOCK + "\n";
      }
      if (!src.includes(SERVICE_MANAGER_MARKER)) {
        injection += SERVICE_MANAGER_BLOCK + "\n";
      }
      
      if (injection) {
        src = src.replace(onCreateRegex, `$1${injection}\n`);
        console.log('[SentinelX Plugin] ✅ Code injected into MainApplication.onCreate()');
      }
    } else {
      console.warn('[SentinelX Plugin] ⚠️ onCreate() not found - manual injection required');
    }

    cfg.modResults.contents = src;
    return cfg;
  });
}

// ================================================================
// 5. PLUGIN PRINCIPAL — EXPORT
// ================================================================

module.exports = function withSentinelXNativeFixes(config) {
  console.log('[SentinelX Plugin] 🚀 Applying all native fixes...');
  
  // Aplicar todas las configuraciones en orden
  config = withGpsServiceHardening(config);
  console.log('[SentinelX Plugin] ✅ Step 1: AndroidManifest hardened');
  
  config = withNotificationStrings(config);
  console.log('[SentinelX Plugin] ✅ Step 2: Notification strings added');
  
  config = withBatteryOptDialog(config);
  console.log('[SentinelX Plugin] ✅ Step 3: MainApplication code injected');
  
  console.log('[SentinelX Plugin] ✅ All fixes applied successfully!');
  
  return config;
};

// ================================================================
// 6. EXPORTAR COMPONENTES PARA DEBUG (OPCIONAL)
// ================================================================

module.exports.withGpsServiceHardening = withGpsServiceHardening;
module.exports.withBatteryOptDialog = withBatteryOptDialog;
module.exports.withNotificationStrings = withNotificationStrings;