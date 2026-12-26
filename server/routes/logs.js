const express = require('express');
const router = express.Router();
const mongoose = require('mongoose');
const ActivityLog = require('../models/ActivityLog');
const BrowserHistory = require('../models/BrowserHistory');
// ad tht
const AppHistory = require('../models/AppHistory');
const Notification = require('../models/Notification');
const { attachUser, requireUserIdOwnership, requireDeviceAccess, requirePagePermission } = require('../middleware/auth');
const { isMysql, getMysqlAdapter } = require('../db/DatabaseFactory');
const syncManager = require('../services/syncManager');

function toObjectId(id) {
    if (!id) return id;
    if (id instanceof mongoose.Types.ObjectId) return id;
    if (typeof id === 'string' && mongoose.Types.ObjectId.isValid(id) && id.length === 24) {
        try {
            return new mongoose.Types.ObjectId(id);
        } catch (_) {
            return id;
        }
    }
    return id;
}

function userQuery(userId) {
    const oid = toObjectId(userId);
    return oid ? { $in: [oid, String(userId)] } : userId;
}

// Get activity logs with filters
router.get('/activity', attachUser, requirePagePermission('logs.activity'), requireUserIdOwnership, async (req, res) => {
    try {
        const { deviceId, category, status, limit = 50, offset = 0 } = req.query;

        if (isMysql()) {
            const filter = { userId: req.user.id };
            if (deviceId) filter.deviceId = deviceId;
            if (category) filter.action = category;
            if (status) filter.status = status;

            const logs = await getMysqlAdapter().findActivityLogs(filter, { limit, offset });
            const total = await getMysqlAdapter().countActivityLogs(filter);

            return res.status(200).json({
                success: true,
                total,
                count: logs.length,
                logs
            });
        }

        const query = { userId: userQuery(req.user.id) };
        if (deviceId) query.deviceId = deviceId;
        if (category) query.category = category;
        if (status) query.status = status;

        const logs = await ActivityLog.find(query)
            .sort({ createdAt: -1 })
            .limit(parseInt(limit))
            .skip(parseInt(offset))
            .exec();

        const total = await ActivityLog.countDocuments(query);

        res.status(200).json({
            success: true,
            total,
            count: logs.length,
            logs
        });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Get browser history with filters
router.get('/browser-history', attachUser, requirePagePermission('logs.browser'), requireUserIdOwnership, async (req, res) => {
    try {
        const { deviceId, browser, domain, search, q, order = 'desc', limit = 100, offset = 0 } = req.query;
        const term = String(search || q || '').trim();
        const cappedLimit = Math.min(500, Math.max(1, parseInt(limit) || 100));

        if (isMysql()) {
            const filter = { userId: req.user.id };
            if (deviceId) filter.deviceId = deviceId;
            if (browser) filter.browser = browser;
            if (domain) filter.domain = domain;
            if (term) filter.search = term;

            const history = await getMysqlAdapter().findBrowserHistories(filter, {
                limit: cappedLimit,
                offset: parseInt(offset) || 0,
                order
            });
            const total = await getMysqlAdapter().countBrowserHistories({ userId: req.user.id, deviceId });

            return res.status(200).json({
                success: true,
                total,
                count: history.length,
                history
            });
        }

        const query = { userId: userQuery(req.user.id) };
        if (deviceId) query.deviceId = deviceId;
        if (browser) query.browser = browser;
        if (domain) query.domain = domain;

        if (term) {
            query.$or = [
                { title: { $regex: term, $options: 'i' } },
                { url: { $regex: term, $options: 'i' } },
            ];
        }

        const sortDirection = String(order).toLowerCase() === 'asc' ? 1 : -1;

        const history = await BrowserHistory.find(query)
            .sort({ visitTime: sortDirection })
            .limit(cappedLimit)
            .skip(parseInt(offset) || 0)
            .exec();

        const total = await BrowserHistory.countDocuments(query);

        res.status(200).json({
            success: true,
            total,
            count: history.length,
            history
        });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Get app history with filters
router.get('/app-history', attachUser, requirePagePermission('logs.apps'), requireUserIdOwnership, async (req, res) => {
    try {
        const { deviceId, appType, limit = 100, offset = 0 } = req.query;

        if (isMysql()) {
            const filter = { userId: req.user.id };
            if (deviceId) filter.deviceId = deviceId;
            if (appType) filter.appType = appType;

            const history = await getMysqlAdapter().findAppHistories(filter, { limit, offset });
            const total = await getMysqlAdapter().countAppHistories({ userId: req.user.id, deviceId });

            return res.status(200).json({
                success: true,
                total,
                count: history.length,
                history
            });
        }

        const query = { userId: userQuery(req.user.id) };
        if (deviceId) query.deviceId = deviceId;
        if (appType) query.appType = appType;

        const history = await AppHistory.find(query)
            .sort({ lastOpened: -1 })
            .limit(parseInt(limit))
            .skip(parseInt(offset))
            .exec();

        const total = await AppHistory.countDocuments(query);

        res.status(200).json({
            success: true,
            total,
            count: history.length,
            history
        });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Create activity log
router.post('/activity', attachUser, requirePagePermission('logs.activity'), requireUserIdOwnership, requireDeviceAccess, async (req, res) => {
    try {
        const { deviceId, action, category, device, details, status, metadata } = req.body;

        if (!deviceId || !action) {
            return res.status(400).json({
                success: false,
                message: 'deviceId and action are required'
            });
        }

        const logData = {
            deviceId,
            userId: toObjectId(req.user.id),
            action,
            category: category || 'device',
            device,
            details,
            status: status || 'success',
            metadata
        };

        const skipPlatform = await syncManager.shouldSkipPlatformDbWrite(req.user.id, logData.deviceId);
        let log = logData;
        if (!skipPlatform) {
            if (isMysql()) {
                log = await getMysqlAdapter().createActivityLog({ ...logData, userId: String(req.user.id) });
            } else {
                log = new ActivityLog(logData);
                await log.save();
            }
        }

        void syncManager.syncActivityLog(logData).catch(() => { });

        res.status(201).json({
            success: true,
            log
        });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Create browser history entries (from Rust agent)
router.post('/browser-history', attachUser, requirePagePermission('logs.browser'), requireUserIdOwnership, requireDeviceAccess, async (req, res) => {
    try {
        const { deviceId, entries } = req.body;

        if (!deviceId || !Array.isArray(entries)) {
            return res.status(400).json({
                success: false,
                message: 'deviceId and entries array are required'
            });
        }

        const skipPlatform = await syncManager.shouldSkipPlatformDbWrite(req.user.id, deviceId);
        if (skipPlatform) {
            await syncManager.syncBrowserHistory(deviceId, entries, req.user.id);
            return res.status(201).json({ success: true, count: entries.length });
        }

        if (isMysql()) {
            const result = await getMysqlAdapter().upsertBrowserHistories(deviceId, entries, req.user.id);
            void syncManager.syncBrowserHistory(deviceId, entries, req.user.id).catch(() => { });
            return res.status(201).json({
                success: true,
                count: result.count
            });
        }

        const historyEntries = entries.map(entry => ({
            deviceId,
            userId: toObjectId(req.user.id),
            browser: entry.browser,
            url: entry.url,
            title: entry.title,
            visitTime: entry.visitTime ? new Date(entry.visitTime) : new Date(),
            visitCount: entry.visitCount || 1,
            domain: new URL(entry.url).hostname
        }));

        const created = await BrowserHistory.insertMany(historyEntries);
        void syncManager.syncBrowserHistory(deviceId, entries, req.user.id).catch(() => { });

        res.status(201).json({
            success: true,
            count: created.length
        });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Create app history entries (from Rust agent)
router.post('/app-history', attachUser, requirePagePermission('logs.apps'), requireUserIdOwnership, requireDeviceAccess, async (req, res) => {
    try {
        const { deviceId, entries } = req.body;

        if (!deviceId || !Array.isArray(entries)) {
            return res.status(400).json({
                success: false,
                message: 'deviceId and entries array are required'
            });
        }

        const skipPlatform = await syncManager.shouldSkipPlatformDbWrite(req.user.id, deviceId);
        if (skipPlatform) {
            await syncManager.syncAppHistory(deviceId, entries, req.user.id);
            return res.status(201).json({ success: true, count: entries.length });
        }

        if (isMysql()) {
            const result = await getMysqlAdapter().upsertAppHistories(deviceId, entries, req.user.id);
            void syncManager.syncAppHistory(deviceId, entries, req.user.id).catch(() => { });
            return res.status(201).json({
                success: true,
                count: result.count
            });
        }

        const appEntries = entries.map(entry => ({
            deviceId,
            userId: toObjectId(req.user.id),
            appName: entry.appName,
            executablePath: entry.executablePath,
            lastOpened: entry.lastOpened ? new Date(entry.lastOpened) : new Date(),
            appType: entry.appType || 'app',
            category: entry.category
        }));

        const created = await AppHistory.insertMany(appEntries);
        void syncManager.syncAppHistory(deviceId, entries, req.user.id).catch(() => { });

        res.status(201).json({
            success: true,
            count: created.length
        });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Get browser statistics
router.get('/browser-stats', attachUser, requirePagePermission('logs.browser'), requireUserIdOwnership, async (req, res) => {
    try {
        const { deviceId } = req.query;

        if (isMysql()) {
            const filter = { userId: req.user.id };
            if (deviceId) filter.deviceId = deviceId;
            const stats = await getMysqlAdapter().aggregateBrowserStats(filter);
            return res.status(200).json({
                success: true,
                stats
            });
        }

        const query = { userId: userQuery(req.user.id) };
        if (deviceId) query.deviceId = deviceId;

        const stats = await BrowserHistory.aggregate([
            { $match: query },
            {
                $group: {
                    _id: '$browser',
                    count: { $sum: 1 },
                    lastVisit: { $max: '$visitTime' }
                }
            },
            {
                $sort: { count: -1 }
            }
        ]);

        res.status(200).json({
            success: true,
            stats
        });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Get most visited domains

router.get('/activity-stats', attachUser, requirePagePermission('logs.activity'), requireUserIdOwnership, async (req, res) => {
    try {
        const { deviceId } = req.query;

        if (isMysql()) {
            const filter = { userId: req.user.id };
            if (deviceId) filter.deviceId = deviceId;
            const stats = await getMysqlAdapter().aggregateActivityStats(filter);
            return res.status(200).json({ success: true, stats });
        }

        const query = { userId: userQuery(req.user.id) };
        if (deviceId) query.deviceId = deviceId;

        const stats = await ActivityLog.aggregate([
            { $match: query },
            {
                $group: {
                    _id: '$category',
                    count: { $sum: 1 },
                    lastActivity: { $max: '$createdAt' }
                }
            },
            { $sort: { count: -1 } }
        ]);

        res.status(200).json({ success: true, stats });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

router.get('/top-domains', attachUser, requirePagePermission('logs.browser'), requireUserIdOwnership, requireDeviceAccess, async (req, res) => {
    try {
        const { deviceId, limit = 20 } = req.query;

        if (isMysql()) {
            const filter = { userId: req.user.id };
            if (deviceId) filter.deviceId = deviceId;
            const domains = await getMysqlAdapter().getTopDomains(filter, limit);
            return res.status(200).json({
                success: true,
                domains
            });
        }

        const query = {
            userId: userQuery(req.user.id)
        };

        if (deviceId) {
            query.deviceId = deviceId;
        }

        const domains = await BrowserHistory.aggregate([
            { $match: query },
            {
                $group: {
                    _id: "$domain",
                    count: { $sum: 1 },
                    lastVisit: { $max: "$visitTime" }
                }
            },
            { $sort: { count: -1 } },
            { $limit: Number(limit) || 20 }
        ]);

        res.status(200).json({
            success: true,
            domains
        });

    } catch (error) {
        res.status(500).json({
            success: false,
            error: error.message
        });
    }
});


router.get('/top-apps', attachUser, requirePagePermission('logs.apps'), requireDeviceAccess, async (req, res) => {
    try {
        const { deviceId, limit = 20 } = req.query;

        if (isMysql()) {
            const filter = { userId: req.user.id };
            if (deviceId) filter.deviceId = deviceId;
            const apps = await getMysqlAdapter().getTopApps(filter, limit);
            return res.status(200).json({
                success: true,
                apps
            });
        }

        const query = {
            userId: new mongoose.Types.ObjectId(req.user.id)
        };

        if (deviceId) {
            query.deviceId = deviceId;
        }

        const apps = await AppHistory.aggregate([
            { $match: query },
            {
                $group: {
                    _id: "$appName",
                    count: { $sum: 1 },
                    lastOpened: { $max: "$lastOpened" }
                }
            },
            { $sort: { count: -1 } },
            { $limit: Number(limit) || 20 }
        ]);

        res.status(200).json({
            success: true,
            apps
        });

    } catch (error) {
        res.status(500).json({
            success: false,
            error: error.message
        });
    }
});





router.get('/call-logs', attachUser, requirePagePermission('phone.calls'), requireUserIdOwnership, async (req, res) => {
    try {
        const { deviceId, limit = 100, offset = 0 } = req.query;

        if (isMysql()) {
            const logs = await getMysqlAdapter().findCallLogs(
                { userId: req.user.id, deviceId },
                { limit, offset }
            );
            return res.status(200).json({ success: true, count: logs.length, logs });
        }

        const CallLog = require('../models/CallLog');
        const query = { userId: req.user.id };
        if (deviceId) query.deviceId = deviceId;
        const logs = await CallLog.find(query).sort({ timestamp: -1 }).limit(parseInt(limit)).skip(parseInt(offset)).exec();
        res.status(200).json({ success: true, count: logs.length, logs });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

router.get('/sms', attachUser, requirePagePermission('phone.sms'), requireUserIdOwnership, async (req, res) => {
    try {
        const { deviceId, limit = 100, offset = 0 } = req.query;

        if (isMysql()) {
            const messages = await getMysqlAdapter().findSmsMessages(
                { userId: req.user.id, deviceId },
                { limit, offset }
            );
            return res.status(200).json({ success: true, count: messages.length, messages });
        }

        const SmsMessage = require('../models/SmsMessage');
        const query = { userId: req.user.id };
        if (deviceId) query.deviceId = deviceId;
        const messages = await SmsMessage.find(query).sort({ timestamp: -1 }).limit(parseInt(limit)).skip(parseInt(offset)).exec();
        res.status(200).json({ success: true, count: messages.length, messages });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

router.get('/contacts', attachUser, requirePagePermission('phone.contacts'), requireUserIdOwnership, async (req, res) => {
    try {
        const { deviceId, limit = 300, offset = 0 } = req.query;

        if (isMysql()) {
            const contacts = await getMysqlAdapter().findContacts(
                { userId: req.user.id, deviceId },
                { limit, offset }
            );
            return res.status(200).json({ success: true, count: contacts.length, contacts });
        }

        const Contact = require('../models/Contact');
        const query = { userId: req.user.id };
        if (deviceId) query.deviceId = deviceId;
        const contacts = await Contact.find(query).sort({ name: 1 }).limit(parseInt(limit)).skip(parseInt(offset)).exec();
        res.status(200).json({ success: true, count: contacts.length, contacts });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

router.get('/usage', attachUser, requirePagePermission('logs.usage'), requireUserIdOwnership, async (req, res) => {
    try {
        const { deviceId, from, to } = req.query;
        const start = from ? new Date(String(from)) : new Date(Date.now() - 24 * 60 * 60 * 1000);
        const end = to ? new Date(String(to)) : new Date();

        if (isMysql()) {
            const result = await getMysqlAdapter().getUsageData({
                userId: req.user.id,
                deviceId: deviceId ? String(deviceId) : undefined,
                start,
                end,
            });
            return res.status(200).json({
                success: true,
                from: start.toISOString(),
                to: end.toISOString(),
                apps: result.apps,
                hourly: result.hourly,
                timeline: result.timeline,
            });
        }

        const scope = { userId: req.user.id };
        if (deviceId) scope.deviceId = String(deviceId);

        const [historyRows, activityRows] = await Promise.all([
            AppHistory.find({
                ...scope,
                lastOpened: { $gte: start, $lte: end },
                duration: { $gt: 0 },
                category: { $ne: 'usagestats' },
            }).sort({ lastOpened: -1 }).limit(2000).lean(),
            ActivityLog.find({
                ...scope,
                createdAt: { $gte: start, $lte: end },
                action: { $in: ['app_closed', 'app_session', 'app_opened'] },
            }).sort({ createdAt: -1 }).limit(5000).lean(),
        ]);

        const byApp = new Map();
        const hourly = Array.from({ length: 24 }, (_, hour) => ({ hour, duration: 0, sessions: 0 }));
        const timeline = [];

        const add = (name, duration, at) => {
            const seconds = Math.max(0, Number(duration) || 0);
            if (seconds <= 0) return;
            const appName = String(name || 'Unknown').trim() || 'Unknown';
            const prev = byApp.get(appName) || { appName, duration: 0, sessions: 0, lastOpened: at };
            prev.duration += seconds;
            prev.sessions += 1;
            if (at && (!prev.lastOpened || at > prev.lastOpened)) prev.lastOpened = at;
            byApp.set(appName, prev);
            const opened = at ? new Date(at) : null;
            if (opened && !Number.isNaN(opened.getTime())) {
                hourly[opened.getHours()].duration += seconds;
                hourly[opened.getHours()].sessions += 1;
            }
            timeline.push({ appName, duration: seconds, lastOpened: at });
        };

        // First accumulate from AppHistory
        for (const row of historyRows) {
            add(row.appName, row.duration, row.lastOpened);
        }

        // Also add unique or recent sessions from ActivityLog that may not be in AppHistory
        for (const row of activityRows) {
            const seconds = Math.max(0, Number(row.duration) || Number(row.metadata?.duration) || 0);
            if (seconds > 0) {
                const name = row.appName || row.processName || row.details;
                const cleanName = String(name || '').split(/[\\/]/).pop().replace(/\.exe$/i, '').replace(/\.app$/, '');
                if (cleanName && !byApp.has(cleanName)) {
                    add(cleanName, seconds, row.createdAt);
                }
            }
        }

        const apps = [...byApp.values()].sort((a, b) => b.duration - a.duration).slice(0, 40);
        timeline.sort((a, b) => b.duration - a.duration);

        res.status(200).json({
            success: true,
            from: start.toISOString(),
            to: end.toISOString(),
            apps,
            hourly,
            timeline: timeline.slice(0, 200),
        });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

/** App drill-down: activity + browser visits + notifications related to one app name (Chrome, etc.). */
router.get('/usage/detail', attachUser, requirePagePermission('logs.usage'), requireUserIdOwnership, async (req, res) => {
    try {
        const deviceId = req.query.deviceId ? String(req.query.deviceId) : '';
        const appName = String(req.query.appName || req.query.app || '').trim();
        if (!deviceId || !appName) {
            return res.status(400).json({ success: false, message: 'deviceId and appName required' });
        }
        const start = req.query.from
            ? new Date(String(req.query.from))
            : new Date(Date.now() - 24 * 60 * 60 * 1000);
        const end = req.query.to ? new Date(String(req.query.to)) : new Date();

        if (isMysql()) {
            const result = await getMysqlAdapter().getUsageDetail({
                userId: req.user.id,
                deviceId,
                appName,
                start,
                end,
            });
            return res.status(200).json({
                success: true,
                appName,
                deviceId,
                from: start.toISOString(),
                to: end.toISOString(),
                isBrowser: /chrome|edge|firefox|brave|opera|safari|browser|msedge/i.test(appName),
                activity: result.activity,
                appSessions: result.appSessions,
                browserHistory: result.browserHistory,
                notifications: [],
                domainBreakdown: [],
            });
        }

        const scope = { userId: req.user.id, deviceId };
        const appRe = new RegExp(appName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');

        const isBrowser = /chrome|edge|firefox|brave|opera|safari|browser|msedge/i.test(appName);

        const [activity, appSessions, browser, notifications] = await Promise.all([
            ActivityLog.find({
                ...scope,
                createdAt: { $gte: start, $lte: end },
                $or: [
                    { appName: appRe },
                    { processName: appRe },
                    { executablePath: appRe },
                    { details: appRe },
                    { windowTitle: appRe },
                ],
            }).sort({ createdAt: -1 }).limit(300).lean(),
            AppHistory.find({
                ...scope,
                lastOpened: { $gte: start, $lte: end },
                appName: appRe,
                duration: { $gt: 0 },
            }).sort({ lastOpened: -1 }).limit(100).lean(),
            isBrowser
                ? BrowserHistory.find({
                    ...scope,
                    visitTime: { $gte: start, $lte: end },
                }).sort({ visitTime: -1 }).limit(300).lean()
                : Promise.resolve([]),
            Notification.find({
                ...scope,
                createdAt: { $gte: start, $lte: end },
                $or: [
                    { app: appRe },
                    { title: appRe },
                    { message: appRe }
                ]
            }).sort({ createdAt: -1 }).limit(100).lean(),
        ]);

        // Aggregate domains for browser apps (e.g. YouTube, Google, GitHub, etc.)
        const domainMap = new Map();
        if (isBrowser && browser.length > 0) {
            for (const b of browser) {
                const dom = String(b.domain || '').trim().toLowerCase() || 'unknown';
                const prev = domainMap.get(dom) || { domain: dom, visits: 0, lastVisit: b.visitTime, titles: [] };
                prev.visits += Math.max(1, Number(b.visitCount) || 1);
                if (b.title && !prev.titles.includes(b.title) && prev.titles.length < 5) {
                    prev.titles.push(b.title);
                }
                if (b.visitTime && (!prev.lastVisit || b.visitTime > prev.lastVisit)) {
                    prev.lastVisit = b.visitTime;
                }
                domainMap.set(dom, prev);
            }
        }
        const domainBreakdown = [...domainMap.values()].sort((a, b) => b.visits - a.visits);

        res.status(200).json({
            success: true,
            appName,
            deviceId,
            from: start.toISOString(),
            to: end.toISOString(),
            isBrowser,
            activity,
            appSessions,
            browserHistory: browser,
            notifications,
            domainBreakdown,
        });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

module.exports = router;
