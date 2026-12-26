#!/usr/bin/env node
require('dotenv').config({ path: require('path').resolve(__dirname, '../.env') });

const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const { ensureMongooseConnected } = require('../server/db/mongoose');
const { authenticateMcpToken } = require('../server/services/mcpAuthService');
const { createZenvoraMcpServer } = require('../server/services/mcpServerFactory');

async function main() {
    const token = process.env.ZENVORA_MCP_TOKEN || process.argv[2] || '';
    if (!token) {
        console.error('ZENVORA_MCP_TOKEN env var (or argv[2]) is required.');
        process.exit(1);
    }

    await ensureMongooseConnected();
    const authCtx = await authenticateMcpToken(token);
    authCtx.transport = 'stdio';
    const server = createZenvoraMcpServer(authCtx);
    const transport = new StdioServerTransport();
    await server.connect(transport);
}

main().catch((err) => {
    console.error('[zenvora-mcp-stdio] fatal:', err?.message || err);
    process.exit(1);
});
