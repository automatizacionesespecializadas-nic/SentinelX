/**
 * SentinelX — Expo Config Plugin para blindar el GPS background en Android.
 *
 *   1) Endurece <service LocationTaskService /> en AndroidManifest.xml con
 *      los 4 atributos esenciales para Android 14 (idempotente).
 *   2) Inyecta diálogo de Battery Optimization en MainApplication.kt.onCreate
 *      (única vez, persistido en SharedPreferences, defensive try/catch).
 *   3) (Opción A — Capa nativa) Inyecta un BroadcastReceiver Kotlin que
 *      escucha `android.intent.action.PHONE_STATE`. Cuando detecta
 *      `CALL_STATE_IDLE` (llamada finalizada), relanza el LocationTaskService
 *      con `startForegroundService()` para evitar el síntoma "Samsung One UI
 *      mata el FGS post-llamada VoIP de WhatsApp".
 *
 * Wiring en app.json (debe ir DESPUÉS de "expo-location"):
 *   "plugins": [ ..., "expo-location", "./plugins/withSentinelXNativeFixes" ]
 */

const fs = require("fs");
const path = require("path");
const {
  withAndroidManifest,
  withMainApplication,
  withDangerousMod,
  AndroidConfig,
} = require("@expo/config-plugins");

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
      // Android 14+: declarar AMBOS tipos para coexistir con VoIP de
      // WhatsApp/Telegram/Meet. `location` solo no es suficiente — el SO
      // arbitra recursos entre FGS y prioriza el audio call sobre el
      // tracking. Al añadir `connectedDevice` (interacción continua con
      // device externo: satélites GPS + torres celulares), Android lo
      // trata como prioritario sobre VoIP y NO mata el service durante
      // ni después de la llamada. Requiere FOREGROUND_SERVICE_CONNECTED_DEVICE
      // permission ya declarado en app.json.
      "android:foregroundServiceType": "location|connectedDevice",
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

// ─── 3a) Permiso READ_PHONE_STATE para que el receiver lea EXTRA_STATE ──────
function withPhoneStatePermission(config) {
  return withAndroidManifest(config, (cfg) => {
    const manifest = cfg.modResults;
    if (!manifest.manifest["uses-permission"]) {
      manifest.manifest["uses-permission"] = [];
    }
    if (!Array.isArray(manifest.manifest["uses-permission"])) {
      manifest.manifest["uses-permission"] = [manifest.manifest["uses-permission"]];
    }
    const permName = "android.permission.READ_PHONE_STATE";
    const exists = manifest.manifest["uses-permission"].some(
      (p) => p && p.$ && p.$["android:name"] === permName
    );
    if (!exists) {
      manifest.manifest["uses-permission"].push({ $: { "android:name": permName } });
    }
    return cfg;
  });
}

// ─── 3b) Declarar el <receiver> en el AndroidManifest ───────────────────────
function withPhoneStateReceiverManifest(config) {
  return withAndroidManifest(config, (cfg) => {
    const manifest = cfg.modResults;
    const app = AndroidConfig.Manifest.getMainApplicationOrThrow(manifest);
    if (!app.receiver) app.receiver = [];
    if (!Array.isArray(app.receiver)) app.receiver = [app.receiver];

    const receiverName = ".PhoneStateReceiver";
    const exists = app.receiver.find(
      (r) => r && r.$ && r.$["android:name"] === receiverName
    );
    if (exists) return cfg;

    app.receiver.push({
      $: {
        "android:name": receiverName,
        "android:enabled": "true",
        // exported=true necesario para recibir broadcasts del sistema.
        "android:exported": "true",
      },
      "intent-filter": [{
        $: { "android:priority": "999" },
        action: [{ $: { "android:name": "android.intent.action.PHONE_STATE" } }],
      }],
    });
    return cfg;
  });
}

// ─── 3c) Escribir el archivo Kotlin PhoneStateReceiver.kt ───────────────────
// Usamos withDangerousMod para escribir en el filesystem nativo durante el
// build. El archivo se materializa en:
//   android/app/src/main/java/<package_path>/PhoneStateReceiver.kt
function withPhoneStateReceiverSource(config) {
  return withDangerousMod(config, ["android", async (cfg) => {
    const packageName =
      (cfg.android && cfg.android.package) ||
      AndroidConfig.Package.getPackage(cfg) ||
      "com.sentinelx.app";
    const packagePath = packageName.replace(/\./g, "/");
    const targetDir = path.join(
      cfg.modRequest.platformProjectRoot,
      "app/src/main/java",
      packagePath
    );
    fs.mkdirSync(targetDir, { recursive: true });

    const kotlinSrc = `package ${packageName}

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.telephony.TelephonyManager
import android.util.Log
import androidx.work.OneTimeWorkRequest
import androidx.work.OutOfQuotaPolicy
import androidx.work.WorkManager

/**
 * SentinelX — PhoneStateReceiver (Opción A.2)
 *
 * Inyectado automáticamente por withSentinelXNativeFixes Config Plugin.
 * Escucha el broadcast del sistema android.intent.action.PHONE_STATE.
 *
 * Síntoma que resuelve: Samsung One UI 6.1 mata el LocationTaskService
 * inmediatamente después de que termina una llamada VoIP de WhatsApp/
 * Telegram/Meet, dejando los pings GPS muertos hasta el watchdog (15 min).
 *
 * Fix Android 12+ compliant: cuando detectamos transición a CALL_STATE_IDLE
 * (llamada terminó), ENCOLAMOS un OneTimeWorkRequest Expedited mediante
 * WorkManager. WorkManager tiene permisos especiales del SO para ejecutar
 * en background y puede lanzar foreground services SIN sufrir las
 * restricciones BAL (Background Activity Launch) que bloquean a un
 * BroadcastReceiver normal desde Android 12 (API 31).
 *
 * El Worker (GpsReviverWorker) hace el trabajo real de relanzar el
 * LocationTaskService. Si falla, WorkManager reintenta con backoff
 * exponencial automáticamente.
 */
class PhoneStateReceiver : BroadcastReceiver() {
    private val TAG = "SentinelXPhoneState"

    override fun onReceive(context: Context, intent: Intent) {
        try {
            val action = intent.action ?: return
            if (action != "android.intent.action.PHONE_STATE") return

            val state = intent.getStringExtra(TelephonyManager.EXTRA_STATE) ?: return
            Log.d(TAG, "Phone state changed: \$state")

            // Trackeamos en SharedPreferences si pasamos por OFFHOOK/RINGING,
            // para SOLO actuar en transiciones LLAMADA->IDLE (no en arranque).
            val prefs = context.getSharedPreferences(
                "sentinelx_native_prefs", Context.MODE_PRIVATE
            )

            when (state) {
                TelephonyManager.EXTRA_STATE_OFFHOOK,
                TelephonyManager.EXTRA_STATE_RINGING -> {
                    prefs.edit().putBoolean("phone_was_active", true).apply()
                    Log.d(TAG, "Llamada activa registrada en SharedPreferences")
                }
                TelephonyManager.EXTRA_STATE_IDLE -> {
                    val wasActive = prefs.getBoolean("phone_was_active", false)
                    if (!wasActive) {
                        Log.d(TAG, "IDLE sin llamada previa (boot/refresh), ignorar")
                        return
                    }
                    // Transición LLAMADA -> IDLE confirmada.
                    prefs.edit().putBoolean("phone_was_active", false).apply()
                    Log.d(TAG, "Llamada FINALIZADA. Encolando GpsReviverWorker...")
                    try {
                        // KEY FIX Android 12+: NO llamar startForegroundService
                        // directo desde aquí — está bloqueado por restricción
                        // BAL (Background Activity Launch). En su lugar
                        // encolamos un Worker Expedited, que sí tiene
                        // permisos del SO para lanzar foreground services.
                        // Usamos OneTimeWorkRequest.Builder (Java-style API,
                        // 100% compatible con work-runtime SIN -ktx) en vez
                        // del DSL Kotlin OneTimeWorkRequestBuilder<T>().
                        val workRequest = OneTimeWorkRequest.Builder(GpsReviverWorker::class.java)
                            .setExpedited(OutOfQuotaPolicy.RUN_AS_NON_EXPEDITED_WORK_REQUEST)
                            .build()
                        WorkManager.getInstance(context).enqueue(workRequest)
                        Log.d(TAG, "GpsReviverWorker encolado OK")
                    } catch (e: Throwable) {
                        Log.e(TAG, "Falló enqueue del Worker: \${e.message}")
                    }
                }
            }
        } catch (e: Throwable) {
            // Nunca crashear el proceso del sistema por esto.
            Log.e(TAG, "onReceive crash: \${e.message}")
        }
    }
}
`;

    const targetFile = path.join(targetDir, "PhoneStateReceiver.kt");
    fs.writeFileSync(targetFile, kotlinSrc, "utf8");

    // ─── ESCRIBIR EL WORKER KOTLIN (GpsReviverWorker.kt) ────────────────
    // Este es el componente clave para superar BAL en Android 12+.
    // El Worker corre con permisos elevados del SO vía WorkManager y
    // PUEDE llamar startForegroundService aunque venga de background.
    const workerSrc = `package ${packageName}

import android.content.Context
import android.content.Intent
import android.util.Log
import androidx.core.content.ContextCompat
import androidx.work.Worker
import androidx.work.WorkerParameters

/**
 * SentinelX — GpsReviverWorker (Opción A.2)
 *
 * Worker Expedited de WorkManager. Disparado por PhoneStateReceiver al
 * detectar fin de llamada VoIP. Su único trabajo es relanzar el
 * LocationTaskService de expo-location vía ContextCompat.startForegroundService.
 *
 * Por qué funciona donde el receiver directo falla:
 *   Android 12+ (API 31) bloquea startForegroundService desde un
 *   BroadcastReceiver en background (restricción BAL). PERO un Worker
 *   Expedited tiene permisos especiales del SO para ejecutarse en
 *   background y, dentro de su contexto, PUEDE lanzar foreground services.
 *   Esto es lo que apps como Strava, Telegram y Glympse usan.
 *
 * Implementación con Worker síncrono (no CoroutineWorker) para máxima
 * compatibilidad con cualquier versión de work-runtime sin necesidad de
 * dependencia adicional de kotlinx-coroutines.
 *
 * Si startForegroundService falla por cualquier motivo, retornamos
 * Result.retry() y WorkManager reintenta con backoff exponencial.
 */
class GpsReviverWorker(
    appContext: Context,
    workerParams: WorkerParameters,
) : Worker(appContext, workerParams) {

    private val TAG = "SentinelXGpsReviver"

    override fun doWork(): Result {
        return try {
            Log.d(TAG, "Worker corriendo. Relanzando LocationTaskService...")
            val ctx = applicationContext
            val svcIntent = Intent()
            svcIntent.setClassName(
                ctx.packageName,
                "expo.modules.location.LocationTaskService"
            )
            ContextCompat.startForegroundService(ctx, svcIntent)
            Log.d(TAG, "LocationTaskService relanzado OK desde Worker (BAL bypassed)")
            Result.success()
        } catch (e: Throwable) {
            Log.e(TAG, "Worker fail: \${e.message} — WorkManager reintentará")
            Result.retry()
        }
    }
}
`;
    const workerFile = path.join(targetDir, "GpsReviverWorker.kt");
    fs.writeFileSync(workerFile, workerSrc, "utf8");
    return cfg;
  }]);
}

// ─── 4) Inyectar dependencia WorkManager en app/build.gradle ────────────────
// La API de androidx.work no es exportada por expo-background-task al app
// module, aunque él la use internamente. Debemos declararla explícita en
// dependencies { } del build.gradle para que PhoneStateReceiver.kt y
// GpsReviverWorker.kt puedan resolver las clases OneTimeWorkRequest,
// OutOfQuotaPolicy, WorkManager, Worker, y WorkerParameters.
//
// FIX build v0.0.48 (EAS falló con "Unresolved reference 'Worker'"):
// Antes usábamos withAppBuildGradle (mod tipado). Problema: modifica una
// representación interna del build.gradle, pero el autolinking de Expo
// regenera el archivo DESPUÉS de nuestros mods, sobrescribiendo la
// dependencia inyectada. Los .kt sí se escribían (visible en logs de EAS),
// pero al compilar no se resolvían las clases androidx.work.
//
// Solución: usar withDangerousMod. Los dangerous mods corren AL FINAL de
// la generación nativa, cuando app/build.gradle ya está materializado en
// disco. Editamos el archivo directamente con fs.writeFileSync, así
// GARANTIZAMOS que nadie lo sobrescribe después.
const WORKMANAGER_DEP = 'implementation("androidx.work:work-runtime:2.9.1")';
const WORKMANAGER_MARKER = "// SentinelX-workmanager-dep v2";

function withWorkManagerDependency(config) {
  return withDangerousMod(config, ["android", async (cfg) => {
    const buildGradlePath = path.join(
      cfg.modRequest.platformProjectRoot,
      "app",
      "build.gradle"
    );
    if (!fs.existsSync(buildGradlePath)) {
      console.warn(
        "[withSentinelXNativeFixes] app/build.gradle no existe todavía; skip"
      );
      return cfg;
    }
    let contents = fs.readFileSync(buildGradlePath, "utf8");

    // Idempotencia: si ya está inyectada (por ejemplo re-run de prebuild),
    // no duplicar.
    if (contents.includes(WORKMANAGER_MARKER)) {
      console.log(
        "[withSentinelXNativeFixes] androidx.work ya inyectado; skip"
      );
      return cfg;
    }

    // Estrategia: encontrar el ÚLTIMO bloque `dependencies {` del archivo.
    // En android/app/build.gradle el bloque final SIEMPRE es el del app
    // module (los bloques `buildscript` viven en el project-level gradle,
    // no aquí, pero por si acaso). lastIndexOf garantiza que golpeamos el
    // correcto.
    const marker = "dependencies {";
    const lastIdx = contents.lastIndexOf(marker);
    if (lastIdx === -1) {
      console.warn(
        "[withSentinelXNativeFixes] No se encontró 'dependencies {' en app/build.gradle. " +
        "Kotlin compilará sin androidx.work y va a FALLAR."
      );
      return cfg;
    }

    // Insertamos justo después de la apertura del bloque, en su propia línea.
    const insertAt = lastIdx + marker.length;
    const injection =
      `\n    ${WORKMANAGER_MARKER}\n    ${WORKMANAGER_DEP}`;
    contents = contents.slice(0, insertAt) + injection + contents.slice(insertAt);

    fs.writeFileSync(buildGradlePath, contents, "utf8");
    console.log(
      "[withSentinelXNativeFixes] ✔ androidx.work:work-runtime:2.9.1 inyectado en app/build.gradle"
    );
    return cfg;
  }]);
}

module.exports = function withSentinelXNativeFixes(config) {
  config = withGpsServiceHardening(config);
  config = withBatteryOptDialog(config);
  // Opción A.2 — Capa nativa anti-Samsung-kill (WorkManager Expedited)
  config = withPhoneStatePermission(config);
  config = withPhoneStateReceiverManifest(config);
  config = withPhoneStateReceiverSource(config);
  config = withWorkManagerDependency(config);
  return config;
};
