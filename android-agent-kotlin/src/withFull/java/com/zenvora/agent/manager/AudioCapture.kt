package com.zenvora.agent.manager

import android.Manifest
import android.content.Context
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
import android.util.Log
import androidx.core.content.ContextCompat
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.launch
import java.nio.ByteBuffer
import java.nio.ByteOrder

/**
 * Microphone capture after the user grants RECORD_AUDIO in the app UI.
 */
class AudioCapture(private val context: Context) {

    private val TAG = "AudioCapture"
    private var audioRecord: AudioRecord? = null
    private var aec: AcousticEchoCanceler? = null
    private var ns: NoiseSuppressor? = null
    private var agc: AutomaticGainControl? = null
    private var isRecording = false
    private var recordingJob: Job? = null
    private val scope = CoroutineScope(Dispatchers.Default + Job())
    private var onAudio: ((ByteArray) -> Unit)? = null

    private val sampleRate = 48000
    private val minBuf = AudioRecord.getMinBufferSize(
        sampleRate,
        AudioFormat.CHANNEL_IN_MONO,
        AudioFormat.ENCODING_PCM_16BIT
    ).coerceAtLeast(3840)
    private val readChunkSize = 1920 // 20ms @ 48kHz mono 16-bit (standard VoIP frame)

    private var audioTrack: AudioTrack? = null
    private var speakerSampleRate = 0
    @Volatile private var speakerActive = false
    private val speakerLock = Any()
    private var speakerQueue: Channel<ByteArray>? = null
    private var speakerJob: Job? = null

    fun setAudioCallback(callback: (ByteArray) -> Unit) {
        onAudio = callback
    }

    fun startCapture() {
        if (isRecording) return
        if (ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO)
            != PackageManager.PERMISSION_GRANTED
        ) {
            Log.w(TAG, "Microphone permission is not granted")
            return
        }

        isRecording = true
        recordingJob = scope.launch(Dispatchers.IO) {
            try {
                initializeAudioRecord()
                captureAudio()
            } catch (e: Exception) {
                Log.e(TAG, "Audio capture error: ${e.message}")
                isRecording = false
            }
        }
    }

    fun stopCapture() {
        isRecording = false
        recordingJob?.cancel()
        try {
            aec?.release()
        } catch (_: Exception) {
        }
        try {
            ns?.release()
        } catch (_: Exception) {
        }
        try {
            agc?.release()
        } catch (_: Exception) {
        }
        aec = null
        ns = null
        agc = null
        try {
            audioRecord?.stop()
        } catch (_: Exception) {
        }
        audioRecord?.release()
        audioRecord = null
    }

    fun startSpeaker(rate: Int = 48000) {
        speakerActive = true
        ensureSpeakerTrack(rate.coerceIn(8000, 96000))
        startSpeakerWriter()
    }

    fun stopSpeaker() {
        speakerActive = false
        speakerJob?.cancel()
        speakerJob = null
        speakerQueue?.close()
        speakerQueue = null
        synchronized(speakerLock) {
            try {
                audioTrack?.pause()
                audioTrack?.flush()
                audioTrack?.stop()
            } catch (_: Exception) {
            }
            try {
                audioTrack?.release()
            } catch (_: Exception) {
            }
            audioTrack = null
            speakerSampleRate = 0
        }
    }

    fun playSpeakerFrame(frameBytes: ByteArray) {
        if (frameBytes.size < 7) return
        if (!speakerActive) {
            speakerActive = true
            startSpeakerWriter()
        }
        val q = speakerQueue ?: return
        if (q.trySend(frameBytes).isFailure) {
            // Drop oldest if buffer is full to keep real-time call latency
            q.tryReceive()
            q.trySend(frameBytes)
        }
    }

    private fun startSpeakerWriter() {
        if (speakerJob?.isActive == true) return
        val q = Channel<ByteArray>(capacity = 6)
        speakerQueue = q
        speakerJob = scope.launch(Dispatchers.IO) {
            for (frameBytes in q) {
                if (!speakerActive) break
                val bb = ByteBuffer.wrap(frameBytes).order(ByteOrder.BIG_ENDIAN)
                bb.get() // 0x0B
                val rate = bb.int.coerceIn(8000, 96000)
                val pcmLen = frameBytes.size - 5
                if (pcmLen <= 0) continue
                val track = ensureSpeakerTrack(rate) ?: continue
                try {
                    track.write(frameBytes, 5, pcmLen)
                } catch (e: Exception) {
                    Log.w(TAG, "Speaker write failed: ${e.message}")
                }
            }
        }
    }

    private fun ensureSpeakerTrack(rate: Int): AudioTrack? {
        synchronized(speakerLock) {
            if (audioTrack != null && speakerSampleRate == rate) {
                return audioTrack
            }
            try {
                audioTrack?.stop()
                audioTrack?.release()
            } catch (_: Exception) {
            }
            val minOut = AudioTrack.getMinBufferSize(
                rate,
                AudioFormat.CHANNEL_OUT_MONO,
                AudioFormat.ENCODING_PCM_16BIT
            ).coerceAtLeast(4096)
            val track = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                AudioTrack.Builder()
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
                    .setBufferSizeInBytes(minOut * 4)
                    .setTransferMode(AudioTrack.MODE_STREAM)
                    .build()
            } else {
                @Suppress("DEPRECATION")
                AudioTrack(
                    AudioManager.STREAM_MUSIC,
                    rate,
                    AudioFormat.CHANNEL_OUT_MONO,
                    AudioFormat.ENCODING_PCM_16BIT,
                    minOut * 4,
                    AudioTrack.MODE_STREAM
                )
            }
            track.play()
            audioTrack = track
            speakerSampleRate = rate
            return track
        }
    }

    private fun initializeAudioRecord() {
        try {
            val rec = AudioRecord(
                MediaRecorder.AudioSource.VOICE_COMMUNICATION,
                sampleRate,
                AudioFormat.CHANNEL_IN_MONO,
                AudioFormat.ENCODING_PCM_16BIT,
                minBuf * 3
            )
            val sid = rec.audioSessionId
            if (AcousticEchoCanceler.isAvailable()) {
                aec = AcousticEchoCanceler.create(sid)?.apply { enabled = true }
            }
            if (NoiseSuppressor.isAvailable()) {
                ns = NoiseSuppressor.create(sid)?.apply { enabled = true }
            }
            if (AutomaticGainControl.isAvailable()) {
                agc = AutomaticGainControl.create(sid)?.apply { enabled = true }
            }
            rec.startRecording()
            audioRecord = rec
        } catch (e: SecurityException) {
            Log.e(TAG, "Microphone permission needed: ${e.message}")
        }
    }

    private fun captureAudio() {
        val audioData = ByteArray(readChunkSize)
        while (isRecording) {
            try {
                val bytesRead = audioRecord?.read(audioData, 0, audioData.size) ?: 0
                if (bytesRead > 0) {
                    // Format: [4-byte BE sampleRate][PCM16 LE bytes] (FlavorCapabilities prepends 0x0A)
                    val out = ByteArray(4 + bytesRead)
                    out[0] = ((sampleRate ushr 24) and 0xff).toByte()
                    out[1] = ((sampleRate ushr 16) and 0xff).toByte()
                    out[2] = ((sampleRate ushr 8) and 0xff).toByte()
                    out[3] = (sampleRate and 0xff).toByte()
                    System.arraycopy(audioData, 0, out, 4, bytesRead)
                    onAudio?.invoke(out)
                }
            } catch (e: Exception) {
                Log.e(TAG, "Read error: ${e.message}")
            }
        }
    }
}
