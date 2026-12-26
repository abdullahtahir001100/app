const express = require('express');
const rateLimit = require('express-rate-limit');
const cors = require('cors');
const compression = require('compression');
const helmet = require('helmet');

const createApiLimiter = (windowMs = 15 * 60 * 1000, max = 200) =>
    rateLimit({
        windowMs,
        max,
        standardHeaders: true,
        legacyHeaders: false,
        message: { success: false, message: 'Too many requests. Please try again shortly.' }
    });

const authLimiter = createApiLimiter(15 * 60 * 1000, 20);
const pairingLimiter = createApiLimiter(10 * 60 * 1000, 20);
const uploadLimiter = createApiLimiter(15 * 60 * 1000, 50);

function parseAllowedOrigins() {
    const configured = process.env.CORS_ORIGINS || process.env.CORS_ORIGIN || '';
    if (configured === '*') {
        return ['*'];
    }
    if (!configured) {
        const defaults = [
            'https://www.zenvora.abdullahtahir.me',
            'http://127.0.0.1:3000',
            'http://localhost:3000',
            'https://app.javehandmade.store',
        ];
        if (process.env.TUNNEL_URL) defaults.push(process.env.TUNNEL_URL.trim());
        if (process.env.NEXT_PUBLIC_APP_URL) defaults.push(process.env.NEXT_PUBLIC_APP_URL.trim());
        return defaults;
    }

    return String(configured)
        .split(',')
        .map((value) => String(value).trim())
        .filter(Boolean);
}

function getAllowedOrigins() {
    return parseAllowedOrigins();
}

function isTunnelOrLocalOrigin(parsedUrl) {
    const host = parsedUrl.hostname.toLowerCase();
    if (
        host === 'localhost' ||
        host === '127.0.0.1' ||
        host.endsWith('.trycloudflare.com') ||
        host.endsWith('.cfargotunnel.com')
    ) {
        return true;
    }
    // Allow private LAN IPv4 ranges (10.x.x.x, 192.168.x.x, 172.16-31.x.x)
    if (
        /^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host) ||
        /^192\.168\.\d{1,3}\.\d{1,3}$/.test(host) ||
        /^172\.(1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3}$/.test(host)
    ) {
        return true;
    }
    return false;
}

function isOriginAllowed(origin) {
    if (!origin) return true;

    try {
        const parsed = new URL(origin);
        const normalizedOrigin = parsed.origin;
        if (isTunnelOrLocalOrigin(parsed)) return true;

        return getAllowedOrigins().some((allowedOrigin) => {
            if (allowedOrigin === '*') return true;
            try {
                return new URL(allowedOrigin).origin === normalizedOrigin;
            } catch {
                return allowedOrigin === normalizedOrigin;
            }
        });
    } catch {
        return false;
    }
}

function validateSameSiteOrigin(req, res, next) {
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
        return next();
    }

    const origin = req.get('origin') || req.get('referer');
    if (!origin) {
        return next();
    }

    // Allow requests whose Origin/Referer matches the incoming Host header (e.g. Cloudflare Tunnel)
    try {
        const reqHost = String(req.get('x-forwarded-host') || req.get('host') || '').split(',')[0].trim().toLowerCase();
        const originHost = new URL(origin).host.toLowerCase();
        if (reqHost && originHost === reqHost) {
            return next();
        }
    } catch {}

    if (!isOriginAllowed(origin)) {
        return res.status(403).json({ success: false, message: 'Origin not allowed.' });
    }

    return next();
}

const blockedIpsCache = new Set();
let lastBlockedIpFetch = 0;

async function refreshBlockedIpsCache() {
    try {
        const BlockedIp = require('../models/BlockedIp');
        const list = await BlockedIp.find({ status: 'active' }).select('ip').lean();
        blockedIpsCache.clear();
        for (const item of list) {
            if (item.ip) blockedIpsCache.add(item.ip.trim());
        }
        lastBlockedIpFetch = Date.now();
    } catch (_) {}
}

function checkBlockedIp(req, res, next) {
    const rawIp = req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.ip || req.connection?.remoteAddress || '';
    const cleanIp = rawIp.replace(/^::ffff:/, '').trim();

    if (Date.now() - lastBlockedIpFetch > 30000) {
        void refreshBlockedIpsCache();
    }

    if (cleanIp && (blockedIpsCache.has(cleanIp) || blockedIpsCache.has(rawIp))) {
        return res.status(403).json({
            success: false,
            code: 403,
            message: 'Access Denied: Your IP address has been blocked due to security violations.'
        });
    }
    return next();
}

function registerSecurityMiddleware(app) {
    app.use(checkBlockedIp);
    app.use(helmet({
        contentSecurityPolicy: false,
        referrerPolicy: { policy: 'strict-origin-when-cross-origin' }
    }));

    app.use(compression());

    app.use(cors({
        origin(origin, callback) {
            if (!origin) return callback(null, true);
            return callback(null, isOriginAllowed(origin));
        },
        credentials: true,
        methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
        allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'X-CSRF-Token']
    }));

    app.use('/api', validateSameSiteOrigin);

    // Skip body parsers for Next pages and Next-only APIs — Express must not
    // lock/disturb the request stream before nextHandler reads it.
    const skipBodyParse = (req) => {
        const pathOnly = String(req.originalUrl || req.url || '').split('?')[0];
        if (!pathOnly.startsWith('/api')) return true;
        return (
            pathOnly === '/api/agent/chat' ||
            pathOnly.startsWith('/api/agent/chat/')
        );
    };

    app.use((req, res, next) => {
        if (skipBodyParse(req)) return next();
        return express.json({ limit: '10mb' })(req, res, next);
    });
    app.use((req, res, next) => {
        if (skipBodyParse(req)) return next();
        return express.urlencoded({ extended: true, limit: '10mb' })(req, res, next);
    });

    app.use('/api/auth/login', authLimiter);
    app.use('/api/auth/register', authLimiter);
    app.use('/api/auth/forgot-password', authLimiter);
    app.use('/api/auth/reset-password', authLimiter);
    app.use('/api/auth/agent/pair', pairingLimiter);
    app.use('/api/media/upload', uploadLimiter);
    app.use('/api/virtual-files/upload', uploadLimiter);
}

module.exports = {
    registerSecurityMiddleware,
    authLimiter,
    pairingLimiter,
    uploadLimiter,
    createApiLimiter,
    getAllowedOrigins,
    isOriginAllowed,
    validateSameSiteOrigin,
    refreshBlockedIpsCache
};
