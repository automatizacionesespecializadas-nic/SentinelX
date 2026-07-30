package com.sentinelx.app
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
}