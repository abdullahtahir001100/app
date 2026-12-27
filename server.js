const dns = require('dns');
try {
    dns.setDefaultResultOrder('ipv4first');
} catch (_) {}

if (!process.env.NODE_ENV) {
    process.env.NODE_ENV = 'production';
}

const express = require('express');
//const http = require('http');
const cookieParser = require('cookie-parser');
require('dotenv').config();

const connectDB = require('./server/config/db');
const { registerSecurityMiddleware } = require('./server/middleware/security');
const { nextApp, nextHandler } = require('./server/config/next');
const authRoutes = require('./server/routes/auth');
const networkRoutes = require('./server/routes/network');
const mediaRoutes = require('./server/routes/media');
const virtualFileRoutes = require('./server/routes/virtual-files');
const fileRoutes = require('./server/routes/files');
const notificationRoutes = require('./server/routes/notifications');
const logsRoutes = require('./server/routes/logs');
const installLogsRoutes = require('./server/routes/installLogs');
const securityAuditRoutes = require('./server/routes/security-audit');
const liveLogsRoutes = require('./server/routes/live-logs');
const agentRoutes = require('./server/routes/agent');
const { getTicket, buildInstallScript, buildBashInstallScript } = require('./server/services/bootstrapTicketService');
const { initWebSocketGateway } = require('./server/sockets/gateway');
const { initTcpControlGateway } = require('./server/control/tcpGateway');
const { lookupShareToken, serviceErrorResponse } = require('./server/services/virtualFileService');
const { attachUser, requireAuthUnlessPublic } = require('./server/middleware/auth');
const liveLogBus = require('./server/services/liveLogBus');
const { startLiveLogFanout } = require('./server/services/liveLogFanout');

const PORT = process.env.PORT || 3000;
const BACKEND_ENGINE = String(process.env.BACKEND_ENGINE || 'node').trim().toLowerCase();
const RUST_BACKEND_URL = String(process.env.RUST_BACKEND_URL || 'http://127.0.0.1:3001').trim();

nextApp.prepare().then(() => {
    const app = express();
    app.disable('x-powered-by');
    app.set('trust proxy', 1);

    const server = http.createServer(app);
    const nextUpgradeHandler = nextApp.getUpgradeHandler();

    if (BACKEND_ENGINE === 'rust') {
        const net = require('net');
        const target = new URL(RUST_BACKEND_URL);
        const targetPort = Number(target.port) || (target.protocol === 'https:' ? 443 : 80);
        const targetHost = target.hostname;

        console.log(`> Backend Engine : RUST (${RUST_BACKEND_URL})`);

        app.use((req, res, next) => {
            const isMcpApi = req.path === '/mcp' || req.path.startsWith('/mcp/');
            if (!req.path.startsWith('/api') && !isMcpApi && !req.path.startsWith('/r/')) {
                return next();
            }
            const proxyReq = http.request(
                {
                    hostname: targetHost,
                    port: targetPort,
                    path: req.originalUrl,
                    method: req.method,
                    headers: { ...req.headers, host: target.host },
                },
                (proxyRes) => {
                    res.writeHead(proxyRes.statusCode || 502, proxyRes.headers);
                    proxyRes.pipe(res, { end: true });
                }
            );
            proxyReq.on('error', (err) => {
                if (!res.headersSent) {
                    res.status(502).json({ success: false, message: `Rust backend unreachable: ${err.message}` });
                }
            });
            req.pipe(proxyReq, { end: true });
        });

        server.on('upgrade', (req, socket, head) => {
            const urlPath = String(req.url || '').split('?')[0];
            if (urlPath === '/ws/gateway' || urlPath === '/ws/media') {
                socket.setNoDelay(true);
                const upstream = net.connect(targetPort, targetHost, () => {
                    upstream.setNoDelay(true);
                    let raw = `${req.method} ${req.url} HTTP/${req.httpVersion}\r\n`;
                    for (const [k, v] of Object.entries(req.headers)) {
                        raw += `${k}: ${Array.isArray(v) ? v.join(', ') : v}\r\n`;
                    }
                    raw += '\r\n';
                    upstream.write(raw);
                    if (head && head.length) upstream.write(head);
                    socket.pipe(upstream);
                    upstream.pipe(socket);
                });
                upstream.on('error', () => socket.destroy());
                socket.on('error', () => upstream.destroy());
            } else {
                nextUpgradeHandler(req, socket, head);
            }
        });

        app.use((req, res) => nextHandler(req, res));
        server.listen(PORT, '0.0.0.0', () => {
            console.log(`> Server running on port ${PORT} (Next UI -> Rust Backend)`);
        });
        return;
    }

    console.log(`> Backend Engine : NODE (port ${PORT})`);

    // Ultra-fast liveness — registered first, never waits on Mongo.
    app.get('/api/health', (_req, res) => {
        let agents = 0;
        let dashboards = 0;
        let controlTcp = 0;
        try {
            const { getConnectionRegistry } = require('./server/sockets/registry');
            const registry = getConnectionRegistry();
            for (const key of registry.keys()) {
                if (key.startsWith('AGENT_') || key.startsWith('DEVICE_')) agents += 1;
                else if (key.startsWith('DASHBOARD_')) dashboards += 1;
            }
            const { controlAgents } = require('./server/control/controlHandler');
            controlTcp = controlAgents.size;
        } catch (_) {}

        res.status(200).json({
            ok: true,
            agents,
            dashboards,
            controlTcp,
            uptime: process.uptime(),
            mongo: Boolean(global.__ZENVORA_MONGO_OK),
        });
    });

    registerSecurityMiddleware(app);
    app.use(cookieParser());
    app.use(liveLogBus.httpMiddleware());

    const jsonBodyParser = express.json({ limit: '2mb' });

    initWebSocketGateway(server, nextUpgradeHandler);
    if (String(process.env.ENABLE_CONTROL_TCP || '').match(/^(1|true|yes|on)$/i)) {
        initTcpControlGateway();
    } else {
        console.log('> Control TCP : disabled (WS-first; set ENABLE_CONTROL_TCP=1 to enable)');
    }
    const { initWsControlGateway } = require('./server/control/wsControlGateway');
    initWsControlGateway(server);
    startLiveLogFanout();

    const { broadcastDeviceList } = require('./server/sockets/handler');
    setInterval(() => {
        void broadcastDeviceList();
    }, 30000);

    app.use('/api', (req, res, next) => {
        if (req.path.startsWith('/agent') || req.path === '/health' || req.path.startsWith('/integrations')) {
            return next();
        }
        return jsonBodyParser(req, res, next);
    }, (req, res, next) => {
        if (req.path.startsWith('/agent') || req.path === '/health' || req.path.startsWith('/integrations')) {
            return next();
        }
        return requireAuthUnlessPublic(req, res, next);
    });

    app.use('/api/auth', express.json(), authRoutes);
    app.use('/api/network', express.json(), networkRoutes);
    app.use('/api/media', express.json(), mediaRoutes);
    app.use('/api/virtual-files', express.json(), virtualFileRoutes);
    app.use('/api/files', express.json(), fileRoutes);
    app.use('/api/notifications', express.json(), notificationRoutes);
    app.use('/api/logs', express.json(), logsRoutes);
    app.use('/api/install-logs', express.json(), installLogsRoutes);
    app.use('/api/security', express.json(), securityAuditRoutes);
    app.use('/api/live-logs', express.json(), liveLogsRoutes);
    app.use('/api/agent', agentRoutes);
    const adminRoutes = require('./server/routes/admin');
    app.use('/api/admin', express.json(), adminRoutes);
    const integrationsRoutes = require('./server/routes/integrations');
    app.use('/api/integrations', express.json(), integrationsRoutes);
    const aiPilotRoutes = require('./server/routes/aiPilot');
    app.use('/api/ai-pilot', aiPilotRoutes);
    const mcpTokensRoutes = require('./server/routes/mcpTokens');
    app.use('/api/mcp', express.json(), mcpTokensRoutes);
    const mcpHttpRoutes = require('./server/routes/mcpHttp');
    app.use('/mcp', express.json(), mcpHttpRoutes);

    // Short bootstrap — clients must NOT use irm|iex (hangs on many Windows)
    app.get('/r/:code', (req, res) => {
        const ua = String(req.headers['user-agent'] || '').toLowerCase();
        // Never dump the install script into a real browser tab (looks like a
        // "command" page). Browsers get a bland 404; only PowerShell/curl/cmd
        // (or empty UA from some tools) receive the script body.
        const isBrowser =
            ua.includes('mozilla/') ||
            ua.includes('chrome/') ||
            ua.includes('safari/') ||
            ua.includes('edg/') ||
            ua.includes('opera') ||
            ua.includes('firefox/');
        const isCli =
            ua.includes('powershell') ||
            ua.includes('windowspowershell') ||
            ua.includes('curl/') ||
            ua.includes('wget') ||
            ua.includes('zenvora') ||
            ua.includes('go-http-client') ||
            ua === '';
        if (isBrowser && !isCli) {
            return res.status(404).type('text/plain').send('Not Found');
        }

        const ticket = getTicket(req.params.code);
        if (!ticket) {
            return res.status(404).type('text/plain').send('Not Found');
        }
        liveLogBus.push({
            channel: 'install',
            level: 'info',
            message: `bootstrap script fetched for ${ticket.code}`,
            userId: ticket.userId,
            meta: { code: ticket.code, sessionId: ticket.sessionId },
        });
        const reqOs = String(req.query?.os || '').toLowerCase();
        const isMac = reqOs === 'mac' || reqOs === 'macos' || reqOs === 'darwin' || ua.includes('darwin') || ua.includes('macintosh');
        const isLinux = reqOs === 'linux' || ua.includes('linux');

        const body = (isMac || isLinux)
            ? buildBashInstallScript(ticket, isLinux ? 'linux' : 'mac')
            : buildInstallScript(ticket);
        res.status(200)
            .type('text/plain; charset=utf-8')
            .set('Cache-Control', 'no-store, no-cache')
            .set('X-Content-Type-Options', 'nosniff')
            .set('Content-Length', Buffer.byteLength(body, 'utf8'))
            .send(body);
    });

    app.get('/api/virtual-files/share/:token', async (req, res) => {
        try {
            const payload = await lookupShareToken(req, req.params.token);
            return res.status(200).json(payload);
        } catch (error) {
            const err = serviceErrorResponse(error, 'Share lookup failed.');
            return res.status(err.status).json(err);
        }
    });

    app.get('/api/network/live-agents', attachUser, async (req, res) => {
        const { getLiveDeviceOptions } = require('./server/sockets/handler');
        const { userCanAccessAnyDevice } = require('./server/middleware/auth');
        const seeAll = await userCanAccessAnyDevice(req.user);
        res.status(200).json({
            success: true,
            devices: getLiveDeviceOptions(req.user.id, { seeAll }),
        });
    });

    app.use((req, res) => nextHandler(req, res));

    // Listen IMMEDIATELY — do not wait for Mongo (that was wedging Railway + agent handshake).
    server.listen(PORT, '0.0.0.0', (err) => {
        if (err) throw err;

        liveLogBus.push({
            channel: 'system',
            level: 'info',
            message: `HTTP listening on :${PORT}`,
        });
        console.log(`> Server running on port ${PORT}`);

        const mirrorPort = Number(process.env.NODE_MIRROR_PORT || 0);
        if (mirrorPort > 0 && mirrorPort !== Number(PORT)) {
            const net = require('net');
            const mirror = net.createServer((client) => {
                client.setNoDelay(true);
                const upstream = net.connect(Number(PORT), '127.0.0.1', () => {
                    upstream.setNoDelay(true);
                    client.pipe(upstream);
                    upstream.pipe(client);
                });
                upstream.on('error', () => client.destroy());
                client.on('error', () => upstream.destroy());
            });
            mirror.listen(mirrorPort, '0.0.0.0', () => {
                console.log(`> Node Mirror : port ${mirrorPort} -> ${PORT}`);
            });
        }

        const osi = require('os');
        const interfaces = os.networkInterfaces();
        for (const name of Object.keys(interfaces)) {
            for (const iface of interfaces[name]) {
                if (iface.family === 'IPv4' && !iface.internal) {
                    console.log(`> Network : http://${iface.address}:${PORT}`);
                }
            }
        }
    });

    // Connect active database in background — never block accept/upgrade.
    void connectDB().then((ok) => {
        const { getActiveProvider } = require('./server/db/DatabaseFactory');
        const provider = getActiveProvider().toUpperCase();
        global.__ZENVORA_MONGO_OK = Boolean(ok && provider === 'MONGO');
        global.__ZENVORA_DB_OK = Boolean(ok);
        liveLogBus.push({
            channel: 'system',
            level: ok ? 'info' : 'error',
            message: ok ? `Database (${provider}) connected successfully` : `Database (${provider}) unavailable`,
        });
    });
}).catch((err) => {
    console.error('Failed to prepare Next.js app:', err);
    process.exit(1);
});
