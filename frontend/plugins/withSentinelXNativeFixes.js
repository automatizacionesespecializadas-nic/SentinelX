/**
 * SentinelX — Expo Config Plugin (SOLUCIÓN FINAL INMUNE A SWIPE-UP)
 * 
 * 1. StartServiceActivity: Inicio inmediato del servicio.
 * 2. Modo Nuclear: Elimina "connectedDevice" del manifiesto.
 * 3. WakeLock Permanente: Evita que el CPU se duerma.
 * 4. Native HTTP Ping: El servicio de Kotlin envía los pings por HTTP directamente, 
 *    haciéndolo 100% inmune a la muerte de JavaScript por "swipe up".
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

    const nativeSvcName = ".SentinelxLocationService";
    const existingNative = app.service.find((s) => s.$?.["android:name"] === nativeSvcName || s.$?.["android:name"]?.endsWith(".SentinelxLocationService"));
    if (!existingNative) {
      app.service.push({ $: { "android:name": nativeSvcName, "android:foregroundServiceType": "location", "android:exported": "false", "android:stopWithTask": "false" } });
    }

    const startActivityName = ".StartServiceActivity";
    if (!app.activity) app.activity = [];
    if (!Array.isArray(app.activity)) app.activity = [app.activity];
    if (!app.activity.find((a) => a.$?.["android:name"] === startActivityName)) {
      app.activity.push({ $: { "android:name": startActivityName, "android:exported": "false", "android:theme": "@android:style/Theme.Translucent.NoTitleBar" } });
    }

    // Registrar SentinelXAlarmReceiver en el manifest desde aquí (mod correcto).
    // Nunca desde un withDangerousMod: cfg.modResults ahí NO es el manifest y
    // hace fallar withAndroidDangerousBaseMod con
    // "AndroidManifest.xml is missing the required MainApplication element".
    const alarmReceiverName = ".SentinelXAlarmReceiver";
    if (!app.receiver) app.receiver = [];
    if (!Array.isArray(app.receiver)) app.receiver = [app.receiver];
    if (!app.receiver.find((r) => r.$?.["android:name"] === alarmReceiverName)) {
      app.receiver.push({ $: { "android:name": alarmReceiverName, "android:enabled": "true", "android:exported": "false" } });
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
    if (!src.includes(KICKOFF_MARKER)) {
      const imports = ["import android.content.Context", "import android.content.Intent"];
      imports.forEach(imp => { if (!src.includes(imp)) src = src.replace(/(package [^\n]+\n)/, `$1${imp}\n`); });
      const injection = `\n ${KICKOFF_MARKER}\ntry {\n  val intent = Intent(applicationContext, com.sentinelx.app.SentinelxLocationService::class.java)\n  androidx.core.content.ContextCompat.startForegroundService(applicationContext, intent)\n} catch (_: Throwable) { }\n`;
      src = src.replace(/(override\s+fun\s+onCreate\s*\(\s*\)\s*\{[^}]*?super\.onCreate\s*\(\s*\)\s*;?\s*(?:\/\/[^\n]*)?\n)/s, `$1${injection}\n`);
      if (src === cfg.modResults.contents) src = src.replace(/(super\.onCreate\s*\(\s*\)\s*;?\s*\n)/, `$1${injection}\n`);
      cfg.modResults.contents = src;
    }
    return cfg;
  });
}

function withNativeKotlinSources(config) {
  return withDangerousMod(config, ["android", async (cfg) => {
    const packageName = (cfg.android && cfg.android.package) || AndroidConfig.Package.getPackage(cfg) || "com.sentinelx.app";
    const packagePath = packageName.replace(/\./g, "/");
    const targetDir = path.join(cfg.modRequest.platformProjectRoot, "app/src/main/java", packagePath);
    fs.mkdirSync(targetDir, { recursive: true });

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
        Log.d("SentinelXStart", "Iniciando servicio nativo inmediatamente")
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
        private const val LOCATION_INTERVAL_MS = 15_000L
        private const val LOCATION_MIN_INTERVAL_MS = 5_000L
        const val PING_QUEUE_FILE = "sentinelx_native_pings.jsonl"
        const val STATUS_FILE = "native_fgs_alive.txt"
        const val STATUS_TMP_FILE = "native_fgs_alive.tmp"
    }

    private var fusedClient: FusedLocationProviderClient? = null
    private var locationCallback: LocationCallback? = null
    private var started = false
    private var wakeLock: PowerManager.WakeLock? = null

    @Volatile private var lastPingAt: Long = 0L
    @Volatile private var startedAt: Long = 0L
    
    // Credenciales en caché para envíos nativos (Inmune a muerte de JS)
    private var cachedToken: String? = null
    private var cachedBaseUrl: String? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        try {
            loadCredentials() // Cargar token y baseUrl de RKStorage
            
            val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
            wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "SentinelX:LocationWakeLock")
            wakeLock?.acquire() // MANTENER CPU DESPIERTO
            
            ensureChannel()
            promoteToForeground()
            fusedClient = LocationServices.getFusedLocationProviderClient(this)
            registerLocationUpdates()
            started = true
            startedAt = System.currentTimeMillis()
            writeStatusAtomic(alive = true, endedAt = null)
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
                    registerLocationUpdates()
                }
                started = true; startedAt = System.currentTimeMillis()
                writeStatusAtomic(alive = true, endedAt = null)
            }
        } catch (e: Throwable) {}
        return START_STICKY
    }

    override fun onDestroy() {
        try {
            locationCallback?.let { fusedClient?.removeLocationUpdates(it) }
            if (wakeLock?.isHeld == true) wakeLock?.release()
        } catch (_: Throwable) {}
        fusedClient = null; locationCallback = null; started = false
        writeStatusAtomic(alive = false, endedAt = System.currentTimeMillis())
        super.onDestroy()
    }

    override fun onTaskRemoved(rootIntent: Intent?) { super.onTaskRemoved(rootIntent) }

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
            .setSmallIcon(applicationContext.applicationInfo.icon) // Usa el logo de la app
            .setOngoing(true).setPriority(NotificationCompat.PRIORITY_LOW)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE).build()
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                startForeground(NOTIF_ID, notif, ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION)
            } else { startForeground(NOTIF_ID, notif) }
        } catch (e: Throwable) { throw e }
    }

    private fun loadCredentials() {
        try {
            val dbFile = getDatabasePath("RKStorage")
            if (dbFile.exists()) {
                val db = android.database.sqlite.SQLiteDatabase.openDatabase(dbFile.absolutePath, null, android.database.sqlite.SQLiteDatabase.OPEN_READONLY)
                try {
                    val cursor = db.rawQuery("SELECT key, value FROM catalystLocalStorage WHERE key IN ('sentinelx_token', 'sentinelx_base_url')", null)
                    while (cursor.moveToNext()) {
                        val key = cursor.getString(0)
                        val value = cursor.getString(1)
                        if (key == "sentinelx_token") cachedToken = value
                        if (key == "sentinelx_base_url") cachedBaseUrl = value
                    }
                    cursor.close()
                } finally { db.close() }
            }
        } catch (e: Throwable) { Log.e(TAG, "Error cargando credenciales nativas", e) }
    }

    private fun registerLocationUpdates() {
        try {
            if (ContextCompat.checkSelfPermission(this, Manifest.permission.ACCESS_FINE_LOCATION) != PackageManager.PERMISSION_GRANTED) {
                stopSelf(); return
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
        } catch (e: Throwable) { try { stopSelf() } catch (_: Throwable) {} }
    }

    @Synchronized
    private fun persistPing(loc: Location) {
        try {
            // 1. Guardar en archivo (para respaldo y drenado JS si la app está abierta)
            val file = File(filesDir, PING_QUEUE_FILE)
            if (file.exists() && file.length() > 512 * 1024L) { try { file.delete() } catch (_: Throwable) {} }
            val json = JSONObject().apply {
                put("lat", loc.latitude); put("lng", loc.longitude); put("precision", loc.accuracy.toDouble())
                put("velocidad", if (loc.hasSpeed()) loc.speed.toDouble() else JSONObject.NULL)
                put("heading", if (loc.hasBearing()) loc.bearing.toDouble() else JSONObject.NULL)
                put("altitude", if (loc.hasAltitude()) loc.altitude else JSONObject.NULL)
                put("provider", "fused-native"); put("regime", "native"); put("ts", System.currentTimeMillis())
                @Suppress("DEPRECATION") put("mocked", loc.isFromMockProvider)
            }
            FileOutputStream(file, true).use { fos ->
                OutputStreamWriter(fos, Charsets.UTF_8).use { osw -> osw.write(json.toString() + "\\n"); osw.flush() }
            }
            
            // 2. ENVIAR PING NATIVAMENTE POR HTTP (Inmune a muerte de JS por swipe up)
            sendPingNative(loc)

            lastPingAt = System.currentTimeMillis()
            writeStatusAtomic(alive = true, endedAt = null)
        } catch (e: Throwable) {}
    }

    private fun sendPingNative(loc: Location) {
        val token = cachedToken
        val baseUrl = cachedBaseUrl
        if (token.isNullOrEmpty() || baseUrl.isNullOrEmpty()) {
            Log.w(TAG, "Credenciales no disponibles para ping nativo")
            return
        }

        Thread {
            try {
                val json = JSONObject().apply {
                    put("lat", loc.latitude)
                    put("lng", loc.longitude)
                    put("precision", loc.accuracy.toDouble())
                    put("velocidad", if (loc.hasSpeed()) loc.speed.toDouble() else JSONObject.NULL)
                    put("heading", if (loc.hasBearing()) loc.bearing.toDouble() else JSONObject.NULL)
                    put("altitude", if (loc.hasAltitude()) loc.altitude else JSONObject.NULL)
                    put("provider", "fused-native")
                    put("regime", "native")
                    put("ts", System.currentTimeMillis())
                    @Suppress("DEPRECATION") put("mocked", loc.isFromMockProvider)
                }

                val url = URL("$baseUrl/api/v1/gps/ping")
                val connection = url.openConnection() as HttpURLConnection
                connection.requestMethod = "POST"
                connection.setRequestProperty("Content-Type", "application/json")
                connection.setRequestProperty("Authorization", "Bearer $token")
                connection.doOutput = true
                connection.connectTimeout = 8000
                connection.readTimeout = 8000

                connection.outputStream.use { os ->
                    os.write(json.toString().toByteArray(Charsets.UTF_8))
                }

                val responseCode = connection.responseCode
                if (responseCode == 200 || responseCode == 201) {
                    Log.d(TAG, "Ping nativo HTTP enviado con éxito")
                } else {
                    Log.w(TAG, "Ping nativo HTTP falló con código: $responseCode")
                }
                connection.disconnect()
            } catch (e: Throwable) {
                Log.e(TAG, "Error enviando ping nativo HTTP", e)
            }
        }.start()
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
            if (!tmp.renameTo(target)) { try { target.writeText(tmp.readText()); tmp.delete() } catch (e: Throwable) {} }
        } catch (e: Throwable) {}
    }
}`;
    fs.writeFileSync(path.join(targetDir, "SentinelxLocationService.kt"), nativeFgsServiceKt, "utf8");

    // Alarm Receiver simplificado (red de seguridad)
    const alarmReceiverKt = `package ${packageName}
import android.app.AlarmManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.SharedPreferences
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

        try {
            val alarmMgr = context.getSystemService(Context.ALARM_SERVICE) as? AlarmManager ?: return
            val alarmIntent = Intent(context, SentinelXAlarmReceiver::class.java).apply { action = ACTION }
            val flags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            val pi = PendingIntent.getBroadcast(context, REQ_CODE, alarmIntent, flags)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && alarmMgr.canScheduleExactAlarms()) {
                alarmMgr.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, System.currentTimeMillis() + 5L * 60L * 1000L, pi)
            } else {
                alarmMgr.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, System.currentTimeMillis() + 5L * 60L * 1000L, pi)
            }
        } catch (e: Throwable) {}

        try {
            val svcIntent = Intent(context, SentinelxLocationService::class.java)
            ContextCompat.startForegroundService(context, svcIntent)
        } catch (e: Throwable) {}
    }
}`;
    fs.writeFileSync(path.join(targetDir, "SentinelXAlarmReceiver.kt"), alarmReceiverKt, "utf8");

    // NO tocar cfg.modResults aquí: en withDangerousMod NO es el manifest.
    // El registro del <receiver> se hace en withGpsServiceHardening (withAndroidManifest).
    return cfg;
  }]);
}

function withWorkManagerDependency(config) {
  return withDangerousMod(config, ["android", async (cfg) => {
    const buildGradlePath = path.join(cfg.modRequest.platformProjectRoot, "app", "build.gradle");
    if (!fs.existsSync(buildGradlePath)) return cfg;
    let contents = fs.readFileSync(buildGradlePath, "utf8");
    if (contents.includes(WORKMANAGER_MARKER)) return cfg;
    const marker = "dependencies {";
    const lastIdx = contents.lastIndexOf(marker);
    if (lastIdx !== -1) {
      contents = contents.slice(0, lastIdx + marker.length) + `\n    ${WORKMANAGER_MARKER}\n    ${WORKMANAGER_DEP}` + contents.slice(lastIdx + marker.length);
      fs.writeFileSync(buildGradlePath, contents, "utf8");
    }
    return cfg;
  }]);
}

module.exports = function withSentinelXNativeFixes(config) {
  config = withGpsServiceHardening(config);
  config = withRequiredPermissions(config);
  config = withMainApplicationHooks(config);
  config = withNativeKotlinSources(config);
  config = withWorkManagerDependency(config);
  return config;
};