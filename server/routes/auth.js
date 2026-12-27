const express = require('express');
const User = require('../models/User');
const { isMysql, getMysqlAdapter } = require('../db/DatabaseFactory');
const {
    registerUser,
    loginUser,
    signUserToken,
    signWsTicket,
    verifyUserToken,
    createAgentCredential,
    listUserDevices,
    setUserAuthSession,
    clearUserAuthSession,
    rotateUserPairingFields,
    updateUserPairingFields,
    requestPasswordReset,
    resetPassword,
    AUTH_COOKIE,
    authCookieOptions,
    pairAgent,
    pairAdminAgent,
    verifyAdminUnlockPin
} = require('../services/authService');
const { attachUser, extractToken } = require('../middleware/auth');
const { jsonMsg, Z } = require('../utils/messages');
const { getConnectionRegistry } = require('../sockets/registry');
const { forceLogoutUserDashboards } = require('../sockets/fanout');

const router = express.Router();

function kickOtherSessions(userId) {
    try {
        const registry = getConnectionRegistry();
        forceLogoutUserDashboards(registry, userId, 'session_replaced');
    } catch (_) {
        // registry may be unavailable during early boot
    }
}

router.post('/agent/pair', async (req, res) => {
    try {
        const result = await pairAgent(req.body || {}, req);
        return res.status(200).json({
            success: true,
            agentToken: result.agentToken,
            gatewayUrl: result.gatewayUrl
        });
    } catch (error) {
        return jsonMsg(res, error.status || 500, Z.PAIR_FAILED, error.message);
    }
});

router.post('/agent/pair-admin', async (req, res) => {
    try {
        const result = await pairAdminAgent(req.body || {}, req);
        return res.status(200).json({
            success: true,
            agentToken: result.agentToken,
            gatewayUrl: result.gatewayUrl
        });
    } catch (error) {
        return jsonMsg(res, error.status || 500, Z.PAIR_FAILED, error.message);
    }
});

router.post('/register', async (req, res) => {
    try {
        const user = await registerUser(req.body || {});
        const token = signUserToken(user);
        await setUserAuthSession(user, token);
        kickOtherSessions(String(user._id));
        res.cookie(AUTH_COOKIE, token, authCookieOptions(req));

        const ip = req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.ip || '';
        const userAgent = req.headers['user-agent'] || '';
        const UserAuditLog = require('../models/UserAuditLog');
        UserAuditLog.create({
            userId: user._id,
            email: user.email,
            eventType: 'user_registered',
            ip,
            userAgent,
            status: 'info',
            reason: 'New account registered'
        }).catch(() => {});

        return res.status(200).json({
            success: true,
            code: 202,
            message: '[ZENVORA-202] Account created',
            user: {
                id: String(user._id),
                email: user.email,
                name: user.name,
                role: user.role,
                pairingToken: user.pairingToken,
                pairingUserId: user.pairingUserId,
                adminUnlocked: user.role !== 'admin'
            }
        });
    } catch (error) {
        return jsonMsg(res, error.status || 500, Z.REGISTER_FAILED, error.message);
    }
});

router.post('/login', async (req, res) => {
    try {
        const ip = req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.ip || req.connection?.remoteAddress || '';
        const userAgent = req.headers['user-agent'] || '';
        const user = await loginUser({ ...(req.body || {}), ip, userAgent });
        const token = signUserToken(user);
        await setUserAuthSession(user, token);
        kickOtherSessions(String(user._id));
        res.cookie(AUTH_COOKIE, token, authCookieOptions(req));
        return res.status(200).json({
            success: true,
            code: 201,
            message: '[ZENVORA-201] Signed in successfully',
            user: {
                id: String(user._id),
                email: user.email,
                name: user.name,
                role: user.role,
                pairingToken: user.pairingToken,
                pairingUserId: user.pairingUserId,
                adminUnlocked: user.role !== 'admin'
            }
        });
    } catch (error) {
        return jsonMsg(res, error.status || 500, Z.AUTH_FAILED, error.message);
    }
});

router.post('/forgot-password', async (req, res) => {
    try {
        const result = await requestPasswordReset(req.body?.email);
        return res.status(200).json({
            success: true,
            code: 308,
            message: result.message || '[ZENVORA-308] New code sent',
        });
    } catch (error) {
        return jsonMsg(res, error.status || 500, Z.AUTH_FAILED, error.message);
    }
});

router.post('/verify-otp', async (req, res) => {
    try {
        await verifyPasswordResetOtp(req.body?.email, req.body?.otp, { consume: false });
        return res.status(200).json({
            success: true,
            code: 203,
            message: '[ZENVORA-203] Verification successful',
        });
    } catch (error) {
        return jsonMsg(res, error.status || 401, Z.AUTH_FAILED, error.message);
    }
});

router.post('/reset-password', async (req, res) => {
    try {
        await resetPassword(req.body?.email, req.body?.otp, req.body?.newPassword);
        return res.status(200).json({
            success: true,
            code: 203,
            message: '[ZENVORA-203] Verification successful',
        });
    } catch (error) {
        return jsonMsg(res, error.status || 500, Z.AUTH_FAILED, error.message);
    }
});

router.post('/logout', async (req, res) => {
    const token = extractToken(req);
    const payload = await verifyUserToken(token);
    if (payload?.sub) {
        await clearUserAuthSession(payload.sub);
    }
    res.clearCookie(AUTH_COOKIE, { ...authCookieOptions(req), maxAge: 0 });
    return res.status(200).json({ success: true });
});

router.post('/admin-pin', attachUser, async (req, res) => {
    try {
        if (req.user?.role !== 'admin') {
            return res.status(403).json({
                success: false,
                message: 'Admin access required.',
            });
        }
        const user = await verifyAdminUnlockPin(req.user.id, req.body?.pin);
        const token = signUserToken(user, { adminUnlocked: true });
        await setUserAuthSession(user, token);
        res.cookie(AUTH_COOKIE, token, authCookieOptions(req));
        return res.status(200).json({
            success: true,
            adminUnlocked: true,
            user: {
                id: String(user._id),
                email: user.email,
                name: user.name,
                role: user.role,
                adminUnlocked: true,
            },
        });
    } catch (error) {
        return res.status(error.status || 500).json({
            success: false,
            message: error.message || 'Invalid PIN.',
        });
    }
});

router.get('/me', attachUser, async (req, res) => {
    const devices = await listUserDevices(req.user.id);
    return res.status(200).json({
        success: true,
        user: req.user,
        devices: devices.map((d) => ({
            deviceId: d.deviceId,
            label: d.label,
            lastConnectedAt: d.lastConnectedAt
        }))
    });
});

/** Short-lived WS auth ticket — use when Cookie is not sent on Upgrade. */
function issueWsTicket(req, res) {
    if (req.user?.role === 'admin' && req.user.adminUnlocked !== true) {
        return res.status(403).json({
            success: false,
            code: 'admin_pin_required',
            message: 'Admin PIN required.',
        });
    }
    const ticket = signWsTicket(req.user);
    return res.status(200).json({
        success: true,
        ticket,
        expiresIn: 120
    });
}

router.get('/ws-ticket', attachUser, issueWsTicket);
router.post('/ws-ticket', attachUser, issueWsTicket);

router.get('/agents', attachUser, async (req, res) => {
    const devices = await listUserDevices(req.user.id);
    return res.status(200).json({
        success: true,
        devices: devices.map((d) => ({
            deviceId: d.deviceId,
            label: d.label,
            lastConnectedAt: d.lastConnectedAt
        }))
    });
});

router.post('/agents', attachUser, async (req, res) => {
    try {
        const { deviceId, label } = req.body || {};
        const { credential, agentToken } = await createAgentCredential(
            req.user.id,
            deviceId,
            label
        );
        return res.status(200).json({
            success: true,
            device: {
                deviceId: credential.deviceId,
                label: credential.label
            },
            agentToken
        });
    } catch (error) {
        return res.status(error.status || 500).json({
            success: false,
            message: error.message || 'Could not register agent.'
        });
    }
});

router.get('/session', attachUser, async (req, res) => {
    const userId = req.user?.id;
    if (!userId) {
        return res.status(401).json({
            success: false,
            authenticated: false,
            code: 310,
            reason: 'session_invalid',
            message: 'Signed in elsewhere — this session was closed.',
        });
    }

    const user = isMysql()
        ? await getMysqlAdapter().findUserById(userId)
        : await User.findById(userId).select('role avatarUrl pairingToken pairingUserId').lean();
    const effectiveRole = req.user?.role || user?.role || 'user';
    const adminUnlocked = effectiveRole === 'admin' ? req.user?.adminUnlocked === true : false;
    const pages = effectiveRole === 'admin'
        ? require('../models/Permission').defaultsForRole('admin')
        : (req.user?.pages || []);

    return res.status(200).json({
        success: true,
        authenticated: true,
        adminUnlocked,
        user: {
            id: userId,
            email: req.user.email,
            name: req.user.name,
            role: effectiveRole,
            pages,
            avatarUrl: user?.avatarUrl || null,
            pairingToken: user?.pairingToken || null,
            pairingUserId: user?.pairingUserId || null,
            adminUnlocked,
        }
    });
});

/** Rotate pairing token + pairing user id (agent re-pair required after). */
router.post('/pairing/rotate', attachUser, async (req, res) => {
    try {
        const user = await rotateUserPairingFields(req.user.id);
        return res.status(200).json({
            success: true,
            code: 206,
            message: '[ZENVORA-206] Pairing credentials rotated',
            user: {
                id: String(user._id),
                pairingToken: user.pairingToken,
                pairingUserId: user.pairingUserId,
            },
        });
    } catch (error) {
        return res.status(error.status || 500).json({
            success: false,
            message: error.message || 'Could not rotate pairing credentials.',
        });
    }
});

/** Manually set pairing token / pairing user id (unique). */
router.put('/pairing', attachUser, async (req, res) => {
    try {
        const user = await updateUserPairingFields(req.user.id, req.body || {});
        return res.status(200).json({
            success: true,
            code: 207,
            message: '[ZENVORA-207] Pairing credentials updated',
            user: {
                id: String(user._id),
                pairingToken: user.pairingToken,
                pairingUserId: user.pairingUserId,
            },
        });
    } catch (error) {
        return res.status(error.status || 500).json({
            success: false,
            message: error.message || 'Could not update pairing credentials.',
        });
    }
});

/** Web client telemetry heartbeat (tracks active web presence, current page, and dwell time). */
router.post('/telemetry/heartbeat', attachUser, async (req, res) => {
    try {
        if (!req.user?.id) {
            return res.status(401).json({ success: false, message: 'Authentication required' });
        }
        const { page, pageTitle, dwellSeconds } = req.body || {};
        const ip = req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.ip || req.connection?.remoteAddress || '';
        const userAgent = req.headers['user-agent'] || '';

        const User = require('../models/User');
        const UserAuditLog = require('../models/UserAuditLog');

        await User.findByIdAndUpdate(req.user.id, {
            $set: {
                lastActiveAt: new Date(),
                currentPage: String(page || '').slice(0, 200),
                lastLoginIp: ip
            }
        });

        if (Number(dwellSeconds) > 0 && page) {
            await UserAuditLog.create({
                userId: req.user.id,
                email: req.user.email || '',
                eventType: 'page_dwell',
                page: String(page || '').slice(0, 200),
                pageTitle: String(pageTitle || '').slice(0, 200),
                dwellSeconds: Math.min(Math.round(Number(dwellSeconds) || 0), 86400),
                ip,
                userAgent,
                status: 'info',
                reason: 'Active session dwell'
            });
        }

        return res.status(200).json({ success: true, timestamp: Date.now() });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
});

module.exports = router;
