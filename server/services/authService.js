const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const User = require('../models/User');
const UserAuditLog = require('../models/UserAuditLog');
const AgentCredential = require('../models/AgentCredential');
const Device = require('../models/Device');
const { ensureMongooseConnected } = require('../db/mongo/connection');
const { sendPasswordResetOtp } = require('./mailService');
const { isMysql, getMysqlAdapter } = require('../db/DatabaseFactory');
const { isUserMasterAdmin, enforceAdminRoleIsolation } = require('./adminAuthService');

async function recordUserAudit({ userId, email, eventType, page, pageTitle, dwellSeconds, ip, userAgent, status, reason, metadata }) {
    try {
        await UserAuditLog.create({
            userId: userId || null,
            email: String(email || '').trim().toLowerCase(),
            eventType,
            page: String(page || ''),
            pageTitle: String(pageTitle || ''),
            dwellSeconds: Number(dwellSeconds) || 0,
            ip: String(ip || ''),
            userAgent: String(userAgent || ''),
            status: status || 'info',
            reason: String(reason || ''),
            metadata: metadata || {}
        });
    } catch (_) {}
}

const JWT_SECRET = process.env.JWT_SECRET || process.env.NEXTAUTH_SECRET;
const JWT_EXPIRES = process.env.JWT_EXPIRES || '7d';
const AUTH_COOKIE = 'auth_token';

function getJwtSecret() {
    if (!JWT_SECRET) {
        throw new Error('JWT_SECRET is required.');
    }
    return JWT_SECRET;
}

function isAdminRole(role) {
    return role === 'admin';
}

function isAdminUnlocked(payload) {
    if (!payload || !isAdminRole(payload.role)) return true;
    return payload.adminUnlocked === true;
}

function signUserToken(user, options = {}) {
    const payload = {
        sub: String(user._id || user.id || user.sub),
        email: user.email,
        role: user.role,
        name: user.name,
        avatarUrl: user.avatarUrl || ''
    };
    if (isAdminRole(user.role)) {
        payload.adminUnlocked = options.adminUnlocked === true;
    }
    return jwt.sign(payload, getJwtSecret(), { expiresIn: JWT_EXPIRES });
}

/** Short-lived ticket for browser WebSocket auth (cookie may not ride Upgrade). */
function signWsTicket(user) {
    const payload = {
        sub: String(user.id || user._id || user.sub),
        email: user.email,
        role: user.role,
        name: user.name,
        purpose: 'ws'
    };
    if (isAdminRole(user.role)) {
        payload.adminUnlocked = user.adminUnlocked === true;
    }
    return jwt.sign(
        payload,
        getJwtSecret(),
        // 2m was too short under reconnect storms → expired ticket → pending →
        // "dashboard authentication required".
        { expiresIn: '15m' }
    );
}

function verifyWsTicket(token) {
    if (!token) return null;
    try {
        const payload = jwt.verify(token, getJwtSecret());
        if (!payload?.sub || payload.purpose !== 'ws') return null;
        if (!isAdminUnlocked(payload)) return null;
        return payload;
    } catch {
        return null;
    }
}

const verifiedTokenCache = new Map();

function hashAuthTokenSha256(token) {
    return 'sha256:' + crypto.createHash('sha256').update(String(token)).digest('hex');
}

function timingSafeHexEqual(a, b) {
    const bufA = Buffer.from(String(a));
    const bufB = Buffer.from(String(b));
    if (bufA.length !== bufB.length) return false;
    return crypto.timingSafeEqual(bufA, bufB);
}

async function verifyUserToken(token) {
    if (!token) return null;
    try {
        const payload = jwt.verify(token, getJwtSecret());
        if (!payload?.sub) return null;

        const user = isMysql()
            ? await getMysqlAdapter().findUserById(payload.sub)
            : await User.findById(payload.sub).lean();
        if (!user) return null;
        if (user.isBlocked) return null;
        if (user.authTokenHash) {
            let matches = false;
            if (String(user.authTokenHash).startsWith('sha256:')) {
                matches = timingSafeHexEqual(hashAuthTokenSha256(token), user.authTokenHash);
            } else {
                const cachedHash = verifiedTokenCache.get(token);
                if (cachedHash && cachedHash === user.authTokenHash) {
                    matches = true;
                } else {
                    matches = await bcrypt.compare(token, user.authTokenHash);
                    if (matches) {
                        if (verifiedTokenCache.size > 500) verifiedTokenCache.clear();
                        verifiedTokenCache.set(token, user.authTokenHash);
                    }
                }
            }
            if (!matches) return null;
        }

        // Strictly verify admin authorization against Master Admin Database
        let role = user.role || payload.role || 'user';
        let adminUnlocked = false;
        if (role === 'admin') {
            const isMaster = await isUserMasterAdmin(payload.email || user.email);
            if (isMaster) {
                adminUnlocked = payload.adminUnlocked === true;
            } else {
                role = 'user';
                adminUnlocked = false;
            }
        }

        return {
            ...payload,
            role,
            adminUnlocked,
            avatarUrl: user.avatarUrl || ''
        };
    } catch {
        return null;
    }
}

/**
 * Sync JWT-only check for WebSocket upgrade.
 * Never touches Mongo/bcrypt — upgrade must stay under ~50ms or browsers fail the handshake.
 */
function verifyUserTokenFast(token) {
    if (!token) return null;
    try {
        const payload = jwt.verify(token, getJwtSecret());
        if (!payload?.sub) return null;
        if (!isAdminUnlocked(payload)) return null;
        return payload;
    } catch {
        return null;
    }
}

async function ensureAuthDatabase() {
    if (isMysql()) {
        const { ensureMysqlConnected, initializeMysqlTables } = require('../db/mysql/connection');
        const p = await ensureMysqlConnected();
        try {
            await initializeMysqlTables(p);
        } catch (_) {}
    } else {
        await ensureMongooseConnected();
    }
}

async function setUserAuthSession(user, token) {
    if (!user?._id || !token) return null;
    const tokenHash = hashAuthTokenSha256(token);
    if (isMysql()) {
        await getMysqlAdapter().updateUser(user._id, {
            authTokenHash: tokenHash,
            lastLoginAt: new Date()
        });
    } else {
        await User.findByIdAndUpdate(user._id, {
            authTokenHash: tokenHash,
            lastLoginAt: new Date()
        });
    }
    return tokenHash;
}

async function clearUserAuthSession(userId) {
    if (!userId) return null;
    if (isMysql()) {
        await getMysqlAdapter().updateUser(userId, {
            authTokenHash: ''
        });
    } else {
        await User.findByIdAndUpdate(userId, {
            authTokenHash: '',
            passwordResetOtpHash: '',
            passwordResetOtpExpiresAt: null
        });
    }
    return true;
}

function authCookieOptions(req) {
    const forwardedProto = String(req?.headers?.['x-forwarded-proto'] || '')
        .split(',')[0]
        .trim()
        .toLowerCase();
    const isHttps = req ? Boolean(req.secure || forwardedProto === 'https') : process.env.NODE_ENV === 'production';
    return {
        httpOnly: true,
        secure: isHttps,
        sameSite: 'lax',
        path: '/',
        maxAge: 7 * 24 * 60 * 60 * 1000
    };
}

function isWeakPairingCode(code) {
    if (!/^\d{6}$/.test(code)) return true;

    // Reject all identical digits: e.g. '000000', '111111', etc.
    if (/^(\d)\1{5}$/.test(code)) return true;

    // Reject sequential ascending or descending: e.g. '123456', '654321'
    const asc = '0123456789012345';
    const desc = '9876543210987654';
    if (asc.includes(code) || desc.includes(code)) return true;

    // Reject repeated triplets / blocks: e.g. '111999', '000111', '999111'
    if (/^(\d)\1\1(\d)\2\2$/.test(code)) return true;
    // Reject repeated 3-digit pattern: e.g. '123123', '456456'
    if (/^(\d{3})\1$/.test(code)) return true;
    // Reject repeated 2-digit pairs: e.g. '121212'
    if (/^(\d{2})\1\1$/.test(code)) return true;

    // Enforce entropy: require at least 4 unique digits
    const uniqueDigits = new Set(code.split('')).size;
    if (uniqueDigits < 4) return true;

    return false;
}

function generateStrongSixDigitCode() {
    for (let attempts = 0; attempts < 5000; attempts++) {
        // Cryptographically secure 6-digit random integer
        const num = crypto.randomInt(100000, 1000000);
        const candidate = String(num);
        if (!isWeakPairingCode(candidate)) {
            return candidate;
        }
    }
    // Fallback if needed
    return String(crypto.randomInt(100000, 1000000));
}

function generateSixDigitCode() {
    return generateStrongSixDigitCode();
}

async function generateUniqueUserField(fieldName) {
    while (true) {
        const candidate = generateStrongSixDigitCode();
        let existing;
        if (isMysql()) {
            existing = await getMysqlAdapter().findUserByPairing(candidate);
        } else {
            existing = await User.findOne({ [fieldName]: candidate }).lean();
        }
        if (!existing) {
            return candidate;
        }
    }
}

async function ensureUserPairingFields(user) {
    if (!user?._id) return user;
    const updates = {};
    if (!user.pairingToken || isWeakPairingCode(user.pairingToken)) {
        updates.pairingToken = await generateUniqueUserField('pairingToken');
    }
    if (!user.pairingUserId) {
        updates.pairingUserId = await generateUniqueUserField('pairingUserId');
    }
    if (Object.keys(updates).length === 0) {
        return user;
    }
    if (isMysql()) {
        return await getMysqlAdapter().updateUser(user._id, updates);
    }
    await User.findByIdAndUpdate(user._id, updates);
    return await User.findById(user._id).lean();
}

async function rotateUserPairingFields(userId) {
    if (!userId) {
        const error = new Error('User required.');
        error.status = 400;
        throw error;
    }

    const pairingToken = await generateUniqueUserField('pairingToken');
    const pairingUserId = await generateUniqueUserField('pairingUserId');

    let user;
    if (isMysql()) {
        user = await getMysqlAdapter().updateUser(userId, { pairingToken, pairingUserId });
    } else {
        user = await User.findByIdAndUpdate(
            userId,
            { pairingToken, pairingUserId },
            { new: true }
        ).lean();
    }

    if (!user) {
        const error = new Error('User not found.');
        error.status = 404;
        throw error;
    }
    return user;
}

async function updateUserPairingFields(userId, body = {}) {
    if (!userId) {
        const error = new Error('User required.');
        error.status = 400;
        throw error;
    }
    const pairingToken = String(body.pairingToken || '').trim();
    const pairingUserId = String(body.pairingUserId || '').trim();
    if (!/^\d{6}$/.test(pairingToken) || !/^\d{6}$/.test(pairingUserId)) {
        const error = new Error('Pairing token and user id must be 6-digit codes.');
        error.status = 400;
        throw error;
    }

    if (isWeakPairingCode(pairingToken)) {
        const error = new Error('Pairing token is too weak. Avoid simple sequences (e.g. 123456), repeated digits (e.g. 000000, 111999), or low entropy codes.');
        error.status = 400;
        throw error;
    }

    if (isMysql()) {
        const user = await getMysqlAdapter().updateUser(userId, { pairingToken, pairingUserId });
        if (!user) {
            const error = new Error('User not found.');
            error.status = 404;
            throw error;
        }
        return user;
    }

    const conflict = await User.findOne({
        _id: { $ne: userId },
        $or: [{ pairingToken }, { pairingUserId }],
    }).lean();
    if (conflict) {
        const error = new Error('That pairing token or user id is already in use.');
        error.status = 409;
        throw error;
    }

    const user = await User.findByIdAndUpdate(
        userId,
        { pairingToken, pairingUserId },
        { new: true }
    ).lean();
    if (!user) {
        const error = new Error('User not found.');
        error.status = 404;
        throw error;
    }
    return user;
}

async function registerUser({ email, password, passwordHash, name, provider = 'local', googleId = '', avatarUrl = '' }) {
    const normalized = String(email || '').trim().toLowerCase();
    const plain = String(password || '');

    if (!normalized || (!plain && !passwordHash)) {
        const error = new Error('Email and password are required.');
        error.status = 400;
        throw error;
    }

    const existing = isMysql()
        ? await getMysqlAdapter().findUserByEmail(normalized)
        : await User.findOne({ email: normalized });
    if (existing) {
        const error = new Error('Email already registered.');
        error.status = 409;
        throw error;
    }

    const passwordHashValue = passwordHash
        ? String(passwordHash)
        : await bcrypt.hash(plain, 12);
    const userCount = isMysql()
        ? await getMysqlAdapter().countUsers()
        : await User.countDocuments();
    const pairingToken = await generateUniqueUserField('pairingToken');
    const pairingUserId = await generateUniqueUserField('pairingUserId');
    const isMasterAdmin = await isUserMasterAdmin(normalized);

    const userData = {
        email: normalized,
        passwordHash: passwordHashValue,
        name: String(name || normalized.split('@')[0] || 'User').trim(),
        role: isMasterAdmin ? 'admin' : 'user',
        provider,
        googleId: String(googleId || '').trim(),
        avatarUrl: String(avatarUrl || '').trim(),
        emailVerified: provider === 'google',
        pairingToken,
        pairingUserId
    };

    const user = isMysql()
        ? await getMysqlAdapter().createUser(userData)
        : await User.create(userData);

    return user;
}

async function loginUser({ email, password, ip = '', userAgent = '' }) {
    const normalized = String(email || '').trim().toLowerCase();
    let user = isMysql()
        ? await getMysqlAdapter().findUserByEmail(normalized)
        : await User.findOne({ email: normalized });
    if (!user) {
        await recordUserAudit({
            email: normalized,
            eventType: 'login_failure',
            ip,
            userAgent,
            status: 'failed',
            reason: 'User account does not exist'
        });
        const error = new Error('Invalid email or password.');
        error.status = 401;
        throw error;
    }

    if (user.isBlocked) {
        await recordUserAudit({
            userId: user._id,
            email: normalized,
            eventType: 'login_failure',
            ip,
            userAgent,
            status: 'failed',
            reason: user.blockedReason || 'Account is blocked by administrator'
        });
        const error = new Error(
            user.blockedReason
                ? `Account blocked: ${user.blockedReason}. Access denied.`
                : 'Your account has been blocked by an administrator. Access denied.'
        );
        error.status = 403;
        throw error;
    }

    if (!user.passwordHash) {
        await recordUserAudit({
            userId: user._id,
            email: normalized,
            eventType: 'login_failure',
            ip,
            userAgent,
            status: 'failed',
            reason: 'Requires Google sign-in'
        });
        const error = new Error('This account requires Google sign-in.');
        error.status = 401;
        throw error;
    }

    const ok = await bcrypt.compare(String(password || ''), user.passwordHash);
    if (!ok) {
        if (!isMysql()) {
            await User.findByIdAndUpdate(user._id, {
                $inc: { failedLoginCount: 1 },
                $set: { lastFailedLoginAt: new Date() }
            });
        }
        await recordUserAudit({
            userId: user._id,
            email: normalized,
            eventType: 'login_failure',
            ip,
            userAgent,
            status: 'failed',
            reason: 'Invalid password'
        });
        const error = new Error('Invalid email or password.');
        error.status = 401;
        throw error;
    }

    if (!isMysql()) {
        await User.findByIdAndUpdate(user._id, {
            $inc: { loginCount: 1 },
            $set: {
                failedLoginCount: 0,
                lastLoginIp: ip,
                lastActiveAt: new Date()
            }
        });
    }

    await recordUserAudit({
        userId: user._id,
        email: normalized,
        eventType: 'login_success',
        ip,
        userAgent,
        status: 'success',
        reason: 'Signed in successfully'
    });

    user = await enforceAdminRoleIsolation(user);
    return await ensureUserPairingFields(user);
}

async function upsertGoogleUser(profile) {
    const normalized = String(profile.email || '').trim().toLowerCase();
    const googleId = String(profile.id || profile.sub || '').trim();

    if (!normalized || !googleId) {
        const error = new Error('Google profile is incomplete.');
        error.status = 400;
        throw error;
    }

    if (isMysql()) {
        const adapter = getMysqlAdapter();
        let user = await adapter.findUserByGoogleId(googleId);
        if (!user && normalized) {
            user = await adapter.findUserByEmail(normalized);
        }

        if (!user) {
            const passwordHashValue = await bcrypt.hash(crypto.randomBytes(24).toString('hex'), 12);
            user = await adapter.createUser({
                email: normalized,
                passwordHash: passwordHashValue,
                name: String(profile.name || profile.given_name || normalized.split('@')[0] || 'Google User').trim(),
                provider: 'google',
                googleId,
                avatarUrl: String(profile.picture || '').trim(),
                emailVerified: true,
                role: 'user',
                pairingToken: await generateUniqueUserField('pairingToken'),
                pairingUserId: await generateUniqueUserField('pairingUserId')
            });
        } else {
            const updates = {
                provider: 'google',
                googleId,
                emailVerified: true,
                avatarUrl: String(profile.picture || user.avatarUrl || '').trim()
            };
            if (!user.name && profile.name) updates.name = String(profile.name).trim();
            user = await adapter.updateUser(user._id || user.id, updates);
            user = await ensureUserPairingFields(user);
        }

        return await enforceAdminRoleIsolation(user);
    }

    let user = await User.findOne({ $or: [{ googleId }, { email: normalized }] });

    if (!user) {
        const passwordHashValue = await bcrypt.hash(crypto.randomBytes(24).toString('hex'), 12);
        user = await User.create({
            email: normalized,
            passwordHash: passwordHashValue,
            name: String(profile.name || profile.given_name || normalized.split('@')[0] || 'Google User').trim(),
            provider: 'google',
            googleId,
            avatarUrl: String(profile.picture || '').trim(),
            emailVerified: true,
            role: 'user',
            pairingToken: await generateUniqueUserField('pairingToken'),
            pairingUserId: await generateUniqueUserField('pairingUserId')
        });
    } else {
        const updates = {
            provider: 'google',
            googleId,
            emailVerified: true,
            avatarUrl: String(profile.picture || user.avatarUrl || '').trim()
        };
        if (!user.name && profile.name) updates.name = String(profile.name).trim();
        await User.findByIdAndUpdate(user._id, updates);
        user = await ensureUserPairingFields(await User.findById(user._id));
    }

    return await enforceAdminRoleIsolation(user);
}

async function requestPasswordReset(email) {
    const normalized = String(email || '').trim().toLowerCase();
    if (!normalized) {
        const error = new Error('Email is required.');
        error.status = 400;
        throw error;
    }

    const user = isMysql()
        ? await getMysqlAdapter().findUserByEmail(normalized)
        : await User.findOne({ email: normalized });
    // Always look successful to the client so emails cannot be enumerated.
    const generic = { success: true, message: 'If that email exists, a reset code was sent.' };
    if (!user) return generic;

    const otp = String(Math.floor(100000 + Math.random() * 900000));
    const otpHash = await bcrypt.hash(otp, 10);
    if (isMysql()) {
        await getMysqlAdapter().updateUser(user._id || user.id, {
            passwordResetOtpHash: otpHash,
            passwordResetOtpExpiresAt: new Date(Date.now() + 10 * 60 * 1000)
        });
    } else {
        await User.findByIdAndUpdate(user._id, {
            passwordResetOtpHash: otpHash,
            passwordResetOtpExpiresAt: new Date(Date.now() + 10 * 60 * 1000)
        });
    }

    await sendPasswordResetOtp({
        to: user.email,
        otp,
        name: user.name,
    });

    return generic;
}

async function verifyPasswordResetOtp(email, otp, { consume = true } = {}) {
    const normalized = String(email || '').trim().toLowerCase();
    const user = isMysql()
        ? await getMysqlAdapter().findUserByEmail(normalized)
        : await User.findOne({ email: normalized });
    if (!user?.passwordResetOtpHash || !user.passwordResetOtpExpiresAt) {
        const error = new Error('Invalid or expired verification code.');
        error.status = 401;
        throw error;
    }

    if (new Date(user.passwordResetOtpExpiresAt) < new Date()) {
        const error = new Error('Verification code expired.');
        error.status = 401;
        throw error;
    }

    const ok = await bcrypt.compare(String(otp || ''), user.passwordResetOtpHash);
    if (!ok) {
        const error = new Error('Invalid verification code.');
        error.status = 401;
        throw error;
    }

    if (consume) {
        if (isMysql()) {
            await getMysqlAdapter().updateUser(user._id || user.id, {
                passwordResetOtpHash: '',
                passwordResetOtpExpiresAt: null
            });
        } else {
            await User.findByIdAndUpdate(user._id, {
                passwordResetOtpHash: '',
                passwordResetOtpExpiresAt: null
            });
        }
    }

    return user;
}

async function resetPassword(email, otp, newPassword) {
    const normalized = String(email || '').trim().toLowerCase();
    const user = await verifyPasswordResetOtp(normalized, otp);
    const plain = String(newPassword || '').trim();
    if (!plain || plain.length < 6) {
        const error = new Error('Password must be at least 6 characters.');
        error.status = 400;
        throw error;
    }

    const passwordHash = await bcrypt.hash(plain, 12);
    if (isMysql()) {
        await getMysqlAdapter().updateUser(user._id || user.id, { passwordHash });
    } else {
        await User.findByIdAndUpdate(user._id, { passwordHash });
    }
    return true;
}

function generateAgentToken() {
    return crypto.randomBytes(32).toString('hex');
}

async function createAgentCredential(userId, deviceId, label = 'My Agent') {
    const cleanDeviceId = String(deviceId || '').trim();
    if (!cleanDeviceId) {
        const error = new Error('deviceId is required.');
        error.status = 400;
        throw error;
    }

    if (isMysql()) {
        const adapter = getMysqlAdapter();
        const agentToken = generateAgentToken();
        const tokenHash = await bcrypt.hash(agentToken, 12);

        const doc = await adapter.upsertAgentCredential({
            userId,
            deviceId: cleanDeviceId,
            label: String(label || 'My Agent').trim(),
            tokenHash,
            lastConnectedAt: new Date()
        });

        await adapter.upsertDevice(cleanDeviceId, {
            userId,
            deviceId: cleanDeviceId,
            status: 'offline',
            lastSeen: new Date()
        });
        await adapter.deleteDevices({ deviceId: cleanDeviceId, notUserId: userId });

        return { credential: doc, agentToken };
    }

    const agentToken = generateAgentToken();
    const tokenHash = await bcrypt.hash(agentToken, 12);

    const doc = await AgentCredential.findOneAndUpdate(
        { deviceId: cleanDeviceId },
        {
            userId,
            deviceId: cleanDeviceId,
            label: String(label || 'My Agent').trim(),
            tokenHash,
            lastConnectedAt: new Date()
        },
        { upsert: true, new: true }
    );

    await Device.findOneAndUpdate(
        { deviceId: cleanDeviceId },
        {
            userId,
            deviceId: cleanDeviceId,
            status: 'offline',
            lastSeen: new Date()
        },
        { upsert: true, new: true }
    );
    await Device.deleteMany({
        deviceId: cleanDeviceId,
        userId: { $ne: userId },
    }).catch(() => {});

    return { credential: doc, agentToken };
}

/** Avoid repeated bcrypt/Mongo on gateway+control+camera+screen auth storms. */
const agentTokenCache = new Map(); // key -> { cred, expiresAt }
const AGENT_TOKEN_CACHE_TTL_MS = 60_000;

function agentTokenCacheKey(deviceId, agentToken) {
    return `${String(deviceId || '').trim()}::${String(agentToken || '')}`;
}

async function verifyAgentToken(deviceId, agentToken) {
    const cleanDeviceId = String(deviceId || '').trim();
    const cleanToken = String(agentToken || '');
    if (!cleanDeviceId || !cleanToken) return null;

    const cacheKey = agentTokenCacheKey(cleanDeviceId, cleanToken);
    const cached = agentTokenCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
        return cached.cred;
    }

    let cred;
    if (isMysql()) {
        cred = await getMysqlAdapter().findAgentCredential(cleanDeviceId);
    } else {
        cred = await AgentCredential.findOne({ deviceId: cleanDeviceId })
            .maxTimeMS(4000)
            .lean();
    }
    if (!cred || !cred.tokenHash) return null;
    const ok = await bcrypt.compare(cleanToken, cred.tokenHash);
    if (!ok) return null;

    agentTokenCache.set(cacheKey, {
        cred,
        expiresAt: Date.now() + AGENT_TOKEN_CACHE_TTL_MS,
    });
    // Bound cache size for long-running servers.
    if (agentTokenCache.size > 200) {
        const oldest = agentTokenCache.keys().next().value;
        if (oldest) agentTokenCache.delete(oldest);
    }

    // Fire-and-forget lastConnectedAt update so WS upgrade is not blocked.
    if (isMysql()) {
        getMysqlAdapter().updateAgentCredentialLastConnected(cleanDeviceId).catch(() => {});
    } else {
        AgentCredential.updateOne(
            { _id: cred._id },
            { $set: { lastConnectedAt: new Date() } }
        ).catch(() => {});
    }

    return cred;
}
async function pairAdminAgent(body, req) {
    let admin;
    if (isMysql()) {
        const { getMysqlPool } = require('../db/mysql/connection');
        const pool = getMysqlPool();
        const [rows] = await pool.query('SELECT * FROM users WHERE role = ? ORDER BY id ASC LIMIT 1', ['admin']);
        admin = rows && rows[0] ? rows[0] : null;
    } else {
        admin = await User.findOne({ role: 'admin' }).sort({ createdAt: 1 }).lean();
    }
    if (!admin || !admin.pairingToken) {
        const error = new Error('Admin account not configured for pairing.');
        error.status = 404;
        throw error;
    }
    return pairAgent({
        ...body,
        pairingToken: admin.pairingToken,
        pairingUserId: admin.pairingUserId || ''
    }, req);
}

async function pairAgent(body, req) {
    let pairingToken = String(body.pairingToken || body.token || body.key || '').trim();
    let pairingUserId = String(body.pairingUserId || '').trim();
    const deviceId = String(body.deviceId || body.hostname || '').trim();
    const hostname = String(body.hostname || 'Rust Agent').trim();

    if (!pairingToken || !deviceId) {
        const error = new Error('Missing pairing token or device configuration.');
        error.status = 400;
        throw error;
    }

    let user;

    // Check if pairingToken is a 6-character bootstrap ticket code (alphanumeric, e.g. /r/:ticketCode)
    if (pairingToken.length === 6 && !/^\d{6}$/.test(pairingToken)) {
        try {
            const { getTicket } = require('./bootstrapTicketService');
            const ticket = getTicket(pairingToken);
            if (ticket && ticket.userId) {
                if (isMysql()) {
                    user = await getMysqlAdapter().findUserById(ticket.userId);
                } else {
                    user = await User.findById(ticket.userId).lean();
                }
            }
        } catch (_) {}
    }

    // Check if pairingToken is a user JWT or session token
    if (!user && (pairingToken.startsWith('eyJ') || pairingToken.includes('.'))) {
        try {
            const payload = verifyUserTokenFast(pairingToken) || await verifyUserToken(pairingToken);
            if (payload?.sub) {
                if (isMysql()) {
                    user = await getMysqlAdapter().findUserById(payload.sub);
                } else {
                    user = await User.findById(payload.sub).lean();
                }
            }
        } catch (_) {}
    }

    if (!user) {
        if (isMysql()) {
            if (pairingUserId) {
                user = await getMysqlAdapter().findUserByPairing(pairingToken, pairingUserId);
            } else {
                user = await getMysqlAdapter().findUserByPairing(pairingToken);
            }
        } else {
            if (pairingUserId) {
                user = await User.findOne({ pairingToken, pairingUserId }).lean();
            } else {
                user = await User.findOne({ pairingToken }).lean();
            }
            if (!user) {
                // Legacy numeric pairing fields
                const asNumToken = Number(pairingToken);
                const asNumUser = Number(pairingUserId);
                if (Number.isFinite(asNumToken)) {
                    const query = { pairingToken: asNumToken };
                    if (Number.isFinite(asNumUser) && pairingUserId) {
                        query.pairingUserId = asNumUser;
                    }
                    user = await User.findOne(query).lean();
                }
            }
        }
    }

    if (!user) {
        const error = new Error('Invalid pairing token or user ID.');
        error.status = 404;
        throw error;
    }

    if (user.isBlocked) {
        const error = new Error('This account has been blocked by an administrator. Device pairing rejected.');
        error.status = 403;
        throw error;
    }

    const userIdStr = String(user._id || user.id);

    if (isMysql()) {
        const adapter = getMysqlAdapter();
        const agentToken = crypto.randomBytes(32).toString('hex');
        const tokenHash = await bcrypt.hash(agentToken, 12);

        await adapter.upsertAgentCredential({
            userId: userIdStr,
            deviceId,
            label: hostname,
            tokenHash,
            lastConnectedAt: new Date()
        });

        const deviceUpdate = {
            userId: userIdStr,
            deviceId,
            hostname,
            status: 'offline',
            lastSeen: new Date(),
        };
        if (String(body.platform || '').toLowerCase() === 'android') {
            deviceUpdate.platform = 'android';
        }

        await adapter.upsertDevice(deviceId, deviceUpdate);
        await adapter.deleteDevices({ deviceId, notUserId: userIdStr });

        const { resolvePublicGatewayUrl } = require('../utils/publicUrls');
        const gatewayUrl = resolvePublicGatewayUrl(req, body.gatewayUrl);

        return {
            agentToken,
            gatewayUrl,
        };
    }

    const agentToken = crypto.randomBytes(32).toString('hex');
    const tokenHash = await bcrypt.hash(agentToken, 12);

    await AgentCredential.findOneAndUpdate(
        { deviceId },
        {
            userId: user._id,
            deviceId,
            label: hostname,
            tokenHash,
            lastConnectedAt: new Date()
        },
        { upsert: true, new: true }
    );

    const deviceUpdate = {
        userId: user._id,
        deviceId,
        hostname,
        status: 'offline',
        lastSeen: new Date(),
    };
    if (String(body.platform || '').toLowerCase() === 'android') {
        deviceUpdate.platform = 'android';
    }

    await Device.findOneAndUpdate(
        { deviceId },
        deviceUpdate,
        { upsert: true, new: true }
    );
    await Device.deleteMany({
        deviceId,
        userId: { $ne: user._id },
    }).catch(() => {});

    // Never hand agents localhost when the pair request hit a public host
    // (common when Railway still has NEXT_PUBLIC_GATEWAY_URL=ws://localhost:3000/...).
    const { resolvePublicGatewayUrl } = require('../utils/publicUrls');
    const gatewayUrl = resolvePublicGatewayUrl(req, body.gatewayUrl);

    return {
        agentToken,
        gatewayUrl,
    };
}
async function userOwnsDevice(userId, deviceId) {
    if (!userId || !deviceId) return false;
    if (isMysql()) {
        const dev = await getMysqlAdapter().findDeviceById(deviceId);
        return Boolean(dev && String(dev.userId) === String(userId));
    }
    const cred = await AgentCredential.findOne({
        userId,
        deviceId: String(deviceId).trim()
    }).lean();
    if (cred) return true;

    const device = await Device.findOne({
        userId,
        deviceId: String(deviceId).trim()
    }).lean();
    return !!device;
}

async function listUserDevices(userId) {
    if (isMysql()) {
        const devices = await getMysqlAdapter().listDevices({ userId });
        return devices.map(d => ({
            deviceId: d.deviceId,
            label: d.hostname || d.deviceId,
            lastConnectedAt: d.lastSeen
        }));
    }
    return AgentCredential.find({ userId }).sort({ updatedAt: -1 }).lean();
}

async function ensureDefaultAdmin() {
    const count = isMysql()
        ? await getMysqlAdapter().countUsers()
        : await User.countDocuments();
    if (count > 0) return null;

    if (process.env.NODE_ENV === 'production') {
        if (!process.env.DEFAULT_ADMIN_EMAIL || !process.env.DEFAULT_ADMIN_PASSWORD) {
            console.warn('=> Production bootstrap skipped: set DEFAULT_ADMIN_EMAIL and DEFAULT_ADMIN_PASSWORD to create the admin account.');
            return null;
        }
    }

    const user = await registerUser({
        email: process.env.DEFAULT_ADMIN_EMAIL || 'admin@zenvora.local',
        password: process.env.DEFAULT_ADMIN_PASSWORD || 'admin123',
        name: 'Admin'
    });

    console.log('=> Default admin account created.');
    console.log(`=> Email: ${user.email}`);
    console.log('=> Password: (see DEFAULT_ADMIN_PASSWORD or admin123) — change after first login.');
    console.log('=> Admin PIN: set ADMIN_UNLOCK_PIN (6 digits) before first dashboard unlock.');
    return user;
}

const ADMIN_PIN_WINDOW_MS = 10 * 60 * 1000;
const ADMIN_PIN_MAX_ATTEMPTS = 5;
const adminPinAttempts = new Map();

function normalizeAdminPin(value) {
    return String(value || '').replace(/\D/g, '');
}

function checkAdminPinRateLimit(userId) {
    const now = Date.now();
    const rec = adminPinAttempts.get(String(userId));
    if (!rec || now > rec.resetAt) {
        adminPinAttempts.set(String(userId), { count: 0, resetAt: now + ADMIN_PIN_WINDOW_MS });
        return { ok: true };
    }
    if (rec.count >= ADMIN_PIN_MAX_ATTEMPTS) {
        return { ok: false, retryAfterMs: rec.resetAt - now };
    }
    return { ok: true };
}

function recordAdminPinFailure(userId) {
    const now = Date.now();
    const key = String(userId);
    const rec = adminPinAttempts.get(key) || { count: 0, resetAt: now + ADMIN_PIN_WINDOW_MS };
    rec.count += 1;
    adminPinAttempts.set(key, rec);
}

function clearAdminPinFailures(userId) {
    adminPinAttempts.delete(String(userId));
}

function bootstrapAdminPin() {
    const pin = normalizeAdminPin(process.env.ADMIN_UNLOCK_PIN);
    return /^\d{6}$/.test(pin) ? pin : '';
}

async function verifyAdminUnlockPin(userId, pin) {
    const digits = normalizeAdminPin(pin);
    if (!/^\d{6}$/.test(digits)) {
        const err = new Error('Invalid PIN.');
        err.status = 400;
        throw err;
    }

    const rate = checkAdminPinRateLimit(userId);
    if (!rate.ok) {
        const err = new Error('Too many PIN attempts. Try again later.');
        err.status = 429;
        throw err;
    }

    const user = isMysql()
        ? await getMysqlAdapter().findUserById(userId)
        : await User.findById(userId);
    if (!user || user.role !== 'admin') {
        const err = new Error('Admin access required.');
        err.status = 403;
        throw err;
    }

    let ok = false;
    if (user.adminPinHash) {
        ok = await bcrypt.compare(digits, user.adminPinHash);
    } else {
        const bootstrap = bootstrapAdminPin();
        if (bootstrap && bootstrap === digits) {
            ok = true;
            const newPinHash = await bcrypt.hash(digits, 12);
            if (isMysql()) {
                await getMysqlAdapter().updateUser(userId, { adminPinHash: newPinHash });
            } else {
                user.adminPinHash = newPinHash;
                await user.save();
            }
        }
    }

    if (!ok) {
        recordAdminPinFailure(userId);
        const err = new Error('Invalid PIN.');
        err.status = 401;
        throw err;
    }

    clearAdminPinFailures(userId);
    return user;
}

function clearAuthCaches() {
    agentTokenCache.clear();
}

module.exports = {
    AUTH_COOKIE,
    authCookieOptions,
    signUserToken,
    signWsTicket,
    verifyWsTicket,
    verifyUserToken,
    verifyUserTokenFast,
    isAdminUnlocked,
    setUserAuthSession,
    clearUserAuthSession,
    ensureAuthDatabase,
    registerUser,
    loginUser,
    upsertGoogleUser,
    requestPasswordReset,
    verifyPasswordResetOtp,
    resetPassword,
    createAgentCredential,
    verifyAgentToken,
    clearAuthCaches,
    userOwnsDevice,
    listUserDevices,
    ensureDefaultAdmin,
    pairAgent,
    pairAdminAgent,
    rotateUserPairingFields,
    updateUserPairingFields,
    generateStrongSixDigitCode,
    isWeakPairingCode,
    verifyAdminUnlockPin,
    recordUserAudit,
};
