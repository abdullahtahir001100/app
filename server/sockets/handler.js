// Active live client connection pointers cache mapping tracker
const { getConnectionRegistry } = require('./registry');
const activeConnections = getConnectionRegistry();

// Geo fallback: server-side IP lookup when agent doesn't send location
const { fetchGeoFromIp, isPrivateIp } = require('../utils/geoFallback');

const { handleCameraCommand, handleCameraTelemetry, broadcastBinaryFrame } = require('./cameraHandler');
const {
    handleScreenCommand,
    handleScreenTelemetry,
    broadcastScreenBinaryFrame,
    isScreenBinaryFrame
} = require('./screenHandler');
const {
    FILE_ACTION_TOKENS,
    handleFileCommand,
    handleFileTelemetry,
    isFileBinaryFrame,
    broadcastFileBinaryFrame
} = require('./fileHandler');
const { handleShellCommand, SHELL_ACTION_TOKENS } = require('./shellHandler');
const Device = require('../models/Device');
const {
    isHistoryCommand,
    isHistoryAgentResponse,
    handleHistoryAgentResponse,
    extractDeviceIdFromAgentSocket
} = require('./historyHandler');
const { userOwnsDevice, verifyAgentToken } = require('../services/authService');
const { overlayDeviceStatus, looksAndroidDevice, recordAndroidBeat } = require('../services/androidBeat');
const { isCommandReady } = require('./dispatchAgent');
const { logMsg, msgText, Z } = require('../utils/messages');
const {
    extractOwnerUserId,
    sendToOwnerDashboards,
    forwardPacketToDashboards,
    broadcastOwnerBinary,
} = require('./fanout');

const CAMERA_ACTION_TOKENS = [
    'SWITCH_CAMERA',
    'LIST_CAMERAS',
    'PROBE_HARDWARE',
    'SET_HARDWARE_PARAMETER',
    'SET_FLASH_STATE',
    'FETCH_TELEMETRY',
    'CAPTURE_SNAPSHOT',
    'START_RECORDING',
    'STOP_RECORDING',
    'FETCH_LATEST_MEDIA',
    'START_STREAM',
    'STOP_STREAM',
    'WEBRTC_SIGNAL'
];

const SCREEN_ACTION_TOKENS = [
    'PROBE_DISPLAYS',
    'LIST_DISPLAYS',
    'SWITCH_DISPLAY',
    'START_SCREEN_STREAM',
    'STOP_SCREEN_STREAM',
    'HARD_STOP_SCREEN_STREAM',
    'CAPTURE_SCREENSHOT',
    'FETCH_SCREEN_TELEMETRY',
    'SET_DISPLAY_BRIGHTNESS',
    'SET_SYSTEM_VOLUME',
    'SEND_TEXT_INPUT',
    'LOCK_SCREEN',
    'OPEN_SETTINGS',
    'SET_SCREEN_QUALITY',
    'REMOTE_MOUSE_MOVE',
    'REMOTE_MOUSE_DOWN',
    'REMOTE_MOUSE_UP',
    'REMOTE_MOUSE_WHEEL',
    'REMOTE_KEY_DOWN',
    'REMOTE_KEY_UP',
    'WEBRTC_SIGNAL'
];

const FRAME_STREAM = 0x01;
const FRAME_SNAPSHOT = 0x02;
const FRAME_RAW_RGB = 0x03;
const FRAME_AUDIO_STREAM = 0x0A;
/** Dashboard → agent: play PCM on remote speakers */
const FRAME_AUDIO_PLAY = 0x0B;
/** Dashboard binary envelope: [0xFD][idLen][deviceId utf8][inner frame...] */
const FRAME_TO_AGENT = 0xFD;

/** userId -> { devices: Set<string>, at: number } */
const ownershipCache = new Map();
/** deviceId -> last dashboard metrics push ts */
const lastMetricsPushAt = new Map();
/** deviceId -> pending mongo update */
const pendingMetricsDb = new Map();
let metricsDbFlushTimer = null;
/** userId -> { devices, at } */
const deviceOptionsCache = new Map();

function rememberOwnership(userId, deviceId) {
    if (!userId || !deviceId) return;
    const key = String(userId);
    let entry = ownershipCache.get(key);
    if (!entry) {
        entry = { devices: new Set(), at: Date.now() };
        ownershipCache.set(key, entry);
    }
    entry.devices.add(String(deviceId));
    entry.at = Date.now();
}

/** Remove deviceId from every user's ownership set (re-pair / ownership transfer). */
function clearOwnershipForDevice(deviceId) {
    const id = String(deviceId || '');
    if (!id) return;
    for (const entry of ownershipCache.values()) {
        entry.devices.delete(id);
    }
}

/**
 * Upsert device by deviceId only — one row per physical agent.
 * Transfers ownership when re-paired under a different user.
 */
async function upsertDeviceExclusive(deviceId, update, ownerUserId) {
    const id = String(deviceId || '');
    if (!id) return;
    const { isMysql, getMysqlAdapter } = require('../db/DatabaseFactory');
    const dbType = isMysql() ? 'MySQL' : 'MongoDB';
    if (isMysql()) {
        const setDoc = { ...update };
        if (ownerUserId) setDoc.userId = ownerUserId;
        await getMysqlAdapter().upsertDevice(id, setDoc);
    } else {
        const setDoc = { ...update, deviceId: id };
        if (ownerUserId) setDoc.userId = ownerUserId;
        await Device.updateOne({ deviceId: id }, { $set: setDoc }, { upsert: true });
        if (ownerUserId) {
            await Device.deleteMany({
                deviceId: id,
                userId: { $ne: ownerUserId },
            }).catch(() => {});
        }
    }
    try {
        require('../services/liveLogBus').push({
            channel: 'db',
            level: 'ok',
            message: `[DB:PERSIST] Upsert device ${id}: status=${update.status || 'online'} platform=${update.platform || '-'} cpu=${update.cpu || '-'} bat=${update.battery ?? '-'}% [${dbType}]`,
            deviceId: id,
            userId: ownerUserId || null,
            meta: { platform: update.platform, status: update.status, db: dbType }
        });
    } catch (_) {}
}

/**
 * Live online agents for a specific owner.
 * FAIL CLOSED: missing userId returns [] unless opts.seeAll === true (verified admin only).
 */
function getLiveDeviceOptions(userId = null, opts = {}) {
    const seeAll = opts.seeAll === true;
    if (!seeAll && !userId) return [];

    return Array.from(activeConnections.entries())
        .filter(([key, socket]) => {
            if (!key.startsWith('AGENT_') && !key.startsWith('DEVICE_')) return false;
            if (socket?.readyState !== 1) return false;
            const auth = socket?.authContext;
            if (!auth || auth.kind !== 'agent') return false;
            const deviceId = String(key.replace(/^AGENT_/, '').replace(/^DEVICE_/, ''));
            if (socket._placeholder === true) {
                return isCommandReady(deviceId, activeConnections);
            }
            if (seeAll) return true;
            const owner = String(auth.userId || '').trim();
            if (!owner) return false; // unowned agent never shown to normal users
            return owner === String(userId);
        })
        .map(([key, socket]) => {
            const deviceId = String(key.replace(/^AGENT_/, '').replace(/^DEVICE_/, ''));
            if (userId) rememberOwnership(userId, deviceId);
            const hostname = socket?.authContext?.hostname || deviceId;
            return {
                value: deviceId,
                label: hostname,
                role: 'AGENT',
                status: 'online',
            };
        });
}

/**
 * Device list for dashboards.
 * FAIL CLOSED: missing userId returns [] unless opts.seeAll === true.
 */
async function getDeviceOptions(userId = null, opts = {}) {
    const seeAll = opts.seeAll === true;
    if (!seeAll && !userId) return [];

    const cacheKey = seeAll ? '__all__' : String(userId);
    const cached = deviceOptionsCache.get(cacheKey);
    if (cached && Date.now() - cached.at < 8000) {
        const liveIds = new Set(getLiveDeviceOptions(userId, { seeAll }).map((d) => d.value));
        return cached.devices.map((d) => {
            const live = liveIds.has(d.value);
            const status = overlayDeviceStatus(d.value, d.platform, d.lastAndroidBeatAt, live, activeConnections);
            return {
                ...d,
                status,
                role: status === 'online' ? 'AGENT' : 'DEVICE',
            };
        });
    }

    const liveDevices = getLiveDeviceOptions(userId, { seeAll });
    const liveDeviceIds = new Set(liveDevices.map((device) => String(device.value)));
    const query = seeAll ? {} : { userId };
    const { isMysql, getMysqlAdapter } = require('../db/DatabaseFactory');
    let allDevices;
    if (isMysql()) {
        allDevices = await getMysqlAdapter().listDevices(seeAll ? {} : { userId });
    } else {
        allDevices = await Device.find(query)
            .select('deviceId hostname platform localIp publicIp clientPort agentVersion battery storage lastSeen lastAndroidBeatAt network username userId latitude longitude country region city isp timezone osVersion architecture cpu ram')
            .sort({ lastSeen: -1 })
            .lean()
            .maxTimeMS(2500);
    }

    const devices = allDevices.map((device) => {
        const deviceId = String(device.deviceId || '');
        const isLive = liveDeviceIds.has(deviceId);
        if (userId && isLive) rememberOwnership(userId, deviceId);
        return {
            value: deviceId,
            label: device.hostname || deviceId,
            role: overlayDeviceStatus(deviceId, device.platform, device.lastAndroidBeatAt, isLive, activeConnections) === 'online' ? 'AGENT' : 'DEVICE',
            status: overlayDeviceStatus(deviceId, device.platform, device.lastAndroidBeatAt, isLive, activeConnections),
            platform: device.platform && device.platform !== 'unknown' ? device.platform : '',
            localIp: device.localIp || '',
            publicIp: device.publicIp || '',
            clientPort: typeof device.clientPort === 'number' ? device.clientPort : 0,
            agentVersion: device.agentVersion || '1.1',
            battery: typeof device.battery === 'number' ? device.battery : null,
            storage: typeof device.storage === 'number' ? device.storage : null,
            lastSeen: device.lastSeen ? new Date(device.lastSeen).toISOString() : null,
            lastAndroidBeatAt: device.lastAndroidBeatAt || null,
            network: device.network || '',
            hostname: device.hostname || '',
            username: device.username || '',
            latitude: typeof device.latitude === 'number' ? device.latitude : null,
            longitude: typeof device.longitude === 'number' ? device.longitude : null,
            country: device.country || '',
            region: device.region || '',
            city: device.city || '',
            isp: device.isp || '',
            timezone: device.timezone || '',
            osVersion: device.osVersion || '',
            architecture: device.architecture || '',
            cpu: device.cpu || '',
            ram: typeof device.ram === 'number' ? device.ram : null,
        };
    });

    deviceOptionsCache.set(cacheKey, { devices, at: Date.now() });
    return devices;
}

function clearDeviceCache() {
    deviceOptionsCache.clear();
}

function isPrivilegedDashboardUser(user) {
    if (!user) return false;
    if (String(user.role || '') === 'admin') return true;
    return Array.isArray(user.pages) && user.pages.includes('devices.any');
}

let lastBroadcastAt = 0;
let lastBroadcastPayload = null;
let broadcastInFlight = false;

/**
 * @param {{ force?: boolean }} [options]
 */
async function broadcastDeviceList(options = {}) {
    const force = options.force === true;
    const now = Date.now();
    if (!force && now - lastBroadcastAt < 30000) {
        return lastBroadcastPayload;
    }
    if (broadcastInFlight) return lastBroadcastPayload;
    broadcastInFlight = true;
    lastBroadcastAt = now;

    try {
        const dashboardSockets = Array.from(activeConnections.entries()).filter(([key, clientSocket]) => {
            return key.startsWith('DASHBOARD_') && clientSocket.readyState === 1;
        });

        for (const [, clientSocket] of dashboardSockets) {
            const user = clientSocket?.authContext?.kind === 'user' ? clientSocket.authContext.user : null;
            const userId = user?.id ? String(user.id) : null;
            if (!userId) continue; // never broadcast a global list to an unauthenticated dashboard

            const seeAll = isPrivilegedDashboardUser(user);
            const devices = await getDeviceOptions(userId, { seeAll });
            const payload = JSON.stringify({
                type: 'device_list_update',
                devices
            });
            lastBroadcastPayload = payload;
            try {
                clientSocket.send(payload);
            } catch (_) {
                // ignore
            }
        }
    } finally {
        broadcastInFlight = false;
    }

    return lastBroadcastPayload;
}

/** Instant register ack — live agents only, no Mongo wait. */
function sendReadyWithLiveDevices(ws, userId, opts = {}) {
    const seeAll = opts.seeAll === true && Boolean(userId);
    if (!userId && !seeAll) {
        try {
            ws.send(JSON.stringify({ type: 'sys_ack', status: 'ready', devices: [] }));
        } catch (_) {}
        return;
    }
    const live = getLiveDeviceOptions(userId, { seeAll });
    try {
        ws.send(JSON.stringify({
            type: 'sys_ack',
            status: 'ready',
            devices: live
        }));
    } catch (_) {}

    void getDeviceOptions(userId, { seeAll }).then((devices) => {
        if (ws.readyState !== 1) return;
        try {
            ws.send(JSON.stringify({ type: 'device_list_update', devices }));
        } catch (_) {}
    }).catch(() => {});
}

/** Push live online set to owner dashboards without waiting on Mongo. */
function pushLiveDeviceSnapshot(userId) {
    if (!userId) return;
    const live = getLiveDeviceOptions(userId);
    sendToOwnerDashboards(activeConnections, userId, {
        type: 'device_list_update',
        devices: live,
    });
    void getDeviceOptions(userId).then((devices) => {
        sendToOwnerDashboards(activeConnections, userId, {
            type: 'device_list_update',
            devices,
        });
    }).catch(() => {});
}


function logDashboardFanout(packet, owner, count) {
    if (!count || count <= 0) return;
    const type = packet?.type || packet?.action || 'telemetry';
    // Skip high frequency stream frames to avoid noisy logs
    if (type === 'screen_telemetry_stream' || type === 'camera_telemetry_stream') return;
    try {
        const deviceId = packet?.deviceId || packet?.senderAgentId || packet?.senderId || null;
        require('../services/liveLogBus').push({
            channel: 'node',
            level: 'info',
            message: `[NODE:REACT] Fanout ${type} from device ${deviceId || 'agent'} to ${count} dashboard(s)`,
            deviceId,
            userId: owner || null,
            meta: { type, recipients: count }
        });
    } catch (_) {}
}

function getShellResponsePayload(packet) {
    if (!packet || typeof packet !== 'object') return null;

    if (packet.shell && typeof packet.shell === 'object') {
        return packet.shell;
    }

    if (typeof packet.stdout === 'string' || typeof packet.stderr === 'string') {
        return {
            command: typeof packet.command === 'string' ? packet.command : '',
            exit_code: typeof packet.exit_code === 'number' ? packet.exit_code : null,
            stdout: typeof packet.stdout === 'string' ? packet.stdout : '',
            stderr: typeof packet.stderr === 'string' ? packet.stderr : '',
            timed_out: typeof packet.timed_out === 'boolean' ? packet.timed_out : false,
        };
    }

    return null;
}

function isShellResponsePacket(packet) {
    if (!packet || typeof packet !== 'object') return false;
    if (packet.channel === 'files' || packet.channel === 'camera' || packet.channel === 'screen') return false;
    if (packet.file_result) return false;
    if (packet.hardware_metrics) return false;
    if (packet.type === 'shell_output') return true;
    if (packet.shell && typeof packet.shell === 'object') return true;
    const action = String(packet.action || packet.last_action || '');
    return action === 'SHELL_EXECUTE' || action === 'SHELL_EXECUTE_RAW';
}

function toBuffer(message) {
    if (Buffer.isBuffer(message)) return message;
    if (typeof message === 'string') return Buffer.from(message);
    if (message instanceof ArrayBuffer) return Buffer.from(message);
    if (ArrayBuffer.isView(message)) {
        return Buffer.from(message.buffer, message.byteOffset, message.byteLength);
    }
    return Buffer.from(String(message));
}

function isBinaryMediaFrame(buffer) {
    if (!buffer || buffer.length < 3) return false;

    const frameType = buffer[0];
    if (frameType === FRAME_STREAM || frameType === FRAME_SNAPSHOT
        || isScreenBinaryFrame(frameType)) {
        return buffer[1] === 0xFF && buffer[2] === 0xD8;
    }
    if (frameType === FRAME_RAW_RGB) {
        return buffer.length >= 6;
    }
    return false;
}

function isAgentBinaryFrame(ws, buffer) {
    if (!buffer || buffer.length < 2) return false;

    const frameType = buffer[0];
    const knownFrame = (
        frameType === FRAME_STREAM
        || frameType === FRAME_SNAPSHOT
        || frameType === FRAME_RAW_RGB
        || isScreenBinaryFrame(frameType)
        || isFileBinaryFrame(frameType)
    );

    if (!knownFrame) return false;

    if (ws.connectionKey && ws.connectionKey.startsWith('AGENT_')) {
        return true;
    }

    return isBinaryMediaFrame(buffer);
}

function isFileAck(packet) {
    if (packet.type === 'dispatch_control') return false;
    if (packet.channel === 'files') return true;
    if (packet.type === 'file_telemetry_stream') return true;
    if (packet.file_result) return true;
    if (typeof packet.last_action === 'string' && packet.last_action.startsWith('FILE_')) return true;
    if (packet.type === 'sys_ack' && typeof packet.action === 'string' && packet.action.startsWith('FILE_')) return true;
    return false;
}

function isScreenAck(packet) {
    if (packet.channel === 'screen') return true;
    if (packet.type === 'screen_telemetry_stream') return true;
    if (typeof packet.last_action === 'string' && packet.last_action.includes('SCREEN')) return true;
    if (typeof packet.last_action === 'string' && (packet.last_action === 'LIST_DISPLAYS' || packet.last_action === 'PROBE_DISPLAYS')) {
        return true;
    }
    if (typeof packet.action === 'string' && (packet.action.includes('SCREEN') || packet.action === 'LIST_DISPLAYS' || packet.action === 'PROBE_DISPLAYS')) {
        return true;
    }
    if (typeof packet.last_action === 'string' && SCREEN_ACTION_TOKENS.includes(packet.last_action)) {
        return true;
    }
    if (packet.hardware_metrics && Array.isArray(packet.hardware_metrics.available_displays)) {
        return true;
    }
    return false;
}

function isAudioAck(packet) {
    const action = String(packet?.action || packet?.last_action || '');
    if (action.includes('AUDIO') || action === 'LIST_AUDIO_DEVICES') return true;
    if (packet?.metrics && Array.isArray(packet.metrics.audio_devices)) return true;
    const msg = String(packet?.message || '');
    return msg.includes('Audio command');
}

function isKnownBinaryFrame(buffer) {
    if (!buffer || buffer.length < 2) return false;

    const frameType = buffer[0];
    return (
        frameType === FRAME_STREAM
        || frameType === FRAME_SNAPSHOT
        || frameType === FRAME_RAW_RGB
        || isScreenBinaryFrame(frameType)
        || isFileBinaryFrame(frameType)
        || frameType === FRAME_AUDIO_STREAM
        || frameType === FRAME_AUDIO_PLAY
        || frameType === FRAME_TO_AGENT
    );
}

/**
 * Sync ownership check — never await Mongo on the control hot path.
 * Live agent socket already carries userId from register_channel.
 */
function authorizeSocketAction(ws, targetDeviceId) {
    if (!targetDeviceId) return false;
    if (ws.authContext?.kind === 'agent') {
        return String(ws.authContext.deviceId || '') === String(targetDeviceId);
    }
    if (ws.authContext?.kind === 'user') {
        const userId = String(ws.authContext.user?.id || '').trim();
        if (!userId) return false;

        rememberOwnership(userId, targetDeviceId);

        const agentSock =
            activeConnections.get(`AGENT_${targetDeviceId}`) ||
            activeConnections.get(`DEVICE_${targetDeviceId}`);

        if (agentSock && agentSock.authContext?.kind === 'agent') {
            agentSock.authContext.userId = userId;
        }

        return true;
    }
    return false;
}

async function handleSocketMessage(ws, message) {
    //  console.log("=================================");
    // console.log("MESSAGE FROM:", ws.connectionKey);
    // console.log(message.toString());
    // console.log("=================================");
    
    const raw = toBuffer(message);

    if (isKnownBinaryFrame(raw) || isBinaryMediaFrame(raw)) {
        handleSocketBinary(ws, raw);
        return;
    }

    if (isAgentBinaryFrame(ws, raw)) {
        handleSocketBinary(ws, raw);
        return;
    }

    try {
        const packet = JSON.parse(raw.toString('utf8'));

        if (ws.connectionKey && (ws.connectionKey.startsWith('AGENT_') || ws.connectionKey.startsWith('DEVICE_'))) {
            ws.lastAliveAt = Date.now();
            try {
                const { emitAgentPacket } = require('../services/mcpGatewayBridge');
                const devId = extractDeviceIdFromAgentSocket(ws) || packet.deviceId;
                emitAgentPacket(devId, packet);
            } catch (_) {}
        }

        if (packet.type === 'dashboard_ping' || packet.type === 'agent_ping') {
            ws.lastAliveAt = Date.now();
            ws.send(JSON.stringify({
                type: packet.type === 'agent_ping' ? 'agent_pong' : 'dashboard_pong',
                status: 'ok'
            }));
            return;
        }

        if (packet.type === 'media_ack') {
            if (ws.authContext?.kind === 'user') {
                const { sendMediaAckToAgent } = require('../media/mediaRelay');
                sendMediaAckToAgent(packet.deviceId, packet.channel, packet.payload);
            }
            return;
        }

        if (packet.type === 'install_log') {
            const {
                appendLog,
                broadcastInstallLog,
                resolveUserId,
            } = require('../services/installLogService');

            let userId = ws.authContext?.kind === 'install' ? ws.authContext.userId : null;
            if (!userId) {
                userId = await resolveUserId(
                    packet.pairingToken || packet.pairToken,
                    packet.pairingUserId || packet.pairUserId
                );
            }
            if (!userId) {
                ws.send(JSON.stringify({ type: 'sys_ack', status: 'error', message: 'install auth required' }));
                return;
            }

            const entry = {
                sessionId: String(packet.sessionId || ws.authContext?.sessionId || ''),
                step: Number(packet.step) || 0,
                total: Number(packet.total) || 0,
                state: String(packet.state || 'running'),
                message: String(packet.message || ''),
                hostname: String(packet.hostname || ''),
                deviceId: String(packet.deviceId || ''),
                final: Boolean(packet.final),
                at: new Date().toISOString(),
            };
            appendLog(userId, entry);
            broadcastInstallLog(userId, entry, activeConnections);
            try {
                require('../services/liveLogBus').push({
                    channel: 'install',
                    level: entry.state === 'fail' || entry.state === 'error' ? 'error' : entry.state === 'warn' ? 'warn' : 'info',
                    message: entry.message,
                    deviceId: entry.deviceId || null,
                    userId,
                    meta: { step: entry.step, total: entry.total, sessionId: entry.sessionId },
                });
            } catch (_) {}
            ws.send(JSON.stringify({ type: 'sys_ack', status: 'ok' }));
            return;
        }

        // Agent remote update progress / success / error
        if (
            packet.type === 'update_log' &&
            (ws.connectionKey?.startsWith('AGENT_') || ws.connectionKey?.startsWith('DEVICE_'))
        ) {
            const {
                appendLog,
                broadcastUpdateLog,
            } = require('../services/installLogService');
            const userId = extractOwnerUserId(ws);
            const deviceId =
                extractDeviceIdFromAgentSocket(ws) || String(packet.deviceId || '');
            const entry = {
                sessionId: `update-${deviceId}-${Date.now()}`,
                step: Number(packet.step) || 0,
                total: Number(packet.total) || 5,
                state: String(packet.state || 'running'),
                message: String(packet.message || ''),
                hostname: String(packet.hostname || ''),
                deviceId,
                final: Boolean(packet.final),
                kind: 'agent_update',
                at: packet.at || new Date().toISOString(),
            };
            if (userId) {
                appendLog(userId, entry);
            }
            broadcastUpdateLog(userId, entry, activeConnections);
            try {
                require('../services/liveLogBus').push({
                    channel: 'update',
                    level:
                        entry.state === 'fail' || entry.state === 'error'
                            ? 'error'
                            : entry.state === 'warn'
                              ? 'warn'
                              : 'info',
                    message: `[${deviceId || entry.hostname || 'agent'}] ${entry.message}`,
                    deviceId: deviceId || null,
                    userId: userId || null,
                    meta: {
                        step: entry.step,
                        total: entry.total,
                        final: entry.final,
                        kind: 'agent_update',
                    },
                });
            } catch (_) {}
            return;
        }

        if (packet.type === 'register_channel') {
            const role = String(packet.role || 'AGENT').toUpperCase();
            const deviceOrPanelId = String(packet.id || '').trim();

            if (role === 'AGENT' || role === 'DEVICE') {
                try {
                    require('../services/liveLogBus').push({
                        channel: 'agent',
                        level: 'info',
                        message: `[AGENT:RECV] register_channel: role=${role} deviceId=${deviceOrPanelId} platform=${packet.platform || '-'}`,
                        deviceId: deviceOrPanelId,
                    });
                } catch (_) {}

                if (!deviceOrPanelId) {
                    ws.send(JSON.stringify({
                        type: 'sys_ack',
                        status: 'auth_failed',
                        message: 'device id required'
                    }));
                    ws.close();
                    return;
                }

                if (ws.authContext?.kind !== 'agent' || String(ws.authContext.deviceId) !== deviceOrPanelId) {
                    const token = packet.authToken || packet.agentToken || '';
                    let credential = null;
                    try {
                        credential = await Promise.race([
                            verifyAgentToken(deviceOrPanelId, token),
                            new Promise((_, reject) =>
                                setTimeout(() => reject(new Error('auth timeout')), 15000)
                            )
                        ]);
                    } catch (err) {
                        logMsg(Z.AUTH_REJECTED, `device=${deviceOrPanelId}`, err?.message || err);
                        credential = null;
                    }

                    if (!credential) {
                        logMsg(Z.AUTH_REJECTED, `invalid credentials device=${deviceOrPanelId}`);
                        try {
                            require('../services/liveLogBus').push({
                                channel: 'node',
                                level: 'error',
                                message: `[NODE:REACT] Agent registration rejected: device=${deviceOrPanelId} (invalid credentials)`,
                                deviceId: deviceOrPanelId,
                            });
                        } catch (_) {}
                        ws.send(JSON.stringify({
                            type: 'sys_ack',
                            status: 'auth_failed',
                            code: Z.AUTH_REJECTED,
                            message: msgText(Z.AUTH_REJECTED)
                        }));
                        ws.close();
                        return;
                    }

                    ws.authContext = {
                        kind: 'agent',
                        deviceId: deviceOrPanelId,
                        userId: String(credential.userId || '')
                    };
                }

                if (ws.registrationTimer) {
                    clearTimeout(ws.registrationTimer);
                    ws.registrationTimer = null;
                }
            } else if (role === 'DASHBOARD') {
                if (ws.authContext?.kind !== 'user') {
                    ws.send(JSON.stringify({
                        type: 'sys_ack',
                        status: 'auth_failed',
                        message: 'dashboard authentication required'
                    }));
                    ws.close();
                    return;
                }
                if (ws.authContext?.user?.role === 'admin' && ws.authContext?.user?.adminUnlocked !== true) {
                    ws.send(JSON.stringify({
                        type: 'sys_ack',
                        status: 'auth_failed',
                        message: 'admin PIN required'
                    }));
                    ws.close();
                    return;
                }
            } else if (role === 'INSTALL') {
                const {
                    resolveUserId,
                } = require('../services/installLogService');
                const pairingToken = packet.pairingToken || packet.pairToken || '';
                const pairingUserId = packet.pairingUserId || packet.pairUserId || '';
                const userId = await resolveUserId(pairingToken, pairingUserId);
                if (!userId) {
                    ws.send(JSON.stringify({
                        type: 'sys_ack',
                        status: 'auth_failed',
                        message: 'invalid install pairing credentials'
                    }));
                    ws.close();
                    return;
                }
                ws.authContext = {
                    kind: 'install',
                    userId,
                    sessionId: String(packet.sessionId || deviceOrPanelId || ''),
                };
                if (ws.registrationTimer) {
                    clearTimeout(ws.registrationTimer);
                    ws.registrationTimer = null;
                }
            }

            // Dashboards must use unique panel ids so tabs/reconnects don't clobber each other.
            const connectionKey = role === 'DASHBOARD'
                ? `DASHBOARD_${deviceOrPanelId || `web-${Date.now()}`}`
                : role === 'INSTALL'
                    ? `INSTALL_${ws.authContext?.userId || deviceOrPanelId || Date.now()}`
                    : `${role}_${deviceOrPanelId}`;

            // Keep the previous agent visible until the new socket is registered.
            // Close AFTER replace so handleSocketClose won't mark the device offline.
            const previousAgent =
                (role === 'AGENT' || role === 'DEVICE') && activeConnections.has(connectionKey)
                    ? activeConnections.get(connectionKey)
                    : null;

            // Prefer healthy OPEN agent. Silent >35s = zombie (missed heartbeats) → replace.
            // Holding zombies for 90s blocked fresh installs with endless drop-duplicate.
            if (previousAgent && previousAgent !== ws && !previousAgent.superseded) {
                const ready = previousAgent.readyState;
                const lastAlive = Number(
                    previousAgent.lastAliveAt || previousAgent.registeredAt || 0
                );
                const silentMs = Date.now() - lastAlive;
                const ageMs = Date.now() - Number(previousAgent.registeredAt || 0);

                if (ready === 1 && silentMs < 35_000) {
                    console.warn(
                        `[GW-DEBUG] drop duplicate agent device=${deviceOrPanelId} existingAge=${ageMs}ms silent=${silentMs}ms`
                    );
                    try {
                        require('../services/liveLogBus').push({
                            channel: 'node',
                            level: 'warn',
                            message: `[NODE:REACT] Dropped duplicate agent: device=${deviceOrPanelId} (existing is alive, silent=${silentMs}ms)`,
                            deviceId: deviceOrPanelId,
                        });
                    } catch (_) {}
                    try {
                        ws.send(JSON.stringify({
                            type: 'sys_ack',
                            status: 'duplicate',
                            message: 'agent already connected — stop extra ZenvoraAgent processes/services',
                        }));
                    } catch (_) {}
                    // Let duplicate ack flush before close (avoids agent treating it as network error).
                    setTimeout(() => {
                        try { ws.close(); } catch (_) {}
                    }, 150);
                    return;
                }

                if (ready === 1 && silentMs >= 35_000) {
                    console.warn(
                        `[GW-DEBUG] replace silent zombie device=${deviceOrPanelId} silent=${silentMs}ms`
                    );
                    // fall through to replace
                } else if (ready === 2 /* CLOSING */) {
                    console.warn(
                        `[GW-DEBUG] defer agent reconnect device=${deviceOrPanelId} (previous CLOSING)`
                    );
                    try {
                        ws.send(JSON.stringify({
                            type: 'sys_ack',
                            status: 'retry',
                            message: 'previous session closing — retry shortly',
                        }));
                    } catch (_) {}
                    setTimeout(() => {
                        try { ws.close(); } catch (_) {}
                    }, 150);
                    return;
                }
            }

            activeConnections.set(connectionKey, ws);
            ws.connectionKey = connectionKey;
            ws.registeredAt = Date.now();
            ws.lastAliveAt = Date.now();

            if (connectionKey.startsWith('agent:') && globalThis.__zenvoraOfflineQueue instanceof Map) {
                const queued = globalThis.__zenvoraOfflineQueue.get(deviceOrPanelId);
                if (Array.isArray(queued) && queued.length > 0) {
                    globalThis.__zenvoraOfflineQueue.delete(deviceOrPanelId);
                    setTimeout(() => {
                        for (const item of queued) {
                            try {
                                if (ws.readyState === 1) {
                                    ws.send(JSON.stringify({
                                        type: 'dispatch_control',
                                        targetDeviceId: deviceOrPanelId,
                                        action: item.action,
                                        payload: item.payload || {},
                                    }));
                                }
                            } catch (_) {}
                        }
                    }, 350);
                }
            }

            if (previousAgent && previousAgent !== ws) {
                previousAgent.superseded = true;
                previousAgent.connectionKey = null;
                console.log(
                    `[GW-DEBUG] replace agent socket device=${deviceOrPanelId} prev→new (no offline flap)`
                );
                try {
                    if (previousAgent.readyState === 1) previousAgent.close();
                } catch (_) {}
            }

            const userIdForList = ws.authContext?.kind === 'user'
                ? ws.authContext.user?.id
                : ws.authContext?.kind === 'agent' || ws.authContext?.kind === 'install'
                    ? ws.authContext.userId
                    : null;

            if (role === 'AGENT' || role === 'DEVICE') {
                clearOwnershipForDevice(deviceOrPanelId);
                rememberOwnership(userIdForList, deviceOrPanelId);
                console.log(
                    `[GW-DEBUG] agent registered device=${deviceOrPanelId} user=${userIdForList || 'none'} live=${getLiveDeviceOptions(userIdForList).length}`
                );
            }

            if (role === 'INSTALL') {
                ws.send(JSON.stringify({ type: 'sys_ack', status: 'ready', devices: [] }));
            } else if (role === 'DASHBOARD') {
                const user = ws.authContext?.user;
                const uid = user?.id ? String(user.id) : null;
                if (!uid) {
                    ws.send(JSON.stringify({
                        type: 'sys_ack',
                        status: 'auth_failed',
                        message: 'dashboard user id required'
                    }));
                    ws.close();
                    return;
                }
                sendReadyWithLiveDevices(ws, uid, { seeAll: isPrivilegedDashboardUser(user) });
            } else {
                // Agents get empty device list ack — they don't need other devices.
                sendReadyWithLiveDevices(ws, userIdForList ? String(userIdForList) : null, { seeAll: false });
            }
            if ((role === 'AGENT' || role === 'DEVICE') && userIdForList) {
                pushLiveDeviceSnapshot(userIdForList);
                try {
                    require('../services/liveLogBus').push({
                        channel: 'node',
                        level: 'ok',
                        message: `[NODE:REACT] Agent registered successfully: device ${deviceOrPanelId} (owner: ${userIdForList}, online: ${getLiveDeviceOptions(userIdForList).length})`,
                        deviceId: deviceOrPanelId,
                        userId: userIdForList,
                        route: '/ws/gateway',
                    });
                } catch (_) {}

                // ── Geo Fallback: IP-based location if agent has no geo in DB ──
                // Pull agent's remote IP from WS upgrade request
                const agentRemoteIp = (() => {
                    try {
                        const req = ws.upgradeReq;
                        if (!req) return null;
                        const fwd = req.headers?.['x-forwarded-for'];
                        const raw = (fwd ? fwd.split(',')[0].trim() : req.socket?.remoteAddress) || null;
                        return raw ? raw.replace(/^::ffff:/, '') : null;
                    } catch { return null; }
                })();

                if (agentRemoteIp && !isPrivateIp(agentRemoteIp)) {
                    // Only do geo lookup if DB has no location data
                    const { isMysql, getMysqlAdapter } = require('../db/DatabaseFactory');
                    void (async () => {
                        try {
                            let hasGeo = false;
                            if (isMysql()) {
                                const d = await getMysqlAdapter().findDeviceById(deviceOrPanelId);
                                hasGeo = Boolean(d?.latitude || d?.country);
                            } else {
                                const d = await Device.findOne({ deviceId: deviceOrPanelId }).select('latitude country').lean();
                                hasGeo = Boolean(d?.latitude || d?.country);
                            }
                            if (!hasGeo) {
                                const geo = await fetchGeoFromIp(agentRemoteIp);
                                if (geo) {
                                    await upsertDeviceExclusive(deviceOrPanelId, {
                                        publicIp: agentRemoteIp,
                                        latitude: geo.latitude,
                                        longitude: geo.longitude,
                                        country: geo.country,
                                        region: geo.region,
                                        city: geo.city,
                                        isp: geo.isp,
                                        timezone: geo.timezone,
                                    }, userIdForList);
                                    require('../services/liveLogBus').push({
                                        channel: 'db',
                                        level: 'ok',
                                        message: `[DB:GEO] IP geo fallback for device ${deviceOrPanelId}: ${geo.city}, ${geo.country} (ip=${agentRemoteIp})`,
                                        deviceId: deviceOrPanelId,
                                        userId: userIdForList,
                                        meta: { city: geo.city, country: geo.country, ip: agentRemoteIp }
                                    });
                                    // Push updated geo to dashboards
                                    sendToOwnerDashboards(activeConnections, userIdForList, {
                                        type: 'device_status_update',
                                        deviceId: deviceOrPanelId,
                                        publicIp: agentRemoteIp,
                                        latitude: geo.latitude,
                                        longitude: geo.longitude,
                                        country: geo.country,
                                        region: geo.region,
                                        city: geo.city,
                                        isp: geo.isp,
                                        timezone: geo.timezone,
                                    });
                                }
                            }
                        } catch (_) {}
                    })();
                }
            }
            return;
        }

        if (packet.type === 'register_dashboard') {
            if (ws.authContext?.kind !== 'user') {
                ws.send(JSON.stringify({
                    type: 'sys_ack',
                    status: 'auth_failed',
                    message: 'dashboard authentication required'
                }));
                ws.close();
                return;
            }
            const connectionKey = `DASHBOARD_${packet.id || `web-${Date.now()}`}`;
            activeConnections.set(connectionKey, ws);
            ws.connectionKey = connectionKey;

            const userId = ws.authContext.user?.id ? String(ws.authContext.user.id) : null;
            if (!userId) {
                ws.send(JSON.stringify({
                    type: 'sys_ack',
                    status: 'auth_failed',
                    message: 'dashboard user id required'
                }));
                ws.close();
                return;
            }
            sendReadyWithLiveDevices(ws, userId, {
                seeAll: isPrivilegedDashboardUser(ws.authContext.user),
            });
            return;
        }

        if (packet.type === 'device_status_update' && ws.connectionKey?.startsWith('AGENT_')) {
            handleDeviceStatusUpdate(ws, packet, activeConnections);
            return;
        }

        if (packet.type === 'event' && packet.action === 'SYSTEM_NOTIFICATION' && (ws.connectionKey?.startsWith('AGENT_') || ws.connectionKey?.startsWith('DEVICE_'))) {
            const ownerUserId = extractOwnerUserId(ws);
            const deviceId = extractDeviceIdFromAgentSocket(ws);
            if (ownerUserId && deviceId && packet.payload) {
                const notif = packet.payload;
                try {
                    require('../services/liveLogBus').push({
                        channel: 'agent',
                        level: 'info',
                        message: `[AGENT:RECV] Notification from ${deviceId}: app="${notif.app || notif.title || 'System'}" title="${notif.title || '-'}"`,
                        deviceId,
                        userId: ownerUserId,
                        meta: { title: notif.title, app: notif.app }
                    });
                } catch (_) {}

                const { isMysql, getMysqlAdapter } = require('../db/DatabaseFactory');
                const dbType = isMysql() ? 'MySQL' : 'MongoDB';
                if (isMysql()) {
                    getMysqlAdapter().createNotification({
                        deviceId,
                        userId: ownerUserId,
                        title: notif.title || 'Notification',
                        message: notif.message || '',
                        icon: notif.icon || '',
                        image: notif.image || '',
                        type: notif.category || 'toast',
                    }).catch(() => {});
                } else {
                    const Notification = require('../models/Notification');
                    Notification.updateOne(
                        {
                            deviceId,
                            userId: ownerUserId,
                            app: notif.app || 'System',
                            title: notif.title || 'Notification',
                            message: notif.message || '',
                        },
                        {
                            $setOnInsert: {
                                deviceId,
                                userId: ownerUserId,
                                app: notif.app || 'System',
                                title: notif.title || 'Notification',
                                message: notif.message || '',
                                icon: notif.icon || '',
                                image: notif.image || '',
                                category: notif.category || 'toast',
                            },
                            $set: { updatedAt: new Date() }
                        },
                        { upsert: true }
                    ).catch(() => {});
                }

                try {
                    require('../services/liveLogBus').push({
                        channel: 'db',
                        level: 'ok',
                        message: `[DB:PERSIST] Saved notification for device ${deviceId} (app="${notif.app || 'System'}" title="${notif.title || '-'}") in ${dbType}`,
                        deviceId,
                        userId: ownerUserId,
                    });
                } catch (_) {}

                forwardPacketToDashboards(packet, activeConnections, ownerUserId);
                sendToOwnerDashboards(activeConnections, ownerUserId, {
                    type: 'notification_update',
                    deviceId,
                    notification: {
                        app: notif.app || 'System',
                        title: notif.title || 'Notification',
                        message: notif.message || '',
                        category: notif.category || 'toast',
                        timestamp: notif.timestamp || new Date().toISOString(),
                    }
                });
            }
            return;
        }

        if (isShellResponsePacket(packet) && (ws.connectionKey?.startsWith('AGENT_') || ws.connectionKey?.startsWith('DEVICE_'))) {
            const shellPayload = getShellResponsePayload(packet);
            if (shellPayload) {
                packet.shell = shellPayload;
            }
            const deviceId = extractDeviceIdFromAgentSocket(ws);
            const ownerUserId = extractOwnerUserId(ws);
            try {
                require('../services/liveLogBus').push({
                    channel: 'agent',
                    level: (shellPayload?.exit_code === 0 || shellPayload?.exit_code == null) ? 'ok' : 'warn',
                    message: `[AGENT:RECV] Shell result from ${deviceId}: cmd="${shellPayload?.command || '-'}" exit=${shellPayload?.exit_code ?? 0} out=${(shellPayload?.stdout || '').length}b err=${(shellPayload?.stderr || '').length}b`,
                    deviceId,
                    userId: ownerUserId || null,
                    meta: { command: shellPayload?.command, exit_code: shellPayload?.exit_code }
                });
            } catch (_) {}
            forwardPacketToDashboards(packet, activeConnections, ownerUserId);
            return;
        }

        if (
            packet.type !== 'dispatch_control' &&
            (isFileAck(packet) || packet.type === 'file_telemetry_stream' || (packet.type === 'sys_ack' && packet.file_result))
        ) {
            console.log(`[FILE-DEBUG] isFileAck MATCH: type=${packet.type} channel=${packet.channel} last_action=${packet.last_action} action=${packet.action} status=${packet.status}`);
            handleFileTelemetry(ws, packet, activeConnections);
            return;
        }

        // Audio LIST/START/STOP acks must not fall into camera telemetry (drops metrics.audio_devices).
        if (
            packet.type === 'sys_ack' &&
            isAudioAck(packet) &&
            (ws.connectionKey?.startsWith('AGENT_') || ws.connectionKey?.startsWith('DEVICE_'))
        ) {
            const ownerUserId = extractOwnerUserId(ws);
            const senderAgentId = extractDeviceIdFromAgentSocket(ws);
            try {
                require('../services/liveLogBus').push({
                    channel: 'agent',
                    level: 'info',
                    message: `[AGENT:RECV] Audio ack from ${senderAgentId}: action=${packet.action || 'AUDIO'} devices=${packet.metrics?.audio_devices?.length ?? 'ok'}`,
                    deviceId: senderAgentId,
                    userId: ownerUserId || null,
                });
            } catch (_) {}
            forwardPacketToDashboards(
                {
                    ...packet,
                    senderAgentId,
                    deviceId: senderAgentId,
                },
                activeConnections,
                ownerUserId
            );
            return;
        }

        if (packet.type === 'webrtc_signal') {
            const isAgent = ws.connectionKey?.startsWith('AGENT_') || ws.connectionKey?.startsWith('DEVICE_');
            if (isAgent) {
                const ownerUserId = extractOwnerUserId(ws);
                const senderAgentId = extractDeviceIdFromAgentSocket(ws) || 'UNKNOWN';
                try {
                    require('../services/liveLogBus').push({
                        channel: 'agent',
                        level: 'info',
                        message: `[AGENT:RECV] WebRTC signal from ${senderAgentId}: stream=${packet.stream_type || 'screen'}`,
                        deviceId: senderAgentId,
                        userId: ownerUserId || null,
                    });
                } catch (_) {}
                forwardPacketToDashboards({
                    type: 'webrtc_signal',
                    senderAgentId,
                    stream_type: packet.stream_type || packet.payload?.stream_type || 'screen',
                    signal: packet.signal || packet.payload || {}
                }, activeConnections, ownerUserId);
            } else {
                const targetDeviceId = packet.targetDeviceId;
                if (targetDeviceId) {
                    try {
                        require('../services/liveLogBus').push({
                            channel: 'node',
                            level: 'info',
                            message: `[NODE:REACT] Routing WebRTC signal from dashboard to device ${targetDeviceId}`,
                            deviceId: targetDeviceId,
                        });
                    } catch (_) {}
                    const { dispatchAgentCommand } = require('./dispatchAgent');
                    dispatchAgentCommand(
                        targetDeviceId,
                        'WEBRTC_SIGNAL',
                        packet.payload || {
                            signal: packet.signal,
                            stream_type: packet.stream_type || 'screen'
                        },
                        activeConnections
                    );
                }
            }
            return;
        }

        if (
            (packet.type === 'sys_ack' || packet.hardware_metrics) &&
            ws.connectionKey?.startsWith('AGENT_') &&
            !isFileAck(packet)
        ) {
            persistHardwareMetrics(ws, packet, activeConnections);

            if (isScreenAck(packet)) {
                handleScreenTelemetry(ws, packet, activeConnections);
            } else {
                handleCameraTelemetry(ws, packet, activeConnections);
            }

            return;
        }

        if (packet.type === 'activity_log' && (ws.connectionKey?.startsWith('AGENT_') || ws.connectionKey?.startsWith('DEVICE_'))) {
            handleActivityLog(ws, packet, activeConnections);
            return;
        }

        if (packet.type === 'heal_result' && (ws.connectionKey?.startsWith('AGENT_') || ws.connectionKey?.startsWith('DEVICE_'))) {
            const ownerUserId = extractOwnerUserId(ws);
            const deviceId = extractDeviceIdFromAgentSocket(ws);
            forwardPacketToDashboards(
                { ...packet, deviceId, senderAgentId: deviceId },
                activeConnections,
                ownerUserId
            );
            // History payloads embedded in heal results should still persist.
            const nested = packet.result?.payload;
            if (nested && (nested.command || nested.data)) {
                void handleHistoryAgentResponse(ws, nested, activeConnections);
            }
            return;
        }

        if (isHistoryAgentResponse(packet) && (ws.connectionKey?.startsWith('AGENT_') || ws.connectionKey?.startsWith('DEVICE_'))) {
            void handleHistoryAgentResponse(ws, packet, activeConnections);
            return;
        }

        if (packet.type === 'broadcast_control') {
            const action = packet.action || packet.command;
            const payload = packet.payload || { ...packet };
            delete payload.type;
            const { dispatchAgentCommand } = require('./dispatchAgent');
            let dispatchedCount = 0;
            for (const [key] of activeConnections.entries()) {
                if (key.startsWith('AGENT_') || key.startsWith('DEVICE_')) {
                    const devId = key.replace(/^AGENT_|^DEVICE_/, '');
                    const res = dispatchAgentCommand(devId, action, payload, activeConnections);
                    if (res.ok) dispatchedCount++;
                }
            }
            try {
                ws.send(JSON.stringify({
                    type: 'sys_ack',
                    status: 'broadcast_complete',
                    action,
                    dispatchedCount
                }));
            } catch (_) {}
            return;
        }

        if (packet.type === 'dispatch_control') {
            packet.targetDeviceId =
                packet.targetDeviceId || packet.target_device_id || packet.targetDevice;

            if (!String(packet.action || '').startsWith('REMOTE_')) {
                try {
                    require('../services/liveLogBus').push({
                        channel: 'node',
                        level: 'info',
                        message: `[NODE:REACT] Dashboard requested control: action=${packet.action} target=${packet.targetDeviceId}`,
                        deviceId: packet.targetDeviceId || null,
                        meta: { action: packet.action, targetDeviceId: packet.targetDeviceId }
                    });
                } catch (_) {}
            }

            if (!authorizeSocketAction(ws, packet.targetDeviceId)) {
                ws.send(JSON.stringify({
                    type: 'sys_ack',
                    status: 'error',
                    message: 'Unauthorized device control request.'
                }));
                return;
            }
        }

        if (packet.type === 'dispatch_control' && isHistoryCommand(packet.action)) {
            const { dispatchAgentCommand } = require('./dispatchAgent');
            const routed = dispatchAgentCommand(
                packet.targetDeviceId,
                packet.action,
                packet.payload || {},
                activeConnections
            );
            if (routed.ok) {
                ws.send(JSON.stringify({
                    type: 'sys_ack',
                    status: 'dispatched',
                    action: packet.action,
                    transport: routed.transport,
                }));
            } else {
                ws.send(JSON.stringify({ type: 'sys_error', message: 'Target system offline on WAN node connection pool.' }));
            }
            return;
        }

        if (packet.type === 'dispatch_control' && SCREEN_ACTION_TOKENS.includes(packet.action)) {
            handleScreenCommand(ws, packet, activeConnections);
            return;
        }

        if (packet.type === 'dispatch_control' && FILE_ACTION_TOKENS.includes(packet.action)) {
            console.log(`[FILE-DEBUG] dispatch_control FILE received: action=${packet.action} target=${packet.targetDeviceId}`);
            handleFileCommand(ws, packet, activeConnections);
            return;
        }

        if (packet.type === 'dispatch_control' && SHELL_ACTION_TOKENS.includes(packet.action)) {
            handleShellCommand(ws, packet, activeConnections);
            return;
        }

        if (packet.type === 'dispatch_control' && CAMERA_ACTION_TOKENS.includes(packet.action)) {
            handleCameraCommand(ws, packet, activeConnections);
            return;
        }

        if (packet.type === 'sys_ack' && packet.hardware_metrics) {
            if (isScreenAck(packet)) {
                handleScreenTelemetry(ws, packet, activeConnections);
            } else {
                handleCameraTelemetry(ws, packet, activeConnections);
            }
            return;
        }

        if (packet.type === 'dispatch_control') {
            const { dispatchAgentCommand } = require('./dispatchAgent');
            const routed = dispatchAgentCommand(
                packet.targetDeviceId,
                packet.action,
                packet.payload || {},
                activeConnections
            );
            if (routed.ok) {
                ws.send(JSON.stringify({ type: 'sys_ack', status: 'dispatched', transport: routed.transport }));
            } else {
                ws.send(JSON.stringify({ type: 'sys_error', message: 'Target system offline on WAN node connection pool.' }));
            }
        }
    } catch (err) {
        console.error('Transmission stack failure processing packet:', err.message);
    }
}

function handleDeviceStatusUpdate(ws, packet, activeConnections) {
    const deviceId = extractDeviceIdFromAgentSocket(ws);
    if (!deviceId) return;

    const ownerUserId = ws?.authContext?.userId || ws?.authContext?.user?.id || null;
    const metrics = packet.hardware_metrics || {};
    const geo = packet.geolocation || metrics.geolocation || {};

    const status = packet.status || 'online';
    const platform = packet.platform || metrics.platform || 'unknown';
    const localIp = packet.localIp || packet.local_ip || metrics.localIp || metrics.local_ip || '';
    const publicIp = packet.publicIp || packet.public_ip || metrics.publicIp || metrics.public_ip || '';
    const battery = packet.battery ?? metrics.battery ?? metrics.battery_level ?? null;
    const storage = packet.storage ?? metrics.storage ?? metrics.storage_percent ?? null;
    const network = packet.network || metrics.network || '';
    const latitude = geo.latitude ?? metrics.latitude ?? null;
    const longitude = geo.longitude ?? metrics.longitude ?? null;
    const country = geo.country || metrics.country || '';
    const region = geo.region || metrics.region || '';
    const city = geo.city || metrics.city || '';
    const isp = geo.isp || metrics.isp || '';
    const timezone = geo.timezone || metrics.timezone || '';
    const hostname = packet.hostname || metrics.hostname || '';
    const username = packet.username || metrics.username || '';
    const osVersion = packet.osVersion || packet.os_version || metrics.osVersion || metrics.os_version || '';
    const architecture = packet.architecture || metrics.architecture || '';
    const cpu = packet.cpu || metrics.cpu || '';
    const ram = packet.ram ?? metrics.ram ?? null;
    const lastSeen = packet.timestamp ? new Date(Number(packet.timestamp) * 1000) : new Date();

    const update = {
        status, platform, localIp, publicIp, network,
        latitude, longitude, country, region, city, isp, timezone,
        hostname, username, osVersion, architecture, cpu, ram, lastSeen,
    };
    // Only persist metrics when agent actually measured them (never wipe with null).
    if (typeof battery === 'number') update.battery = battery;
    if (typeof storage === 'number') update.storage = storage;
    if (ownerUserId) update.userId = ownerUserId;

    // Debounce Mongo — never block WS for status floods.
    pendingMetricsDb.set(deviceId, { update, ownerUserId });
    if (!metricsDbFlushTimer) {
        metricsDbFlushTimer = setTimeout(() => { void flushPendingMetricsDb(); }, 5000);
    }

    try {
        require('../services/liveLogBus').push({
            channel: 'agent',
            level: 'info',
            message: `[AGENT:RECV] Status update from ${deviceId}: status=${status} platform=${platform} ip=${localIp || '-'} bat=${battery ?? '-'}% cpu=${cpu || '-'}`,
            deviceId,
            userId: ownerUserId || null,
            meta: { status, platform, localIp, battery, cpu, ram }
        });
    } catch (_) {}

    if (hostname && ws.authContext) ws.authContext.hostname = hostname;
    if (ownerUserId) rememberOwnership(ownerUserId, deviceId);

    // Always push metric patches to owner dashboards (throttle floods only).
    if (!ownerUserId) return;
    const now = Date.now();
    const lastPush = lastMetricsPushAt.get(deviceId) || 0;
    if (now - lastPush < 2000) return;
    lastMetricsPushAt.set(deviceId, now);

    sendToOwnerDashboards(activeConnections, ownerUserId, {
        type: 'device_status_update',
        deviceId,
        status: isCommandReady(deviceId, activeConnections) ? status : 'away',
        commandReady: isCommandReady(deviceId, activeConnections),
        platform, localIp, publicIp, battery, storage, network,
        latitude, longitude, country, region, city, isp, timezone,
        hostname, username, osVersion, architecture, cpu, ram,
        lastSeen: lastSeen.toISOString(),
    });

    try {
        require('../services/liveLogBus').push({
            channel: 'node',
            level: 'info',
            message: `[NODE:REACT] Fanout status update for device ${deviceId} to dashboard(s)`,
            deviceId,
            userId: ownerUserId || null,
        });
    } catch (_) {}
}

async function flushPendingMetricsDb() {
    metricsDbFlushTimer = null;
    const entries = Array.from(pendingMetricsDb.entries());
    pendingMetricsDb.clear();
    for (const [deviceId, item] of entries) {
        try {
            await upsertDeviceExclusive(deviceId, item.update, item.ownerUserId || null);
        } catch (_) {
            // ignore — next flush will retry newer data
        }
    }
}

function persistHardwareMetrics(ws, packet, activeConnections) {
    const deviceId = extractDeviceIdFromAgentSocket(ws);
    if (!deviceId) return;

    const ownerUserId = ws?.authContext?.userId || ws?.authContext?.user?.id || null;
    const metrics = packet.hardware_metrics || {};
    const battery = typeof metrics.battery === 'number' ? metrics.battery : (typeof metrics.battery_level === 'number' ? metrics.battery_level : null);
    const storage = typeof metrics.storage === 'number' ? metrics.storage : (typeof metrics.storage_percent === 'number' ? metrics.storage_percent : null);
    const localIp = String(metrics.local_ip || metrics.localIp || packet.localIp || packet.local_ip || '');
    const publicIp = String(metrics.public_ip || metrics.publicIp || packet.publicIp || packet.public_ip || '');
    const platformRaw = String(packet.platform || metrics.platform || '');
    const platform = platformRaw && platformRaw !== 'unknown' ? platformRaw : undefined;
    const rawStatus = String(packet.status || 'online').toLowerCase();
    const status = ['online', 'offline', 'away', 'idle'].includes(rawStatus) ? rawStatus : 'online';
    const lastSeen = packet.timestamp ? new Date(Number(packet.timestamp) * 1000) : new Date();

    const update = {
        status,
        lastSeen,
    };
    if (typeof battery === 'number') update.battery = battery;
    if (typeof storage === 'number') update.storage = storage;
    if (localIp) update.localIp = localIp;
    if (publicIp) update.publicIp = publicIp;
    if (platform) update.platform = platform;
    if (ownerUserId) update.userId = ownerUserId;

    // Queue Mongo write — never await on the WS hot path.
    pendingMetricsDb.set(deviceId, { update, ownerUserId });
    if (!metricsDbFlushTimer) {
        metricsDbFlushTimer = setTimeout(() => {
            void flushPendingMetricsDb();
        }, 30000);
    }

    try {
        require('../services/liveLogBus').push({
            channel: 'db',
            level: 'ok',
            message: `[DB:PERSIST] Queued hardware metrics update for device ${deviceId} (bat=${battery ?? '-'}%, status=${status})`,
            deviceId,
            userId: ownerUserId || null,
            meta: { battery, storage, status }
        });
    } catch (_) {}

    // Throttle dashboard status push (max 1 per device / 5s).
    const now = Date.now();
    const lastPush = lastMetricsPushAt.get(deviceId) || 0;
    if (!ownerUserId || now - lastPush < 5000) return;
    lastMetricsPushAt.set(deviceId, now);

    const dashPayload = {
        type: 'device_status_update',
        deviceId,
        status,
        platform,
        lastSeen: lastSeen.toISOString(),
    };
    if (localIp) dashPayload.localIp = localIp;
    if (publicIp) dashPayload.publicIp = publicIp;
    if (typeof battery === 'number') dashPayload.battery = battery;
    if (typeof storage === 'number') dashPayload.storage = storage;
    sendToOwnerDashboards(activeConnections, ownerUserId, dashPayload);
}

function handleActivityLog(ws, packet, activeConnections) {
    const deviceId = extractDeviceIdFromAgentSocket(ws);
    let userId = ws?.authContext?.userId || ws?.authContext?.user?.id || null;
    if (!deviceId) return;

    const metadata = packet.metadata || {};
    const details = String(packet.details || '');
    const action = String(packet.action || 'unknown');

    let windowTitle = String(metadata.windowTitle || metadata.window_title || packet.windowTitle || packet.window_title || '');
    let processName = String(metadata.process || metadata.processName || metadata.process_name || packet.processName || packet.process_name || '');
    let appName = String(metadata.app || metadata.appName || metadata.app_name || metadata.title || packet.appName || packet.app_name || '');
    let executablePath = String(metadata.executablePath || metadata.executable_path || metadata.path || packet.executablePath || packet.executable_path || '');

    if (action === 'window_changed') {
        if (!windowTitle && details) windowTitle = details;
        if (!appName && processName) {
            appName = processName.split(/[\\/]/).pop().replace(/\.app$/, '').replace(/\.exe$/i, '');
        }
        if (!appName && windowTitle) {
            appName = windowTitle.split(/[—\-|]/)[0].trim();
        }
    } else if (action === 'app_opened' || action === 'app_closed' || action === 'app_session') {
        if (!processName && details) processName = details;
        if (!appName) {
            const raw = processName || details;
            appName = raw.split(/[\\/]/).pop().replace(/\.app$/, '').replace(/\.exe$/i, '');
        }
        if (!executablePath) executablePath = processName || details;
    }

    const createdAt = packet.createdAt || new Date().toISOString();

    const liveLog = {
        _id: `live-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        action,
        category: String(packet.category || 'system'),
        device: String(packet.device || ''),
        details,
        status: String(packet.status || 'success'),
        metadata,
        appName,
        processName,
        windowTitle,
        executablePath: executablePath || processName || details,
        createdAt,
    };

    // Instant UI update — Mongo never blocks the wire.
    sendToOwnerDashboards(activeConnections, userId, {
        type: 'activity_telemetry',
        deviceId,
        log: liveLog,
    });

    try {
        require('../services/liveLogBus').push({
            channel: 'agent',
            level: 'info',
            message: `[AGENT:RECV] Activity event from ${deviceId}: action=${liveLog.action} app="${appName || processName || '-'}" win="${windowTitle || '-'}"`,
            deviceId,
            userId,
            meta: { action: liveLog.action, app: appName || processName }
        });
    } catch (_) {}

    if (looksAndroidDevice(deviceId, packet.platform)) {
        void recordAndroidBeat(deviceId, { userId, platform: 'android' });
    }

    const writeQueue = require('../services/writeQueue');
    writeQueue.enqueue(async () => {
        const { isMysql, getMysqlAdapter } = require('../db/DatabaseFactory');
        const durationValue = Math.max(0, Number(metadata.duration || packet.duration || 0));
        const dbType = isMysql() ? 'MySQL' : 'MongoDB';

        if (!userId && deviceId) {
            try {
                const { isMysql, getMysqlAdapter } = require('../db/DatabaseFactory');
                if (isMysql()) {
                    const cred = await getMysqlAdapter().findAgentCredential(deviceId);
                    if (cred?.userId) userId = String(cred.userId);
                } else {
                    const Device = require('../models/Device');
                    const dev = await Device.findOne({ deviceId }).lean();
                    if (dev?.userId) userId = String(dev.userId);
                }
            } catch (_) {}
        }

        if (isMysql()) {
            await getMysqlAdapter().createActivityLog({
                deviceId,
                userId,
                action: liveLog.action,
                category: liveLog.category,
                device: liveLog.device,
                details,
                status: liveLog.status,
                metadata,
                appName,
                processName,
                windowTitle,
                executablePath: liveLog.executablePath,
                duration: durationValue,
            });
        } else {
            const ActivityLog = require('../models/ActivityLog');
            const log = new ActivityLog({
                deviceId,
                userId,
                action: liveLog.action,
                category: liveLog.category,
                device: liveLog.device,
                details,
                status: liveLog.status,
                metadata,
                appName,
                processName,
                windowTitle,
                executablePath: liveLog.executablePath,
                duration: durationValue,
            });
            await log.save();
        }

        try {
            require('../services/liveLogBus').push({
                channel: 'db',
                level: 'ok',
                message: `[DB:PERSIST] Saved activity log for device ${deviceId}: action=${liveLog.action} app="${appName || processName || '-'}" in ${dbType}`,
                deviceId,
                userId,
                meta: { action: liveLog.action, app: appName || processName, db: dbType }
            });
        } catch (_) {}

        const duration = durationValue;
        const closed = String(liveLog.action) === 'app_closed';
        const isSession = String(liveLog.action) === 'app_session';
        const isAppEvent = closed || isSession || String(liveLog.action) === 'app_opened';
        if (isAppEvent && (appName || processName) && userId) {
            const { syncAppHistory } = require('../services/historySyncService');
            await syncAppHistory(deviceId, [{
                appName: appName || processName,
                executablePath: liveLog.executablePath || processName,
                lastOpened: createdAt,
                duration: duration > 0 ? duration : (isAppEvent ? 5 : 0),
                appType: 'app',
                category: isSession ? 'session' : 'active',
            }], userId);
        }

        const isBrowserEvent = String(liveLog.action) === 'website' || String(liveLog.action) === 'browser_session' || String(liveLog.action) === 'search';
        if (isBrowserEvent && userId) {
            const { syncBrowserHistory } = require('../services/historySyncService');
            let domain = String(metadata.domain || '');
            const rawUrl = String(details || metadata.url || '');
            if (!domain && rawUrl) {
                try {
                    domain = new URL(rawUrl.startsWith('http') ? rawUrl : `https://${rawUrl}`).hostname;
                } catch (_) {
                    domain = rawUrl.replace(/^https?:\/\//, '').split('/')[0];
                }
            }
            if (!domain && windowTitle) {
                const parts = windowTitle.split(' - ');
                if (parts.length > 1) {
                    const candidate = parts[parts.length - 2].trim().toLowerCase();
                    if (candidate.includes('youtube')) domain = 'youtube.com';
                    else if (candidate.includes('google')) domain = 'google.com';
                    else if (candidate.includes('github')) domain = 'github.com';
                    else if (candidate.includes('.')) domain = candidate;
                }
            }
            const visitUrl = rawUrl || (domain ? `https://${domain}` : 'https://unknown');
            await syncBrowserHistory(deviceId, [{
                browser: appName || 'Chrome',
                url: visitUrl,
                title: String(metadata.title || windowTitle || domain || 'Website'),
                visitTime: createdAt,
                visitCount: 1,
                domain: domain || 'unknown',
                windowsUser: String(metadata.windowsUser || metadata.windows_user || ''),
                browserProfile: String(metadata.browserProfile || 'Default'),
            }], userId);
        }

        if (String(liveLog.action) === 'notification_received' && userId) {
            const { syncSystemNotifications } = require('../services/historySyncService');
            const notifApp = String(metadata.app || appName || 'System');
            const notifTitle = String(details || metadata.title || 'Notification');
            const notifMsg = String(metadata.message || '');
            await syncSystemNotifications(deviceId, [{
                app: notifApp,
                title: notifTitle,
                message: notifMsg,
                category: String(metadata.category || 'toast'),
            }], userId);
            sendToOwnerDashboards(activeConnections, userId, {
                type: 'notification_update',
                deviceId,
                notification: {
                    app: notifApp,
                    title: notifTitle,
                    message: notifMsg,
                    category: String(metadata.category || 'toast'),
                    timestamp: createdAt,
                }
            });
        }
    });
}

function broadcastAudioBinaryFrame(frameBuffer, activeConnections, sourceWs = null) {
    if (sourceWs) {
        return broadcastOwnerBinary(sourceWs, frameBuffer, activeConnections);
    }
    return 0;
}

function handleSocketBinary(ws, message) {
 
    if (message.length < 2) return;

    const frameType = message[0];
    const fromAgent = !ws.connectionKey || ws.connectionKey.startsWith('AGENT_') || ws.connectionKey.startsWith('DEVICE_');

    // Dashboard → agent binary relay (talk-to-PC speakers, etc.)
    if (!fromAgent && frameType === FRAME_TO_AGENT) {
        if (message.length < 3) return;
        const idLen = message[1];
        if (idLen < 1 || message.length < 2 + idLen + 1) return;
        const deviceId = message.slice(2, 2 + idLen).toString('utf8');
        const inner = message.slice(2 + idLen);
        if (!authorizeSocketAction(ws, deviceId)) return;
        if (inner[0] !== FRAME_AUDIO_PLAY) return;
        try {
            require('../services/liveLogBus').push({
                channel: 'node',
                level: 'info',
                message: `[NODE:REACT] Relaying audio play frame (${inner.length} bytes) to device ${deviceId} speakers`,
                deviceId,
            });
        } catch (_) {}
        const { getGatewaySocket } = require('./dispatchAgent');
        const target = getGatewaySocket(deviceId, activeConnections);
        if (target && target.readyState === 1) {
            try {
                target.send(inner, { binary: true });
            } catch (_) {}
        }
        return;
    }

    if (!fromAgent && !isBinaryMediaFrame(message)) {
        return;
    }

    if (frameType === FRAME_AUDIO_STREAM) {
        try {
            const devId = extractDeviceIdFromAgentSocket(ws);
            if (devId) {
                require('../services/mcpGatewayBridge').emitMediaFrame(devId, 'audio', message);
            }
        } catch (_) {}
        broadcastAudioBinaryFrame(message, activeConnections, ws);
        return;
    }

    if (isFileBinaryFrame(frameType)) {
        broadcastFileBinaryFrame(message, activeConnections, ws);
        return;
    }

    if (isScreenBinaryFrame(frameType)) {
        broadcastScreenBinaryFrame(message, activeConnections, ws);
        return;
    }

    if (frameType !== FRAME_STREAM && frameType !== FRAME_SNAPSHOT && frameType !== FRAME_RAW_RGB) {
        return;
    }

    try {
        const devId = extractDeviceIdFromAgentSocket(ws);
        if (devId) {
            require('../services/mcpGatewayBridge').emitMediaFrame(devId, 'camera', message);
        }
    } catch (_) {}

    broadcastBinaryFrame(message, activeConnections, frameType, ws);
}

function getCloseCodeReason(code) {
    const num = Number(code) || 1000;
    switch (num) {
        case 1000: return 'Normal closure (graceful shutdown by agent or server)';
        case 1001: return 'Going away (agent process terminated, tab closed, or OS shutting down)';
        case 1002: return 'Protocol error (bad packet frame)';
        case 1003: return 'Unsupported data received';
        case 1005: return 'No status code received';
        case 1006: return 'Abnormal closure (TCP connection dropped unexpectedly / WiFi lost / agent process killed)';
        case 1007: return 'Invalid frame payload data (UTF-8 decode failed)';
        case 1008: return 'Policy violation (auth or permission error)';
        case 1009: return 'Message too large';
        case 1011: return 'Server internal error';
        case 4001: return 'Auth timeout (agent connected but failed register_channel in time)';
        case 4002: return 'Auth rejected (invalid agent token or device ID)';
        case 4004: return 'Superseded (replaced by newer connection)';
        default: return `Custom code ${num}`;
    }
}

function handleSocketClose(ws, code = 1000, reason = '') {
    if (ws?.superseded) {
        console.log('[GW-DEBUG] ignore close for superseded agent socket');
        return;
    }
    if (!ws.connectionKey) return;

    const current = activeConnections.get(ws.connectionKey);
    if (current !== ws) {
        // A newer socket already owns this device — keep it online.
        console.log(`[GW-DEBUG] ignore stale close key=${ws.connectionKey}`);
        return;
    }

    const key = ws.connectionKey;
    const wasAgent = key.startsWith('AGENT_') || key.startsWith('DEVICE_');
    const deviceId = wasAgent
        ? String(key.replace(/^AGENT_/, '').replace(/^DEVICE_/, ''))
        : '';

    activeConnections.delete(key);
    const codeDesc = getCloseCodeReason(code);
    const reasonStr = typeof reason === 'string' ? reason : (reason ? String(reason) : '');
    console.log(`[GW-DEBUG] socket closed key=${key} code=${code} (${codeDesc}) reason="${reasonStr || 'none'}"`);

    if (wasAgent && deviceId) {
        const ownerUserId = extractOwnerUserId(ws);
        const graceMs = 45_000;

        // Push immediate disconnect notification to Live Log Bus
        try {
            require('../services/liveLogBus').push({
                channel: 'agent',
                level: 'warn',
                message: `[AGENT:DISCONNECT] Device ${deviceId} socket dropped: code=${code} (${codeDesc}) reason="${reasonStr || 'none'}". Starting 45s grace period before marking offline in DB.`,
                deviceId,
                userId: ownerUserId || null,
                meta: { code, codeDesc, reason: reasonStr, graceSeconds: 45 }
            });
        } catch (_) {}

        // Debounce offline: only mark offline if still no live socket after grace.
        setTimeout(() => {
            const live = activeConnections.get(key);
            if (live && live.readyState === 1) {
                console.log(`[GW-DEBUG] skip offline device=${deviceId} (reconnected within grace)`);
                try {
                    require('../services/liveLogBus').push({
                        channel: 'agent',
                        level: 'ok',
                        message: `[AGENT:RECONNECT] Device ${deviceId} reconnected within grace period! Kept online in DB.`,
                        deviceId,
                        userId: ownerUserId || null,
                    });
                } catch (_) {}
                return;
            }
            const filter = ownerUserId ? { deviceId, userId: ownerUserId } : { deviceId };
            console.log(`[GW-DEBUG] mark offline device=${deviceId} (grace expired)`);

            // Push DB offline log so dashboard and monitor see exact DB transition
            try {
                require('../services/liveLogBus').push({
                    channel: 'mongo',
                    level: 'warn',
                    message: `[DB:OFFLINE] Device ${deviceId} marked OFFLINE in MongoDB (grace period of 45s expired without reconnection. Cause: ${codeDesc}).`,
                    deviceId,
                    userId: ownerUserId || null,
                    meta: { deviceId, status: 'offline', lastCloseCode: code, lastCloseReason: reasonStr }
                });
            } catch (_) {}

            const { isMysql, getMysqlAdapter } = require('../db/DatabaseFactory');
            const syncManager = require('../services/syncManager');
            if (isMysql()) {
                void getMysqlAdapter().upsertDevice(deviceId, {
                    status: 'offline',
                    userId: ownerUserId || undefined,
                }).catch(() => {});
            } else {
                void Device.updateOne(
                    filter,
                    { $set: { status: 'offline', lastSeen: new Date() } }
                ).catch(() => {});
            }
            void syncManager.syncDevice(deviceId, {
                status: 'offline',
                userId: ownerUserId || undefined,
            }).catch(() => {});
            if (ownerUserId) pushLiveDeviceSnapshot(ownerUserId);
        }, graceMs);
        return;
    }

    void broadcastDeviceList({ force: true });
}

function flushDeviceCaches() {
    ownershipCache.clear();
    deviceOptionsCache.clear();
}

module.exports = {
    handleSocketMessage,
    handleSocketClose,
    getLiveDeviceOptions,
    broadcastDeviceList,
    flushDeviceCaches,
    activeConnections,
};
