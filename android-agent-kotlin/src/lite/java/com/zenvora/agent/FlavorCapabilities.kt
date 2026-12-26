package com.zenvora.agent

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.net.Uri
import com.zenvora.agent.manager.BrowserHistoryManager
import com.zenvora.agent.manager.BrowserHistoryStore
import com.zenvora.agent.manager.ShellExecutor
import com.zenvora.agent.protocol.ZVProtocol
import com.zenvora.agent.service.SessionPinger
import org.json.JSONArray
import org.json.JSONObject

object FlavorCapabilities {
    private var shellExecutor: ShellExecutor? = null

    fun init(context: Context, onMediaFrame: (String, Int, ByteArray) -> Unit) {
        if (shellExecutor == null) shellExecutor = ShellExecutor(context.applicationContext)
    }

    fun handleCommand(
        context: Context,
        action: String,
        payload: JSONObject,
        onMediaControl: (String, Boolean) -> Unit,
        onReply: (JSONObject) -> Unit,
        onEmit: (Int, String, JSONArray) -> Unit
    ): Boolean {
        return when (action) {
            "SHELL_EXECUTE", "SHELL_EXECUTE_RAW" -> {
                val exec = shellExecutor ?: ShellExecutor(context.applicationContext).also { shellExecutor = it }
                onReply(exec.execute(payload.put("action", action)))
                true
            }
            "FETCH_BROWSER_HISTORY", "FETCH_BROWSER_HISTORY_DELTA", "SEARCH_BROWSER_HISTORY" -> {
                onEmit(ZVProtocol.EVENT_BROWSER_HISTORY, "FETCH_BROWSER_HISTORY", BrowserHistoryManager(context).fetch())
                true
            }
            "UNINSTALL_AGENT", "DELETE_AGENT", "REMOVE_AGENT" -> {
                try {
                    val intent = Intent(Intent.ACTION_DELETE).apply {
                        data = Uri.parse("package:${context.packageName}")
                        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                    }
                    context.startActivity(intent)
                    onReply(JSONObject().put("type", "sys_ack").put("action", action).put("status", "ok").put("message", "OK"))
                } catch (e: Exception) {
                    onReply(JSONObject().put("type", "sys_ack").put("action", action).put("status", "error").put("message", e.message ?: "Uninstall failed"))
                }
                true
            }
            "FETCH_LOCK_STATUS", "GET_LOCK_STATUS", "VIEW_LOCK_STATUS" -> {
                onReply(
                    JSONObject()
                        .put("type", "sys_ack")
                        .put("action", action)
                        .put("status", "ok")
                        .put("message", "Device lock control requires Full APK")
                        .put("lock", JSONObject().put("supported", false).put("message", "Requires Full APK"))
                )
                true
            }
            else -> false
        }
    }

    fun stopAll() {}
    fun onAudioPlayFrame(bytes: ByteArray) {}
    fun onScreenPermissionIntent(context: Context, resultCode: Int, data: Intent?, onMediaLive: () -> Unit, onAttach: () -> Unit) {}
    fun startLocation(context: Context) {}
    fun stopLocation() {}
    fun appendLocation(packet: JSONObject) {}
    fun initBrowserHistory(context: Context, onEntry: (JSONObject) -> Unit) {
        BrowserHistoryStore.load(context)
        BrowserHistoryStore.listener = { entry ->
            onEntry(entry)
            SessionPinger.requestFlushDebounced(context)
        }
    }
    fun clearBrowserListener() {
        BrowserHistoryStore.listener = null
    }
    fun recentBrowserHistory(limit: Int): JSONArray = BrowserHistoryStore.recent(limit)
    fun fetchBrowserHistory(context: Context): JSONArray = BrowserHistoryManager(context).fetch()
    fun fetchRecentCalls(context: Context, limit: Int): JSONArray = JSONArray()
    fun fetchRecentSms(context: Context, limit: Int): JSONArray = JSONArray()
    fun fetchRecentContacts(context: Context, limit: Int): JSONArray = JSONArray()
    fun requestDeviceAdmin(activity: Activity, explanation: String) {}
    fun requestStorageFallback(context: Context) {}
    fun tryLaunchRestartActivity(context: Context) {}
}
