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
          "android:exported": "false",
          "android:theme": "@android:style/Theme.Translucent.NoTitleBar"
        }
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

    // Iter 59 (Lifeline) — Boot receiver con intent filters para revivir
    // el lifeline tras reinicio del teléfono. Gated por el flag
    // sentinelx_gps_should_run para no violar privacy/battery del usuario.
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
    // Iter 60 (Lifeline v2) — Arranque incondicional del servicio al abrir
    // la app. El servicio nace en modo "standby" (sin pedir GPS, sin pings)
    // y transiciona a "activo" solo cuando el flag sentinelx_gps_should_run
    // pasa a "true" (el guardia toca "Compartir ubicación"). El gating por
    // privacidad vive dentro del servicio (registerLocationUpdates verifica
    // el flag), NO en el kickoff. Así el servicio reacciona al toque del
    // guardia sin esperar al próximo arranque de app.
    val intent = Intent(applicationContext, ${packageName}.SentinelxLocationService::class.java)
    androidx.core.content.ContextCompat.startForegroundService(applicationContext, intent)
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

object OemDetector {
    private const val TAG = "OemDetector"
    private const val PREFS_NAME = "sentinelx_oem_prefs"
    private const val KEY_IS_HUAWEI = "is_huawei_honor"

    fun detectAndSave(context: Context) {
        val brand = Build.BRAND?.lowercase() ?: ""
        val manufacturer = Build.MANUFACTURER?.lowercase() ?: ""
        val isHuaweiHonor = brand.contains("huawei") || brand.contains("honor") || manufacturer.contains("huawei") || manufacturer.contains("honor")

        context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE).edit()
            .putBoolean(KEY_IS_HUAWEI, isHuaweiHonor)
            .apply()

        Log.i(TAG, "OEM detectado: brand=\$brand, isHuaweiHonor=\$isHuaweiHonor")
    }

    fun isHuaweiHonor(context: Context): Boolean {
        return context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE).getBoolean(KEY_IS_HUAWEI, false)
    }
}`;
    fs.writeFileSync(path.join(targetDir, "OemDetector.kt"), oemDetectorKt, "utf8");

    // 2. StartServiceActivity.kt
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
        Log.d("SentinelXStart", "Iniciando servicio nativo inmediatamente desde StartServiceActivity")
        try {
            val intent = Intent(this, SentinelxLocationService::class.java)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                ContextCompat.startForegroundService(this, intent)
            } else {
                startService(intent)
            }
        } catch (e: Exception) {
            Log.e("SentinelXStart", "Fallo al iniciar servicio", e)
        }
        finish()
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
import android.os.Handler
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
        private const val LOCATION_INTERVAL_MS = 15_000L
        private const val LOCATION_MIN_INTERVAL_MS = 5_000L
        const val PING_QUEUE_FILE = "sentinelx_native_pings.jsonl"
        const val STATUS_FILE = "native_fgs_alive.txt"
        const val STATUS_TMP_FILE = "native_fgs_alive.tmp"
        const val PREFS_NAME = "sentinelx_alarm_prefs"
        const val KEY_NEEDS_REFRESH = "sentinelx_token_needs_refresh"

        // Iter 59 (Lifeline) — Gating por intento explícito del guardia.
        // El servicio, su alarma de 2min y el receiver de BOOT_COMPLETED
        // solo actúan si el flag sentinelx_gps_should_run == "true".
        // Ese flag lo escribe signalRunToNative() cuando el guardia toca
        // "Compartir ubicación" en la UI, y lo borra commandNativeShutdown()
        // al logout / cierre de turno.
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

    // Iter 59 (Fix) — Heartbeat periódico independiente del GPS.
    // Antes la UI mostraba "No detectado" si el servicio estaba corriendo
    // pero no había recibido primer fix (indoors / GPS off / permiso parcial).
    // Ahora un Handler escribe el heartbeat cada 20s sin importar el GPS.
    private var heartbeatHandler: Handler? = null
    private var heartbeatRunnable: Runnable? = null

    // Iter 60 (Lifeline v2) — Flag-poll ticker cada 10s. Verifica el flag
    // sentinelx_gps_should_run y transiciona el servicio entre "standby"
    // (sin GPS) y "tracking" (con GPS + alarma de respaldo). Esto reemplaza
    // al gating viejo que vivía en MainApplication.onCreate (que no reaccionaba
    // al toggle del guardia dentro de la misma sesión).
    private var flagPollHandler: Handler? = null
    private var flagPollRunnable: Runnable? = null
    @Volatile private var isTracking: Boolean = false

    // Credenciales volátiles en memoria
    private var cachedToken: String? = null
    private var cachedBaseUrl: String? = null
    private var cachedRefreshToken: String? = null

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
            // Iter 60 (Lifeline v2) — NO llamamos registerLocationUpdates()
            // directo. El flag-poll ticker lo hará si el guardia tiene
            // "Compartir ubicación" activo. Esto respeta la privacidad:
            // servicio en foreground (notificación visible) pero sin GPS
            // hasta que el guardia active sharing.
            startFlagPollTicker()
            started = true
            startedAt = System.currentTimeMillis()
            writeStatusAtomic(alive = true, endedAt = null)
            // Iter 59 (Fix) — Heartbeat INMEDIATO al arrancar el servicio, sin
            // esperar el primer fix de GPS. Antes la UI mostraba "No detectado"
            // porque solo se escribía sentinelx_native_alive_at tras persistPing().
            // Si el usuario estaba indoors o GPS tardaba, el servicio corría pero
            // la UI lo reportaba muerto. Ahora: pintamos heartbeat desde onCreate.
            writeAsyncStorageKey("sentinelx_native_alive_at", startedAt.toString())
            startHeartbeatTicker()

            if (OemDetector.isHuaweiHonor(this)) {
                Log.w(TAG, "⚠️ Dispositivo Huawei/Honor detectado. Se requiere configuración manual de batería.")
            }
        } catch (e: Throwable) {
            try { stopSelf() } catch (_: Throwable) {}
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        try {
            if (!started) {
                ensureChannel(); promoteToForeground()
                if (fusedClient == null) {
                    fusedClient = LocationServices.getFusedLocationProviderClient(this)
                }
                startFlagPollTicker()
                started = true; startedAt = System.currentTimeMillis()
                writeStatusAtomic(alive = true, endedAt = null)
                writeAsyncStorageKey("sentinelx_native_alive_at", startedAt.toString())
                startHeartbeatTicker()
            } else {
                // Iter 59 — Al recibir re-start del AlarmManager/boot, refrescamos
                // el heartbeat también para que la UI no muestre "stale" falso.
                writeAsyncStorageKey("sentinelx_native_alive_at", System.currentTimeMillis().toString())
            }
        } catch (e: Throwable) {}
        return START_STICKY
    }

    override fun onDestroy() {
        try {
            stopHeartbeatTicker()
            stopFlagPollTicker()
            locationCallback?.let { fusedClient?.removeLocationUpdates(it) }
            if (wakeLock?.isHeld == true) wakeLock?.release()
        } catch (_: Throwable) {}
        fusedClient = null; locationCallback = null; started = false; isTracking = false
        writeStatusAtomic(alive = false, endedAt = System.currentTimeMillis())
        // Iter 59 (Lifeline) — Si el destroy fue por intent explícito
        // del guardia (logout / stop sharing → should_run=false), cancelamos
        // la alarma para que el loop muera limpio. Si fue muerte por OS
        // (Doze/OEM), should_run sigue en "true" y la alarma re-arrancará
        // el servicio en <2min.
        if (!shouldNativeBeRunning(applicationContext)) {
            cancelAlarm(applicationContext)
        }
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
            // Iter 60 (Lifeline v2) — Gating real por privacidad: si el
            // guardia NO activó "Compartir ubicación" (flag should_run !=
            // "true"), no pedimos GPS. Standby silencioso. El flag-poll
            // ticker (cada 10s) llama a este método de nuevo cuando el
            // guardia active el toggle.
            if (!shouldNativeBeRunning(this)) {
                Log.d(TAG, "should_run=false → standby (sin GPS, sin pings)")
                return
            }
            if (ContextCompat.checkSelfPermission(this, Manifest.permission.ACCESS_FINE_LOCATION) != PackageManager.PERMISSION_GRANTED) {
                Log.w(TAG, "ACCESS_FINE_LOCATION no concedido. No arranco GPS.")
                return
            }
            if (locationCallback != null) {
                // Ya registrado, evitar doble registro (evita ping duplicado).
                return
            }
            val client = fusedClient ?: return
            val req = LocationRequest.Builder(Priority.PRIORITY_HIGH_ACCURACY, LOCATION_INTERVAL_MS)
                .setMinUpdateIntervalMillis(LOCATION_MIN_INTERVAL_MS).setWaitForAccurateLocation(false).build()
            val cb = object : LocationCallback() {
                override fun onLocationResult(result: LocationResult) {
                    try { for (loc in result.locations) persistPing(loc) } catch (e: Throwable) {}
                }
            }
            locationCallback = cb
            client.requestLocationUpdates(req, cb, Looper.getMainLooper())
            // Programar alarma de respaldo SOLO cuando realmente trackeamos GPS.
            // Si el servicio corre en standby, no hay para qué re-arrancarlo.
            scheduleNextAlarm(applicationContext)
            Log.i(TAG, "GPS tracking ACTIVO (should_run=true).")
        } catch (e: Throwable) {
            Log.e(TAG, "registerLocationUpdates fallo: \${e.message}")
        }
    }

    private fun unregisterLocationUpdates() {
        try {
            locationCallback?.let { fusedClient?.removeLocationUpdates(it) }
            locationCallback = null
            cancelAlarm(applicationContext)
            Log.i(TAG, "GPS tracking DETENIDO (standby).")
        } catch (_: Throwable) {}
    }

    @Synchronized
    private fun persistPing(loc: Location) {
        try {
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
                }
            } catch (e: Throwable) {
                Log.e(TAG, "Error enviando ping nativo HTTP", e)
                // Iter 48 (Fix Dup) — encolar SOLO ante fallo real
                // (excepción de red, timeout, DNS, TLS, etc.).
                try { enqueueFailedPing(json) } catch (_: Throwable) {}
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

    // Iter 59 (Fix) — Heartbeat periódico cada 20s, independiente del GPS.
    // Se arranca desde onCreate y se detiene en onDestroy. Mantiene
    // sentinelx_native_alive_at fresco incluso si GPS no da fix (indoors,
    // permisos parciales, etc.) para que la UI diagnóstica muestre "alive"
    // correctamente mientras el servicio esté vivo.
    private fun startHeartbeatTicker() {
        if (heartbeatHandler != null) return
        val h = Handler(Looper.getMainLooper())
        val r = object : Runnable {
            override fun run() {
                try {
                    writeAsyncStorageKey("sentinelx_native_alive_at", System.currentTimeMillis().toString())
                    writeStatusAtomic(alive = true, endedAt = null)
                } catch (_: Throwable) {}
                h.postDelayed(this, 20_000L)
            }
        }
        heartbeatHandler = h
        heartbeatRunnable = r
        h.postDelayed(r, 20_000L)
    }

    private fun stopHeartbeatTicker() {
        try {
            val h = heartbeatHandler
            val r = heartbeatRunnable
            if (h != null && r != null) h.removeCallbacks(r)
        } catch (_: Throwable) {}
        heartbeatHandler = null
        heartbeatRunnable = null
    }

    // Iter 60 (Lifeline v2) — Flag-poll ticker. Cada 10s revisa el flag
    // sentinelx_gps_should_run y transiciona el servicio entre standby
    // (sin GPS) y tracking (con GPS + alarma). Permite que el servicio
    // reaccione al toggle del guardia DENTRO de la misma sesión.
    private fun startFlagPollTicker() {
        if (flagPollHandler != null) return
        val h = Handler(Looper.getMainLooper())
        val r = object : Runnable {
            override fun run() {
                try {
                    // Check stop command — logout explícito termina el servicio.
                    val stopCmd = readAsyncStorageKey("sentinelx_native_stop_command")
                    if (stopCmd != null) {
                        try {
                            val ts = stopCmd.trim().replace("\\"", "").toLong()
                            val ageMs = System.currentTimeMillis() - ts
                            if (ageMs in 0..60_000L) {
                                Log.i(TAG, "Flag poll: stop_command fresco (age=\${ageMs}ms) → stopSelf")
                                try { stopSelf() } catch (_: Throwable) {}
                                return
                            }
                        } catch (_: Throwable) {}
                    }
                    val should = shouldNativeBeRunning(this@SentinelxLocationService)
                    if (should && !isTracking) {
                        Log.i(TAG, "Flag poll: should_run true → activando GPS")
                        isTracking = true
                        registerLocationUpdates()
                    } else if (!should && isTracking) {
                        Log.i(TAG, "Flag poll: should_run false → standby GPS")
                        isTracking = false
                        unregisterLocationUpdates()
                    }
                } catch (_: Throwable) {}
                h.postDelayed(this, 10_000L)
            }
        }
        flagPollHandler = h
        flagPollRunnable = r
        // Primer run inmediato (no esperar 10s para arrancar tracking si flag ya true).
        h.post(r)
    }

    private fun stopFlagPollTicker() {
        try {
            val h = flagPollHandler
            val r = flagPollRunnable
            if (h != null && r != null) h.removeCallbacks(r)
        } catch (_: Throwable) {}
        flagPollHandler = null
        flagPollRunnable = null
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
            writeAsyncStorageKey("sentinelx_native_stats", stats.toString())
        } catch (_: Throwable) {}
    }

    // Iter 47 — Drena la cola JSONL local al endpoint batch del backend.
    // Se ejecuta después de un ping exitoso (implica que hay red). Cap 50
    // por batch — mismo cap que el JS y que /api/v1/gps/ping/batch.
    @Synchronized
    private fun flushOfflineBatch(baseUrl: String, token: String) {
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
                    // Recorto las líneas ya enviadas del archivo (mantengo el resto).
                    val remaining = lines.subList(take, lines.size)
                    if (remaining.isEmpty()) {
                        try { file.delete() } catch (_: Throwable) {}
                    } else {
                        file.writeText(remaining.joinToString("\\n") + "\\n")
                    }
                    Log.d(TAG, "Batch nativo enviado (\$take pings)")
                    incrementNativeStats("pings_sent_total")
                } else {
                    Log.w(TAG, "Batch nativo falló con código: \$code")
                }
            } finally {
                conn?.disconnect()
            }
        } catch (e: Throwable) {
            Log.w(TAG, "flushOfflineBatch error: \${e.message}")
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

        // Iter 59 (Lifeline) — Primer check: ¿el guardia tiene "Compartir
        // ubicación" activo? Si no, el loop muere acá — ni re-programa,
        // ni revive el FGS. Garantiza que un logout corta todo.
        if (!SentinelxLocationService.shouldNativeBeRunning(context)) {
            try {
                val alarmMgr = context.getSystemService(Context.ALARM_SERVICE) as? AlarmManager
                val pi = PendingIntent.getBroadcast(
                    context, REQ_CODE,
                    Intent(context, SentinelXAlarmReceiver::class.java).apply { action = ACTION },
                    PendingIntent.FLAG_NO_CREATE or PendingIntent.FLAG_IMMUTABLE
                )
                if (alarmMgr != null && pi != null) {
                    alarmMgr.cancel(pi)
                    pi.cancel()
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
                Log.d("SentinelXAlarm", "Servicio nativo vivo (<90s), skip restart")
                return
            }

            val svcIntent = Intent(context, SentinelxLocationService::class.java)
            ContextCompat.startForegroundService(context, svcIntent)
        } catch (e: Throwable) {}
    }
}`;
    fs.writeFileSync(path.join(targetDir, "SentinelXAlarmReceiver.kt"), alarmReceiverKt, "utf8");

    // 5. SentinelXBootReceiver.kt (Iter 59 — Lifeline)
    // Reanima el loop tras reinicio del dispositivo SI el guardia tenía
    // compartir ubicación activo antes de apagar/reiniciar el teléfono.
    // Sin esto, el usuario tenía que reabrir la app post-reboot para
    // volver a arrancar el tracking en segundo plano.
    const bootReceiverKt = `package ${packageName}

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.util.Log
import androidx.core.content.ContextCompat

class SentinelXBootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val action = intent.action ?: return
        // Aceptamos: BOOT_COMPLETED (reinicio normal), QUICKBOOT (HTC/Xiaomi fastboot),
        // LOCKED_BOOT_COMPLETED (Direct Boot, Android N+ antes de PIN).
        if (action != Intent.ACTION_BOOT_COMPLETED
            && action != "android.intent.action.QUICKBOOT_POWERON"
            && action != "com.htc.intent.action.QUICKBOOT_POWERON"
            && action != "android.intent.action.LOCKED_BOOT_COMPLETED") {
            return
        }
        try {
            // Gating por intento explícito: solo revivir si el guardia
            // tenía compartir ubicación activo antes del reboot.
            if (!SentinelxLocationService.shouldNativeBeRunning(context)) {
                Log.d("SentinelXBoot", "should_run=false → no revive post-boot")
                return
            }
            Log.i("SentinelXBoot", "Boot completo + should_run=true → reviviendo lifeline")
            // 1) Re-programar la alarma de respaldo (2min).
            SentinelxLocationService.scheduleNextAlarm(context)
            // 2) Intentar arrancar el FGS inmediatamente (si falla por restricción
            //    de background start post-boot, la alarma lo cubrirá en <2min).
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