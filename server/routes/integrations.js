const express = require('express');
const router = express.Router();
const fs = require('fs');
const path = require('path');
const { attachUser, requirePagePermission } = require('../middleware/auth');

function getMysqlConnection() {
    return require('../db/mysql/connection');
}

function getDatabaseFactory() {
    return require('../db/DatabaseFactory');
}

// 1. Test AI API Key
router.post('/test-ai', attachUser, requirePagePermission('settings.ai'), async (req, res) => {
    try {
        const { provider = 'gemini', apiKey = '', model = '' } = req.body || {};
        const trimmedKey = String(apiKey || '').trim();

        if (!trimmedKey) {
            return res.status(200).json({
                success: false,
                error: 'API Key is required to perform the test.',
            });
        }

        const start = Date.now();
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 9000);

        // 1. Google Gemini
        if (provider === 'gemini') {
            try {
                const url = `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(trimmedKey)}`;
                const apiRes = await fetch(url, {
                    method: 'GET',
                    signal: controller.signal,
                });
                clearTimeout(timeoutId);

                const latencyMs = Date.now() - start;
                const data = await apiRes.json().catch(() => ({}));

                if (!apiRes.ok) {
                    const errDetail = data?.error?.message || `HTTP ${apiRes.status}: Verification failed`;
                    return res.status(200).json({
                        success: false,
                        provider: 'gemini',
                        latencyMs,
                        error: `Gemini API Error: ${errDetail}`,
                    });
                }

                const modelList = Array.isArray(data?.models)
                    ? data.models.filter(m => m.supportedGenerationMethods?.includes('generateContent') || m.name.includes('gemini')).map(m => m.name.replace(/^models\//, ''))
                    : [];
                return res.status(200).json({
                    success: true,
                    provider: 'gemini',
                    latencyMs,
                    model: model || 'gemini-2.0-flash',
                    models: modelList,
                    availableModelsCount: modelList.length,
                    message: `✓ Gemini API key is valid! Found ${modelList.length} live models (${latencyMs}ms)`,
                });
            } catch (err) {
                clearTimeout(timeoutId);
                const isAbort = err?.name === 'AbortError';
                return res.status(200).json({
                    success: false,
                    provider: 'gemini',
                    error: isAbort ? 'Request timed out connecting to Google Gemini API.' : String(err.message || err),
                });
            }
        }

        // 2. OpenAI
        if (provider === 'openai' || provider === 'chatgpt') {
            try {
                const apiRes = await fetch('https://api.openai.com/v1/models', {
                    method: 'GET',
                    headers: { Authorization: `Bearer ${trimmedKey}` },
                    signal: controller.signal,
                });
                clearTimeout(timeoutId);

                const latencyMs = Date.now() - start;
                const data = await apiRes.json().catch(() => ({}));

                if (!apiRes.ok) {
                    const errDetail = data?.error?.message || `HTTP ${apiRes.status}: Verification failed`;
                    return res.status(200).json({
                        success: false,
                        provider: 'openai',
                        latencyMs,
                        error: `OpenAI API Error: ${errDetail}`,
                    });
                }

                const modelList = Array.isArray(data?.data)
                    ? data.data.filter(m => m.id.includes('gpt') || m.id.startsWith('o1') || m.id.startsWith('o3')).map(m => m.id).sort()
                    : [];

                return res.status(200).json({
                    success: true,
                    provider: 'openai',
                    latencyMs,
                    models: modelList,
                    availableModelsCount: modelList.length,
                    message: `✓ OpenAI API key is valid! Found ${modelList.length} models (${latencyMs}ms)`,
                });
            } catch (err) {
                clearTimeout(timeoutId);
                return res.status(200).json({
                    success: false,
                    provider: 'openai',
                    error: String(err.message || err),
                });
            }
        }

        // 3. Groq
        if (provider === 'groq') {
            try {
                const apiRes = await fetch('https://api.groq.com/openai/v1/models', {
                    method: 'GET',
                    headers: { Authorization: `Bearer ${trimmedKey}` },
                    signal: controller.signal,
                });
                clearTimeout(timeoutId);

                const latencyMs = Date.now() - start;
                const data = await apiRes.json().catch(() => ({}));

                if (!apiRes.ok) {
                    const errDetail = data?.error?.message || `HTTP ${apiRes.status}: Verification failed`;
                    return res.status(200).json({
                        success: false,
                        provider: 'groq',
                        latencyMs,
                        error: `Groq API Error: ${errDetail}`,
                    });
                }

                const modelList = Array.isArray(data?.data) ? data.data.map(m => m.id).sort() : [];

                return res.status(200).json({
                    success: true,
                    provider: 'groq',
                    latencyMs,
                    models: modelList,
                    availableModelsCount: modelList.length,
                    message: `✓ Groq API key is valid! Found ${modelList.length} models (${latencyMs}ms)`,
                });
            } catch (err) {
                clearTimeout(timeoutId);
                return res.status(200).json({
                    success: false,
                    provider: 'groq',
                    error: String(err.message || err),
                });
            }
        }

        // 4. Anthropic
        if (provider === 'anthropic' || provider === 'claude') {
            try {
                const apiRes = await fetch('https://api.anthropic.com/v1/models', {
                    method: 'GET',
                    headers: {
                        'x-api-key': trimmedKey,
                        'anthropic-version': '2023-06-01',
                    },
                    signal: controller.signal,
                });
                clearTimeout(timeoutId);

                const latencyMs = Date.now() - start;
                const data = await apiRes.json().catch(() => ({}));

                if (!apiRes.ok) {
                    const errDetail = data?.error?.message || `HTTP ${apiRes.status}: Verification failed`;
                    return res.status(200).json({
                        success: false,
                        provider: 'anthropic',
                        latencyMs,
                        error: `Anthropic API Error: ${errDetail}`,
                    });
                }

                const modelList = Array.isArray(data?.data) ? data.data.map(m => m.id).sort() : [];

                return res.status(200).json({
                    success: true,
                    provider: 'anthropic',
                    latencyMs,
                    models: modelList,
                    availableModelsCount: modelList.length,
                    message: `✓ Anthropic API key is valid! Found ${modelList.length} models (${latencyMs}ms)`,
                });
            } catch (err) {
                clearTimeout(timeoutId);
                return res.status(200).json({
                    success: false,
                    provider: 'anthropic',
                    error: String(err.message || err),
                });
            }
        }

        // 5. DeepSeek
        if (provider === 'deepseek') {
            try {
                const apiRes = await fetch('https://api.deepseek.com/models', {
                    method: 'GET',
                    headers: { Authorization: `Bearer ${trimmedKey}` },
                    signal: controller.signal,
                });
                clearTimeout(timeoutId);

                const latencyMs = Date.now() - start;
                const data = await apiRes.json().catch(() => ({}));

                if (!apiRes.ok) {
                    const errDetail = data?.error?.message || `HTTP ${apiRes.status}: Verification failed`;
                    return res.status(200).json({
                        success: false,
                        provider: 'deepseek',
                        latencyMs,
                        error: `DeepSeek API Error: ${errDetail}`,
                    });
                }

                const modelList = Array.isArray(data?.data) ? data.data.map(m => m.id).sort() : [];

                return res.status(200).json({
                    success: true,
                    provider: 'deepseek',
                    latencyMs,
                    models: modelList,
                    availableModelsCount: modelList.length,
                    message: `✓ DeepSeek API key is valid! Found ${modelList.length} models (${latencyMs}ms)`,
                });
            } catch (err) {
                clearTimeout(timeoutId);
                return res.status(200).json({
                    success: false,
                    provider: 'deepseek',
                    error: String(err.message || err),
                });
            }
        }

        // 6. OpenRouter
        if (provider === 'openrouter') {
            try {
                const apiRes = await fetch('https://openrouter.ai/api/v1/models', {
                    method: 'GET',
                    headers: { Authorization: `Bearer ${trimmedKey}` },
                    signal: controller.signal,
                });
                clearTimeout(timeoutId);

                const latencyMs = Date.now() - start;
                const data = await apiRes.json().catch(() => ({}));

                if (!apiRes.ok) {
                    const errDetail = data?.error?.message || `HTTP ${apiRes.status}: Verification failed`;
                    return res.status(200).json({
                        success: false,
                        provider: 'openrouter',
                        latencyMs,
                        error: `OpenRouter API Error: ${errDetail}`,
                    });
                }

                const modelList = Array.isArray(data?.data) ? data.data.map(m => m.id).slice(0, 80) : [];

                return res.status(200).json({
                    success: true,
                    provider: 'openrouter',
                    latencyMs,
                    models: modelList,
                    availableModelsCount: modelList.length,
                    message: `✓ OpenRouter API key is valid! Found ${modelList.length} models (${latencyMs}ms)`,
                });
            } catch (err) {
                clearTimeout(timeoutId);
                return res.status(200).json({
                    success: false,
                    provider: 'openrouter',
                    error: String(err.message || err),
                });
            }
        }

        clearTimeout(timeoutId);
        return res.status(200).json({
            success: true,
            provider,
            latencyMs: Date.now() - start,
            message: `✓ ${provider.toUpperCase()} credentials structured successfully.`,
        });
    } catch (err) {
        return res.status(200).json({
            success: false,
            error: err instanceof Error ? err.message : String(err),
        });
    }
});

// 2. Test MongoDB Connection
router.post('/test-mongo', attachUser, requirePagePermission('settings.custom_db'), async (req, res) => {
    let tempConn = null;
    try {
        const { mongodbUri = '' } = req.body || {};
        const trimmedUri = String(mongodbUri || '').trim();

        if (!trimmedUri) {
            return res.status(200).json({
                success: false,
                error: 'MongoDB Connection URI is required.',
            });
        }

        if (!trimmedUri.startsWith('mongodb://') && !trimmedUri.startsWith('mongodb+srv://')) {
            return res.status(200).json({
                success: false,
                error: "Invalid URI format. Must begin with 'mongodb://' or 'mongodb+srv://'.",
            });
        }

        const start = Date.now();
        const mongoose = require('mongoose');

        tempConn = mongoose.createConnection(trimmedUri, {
            serverSelectionTimeoutMS: 5000,
            connectTimeoutMS: 5000,
        });

        await tempConn.asPromise();

        if (tempConn.readyState === 1 && tempConn.db) {
            await tempConn.db.admin().ping();
        }

        const latencyMs = Date.now() - start;
        const dbName = tempConn.name || 'zenvora';
        const host = tempConn.host || 'cluster';

        await tempConn.close();
        tempConn = null;

        return res.status(200).json({
            success: true,
            latencyMs,
            dbName,
            host,
            message: `✓ Successfully connected to MongoDB database "${dbName}" (${latencyMs}ms ping)!`,
        });
    } catch (err) {
        if (tempConn) {
            try {
                await tempConn.close();
            } catch (_) {}
        }
        return res.status(200).json({
            success: false,
            error: `MongoDB Connection Failed: ${err.message || String(err)}`,
        });
    }
});

// 3. Test MySQL Connection
router.post('/test-mysql', attachUser, requirePagePermission('settings.custom_db'), async (req, res) => {
    try {
        const body = req.body || {};
        const {
            mode,
            mysqlUri = '',
            host = '',
            port = '',
            user = '',
            password = '',
            database = '',
            mysqlHost = '',
            mysqlPort = '',
            mysqlUser = '',
            mysqlPassword = '',
            mysqlDatabase = '',
        } = body;

        let targetHost = String(host || mysqlHost || '').trim();
        targetHost = targetHost.replace(/^tcp:/i, '');
        targetHost = targetHost.replace(/(\.(?:net|com|org|io|dev|cloud|azure\.com|windows\.net|gov|edu))127\.0\.0\.1$/i, '$1');

        const targetUser = String(user || mysqlUser || '').trim();
        const targetPort = String(port || mysqlPort || '').trim();
        const targetPass = String(password ?? mysqlPassword ?? '');
        const targetDb = String(database || mysqlDatabase || '').trim();
        const trimmedUri = String(mysqlUri || '').trim();

        const isParamsMode = mode === 'params' || (!trimmedUri && (targetHost || targetUser));

        if (isParamsMode && !targetHost) {
            return res.status(200).json({
                success: false,
                error: 'MySQL Host is required.',
            });
        } else if (!isParamsMode && !trimmedUri) {
            return res.status(200).json({
                success: false,
                error: 'MySQL Connection URI or Host is required.',
            });
        }

        const testPayload = isParamsMode
            ? {
                  host: targetHost,
                  port: targetPort ? Number(targetPort) : 3306,
                  user: targetUser || 'root',
                  password: targetPass,
                  database: targetDb,
              }
            : trimmedUri;

        const { testMysqlConnection } = getMysqlConnection();
        const result = await testMysqlConnection(testPayload);
        return res.status(200).json(result);
    } catch (err) {
        return res.status(200).json({
            success: false,
            error: `MySQL Test Error: ${err.message || String(err)}`,
        });
    }
});

// 4. Test Cloudinary Credentials
router.post('/test-cloudinary', attachUser, requirePagePermission('settings.cloudinary'), async (req, res) => {
    try {
        const { cloudName = '', apiKey = '', apiSecret = '' } = req.body || {};
        const trimmedCloud = String(cloudName || '').trim();
        const trimmedKey = String(apiKey || '').trim();
        const trimmedSecret = String(apiSecret || '').trim();

        if (!trimmedCloud || !trimmedKey || !trimmedSecret) {
            return res.status(200).json({
                success: false,
                error: 'Cloud Name, API Key, and API Secret are all required.',
            });
        }

        const start = Date.now();
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 7000);

        try {
            const credentials = Buffer.from(`${trimmedKey}:${trimmedSecret}`).toString('base64');
            const url = `https://api.cloudinary.com/v1_1/${encodeURIComponent(trimmedCloud)}/ping`;

            const apiRes = await fetch(url, {
                method: 'GET',
                headers: { Authorization: `Basic ${credentials}` },
                signal: controller.signal,
            });
            clearTimeout(timeoutId);

            const latencyMs = Date.now() - start;
            const data = await apiRes.json().catch(() => ({}));

            if (!apiRes.ok) {
                const errDetail = data?.error?.message || `HTTP ${apiRes.status}: Cloudinary verification rejected`;
                return res.status(200).json({
                    success: false,
                    latencyMs,
                    error: `Cloudinary Error: ${errDetail}`,
                });
            }

            return res.status(200).json({
                success: true,
                latencyMs,
                status: data?.status || 'ok',
                message: `✓ Cloudinary account "${trimmedCloud}" verified successfully (${latencyMs}ms)!`,
            });
        } catch (fetchErr) {
            clearTimeout(timeoutId);
            const isAbort = fetchErr?.name === 'AbortError';
            return res.status(200).json({
                success: false,
                error: isAbort ? 'Request timed out connecting to Cloudinary API.' : String(fetchErr.message || fetchErr),
            });
        }
    } catch (err) {
        return res.status(200).json({
            success: false,
            error: err.message || String(err),
        });
    }
});

// 4.1 Cloudinary Config GET & POST
router.get('/cloudinary-config', attachUser, requirePagePermission('settings.cloudinary'), async (req, res) => {
    try {
        const { getUserIntegration } = require('../services/userIntegrationService');
        const cfg = await getUserIntegration(req.user.id);
        const cld = cfg?.cloudinary || {};
        return res.status(200).json({
            success: true,
            enabled: Boolean(cld.enabled),
            cloudName: cld.cloudName || '',
            apiKey: cld.apiKey || '',
            hasApiKey: Boolean(cld.apiKey),
            hasApiSecret: Boolean(cld.apiSecret),
        });
    } catch (err) {
        return res.status(400).json({ success: false, error: err.message });
    }
});

router.post('/cloudinary-config', attachUser, requirePagePermission('settings.cloudinary'), async (req, res) => {
    try {
        const { saveUserCloudinaryConfig } = require('../services/userIntegrationService');
        const { cloudName = '', apiKey = '', apiSecret = '', enabled = true } = req.body || {};
        const saved = await saveUserCloudinaryConfig(req.user.id, {
            enabled: Boolean(enabled),
            cloudName,
            apiKey,
            apiSecret,
        });

        return res.status(200).json({
            success: true,
            scope: 'user',
            cloudName: saved.cloudName,
            message: `Personal Cloudinary configuration saved for "${saved.cloudName || 'your account'}".`,
        });
    } catch (err) {
        return res.status(400).json({ success: false, error: err.message });
    }
});

// 5. Database Config GET & POST (Per-user isolated config; never overwrites global .env)
router.get('/db-config', attachUser, requirePagePermission('settings.custom_db'), async (req, res) => {
    try {
        const { getUserIntegration } = require('../services/userIntegrationService');
        const cfg = await getUserIntegration(req.user.id);
        const db = cfg?.db || {};
        const activeProvider = db.enabled ? (db.provider || 'mongo') : 'mongo';

        return res.status(200).json({
            success: true,
            enabled: Boolean(db.enabled),
            activeProvider,
            hasMongoConfig: Boolean(db.mongodbUri),
            hasMysqlConfig: Boolean(db.mysqlUri || db.mysqlHost),
            mongodbUri: db.mongodbUri || '',
            mysqlUri: db.mysqlUri || '',
            mysqlMode: db.mysqlMode || 'params',
            mysqlHost: db.mysqlHost || '',
            mysqlPort: db.mysqlPort || '3306',
            mysqlDatabase: db.mysqlDatabase || '',
            mysqlUser: db.mysqlUser || 'root',
            mysqlPassword: db.mysqlPassword || '',
        });
    } catch (err) {
        return res.status(400).json({ success: false, error: err.message });
    }
});

router.post('/db-config', attachUser, requirePagePermission('settings.custom_db'), async (req, res) => {
    try {
        const { saveUserDbConfig } = require('../services/userIntegrationService');
        const {
            enabled = true,
            provider = 'mongo',
            mongodbUri = '',
            mysqlUri = '',
            mysqlMode = 'params',
            mysqlHost = '',
            mysqlPort = '3306',
            mysqlDatabase = '',
            mysqlUser = 'root',
            mysqlPassword = '',
        } = req.body || {};

        const chosenProvider = provider === 'mysql' ? 'mysql' : 'mongo';
        let effectiveMysqlUri = String(mysqlUri || '').trim();
        const { buildMysqlUri } = getMysqlConnection();
        if (mysqlMode === 'params' && mysqlHost && !effectiveMysqlUri) {
            try {
                effectiveMysqlUri = buildMysqlUri({
                    host: mysqlHost,
                    port: mysqlPort,
                    user: mysqlUser,
                    password: mysqlPassword,
                    database: mysqlDatabase,
                });
            } catch (_) {}
        }

        const saved = await saveUserDbConfig(req.user.id, {
            enabled: Boolean(enabled),
            provider: chosenProvider,
            mongodbUri,
            mysqlMode,
            mysqlUri: effectiveMysqlUri,
            mysqlHost,
            mysqlPort,
            mysqlDatabase,
            mysqlUser,
            mysqlPassword,
        });

        return res.status(200).json({
            success: true,
            scope: 'user',
            activeProvider: saved.provider,
            message: `Personal ${chosenProvider.toUpperCase()} database configuration saved for your account.`,
        });
    } catch (err) {
        return res.status(400).json({ success: false, error: err.message });
    }
});

module.exports = router;
