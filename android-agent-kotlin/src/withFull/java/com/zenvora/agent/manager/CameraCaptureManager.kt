package com.zenvora.agent.manager

import android.annotation.SuppressLint
import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.graphics.ImageFormat
import android.graphics.Rect
import android.graphics.YuvImage
import android.hardware.camera2.CameraAccessException
import android.hardware.camera2.CameraCaptureSession
import android.hardware.camera2.CameraCharacteristics
import android.hardware.camera2.CameraDevice
import android.hardware.camera2.CameraManager
import android.hardware.camera2.CaptureRequest
import android.media.Image
import android.media.ImageReader
import android.os.Handler
import android.os.HandlerThread
import android.os.SystemClock
import android.util.Log
import android.util.Size
import androidx.core.content.ContextCompat
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Low-latency camera stream — repeating JPEG preview (not per-frame still capture).
 */
class CameraCaptureManager(private val context: Context) {

    private val TAG = "CameraCapture"
    private val cameraManager = context.getSystemService(Context.CAMERA_SERVICE) as CameraManager

    private var cameraDevice: CameraDevice? = null
    private var cameraCaptureSession: CameraCaptureSession? = null
    private var imageReader: ImageReader? = null
    private var isCapturing = false
    private var openJob: Job? = null
    private val scope = CoroutineScope(Dispatchers.Default + Job())
    private var backgroundThread: HandlerThread? = null
    private var backgroundHandler: Handler? = null
    private var onFrame: ((ByteArray) -> Unit)? = null
    private var activeIndex = 0
    private var lastFrameBytes = 0
    private var streamResolution = "480x360"
    private val opening = AtomicBoolean(false)
    private var frameIntervalMs = 33L // ~30 FPS default
    private var jpegQuality = 46
    private var lastFrameAt = 0L
    private var nv21Scratch: ByteArray? = null
    private val jpegOut = ByteArrayOutputStream(32 * 1024)

    fun setFrameCallback(callback: (ByteArray) -> Unit) {
        onFrame = callback
    }

    fun hasPermission(): Boolean =
        ContextCompat.checkSelfPermission(context, Manifest.permission.CAMERA) ==
            PackageManager.PERMISSION_GRANTED

    fun isStreaming(): Boolean = isCapturing && cameraDevice != null

    fun lastFrameSize(): Int = lastFrameBytes

    fun activeIndex(): Int = activeIndex

    fun cameraCount(): Int = try {
        cameraManager.cameraIdList.size
    } catch (_: Exception) {
        0
    }

    fun applyStreamSettings(payload: JSONObject) {
        val fps = payload.optInt("target_fps", payload.optInt("fps", 24)).coerceIn(8, 30)
        frameIntervalMs = (1000L / fps).coerceAtLeast(33L)
        if (payload.has("jpeg_quality") || payload.has("quality")) {
            val q = payload.optInt("jpeg_quality", payload.optInt("quality", jpegQuality))
            jpegQuality = q.coerceIn(28, 75)
        }
    }

    fun startCapture(cameraIndex: Int = 0, intervalMs: Long = frameIntervalMs) {
        if (isCapturing) return
        if (!hasPermission()) {
            Log.w(TAG, "Camera permission is not granted")
            return
        }
        frameIntervalMs = intervalMs.coerceAtLeast(33L)
        isCapturing = true
        activeIndex = cameraIndex.coerceAtLeast(0)
        lastFrameAt = 0L
        val thread = HandlerThread("CameraThread")
        thread.start()
        backgroundThread = thread
        backgroundHandler = Handler(thread.looper)
        openJob = scope.launch {
            try {
                openCamera(idForIndex(activeIndex))
            } catch (e: Exception) {
                Log.e(TAG, "Camera error: ${e.message}")
                isCapturing = false
            }
        }
    }

    fun switchCamera(index: Int) {
        val ids = cameraIds()
        if (ids.isEmpty()) return
        val next = index.coerceIn(0, ids.lastIndex)
        if (next == activeIndex && isCapturing) return
        stopCapture()
        startCapture(next)
    }

    fun listCamerasJson(): JSONArray {
        val arr = JSONArray()
        val fpsLabel = "${(1000 / frameIntervalMs.coerceAtLeast(1)).toInt()} FPS"
        cameraIds().forEachIndexed { index, id ->
            val facing = facingLabel(id)
            arr.put(
                JSONObject().apply {
                    put("id", "cam-$index")
                    put("index", index)
                    put("label", "$facing camera ($id)")
                    put("status", if (index == activeIndex && isStreaming()) "ACTIVE" else "AVAILABLE")
                    put("resolution", if (index == activeIndex && isStreaming()) streamResolution else "Ready")
                    put("fps", if (index == activeIndex && isStreaming()) fpsLabel else "---")
                }
            )
        }
        return arr
    }

    fun stopCapture() {
        isCapturing = false
        openJob?.cancel()
        openJob = null
        cleanup()
    }

    @SuppressLint("MissingPermission")
    private suspend fun openCamera(cameraId: String) {
        if (opening.getAndSet(true)) return
        try {
            val opened = CompletableDeferred<CameraDevice?>()
            val map = cameraManager.getCameraCharacteristics(cameraId)
                .get(CameraCharacteristics.SCALER_STREAM_CONFIGURATION_MAP) ?: return
            val yuvSize = pickPreviewSize(map.getOutputSizes(ImageFormat.YUV_420_888) ?: emptyArray())
            streamResolution = "${yuvSize.width}x${yuvSize.height}"
            nv21Scratch = ByteArray(yuvSize.width * yuvSize.height * 3 / 2)
            val rect = Rect(0, 0, yuvSize.width, yuvSize.height)
            val reader = ImageReader.newInstance(yuvSize.width, yuvSize.height, ImageFormat.YUV_420_888, 2)
            reader.setOnImageAvailableListener({ r ->
                val image = r.acquireLatestImage() ?: return@setOnImageAvailableListener
                try {
                    if (!isCapturing) return@setOnImageAvailableListener
                    val now = SystemClock.elapsedRealtime()
                    if (now - lastFrameAt < frameIntervalMs) return@setOnImageAvailableListener
                    lastFrameAt = now
                    val nv21 = imageToNv21(image, nv21Scratch) ?: return@setOnImageAvailableListener
                    jpegOut.reset()
                    YuvImage(nv21, ImageFormat.NV21, image.width, image.height, null)
                        .compressToJpeg(rect, jpegQuality, jpegOut)
                    val data = jpegOut.toByteArray()
                    lastFrameBytes = data.size
                    onFrame?.invoke(data)
                } finally {
                    image.close()
                }
            }, backgroundHandler)
            imageReader = reader

            cameraManager.openCamera(cameraId, object : CameraDevice.StateCallback() {
                override fun onOpened(camera: CameraDevice) {
                    cameraDevice = camera
                    createSession(camera, reader, opened)
                }

                override fun onDisconnected(camera: CameraDevice) {
                    camera.close()
                    cameraDevice = null
                    if (!opened.isCompleted) opened.complete(null)
                }

                override fun onError(camera: CameraDevice, error: Int) {
                    Log.e(TAG, "Camera error: $error")
                    camera.close()
                    if (!opened.isCompleted) opened.complete(null)
                }
            }, backgroundHandler)
            opened.await()
        } catch (e: SecurityException) {
            Log.e(TAG, "Camera permission denied: ${e.message}")
        } catch (e: Exception) {
            Log.e(TAG, "Open camera failed: ${e.message}")
        } finally {
            opening.set(false)
        }
    }

    private fun createSession(
        camera: CameraDevice,
        reader: ImageReader,
        opened: CompletableDeferred<CameraDevice?>
    ) {
        try {
            camera.createCaptureSession(
                listOf(reader.surface),
                object : CameraCaptureSession.StateCallback() {
                    override fun onConfigured(session: CameraCaptureSession) {
                        cameraCaptureSession = session
                        try {
                            val request = camera.createCaptureRequest(CameraDevice.TEMPLATE_PREVIEW).apply {
                                addTarget(reader.surface)
                                set(CaptureRequest.CONTROL_MODE, CaptureRequest.CONTROL_MODE_AUTO)
                                set(CaptureRequest.CONTROL_AF_MODE, CaptureRequest.CONTROL_AF_MODE_CONTINUOUS_VIDEO)
                                set(CaptureRequest.CONTROL_AE_TARGET_FPS_RANGE, pickFpsRange(camera))
                            }
                            session.setRepeatingRequest(request.build(), null, backgroundHandler)
                        } catch (e: Exception) {
                            Log.w(TAG, "Repeating request failed: ${e.message}")
                        }
                        if (!opened.isCompleted) opened.complete(camera)
                    }

                    override fun onConfigureFailed(session: CameraCaptureSession) {
                        Log.e(TAG, "Camera session configuration failed")
                        if (!opened.isCompleted) opened.complete(null)
                    }
                },
                backgroundHandler
            )
        } catch (e: CameraAccessException) {
            Log.e(TAG, "Session error: ${e.message}")
            if (!opened.isCompleted) opened.complete(null)
        }
    }

    private fun pickFpsRange(camera: CameraDevice): android.util.Range<Int>? {
        return try {
            val id = camera.id
            val ranges = cameraManager.getCameraCharacteristics(id)
                .get(CameraCharacteristics.CONTROL_AE_AVAILABLE_TARGET_FPS_RANGES)
                ?: return null
            ranges.filter { it.upper >= 24 }
                .maxWithOrNull(compareBy({ it.upper }, { it.lower }))
                ?: ranges.maxWithOrNull(compareBy({ it.upper }, { it.lower }))
        } catch (_: Exception) {
            null
        }
    }

    private fun cameraIds(): Array<String> = try {
        cameraManager.cameraIdList
    } catch (_: Exception) {
        emptyArray()
    }

    private fun idForIndex(index: Int): String {
        val ids = cameraIds()
        if (ids.isEmpty()) return "0"
        return ids[index.coerceIn(0, ids.lastIndex)]
    }

    private fun facingLabel(id: String): String {
        return try {
            when (cameraManager.getCameraCharacteristics(id).get(CameraCharacteristics.LENS_FACING)) {
                CameraCharacteristics.LENS_FACING_FRONT -> "Front"
                CameraCharacteristics.LENS_FACING_BACK -> "Rear"
                else -> "Camera"
            }
        } catch (_: Exception) {
            "Camera"
        }
    }

    /** Convert YUV_420_888 Image planes into reusable NV21 buffer (zero per-frame allocations). */
    private fun imageToNv21(image: Image, reuse: ByteArray?): ByteArray? {
        val width = image.width
        val height = image.height
        val ySize = width * height
        val total = ySize + (ySize / 2)
        val nv21 = if (reuse != null && reuse.size >= total) reuse else ByteArray(total)

        val yPlane = image.planes[0]
        val uPlane = image.planes[1]
        val vPlane = image.planes[2]

        val yBuf = yPlane.buffer
        val yRowStride = yPlane.rowStride
        if (yRowStride == width) {
            yBuf.get(nv21, 0, ySize)
        } else {
            var pos = 0
            for (row in 0 until height) {
                yBuf.position(row * yRowStride)
                yBuf.get(nv21, pos, width)
                pos += width
            }
        }

        val chromaHeight = height / 2
        val chromaWidth = width / 2
        val vBuf = vPlane.buffer
        val uBuf = uPlane.buffer
        val vRowStride = vPlane.rowStride
        val uRowStride = uPlane.rowStride
        val vPixelStride = vPlane.pixelStride
        val uPixelStride = uPlane.pixelStride

        var outPos = ySize
        if (vPixelStride == 2 && uPixelStride == 2 && vRowStride == width && uRowStride == width) {
            // Fast path: standard semi-planar UV with no row padding
            for (row in 0 until chromaHeight) {
                val vRowStart = row * vRowStride
                val uRowStart = row * uRowStride
                for (col in 0 until chromaWidth) {
                    val off = col * 2
                    nv21[outPos++] = vBuf.get(vRowStart + off)
                    nv21[outPos++] = uBuf.get(uRowStart + off)
                }
            }
        } else {
            for (row in 0 until chromaHeight) {
                val vRowStart = row * vRowStride
                val uRowStart = row * uRowStride
                for (col in 0 until chromaWidth) {
                    nv21[outPos++] = vBuf.get(vRowStart + col * vPixelStride)
                    nv21[outPos++] = uBuf.get(uRowStart + col * uPixelStride)
                }
            }
        }
        return nv21
    }

    /** Prefer compact YUV preview size for 30 FPS low-latency streaming over Wi-Fi/cellular. */
    private fun pickPreviewSize(sizes: Array<Size>): Size {
        if (sizes.isEmpty()) return Size(640, 480)
        val target = 480 * 360
        return sizes
            .filter { it.width in 320..640 && it.height in 240..480 }
            .minByOrNull { kotlin.math.abs(it.width * it.height - target) }
            ?: sizes
                .filter { it.width <= 800 && it.height <= 600 }
                .minByOrNull { it.width * it.height }
            ?: sizes.minByOrNull { it.width * it.height }
            ?: Size(640, 480)
    }

    private fun cleanup() {
        try {
            cameraCaptureSession?.close()
        } catch (_: Exception) {
        }
        try {
            cameraDevice?.close()
        } catch (_: Exception) {
        }
        try {
            imageReader?.close()
        } catch (_: Exception) {
        }
        nv21Scratch = null
        backgroundThread?.quitSafely()
        cameraCaptureSession = null
        cameraDevice = null
        imageReader = null
        backgroundThread = null
        backgroundHandler = null
        opening.set(false)
    }
}
