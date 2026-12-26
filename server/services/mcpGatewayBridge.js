const { EventEmitter } = require('events');
const { getConnectionRegistry } = require('../sockets/registry');
const { dispatchAgentCommand, isCommandReady } = require('../sockets/dispatchAgent');

const gatewayEventBus = new EventEmitter();
gatewayEventBus.setMaxListeners(200);

function emitAgentPacket(deviceId, packet) {
    if (!deviceId || !packet || typeof packet !== 'object') return;
    try {
        gatewayEventBus.emit('agent_packet', {
            deviceId: String(deviceId),
            packet,
            at: Date.now(),
        });
    } catch (_) {}
}

function isDeviceOnline(deviceId) {
    const registry = getConnectionRegistry();
    return isCommandReady(deviceId, registry);
}

/**
 * Dispatch a command to a live agent and wait for a matching response packet
 * (e.g. sys_ack, file_result, shell_output, etc.).
 */
function dispatchAndWait(deviceId, action, payload = {}, matcher = null, timeoutMs = 12000) {
    const registry = getConnectionRegistry();
    const targetId = String(deviceId || '').trim();
    if (!isCommandReady(targetId, registry)) {
        return Promise.reject(
            Object.assign(new Error(`Device '${targetId}' is offline or not connected to gateway.`), { status: 503 })
        );
    }

    return new Promise((resolve, reject) => {
        let settled = false;
        const cleanup = () => {
            settled = true;
            clearTimeout(timer);
            gatewayEventBus.off('agent_packet', onPacket);
        };

        const onPacket = ({ deviceId: srcId, packet }) => {
            if (settled) return;
            if (srcId.toLowerCase() !== targetId.toLowerCase()) return;
            if (typeof matcher === 'function') {
                if (matcher(packet)) {
                    cleanup();
                    resolve(packet);
                }
            } else if (
                packet.type === 'sys_ack' ||
                packet.type === 'sys_error' ||
                packet.action === action
            ) {
                cleanup();
                resolve(packet);
            }
        };

        const timer = setTimeout(() => {
            if (settled) return;
            cleanup();
            reject(
                Object.assign(
                    new Error(`Timed out after ${timeoutMs}ms waiting for '${action}' response from '${targetId}'.`),
                    { status: 504 }
                )
            );
        }, timeoutMs);

        gatewayEventBus.on('agent_packet', onPacket);
        const sent = dispatchAgentCommand(targetId, action, payload, registry);
        if (!sent.ok) {
            cleanup();
            reject(
                Object.assign(new Error(`Failed to dispatch '${action}' to '${targetId}': ${sent.reason}`), {
                    status: 502,
                })
            );
        }
    });
}

function emitMediaFrame(deviceId, channel, payloadBuf) {
    if (!deviceId || !payloadBuf) return;
    try {
        const buf = Buffer.isBuffer(payloadBuf) ? payloadBuf : Buffer.from(payloadBuf);
        gatewayEventBus.emit('media_frame', {
            deviceId: String(deviceId),
            channel: String(channel || 'screen'),
            payload: buf,
            at: Date.now(),
        });
    } catch (_) {}
}

/**
 * Strip ANSI escape sequences from PTY output for clean AI consumption.
 */
function stripAnsi(str) {
    return String(str || '').replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\r/g, '');
}

/**
 * Capture a fresh JPEG screenshot directly from the target device (no LLM key needed).
 */
async function captureScreenshotOnDevice(deviceId, timeoutMs = 12000) {
    const registry = getConnectionRegistry();
    const targetId = String(deviceId || '').trim();
    if (!isCommandReady(targetId, registry)) {
        throw Object.assign(new Error(`Device '${targetId}' is offline or not connected to gateway.`), { status: 503 });
    }

    return new Promise((resolve, reject) => {
        let settled = false;
        let capturedBuf = null;
        let telemetry = null;

        const finish = () => {
            if (settled || !capturedBuf) return;
            settled = true;
            clearTimeout(timer);
            gatewayEventBus.off('media_frame', onMedia);
            gatewayEventBus.off('agent_packet', onPacket);
            const jpeg =
                capturedBuf.length >= 2 && capturedBuf[0] === 0xff && capturedBuf[1] === 0xd8
                    ? capturedBuf
                    : capturedBuf.subarray(1);
            resolve({
                deviceId: targetId,
                mimeType: 'image/jpeg',
                bytes: jpeg.length,
                base64: jpeg.toString('base64'),
                telemetry,
            });
        };

        const onMedia = ({ deviceId: srcId, channel, payload }) => {
            if (settled) return;
            if (srcId.toLowerCase() !== targetId.toLowerCase()) return;
            if (channel && channel !== 'screen') return;
            if (!payload || payload.length < 100) return;
            capturedBuf = payload;
            finish();
        };

        const onPacket = ({ deviceId: srcId, packet }) => {
            if (settled) return;
            if (srcId.toLowerCase() !== targetId.toLowerCase()) return;
            if (packet?.action === 'CAPTURE_SCREENSHOT' || packet?.type === 'screen_telemetry') {
                telemetry = packet;
                if (packet.status === 'error' || packet.type === 'sys_error') {
                    settled = true;
                    clearTimeout(timer);
                    gatewayEventBus.off('media_frame', onMedia);
                    gatewayEventBus.off('agent_packet', onPacket);
                    reject(new Error(packet.message || 'Screen capture failed on device.'));
                }
            }
        };

        const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            gatewayEventBus.off('media_frame', onMedia);
            gatewayEventBus.off('agent_packet', onPacket);
            reject(
                Object.assign(
                    new Error(`Timed out after ${timeoutMs}ms waiting for screenshot from '${targetId}'.`),
                    { status: 504 }
                )
            );
        }, timeoutMs);

        gatewayEventBus.on('media_frame', onMedia);
        gatewayEventBus.on('agent_packet', onPacket);

        const sent = dispatchAgentCommand(targetId, 'CAPTURE_SCREENSHOT', {}, registry);
        if (!sent.ok) {
            settled = true;
            clearTimeout(timer);
            gatewayEventBus.off('media_frame', onMedia);
            gatewayEventBus.off('agent_packet', onPacket);
            reject(new Error(`Failed to dispatch CAPTURE_SCREENSHOT to '${targetId}': ${sent.reason}`));
        }
    });
}

/**
 * Capture a fresh JPEG photo directly from the target device's camera (no LLM key needed).
 */
async function captureCameraOnDevice(deviceId, timeoutMs = 15000) {
    const registry = getConnectionRegistry();
    const targetId = String(deviceId || '').trim();
    if (!isCommandReady(targetId, registry)) {
        throw Object.assign(new Error(`Device '${targetId}' is offline or not connected to gateway.`), { status: 503 });
    }

    return new Promise((resolve, reject) => {
        let settled = false;
        let latestBuf = null;
        let frameCount = 0;
        let settleTimer = null;

        const stopCameraStream = () => {
            try {
                dispatchAgentCommand(targetId, 'STOP_STREAM', {}, registry);
            } catch (_) {}
        };

        const finalize = () => {
            if (settled || !latestBuf) return;
            settled = true;
            clearTimeout(timer);
            if (settleTimer) clearTimeout(settleTimer);
            gatewayEventBus.off('media_frame', onMedia);
            gatewayEventBus.off('agent_packet', onPacket);
            stopCameraStream();
            const jpeg =
                latestBuf.length >= 2 && latestBuf[0] === 0xff && latestBuf[1] === 0xd8
                    ? latestBuf
                    : latestBuf.subarray(1);
            resolve({
                deviceId: targetId,
                mimeType: 'image/jpeg',
                bytes: jpeg.length,
                base64: jpeg.toString('base64'),
            });
        };

        const recordFrame = (buf) => {
            if (settled || !buf || buf.length < 100) return;
            latestBuf = buf;
            frameCount += 1;
            // Allow Mac/webcam auto-exposure & white-balance ~1.2s / 8 frames to brighten up
            if (!settleTimer) {
                settleTimer = setTimeout(finalize, 1300);
            }
            if (frameCount >= 8) {
                finalize();
            }
        };

        const onMedia = ({ deviceId: srcId, channel, payload }) => {
            if (settled) return;
            if (srcId.toLowerCase() !== targetId.toLowerCase()) return;
            if (channel !== 'camera') return;
            recordFrame(payload);
        };

        const onPacket = ({ deviceId: srcId, packet }) => {
            if (settled) return;
            if (srcId.toLowerCase() !== targetId.toLowerCase()) return;
            const status = String(packet?.status || '');
            if (status === 'CAMERA_BLOCKED' || status === 'NO_CAMERA_HARDWARE' || packet?.type === 'sys_error') {
                settled = true;
                clearTimeout(timer);
                if (settleTimer) clearTimeout(settleTimer);
                gatewayEventBus.off('media_frame', onMedia);
                gatewayEventBus.off('agent_packet', onPacket);
                stopCameraStream();
                reject(new Error(packet?.message || status || 'Camera capture failed on device.'));
                return;
            }
            const b64 = packet?.live_frame || packet?.live_frame_b64 || packet?.metrics?.live_frame;
            if (typeof b64 === 'string' && b64.length > 100) {
                const clean = b64.replace(/^data:image\/\w+;base64,/, '');
                recordFrame(Buffer.from(clean, 'base64'));
            }
        };

        const timer = setTimeout(() => {
            if (settled) return;
            if (latestBuf) {
                finalize();
                return;
            }
            settled = true;
            if (settleTimer) clearTimeout(settleTimer);
            gatewayEventBus.off('media_frame', onMedia);
            gatewayEventBus.off('agent_packet', onPacket);
            stopCameraStream();
            reject(
                Object.assign(
                    new Error(`Timed out after ${timeoutMs}ms waiting for camera snapshot from '${targetId}'.`),
                    { status: 504 }
                )
            );
        }, timeoutMs);

        gatewayEventBus.on('media_frame', onMedia);
        gatewayEventBus.on('agent_packet', onPacket);

        // Start brief camera stream so sensor auto-exposure warms up before capturing final frame
        const sent = dispatchAgentCommand(targetId, 'START_STREAM', { fps: 12, quality: 82 }, registry);
        if (!sent.ok) {
            settled = true;
            clearTimeout(timer);
            gatewayEventBus.off('media_frame', onMedia);
            gatewayEventBus.off('agent_packet', onPacket);
            reject(new Error(`Failed to dispatch START_STREAM to '${targetId}': ${sent.reason}`));
        }
    });
}

/**
 * Run a command in a temporary PTY shell session on the target device and collect stdout/stderr.
 */
async function runShellCommandOnDevice(deviceId, command, timeoutMs = 12000) {
    const registry = getConnectionRegistry();
    const targetId = String(deviceId || '').trim();
    if (!isCommandReady(targetId, registry)) {
        throw Object.assign(new Error(`Device '${targetId}' is offline.`), { status: 503 });
    }

    const sessionId = `mcp-sh-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const startMarker = `__ZVMCP_START_${Math.random().toString(36).slice(2, 8)}__`;
    const doneMarker = `__ZVMCP_DONE_${Math.random().toString(36).slice(2, 8)}__`;
    const chunks = [];
    let exitCode = null;
    let commandSent = false;

    return new Promise((resolve, reject) => {
        let settled = false;
        const finish = (timedOut = false) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            clearTimeout(idleTimer);
            gatewayEventBus.off('agent_packet', onPacket);
            try {
                dispatchAgentCommand(targetId, 'PTY_CLOSE', { shellId: sessionId }, registry);
            } catch (_) {}

            let raw = stripAnsi(chunks.join(''));
            const doneLineRe = new RegExp(`(?:^|\\n)${doneMarker}:(\\d+)`);
            const m = raw.match(doneLineRe);
            if (m) {
                exitCode = Number(m[1]);
                raw = raw.slice(0, m.index);
            }
            const startLineRe = new RegExp(`(?:^|\\n)${startMarker}\\s*(?:\\n|$)`);
            const sm = raw.match(startLineRe);
            if (sm) {
                raw = raw.slice(sm.index + sm[0].length);
            }
            const output = raw.trim();

            resolve({
                sessionId,
                command,
                exitCode,
                timedOut,
                output,
            });
        };

        let idleTimer = setTimeout(() => finish(false), Math.min(timeoutMs, 5000));
        const timer = setTimeout(() => finish(true), timeoutMs);

        const sendCommand = () => {
            if (commandSent || settled) return;
            commandSent = true;
            const wrapped = `printf "${startMarker}\\n"\n${command}\nprintf "\\n${doneMarker}:%d\\n" $?\n`;
            dispatchAgentCommand(targetId, 'PTY_INPUT', { shellId: sessionId, data: wrapped }, registry);
        };

        const onPacket = ({ deviceId: srcId, packet }) => {
            if (settled) return;
            if (srcId.toLowerCase() !== targetId.toLowerCase()) return;
            const t = String(packet.type || '');
            const act = String(packet.action || '');
            const pktSid = packet.shell?.shellId || packet.shellId || '';
            if (pktSid && pktSid !== sessionId) return;

            if (!commandSent && t === 'shell_output_chunk') {
                clearTimeout(sendTimer);
                setTimeout(sendCommand, 80);
            }

            if (
                t === 'shell_output_chunk' ||
                t === 'shell_output' ||
                t === 'shell_data' ||
                t === 'terminal_output' ||
                act === 'SHELL_OUTPUT'
            ) {
                const text = String(
                    packet.shell?.chunk ??
                    packet.shell?.output ??
                    packet.data ??
                    packet.output ??
                    packet.stdout ??
                    packet.chunk ??
                    ''
                );
                if (text) {
                    chunks.push(text);
                    const combined = stripAnsi(chunks.join(''));
                    if (new RegExp(`${doneMarker}:\\d+`).test(combined)) {
                        finish(false);
                        return;
                    }
                }
                if (packet.shell?.running === false && commandSent) {
                    finish(false);
                    return;
                }
                clearTimeout(idleTimer);
                idleTimer = setTimeout(() => finish(false), 1200);
            } else if (t === 'shell_exit' || act === 'SHELL_EXIT') {
                finish(false);
            }
        };

        gatewayEventBus.on('agent_packet', onPacket);

        const started = dispatchAgentCommand(
            targetId,
            'PTY_START',
            { shellId: sessionId, cols: 160, rows: 40 },
            registry
        );
        if (!started.ok) {
            clearTimeout(timer);
            clearTimeout(idleTimer);
            gatewayEventBus.off('agent_packet', onPacket);
            reject(new Error(`Failed to start PTY shell on '${targetId}'`));
            return;
        }

        const sendTimer = setTimeout(sendCommand, 500);
    });
}

module.exports = {
    gatewayEventBus,
    emitAgentPacket,
    emitMediaFrame,
    isDeviceOnline,
    dispatchAndWait,
    captureScreenshotOnDevice,
    captureCameraOnDevice,
    runShellCommandOnDevice,
};
