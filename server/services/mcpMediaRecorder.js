const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { getConnectionRegistry } = require('../sockets/registry');
const { dispatchAgentCommand, isCommandReady } = require('../sockets/dispatchAgent');
const { gatewayEventBus } = require('./mcpGatewayBridge');

const TEMP_DIR = '/tmp/zenvora_mcp_media';
const CLIP_TTL_MS = 10 * 60 * 1000; // 10 minutes max retention on server
const clips = new Map();

function ensureTempDir() {
    try {
        fs.mkdirSync(TEMP_DIR, { recursive: true });
    } catch (_) {}
}

function cleanupExpiredClips() {
    const now = Date.now();
    for (const [id, clip] of clips.entries()) {
        if (clip.expiresAt <= now) {
            try {
                if (fs.existsSync(clip.filePath)) fs.unlinkSync(clip.filePath);
            } catch (_) {}
            clips.delete(id);
        }
    }
}

setInterval(cleanupExpiredClips, 60 * 1000).unref();

function encodeFramesWithFfmpeg(frames, fps, outPath) {
    return new Promise((resolve, reject) => {
        const ff = spawn(
            'ffmpeg',
            [
                '-y',
                '-f', 'image2pipe',
                '-vcodec', 'mjpeg',
                '-r', String(fps),
                '-i', '-',
                '-c:v', 'libx264',
                '-preset', 'ultrafast',
                '-crf', '26',
                '-pix_fmt', 'yuv420p',
                '-movflags', '+faststart',
                outPath,
            ],
            { stdio: ['pipe', 'ignore', 'pipe'] }
        );

        let errText = '';
        ff.stderr.on('data', (d) => {
            if (errText.length < 1000) errText += d.toString();
        });
        ff.on('error', reject);
        ff.on('close', (code) => {
            if (code === 0 && fs.existsSync(outPath)) {
                resolve();
            } else {
                reject(new Error(`ffmpeg exited ${code}: ${errText}`));
            }
        });

        for (const frame of frames) {
            ff.stdin.write(frame);
        }
        ff.stdin.end();
    });
}

/**
 * Record live screen or camera frames from an online device into a temporary server file
 * (fast ultrafast MP4 via ffmpeg, or instant MJPEG fallback), auto-deleted after download or TTL.
 */
async function recordDeviceMedia({
    deviceId,
    userId,
    channel = 'screen',
    durationSeconds = 10,
    fps = 6,
    quality = 'medium',
}) {
    ensureTempDir();
    const registry = getConnectionRegistry();
    const targetId = String(deviceId || '').trim();
    if (!isCommandReady(targetId, registry)) {
        throw Object.assign(new Error(`Device '${targetId}' is offline.`), { status: 503 });
    }

    const durSec = Math.max(2, Math.min(60, Number(durationSeconds) || 10));
    const targetFps = Math.max(1, Math.min(15, Number(fps) || 6));
    const isScreen = channel === 'screen';
    const startAction = isScreen ? 'START_SCREEN_STREAM' : 'START_STREAM';
    const stopAction = isScreen ? 'STOP_SCREEN_STREAM' : 'STOP_STREAM';
    const startPayload = isScreen
        ? { quality, target_fps: targetFps, max_width: 1280 }
        : { fps: targetFps, quality: 75 };

    const frames = [];
    const maxFrames = durSec * targetFps + 10;

    await new Promise((resolve) => {
        const onMedia = ({ deviceId: srcId, channel: ch, payload }) => {
            if (srcId.toLowerCase() !== targetId.toLowerCase()) return;
            if (ch !== channel) return;
            if (!payload || payload.length < 100) return;
            const jpeg =
                payload.length >= 2 && payload[0] === 0xff && payload[1] === 0xd8
                    ? payload
                    : payload.subarray(1);
            if (jpeg.length >= 2 && jpeg[0] === 0xff && jpeg[1] === 0xd8 && frames.length < maxFrames) {
                frames.push(Buffer.from(jpeg));
            }
        };

        gatewayEventBus.on('media_frame', onMedia);
        dispatchAgentCommand(targetId, startAction, startPayload, registry);

        setTimeout(() => {
            gatewayEventBus.off('media_frame', onMedia);
            try {
                dispatchAgentCommand(targetId, stopAction, {}, registry);
            } catch (_) {}
            resolve();
        }, durSec * 1000);
    });

    if (frames.length === 0) {
        throw Object.assign(
            new Error(`No ${channel} frames received from '${targetId}' during ${durSec}s recording.`),
            { status: 504 }
        );
    }

    const clipId = `rec_${channel}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const mp4Path = path.join(TEMP_DIR, `${clipId}.mp4`);
    let finalPath = mp4Path;
    let mimeType = 'video/mp4';

    try {
        await encodeFramesWithFfmpeg(frames, targetFps, mp4Path);
    } catch (_) {
        // Fallback: instant raw MJPEG concatenation (zero dependency)
        finalPath = path.join(TEMP_DIR, `${clipId}.mjpeg`);
        mimeType = 'video/x-motion-jpeg';
        fs.writeFileSync(finalPath, Buffer.concat(frames));
    }

    const stat = fs.statSync(finalPath);
    const downloadToken = crypto
        .createHmac('sha256', process.env.JWT_SECRET || process.env.NEXTAUTH_SECRET || 'zenvora-mcp-media-secret')
        .update(clipId)
        .digest('hex')
        .slice(0, 32);
    const clip = {
        clipId,
        userId: String(userId || ''),
        deviceId: targetId,
        channel,
        filePath: finalPath,
        mimeType,
        bytes: stat.size,
        frameCount: frames.length,
        durationSeconds: durSec,
        downloadToken,
        createdAt: Date.now(),
        expiresAt: Date.now() + CLIP_TTL_MS,
    };
    clips.set(clipId, clip);

    const baseUrl = String(process.env.NEXT_PUBLIC_APP_URL || process.env.APP_URL || '').replace(/\/+$/, '');
    const relativePath = `/mcp/media/${clipId}?consume=1&dt=${downloadToken}`;

    return {
        clipId,
        deviceId: targetId,
        channel,
        mimeType,
        bytes: stat.size,
        frameCount: frames.length,
        durationSeconds: durSec,
        downloadUrl: baseUrl ? `${baseUrl}${relativePath}` : relativePath,
        expiresInSeconds: Math.round(CLIP_TTL_MS / 1000),
    };
}

function buildWavHeader(dataBytes, sampleRate = 48000, channels = 1, bitsPerSample = 16) {
    const buf = Buffer.alloc(44);
    const byteRate = sampleRate * channels * (bitsPerSample / 8);
    const blockAlign = channels * (bitsPerSample / 8);
    buf.write('RIFF', 0);
    buf.writeUInt32LE(36 + dataBytes, 4);
    buf.write('WAVE', 8);
    buf.write('fmt ', 12);
    buf.writeUInt32LE(16, 16); // PCM chunk size
    buf.writeUInt16LE(1, 20); // PCM format
    buf.writeUInt16LE(channels, 22);
    buf.writeUInt32LE(sampleRate, 24);
    buf.writeUInt32LE(byteRate, 28);
    buf.writeUInt16LE(blockAlign, 32);
    buf.writeUInt16LE(bitsPerSample, 34);
    buf.write('data', 36);
    buf.writeUInt32LE(dataBytes, 40);
    return buf;
}

function registerClip({ clipId, userId, deviceId, channel, filePath, mimeType, frameCount, durationSeconds }) {
    const stat = fs.statSync(filePath);
    const downloadToken = crypto
        .createHmac('sha256', process.env.JWT_SECRET || process.env.NEXTAUTH_SECRET || 'zenvora-mcp-media-secret')
        .update(clipId)
        .digest('hex')
        .slice(0, 32);
    const clip = {
        clipId,
        userId: String(userId || ''),
        deviceId,
        channel,
        filePath,
        mimeType,
        bytes: stat.size,
        frameCount,
        durationSeconds,
        downloadToken,
        createdAt: Date.now(),
        expiresAt: Date.now() + CLIP_TTL_MS,
    };
    clips.set(clipId, clip);

    const baseUrl = String(process.env.NEXT_PUBLIC_APP_URL || process.env.APP_URL || '').replace(/\/+$/, '');
    const relativePath = `/mcp/media/${clipId}?consume=1&dt=${downloadToken}`;

    return {
        clipId,
        deviceId,
        channel,
        mimeType,
        bytes: stat.size,
        frameCount,
        durationSeconds,
        downloadUrl: baseUrl ? `${baseUrl}${relativePath}` : relativePath,
        expiresInSeconds: Math.round(CLIP_TTL_MS / 1000),
    };
}

/**
 * Record live microphone/system PCM audio from an online device into a temporary WAV file.
 */
async function recordDeviceAudio({
    deviceId,
    userId,
    durationSeconds = 8,
    includeMic = true,
    includeSystem = false,
}) {
    ensureTempDir();
    const registry = getConnectionRegistry();
    const targetId = String(deviceId || '').trim();
    if (!isCommandReady(targetId, registry)) {
        throw Object.assign(new Error(`Device '${targetId}' is offline.`), { status: 503 });
    }

    const durSec = Math.max(2, Math.min(60, Number(durationSeconds) || 8));
    const pcmChunks = [];
    let detectedRate = 48000;

    await new Promise((resolve) => {
        const onAudio = ({ deviceId: srcId, channel: ch, payload }) => {
            if (srcId.toLowerCase() !== targetId.toLowerCase()) return;
            if (ch !== 'audio') return;
            if (!payload || payload.length < 7) return;
            if (payload[0] !== 0x0a) return;
            const rate = payload.readUInt32BE(1);
            if (rate >= 8000 && rate <= 96000) detectedRate = rate;
            pcmChunks.push(Buffer.from(payload.subarray(5)));
        };

        gatewayEventBus.on('media_frame', onAudio);
        dispatchAgentCommand(
            targetId,
            'START_AUDIO_STREAM',
            { include_mic: Boolean(includeMic), include_system: Boolean(includeSystem) },
            registry
        );

        setTimeout(() => {
            gatewayEventBus.off('media_frame', onAudio);
            try {
                dispatchAgentCommand(targetId, 'STOP_AUDIO_STREAM', {}, registry);
            } catch (_) {}
            resolve();
        }, durSec * 1000);
    });

    if (pcmChunks.length === 0) {
        throw Object.assign(
            new Error(`No audio frames received from '${targetId}' during ${durSec}s recording.`),
            { status: 504 }
        );
    }

    const pcm = Buffer.concat(pcmChunks);
    const clipId = `rec_audio_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const wavPath = path.join(TEMP_DIR, `${clipId}.wav`);
    const header = buildWavHeader(pcm.length, detectedRate, 1, 16);
    fs.writeFileSync(wavPath, Buffer.concat([header, pcm]));

    return {
        ...registerClip({
            clipId,
            userId,
            deviceId: targetId,
            channel: 'audio',
            filePath: wavPath,
            mimeType: 'audio/wav',
            frameCount: pcmChunks.length,
            durationSeconds: durSec,
        }),
        sampleRate: detectedRate,
    };
}

function getMediaClip(clipId) {
    cleanupExpiredClips();
    return clips.get(String(clipId || '')) || null;
}

function deleteMediaClip(clipId) {
    const id = String(clipId || '');
    const clip = clips.get(id);
    if (!clip) return false;
    try {
        if (fs.existsSync(clip.filePath)) fs.unlinkSync(clip.filePath);
    } catch (_) {}
    clips.delete(id);
    return true;
}

module.exports = {
    recordDeviceMedia,
    recordDeviceAudio,
    getMediaClip,
    deleteMediaClip,
};
