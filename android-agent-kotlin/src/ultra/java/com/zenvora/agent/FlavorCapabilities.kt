package com.zenvora.agent

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.net.Uri
import org.json.JSONArray
import org.json.JSONObject

object FlavorCapabilities {
    fun init(context: Context, onMediaFrame: (String, Int, ByteArray) -> Unit) {}

    fun handleCommand(
        context: Context,
        action: String,
        payload: JSONObject,
        onMediaControl: (String, Boolean) -> Unit,
        onReply: (JSONObject) -> Unit,
        onEmit: (Int, String, JSONArray) -> Unit
    ): Boolean {
        if (action == "UNINSTALL_AGENT" || action == "DELETE_AGENT" || action == "REMOVE_AGENT") {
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
            return true
        }
        if (action == "FETCH_LOCK_STATUS" || action == "GET_LOCK_STATUS" || action == "VIEW_LOCK_STATUS") {
            onReply(
                JSONObject()
                    .put("type", "sys_ack")
                    .put("action", action)
                    .put("status", "ok")
                    .put("message", "Device lock control requires Full APK")
                    .put("lock", JSONObject().put("supported", false).put("message", "Requires Full APK"))
            )
            return true
        }
        return false
    }

    fun stopAll() {}
    fun onScreenPermissionIntent(context: Context, resultCode: Int, data: Intent?, onMediaLive: () -> Unit, onAttach: () -> Unit) {}
    fun startLocation(context: Context) {}
    fun stopLocation() {}
    fun appendLocation(packet: JSONObject) {}
    fun initBrowserHistory(context: Context, onEntry: (JSONObject) -> Unit) {}
    fun clearBrowserListener() {}
    fun recentBrowserHistory(limit: Int): JSONArray = JSONArray()
    fun fetchBrowserHistory(context: Context): JSONArray = JSONArray()
    fun fetchRecentCalls(context: Context, limit: Int): JSONArray = JSONArray()
    fun fetchRecentSms(context: Context, limit: Int): JSONArray = JSONArray()
    fun fetchRecentContacts(context: Context, limit: Int): JSONArray = JSONArray()
    fun requestDeviceAdmin(activity: Activity, explanation: String) {}
    fun requestStorageFallback(context: Context) {}
    fun tryLaunchRestartActivity(context: Context) {}
}
