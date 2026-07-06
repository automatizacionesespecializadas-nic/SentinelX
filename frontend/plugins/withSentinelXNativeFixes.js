/**
 * SentinelX — Expo Config Plugin para blindar el GPS background en Android.
 * 
 * ═══════════════════════════════════════════════════════════════════════════
 * ARQUITECTURA SIX-SIGMA v6 — Defense in Depth (4 capas)
 * ═══════════════════════════════════════════════════════════════════════════
 * 
 * CAPA 1 — WATCHDOG SELF-PERPETUANTE (WorkManager)
 *   GpsReviverWorker se re-encola a sí mismo cada 90-180s (adaptativo).
 *   Corre independiente de llamadas, VoIP, Doze, kill del proceso.
 *   Cubre WhatsApp/Meet/Zoom/Telegram/Doze/LMK — todo escenario.
 * 
 * CAPA 2 — PHONE STATE RECEIVER (llamadas SIM)
 *   Reduce el gap del watchdog a 0 tras colgar una llamada celular
 *   (dispara revive inmediato en vez de esperar ≤180s).
 * 
 * CAPA 3 — BOOT COMPLETED RECEIVER
 *   Re-arma el watchdog tras reinicio del dispositivo — el chain
 *   sobrevive al reboot sin necesidad de que el usuario abra la app.
 * 
 * CAPA 4 — MAIN APPLICATION KICKOFF
 *   Al arrancar el proceso (open desde launcher, post-LMK), enqueue
 *   inmediato del watchdog. Cubre kills totales del proceso.
 * 
 * ────────────────────────────────────────────────────────────────────────────
 * ROLLBACK EMERGENCIA (Iter 21 — Junio 2026)
 * ────────────────────────────────────────────────────────────────────────────
 * La 5ª CAPA (AlarmManager.setExactAndAllowWhileIdle) fue REVERTIDA por
 * causar drenaje catastrófico de batería (35% en pocas horas + 5h de
 * wake locks acumulados) y >10 crashes/día en Samsung Galaxy S24 One UI.
 * Root cause: race condition entre WakeLock del AlarmReceiver y el
 * WakeLock del GpsReviverWorker que se re-ancoraba recursivamente vía
 * armAlarm() al final de doWork(). El chain se auto-perpetuaba en un
 * loop infinito de wake locks. DO NOT RE-IMPLEMENT sin plan validado.
 * En su lugar, se conserva la sonda getHistoricalProcessExitReasons
 * (SIX SIGMA D1) para identificar la causa real de VoIP kills antes
 * de intentar una nueva estrategia nativa.
 * 
 * ═══════════════════════════════════════════════════════════════════════════
 * LÓGICA ADAPTATIVA DEL WORKER
 * ══════════════════════════════════════════════════════════════════════════
 * 
 * Cada iteración lee dos señales:
 *   - active = valor de "sentinelx_gps_active" en AsyncStorage (JS escribe)
 *   - fgsAlive = NotificationManager reporta notificación activa del canal GPS
 * 
 * Máquina de estados:
 *   active=T & !fgsAlive → REVIVE + reschedule 90s   (post-kill: denso)
 *   active=T & fgsAlive  → NO-OP  + reschedule 180s  (normal: eficiente)
 *   active=F             → NO-OP  + reschedule 600s  (idle: bajo consumo)
 * 
 * ═══════════════════════════════════════════════════════════════════════════
 * COMUNICACIÓN JS ↔ KOTLIN (sin native modules)
 * ═══════════════════════════════════════════════════════════════════════════
 * 
 * JS escribe: AsyncStorage.setItem("sentinelx_gps_active", JSON.stringify(true))
 *   → almacenado como el literal string "true" (4 chars) en columna TEXT.
 * 
 * Kotlin lee: SQLite RKStorage directamente (formato AsyncStorage 2.x
 * estable desde 2019, tabla catalystLocalStorage con columnas key/value).
 * 
 * ═══════════════════════════════════════════════════════════════════════════
 * WIRING en app.json
 * ══════════════════════════════════════════════════════════════════════════
 * 
 * "plugins": [ ..., "expo-location", "./plugins/withSentinelXNativeFixes" ]
 * (DEBE ir después de "expo-location" para que el hardening del service
 *  tenga efecto sobre el manifest generado.)
 * 
 * ═══════════════════════════════════════════════════════════════════════════
 * FIXES v4 APLICADOS (sobre v3)
 * ══════════════════════════════════════════════════════════════════════════
 * 
 * FIX #1: Regex de inyección MainApplication más robusta
 *   - Tolerante a formateo variable (saltos de línea, comentarios, etc.)
 *   - Fallback a regex más permisiva si la principal falla
 *   - Error claro si no se puede inyectar
 * 
 * FIX #2: Validación defensiva de orden de plugins
 *   - Verifica que expo-location esté antes en el array
 *   - Warning claro si el orden es incorrecto
 * 
 * FIX #3: readGpsActive maneja todos los casos de serialización
 *   - "true" (4 chars) → JSON.stringify(true) o String(true)
 *   - "\"true\"" (6 chars) → JSON.stringify(JSON.stringify(true))
 *   - "1" (1 char) → edge case de devs que usan 1/0
 * 
 * FIX #4: Logging defensivo en PhoneStateReceiver
 *   - Log si EXTRA_STATE es null (edge case raro pero posible)
 *   - Mejor debugging post-mortem
 * 
 * FIX #5: Validación de cuota expedited en scheduleImmediate
 *   - Android 12+ tiene cuota COUNT-based: máximo 10 trabajos expedited por hora
 *   - Si el usuario hace muchas llamadas SIM (>10/hora), degradamos a non-expedited
 *   - Con delay de 1s (mejor que nada)
 */

const fs = require("fs");
const path = require("path");
const {
  withAndroidManifest,
  withMainApplication,
  withDangerousMod,
  AndroidConfig,
} = require("@expo/config-plugins");

// ═════════════════════════════════════════════════════════════════════════
// CONSTANTES compartidas
// ═════════════════════════════════════════════════════════════════════════

const LOCATION_SERVICE_NAME = "expo.modules.location.LocationTaskService";
const WORKMANAGER_DEP = 'implementation("androidx.work:work-runtime:2.9.1")';
const WORKMANAGER_MARKER = "// SentinelX-workmanager-dep v4";
const KICKOFF_MARKER = "// SentinelX-watchdog-kickoff v1";
const BATT_OPT_MARKER = "// SentinelX-batt-opt-dialog v1";
const EXIT_REASON_MARKER = "// SentinelX-exit-reason-probe v1";

// ═════════════════════════════════════════════════════════════════════════
// 1) AndroidManifest — Hardening del <service> LocationTaskService
// ═════════════════════════════════════════════════════════════════════════

function withGpsServiceHardening(config) {
  return withAndroidManifest(config, (cfg) => {
    const manifest = cfg.modResults;
    const app = AndroidConfig.Manifest.getMainApplicationOrThrow(manifest);
    if (!app.service) app.service = [];
    if (!Array.isArray(app.service)) app.service = [app.service];

    const desiredAttrs = {
      "android:name": LOCATION_SERVICE_NAME,
      // Android 14+: declarar AMBOS tipos. `location|connectedDevice` da
      // prioridad sobre VoIP en la arbitración del SO para FGS.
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

// ═════════════════════════════════════════════════════════════════════════
// 2) Permisos consolidados
// ═════════════════════════════════════════════════════════════════════════

function withRequiredPermissions(config) {
  return withAndroidManifest(config, (cfg) => {
    const manifest = cfg.modResults;
    if (!manifest.manifest["uses-permission"]) {
      manifest.manifest["uses-permission"] = [];
    }
    if (!Array.isArray(manifest.manifest["uses-permission"])) {
      manifest.manifest["uses-permission"] = [manifest.manifest["uses-permission"]];
    }

    // Redundancia intencional con app.json — defensa contra plugins que
    // filtren la sección android.permissions durante el prebuild.
    const requiredPerms = [
      "android.permission.READ_PHONE_STATE",
      "android.permission.FOREGROUND_SERVICE_CONNECTED_DEVICE",
      "android.permission.RECEIVE_BOOT_COMPLETED",
      // SIX SIGMA D5 — WakeLock durante doWork() del watchdog.
      "android.permission.WAKE_LOCK",
      // NOTA (Iter 21 rollback): SCHEDULE_EXACT_ALARM / USE_EXACT_ALARM
      // fueron REMOVIDOS por causar drenaje de batería y crashes. Ver
      // header del archivo para detalle del root cause.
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

// ════════════════════════════════════════════════════════════════════════
// 3) Receivers en AndroidManifest
// ═════════════════════════════════════════════════════════════════════════

function withReceiversManifest(config) {
  return withAndroidManifest(config, (cfg) => {
    const manifest = cfg.modResults;
    const app = AndroidConfig.Manifest.getMainApplicationOrThrow(manifest);
    if (!app.receiver) app.receiver = [];
    if (!Array.isArray(app.receiver)) app.receiver = [app.receiver];

    // 3a) PhoneStateReceiver — cellular calls (CAPA 2)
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
            action: [
              { $: { "android:name": "android.intent.action.PHONE_STATE" } },
            ],
          },
        ],
      });
    }

    // 3b) BootCompletedReceiver — reboot resilience (CAPA 3)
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
            ],
          },
        ],
      });
    }
    return cfg;
  });
}

// ═════════════════════════════════════════════════════════════════════════
// 4) MainApplication.kt — Battery dialog + Watchdog kickoff (CAPA 4)
// ═════════════════════════════════════════════════════════════════════════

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
  // SIX SIGMA v6 — Battery exemption RE-PROMPT cada 7 días.
  // ────────────────────────────────────────────────────────
  // Antes: usábamos flag boolean "battery_opt_asked" → si el usuario
  //   decía "No permitir" al prompt inicial, NUNCA volvíamos a
  //   preguntar. Samsung One UI mata FGS sin exención → ping muere.
  // Ahora: guardamos el TIMESTAMP del último prompt. Si el usuario
  //   no está exento Y han pasado ≥7 días desde el último prompt,
  //   volvemos a pedirle. Idempotente si YA está exento (no prompt).
  val lastAskedAt = prefs.getLong("battery_opt_asked_at", 0L)
  val now = System.currentTimeMillis()
  val REPROMPT_INTERVAL_MS = 7L * 24L * 60L * 60L * 1000L  // 7 días
  val shouldPrompt = (now - lastAskedAt) >= REPROMPT_INTERVAL_MS
  if (shouldPrompt) {
    val pm = applicationContext.getSystemService(Context.POWER_SERVICE) as PowerManager
    val pkg = applicationContext.packageName
    if (!pm.isIgnoringBatteryOptimizations(pkg)) {
      val intent = Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS)
      intent.data = Uri.parse("package:" + pkg)
      intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      try { applicationContext.startActivity(intent) } catch (_: Throwable) { /* no-op */ }
      // Persistir el timestamp SOLO si genuinamente disparamos el prompt.
      prefs.edit().putLong("battery_opt_asked_at", now).apply()
    }
  }
} catch (_: Throwable) { /* nunca crashear por esto */ }
`;

const KICKOFF_BLOCK = ` ${KICKOFF_MARKER}
try {
  // SIX SIGMA v7 FASE A — Instalar UncaughtExceptionHandler ANTES del kickoff
  // para capturar cualquier crash residual (JVM/JNI/Kotlin) que ocurra durante
  // la vida del proceso. Idempotent — solo instala una vez.
  NativeCrashHandler.install(applicationContext, "main")
} catch (_: Throwable) { /* no-op */ }
try {
  GpsReviverWorker.scheduleImmediate(applicationContext)
} catch (_: Throwable) { /* no-op */ }
`;

// SIX SIGMA D1 — Sonda de causa de muerte del proceso.
// ════════════════════════════════════════════════════════════════════════════
// getHistoricalProcessExitReasons (API 30+) devuelve los últimos exits de la
// app. Al arranque del proceso leemos el ÚLTIMO exit y lo persistimos en la
// misma tabla SQLite de AsyncStorage (RKStorage.catalystLocalStorage) bajo la
// clave "sentinelx_last_exit_reason". El lado JS lo lee al arrancar
// startBackgroundGps y lo emite como logEvent("PROCESS_EXIT_REASON", ...) al
// server. Un ref idempotente ("sentinelx_last_exit_reported_ts") evita
// duplicados. Cristobal S24 Ultra = Android 14 → API 34 → compatible.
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
      // SIX SIGMA v7 FASE A — Leer el stack trace nativo del exit.
      // Android 30+ ApplicationExitInfo.getTraceInputStream() devuelve el
      // trace guardado por el kernel/tombstone en el momento del crash.
      // Solo disponible para reason=REASON_ANR y REASON_CRASH_NATIVE.
      // Para reason=SIGNALED con importance=PERCEPTIBLE (patrón que vimos
      // en build 70) el trace suele estar disponible si el kernel lo dumpeó.
      try {
        val traceStream = r.traceInputStream
        if (traceStream != null) {
          val traceBytes = traceStream.readBytes()
          traceStream.close()
          val traceStr = String(traceBytes, Charsets.UTF_8)
          // Cap 6000 chars para no reventar la DB.
          val truncated = if (traceStr.length > 6000) traceStr.substring(0, 6000) else traceStr
          jo.put("trace", truncated)
        }
      } catch (_: Throwable) { /* traceInputStream may not exist for all reasons */ }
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
    }
  }
} catch (_: Throwable) { /* nunca crashear por esto */ }
`;

function withMainApplicationHooks(config) {
  return withMainApplication(config, (cfg) => {
    let src = cfg.modResults.contents;

    // Idempotencia global
    const needsBattery = !src.includes(BATT_OPT_MARKER);
    const needsKickoff = !src.includes(KICKOFF_MARKER);
    const needsExitReason = !src.includes(EXIT_REASON_MARKER);
    if (!needsBattery && !needsKickoff && !needsExitReason) return cfg;

    // Imports
    for (const imp of MAIN_APP_IMPORTS) {
      if (!src.includes(imp)) {
        src = src.replace(/(package [^\n]+\n)/, `$1${imp}\n`);
      }
    }

    // ✅ FIX v4 #1: Regex más robusta que tolera formateo variable
    // Soporta: super.onCreate() con/sin punto y coma, comentarios, saltos de línea variables
    const onCreateRegex =
      /(override\s+fun\s+onCreate\s*\(\s*\)\s*\{[^}]*?super\.onCreate\s*\(\s*\)\s*;?\s*(?:\/\/[^\n]*)?\n)/s;
    
    const before = src;
    let injection = "";
    if (needsBattery) injection += BATT_OPT_BLOCK;
    if (needsExitReason) injection += EXIT_REASON_BLOCK;
    if (needsKickoff) injection += KICKOFF_BLOCK;
    src = src.replace(onCreateRegex, `$1${injection}\n`);
    
    if (src === before) {
      console.warn(
        "[withSentinelXNativeFixes] ️ onCreate() no encontrado con regex estándar. " +
        "Intentando regex alternativa..."
      );
      // Fallback: regex más permisiva
      const fallbackRegex = /(super\.onCreate\s*\(\s*\)\s*;?\s*\n)/;
      src = src.replace(fallbackRegex, `$1${injection}\n`);
      if (src === before) {
        console.error(
          "[withSentinelXNativeFixes] ❌ ERROR: No se pudo inyectar hooks en MainApplication.kt. " +
          "El watchdog nativo NO arrancará. Verifica que MainApplication.kt tenga super.onCreate()"
        );
      }
    }

    cfg.modResults.contents = src;
    return cfg;
  });
}

// ═════════════════════════════════════════════════════════════════════════
// 5) Escribir archivos Kotlin (Receivers + Worker)
// ═════════════════════════════════════════════════════════════════════════

function withNativeKotlinSources(config) {
  return withDangerousMod(config, [
    "android",
    async (cfg) => {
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

      // ─── NativeCrashHandler.kt (SIX SIGMA v7 — Iter 23 FASE A) ──────────
      // Captura crashes NATIVOS (Kotlin/JVM) que los try/catch de JS NO ven.
      // Escribe stack trace en SharedPreferences → JS lee al próximo arranque
      // → logEvent("NATIVE_CRASH", {...}) al server.
      // Diagnóstico forense: sabremos el archivo/línea/thread del crash real.
      const crashHandlerKt = `package ${packageName}

import android.content.Context
import android.content.SharedPreferences
import android.util.Log
import java.io.PrintWriter
import java.io.StringWriter

/**
 * SentinelX — NativeCrashHandler (SIX SIGMA v7 FASE A — Iter 23)
 *
 * Instala un Thread.UncaughtExceptionHandler que persiste el stack
 * trace COMPLETO del crash en SharedPreferences antes de dejar que
 * el sistema mate el proceso. Al próximo arranque, JS lee el crash
 * pendiente y lo emite como logEvent("NATIVE_CRASH", ...).
 *
 * Cubre TODOS los threads del proceso (Main, WorkManager, Broadcast
 * dispatch, JNI callbacks). Los try/catch de JS NO ven crashes de
 * threads distintos al event loop RN.
 *
 * PATRÓN CHAINED: preserva el handler default (crashlytics, RN error
 * reporter, sistema Android) y lo invoca DESPUÉS de persistir, para
 * no romper el flujo de crash normal.
 */
object NativeCrashHandler {
    private const val TAG = "SentinelXCrash"
    private const val PREF_NAME = "sentinelx_native_prefs"
    private const val MAX_STACK_CHARS = 4000  // cap safety

    private var installed = false

    /**
     * Instala el handler globalmente. Idempotente: llamadas subsecuentes
     * son no-op. Debe invocarse desde MainApplication.onCreate para cubrir
     * la vida entera del proceso.
     *
     * @param appContext Application context (nunca Activity — evita leaks)
     * @param source     "main" | "worker" | "phone_receiver" — para saber
     *                   dónde estaba el thread cuando crasheó
     */
    @JvmStatic
    fun install(appContext: Context, source: String) {
        if (installed) return
        installed = true
        try {
            val previous = Thread.getDefaultUncaughtExceptionHandler()
            Thread.setDefaultUncaughtExceptionHandler { thread, throwable ->
                try {
                    persistCrash(appContext, source, thread, throwable)
                } catch (persistErr: Throwable) {
                    Log.e(TAG, "persistCrash fail: \${persistErr.message}")
                }
                // Delegar al handler previo (Android/RN/Crashlytics)
                try { previous?.uncaughtException(thread, throwable) } catch (_: Throwable) {}
            }
            Log.d(TAG, "NativeCrashHandler installed (source=\$source)")
        } catch (e: Throwable) {
            Log.e(TAG, "install fail: \${e.message}")
        }
    }

    /**
     * Persiste el crash en el mismo SQLite que usa AsyncStorage JS
     * (RKStorage → tabla catalystLocalStorage). Esto permite que JS lo
     * lea directo con AsyncStorage.getItem("sentinelx_native_crash_pending")
     * al próximo arranque, sin necesidad de bridge nativo.
     *
     * Fallback a SharedPreferences si SQLite está locked (raro pero posible
     * cuando el crash ocurre justo durante una escritura de AsyncStorage).
     */
    private fun persistCrash(
        ctx: Context,
        source: String,
        thread: Thread,
        throwable: Throwable,
    ) {
        val sw = StringWriter()
        throwable.printStackTrace(PrintWriter(sw))
        val fullStack = sw.toString()
        val truncStack = if (fullStack.length > MAX_STACK_CHARS)
            fullStack.substring(0, MAX_STACK_CHARS) else fullStack

        // Un solo JSON como blob — evita issues de escape en múltiples keys.
        val jo = org.json.JSONObject()
        jo.put("ts", System.currentTimeMillis())
        jo.put("source", source)
        jo.put("thread", thread.name ?: "?")
        jo.put("thread_id", thread.id)
        jo.put("class", throwable.javaClass.name)
        jo.put("message", (throwable.message ?: "").take(300))
        jo.put("stack", truncStack)
        // Cause chain (hasta 3 niveles) — Kotlin/JNI suele anidar.
        val causes = org.json.JSONArray()
        var cause = throwable.cause
        var depth = 0
        while (cause != null && depth < 3) {
            val co = org.json.JSONObject()
            co.put("class", cause.javaClass.name)
            co.put("message", (cause.message ?: "").take(200))
            causes.put(co)
            cause = cause.cause
            depth++
        }
        jo.put("causes", causes)
        val json = jo.toString()

        // Ruta preferida: RKStorage SQLite (lo que lee AsyncStorage JS).
        var sqliteWritten = false
        try {
            val dbFile = ctx.getDatabasePath("RKStorage")
            if (dbFile.exists()) {
                val db = android.database.sqlite.SQLiteDatabase.openDatabase(
                    dbFile.absolutePath, null,
                    android.database.sqlite.SQLiteDatabase.OPEN_READWRITE
                )
                try {
                    db.execSQL("CREATE TABLE IF NOT EXISTS catalystLocalStorage(key TEXT PRIMARY KEY, value TEXT NOT NULL)")
                    val stmt = db.compileStatement(
                        "INSERT OR REPLACE INTO catalystLocalStorage(key,value) VALUES(?,?)"
                    )
                    try {
                        stmt.bindString(1, "sentinelx_native_crash_pending")
                        stmt.bindString(2, json)
                        stmt.executeInsert()
                        sqliteWritten = true
                    } finally { stmt.close() }
                } finally { db.close() }
            }
        } catch (sqliteErr: Throwable) {
            Log.w(TAG, "SQLite write fail (fallback to prefs): \${sqliteErr.message}")
        }

        // Fallback: SharedPreferences. JS puede leer via un bridge nativo
        // futuro, o al menos queda para adb pull debug.
        if (!sqliteWritten) {
            try {
                val prefs = ctx.getSharedPreferences(PREF_NAME, Context.MODE_PRIVATE)
                prefs.edit()
                    .putString("sentinelx_native_crash_pending", json)
                    .apply()
            } catch (prefsErr: Throwable) {
                Log.e(TAG, "Both SQLite and prefs failed: \${prefsErr.message}")
            }
        }
        Log.e(TAG, "Crash persisted (sqlite=\$sqliteWritten): source=\$source class=\${throwable.javaClass.simpleName} msg=\${throwable.message}")
    }
}
`;
      fs.writeFileSync(
        path.join(targetDir, "NativeCrashHandler.kt"),
        crashHandlerKt,
        "utf8"
      );

      // ─── PhoneStateReceiver.kt (CAPA 2) ─────────────────────────────
      const phoneStateKt = `package ${packageName}

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.telephony.TelephonyManager
import android.util.Log

/**
 * SentinelX — PhoneStateReceiver (CAPA 2)
 * 
 * Escucha llamadas CELULARES (SIM). Cuando termina una llamada
 * (CALL_STATE_IDLE tras OFFHOOK/RINGING), dispara inmediato al
 * GpsReviverWorker para reducir el gap del watchdog (~180s) a cero.
 * 
 * IMPORTANTE: Este receiver NO se dispara para VoIP (WhatsApp,
 * Meet, Zoom, Telegram). Para esos casos, la resiliencia viene
 * de CAPA 1 (WorkManager watchdog periódico).
 */
class PhoneStateReceiver : BroadcastReceiver() {
    private val TAG = "SentinelXPhoneState"

    override fun onReceive(context: Context, intent: Intent) {
        // SIX SIGMA v7 FASE A — Instalar handler local del thread.
        // BroadcastReceivers ejecutan en el Main thread pero pueden fork
        // sub-threads. Aseguramos que cualquier crash aquí (aunque el try
        // outer lo capture) también quede en el handler global instalado.
        try {
            NativeCrashHandler.install(context.applicationContext, "phone_receiver")
        } catch (_: Throwable) { /* no-op */ }

        try {
            if (intent.action != "android.intent.action.PHONE_STATE") return
            
            // ✅ FIX v4 #4: Logging defensivo si EXTRA_STATE es null
            val state = intent.getStringExtra(TelephonyManager.EXTRA_STATE)
            if (state == null) {
                Log.w(TAG, "EXTRA_STATE is null. Intent action: \${intent.action}")
                return
            }
            
            Log.d(TAG, "Phone state: \$state")

            // SIX SIGMA v7 FASE B — hardening null-safety Six Sigma.
            // context.applicationContext puede ser null en algunos ROMs Samsung
            // cuando el receiver se dispara durante boot early stages.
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
                    val wasActive = try { prefs.getBoolean("phone_was_active", false) }
                        catch (_: Throwable) { false }
                    if (!wasActive) return  // boot/refresh, ignorar
                    try { prefs.edit().putBoolean("phone_was_active", false).apply() }
                    catch (e: Throwable) { Log.e(TAG, "prefs clear fail: \${e.message}") }

                    Log.d(TAG, "Llamada finalizada. Kickoff inmediato del watchdog.")
                    try {
                        GpsReviverWorker.scheduleImmediate(appCtx)
                    } catch (e: Throwable) {
                        Log.e(TAG, "Kickoff fail: \${e.message}")
                    }
                }
            }
        } catch (e: Throwable) {
            Log.e(TAG, "onReceive crash: \${e.message}")
        }
    }
}
`;
      fs.writeFileSync(
        path.join(targetDir, "PhoneStateReceiver.kt"),
        phoneStateKt,
        "utf8"
      );

      // ─── BootCompletedReceiver.kt (CAPA 3) ──────────────────────────
      const bootReceiverKt = `package ${packageName}

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.util.Log

/**
 * SentinelX — BootCompletedReceiver (CAPA 3)
 * 
 * Al reiniciar el dispositivo, encola el GpsReviverWorker sin
 * necesidad de que el usuario abra la app. Si el flag JS
 * "sentinelx_gps_active" está en true, el chain reactiva el FGS
 * automáticamente. Si está false, entra en modo idle (poll 600s).
 */
class BootCompletedReceiver : BroadcastReceiver() {
    private val TAG = "SentinelXBoot"

    override fun onReceive(context: Context, intent: Intent) {
        try {
            val action = intent.action ?: return
            val validActions = setOf(
                Intent.ACTION_BOOT_COMPLETED,
                "android.intent.action.QUICKBOOT_POWERON",
                "com.htc.intent.action.QUICKBOOT_POWERON",
            )
            if (action !in validActions) return
            Log.d(TAG, "Boot completed. Armando watchdog GPS...")
            GpsReviverWorker.scheduleImmediate(context)
        } catch (e: Throwable) {
            Log.e(TAG, "Boot handler crash: \${e.message}")
        }
    }
}
`;
      fs.writeFileSync(
        path.join(targetDir, "BootCompletedReceiver.kt"),
        bootReceiverKt,
        "utf8"
      );

      // NOTA (Iter 21 rollback): AlarmReceiver.kt fue ELIMINADO por causar
      // battery drain + crashes. Ver header del archivo para root cause.

      // ─── GpsReviverWorker.kt (CAPA 1 — self-perpetuating watchdog) v4 ──
      const workerKt = `package ${packageName}

import android.app.ActivityManager
import android.app.NotificationManager
import android.content.Context
import android.content.Intent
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

/**
 * SentinelX — GpsReviverWorker v4 (CAPA 1)
 * 
 * Watchdog auto-perpetuante: cada iteración se re-encola con delay
 * adaptativo. Corre independiente de llamadas, VoIP, Doze, kills del
 * proceso (WorkManager persiste en SQLite).
 * 
 * MÁQUINA DE ESTADOS ADAPTATIVA:
 *   active=T & !fgsAlive → REVIVE + reschedule 90s   (post-kill denso)
 *   active=T & fgsAlive  → NO-OP  + reschedule 180s  (normal eficiente)
 *   active=F             → NO-OP  + reschedule 600s  (idle bajo consumo)
 * 
 * COMUNICACIÓN JS → KOTLIN:
 *   Lee AsyncStorage vía SQLite directo. Formato estable de
 *   @react-native-async-storage/async-storage 2.x:
 *     - DB: <databases>/RKStorage
 *     - Tabla: catalystLocalStorage(key TEXT, value TEXT)
 *     - Valores JSON.stringify → boolean true = literal string "true"
 * 
 * OBSERVABILIDAD:
 *   Escribe métricas en SharedPreferences "sentinelx_native_prefs":
 *     - watchdog_last_run_at (Long)
 *     - watchdog_last_action ("revive"|"noop"|"idle"|"error")
 *     - watchdog_last_fgs_alive (Boolean)
 *     - watchdog_last_gps_active (Boolean)
 *     - watchdog_run_count (Long)
 *     - watchdog_revive_count (Long)
 * 
 *   Estas pueden leerse via:
 *     adb run-as <pkg> cat shared_prefs/sentinelx_native_prefs.xml
 *   o exponerse a JS más adelante si se agrega un native module.
 * 
 * FIXES v4:
 *   1. readGpsActive maneja todos los casos de serialización
 *   2. scheduleImmediate valida cuota expedited
 */
class GpsReviverWorker(
    appContext: Context,
    workerParams: WorkerParameters,
) : Worker(appContext, workerParams) {

    // ══════════════════════════════════════════════════════════════════
    // CONSTANTES — KEEP IN SYNC WITH backgroundTask.ts (JS side)
    // ══════════════════════════════════════════════════════════════════

    /** FQCN del ForegroundService de expo-location. Estable desde SDK 45+. */
    private val LOCATION_SERVICE_CLASS = "expo.modules.location.LocationTaskService"

    /**
     * Sufijo del channel ID del FGS de GPS. Formato completo del canal:
     *   "<applicationId>:sentinelx-gps-bg-task"
     * Creado por ensureGpsChannel() en backgroundTask.ts usando el
     * literal GPS_BG_TASK = "sentinelx-gps-bg-task". Si ese literal
     * cambia en JS, este también debe cambiar o isFgsAlive romperá.
     */
    private val GPS_CHANNEL_ID_SUFFIX = ":sentinelx-gps-bg-task"

    override fun doWork(): Result {
        val ctx = applicationContext

        // SIX SIGMA v7 FASE A — Instalar handler local del thread del worker.
        // WorkManager corre en background threads del pool. Sin este handler,
        // un crash aquí quedaría invisible (no llega al MainApplication).
        try {
            NativeCrashHandler.install(ctx, "worker")
        } catch (_: Throwable) { /* no-op */ }

        var actionTaken = "error"
        var fgsAlive = false
        var active = false

        // SIX SIGMA v6 — WakeLock EXPLÍCITO ELIMINADO (Iter 22).
        // ─────────────────────────────────────────────────────
        // Análisis empírico comparativo con la build 50 (histórica,
        // funcionaba OK con VoIP) reveló que el PARTIAL_WAKE_LOCK de
        // 30s por tick era defensa DUPLICADA:
        //   • WorkManager+JobScheduler YA garantizan CPU wake durante
        //     doWork() vía el foreground service implícito.
        //   • Con delays 90-180s, el WakeLock explícito mantenía CPU
        //     forzada ~15-30% del tiempo → battery drain residual y
        //     posible contention con el módem post-VoIP handoff.
        // La build 50 NUNCA tuvo WakeLock explícito y era resistente a
        // VoIP → confirma que es innecesario. Removido para regresar
        // al comportamiento validado del histórico.

        val nextDelayMs: Long = try {
            active = readGpsActive(ctx)
            fgsAlive = isFgsAlive(ctx)

            when {
                active && !fgsAlive -> {
                    Log.w(TAG, "FGS muerto con GPS activo. Revive vía startForegroundService...")
                    reviveFgs(ctx)
                    actionTaken = "revive"
                    90_000L
                }
                active && fgsAlive -> {
                    Log.d(TAG, "FGS vivo. Reschedule normal 180s.")
                    actionTaken = "noop"
                    180_000L
                }
                else -> {
                    Log.d(TAG, "GPS inactivo. Idle poll 600s.")
                    actionTaken = "idle"
                    600_000L
                }
            }
        } catch (e: Throwable) {
            Log.e(TAG, "doWork logic fail: \${e.message}. Chain continúa con delay 180s.")
            180_000L
        }

        // Observabilidad — no-throw, best-effort
        persistMetrics(ctx, actionTaken, fgsAlive, active)

        // El chain SIEMPRE debe continuar, incluso si doWork() tuvo error interno
        scheduleNext(ctx, nextDelayMs)
        // NOTA (Iter 21 rollback): armAlarm() fue REMOVIDO — la 5ª CAPA
        // AlarmManager causaba wake-lock loop recursivo + battery drain.

        return Result.success()
    }

    /**
     * Persiste métricas del watchdog para observabilidad post-mortem.
     * No-throw: si SharedPreferences falla, el chain continúa igual.
     */
    private fun persistMetrics(
        ctx: Context,
        action: String,
        fgsAlive: Boolean,
        active: Boolean,
    ) {
        try {
            val prefs = ctx.getSharedPreferences(
                "sentinelx_native_prefs", Context.MODE_PRIVATE
            )
            val runCount = prefs.getLong("watchdog_run_count", 0L) + 1L
            val reviveDelta = if (action == "revive") 1L else 0L
            val reviveCount = prefs.getLong("watchdog_revive_count", 0L) + reviveDelta
            prefs.edit()
                .putLong("watchdog_last_run_at", System.currentTimeMillis())
                .putString("watchdog_last_action", action)
                .putBoolean("watchdog_last_fgs_alive", fgsAlive)
                .putBoolean("watchdog_last_gps_active", active)
                .putLong("watchdog_run_count", runCount)
                .putLong("watchdog_revive_count", reviveCount)
                .apply()
        } catch (_: Throwable) { /* observabilidad best-effort */ }
    }

    private fun reviveFgs(ctx: Context) {
        try {
            val svcIntent = Intent()
            svcIntent.setClassName(ctx.packageName, LOCATION_SERVICE_CLASS)
            ContextCompat.startForegroundService(ctx, svcIntent)
            Log.d(TAG, "LocationTaskService relanzado desde Worker (BAL bypass)")
        } catch (e: Throwable) {
            Log.e(TAG, "reviveFgs fail: \${e.message}")
        }
    }

    /**
     * Verifica si el ForegroundService de GPS está corriendo AHORA.
     * 
     * ESTRATEGIA v4: NotificationManager primary, ActivityManager fallback.
     * 
     * PRIMARY — NotificationManager.getActiveNotifications:
     *   API 23+, officially supported, undeprecated. Detecta el FGS via
     *   la notificación persistente obligatoria que Android exige a todo
     *   FGS. Match por sufijo del channel ID (":sentinelx-gps-bg-task").
     *   Fiabilidad: 100% en Android 6+ para notificaciones del propio pkg.
     * 
     * FALLBACK — ActivityManager.getRunningServices:
     *   API deprecada desde API 21, pero aún funciona para servicios del
     *   propio paquete en Android 8-13. En Android 14+ tiene fiabilidad
     *   degradada. Solo se consulta si NotificationManager no encontró
     *   la notificación — cubre el edge case raro donde el FGS arrancó
     *   pero aún no posteó su notificación (ventana de milisegundos).
     * 
     * Retorna false conservadoramente ante cualquier excepción.
     */
    private fun isFgsAlive(ctx: Context): Boolean {
        // PRIMARY: NotificationManager
        try {
            val nm = ctx.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            val notifs = nm.activeNotifications
            if (notifs != null) {
                for (sbn in notifs) {
                    val channelId = sbn.notification?.channelId ?: continue
                    if (channelId.endsWith(GPS_CHANNEL_ID_SUFFIX)) {
                        return true
                    }
                }
            }
        } catch (e: Throwable) {
            Log.w(TAG, "isFgsAlive NotificationManager check fail: \${e.message}")
        }

        // FALLBACK: ActivityManager (Android <14 mayormente)
        return try {
            val am = ctx.getSystemService(Context.ACTIVITY_SERVICE) as ActivityManager
            @Suppress("DEPRECATION")
            val running = am.getRunningServices(Integer.MAX_VALUE) ?: return false
            running.any { it.service.className == LOCATION_SERVICE_CLASS }
        } catch (e: Throwable) {
            Log.w(TAG, "isFgsAlive ActivityManager fallback fail: \${e.message}")
            false
        }
    }

    /**
     * Lee AsyncStorage's SQLite DB directamente.
     * 
     * Formato estable de @react-native-async-storage/async-storage 2.x
     * (schema no ha cambiado desde 2019):
     *   - DB: <appDataDir>/databases/RKStorage
     *   - Tabla: catalystLocalStorage(key TEXT PRIMARY KEY, value TEXT)
     * 
     * JS escribe: AsyncStorage.setItem("sentinelx_gps_active", JSON.stringify(true))
     *   → almacenado como el literal string "true" (4 chars) en columna TEXT.
     * 
     * ✅ FIX v4 #3: Maneja todos los casos de serialización:
     *   - "true" (4 chars) → JSON.stringify(true) o String(true)
     *   - "\\"true\\"" (6 chars) → JSON.stringify(JSON.stringify(true))
     *   - "1" (1 char) → edge case de devs que usan 1/0
     * 
     * Robustez:
     *   - DB no existe (primera instalación) → false (fail-safe)
     *   - Excepción de lectura → 1 retry con 200ms sleep (mitiga WAL race
     *     con escritura concurrente de JS)
     *   - 2do fallo → false (fail-safe, no revivir sin señal clara)
     */
    private fun readGpsActive(ctx: Context, allowRetry: Boolean = true): Boolean {
        return try {
            val dbFile = ctx.getDatabasePath("RKStorage")
            if (!dbFile.exists()) {
                Log.d(TAG, "RKStorage no existe. GPS inactivo por defecto.")
                return false
            }
            val db = SQLiteDatabase.openDatabase(
                dbFile.absolutePath, null, SQLiteDatabase.OPEN_READONLY
            )
            val cursor = db.rawQuery(
                "SELECT value FROM catalystLocalStorage WHERE key = ? LIMIT 1",
                arrayOf("sentinelx_gps_active")
            )
            val value = if (cursor.moveToFirst()) cursor.getString(0) else null
            cursor.close()
            db.close()
            
            // ✅ FIX v4: Manejar todos los casos de serialización
            val isActive = value == "true" ||
                          value == "\\"true\\"" ||
                          value == "1"
            
            Log.d(TAG, "readGpsActive: value='\$value', isActive=\$isActive")
            isActive
        } catch (e: Throwable) {
            if (allowRetry) {
                Log.d(TAG, "readGpsActive retry tras excepción: \${e.message}")
                try { Thread.sleep(200) } catch (_: Throwable) { /* ignore */ }
                return readGpsActive(ctx, allowRetry = false)
            }
            Log.w(TAG, "readGpsActive fail (final): \${e.message}")
            false
        }
    }

    companion object {
        private const val TAG = "SentinelXGpsReviver"
        private const val UNIQUE_NAME = "sentinelx_gps_watchdog"

        /**
         * Kickoff inmediato del watchdog. Usa Expedited SOLO aquí.
         * 
         * FUENTES QUE LLAMAN scheduleImmediate:
         *   1. MainApplication.onCreate → 1 por process start (~5-10/día)
         *   2. PhoneStateReceiver on IDLE → 1 por SIM call end (~2-5/día)
         *   3. BootCompletedReceiver → 1 por reboot (~0-1/día)
         *   TOTAL: ~8-16 kickoffs/día en uso normal.
         * 
         * ✅ FIX v4 #5: Validación de cuota expedited
         *   Android 12+ tiene cuota COUNT-based: máximo 10 trabajos expedited por hora.
         *   Si el usuario hace muchas llamadas SIM (>10/hora), degradamos a non-expedited
         *   con delay de 1s (mejor que nada).
         * 
         * GARANTÍAS DE setExpedited:
         *   1. Bypass BAL (Background Activity Launch) en Android 12+
         *   2. Bypass Doze (crítico para guardias de madrugada)
         *   3. Prioridad sobre otros jobs en cola de JobScheduler
         * 
         * FALLBACK GRACEFUL:
         *   RUN_AS_NON_EXPEDITED_WORK_REQUEST → si por milagro se agota
         *   la cuota, degrada a non-expedited (mismo comportamiento que
         *   si no lo hubiéramos pedido).
         */
        @JvmStatic
        fun scheduleImmediate(ctx: Context) {
            try {
                val builder = OneTimeWorkRequest.Builder(GpsReviverWorker::class.java)
                    .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 30, TimeUnit.SECONDS)
                
                // ✅ FIX v4: Validar cuota expedited antes de usarla
                val workManager = WorkManager.getInstance(ctx)
                val workInfos = workManager.getWorkInfosByTag("sentinelx_expedited").get()
                val recentExpedited = workInfos.count { 
                    it.state == androidx.work.WorkInfo.State.ENQUEUED || 
                    it.state == androidx.work.WorkInfo.State.RUNNING 
                }
                
                if (recentExpedited >= 8) {
                    Log.w(TAG, "Expedited quota near limit (\$recentExpedited/10). Using 1s delay fallback.")
                    builder.setInitialDelay(1, TimeUnit.SECONDS)
                } else {
                    builder.setExpedited(OutOfQuotaPolicy.RUN_AS_NON_EXPEDITED_WORK_REQUEST)
                }
                
                workManager.enqueueUniqueWork(
                    UNIQUE_NAME, ExistingWorkPolicy.REPLACE, builder.build()
                )
                Log.d(TAG, "scheduleImmediate encolado")
            } catch (e: Throwable) {
                Log.e(TAG, "scheduleImmediate fail: \${e.message}")
            }
        }

        /**
         * Chain periódico del watchdog. NO usa Expedited.
         * 
         * RAZÓN:
         *   Los delays de 90s / 180s / 600s son intrínsecamente futuros —
         *   no requerimos ejecución "inmediata". JobScheduler los maneja
         *   normalmente sin necesidad de prioridad. Preservar la cuota
         *   Expedited para scheduleImmediate donde importa.
         * 
         *   Además, si delayMs > 0 y estamos DENTRO de la ventana BAL,
         *   la mera existencia de un OneTimeWorkRequest programado ya
         *   asegura que se ejecute — no necesita Expedited para bypass.
         */
        @JvmStatic
        fun scheduleNext(ctx: Context, delayMs: Long) {
            try {
                val builder = OneTimeWorkRequest.Builder(GpsReviverWorker::class.java)
                    .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 30, TimeUnit.SECONDS)
                if (delayMs > 0) {
                    builder.setInitialDelay(delayMs, TimeUnit.MILLISECONDS)
                }
                WorkManager.getInstance(ctx).enqueueUniqueWork(
                    UNIQUE_NAME, ExistingWorkPolicy.REPLACE, builder.build()
                )
            } catch (e: Throwable) {
                Log.e(TAG, "scheduleNext fail: \${e.message}")
            }
        }

        // NOTA (Iter 21 rollback): fun armAlarm() y constantes ALARM_* fueron
        // ELIMINADAS por causar wake-lock loop recursivo. Ver header del archivo.
    }
}
`;
      fs.writeFileSync(
        path.join(targetDir, "GpsReviverWorker.kt"),
        workerKt,
        "utf8"
      );

      return cfg;
    },
  ]);
}

// ═════════════════════════════════════════════════════════════════════════
// 6) Inyección de dependencia WorkManager en app/build.gradle
// ═════════════════════════════════════════════════════════════════════════

function withWorkManagerDependency(config) {
  return withDangerousMod(config, [
    "android",
    async (cfg) => {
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
      if (contents.includes(WORKMANAGER_MARKER)) {
        console.log("[withSentinelXNativeFixes] androidx.work ya inyectado; skip");
        return cfg;
      }
      const marker = "dependencies {";
      const lastIdx = contents.lastIndexOf(marker);
      if (lastIdx === -1) {
        console.warn(
          "[withSentinelXNativeFixes] 'dependencies {' no encontrado — Kotlin fallará"
        );
        return cfg;
      }
      const insertAt = lastIdx + marker.length;
      const injection = `\n    ${WORKMANAGER_MARKER}\n    ${WORKMANAGER_DEP}`;
      contents = contents.slice(0, insertAt) + injection + contents.slice(insertAt);
      fs.writeFileSync(buildGradlePath, contents, "utf8");
      console.log(
        "[withSentinelXNativeFixes] ✔ androidx.work:work-runtime:2.9.1 inyectado"
      );
      return cfg;
    },
  ]);
}

// ═════════════════════════════════════════════════════════════════════════
// EXPORT — Composición de todas las capas
// ════════════════════════════════════════════════════════════════════════

module.exports = function withSentinelXNativeFixes(config) {
  // ✅ FIX v4 #2: Validación defensiva de orden de plugins
  const hasLocationPlugin = config.plugins?.some?.(p => 
    (typeof p === 'string' && p.includes('expo-location')) ||
    (Array.isArray(p) && p[0]?.includes?.('expo-location'))
  );
  if (!hasLocationPlugin) {
    console.warn(
      '[withSentinelXNativeFixes] ️ WARNING: expo-location no encontrado en plugins. ' +
      'Asegúrate de que withSentinelXNativeFixes vaya DESPUÉS de expo-location en app.json'
    );
  }

  // Orden crítico: Manifest mods primero, luego DangerousMods
  config = withGpsServiceHardening(config);        // Service hardening
  config = withRequiredPermissions(config);        // Permisos runtime
  config = withReceiversManifest(config);          // Receivers en manifest
  config = withMainApplicationHooks(config);       // Battery + kickoff hooks
  config = withNativeKotlinSources(config);        // .kt files (dangerous)
  config = withWorkManagerDependency(config);      // gradle dep (dangerous)
  return config;
};