/**
 * SentinelX — Expo Config Plugin (SOLUCIÓN UNIFICADA v8)
 * Fecha: 31 de julio de 2026
 * 
 * 1. StartServiceActivity: Permite a JS iniciar el servicio nativo INMEDIATAMENTE.
 * 2. WakeLock Permanente: Evita que el CPU se duerma tras el swipe-up.
 * 3. AlarmManager (5 min): Ciclo de rescate si el servicio pierde callbacks.
 */

const fs = require("fs");
const path = require("path");
const { withAndroidManifest, withMainApplication, withDangerousMod, AndroidConfig } = require("@expo/config-plugins");

const LOCATION_SERVICE_NAME = "expo.modules.location.services.LocationTaskService";
const WORKMANAGER_DEP = 'implementation("androidx.work:work-runtime:2.9.1")';
const WORKMANAGER_MARKER = "// SentinelX-workmanager-dep v4";
const KICKOFF_MARKER = "// SentinelX-watchdog-kickoff v1";
const BATT_OPT_MARKER = "// SentinelX-batt-opt-dialog v1";
const EXIT_REASON_MARKER = "// SentinelX-exit-reason-probe v1";

// ═══════════════════════════════════════════════════════════════════════════
// Helper defensivo: getMainApplicationOrThrow falla en builds Expo SDK 54+
// con New Architecture cuando el nodo <application> aún no tiene 
// android:name definido. Devolvemos el nodo <application> creándolo si falta.
// ═══════════════════════════════════════════════════════════════════════════
function _safeGetOrCreateApplication(manifest) {
  try {
    return AndroidConfig.Manifest.getMainApplicationOrThrow(manifest);
  } catch (_e) {
    // Fallback: buscar cualquier <application> presente
    if (!manifest.manifest) manifest.manifest = { $: { "xmlns:android": "http://schemas.android.com/apk/res/android" } };
    if (!manifest.manifest.application) manifest.manifest.application = [];
    if (!Array.isArray(manifest.manifest.application)) manifest.manifest.application = [manifest.manifest.application];
    if (manifest.manifest.application.length === 0) {
      manifest.manifest.application.push({ $: {} });
    }
    // Retornamos el primer <application>. En Expo SDK 54+ New Architecture
    // este es el único nodo, y Expo asignará android:name (.MainApplication) más adelante.
    return manifest.manifest.application[0];
  }
}

function withGpsServiceHardening(config) {
  return withAndroidManifest(config, (cfg) => {
    const manifest = cfg.modResults;
    const app = _safeGetOrCreateApplication(manifest);
    if (!app.service) app.service = [];
    if (!Array.isArray(app.service)) app.service = [app.service];

    // MODO NUCLEAR: Eliminar connectedDevice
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

    // INYECCIÓN DE ACTIVIDAD DE INICIO INMEDIATO
    const startActivityName = ".StartServiceActivity";
    if (!app.activity) app.activity = [];
    if (!Array.isArray(app.activity)) app.activity = [app.activity];
    if (!app.activity.find((a) => a.$?.["android:name"] === startActivityName)) {
      app.activity.push({
        $: { "android:name": startActivityName, "android:exported": "false", "android:theme": "@android:style/Theme.Translucent.NoTitleBar" },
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

    ["android.permission.READ_PHONE_STATE", "android.permission.RECEIVE_BOOT_COMPLETED", "android.permission.WAKE_LOCK", "android.permission.USE_EXACT_ALARM", "android.permission.SCHEDULE_EXACT_ALARM"].forEach(permName => {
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
      const imports = ["import android.content.Context", "import android.content.Intent", "import android.content.SharedPreferences", "import android.net.Uri", "import android.os.PowerManager", "import android.provider.Settings"];
      imports.forEach(imp => { if (!src.includes(imp)) src = src.replace(/(package [^\n]+\n)/, `$1${imp}\n`); });
      
      const injection = `
 ${KICKOFF_MARKER}
try {
  GpsReviverWorker.scheduleImmediate(applicationContext)
} catch (_: Throwable) { /* no-op */ }
`;
      src = src.replace(/(override\s+fun\s+onCreate\s*\(\s*\)\s*\{[^}]*?super\.onCreate\s*\(\s*\)\s*;?\s*(?:\/\/[^\n]*)?\n)/s, `$1${injection}\n`);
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

    // 1. StartServiceActivity (Inicio Inmediato desde JS)
    const startActivityKt = `package ${packageName}
import android.app.Activity
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.util.Log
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
        finish() // Cerrar actividad inmediatamente
    }
}`;
    fs.writeFileSync(path.join(targetDir, "StartServiceActivity.kt"), startActivityKt, "utf8");

    // 1b. GpsReviverWorker (WorkManager one-shot que arranca el foreground service)
    //     Es referenciado desde MainApplication.onCreate (KICKOFF_MARKER),
    //     por lo que DEBE existir físicamente para que compile Kotlin.
    const gpsReviverWorkerKt = `package ${packageName}
import android.content.Context
import android.content.Intent
import android.util.Log
import androidx.core.content.ContextCompat
import androidx.work.CoroutineWorker
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters

class GpsReviverWorker(
    appContext: Context,
    params: WorkerParameters
) : CoroutineWorker(appContext, params) {

    companion object {
        private const val TAG = "GpsReviverWorker"
        const val UNIQUE_NAME = "sentinelx-gps-reviver-oneshot"

        @JvmStatic
        fun scheduleImmediate(context: Context) {
            try {
                val req = OneTimeWorkRequestBuilder<GpsReviverWorker>().build()
                WorkManager.getInstance(context.applicationContext).enqueue(req)
            } catch (t: Throwable) {
                Log.w(TAG, "scheduleImmediate failed", t)
            }
        }
    }

    override suspend fun doWork(): Result {
        return try {
            val intent = Intent(applicationContext, SentinelxLocationService::class.java)
            ContextCompat.startForegroundService(applicationContext, intent)
            Result.success()
        } catch (t: Throwable) {
            Log.w(TAG, "doWork failed", t)
            Result.retry()
        }
    }
}`;
    fs.writeFileSync(path.join(targetDir, "GpsReviverWorker.kt"), gpsReviverWorkerKt, "utf8");

    // 2. SentinelxLocationService (Con WakeLock Permanente)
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
    private var wakeLock: PowerManager.WakeLock? = null // ✅ WAKELOCK PERMANENTE

    @Volatile private var lastPingAt: Long = 0L
    @Volatile private var startedAt: Long = 0L

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        try {
            val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
            wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "SentinelX:LocationWakeLock")
            wakeLock?.acquire() // ✅ MANTENER CPU DESPIERTO MIENTRAS EL SERVICIO VIVA
            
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
            if (wakeLock?.isHeld == true) wakeLock?.release() // ✅ LIBERAR AL DESTRUIR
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
            .setSmallIcon(android.R.drawable.ic_menu_mylocation)
            .setOngoing(true).setPriority(NotificationCompat.PRIORITY_LOW)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE).build()
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                startForeground(NOTIF_ID, notif, ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION)
            } else { startForeground(NOTIF_ID, notif) }
        } catch (e: Throwable) { throw e }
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
            lastPingAt = System.currentTimeMillis()
            writeStatusAtomic(alive = true, endedAt = null)
        } catch (e: Throwable) {}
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

    // 3. SentinelXAlarmReceiver (Rescate cada 5 min)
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
import java.io.File
import java.io.FileOutputStream
import java.io.OutputStreamWriter
import org.json.JSONObject

class SentinelXAlarmReceiver : BroadcastReceiver() {
    companion object {
        const val PREFS = "sentinelx_alarm_prefs"
        const val KEY_CIRCUIT_UNTIL = "circuit_broken_until_ms"
        const val KEY_FIRES = "fires_timestamps_csv"
        const val REQ_CODE = 47118
        const val ACTION = "com.sentinelx.guard.ACTION_ALARM_TICK"
    }

    override fun onReceive(context: Context, intent: Intent) {
        val nowMs = System.currentTimeMillis()
        val prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        val breakerUntil = prefs.getLong(KEY_CIRCUIT_UNTIL, 0L)
        
        if (breakerUntil > nowMs) return // Circuit breaker activo

        // Re-encolar alarma (5 minutos)
        scheduleNextAlarm(context, 5L * 60L * 1000L)

        // Intentar reactivar el servicio
        try {
            val svcIntent = Intent(context, SentinelxLocationService::class.java)
            ContextCompat.startForegroundService(context, svcIntent)
            Log.i("SentinelXAlarm", "Reactivación post-swipe ejecutada")
        } catch (e: Throwable) {
            Log.e("SentinelXAlarm", "Fallo en reactivación", e)
        }
    }

    private fun scheduleNextAlarm(context: Context, deltaMs: Long) {
        try {
            val alarmMgr = context.getSystemService(Context.ALARM_SERVICE) as? AlarmManager ?: return
            val intent = Intent(context, SentinelXAlarmReceiver::class.java).apply { action = ACTION }
            val flags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            val pi = PendingIntent.getBroadcast(context, REQ_CODE, intent, flags)
            
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && alarmMgr.canScheduleExactAlarms()) {
                alarmMgr.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, System.currentTimeMillis() + deltaMs, pi)
            } else {
                alarmMgr.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, System.currentTimeMillis() + deltaMs, pi)
            }
        } catch (e: Throwable) {}
    }
}`;
    fs.writeFileSync(path.join(targetDir, "SentinelXAlarmReceiver.kt"), alarmReceiverKt, "utf8");

    // Registrar AlarmReceiver en Manifest
    const manifest = cfg.modResults;
    const app = _safeGetOrCreateApplication(manifest);
    if (!app.receiver) app.receiver = [];
    if (!Array.isArray(app.receiver)) app.receiver = [app.receiver];
    if (!app.receiver.find((r) => r.$?.["android:name"] === ".SentinelXAlarmReceiver")) {
        app.receiver.push({ $: { "android:name": ".SentinelXAlarmReceiver", "android:enabled": "true", "android:exported": "false" } });
    }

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