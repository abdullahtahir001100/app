package com.zenvora.agent.activity

import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.os.BatteryManager
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import android.widget.Button
import android.widget.TextView
import androidx.activity.ComponentActivity
import com.zenvora.agent.AgentPrefs
import com.zenvora.agent.R
import com.zenvora.agent.service.ConnectionHealer
import com.zenvora.agent.service.KeepAlive

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (!AgentPrefs.isPaired(this)) {
            startActivity(Intent(this, PairActivity::class.java))
            finish()
            return
        }
        if (!AgentPrefs.permissionsOnboarded(this)) {
            startActivity(Intent(this, PermissionsActivity::class.java))
            finish()
            return
        }

        setContentView(R.layout.activity_main)
        findViewById<TextView>(R.id.modelText).text = AgentPrefs.hostname()
        refreshStatus()

        if (AgentPrefs.isPaired(this)) {
            KeepAlive.pulse(this)
            KeepAlive.schedule(this)
        }

        findViewById<Button>(R.id.doneButton).setOnClickListener { moveTaskToBack(true) }
    }

    override fun onResume() {
        super.onResume()
        if (AgentPrefs.isPaired(this)) {
            KeepAlive.pulse(this)
            if (!ConnectionHealer.isBatteryExempt(this)) {
                ConnectionHealer.promptBatteryExemptionIntent(this)?.let { startActivity(it) }
            }
        }
        if (findViewById<TextView>(R.id.onlineBadge) != null) {
            refreshStatus()
        }
    }

    private fun refreshStatus() {
        val badge = findViewById<TextView>(R.id.onlineBadge)
        badge.setText(
            if (AgentPrefs.isConnected(this)) R.string.online else R.string.offline
        )

        val serverRaw = AgentPrefs.apiUrl(this).ifBlank { AgentPrefs.gatewayUrl(this) }
        val serverHost = try {
            val u = java.net.URI(serverRaw)
            val port = if (u.port > 0) ":${u.port}" else ""
            "${u.host ?: serverRaw}$port"
        } catch (_: Exception) {
            serverRaw.removePrefix("http://").removePrefix("https://").removePrefix("ws://").removePrefix("wss://").substringBefore("/")
        }
        findViewById<TextView>(R.id.ipText)?.text = serverHost.ifBlank { "—" }

        val transport = activeTransportLabel()
        val adbOn = try {
            Settings.Global.getInt(contentResolver, Settings.Global.ADB_ENABLED, 0) == 1
        } catch (_: Exception) {
            false
        }
        val usbPlugged = try {
            val bat = registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED))
            val plugged = bat?.getIntExtra(BatteryManager.EXTRA_PLUGGED, 0) ?: 0
            (plugged and BatteryManager.BATTERY_PLUGGED_USB) != 0
        } catch (_: Exception) {
            false
        }
        val adbLabel = when {
            adbOn && usbPlugged -> " · ADB USB"
            adbOn -> " · ADB Ready"
            else -> ""
        }
        findViewById<TextView>(R.id.networkText)?.text = "$transport$adbLabel"
    }

    private fun activeTransportLabel(): String {
        val cm = getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager ?: return "Offline"
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            val net = cm.activeNetwork ?: return "Offline"
            val caps = cm.getNetworkCapabilities(net) ?: return "Offline"
            return when {
                caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) -> "Wi-Fi"
                caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> "Mobile Data"
                caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) -> "Ethernet"
                else -> "Connected"
            }
        }
        @Suppress("DEPRECATION")
        return cm.activeNetworkInfo?.typeName ?: "Connected"
    }
}
