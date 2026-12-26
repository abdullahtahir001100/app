const express = require('express');
const router = express.Router();
const Device = require('../models/Device');
const AgentCredential = require('../models/AgentCredential');
const { getLiveDeviceOptions } = require('../sockets/handler');
const { verifyAgentToken } = require('../services/authService');
const { persistHistoryPayload } = require('../services/historySyncService');
const { recordAndroidBeat, overlayDeviceStatus } = require('../services/androidBeat');
const { getConnectionRegistry } = require('../sockets/registry');
const {
    attachUser,
    requireUserIdOwnership,
    requireDeviceAccess,
    userCanAccessAnyDevice,
} = require('../middleware/auth');
const { isMysql, getMysqlAdapter } = require('../db/DatabaseFactory');
const syncManager = require('../services/syncManager');

router.get('/devices', attachUser, requireUserIdOwnership, async (req, res) => {
    try {
        const seeAll = await userCanAccessAnyDevice(req.user);
        const userIdStr = String(req.user.id || '');
        const query = seeAll
            ? {}
            : {
                $or: [
                    { userId: req.user.id },
                    { userId: userIdStr }
                ]
            };

        let allDevices = [];
        let credentials = [];
        if (isMysql()) {
            const adapter = getMysqlAdapter();
            allDevices = await adapter.listDevices(seeAll ? {} : { userId: req.user.id });
            credentials = await adapter.listAllAgentCredentials(500);
            if (!seeAll) {
                credentials = credentials.filter((c) => String(c.userId) === userIdStr);
            }
        } else {
            [allDevices, credentials] = await Promise.all([
                Device.find(query).sort({ lastSeen: -1 }).lean(),
                AgentCredential.find(seeAll ? {} : { userId: req.user.id }).lean()
            ]);
        }

        const liveDevices = getLiveDeviceOptions(req.user.id, { seeAll });
        const liveDeviceIds = new Set(liveDevices.map((device) => String(device.value)));
        const registry = getConnectionRegistry();
        const { isCommandReady } = require('../sockets/dispatchAgent');

        const deviceMap = new Map();

        // 1. Add database Device records
        for (const device of allDevices) {
            const deviceId = String(device.deviceId || '');
            if (!deviceId) continue;
            const isLive = liveDeviceIds.has(deviceId);
            deviceMap.set(deviceId, {
                ...device,
                deviceId,
                status: overlayDeviceStatus(deviceId, device.platform, device.lastAndroidBeatAt, isLive, registry),
                commandReady: isCommandReady(deviceId, registry),
                label: device.hostname || deviceId,
                value: deviceId
            });
        }

        // 2. Synthesize missing devices from registered AgentCredentials
        for (const cred of credentials) {
            const deviceId = String(cred.deviceId || '');
            if (!deviceId || deviceMap.has(deviceId)) continue;
            const isLive = liveDeviceIds.has(deviceId);
            deviceMap.set(deviceId, {
                deviceId,
                userId: cred.userId,
                hostname: cred.label || deviceId,
                platform: 'unknown',
                status: isLive ? 'online' : 'offline',
                commandReady: isCommandReady(deviceId, registry),
                label: cred.label || deviceId,
                value: deviceId,
                lastSeen: cred.lastConnectedAt || cred.updatedAt || new Date()
            });
        }

        // 3. Synthesize any currently active live devices connected via WebSocket
        for (const liveDev of liveDevices) {
            const deviceId = String(liveDev.value || '');
            if (!deviceId || deviceMap.has(deviceId)) continue;
            deviceMap.set(deviceId, {
                deviceId,
                userId: req.user.id,
                hostname: liveDev.label || deviceId,
                platform: 'unknown',
                status: 'online',
                commandReady: isCommandReady(deviceId, registry),
                label: liveDev.label || deviceId,
                value: deviceId,
                lastSeen: new Date()
            });
        }

        const devices = Array.from(deviceMap.values());
        return res.status(200).json({ success: true, devices });

    } catch (error) {
        return res.status(500).json({ success: false, error: error.message });
    }
});

router.get('/devices/:deviceId', attachUser, requireUserIdOwnership, requireDeviceAccess, async (req, res) => {
    try {
        const seeAll = await userCanAccessAnyDevice(req.user);
        const filter = seeAll
            ? { deviceId: req.params.deviceId }
            : { userId: req.user.id, deviceId: req.params.deviceId };
        let device;
        if (isMysql()) {
            device = await getMysqlAdapter().findDeviceById(req.params.deviceId);
            if (device && !seeAll && String(device.userId) !== String(req.user.id)) {
                device = null;
            }
        } else {
            device = await Device.findOne(filter).lean();
        }
        if (!device) {
            return res.status(404).json({ success: false, message: 'Device not found' });
        }

        const liveDevices = getLiveDeviceOptions(req.user.id, { seeAll });
        const registry = getConnectionRegistry();
        const isLive = liveDevices.some((d) => String(d.value) === String(device.deviceId));

        res.status(200).json({
            success: true,
            device: {
                ...device,
                status: overlayDeviceStatus(device.deviceId, device.platform, device.lastAndroidBeatAt, isLive, registry)
            }
        });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

router.get('/live-agents', attachUser, requireUserIdOwnership, async (req, res) => {
    try {
        const seeAll = await userCanAccessAnyDevice(req.user);
        const liveDevices = getLiveDeviceOptions(req.user.id, { seeAll });
        const liveDeviceIds = new Set(liveDevices.map((device) => String(device.value)));
        const query = seeAll ? {} : { userId: req.user.id };

        let deviceRecords;
        if (isMysql()) {
            deviceRecords = await getMysqlAdapter().listDevices(query);
        } else {
            deviceRecords = await Device.find(query).sort({ lastSeen: -1 }).lean();
        }

        const metricPercent = (value) => {
            if (typeof value === 'number' && Number.isFinite(value)) {
                return Math.max(0, Math.min(100, value));
            }
            if (typeof value === 'string' && value.trim() !== '') {
                const n = Number(value);
                if (Number.isFinite(n)) return Math.max(0, Math.min(100, n));
            }
            return null;
        };

        const registry = getConnectionRegistry();
        const devices = deviceRecords.map((record) => {
            const deviceId = String(record.deviceId || '');
            const isLive = liveDeviceIds.has(deviceId);
            return {
                value: deviceId,
                label: record.hostname || deviceId,
                role: 'AGENT',
                platform: record.platform || 'unknown',
                status: overlayDeviceStatus(deviceId, record.platform, record.lastAndroidBeatAt, isLive, registry),
                localIp: record.localIp || '',
                publicIp: record.publicIp || '',
                clientPort: typeof record.clientPort === 'number' ? record.clientPort : 0,
                agentVersion: record.agentVersion || '1.1',
                battery: metricPercent(record.battery),
                storage: metricPercent(record.storage),
                network: record.network || '',
                latitude: record.latitude,
                longitude: record.longitude,
                country: record.country || '',
                region: record.region || '',
                city: record.city || '',
                isp: record.isp || '',
                timezone: record.timezone || '',
                hostname: record.hostname || '',
                username: record.username || '',
                osVersion: record.osVersion || '',
                architecture: record.architecture || '',
                cpu: record.cpu || '',
                ram: record.ram,
                lastSeen: record.lastSeen ? (record.lastSeen instanceof Date ? record.lastSeen.toISOString() : record.lastSeen) : null,
            };
        });

        res.status(200).json({ success: true, devices });
    } catch (error) {
        res.status(500).json({ success: false, devices: [], message: error.message });
    }
});

router.post('/bump-version', attachUser, async (req, res) => {
    try {
        const deviceId = String(req.body?.deviceId || '').trim();
        if (!deviceId) return res.status(400).json({ success: false, message: 'deviceId required' });
        const dev = await Device.findOne({ deviceId });
        if (!dev) return res.status(404).json({ success: false, message: 'Device not found' });
        const cur = String(dev.agentVersion || '1.1').trim();
        const parts = cur.split('.');
        const major = Number(parts[0]) || 1;
        const minor = (Number(parts[1]) || 1) + 1;
        const nextVersion = `${major}.${minor}`;
        dev.agentVersion = nextVersion;
        await dev.save();
        return res.status(200).json({ success: true, agentVersion: nextVersion });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
});

router.post('/heartbeat', attachUser, requireUserIdOwnership, requireDeviceAccess, async (req, res) => {
    try {
        const { deviceId, localIp, clientPort, platform } = req.body;
        const publicIp = req.headers['x-forwarded-for']?.split(',')[0] || req.socket.remoteAddress;

        if (!deviceId || !localIp) return res.status(400).json({ success: false });

        let updatedDevice;
        if (isMysql()) {
            updatedDevice = await getMysqlAdapter().upsertDevice(deviceId, {
                platform,
                localIp,
                publicIp,
                clientPort,
                status: 'online',
                userId: req.user.id
            });
        } else {
            updatedDevice = await Device.findOneAndUpdate(
                { deviceId },
                {
                    $set: {
                        platform, localIp, publicIp, clientPort,
                        status: 'online', lastSeen: new Date(),
                    },
                    $setOnInsert: {
                        userId: req.user.id,
                        deviceId,
                    },
                },
                { new: true, upsert: true }
            );
        }

        void syncManager.syncDevice(deviceId, {
            platform,
            localIp,
            publicIp,
            clientPort,
            status: 'online',
            userId: req.user.id
        }).catch(() => {});

        res.status(200).json({ success: true, data: updatedDevice });
    } catch (error) { res.status(500).json({ error: error.message }); }
});

router.post('/android-beat', async (req, res) => {
    try {
        const body = req.body || {};
        const deviceId = String(body.deviceId || '').trim();
        const agentToken = String(body.agentToken || body.authToken || '').trim();
        if (!deviceId || !agentToken) {
            return res.status(400).json({ success: false, message: 'deviceId and agentToken required' });
        }
        const cred = await verifyAgentToken(deviceId, agentToken);
        if (!cred) {
            return res.status(401).json({ success: false, message: 'invalid agent token' });
        }
        const userId = cred.userId;
        await recordAndroidBeat(deviceId, {
            userId,
            platform: 'android',
            hostname: body.hostname,
            battery: body.battery,
            storage: body.storage,
            network: body.network,
            localIp: body.localIp,
        });

        const history = body.history && typeof body.history === 'object' ? body.history : {};
        const flushed = {};
        for (const [command, data] of Object.entries(history)) {
            if (!Array.isArray(data) || data.length === 0) continue;
            flushed[command] = await persistHistoryPayload(deviceId, {
                command,
                data,
                userId,
                platform: 'android',
            });
        }

        res.status(200).json({ success: true, flushed });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

router.get('/my-ip', (req, res) => {
    const forwarded = req.headers['x-forwarded-for'];
    const rawIp = (forwarded ? forwarded.split(',')[0].trim() : req.socket.remoteAddress) || '127.0.0.1';
    const ip = rawIp.replace(/^::ffff:/, '');
    res.status(200).json({ success: true, ip });
});

router.delete('/devices/:deviceId', attachUser, requireUserIdOwnership, async (req, res) => {
    try {
        const { deviceId } = req.params;
        if (!deviceId) return res.status(400).json({ success: false, error: 'Device ID required' });

        if (isMysql()) {
            const adapter = getMysqlAdapter();
            if (adapter && typeof adapter.deleteDevice === 'function') {
                await adapter.deleteDevice(deviceId);
            }
        } else {
            await Device.deleteMany({ deviceId });
            await AgentCredential.deleteMany({ deviceId });
        }
        res.status(200).json({ success: true, message: 'Device removed successfully', deviceId });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

module.exports = router;
