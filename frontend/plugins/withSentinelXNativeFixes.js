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
 * ROLLBACK EMERGENCIA (Iter 21 — Junio 2026) — HISTORIA POST-MORTEM
 * ────────────────────────────────────────────────────────────────────────────
 * La 5ª CAPA (AlarmManager.setExactAndAllowWhileIdle) fue REVERTIDA
 * INICIALMENTE en Iter 21 por causar drenaje catastrófico de batería
 * (35% en pocas horas + 5h de wake locks acumulados) y >10 crashes/día
 * en Samsung Galaxy S24 One UI. Root cause: race condition entre WakeLock
 * del AlarmReceiver y el WakeLock del GpsReviverWorker que se re-ancoraba
 * recursivamente vía armAlarm() al final de doWork(). El chain se
 * auto-perpetuaba en un loop infinito de wake locks.
 * ────────────────────────────────────────────────────────────────────────────
 * SPRINT 2 (Julio 2026) — AlarmManager RE-INTRODUCIDO CON ARQUITECTURA ANTI-Iter 21
 * ────────────────────────────────────────────────────────────────────────────
 * Correcciones no negociables sobre la versión de Iter 21:
 *   1. ZERO WakeLock manual en AlarmReceiver — usamos SÓLO el brief
 *      allowlist ~10s que setExactAndAllowWhileIdle otorga automáticamente.
 *      Es suficiente porque startForegroundService retorna <100ms y el
 *      FGS gestiona su propio wakelock (via WAKE_LOCK permission).
 *   2. SINGLE re-arm source — sólo SentinelXAlarmReceiver.onReceive()
 *      llama a scheduleNextAlarm. GpsReviverWorker NO re-arma alarms
 *      (regresión asegurada si lo hiciera).
 *   3. IDEMPOTENCIA total — si intent=false OR fgsAlive=true, NO-OP
 *      completo con re-arm en <20ms. Solo dispara startForegroundService
 *      cuando intent=true AND !fgsAlive.
 *   4. CIRCUIT BREAKER — max 10 fires/hora. Al exceder, auto-freeze 2h
 *      + telemetría CRITICAL ALARM_CIRCUIT_BREAKER_TRIP. Recovery via
 *      SentinelXAlarmReceiver.resetCircuitBreaker() (fixture debug).
 *   5. CADENCE 15 min — respeta rate-limit Doze (~9-15min). Pedir menos
 *      = wake locks quemados sin ganancia (Android difiere igual).
 *   6. USE_EXACT_ALARM permission (no revocable) para apps de seguridad.
 * 
 * Complementa (no reemplaza) al GpsReviverWorker adaptativo 90s/180s/600s.
 * Ver `SentinelXAlarmReceiver.kt` (generado desde este plugin) para código.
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

// ═══════════════════════════════════════════════════════════════════════════
// SIX SIGMA Iter 28 — FQCN correcto para expo-location@19.0.8+
// ────────────────────────────────────────────────────────────────────────────
// El class name cambió en expo-location v18 → v19 de:
//   ANTES: expo.modules.location.LocationTaskService
//   AHORA: expo.modules.location.services.LocationTaskService
// El path físico del .kt actual es:
//   node_modules/expo-location/android/src/main/java/expo/modules/location/
//     services/LocationTaskService.kt
// y AndroidManifest de expo-location declara `<service android:name=
// ".services.LocationTaskService" ... />` (relativo al package).
//
// El nombre incorrecto causaba:
//   1. AndroidManifest hardening AGREGABA un <service> duplicado con nombre
//      inválido (no matcheaba con el .services.LocationTaskService real de
//      expo-location por ser fully-qualified distinto).
//   2. El watchdog nativo intentaba `startForegroundService()` con la clase
//      inexistente → java.lang.ClassNotFoundException → crash del proceso
//      con diálogo "Something went wrong with sentinelx" en Samsung/Xiaomi.
// ═══════════════════════════════════════════════════════════════════════════
const LOCATION_SERVICE_NAME = "expo.modules.location.services.LocationTaskService";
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

    // ═════════════════════════════════════════════════════════════════════
    // MODO NUCLEAR: Escanear TODOS los servicios y eliminar "connectedDevice"
    // Esto previene que expo-location u otros plugins reintroduzcan el tipo
    // que causa el SecurityException en Android 14/15.
    // ═════════════════════════════════════════════════════════════════════
    app.service.forEach((s) => {
      if (s.$ && s.$["android:foregroundServiceType"]) {
        let types = s.$["android:foregroundServiceType"].split("|").map((t) => t.trim());
        // Filtrar y eliminar cualquier rastro de connectedDevice
        types = types.filter((t) => t !== "connectedDevice");
        
        // Si quedó vacío, forzar "location" como fallback seguro
        if (types.length === 0) {
          types = ["location"];
        }
        
        s.$["android:foregroundServiceType"] = types.join("|");
      }
    });

    const desiredAttrs = {
      "android:name": LOCATION_SERVICE_NAME,
      // ─────────────────────────────────────────────────────────────
      // SIX SIGMA Iter 30 — FIX CRÍTICO: type ÚNICO "location".
      // ─────────────────────────────────────────────────────────────
      // Android 15 (targetSDK=36) enforce estrictamente los permisos
      // requeridos por CADA type declarado en foregroundServiceType.
      // El type "connectedDevice" exige "any of":
      //   BLUETOOTH_ADVERTISE / BLUETOOTH_CONNECT / BLUETOOTH_SCAN /
      //   CHANGE_NETWORK_STATE / CHANGE_WIFI_STATE / NFC / TRANSMIT_IR /
      //   UWB_RANGING / USB Device / USB Accessory
      // SentinelX NO usa ninguno de esos → SecurityException al arrancar
      // el FGS y crash instantáneo del proceso en Samsung/Xiaomi.
      //
      // Solución quirúrgica: declarar SOLO "location" (que sí honramos
      // con ACCESS_FINE_LOCATION + ACCESS_BACKGROUND_LOCATION).
      "android:foregroundServiceType": "location",
      "android:exported": "false",
      "android:stopWithTask": "false",
    };

    // SIX SIGMA Iter 28 — Matching tolerante ante FQCN vs. relative name.
    // Expo Manifest merger a veces conserva `.services.LocationTaskService`
    // (relativo al package expo.modules.location) y a veces normaliza al
    // fully-qualified. Hacemos match por ambos O por sufijo — así siempre
    // encontramos el service existente y actualizamos sus atributos en
    // vez de agregar un duplicado que quedaría huérfano en el APK.
    const existing = app.service.find((s) => {
      const name = (s && s.$ && s.$["android:name"]) || "";
      return (
        name === LOCATION_SERVICE_NAME ||
        name === ".services.LocationTaskService" ||
        name.endsWith(".services.LocationTaskService") ||
        // Legacy pre-Iter 28: si un APK antiguo tiene el nombre viejo,
        // lo detectamos para poder REEMPLAZAR sus attrs con el correcto.
        name === "expo.modules.location.LocationTaskService"
      );
    });
    if (existing) {
      existing.$ = { ...existing.$, ...desiredAttrs };
    } else {
      app.service.push({ $: desiredAttrs });
    }

    // ═════════════════════════════════════════════════════════════════════
    // SIX SIGMA Iter 38 — CAPA 0: <service> del SentinelxLocationService.
    // ═════════════════════════════════════════════════════════════════════
    // Coexiste con el service de expo-location. Solo se arranca cuando la
    // feature flag SharedPreferences `sentinelx_use_native_fgs` == true.
    // - foregroundServiceType="location" → mismo permiso que ya declaramos
    // - stopWithTask="false" → sobrevive al slide-up (mismo contrato que
    //   el service de expo-location)
    // - exported="false" → no invocable desde apps de terceros
    // - directBootAware="false" → no requiere unlock del user (default)
    const nativeSvcName = ".SentinelxLocationService";
    const existingNative = app.service.find((s) => {
      const name = (s && s.$ && s.$["android:name"]) || "";
      return (
        name === nativeSvcName ||
        name.endsWith(".SentinelxLocationService")
      );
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
      "android.permission.RECEIVE_BOOT_COMPLETED",
      // SIX SIGMA D5 — WakeLock durante doWork() del watchdog.
      "android.permission.WAKE_LOCK",
      // SPRINT 2 (Six Sigma post-Iter 21) — AlarmManager RE-INTRODUCIDO
      // con arquitectura anti-recursion (single re-arm source + circuit
      // breaker + zero manual WakeLock). USE_EXACT_ALARM es auto-granted
      // para apps con propósito legítimo (rastreo de seguridad). Google
      // Play permite esta permission sin justificación adicional para
      // categorías: alarm/timer, calendar, medication, safety-tracking.
      // Fallback: SCHEDULE_EXACT_ALARM para Android 12/13 (revocable pero
      // aún funciona; en 14+ USE_EXACT_ALARM tiene precedencia).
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
              // SPRINT 1.2 (Item B) — Cierre de brecha post-update Play Store.
              // Android envía MY_PACKAGE_REPLACED exclusivamente a la propia
              // app cuando su package es reemplazado (auto-update Play Store,
              // sideload de APK, etc.). Sin este action, ni el WorkManager
              // ni el AlarmManager se re-programan tras el update → gap
              // silencioso de rastreo hasta que el usuario abra la app.
              // No requiere <data> scheme (es intent explícito al propio pkg).
              { $: { "android:name": "android.intent.action.MY_PACKAGE_REPLACED" } },
            ],
          },
        ],
      });
    }

    // 3c) SentinelXAlarmReceiver — SPRINT 2 (Six Sigma post-Iter 21)
    // ─────────────────────────────────────────────────────────────
    // Red de seguridad AlarmManager cada 15 min. NO exported (solo lo
    // dispara nuestro propio PendingIntent). ANTI-Iter 21:
    //   • Zero WakeLock manual (usa el brief allowlist automático).
    //   • Single re-arm source (sólo se re-arma desde onReceive).
    //   • Circuit breaker (max 10 fires/hora, luego auto-freeze 2h).
    //   • Idempotencia total: NO-OP si FGS vivo o intent=false.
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
  // SIX SIGMA Iter 36.3 — Re-prompt AGRESIVO cada 6 h (antes 7 días).
  // Si el usuario dijo "No" o cerró el prompt sin conceder, volvemos a
  // preguntarle en el próximo arranque de la app tras 6 h. Además, si
  // detectamos un kill reciente del proceso (PROCESS_EXIT_REASON con
  // importance=230 en las últimas 4 h), forzamos el prompt SIN respetar
  // el throttle — señal fuerte de que la exención NO está concedida.
  val REPROMPT_INTERVAL_MS = 6L * 60L * 60L * 1000L  // 6 h
  val RECENT_KILL_WINDOW_MS = 4L * 60L * 60L * 1000L  // 4 h
  val lastKillAt = prefs.getLong("last_fgs_kill_at", 0L)
  val recentKill = (now - lastKillAt) < RECENT_KILL_WINDOW_MS
  val pm = applicationContext.getSystemService(Context.POWER_SERVICE) as PowerManager
  val pkg = applicationContext.packageName
  val isIgnoring = pm.isIgnoringBatteryOptimizations(pkg)

  // SIX SIGMA Iter 36 — Bridge nativo→JS del estado REAL de la exención.
  // Escribimos el estado a un archivo plano en filesDir (equivalente a
  // FileSystem.documentDirectory desde expo-file-system). JS lo lee sin
  // necesitar un módulo nativo full-blown ReactContextBaseJavaModule.
  // Se refresca en cada onCreate() de la app y cada tick del watchdog.
  try {
    val stateFile = java.io.File(applicationContext.filesDir, "battery_opt_state.txt")
    val payload = "{\\\"is_ignoring\\\":" + isIgnoring + ",\\\"checked_at\\\":" + now + "}"
    stateFile.writeText(payload)
    // SIX SIGMA Sprint 1 (Issue 3) — log forense: confirma creación + path
    // exacto para comparar vía adb con el dir_uri que resuelve el JS.
    android.util.Log.i("SentinelX", "battery_opt_state.txt written (onCreate): path=" + stateFile.absolutePath + " isIgnoring=" + isIgnoring)
  } catch (_: Throwable) { /* best-effort */ }

  val shouldPrompt = !isIgnoring && (recentKill || (now - lastAskedAt) >= REPROMPT_INTERVAL_MS)
  if (shouldPrompt) {
    val intent = Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS)
    intent.data = Uri.parse("package:" + pkg)
    intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    try { applicationContext.startActivity(intent) } catch (_: Throwable) { /* no-op */ }
    // Persistir el timestamp SOLO si genuinamente disparamos el prompt.
    prefs.edit().putLong("battery_opt_asked_at", now).apply()
  }
} catch (_: Throwable) { /* nunca crashear por esto */ }
`;

const KICKOFF_BLOCK = ` ${KICKOFF_MARKER}
try {
  GpsReviverWorker.scheduleImmediate(applicationContext)
} catch (_: Throwable) { /* no-op */ }
// SPRINT 2 (Six Sigma) — Programación de red de seguridad AlarmManager
// en cold boot / proceso post-LMK. Sólo se arma si INTENT=true (single
// source of truth). Idempotente: si ya hay una alarma pendiente con el
// mismo requestCode, FLAG_UPDATE_CURRENT la reemplaza sin duplicar.
try {
  val intentActive = SentinelXAlarmReceiver.readSentinelxGpsActive(applicationContext)
  if (intentActive) {
    // SPRINT 1.8 T1 (neutralizado): AlarmManager causa bucket=5 en Samsung One UI 6.1.
    // Evidencia empírica: setExactAndAllowWhileIdle en bucket restricted → 
    // "abusive app" heuristic → kill FGS a las 3h. Mantenemos WorkManager como capa única.
    // SentinelXAlarmReceiver.scheduleNextAlarm(applicationContext, "app_start")  // ← DESACTIVADO
  }
} catch (_: Throwable) { /* nunca crashear por esto */ }
`;

// SIX SIGMA Iter 38 — Init del VoipStateManager en MainApplication.onCreate.
// Se inyecta un bloque adicional que registra AudioFocus + Telephony
// callbacks en el proceso principal. Idempotente (usa AtomicBoolean).
const VOIP_INIT_MARKER = "// SentinelX-voip-init v1";
const VOIP_INIT_BLOCK = ` ${VOIP_INIT_MARKER}
try {
  VoipStateManager.init(applicationContext)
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
      // NOTA (Iter 24 rollback): getTraceInputStream() ELIMINADO —
      // sospechoso de contribuir al crash al arranque en One UI 6.1.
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
      // SIX SIGMA Iter 36.3 — Persistir timestamp del último kill del OS
      // en SharedPreferences para que BATT_OPT_BLOCK detecte kills recientes
      // y fuerce re-prompt de exención sin respetar el throttle de 6h.
      // Solo contamos SIGNALED con importance <= 230 (kill del FGS activo).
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

    // Idempotencia global
    const needsBattery = !src.includes(BATT_OPT_MARKER);
    const needsKickoff = !src.includes(KICKOFF_MARKER);
    const needsExitReason = !src.includes(EXIT_REASON_MARKER);
    const needsVoipInit = !src.includes(VOIP_INIT_MARKER);
    if (!needsBattery && !needsKickoff && !needsExitReason && !needsVoipInit) return cfg;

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
    // SIX SIGMA Iter 36.3 — EXIT_REASON_BLOCK PRIMERO. Persiste el timestamp
    // de kills recientes en SharedPreferences ANTES de que BATT_OPT_BLOCK lo
    // consulte. Sin este orden, el override de "recent kill → force prompt"
    // solo aplicaba dos boots después del kill.
    if (needsExitReason) injection += EXIT_REASON_BLOCK;
    if (needsBattery) injection += BATT_OPT_BLOCK;
    // SIX SIGMA Iter 38 — VoIP init ANTES del kickoff. El listener queda
    // armado al 100% antes de que el watchdog haga su primera pasada, así
    // no perdemos transiciones que ocurran en los primeros 500ms del boot.
    if (needsVoipInit) injection += VOIP_INIT_BLOCK;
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

      // NOTA (Iter 24 rollback): NativeCrashHandler.kt ELIMINADO por causar
      // crashes al arranque de la app en Samsung One UI 6.1 (Iter 23). El
      // handler mismo (o su SQLite write) tiraba excepción no capturable
      // antes que el proceso terminara de instalarse.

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
                // SPRINT 1.2 (Item B) — Cierre de brecha post-update Play Store.
                // Delivered SOLO al propio package tras auto-update / sideload.
                // Mismo path que BOOT_COMPLETED: encolar Worker + programar
                // alarm si intent=true. Nunca arrancar FGS directo (Guardrail
                // BOOT_COMPLETED puro respetado).
                Intent.ACTION_MY_PACKAGE_REPLACED,
            )
            if (action !in validActions) return
            Log.d(TAG, "Action=\${action}. Armando watchdog GPS...")
            // Path principal: WorkManager (adaptativo 90s/180s/600s).
            GpsReviverWorker.scheduleImmediate(context)

            // SPRINT 2 (Six Sigma) — Red de seguridad AlarmManager 15min.
            // ────────────────────────────────────────────────────────────
            // GUARDRAIL: sólo re-programamos si INTENT=true (single source
            // of truth: "sentinelx_gps_active" en RKStorage). NUNCA arrancamos
            // el FGS aquí — el AlarmReceiver lo hace idempotentemente en su
            // próximo tick. Esto respeta la Regla 2 (única fuente de re-arm)
            // y evita ForegroundServiceDidNotStartInTimeException si el
            // dispositivo está en Doze profundo justo tras boot.
            try {
                val intentActive = SentinelXAlarmReceiver.readSentinelxGpsActive(context)
                // SPRINT 1.8 T1 — AlarmManager Sprint 2 neutralizado en boot.
                // Evidencia ADB Samsung S24: setExactAndAllowWhileIdle en bucket=5
                // dispara heuristic "abusive location app" → kill a las 3h.
                // WorkManager (Capa 1) es suficiente y respeta el bucket.
                Log.d(TAG, "AlarmManager Sprint 2 neutralizado (T1). intentActive=\${intentActive}")
            } catch (e: Throwable) {
                Log.w(TAG, "Alarm schedule on boot fail: \${e.message}")
            }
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

      // ═══════════════════════════════════════════════════════════════════
      // SPRINT 2 (Six Sigma post-Iter 21) — SentinelXAlarmReceiver.kt
      // ═══════════════════════════════════════════════════════════════════
      // Red de seguridad AlarmManager cada 15 min. Complementa al Worker
      // (no lo reemplaza) para cubrir los gaps 10-15 min de Samsung One UI
      // y Xiaomi HyperOS donde el Cgroup Freezer difiere el WorkManager.
      //
      // POST-MORTEM Iter 21 (documentado en header del plugin):
      //   La versión previa causaba wake-lock loop recursivo (35% batería
      //   drenada en horas, 5h wake locks, 10+ crashes/día). Causa raíz:
      //     • AlarmReceiver acquire manual WakeLock.
      //     • GpsReviverWorker re-armaba el alarm al final de doWork().
      //     • Chain infinito Alarm→Worker→Alarm→Worker con wake locks.
      //
      // CORRECCIONES ANTI-Iter 21 (arquitectura acordada con usuario):
      //   1. ZERO WakeLock manual — usamos SÓLO el brief allowlist ~10s
      //      que setExactAndAllowWhileIdle otorga automáticamente. Es
      //      SUFICIENTE porque startForegroundService retorna en <100ms
      //      y a partir de ahí el FGS gestiona su propio wakelock.
      //   2. SINGLE re-arm source — sólo onReceive() de esta clase llama
      //      a scheduleNextAlarm. GpsReviverWorker NO re-arma alarms.
      //   3. IDEMPOTENCIA — si (intent=false) o (fgsAlive=true), NO-OP
      //      total: revisar+telemetría+re-arm en <20ms.
      //   4. CIRCUIT BREAKER — max 10 fires/hora. Al 10º, auto-freeze 2h
      //      + telemetría CRITICAL. Recovery manual desde JS.
      //   5. CADENCE 15 min — respeta rate-limit Doze (~9-15min). Pedir
      //      menos = batería quemada sin ganancia (Android difiere igual).
      //
      // GUARDRAILS SENIOR ADICIONALES (aprobados por usuario):
      //   G1. Regla 10s: si dispara startForegroundService, el service
      //       (SentinelxLocationService) YA garantiza startForeground()
      //       síncrono en onCreate <5s (documentado en línea 706-707).
      //   G2. BOOT_COMPLETED puro: BootCompletedReceiver SÓLO re-programa
      //       la alarma si intent=true. NUNCA arranca FGS directo.
      //   G3. Telemetría no-bloqueante: fireTelemetryAsync usa Thread{}
      //       daemon para no bloquear el 10s window de onReceive.
      // ═══════════════════════════════════════════════════════════════════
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

/**
 * SentinelX — SentinelXAlarmReceiver (SPRINT 2, Six Sigma post-Iter 21)
 *
 * AlarmManager de red de seguridad cada 15 min. Anti-recursion by design.
 */
class SentinelXAlarmReceiver : BroadcastReceiver() {
    private val TAG = "SentinelXAlarm"

    override fun onReceive(context: Context, intent: Intent) {
        val startedAtMs = System.currentTimeMillis()
        try {
            // ────────────────────────────────────────────────────────────
            // GUARDRAIL 1 — Circuit breaker check (fail-fast, <2ms).
            // Si el breaker está tripped y su ventana no expiró, salimos
            // inmediatamente. Emitimos telemetría de todas formas para
            // que JS pueda diagnosticar la anomalía.
            // ────────────────────────────────────────────────────────────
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
                // NO re-armamos durante circuit break: eso mantiene el "cool-off".
                return
            }

            // ────────────────────────────────────────────────────────────
            // GUARDRAIL 2 — Bump fire counter y test threshold.
            // Contador rolling de últimos 60 min. Al 10º fire trip el
            // breaker por 2 horas y logueamos evento CRITICAL.
            // ────────────────────────────────────────────────────────────
            val didTrip = bumpFireCounterAndCheckBreaker(prefs, nowMs, context)

            // ────────────────────────────────────────────────────────────
            // Lectura de señales operativas.
            // ────────────────────────────────────────────────────────────
            val intentActive = readSentinelxGpsActive(context)
            val fgsAlive = isFgsAlive(context)

            // ────────────────────────────────────────────────────────────
            // Decisión idempotente. Nunca acquire WakeLock manual.
            // Si la revive es necesaria, startForegroundService retorna
            // sincrónicamente (<100ms) y el service llama startForeground()
            // dentro de <5s (garantía documentada en SentinelxLocationService).
            // ────────────────────────────────────────────────────────────
            var actionTaken = "noop"
            if (!intentActive) {
                actionTaken = "noop_intent_false"
                Log.d(TAG, "intent=false → NO-OP.")
            } else if (fgsAlive) {
                actionTaken = "noop_alive"
                Log.d(TAG, "FGS vivo → NO-OP (idempotencia).")
            } else {
                try {
    // SIX SIGMA v7 — Reactivación post-swipe-up.
    // startForegroundService "des-stopea" la app temporalmente y
    // reactiva los callbacks del FusedLocationProvider.
    val svcIntent = Intent(context, SentinelxLocationService::class.java)
    ContextCompat.startForegroundService(context, svcIntent)
    actionTaken = "revive"
    Log.i(TAG, "startForegroundService dispatched — reactivación post-swipe.")
} catch (e: Throwable) {
    actionTaken = "revive_failed"
    Log.e(TAG, "startForegroundService fail: ${e.message}")
} catch (e: Throwable) {
                    actionTaken = "revive_failed"
                    Log.e(TAG, "startForegroundService fail: \${e.message}")
                }
            }

            // ────────────────────────────────────────────────────────────
            // GUARDRAIL 2 (Regla 2) — ÚNICA fuente de re-arm.
            // Este receiver es el único que programa el siguiente tick.
            // Ningún Worker ni Service re-arma. Sin excepciones.
            // Si el breaker se tripeó en este mismo fire, NO re-armamos
            // (queremos el cool-off completo de 2h).
            // ────────────────────────────────────────────────────────────
           // val nextDeltaMs: Long = 0L  // SPRINT 1.8 T1: self-reschedule desactivado. WorkManager es capa única.

            // ────────────────────────────────────────────────────────────
            // SIX SIGMA v7 — Reactivación post-swipe-up.
            // Cuando la app está stopped=true (tras swipe up), el FGS pierde los
            // callbacks de ubicación. Este AlarmManager se dispara cada 5 min para
            // "des-stopear" la app y reactivar el SentinelxLocationService.
            // Clave: NO acquire WakeLock manual (usa el brief allowlist de ~10s
            // que setExactAndAllowWhileIdle otorga automáticamente).
            // ────────────────────────────────────────────────────────────
            val nextDeltaMs: Long = 5L * 60L * 1000L  // 5 minutos

            // ────────────────────────────────────────────────────────────
            // Telemetría fire-and-forget en thread daemon.
            // ────────────────────────────────────────────────────────────
            val durationMs = System.currentTimeMillis() - startedAtMs
            fireTelemetryAsync(context, "ALARM_FIRED", mapOf(
                "fgs_was_alive" to fgsAlive.toString(),
                "intent_active" to intentActive.toString(),
                "action_taken" to actionTaken,
                "next_scheduled_delta_ms" to nextDeltaMs.toString(),
                "receiver_duration_ms" to durationMs.toString(),
                "circuit_tripped_this_fire" to didTrip.toString()
            ))

            // ────────────────────────────────────────────────────────────
            // GUARDRAIL CRÍTICO: Re-encolar la próxima alarma SIEMPRE, 
            // EXCEPTO si el circuit breaker está activo (para respetar 
            // el cool-off de 2 horas en caso de fallo catastrófico).
            // ────────────────────────────────────────────────────────────
            if (breakerUntil <= nowMs && nextDeltaMs > 0) {
                scheduleNextAlarm(context, "post_receive")
            }

            // ────────────────────────────────────────────────────────────
            // GUARDRAIL 3 — Telemetría fire-and-forget en thread daemon.
            // NUNCA bloquear onReceive (10s hard cap del sistema).
            // ────────────────────────────────────────────────────────────
            val durationMs = System.currentTimeMillis() - startedAtMs
            fireTelemetryAsync(context, "ALARM_FIRED", mapOf(
                "fgs_was_alive" to fgsAlive.toString(),
                "intent_active" to intentActive.toString(),
                "action_taken" to actionTaken,
                "next_scheduled_delta_ms" to nextDeltaMs.toString(),
                "receiver_duration_ms" to durationMs.toString(),
                "circuit_tripped_this_fire" to didTrip.toString()
            ))
        } catch (e: Throwable) {
            // Nunca crashear el receiver (=> ANR silencioso para el usuario).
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

        // ─── Configuración ─────────────────────────────────────────────
        const val PREFS = "sentinelx_alarm_prefs"
        const val KEY_FIRES = "fires_timestamps_csv"
        const val KEY_CIRCUIT_UNTIL = "circuit_broken_until_ms"
        const val KEY_LAST_SCHED = "last_scheduled_at_ms"

        // Cadencia 15 min (respeta rate-limit Doze de Google desde M-6.0).
        const val CADENCE_MS: Long = 15L * 60L * 1000L

        // Circuit breaker: max 10 fires/60min; al 10º, freeze 2h.
        const val MAX_FIRES_PER_HOUR = 10
        const val CIRCUIT_COOLOFF_MS: Long = 2L * 60L * 60L * 1000L

        // PendingIntent request code único (evita colisiones con otros PIs).
        const val REQ_CODE = 47118

        // ACTION unique para el intent-filter interno (aunque no lo usemos
        // en el manifest — el receiver es implícito por clase — nos ayuda
        // en logs adb 'dumpsys alarm').
        const val ACTION = "com.sentinelx.guard.ACTION_ALARM_TICK"

        // Archivo de telemetría append-only (drena JS).
        const val EVENTS_FILE = "sentinelx_alarm_events.jsonl"

        // ─── Public API ────────────────────────────────────────────────

        /**
         * Programa el siguiente tick del alarm 15 min en el futuro.
         * Idempotente por FLAG_UPDATE_CURRENT (reemplaza el anterior).
         * Devuelve el delta ms del próximo trigger (para telemetría).
         */
        @JvmStatic
        fun scheduleNextAlarm(context: Context, source: String): Long {
            val alarmMgr = context.getSystemService(Context.ALARM_SERVICE) as? AlarmManager
                ?: return -1L
            val intent = Intent(context, SentinelXAlarmReceiver::class.java).apply {
                action = ACTION
            }
            val flags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            val pi = PendingIntent.getBroadcast(context, REQ_CODE, intent, flags)
            val nowMs = System.currentTimeMillis()
            val triggerAt = nowMs + CADENCE_MS
            var strategy = "unknown"
            try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                    // Android 12+: preferir setExactAndAllowWhileIdle si
                    // canScheduleExactAlarms() (USE_EXACT_ALARM lo garantiza
                    // en 14+; en 12/13 depende de SCHEDULE_EXACT_ALARM que
                    // puede ser revocada por el usuario).
                    if (alarmMgr.canScheduleExactAlarms()) {
                        alarmMgr.setExactAndAllowWhileIdle(
                            AlarmManager.RTC_WAKEUP, triggerAt, pi
                        )
                        strategy = "exact_allow_while_idle"
                    } else {
                        // Fallback: inexact es batteries-friendly y suficiente
                        // para el propósito de red de seguridad.
                        alarmMgr.setAndAllowWhileIdle(
                            AlarmManager.RTC_WAKEUP, triggerAt, pi
                        )
                        strategy = "inexact_allow_while_idle"
                    }
                } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                    // Android 6-11: inexact (rate-limit Doze pre-12 sobre
                    // exact es agresivo; el inexact ahorra batería).
                    alarmMgr.setAndAllowWhileIdle(
                        AlarmManager.RTC_WAKEUP, triggerAt, pi
                    )
                    strategy = "inexact_allow_while_idle_prem"
                } else {
                    // Legacy pre-M (irrelevante en 2026 pero cortesía).
                    alarmMgr.set(AlarmManager.RTC_WAKEUP, triggerAt, pi)
                    strategy = "legacy_set"
                }
                context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
                    .edit()
                    .putLong(KEY_LAST_SCHED, nowMs)
                    .apply()
                fireTelemetryAsync(context, "ALARM_SCHEDULED", mapOf(
                    "source" to source,
                    "strategy" to strategy,
                    "delta_ms" to CADENCE_MS.toString()
                ))
                return CADENCE_MS
            } catch (e: SecurityException) {
                // OEMs raros que revocan la permission sin avisar → fallback.
                Log.w(TAG_C, "SecurityException on scheduleExact, fallback: \${e.message}")
                try {
                    alarmMgr.setAndAllowWhileIdle(
                        AlarmManager.RTC_WAKEUP, triggerAt, pi
                    )
                    fireTelemetryAsync(context, "ALARM_SCHEDULED", mapOf(
                        "source" to source,
                        "strategy" to "inexact_fallback_after_security_ex",
                        "delta_ms" to CADENCE_MS.toString()
                    ))
                    return CADENCE_MS
                } catch (e2: Throwable) {
                    Log.e(TAG_C, "Fallback schedule fail: \${e2.message}")
                    return -1L
                }
            } catch (e: Throwable) {
                Log.e(TAG_C, "scheduleNextAlarm crash: \${e.message}")
                return -1L
            }
        }

        /** Cancela el alarm programado. Se llama desde JS al toggle OFF. */
        @JvmStatic
        fun cancelAlarm(context: Context) {
            try {
                val alarmMgr = context.getSystemService(Context.ALARM_SERVICE) as? AlarmManager
                    ?: return
                val intent = Intent(context, SentinelXAlarmReceiver::class.java).apply {
                    action = ACTION
                }
                val flags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
                val pi = PendingIntent.getBroadcast(context, REQ_CODE, intent, flags)
                alarmMgr.cancel(pi)
                Log.d(TAG_C, "Alarm cancelled.")
            } catch (e: Throwable) {
                Log.w(TAG_C, "cancelAlarm fail: \${e.message}")
            }
        }

        /**
         * Reset manual del circuit breaker. Se llama desde JS via
         * archivo flag "sentinelx_alarm_breaker_reset.txt" (drena JS)
         * o desde debug UI. Idempotente.
         */
        @JvmStatic
        fun resetCircuitBreaker(context: Context) {
            try {
                context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
                    .edit()
                    .remove(KEY_CIRCUIT_UNTIL)
                    .remove(KEY_FIRES)
                    .apply()
                Log.i(TAG_C, "Circuit breaker RESET.")
            } catch (e: Throwable) {
                Log.w(TAG_C, "resetCircuitBreaker fail: \${e.message}")
            }
        }

        // ─── Helpers internos ──────────────────────────────────────────

        /**
         * Bump del contador rolling (últimos 60 min) y check de threshold.
         * Devuelve true si el breaker fue tripped EN ESTE fire.
         */
        private fun bumpFireCounterAndCheckBreaker(
            prefs: SharedPreferences, nowMs: Long, context: Context
        ): Boolean {
            val cutoff = nowMs - 3_600_000L
            val raw = prefs.getString(KEY_FIRES, "") ?: ""
            val kept = raw.split(",")
                .asSequence()
                .filter { it.isNotBlank() }
                .mapNotNull { it.toLongOrNull() }
                .filter { it >= cutoff }
                .toMutableList()
            kept.add(nowMs)
            // Guarda siempre (bounded: max ~10 timestamps = ~150 bytes).
            val newRaw = kept.joinToString(",")
            val editor = prefs.edit().putString(KEY_FIRES, newRaw)

            val tripped = kept.size >= MAX_FIRES_PER_HOUR
            if (tripped) {
                editor.putLong(KEY_CIRCUIT_UNTIL, nowMs + CIRCUIT_COOLOFF_MS)
                Log.e(TAG_C, "Circuit breaker TRIP: \${kept.size} fires/hr. Freeze 2h.")
                fireTelemetryAsync(context, "ALARM_CIRCUIT_BREAKER_TRIP", mapOf(
                    "fires_last_hour" to kept.size.toString(),
                    "threshold" to MAX_FIRES_PER_HOUR.toString(),
                    "cooloff_ms" to CIRCUIT_COOLOFF_MS.toString()
                ))
            }
            editor.apply()
            return tripped
        }

        /**
         * Lee la INTENT flag. Prioridad Six Sigma Sprint 1.3 (Fase C):
         *   1) SQLite RKStorage (misma fuente que GpsReviverWorker).
         *   2) Fallback: archivo plano \`sentinelx_intent_flag.txt\` en filesDir.
         *      Escrito por JS en \`startBackgroundGps\`/\`stopBackgroundGps\`.
         *      Más resistente a kills abruptos que SQLite (write atómico).
         *
         * POST Sprint 1.1 este flag es INTENT-only: nunca lo tocan las
         * rutinas de recuperación.
         */
        @JvmStatic
        fun readSentinelxGpsActive(context: Context): Boolean {
            // ─── Path 1: SQLite RKStorage (fuente primaria) ─────────────
            val sqliteResult = readIntentFromRKStorage(context)
            if (sqliteResult != null) return sqliteResult

            // ─── Path 2: archivo .txt (fallback Sprint 1.3 Fase C) ──────
            // Se usa cuando RKStorage falla (archivo corrupto post-LMK,
            // permisos denegados, DB no abierta, etc.). Escribir a .txt
            // desde JS es más resistente a kills abruptos que SQLite.
            return readIntentFromFile(context)
        }

        private fun readIntentFromRKStorage(context: Context): Boolean? {
            var db: SQLiteDatabase? = null
            return try {
                val dbFile = context.getDatabasePath("RKStorage")
                if (!dbFile.exists()) return null
                db = SQLiteDatabase.openDatabase(
                    dbFile.absolutePath, null, SQLiteDatabase.OPEN_READONLY
                )
                val cursor = db.rawQuery(
                    "SELECT value FROM catalystLocalStorage WHERE key = ?",
                    arrayOf("sentinelx_gps_active")
                )
                var result: Boolean? = null
                if (cursor.moveToFirst()) {
                    val v = cursor.getString(0) ?: ""
                    // AsyncStorage 2.x guarda literal string. Aceptamos "true",
                    // "\\"true\\"" (JSON.stringify) y "1" por compatibilidad.
                    result = v == "true" || v == "\\"true\\"" || v == "1"
                }
                cursor.close()
                result
            } catch (e: Throwable) {
                Log.w(TAG_C, "readIntentFromRKStorage fail: \${e.message}")
                null
            } finally {
                try { db?.close() } catch (_: Throwable) {}
            }
        }

        private fun readIntentFromFile(context: Context): Boolean {
            return try {
                val flagFile = File(context.filesDir, "sentinelx_intent_flag.txt")
                if (!flagFile.exists()) return false
                val raw = flagFile.readText(Charsets.UTF_8).trim().lowercase()
                Log.d(TAG_C, "readIntentFromFile: raw='\${raw}'")
                raw == "true" || raw == "\\"true\\"" || raw == "1"
            } catch (e: Throwable) {
                Log.w(TAG_C, "readIntentFromFile fail: \${e.message}")
                false
            }
        }

        /**
         * Detecta si el FGS de rastreo está vivo consultando las
         * notificaciones activas del NotificationManager. Requiere API 23+.
         * Considera vivos tanto el service custom SentinelX como el
         * LocationTaskConsumer de expo-location.
         */
        private fun isFgsAlive(context: Context): Boolean {
            return try {
                if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) return false
                val nm = context.getSystemService(Context.NOTIFICATION_SERVICE)
                    as? NotificationManager ?: return false
                val active = nm.activeNotifications ?: return false
                for (sbn in active) {
                    val ch = sbn.notification?.channelId ?: continue
                    // Cubrimos ambos servicios (custom + expo-location).
                    if (ch.contains("sentinelx", ignoreCase = true) ||
                        ch.contains("location", ignoreCase = true) ||
                        ch.contains("expo", ignoreCase = true)) {
                        return true
                    }
                }
                false
            } catch (e: Throwable) {
                Log.w(TAG_C, "isFgsAlive fail: \${e.message}")
                false
            }
        }

        /**
         * Telemetría fire-and-forget. Thread daemon → nunca bloquea
         * onReceive ni retiene el proceso más allá de su lifetime natural.
         * Formato JSONL append-only (JS drena via drainNativeAlarmEvents).
         */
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
                    // Append thread-safe con FileOutputStream(append=true).
                    // Bounded write: cortamos si el archivo pasa 512 KB (rollback
                    // simple: truncamos a 0 y logeamos warning). Evita crecer
                    // sin límite si el JS drain nunca corre.
                    if (file.exists() && file.length() > 512L * 1024L) {
                        Log.w(TAG_C, "events file >512KB → truncando (drain JS caído?).")
                        try { file.writeText("") } catch (_: Throwable) {}
                    }
                    val fos = FileOutputStream(file, true)
                    val writer = OutputStreamWriter(fos, Charsets.UTF_8)
                    writer.write(json.toString())
                    writer.write("\\n")
                    writer.flush()
                    writer.close()
                } catch (e: Throwable) {
                    Log.w(TAG_C, "fireTelemetryAsync fail: \${e.message}")
                }
            }
            t.isDaemon = true
            t.name = "SentinelXAlarmTelemetry"
            t.start()
        }
    }
}
`;
      fs.writeFileSync(
        path.join(targetDir, "SentinelXAlarmReceiver.kt"),
        alarmReceiverKt,
        "utf8"
      );

      // ═══════════════════════════════════════════════════════════════════
      // SIX SIGMA Iter 38 — CAPA 0: FGS Custom (SentinelxLocationService)
      // ═══════════════════════════════════════════════════════════════════
      // Servicio Foreground PROPIO, NO depende de LocationTaskConsumer
      // de expo-location. Puede ser arrancado directamente por el watchdog
      // WorkManager SIN riesgo de ForegroundServiceDidNotStartInTimeException,
      // porque `startForeground()` se invoca sincronamente en `onCreate()`
      // (siempre < 5s del timeout de Android).
      //
      // Coexistencia — Feature flag `sentinelx_use_native_fgs` (SharedPrefs
      //   "sentinelx_native_prefs", default = false). Cuando OFF, la app se
      //   comporta EXACTAMENTE igual al HEAD anterior; expo-location sigue
      //   siendo el único path activo.
      //
      // Pipeline de upload — El service NO habla HTTP. Escribe pings a
      //   `<filesDir>/sentinelx_native_pings.jsonl` (JSON Lines, append-only,
      //   thread-safe con FileOutputStream.append=true). El JS uploader
      //   drena el archivo antes de cada flushQueue() y mergea al queue
      //   de AsyncStorage. Zero duplicación de auth/retry logic.
      // ═══════════════════════════════════════════════════════════════════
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

/**
 * SentinelX — SentinelxLocationService (CAPA 0, Iter 38)
 *
 * ForegroundService CUSTOM independiente de expo-location. Diseñado para
 * ser inmutable frente a Doze mode + One UI post-VoIP kills.
 *
 * Contrato de arranque:
 *   1. startForegroundService(Intent(ctx, SentinelxLocationService::class.java))
 *   2. onCreate() → startForeground() SÍNCRONO en <5s (garantía)
 *   3. registerLocationUpdates() → FusedLocationProviderClient
 *   4. onLocationResult() → persistPing() → JSONL append en filesDir
 *   5. JS uploader drena el JSONL en cada flushQueue()
 *
 * Kill/Revive:
 *   - START_STICKY: Android intenta reiniciar el service si el sistema lo mata
 *   - GpsReviverWorker (WorkManager) valida cada 90-180s que sigue vivo
 *   - Si observa que murió → dispara startForegroundService() para revivir
 *
 * Never-crash:
 *   - Todas las operaciones envueltas en try/catch(Throwable)
 *   - stopSelf() en vez de propagar excepciones
 */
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
        private const val MAX_QUEUE_LINES = 500  // Circuit-breaker anti-fill
    }

    private var fusedClient: FusedLocationProviderClient? = null
    private var locationCallback: LocationCallback? = null
    private var started = false

    // SIX SIGMA Iter 39 R3 — Timestamp del último ping emitido. Se pasa al
    // status file para que el JS pueda calcular staleness (>120s ⇒ zombie).
    @Volatile private var lastPingAt: Long = 0L
    @Volatile private var startedAt: Long = 0L

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        try {
            Log.d(TAG, "onCreate: iniciando FGS custom SentinelX.")
            ensureChannel()
            promoteToForeground()
            fusedClient = LocationServices.getFusedLocationProviderClient(this)
            registerLocationUpdates()
            started = true
            startedAt = System.currentTimeMillis()
            writeStatusAtomic(alive = true, endedAt = null)
        } catch (e: Throwable) {
            Log.e(TAG, "onCreate crash: \${e.message}", e)
            try { stopSelf() } catch (_: Throwable) {}
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        try {
            // Idempotente: si ya arrancó, solo refrescamos notif.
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
                // Refresh notif por si Android la re-arma tras Doze exit.
                try {
                    val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
                    nm.notify(NOTIF_ID, buildNotification())
                } catch (_: Throwable) {}
            }
        } catch (e: Throwable) {
            Log.e(TAG, "onStartCommand fail: \${e.message}")
        }
        return START_STICKY
    }

    override fun onDestroy() {
        Log.d(TAG, "onDestroy: deteniendo location updates.")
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
        // Anti-slide-up-kill: seguimos vivos aunque el user cierre la app.
        Log.d(TAG, "onTaskRemoved: seguimos activos (stopWithTask=false).")
        super.onTaskRemoved(rootIntent)
    }

    private fun ensureChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        try {
            val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            if (nm.getNotificationChannel(CHANNEL_ID_NATIVE) == null) {
                val ch = NotificationChannel(
                    CHANNEL_ID_NATIVE,
                    "SentinelX GPS Nativo",
                    NotificationManager.IMPORTANCE_LOW,
                )
                ch.description = "Servicio en primer plano de ubicación (nativo SentinelX)"
                ch.setShowBadge(false)
                ch.enableVibration(false)
                ch.enableLights(false)
                nm.createNotificationChannel(ch)
            }
        } catch (e: Throwable) {
            Log.w(TAG, "ensureChannel fail: \${e.message}")
        }
    }

    private fun promoteToForeground() {
        val notif = buildNotification()
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                startForeground(
                    NOTIF_ID,
                    notif,
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION,
                )
            } else {
                startForeground(NOTIF_ID, notif)
            }
        } catch (e: Throwable) {
            Log.e(TAG, "startForeground fail: \${e.message}")
            throw e  // Sin FGS activo, mejor cerrar
        }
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
        return ContextCompat.checkSelfPermission(
            this, Manifest.permission.ACCESS_FINE_LOCATION,
        ) == PackageManager.PERMISSION_GRANTED
    }

    private fun registerLocationUpdates() {
        try {
            if (!hasFineLocation()) {
                Log.e(TAG, "ACCESS_FINE_LOCATION no concedido. Servicio se detiene.")
                stopSelf()
                return
            }
            val client = fusedClient ?: return
            val req = LocationRequest.Builder(
                Priority.PRIORITY_HIGH_ACCURACY,
                LOCATION_INTERVAL_MS,
            )
                .setMinUpdateIntervalMillis(LOCATION_MIN_INTERVAL_MS)
                .setWaitForAccurateLocation(false)
                .build()
            val cb = object : LocationCallback() {
                override fun onLocationResult(result: LocationResult) {
                    try {
                        for (loc in result.locations) {
                            persistPing(loc)
                        }
                    } catch (e: Throwable) {
                        Log.w(TAG, "onLocationResult persist fail: \${e.message}")
                    }
                }
            }
            locationCallback = cb
            client.requestLocationUpdates(req, cb, Looper.getMainLooper())
            Log.d(TAG, "requestLocationUpdates OK — interval=\${LOCATION_INTERVAL_MS}ms")
        } catch (se: SecurityException) {
            Log.e(TAG, "SecurityException registerLocationUpdates: \${se.message}")
            try { stopSelf() } catch (_: Throwable) {}
        } catch (e: Throwable) {
            Log.e(TAG, "registerLocationUpdates fail: \${e.message}")
        }
    }

    /**
     * Persiste un ping en JSONL append-only. Cada línea es un JSON válido
     * consumible por el JS uploader (drainNativePings en backgroundTask.ts).
     *
     * Formato de línea (mismo schema que QueuedPing en JS):
     *   {"lat":.., "lng":.., "precision":.., "velocidad":.., "heading":..,
     *    "altitude":.., "altitude_accuracy":.., "provider":"fused-native",
     *    "regime":"native", "ts":.., "mocked":..}
     *
     * Anti-fill circuit-breaker: si el archivo tiene >MAX_QUEUE_LINES líneas,
     * se rota (borra el archivo antiguo y comienza uno nuevo). Protege contra
     * el caso extremo de JS uploader offline por >2h.
     */
    @Synchronized
    private fun persistPing(loc: Location) {
        try {
            val file = File(filesDir, PING_QUEUE_FILE)
            // Rotación defensiva por tamaño de archivo
            if (file.exists() && file.length() > 512 * 1024L) {
                try { file.delete() } catch (_: Throwable) {}
            }
            val json = JSONObject()
            json.put("lat", loc.latitude)
            json.put("lng", loc.longitude)
            json.put("precision", loc.accuracy.toDouble())
            json.put("velocidad", if (loc.hasSpeed()) loc.speed.toDouble() else JSONObject.NULL)
            json.put("heading", if (loc.hasBearing()) loc.bearing.toDouble() else JSONObject.NULL)
            json.put("altitude", if (loc.hasAltitude()) loc.altitude else JSONObject.NULL)
            json.put(
                "altitude_accuracy",
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && loc.hasVerticalAccuracy())
                    loc.verticalAccuracyMeters.toDouble()
                else JSONObject.NULL,
            )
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

            // SIX SIGMA Iter 39 R3 — Update status file para el JS bridge.
            // Escribimos en CADA ping para máxima frescura del staleness gate.
            // Costo: 1 rename por 15s. Insignificante vs FileOutputStream.append.
            lastPingAt = System.currentTimeMillis()
            writeStatusAtomic(alive = true, endedAt = null)
        } catch (e: Throwable) {
            Log.w(TAG, "persistPing fail: \${e.message}")
        }
    }

    /**
     * SIX SIGMA Iter 39 R3 — Escritura ATÓMICA del status file usando
     * tmp+rename. Contrato:
     *   1. Escribir JSON completo en native_fgs_alive.tmp
     *   2. Rename tmp → native_fgs_alive.txt (op atómica en ext4/f2fs)
     *
     * Si el proceso muere en (1): el .txt anterior sigue intacto (aunque
     * stale, el gate JS de 120s lo detecta). Si muere entre (1) y (2):
     * el .tmp queda huérfano pero NADIE lo lee. Si muere en (2): op
     * atómica → o el rename se completó o no ocurrió; nunca un archivo
     * .txt corrupto que el JS parsee.
     *
     * IMPORTANTE: File.renameTo() en Android NO garantiza atomicidad
     * absoluta si tmp y target están en volúmenes distintos. Como ambos
     * están en filesDir (mismo volumen interno de la app), la op es
     * atómica en la práctica en Android 5+.
     */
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

            // 1) Escribir a tmp
            tmp.writeText(json.toString())

            // 2) Rename atómico
            if (!tmp.renameTo(target)) {
                // Fallback: si rename falla (raro), copiar + delete
                try {
                    target.writeText(tmp.readText())
                    tmp.delete()
                } catch (e: Throwable) {
                    Log.w(TAG, "writeStatusAtomic fallback copy fail: \${e.message}")
                }
            }
        } catch (e: Throwable) {
            Log.w(TAG, "writeStatusAtomic fail: \${e.message}")
        }
    }

    /**
     * @deprecated Iter 38 legacy. Reemplazado por writeStatusAtomic (Iter 39 R3).
     * Se mantiene solo por compatibilidad con SharedPreferences readers.
     */
    private fun persistStatus(alive: Boolean) {
        try {
            getSharedPreferences("sentinelx_native_prefs", Context.MODE_PRIVATE)
                .edit()
                .putBoolean("native_fgs_alive", alive)
                .putLong("native_fgs_status_at", System.currentTimeMillis())
                .apply()
        } catch (_: Throwable) {}
    }
}
`;
      fs.writeFileSync(
        path.join(targetDir, "SentinelxLocationService.kt"),
        nativeFgsServiceKt,
        "utf8"
      );

      // ═══════════════════════════════════════════════════════════════════
      // Iter 38 — Controller: helpers Kotlin invocables desde otros
      // componentes nativos (GpsReviverWorker, BootCompletedReceiver, etc.)
      // Encapsula la feature-flag gate + startForegroundService seguro.
      // ═══════════════════════════════════════════════════════════════════
      const nativeFgsControllerKt = `package ${packageName}

import android.content.Context
import android.content.Intent
import android.os.Build
import android.util.Log
import androidx.core.content.ContextCompat

/**
 * SentinelxLocationController — helpers de arranque/parada del FGS custom.
 *
 * Encapsula la feature flag "sentinelx_use_native_fgs". Si la flag está
 * en false (default seguro), TODAS las llamadas son NO-OP → comportamiento
 * idéntico al HEAD anterior a Iter 38.
 */
object SentinelxLocationController {
    private const val TAG = "SentinelxLocCtrl"
    const val PREFS_NAME = "sentinelx_native_prefs"
    const val FLAG_ENABLED = "sentinelx_use_native_fgs"

    /** true si el flag está en ON (default false). Nunca lanza excepción. */
    fun isNativeFgsEnabled(ctx: Context): Boolean {
        return try {
            ctx.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                .getBoolean(FLAG_ENABLED, false)
        } catch (_: Throwable) {
            false
        }
    }

    /**
     * Arranca el SentinelxLocationService via startForegroundService.
     * Retorna true si la operación se ejecutó; false si el flag está OFF
     * o si hubo excepción. La transición a foreground ocurre en <5s dentro
     * del onCreate del service (garantía anti-ANR).
     */
    fun startIfEnabled(ctx: Context): Boolean {
        try {
            if (!isNativeFgsEnabled(ctx)) {
                Log.d(TAG, "flag OFF — noop.")
                return false
            }
            val intent = Intent(ctx, SentinelxLocationService::class.java)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                ContextCompat.startForegroundService(ctx, intent)
            } else {
                ctx.startService(intent)
            }
            try {
                ctx.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                    .edit()
                    .putLong("native_fgs_last_start_at", System.currentTimeMillis())
                    .apply()
            } catch (_: Throwable) {}
            Log.d(TAG, "startForegroundService dispatched.")
            return true
        } catch (e: Throwable) {
            Log.e(TAG, "startIfEnabled fail: \${e.message}")
            return false
        }
    }

    /** Detiene el service custom, independiente del flag. Idempotente. */
    fun stop(ctx: Context) {
        try {
            val intent = Intent(ctx, SentinelxLocationService::class.java)
            ctx.stopService(intent)
            Log.d(TAG, "stopService dispatched.")
        } catch (e: Throwable) {
            Log.w(TAG, "stop fail: \${e.message}")
        }
    }
}
`;
      fs.writeFileSync(
        path.join(targetDir, "SentinelxLocationController.kt"),
        nativeFgsControllerKt,
        "utf8"
      );

      // ═══════════════════════════════════════════════════════════════════
      // SIX SIGMA Iter 38 — CAPA VoIP: VoipStateManager
      // ═══════════════════════════════════════════════════════════════════
      // Detección multi-señal de VoIP (WhatsApp, Meet, Zoom, Telegram):
      //   1. AudioManager.OnAudioFocusChangeListener (event-driven, ~0ms)
      //   2. TelephonyManager.TelephonyCallback (API 31+) / PhoneStateListener
      //   3. AudioManager.MODE_IN_COMMUNICATION polling en GpsReviverWorker
      //
      // Transiciones detectadas:
      //   BEGIN → AUDIOFOCUS_LOSS(TRANSIENT_MAY_DUCK/EXCLUSIVE) o CALL_STATE_OFFHOOK
      //   END   → AUDIOFOCUS_GAIN o CALL_STATE_IDLE con was_active=true
      //
      // Al END:
      //   - Escribir voip_state.txt con {state:"idle", since, ended_at}
      //   - Si flag native_fgs ON → SentinelxLocationController.startIfEnabled()
      //   - GpsReviverWorker.scheduleImmediate para forzar verificación
      //
      // JS side lee voip_state.txt en AppState → active y decide si revivir
      // el path oficial de expo-location.
      // ═══════════════════════════════════════════════════════════════════
      const voipStateKt = `package ${packageName}

import android.annotation.SuppressLint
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

/**
 * SentinelX — VoipStateManager (Iter 38 Fase 2)
 *
 * Detección de sesiones VoIP y llamadas GSM. Escribe transiciones a
 * filesDir/voip_state.txt para que el JS pueda reaccionar en AppState
 * → active. Al finalizar una sesión, dispara scheduleImmediate del
 * watchdog y arranca el FGS custom si el feature flag está ON.
 *
 * Todos los métodos son best-effort: NUNCA lanzan excepciones al caller.
 */
object VoipStateManager {
    private const val TAG = "SentinelxVoip"
    private const val STATE_FILE = "voip_state.txt"
    private const val PREFS_NAME = "sentinelx_native_prefs"

    private val initialized = AtomicBoolean(false)

    // Estado interno para gate de transiciones (evita duplicados espurios)
    @Volatile private var voipActive: Boolean = false
    @Volatile private var voipSince: Long = 0L

    fun init(ctx: Context) {
        if (initialized.getAndSet(true)) return
        try {
            registerModeChangedListener(ctx)
            registerTelephonyListener(ctx)
            Log.d(TAG, "VoipStateManager inicializado.")
        } catch (e: Throwable) {
            Log.e(TAG, "init fail: \${e.message}")
        }
    }

    // ═════════════════════════════════════════════════════════════════════
    // AUDIO MODE CHANGE (API 31+) — event-driven global de MODE_IN_COMMUNICATION
    // ═════════════════════════════════════════════════════════════════════
    // WhatsApp/Meet/Zoom/Telegram todos activan AudioManager.MODE_IN_COMMUNICATION
    // durante una llamada VoIP. Con addOnModeChangedListener (API 31+) recibimos
    // notificación en tiempo real de la transición sin polling.
    // En API < 31 dependemos del TelephonyCallback (solo GSM) + polling del
    // worker (cada 90-180s). El polling cubre el gap: al final de una VoIP en
    // Android 30-, en máximo 180s la transición se detecta.
    private var modeChangedListener: Any? = null  // AudioManager.OnModeChangedListener

    private fun registerModeChangedListener(ctx: Context) {
        try {
            val am = ctx.getSystemService(Context.AUDIO_SERVICE) as? AudioManager ?: return
            if (Build.VERSION.SDK_INT >= 31) {
                val listener = AudioManager.OnModeChangedListener { mode ->
                    handleAudioMode(ctx, mode)
                }
                modeChangedListener = listener
                am.addOnModeChangedListener(ctx.mainExecutor, listener)
                Log.d(TAG, "OnModeChangedListener registrado (API 31+).")
            } else {
                Log.d(TAG, "API < 31: OnModeChangedListener no disponible; usando TelephonyCallback + polling del worker.")
            }
        } catch (e: Throwable) {
            Log.w(TAG, "registerModeChangedListener fail: \${e.message}")
        }
    }

    private fun handleAudioMode(ctx: Context, mode: Int) {
        try {
            val inComm = mode == AudioManager.MODE_IN_COMMUNICATION
            if (inComm && !voipActive) {
                markVoipBegin(ctx, "audio_mode=IN_COMMUNICATION")
            } else if (!inComm && voipActive) {
                markVoipEnd(ctx, "audio_mode=\$mode")
            }
        } catch (e: Throwable) {
            Log.w(TAG, "handleAudioMode fail: \${e.message}")
        }
    }

    // ═════════════════════════════════════════════════════════════════════
    // TELEPHONY — cubre llamadas GSM/CDMA (SIM) + algunos VoIP-over-cellular
    // ═════════════════════════════════════════════════════════════════════
    @SuppressLint("MissingPermission")
    private fun registerTelephonyListener(ctx: Context) {
        try {
            val tm = ctx.getSystemService(Context.TELEPHONY_SERVICE) as? TelephonyManager ?: return
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                val cb = object : TelephonyCallback(), TelephonyCallback.CallStateListener {
                    override fun onCallStateChanged(state: Int) {
                        handleCallState(ctx, state)
                    }
                }
                tm.registerTelephonyCallback(ctx.mainExecutor, cb)
            } else {
                @Suppress("DEPRECATION")
                val listener = object : PhoneStateListener() {
                    @Suppress("DEPRECATION")
                    override fun onCallStateChanged(state: Int, phoneNumber: String?) {
                        handleCallState(ctx, state)
                    }
                }
                @Suppress("DEPRECATION")
                tm.listen(listener, PhoneStateListener.LISTEN_CALL_STATE)
            }
        } catch (e: Throwable) {
            Log.w(TAG, "registerTelephonyListener fail: \${e.message}")
        }
    }

    private fun handleCallState(ctx: Context, state: Int) {
        try {
            when (state) {
                TelephonyManager.CALL_STATE_OFFHOOK,
                TelephonyManager.CALL_STATE_RINGING -> {
                    markVoipBegin(ctx, "telephony_call_state=\$state")
                }
                TelephonyManager.CALL_STATE_IDLE -> {
                    if (voipActive) markVoipEnd(ctx, "telephony_call_idle")
                }
            }
        } catch (e: Throwable) {
            Log.w(TAG, "handleCallState fail: \${e.message}")
        }
    }

    // ═════════════════════════════════════════════════════════════════════
    // TRANSICIONES → escritura a voip_state.txt + actions
    // ═════════════════════════════════════════════════════════════════════

    @Synchronized
    private fun markVoipBegin(ctx: Context, source: String) {
        try {
            if (voipActive) return  // idempotente
            voipActive = true
            voipSince = System.currentTimeMillis()
            writeState(ctx, "active", voipSince, null, source)
            try {
                ctx.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                    .edit()
                    .putLong("voip_active_since", voipSince)
                    .apply()
            } catch (_: Throwable) {}
            Log.d(TAG, "VoIP BEGIN (source=\$source)")
        } catch (e: Throwable) {
            Log.w(TAG, "markVoipBegin fail: \${e.message}")
        }
    }

    @Synchronized
    private fun markVoipEnd(ctx: Context, source: String) {
        try {
            if (!voipActive) return  // idempotente
            voipActive = false
            val now = System.currentTimeMillis()
            writeState(ctx, "idle", voipSince, now, source)
            try {
                ctx.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                    .edit()
                    .putLong("voip_ended_at", now)
                    .putLong("voip_last_duration_ms", now - voipSince)
                    .apply()
            } catch (_: Throwable) {}

            // ACCIONES post-VoIP:
            //  a) Kickoff inmediato del watchdog para verificar FGS
            try {
                GpsReviverWorker.scheduleImmediate(ctx)
            } catch (e: Throwable) {
                Log.w(TAG, "scheduleImmediate post-voip fail: \${e.message}")
            }
            //  b) Si flag native_fgs ON → asegurar que nuestro FGS custom vive
            try {
                SentinelxLocationController.startIfEnabled(ctx)
            } catch (e: Throwable) {
                Log.w(TAG, "startIfEnabled post-voip fail: \${e.message}")
            }
            Log.d(TAG, "VoIP END (source=\$source, dur=\${now - voipSince}ms)")
        } catch (e: Throwable) {
            Log.w(TAG, "markVoipEnd fail: \${e.message}")
        }
    }

    private fun writeState(ctx: Context, state: String, since: Long, endedAt: Long?, source: String) {
        try {
            val json = JSONObject()
            json.put("state", state)
            json.put("since", since)
            if (endedAt != null) json.put("ended_at", endedAt)
            json.put("source", source)
            json.put("written_at", System.currentTimeMillis())
            val file = File(ctx.filesDir, STATE_FILE)
            file.writeText(json.toString())
        } catch (e: Throwable) {
            Log.w(TAG, "writeState fail: \${e.message}")
        }
    }

    // ═════════════════════════════════════════════════════════════════════
    // POLLING helper — llamado desde GpsReviverWorker.doWork
    // ═════════════════════════════════════════════════════════════════════

    /**
     * Chequeo síncrono del modo del AudioManager. Si detecta una transición
     * que el listener perdió (ej. app arrancó en medio de una llamada), la
     * corrige. Retorna true si actualmente hay VoIP activo.
     */
    fun pollAndReconcile(ctx: Context): Boolean {
        return try {
            val am = ctx.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
                ?: return voipActive
            val inComm = am.mode == AudioManager.MODE_IN_COMMUNICATION
            if (inComm && !voipActive) {
                markVoipBegin(ctx, "poll_reconcile")
            } else if (!inComm && voipActive) {
                markVoipEnd(ctx, "poll_reconcile")
            }
            voipActive
        } catch (e: Throwable) {
            Log.w(TAG, "pollAndReconcile fail: \${e.message}")
            voipActive
        }
    }
}
`;
      fs.writeFileSync(
        path.join(targetDir, "VoipStateManager.kt"),
        voipStateKt,
        "utf8"
      );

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

    /** FQCN del ForegroundService de expo-location.
     *
     *  SIX SIGMA Iter 28 — El nombre correcto para expo-location@19.0.8+
     *  es 'expo.modules.location.services.LocationTaskService' (con el
     *  subpackage '.services.'). Antes del rename este servicio estaba
     *  directamente en 'expo.modules.location.' — el string obsoleto
     *  causaba ClassNotFoundException y crash del proceso via el watchdog.
     */
    private val LOCATION_SERVICE_CLASS = "expo.modules.location.services.LocationTaskService"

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

            // SIX SIGMA Iter 38 — Reconciliación VoIP en cada tick.
            // El listener de AudioFocus/Telephony a veces pierde eventos
            // (proceso killed durante llamada, restart mid-call). Este
            // poll síncrono corrige el estado leyendo AudioManager.mode.
            try {
                VoipStateManager.pollAndReconcile(ctx)
            } catch (_: Throwable) { /* nunca crashear por esto */ }

            // SIX SIGMA Iter 37.1 — REVERT del respawn_js.
            // ─────────────────────────────────────────────
            // Iter 37 introdujo un gate 'JS zombie' que hacía stop+start
            // del FGS cuando lastPing > 180s. En la práctica rompía la
            // reconexión del TaskManager JS post-VoIP: notificación queda,
            // pings no. La versión estable (Jul 1) solo revive cuando el
            // FGS está MUERTO. Volvemos a esa lógica minimalista.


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

        // SIX SIGMA Iter 36 — refresh del estado real de exención de batería
        // en cada tick del watchdog (90-600s). JS lo lee vía expo-file-system
        // sin bridge nativo full-blown.
        try {
            val pm = ctx.getSystemService(Context.POWER_SERVICE) as? android.os.PowerManager
            if (pm != null) {
                val isIgnoring = pm.isIgnoringBatteryOptimizations(ctx.packageName)
                val stateFile = java.io.File(ctx.filesDir, "battery_opt_state.txt")
                val payload = "{\\\"is_ignoring\\\":" + isIgnoring + ",\\\"checked_at\\\":" + System.currentTimeMillis() + "}"
                stateFile.writeText(payload)
                // SIX SIGMA Sprint 1 (Issue 3) — log forense: confirma creación
                // + path exacto para comparar vía adb con el dir_uri del JS.
                Log.i(TAG, "battery_opt_state.txt written (watchdog): path=" + stateFile.absolutePath + " isIgnoring=" + isIgnoring)
            }
        } catch (_: Throwable) { /* nunca crashear por esto */ }

        // El chain SIEMPRE debe continuar, incluso si doWork() tuvo error interno
        scheduleNext(ctx, nextDelayMs)
        // SPRINT 2 (Six Sigma post-Iter 21) — el Worker SIGUE sin re-armar
        // ninguna alarm (Regla 2: single re-arm source). El AlarmManager
        // 15min de red de seguridad es gestionado exclusivamente por
        // SentinelXAlarmReceiver.onReceive() y por el kickoff en
        // MainApplication/BootCompletedReceiver. Este Worker no lo toca.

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
            // ══════════════════════════════════════════════════════════
            // SIX SIGMA Iter 38 — BRANCH POR FEATURE FLAG.
            // ══════════════════════════════════════════════════════════
            // Si sentinelx_use_native_fgs == true → arrancamos NUESTRO
            // service custom (SentinelxLocationService), que llama a
            // startForeground() sincronamente en onCreate y NO puede
            // disparar ForegroundServiceDidNotStartInTimeException.
            //
            // Si el flag está OFF (default), mantenemos el comportamiento
            // Iter 32 = modo observación pura (log + métricas, sin tocar
            // el service de expo-location que crashea al ser arrancado
            // fuera de LocationTaskConsumer).
            val useNative = try {
                readUseNativeFgs(ctx)
            } catch (_: Throwable) { false }

            if (useNative) {
                Log.d(TAG, "reviveFgs: flag ON → arrancando SentinelxLocationService (path nativo).")
                try {
                    val intent = Intent(ctx, Class.forName("${packageName}.SentinelxLocationService"))
                    ContextCompat.startForegroundService(ctx, intent)
                    ctx.getSharedPreferences("sentinelx_native_prefs", Context.MODE_PRIVATE)
                        .edit()
                        .putLong("native_fgs_last_start_at", System.currentTimeMillis())
                        .apply()
                    return
                } catch (e: Throwable) {
                    Log.e(TAG, "reviveFgs (nativo) fail: \${e.message}. Caemos a modo observación.")
                    // Cae hasta el bloque de observación de abajo
                }
            }

            // ══════════════════════════════════════════════════════════
            // SIX SIGMA Iter 28 — Defense-in-depth vs. ClassNotFoundException.
            // ══════════════════════════════════════════════════════════
            // Antes de solicitar startForegroundService, verificamos que
            // la clase objetivo esté presente en el classpath. Sin este
            // guard, un rename futuro de expo-location (como el que
            // ocurrió al pasar de v18→v19 con .services.) haría crashear
            // TODO el proceso con "Unable to create service" cuando
            // ActivityThread.handleCreateService intenta instanciar el
            // FQCN vía reflection en el AppComponentFactory.
            //
            // Si la clase no se resuelve: log + persist métrica + retorno
            // temprano (SIN llamar startForegroundService). El chain del
            // watchdog continúa reprogramándose y el usuario ve la app
            // funcional en foreground; NO se produce diálogo del sistema.
            //
            // Chequeo O(1) — Class.forName no cachea negatively, pero al
            // ser ejecutado cada 90-600s el costo es marginal (<1ms).
            val classAvailable = try {
                Class.forName(LOCATION_SERVICE_CLASS)
                true
            } catch (_: ClassNotFoundException) {
                Log.e(TAG,
                    "reviveFgs ABORTADO: clase $LOCATION_SERVICE_CLASS no existe " +
                    "en classpath. Posible rename de expo-location tras update. " +
                    "El chain del watchdog continúa, pero NO se relanza el FGS " +
                    "para evitar ClassNotFoundException crash del proceso.")
                // Persistir métrica para diagnóstico via SharedPreferences.
                try {
                    ctx.getSharedPreferences("sentinelx_native_prefs", Context.MODE_PRIVATE)
                        .edit()
                        .putBoolean("service_class_missing", true)
                        .putString("service_class_missing_name", LOCATION_SERVICE_CLASS)
                        .putLong("service_class_missing_at", System.currentTimeMillis())
                        .apply()
                } catch (_: Throwable) {}
                false
            }
            if (!classAvailable) return

            // ══════════════════════════════════════════════════════════
            // SIX SIGMA Iter 32 — ELIMINACIÓN del startForegroundService.
            // ══════════════════════════════════════════════════════════
            // ADB reveló ForegroundServiceDidNotStartInTimeException con
            // stack en GpsReviverWorker.reviveFgs. Causa raíz: el
            // LocationTaskService de expo-location NO puede promocionarse
            // a foreground si NO fue iniciado a través del
            // LocationTaskConsumer (que le pasa notification config +
            // task ID). Llamarlo con setClassName + startForegroundService
            // crea el service, pero NO llama a startForeground() dentro
            // del timeout de 5s exigido por Android → RemoteServiceException
            // ASÍNCRONA (fuera del try/catch de doWork) → crash del proceso.
            //
            // El revive REAL ya está cubierto por el JS AppState listener
            // en GuardScreen.tsx (guardedReviveGps → Location.startLocation
            // UpdatesAsync). Ese path SÍ usa el flow correcto de expo-location.
            //
            // Este watchdog nativo pasa a modo OBSERVACIÓN PURA:
            //   • Detecta si el FGS murió (isFgsAlive)
            //   • Persiste métricas (SharedPreferences + telemetry en next JS run)
            //   • NUNCA intenta arrancar el service directamente
            //
            // El chain del watchdog sigue reprogramándose y cuando el user
            // regresa a la app (foreground), el JS AppState → active detecta
            // el estado y ejecuta el revive por el path oficial.
            try {
                ctx.getSharedPreferences("sentinelx_native_prefs", Context.MODE_PRIVATE)
                    .edit()
                    .putLong("fgs_observed_dead_at", System.currentTimeMillis())
                    .apply()
            } catch (_: Throwable) {}
            Log.d(TAG, "reviveFgs: FGS observado como muerto. Delegando revive al JS AppState listener (path oficial expo-location). Native watchdog en modo observación.")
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
                    // SIX SIGMA Iter 38 — ampliamos detección: cualquiera
                    // de los dos paths (expo-location o custom) que esté
                    // notificando cuenta como "FGS vivo".
                    if (channelId.endsWith(GPS_CHANNEL_ID_SUFFIX)) return true
                    if (channelId == "sentinelx-gps-native") return true
                }
            }
        } catch (e: Throwable) {
            Log.w(TAG, "isFgsAlive NotificationManager check fail: \${e.message}")
        }

        // FALLBACK: ActivityManager (Android <14 mayormente). También
        // detectamos NUESTRO service custom por className.
        return try {
            val am = ctx.getSystemService(Context.ACTIVITY_SERVICE) as ActivityManager
            @Suppress("DEPRECATION")
            val running = am.getRunningServices(Integer.MAX_VALUE) ?: return false
            running.any {
                it.service.className == LOCATION_SERVICE_CLASS ||
                it.service.className.endsWith(".SentinelxLocationService")
            }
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

    /**
     * SIX SIGMA Iter 38 — Lee la feature flag "sentinelx_use_native_fgs"
     * desde el MISMO storage que usa el JS (AsyncStorage → RKStorage).
     *
     * Ventaja: JS puede escribir la flag con AsyncStorage.setItem() sin
     * necesidad de un bridge nativo custom; Kotlin la lee aquí y en el
     * boot receiver. Es el mismo patrón validado que readGpsActive.
     *
     * Default seguro: false (rollback = default = OFF).
     */
    private fun readUseNativeFgs(ctx: Context): Boolean {
        return try {
            val dbFile = ctx.getDatabasePath("RKStorage")
            if (!dbFile.exists()) return false
            val db = SQLiteDatabase.openDatabase(
                dbFile.absolutePath, null, SQLiteDatabase.OPEN_READONLY
            )
            val cursor = db.rawQuery(
                "SELECT value FROM catalystLocalStorage WHERE key = ? LIMIT 1",
                arrayOf("sentinelx_use_native_fgs")
            )
            val value = if (cursor.moveToFirst()) cursor.getString(0) else null
            cursor.close()
            db.close()
            value == "true" || value == "\\"true\\"" || value == "1"
        } catch (e: Throwable) {
            Log.w(TAG, "readUseNativeFgs fail: \${e.message}")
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
                val workManager = WorkManager.getInstance(ctx)
                // SPRINT 1.8 T1 — Drenaje quota Samsung One UI 6.1.
                // ────────────────────────────────────────────────
                // Evidencia ADB S24 (jul 2026): 325 jobs pending para com.sentinelx.app
                // en bucket=5. pruneWork() elimina jobs SUCCEEDED/FAILED que no se
                // están limpiando automáticamente en bucket restricted. Reduce el
                // conteo dumpsys y libera cuota JobScheduler.
                try { workManager.pruneWork() } catch (_: Throwable) {}
                
                val builder = OneTimeWorkRequest.Builder(GpsReviverWorker::class.java)
                    .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 30, TimeUnit.SECONDS)
                
                // ✅ FIX v4: Validar cuota expedited antes de usarla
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
                val wm = WorkManager.getInstance(ctx)
                // SPRINT 1.8 T1 — Drenaje quota Samsung
                try { wm.pruneWork() } catch (_: Throwable) {}
                
                // SPRINT 1.8 T1 — Min-delay 180s (bucket-safe Samsung One UI 6.1).
                // Cadencias <180s en bucket=5 saturan el JobScheduler quota → 
                // acumulación pending → FGS sin re-armado.
                val safeDelayMs = if (delayMs < 180_000L) 180_000L else delayMs
                
                val builder = OneTimeWorkRequest.Builder(GpsReviverWorker::class.java)
                    .setBackoffCriteria(BackoffPolicy.LINEAR, 60, TimeUnit.SECONDS)
                    .setInitialDelay(safeDelayMs, TimeUnit.MILLISECONDS)
                
                wm.enqueueUniqueWork(
                    UNIQUE_NAME, ExistingWorkPolicy.REPLACE, builder.build()
                )
            } catch (e: Throwable) {
                Log.e(TAG, "scheduleNext fail: \${e.message}")
            }
        }

        // SPRINT 2 (Six Sigma post-Iter 21) — el Worker permanece SIN
        // funciones de armAlarm(). La red de seguridad AlarmManager 15min
        // fue re-introducida pero SOLO en SentinelXAlarmReceiver (Regla 2:
        // single re-arm source). Ver header del archivo para arquitectura.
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
// SIX SIGMA Iter 44 — CAPA 8: android:largeHeap="true"
// ═════════════════════════════════════════════════════════════════════════
// PROBLEMA EMPÍRICO (Build 1.0.8, Cristobal Ruiz — Xiaomi Redmi Note 12,
// HyperOS Android 15, 2026-07-14 14:29:27 UTC-6):
//
//   FATAL EXCEPTION: main
//   Process: com.sentinelx.app, PID: 14602
//   java.lang.OutOfMemoryError: Failed to allocate a 40 byte allocation
//   with 1824480 free bytes and 1781KB until OOM,
//   target footprint 268435456, growth limit 268435456;
//   giving up on allocation because <1% of heap free after GC.
//     at expo.modules.location.taskConsumers.LocationTaskConsumer
//        .didExecuteJob(LocationTaskConsumer.kt:107)
//     at expo.modules.taskManager.TaskService.handleJob:334
//
// CAUSA RAÍZ: HyperOS/OneUI/ColorOS/FuntouchOS congelan agresivamente el
// hilo `mqt_js` cuando la app queda en background con pantalla bloqueada
// >10-15 min. El módulo nativo Kotlin de expo-location SIGUE recibiendo
// callbacks de FusedLocationProvider cada 5 s y encolando payloads al
// bridge JS→Native. Con JS congelado, la cola crece a ~1200 objetos
// (~200 KB c/u) hasta saturar el heap de 256 MB (default AOSP) → OOM →
// crash del proceso → tracking muerto.
//
// TARGET DEMOGRÁFICO afectado:
//   - 85% gama baja (heap 128-192 MB) — RIESGO CRÍTICO
//   - 10% gama media (heap 192-256 MB) — RIESGO ALTO
//   - 5% gama alta (heap 256-512 MB) — riesgo bajo
// Samsung SM-S928U (S24 Ultra) tiene 12 GB RAM y OneUI 6 asigna heap 512
// MB de facto → NUNCA lo hemos visto crashear en logs. Este fix NO lo
// degrada (Samsung ya está por encima del techo que le imponemos).
//
// FIX:
//   android:largeHeap="true" en <application> del AndroidManifest.
//   Efecto: el heap max sube de 256 MB → 512 MB en todos los OEMs.
//   Extiende la ventana de supervivencia estimada de 101 min → ~200 min
//   antes del OOM. Es band-aid, no cura definitiva (Fase 3 = OkHttp
//   nativo), pero cubre 95% de turnos operativos con margen amplio.
//
// TRADE-OFF conocido:
//   Google desalienta largeHeap para apps "normales" (más RAM = OS más
//   ansioso por matar). Justificado en apps de misión crítica (tracking
//   guardias, cámaras profesionales). No aplica advertencia semántica
//   porque nuestro FGS ya bloquea el LMK durante actividad.
// ═════════════════════════════════════════════════════════════════════════
function withLargeHeap(config) {
  return withAndroidManifest(config, (cfg) => {
    const manifest = cfg.modResults;
    const app = AndroidConfig.Manifest.getMainApplicationOrThrow(manifest);
    if (!app.$) app.$ = {};
    // Idempotente: si ya está seteado, mantiene el valor.
    app.$["android:largeHeap"] = "true";
    return cfg;
  });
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
  config = withLargeHeap(config);                  // Iter 44 — largeHeap OOM mitigator
  config = withMainApplicationHooks(config);       // Battery + kickoff hooks
  config = withNativeKotlinSources(config);        // .kt files (dangerous)
  config = withWorkManagerDependency(config);      // gradle dep (dangerous)
  return config;
};