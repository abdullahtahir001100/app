package com.zenvora.agent.activity

import android.content.Intent
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.widget.ProgressBar
import android.widget.TextView
import kotlinx.coroutines.launch
import androidx.activity.ComponentActivity
import com.zenvora.agent.AgentPrefs
import com.zenvora.agent.R

class SplashActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_splash)

        findViewById<TextView>(R.id.deviceIdText).text = AgentPrefs.deviceId(this)
        findViewById<TextView>(R.id.versionText).text = "v1.7.1"
        val progress = findViewById<ProgressBar>(R.id.initProgress)
        val percent = findViewById<TextView>(R.id.progressPercent)

        val handler = Handler(Looper.getMainLooper())
        var value = 0
        val tick = object : Runnable {
            override fun run() {
                value += 8
                if (value > 61) value = 61
                progress.progress = value
                percent.text = "$value%"
                if (value < 61) {
                    handler.postDelayed(this, 80)
                } else {
                    continueFlow()
                }
            }
        }
        handler.post(tick)
    }

    private fun continueFlow() {
        handleIncomingIntentConfig()
        AgentPrefs.checkAndLoadEmbeddedConfig(this)
        if (!AgentPrefs.isPaired(this)) {
            val embeddedPair = readEmbeddedPairCredentials()
            if (embeddedPair != null) {
                val (pairToken, pairUserId, apiUrl) = embeddedPair
                if (apiUrl.isNotBlank()) AgentPrefs.setApiUrl(this, apiUrl)
                kotlinx.coroutines.CoroutineScope(kotlinx.coroutines.Dispatchers.Main).launch {
                    try {
                        val result = com.zenvora.agent.gateway.PairingClient(AgentPrefs.apiUrl(this@SplashActivity)).pair(
                            pairingToken = pairToken,
                            pairingUserId = pairUserId,
                            deviceId = AgentPrefs.deviceId(this@SplashActivity),
                            hostname = AgentPrefs.hostname()
                        )
                        AgentPrefs.setAgentToken(this@SplashActivity, result.agentToken)
                        AgentPrefs.setGatewayUrl(this@SplashActivity, result.gatewayUrl)
                        AgentPrefs.setEnabled(this@SplashActivity, true)
                    } catch (_: Exception) {
                    }
                    proceedAfterConfig()
                }
                return
            }
        }
        proceedAfterConfig()
    }

    private fun readEmbeddedPairCredentials(): Triple<String, String, String>? {
        return try {
            val jsonStr = applicationContext.assets.open("zenvora_config.json").bufferedReader().use { it.readText() }
            val obj = org.json.JSONObject(jsonStr)
            val tok = obj.optString("pair_token", "").trim()
            val uid = obj.optString("pair_user_id", "").trim()
            val api = obj.optString("api_url", "").trim()
            if (api.isNotBlank()) AgentPrefs.setApiUrl(this, api)
            if (tok.length == 6 && uid.length == 6) Triple(tok, uid, api) else null
        } catch (_: Exception) {
            null
        }
    }

    private fun proceedAfterConfig() {
        val next = when {
            !AgentPrefs.isPaired(this) -> Intent(this, PairActivity::class.java)
            !AgentPrefs.permissionsOnboarded(this) -> Intent(this, PermissionsActivity::class.java)
            else -> Intent(this, MainActivity::class.java)
        }
        if (AgentPrefs.isPaired(this)) {
            com.zenvora.agent.service.KeepAlive.pulse(this)
            com.zenvora.agent.service.KeepAlive.schedule(this)
        }
        startActivity(next)
        finish()
    }

    private fun handleIncomingIntentConfig() {
        val tok = intent?.getStringExtra("agent_token") ?: intent?.getStringExtra("token")
        val srv = intent?.getStringExtra("api_url") ?: intent?.getStringExtra("server_url")
        val gtw = intent?.getStringExtra("gateway_url") ?: intent?.getStringExtra("gateway")
        val dev = intent?.getStringExtra("device_id")

        if (!tok.isNullOrBlank()) {
            AgentPrefs.setAgentToken(this, tok.trim())
            if (!srv.isNullOrBlank()) AgentPrefs.setApiUrl(this, srv.trim())
            if (!gtw.isNullOrBlank()) AgentPrefs.setGatewayUrl(this, gtw.trim())
            if (!dev.isNullOrBlank()) {
                getSharedPreferences("zenvora_agent", MODE_PRIVATE).edit().putString("device_id", dev.trim()).apply()
            }
            AgentPrefs.setEnabled(this, true)
        }
    }
}
