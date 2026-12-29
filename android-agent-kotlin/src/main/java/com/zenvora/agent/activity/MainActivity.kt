package com.zenvora.agent.activity

import android.app.AlertDialog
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
import android.widget.EditText
import android.widget.TextView
import androidx.activity.ComponentActivity
import com.zenvora.agent.AgentPrefs
import com.zenvora.agent.R
import com.zenvora.agent.gateway.GatewayClient
import com.zenvora.agent.service.AgentService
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
        findViewById<TextView>(R.id.ipText)?.setOnClickListener { showChangeServerDialog() }
    }

    private fun showChangeServerDialog() {
        val input = EditText(this).apply {
            setText(AgentPrefs.apiUrl(this@MainActivity))
            hint = "http://192.168.100.32:3001"
            setSingleLine(true)
            setPadding(48, 32, 48, 32)
        }
        AlertDialog.Builder(this)
            .setTitle("Server IP / URL")
            .setMessage("Enter new server IP:port (keeps existing pairing & permissions):")
            .setView(input)
            .setPositiveButton("Connect") { _, _ ->
                var raw = input.text?.toString()?.trim().orEmpty()
                if (raw.isBlank()) return@setPositiveButton
                if (!raw.startsWith("http://") && !raw.startsWith("https://")) {
                    raw = "http://$raw"
                }
                AgentPrefs.setApiUrl(this, raw)
                AgentPrefs.setGatewayUrl(this, GatewayClient.normalizeGatewayUrl(raw))
                AgentPrefs.setConnected(this, false)
                try {
                    stopService(Intent(this, AgentService::class.java))
                } catch (_: Exception) {
                }
                KeepAlive.startService(this)
                refreshStatus()
            }
            .setNegativeButton("Cancel", null)
            .show()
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
        findViewById<TextView>(R.id.ipText)?.text =
            if (serverHost.isBlank()) "—" else "$serverHost · ws://$serverHost/ws/gateway ✎"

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
