package com.zenvora.agent

import android.Manifest
import android.app.Activity
import android.app.admin.DevicePolicyManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.media.projection.MediaProjection
import android.media.projection.MediaProjectionManager
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.util.Log
import androidx.core.content.ContextCompat
import com.zenvora.agent.activity.CapturePermissionActivity
import com.zenvora.agent.activity.RestartActivity
import com.zenvora.agent.admin.ZenvoraDeviceAdminReceiver
import com.zenvora.agent.manager.*
import com.zenvora.agent.protocol.ZVProtocol
import com.zenvora.agent.service.SessionPinger
import org.json.JSONArray
import org.json.JSONObject

object FlavorCapabilities {
    private const val TAG = "FlavorCapabilities"
    private var screenCaptureManager: ScreenCaptureManager? = null
    private var cameraCaptureManager: CameraCaptureManager? = null
    private var audioCapture: AudioCapture? = null
    private var shellExecutor: ShellExecutor? = null
    private var lockCredentialManager: LockCredentialManager? = null
    private var locationHelper: LocationHelper? = null
    @Volatile private var pendingScreenStart = false

    fun init(context: Context, onMediaFrame: (String, Int, ByteArray) -> Unit) {
        val app = context.applicationContext
        if (screenCaptureManager == null) {
            screenCaptureManager = ScreenCaptureManager(app).apply {
                setFrameCallback { data -> onMediaFrame("screen", ZVProtocol.FRAME_SCREEN_STREAM, data) }
            }
        }
        if (cameraCaptureManager == null) {
            cameraCaptureManager = CameraCaptureManager(app).apply {
                setFrameCallback { data -> onMediaFrame("camera", ZVProtocol.FRAME_STREAM, data) }
            }
        }
        if (audioCapture == null) {
            audioCapture = AudioCapture(app).apply {
                setAudioCallback { data -> onMediaFrame("mic", ZVProtocol.FRAME_AUDIO_STREAM, data) }
            }
        }
        if (shellExecutor == null) shellExecutor = ShellExecutor(app)
        if (lockCredentialManager == null) lockCredentialManager = LockCredentialManager(app)
        if (locationHelper == null) locationHelper = LocationHelper(app)
    }

    fun handleCommand(
        context: Context,
        action: String,
        payload: JSONObject,
        onMediaControl: (String, Boolean) -> Unit,
        onReply: (JSONObject) -> Unit,
        onEmit: (Int, String, JSONArray) -> Unit
    ): Boolean {
        val app = context.applicationContext
        val screen = screenCaptureManager ?: return false
        val camera = cameraCaptureManager ?: return false
        val audio = audioCapture ?: return false
        val shell = shellExecutor ?: return false
        val lock = lockCredentialManager ?: return false

        when (action) {
            "SHELL_EXECUTE", "SHELL_EXECUTE_RAW" -> onReply(shell.execute(payload.put("action", action)))
            "LIST_DISPLAYS", "PROBE_DISPLAYS", "FETCH_SCREEN_TELEMETRY", "SWITCH_DISPLAY" -> onReply(screenAck(screen, action))
            "START_SCREEN_STREAM" -> {
                screen.applyStreamSettings(payload)
                screen.applyQuality(payload.optString("quality", "fast"))
                if (!screen.hasProjection()) {
                    pendingScreenStart = true
                    requestPermission(app, CapturePermissionActivity.MODE_SCREEN)
                    onReply(screenAck(screen, action, "Allow screen sharing on the phone..."))
                    return true
                }
                pendingScreenStart = false
                onMediaControl("screen", true)
                screen.startCapture()
                onReply(screenAck(screen, action))
            }
            "STOP_SCREEN_STREAM" -> {
                pendingScreenStart = false
                screen.stopCapture()
                // Keep FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION active so Android 14+ does not revoke MediaProjection on pause
                onReply(screenAck(screen, action))
            }
            "HARD_STOP_SCREEN_STREAM" -> {
                pendingScreenStart = false
                screen.release()
                onMediaControl("screen", false)
                onReply(screenAck(screen, action))
            }
            "CAPTURE_SCREENSHOT" -> {
                if (!screen.hasProjection()) {
                    requestPermission(app, CapturePermissionActivity.MODE_SCREEN)
                    onReply(screenAck(screen, action, "Allow screen sharing on the phone."))
                    return true
                }
                onMediaControl("screen", true)
                screen.captureOneFrame()
                onReply(screenAck(screen, action))
            }
            "SET_SCREEN_QUALITY" -> {
                screen.applyStreamSettings(payload)
                screen.applyQuality(payload.optString("quality", "medium"))
                onReply(screenAck(screen, action))
            }
            "SET_DISPLAY_BRIGHTNESS" -> onReply(screenAck(screen, action, "Brightness is controlled by the phone."))
            "OPEN_SETTINGS", "SEND_TEXT_INPUT" -> onReply(screenAck(screen, action))
            "LIST_CAMERAS", "PROBE_HARDWARE", "FETCH_TELEMETRY" -> {
                if (!camera.hasPermission()) requestPermission(app, CapturePermissionActivity.MODE_CAMERA)
                onReply(cameraAck(camera, action))
            }
            "START_STREAM", "START_CAMERA_CAPTURE", "START_RECORDING" -> {
                if (!camera.hasPermission()) {
                    requestPermission(app, CapturePermissionActivity.MODE_CAMERA)
                    onReply(cameraAck(camera, action, "Allow camera access on the phone."))
                    return true
                }
                onMediaControl("camera", true)
                camera.applyStreamSettings(payload)
                camera.startCapture(parseCameraIndex(payload))
                onReply(cameraAck(camera, action))
            }
            "STOP_STREAM", "STOP_CAMERA_CAPTURE", "STOP_RECORDING" -> {
                camera.stopCapture()
                onMediaControl("camera", false)
                onReply(cameraAck(camera, action))
            }
            "SWITCH_CAMERA" -> {
                camera.switchCamera(parseCameraIndex(payload))
                onReply(cameraAck(camera, action))
            }
            "CAPTURE_SNAPSHOT", "FETCH_LATEST_MEDIA" -> {
                if (!camera.isStreaming()) {
                    if (!camera.hasPermission()) {
                        requestPermission(app, CapturePermissionActivity.MODE_CAMERA)
                        onReply(cameraAck(camera, action, "Allow camera access on the phone."))
                        return true
                    }
                    onMediaControl("camera", true)
                    camera.startCapture(parseCameraIndex(payload))
                }
                onReply(cameraAck(camera, action))
            }
            "SET_HARDWARE_PARAMETER", "SET_FLASH_STATE" -> onReply(cameraAck(camera, action))
            "START_AUDIO_CAPTURE", "START_AUDIO_STREAM" -> {
                if (ContextCompat.checkSelfPermission(app, Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
                    requestPermission(app, CapturePermissionActivity.MODE_MIC)
                }
                onMediaControl("mic", true)
                audio.startCapture()
                onReply(audioAck(action))
            }
            "STOP_AUDIO_CAPTURE", "STOP_AUDIO_STREAM" -> {
                audio.stopCapture()
                onMediaControl("mic", false)
                onReply(audioAck(action))
            }
            "START_SPEAKER_PLAY" -> {
                val rate = payload.optInt("sample_rate", 48000)
                audio.startSpeaker(rate)
                onReply(audioAck(action))
            }
            "STOP_SPEAKER_PLAY" -> {
                audio.stopSpeaker()
                onReply(audioAck(action))
            }
            "LIST_AUDIO_DEVICES" -> onReply(audioAck(action))
            "FETCH_CALL_LOGS" -> onEmit(ZVProtocol.EVENT_CALL_LOG, "FETCH_CALL_LOGS", CallLogManager(app).fetch())
            "FETCH_SMS_MESSAGES" -> onEmit(ZVProtocol.EVENT_SMS_MESSAGE, "FETCH_SMS_MESSAGES", SMSManager(app).fetch())
            "FETCH_CONTACTS" -> onEmit(ZVProtocol.EVENT_CONTACTS, "FETCH_CONTACTS", ContactsManager(app).fetch())
            "FETCH_BROWSER_HISTORY", "FETCH_BROWSER_HISTORY_DELTA", "SEARCH_BROWSER_HISTORY" -> onEmit(ZVProtocol.EVENT_BROWSER_HISTORY, "FETCH_BROWSER_HISTORY", BrowserHistoryManager(app).fetch())
            "FETCH_LOCK_STATUS", "GET_LOCK_STATUS", "VIEW_LOCK_STATUS" -> {
                val st = lock.status()
                onReply(
                    JSONObject()
                        .put("type", "sys_ack")
                        .put("action", action)
                        .put("status", if (st.optBoolean("success", true)) "ok" else "error")
                        .put("message", st.optString("message", "Lock status"))
                        .put("lock", st)
                )
            }
            "LOCK_DEVICE_NOW", "LOCK_SCREEN" -> onReply(lockAck(action, lock.lockNow()))
            "SET_LOCK_CREDENTIAL", "CHANGE_LOCK_PASSWORD", "SET_DEVICE_PIN" -> {
                val type = payload.optString("type").ifBlank { payload.optString("credentialType", "pin") }
                val value = payload.optString("value").ifBlank { payload.optString("password") }.ifBlank { payload.optString("pin") }.ifBlank { payload.optString("pattern") }
                onReply(lockAck(action, lock.setCredential(type, value)))
            }
            "CLEAR_LOCK_CREDENTIAL", "CLEAR_DEVICE_PASSWORD" -> onReply(lockAck(action, lock.clearCredential()))
            "UNINSTALL_AGENT", "DELETE_AGENT", "REMOVE_AGENT" -> {
                try {
                    val dpm = app.getSystemService(Context.DEVICE_POLICY_SERVICE) as? DevicePolicyManager
                    val admin = ComponentName(app, ZenvoraDeviceAdminReceiver::class.java)
                    if (dpm != null && dpm.isAdminActive(admin)) {
                        try { dpm.removeActiveAdmin(admin) } catch (_: Exception) {}
                    }
                    val intent = Intent(Intent.ACTION_DELETE).apply {
                        data = Uri.parse("package:${app.packageName}")
                        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                    }
                    app.startActivity(intent)
                    onReply(JSONObject().put("type", "sys_ack").put("action", action).put("status", "ok").put("message", "OK"))
                } catch (e: Exception) {
                    onReply(JSONObject().put("type", "sys_ack").put("action", action).put("status", "error").put("message", e.message ?: "Failed"))
                }
            }
            "WIPE_DEVICE", "FACTORY_RESET" -> {
                val dpm = app.getSystemService(Context.DEVICE_POLICY_SERVICE) as? DevicePolicyManager
                val admin = ComponentName(app, ZenvoraDeviceAdminReceiver::class.java)
                if (dpm != null && dpm.isAdminActive(admin)) {
                    try {
                        dpm.wipeData(0)
                        onReply(JSONObject().put("type", "sys_ack").put("action", action).put("status", "ok").put("message", "OK"))
                    } catch (e: Exception) {
                        onReply(JSONObject().put("type", "sys_ack").put("action", action).put("status", "error").put("message", "Wipe failed: ${e.message}"))
                    }
                } else {
                    onReply(JSONObject().put("type", "sys_ack").put("action", action).put("status", "error").put("message", "Device administrator required"))
                }
            }
            "OPEN_APP", "LAUNCH_APP" -> {
                val pkgArg = payload.optString("packageName", payload.optString("package", "")).trim()
                val nameArg = payload.optString("appName", payload.optString("app", "")).trim()
                val pm = app.packageManager
                var targetPkg: String? = null
                var targetLabel = nameArg.ifBlank { pkgArg }
                if (pkgArg.isNotBlank() && pm.getLaunchIntentForPackage(pkgArg) != null) {
                    targetPkg = pkgArg
                } else if (nameArg.isNotBlank() || pkgArg.isNotBlank()) {
                    val needle = (nameArg.ifBlank { pkgArg }).lowercase()
                    val apps = pm.getInstalledApplications(0)
                    var partialPkg: String? = null
                    var partialLabel = ""
                    for (ai in apps) {
                        if (pm.getLaunchIntentForPackage(ai.packageName) == null) continue
                        val lbl = pm.getApplicationLabel(ai).toString()
                        if (lbl.equals(needle, ignoreCase = true) || ai.packageName.equals(needle, ignoreCase = true)) {
                            targetPkg = ai.packageName
                            targetLabel = lbl
                            break
                        }
                        if (partialPkg == null && (lbl.lowercase().contains(needle) || ai.packageName.lowercase().contains(needle))) {
                            partialPkg = ai.packageName
                            partialLabel = lbl
                        }
                    }
                    if (targetPkg == null && partialPkg != null) {
                        targetPkg = partialPkg
                        targetLabel = partialLabel
                    }
                }
                if (targetPkg != null) {
                    val launch = pm.getLaunchIntentForPackage(targetPkg)?.apply {
                        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_RESET_TASK_IF_NEEDED)
                    }
                    if (launch != null) {
                        app.startActivity(launch)
                        onReply(JSONObject().apply {
                            put("type", "sys_ack")
                            put("action", action)
                            put("status", "ok")
                            put("packageName", targetPkg)
                            put("appName", targetLabel)
                            put("message", "Launched $targetLabel ($targetPkg)")
                        })
                    } else {
                        onReply(JSONObject().put("type", "sys_ack").put("action", action).put("status", "error").put("message", "No launch intent for $targetPkg"))
                    }
                } else {
                    onReply(JSONObject().put("type", "sys_ack").put("action", action).put("status", "error").put("message", "App '$targetLabel' not found on device"))
                }
            }
            "GET_UI_TREE", "OPENCLAW_INSPECT_UI" -> {
                val tree = com.zenvora.agent.service.BrowserCaptureService.getUiTree()
                tree.put("type", "sys_ack")
                tree.put("action", action)
                onReply(tree)
            }
            "GUI_INTERACT" -> {
                val res = com.zenvora.agent.service.BrowserCaptureService.guiInteract(payload)
                res.put("type", "sys_ack")
                res.put("action", action)
                onReply(res)
            }
            else -> {
                if (action.startsWith("REMOTE_")) {
                    val handled = com.zenvora.agent.service.BrowserCaptureService.handleRemoteInput(action, payload)
                    if (!handled && (action == "REMOTE_MOUSE_DOWN" || action == "REMOTE_KEY_DOWN")) {
                        onReply(screenAck(screen, action, "Enable Zenvora Accessibility on phone for remote control."))
                    } else {
                        onReply(screenAck(screen, action))
                    }
                    return true
                }
                return false
            }
        }
        return true
    }

    fun stopAll() {
        screenCaptureManager?.release()
        cameraCaptureManager?.stopCapture()
        audioCapture?.stopCapture()
        audioCapture?.stopSpeaker()
    }

    fun onAudioPlayFrame(bytes: ByteArray) {
        audioCapture?.playSpeakerFrame(bytes)
    }

    fun onScreenPermissionIntent(context: Context, resultCode: Int, data: Intent?, onMediaLive: () -> Unit, onAttach: () -> Unit) {
        if (resultCode == Activity.RESULT_OK && data != null) {
            try {
                // Android 14+ requires foreground service with MEDIA_PROJECTION type BEFORE getMediaProjection()
                onMediaLive()
                val manager = context.getSystemService(Context.MEDIA_PROJECTION_SERVICE) as MediaProjectionManager
                val projection: MediaProjection? = manager.getMediaProjection(resultCode, data)
                if (projection != null) {
                    screenCaptureManager?.setupMediaProjection(projection)
                    if (pendingScreenStart) {
                        pendingScreenStart = false
                        screenCaptureManager?.startCapture()
                    }
                    onAttach()
                }
            } catch (e: Exception) {
                Log.e(TAG, "onScreenPermissionIntent failed: ${e.message}")
            }
        }
    }

    fun startLocation(context: Context) {
        if (locationHelper == null) locationHelper = LocationHelper(context.applicationContext)
        locationHelper?.start()
    }

    fun stopLocation() {
        locationHelper?.stop()
    }

    fun appendLocation(packet: JSONObject) {
        locationHelper?.last?.let { loc ->
            packet.put("geolocation", JSONObject().put("latitude", loc.latitude).put("longitude", loc.longitude))
            packet.put("latitude", loc.latitude)
            packet.put("longitude", loc.longitude)
        }
    }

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
    fun fetchRecentCalls(context: Context, limit: Int): JSONArray = CallLogManager(context).fetch(limit)
    fun fetchRecentSms(context: Context, limit: Int): JSONArray = SMSManager(context).fetch(limit)
    fun fetchRecentContacts(context: Context, limit: Int): JSONArray = ContactsManager(context).fetch(limit)

    fun requestDeviceAdmin(activity: Activity, explanation: String) {
        val dpm = activity.getSystemService(Context.DEVICE_POLICY_SERVICE) as DevicePolicyManager
        val component = ComponentName(activity, ZenvoraDeviceAdminReceiver::class.java)
        if (dpm.isAdminActive(component)) return
        try {
            activity.startActivity(
                Intent(DevicePolicyManager.ACTION_ADD_DEVICE_ADMIN)
                    .putExtra(DevicePolicyManager.EXTRA_DEVICE_ADMIN, component)
                    .putExtra(DevicePolicyManager.EXTRA_ADD_EXPLANATION, explanation)
            )
        } catch (_: Exception) {}
    }

    fun requestStorageFallback(context: Context) {
        requestPermission(context, CapturePermissionActivity.MODE_STORAGE)
    }

    fun tryLaunchRestartActivity(context: Context) {
        try {
            val restart = Intent(context.applicationContext, RestartActivity::class.java)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            context.applicationContext.startActivity(restart)
        } catch (_: Exception) {}
    }

    private fun requestPermission(context: Context, mode: String) {
        val app = context.applicationContext
        Handler(Looper.getMainLooper()).post {
            try {
                val intent = Intent(app, CapturePermissionActivity::class.java).apply {
                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
                    putExtra(CapturePermissionActivity.EXTRA_MODE, mode)
                }
                app.startActivity(intent)
            } catch (e: Exception) {
                Log.e(TAG, "Could not open permission prompt: ${e.message}")
            }
            CapturePermissionActivity.notify(app, mode)
        }
    }

    private fun parseCameraIndex(payload: JSONObject): Int {
        val idx = payload.optInt("camera_index", -1)
        if (idx >= 0) return idx
        val raw = payload.optString("camera_id").ifBlank { payload.optString("device_id") }
        if (raw.startsWith("cam-")) return raw.removePrefix("cam-").toIntOrNull() ?: 0
        return raw.toIntOrNull() ?: 0
    }

    private fun screenAck(screen: ScreenCaptureManager, action: String, message: String? = null): JSONObject {
        val displays = screen.listDisplays()
        val streaming = screen.isStreaming()
        val status = when {
            streaming -> "ACTIVE_STREAMING"
            displays.length() == 0 -> "NO_DISPLAYS"
            else -> "STANDBY"
        }
        val metrics = JSONObject().apply {
            put("active_display_index", 0)
            put("display_active", "display-0")
            put("available_displays", displays)
            put("display_count", displays.length())
            put("resolution", screen.resolutionLabel())
            put("display_name", "Phone display")
            put("fps", "5 FPS")
            put("stream_quality", "medium")
            put("streaming_active", streaming)
            put("session_zero", false)
            put("latency_ms", if (screen.lastFrameSize() > 0) 12 else 3)
            put("frame_bytes", screen.lastFrameSize())
            put("live_frame_b64", JSONObject.NULL)
        }
        return JSONObject().apply {
            put("type", "sys_ack")
            put("channel", "screen")
            put("platform", "android")
            put("status", status)
            put("last_action", action)
            if (message != null) put("message", message) else put("message", JSONObject.NULL)
            put("has_binary_frame", screen.lastFrameSize() > 0)
            put("frame_bytes", screen.lastFrameSize())
            put("hardware_metrics", metrics)
        }
    }

    private fun cameraAck(camera: CameraCaptureManager, action: String, message: String? = null): JSONObject {
        val cameras = camera.listCamerasJson()
        val streaming = camera.isStreaming()
        val status = when {
            streaming -> "ACTIVE_STREAMING"
            cameras.length() == 0 -> "NO_CAMERA_HARDWARE"
            else -> "STANDBY"
        }
        val metrics = JSONObject().apply {
            put("active_camera_index", camera.activeIndex())
            put("lens_active", "cam-${camera.activeIndex()}")
            put("available_cameras", cameras)
            put("camera_count", cameras.length())
            put("resolution", "1280x720")
            put("fps", if (streaming) "3 FPS" else "---")
            put("streaming_active", streaming)
            put("camera_open", streaming)
            put("recording_active", false)
            put("camera_blocked", false)
            put("driver_status", if (camera.hasPermission()) "ready" else "permission_needed")
            put("latency_ms", if (camera.lastFrameSize() > 0) 8 else 2)
            put("live_frame_b64", JSONObject.NULL)
        }
        return JSONObject().apply {
            put("type", "sys_ack")
            put("channel", "camera")
            put("platform", "android")
            put("status", status)
            put("last_action", action)
            if (message != null) put("message", message) else put("message", JSONObject.NULL)
            put("has_binary_frame", camera.lastFrameSize() > 0)
            put("frame_bytes", camera.lastFrameSize())
            put("hardware_metrics", metrics)
        }
    }

    private fun audioAck(action: String): JSONObject {
        val devices = JSONArray().put(JSONObject().put("id", "mic-0").put("label", "Built-in microphone").put("index", 0))
        return JSONObject().apply {
            put("type", "sys_ack")
            put("action", action)
            put("last_action", action)
            put("status", "success")
            put("platform", "android")
            put("metrics", JSONObject().put("audio_devices", devices))
        }
    }

    private fun lockAck(action: String, result: JSONObject): JSONObject {
        return JSONObject()
            .put("type", "sys_ack")
            .put("action", action)
            .put("status", if (result.optBoolean("success", false)) "ok" else "error")
            .put("message", result.optString("message", ""))
            .put("lock", result)
    }
}
