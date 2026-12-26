const mongoose = require('mongoose');
const mysql = require('mysql2/promise');
const cloudinary = require('../config/cloudinary');
const { isMysql, getMysqlAdapter } = require('../db/DatabaseFactory');
const UserIntegrationConfig = require('../models/UserIntegrationConfig');

const CACHE_TTL_MS = 15_000;
const userCfgCache = new Map(); // userId -> { data, at }
const mongoConnCache = new Map(); // uri -> { conn, models, promise }
const mysqlPoolCache = new Map(); // key -> { pool, readyPromise }

function maskUri(uri) {
    return String(uri || '').trim();
}

async function getUserIntegration(userId) {
    const uid = String(userId || '').trim();
    if (!uid) return null;

    const cached = userCfgCache.get(uid);
    if (cached && Date.now() - cached.at < CACHE_TTL_MS) {
        return cached.data;
    }

    let doc = null;
    try {
        if (isMysql()) {
            const raw = await getMysqlAdapter().getAdminSetting(`user_integration_${uid}`);
            doc = raw || null;
        } else {
            doc = await UserIntegrationConfig.findOne({ userId: uid }).lean();
        }
    } catch (_) {
        doc = null;
    }

    userCfgCache.set(uid, { data: doc, at: Date.now() });
    return doc;
}

function invalidateUserIntegration(userId) {
    if (userId) userCfgCache.delete(String(userId));
}

async function saveUserDbConfig(userId, dbConfig) {
    const uid = String(userId || '').trim();
    if (!uid) throw new Error('Missing userId');

    const payload = {
        enabled: dbConfig.enabled !== false,
        provider: dbConfig.provider === 'mysql' ? 'mysql' : 'mongo',
        mongodbUri: maskUri(dbConfig.mongodbUri),
        mysqlMode: String(dbConfig.mysqlMode || 'params'),
        mysqlUri: String(dbConfig.mysqlUri || '').trim(),
        mysqlHost: String(dbConfig.mysqlHost || '').trim(),
        mysqlPort: String(dbConfig.mysqlPort || '3306').trim(),
        mysqlDatabase: String(dbConfig.mysqlDatabase || '').trim(),
        mysqlUser: String(dbConfig.mysqlUser || 'root').trim(),
        mysqlPassword: dbConfig.mysqlPassword !== undefined ? String(dbConfig.mysqlPassword) : '',
    };

    if (isMysql()) {
        const existing = (await getUserIntegration(uid)) || { userId: uid, db: {}, cloudinary: {} };
        existing.db = payload;
        await getMysqlAdapter().setAdminSetting(`user_integration_${uid}`, existing);
    } else {
        await UserIntegrationConfig.findOneAndUpdate(
            { userId: uid },
            { $set: { userId: uid, db: payload } },
            { upsert: true, new: true }
        );
    }
    invalidateUserIntegration(uid);
    return payload;
}

async function saveUserCloudinaryConfig(userId, cloudCfg) {
    const uid = String(userId || '').trim();
    if (!uid) throw new Error('Missing userId');

    const existing = await getUserIntegration(uid);
    const prev = existing?.cloudinary || {};
    const payload = {
        enabled: cloudCfg.enabled !== false,
        cloudName: String(cloudCfg.cloudName || prev.cloudName || '').trim(),
        apiKey: String(cloudCfg.apiKey || prev.apiKey || '').trim(),
        apiSecret: String(cloudCfg.apiSecret || prev.apiSecret || '').trim(),
    };

    if (isMysql()) {
        const doc = existing || { userId: uid, db: {}, cloudinary: {} };
        doc.cloudinary = payload;
        await getMysqlAdapter().setAdminSetting(`user_integration_${uid}`, doc);
    } else {
        await UserIntegrationConfig.findOneAndUpdate(
            { userId: uid },
            { $set: { userId: uid, cloudinary: payload } },
            { upsert: true, new: true }
        );
    }
    invalidateUserIntegration(uid);
    return payload;
}

function attachModelsToConnection(conn) {
    const flexible = (collection) =>
        conn.models[collection] ||
        conn.model(
            collection,
            new mongoose.Schema({}, { strict: false, timestamps: true }),
            collection
        );

    return {
        Device: flexible('devices'),
        ActivityLog: flexible('activitylogs'),
        BrowserHistory: flexible('browserhistories'),
        AppHistory: flexible('apphistories'),
        Notification: flexible('notifications'),
        VirtualFile: flexible('virtualfiles'),
    };
}

async function getMongoConnectionForUri(uri) {
    const clean = String(uri || '').trim();
    if (!clean) return null;

    let entry = mongoConnCache.get(clean);
    if (!entry) {
        const conn = mongoose.createConnection(clean, {
            serverSelectionTimeoutMS: 6000,
            connectTimeoutMS: 6000,
            maxPoolSize: 5,
        });
        entry = {
            conn,
            models: attachModelsToConnection(conn),
            promise: conn.asPromise(),
        };
        mongoConnCache.set(clean, entry);
    }
    await entry.promise;
    return entry;
}

async function getMysqlPoolForConfig(cfg) {
    const uri = String(cfg?.mysqlUri || '').trim();
    const host = String(cfg?.mysqlHost || '').trim();
    const port = Number(cfg?.mysqlPort || 3306);
    const user = String(cfg?.mysqlUser || 'root').trim();
    const password = String(cfg?.mysqlPassword || '');
    const database = String(cfg?.mysqlDatabase || '').trim();

    if (!uri && (!host || !database)) return null;
    const cacheKey = uri || `${host}:${port}/${database}:${user}`;

    let entry = mysqlPoolCache.get(cacheKey);
    if (!entry) {
        const pool = uri
            ? mysql.createPool({ uri, connectionLimit: 5, waitForConnections: true })
            : mysql.createPool({ host, port, user, password, database, connectionLimit: 5, waitForConnections: true });

        const readyPromise = (async () => {
            await pool.query(`CREATE TABLE IF NOT EXISTS devices (
                device_id VARCHAR(255) PRIMARY KEY,
                user_id VARCHAR(255),
                platform VARCHAR(64),
                status VARCHAR(64),
                hostname VARCHAR(255),
                local_ip VARCHAR(128),
                public_ip VARCHAR(128),
                last_seen DATETIME,
                updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
            )`);
            await pool.query(`CREATE TABLE IF NOT EXISTS activity_logs (
                id BIGINT AUTO_INCREMENT PRIMARY KEY,
                device_id VARCHAR(255) NOT NULL,
                user_id VARCHAR(255),
                action VARCHAR(255),
                category VARCHAR(128),
                details TEXT,
                timestamp DATETIME DEFAULT CURRENT_TIMESTAMP
            )`);
            await pool.query(`CREATE TABLE IF NOT EXISTS browser_history (
                id BIGINT AUTO_INCREMENT PRIMARY KEY,
                device_id VARCHAR(255) NOT NULL,
                user_id VARCHAR(255),
                browser VARCHAR(64),
                url TEXT,
                title TEXT,
                visited_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )`);
            await pool.query(`CREATE TABLE IF NOT EXISTS app_history (
                id BIGINT AUTO_INCREMENT PRIMARY KEY,
                device_id VARCHAR(255) NOT NULL,
                user_id VARCHAR(255),
                app_name VARCHAR(255),
                window_title TEXT,
                duration_seconds INT DEFAULT 0,
                opened_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )`);
            await pool.query(`CREATE TABLE IF NOT EXISTS notifications (
                id BIGINT AUTO_INCREMENT PRIMARY KEY,
                device_id VARCHAR(255) NOT NULL,
                user_id VARCHAR(255),
                app_name VARCHAR(255),
                title VARCHAR(512),
                body TEXT,
                timestamp DATETIME DEFAULT CURRENT_TIMESTAMP
            )`);
            await pool.query(`CREATE TABLE IF NOT EXISTS virtual_files (
                id BIGINT AUTO_INCREMENT PRIMARY KEY,
                device_id VARCHAR(255) NOT NULL,
                name VARCHAR(512),
                virtual_folder VARCHAR(512),
                cloudinary_url TEXT,
                cloudinary_public_id VARCHAR(512),
                mime_type VARCHAR(255),
                size BIGINT DEFAULT 0,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            )`);
        })().catch(() => {});

        entry = { pool, readyPromise };
        mysqlPoolCache.set(cacheKey, entry);
    }
    await entry.readyPromise;
    return entry.pool;
}

/**
 * Upload a Buffer to a specific Cloudinary account without mutating global config.
 */
function uploadToCloudinaryWithConfig(cloudCfg, buffer, options = {}) {
    return new Promise((resolve, reject) => {
        const uploadOpts = {
            ...options,
            cloud_name: cloudCfg.cloudName,
            api_key: cloudCfg.apiKey,
            api_secret: cloudCfg.apiSecret,
        };
        const stream = cloudinary.uploader.upload_stream(uploadOpts, (error, result) => {
            if (error) return reject(error);
            resolve(result);
        });
        stream.end(buffer);
    });
}

module.exports = {
    getUserIntegration,
    invalidateUserIntegration,
    saveUserDbConfig,
    saveUserCloudinaryConfig,
    getMongoConnectionForUri,
    getMysqlPoolForConfig,
    uploadToCloudinaryWithConfig,
};
