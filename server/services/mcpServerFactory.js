const path = require('path');
const fs = require('fs');
const mongoose = require('mongoose');
const { z } = require('zod');
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');

const Device = require('../models/Device');
const User = require('../models/User');
const Permission = require('../models/Permission');
const ActivityLog = require('../models/ActivityLog');
const BrowserHistory = require('../models/BrowserHistory');
const AppHistory = require('../models/AppHistory');
const Notification = require('../models/Notification');
const CallLog = require('../models/CallLog');
const SmsMessage = require('../models/SmsMessage');
const Contact = require('../models/Contact');
const BlockedIp = require('../models/BlockedIp');
const UserAuditLog = require('../models/UserAuditLog');
const liveLogBus = require('./liveLogBus');
const { userHasPage } = require('../middleware/auth');
const { planAndExecuteAutonomousTask } = require('./aiPilotService');
const {
    assertMcpScope,
    assertMcpPage,
    assertAdmin,
    assertDeviceOwnership,
    recordMcpAudit,
} = require('./mcpAuthService');
const {
    isDeviceOnline,
    dispatchAndWait,
    captureScreenshotOnDevice,
    captureCameraOnDevice,
    runShellCommandOnDevice,
} = require('./mcpGatewayBridge');
const { recordDeviceMedia, recordDeviceAudio } = require('./mcpMediaRecorder');
const mcpAutomation = require('./mcpAutomationService');
const { registerAdvancedMcpTools } = require('./mcpAdvancedTools');
const {
    createTicket,
    buildBootstrapCommand,
    buildBootstrapCommandMac,
    buildBootstrapCommandLinux,
} = require('./bootstrapTicketService');

const WORKSPACE_ROOT = path.resolve(__dirname, '../..');

function okJson(data) {
    return {
        content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
    };
}

function errText(err) {
    return {
        isError: true,
        content: [{ type: 'text', text: `Error (${err?.status || 500}): ${err?.message || String(err)}` }],
    };
}

async function getScopedDeviceIds(ctx, requestedDeviceId) {
    if (requestedDeviceId) {
        await assertDeviceOwnership(ctx, requestedDeviceId);
        return [String(requestedDeviceId).trim()];
    }
    if (ctx.isAdmin || userHasPage(ctx.pages, 'devices.any')) {
        return null; // unrestricted
    }
    const owned = await Device.find({ userId: ctx.userId }).select('deviceId').lean();
    return owned.map((d) => d.deviceId);
}

async function withTool(ctx, toolName, deviceId, argsSummary, fn) {
    const started = Date.now();
    try {
        const result = await fn();
        const durationMs = Date.now() - started;
        const replyText = result?.content?.[0]?.text ?? result;
        let parsedReply = replyText;
        if (typeof replyText === 'string') {
            try { parsedReply = JSON.parse(replyText); } catch {}
        }
        void recordMcpAudit(ctx, toolName, deviceId, argsSummary, true, null, parsedReply, durationMs);
        return result;
    } catch (err) {
        const durationMs = Date.now() - started;
        const errRes = errText(err);
        void recordMcpAudit(
            ctx,
            toolName,
            deviceId,
            argsSummary,
            false,
            err?.message || String(err),
            errRes?.content?.[0]?.text || err?.message,
            durationMs
        );
        return errRes;
    }
}

function assertDestructiveAllowed(ctx, confirm, actionName) {
    if (!ctx.allowDestructive) {
        throw Object.assign(
            new Error(`Token does not allow destructive actions (allowDestructive=false) for '${actionName}'.`),
            { status: 403 }
        );
    }
    if (confirm !== true) {
        throw Object.assign(
            new Error(`Destructive action '${actionName}' requires confirm=true.`),
            { status: 400 }
        );
    }
}

function createZenvoraMcpServer(authCtx) {
    const server = new McpServer(
        {
            name: 'zenvora-mcp',
            version: '2.0.0',
        },
        {
            instructions:
                'You are connected to Zenvora — a unified remote device control, monitoring, and automation platform for Windows, macOS, Linux, and Android.\n\n' +
                'Core workflows:\n' +
                '1. Onboarding, Pairing & Installation: Call `get_zenvora_guide` for full instructions, `get_pairing_info` for live pairingToken/pairingUserId/server URLs, `generate_install_cli` (platform: windows|mac|linux) for one-line CLI install commands (`iex(irm ...)` on Windows, `curl -sL ... | bash` on macOS/Linux), and `get_gui_download_links` for Windows GUI (.exe) and Android Full/Auto-Config APK direct downloads.\n' +
                '2. Fleet Inspection: Call `list_devices` first to get exact `deviceId` and live online/offline status, then inspect telemetry, files, shell, screenshots, camera, activity logs, notifications, calls/SMS, and contacts.\n' +
                '3. Always give clear, actionable responses and provide exact CLI commands or clickable GUI download links whenever the user asks how to pair or install an agent.',
        }
    );

    const resolveApiBase = () =>
        String(process.env.NEXT_PUBLIC_APP_URL || process.env.APP_URL || 'http://192.168.100.32:3000').replace(/\/+$/, '');
    const resolveGatewayUrl = () => {
        const api = resolveApiBase();
        return `${api.replace(/^http/, 'ws').replace(':3000', ':3001')}/ws/gateway`;
    };

    // ------------------------------------------------------------------
    // 0. Core Onboarding, Pairing, CLI & GUI Deployment Tools
    // ------------------------------------------------------------------
    server.tool(
        'get_zenvora_guide',
        'Get complete Zenvora instructions, architecture overview, pairing steps, CLI/GUI/APK install guides, and troubleshooting help.',
        {
            topic: z.string().optional().describe('overview | pairing | windows | mac | linux | android | troubleshooting | all'),
        },
        async ({ topic }) =>
            withTool(authCtx, 'get_zenvora_guide', null, { topic }, async () => {
                const apiBase = resolveApiBase();
                const gatewayUrl = resolveGatewayUrl();
                return okJson({
                    platform: 'Zenvora Remote Device Control & MCP Core',
                    topic: topic || 'all',
                    server: { apiUrl: apiBase, gatewayUrl },
                    overview: 'Zenvora connects Windows, macOS, Linux, and Android devices to your dashboard and AI agents via a high-speed WebSocket gateway and MCP server.',
                    howToPair: [
                        '1. Call `get_pairing_info` to fetch your 6-digit Pairing Token and Pairing User ID.',
                        '2. For desktop (Windows / macOS / Linux): call `generate_install_cli` with platform="windows"|"mac"|"linux" and run the returned command in PowerShell or Terminal.',
                        '3. For Windows GUI or Android APK: call `get_gui_download_links` to get direct Full or Auto-Config download links.',
                        '4. Verify connection by calling `list_devices`.',
                    ],
                    platforms: {
                        windows: {
                            cli: 'Run `iex(irm "<apiBase>/r/<CODE>")` in PowerShell (generate via `generate_install_cli`).',
                            gui: 'Download ZenvoraAgent.exe via `get_gui_download_links` (Full GUI or Auto-Config).',
                        },
                        mac: {
                            cli: 'Run `curl -sL "<apiBase>/r/<CODE>?os=mac" | bash` in Terminal (generate via `generate_install_cli`).',
                        },
                        linux: {
                            cli: 'Run `curl -sL "<apiBase>/r/<CODE>?os=linux" | bash` in Bash (generate via `generate_install_cli`).',
                        },
                        android: {
                            apk: 'Download Full APK or Auto-Config APK via `get_gui_download_links(platform="android", autoConfig=true)`.',
                        },
                    },
                });
            })
    );

    server.tool(
        'get_pairing_info',
        'Get the authenticated user live pairingToken, pairingUserId, API URL, Gateway WebSocket URL, and pairing instructions.',
        {},
        async () =>
            withTool(authCtx, 'get_pairing_info', null, {}, async () => {
                const dbUser = await User.findById(authCtx.userId).select('email pairingToken pairingUserId').lean();
                return okJson({
                    email: dbUser?.email || authCtx.email,
                    pairingToken: dbUser?.pairingToken || '',
                    pairingUserId: dbUser?.pairingUserId || String(authCtx.userId),
                    apiUrl: resolveApiBase(),
                    gatewayUrl: resolveGatewayUrl(),
                    nextSteps: [
                        'Call `generate_install_cli` with platform="windows"|"mac"|"linux" for a 1-line CLI installer.',
                        'Call `get_gui_download_links` for Windows GUI (.exe) and Android Full / Auto-Config APK links.',
                    ],
                });
            })
    );

    server.tool(
        'generate_install_cli',
        'Generate a live 15-minute one-line CLI installer command (PowerShell for Windows, curl|bash for macOS/Linux) pre-configured with the user pairing credentials.',
        {
            platform: z.enum(['windows', 'mac', 'linux']).optional().describe('Target OS (default: windows)'),
        },
        async ({ platform }) =>
            withTool(authCtx, 'generate_install_cli', null, { platform }, async () => {
                const plat = (platform || 'windows').toLowerCase();
                const dbUser = await User.findById(authCtx.userId).select('pairingToken pairingUserId').lean();
                const pairingToken = String(dbUser?.pairingToken || '').trim();
                const pairingUserId = String(dbUser?.pairingUserId || authCtx.userId).trim();
                if (!pairingToken) {
                    throw Object.assign(new Error('Pairing token not configured for this account.'), { status: 400 });
                }
                const apiBase = resolveApiBase();
                const gatewayUrl = resolveGatewayUrl();
                const ticket = createTicket({
                    userId: authCtx.userId,
                    pairingToken,
                    pairingUserId,
                    sessionId: `mcp-${Date.now().toString(36)}`,
                    apiBase,
                    gatewayUrl,
                    downloadUrl: `${apiBase}/api/agent/download`,
                });
                const command =
                    plat === 'mac'
                        ? buildBootstrapCommandMac(apiBase, ticket.code)
                        : plat === 'linux'
                        ? buildBootstrapCommandLinux(apiBase, ticket.code)
                        : buildBootstrapCommand(apiBase, ticket.code);
                return okJson({
                    platform: plat,
                    code: ticket.code,
                    command,
                    expiresAt: new Date(ticket.expiresAt).toISOString(),
                    instructions:
                        plat === 'windows'
                            ? 'Open Windows PowerShell, paste the command, and press Enter.'
                            : 'Open Terminal, paste the command, and press Enter.',
                });
            })
    );

    server.tool(
        'get_gui_download_links',
        'Get direct download links for Zenvora GUI installers (Windows .exe, Android Full APK, Android Auto-Config APK with embedded pairing, macOS, Linux).',
        {
            platform: z.enum(['windows', 'android', 'mac', 'linux', 'all']).optional().describe('Target platform (default: all)'),
            autoConfig: z.boolean().optional().describe('Include auto-config pairing parameters in URL (default: true)'),
        },
        async ({ platform, autoConfig }) =>
            withTool(authCtx, 'get_gui_download_links', null, { platform, autoConfig }, async () => {
                const plat = (platform || 'all').toLowerCase();
                const wantAuto = autoConfig !== false;
                const dbUser = await User.findById(authCtx.userId).select('pairingToken pairingUserId').lean();
                const pairingToken = String(dbUser?.pairingToken || '').trim();
                const pairingUserId = String(dbUser?.pairingUserId || authCtx.userId).trim();
                const apiBase = resolveApiBase();
                const acQs =
                    wantAuto && pairingToken
                        ? `&autoConfig=1&pairingToken=${encodeURIComponent(pairingToken)}&userId=${encodeURIComponent(pairingUserId)}&serverUrl=${encodeURIComponent(apiBase)}`
                        : '';
                const links = {
                    windows: {
                        fullGui: `${apiBase}/api/agent/download?platform=windows&variant=full`,
                        autoConfigGui: `${apiBase}/api/agent/download?platform=windows&variant=full${acQs}`,
                    },
                    android: {
                        fullApk: `${apiBase}/api/agent/download?platform=android&variant=full`,
                        autoConfigApk: `${apiBase}/api/agent/download?platform=android&variant=full${acQs}`,
                        liteApk: `${apiBase}/api/agent/download?platform=android&variant=lite`,
                    },
                    mac: { binary: `${apiBase}/api/agent/download?platform=mac` },
                    linux: { binary: `${apiBase}/api/agent/download?platform=linux` },
                };
                return okJson(plat === 'all' ? { platform: 'all', links } : { platform: plat, links: links[plat] });
            })
    );

    server.tool(
        'download_file_chunked',
        'Download any file (binary, video, image, zip, apk, pdf, text) from a connected device in byte-range chunks (same chunked engine as File Manager). Call repeatedly with nextOffset until hasMore is false.',
        {
            deviceId: z.string().describe('Target device ID'),
            path: z.string().describe('Absolute path of the file on the remote device'),
            offset: z.number().int().min(0).optional().describe('Byte offset to start reading from (default: 0)'),
            chunkSize: z.number().int().min(4096).max(2097152).optional().describe('Chunk size in bytes (default: 524288 = 512KB, max: 2097152 = 2MB)'),
        },
        async ({ deviceId, path: filePath, offset = 0, chunkSize = 524288 }) =>
            withTool(authCtx, 'download_file_chunked', deviceId, { path: filePath, offset, chunkSize }, async () => {
                assertMcpPage(authCtx, 'files', 'read:files');
                await assertDeviceOwnership(authCtx, deviceId);
                const pkt = await dispatchAndWait(
                    deviceId,
                    'FILE_DOWNLOAD',
                    { path: filePath, offset, length: chunkSize },
                    { timeoutMs: 20000 }
                );
                const fr = pkt?.file_result || pkt || {};
                if (fr.error) {
                    throw Object.assign(new Error(String(fr.error)), { status: 400 });
                }
                const b64 = String(fr.content_b64 || '');
                const totalSize = Number(fr.size || 0);
                const bytesRead = Number(fr.bytes_read || fr.length || Math.floor((b64.length * 3) / 4));
                const nextOffset = offset + bytesRead;
                const hasMore =
                    typeof fr.has_more === 'boolean'
                        ? fr.has_more
                        : totalSize > 0 && nextOffset < totalSize && bytesRead > 0;
                return okJson({
                    deviceId,
                    path: filePath,
                    offset,
                    chunkSize,
                    bytesRead,
                    totalSize,
                    hasMore,
                    nextOffset: hasMore ? nextOffset : null,
                    encoding: 'base64',
                    dataBase64: b64,
                });
            })
    );

    // ------------------------------------------------------------------
    // 1. Identity & Permissions
    // ------------------------------------------------------------------
    server.tool(
        'who_am_i',
        'Inspect the authenticated Zenvora user, role (admin/user), live page permissions, and MCP token scopes.',
        {},
        async () =>
            withTool(authCtx, 'who_am_i', null, {}, async () =>
                okJson({
                    userId: authCtx.userId,
                    email: authCtx.email,
                    name: authCtx.name,
                    role: authCtx.role,
                    isAdmin: authCtx.isAdmin,
                    pages: authCtx.pages,
                    scopes: authCtx.scopes,
                    allowDestructive: authCtx.allowDestructive,
                    tokenLabel: authCtx.tokenLabel,
                })
            )
    );

    // ------------------------------------------------------------------
    // 2. Fleet & Devices
    // ------------------------------------------------------------------
    server.tool(
        'list_devices',
        'List Zenvora devices accessible to the current user (admin sees all devices; standard users see only their own paired devices) with live online status.',
        {
            status: z.enum(['all', 'online', 'offline']).optional().describe('Filter by live gateway status'),
        },
        async ({ status }) =>
            withTool(authCtx, 'list_devices', null, { status }, async () => {
                assertMcpPage(authCtx, 'devices', 'read:devices');
                const query =
                    authCtx.isAdmin || userHasPage(authCtx.pages, 'devices.any')
                        ? {}
                        : { userId: authCtx.userId };
                const docs = await Device.find(query).sort({ updatedAt: -1 }).lean();
                const mapped = docs.map((d) => ({
                    deviceId: d.deviceId,
                    hostname: d.hostname,
                    platform: d.platform,
                    os: d.os,
                    agentVersion: d.agentVersion || '1.1',
                    online: isDeviceOnline(d.deviceId),
                    ip: d.ip || d.publicIp,
                    lanIp: d.lanIp,
                    city: d.city,
                    country: d.country,
                    isp: d.isp,
                    timezone: d.timezone,
                    userId: d.userId ? String(d.userId) : null,
                    lastSeen: d.lastSeen || d.updatedAt,
                }));
                const filtered =
                    status === 'online'
                        ? mapped.filter((d) => d.online)
                        : status === 'offline'
                          ? mapped.filter((d) => !d.online)
                          : mapped;
                return okJson({ count: filtered.length, devices: filtered });
            })
    );

    server.tool(
        'get_device_details',
        'Get complete telemetry, hardware specs, network info, and live status for a specific device.',
        {
            deviceId: z.string().min(1),
        },
        async ({ deviceId }) =>
            withTool(authCtx, 'get_device_details', deviceId, { deviceId }, async () => {
                assertMcpPage(authCtx, 'devices', 'read:devices');
                const device = await assertDeviceOwnership(authCtx, deviceId);
                return okJson({
                    ...device,
                    online: isDeviceOnline(deviceId),
                });
            })
    );

    server.tool(
        'lock_device',
        'Lock the screen on a target Windows, macOS, Linux, or Android Full device immediately.',
        {
            deviceId: z.string().min(1),
            confirm: z.boolean().describe('Must be true to lock the device screen'),
        },
        async ({ deviceId, confirm }) =>
            withTool(authCtx, 'lock_device', deviceId, { confirm }, async () => {
                assertMcpPage(authCtx, 'screen', 'control:device');
                assertDestructiveAllowed(authCtx, confirm, 'lock_device');
                await assertDeviceOwnership(authCtx, deviceId);
                const ack = await dispatchAndWait(deviceId, 'LOCK_SCREEN', {}, null, 10000);
                return okJson({ deviceId, ack });
            })
    );

    server.tool(
        'control_agent_lifecycle',
        'Restart, remote-update, or completely uninstall/wipe the Zenvora agent + watchdog from a target system.',
        {
            deviceId: z.string().min(1),
            action: z.enum(['RESTART_AGENT', 'UPDATE_AGENT', 'UNINSTALL_AGENT']),
            downloadUrl: z.string().optional().describe('Full download URL when action=UPDATE_AGENT'),
            confirm: z.boolean().optional().describe('Required true for UPDATE_AGENT and UNINSTALL_AGENT'),
        },
        async ({ deviceId, action, downloadUrl, confirm }) =>
            withTool(authCtx, 'control_agent_lifecycle', deviceId, { deviceId, action, downloadUrl, confirm }, async () => {
                assertMcpPage(authCtx, 'devices', 'control:device');
                await assertDeviceOwnership(authCtx, deviceId);
                if (action === 'UPDATE_AGENT' || action === 'UNINSTALL_AGENT') {
                    assertDestructiveAllowed(authCtx, confirm, action);
                }
                const payload =
                    action === 'UPDATE_AGENT'
                        ? { download_url: downloadUrl || '', downloadUrl: downloadUrl || '' }
                        : { uninstall: true, wipeWatchdog: true };
                const ack = await dispatchAndWait(deviceId, action, payload, null, 12000);
                return okJson({ deviceId, action, ack });
            })
    );

    // ------------------------------------------------------------------
    // 3. Remote Shell & Generic Agent Commands
    // ------------------------------------------------------------------
    server.tool(
        'run_shell_command',
        'Execute a shell command on an online target device via PTY and return its exact output and exitCode. Prefer this FIRST for opening apps/browsers/URLs/tabs (e.g. open / osascript), running scripts, managing files, or checking processes (no LLM API key needed).',
        {
            deviceId: z.string().min(1),
            command: z.string().min(1),
            timeoutMs: z.number().int().min(1000).max(30000).optional(),
            confirm: z.boolean().describe('Must be true to execute a shell command'),
        },
        async ({ deviceId, command, timeoutMs = 10000, confirm }) =>
            withTool(authCtx, 'run_shell_command', deviceId, { deviceId, command, timeoutMs, confirm }, async () => {
                assertMcpPage(authCtx, 'shell', 'exec:shell');
                assertDestructiveAllowed(authCtx, confirm, 'run_shell_command');
                await assertDeviceOwnership(authCtx, deviceId);
                const result = await runShellCommandOnDevice(deviceId, command, timeoutMs);
                return okJson(result);
            })
    );

    server.tool(
        'send_agent_command',
        'Dispatch any Zenvora agent action (e.g. SET_VOLUME, SET_BRIGHTNESS, HEAL_DEEP_DIAGNOSE, GET_UI_TREE) to an online device.',
        {
            deviceId: z.string().min(1),
            action: z.string().min(1),
            payload: z.record(z.any()).optional(),
            waitForAck: z.boolean().optional(),
        },
        async ({ deviceId, action, payload = {}, waitForAck = true }) =>
            withTool(authCtx, 'send_agent_command', deviceId, { deviceId, action, payload, waitForAck }, async () => {
                assertMcpPage(authCtx, 'devices', 'control:device');
                await assertDeviceOwnership(authCtx, deviceId);
                const upper = String(action || '').trim().toUpperCase();
                if (upper === 'CAMERA_CAPTURE' || upper === 'CAPTURE_SNAPSHOT' || upper === 'TAKE_PHOTO') {
                    const shot = await captureCameraOnDevice(deviceId, 15000);
                    return {
                        content: [
                            { type: 'image', data: shot.base64, mimeType: shot.mimeType },
                            { type: 'text', text: JSON.stringify({ deviceId: shot.deviceId, mimeType: shot.mimeType, bytes: shot.bytes }) },
                        ],
                    };
                }
                if (upper === 'SCREENSHOT' || upper === 'CAPTURE_SCREENSHOT' || upper === 'TAKE_SCREENSHOT') {
                    const shot = await captureScreenshotOnDevice(deviceId, 12000);
                    return {
                        content: [
                            { type: 'image', data: shot.base64, mimeType: shot.mimeType },
                            { type: 'text', text: JSON.stringify({ deviceId: shot.deviceId, mimeType: shot.mimeType, bytes: shot.bytes }) },
                        ],
                    };
                }
                if (!waitForAck) {
                    const { getConnectionRegistry } = require('../sockets/registry');
                    const { dispatchAgentCommand } = require('../sockets/dispatchAgent');
                    const res = dispatchAgentCommand(deviceId, action, payload, getConnectionRegistry());
                    return okJson(res);
                }
                const ack = await dispatchAndWait(deviceId, action, payload, null, 12000);
                return okJson({ deviceId, action, ack });
            })
    );

    server.tool(
        'launch_app',
        'Open/launch any installed application by name or package name on Android, macOS, Windows, or Linux (e.g. WhatsApp, Chrome, Settings). No LLM API key needed.',
        {
            deviceId: z.string().min(1),
            appName: z.string().min(1).describe('Human app name like "WhatsApp" or package/bundle name'),
            packageName: z.string().optional().describe('Optional exact Android package name like "com.whatsapp"'),
        },
        async ({ deviceId, appName, packageName }) =>
            withTool(authCtx, 'launch_app', deviceId, { deviceId, appName, packageName }, async () => {
                assertMcpPage(authCtx, 'devices', 'control:device');
                const dev = await assertDeviceOwnership(authCtx, deviceId);
                if (dev?.platform === 'android') {
                    const ack = await dispatchAndWait(deviceId, 'OPEN_APP', { appName, packageName }, null, 12000);
                    return okJson({ deviceId, platform: 'android', ...ack });
                }
                if (dev?.platform === 'darwin' || dev?.platform === 'macos') {
                    const safe = String(appName).replace(/"/g, '\\"');
                    const res = await runShellCommandOnDevice(deviceId, `open -a "${safe}"`, 10000);
                    return okJson({ deviceId, platform: dev.platform, appName, ...res });
                }
                if (dev?.platform === 'win32' || dev?.platform === 'windows') {
                    const safe = String(appName).replace(/'/g, "''");
                    const res = await runShellCommandOnDevice(deviceId, `powershell -Command "Start-Process '${safe}'"`, 10000);
                    return okJson({ deviceId, platform: dev.platform, appName, ...res });
                }
                const safe = String(appName).replace(/"/g, '\\"');
                const res = await runShellCommandOnDevice(deviceId, `nohup "${safe}" >/dev/null 2>&1 &`, 10000);
                return okJson({ deviceId, platform: dev?.platform || 'unknown', appName, ...res });
            })
    );

    server.tool(
        'get_ui_elements',
        'Inspect the live on-screen UI tree (buttons, search bars, chat rows, text inputs with exact x/y coordinates and text) on Android (via Accessibility) or Desktop (GET_UI_TREE). Use this to see what is on screen and click/type directly without any LLM API key.',
        {
            deviceId: z.string().min(1),
        },
        async ({ deviceId }) =>
            withTool(authCtx, 'get_ui_elements', deviceId, { deviceId }, async () => {
                assertMcpPage(authCtx, 'screen', 'control:device');
                const dev = await assertDeviceOwnership(authCtx, deviceId);
                const ack = await dispatchAndWait(deviceId, 'GET_UI_TREE', {}, null, 12000);
                return okJson({ deviceId, platform: dev?.platform, ...ack });
            })
    );

    server.tool(
        'gui_interact',
        'Control the device GUI directly via pointer/touch/keyboard: tap (x,y), click_text (find & click element by visible text like "Search", "Abdullah", "Send"), type (enter text into focused or targetText field, with optional submit), swipe, scroll, or key (Back, Home, Recents, Enter, Backspace).',
        {
            deviceId: z.string().min(1),
            op: z.enum(['tap', 'click', 'click_text', 'type', 'swipe', 'scroll', 'key']),
            x: z.number().optional(),
            y: z.number().optional(),
            button: z.enum(['left', 'right', 'middle']).optional(),
            text: z.string().optional(),
            targetText: z.string().optional().describe('Optional label/placeholder of input box to focus before typing (e.g. "Search", "Message")'),
            clear: z.boolean().optional(),
            submit: z.boolean().optional(),
            x1: z.number().optional(),
            y1: z.number().optional(),
            x2: z.number().optional(),
            y2: z.number().optional(),
            durationMs: z.number().int().min(50).max(2000).optional(),
            direction: z.enum(['up', 'down']).optional(),
            key: z.string().optional(),
            returnScreenshot: z.boolean().optional(),
            returnUiTree: z.boolean().optional(),
        },
        async (args) =>
            withTool(authCtx, 'gui_interact', args.deviceId, args, async () => {
                assertMcpPage(authCtx, 'screen', 'control:device');
                const dev = await assertDeviceOwnership(authCtx, args.deviceId);
                let resultPayload;
                if (dev?.platform === 'android') {
                    const ack = await dispatchAndWait(args.deviceId, 'GUI_INTERACT', args, null, 12000);
                    resultPayload = { deviceId: args.deviceId, platform: 'android', ...ack };
                } else if (args.op === 'tap' || args.op === 'click') {
                    const btn = args.button || 'left';
                    await dispatchAndWait(args.deviceId, 'REMOTE_MOUSE_DOWN', { x: args.x || 0, y: args.y || 0, button: btn }, null, 8000);
                    const ack = await dispatchAndWait(args.deviceId, 'REMOTE_MOUSE_UP', { x: args.x || 0, y: args.y || 0, button: btn }, null, 8000);
                    resultPayload = { deviceId: args.deviceId, op: args.op, ack };
                } else if (args.op === 'scroll') {
                    const delta = args.direction === 'up' ? 300 : -300;
                    const ack = await dispatchAndWait(args.deviceId, 'REMOTE_MOUSE_WHEEL', { delta }, null, 8000);
                    resultPayload = { deviceId: args.deviceId, op: 'scroll', ack };
                } else if (args.op === 'type' && args.text) {
                    const ack = await dispatchAndWait(args.deviceId, 'REMOTE_KEY_DOWN', { text: args.text }, null, 8000);
                    resultPayload = { deviceId: args.deviceId, op: 'type', ack };
                } else if (args.op === 'key' && args.key) {
                    const ack = await dispatchAndWait(args.deviceId, 'REMOTE_KEY_DOWN', { code: args.key }, null, 8000);
                    resultPayload = { deviceId: args.deviceId, op: 'key', ack };
                } else {
                    const ack = await dispatchAndWait(args.deviceId, 'GUI_INTERACT', args, null, 12000);
                    resultPayload = { deviceId: args.deviceId, ack };
                }
                if (args.returnScreenshot) {
                    await new Promise((r) => setTimeout(r, 250));
                    const shot = await captureScreenshotOnDevice(args.deviceId, 10000);
                    return {
                        content: [
                            { type: 'image', data: shot.base64, mimeType: shot.mimeType },
                            { type: 'text', text: JSON.stringify(resultPayload, null, 2) },
                        ],
                    };
                }
                if (args.returnUiTree) {
                    await new Promise((r) => setTimeout(r, 200));
                    const tree = await dispatchAndWait(args.deviceId, 'GET_UI_TREE', {}, null, 8000);
                    return okJson({ ...resultPayload, uiTree: tree });
                }
                return okJson(resultPayload);
            })
    );

    server.tool(
        'batch_gui_actions',
        'Execute a multi-step sequence of GUI actions (tap, click, type, key, scroll, wait) in a single MCP call, optionally returning a final screenshot.',
        {
            deviceId: z.string().min(1),
            actions: z.array(z.record(z.any())).min(1),
            delayMs: z.number().int().min(0).max(2000).optional(),
            returnScreenshot: z.boolean().optional(),
        },
        async ({ deviceId, actions, delayMs = 120, returnScreenshot = false }) =>
            withTool(authCtx, 'batch_gui_actions', deviceId, { actions, delayMs, returnScreenshot }, async () => {
                assertMcpPage(authCtx, 'screen', 'control:device');
                const dev = await assertDeviceOwnership(authCtx, deviceId);
                let executed = 0;
                for (const step of actions) {
                    const mode = String(step.mode || step.op || '').toLowerCase();
                    if (mode === 'wait') {
                        await new Promise((r) => setTimeout(r, Math.min(Number(step.ms || 300), 5000)));
                        executed++;
                        continue;
                    }
                    if (dev?.platform === 'android') {
                        await dispatchAndWait(deviceId, 'GUI_INTERACT', { ...step, op: mode }, null, 8000);
                    } else if (mode === 'type' && step.text) {
                        await dispatchAndWait(deviceId, 'REMOTE_KEY_DOWN', { text: step.text }, null, 6000);
                    } else if ((mode === 'key' || mode === 'press_key') && step.key) {
                        await dispatchAndWait(deviceId, 'REMOTE_KEY_DOWN', { code: step.key }, null, 6000);
                    } else if (mode === 'scroll') {
                        await dispatchAndWait(deviceId, 'REMOTE_MOUSE_WHEEL', { delta: step.dy || -300 }, null, 6000);
                    } else {
                        const btn = mode === 'right_click' ? 'right' : (step.button || 'left');
                        await dispatchAndWait(deviceId, 'REMOTE_MOUSE_DOWN', { x: step.x || 0, y: step.y || 0, button: btn }, null, 6000);
                        await dispatchAndWait(deviceId, 'REMOTE_MOUSE_UP', { x: step.x || 0, y: step.y || 0, button: btn }, null, 6000);
                    }
                    executed++;
                    if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
                }
                if (returnScreenshot) {
                    const shot = await captureScreenshotOnDevice(deviceId, 10000);
                    return {
                        content: [
                            { type: 'image', data: shot.base64, mimeType: shot.mimeType },
                            { type: 'text', text: JSON.stringify({ deviceId, executed, total: actions.length }) },
                        ],
                    };
                }
                return okJson({ deviceId, executed, total: actions.length });
            })
    );

    server.tool(
        'open_url',
        'Open a URL in the default browser on the remote machine.',
        { deviceId: z.string().min(1), url: z.string().min(1) },
        async ({ deviceId, url }) =>
            withTool(authCtx, 'open_url', deviceId, { url }, async () => {
                assertMcpPage(authCtx, 'devices', 'control:device');
                const dev = await assertDeviceOwnership(authCtx, deviceId);
                if (dev?.platform === 'android') {
                    const ack = await dispatchAndWait(deviceId, 'OPEN_URL', { url }, null, 10000);
                    return okJson({ deviceId, url, ...ack });
                }
                const cmd = dev?.platform?.startsWith('win')
                    ? `powershell -Command "Start-Process '${url.replace(/'/g, "''")}'"`
                    : dev?.platform === 'darwin' || dev?.platform === 'macos'
                      ? `open '${url.replace(/'/g, "'\"'\"'")}'`
                      : `xdg-open '${url.replace(/'/g, "'\"'\"'")}' >/dev/null 2>&1 &`;
                const res = await runShellCommandOnDevice(deviceId, cmd, 10000);
                return okJson({ deviceId, url, ...res });
            })
    );

    server.tool(
        'get_clipboard',
        'Read current clipboard text from the remote machine.',
        { deviceId: z.string().min(1) },
        async ({ deviceId }) =>
            withTool(authCtx, 'get_clipboard', deviceId, {}, async () => {
                assertMcpPage(authCtx, 'devices', 'control:device');
                const dev = await assertDeviceOwnership(authCtx, deviceId);
                if (dev?.platform === 'android') {
                    return okJson(await dispatchAndWait(deviceId, 'GET_CLIPBOARD', {}, null, 8000));
                }
                const cmd = dev?.platform?.startsWith('win')
                    ? 'powershell -Command "Get-Clipboard"'
                    : dev?.platform === 'darwin' || dev?.platform === 'macos'
                      ? 'pbpaste'
                      : 'xclip -o -selection clipboard 2>/dev/null || xsel -ob 2>/dev/null';
                return okJson(await runShellCommandOnDevice(deviceId, cmd, 8000));
            })
    );

    server.tool(
        'set_clipboard',
        'Set clipboard text on the remote machine.',
        { deviceId: z.string().min(1), text: z.string() },
        async ({ deviceId, text }) =>
            withTool(authCtx, 'set_clipboard', deviceId, { text }, async () => {
                assertMcpPage(authCtx, 'devices', 'control:device');
                const dev = await assertDeviceOwnership(authCtx, deviceId);
                if (dev?.platform === 'android') {
                    return okJson(await dispatchAndWait(deviceId, 'SET_CLIPBOARD', { text }, null, 8000));
                }
                const cmd = dev?.platform?.startsWith('win')
                    ? `powershell -Command "Set-Clipboard -Value '${text.replace(/'/g, "''")}'"`
                    : dev?.platform === 'darwin' || dev?.platform === 'macos'
                      ? `printf '%s' '${text.replace(/'/g, "'\"'\"'")}' | pbcopy`
                      : `printf '%s' '${text.replace(/'/g, "'\"'\"'")}' | (xclip -i -selection clipboard 2>/dev/null || xsel -ib 2>/dev/null)`;
                return okJson(await runShellCommandOnDevice(deviceId, cmd, 8000));
            })
    );

    server.tool(
        'get_system_metrics',
        'Get live CPU, memory, disk usage, and OS uptime from the remote machine.',
        { deviceId: z.string().min(1) },
        async ({ deviceId }) =>
            withTool(authCtx, 'get_system_metrics', deviceId, {}, async () => {
                assertMcpPage(authCtx, 'devices', 'read:devices');
                const dev = await assertDeviceOwnership(authCtx, deviceId);
                const cmd = dev?.platform?.startsWith('win')
                    ? 'powershell -Command "Get-CimInstance Win32_OperatingSystem | Select-Object CSName,FreePhysicalMemory,TotalVisibleMemorySize,LastBootUpTime; Get-PSDrive -PSProvider FileSystem | Select-Object Name,Used,Free"'
                    : dev?.platform === 'darwin' || dev?.platform === 'macos'
                      ? 'hostname; uptime; vm_stat | head -n 8; df -h /'
                      : 'hostname; uptime; free -h; df -h /';
                return okJson(await runShellCommandOnDevice(deviceId, cmd, 10000));
            })
    );

    server.tool(
        'list_processes',
        'List running processes on the remote machine.',
        { deviceId: z.string().min(1), filter: z.string().optional() },
        async ({ deviceId, filter = '' }) =>
            withTool(authCtx, 'list_processes', deviceId, { filter }, async () => {
                assertMcpPage(authCtx, 'devices', 'read:devices');
                const dev = await assertDeviceOwnership(authCtx, deviceId);
                const clean = String(filter || '').replace(/'/g, '');
                const cmd = dev?.platform?.startsWith('win')
                    ? clean
                        ? `powershell -Command "Get-Process | Where-Object { $_.ProcessName -like '*${clean}*' } | Select-Object -First 40 Id,ProcessName,CPU,WS"`
                        : 'powershell -Command "Get-Process | Sort-Object CPU -Descending | Select-Object -First 40 Id,ProcessName,CPU,WS"'
                    : clean
                      ? `ps aux | grep -i '${clean}' | grep -v grep | head -n 40`
                      : 'ps aux | head -n 45';
                return okJson(await runShellCommandOnDevice(deviceId, cmd, 10000));
            })
    );

    server.tool(
        'kill_process',
        'Terminate a process by PID or name on the remote machine.',
        { deviceId: z.string().min(1), pid: z.number().int().optional(), name: z.string().optional(), confirm: z.boolean().optional() },
        async ({ deviceId, pid, name, confirm = true }) =>
            withTool(authCtx, 'kill_process', deviceId, { pid, name }, async () => {
                assertMcpPage(authCtx, 'devices', 'control:device');
                assertDestructiveAllowed(authCtx, confirm, 'kill_process');
                const dev = await assertDeviceOwnership(authCtx, deviceId);
                const cmd = dev?.platform?.startsWith('win')
                    ? pid
                        ? `powershell -Command "Stop-Process -Id ${pid} -Force"`
                        : `powershell -Command "Stop-Process -Name '${String(name || '').replace(/'/g, '')}' -Force"`
                    : pid
                      ? `kill -9 ${pid}`
                      : `pkill -9 -f '${String(name || '').replace(/'/g, '')}'`;
                return okJson(await runShellCommandOnDevice(deviceId, cmd, 10000));
            })
    );

    server.tool(
        'list_windows',
        'List open GUI windows and active foreground applications on the remote machine.',
        { deviceId: z.string().min(1) },
        async ({ deviceId }) =>
            withTool(authCtx, 'list_windows', deviceId, {}, async () => {
                assertMcpPage(authCtx, 'screen', 'read:devices');
                const dev = await assertDeviceOwnership(authCtx, deviceId);
                const cmd = dev?.platform?.startsWith('win')
                    ? 'powershell -Command "Get-Process | Where-Object { $_.MainWindowTitle -ne \'\' } | Select-Object Id,ProcessName,MainWindowTitle"'
                    : dev?.platform === 'darwin' || dev?.platform === 'macos'
                      ? 'osascript -e \'tell application "System Events" to get {name, title of every window} of (every process whose visible is true)\''
                      : "wmctrl -l 2>/dev/null || xdotool search --onlyvisible --name '.' getwindowname %@ 2>/dev/null | head -n 40";
                return okJson(await runShellCommandOnDevice(deviceId, cmd, 10000));
            })
    );

    server.tool(
        'focus_window',
        'Bring a specific application or window title to the foreground on the remote machine.',
        { deviceId: z.string().min(1), appName: z.string().optional(), title: z.string().optional() },
        async ({ deviceId, appName = '', title = '' }) =>
            withTool(authCtx, 'focus_window', deviceId, { appName, title }, async () => {
                assertMcpPage(authCtx, 'screen', 'control:device');
                const dev = await assertDeviceOwnership(authCtx, deviceId);
                const safe = String(appName || title || '').replace(/['"]/g, '').trim();
                const cmd = dev?.platform?.startsWith('win')
                    ? `powershell -Command "$ws = New-Object -ComObject WScript.Shell; $ws.AppActivate('${safe}')"`
                    : dev?.platform === 'darwin' || dev?.platform === 'macos'
                      ? `osascript -e 'tell application "${safe}" to activate'`
                      : `wmctrl -a '${safe}' 2>/dev/null || xdotool search --name '${safe}' windowactivate 2>/dev/null`;
                return okJson(await runShellCommandOnDevice(deviceId, cmd, 10000));
            })
    );

    server.tool(
        'wait_for_ui_text',
        'Poll the live UI tree every 400ms until specific text appears on screen or timeout is reached.',
        {
            deviceId: z.string().min(1),
            text: z.string().min(1),
            timeoutMs: z.number().int().min(500).max(30000).optional(),
        },
        async ({ deviceId, text, timeoutMs = 10000 }) =>
            withTool(authCtx, 'wait_for_ui_text', deviceId, { text, timeoutMs }, async () => {
                assertMcpPage(authCtx, 'screen', 'control:device');
                await assertDeviceOwnership(authCtx, deviceId);
                const needle = text.toLowerCase();
                const start = Date.now();
                while (Date.now() - start < timeoutMs) {
                    const tree = await dispatchAndWait(deviceId, 'GET_UI_TREE', {}, null, 3000).catch(() => null);
                    if (tree && JSON.stringify(tree).toLowerCase().includes(needle)) {
                        return okJson({ found: true, elapsedMs: Date.now() - start, result: tree });
                    }
                    await new Promise((r) => setTimeout(r, 400));
                }
                return okJson({ found: false, timedOut: true, elapsedMs: Date.now() - start });
            })
    );

    server.tool(
        'download_url_to_device',
        'Download a file from any HTTP/HTTPS URL directly onto the remote machine.',
        { deviceId: z.string().min(1), url: z.string().min(1), destPath: z.string().min(1), confirm: z.boolean().optional() },
        async ({ deviceId, url, destPath, confirm = true }) =>
            withTool(authCtx, 'download_url_to_device', deviceId, { url, destPath }, async () => {
                assertMcpPage(authCtx, 'files', 'control:device');
                assertDestructiveAllowed(authCtx, confirm, 'download_url_to_device');
                const dev = await assertDeviceOwnership(authCtx, deviceId);
                const cmd = dev?.platform?.startsWith('win')
                    ? `powershell -Command "Invoke-WebRequest -Uri '${url.replace(/'/g, "''")}' -OutFile '${destPath.replace(/'/g, "''")}'"`
                    : `curl -fsSL '${url.replace(/'/g, "'\"'\"'")}' -o '${destPath.replace(/'/g, "'\"'\"'")}'`;
                return okJson(await runShellCommandOnDevice(deviceId, cmd, 15000));
            })
    );

    server.tool(
        'set_volume',
        'Set audio output volume (0-100) or mute/unmute the remote machine.',
        { deviceId: z.string().min(1), level: z.number().min(0).max(100).optional(), mute: z.boolean().optional() },
        async ({ deviceId, level = 50, mute }) =>
            withTool(authCtx, 'set_volume', deviceId, { level, mute }, async () => {
                assertMcpPage(authCtx, 'devices', 'control:device');
                const dev = await assertDeviceOwnership(authCtx, deviceId);
                if (dev?.platform === 'android') {
                    return okJson(await dispatchAndWait(deviceId, 'SET_VOLUME', { level, mute }, null, 8000));
                }
                const cmd =
                    dev?.platform === 'darwin' || dev?.platform === 'macos'
                        ? typeof mute === 'boolean'
                            ? `osascript -e 'set volume output volume ${Math.round(level)} output muted ${mute}'`
                            : `osascript -e 'set volume output volume ${Math.round(level)}'`
                        : dev?.platform?.startsWith('win')
                          ? 'powershell -Command "$obj = New-Object -ComObject WScript.Shell; 1..50 | ForEach-Object { $obj.SendKeys([char]174) }"'
                          : `amixer set Master ${Math.round(level)}% >/dev/null 2>&1 || pactl set-sink-volume @DEFAULT_SINK@ ${Math.round(level)}%`;
                return okJson(await runShellCommandOnDevice(deviceId, cmd, 8000));
            })
    );

    server.tool(
        'power_control',
        'Sleep, restart, or shut down the remote machine.',
        { deviceId: z.string().min(1), action: z.enum(['sleep', 'restart', 'shutdown']), confirm: z.boolean().optional() },
        async ({ deviceId, action, confirm = true }) =>
            withTool(authCtx, 'power_control', deviceId, { action }, async () => {
                assertMcpPage(authCtx, 'devices', 'control:device');
                assertDestructiveAllowed(authCtx, confirm, 'power_control');
                const dev = await assertDeviceOwnership(authCtx, deviceId);
                const cmd = dev?.platform?.startsWith('win')
                    ? action === 'restart'
                        ? 'shutdown /r /t 2'
                        : action === 'shutdown'
                          ? 'shutdown /s /t 2'
                          : 'rundll32.exe powrprof.dll,SetSuspendState 0,1,0'
                    : dev?.platform === 'darwin' || dev?.platform === 'macos'
                      ? action === 'restart'
                          ? 'osascript -e \'tell application "System Events" to restart\''
                          : action === 'shutdown'
                            ? 'osascript -e \'tell application "System Events" to shut down\''
                            : 'pmset sleepnow'
                      : action === 'restart'
                        ? 'systemctl reboot'
                        : action === 'shutdown'
                          ? 'systemctl poweroff'
                          : 'systemctl suspend';
                return okJson(await runShellCommandOnDevice(deviceId, cmd, 8000));
            })
    );

    server.tool(
        'get_contacts',
        'Search or list saved phone contacts (name and phone number) on Android devices. Use this when asked to message or call a person by name.',
        {
            deviceId: z.string().optional(),
            search: z.string().optional().describe('Optional name or phone substring to filter contacts'),
            refresh: z.boolean().optional().describe('Set true to trigger fresh FETCH_CONTACTS sync from device first'),
            limit: z.number().int().min(1).max(500).optional(),
        },
        async ({ deviceId, search, refresh = false, limit = 100 }) =>
            withTool(authCtx, 'get_contacts', deviceId || null, { search, refresh, limit }, async () => {
                assertMcpPage(authCtx, 'phone.contacts', 'read:logs');
                const ids = await getScopedDeviceIds(authCtx, deviceId);
                if (refresh && deviceId && isDeviceOnline(deviceId)) {
                    try {
                        await dispatchAndWait(deviceId, 'FETCH_CONTACTS', {}, null, 6000);
                    } catch { }
                }
                const query = ids ? { deviceId: { $in: ids } } : {};
                if (search && search.trim()) {
                    const safeRegex = new RegExp(search.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
                    query.$or = [{ name: safeRegex }, { phone: safeRegex }];
                }
                let rows = await Contact.find(query).sort({ name: 1 }).limit(limit).lean();
                if (rows.length === 0 && !refresh && deviceId && isDeviceOnline(deviceId)) {
                    try {
                        await dispatchAndWait(deviceId, 'FETCH_CONTACTS', {}, null, 6000);
                        rows = await Contact.find(query).sort({ name: 1 }).limit(limit).lean();
                    } catch { }
                }
                return okJson({ count: rows.length, contacts: rows });
            })
    );

    // ------------------------------------------------------------------
    // 4. Direct Screen Capture (No LLM key required) & AI Auto-Pilot
    // ------------------------------------------------------------------
    server.tool(
        'take_screenshot',
        'Capture a live JPEG screenshot directly from the target device screen (works immediately without any AI/LLM API key).',
        {
            deviceId: z.string().min(1),
            timeoutMs: z.number().int().min(2000).max(25000).optional(),
        },
        async ({ deviceId, timeoutMs = 12000 }) =>
            withTool(authCtx, 'take_screenshot', deviceId, { deviceId, timeoutMs }, async () => {
                assertMcpPage(authCtx, 'screen', 'read:devices');
                await assertDeviceOwnership(authCtx, deviceId);
                const shot = await captureScreenshotOnDevice(deviceId, timeoutMs);
                return {
                    content: [
                        {
                            type: 'image',
                            data: shot.base64,
                            mimeType: shot.mimeType,
                        },
                        {
                            type: 'text',
                            text: JSON.stringify({
                                deviceId: shot.deviceId,
                                mimeType: shot.mimeType,
                                bytes: shot.bytes,
                            }),
                        },
                    ],
                };
            })
    );

    server.tool(
        'capture_camera',
        'Capture a live JPEG photo directly from the target device camera (works immediately without any AI/LLM API key).',
        {
            deviceId: z.string().min(1),
            timeoutMs: z.number().int().min(2000).max(25000).optional(),
        },
        async ({ deviceId, timeoutMs = 15000 }) =>
            withTool(authCtx, 'capture_camera', deviceId, { deviceId, timeoutMs }, async () => {
                assertMcpPage(authCtx, 'camera', 'read:devices');
                await assertDeviceOwnership(authCtx, deviceId);
                const shot = await captureCameraOnDevice(deviceId, timeoutMs);
                return {
                    content: [
                        {
                            type: 'image',
                            data: shot.base64,
                            mimeType: shot.mimeType,
                        },
                        {
                            type: 'text',
                            text: JSON.stringify({
                                deviceId: shot.deviceId,
                                mimeType: shot.mimeType,
                                bytes: shot.bytes,
                            }),
                        },
                    ],
                };
            })
    );

    server.tool(
        'record_screen',
        'Record live screen video from a target device for N seconds, save temporarily on server (auto-deleted on download or 10m TTL), and return downloadUrl.',
        {
            deviceId: z.string().min(1),
            durationSeconds: z.number().int().min(2).max(60).optional(),
            fps: z.number().int().min(1).max(15).optional(),
            quality: z.enum(['low', 'medium', 'high']).optional(),
        },
        async ({ deviceId, durationSeconds = 10, fps = 6, quality = 'medium' }) =>
            withTool(authCtx, 'record_screen', deviceId, { durationSeconds, fps, quality }, async () => {
                assertMcpPage(authCtx, 'screen', 'read:devices');
                await assertDeviceOwnership(authCtx, deviceId);
                const rec = await recordDeviceMedia({
                    deviceId,
                    userId: authCtx.userId,
                    channel: 'screen',
                    durationSeconds,
                    fps,
                    quality,
                });
                return okJson(rec);
            })
    );

    server.tool(
        'record_camera',
        'Record live camera video from a target device for N seconds, save temporarily on server (auto-deleted on download or 10m TTL), and return downloadUrl.',
        {
            deviceId: z.string().min(1),
            durationSeconds: z.number().int().min(2).max(60).optional(),
            fps: z.number().int().min(1).max(15).optional(),
        },
        async ({ deviceId, durationSeconds = 10, fps = 6 }) =>
            withTool(authCtx, 'record_camera', deviceId, { durationSeconds, fps }, async () => {
                assertMcpPage(authCtx, 'camera', 'read:devices');
                await assertDeviceOwnership(authCtx, deviceId);
                const rec = await recordDeviceMedia({
                    deviceId,
                    userId: authCtx.userId,
                    channel: 'camera',
                    durationSeconds,
                    fps,
                });
                return okJson(rec);
            })
    );

    server.tool(
        'record_audio',
        'Record live microphone/system audio from a target device for N seconds into a playable WAV file on server (auto-deleted on download or 10m TTL) and return downloadUrl.',
        {
            deviceId: z.string().min(1),
            durationSeconds: z.number().int().min(2).max(60).optional(),
            includeMic: z.boolean().optional(),
            includeSystem: z.boolean().optional(),
        },
        async ({ deviceId, durationSeconds = 8, includeMic = true, includeSystem = false }) =>
            withTool(authCtx, 'record_audio', deviceId, { deviceId, durationSeconds, includeMic, includeSystem }, async () => {
                assertMcpPage(authCtx, 'camera', 'control:device');
                await assertDeviceOwnership(authCtx, deviceId);
                const result = await recordDeviceAudio({
                    deviceId,
                    userId: authCtx.userId,
                    durationSeconds,
                    includeMic,
                    includeSystem,
                });
                return okJson(result);
            })
    );

    server.tool(
        'create_automation_rule',
        'Create a live MCP automation rule: e.g. record screen when user visits a site/search (url_match), opens an app (app_open), or capture camera photos/screenshots every N minutes (interval).',
        {
            name: z.string().min(1),
            deviceId: z.string().min(1).describe('Target deviceId or * for all owned devices (interval requires specific deviceId)'),
            triggerType: z.enum(['url_match', 'app_open', 'interval']),
            pattern: z.string().optional().describe('Keyword or regex for url_match / app_open (e.g. youtube, google, whatsapp)'),
            actions: z.array(z.enum(['take_screenshot', 'capture_camera', 'record_screen', 'record_camera'])).min(1),
            durationSeconds: z.number().int().min(3).max(60).optional(),
            intervalMinutes: z.number().int().min(1).max(1440).optional(),
            activeDays: z.array(z.string()).optional().describe('Optional days filter e.g. ["mon","fri"]'),
        },
        async ({ name, deviceId, triggerType, pattern = '', actions, durationSeconds = 10, intervalMinutes = 5, activeDays = [] }) =>
            withTool(authCtx, 'create_automation_rule', deviceId === '*' ? null : deviceId, { name, triggerType, pattern, actions }, async () => {
                if (deviceId !== '*') await assertDeviceOwnership(authCtx, deviceId);
                const rule = mcpAutomation.createRule(authCtx.userId, {
                    name,
                    deviceId,
                    triggerType,
                    pattern,
                    actions,
                    durationSeconds,
                    intervalMinutes,
                    activeDays,
                });
                return okJson(rule);
            })
    );

    server.tool(
        'list_automation_rules',
        'List all active MCP automation rules and their trigger counts.',
        {},
        async () =>
            withTool(authCtx, 'list_automation_rules', null, {}, async () => {
                return okJson({ rules: mcpAutomation.listRules(authCtx.userId) });
            })
    );

    server.tool(
        'get_automation_captures',
        'Fetch screenshots, camera photos, and recording downloadUrls captured by MCP automation rules.',
        {
            ruleId: z.string().optional(),
            consume: z.boolean().optional().describe('Clear returned captures from buffer after reading'),
            includeImages: z.boolean().optional().describe('Include inline base64 images'),
        },
        async ({ ruleId, consume = false, includeImages = false }) =>
            withTool(authCtx, 'get_automation_captures', null, { ruleId, consume, includeImages }, async () => {
                const items = mcpAutomation.getCaptures(authCtx.userId, { ruleId, consume, includeImages });
                return okJson({ count: items.length, captures: items });
            })
    );

    server.tool(
        'delete_automation_rule',
        'Stop and delete an MCP automation rule.',
        {
            ruleId: z.string().min(1),
        },
        async ({ ruleId }) =>
            withTool(authCtx, 'delete_automation_rule', null, { ruleId }, async () => {
                const deleted = mcpAutomation.deleteRule(authCtx.userId, ruleId);
                return okJson({ ruleId, deleted });
            })
    );

    server.tool(
        'ai_pilot_execute',
        'Visual GUI autonomous agent (requires Gemini/OpenAI API key configured in Zenvora Settings). Only use when visual UI clicking/typing is needed; prefer run_shell_command for opening browsers/apps/URLs/tabs or running OS commands.',
        {
            deviceId: z.string().min(1),
            prompt: z.string().min(1).describe('Natural language instruction for the autonomous agent'),
            engine: z.enum(['hybrid', 'vision']).optional(),
            confirm: z.boolean().describe('Must be true to execute autonomous actions on the device'),
        },
        async ({ deviceId, prompt, engine = 'hybrid', confirm }) =>
            withTool(authCtx, 'ai_pilot_execute', deviceId, { prompt, engine }, async () => {
                assertMcpPage(authCtx, 'cockpit', 'ai:pilot');
                assertDestructiveAllowed(authCtx, confirm, 'ai_pilot_execute');
                await assertDeviceOwnership(authCtx, deviceId);
                const plan = await planAndExecuteAutonomousTask({
                    userId: authCtx.userId,
                    prompt,
                    deviceId,
                    preferredEngine: engine,
                });
                let dispatched = false;
                if (plan.script) {
                    const { getConnectionRegistry } = require('../sockets/registry');
                    const { dispatchAgentCommand } = require('../sockets/dispatchAgent');
                    const res = dispatchAgentCommand(
                        deviceId,
                        'SHELL_EXEC',
                        { command: plan.script },
                        getConnectionRegistry()
                    );
                    dispatched = Boolean(res.ok);
                }
                return okJson({ deviceId, dispatched, plan });
            })
    );

    // ------------------------------------------------------------------
    // 5. File Manager
    // ------------------------------------------------------------------
    server.tool(
        'list_files',
        'List files and directories at a path on a target device (or home/drives roots if dirPath is empty).',
        {
            deviceId: z.string().min(1),
            dirPath: z.string().optional().describe('Directory path (empty for home/drives root)'),
        },
        async ({ deviceId, dirPath = '' }) =>
            withTool(authCtx, 'list_files', deviceId, { dirPath }, async () => {
                assertMcpPage(authCtx, 'files', 'read:files');
                await assertDeviceOwnership(authCtx, deviceId);
                const cleanPath = String(dirPath || '').trim();
                const action = cleanPath ? 'FILE_LIST_DIR' : 'FILE_GET_ROOTS';
                const res = await dispatchAndWait(
                    deviceId,
                    action,
                    cleanPath ? { path: cleanPath } : {},
                    (pkt) =>
                        pkt.action === action ||
                        pkt.type === 'file_result' ||
                        Boolean(pkt.file_result),
                    12000
                );
                return okJson(res);
            })
    );

    server.tool(
        'read_file',
        'Read a text/JSON/config file directly from a target device.',
        {
            deviceId: z.string().min(1),
            filePath: z.string().min(1).describe('Absolute or ~-relative path on the target device'),
        },
        async ({ deviceId, filePath }) =>
            withTool(authCtx, 'read_file', deviceId, { filePath }, async () => {
                assertMcpPage(authCtx, 'files', 'read:files');
                await assertDeviceOwnership(authCtx, deviceId);
                const res = await dispatchAndWait(
                    deviceId,
                    'FILE_READ_TEXT',
                    { path: filePath },
                    (pkt) =>
                        pkt.action === 'FILE_READ_TEXT' ||
                        pkt.type === 'file_result' ||
                        Boolean(pkt.file_result),
                    12000
                );
                return okJson(res);
            })
    );

    server.tool(
        'write_file',
        'Create or overwrite a text/JSON/config file on a target device.',
        {
            deviceId: z.string().min(1),
            filePath: z.string().min(1),
            content: z.string(),
            confirm: z.boolean().describe('Must be true to write a file on the target device'),
        },
        async ({ deviceId, filePath, content, confirm }) =>
            withTool(authCtx, 'write_file', deviceId, { filePath, bytes: content.length }, async () => {
                assertMcpPage(authCtx, 'files', 'write:files');
                assertDestructiveAllowed(authCtx, confirm, 'write_file');
                await assertDeviceOwnership(authCtx, deviceId);
                const res = await dispatchAndWait(
                    deviceId,
                    'FILE_WRITE_TEXT',
                    { path: filePath, content },
                    (pkt) =>
                        pkt.action === 'FILE_WRITE_TEXT' ||
                        pkt.type === 'file_result' ||
                        pkt.type === 'sys_ack' ||
                        pkt.type === 'sys_error',
                    12000
                );
                return okJson(res);
            })
    );

    server.tool(
        'search_files',
        'Search files by name inside a directory on a target device.',
        {
            deviceId: z.string().min(1),
            dirPath: z.string().optional().describe('Directory to search in (defaults to home)'),
            query: z.string().min(1),
        },
        async ({ deviceId, dirPath = '~', query }) =>
            withTool(authCtx, 'search_files', deviceId, { dirPath, query }, async () => {
                assertMcpPage(authCtx, 'files', 'read:files');
                await assertDeviceOwnership(authCtx, deviceId);
                const res = await dispatchAndWait(
                    deviceId,
                    'FILE_SEARCH',
                    { path: dirPath, query },
                    (pkt) =>
                        pkt.action === 'FILE_SEARCH' ||
                        pkt.type === 'file_result' ||
                        Boolean(pkt.file_result),
                    15000
                );
                return okJson(res);
            })
    );

    server.tool(
        'create_directory',
        'Create a directory on a target device.',
        {
            deviceId: z.string().min(1),
            dirPath: z.string().min(1),
        },
        async ({ deviceId, dirPath }) =>
            withTool(authCtx, 'create_directory', deviceId, { dirPath }, async () => {
                assertMcpPage(authCtx, 'files', 'write:files');
                await assertDeviceOwnership(authCtx, deviceId);
                const res = await dispatchAndWait(
                    deviceId,
                    'FILE_MKDIR',
                    { path: dirPath },
                    (pkt) =>
                        pkt.action === 'FILE_MKDIR' ||
                        pkt.type === 'file_result' ||
                        pkt.type === 'sys_ack' ||
                        pkt.type === 'sys_error',
                    12000
                );
                return okJson(res);
            })
    );

    server.tool(
        'delete_file',
        'Delete a file or folder on a target device.',
        {
            deviceId: z.string().min(1),
            filePath: z.string().min(1),
            confirm: z.boolean().describe('Must be true to delete a file on the target device'),
        },
        async ({ deviceId, filePath, confirm }) =>
            withTool(authCtx, 'delete_file', deviceId, { filePath }, async () => {
                assertMcpPage(authCtx, 'files', 'write:files');
                assertDestructiveAllowed(authCtx, confirm, 'delete_file');
                await assertDeviceOwnership(authCtx, deviceId);
                const res = await dispatchAndWait(
                    deviceId,
                    'FILE_DELETE',
                    { path: filePath },
                    (pkt) => pkt.action === 'FILE_DELETE' || pkt.type === 'sys_ack' || pkt.type === 'sys_error',
                    12000
                );
                return okJson(res);
            })
    );

    // ------------------------------------------------------------------
    // 6. Telemetry, History, Notifications, Phone (Strict Page ACL!)
    // ------------------------------------------------------------------
    server.tool(
        'get_activity_logs',
        'Read window/application activity logs (requires logs.activity permission).',
        {
            deviceId: z.string().optional(),
            limit: z.number().int().min(1).max(200).optional(),
        },
        async ({ deviceId, limit = 50 }) =>
            withTool(authCtx, 'get_activity_logs', deviceId || null, { limit }, async () => {
                assertMcpPage(authCtx, 'logs.activity', 'read:logs');
                const ids = await getScopedDeviceIds(authCtx, deviceId);
                const query = ids ? { deviceId: { $in: ids } } : {};
                const rows = await ActivityLog.find(query).sort({ timestamp: -1, createdAt: -1 }).limit(limit).lean();
                return okJson({ count: rows.length, logs: rows });
            })
    );

    server.tool(
        'get_browser_history',
        'Read captured browser history (requires logs.browser permission).',
        {
            deviceId: z.string().optional(),
            limit: z.number().int().min(1).max(200).optional(),
        },
        async ({ deviceId, limit = 50 }) =>
            withTool(authCtx, 'get_browser_history', deviceId || null, { limit }, async () => {
                assertMcpPage(authCtx, 'logs.browser', 'read:logs');
                const ids = await getScopedDeviceIds(authCtx, deviceId);
                const query = ids ? { deviceId: { $in: ids } } : {};
                const rows = await BrowserHistory.find(query).sort({ visitedAt: -1, createdAt: -1 }).limit(limit).lean();
                return okJson({ count: rows.length, history: rows });
            })
    );

    server.tool(
        'get_app_history',
        'Read application usage history (requires logs.apps permission).',
        {
            deviceId: z.string().optional(),
            limit: z.number().int().min(1).max(200).optional(),
        },
        async ({ deviceId, limit = 50 }) =>
            withTool(authCtx, 'get_app_history', deviceId || null, { limit }, async () => {
                assertMcpPage(authCtx, 'logs.apps', 'read:logs');
                const ids = await getScopedDeviceIds(authCtx, deviceId);
                const query = ids ? { deviceId: { $in: ids } } : {};
                const rows = await AppHistory.find(query).sort({ timestamp: -1, createdAt: -1 }).limit(limit).lean();
                return okJson({ count: rows.length, history: rows });
            })
    );

    server.tool(
        'get_notifications',
        'Read captured system/phone notifications (requires notifications permission).',
        {
            deviceId: z.string().optional(),
            limit: z.number().int().min(1).max(200).optional(),
        },
        async ({ deviceId, limit = 50 }) =>
            withTool(authCtx, 'get_notifications', deviceId || null, { limit }, async () => {
                assertMcpPage(authCtx, 'notifications', 'read:logs');
                const ids = await getScopedDeviceIds(authCtx, deviceId);
                const query = ids ? { deviceId: { $in: ids } } : {};
                const rows = await Notification.find(query).sort({ timestamp: -1, createdAt: -1 }).limit(limit).lean();
                return okJson({ count: rows.length, notifications: rows });
            })
    );

    server.tool(
        'get_phone_calls_sms',
        'Read Android call logs and SMS messages (requires phone.calls / phone.sms permission).',
        {
            deviceId: z.string().optional(),
            kind: z.enum(['calls', 'sms', 'both']).optional(),
            limit: z.number().int().min(1).max(200).optional(),
        },
        async ({ deviceId, kind = 'both', limit = 50 }) =>
            withTool(authCtx, 'get_phone_calls_sms', deviceId || null, { kind, limit }, async () => {
                const ids = await getScopedDeviceIds(authCtx, deviceId);
                const query = ids ? { deviceId: { $in: ids } } : {};
                const out = {};
                if (kind === 'calls' || kind === 'both') {
                    assertMcpPage(authCtx, 'phone.calls', 'read:logs');
                    out.calls = await CallLog.find(query).sort({ timestamp: -1, createdAt: -1 }).limit(limit).lean();
                }
                if (kind === 'sms' || kind === 'both') {
                    assertMcpPage(authCtx, 'phone.sms', 'read:logs');
                    out.sms = await SmsMessage.find(query).sort({ timestamp: -1, createdAt: -1 }).limit(limit).lean();
                }
                return okJson(out);
            })
    );

    // ------------------------------------------------------------------
    // 7. Admin-Only A-to-Z Tools (DB, Users, Permissions, Security, Codebase)
    // ------------------------------------------------------------------
    server.tool(
        'admin_db_collections',
        '[ADMIN ONLY] List all MongoDB collections and document counts in Zenvora database.',
        {},
        async () =>
            withTool(authCtx, 'admin_db_collections', null, {}, async () => {
                assertAdmin(authCtx);
                const db = mongoose.connection.db;
                const cols = await db.listCollections().toArray();
                const counts = await Promise.all(
                    cols.map(async (c) => ({
                        name: c.name,
                        count: await db.collection(c.name).countDocuments().catch(() => 0),
                    }))
                );
                return okJson({ database: db.databaseName, collections: counts });
            })
    );

    server.tool(
        'admin_db_query',
        '[ADMIN ONLY] Query any MongoDB collection directly (read-only find with filter, projection, sort, limit).',
        {
            collection: z.string().min(1),
            filter: z.record(z.any()).optional(),
            projection: z.record(z.any()).optional(),
            sort: z.record(z.any()).optional(),
            limit: z.number().int().min(1).max(100).optional(),
        },
        async ({ collection, filter = {}, projection = { passwordHash: 0, authTokenHash: 0, tokenHash: 0 }, sort = { _id: -1 }, limit = 25 }) =>
            withTool(authCtx, 'admin_db_query', null, { collection, limit }, async () => {
                assertAdmin(authCtx);
                const db = mongoose.connection.db;
                const rows = await db
                    .collection(collection)
                    .find(filter, { projection })
                    .sort(sort)
                    .limit(limit)
                    .toArray();
                return okJson({ collection, count: rows.length, rows });
            })
    );

    server.tool(
        'admin_list_users',
        '[ADMIN ONLY] List all Zenvora users, roles, blocked status, and their page permissions.',
        {},
        async () =>
            withTool(authCtx, 'admin_list_users', null, {}, async () => {
                assertAdmin(authCtx);
                const [users, perms] = await Promise.all([
                    User.find({}).select('-passwordHash -authTokenHash -otpCode').sort({ createdAt: -1 }).lean(),
                    Permission.find({}).lean(),
                ]);
                const permMap = new Map(perms.map((p) => [String(p.userId), p.pages || []]));
                return okJson({
                    count: users.length,
                    users: users.map((u) => ({
                        ...u,
                        id: String(u._id),
                        pages: u.role === 'admin' ? Permission.defaultsForRole('admin') : permMap.get(String(u._id)) || [],
                    })),
                });
            })
    );

    server.tool(
        'admin_update_user_permissions',
        '[ADMIN ONLY] Grant or revoke page permissions for a specific Zenvora user.',
        {
            userId: z.string().min(1),
            pages: z.array(z.string()),
            confirm: z.boolean().describe('Must be true to modify user permissions'),
        },
        async ({ userId, pages, confirm }) =>
            withTool(authCtx, 'admin_update_user_permissions', null, { userId, pages }, async () => {
                assertAdmin(authCtx);
                assertDestructiveAllowed(authCtx, confirm, 'admin_update_user_permissions');
                const doc = await Permission.findOneAndUpdate(
                    { userId },
                    { $set: { pages } },
                    { upsert: true, new: true }
                ).lean();
                return okJson({ userId, pages: doc.pages });
            })
    );

    server.tool(
        'admin_security_overview',
        '[ADMIN ONLY] Inspect recent security alerts, blocked IPs, audit logs, and live gateway logs.',
        {
            limit: z.number().int().min(1).max(100).optional(),
        },
        async ({ limit = 30 }) =>
            withTool(authCtx, 'admin_security_overview', null, { limit }, async () => {
                assertAdmin(authCtx);
                const [blockedIps, auditLogs] = await Promise.all([
                    BlockedIp.find({}).sort({ createdAt: -1 }).limit(limit).lean(),
                    UserAuditLog.find({}).sort({ createdAt: -1 }).limit(limit).lean(),
                ]);
                const liveLogs = typeof liveLogBus.getRecent === 'function' ? liveLogBus.getRecent(limit) : [];
                return okJson({ blockedIps, auditLogs, liveLogs });
            })
    );

    server.tool(
        'admin_codebase_read',
        '[ADMIN ONLY] Read a Zenvora source/config/doc file inside the workspace (secrets like .env are excluded) so the AI understands Zenvora code end-to-end.',
        {
            relativePath: z.string().min(1),
            startLine: z.number().int().min(1).optional(),
            endLine: z.number().int().min(1).optional(),
        },
        async ({ relativePath, startLine = 1, endLine = 200 }) =>
            withTool(authCtx, 'admin_codebase_read', null, { relativePath }, async () => {
                assertAdmin(authCtx);
                const cleanRel = String(relativePath).replace(/^\/+/, '');
                if (cleanRel === '.env' || cleanRel.startsWith('.env.') || cleanRel.includes('..')) {
                    throw Object.assign(new Error('Access to .env or parent traversal is blocked.'), { status: 403 });
                }
                const full = path.resolve(WORKSPACE_ROOT, cleanRel);
                if (!full.startsWith(WORKSPACE_ROOT)) {
                    throw Object.assign(new Error('Path outside workspace.'), { status: 403 });
                }
                const text = fs.readFileSync(full, 'utf8');
                const lines = text.split('\n');
                const slice = lines.slice(Math.max(0, startLine - 1), Math.min(lines.length, endLine));
                return okJson({
                    relativePath: cleanRel,
                    totalLines: lines.length,
                    startLine,
                    endLine: startLine + slice.length - 1,
                    content: slice.join('\n'),
                });
            })
    );

    // ------------------------------------------------------------------
    // 8. MCP Resources
    // ------------------------------------------------------------------
    server.resource('zenvora-devices', 'zenvora://devices', async (uri) => {
        assertMcpPage(authCtx, 'devices', 'read:devices');
        const query =
            authCtx.isAdmin || userHasPage(authCtx.pages, 'devices.any')
                ? {}
                : { userId: authCtx.userId };
        const docs = await Device.find(query).lean();
        return {
            contents: [
                {
                    uri: uri.href,
                    mimeType: 'application/json',
                    text: JSON.stringify(
                        docs.map((d) => ({
                            deviceId: d.deviceId,
                            hostname: d.hostname,
                            platform: d.platform,
                            agentVersion: d.agentVersion || '1.1',
                            online: isDeviceOnline(d.deviceId),
                        })),
                        null,
                        2
                    ),
                },
            ],
        };
    });

    server.resource('zenvora-architecture', 'zenvora://architecture', async (uri) => {
        assertAdmin(authCtx);
        const archPath = path.join(WORKSPACE_ROOT, 'SYSTEM_ARCHITECTURE_AND_FLOW.md');
        const planPath = path.join(WORKSPACE_ROOT, 'ZENVORA_MCP_PLAN.md');
        const content = [
            fs.existsSync(planPath) ? fs.readFileSync(planPath, 'utf8') : '',
            fs.existsSync(archPath) ? fs.readFileSync(archPath, 'utf8').slice(0, 12000) : '',
        ]
            .filter(Boolean)
            .join('\n\n---\n\n');
        return {
            contents: [{ uri: uri.href, mimeType: 'text/markdown', text: content }],
        };
    });

    server.resource('zenvora-devices-online', 'zenvora://devices/online', async (uri) => {
        assertMcpPage(authCtx, 'devices', 'read:devices');
        const query =
            authCtx.isAdmin || userHasPage(authCtx.pages, 'devices.any')
                ? {}
                : { userId: authCtx.userId };
        const docs = await Device.find(query).lean();
        const online = docs.filter((d) => isDeviceOnline(d.deviceId)).map((d) => ({
            deviceId: d.deviceId,
            hostname: d.hostname,
            platform: d.platform,
            status: 'online',
        }));
        return {
            contents: [{ uri: uri.href, mimeType: 'application/json', text: JSON.stringify({ onlineCount: online.length, devices: online }, null, 2) }],
        };
    });

    server.resource('zenvora-system-overview', 'zenvora://system/overview', async (uri) => {
        assertMcpPage(authCtx, 'devices', 'read:devices');
        const query =
            authCtx.isAdmin || userHasPage(authCtx.pages, 'devices.any')
                ? {}
                : { userId: authCtx.userId };
        const docs = await Device.find(query).lean();
        const onlineCount = docs.filter((d) => isDeviceOnline(d.deviceId)).length;
        return {
            contents: [{ uri: uri.href, mimeType: 'application/json', text: JSON.stringify({ totalDevices: docs.length, onlineAgents: onlineCount, engine: 'zenvora-node' }, null, 2) }],
        };
    });

    registerAdvancedMcpTools(server, authCtx, withTool);

    return server;
}

module.exports = {
    createZenvoraMcpServer,
};
