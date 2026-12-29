const express = require('express');
const router = express.Router();
const { attachUser, requireAdmin } = require('../middleware/auth');
const McpToken = require('../models/McpToken');
const McpLog = require('../models/McpLog');
const User = require('../models/User');
const {
    ALL_MCP_SCOPES,
    createMcpToken,
    listMcpTokens,
    revokeMcpToken,
} = require('../services/mcpAuthService');

router.use(attachUser);

router.get('/tokens', async (req, res) => {
    try {
        const tokens = await listMcpTokens(req.user.id);
        return res.json({
            success: true,
            availableScopes: req.user.role === 'admin'
                ? ALL_MCP_SCOPES
                : ALL_MCP_SCOPES.filter((s) => s !== 'admin:all'),
            tokens,
        });
    } catch (err) {
        return res.status(500).json({ success: false, message: err.message });
    }
});

router.post('/tokens', async (req, res) => {
    try {
        const { label, scopes, allowDestructive, expiresInDays } = req.body || {};
        if (Array.isArray(scopes) && scopes.includes('admin:all')) {
            if (req.user.role !== 'admin' || req.user.adminUnlocked !== true) {
                return res.status(403).json({
                    success: false,
                    message: 'Unlocked Master Admin PIN required to mint admin:all MCP keys.',
                });
            }
        }
        const created = await createMcpToken({
            user: req.user,
            label,
            scopes,
            allowDestructive,
            expiresInDays,
        });
        return res.status(201).json({ success: true, ...created });
    } catch (err) {
        return res.status(err.status || 500).json({ success: false, message: err.message });
    }
});

router.delete('/tokens/:id', async (req, res) => {
    try {
        const ok = await revokeMcpToken(req.user.id, req.params.id, req.user.role === 'admin');
        if (!ok) {
            return res.status(404).json({ success: false, message: 'MCP token not found.' });
        }
        return res.json({ success: true });
    } catch (err) {
        return res.status(500).json({ success: false, message: err.message });
    }
});

// User's own MCP request & reply logs
router.get('/logs', async (req, res) => {
    try {
        const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 200));
        const seeAll = req.user.role === 'admin' && req.user.adminUnlocked === true;
        const query = seeAll ? {} : { userId: req.user.id };
        if (req.query.status === 'ok' || req.query.status === 'error') {
            query.status = req.query.status;
        }
        if (req.query.tool) {
            query.toolName = String(req.query.tool).trim();
        }
        if (req.query.deviceId) {
            query.deviceId = String(req.query.deviceId).trim();
        }
        const rawLogs = await McpLog.find(query).sort({ createdAt: -1 }).limit(limit).lean();
        const logs = rawLogs.map((l) => ({
            ...l,
            id: String(l._id || l.id || ''),
            method: l.method || 'tools/call',
            toolName: l.toolName || l.tool || l.method || 'mcp_tool',
            status: l.status || 'ok',
            success: l.status !== 'error',
            durationMs: Number(l.durationMs || 0),
            deviceId: String(l.deviceId || l.args?.deviceId || l.request?.deviceId || ''),
            createdAt: l.createdAt,
        }));
        return res.json({ success: true, count: logs.length, logs });
    } catch (err) {
        return res.status(500).json({ success: false, message: err.message });
    }
});

// Admin: Manage all MCP keys, stats, and all request/reply logs
router.get('/admin/overview', requireAdmin, async (req, res) => {
    try {
        const limit = Math.min(300, Math.max(1, Number(req.query.limit) || 100));
        const logQuery = {};
        if (req.query.status === 'ok' || req.query.status === 'error') {
            logQuery.status = req.query.status;
        }
        if (req.query.tool) {
            logQuery.toolName = String(req.query.tool).trim();
        }
        if (req.query.userId) {
            logQuery.userId = String(req.query.userId).trim();
        }
        if (req.query.tokenId) {
            logQuery.tokenId = String(req.query.tokenId).trim();
        }
        if (req.query.from || req.query.to) {
            logQuery.createdAt = {};
            if (req.query.from) {
                const d = new Date(String(req.query.from));
                if (!Number.isNaN(d.getTime())) logQuery.createdAt.$gte = d;
            }
            if (req.query.to) {
                const d = new Date(String(req.query.to));
                if (!Number.isNaN(d.getTime())) {
                    d.setHours(23, 59, 59, 999);
                    logQuery.createdAt.$lte = d;
                }
            }
            if (Object.keys(logQuery.createdAt).length === 0) delete logQuery.createdAt;
        }
        if (req.query.q) {
            const rx = new RegExp(String(req.query.q).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
            logQuery.$or = [{ toolName: rx }, { userEmail: rx }, { deviceId: rx }, { tokenLabel: rx }];
        }

        const since24h = new Date(Date.now() - 24 * 60 * 60 * 1000);
        const [tokens, users, logs, totalCalls, errorCalls, calls24h] = await Promise.all([
            McpToken.find({}).sort({ createdAt: -1 }).select('-tokenHash').lean(),
            User.find({}).select('name email role').lean(),
            McpLog.find(logQuery).sort({ createdAt: -1 }).limit(limit).lean(),
            McpLog.countDocuments({}),
            McpLog.countDocuments({ status: 'error' }),
            McpLog.countDocuments({ createdAt: { $gte: since24h } }),
        ]);

        const userMap = new Map(users.map((u) => [String(u._id), u]));
        const enrichedTokens = tokens.map((t) => {
            const u = userMap.get(String(t.userId));
            return {
                id: String(t._id),
                userId: String(t.userId),
                userName: u?.name || 'Unknown',
                userEmail: u?.email || '',
                userRole: u?.role || 'user',
                label: t.label,
                prefix: t.prefix,
                scopes: t.scopes || [],
                allowDestructive: Boolean(t.allowDestructive),
                lastUsedAt: t.lastUsedAt,
                revokedAt: t.revokedAt,
                createdAt: t.createdAt,
            };
        });

        return res.json({
            success: true,
            stats: {
                totalTokens: tokens.length,
                activeTokens: tokens.filter((t) => !t.revokedAt).length,
                totalCalls,
                errorCalls,
                calls24h,
            },
            tokens: enrichedTokens,
            logs,
        });
    } catch (err) {
        return res.status(500).json({ success: false, message: err.message });
    }
});

router.patch('/admin/tokens/:id', requireAdmin, async (req, res) => {
    try {
        const update = {};
        if (typeof req.body?.allowDestructive === 'boolean') {
            update.allowDestructive = req.body.allowDestructive;
        }
        if (typeof req.body?.active === 'boolean') {
            update.revokedAt = req.body.active ? null : new Date();
        }
        if (Array.isArray(req.body?.scopes)) {
            update.scopes = req.body.scopes.filter((s) => ALL_MCP_SCOPES.includes(s));
        }
        const doc = await McpToken.findByIdAndUpdate(req.params.id, { $set: update }, { new: true })
            .select('-tokenHash')
            .lean();
        if (!doc) return res.status(404).json({ success: false, message: 'Token not found.' });
        return res.json({ success: true, token: doc });
    } catch (err) {
        return res.status(500).json({ success: false, message: err.message });
    }
});

router.delete('/admin/logs', requireAdmin, async (_req, res) => {
    try {
        await McpLog.deleteMany({});
        return res.json({ success: true });
    } catch (err) {
        return res.status(500).json({ success: false, message: err.message });
    }
});

// Stream a temporary recorded screen/camera clip; auto-deletes after download when ?consume=1
router.get('/media/:clipId', async (req, res) => {
    try {
        const fs = require('fs');
        const { authenticateMcpBearer } = require('../services/mcpAuthService');
        const { getMediaClip, deleteMediaClip } = require('../services/mcpMediaRecorder');

        const clip = getMediaClip(req.params.clipId);
        if (!clip || !fs.existsSync(clip.filePath)) {
            return res.status(404).json({ success: false, message: 'Clip not found or expired.' });
        }

        // Authenticate via signed clip download token (?dt=), Bearer MCP token, ?token=, or dashboard session
        const dt = String(req.query.dt || '').trim();
        let authorized = Boolean(dt && clip.downloadToken && dt === clip.downloadToken);

        let userId = null;
        let role = null;
        if (!authorized) {
            const bearer = req.headers.authorization || (req.query.token ? `Bearer ${req.query.token}` : '');
            if (bearer && bearer.startsWith('Bearer zv_mcp_')) {
                const auth = await authenticateMcpBearer(bearer);
                if (auth) {
                    userId = String(auth.userId);
                    role = auth.role;
                    authorized = role === 'admin' || !clip.userId || clip.userId === userId;
                }
            }
        }
        if (!authorized) {
            // Check dashboard cookie/JWT auth if present
            await new Promise((resolve) => {
                requireAuth(req, { status: () => ({ json: () => resolve() }) }, () => {
                    if (req.user) {
                        userId = String(req.user.id || req.user._id || '');
                        role = req.user.role;
                        authorized = role === 'admin' || !clip.userId || clip.userId === userId;
                    }
                    resolve();
                });
            });
        }
        if (!authorized) {
            return res.status(401).json({ success: false, message: 'Unauthorized.' });
        }

        res.setHeader('Content-Type', clip.mimeType || 'video/mp4');
        res.setHeader('Content-Length', clip.bytes);
        res.setHeader(
            'Content-Disposition',
            `attachment; filename="${clip.clipId}.${clip.mimeType === 'video/mp4' ? 'mp4' : 'mjpeg'}"`
        );

        const stream = fs.createReadStream(clip.filePath);
        stream.on('error', () => {
            if (!res.headersSent) res.status(500).end();
        });
        res.on('finish', () => {
            if (String(req.query.consume || '') === '1') {
                deleteMediaClip(clip.clipId);
            }
        });
        stream.pipe(res);
    } catch (err) {
        return res.status(500).json({ success: false, message: err.message });
    }
});

module.exports = router;
