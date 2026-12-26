const express = require('express');
const router = express.Router();
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const { authenticateMcpToken } = require('../services/mcpAuthService');
const { createZenvoraMcpServer } = require('../services/mcpServerFactory');

async function handleMcpRequest(req, res) {
    try {
        const rawToken =
            req.headers.authorization ||
            req.headers['x-mcp-token'] ||
            req.query?.token ||
            '';
        const authCtx = await authenticateMcpToken(rawToken);
        authCtx.transport = 'http';
        const server = createZenvoraMcpServer(authCtx);
        const transport = new StreamableHTTPServerTransport({
            sessionIdGenerator: undefined,
        });

        res.on('close', () => {
            void transport.close().catch(() => {});
            void server.close().catch(() => {});
        });

        await server.connect(transport);
        await transport.handleRequest(req, res, req.body);
    } catch (err) {
        const status = err?.status || 500;
        if (!res.headersSent) {
            res.status(status).json({
                jsonrpc: '2.0',
                error: {
                    code: status === 401 ? -32001 : status === 403 ? -32003 : -32603,
                    message: err?.message || 'MCP request failed',
                },
                id: null,
            });
        }
    }
}

router.post('/', handleMcpRequest);
router.get('/', handleMcpRequest);
router.delete('/', handleMcpRequest);

router.get('/media/:clipId', async (req, res) => {
    try {
        const fs = require('fs');
        const { authenticateMcpBearer } = require('../services/mcpAuthService');
        const { getMediaClip, deleteMediaClip } = require('../services/mcpMediaRecorder');

        const clip = getMediaClip(req.params.clipId);
        if (!clip || !fs.existsSync(clip.filePath)) {
            return res.status(404).json({ success: false, message: 'Clip not found or expired.' });
        }

        const dt = String(req.query.dt || '').trim();
        let authorized = Boolean(dt && clip.downloadToken && dt === clip.downloadToken);

        if (!authorized) {
            const bearer = req.headers.authorization || (req.query.token ? `Bearer ${req.query.token}` : '');
            if (bearer && bearer.startsWith('Bearer zv_mcp_')) {
                const auth = await authenticateMcpBearer(bearer);
                if (auth) {
                    const userId = String(auth.userId);
                    authorized = auth.role === 'admin' || !clip.userId || clip.userId === userId;
                }
            }
        }
        if (!authorized) {
            return res.status(401).json({ success: false, message: 'Unauthorized.' });
        }

        res.setHeader('Content-Type', clip.mimeType || 'video/mp4');
        res.setHeader('Content-Length', clip.bytes);
        res.setHeader(
            'Content-Disposition',
            `attachment; filename="${clip.clipId}.${clip.mimeType === 'video/mp4' ? 'mp4' : 'mjpeg'}"`
        );

        const stream = fs.createReadStream(clip.filePath);
        stream.on('error', () => {
            if (!res.headersSent) res.status(500).end();
        });
        res.on('finish', () => {
            if (String(req.query.consume || '') === '1') {
                deleteMediaClip(clip.clipId);
            }
        });
        stream.pipe(res);
    } catch (err) {
        return res.status(500).json({ success: false, message: err.message });
    }
});

module.exports = router;
