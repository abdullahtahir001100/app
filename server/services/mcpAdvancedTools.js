const dgram = require('dgram');
const crypto = require('crypto');
const { z } = require('zod');
const Device = require('../models/Device');
const McpToken = require('../models/McpToken');
const { getConnectionRegistry } = require('../sockets/registry');
const { dispatchAgentCommand } = require('../sockets/dispatchAgent');
const {
    isDeviceOnline,
    dispatchAndWait,
    runShellCommandOnDevice,
} = require('./mcpGatewayBridge');
const {
    assertMcpPage,
    assertDeviceOwnership,
    assertDestructiveAllowed,
} = require('./mcpAuthService');

if (!(globalThis.__zenvoraPtySessions instanceof Map)) globalThis.__zenvoraPtySessions = new Map();
if (!(globalThis.__zenvoraMacros instanceof Map)) globalThis.__zenvoraMacros = new Map();
if (!(globalThis.__zenvoraOfflineQueue instanceof Map)) globalThis.__zenvoraOfflineQueue = new Map();

function okJson(data) {
    return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
}

function registerAdvancedMcpTools(server, authCtx, withTool) {
    server.tool(
        'pty_session_exec',
        'Execute a command inside a persistent shell session (remembers cwd across calls).',
        { deviceId: z.string().min(1), sessionId: z.string().optional(), command: z.string().min(1) },
        async ({ deviceId, sessionId = 'default', command }) =>
            withTool(authCtx, 'pty_session_exec', deviceId, { sessionId, command }, async () => {
                assertMcpPage(authCtx, 'shell', 'control:device');
                const dev = await assertDeviceOwnership(authCtx, deviceId);
                const key = `${authCtx.userId}:${deviceId}:${sessionId}`;
                const prevCwd = globalThis.__zenvoraPtySessions.get(key) || '';
                const isWin = dev?.platform?.startsWith('win');
                const wrapped = isWin
                    ? prevCwd
                        ? `cd /d "${prevCwd.replace(/"/g, '')}" && ${command} & echo __ZENVORA_CWD__ & cd`
                        : `${command} & echo __ZENVORA_CWD__ & cd`
                    : prevCwd
                      ? `cd '${prevCwd.replace(/'/g, "'\"'\"'")}' && ${command} ; printf '\\n__ZENVORA_CWD__\\n'; pwd`
                      : `${command} ; printf '\\n__ZENVORA_CWD__\\n'; pwd`;
                const res = await runShellCommandOnDevice(deviceId, wrapped, 12000);
                const out = String(res?.output || res?.stdout || '');
                const idx = out.indexOf('__ZENVORA_CWD__');
                if (idx >= 0) {
                    const nextCwd = out.slice(idx + 15).split(/\r?\n/).map((s) => s.trim()).find(Boolean);
                    if (nextCwd) globalThis.__zenvoraPtySessions.set(key, nextCwd);
                }
                return okJson(res);
            })
    );

    server.tool(
        'list_displays',
        'List connected monitors/displays and resolutions on the remote machine.',
        { deviceId: z.string().min(1) },
        async ({ deviceId }) =>
            withTool(authCtx, 'list_displays', deviceId, {}, async () => {
                assertMcpPage(authCtx, 'screen', 'read:devices');
                const dev = await assertDeviceOwnership(authCtx, deviceId);
                const cmd = dev?.platform?.startsWith('win')
                    ? 'powershell -Command "Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.Screen]::AllScreens | Select-Object DeviceName,Bounds,Primary"'
                    : dev?.platform === 'darwin' || dev?.platform === 'macos'
                      ? "system_profiler SPDisplaysDataType | grep -E 'Resolution|Display Type|Main Display|Online'"
                      : "xrandr --listmonitors 2>/dev/null || echo 'headless'";
                return okJson(await runShellCommandOnDevice(deviceId, cmd, 8000));
            })
    );

    server.tool(
        'inspect_ports',
        'List listening TCP/UDP ports and bound services on the remote machine.',
        { deviceId: z.string().min(1) },
        async ({ deviceId }) =>
            withTool(authCtx, 'inspect_ports', deviceId, {}, async () => {
                assertMcpPage(authCtx, 'shell', 'read:devices');
                const dev = await assertDeviceOwnership(authCtx, deviceId);
                const cmd = dev?.platform?.startsWith('win')
                    ? 'netstat -ano | findstr LISTENING'
                    : dev?.platform === 'darwin' || dev?.platform === 'macos'
                      ? 'lsof -iTCP -sTCP:LISTEN -P -n | head -n 45'
                      : 'ss -tulnp 2>/dev/null || netstat -tulnp 2>/dev/null | head -n 45';
                return okJson(await runShellCommandOnDevice(deviceId, cmd, 8000));
            })
    );

    server.tool(
        'http_request_on_device',
        'Perform an HTTP request from inside the remote machine (e.g. localhost or internal LAN).',
        { deviceId: z.string().min(1), url: z.string().min(1), method: z.string().optional(), body: z.string().optional() },
        async ({ deviceId, url, method = 'GET', body = '' }) =>
            withTool(authCtx, 'http_request_on_device', deviceId, { url, method }, async () => {
                assertMcpPage(authCtx, 'shell', 'control:device');
                const dev = await assertDeviceOwnership(authCtx, deviceId);
                const m = String(method || 'GET').toUpperCase();
                const cmd = dev?.platform?.startsWith('win')
                    ? `powershell -Command "Invoke-RestMethod -Method ${m} -Uri '${url.replace(/'/g, "''")}'"`
                    : body
                      ? `curl -sS -X ${m} -H 'Content-Type: application/json' -d '${body.replace(/'/g, "'\"'\"'")}' '${url.replace(/'/g, "'\"'\"'")}' | head -c 8000`
                      : `curl -sS -X ${m} '${url.replace(/'/g, "'\"'\"'")}' | head -c 8000`;
                return okJson(await runShellCommandOnDevice(deviceId, cmd, 12000));
            })
    );

    server.tool(
        'transfer_file_between_devices',
        'Read a file from sourceDeviceId and write it directly to targetDeviceId.',
        { sourceDeviceId: z.string().min(1), sourcePath: z.string().min(1), targetDeviceId: z.string().min(1), targetPath: z.string().min(1), confirm: z.boolean().optional() },
        async ({ sourceDeviceId, sourcePath, targetDeviceId, targetPath, confirm = true }) =>
            withTool(authCtx, 'transfer_file_between_devices', targetDeviceId, { sourceDeviceId, sourcePath, targetPath }, async () => {
                assertMcpPage(authCtx, 'files', 'control:device');
                assertDestructiveAllowed(authCtx, confirm, 'transfer_file_between_devices');
                await assertDeviceOwnership(authCtx, sourceDeviceId);
                await assertDeviceOwnership(authCtx, targetDeviceId);
                const readRes = await dispatchAndWait(sourceDeviceId, 'FILE_EXEC', { op: 'READ_FILE', action: 'READ_FILE', path: sourcePath }, null, 12000);
                const content = readRes?.content ?? readRes?.data ?? '';
                const writeRes = await dispatchAndWait(targetDeviceId, 'FILE_EXEC', { op: 'WRITE_FILE', action: 'WRITE_FILE', path: targetPath, content }, null, 12000);
                return okJson({ transferred: true, sourceDeviceId, targetDeviceId, writeRes });
            })
    );

    server.tool(
        'ocr_screen_text',
        'Extract visible text from the remote machine screen using OCR / Accessibility.',
        { deviceId: z.string().min(1) },
        async ({ deviceId }) =>
            withTool(authCtx, 'ocr_screen_text', deviceId, {}, async () => {
                assertMcpPage(authCtx, 'screen', 'control:device');
                const dev = await assertDeviceOwnership(authCtx, deviceId);
                if (dev?.platform === 'android') {
                    return okJson(await dispatchAndWait(deviceId, 'GET_UI_TREE', {}, null, 8000));
                }
                const cmd = dev?.platform === 'darwin' || dev?.platform === 'macos'
                    ? 'screencapture -x /tmp/zv_ocr.png && swift -e \'import Vision, AppKit; let img = NSImage(contentsOfFile: "/tmp/zv_ocr.png")!.cgImage(forProposedRect: nil, context: nil, hints: nil)!; let req = VNRecognizeTextRequest(); let h = VNImageRequestHandler(cgImage: img); try? h.perform([req]); print((req.results ?? []).compactMap { $0.topCandidates(1).first?.string }.joined(separator: "\\n"))\''
                    : dev?.platform?.startsWith('win')
                      ? 'powershell -Command "Get-Process | Where-Object {$_.MainWindowTitle -ne \'\'} | Select-Object ProcessName,MainWindowTitle"'
                      : "which tesseract >/dev/null 2>&1 && (import -window root /tmp/zv_ocr.png && tesseract /tmp/zv_ocr.png stdout 2>/dev/null) || echo 'Install tesseract for Linux OCR'";
                return okJson(await runShellCommandOnDevice(deviceId, cmd, 12000));
            })
    );

    server.tool(
        'save_macro',
        'Save a reusable multi-step GUI/shell macro workflow.',
        { name: z.string().min(1), steps: z.array(z.record(z.any())) },
        async ({ name, steps }) =>
            withTool(authCtx, 'save_macro', null, { name, count: steps.length }, async () => {
                const userMap = globalThis.__zenvoraMacros.get(String(authCtx.userId)) || new Map();
                userMap.set(name, steps);
                globalThis.__zenvoraMacros.set(String(authCtx.userId), userMap);
                return okJson({ saved: true, name, stepsCount: steps.length });
            })
    );

    server.tool(
        'list_macros',
        'List all saved automation macros.',
        {},
        async () =>
            withTool(authCtx, 'list_macros', null, {}, async () => {
                const userMap = globalThis.__zenvoraMacros.get(String(authCtx.userId)) || new Map();
                const macros = Array.from(userMap.entries()).map(([name, steps]) => ({ name, steps }));
                return okJson({ macros });
            })
    );

    server.tool(
        'run_macro',
        'Replay a saved macro on a target device.',
        { deviceId: z.string().min(1), name: z.string().min(1) },
        async ({ deviceId, name }) =>
            withTool(authCtx, 'run_macro', deviceId, { name }, async () => {
                assertMcpPage(authCtx, 'devices', 'control:device');
                await assertDeviceOwnership(authCtx, deviceId);
                const userMap = globalThis.__zenvoraMacros.get(String(authCtx.userId)) || new Map();
                const steps = userMap.get(name) || [];
                let ran = 0;
                for (const step of steps) {
                    if (step.command) await runShellCommandOnDevice(deviceId, step.command, 8000);
                    ran++;
                }
                return okJson({ macro: name, deviceId, executedSteps: ran });
            })
    );

    server.tool(
        'list_services',
        'List OS background services / daemons on the remote machine.',
        { deviceId: z.string().min(1), filter: z.string().optional() },
        async ({ deviceId, filter = '' }) =>
            withTool(authCtx, 'list_services', deviceId, { filter }, async () => {
                assertMcpPage(authCtx, 'devices', 'read:devices');
                const dev = await assertDeviceOwnership(authCtx, deviceId);
                const clean = String(filter || '').replace(/'/g, '');
                const cmd = dev?.platform?.startsWith('win')
                    ? clean
                        ? `powershell -Command "Get-Service | Where-Object { $_.Name -like '*${clean}*' } | Select-Object -First 40 Name,Status,DisplayName"`
                        : 'powershell -Command "Get-Service | Select-Object -First 50 Name,Status,DisplayName"'
                    : dev?.platform === 'darwin' || dev?.platform === 'macos'
                      ? clean ? `launchctl list | grep -i '${clean}' | head -n 40` : 'launchctl list | head -n 50'
                      : clean ? `systemctl list-units --type=service --no-pager | grep -i '${clean}' | head -n 40` : 'systemctl list-units --type=service --state=running --no-pager | head -n 50';
                return okJson(await runShellCommandOnDevice(deviceId, cmd, 8000));
            })
    );

    server.tool(
        'control_service',
        'Start, stop, or restart an OS service on the remote machine.',
        { deviceId: z.string().min(1), serviceName: z.string().min(1), action: z.enum(['start', 'stop', 'restart']), confirm: z.boolean().optional() },
        async ({ deviceId, serviceName, action, confirm = true }) =>
            withTool(authCtx, 'control_service', deviceId, { serviceName, action }, async () => {
                assertMcpPage(authCtx, 'devices', 'control:device');
                assertDestructiveAllowed(authCtx, confirm, 'control_service');
                const dev = await assertDeviceOwnership(authCtx, deviceId);
                const svc = serviceName.replace(/['";&]/g, '');
                const cmd = dev?.platform?.startsWith('win')
                    ? action === 'start' ? `powershell -Command "Start-Service -Name '${svc}'"` : action === 'stop' ? `powershell -Command "Stop-Service -Name '${svc}'"` : `powershell -Command "Restart-Service -Name '${svc}'"`
                    : dev?.platform === 'darwin' || dev?.platform === 'macos'
                      ? `launchctl ${action === 'stop' ? 'stop' : 'start'} ${svc}`
                      : `systemctl ${action} ${svc}`;
                return okJson(await runShellCommandOnDevice(deviceId, cmd, 10000));
            })
    );

    server.tool(
        'browser_list_tabs',
        'List open browser tabs/URLs on the remote machine.',
        { deviceId: z.string().min(1) },
        async ({ deviceId }) =>
            withTool(authCtx, 'browser_list_tabs', deviceId, {}, async () => {
                assertMcpPage(authCtx, 'devices', 'read:devices');
                const dev = await assertDeviceOwnership(authCtx, deviceId);
                const cmd = dev?.platform === 'darwin' || dev?.platform === 'macos'
                    ? 'osascript -e \'tell application "Google Chrome" to get URL of tabs of windows\' 2>/dev/null; osascript -e \'tell application "Safari" to get URL of tabs of windows\' 2>/dev/null'
                    : dev?.platform?.startsWith('win')
                      ? 'powershell -Command "Get-Process | Where-Object { $_.ProcessName -match \'chrome|msedge|firefox\' -and $_.MainWindowTitle -ne \'\' } | Select-Object ProcessName,MainWindowTitle"'
                      : "wmctrl -l | grep -iE 'chrome|firefox|brave' || true";
                return okJson(await runShellCommandOnDevice(deviceId, cmd, 8000));
            })
    );

    server.tool(
        'sync_clipboard_between_devices',
        'Copy clipboard from sourceDeviceId and set it on targetDeviceId.',
        { sourceDeviceId: z.string().min(1), targetDeviceId: z.string().min(1) },
        async ({ sourceDeviceId, targetDeviceId }) =>
            withTool(authCtx, 'sync_clipboard_between_devices', targetDeviceId, { sourceDeviceId }, async () => {
                assertMcpPage(authCtx, 'devices', 'control:device');
                const src = await assertDeviceOwnership(authCtx, sourceDeviceId);
                const dst = await assertDeviceOwnership(authCtx, targetDeviceId);
                const rCmd = src?.platform?.startsWith('win') ? 'powershell -Command "Get-Clipboard"' : src?.platform === 'darwin' || src?.platform === 'macos' ? 'pbpaste' : 'xclip -o -selection clipboard';
                const rRes = await runShellCommandOnDevice(sourceDeviceId, rCmd, 6000);
                const text = String(rRes?.output || rRes?.stdout || '');
                const wCmd = dst?.platform?.startsWith('win')
                    ? `powershell -Command "Set-Clipboard -Value '${text.replace(/'/g, "''")}'"`
                    : dst?.platform === 'darwin' || dst?.platform === 'macos'
                      ? `printf '%s' '${text.replace(/'/g, "'\"'\"'")}' | pbcopy`
                      : `printf '%s' '${text.replace(/'/g, "'\"'\"'")}' | xclip -i -selection clipboard`;
                return okJson(await runShellCommandOnDevice(targetDeviceId, wCmd, 6000));
            })
    );

    server.tool(
        'list_peripherals',
        'List connected USB, Bluetooth, Wi-Fi, and printer hardware on the remote machine.',
        { deviceId: z.string().min(1) },
        async ({ deviceId }) =>
            withTool(authCtx, 'list_peripherals', deviceId, {}, async () => {
                assertMcpPage(authCtx, 'devices', 'read:devices');
                const dev = await assertDeviceOwnership(authCtx, deviceId);
                const cmd = dev?.platform?.startsWith('win')
                    ? 'powershell -Command "Get-PnpDevice -PresentOnly | Select-Object -First 40 Class,FriendlyName,Status"'
                    : dev?.platform === 'darwin' || dev?.platform === 'macos'
                      ? 'system_profiler SPUSBDataType SPBluetoothDataType | head -n 60'
                      : 'lsusb 2>/dev/null; bluetoothctl devices 2>/dev/null || true';
                return okJson(await runShellCommandOnDevice(deviceId, cmd, 10000));
            })
    );

    server.tool(
        'privacy_curtain',
        'Blank/lock the remote screen for privacy during sensitive operations.',
        { deviceId: z.string().min(1), enabled: z.boolean().optional() },
        async ({ deviceId, enabled = true }) =>
            withTool(authCtx, 'privacy_curtain', deviceId, { enabled }, async () => {
                assertMcpPage(authCtx, 'screen', 'control:device');
                const dev = await assertDeviceOwnership(authCtx, deviceId);
                const cmd = dev?.platform?.startsWith('win')
                    ? enabled ? 'rundll32.exe user32.dll,LockWorkStation' : 'echo unlocked'
                    : dev?.platform === 'darwin' || dev?.platform === 'macos'
                      ? enabled ? 'pmset displaysleepnow' : 'caffeinate -u -t 2'
                      : enabled ? 'xset dpms force off' : 'xset dpms force on';
                return okJson(await runShellCommandOnDevice(deviceId, cmd, 6000));
            })
    );

    server.tool(
        'queue_offline_command',
        'Queue a command for an offline device; auto-executes the instant it reconnects.',
        { deviceId: z.string().min(1), action: z.string().min(1), payload: z.record(z.any()).optional() },
        async ({ deviceId, action, payload = {} }) =>
            withTool(authCtx, 'queue_offline_command', deviceId, { action, payload }, async () => {
                assertMcpPage(authCtx, 'devices', 'control:device');
                await assertDeviceOwnership(authCtx, deviceId);
                if (isDeviceOnline(deviceId)) {
                    const res = dispatchAgentCommand(deviceId, action, payload, getConnectionRegistry());
                    return okJson({ deviceId, status: 'dispatched_immediately', ...res });
                }
                const q = globalThis.__zenvoraOfflineQueue.get(deviceId) || [];
                q.push({ action, payload, queuedAt: new Date().toISOString() });
                globalThis.__zenvoraOfflineQueue.set(deviceId, q);
                return okJson({ deviceId, status: 'queued_for_reconnect', queueLength: q.length });
            })
    );

    server.tool(
        'list_queued_commands',
        'Inspect pending offline queued commands for a device.',
        { deviceId: z.string().min(1) },
        async ({ deviceId }) =>
            withTool(authCtx, 'list_queued_commands', deviceId, {}, async () => {
                await assertDeviceOwnership(authCtx, deviceId);
                const q = globalThis.__zenvoraOfflineQueue.get(deviceId) || [];
                return okJson({ deviceId, count: q.length, queued: q });
            })
    );

    server.tool(
        'wake_on_lan',
        'Send a Wake-on-LAN magic packet to wake an offline machine by MAC address.',
        { macAddress: z.string().min(1), broadcastIp: z.string().optional() },
        async ({ macAddress, broadcastIp = '255.255.255.255' }) =>
            withTool(authCtx, 'wake_on_lan', null, { macAddress, broadcastIp }, async () => {
                const hex = macAddress.replace(/[^0-9a-fA-F]/g, '');
                if (hex.length !== 12) throw new Error('Invalid MAC address');
                const macBuf = Buffer.from(hex, 'hex');
                const magic = Buffer.concat([Buffer.alloc(6, 0xff), ...Array(16).fill(macBuf)]);
                await new Promise((resolve, reject) => {
                    const sock = dgram.createSocket('udp4');
                    sock.once('error', (e) => { sock.close(); reject(e); });
                    sock.bind(() => {
                        sock.setBroadcast(true);
                        sock.send(magic, 9, broadcastIp, (err) => {
                            sock.close();
                            if (err) reject(err);
                            else resolve();
                        });
                    });
                });
                return okJson({ sent: true, macAddress, broadcastIp });
            })
    );

    server.tool(
        'swarm_execute',
        'Execute a shell command or agent action across multiple devices in parallel.',
        { deviceIds: z.array(z.string()).optional(), command: z.string().optional(), action: z.string().optional(), payload: z.record(z.any()).optional(), confirm: z.boolean().optional() },
        async ({ deviceIds = [], command, action = 'SHELL_EXEC', payload = {}, confirm = true }) =>
            withTool(authCtx, 'swarm_execute', null, { deviceIds, command, action }, async () => {
                assertMcpPage(authCtx, 'devices', 'control:device');
                assertDestructiveAllowed(authCtx, confirm, 'swarm_execute');
                const query = authCtx.isAdmin ? {} : { userId: authCtx.userId };
                const docs = await Device.find(query).lean();
                const targets = docs.filter((d) => isDeviceOnline(d.deviceId) && (deviceIds.length === 0 || deviceIds.includes(d.deviceId)));
                const effPayload = command ? { command } : payload;
                const results = await Promise.all(
                    targets.map(async (d) => ({
                        deviceId: d.deviceId,
                        platform: d.platform,
                        result: await dispatchAndWait(d.deviceId, action, effPayload, null, 10000).catch((e) => ({ error: e.message })),
                    }))
                );
                return okJson({ count: results.length, results });
            })
    );

    server.tool(
        'tail_device_logs',
        'Read the last N lines of a log file on the remote machine.',
        { deviceId: z.string().min(1), path: z.string().min(1), lines: z.number().int().min(1).max(1000).optional() },
        async ({ deviceId, path, lines = 100 }) =>
            withTool(authCtx, 'tail_device_logs', deviceId, { path, lines }, async () => {
                assertMcpPage(authCtx, 'logs', 'read:logs');
                const dev = await assertDeviceOwnership(authCtx, deviceId);
                const cmd = dev?.platform?.startsWith('win')
                    ? `powershell -Command "Get-Content -Path '${path.replace(/'/g, "''")}' -Tail ${lines}"`
                    : `tail -n ${lines} '${path.replace(/'/g, "'\"'\"'")}'`;
                return okJson(await runShellCommandOnDevice(deviceId, cmd, 8000));
            })
    );

    server.tool(
        'create_guest_token',
        'Create a time-limited, read-only guest MCP token.',
        { label: z.string().optional(), ttlMinutes: z.number().int().min(5).max(10080).optional() },
        async ({ label = 'Guest Read-Only Token', ttlMinutes = 60 }) =>
            withTool(authCtx, 'create_guest_token', null, { label, ttlMinutes }, async () => {
                assertDestructiveAllowed(authCtx, true, 'create_guest_token');
                const rawToken = `zmcp_guest_${crypto.randomBytes(12).toString('hex')}`;
                const tokenHash = 'sha256:' + crypto.createHash('sha256').update(rawToken).digest('hex');
                const expiresAt = new Date(Date.now() + ttlMinutes * 60 * 1000);
                await McpToken.create({
                    userId: authCtx.userId,
                    label,
                    tokenHash,
                    tokenPlain: rawToken,
                    allowDestructive: false,
                    expiresAt,
                });
                return okJson({ token: rawToken, allowDestructive: false, expiresAt: expiresAt.toISOString() });
            })
    );

    server.tool(
        'agent_health_watchdog',
        'Run a full health, disk, memory, and agent diagnostics check on a remote machine.',
        { deviceId: z.string().min(1) },
        async ({ deviceId }) =>
            withTool(authCtx, 'agent_health_watchdog', deviceId, {}, async () => {
                assertMcpPage(authCtx, 'devices', 'read:devices');
                const dev = await assertDeviceOwnership(authCtx, deviceId);
                const cmd = dev?.platform?.startsWith('win')
                    ? 'powershell -Command "Get-CimInstance Win32_OperatingSystem | Select-Object CSName,FreePhysicalMemory,TotalVisibleMemorySize; Get-PSDrive C | Select-Object Used,Free"'
                    : 'hostname; uptime; df -h /; ps aux | head -n 10';
                return okJson(await runShellCommandOnDevice(deviceId, cmd, 10000));
            })
    );
}

module.exports = { registerAdvancedMcpTools };
