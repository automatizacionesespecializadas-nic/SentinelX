/**
 * SentinelX — Expo Config Plugin para blindar el GPS background en Android.
 * 
 * ═══════════════════════════════════════════════════════════════════════════
 * ARQUITECTURA SIX-SIGMA v7 — Defense in Depth (Reactivación post-swipe-up)
 * ═══════════════════════════════════════════════════════════════════════════
 * 
 * CAPA 1 — WATCHDOG SELF-PERPETUANTE (WorkManager)
 *   GpsReviverWorker se re-encola a sí mismo cada 90-180s (adaptativo).
 * 
 * CAPA 2 — PHONE STATE RECEIVER (llamadas SIM)
 *   Reduce el gap del watchdog a 0 tras colgar una llamada celular.
 * 
 * CAPA 3 — BOOT COMPLETED RECEIVER
 *   Re-arma el watchdog tras reinicio del dispositivo.
 * 
 * CAPA 4 — MAIN APPLICATION KICKOFF
 *   Al arrancar el proceso, enqueue inmediato del watchdog.
 * 
 * CAPA 5 — ALARM MANAGER DE REACTIVACIÓN (5 min)
 *   Cuando la app está stopped=true (tras swipe up), el FGS pierde los
 *   callbacks de ubicación. Este AlarmManager se dispara cada 5 min para
 *   "des-stopear" la app temporalmente y reactivar el SentinelxLocationService.
 *   Clave: NO acquire WakeLock manual (usa el brief allowlist de ~10s
 *   que setExactAndAllowWhileIdle otorga automáticamente).
 * 
 * ────────────────────────────────────────────────────────────────────────────
 * CORRECCIONES ANTI-Iter 21 (arquitectura acordada):
 *   1. ZERO WakeLock manual en AlarmReceiver.
 *   2. SINGLE re-arm source — sólo SentinelXAlarmReceiver.onReceive() llama
 *      a scheduleNextAlarm. GpsReviverWorker NO re-arma alarms.
 *   3. IDEMPOTENCIA total — si intent=false OR fgsAlive=true, NO-OP completo.
 *   4. CIRCUIT BREAKER — max 10 fires/hora. Al exceder, auto-freeze 2h.
 *   5. USE_EXACT_ALARM permission (no revocable) para apps de seguridad.
 * ═══════════════════════════════════════════════════════════════════════════
 */

const fs = require("fs");
const path = require("path");
const {
  withAndroidManifest,
  withMainApplication,
  withDangerousMod,
  AndroidConfig,
} = require("@expo/config-plugins");

const LOCATION_SERVICE_NAME = "expo.modules.location.services.LocationTaskService";
const WORKMANAGER_DEP = 'implementation("androidx.work:work-runtime:2.9.1")';
const WORKMANAGER_MARKER = "// SentinelX-workmanager-dep v4";
const KICKOFF_MARKER = "// SentinelX-watchdog-kickoff v1";
const BATT_OPT_MARKER = "// SentinelX-batt-opt-dialog v1";
const EXIT_REASON_MARKER = "// SentinelX-exit-reason-probe v1";

function withGpsServiceHardening(config) {
  return withAndroidManifest(config, (cfg) => {
    const manifest = cfg.modResults;
    const app = AndroidConfig.Manifest.getMainApplicationOrThrow(manifest);
    if (!app.service) app.service = [];
    if (!Array.isArray(app.service)) app.service = [app.service];

    // MODO NUCLEAR: Escanear TODOS los servicios y eliminar "connectedDevice"
    app.service.forEach((s) => {
      if (s.$ && s.$["android:foregroundServiceType"]) {
        let types = s.$["android:foregroundServiceType"].split("|").map((t) => t.trim());
        types = types.filter((t) => t !== "connectedDevice");
        if (types.length === 0) {
          types = ["location"];
        }
        s.$["android:foregroundServiceType"] = types.join("|");
      }
    });

    const desiredAttrs = {
      "android:name": LOCATION_SERVICE_NAME,
      "android:foregroundServiceType": "location",
      "android:exported": "false",
      "android:stopWithTask": "false",
    };

    const existing = app.service.find((s) => {
      const name = (s && s.$ && s.$["android:name"]) || "";
      return (
        name === LOCATION_SERVICE_NAME ||
        name === ".services.LocationTaskService" ||
        name.endsWith(".services.LocationTaskService") ||
        name === "expo.modules.location.LocationTaskService"
      );
    });
    if (existing) {
      existing.$ = { ...existing.$, ...desiredAttrs };
    } else {
      app.service.push({ $: desiredAttrs });
    }

    const nativeSvcName = ".SentinelxLocationService";
    const existingNative = app.service.find((s) => {
      const name = (s && s.$ && s.$["android:name"]) || "";
      return name === nativeSvcName || name.endsWith(".SentinelxLocationService");
    });
    const nativeAttrs = {
      "android:name": nativeSvcName,
      "android:foregroundServiceType": "location",
      "android:exported": "false",
      "android:stopWithTask": "false",
    };
    if (existingNative) {
      existingNative.$ = { ...existingNative.$, ...nativeAttrs };
    } else {
      app.service.push({ $: nativeAttrs });
    }

    return cfg;
  });
}

function withRequiredPermissions(config) {
  return withAndroidManifest(config, (cfg) => {
    const manifest = cfg.modResults;
    if (!manifest.manifest["uses-permission"]) {
      manifest.manifest["uses-permission"] = [];
    }
    if (!Array.isArray(manifest.manifest["uses-permission"])) {
      manifest.manifest["uses-permission"] = [manifest.manifest["uses-permission"]];
    }

    const requiredPerms = [
      "android.permission.READ_PHONE_STATE",
      "android.permission.RECEIVE_BOOT_COMPLETED",
      "android.permission.WAKE_LOCK",
      "android.permission.USE_EXACT_ALARM",
      "android.permission.SCHEDULE_EXACT_ALARM",
    ];

    for (const permName of requiredPerms) {
      const exists = manifest.manifest["uses-permission"].some(
        (p) => p && p.$ && p.$["android:name"] === permName
      );
      if (!exists) {
        manifest.manifest["uses-permission"].push({
          $: { "android:name": permName },
        });
      }
    }
    return cfg;
  });
}

function withReceiversManifest(config) {
  return withAndroidManifest(config, (cfg) => {
    const manifest = cfg.modResults;
    const app = AndroidConfig.Manifest.getMainApplicationOrThrow(manifest);
    if (!app.receiver) app.receiver = [];
    if (!Array.isArray(app.receiver)) app.receiver = [app.receiver];

    const phoneReceiverName = ".PhoneStateReceiver";
    if (!app.receiver.find((r) => r?.$?.["android:name"] === phoneReceiverName)) {
      app.receiver.push({
        $: {
          "android:name": phoneReceiverName,
          "android:enabled": "true",
          "android:exported": "true",
        },
        "intent-filter": [
          {
            $: { "android:priority": "999" },
            action: [{ $: { "android:name": "android.intent.action.PHONE_STATE" } }],
          },
        ],
      });
    }

    const bootReceiverName = ".BootCompletedReceiver";
    if (!app.receiver.find((r) => r?.$?.["android:name"] === bootReceiverName)) {
      app.receiver.push({
        $: {
          "android:name": bootReceiverName,
          "android:enabled": "true",
          "android:exported": "true",
          "android:directBootAware": "false",
        },
        "intent-filter": [
          {
            action: [
              { $: { "android:name": "android.intent.action.BOOT_COMPLETED" } },
              { $: { "android:name": "android.intent.action.QUICKBOOT_POWERON" } },
              { $: { "android:name": "com.htc.intent.action.QUICKBOOT_POWERON" } },
              { $: { "android:name": "android.intent.action.MY_PACKAGE_REPLACED" } },
            ],
          },
        ],
      });
    }

    const alarmReceiverName = ".SentinelXAlarmReceiver";
    if (!app.receiver.find((r) => r?.$?.["android:name"] === alarmReceiverName)) {
      app.receiver.push({
        $: {
          "android:name": alarmReceiverName,
          "android:enabled": "true",
          "android:exported": "false",
        },
      });
    }
    return cfg;
  });
}

const MAIN_APP_IMPORTS = [
  "import android.content.Context",
  "import android.content.Intent",
  "import android.content.SharedPreferences",
  "import android.net.Uri",
  "import android.os.PowerManager",
  "import android.provider.Settings",
];

const BATT_OPT_BLOCK = `${BATT_OPT_MARKER}
try {
  val prefs: SharedPreferences = applicationContext.getSharedPreferences(
    "sentinelx_native_prefs", Context.MODE_PRIVATE
  )
  val lastAskedAt = prefs.getLong("battery_opt_asked_at", 0L)
  val now = System.currentTimeMillis()
  val REPROMPT_INTERVAL_MS = 6L * 60L * 60L * 1000L
  val RECENT_KILL_WINDOW_MS = 4L * 60L * 60L * 1000L
  val lastKillAt = prefs.getLong("last_fgs_kill_at", 0L)
  val recentKill = (now - lastKillAt) < RECENT_KILL_WINDOW_MS
  val pm = applicationContext.getSystemService(Context.POWER_SERVICE) as PowerManager
  val pkg = applicationContext.packageName
  val isIgnoring = pm.isIgnoringBatteryOptimizations(pkg)

  try {
    val stateFile = java.io.File(applicationContext.filesDir, "battery_opt_state.txt")
    val payload = "{\\\"is_ignoring\\\":" + isIgnoring + ",\\\"checked_at\\\":" + now + "}"
    stateFile.writeText(payload)
    android.util.Log.i("SentinelX", "battery_opt_state.txt written (onCreate): path=" + stateFile.absolutePath + " isIgnoring=" + isIgnoring)
  } catch (_: Throwable) { /* best-effort */ }

  val shouldPrompt = !isIgnoring && (recentKill || (now - lastAskedAt) >= REPROMPT_INTERVAL_MS)
  if (shouldPrompt) {
    val intent = Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS)
    intent.data = Uri.parse("package:" + pkg)
    intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    try { applicationContext.startActivity(intent) } catch (_: Throwable) { /* no-op */ }
    prefs.edit().putLong("battery_opt_asked_at", now).apply()
  }
} catch (_: Throwable) { /* nunca crashear por esto */ }
`;

const KICKOFF_BLOCK = ` ${KICKOFF_MARKER}
try {
  GpsReviverWorker.scheduleImmediate(applicationContext)
} catch (_: Throwable) { /* no-op */ }
`;

const VOIP_INIT_MARKER = "// SentinelX-voip-init v1";
const VOIP_INIT_BLOCK = ` ${VOIP_INIT_MARKER}
try {
  VoipStateManager.init(applicationContext)
} catch (_: Throwable) { /* no-op */ }
`;

const EXIT_REASON_BLOCK = `${EXIT_REASON_MARKER}
try {
  if (android.os.Build.VERSION.SDK_INT >= 30) {
    val am = applicationContext.getSystemService(Context.ACTIVITY_SERVICE) as android.app.ActivityManager
    val reasons = am.getHistoricalProcessExitReasons(applicationContext.packageName, 0, 1)
    if (reasons.isNotEmpty()) {
      val r = reasons[0]
      val reasonName = when (r.reason) {
        android.app.ApplicationExitInfo.REASON_LOW_MEMORY -> "LOW_MEMORY"
        android.app.ApplicationExitInfo.REASON_ANR -> "ANR"
        android.app.ApplicationExitInfo.REASON_CRASH -> "CRASH"
        android.app.ApplicationExitInfo.REASON_CRASH_NATIVE -> "CRASH_NATIVE"
        android.app.ApplicationExitInfo.REASON_EXCESSIVE_RESOURCE_USAGE -> "EXCESSIVE_RESOURCE_USAGE"
        android.app.ApplicationExitInfo.REASON_EXIT_SELF -> "EXIT_SELF"
        android.app.ApplicationExitInfo.REASON_INITIALIZATION_FAILURE -> "INIT_FAILURE"
        android.app.ApplicationExitInfo.REASON_OTHER -> "OTHER"
        android.app.ApplicationExitInfo.REASON_PERMISSION_CHANGE -> "PERMISSION_CHANGE"
        android.app.ApplicationExitInfo.REASON_SIGNALED -> "SIGNALED"
        android.app.ApplicationExitInfo.REASON_UNKNOWN -> "UNKNOWN"
        android.app.ApplicationExitInfo.REASON_USER_REQUESTED -> "USER_REQUESTED"
        android.app.ApplicationExitInfo.REASON_USER_STOPPED -> "USER_STOPPED"
        else -> "UNMAPPED_" + r.reason
      }
      val jo = org.json.JSONObject()
      jo.put("reason", r.reason)
      jo.put("reason_name", reasonName)
      jo.put("description", r.description ?: "")
      jo.put("importance", r.importance)
      jo.put("pss", r.pss)
      jo.put("rss", r.rss)
      jo.put("timestamp", r.timestamp)
      jo.put("process", r.processName ?: "")
      val json = jo.toString()
      val dbFile = applicationContext.getDatabasePath("RKStorage")
      if (dbFile.exists()) {
        val db = android.database.sqlite.SQLiteDatabase.openDatabase(
          dbFile.absolutePath, null, android.database.sqlite.SQLiteDatabase.OPEN_READWRITE
        )
        try {
          db.execSQL("CREATE TABLE IF NOT EXISTS catalystLocalStorage(key TEXT PRIMARY KEY, value TEXT NOT NULL)")
          val stmt = db.compileStatement("INSERT OR REPLACE INTO catalystLocalStorage(key,value) VALUES(?,?)")
          try {
            stmt.bindString(1, "sentinelx_last_exit_reason")
            stmt.bindString(2, json)
            stmt.executeInsert()
          } finally { stmt.close() }
        } finally { db.close() }
      }
      if (r.reason == android.app.ApplicationExitInfo.REASON_SIGNALED && r.importance <= 230) {
        try {
          val killPrefs = applicationContext.getSharedPreferences("sentinelx_native_prefs", Context.MODE_PRIVATE)
          killPrefs.edit().putLong("last_fgs_kill_at", System.currentTimeMillis()).apply()
        } catch (_: Throwable) { /* best-effort */ }
      }
    }
  }
} catch (_: Throwable) { /* nunca crashear por esto */ }
`;

function withMainApplicationHooks(config) {
  return withMainApplication(config, (cfg) => {
    let src = cfg.modResults.contents;
    const needsBattery = !src.includes(BATT_OPT_MARKER);
    const needsKickoff = !src.includes(KICKOFF_MARKER);
    const needsExitReason = !src.includes(EXIT_REASON_MARKER);
    const needsVoipInit = !src.includes(VOIP_INIT_MARKER);
    if (!needsBattery && !needsKickoff && !needsExitReason && !needsVoipInit) return cfg;

    for (const imp of MAIN_APP_IMPORTS) {
      if (!src.includes(imp)) {
        src = src.replace(/(package [^\n]+\n)/, `$1${imp}\n`);
      }
    }

    const onCreateRegex = /(override\s+fun\s+onCreate\s*\(\s*\)\s*\{[^}]*?super\.onCreate\s*\(\s*\)\s*;?\s*(?:\/\/[^\n]*)?\n)/s;
    const before = src;
    let injection = "";
    if (needsExitReason) injection += EXIT_REASON_BLOCK;
    if (needsBattery) injection += BATT_OPT_BLOCK;
    if (needsVoipInit) injection += VOIP_INIT_BLOCK;
    if (needsKickoff) injection += KICKOFF_BLOCK;
    src = src.replace(onCreateRegex, `$1${injection}\n`);
    
    if (src === before) {
      const fallbackRegex = /(super\.onCreate\s*\(\s*\)\s*;?\s*\n)/;
      src = src.replace(fallbackRegex, `$1${injection}\n`);
      if (src === before) {
        console.error("[withSentinelXNativeFixes] ❌ ERROR: No se pudo inyectar hooks en MainApplication.kt.");
      }
    }

    cfg.modResults.contents = src;
    return cfg;
  });
}

function withNativeKotlinSources(config) {
  return withDangerousMod(config, [
    "android",
    async (cfg) => {
      const packageName = (cfg.android && cfg.android.package) || AndroidConfig.Package.getPackage(cfg) || "com.sentinelx.app";
      const packagePath = packageName.replace(/\./g, "/");
      const targetDir = path.join(cfg.modRequest.platformProjectRoot, "app/src/main/java", packagePath);
      fs.mkdirSync(targetDir, { recursive: true });

      const phoneStateKt = `package ${packageName}

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.telephony.TelephonyManager
import android.util.Log

class PhoneStateReceiver : BroadcastReceiver() {
    private val TAG = "SentinelXPhoneState"

    override fun onReceive(context: Context, intent: Intent) {
        try {
            if (intent.action != "android.intent.action.PHONE_STATE") return
            val state = intent.getStringExtra(TelephonyManager.EXTRA_STATE)
            if (state == null) {
                Log.w(TAG, "EXTRA_STATE is null. Intent action: \${intent.action}")
                return
            }
            val appCtx = context.applicationContext ?: context
            val prefs = try {
                appCtx.getSharedPreferences("sentinelx_native_prefs", Context.MODE_PRIVATE)
            } catch (e: Throwable) {
                Log.e(TAG, "getSharedPreferences fail: \${e.message}")
                return
            }

            when (state) {
                TelephonyManager.EXTRA_STATE_OFFHOOK,
                TelephonyManager.EXTRA_STATE_RINGING -> {
                    try { prefs.edit().putBoolean("phone_was_active", true).apply() }
                    catch (e: Throwable) { Log.e(TAG, "prefs write fail: \${e.message}") }
                }
                TelephonyManager.EXTRA_STATE_IDLE -> {
                    val wasActive = try { prefs.getBoolean("phone_was_active", false) } catch (_: Throwable) { false }
                    if (!wasActive) return
                    try { prefs.edit().putBoolean("phone_was_active", false).apply() }
                    catch (e: Throwable) { Log.e(TAG, "prefs clear fail: \${e.message}") }
                    try { GpsReviverWorker.scheduleImmediate(appCtx) }
                    catch (e: Throwable) { Log.e(TAG, "Kickoff fail: \${e.message}") }
                }
            }
        } catch (e: Throwable) {
            Log.e(TAG, "onReceive crash: \${e.message}")
        }
    }
}`;
      fs.writeFileSync(path.join(targetDir, "PhoneStateReceiver.kt"), phoneStateKt, "utf8");

      const bootReceiverKt = `package ${packageName}

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.util.Log

class BootCompletedReceiver : BroadcastReceiver() {
    private val TAG = "SentinelXBoot"

    override fun onReceive(context: Context, intent: Intent) {
        try {
            val action = intent.action ?: return
            val validActions = setOf(
                Intent.ACTION_BOOT_COMPLETED,
                "android.intent.action.QUICKBOOT_POWERON",
                "com.htc.intent.action.QUICKBOOT_POWERON",
                Intent.ACTION_MY_PACKAGE_REPLACED,
            )
            if (action !in validActions) return
            GpsReviverWorker.scheduleImmediate(context)
        } catch (e: Throwable) {
            Log.e(TAG, "Boot handler crash: \${e.message}")
        }
    }
}`;
      fs.writeFileSync(path.join(targetDir, "BootCompletedReceiver.kt"), bootReceiverKt, "utf8");

      const alarmReceiverKt = `package ${packageName}

import android.app.AlarmManager
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.SharedPreferences
import android.database.sqlite.SQLiteDatabase
import android.os.Build
import android.util.Log
import androidx.core.content.ContextCompat
import java.io.File
import java.io.FileOutputStream
import java.io.OutputStreamWriter
import org.json.JSONObject

class SentinelXAlarmReceiver : BroadcastReceiver() {
    private val TAG = "SentinelXAlarm"

    override fun onReceive(context: Context, intent: Intent) {
        val startedAtMs = System.currentTimeMillis()
        try {
            val prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
            val breakerUntil = prefs.getLong(KEY_CIRCUIT_UNTIL, 0L)
            val nowMs = System.currentTimeMillis()
            
            if (breakerUntil > nowMs) {
                Log.w(TAG, "Circuit breaker ACTIVO hasta \${breakerUntil}. NO-OP.")
                fireTelemetryAsync(context, "ALARM_FIRED", mapOf(
                    "action_taken" to "circuit_broken",
                    "breaker_remaining_ms" to (breakerUntil - nowMs).toString(),
                    "receiver_duration_ms" to (System.currentTimeMillis() - startedAtMs).toString()
                ))
                return
            }

            val didTrip = bumpFireCounterAndCheckBreaker(prefs, nowMs, context)
            val intentActive = readSentinelxGpsActive(context)
            val fgsAlive = isFgsAlive(context)

            var actionTaken = "noop"
            if (!intentActive) {
                actionTaken = "noop_intent_false"
                Log.d(TAG, "intent=false → NO-OP.")
            } else if (fgsAlive) {
                actionTaken = "noop_alive"
                Log.d(TAG, "FGS vivo → NO-OP (idempotencia).")
            } else {
                try {
                    val svcIntent = Intent(context, SentinelxLocationService::class.java)
                    ContextCompat.startForegroundService(context, svcIntent)
                    actionTaken = "revive"
                    Log.i(TAG, "startForegroundService dispatched — reactivación post-swipe.")
                } catch (e: Throwable) {
                    actionTaken = "revive_failed"
                    Log.e(TAG, "startForegroundService fail: \${e.message}")
                }
            }

            // SIX SIGMA v7: Reactivación cada 5 min para "des-stopear" la app tras swipe up
            val nextDeltaMs: Long = 5L * 60L * 1000L

            val durationMs = System.currentTimeMillis() - startedAtMs
            fireTelemetryAsync(context, "ALARM_FIRED", mapOf(
                "fgs_was_alive" to fgsAlive.toString(),
                "intent_active" to intentActive.toString(),
                "action_taken" to actionTaken,
                "next_scheduled_delta_ms" to nextDeltaMs.toString(),
                "receiver_duration_ms" to durationMs.toString(),
                "circuit_tripped_this_fire" to didTrip.toString()
            ))

            // Re-encolar la próxima alarma SIEMPRE, EXCEPTO si el circuit breaker está activo
            if (breakerUntil <= nowMs && nextDeltaMs > 0) {
                scheduleNextAlarm(context, "post_receive", nextDeltaMs)
            }

        } catch (e: Throwable) {
            Log.e(TAG, "onReceive crash: \${e.message}")
            fireTelemetryAsync(context, "ALARM_FIRED", mapOf(
                "action_taken" to "receiver_exception",
                "err" to (e.message ?: "unknown").take(140),
                "receiver_duration_ms" to (System.currentTimeMillis() - startedAtMs).toString()
            ))
        }
    }

    companion object {
        private const val TAG_C = "SentinelXAlarm"
        const val PREFS = "sentinelx_alarm_prefs"
        const val KEY_FIRES = "fires_timestamps_csv"
        const val KEY_CIRCUIT_UNTIL = "circuit_broken_until_ms"
        const val KEY_LAST_SCHED = "last_scheduled_at_ms"
        const val CADENCE_MS: Long = 15L * 60L * 1000L
        const val MAX_FIRES_PER_HOUR = 10
        const val CIRCUIT_COOLOFF_MS: Long = 2L * 60L * 60L * 1000L
        const val REQ_CODE = 47118
        const val ACTION = "com.sentinelx.guard.ACTION_ALARM_TICK"
        const val EVENTS_FILE = "sentinelx_alarm_events.jsonl"

        @JvmStatic
        fun scheduleNextAlarm(context: Context, source: String, deltaMs: Long = CADENCE_MS): Long {
            val alarmMgr = context.getSystemService(Context.ALARM_SERVICE) as? AlarmManager ?: return -1L
            val intent = Intent(context, SentinelXAlarmReceiver::class.java).apply { action = ACTION }
            val flags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            val pi = PendingIntent.getBroadcast(context, REQ_CODE, intent, flags)
            val nowMs = System.currentTimeMillis()
            val triggerAt = nowMs + deltaMs
            var strategy = "unknown"
            try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                    if (alarmMgr.canScheduleExactAlarms()) {
                        alarmMgr.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, triggerAt, pi)
                        strategy = "exact_allow_while_idle"
                    } else {
                        alarmMgr.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, triggerAt, pi)
                        strategy = "inexact_allow_while_idle"
                    }
                } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                    alarmMgr.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, triggerAt, pi)
                    strategy = "inexact_allow_while_idle_prem"
                } else {
                    alarmMgr.set(AlarmManager.RTC_WAKEUP, triggerAt, pi)
                    strategy = "legacy_set"
                }
                context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putLong(KEY_LAST_SCHED, nowMs).apply()
                fireTelemetryAsync(context, "ALARM_SCHEDULED", mapOf("source" to source, "strategy" to strategy, "delta_ms" to deltaMs.toString()))
                return deltaMs
            } catch (e: SecurityException) {
                try {
                    alarmMgr.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, triggerAt, pi)
                    return deltaMs
                } catch (e2: Throwable) {
                    return -1L
                }
            } catch (e: Throwable) {
                return -1L
            }
        }

        @JvmStatic
        fun cancelAlarm(context: Context) {
            try {
                val alarmMgr = context.getSystemService(Context.ALARM_SERVICE) as? AlarmManager ?: return
                val intent = Intent(context, SentinelXAlarmReceiver::class.java).apply { action = ACTION }
                val flags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
                val pi = PendingIntent.getBroadcast(context, REQ_CODE, intent, flags)
                alarmMgr.cancel(pi)
            } catch (e: Throwable) {}
        }

        @JvmStatic
        fun resetCircuitBreaker(context: Context) {
            try {
                context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().remove(KEY_CIRCUIT_UNTIL).remove(KEY_FIRES).apply()
            } catch (e: Throwable) {}
        }

        private fun bumpFireCounterAndCheckBreaker(prefs: SharedPreferences, nowMs: Long, context: Context): Boolean {
            val cutoff = nowMs - 3_600_000L
            val raw = prefs.getString(KEY_FIRES, "") ?: ""
            val kept = raw.split(",").asSequence().filter { it.isNotBlank() }.mapNotNull { it.toLongOrNull() }.filter { it >= cutoff }.toMutableList()
            kept.add(nowMs)
            val editor = prefs.edit().putString(KEY_FIRES, kept.joinToString(","))
            val tripped = kept.size >= MAX_FIRES_PER_HOUR
            if (tripped) {
                editor.putLong(KEY_CIRCUIT_UNTIL, nowMs + CIRCUIT_COOLOFF_MS)
                fireTelemetryAsync(context, "ALARM_CIRCUIT_BREAKER_TRIP", mapOf("fires_last_hour" to kept.size.toString(), "threshold" to MAX_FIRES_PER_HOUR.toString(), "cooloff_ms" to CIRCUIT_COOLOFF_MS.toString()))
            }
            editor.apply()
            return tripped
        }

        @JvmStatic
        fun readSentinelxGpsActive(context: Context): Boolean {
            val sqliteResult = readIntentFromRKStorage(context)
            if (sqliteResult != null) return sqliteResult
            return readIntentFromFile(context)
        }

        private fun readIntentFromRKStorage(context: Context): Boolean? {
            var db: SQLiteDatabase? = null
            return try {
                val dbFile = context.getDatabasePath("RKStorage")
                if (!dbFile.exists()) return null
                db = SQLiteDatabase.openDatabase(dbFile.absolutePath, null, SQLiteDatabase.OPEN_READONLY)
                val cursor = db.rawQuery("SELECT value FROM catalystLocalStorage WHERE key = ?", arrayOf("sentinelx_gps_active"))
                var result: Boolean? = null
                if (cursor.moveToFirst()) {
                    val v = cursor.getString(0) ?: ""
                    result = v == "true" || v == "\\"true\\"" || v == "1"
                }
                cursor.close()
                result
            } catch (e: Throwable) { null } finally { try { db?.close() } catch (_: Throwable) {} }
        }

        private fun readIntentFromFile(context: Context): Boolean {
            return try {
                val flagFile = File(context.filesDir, "sentinelx_intent_flag.txt")
                if (!flagFile.exists()) return false
                val raw = flagFile.readText(Charsets.UTF_8).trim().lowercase()
                raw == "true" || raw == "\\"true\\"" || raw == "1"
            } catch (e: Throwable) { false }
        }

        private fun isFgsAlive(context: Context): Boolean {
            return try {
                if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) return false
                val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return false
                val active = nm.activeNotifications ?: return false
                for (sbn in active) {
                    val ch = sbn.notification?.channelId ?: continue
                    if (ch.contains("sentinelx", ignoreCase = true) || ch.contains("location", ignoreCase = true) || ch.contains("expo", ignoreCase = true)) {
                        return true
                    }
                }
                false
            } catch (e: Throwable) { false }
        }

        @JvmStatic
        fun fireTelemetryAsync(context: Context, eventType: String, data: Map<String, String>) {
            val t = Thread {
                try {
                    val file = File(context.filesDir, EVENTS_FILE)
                    val json = JSONObject().apply {
                        put("type", eventType)
                        put("ts", System.currentTimeMillis())
                        val d = JSONObject()
                        for ((k, v) in data) d.put(k, v)
                        put("data", d)
                    }
                    if (file.exists() && file.length() > 512L * 1024L) {
                        try { file.writeText("") } catch (_: Throwable) {}
                    }
                    FileOutputStream(file, true).use { fos ->
                        OutputStreamWriter(fos, Charsets.UTF_8).use { osw ->
                            osw.write(json.toString())
                            osw.write("\\n")
                            osw.flush()
                        }
                    }
                } catch (e: Throwable) {}
            }
            t.isDaemon = true
            t.name = "SentinelXAlarmTelemetry"
            t.start()
        }
    }
}`;
      fs.writeFileSync(path.join(targetDir, "SentinelXAlarmReceiver.kt"), alarmReceiverKt, "utf8");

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
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import com.google.android.gms.location.FusedLocationProviderClient
import com.google.android.gms.location.LocationCallback
import com.google.android.gms.location.LocationRequest
import com.google.android.gms.location.LocationResult
import com.google.android.gms.location.LocationServices
import com.google.android.gms.location.Priority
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
    @Volatile private var lastPingAt: Long = 0L
    @Volatile private var startedAt: Long = 0L

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        try {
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
                ensureChannel()
                promoteToForeground()
                if (fusedClient == null) {
                    fusedClient = LocationServices.getFusedLocationProviderClient(this)
                    registerLocationUpdates()
                }
                started = true
                startedAt = System.currentTimeMillis()
                writeStatusAtomic(alive = true, endedAt = null)
            } else {
                try {
                    val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
                    nm.notify(NOTIF_ID, buildNotification())
                } catch (_: Throwable) {}
            }
        } catch (e: Throwable) {}
        return START_STICKY
    }

    override fun onDestroy() {
        try {
            locationCallback?.let { fusedClient?.removeLocationUpdates(it) }
        } catch (_: Throwable) {}
        fusedClient = null
        locationCallback = null
        started = false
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
                val ch = NotificationChannel(CHANNEL_ID_NATIVE, "SentinelX GPS Nativo", NotificationManager.IMPORTANCE_LOW)
                ch.description = "Servicio en primer plano de ubicación"
                ch.setShowBadge(false)
                ch.enableVibration(false)
                ch.enableLights(false)
                nm.createNotificationChannel(ch)
            }
        } catch (e: Throwable) {}
    }

    private fun promoteToForeground() {
        val notif = buildNotification()
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                startForeground(NOTIF_ID, notif, ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION)
            } else {
                startForeground(NOTIF_ID, notif)
            }
        } catch (e: Throwable) { throw e }
    }

    private fun buildNotification(): Notification {
        return NotificationCompat.Builder(this, CHANNEL_ID_NATIVE)
            .setContentTitle("SentinelX en patrullaje")
            .setContentText("Ubicación protegida (modo nativo).")
            .setSmallIcon(android.R.drawable.ic_menu_mylocation)
            .setOngoing(true)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
            .build()
    }

    private fun hasFineLocation(): Boolean {
        return ContextCompat.checkSelfPermission(this, Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED
    }

    private fun registerLocationUpdates() {
        try {
            if (!hasFineLocation()) { stopSelf(); return }
            val client = fusedClient ?: return
            val req = LocationRequest.Builder(Priority.PRIORITY_HIGH_ACCURACY, LOCATION_INTERVAL_MS)
                .setMinUpdateIntervalMillis(LOCATION_MIN_INTERVAL_MS)
                .setWaitForAccurateLocation(false)
                .build()
            val cb = object : LocationCallback() {
                override fun onLocationResult(result: LocationResult) {
                    try {
                        for (loc in result.locations) persistPing(loc)
                    } catch (e: Throwable) {}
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
            val json = JSONObject()
            json.put("lat", loc.latitude)
            json.put("lng", loc.longitude)
            json.put("precision", loc.accuracy.toDouble())
            json.put("velocidad", if (loc.hasSpeed()) loc.speed.toDouble() else JSONObject.NULL)
            json.put("heading", if (loc.hasBearing()) loc.bearing.toDouble() else JSONObject.NULL)
            json.put("altitude", if (loc.hasAltitude()) loc.altitude else JSONObject.NULL)
            json.put("altitude_accuracy", if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && loc.hasVerticalAccuracy()) loc.verticalAccuracyMeters.toDouble() else JSONObject.NULL)
            json.put("provider", "fused-native")
            json.put("regime", "native")
            json.put("ts", System.currentTimeMillis())
            @Suppress("DEPRECATION")
            json.put("mocked", loc.isFromMockProvider)
            json.put("heading_source", "gps")

            FileOutputStream(file, true).use { fos ->
                OutputStreamWriter(fos, Charsets.UTF_8).use { osw ->
                    osw.write(json.toString())
                    osw.write("\\n")
                    osw.flush()
                }
            }
            lastPingAt = System.currentTimeMillis()
            writeStatusAtomic(alive = true, endedAt = null)
        } catch (e: Throwable) {}
    }

    @Synchronized
    private fun writeStatusAtomic(alive: Boolean, endedAt: Long?) {
        try {
            val json = JSONObject()
            json.put("alive", alive)
            json.put("since", if (startedAt > 0) startedAt else System.currentTimeMillis())
            json.put("last_ping_at", lastPingAt)
            if (endedAt != null) json.put("ended_at", endedAt)
            json.put("written_at", System.currentTimeMillis())

            val tmp = File(filesDir, STATUS_TMP_FILE)
            val target = File(filesDir, STATUS_FILE)
            tmp.writeText(json.toString())
            if (!tmp.renameTo(target)) {
                try { target.writeText(tmp.readText()); tmp.delete() } catch (e: Throwable) {}
            }
        } catch (e: Throwable) {}
    }
}`;
      fs.writeFileSync(path.join(targetDir, "SentinelxLocationService.kt"), nativeFgsServiceKt, "utf8");

      const nativeFgsControllerKt = `package ${packageName}

import android.content.Context
import android.content.Intent
import android.os.Build
import android.util.Log
import androidx.core.content.ContextCompat

object SentinelxLocationController {
    private const val TAG = "SentinelxLocCtrl"
    const val PREFS_NAME = "sentinelx_native_prefs"
    const val FLAG_ENABLED = "sentinelx_use_native_fgs"

    fun isNativeFgsEnabled(ctx: Context): Boolean {
        return try { ctx.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE).getBoolean(FLAG_ENABLED, false) } catch (_: Throwable) { false }
    }

    fun startIfEnabled(ctx: Context): Boolean {
        try {
            if (!isNativeFgsEnabled(ctx)) return false
            val intent = Intent(ctx, SentinelxLocationService::class.java)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                ContextCompat.startForegroundService(ctx, intent)
            } else {
                ctx.startService(intent)
            }
            try { ctx.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE).edit().putLong("native_fgs_last_start_at", System.currentTimeMillis()).apply() } catch (_: Throwable) {}
            return true
        } catch (e: Throwable) { return false }
    }

    fun stop(ctx: Context) {
        try { ctx.stopService(Intent(ctx, SentinelxLocationService::class.java)) } catch (e: Throwable) {}
    }
}`;
      fs.writeFileSync(path.join(targetDir, "SentinelxLocationController.kt"), nativeFgsControllerKt, "utf8");

      const voipStateKt = `package ${packageName}

import android.content.Context
import android.media.AudioManager
import android.os.Build
import android.telephony.PhoneStateListener
import android.telephony.TelephonyCallback
import android.telephony.TelephonyManager
import android.util.Log
import org.json.JSONObject
import java.io.File
import java.util.concurrent.atomic.AtomicBoolean

object VoipStateManager {
    private const val TAG = "SentinelxVoip"
    private const val STATE_FILE = "voip_state.txt"
    private const val PREFS_NAME = "sentinelx_native_prefs"
    private val initialized = AtomicBoolean(false)
    @Volatile private var voipActive: Boolean = false
    @Volatile private var voipSince: Long = 0L

    fun init(ctx: Context) {
        if (initialized.getAndSet(true)) return
        try {
            registerModeChangedListener(ctx)
            registerTelephonyListener(ctx)
        } catch (e: Throwable) {}
    }

    private var modeChangedListener: Any? = null
    private fun registerModeChangedListener(ctx: Context) {
        try {
            val am = ctx.getSystemService(Context.AUDIO_SERVICE) as? AudioManager ?: return
            if (Build.VERSION.SDK_INT >= 31) {
                val listener = AudioManager.OnModeChangedListener { mode -> handleAudioMode(ctx, mode) }
                modeChangedListener = listener
                am.addOnModeChangedListener(ctx.mainExecutor, listener)
            }
        } catch (e: Throwable) {}
    }

    private fun handleAudioMode(ctx: Context, mode: Int) {
        try {
            val inComm = mode == AudioManager.MODE_IN_COMMUNICATION
            if (inComm && !voipActive) markVoipBegin(ctx, "audio_mode=IN_COMMUNICATION")
            else if (!inComm && voipActive) markVoipEnd(ctx, "audio_mode=\$mode")
        } catch (e: Throwable) {}
    }

    private fun registerTelephonyListener(ctx: Context) {
        try {
            val tm = ctx.getSystemService(Context.TELEPHONY_SERVICE) as? TelephonyManager ?: return
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                val cb = object : TelephonyCallback(), TelephonyCallback.CallStateListener {
                    override fun onCallStateChanged(state: Int) { handleCallState(ctx, state) }
                }
                tm.registerTelephonyCallback(ctx.mainExecutor, cb)
            } else {
                @Suppress("DEPRECATION")
                val listener = object : PhoneStateListener() {
                    @Suppress("DEPRECATION")
                    override fun onCallStateChanged(state: Int, phoneNumber: String?) { handleCallState(ctx, state) }
                }
                @Suppress("DEPRECATION")
                tm.listen(listener, PhoneStateListener.LISTEN_CALL_STATE)
            }
        } catch (e: Throwable) {}
    }

    private fun handleCallState(ctx: Context, state: Int) {
        try {
            when (state) {
                TelephonyManager.CALL_STATE_OFFHOOK, TelephonyManager.CALL_STATE_RINGING -> markVoipBegin(ctx, "telephony_call_state=\$state")
                TelephonyManager.CALL_STATE_IDLE -> if (voipActive) markVoipEnd(ctx, "telephony_call_idle")
            }
        } catch (e: Throwable) {}
    }

    @Synchronized
    private fun markVoipBegin(ctx: Context, source: String) {
        try {
            if (voipActive) return
            voipActive = true
            voipSince = System.currentTimeMillis()
            writeState(ctx, "active", voipSince, null, source)
            try { ctx.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE).edit().putLong("voip_active_since", voipSince).apply() } catch (_: Throwable) {}
        } catch (e: Throwable) {}
    }

    @Synchronized
    private fun markVoipEnd(ctx: Context, source: String) {
        try {
            if (!voipActive) return
            voipActive = false
            val now = System.currentTimeMillis()
            writeState(ctx, "idle", voipSince, now, source)
            try {
                ctx.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE).edit()
                    .putLong("voip_ended_at", now).putLong("voip_last_duration_ms", now - voipSince).apply()
            } catch (_: Throwable) {}
            try { GpsReviverWorker.scheduleImmediate(ctx) } catch (e: Throwable) {}
            try { SentinelxLocationController.startIfEnabled(ctx) } catch (e: Throwable) {}
        } catch (e: Throwable) {}
    }

    private fun writeState(ctx: Context, state: String, since: Long, endedAt: Long?, source: String) {
        try {
            val json = JSONObject()
            json.put("state", state)
            json.put("since", since)
            if (endedAt != null) json.put("ended_at", endedAt)
            json.put("source", source)
            json.put("written_at", System.currentTimeMillis())
            File(ctx.filesDir, STATE_FILE).writeText(json.toString())
        } catch (e: Throwable) {}
    }

    fun pollAndReconcile(ctx: Context): Boolean {
        return try {
            val am = ctx.getSystemService(Context.AUDIO_SERVICE) as? AudioManager ?: return voipActive
            val inComm = am.mode == AudioManager.MODE_IN_COMMUNICATION
            if (inComm && !voipActive) markVoipBegin(ctx, "poll_reconcile")
            else if (!inComm && voipActive) markVoipEnd(ctx, "poll_reconcile")
            voipActive
        } catch (e: Throwable) { voipActive }
    }
}`;
      fs.writeFileSync(path.join(targetDir, "VoipStateManager.kt"), voipStateKt, "utf8");

      const workerKt = `package ${packageName}

import android.app.ActivityManager
import android.app.NotificationManager
import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.util.Log
import androidx.core.content.ContextCompat
import androidx.work.BackoffPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.OneTimeWorkRequest
import androidx.work.OutOfQuotaPolicy
import androidx.work.WorkManager
import androidx.work.Worker
import androidx.work.WorkerParameters
import java.util.concurrent.TimeUnit

class GpsReviverWorker(appContext: Context, workerParams: WorkerParameters) : Worker(appContext, workerParams) {
    private val LOCATION_SERVICE_CLASS = "expo.modules.location.services.LocationTaskService"
    private val GPS_CHANNEL_ID_SUFFIX = ":sentinelx-gps-bg-task"

    override fun doWork(): Result {
        val ctx = applicationContext
        var actionTaken = "error"
        var fgsAlive = false
        var active = false

        val nextDelayMs: Long = try {
            active = readGpsActive(ctx)
            fgsAlive = isFgsAlive(ctx)
            try { VoipStateManager.pollAndReconcile(ctx) } catch (_: Throwable) {}

            when {
                active && !fgsAlive -> {
                    reviveFgs(ctx)
                    actionTaken = "revive"
                    90_000L
                }
                active && fgsAlive -> {
                    actionTaken = "noop"
                    180_000L
                }
                else -> {
                    actionTaken = "idle"
                    600_000L
                }
            }
        } catch (e: Throwable) { 180_000L }

        persistMetrics(ctx, actionTaken, fgsAlive, active)
        try {
            val pm = ctx.getSystemService(Context.POWER_SERVICE) as? android.os.PowerManager
            if (pm != null) {
                val isIgnoring = pm.isIgnoringBatteryOptimizations(ctx.packageName)
                val stateFile = java.io.File(ctx.filesDir, "battery_opt_state.txt")
                stateFile.writeText("{\\\"is_ignoring\\\":" + isIgnoring + ",\\\"checked_at\\\":" + System.currentTimeMillis() + "}")
            }
        } catch (_: Throwable) {}

        scheduleNext(ctx, nextDelayMs)
        return Result.success()
    }

    private fun persistMetrics(ctx: Context, action: String, fgsAlive: Boolean, active: Boolean) {
        try {
            val prefs = ctx.getSharedPreferences("sentinelx_native_prefs", Context.MODE_PRIVATE)
            prefs.edit()
                .putLong("watchdog_last_run_at", System.currentTimeMillis())
                .putString("watchdog_last_action", action)
                .putBoolean("watchdog_last_fgs_alive", fgsAlive)
                .putBoolean("watchdog_last_gps_active", active)
                .putLong("watchdog_run_count", prefs.getLong("watchdog_run_count", 0L) + 1L)
                .putLong("watchdog_revive_count", prefs.getLong("watchdog_revive_count", 0L) + if (action == "revive") 1L else 0L)
                .apply()
        } catch (_: Throwable) {}
    }

    private fun reviveFgs(ctx: Context) {
        try {
            val useNative = try { readUseNativeFgs(ctx) } catch (_: Throwable) { false }
            if (useNative) {
                try {
                    val intent = Intent(ctx, Class.forName("${packageName}.SentinelxLocationService"))
                    ContextCompat.startForegroundService(ctx, intent)
                    ctx.getSharedPreferences("sentinelx_native_prefs", Context.MODE_PRIVATE).edit().putLong("native_fgs_last_start_at", System.currentTimeMillis()).apply()
                    return
                } catch (e: Throwable) {}
            }

            val classAvailable = try { Class.forName(LOCATION_SERVICE_CLASS); true } catch (_: ClassNotFoundException) { false }
            if (!classAvailable) return

            try { ctx.getSharedPreferences("sentinelx_native_prefs", Context.MODE_PRIVATE).edit().putLong("fgs_observed_dead_at", System.currentTimeMillis()).apply() } catch (_: Throwable) {}
        } catch (e: Throwable) {}
    }

    private fun isFgsAlive(ctx: Context): Boolean {
        try {
            val nm = ctx.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            val notifs = nm.activeNotifications
            if (notifs != null) {
                for (sbn in notifs) {
                    val channelId = sbn.notification?.channelId ?: continue
                    if (channelId.endsWith(GPS_CHANNEL_ID_SUFFIX) || channelId == "sentinelx-gps-native") return true
                }
            }
        } catch (e: Throwable) {}
        return try {
            val am = ctx.getSystemService(Context.ACTIVITY_SERVICE) as ActivityManager
            @Suppress("DEPRECATION")
            val running = am.getRunningServices(Integer.MAX_VALUE) ?: return false
            running.any { it.service.className == LOCATION_SERVICE_CLASS || it.service.className.endsWith(".SentinelxLocationService") }
        } catch (e: Throwable) { false }
    }

    private fun readGpsActive(ctx: Context, allowRetry: Boolean = true): Boolean {
        return try {
            val dbFile = ctx.getDatabasePath("RKStorage")
            if (!dbFile.exists()) return false
            val db = SQLiteDatabase.openDatabase(dbFile.absolutePath, null, SQLiteDatabase.OPEN_READONLY)
            val cursor = db.rawQuery("SELECT value FROM catalystLocalStorage WHERE key = ? LIMIT 1", arrayOf("sentinelx_gps_active"))
            val value = if (cursor.moveToFirst()) cursor.getString(0) else null
            cursor.close()
            db.close()
            value == "true" || value == "\\"true\\"" || value == "1"
        } catch (e: Throwable) {
            if (allowRetry) { try { Thread.sleep(200) } catch (_: Throwable) {}; return readGpsActive(ctx, false) }
            false
        }
    }

    private fun readUseNativeFgs(ctx: Context): Boolean {
        return try {
            val dbFile = ctx.getDatabasePath("RKStorage")
            if (!dbFile.exists()) return false
            val db = SQLiteDatabase.openDatabase(dbFile.absolutePath, null, SQLiteDatabase.OPEN_READONLY)
            val cursor = db.rawQuery("SELECT value FROM catalystLocalStorage WHERE key = ? LIMIT 1", arrayOf("sentinelx_use_native_fgs"))
            val value = if (cursor.moveToFirst()) cursor.getString(0) else null
            cursor.close()
            db.close()
            value == "true" || value == "\\"true\\"" || value == "1"
        } catch (e: Throwable) { false }
    }

    companion object {
        private const val TAG = "SentinelXGpsReviver"
        private const val UNIQUE_NAME = "sentinelx_gps_watchdog"

        @JvmStatic
        fun scheduleImmediate(ctx: Context) {
            try {
                val workManager = WorkManager.getInstance(ctx)
                try { workManager.pruneWork() } catch (_: Throwable) {}
                val builder = OneTimeWorkRequest.Builder(GpsReviverWorker::class.java).setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 30, TimeUnit.SECONDS)
                val workInfos = workManager.getWorkInfosByTag("sentinelx_expedited").get()
                val recentExpedited = workInfos.count { it.state == androidx.work.WorkInfo.State.ENQUEUED || it.state == androidx.work.WorkInfo.State.RUNNING }
                
                if (recentExpedited >= 8) builder.setInitialDelay(1, TimeUnit.SECONDS)
                else builder.setExpedited(OutOfQuotaPolicy.RUN_AS_NON_EXPEDITED_WORK_REQUEST)
                
                workManager.enqueueUniqueWork(UNIQUE_NAME, ExistingWorkPolicy.REPLACE, builder.build())
            } catch (e: Throwable) {}
        }

        @JvmStatic
        fun scheduleNext(ctx: Context, delayMs: Long) {
            try {
                val wm = WorkManager.getInstance(ctx)
                try { wm.pruneWork() } catch (_: Throwable) {}
                val safeDelayMs = if (delayMs < 180_000L) 180_000L else delayMs
                val builder = OneTimeWorkRequest.Builder(GpsReviverWorker::class.java)
                    .setBackoffCriteria(BackoffPolicy.LINEAR, 60, TimeUnit.SECONDS)
                    .setInitialDelay(safeDelayMs, TimeUnit.MILLISECONDS)
                wm.enqueueUniqueWork(UNIQUE_NAME, ExistingWorkPolicy.REPLACE, builder.build())
            } catch (e: Throwable) {}
        }
    }
}`;
      fs.writeFileSync(path.join(targetDir, "GpsReviverWorker.kt"), workerKt, "utf8");

      return cfg;
    },
  ]);
}

function withWorkManagerDependency(config) {
  return withDangerousMod(config, [
    "android",
    async (cfg) => {
      const buildGradlePath = path.join(cfg.modRequest.platformProjectRoot, "app", "build.gradle");
      if (!fs.existsSync(buildGradlePath)) return cfg;
      let contents = fs.readFileSync(buildGradlePath, "utf8");
      if (contents.includes(WORKMANAGER_MARKER)) return cfg;
      const marker = "dependencies {";
      const lastIdx = contents.lastIndexOf(marker);
      if (lastIdx === -1) return cfg;
      const insertAt = lastIdx + marker.length;
      const injection = `\n    ${WORKMANAGER_MARKER}\n    ${WORKMANAGER_DEP}`;
      contents = contents.slice(0, insertAt) + injection + contents.slice(insertAt);
      fs.writeFileSync(buildGradlePath, contents, "utf8");
      return cfg;
    },
  ]);
}

function withLargeHeap(config) {
  return withAndroidManifest(config, (cfg) => {
    const manifest = cfg.modResults;
    const app = AndroidConfig.Manifest.getMainApplicationOrThrow(manifest);
    if (!app.$) app.$ = {};
    app.$["android:largeHeap"] = "true";
    return cfg;
  });
}

module.exports = function withSentinelXNativeFixes(config) {
  const hasLocationPlugin = config.plugins?.some?.(p => 
    (typeof p === 'string' && p.includes('expo-location')) ||
    (Array.isArray(p) && p[0]?.includes?.('expo-location'))
  );
  if (!hasLocationPlugin) {
    console.warn('[withSentinelXNativeFixes] ️ WARNING: expo-location no encontrado en plugins.');
  }

  config = withGpsServiceHardening(config);
  config = withRequiredPermissions(config);
  config = withReceiversManifest(config);
  config = withLargeHeap(config);
  config = withMainApplicationHooks(config);
  config = withNativeKotlinSources(config);
  config = withWorkManagerDependency(config);
  return config;
};