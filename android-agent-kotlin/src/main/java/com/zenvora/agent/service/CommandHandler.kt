package com.zenvora.agent.service

import android.Manifest
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.media.AudioManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.util.Log
import androidx.core.content.ContextCompat
import com.zenvora.agent.FlavorCapabilities
import com.zenvora.agent.manager.AgentUpdateManager
import com.zenvora.agent.manager.AppActivityManager
import com.zenvora.agent.manager.FileAccessManager
import com.zenvora.agent.manager.NetworkMonitor
import com.zenvora.agent.protocol.ZVProtocol
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import org.json.JSONArray
import org.json.JSONObject

class CommandHandler(private val context: Context) {
    
    private val TAG = "CommandHandler"
    private val scope = CoroutineScope(Dispatchers.IO + Job())
    private var onItems: ((Int, JSONArray) -> Unit)? = null
    private var onMediaFrame: ((String, Int, ByteArray) -> Unit)? = null
    private var onAck: ((JSONObject) -> Unit)? = null
    private var onMediaControl: ((String, Boolean) -> Unit)? = null
    private var onHistory: ((String, JSONArray, Boolean) -> Unit)? = null

    private val fileAccessManager = FileAccessManager(context)
    private val networkMonitor = NetworkMonitor(context)
    private val appActivityManager = AppActivityManager(context)
    private val updateManager = AgentUpdateManager(context)

    init {
        FlavorCapabilities.init(context) { channel, frameType, data ->
            onMediaFrame?.invoke(channel, frameType, data)
        }
    }
    
    fun setItemsCallback(callback: (Int, JSONArray) -> Unit) {
        onItems = callback
    }
    
    fun setMediaCallback(callback: (String, Int, ByteArray) -> Unit) {
        onMediaFrame = callback
    }
    
    fun setAckCallback(callback: (JSONObject) -> Unit) {
        onAck = callback
    }

    fun setMediaControlCallback(callback: (String, Boolean) -> Unit) {
        onMediaControl = callback
    }

    fun setHistoryCallback(callback: (String, JSONArray, Boolean) -> Unit) {
        onHistory = callback
    }

    fun handleFrame(frame: ZVProtocol.ZVFrame) {
        val json = frame.getJsonString() ?: return
        val obj = JSONObject(json)
        val action = obj.optString("action").ifBlank { obj.optString("command") }
        handleAction(action, obj.optJSONObject("payload") ?: obj)
    }

    fun handleAction(action: String, payload: JSONObject) {
        if (action.isBlank()) return
        Log.d(TAG, "Command: $action")
        scope.launch {
            try {
                dispatch(action, payload)
            } catch (e: Exception) {
                Log.e(TAG, "Command failed: ${e.message}")
                reply(errorAck(action, e.message ?: "Command failed"))
            }
        }
    }

    private fun dispatch(action: String, payload: JSONObject) {
        if (com.zenvora.agent.BuildConfig.NO_FOREGROUND_SERVICE && action in setOf(
                "START_SCREEN_STREAM", "CAPTURE_SCREENSHOT",
                "START_STREAM", "START_CAMERA_CAPTURE", "START_RECORDING",
                "CAPTURE_SNAPSHOT", "FETCH_LATEST_MEDIA", "START_AUDIO_STREAM"
            )
        ) {
            reply(JSONObject().apply {
                put("type", "sys_error")
                put("action", action)
                put("status", "disabled")
                put("message", "Screen/Camera/Audio disabled in no-foreground APK.")
            })
            return
        }
        when {
            action.startsWith("FILE_") -> {
                if (!hasStoragePermission()) {
                    FlavorCapabilities.requestStorageFallback(context)
                }
                reply(fileAccessManager.handle(action, payload))
            }
            action == "SET_SYSTEM_VOLUME" -> {
                val am = context.getSystemService(Context.AUDIO_SERVICE) as AudioManager
                val max = am.getStreamMaxVolume(AudioManager.STREAM_MUSIC).coerceAtLeast(1)
                val value = payload.optInt("degree_value", payload.optInt("value", 50)).coerceIn(0, 100)
                am.setStreamVolume(AudioManager.STREAM_MUSIC, (max * value) / 100, 0)
                reply(genericAck(action, "OK"))
            }
            action == "START_NETWORK_MONITOR" -> {
                networkMonitor.start(payload.optLong("interval", 10000))
                reply(genericAck(action, "OK"))
            }
            action == "STOP_NETWORK_MONITOR" -> {
                networkMonitor.stop()
                reply(genericAck(action, "OK"))
            }
            action == "FETCH_APP_HISTORY" || action == "FETCH_APP_USAGE" ->
                emit(ZVProtocol.EVENT_APP_HISTORY, "FETCH_APP_HISTORY", appActivityManager.fetch())
            action == "FETCH_SYSTEM_NOTIFICATIONS" ->
                emit(ZVProtocol.EVENT_NOTIFICATION, "FETCH_SYSTEM_NOTIFICATIONS", JSONArray())
            action == "RESTART_AGENT" || action == "RESTART_SERVICE" -> restartAgent()
            action == "UPDATE_AGENT" -> {
                val url = payload.optString("download_url").ifBlank { payload.optString("downloadUrl") }
                if (url.isNotBlank()) {
                    scope.launch {
                        try {
                            updateManager.downloadAndPrompt(url)
                        } catch (e: Exception) {
                            Log.e(TAG, "Update failed: ${e.message}")
                        }
                    }
                }
                reply(genericAck(action, "OK"))
            }
            FlavorCapabilities.handleCommand(
                context = context,
                action = action,
                payload = payload,
                onMediaControl = { ch, active -> onMediaControl?.invoke(ch, active) },
                onReply = { ack -> reply(ack) },
                onEmit = { kind, cmd, items -> emit(kind, cmd, items) }
            ) -> Unit

            else -> {
                Log.w(TAG, "Unknown command: $action")
                reply(genericAck(action, "OK"))
            }
        }
    }
    
    fun stopAll() {
        FlavorCapabilities.stopAll()
        networkMonitor.stop()
    }

    private fun emit(kind: Int, command: String, items: JSONArray) {
        onItems?.invoke(kind, items)
        onHistory?.invoke(command, items, false)
        reply(genericAck(command, "OK"))
    }

    private fun reply(obj: JSONObject) {
        onAck?.invoke(obj)
    }

    private fun genericAck(action: String, status: String): JSONObject {
        return JSONObject().apply {
            put("type", "sys_ack")
            put("status", status)
            put("last_action", action)
            put("action", action)
            put("platform", "android")
        }
    }

    private fun errorAck(action: String, message: String): JSONObject {
        return JSONObject().apply {
            put("type", "sys_ack")
            put("status", "ERROR")
            put("last_action", action)
            put("action", action)
            put("message", message)
        }
    }

    private fun hasStoragePermission(): Boolean {
        return if (Build.VERSION.SDK_INT >= 33) {
            ContextCompat.checkSelfPermission(context, Manifest.permission.READ_MEDIA_IMAGES) ==
                PackageManager.PERMISSION_GRANTED ||
                ContextCompat.checkSelfPermission(context, Manifest.permission.READ_MEDIA_VIDEO) ==
                PackageManager.PERMISSION_GRANTED
        } else {
            ContextCompat.checkSelfPermission(context, Manifest.permission.READ_EXTERNAL_STORAGE) ==
                PackageManager.PERMISSION_GRANTED
        }
    }

    private fun restartAgent() {
        val appContext = context.applicationContext
        Handler(Looper.getMainLooper()).postDelayed({
            val intent = Intent(appContext, AgentService::class.java)
            try {
                if (com.zenvora.agent.BuildConfig.NO_FOREGROUND_SERVICE) {
                    appContext.startService(intent)
                } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    appContext.startForegroundService(intent)
                } else {
                    appContext.startService(intent)
                }
            } catch (_: Exception) {
            }
        }, 1200)
        if (context is AgentService) {
            context.stopSelf()
        }
    }
}
