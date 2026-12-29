package com.zenvora.app.zenvora_app

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioRecord
import android.media.AudioTrack
import android.media.MediaRecorder
import android.media.audiofx.AcousticEchoCanceler
import android.media.audiofx.AutomaticGainControl
import android.media.audiofx.NoiseSuppressor
import android.os.Build
import android.net.Uri
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.Base64
import android.util.Log
import android.webkit.MimeTypeMap
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import androidx.core.view.WindowCompat
import java.io.File
import io.flutter.embedding.android.FlutterActivity
import io.flutter.embedding.engine.FlutterEngine
import io.flutter.plugin.common.EventChannel
import io.flutter.plugin.common.MethodChannel
import java.io.BufferedInputStream
import java.io.ByteArrayOutputStream
import java.io.DataInputStream
import java.io.InputStream
import java.io.OutputStream
import java.io.OutputStreamWriter
import java.net.HttpURLConnection
import java.net.InetSocketAddress
import java.net.Socket
import java.net.URI
import java.net.URL
import java.security.SecureRandom
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference
import kotlin.math.abs

class MainActivity : FlutterActivity() {
    private val httpExecutor = Executors.newCachedThreadPool()
    private val mainHandler = Handler(Looper.getMainLooper())
    private val wsClients = ConcurrentHashMap<String, NativeWsClient>()

    @Volatile
    private var wsEventSink: EventChannel.EventSink? = null
    @Volatile
    private var audioLevelSink: EventChannel.EventSink? = null
    private val pendingMediaFrame = AtomicReference<ByteArray?>(null)
    private val mediaPostScheduled = AtomicBoolean(false)

    @Volatile
    private var isTalking = false
    @Volatile
    private var isListeningAudio = false
    private var audioRecord: AudioRecord? = null
    private var audioTrack: AudioTrack? = null
    private var trackSampleRate = 0
    private val audioQueue = LinkedBlockingQueue<Pair<ByteArray, Int>>(64)
    private val pcmBufferLock = Any()
    private var pcmBuffer = ByteArray(48000 * 2) // 1s ring/linear buffer
    private var pcmBufferLen = 0
    @Volatile
    private var pcmSampleRate = 48000
    @Volatile
    private var audioPlaybackThread: Thread? = null
    @Volatile
    private var rxAudioPackets = 0L
    @Volatile
    private var rxAudioBytes = 0L
    @Volatile
    private var rxPadChunks = 0L
    @Volatile
    private var txAudioPackets = 0L
    @Volatile
    private var txWindowPeak = 0
    @Volatile
    private var lastLevelPostMs = 0L
    @Volatile
    private var lastTxLevelPostMs = 0L
    private val goertzelFreqs = doubleArrayOf(120.0, 250.0, 450.0, 750.0, 1100.0, 1600.0, 2200.0, 3000.0, 4200.0, 6000.0, 8500.0)
    private var pendingTalkDeviceId: String? = null
    private var pendingTalkResult: MethodChannel.Result? = null
    private var pendingPickImageResult: MethodChannel.Result? = null
    private val pickImageRequestCode = 9102

    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        if (requestCode == pickImageRequestCode) {
            val cb = pendingPickImageResult
            pendingPickImageResult = null
            if (cb != null) {
                val uri = data?.data
                if (resultCode == RESULT_OK && uri != null) {
                    try {
                        val dest = File(filesDir, "zenvora_local_avatar.jpg")
                        contentResolver.openInputStream(uri)?.use { input ->
                            dest.outputStream().use { out -> input.copyTo(out) }
                        }
                        cb.success(dest.absolutePath)
                    } catch (e: Exception) {
                        cb.error("PICK_FAILED", e.message ?: "Failed to save image", null)
                    }
                } else {
                    cb.success(null)
                }
            }
            return
        }
        super.onActivityResult(requestCode, resultCode, data)
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        WindowCompat.setDecorFitsSystemWindows(window, true)
        window.statusBarColor = 0xFFFBFBF9.toInt()
        window.navigationBarColor = 0xFFFBFBF9.toInt()
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode == 4001) {
            val granted = grantResults.isNotEmpty() && grantResults[0] == PackageManager.PERMISSION_GRANTED
            val devId = pendingTalkDeviceId
            val res = pendingTalkResult
            pendingTalkDeviceId = null
            pendingTalkResult = null
            if (granted && devId != null) {
                startAudioCapture(devId)
                res?.success(true)
            } else {
                res?.success(false)
            }
        }
    }

    override fun configureFlutterEngine(flutterEngine: FlutterEngine) {
        super.configureFlutterEngine(flutterEngine)
        MethodChannel(flutterEngine.dartExecutor.binaryMessenger, "com.zenvora.app/browser")
            .setMethodCallHandler { call, result ->
                if (call.method == "openUrl") {
                    val url = call.argument<String>("url")
                    if (!url.isNullOrBlank()) {
                        startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)))
                        result.success(true)
                    } else {
                        result.error("INVALID_URL", "Missing URL", null)
                    }
                } else if (call.method == "pickImage") {
                    pendingPickImageResult = result
                    val intent = Intent(Intent.ACTION_GET_CONTENT).apply {
                        type = "image/*"
                        addCategory(Intent.CATEGORY_OPENABLE)
                    }
                    startActivityForResult(Intent.createChooser(intent, "Select Profile Image"), pickImageRequestCode)
                } else {
                    result.notImplemented()
                }
            }

        MethodChannel(flutterEngine.dartExecutor.binaryMessenger, "com.zenvora.app/http")
            .setMethodCallHandler { call, result ->
                if (call.method == "request") {
                    val method = call.argument<String>("method") ?: "GET"
                    val urlStr = call.argument<String>("url") ?: ""
                    val headers = call.argument<Map<String, String>>("headers") ?: emptyMap()
                    val body = call.argument<String>("body")
                    httpExecutor.execute {
                        try {
                            val conn = (URL(urlStr).openConnection() as HttpURLConnection).apply {
                                requestMethod = method
                                connectTimeout = 8000
                                readTimeout = 22000
                                useCaches = false
                                for ((k, v) in headers) {
                                    setRequestProperty(k, v)
                                }
                                if (body != null && (method == "POST" || method == "PUT" || method == "PATCH")) {
                                    doOutput = true
                                    OutputStreamWriter(outputStream, Charsets.UTF_8).use { it.write(body) }
                                }
                            }
                            val code = conn.responseCode
                            val stream = if (code >= 400) conn.errorStream else conn.inputStream
                            val text = stream?.let {
                                it.bufferedReader(Charsets.UTF_8).use { r -> r.readText() }
                            } ?: ""
                            conn.disconnect()
                            mainHandler.post {
                                result.success(mapOf("statusCode" to code, "body" to text))
                            }
                        } catch (e: Exception) {
                            mainHandler.post {
                                result.error("HTTP_ERROR", e.message ?: e.toString(), null)
                            }
                        }
                    }
                } else {
                    result.notImplemented()
                }
            }

        EventChannel(flutterEngine.dartExecutor.binaryMessenger, "com.zenvora.app/ws_events")
            .setStreamHandler(object : EventChannel.StreamHandler {
                override fun onListen(arguments: Any?, events: EventChannel.EventSink?) {
                    wsEventSink = events
                }

                override fun onCancel(arguments: Any?) {
                    wsEventSink = null
                }
            })

        EventChannel(flutterEngine.dartExecutor.binaryMessenger, "com.zenvora.app/audio_level")
            .setStreamHandler(object : EventChannel.StreamHandler {
                override fun onListen(arguments: Any?, events: EventChannel.EventSink?) {
                    audioLevelSink = events
                }

                override fun onCancel(arguments: Any?) {
                    audioLevelSink = null
                }
            })

        MethodChannel(flutterEngine.dartExecutor.binaryMessenger, "com.zenvora.app/audio")
            .setMethodCallHandler { call, result ->
                when (call.method) {
                    "startTalk" -> {
                        val devId = call.argument<String>("deviceId") ?: ""
                        if (devId.isEmpty()) {
                            result.success(false)
                            return@setMethodCallHandler
                        }
                        if (ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO)
                            != PackageManager.PERMISSION_GRANTED
                        ) {
                            pendingTalkDeviceId = devId
                            pendingTalkResult = result
                            ActivityCompat.requestPermissions(this, arrayOf(Manifest.permission.RECORD_AUDIO), 4001)
                        } else {
                            startAudioCapture(devId)
                            result.success(true)
                        }
                    }
                    "stopTalk" -> {
                        stopAudioCapture()
                        result.success(true)
                    }
                    "startListen" -> {
                        startAudioPlayback()
                        result.success(true)
                    }
                    "stopListen" -> {
                        stopAudioPlayback()
                        result.success(true)
                    }
                    else -> result.notImplemented()
                }
            }

        MethodChannel(flutterEngine.dartExecutor.binaryMessenger, "com.zenvora.app/files")
            .setMethodCallHandler { call, result ->
                if (call.method == "openFile") {
                    val path = call.argument<String>("path") ?: ""
                    val name = call.argument<String>("name") ?: ""
                    val file = File(path)
                    if (!file.exists()) {
                        result.success(false)
                        return@setMethodCallHandler
                    }
                    try {
                        val ext = name.substringAfterLast('.', "").lowercase()
                        val mime = if (ext.isNotEmpty()) {
                            MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext) ?: "*/*"
                        } else {
                            "*/*"
                        }
                        val uri = FileProvider.getUriForFile(
                            this,
                            "${applicationContext.packageName}.fileprovider",
                            file
                        )
                        val viewIntent = Intent(Intent.ACTION_VIEW).apply {
                            setDataAndType(uri, mime)
                            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
                        }
                        val chooser = Intent.createChooser(viewIntent, "Open with").apply {
                            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                        }
                        startActivity(chooser)
                        result.success(true)
                    } catch (e: Exception) {
                        Log.e("ZenvoraFiles", "openFile error: ${e.message}", e)
                        result.success(false)
                    }
                } else {
                    result.notImplemented()
                }
            }

        MethodChannel(flutterEngine.dartExecutor.binaryMessenger, "com.zenvora.app/ws")
            .setMethodCallHandler { call, result ->
                when (call.method) {
                    "connect" -> {
                        val name = call.argument<String>("name") ?: "gateway"
                        val url = call.argument<String>("url") ?: ""
                        val initial = call.argument<String>("initial")
                        wsClients.remove(name)?.close()
                        val client = NativeWsClient(
                            name = name,
                            urlStr = url,
                            onBinaryFastPath = { payload -> handleIncomingBinaryFast(payload) },
                            onEvent = { evt ->
                                if (evt["channel"] == "media" && evt["type"] == "binary") {
                                    val bytes = evt["data"] as? ByteArray
                                    if (bytes != null) {
                                        pendingMediaFrame.set(bytes)
                                        if (mediaPostScheduled.compareAndSet(false, true)) {
                                            mainHandler.post {
                                                mediaPostScheduled.set(false)
                                                val latest = pendingMediaFrame.getAndSet(null)
                                                if (latest != null) {
                                                    wsEventSink?.success(mapOf(
                                                        "channel" to "media",
                                                        "type" to "binary",
                                                        "data" to latest
                                                    ))
                                                }
                                            }
                                        }
                                    }
                                } else {
                                    mainHandler.post { wsEventSink?.success(evt) }
                                }
                            }
                        )
                        wsClients[name] = client
                        httpExecutor.execute {
                            val ok = client.connect(initial)
                            mainHandler.post { result.success(ok) }
                        }
                    }
                    "send" -> {
                        val name = call.argument<String>("name") ?: "gateway"
                        val text = call.argument<String>("text") ?: ""
                        val client = wsClients[name]
                        if (client == null || !client.isOpen) {
                            result.success(false)
                        } else {
                            httpExecutor.execute {
                                val ok = client.sendText(text)
                                mainHandler.post { result.success(ok) }
                            }
                        }
                    }
                    "close" -> {
                        val name = call.argument<String>("name") ?: "gateway"
                        wsClients.remove(name)?.close()
                        result.success(true)
                    }
                    else -> result.notImplemented()
                }
            }
    }

    private fun handleIncomingBinaryFast(raw: ByteArray): Boolean {
        if (!isListeningAudio) return false
        // Unwrap [0xFE][idLen][deviceId][inner...]
        var frame = raw
        if (raw.size >= 3 && (raw[0].toInt() and 0xFF) == 0xFE) {
            val idLen = raw[1].toInt() and 0xFF
            if (raw.size >= 2 + idLen + 1) {
                frame = raw.copyOfRange(2 + idLen, raw.size)
            }
        }
        // Check audio stream tag 0x0A: [0x0A][rate uint32 BE][PCM16 LE...]
        if (frame.size > 7 && (frame[0].toInt() and 0xFF) == 0x0A) {
            val rate = ((frame[1].toInt() and 0xFF) shl 24) or
                ((frame[2].toInt() and 0xFF) shl 16) or
                ((frame[3].toInt() and 0xFF) shl 8) or
                (frame[4].toInt() and 0xFF)
            val safeRate = if (rate in 8000..96000) rate else 48000
            val pcm = frame.copyOfRange(5, frame.size)
            rxAudioPackets++
            rxAudioBytes += pcm.size
            if (rxAudioPackets == 1L || rxAudioPackets % 50L == 0L) {
                Log.i("ZenvoraAudio", "RX pkt #$rxAudioPackets rate=$safeRate bytes=${pcm.size} totalBytes=$rxAudioBytes bufLen=$pcmBufferLen pads=$rxPadChunks")
            }
            synchronized(pcmBufferLock) {
                if (pcmSampleRate != safeRate) {
                    pcmSampleRate = safeRate
                    pcmBufferLen = 0
                }
                val maxBufBytes = (safeRate * 2 * 0.60).toInt().coerceAtLeast(57600) // cap at 600ms
                if (pcmBufferLen + pcm.size > maxBufBytes) {
                    val keepBytes = (safeRate * 2 * 0.24).toInt().coerceAtMost(pcmBufferLen)
                    if (keepBytes > 0) {
                        System.arraycopy(pcmBuffer, pcmBufferLen - keepBytes, pcmBuffer, 0, keepBytes)
                    }
                    pcmBufferLen = keepBytes
                }
                val copyLen = pcm.size.coerceAtMost(pcmBuffer.size - pcmBufferLen)
                if (copyLen > 0) {
                    System.arraycopy(pcm, 0, pcmBuffer, pcmBufferLen, copyLen)
                    pcmBufferLen += copyLen
                }
            }
            val now = SystemClock.uptimeMillis()
            if (now - lastLevelPostMs >= 50L) {
                lastLevelPostMs = now
                val metrics = computeAudioMetrics(pcm, pcm.size, safeRate, "rx")
                mainHandler.post { audioLevelSink?.success(metrics) }
            }
            return true
        }
        return false
    }

    private fun computeAudioMetrics(pcm: ByteArray, len: Int, sampleRate: Int, dir: String): Map<String, Any> {
        val totalSamples = (len / 2).coerceAtMost(256)
        if (totalSamples < 16) {
            return mapOf(
                "dir" to dir,
                "level" to 0.0,
                "bands" to List(goertzelFreqs.size) { 0.0 }
            )
        }
        val samples = DoubleArray(totalSamples)
        var peak = 0.0
        for (i in 0 until totalSamples) {
            val s = ((pcm[i * 2].toInt() and 0xFF) or (pcm[i * 2 + 1].toInt() shl 8)).toShort().toDouble() / 32768.0
            samples[i] = s
            val a = abs(s)
            if (a > peak) peak = a
        }
        val bands = ArrayList<Double>(goertzelFreqs.size)
        val sr = sampleRate.toDouble().coerceAtLeast(8000.0)
        for (f in goertzelFreqs) {
            val k = (0.5 + (totalSamples * f) / sr).toInt()
            val w = (2.0 * Math.PI * k) / totalSamples
            val coeff = 2.0 * Math.cos(w)
            var q0: Double
            var q1 = 0.0
            var q2 = 0.0
            for (i in 0 until totalSamples) {
                q0 = coeff * q1 - q2 + samples[i]
                q2 = q1
                q1 = q0
            }
            val mag = kotlin.math.sqrt((q1 * q1 + q2 * q2 - q1 * q2 * coeff).coerceAtLeast(0.0))
            val normBand = (mag / (totalSamples * 0.18)).coerceIn(0.0, 1.0)
            bands.add(normBand)
        }
        return mapOf(
            "dir" to dir,
            "level" to (peak * 1.4).coerceIn(0.0, 1.0),
            "bands" to bands
        )
    }

    private fun startAudioPlayback() {
        stopAudioPlayback()
        isListeningAudio = true
        rxAudioPackets = 0L
        rxAudioBytes = 0L
        rxPadChunks = 0L
        synchronized(pcmBufferLock) { pcmBufferLen = 0 }
        Log.i("ZenvoraAudio", "startAudioPlayback()")
        val t = Thread {
            android.os.Process.setThreadPriority(android.os.Process.THREAD_PRIORITY_AUDIO)
            var startedPlaying = false
            val chunkBytes = 1920 // 20ms @ 48kHz PCM16 mono
            val padBytes = 480 // 5ms quick-recovery pad
            val outChunk = ByteArray(chunkBytes)
            var writeLen = chunkBytes
            var lastSample = 0
            try {
                while (isListeningAudio) {
                    val rate = pcmSampleRate
                    val prebufferBytes = (rate * 2 * 0.24).toInt().coerceAtLeast(23040) // 240ms pre-buffer absorbs Wi-Fi bursts

                    var hasData = false
                    synchronized(pcmBufferLock) {
                        if (!startedPlaying) {
                            if (pcmBufferLen >= prebufferBytes) {
                                startedPlaying = true
                            }
                        }
                        if (startedPlaying) {
                            if (pcmBufferLen > 0) {
                                val toCopy = pcmBufferLen.coerceAtMost(chunkBytes)
                                System.arraycopy(pcmBuffer, 0, outChunk, 0, toCopy)
                                if (toCopy < pcmBufferLen) {
                                    System.arraycopy(pcmBuffer, toCopy, pcmBuffer, 0, pcmBufferLen - toCopy)
                                }
                                pcmBufferLen -= toCopy
                                if (toCopy >= 2) {
                                    lastSample = ((outChunk[toCopy - 2].toInt() and 0xFF) or (outChunk[toCopy - 1].toInt() shl 8)).toShort().toInt()
                                }
                                writeLen = toCopy
                                hasData = true
                            } else {
                                var k = 0
                                var s = lastSample.toDouble()
                                while (k + 1 < padBytes) {
                                    s *= 0.90
                                    val si = s.toInt().coerceIn(-32768, 32767)
                                    outChunk[k] = (si and 0xFF).toByte()
                                    outChunk[k + 1] = ((si ushr 8) and 0xFF).toByte()
                                    k += 2
                                }
                                lastSample = s.toInt()
                                writeLen = padBytes
                                rxPadChunks++
                                hasData = true
                            }
                        }
                    }

                    if (!startedPlaying || !hasData) {
                        Thread.sleep(10)
                        continue
                    }

                    if (audioTrack == null || trackSampleRate != rate) {
                        try { audioTrack?.stop(); audioTrack?.release() } catch (_: Exception) {}
                        trackSampleRate = rate
                        val minBuf = AudioTrack.getMinBufferSize(
                            rate,
                            AudioFormat.CHANNEL_OUT_MONO,
                            AudioFormat.ENCODING_PCM_16BIT
                        )
                        val bufSize = maxOf(minBuf * 4, 24576)
                        Log.i("ZenvoraAudio", "Creating LowLatency AudioTrack rate=$rate minBuf=$minBuf bufSize=$bufSize")
                        val trackBuilder = AudioTrack.Builder()
                            .setAudioAttributes(
                                AudioAttributes.Builder()
                                    .setUsage(AudioAttributes.USAGE_MEDIA)
                                    .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                                    .build()
                            )
                            .setAudioFormat(
                                AudioFormat.Builder()
                                    .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                                    .setSampleRate(rate)
                                    .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
                                    .build()
                            )
                            .setBufferSizeInBytes(bufSize)
                            .setTransferMode(AudioTrack.MODE_STREAM)
                        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                            trackBuilder.setPerformanceMode(AudioTrack.PERFORMANCE_MODE_LOW_LATENCY)
                        }
                        audioTrack = trackBuilder.build()
                        audioTrack?.play()
                    }

                    audioTrack?.write(outChunk, 0, writeLen)
                }
            } catch (_: InterruptedException) {
            } catch (e: Exception) {
                Log.e("ZenvoraAudio", "Playback loop error: ${e.message}", e)
            }
        }
        audioPlaybackThread = t
        t.start()
    }

    private fun stopAudioPlayback() {
        isListeningAudio = false
        synchronized(pcmBufferLock) { pcmBufferLen = 0 }
        audioQueue.clear()
        audioPlaybackThread?.interrupt()
        audioPlaybackThread = null
        try { audioTrack?.stop(); audioTrack?.release() } catch (_: Exception) {}
        audioTrack = null
        trackSampleRate = 0
        mainHandler.post { audioLevelSink?.success(0.0) }
    }

    private fun startAudioCapture(deviceId: String) {
        stopAudioCapture()
        try {
            val am = getSystemService(AUDIO_SERVICE) as? AudioManager
            am?.mode = AudioManager.MODE_IN_COMMUNICATION
        } catch (_: Exception) {}
        val rate = 48000
        val minBuf = AudioRecord.getMinBufferSize(
            rate,
            AudioFormat.CHANNEL_IN_MONO,
            AudioFormat.ENCODING_PCM_16BIT
        )
        val rec = AudioRecord(
            MediaRecorder.AudioSource.VOICE_COMMUNICATION,
            rate,
            AudioFormat.CHANNEL_IN_MONO,
            AudioFormat.ENCODING_PCM_16BIT,
            maxOf(minBuf * 4, 8192)
        )
        if (rec.state != AudioRecord.STATE_INITIALIZED) {
            Log.e("ZenvoraAudio", "AudioRecord init failed state=${rec.state} rate=$rate")
            rec.release()
            return
        }
        try {
            if (AcousticEchoCanceler.isAvailable()) {
                AcousticEchoCanceler.create(rec.audioSessionId)?.enabled = true
            }
            if (AutomaticGainControl.isAvailable()) {
                AutomaticGainControl.create(rec.audioSessionId)?.enabled = true
            }
            if (NoiseSuppressor.isAvailable()) {
                NoiseSuppressor.create(rec.audioSessionId)?.enabled = true
            }
        } catch (_: Exception) {}
        audioRecord = rec
        isTalking = true
        txAudioPackets = 0L
        rec.startRecording()
        Log.i("ZenvoraAudio", "TX startTalk device=$deviceId rate=$rate minBuf=$minBuf wsOpen=${wsClients["gateway"]?.isOpen}")

        val idBytes = deviceId.toByteArray(Charsets.UTF_8)
        val headerPrefix = ByteArray(2 + idBytes.size + 5)
        headerPrefix[0] = 0xFD.toByte()
        headerPrefix[1] = idBytes.size.toByte()
        System.arraycopy(idBytes, 0, headerPrefix, 2, idBytes.size)
        val p = 2 + idBytes.size
        headerPrefix[p] = 0x0B
        headerPrefix[p + 1] = ((rate ushr 24) and 0xFF).toByte()
        headerPrefix[p + 2] = ((rate ushr 16) and 0xFF).toByte()
        headerPrefix[p + 3] = ((rate ushr 8) and 0xFF).toByte()
        headerPrefix[p + 4] = (rate and 0xFF).toByte()

        Thread {
            android.os.Process.setThreadPriority(android.os.Process.THREAD_PRIORITY_AUDIO)
            val buf = ByteArray(3840) // 40ms @ 48kHz PCM16 for smooth Wi-Fi TX
            txWindowPeak = 0
            var hpPrevIn = 0.0
            var hpPrevOut = 0.0
            while (isTalking) {
                val read = rec.read(buf, 0, buf.size)
                if (read > 0) {
                    // WhatsApp-style VoIP conditioning: 80Hz high-pass + gentle 1.35x gain + soft-knee limiter (zero hard clipping)
                    var j = 0
                    while (j + 1 < read) {
                        val rawSample = ((buf[j].toInt() and 0xFF) or (buf[j + 1].toInt() shl 8)).toShort().toDouble()
                        val hp = 0.988 * (hpPrevOut + rawSample - hpPrevIn)
                        hpPrevIn = rawSample
                        hpPrevOut = hp
                        val norm = (hp * 1.35) / 32768.0
                        val limited = kotlin.math.tanh(norm) * 30000.0
                        val outSample = limited.toInt().coerceIn(-32767, 32767)
                        buf[j] = (outSample and 0xFF).toByte()
                        buf[j + 1] = ((outSample ushr 8) and 0xFF).toByte()
                        val a = abs(outSample)
                        if (a > txWindowPeak) txWindowPeak = a
                        j += 2
                    }
                    val pkt = ByteArray(headerPrefix.size + read)
                    System.arraycopy(headerPrefix, 0, pkt, 0, headerPrefix.size)
                    System.arraycopy(buf, 0, pkt, headerPrefix.size, read)
                    val sent = wsClients["gateway"]?.sendBinary(pkt) ?: false
                    txAudioPackets++
                    val nowTx = SystemClock.uptimeMillis()
                    if (nowTx - lastTxLevelPostMs >= 50L) {
                        lastTxLevelPostMs = nowTx
                        val metrics = computeAudioMetrics(buf, read, rate, "tx")
                        mainHandler.post { audioLevelSink?.success(metrics) }
                    }
                    if (txAudioPackets == 1L || txAudioPackets % 50L == 0L) {
                        Log.i("ZenvoraAudio", "TX pkt #$txAudioPackets bytes=$read maxPeak=$txWindowPeak sent=$sent")
                        txWindowPeak = 0
                    }
                }
            }
        }.start()
    }

    private fun stopAudioCapture() {
        isTalking = false
        try { audioRecord?.stop(); audioRecord?.release() } catch (e: Exception) {}
        audioRecord = null
        try {
            val am = getSystemService(AUDIO_SERVICE) as? AudioManager
            am?.mode = AudioManager.MODE_NORMAL
        } catch (_: Exception) {}
        mainHandler.post {
            audioLevelSink?.success(mapOf("dir" to "tx", "level" to 0.0, "bands" to List(goertzelFreqs.size) { 0.0 }))
        }
    }

    private class NativeWsClient(
        private val name: String,
        private val urlStr: String,
        private val onBinaryFastPath: (ByteArray) -> Boolean,
        private val onEvent: (Map<String, Any>) -> Unit
    ) {
        @Volatile
        var isOpen = false
        private var socket: Socket? = null
        private var out: OutputStream? = null
        private val sendLock = Any()
        private val rng = SecureRandom()

        fun connect(initialText: String?): Boolean {
            return try {
                val uri = URI(urlStr)
                val host = uri.host ?: return false
                val port = if (uri.port > 0) uri.port else 80
                val path = (uri.rawPath?.ifEmpty { "/" } ?: "/") +
                    (if (uri.rawQuery != null) "?${uri.rawQuery}" else "")

                val sock = Socket()
                sock.connect(InetSocketAddress(host, port), 6000)
                sock.tcpNoDelay = true
                socket = sock
                val rawIn = BufferedInputStream(sock.getInputStream())
                val rawOut = sock.getOutputStream()
                out = rawOut

                val keyBytes = ByteArray(16)
                rng.nextBytes(keyBytes)
                val wsKey = Base64.encodeToString(keyBytes, Base64.NO_WRAP)

                val req = StringBuilder()
                    .append("GET ").append(path).append(" HTTP/1.1\r\n")
                    .append("Host: ").append(host).append(":").append(port).append("\r\n")
                    .append("Upgrade: websocket\r\n")
                    .append("Connection: Upgrade\r\n")
                    .append("Sec-WebSocket-Key: ").append(wsKey).append("\r\n")
                    .append("Sec-WebSocket-Version: 13\r\n\r\n")
                    .toString()
                rawOut.write(req.toByteArray(Charsets.UTF_8))
                rawOut.flush()

                val statusLine = readHttpLine(rawIn)
                if (!statusLine.contains("101")) {
                    close()
                    return false
                }
                while (true) {
                    val line = readHttpLine(rawIn)
                    if (line.isEmpty()) break
                }

                isOpen = true
                if (!initialText.isNullOrEmpty()) {
                    sendText(initialText)
                }

                Thread { readLoop(DataInputStream(rawIn)) }.start()
                true
            } catch (e: Exception) {
                isOpen = false
                onEvent(mapOf("channel" to name, "type" to "closed"))
                false
            }
        }

        private fun readHttpLine(inp: InputStream): String {
            val buf = ByteArrayOutputStream()
            while (true) {
                val b = inp.read()
                if (b == -1 || b == '\n'.code) break
                if (b != '\r'.code) buf.write(b)
            }
            return buf.toString(Charsets.UTF_8.name())
        }

        private fun readLoop(din: DataInputStream) {
            try {
                while (isOpen) {
                    val b1 = din.readUnsignedByte()
                    val b2 = din.readUnsignedByte()
                    val opcode = b1 and 0x0F
                    val masked = (b2 and 0x80) != 0
                    var len = (b2 and 0x7F).toLong()
                    if (len == 126L) {
                        len = din.readUnsignedShort().toLong()
                    } else if (len == 127L) {
                        len = din.readLong()
                    }
                    val maskKey = if (masked) ByteArray(4).also { din.readFully(it) } else null
                    val payload = ByteArray(len.toInt())
                    din.readFully(payload)
                    if (maskKey != null) {
                        for (i in payload.indices) {
                            payload[i] = (payload[i].toInt() xor maskKey[i % 4].toInt()).toByte()
                        }
                    }

                    when (opcode) {
                        0x1 -> onEvent(mapOf(
                            "channel" to name,
                            "type" to "text",
                            "data" to String(payload, Charsets.UTF_8)
                        ))
                        0x2 -> {
                            if (!onBinaryFastPath(payload)) {
                                onEvent(mapOf(
                                    "channel" to name,
                                    "type" to "binary",
                                    "data" to payload
                                ))
                            }
                        }
                        0x8 -> {
                            close()
                            break
                        }
                        0x9 -> sendFrame(0xA, payload)
                    }
                }
            } catch (e: Exception) {
                close()
            }
        }

        fun sendText(text: String): Boolean = sendFrame(0x1, text.toByteArray(Charsets.UTF_8))

        fun sendBinary(data: ByteArray): Boolean = sendFrame(0x2, data)

        private fun sendFrame(opcode: Int, payload: ByteArray): Boolean {
            val stream = out ?: return false
            return synchronized(sendLock) {
                try {
                    val mask = ByteArray(4)
                    rng.nextBytes(mask)
                    val header = ByteArrayOutputStream()
                    header.write(0x80 or (opcode and 0x0F))
                    val len = payload.size
                    when {
                        len <= 125 -> header.write(0x80 or len)
                        len <= 65535 -> {
                            header.write(0x80 or 126)
                            header.write((len shr 8) and 0xFF)
                            header.write(len and 0xFF)
                        }
                        else -> {
                            header.write(0x80 or 127)
                            for (shift in 56 downTo 0 step 8) {
                                header.write(((len.toLong() shr shift) and 0xFF).toInt())
                            }
                        }
                    }
                    header.write(mask)
                    val maskedPayload = ByteArray(len)
                    for (i in payload.indices) {
                        maskedPayload[i] = (payload[i].toInt() xor mask[i % 4].toInt()).toByte()
                    }
                    stream.write(header.toByteArray())
                    stream.write(maskedPayload)
                    stream.flush()
                    true
                } catch (e: Exception) {
                    close()
                    false
                }
            }
        }

        fun close() {
            val wasOpen = isOpen
            isOpen = false
            try { socket?.close() } catch (e: Exception) {}
            socket = null
            out = null
            if (wasOpen) {
                onEvent(mapOf("channel" to name, "type" to "closed"))
            }
        }
    }
}
