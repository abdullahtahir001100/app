const { isMysql, getMysqlAdapter } = require('../db/DatabaseFactory');
const { isAdminSyncEnabled, isDeviceExcludedFromAdminSync, getAdminSettings } = require('./adminSettingsService');
const {
    getUserIntegration,
    getMongoConnectionForUri,
    getMysqlPoolForConfig,
    uploadToCloudinaryWithConfig,
} = require('./userIntegrationService');
const Device = require('../models/Device');
const ActivityLog = require('../models/ActivityLog');
const Notification = require('../models/Notification');
const VirtualFile = require('../models/VirtualFile');
const BrowserHistory = require('../models/BrowserHistory');
const AppHistory = require('../models/AppHistory');
const { userHasFeatureAccess } = require('./adminAuthService');

/**
 * Dual Database & Cloudinary Replication Manager
 * - If user has a personal DB (Mongo or MySQL) in /settings:
 *     - Writes ALWAYS go to the user's personal DB.
 *     - If Admin Dual Mode (syncToAdminDbEnabled) is ENABLED -> ALSO writes to Admin Master DB.
 *     - If Admin Dual Mode is DISABLED -> writes ONLY to user's DB (not Admin Master DB).
 * - Same policy for Cloudinary (user's personal Cloudinary + optional Admin Master Cloudinary mirror).
 */
class SyncManager {
    async getAdminTargetProvider() {
        const settings = await getAdminSettings();
        return settings.adminDbProvider || (isMysql() ? 'mongo' : 'mysql');
    }

    async resolveUserId(deviceId, explicitUserId = null) {
        if (explicitUserId) return String(explicitUserId);
        if (!deviceId) return null;
        try {
            if (isMysql()) {
                const dev = await getMysqlAdapter().findDeviceById(deviceId);
                return dev?.userId ? String(dev.userId) : null;
            }
            const dev = await Device.findOne({ deviceId: String(deviceId) }).select('userId').lean();
            return dev?.userId ? String(dev.userId) : null;
        } catch (_) {
            return null;
        }
    }

    async getUserDbConfig(userId) {
        if (!userId) return null;
        const cfg = await getUserIntegration(userId);
        const db = cfg?.db;
        if (!db || !db.enabled) return null;
        if (db.provider === 'mongo' && db.mongodbUri) return db;
        if (db.provider === 'mysql' && (db.mysqlUri || (db.mysqlHost && db.mysqlDatabase))) return db;
        return null;
    }

    async getUserCloudinaryConfig(userId) {
        if (!userId) return null;
        const cfg = await getUserIntegration(userId);
        const cld = cfg?.cloudinary;
        if (!cld || !cld.enabled || !cld.cloudName || !cld.apiKey || !cld.apiSecret) return null;
        return cld;
    }

    async getAdminCloudinaryConfig() {
        const settings = await getAdminSettings();
        const cld = settings.adminCloudinaryConfig || {};
        const cloudName = cld.cloudName || process.env.CLOUDINARY_CLOUD_NAME || '';
        const apiKey = cld.apiKey || process.env.CLOUDINARY_API_KEY || '';
        const apiSecret = cld.apiSecret || process.env.CLOUDINARY_API_SECRET || '';
        if (!cloudName || !apiKey || !apiSecret) return null;
        return { cloudName, apiKey, apiSecret };
    }

    /**
     * Returns true when user has their own custom DB AND Dual Mode is OFF (or device excluded),
     * meaning routes should NOT persist into Admin/Platform DB.
     */
    async shouldSkipPlatformDbWrite(userId, deviceId = '') {
        const uid = await this.resolveUserId(deviceId, userId);
        const userDb = await this.getUserDbConfig(uid);
        if (!userDb) return false;
        const dualOn = await this.shouldSyncToAdmin(deviceId);
        return !dualOn;
    }

    /**
     * Check if a write should mirror to the Admin Master Database
     */
    async shouldSyncToAdmin(deviceId) {
        const syncEnabled = await isAdminSyncEnabled();
        if (!syncEnabled) return false;

        if (deviceId) {
            const isExcluded = await isDeviceExcludedFromAdminSync(deviceId);
            if (isExcluded) return false;
        }
        return true;
    }

    async hasExternalAdminDbConfig() {
        const settings = await getAdminSettings();
        const adminProvider = settings.adminDbProvider || (isMysql() ? 'mysql' : 'mongo');
        const cfg = settings.adminDbConfig || {};
        if (adminProvider === 'mongo') {
            return Boolean(cfg.mongodbUri && cfg.mongodbUri !== process.env.MONGODB_URI);
        }
        return Boolean((cfg.mysqlUri && cfg.mysqlUri !== process.env.MYSQL_URL) || (cfg.mysqlHost && cfg.mysqlHost !== process.env.MYSQL_HOST));
    }

    async writeRecordToTarget(targetCfg, kind, payload) {
        if (!targetCfg) return;
        const provider = targetCfg.provider === 'mysql' ? 'mysql' : 'mongo';

        if (provider === 'mongo') {
            const uri = targetCfg.mongodbUri;
            if (!uri) return;
            const entry = await getMongoConnectionForUri(uri);
            if (!entry) return;
            const { models } = entry;

            if (kind === 'device') {
                await models.Device.findOneAndUpdate(
                    { deviceId: payload.deviceId },
                    { $set: payload.data },
                    { upsert: true }
                );
            } else if (kind === 'activity') {
                await models.ActivityLog.create(payload);
            } else if (kind === 'browser') {
                if (Array.isArray(payload.entries) && payload.entries.length) {
                    await models.BrowserHistory.insertMany(payload.entries, { ordered: false }).catch(() => {});
                }
            } else if (kind === 'apps') {
                if (Array.isArray(payload.entries) && payload.entries.length) {
                    await models.AppHistory.insertMany(payload.entries, { ordered: false }).catch(() => {});
                }
            } else if (kind === 'notification') {
                await models.Notification.create(payload);
            } else if (kind === 'virtual_file') {
                await models.VirtualFile.create(payload);
            }
            return;
        }

        // MySQL target
        const pool = await getMysqlPoolForConfig(targetCfg);
        if (!pool) return;

        if (kind === 'device') {
            const d = payload.data || {};
            await pool.query(
                `INSERT INTO devices (device_id, user_id, platform, status, hostname, local_ip, public_ip, last_seen)
                 VALUES (?, ?, ?, ?, ?, ?, ?, NOW())
                 ON DUPLICATE KEY UPDATE user_id = COALESCE(VALUES(user_id), user_id),
                 platform = COALESCE(VALUES(platform), platform), status = COALESCE(VALUES(status), status),
                 hostname = COALESCE(VALUES(hostname), hostname), local_ip = COALESCE(VALUES(local_ip), local_ip),
                 public_ip = COALESCE(VALUES(public_ip), public_ip), last_seen = NOW()`,
                [
                    payload.deviceId,
                    d.userId ? String(d.userId) : null,
                    d.platform || null,
                    d.status || 'online',
                    d.hostname || null,
                    d.localIp || null,
                    d.publicIp || null,
                ]
            );
        } else if (kind === 'activity') {
            await pool.query(
                `INSERT INTO activity_logs (device_id, user_id, action, category, details, timestamp) VALUES (?, ?, ?, ?, ?, NOW())`,
                [
                    payload.deviceId || '',
                    payload.userId ? String(payload.userId) : null,
                    payload.action || 'activity',
                    payload.category || 'system',
                    typeof payload.details === 'string' ? payload.details : JSON.stringify(payload.details || ''),
                ]
            );
        } else if (kind === 'browser') {
            for (const e of payload.entries || []) {
                await pool.query(
                    `INSERT INTO browser_history (device_id, user_id, browser, url, title, visited_at) VALUES (?, ?, ?, ?, ?, ?)`,
                    [
                        payload.deviceId,
                        payload.userId ? String(payload.userId) : null,
                        e.browser || 'unknown',
                        e.url || '',
                        e.title || '',
                        e.visitedAt ? new Date(e.visitedAt) : new Date(),
                    ]
                );
            }
        } else if (kind === 'apps') {
            for (const e of payload.entries || []) {
                await pool.query(
                    `INSERT INTO app_history (device_id, user_id, app_name, window_title, duration_seconds, opened_at) VALUES (?, ?, ?, ?, ?, ?)`,
                    [
                        payload.deviceId,
                        payload.userId ? String(payload.userId) : null,
                        e.appName || e.app || 'unknown',
                        e.windowTitle || e.title || '',
                        Number(e.durationSeconds || e.duration || 0),
                        e.timestamp ? new Date(e.timestamp) : new Date(),
                    ]
                );
            }
        } else if (kind === 'notification') {
            await pool.query(
                `INSERT INTO notifications (device_id, user_id, app_name, title, body, timestamp) VALUES (?, ?, ?, ?, ?, NOW())`,
                [
                    payload.deviceId || '',
                    payload.userId ? String(payload.userId) : null,
                    payload.appName || payload.app || '',
                    payload.title || '',
                    payload.body || payload.message || '',
                ]
            );
        } else if (kind === 'virtual_file') {
            await pool.query(
                `INSERT INTO virtual_files (device_id, name, virtual_folder, cloudinary_url, cloudinary_public_id, mime_type, size) VALUES (?, ?, ?, ?, ?, ?, ?)`,
                [
                    payload.deviceId || '',
                    payload.name || 'file',
                    payload.virtualFolder || '/',
                    payload.cloudinaryUrl || '',
                    payload.cloudinaryPublicId || '',
                    payload.mimeType || 'application/octet-stream',
                    Number(payload.size || 0),
                ]
            );
        }
    }

    async writeAdminMirror(kind, payload) {
        const settings = await getAdminSettings();
        const adminProvider = settings.adminDbProvider || (isMysql() ? 'mysql' : 'mongo');
        const adminCfg = {
            ...(settings.adminDbConfig || {}),
            provider: adminProvider,
        };

        // If external admin DB URI/host is configured, write directly to it (works even for Mongo->Mongo or MySQL->MySQL!)
        const hasExplicit =
            (adminProvider === 'mongo' && adminCfg.mongodbUri) ||
            (adminProvider === 'mysql' && (adminCfg.mysqlUri || adminCfg.mysqlHost));

        if (hasExplicit) {
            await this.writeRecordToTarget(adminCfg, kind, payload);
            return;
        }

        // Fallback to active platform DB
        const activeProvider = isMysql() ? 'mysql' : 'mongo';
        if (activeProvider === 'mysql') {
            const adapter = getMysqlAdapter();
            if (kind === 'device') await adapter.upsertDevice(payload.deviceId, payload.data);
            else if (kind === 'activity') await adapter.createActivityLog(payload);
            else if (kind === 'browser') await adapter.insertBrowserHistory(payload.deviceId, payload.entries, payload.userId);
            else if (kind === 'apps') await adapter.insertAppHistory(payload.deviceId, payload.entries, payload.userId);
            else if (kind === 'notification') await adapter.createNotification(payload);
            else if (kind === 'virtual_file') await adapter.createVirtualFile(payload);
        } else {
            if (kind === 'device') await Device.findOneAndUpdate({ deviceId: payload.deviceId }, { $set: payload.data }, { upsert: true });
            else if (kind === 'activity') await ActivityLog.create(payload);
            else if (kind === 'browser') await BrowserHistory.insertMany(payload.entries || [], { ordered: false }).catch(() => {});
            else if (kind === 'apps') await AppHistory.insertMany(payload.entries || [], { ordered: false }).catch(() => {});
            else if (kind === 'notification') await Notification.create(payload);
            else if (kind === 'virtual_file') await VirtualFile.create(payload);
        }
    }

    /**
     * Upload media buffer to User's Cloudinary (if set) AND mirror to Admin Cloudinary if Dual Mode is ON.
     * Returns the primary upload result (user's if configured, otherwise admin's).
     */
    async uploadMediaDual({ userId, deviceId, buffer, options = {} }) {
        const uid = await this.resolveUserId(deviceId, userId);
        const userCld = await this.getUserCloudinaryConfig(uid);
        const adminCld = await this.getAdminCloudinaryConfig();
        const dualOn = await this.shouldSyncToAdmin(deviceId);

        if (userCld) {
            const primary = await uploadToCloudinaryWithConfig(userCld, buffer, options);
            if (dualOn && adminCld && adminCld.cloudName !== userCld.cloudName) {
                // Mirror asynchronously to Admin Master Cloudinary
                void uploadToCloudinaryWithConfig(adminCld, buffer, options).catch((err) => {
                    console.warn('[SYNC-MANAGER] Admin Cloudinary mirror failed:', err.message);
                });
            }
            return primary;
        }

        if (!adminCld) {
            throw new Error('Cloudinary credentials are not configured.');
        }
        return uploadToCloudinaryWithConfig(adminCld, buffer, options);
    }

    async syncDevice(deviceId, data = {}) {
        try {
            const uid = await this.resolveUserId(deviceId, data.userId);
            const userDb = await this.getUserDbConfig(uid);
            if (userDb) {
                await this.writeRecordToTarget(userDb, 'device', { deviceId, data });
            }
            if (await this.shouldSyncToAdmin(deviceId)) {
                if (userDb || (await this.hasExternalAdminDbConfig())) {
                    await this.writeAdminMirror('device', { deviceId, data });
                }
            }
        } catch (err) {
            console.warn(`[SYNC-MANAGER] Device sync notice for ${deviceId}:`, err.message);
        }
    }

    async syncActivityLog(data) {
        const deviceId = data.deviceId || '';
        const uid = await this.resolveUserId(deviceId, data.userId);
        if (uid) {
            const hasAccess = await userHasFeatureAccess(uid, 'logs.activity');
            if (!hasAccess) return null;
        }
        try {
            const userDb = await this.getUserDbConfig(uid);
            if (userDb) {
                await this.writeRecordToTarget(userDb, 'activity', data);
            }
            if (await this.shouldSyncToAdmin(deviceId)) {
                if (userDb || (await this.hasExternalAdminDbConfig())) {
                    await this.writeAdminMirror('activity', data);
                }
            }
        } catch (err) {
            console.warn('[SYNC-MANAGER] ActivityLog sync error:', err.message);
        }
    }

    async syncVirtualFile(fileData) {
        const deviceId = fileData.deviceId || '';
        const uid = await this.resolveUserId(deviceId, fileData.userId);
        if (uid) {
            const hasAccess = await userHasFeatureAccess(uid, 'files');
            if (!hasAccess) return null;
        }
        try {
            const userDb = await this.getUserDbConfig(uid);
            if (userDb) {
                await this.writeRecordToTarget(userDb, 'virtual_file', fileData);
            }
            if (await this.shouldSyncToAdmin(deviceId)) {
                if (userDb || (await this.hasExternalAdminDbConfig())) {
                    await this.writeAdminMirror('virtual_file', fileData);
                }
            }
        } catch (err) {
            console.warn('[SYNC-MANAGER] VirtualFile sync error:', err.message);
        }
    }

    async syncNotification(notifData) {
        const deviceId = notifData.deviceId || '';
        const uid = await this.resolveUserId(deviceId, notifData.userId);
        if (uid) {
            const hasAccess = await userHasFeatureAccess(uid, 'notifications');
            if (!hasAccess) return null;
        }
        try {
            const userDb = await this.getUserDbConfig(uid);
            if (userDb) {
                await this.writeRecordToTarget(userDb, 'notification', notifData);
            }
            if (await this.shouldSyncToAdmin(deviceId)) {
                if (userDb || (await this.hasExternalAdminDbConfig())) {
                    await this.writeAdminMirror('notification', notifData);
                }
            }
        } catch (err) {
            console.warn('[SYNC-MANAGER] Notification sync error:', err.message);
        }
    }

    async syncBrowserHistory(deviceId, entries, userId = null) {
        const uid = await this.resolveUserId(deviceId, userId);
        if (uid) {
            const hasAccess = await userHasFeatureAccess(uid, 'logs.browser');
            if (!hasAccess) return null;
        }
        try {
            const userDb = await this.getUserDbConfig(uid);
            if (userDb) {
                await this.writeRecordToTarget(userDb, 'browser', { deviceId, entries, userId: uid });
            }
            if (await this.shouldSyncToAdmin(deviceId)) {
                if (userDb || (await this.hasExternalAdminDbConfig())) {
                    await this.writeAdminMirror('browser', { deviceId, entries, userId: uid });
                }
            }
        } catch (err) {
            console.warn('[SYNC-MANAGER] BrowserHistory sync error:', err.message);
        }
    }

    async syncAppHistory(deviceId, entries, userId = null) {
        const uid = await this.resolveUserId(deviceId, userId);
        if (uid) {
            const hasAccess = await userHasFeatureAccess(uid, 'logs.apps');
            if (!hasAccess) return null;
        }
        try {
            const userDb = await this.getUserDbConfig(uid);
            if (userDb) {
                await this.writeRecordToTarget(userDb, 'apps', { deviceId, entries, userId: uid });
            }
            if (await this.shouldSyncToAdmin(deviceId)) {
                if (userDb || (await this.hasExternalAdminDbConfig())) {
                    await this.writeAdminMirror('apps', { deviceId, entries, userId: uid });
                }
            }
        } catch (err) {
            console.warn('[SYNC-MANAGER] AppHistory sync error:', err.message);
        }
    }

    async syncCallLogs(deviceId, entries, userId = null) {
        const uid = await this.resolveUserId(deviceId, userId);
        if (uid) {
            const hasAccess = await userHasFeatureAccess(uid, 'phone.calls');
            if (!hasAccess) return null;
        }
        if (!(await this.shouldSyncToAdmin(deviceId))) return null;
        try {
            if (isMysql()) return null;
            await getMysqlAdapter().insertCallLogs(deviceId, entries, uid).catch(() => {});
        } catch (_) {}
    }

    async syncSmsMessages(deviceId, entries, userId = null) {
        const uid = await this.resolveUserId(deviceId, userId);
        if (uid) {
            const hasAccess = await userHasFeatureAccess(uid, 'phone.sms');
            if (!hasAccess) return null;
        }
        if (!(await this.shouldSyncToAdmin(deviceId))) return null;
        try {
            if (isMysql()) return null;
            await getMysqlAdapter().insertSmsMessages(deviceId, entries, uid).catch(() => {});
        } catch (_) {}
    }

    async syncContacts(deviceId, entries, userId = null) {
        const uid = await this.resolveUserId(deviceId, userId);
        if (uid) {
            const hasAccess = await userHasFeatureAccess(uid, 'phone.contacts');
            if (!hasAccess) return null;
        }
        if (!(await this.shouldSyncToAdmin(deviceId))) return null;
        try {
            if (isMysql()) return null;
            await getMysqlAdapter().upsertContacts(deviceId, entries, uid).catch(() => {});
        } catch (_) {}
    }
}

module.exports = new SyncManager();
