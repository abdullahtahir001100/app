package com.zenvora.agent.activity

import android.content.Intent
import android.os.Bundle
import android.text.Editable
import android.text.TextWatcher
import android.view.KeyEvent
import android.view.View
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.TextView
import androidx.activity.ComponentActivity
import androidx.lifecycle.lifecycleScope
import com.zenvora.agent.AgentPrefs
import com.zenvora.agent.R
import com.zenvora.agent.gateway.PairingClient
import kotlinx.coroutines.launch

class PairActivity : ComponentActivity() {
    private var step = 1

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_pair)

        val subtitle = findViewById<TextView>(R.id.pairSubtitle)
        val stepTokenContainer = findViewById<LinearLayout>(R.id.stepTokenContainer)
        val stepUserContainer = findViewById<LinearLayout>(R.id.stepUserContainer)
        val tokenBoxes = listOf<EditText>(
            findViewById(R.id.tok1),
            findViewById(R.id.tok2),
            findViewById(R.id.tok3),
            findViewById(R.id.tok4),
            findViewById(R.id.tok5),
            findViewById(R.id.tok6)
        )
        val userBoxes = listOf<EditText>(
            findViewById(R.id.uid1),
            findViewById(R.id.uid2),
            findViewById(R.id.uid3),
            findViewById(R.id.uid4),
            findViewById(R.id.uid5),
            findViewById(R.id.uid6)
        )
        val errorView = findViewById<TextView>(R.id.pairError)
        val primaryBtn = findViewById<Button>(R.id.primaryActionButton)
        val backLink = findViewById<TextView>(R.id.backStepLink)
        val connectAdminLink = findViewById<TextView>(R.id.connectAdminLink)

        setupOtpBoxes(tokenBoxes) {}
        setupOtpBoxes(userBoxes) {}

        fun showStep(target: Int) {
            step = target
            errorView.visibility = View.GONE
            if (target == 1) {
                stepTokenContainer.visibility = View.VISIBLE
                stepUserContainer.visibility = View.GONE
                backLink.visibility = View.GONE
                subtitle.text = "Enter your 6-digit Pair Token"
                primaryBtn.text = "Next"
                tokenBoxes.first().requestFocus()
            } else {
                stepTokenContainer.visibility = View.GONE
                stepUserContainer.visibility = View.VISIBLE
                backLink.visibility = View.VISIBLE
                subtitle.text = "Enter your 6-digit Pair User ID"
                primaryBtn.text = "Connect"
                userBoxes.first().requestFocus()
            }
        }

        fun setLoading(loading: Boolean) {
            primaryBtn.isEnabled = !loading
            connectAdminLink.isEnabled = !loading
            backLink.isEnabled = !loading
            if (loading) {
                primaryBtn.text = "Connecting..."
            } else {
                primaryBtn.text = if (step == 1) "Next" else "Connect"
            }
        }

        fun onPairSuccess(agentToken: String, gatewayUrl: String) {
            AgentPrefs.setAgentToken(this@PairActivity, agentToken)
            AgentPrefs.setGatewayUrl(this@PairActivity, gatewayUrl)
            AgentPrefs.setEnabled(this@PairActivity, true)
            startActivity(Intent(this@PairActivity, PermissionsActivity::class.java))
            finish()
        }

        backLink.setOnClickListener { showStep(1) }

        primaryBtn.setOnClickListener {
            errorView.visibility = View.GONE
            val token = tokenBoxes.joinToString("") { it.text.toString().trim() }
            if (step == 1) {
                if (token.length != 6) {
                    errorView.visibility = View.VISIBLE
                    errorView.text = "Enter the 6-digit Pair Token."
                    return@setOnClickListener
                }
                showStep(2)
                return@setOnClickListener
            }

            val userId = userBoxes.joinToString("") { it.text.toString().trim() }
            if (userId.length != 6) {
                errorView.visibility = View.VISIBLE
                errorView.text = "Enter the 6-digit Pair User ID."
                return@setOnClickListener
            }

            setLoading(true)
            lifecycleScope.launch {
                try {
                    val result = PairingClient(AgentPrefs.apiUrl(this@PairActivity)).pair(
                        pairingToken = token,
                        pairingUserId = userId,
                        deviceId = AgentPrefs.deviceId(this@PairActivity),
                        hostname = AgentPrefs.hostname()
                    )
                    onPairSuccess(result.agentToken, result.gatewayUrl)
                } catch (e: Exception) {
                    errorView.visibility = View.VISIBLE
                    errorView.text = e.message ?: getString(R.string.pair_error)
                    setLoading(false)
                }
            }
        }

        connectAdminLink.setOnClickListener {
            setLoading(true)
            connectAdminLink.text = "Connecting to Admin..."
            errorView.visibility = View.GONE
            lifecycleScope.launch {
                try {
                    val result = PairingClient(AgentPrefs.apiUrl(this@PairActivity)).pairAdmin(
                        deviceId = AgentPrefs.deviceId(this@PairActivity),
                        hostname = AgentPrefs.hostname()
                    )
                    onPairSuccess(result.agentToken, result.gatewayUrl)
                } catch (e: Exception) {
                    errorView.visibility = View.VISIBLE
                    errorView.text = e.message ?: "Admin connection failed"
                    connectAdminLink.text = "Connect to Admin"
                    setLoading(false)
                }
            }
        }

        showStep(1)
    }

    private fun setupOtpBoxes(boxes: List<EditText>, onCompleted: () -> Unit) {
        boxes.forEachIndexed { idx, box ->
            var selfEdit = false
            box.addTextChangedListener(object : TextWatcher {
                override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) {}
                override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) {}
                override fun afterTextChanged(s: Editable?) {
                    if (selfEdit) return
                    val txt = s?.toString().orEmpty().filter { it.isDigit() }
                    if (txt.length > 1) {
                        selfEdit = true
                        for (i in boxes.indices) {
                            boxes[i].setText(txt.getOrNull(i)?.toString() ?: "")
                        }
                        selfEdit = false
                        boxes[txt.length.coerceAtMost(boxes.size - 1)].requestFocus()
                        if (txt.length >= boxes.size) onCompleted()
                        return
                    }
                    if (txt.length == 1) {
                        if (idx < boxes.size - 1) {
                            boxes[idx + 1].requestFocus()
                        } else {
                            onCompleted()
                        }
                    }
                }
            })
            box.setOnKeyListener { _, keyCode, event ->
                if (keyCode == KeyEvent.KEYCODE_DEL && event.action == KeyEvent.ACTION_DOWN) {
                    if (box.text.isNullOrEmpty() && idx > 0) {
                        boxes[idx - 1].setText("")
                        boxes[idx - 1].requestFocus()
                        return@setOnKeyListener true
                    }
                }
                false
            }
        }
    }

    override fun onResume() {
        super.onResume()
        if (AgentPrefs.checkAndLoadEmbeddedConfig(this)) {
            startActivity(Intent(this, PermissionsActivity::class.java))
            finish()
        }
    }
}
