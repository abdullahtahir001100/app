const crypto = require('crypto');
const McpToken = require('../models/McpToken');
const User = require('../models/User');
const Device = require('../models/Device');
const UserAuditLog = require('../models/UserAuditLog');
const McpLog = require('../models/McpLog');
const { loadUserPermissions, userHasPage } = require('../middleware/auth');
const { isUserMasterAdmin } = require('./adminAuthService');
const liveLogBus = require('./liveLogBus');

const ALL_MCP_SCOPES = [
    'read:devices',
    'read:logs',
    'read:files',
    'write:files',
    'exec:shell',
    'control:device',
    'control:media',
    'ai:pilot',
    'admin:all',
];

function hashToken(rawToken) {
    return crypto.createHash('sha256').update(String(rawToken || '')).digest('hex');
}

function getCipherKey() {
    const secret = process.env.JWT_SECRET || process.env.NEXTAUTH_SECRET || 'zenvora-mcp-fallback-key';
    return crypto.createHash('sha256').update(secret).digest();
}

function encryptToken(rawToken) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', getCipherKey(), iv);
    const enc = Buffer.concat([cipher.update(String(rawToken), 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `${iv.toString('hex')}:${tag.toString('hex')}:${enc.toString('hex')}`;
}

function decryptToken(payload) {
    if (!payload || typeof payload !== 'string') return null;
    try {
        const [ivHex, tagHex, dataHex] = payload.split(':');
        if (!ivHex || !tagHex || !dataHex) return null;
        const decipher = crypto.createDecipheriv(
            'aes-256-gcm',
            getCipherKey(),
            Buffer.from(ivHex, 'hex')
        );
        decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
        const dec = Buffer.concat([
            decipher.update(Buffer.from(dataHex, 'hex')),
            decipher.final(),
        ]);
        return dec.toString('utf8');
    } catch {
        return null;
    }
}

function generateRawToken() {
    return `zv_mcp_${crypto.randomBytes(28).toString('hex')}`;
}

function sanitizeScopes(scopes, isAdmin) {
    const requested = Array.isArray(scopes) && scopes.length ? scopes : ['read:devices', 'read:logs', 'read:files'];
    const valid = requested.filter((s) => ALL_MCP_SCOPES.includes(s));
    if (!isAdmin) {
        return valid.filter((s) => s !== 'admin:all');
    }
    return valid;
}

async function createMcpToken({ user, label, scopes, allowDestructive, expiresInDays = null }) {
    const userId = String(user.id || user._id);
    const isAdmin = user.role === 'admin' && (await isUserMasterAdmin(user.email));
    // Auto-assign scopes from user's role when none explicitly supplied; page ACLs are enforced live at runtime.
    const defaultScopes = isAdmin
        ? ALL_MCP_SCOPES
        : ALL_MCP_SCOPES.filter((s) => s !== 'admin:all');
    const cleanScopes =
        Array.isArray(scopes) && scopes.length
            ? sanitizeScopes(scopes, isAdmin)
            : defaultScopes;
    const effectiveDestructive =
        typeof allowDestructive === 'boolean' ? allowDestructive : true;

    // Deactivate any previous active key for this user so only 1 active key exists at a time
    await McpToken.updateMany(
        { userId, revokedAt: null },
        { $set: { revokedAt: new Date() } }
    );

    const rawToken = generateRawToken();
    const tokenHash = hashToken(rawToken);
    const prefix = rawToken.slice(0, 14);
    const expiresAt =
        Number.isFinite(Number(expiresInDays)) && Number(expiresInDays) > 0
            ? new Date(Date.now() + Number(expiresInDays) * 86400 * 1000)
            : null;

    const doc = await McpToken.create({
        userId,
        label: String(label || 'MCP Client Key').trim().slice(0, 80) || 'MCP Client Key',
        prefix,
        tokenHash,
        encryptedToken: encryptToken(rawToken),
        scopes: cleanScopes,
        allowDestructive: effectiveDestructive,
        expiresAt,
    });

    return {
        token: rawToken,
        record: {
            id: String(doc._id),
            label: doc.label,
            prefix: doc.prefix,
            scopes: doc.scopes,
            allowDestructive: doc.allowDestructive,
            expiresAt: doc.expiresAt,
            createdAt: doc.createdAt,
        },
    };
}

async function listMcpTokens(userId) {
    const docs = await McpToken.find({ userId })
        .sort({ createdAt: -1 })
        .limit(20)
        .select('-tokenHash')
        .lean();
    return docs.map((d) => ({
        id: String(d._id),
        label: d.label,
        prefix: d.prefix,
        token: decryptToken(d.encryptedToken),
        scopes: d.scopes || [],
        allowDestructive: Boolean(d.allowDestructive),
        lastUsedAt: d.lastUsedAt,
        revokedAt: d.revokedAt,
        expiresAt: d.expiresAt,
        createdAt: d.createdAt,
    }));
}

async function revokeMcpToken(userId, tokenId, isAdmin = false) {
    const query = isAdmin ? { _id: tokenId } : { _id: tokenId, userId };
    const res = await McpToken.deleteOne(query);
    return (res?.deletedCount || 0) > 0;
}

/**
 * Authenticate a raw MCP Bearer token and resolve LIVE user permissions from DB.
 * Never caches stale permissions: if an admin revokes a user's page permission (e.g. logs.browser),
 * the MCP call is blocked immediately.
 */
async function authenticateMcpToken(rawToken) {
    const token = String(rawToken || '').replace(/^Bearer\s+/i, '').trim();
    if (!token) {
        throw Object.assign(new Error('Missing MCP Bearer token'), { status: 401 });
    }

    const doc = await McpToken.findOne({ tokenHash: hashToken(token), revokedAt: null }).lean();
    if (!doc) {
        throw Object.assign(new Error('Invalid or revoked MCP token'), { status: 401 });
    }
    if (doc.expiresAt && new Date(doc.expiresAt).getTime() < Date.now()) {
        throw Object.assign(new Error('MCP token expired'), { status: 401 });
    }

    const user = await User.findById(doc.userId).lean();
    if (!user || user.isBlocked) {
        throw Object.assign(new Error('User account disabled or blocked'), { status: 403 });
    }

    const isAdmin = user.role === 'admin' && (await isUserMasterAdmin(user.email));
    const role = isAdmin ? 'admin' : 'user';
    const pages = await loadUserPermissions(String(user._id), role);

    void McpToken.updateOne({ _id: doc._id }, { $set: { lastUsedAt: new Date() } }).catch(() => {});

    return {
        userId: String(user._id),
        email: user.email,
        name: user.name,
        role,
        isAdmin,
        pages: isAdmin ? pages : pages.filter((p) => p !== 'admin' && p !== 'devices.any'),
        scopes: Array.isArray(doc.scopes) ? doc.scopes : [],
        allowDestructive: Boolean(doc.allowDestructive),
        tokenId: String(doc._id),
        tokenLabel: doc.label,
    };
}

function assertMcpScope(ctx, requiredScope) {
    if (ctx.isAdmin && ctx.scopes.includes('admin:all')) return;
    if (!ctx.scopes.includes(requiredScope)) {
        throw Object.assign(new Error(`MCP token missing required scope: ${requiredScope}`), { status: 403 });
    }
}

function assertMcpPage(ctx, pageKey, requiredScope) {
    assertMcpScope(ctx, requiredScope);
    if (ctx.isAdmin) return;
    if (!userHasPage(ctx.pages, pageKey)) {
        throw Object.assign(
            new Error(`Permission denied: your account does not have access to '${pageKey}'.`),
            { status: 403 }
        );
    }
}

function assertAdmin(ctx) {
    if (!ctx.isAdmin || !ctx.scopes.includes('admin:all')) {
        throw Object.assign(new Error('Master Admin access (admin:all scope) required for this operation.'), {
            status: 403,
        });
    }
}

async function assertDeviceOwnership(ctx, deviceId) {
    const id = String(deviceId || '').trim();
    if (!id) {
        throw Object.assign(new Error('deviceId is required'), { status: 400 });
    }
    const device = await Device.findOne({ deviceId: id }).lean();
    if (!device) {
        throw Object.assign(new Error(`Device not found: ${id}`), { status: 404 });
    }
    if (ctx.isAdmin) return device;
    if (userHasPage(ctx.pages, 'devices.any')) return device;
    if (String(device.userId || '') !== String(ctx.userId)) {
        throw Object.assign(new Error(`Access denied: device '${id}' belongs to another user.`), {
            status: 403,
        });
    }
    return device;
}

function truncatePayload(val, maxChars = 24000) {
    try {
        const s = typeof val === 'string' ? val : JSON.stringify(val);
        if (!s || s.length <= maxChars) return val;
        return s.slice(0, maxChars) + `\n... [truncated ${s.length - maxChars} chars]`;
    } catch {
        return String(val || '');
    }
}

async function recordMcpAudit(ctx, toolName, targetDeviceId, argsSummary, ok, errorMsg = null, responsePayload = null, durationMs = 0) {
    try {
        liveLogBus.push({
            channel: 'mcp',
            level: ok ? 'info' : 'warn',
            message: `[MCP:${ctx.tokenLabel}] ${toolName}${targetDeviceId ? ` (${targetDeviceId})` : ''} -> ${ok ? 'OK' : errorMsg || 'FAIL'} (${durationMs}ms)`,
            deviceId: targetDeviceId || null,
            userId: ctx.userId,
            meta: { tool: toolName, ok, durationMs, args: argsSummary },
        });
        await McpLog.create({
            userId: ctx.userId,
            userEmail: ctx.email || '',
            tokenId: ctx.tokenId || '',
            tokenLabel: ctx.tokenLabel || '',
            toolName,
            deviceId: targetDeviceId || null,
            requestArgs: truncatePayload(argsSummary || {}, 8000),
            responsePayload: truncatePayload(responsePayload, 24000),
            status: ok ? 'ok' : 'error',
            errorMessage: errorMsg ? String(errorMsg).slice(0, 1000) : null,
            durationMs: Number(durationMs) || 0,
            transport: ctx.transport || 'http',
        }).catch(() => {});
        await UserAuditLog.create({
            userId: ctx.userId,
            action: `MCP_${toolName.toUpperCase()}`,
            details: `${toolName} via token "${ctx.tokenLabel}"${targetDeviceId ? ` on ${targetDeviceId}` : ''}${errorMsg ? ` — ${errorMsg}` : ''}`,
            ip: 'mcp',
        }).catch(() => {});
    } catch (_) {}
}

module.exports = {
    ALL_MCP_SCOPES,
    createMcpToken,
    listMcpTokens,
    revokeMcpToken,
    authenticateMcpToken,
    assertMcpScope,
    assertMcpPage,
    assertAdmin,
    assertDeviceOwnership,
    recordMcpAudit,
};
