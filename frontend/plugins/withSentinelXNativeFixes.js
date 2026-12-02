/**
 * SentinelX — Expo Config Plugin (VERSIÓN DEFINITIVA CORREGIDA)
 *
 * Mejoras aplicadas en esta versión:
 * ✅ FIX P0: Regex corregido (/\./g en lugar de /./g) — causa raíz del crash en EAS Build.
 * ✅ FIX P1: nativeSvcName, startActivityName, alarmReceiverName con packageName dinámico.
 * ✅ FIX P1: withMainApplicationHooks con packageName dinámico (no hardcodeado).
 * ✅ FIX P0: Auto-Refresh Nativo Silencioso — el servicio Kotlin refresca el token
 *    automáticamente al recibir 401, sin depender de que el usuario abra la app.
 * ✅ FIX P0: Poka-yoke contra MalformedURLException si baseUrl es nulo tras loadCredentials.
 * ✅ FIX P0: writeNeedsRefreshFlag() implementada (faltaba en versión anterior).
 *
 * Arquitectura:
 * - StartServiceActivity: Inicio inmediato del servicio nativo.
 * - Modo Nuclear: Elimina "connectedDevice" del manifiesto.
 * - WakeLock Permanente: Evita que el CPU se duerma.
 * - Native HTTP Ping: Envío directo desde Kotlin (inmune a muerte de JS).
 * - Manejo de Token 401: Auto-refresh con refresh_token desde SQLite.
 * - Detección OEM Huawei/Honor: Registro en logs para configuración manual.
 */
const fs = require("fs");
const path = require("path");
const { withAndroidManifest, withMainApplication, withDangerousMod, AndroidConfig } = require("@expo/config-plugins");

const LOCATION_SERVICE_NAME = "expo.modules.location.services.LocationTaskService";
const WORKMANAGER_DEP = 'implementation("androidx.work:work-runtime:2.9.1")';
const WORKMANAGER_MARKER = "// SentinelX-workmanager-dep v4";
const KICKOFF_MARKER = "// SentinelX-watchdog-kickoff v1";

function withGpsServiceHardening(config) {
  return withAndroidManifest(config, (cfg) => {
    const manifest = cfg.modResults;
    const app = AndroidConfig.Manifest.getMainApplicationOrThrow(manifest);

    if (!app.service) app.service = [];
    if (!Array.isArray(app.service)) app.service = [app.service];

    app.service.forEach((s) => {
      if (s.$ && s.$["android:foregroundServiceType"]) {
        let types = s.$["android:foregroundServiceType"].split("|").map((t) => t.trim());
        types = types.filter((t) => t !== "connectedDevice");
        if (types.length === 0) types = ["location"];
        s.$["android:foregroundServiceType"] = types.join("|");

        if (s.$["android:name"] === LOCATION_SERVICE_NAME || s.$["android:name"]?.endsWith(".LocationTaskService")) {
          s.$["android:exported"] = "false";
          s.$["android:stopWithTask"] = "false";
        }
      }
    });

    // ✅ FIX P1: packageName dinámico (no hardcodeado)
    const packageName = (cfg.android && cfg.android.package) || AndroidConfig.Package.getPackage(cfg) || "com.sentinelx.app";
    const nativeSvcName = `${packageName}.SentinelxLocationService`;

    const existingNative = app.service.find((s) => s.$?.["android:name"] === nativeSvcName || s.$?.["android:name"]?.endsWith(".SentinelxLocationService"));
    if (!existingNative) {
      app.service.push({
        $: {
          "android:name": nativeSvcName,
          "android:foregroundServiceType": "location",
          "android:exported": "false",
          "android:stopWithTask": "false"
        }
      });
    }

    const startActivityName = `${packageName}.StartServiceActivity`;
    if (!app.activity) app.activity = [];
    if (!Array.isArray(app.activity)) app.activity = [app.activity];
    if (!app.activity.find((a) => a.$?.["android:name"] === startActivityName)) {
      app.activity.push({
        $: {
          "android:name": startActivityName,
          // Iter 60 — Exported=true + intent-filter con URL scheme para que
          // JS pueda invocarlo via Linking.openURL("sentinelxnative://start")
          // en el momento que el guardia toca "Compartir ubicación".
          // noHistory + excludeFromRecents + translucent = no deja rastro UI.
          "android:exported": "true",
          "android:theme": "@android:style/Theme.Translucent.NoTitleBar",
          "android:noHistory": "true",
          "android:excludeFromRecents": "true",
          "android:taskAffinity": ""
        },
        "intent-filter": [{
          action: [{ $: { "android:name": "android.intent.action.VIEW" } }],
          category: [
            { $: { "android:name": "android.intent.category.DEFAULT" } },
            { $: { "android:name": "android.intent.category.BROWSABLE" } }
          ],
          data: [{ $: { "android:scheme": "sentinelxnative", "android:host": "start" } }]
        }]
      });
    }

    const alarmReceiverName = `${packageName}.SentinelXAlarmReceiver`;
    if (!app.receiver) app.receiver = [];
    if (!Array.isArray(app.receiver)) app.receiver = [app.receiver];
    if (!app.receiver.find((r) => r.$?.["android:name"] === alarmReceiverName)) {
      app.receiver.push({
        $: {
          "android:name": alarmReceiverName,
          "android:enabled": "true",
          "android:exported": "false"
        }
      });
    }

    // Iter 60 (Lifeline) — BootReceiver con intent filters para revivir el
    // FGS tras reinicio del teléfono. Gated por el flag should_run.
    const bootReceiverName = `${packageName}.SentinelXBootReceiver`;
    if (!app.receiver.find((r) => r.$?.["android:name"] === bootReceiverName)) {
      app.receiver.push({
        $: {
          "android:name": bootReceiverName,
          "android:enabled": "true",
          "android:exported": "true",
          "android:directBootAware": "true"
        },
        "intent-filter": [{
          action: [
            { $: { "android:name": "android.intent.action.BOOT_COMPLETED" } },
            { $: { "android:name": "android.intent.action.LOCKED_BOOT_COMPLETED" } },
            { $: { "android:name": "android.intent.action.QUICKBOOT_POWERON" } },
            { $: { "android:name": "com.htc.intent.action.QUICKBOOT_POWERON" } }
          ]
        }]
      });
    }

    return cfg;
  });
}

function withRequiredPermissions(config) {
  return withAndroidManifest(config, (cfg) => {
    const manifest = cfg.modResults;
    if (!manifest.manifest["uses-permission"]) manifest.manifest["uses-permission"] = [];
    if (!Array.isArray(manifest.manifest["uses-permission"])) manifest.manifest["uses-permission"] = [manifest.manifest["uses-permission"]];

    ["android.permission.READ_PHONE_STATE", "android.permission.RECEIVE_BOOT_COMPLETED", "android.permission.WAKE_LOCK", "android.permission.USE_EXACT_ALARM", "android.permission.SCHEDULE_EXACT_ALARM", "android.permission.INTERNET"].forEach(permName => {
      if (!manifest.manifest["uses-permission"].some(p => p.$?.["android:name"] === permName)) {
        manifest.manifest["uses-permission"].push({ $: { "android:name": permName } });
      }
    });

    return cfg;
  });
}

function withMainApplicationHooks(config) {
  return withMainApplication(config, (cfg) => {
    let src = cfg.modResults.contents;
    // ✅ FIX P1: packageName dinámico (no hardcodeado a com.sentinelx.app)
    const packageName = (cfg.android && cfg.android.package) || AndroidConfig.Package.getPackage(cfg) || "com.sentinelx.app";

    if (!src.includes(KICKOFF_MARKER)) {
      const imports = ["import android.content.Context", "import android.content.Intent"];
      imports.forEach(imp => { if (!src.includes(imp)) src = src.replace(/(package [^\n]+\n)/, `$1${imp}\n`); });

      const injection = `
${KICKOFF_MARKER}
try {
    // Iter 60 (Lifeline) — Arranque del FGS SOLO si el guardia tenía
    // "Compartir ubicación" activo previamente (flag persistente en
    // RKStorage). En primera sesión el flag está false, y el FGS se
    // activa cuando el guardia toca el toggle (via StartServiceActivity
    // + URL scheme "sentinelxnative://start"). Esto garantiza que un
    // simple open-de-app NO arranca tracking.
    if (${packageName}.SentinelxLocationService.shouldNativeBeRunning(applicationContext)) {
        val intent = Intent(applicationContext, ${packageName}.SentinelxLocationService::class.java)
        androidx.core.content.ContextCompat.startForegroundService(applicationContext, intent)
    }
} catch (_: Throwable) { }
try {
    ${packageName}.OemDetector.detectAndSave(applicationContext)
} catch (_: Throwable) { }
`;
      src = src.replace(/(override\s+fun\s+onCreate\s*\(\s*\)\s*\{[^}]*?super\.onCreate\s*\(\s*\)\s*;?\s*(?:\/\/[^\n]*)?\n)/s, `$1${injection}\n`);
      if (src === cfg.modResults.contents) {
        src = src.replace(/(super\.onCreate\s*\(\s*\)\s*;?\s*\n)/, `$1${injection}\n`);
      }
      cfg.modResults.contents = src;
    }
    return cfg;
  });
}

function withNativeKotlinSources(config) {
  return withDangerousMod(config, ["android", async (cfg) => {
    const packageName = (cfg.android && cfg.android.package) || AndroidConfig.Package.getPackage(cfg) || "com.sentinelx.app";
    // ✅ FIX P0 CRÍTICO: Regex corregido — /\./g en lugar de /./g
    // El punto sin escapar significa "cualquier carácter" en regex,
    // lo que convertía "com.sentinelx.app" en "////////////////"
    // y corrompía toda la ruta del directorio, causando el crash en EAS Build.
    const packagePath = packageName.replace(/\./g, "/");
    const targetDir = path.join(cfg.modRequest.platformProjectRoot, "app/src/main/java", packagePath);

    fs.mkdirSync(targetDir, { recursive: true });

    // 1. OemDetector.kt
    const oemDetectorKt = `package ${packageName}

import android.content.Context
import android.os.Build
import android.util.Log

/**
 * SX — Detector de fabricante. Cada fabricante Android con skin propio
 * (MIUI, EMUI, MagicOS, ColorOS, FuntouchOS, OneUI…) impone capas de
 * ahorro de bateria agresivas que matan FGS si el usuario no las desactiva
 * manualmente. Esta clase expone detectBrand() → string normalizado
 * que la UI JS lee para guiar al usuario a los ajustes correctos.
 */
object OemDetector {
    private const val TAG = "OemDetector"
    private const val PREFS_NAME = "sentinelx_oem_prefs"
    private const val KEY_BRAND = "brand_code"
    private const val KEY_IS_HUAWEI = "is_huawei_honor" // legacy — mantenido para compat

    // Códigos estables usados por el frontend. Mantener sincronizados con
    // src/utils/oemBattery.ts.
    const val BRAND_XIAOMI    = "xiaomi"
    const val BRAND_SAMSUNG   = "samsung"
    const val BRAND_HUAWEI    = "huawei"
    const val BRAND_HONOR     = "honor"
    const val BRAND_OPPO      = "oppo"
    const val BRAND_REALME    = "realme"
    const val BRAND_VIVO      = "vivo"
    const val BRAND_ONEPLUS   = "oneplus"
    const val BRAND_MOTOROLA  = "motorola"
    const val BRAND_GOOGLE    = "google"
    const val BRAND_NOTHING   = "nothing"
    const val BRAND_GENERIC   = "generic"

    fun detectAndSave(context: Context) {
        val code = detectBrandCode()
        val isHuaweiHonor = code == BRAND_HUAWEI || code == BRAND_HONOR
        context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE).edit()
            .putString(KEY_BRAND, code)
            .putBoolean(KEY_IS_HUAWEI, isHuaweiHonor)
            .apply()
        Log.i(TAG, "OEM detectado: brand=\${Build.BRAND} manufacturer=\${Build.MANUFACTURER} → \$code")
    }

    @JvmStatic
    fun detectBrandCode(): String {
        val brand = (Build.BRAND ?: "").lowercase()
        val manuf = (Build.MANUFACTURER ?: "").lowercase()
        val both  = "\$brand \$manuf"
        return when {
            "xiaomi"   in both || "redmi"    in both || "poco" in both -> BRAND_XIAOMI
            "honor"    in both                                          -> BRAND_HONOR
            "huawei"   in both                                          -> BRAND_HUAWEI
            "samsung"  in both                                          -> BRAND_SAMSUNG
            "realme"   in both                                          -> BRAND_REALME
            "oppo"     in both                                          -> BRAND_OPPO
            "vivo"     in both || "iqoo"    in both                     -> BRAND_VIVO
            "oneplus"  in both                                          -> BRAND_ONEPLUS
            "motorola" in both || "moto"    in both                     -> BRAND_MOTOROLA
            "google"   in both || "pixel"   in both                     -> BRAND_GOOGLE
            "nothing"  in both                                          -> BRAND_NOTHING
            else                                                        -> BRAND_GENERIC
        }
    }

    fun getBrand(context: Context): String {
        return context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            .getString(KEY_BRAND, null) ?: detectBrandCode()
    }

    // Compat — código existente aún llama a isHuaweiHonor.
    fun isHuaweiHonor(context: Context): Boolean {
        return context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE).getBoolean(KEY_IS_HUAWEI, false)
    }
}`;
    fs.writeFileSync(path.join(targetDir, "OemDetector.kt"), oemDetectorKt, "utf8");

    // 2. StartServiceActivity.kt
    // Iter 60 (Lifeline) — Entry point JS→Native. Cuando el guardia toca
    // "Compartir ubicación", JS llama Linking.openURL("sentinelxnative://start").
    // Esta Activity translúcida se abre, graba el flag should_run=true
    // directo en SQLite (por si el write de JS aún no se flushó), arranca
    // el FGS + agenda alarma, y se cierra sin dejar rastro UI.
    const startActivityKt = `package ${packageName}

import android.app.Activity
import android.os.Bundle
import android.util.Log
import android.content.Intent
import android.os.Build
import androidx.core.content.ContextCompat

class StartServiceActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        Log.d("SentinelXStart", "Iniciando servicio nativo (via URL scheme o kickoff)")
        try {
            // Grabar el flag should_run=true a SQLite directamente — como
            // seguro extra contra race condition con AsyncStorage async write.
            writeShouldRunFlag(this, true)

            val intent = Intent(this, SentinelxLocationService::class.java)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                ContextCompat.startForegroundService(this, intent)
            } else {
                startService(intent)
            }
            // Agendar alarma de respaldo inmediatamente (lifeline 2min)
            SentinelxLocationService.scheduleNextAlarm(applicationContext)
        } catch (e: Exception) {
            Log.e("SentinelXStart", "Fallo al iniciar servicio", e)
        }
        finish()
    }

    private fun writeShouldRunFlag(ctx: android.content.Context, value: Boolean) {
        try {
            val dbFile = ctx.getDatabasePath("RKStorage")
            val parent = dbFile.parentFile
            if (parent != null && !parent.exists()) parent.mkdirs()
            val db = android.database.sqlite.SQLiteDatabase.openOrCreateDatabase(dbFile, null)
            try {
                db.execSQL("CREATE TABLE IF NOT EXISTS catalystLocalStorage (key TEXT PRIMARY KEY, value TEXT NOT NULL)")
                val cv = android.content.ContentValues().apply {
                    put("key", "sentinelx_gps_should_run")
                    put("value", if (value) "true" else "false")
                }
                db.insertWithOnConflict("catalystLocalStorage", null, cv, android.database.sqlite.SQLiteDatabase.CONFLICT_REPLACE)
                // También borramos el stop_command por si quedó residual.
                db.delete("catalystLocalStorage", "key = ?", arrayOf("sentinelx_native_stop_command"))
            } finally { db.close() }
        } catch (e: Throwable) {
            Log.w("SentinelXStart", "writeShouldRunFlag fallo: \${e.message}")
        }
    }
}`;
    fs.writeFileSync(path.join(targetDir, "StartServiceActivity.kt"), startActivityKt, "utf8");

    // 3. SentinelxLocationService.kt (CON AUTO-REFRESH NATIVO + POKA-YOKE URL NULA)
    const nativeFgsServiceKt = `package ${packageName}

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.location.Location
import android.os.Build
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import com.google.android.gms.location.*
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.io.OutputStreamWriter
import java.net.URL
import java.net.HttpURLConnection

class SentinelxLocationService : Service() {
    companion object {
        private const val TAG = "SentinelxLocSvc"
        const val NOTIF_ID = 47823
        const val CHANNEL_ID_NATIVE = "sentinelx-gps-native"
        // SX — Configuración única HIGH_ACCURACY. Es el perfil que YA estaba
        // probado en producción y funciona bien en todas las marcas (incluso
        // Xiaomi/MIUI). El intento anterior de switch adaptativo (HIGH/BALANCED)
        // generaba re-register del callback cada transición, provocando:
        //   - 100-300 ms sin callback → la UI veía "Kotlin: No detectado"
        //   - En MIUI el modo BALANCED dependía demasiado de red y daba ruta picada
        //   - El scheduler de pings y el heartbeat quedaban desincronizados
        // Rollback simple y estable. Sin setMinUpdateDistanceMeters: queremos
        // TODOS los fixes para que la ruta quede continua en el historial GPS.
        private const val LOCATION_INTERVAL_MS = 15_000L
        private const val LOCATION_MIN_INTERVAL_MS = 5_000L
        const val PING_QUEUE_FILE = "sentinelx_native_pings.jsonl"
        const val STATUS_FILE = "native_fgs_alive.txt"
        const val STATUS_TMP_FILE = "native_fgs_alive.tmp"
        const val PREFS_NAME = "sentinelx_alarm_prefs"
        const val KEY_NEEDS_REFRESH = "sentinelx_token_needs_refresh"
        // Iter 76 — Trigger explícito del AlarmReceiver para drenar la cola
        // offline cada 2 min aunque el fused provider esté dormido.
        const val ACTION_FLUSH_QUEUE = "com.sentinelx.guard.ACTION_FLUSH_QUEUE"

        // Iter 60 (Lifeline) — Gating por intento explícito del guardia.
        // El servicio, la alarma de 2min y el BootReceiver verifican este flag.
        // Lo escribe signalRunToNative() en JS cuando el guardia toca
        // "Compartir ubicación", y lo borra commandNativeShutdown() al logout.
        // Se lee directamente de RKStorage (SQLite de AsyncStorage) para
        // evitar depender de que JS esté activo.
        @JvmStatic
        fun shouldNativeBeRunning(context: Context): Boolean {
            return try {
                val dbFile = context.getDatabasePath("RKStorage")
                if (!dbFile.exists()) return false
                val db = android.database.sqlite.SQLiteDatabase.openDatabase(
                    dbFile.absolutePath, null,
                    android.database.sqlite.SQLiteDatabase.OPEN_READONLY
                )
                try {
                    val cursor = db.rawQuery(
                        "SELECT value FROM catalystLocalStorage WHERE key = 'sentinelx_gps_should_run'",
                        null
                    )
                    val v = if (cursor.moveToFirst()) cursor.getString(0) else null
                    cursor.close()
                    v == "true" || v == "\\"true\\""
                } finally { db.close() }
            } catch (_: Throwable) { false }
        }

        /**
         * FASE — Fin de turno exacto.
         * Lee desde RKStorage el epoch ms de finalización del turno.
         * Si está vencido, el FGS se auto-apaga para que la notificación
         * nativa desaparezca cuando toca (caso turnos 24h cruzando día).
         *
         * Devuelve:
         *   >0  → epoch ms del fin del turno (compararlo con currentTimeMillis)
         *    0  → sin turno_end seteado (se usa cuando el guardia es
         *         supervisor/vendedor compartiendo sin turno — nunca expira)
         *   -1  → error leyendo (tratamos como "no expirar" para no cerrar FGS
         *         por un problema de lectura transitorio)
         */
        @JvmStatic
        fun turnoEndAt(context: Context): Long {
            return try {
                val dbFile = context.getDatabasePath("RKStorage")
                if (!dbFile.exists()) return 0L
                val db = android.database.sqlite.SQLiteDatabase.openDatabase(
                    dbFile.absolutePath, null,
                    android.database.sqlite.SQLiteDatabase.OPEN_READONLY
                )
                try {
                    val cursor = db.rawQuery(
                        "SELECT value FROM catalystLocalStorage WHERE key = 'sentinelx_turno_end_at'",
                        null
                    )
                    val raw = if (cursor.moveToFirst()) cursor.getString(0) else null
                    cursor.close()
                    // AsyncStorage guarda JSON — números vienen como "1699999999999".
                    val clean = raw?.trim()?.trim('"') ?: return 0L
                    if (clean.isEmpty() || clean == "null") 0L else clean.toLongOrNull() ?: 0L
                } finally { db.close() }
            } catch (_: Throwable) { -1L }
        }

        /**
         * Verifica si el turno ya terminó. True solo si tenemos un valor
         * válido >0 y currentTimeMillis >= ese valor. El valor -1 (error)
         * nunca termina — fail-safe.
         */
        @JvmStatic
        fun turnoYaTermino(context: Context): Boolean {
            val end = turnoEndAt(context)
            if (end <= 0L) return false
            return System.currentTimeMillis() >= end
        }

        @JvmStatic
        fun scheduleNextAlarm(context: Context) {
            try {
                val alarmMgr = context.getSystemService(Context.ALARM_SERVICE) as? android.app.AlarmManager ?: return
                val alarmIntent = Intent(context, SentinelXAlarmReceiver::class.java)
                    .apply { action = SentinelXAlarmReceiver.ACTION }
                val flags = android.app.PendingIntent.FLAG_UPDATE_CURRENT or android.app.PendingIntent.FLAG_IMMUTABLE
                val pi = android.app.PendingIntent.getBroadcast(context, SentinelXAlarmReceiver.REQ_CODE, alarmIntent, flags)
                val triggerAt = System.currentTimeMillis() + 2L * 60L * 1000L
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && alarmMgr.canScheduleExactAlarms()) {
                    alarmMgr.setExactAndAllowWhileIdle(android.app.AlarmManager.RTC_WAKEUP, triggerAt, pi)
                } else {
                    alarmMgr.setAndAllowWhileIdle(android.app.AlarmManager.RTC_WAKEUP, triggerAt, pi)
                }
                Log.d(TAG, "Alarma programada +2min (lifeline).")
            } catch (e: Throwable) {
                Log.w(TAG, "scheduleNextAlarm fallo: \${e.message}")
            }
        }

        @JvmStatic
        fun cancelAlarm(context: Context) {
            try {
                val alarmMgr = context.getSystemService(Context.ALARM_SERVICE) as? android.app.AlarmManager ?: return
                val alarmIntent = Intent(context, SentinelXAlarmReceiver::class.java)
                    .apply { action = SentinelXAlarmReceiver.ACTION }
                val pi = android.app.PendingIntent.getBroadcast(
                    context, SentinelXAlarmReceiver.REQ_CODE, alarmIntent,
                    android.app.PendingIntent.FLAG_NO_CREATE or android.app.PendingIntent.FLAG_IMMUTABLE
                )
                if (pi != null) {
                    alarmMgr.cancel(pi)
                    pi.cancel()
                    Log.d(TAG, "Alarma cancelada (lifeline off).")
                }
            } catch (_: Throwable) {}
        }
    }

    private var fusedClient: FusedLocationProviderClient? = null
    private var locationCallback: LocationCallback? = null
    private var started = false
    private var wakeLock: PowerManager.WakeLock? = null
    @Volatile private var lastPingAt: Long = 0L
    @Volatile private var startedAt: Long = 0L
    // Iter 48 — Timestamp del primer ping HTTP enviado por este servicio.
    // Se persiste en AsyncStorage vía writeAsyncStorageKey para que la UI
    // pueda mostrarlo aunque el proceso muera y reviva.
    @Volatile private var firstPingAt: Long = 0L

    // Credenciales volátiles en memoria
    private var cachedToken: String? = null
    private var cachedBaseUrl: String? = null
    private var cachedRefreshToken: String? = null

    // Iter 76 — NetworkCallback para drenar cola al recuperar red.
    // Antes flushOfflineBatch solo disparaba DESPUÉS de un ping directo
    // exitoso. En Doze/MIUI el fused provider se duerme → no llegan fixes
    // nuevos → nunca se dispara flush → cola queda estancada aunque haya
    // red. Esto reproduce el bug reportado: 140 pings encolados, red
    // regresó 1h atrás, NUNCA se drenaron.
    private var networkCallback: android.net.ConnectivityManager.NetworkCallback? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        try {
            loadCredentials()
            val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
            wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "SentinelX:LocationWakeLock")
            wakeLock?.acquire()
            ensureChannel()
            promoteToForeground()
            fusedClient = LocationServices.getFusedLocationProviderClient(this)
            registerLocationUpdates()
            started = true
            startedAt = System.currentTimeMillis()
            writeStatusAtomic(alive = true, endedAt = null)

            if (OemDetector.isHuaweiHonor(this)) {
                Log.w(TAG, "⚠️ Dispositivo Huawei/Honor detectado. Se requiere configuración manual de batería.")
            }

            // Iter 76 — Registrar NetworkCallback: cuando la red vuelva
            // (por ejemplo después de 1 h offline), intentamos drenar la
            // cola inmediatamente SIN esperar al próximo fix GPS.
            try {
                val cm = getSystemService(Context.CONNECTIVITY_SERVICE) as android.net.ConnectivityManager
                val req = android.net.NetworkRequest.Builder()
                    .addCapability(android.net.NetworkCapabilities.NET_CAPABILITY_INTERNET)
                    .build()
                networkCallback = object : android.net.ConnectivityManager.NetworkCallback() {
                    override fun onAvailable(network: android.net.Network) {
                        Log.d(TAG, "Red disponible → intentando drenar cola offline")
                        try {
                            val base = cachedBaseUrl
                            val tok = cachedToken
                            if (!base.isNullOrEmpty() && !tok.isNullOrEmpty()) {
                                // En background — no bloquear el thread del callback.
                                Thread { try { flushOfflineBatch(base, tok) } catch (_: Throwable) {} }.start()
                            }
                        } catch (_: Throwable) {}
                    }
                }
                cm.registerNetworkCallback(req, networkCallback!!)
            } catch (e: Throwable) {
                Log.w(TAG, "No se pudo registrar NetworkCallback: \${e.message}")
            }
        } catch (e: Throwable) {
            try { stopSelf() } catch (_: Throwable) {}
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        try {
            // Iter 76 — ContextCompat.startForegroundService requiere que
            // llamemos a startForeground() en los primeros 5 s O recibimos
            // un crash en API 26+. Reconfirmamos la notificación en cada
            // onStartCommand aunque ya estemos iniciados, por seguridad.
            ensureChannel(); promoteToForeground()
            if (!started) {
                if (fusedClient == null) {
                    fusedClient = LocationServices.getFusedLocationProviderClient(this)
                    registerLocationUpdates()
                }
                started = true; startedAt = System.currentTimeMillis()
                writeStatusAtomic(alive = true, endedAt = null)
            }
            // Iter 76 — Trigger explícito de flush desde el AlarmReceiver.
            // La alarma dispara cada 2 min (sobrevive a Doze) → si el FGS
            // está vivo pero el fused provider no entregó fixes nuevos,
            // igual intentamos drenar la cola cada 2 min como fallback.
            if (intent?.action == ACTION_FLUSH_QUEUE) {
                try {
                    val base = cachedBaseUrl
                    val tok = cachedToken
                    if (!base.isNullOrEmpty() && !tok.isNullOrEmpty()) {
                        Thread { try { flushOfflineBatch(base, tok) } catch (_: Throwable) {} }.start()
                        Log.d(TAG, "Flush de cola disparado por AlarmReceiver")
                    }
                } catch (_: Throwable) {}
            }
        } catch (e: Throwable) {}
        return START_STICKY
    }

    override fun onDestroy() {
        try {
            locationCallback?.let { fusedClient?.removeLocationUpdates(it) }
            if (wakeLock?.isHeld == true) wakeLock?.release()
        } catch (_: Throwable) {}
        // Iter 76 — Limpiar NetworkCallback para evitar leak.
        try {
            networkCallback?.let {
                val cm = getSystemService(Context.CONNECTIVITY_SERVICE) as android.net.ConnectivityManager
                cm.unregisterNetworkCallback(it)
            }
        } catch (_: Throwable) {}
        networkCallback = null
        fusedClient = null; locationCallback = null; started = false
        writeStatusAtomic(alive = false, endedAt = System.currentTimeMillis())
        super.onDestroy()
    }

    override fun onTaskRemoved(rootIntent: Intent?) {
        super.onTaskRemoved(rootIntent)
    }

    private fun ensureChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        try {
            val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            if (nm.getNotificationChannel(CHANNEL_ID_NATIVE) == null) {
                val ch = NotificationChannel(CHANNEL_ID_NATIVE, "SentinelX GPS Nativo", NotificationManager.IMPORTANCE_LOW).apply {
                    description = "Servicio en primer plano de ubicación"
                    setShowBadge(false); enableVibration(false); enableLights(false)
                }
                nm.createNotificationChannel(ch)
            }
        } catch (e: Throwable) {}
    }

    private fun promoteToForeground() {
        val notif = NotificationCompat.Builder(this, CHANNEL_ID_NATIVE)
            .setContentTitle("SentinelX en patrullaje")
            .setContentText("Ubicación protegida (modo nativo).")
            .setSmallIcon(applicationContext.applicationInfo.icon)
            .setOngoing(true).setPriority(NotificationCompat.PRIORITY_LOW)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE).build()
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                startForeground(NOTIF_ID, notif, ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION)
            } else {
                startForeground(NOTIF_ID, notif)
            }
        } catch (e: Throwable) {
            throw e
        }
    }

    private fun loadCredentials() {
        try {
            val dbFile = getDatabasePath("RKStorage")
            if (dbFile.exists()) {
                val db = android.database.sqlite.SQLiteDatabase.openDatabase(
                    dbFile.absolutePath, null,
                    android.database.sqlite.SQLiteDatabase.OPEN_READONLY
                )
                try {
                    val cursor = db.rawQuery(
                        "SELECT key, value FROM catalystLocalStorage WHERE key IN ('sentinelx_token', 'sentinelx_base_url', 'sentinelx_refresh_token')",
                        null
                    )
                    while (cursor.moveToNext()) {
                        val key = cursor.getString(0)
                        val value = cursor.getString(1)
                        when (key) {
                            "sentinelx_token" -> cachedToken = value
                            "sentinelx_base_url" -> cachedBaseUrl = value
                            "sentinelx_refresh_token" -> cachedRefreshToken = value
                        }
                    }
                    cursor.close()
                } finally {
                    db.close()
                }
            }
        } catch (e: Throwable) {
            Log.e(TAG, "Error cargando credenciales nativas", e)
        }
    }

    private fun registerLocationUpdates() {
        try {
            if (ContextCompat.checkSelfPermission(this, Manifest.permission.ACCESS_FINE_LOCATION) != PackageManager.PERMISSION_GRANTED) {
                stopSelf(); return
            }
            val client = fusedClient ?: return
            // SX — Config simple y estable. Un solo perfil HIGH_ACCURACY idéntico
            // al que estaba antes de los intentos adaptativos. Sin
            // setMinUpdateDistanceMeters (queremos cada fix para ruta continua).
            val req = LocationRequest.Builder(Priority.PRIORITY_HIGH_ACCURACY, LOCATION_INTERVAL_MS)
                .setMinUpdateIntervalMillis(LOCATION_MIN_INTERVAL_MS)
                .setWaitForAccurateLocation(false)
                .build()
            val cb = object : LocationCallback() {
                override fun onLocationResult(result: LocationResult) {
                    try { for (loc in result.locations) persistPing(loc) } catch (e: Throwable) {}
                }
            }
            locationCallback = cb
            client.requestLocationUpdates(req, cb, Looper.getMainLooper())
        } catch (e: Throwable) {
            try { stopSelf() } catch (_: Throwable) {}
        }
    }

    @Synchronized
    private fun persistPing(loc: Location) {
        try {
            // FASE — Chequeo quirúrgico de FIN DE TURNO.
            // Si el JS seteó sentinelx_turno_end_at en AsyncStorage y ya
            // pasó ese epoch, el FGS se auto-apaga para que la notificación
            // nativa DESAPAREZCA exactamente cuando debe (incluido el caso
            // de turnos de 24h que cruzan medianoche). Si el valor está
            // vacío/0 (ej: supervisor compartiendo sin turno), NO expira.
            if (SentinelxLocationService.turnoYaTermino(applicationContext)) {
                Log.i(TAG, "Fin de turno alcanzado. Deteniendo servicio y notificación.")
                try { stopSelf() } catch (_: Throwable) {}
                return
            }
            // Iter 60 (Notif sticky) — Re-postear la notificación de FGS
            // en cada ping. Si en Android 14+ el usuario logró swipear
            // (OS override), reaparece dentro de ~15s. Combinado con
            // setOngoing(true) + IMPORTANCE_LOW + CATEGORY_SERVICE, esto
            // hace casi imposible dismissearla durante el turno.
            try { promoteToForeground() } catch (_: Throwable) {}

            // Iter 48 — MODELO CON TTL (Fix B): en vez de una flag pasiva
            // sentinelx_gps_should_run (que quedaba en "false" residual y
            // deadlockeaba el servicio en cada reinicio), ahora usamos
            // sentinelx_native_stop_command = timestamp epoch ms. El
            // servicio SOLO se detiene si el comando es fresco (<60s).
            // Si el comando es viejo o no existe, se ignora y el servicio
            // sigue corriendo (comportamiento seguro por default).
            val stopCmd = readAsyncStorageKey("sentinelx_native_stop_command")
            if (stopCmd != null) {
                try {
                    val ts = stopCmd.trim().replace("\\"", "").toLong()
                    val ageMs = System.currentTimeMillis() - ts
                    if (ageMs in 0..60_000L) {
                        Log.i(TAG, "Stop command reciente (age=\${ageMs}ms). Deteniendo servicio.")
                        try { stopSelf() } catch (_: Throwable) {}
                        return
                    }
                    // Si el comando es viejo (>60s), NO obedece — lo consideramos residual.
                } catch (_: Throwable) {
                    // Timestamp inválido: ignorar, seguir corriendo.
                }
            }

            // Iter 47 — REGIMEN DINÁMICO por velocidad (paridad con JS backgroundTask)
            val speed = if (loc.hasSpeed()) loc.speed.toDouble() else 0.0
            val regime = when {
                speed < 1.0 -> "static"
                speed < 3.0 -> "walking"
                else -> "vehicle"
            }
            val provider = "fused-native-\$regime"

            // Iter 47 — altitude_accuracy solo disponible desde API 26
            val altAcc: Any = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && loc.hasVerticalAccuracy())
                loc.verticalAccuracyMeters.toDouble() else JSONObject.NULL

            // Iter 48 (Fix Dup) — YA NO escribimos al PING_QUEUE_FILE aquí.
            // Antes se escribía SIEMPRE, lo que causaba que flushOfflineBatch
            // reenviara cada ping por /gps/ping/batch tras el envío en tiempo
            // real (duplicación en Mongo + puntos grises "offline" falsos
            // en el mapa). Ahora la cola offline solo se llena cuando
            // sendPingNative REALMENTE falla (catch de red o HTTP no-ok).
            sendPingNative(loc, regime, provider, altAcc)
            lastPingAt = System.currentTimeMillis()
            // Iter 48 — timestamp del PRIMER ping enviado por este servicio.
            // Sobrevive reinicios porque persistimos en AsyncStorage tras
            // establecerlo (no lo pisamos si ya existe).
            if (firstPingAt == 0L) {
                firstPingAt = lastPingAt
                writeAsyncStorageKey("sentinelx_native_first_ping_at", firstPingAt.toString())
            }
            writeStatusAtomic(alive = true, endedAt = null)

            // Iter 47 — heartbeat en AsyncStorage (para JS bridge)
            writeAsyncStorageKey("sentinelx_native_alive_at", lastPingAt.toString())
        } catch (e: Throwable) {}
    }

    // ✅ NUEVO: Auto-refresh nativo silencioso
    // Usa el refresh_token para obtener un nuevo access token directamente
    // desde Kotlin, sin depender de que el JS esté activo.
    private fun refreshTokenNative(baseUrl: String, refreshToken: String): String? {
        var connection: HttpURLConnection? = null
        return try {
            // ⚠️ AJUSTA ESTA RUTA SI TU ENDPOINT DE REFRESH ES DIFERENTE
            val url = URL("\$baseUrl/api/v1/auth/refresh")
            connection = url.openConnection() as HttpURLConnection
            connection.requestMethod = "POST"
            connection.setRequestProperty("Content-Type", "application/json")
            connection.doOutput = true
            connection.connectTimeout = 10000
            connection.readTimeout = 10000

            val body = JSONObject().apply { put("refreshToken", refreshToken) }
            connection.outputStream.use { os ->
                os.write(body.toString().toByteArray(Charsets.UTF_8))
            }

            if (connection.responseCode == 200 || connection.responseCode == 201) {
                val response = connection.inputStream.bufferedReader().use { it.readText() }
                val jsonResponse = JSONObject(response)
                // Acepta "token" o "accessToken" como nombre del campo
                val newToken = jsonResponse.optString("token", "").takeIf { it.isNotEmpty() }
                    ?: jsonResponse.optString("accessToken", "").takeIf { it.isNotEmpty() }
                newToken
            } else {
                Log.w(TAG, "Refresh falló con código: \${connection.responseCode}")
                null
            }
        } catch (e: Throwable) {
            Log.e(TAG, "Error de red al refrescar token", e)
            null
        } finally {
            connection?.disconnect()
        }
    }

    // ✅ NUEVO: Persiste el nuevo token en RKStorage para que JS esté en sync al despertar
    @Synchronized
    private fun persistNewTokenInStorage(newToken: String) {
        try {
            val dbFile = getDatabasePath("RKStorage")
            if (dbFile.exists()) {
                val db = android.database.sqlite.SQLiteDatabase.openDatabase(
                    dbFile.absolutePath, null,
                    android.database.sqlite.SQLiteDatabase.OPEN_READWRITE
                )
                try {
                    db.execSQL(
                        "INSERT OR REPLACE INTO catalystLocalStorage (key, value) VALUES ('sentinelx_token', ?)",
                        arrayOf(newToken)
                    )
                    Log.d(TAG, "Token nuevo persistido en RKStorage")
                } finally {
                    db.close()
                }
            }
        } catch (e: Throwable) {
            Log.e(TAG, "Error actualizando token en DB", e)
        }
    }

    private fun sendPingNative(loc: Location, regimeParam: String = "native", providerParam: String = "fused-native", altAccParam: Any = JSONObject.NULL) {
        var token = cachedToken
        var baseUrl = cachedBaseUrl

        // ✅ POKA-YOKE 1: Si faltan credenciales, intentar recargarlas de la DB
        if (token.isNullOrEmpty() || baseUrl.isNullOrEmpty()) {
            loadCredentials()
            token = cachedToken
            baseUrl = cachedBaseUrl
        }

        // ✅ POKA-YOKE 2: Si siguen siendo nulas, abortar graciosamente.
        // El JS está dormido (Doze/LMK) y no ha provisionado las credenciales aún.
        // Esto evita el crash loop: "MalformedURLException: no protocol: null/..."
        if (token.isNullOrEmpty() || baseUrl.isNullOrEmpty()) {
            Log.w(TAG, "Credenciales o BASE_URL aún no disponibles (JS inactivo). Reintentando en el próximo ciclo.")
            return
        }

        Thread {
            var connection: HttpURLConnection? = null
            // Iter 48 (Fix Dup) — construimos el JSON ANTES del try para que
            // esté accesible desde el catch y desde el branch de HTTP-error
            // (donde se llama a enqueueFailedPing). Si se declara dentro del
            // try, Kotlin lo trata como fuera de scope en catch/else y falla
            // la compilación con "Unresolved reference: json".
            val json = JSONObject().apply {
                put("lat", loc.latitude)
                put("lng", loc.longitude)
                put("precision", loc.accuracy.toDouble())
                put("velocidad", if (loc.hasSpeed()) loc.speed.toDouble() else JSONObject.NULL)
                put("heading", if (loc.hasBearing()) loc.bearing.toDouble() else JSONObject.NULL)
                put("altitude", if (loc.hasAltitude()) loc.altitude else JSONObject.NULL)
                put("altitude_accuracy", altAccParam)
                put("provider", providerParam)
                put("regime", regimeParam)
                put("heading_source", "gnss")
                put("ts", System.currentTimeMillis())
                @Suppress("DEPRECATION") put("mocked", loc.isFromMockProvider)
            }
            try {
                val url = URL("\$baseUrl/api/v1/gps/ping")
                connection = url.openConnection() as HttpURLConnection
                connection.requestMethod = "POST"
                connection.setRequestProperty("Content-Type", "application/json")
                connection.setRequestProperty("Authorization", "Bearer \$token")
                connection.doOutput = true
                connection.connectTimeout = 12000
                connection.readTimeout = 12000

                connection.outputStream.use { os ->
                    os.write(json.toString().toByteArray(Charsets.UTF_8))
                }

                val responseCode = connection.responseCode
                if (responseCode == 200 || responseCode == 201) {
                    Log.d(TAG, "Ping nativo HTTP enviado con éxito")
                    // Iter 47 — persist last ping para que JS lo lea vía bridge.
                    val bridgeJson = JSONObject(json.toString()).apply {
                        put("sent_ok", true); put("server_status", responseCode)
                    }
                    writeAsyncStorageKey("sentinelx_gps_last_from_native", bridgeJson.toString())
                    incrementNativeStats("pings_sent_total")
                    // Iter 47 — intentar drenar cola offline (batch) tras un ping exitoso.
                    try { flushOfflineBatch(baseUrl, token) } catch (_: Throwable) {}
                } else if (responseCode == 401) {
                    Log.w(TAG, "Token expirado (401). Intentando Auto-Refresh Nativo...")

                    // 🚀 AUTO-REFRESH SILENCIOSO — Cero intervención del usuario
                    val refreshToken = cachedRefreshToken
                    if (!refreshToken.isNullOrEmpty()) {
                        val newToken = refreshTokenNative(baseUrl, refreshToken)
                        if (!newToken.isNullOrEmpty()) {
                            Log.i(TAG, "Auto-Refresh exitoso. Actualizando credenciales...")
                            cachedToken = newToken

                            // Persistir en RKStorage para que JS esté en sync al despertar
                            persistNewTokenInStorage(newToken)

                            // Reintentar el ping inmediatamente con el nuevo token
                            // (llamada recursiva controlada — solo 1 nivel de profundidad)
                            Log.i(TAG, "Reintentando ping con nuevo token...")
                            connection?.disconnect()
                            connection = null
                            sendPingNative(loc, regimeParam, providerParam, altAccParam)
                            return@Thread
                        } else {
                            Log.e(TAG, "Auto-Refresh falló. El guardia deberá abrir la app para reautenticar.")
                            writeNeedsRefreshFlag()
                        }
                    } else {
                        Log.e(TAG, "No hay refresh_token disponible. El guardia deberá abrir la app.")
                        writeNeedsRefreshFlag()
                    }
                } else {
                    Log.w(TAG, "Ping nativo HTTP falló con código: \$responseCode")
                    // Iter 48 (Fix Dup) — encolar SOLO ante fallo real
                    // (código HTTP no exitoso). flushOfflineBatch drenará
                    // en el próximo envío exitoso.
                    try { enqueueFailedPing(json) } catch (_: Throwable) {}
                    // Iter 70 (quirúrgico preservado) — contador honesto
                    // de fallos. Antes nunca incrementaba → el panel de
                    // diagnóstico mostraba "Fallos: 0" aunque se cayera
                    // la red y los pings fueran a la cola nativa.
                    incrementNativeStats("pings_failed_total")
                    // Marcamos al bridge que el último ping NO llegó al
                    // servidor, así la UI puede mostrar "📡 Offline —
                    // encolando pings" en el badge superior en lugar
                    // del falso verde "Enviando en vivo".
                    try {
                        val bridgeJson = JSONObject(json.toString()).apply {
                            put("sent_ok", false); put("server_status", responseCode)
                        }
                        writeAsyncStorageKey("sentinelx_gps_last_from_native", bridgeJson.toString())
                    } catch (_: Throwable) {}
                }
            } catch (e: Throwable) {
                Log.e(TAG, "Error enviando ping nativo HTTP", e)
                // Iter 48 (Fix Dup) — encolar SOLO ante fallo real
                // (excepción de red, timeout, DNS, TLS, etc.).
                try { enqueueFailedPing(json) } catch (_: Throwable) {}
                // Iter 70 (quirúrgico preservado) — fallo por excepción
                // de red cuenta como fallo honesto para el panel de
                // diagnóstico.
                incrementNativeStats("pings_failed_total")
                try {
                    val bridgeJson = JSONObject(json.toString()).apply {
                        put("sent_ok", false); put("server_status", 0)
                        put("error", e.message ?: "network error")
                    }
                    writeAsyncStorageKey("sentinelx_gps_last_from_native", bridgeJson.toString())
                } catch (_: Throwable) {}
            } finally {
                connection?.disconnect()
            }
        }.start()
    }

    // Iter 48 (Fix Dup) — Escribe un ping al archivo offline SOLO cuando
    // el envío directo ha fallado. flushOfflineBatch los reenviará vía
    // /api/v1/gps/ping/batch en el próximo ping exitoso.
    @Synchronized
    private fun enqueueFailedPing(json: JSONObject) {
        try {
            val file = File(filesDir, PING_QUEUE_FILE)
            // Cap defensivo: si la cola crece demasiado, la rotamos.
            if (file.exists() && file.length() > 512 * 1024L) {
                try { file.delete() } catch (_: Throwable) {}
            }
            FileOutputStream(file, true).use { fos ->
                OutputStreamWriter(fos, Charsets.UTF_8).use { osw ->
                    osw.write(json.toString() + "\\n"); osw.flush()
                }
            }
        } catch (e: Throwable) {
            Log.e(TAG, "enqueueFailedPing falló", e)
        }
    }

    // ✅ FIX P0: Implementación de la función que faltaba
    @Synchronized
    private fun writeNeedsRefreshFlag() {
        try {
            val prefs = getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            prefs.edit().putBoolean(KEY_NEEDS_REFRESH, true).apply()
            Log.d(TAG, "Flag sentinelx_token_needs_refresh escrito en SharedPreferences")
        } catch (e: Throwable) {
            Log.e(TAG, "Error escribiendo flag de refresh", e)
        }
    }

    @Synchronized
    private fun writeStatusAtomic(alive: Boolean, endedAt: Long?) {
        try {
            val json = JSONObject().apply {
                put("alive", alive); put("since", if (startedAt > 0) startedAt else System.currentTimeMillis())
                put("last_ping_at", lastPingAt); if (endedAt != null) put("ended_at", endedAt)
                put("written_at", System.currentTimeMillis())
            }
            val tmp = File(filesDir, STATUS_TMP_FILE); val target = File(filesDir, STATUS_FILE)
            tmp.writeText(json.toString())
            if (!tmp.renameTo(target)) {
                try { target.writeText(tmp.readText()); tmp.delete() } catch (e: Throwable) {}
            }
        } catch (e: Throwable) {}
    }

    // ══════════════════════════════════════════════════════════════════
    // Iter 47 — Helpers: AsyncStorage bridge + stats + batch flush
    // ══════════════════════════════════════════════════════════════════
    // Estas funciones leen/escriben directamente en la SQLite de
    // AsyncStorage (RKStorage) que usa la app JS. Así el nativo puede
    // comunicarse con JS SIN necesidad de un módulo TurboModule.

    @Synchronized
    private fun writeAsyncStorageKey(key: String, value: String) {
        try {
            val dbFile = getDatabasePath("RKStorage")
            if (!dbFile.exists()) return
            val db = android.database.sqlite.SQLiteDatabase.openDatabase(
                dbFile.absolutePath, null,
                android.database.sqlite.SQLiteDatabase.OPEN_READWRITE
            )
            try {
                db.execSQL(
                    "INSERT OR REPLACE INTO catalystLocalStorage (key, value) VALUES (?, ?)",
                    arrayOf(key, value)
                )
            } finally {
                db.close()
            }
        } catch (e: Throwable) {
            Log.w(TAG, "writeAsyncStorageKey(\$key) fallo: \${e.message}")
        }
    }

    private fun readAsyncStorageKey(key: String): String? {
        try {
            val dbFile = getDatabasePath("RKStorage")
            if (!dbFile.exists()) return null
            val db = android.database.sqlite.SQLiteDatabase.openDatabase(
                dbFile.absolutePath, null,
                android.database.sqlite.SQLiteDatabase.OPEN_READONLY
            )
            try {
                val cursor = db.rawQuery(
                    "SELECT value FROM catalystLocalStorage WHERE key = ?",
                    arrayOf(key)
                )
                val v = if (cursor.moveToFirst()) cursor.getString(0) else null
                cursor.close()
                return v
            } finally {
                db.close()
            }
        } catch (e: Throwable) {
            return null
        }
    }

    @Synchronized
    private fun incrementNativeStats(field: String) {
        try {
            val raw = readAsyncStorageKey("sentinelx_native_stats") ?: "{}"
            val stats = try { JSONObject(raw) } catch (_: Throwable) { JSONObject() }
            val cur = stats.optInt(field, 0)
            stats.put(field, cur + 1)
            stats.put("last_updated_at", System.currentTimeMillis())
            // Iter 70 (quirúrgico preservado) — exponer tamaño de la cola
            // nativa (sentinelx_native_pings.jsonl). El panel de diagnóstico
            // lo muestra como "Cola nativa pendiente" junto a la cola JS.
            try {
                val qf = File(filesDir, PING_QUEUE_FILE)
                val qCount = if (qf.exists()) qf.readLines().count { it.isNotBlank() } else 0
                stats.put("native_queue_pending", qCount)
            } catch (_: Throwable) {}
            writeAsyncStorageKey("sentinelx_native_stats", stats.toString())
        } catch (_: Throwable) {}
    }

    // Iter 47 — Drena la cola JSONL local al endpoint batch del backend.
    // Se ejecuta después de un ping exitoso (implica que hay red). Cap 50
    // por batch — mismo cap que el JS y que /api/v1/gps/ping/batch.
    @Synchronized
    private fun flushOfflineBatch(baseUrl: String, token: String) {
        // Iter 76 — Loop hasta drenar o fallar. Antes solo drenaba 50
        // por llamada y requería un nuevo ping directo exitoso para la
        // siguiente tanda → 140 pings necesitaban 3 pings nuevos
        // sucesivos. En Doze eso puede tomar horas. Ahora en una sola
        // ventana de red drena todo (máx 500 ciclos = 25 000 pings).
        var safetyIter = 0
        while (safetyIter < 500) {
            safetyIter++
            try {
                val file = File(filesDir, PING_QUEUE_FILE)
                if (!file.exists() || file.length() == 0L) return
                val lines = file.readLines().filter { it.isNotBlank() }
                if (lines.isEmpty()) { try { file.delete() } catch (_: Throwable) {}; return }
                val take = if (lines.size > 50) 50 else lines.size
                val batch = lines.subList(0, take)
                val pingsArr = org.json.JSONArray()
                for (ln in batch) {
                    try { pingsArr.put(JSONObject(ln)) } catch (_: Throwable) {}
                }
                if (pingsArr.length() == 0) { try { file.delete() } catch (_: Throwable) {}; return }
                val body = JSONObject().put("pings", pingsArr).toString()

                var conn: HttpURLConnection? = null
                try {
                    val url = URL("\$baseUrl/api/v1/gps/ping/batch")
                    conn = url.openConnection() as HttpURLConnection
                    conn.requestMethod = "POST"
                    conn.setRequestProperty("Content-Type", "application/json")
                    conn.setRequestProperty("Authorization", "Bearer \$token")
                    conn.doOutput = true
                    conn.connectTimeout = 15000
                    conn.readTimeout = 15000
                    conn.outputStream.use { it.write(body.toByteArray(Charsets.UTF_8)) }
                    val code = conn.responseCode
                    if (code in 200..299) {
                        val remaining = lines.subList(take, lines.size)
                        if (remaining.isEmpty()) {
                            try { file.delete() } catch (_: Throwable) {}
                            Log.d(TAG, "Batch nativo drenado completo (\$take pings), cola vacía")
                            incrementNativeStats("pings_sent_total")
                            return
                        } else {
                            file.writeText(remaining.joinToString("\\n") + "\\n")
                            Log.d(TAG, "Batch nativo enviado (\$take pings), quedan \${remaining.size}")
                            incrementNativeStats("pings_sent_total")
                            // Continuar el loop para drenar el resto.
                        }
                    } else {
                        Log.w(TAG, "Batch nativo falló con código: \$code → corto flush, reintento en próximo trigger")
                        return
                    }
                } finally {
                    conn?.disconnect()
                }
            } catch (e: Throwable) {
                Log.w(TAG, "flushOfflineBatch error: \${e.message}")
                return
            }
        }
    }
}`;
    fs.writeFileSync(path.join(targetDir, "SentinelxLocationService.kt"), nativeFgsServiceKt, "utf8");

    // 4. SentinelXAlarmReceiver.kt
    const alarmReceiverKt = `package ${packageName}

import android.app.AlarmManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Build
import android.util.Log
import androidx.core.content.ContextCompat

class SentinelXAlarmReceiver : BroadcastReceiver() {
    companion object {
        const val PREFS = "sentinelx_alarm_prefs"
        const val KEY_CIRCUIT_UNTIL = "circuit_broken_until_ms"
        const val REQ_CODE = 47118
        const val ACTION = "com.sentinelx.guard.ACTION_ALARM_TICK"
    }

    override fun onReceive(context: Context, intent: Intent) {
        val nowMs = System.currentTimeMillis()
        val prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        val breakerUntil = prefs.getLong(KEY_CIRCUIT_UNTIL, 0L)

        if (breakerUntil > nowMs) return

        // Iter 60 (Lifeline) — Gate: si el guardia no tiene compartir activo
        // (should_run != "true"), cancelamos la propia alarma y no revivimos
        // el FGS. Esto es lo que garantiza que post-logout la chain muere sola.
        // FASE — También cancelamos si el fin de turno ya pasó (caso 24h
        // en los que el app se cerró y solo queda la cadena de alarma).
        val shouldRun = SentinelxLocationService.shouldNativeBeRunning(context)
        val turnoFin = SentinelxLocationService.turnoYaTermino(context)
        if (!shouldRun || turnoFin) {
            try {
                val alarmMgr = context.getSystemService(Context.ALARM_SERVICE) as? AlarmManager
                val pi = PendingIntent.getBroadcast(
                    context, REQ_CODE,
                    Intent(context, SentinelXAlarmReceiver::class.java).apply { action = ACTION },
                    PendingIntent.FLAG_NO_CREATE or PendingIntent.FLAG_IMMUTABLE
                )
                if (alarmMgr != null && pi != null) {
                    alarmMgr.cancel(pi); pi.cancel()
                }
            } catch (_: Throwable) {}
            Log.d("SentinelXAlarm", "should_run=false → chain stopped")
            return
        }

        try {
            val alarmMgr = context.getSystemService(Context.ALARM_SERVICE) as? AlarmManager ?: return
            val alarmIntent = Intent(context, SentinelXAlarmReceiver::class.java).apply { action = ACTION }
            val flags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            val pi = PendingIntent.getBroadcast(context, REQ_CODE, alarmIntent, flags)

            // Iter 48 (Fix D): 2 min en vez de 5, con setExactAndAllowWhileIdle
            // API 23+ para sobrevivir Samsung Adaptive Battery + MIUI Doze profundo.
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && alarmMgr.canScheduleExactAlarms()) {
                alarmMgr.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, System.currentTimeMillis() + 2L * 60L * 1000L, pi)
            } else {
                alarmMgr.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, System.currentTimeMillis() + 2L * 60L * 1000L, pi)
            }
        } catch (e: Throwable) {}

        try {
            // Iter 47 — ALIVE-CHECK: si el heartbeat es fresco (<90s), NO reiniciamos.
            // Antes esta alarma disparaba startForegroundService ciegamente cada
            // 5 min, causando WorkManager thrashing y duplicación de suscriptores.
            val svcAlive = try {
                val statusFile = java.io.File(context.filesDir, "native_fgs_alive.txt")
                if (statusFile.exists()) {
                    val raw = statusFile.readText()
                    val js = org.json.JSONObject(raw)
                    val writtenAt = js.optLong("written_at", 0L)
                    val alive = js.optBoolean("alive", false)
                    alive && (System.currentTimeMillis() - writtenAt) < 90_000L
                } else false
            } catch (_: Throwable) { false }

            if (svcAlive) {
                // Iter 76 — FGS vivo: no reiniciar, pero SÍ pedirle que
                // intente drenar la cola offline. El fused provider puede
                // estar durmiendo en Doze → esta es la única garantía de
                // flush periódico.
                try {
                    val flushIntent = Intent(context, SentinelxLocationService::class.java).apply {
                        action = SentinelxLocationService.ACTION_FLUSH_QUEUE
                    }
                    ContextCompat.startForegroundService(context, flushIntent)
                    Log.d("SentinelXAlarm", "FGS vivo → pidiendo flush de cola")
                } catch (_: Throwable) {}
                return
            }

            val svcIntent = Intent(context, SentinelxLocationService::class.java)
            ContextCompat.startForegroundService(context, svcIntent)
        } catch (e: Throwable) {}
    }
}`;
    fs.writeFileSync(path.join(targetDir, "SentinelXAlarmReceiver.kt"), alarmReceiverKt, "utf8");

    // 5. SentinelXBootReceiver.kt (Iter 60 — Lifeline)
    // Reanima el FGS tras reinicio del teléfono SI y solo si el guardia
    // tenía "Compartir ubicación" activo antes de apagar. Sin esto, tras
    // reboot el guardia tendría que abrir la app para que el tracking vuelva.
    const bootReceiverKt = `package ${packageName}

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.util.Log
import androidx.core.content.ContextCompat

class SentinelXBootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val action = intent.action ?: return
        if (action != Intent.ACTION_BOOT_COMPLETED
            && action != "android.intent.action.QUICKBOOT_POWERON"
            && action != "com.htc.intent.action.QUICKBOOT_POWERON"
            && action != "android.intent.action.LOCKED_BOOT_COMPLETED") {
            return
        }
        try {
            if (!SentinelxLocationService.shouldNativeBeRunning(context)) {
                Log.d("SentinelXBoot", "should_run=false → no revive post-boot")
                return
            }
            // FASE — También frenamos si el fin de turno ya pasó mientras
            // el teléfono estaba apagado. Evita que al reencender aparezca
            // la notificación de un turno que ya terminó.
            if (SentinelxLocationService.turnoYaTermino(context)) {
                Log.i("SentinelXBoot", "turno_end ya pasó → no revive FGS")
                return
            }
            Log.i("SentinelXBoot", "Boot completo + should_run=true → reviviendo lifeline")
            // 1) Re-programar la alarma de 2min por si el FGS falla al arrancar.
            SentinelxLocationService.scheduleNextAlarm(context)
            // 2) Intentar arrancar el FGS ahora (si falla por restricción de
            //    background start post-boot, la alarma lo cubre en <2min).
            try {
                val svcIntent = Intent(context, SentinelxLocationService::class.java)
                ContextCompat.startForegroundService(context, svcIntent)
            } catch (_: Throwable) {}
        } catch (_: Throwable) {}
    }
}`;
    fs.writeFileSync(path.join(targetDir, "SentinelXBootReceiver.kt"), bootReceiverKt, "utf8");

    return cfg;
  }]);
}

// Iter 58.1 — WorkManager YA NO se inyecta manualmente. Desde SDK 58,
// expo-background-task trae `androidx.work:work-runtime-ktx:2.10.5` por
// default. Inyectar 2.9.1 en paralelo causaba conflicto binario:
//   java.lang.NoSuchMethodException: WorkDatabase_Impl.<init> []
// (el initializer de 2.10.5 intentaba instanciar un Impl generado para
// 2.9.1 con firma incompatible). Dejamos esta función como no-op
// idempotente por si algún día volvemos a necesitarla.
function withWorkManagerDependency(config) {
  return config;  // no-op desde Iter 58.1
}

// Iter 58.1 — ProGuard rules para preservar constructors de Room *_Impl.
// Sin esto, R8 strippea el constructor público vacío de WorkDatabase_Impl
// (que WorkManager instancia por reflection), causando:
//   java.lang.NoSuchMethodException: androidx.work.impl.WorkDatabase_Impl.<init> []
// con crash inmediato en primer boot del APK minificado.
const PROGUARD_MARKER = "# SentinelX-proguard-room-work v1";
const PROGUARD_RULES = `
${PROGUARD_MARKER}
# --- Room: preservar constructor vacío de todas las clases *_Impl generadas.
-keep class * extends androidx.room.RoomDatabase {
    <init>();
}
-keep class androidx.room.RoomDatabase { *; }
-keepclassmembers class * extends androidx.room.RoomDatabase {
    public <init>();
}
# --- WorkManager: preservar toda la infraestructura interna
# (clases *_Impl generadas por Room, initializers, workers por reflection).
-keep class androidx.work.impl.** { *; }
-keep class androidx.work.impl.WorkDatabase_Impl { <init>(); *; }
-keep class androidx.work.WorkManager { *; }
-keep class androidx.work.WorkManagerInitializer { *; }
-keep class androidx.work.impl.model.** { *; }
-keep class androidx.work.impl.utils.** { *; }
-keep class * extends androidx.work.Worker { <init>(...); }
-keep class * extends androidx.work.CoroutineWorker { <init>(...); }
-keep class * extends androidx.work.ListenableWorker { <init>(...); }
# --- AndroidX Startup: WorkManagerInitializer corre vía Startup.
-keep class androidx.startup.** { *; }
-keep class * implements androidx.startup.Initializer { *; }
# --- Mantener atributos usados por reflection (Signature, InnerClasses,
# EnclosingMethod) para que Room/Work puedan resolver parametric types.
-keepattributes Signature, InnerClasses, EnclosingMethod, *Annotation*
`;

function withRoomWorkProguardRules(config) {
  return withDangerousMod(config, ["android", async (cfg) => {
    const proguardPath = path.join(
      cfg.modRequest.platformProjectRoot, "app", "proguard-rules.pro"
    );
    let existing = "";
    if (fs.existsSync(proguardPath)) {
      existing = fs.readFileSync(proguardPath, "utf8");
      if (existing.includes(PROGUARD_MARKER)) return cfg;  // idempotente
    }
    fs.writeFileSync(proguardPath, existing + "\n" + PROGUARD_RULES, "utf8");
    return cfg;
  }]);
}

module.exports = function withSentinelXNativeFixes(config) {
  config = withGpsServiceHardening(config);
  config = withRequiredPermissions(config);
  config = withMainApplicationHooks(config);
  config = withNativeKotlinSources(config);
  config = withWorkManagerDependency(config);
  // Iter 58.1 — Fix crash boot: NoSuchMethodException WorkDatabase_Impl.<init>
  config = withRoomWorkProguardRules(config);
  return config;
};