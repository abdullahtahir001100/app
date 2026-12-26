const {
    gatewayEventBus,
    isDeviceOnline,
    captureScreenshotOnDevice,
    captureCameraOnDevice,
} = require('./mcpGatewayBridge');
const { recordDeviceMedia } = require('./mcpMediaRecorder');

const rules = new Map(); // ruleId -> rule
const captures = new Map(); // userId -> Array<capture>
const intervalTimers = new Map(); // ruleId -> timer
const lastTriggeredAt = new Map(); // `${ruleId}:${deviceId}` -> ts
const MAX_CAPTURES_PER_USER = 40;
let initialized = false;

function pushCapture(userId, entry) {
    const uid = String(userId || '');
    let list = captures.get(uid);
    if (!list) {
        list = [];
        captures.set(uid, list);
    }
    list.unshift(entry);
    if (list.length > MAX_CAPTURES_PER_USER) {
        list.length = MAX_CAPTURES_PER_USER;
    }
}

function dayMatches(activeDays) {
    if (!Array.isArray(activeDays) || activeDays.length === 0) return true;
    const names = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
    const today = names[new Date().getDay()];
    return activeDays.some((d) => String(d).toLowerCase().startsWith(today));
}

async function executeRuleActions(rule, deviceId, reason) {
    if (!dayMatches(rule.activeDays)) return;
    if (!isDeviceOnline(deviceId)) return;

    const cooldownKey = `${rule.ruleId}:${deviceId}`;
    const now = Date.now();
    const minGapMs = rule.triggerType === 'interval' ? 5000 : 30000;
    if (now - (lastTriggeredAt.get(cooldownKey) || 0) < minGapMs) return;
    lastTriggeredAt.set(cooldownKey, now);

    rule.triggerCount += 1;
    rule.lastTriggeredAt = new Date(now).toISOString();

    for (const action of rule.actions) {
        try {
            if (action === 'take_screenshot') {
                const shot = await captureScreenshotOnDevice(deviceId, 12000);
                pushCapture(rule.userId, {
                    captureId: `cap_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
                    ruleId: rule.ruleId,
                    ruleName: rule.name,
                    deviceId,
                    action,
                    reason,
                    mimeType: shot.mimeType,
                    bytes: shot.bytes,
                    base64: shot.base64,
                    createdAt: new Date().toISOString(),
                });
            } else if (action === 'capture_camera') {
                const shot = await captureCameraOnDevice(deviceId, 15000);
                pushCapture(rule.userId, {
                    captureId: `cap_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
                    ruleId: rule.ruleId,
                    ruleName: rule.name,
                    deviceId,
                    action,
                    reason,
                    mimeType: shot.mimeType,
                    bytes: shot.bytes,
                    base64: shot.base64,
                    createdAt: new Date().toISOString(),
                });
            } else if (action === 'record_screen' || action === 'record_camera') {
                const rec = await recordDeviceMedia({
                    deviceId,
                    userId: rule.userId,
                    channel: action === 'record_screen' ? 'screen' : 'camera',
                    durationSeconds: rule.durationSeconds || 10,
                    fps: 6,
                });
                pushCapture(rule.userId, {
                    captureId: rec.clipId,
                    ruleId: rule.ruleId,
                    ruleName: rule.name,
                    deviceId,
                    action,
                    reason,
                    ...rec,
                    createdAt: new Date().toISOString(),
                });
            }
        } catch (err) {
            pushCapture(rule.userId, {
                captureId: `err_${Date.now()}`,
                ruleId: rule.ruleId,
                ruleName: rule.name,
                deviceId,
                action,
                reason,
                error: err?.message || String(err),
                createdAt: new Date().toISOString(),
            });
        }
    }
}

function initAutomationListener() {
    if (initialized) return;
    initialized = true;

    gatewayEventBus.on('agent_packet', ({ deviceId, packet }) => {
        if (!deviceId || !packet || rules.size === 0) return;

        const textBlob = [
            packet.url,
            packet.title,
            packet.details,
            packet.app,
            packet.appName,
            packet.windowTitle,
            packet.query,
        ]
            .filter(Boolean)
            .join(' ');
        if (!textBlob) return;

        for (const rule of rules.values()) {
            if (!rule.enabled) continue;
            if (rule.deviceId !== '*' && rule.deviceId.toLowerCase() !== String(deviceId).toLowerCase()) continue;
            if (rule.triggerType !== 'url_match' && rule.triggerType !== 'app_open') continue;
            if (!rule.pattern) continue;

            try {
                const re = new RegExp(rule.pattern, 'i');
                if (re.test(textBlob)) {
                    void executeRuleActions(rule, deviceId, `Matched '${rule.pattern}' in '${textBlob.slice(0, 120)}'`);
                }
            } catch (_) {
                if (textBlob.toLowerCase().includes(String(rule.pattern).toLowerCase())) {
                    void executeRuleActions(rule, deviceId, `Matched '${rule.pattern}'`);
                }
            }
        }
    });
}

function createRule(userId, input) {
    initAutomationListener();
    const ruleId = `rule_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const rule = {
        ruleId,
        userId: String(userId),
        name: String(input.name || 'MCP Automation Rule'),
        deviceId: String(input.deviceId || '*'),
        triggerType: input.triggerType, // 'url_match' | 'app_open' | 'interval'
        pattern: input.pattern ? String(input.pattern) : '',
        actions: Array.isArray(input.actions) && input.actions.length > 0 ? input.actions : ['take_screenshot'],
        durationSeconds: Math.max(3, Math.min(60, Number(input.durationSeconds) || 10)),
        intervalMinutes: Math.max(1, Math.min(1440, Number(input.intervalMinutes) || 5)),
        activeDays: Array.isArray(input.activeDays) ? input.activeDays : [],
        enabled: true,
        triggerCount: 0,
        lastTriggeredAt: null,
        createdAt: new Date().toISOString(),
    };

    rules.set(ruleId, rule);

    if (rule.triggerType === 'interval' && rule.deviceId !== '*') {
        const ms = rule.intervalMinutes * 60 * 1000;
        const t = setInterval(() => {
            void executeRuleActions(rule, rule.deviceId, `Interval (${rule.intervalMinutes}m)`);
        }, ms);
        if (typeof t.unref === 'function') t.unref();
        intervalTimers.set(ruleId, t);
        // Also run an immediate first capture
        void executeRuleActions(rule, rule.deviceId, `Interval start (${rule.intervalMinutes}m)`);
    }

    return rule;
}

function listRules(userId) {
    const uid = String(userId);
    return Array.from(rules.values()).filter((r) => r.userId === uid);
}

function deleteRule(userId, ruleId) {
    const rule = rules.get(String(ruleId || ''));
    if (!rule || rule.userId !== String(userId)) return false;
    const t = intervalTimers.get(rule.ruleId);
    if (t) {
        clearInterval(t);
        intervalTimers.delete(rule.ruleId);
    }
    rules.delete(rule.ruleId);
    return true;
}

function getCaptures(userId, { ruleId, consume = false, includeImages = false } = {}) {
    const uid = String(userId);
    const list = captures.get(uid) || [];
    const filtered = ruleId ? list.filter((c) => c.ruleId === ruleId) : list;
    const out = filtered.map((c) => {
        if (includeImages || !c.base64) return c;
        const { base64, ...rest } = c;
        return { ...rest, hasBase64: true };
    });
    if (consume) {
        if (ruleId) {
            captures.set(uid, list.filter((c) => c.ruleId !== ruleId));
        } else {
            captures.set(uid, []);
        }
    }
    return out;
}

module.exports = {
    createRule,
    listRules,
    deleteRule,
    getCaptures,
};
