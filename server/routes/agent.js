const express = require('express');
const fs = require('fs');
const path = require('path');
const {
    createTicket,
    getTicket,
    buildInstallScript,
    buildBootstrapCommand,
    buildBootstrapCommandCurl,
    buildBootstrapCommandCmd,
    buildBootstrapCommandMac,
    buildBootstrapCommandLinux,
} = require('../services/bootstrapTicketService');
const liveLogBus = require('../services/liveLogBus');
const { verifyUserTokenFast, verifyWsTicket, verifyUserToken, AUTH_COOKIE } = require('../services/authService');
const {
    isLoopbackHost,
    resolvePublicApiBase,
    resolvePublicGatewayUrl,
} = require('../utils/publicUrls');
const { jsonMsg, msgText, Z } = require('../utils/messages');

const router = express.Router();

function parseCookies(header) {
    const out = {};
    if (!header) return out;
    String(header).split(';').forEach((part) => {
        const idx = part.indexOf('=');
        if (idx <= 0) return;
        const key = part.slice(0, idx).trim();
        const rawVal = part.slice(idx + 1).trim();
        try {
            out[key] = decodeURIComponent(rawVal);
        } catch (_) {
            out[key] = rawVal;
        }
    });
    return out;
}

async function requireUserFast(req, res, next) {
    const authHeader = req.headers?.authorization || '';
    const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : null;
    const cookies = parseCookies(req.headers?.cookie || '');
    const token = bearer 
        || req.cookies?.[AUTH_COOKIE] 
        || req.cookies?.token 
        || cookies[AUTH_COOKIE] 
        || cookies['token'] 
        || cookies['auth_token'] 
        || req.body?.token 
        || req.query?.token 
        || null;

    let user = null;

    // 1. Direct JWT verify with secret (always succeeds for valid signed JWT, bypasses admin PIN lockout for pairing)
    if (token) {
        try {
            const jwt = require('jsonwebtoken');
            const secret = process.env.JWT_SECRET;
            if (secret) {
                const payload = jwt.verify(token, secret);
                if (payload?.sub) {
                    user = payload;
                }
            }
        } catch (_) {}
    }

    // 2. Fast verification fallback
    if (!user) {
        user = verifyUserTokenFast(token) || verifyWsTicket(token);
    }

    // 3. Fallback: full DB user token verification
    if (!user && token) {
        try {
            const payload = await verifyUserToken(token);
            if (payload?.sub) {
                user = payload;
            }
        } catch (_) {}
    }

    // 4. Fallback: verify pairing credentials if provided in request body
    if (!user && req.body?.pairingUserId && req.body?.pairingToken) {
        try {
            const { ensureMongooseConnected } = require('../db/mongo/connection');
            await ensureMongooseConnected();
            const User = require('../models/User');
            const { isMysql, getMysqlAdapter } = require('../db/DatabaseFactory');
            let dbUser = null;
            const pUid = String(req.body.pairingUserId).trim();
            const pTok = String(req.body.pairingToken).trim();
            if (isMysql()) {
                dbUser = await getMysqlAdapter().findUserByPairingUserId(pUid);
            } else {
                dbUser = await User.findOne({ pairingUserId: pUid }).lean();
                if (!dbUser && pUid.length === 24) {
                    dbUser = await User.findById(pUid).lean();
                }
                if (!dbUser) {
                    dbUser = await User.findOne({ pairingToken: pTok }).lean();
                }
            }
            if (dbUser && String(dbUser.pairingToken || '').trim() === pTok) {
                user = { sub: String(dbUser._id), email: dbUser.email, role: dbUser.role, name: dbUser.name };
            } else {
                console.warn('[requireUserFast] Pairing credentials mismatch or user not found:', { pUid, pTok });
            }
        } catch (err) {
            console.warn('[requireUserFast] Pairing credential check error:', err?.message || err);
        }
    }

    if (!user?.sub) {
        return jsonMsg(res, 401, Z.AUTH_REQUIRED);
    }
    req.user = { id: String(user.sub), email: user.email, role: user.role, name: user.name };
    return next();
}

function candidatePaths() {
    const cwd = process.cwd();
    const envPath = process.env.AGENT_BINARY_PATH;
    return [
        envPath,
        path.join(cwd, 'public', 'downloads', 'ZenvoraAgent.exe'),
        path.join(cwd, 'public', 'downloads', 'win_32.exe'),
        path.join(cwd, 'zenvora_agent', 'target', 'release', 'ZenvoraAgent.exe'),
        path.join(cwd, 'zenvora_agent', 'target', 'release', 'deps', 'ZenvoraAgent.exe'),
        path.join(cwd, 'zenvora_agent', 'target', 'release', 'win_32.exe'),
        path.join(cwd, 'zenvora_agent', 'target', 'release', 'deps', 'win_32.exe'),
    ].filter(Boolean);
}

function androidApkCandidates(flavor = 'lite') {
    const cwd = process.cwd();
    const f = String(flavor || 'lite').toLowerCase();
    if (f === 'installer' || f === 'zeninstaller') {
        return [
            process.env.ZEN_INSTALLER_APK_PATH,
            path.join(cwd, 'public', 'downloads', 'ZenInstaller.apk'),
            path.join(cwd, 'public', 'downloads', 'ZenvoraInstaller.apk'),
            path.join(cwd, 'android-agent-kotlin', 'zen-installer', 'build', 'outputs', 'apk', 'debug', 'zen-installer-debug.apk'),
            path.join(cwd, 'android-agent-kotlin', 'zen-installer', 'build', 'outputs', 'apk', 'release', 'zen-installer-release-unsigned.apk'),
        ].filter(Boolean);
    }
    if (f === 'ultra') {
        return [
            process.env.ANDROID_ULTRA_APK_PATH,
            path.join(cwd, 'public', 'downloads', 'Zenvora-ultra.apk'),
            path.join(cwd, 'android-agent-kotlin', 'build', 'outputs', 'apk', 'ultra', 'release', 'android-agent-kotlin-ultra-release.apk'),
            path.join(cwd, 'android-agent-kotlin', 'build', 'outputs', 'apk', 'ultra', 'release', 'app-ultra-release.apk'),
            path.join(cwd, 'android-agent-kotlin', 'build', 'outputs', 'apk', 'ultra', 'debug', 'android-agent-kotlin-ultra-debug.apk'),
            path.join(cwd, 'android-agent-kotlin', 'build', 'outputs', 'apk', 'ultra', 'debug', 'app-ultra-debug.apk'),
        ].filter(Boolean);
    }
    if (f === 'lite') {
        return [
            process.env.ANDROID_LITE_APK_PATH,
            path.join(cwd, 'public', 'downloads', 'Zenvora-lite.apk'),
            path.join(cwd, 'public', 'downloads', 'ZenvoraLite.apk'),
            path.join(cwd, 'android-agent-kotlin', 'build', 'outputs', 'apk', 'lite', 'release', 'android-agent-kotlin-lite-release.apk'),
            path.join(cwd, 'android-agent-kotlin', 'build', 'outputs', 'apk', 'lite', 'release', 'app-lite-release.apk'),
            path.join(cwd, 'android-agent-kotlin', 'build', 'outputs', 'apk', 'lite', 'debug', 'android-agent-kotlin-lite-debug.apk'),
            path.join(cwd, 'android-agent-kotlin', 'build', 'outputs', 'apk', 'lite', 'debug', 'app-lite-debug.apk'),
        ].filter(Boolean);
    }
    // full / play / enterprise
    return [
        process.env.ANDROID_FULL_APK_PATH,
        process.env.ANDROID_APK_PATH,
        path.join(cwd, 'public', 'downloads', 'Zenvora-full.apk'),
        path.join(cwd, 'public', 'downloads', 'Zenvora.apk'),
        path.join(cwd, 'public', 'downloads', 'ZenvoraAgent.apk'),
        path.join(cwd, 'android-agent-kotlin', 'build', 'outputs', 'apk', 'full', 'release', 'android-agent-kotlin-full-release.apk'),
        path.join(cwd, 'android-agent-kotlin', 'build', 'outputs', 'apk', 'full', 'release', 'app-full-release.apk'),
        path.join(cwd, 'android-agent-kotlin', 'build', 'outputs', 'apk', 'enterprise', 'release', 'android-agent-kotlin-enterprise-release.apk'),
        path.join(cwd, 'android-agent-kotlin', 'build', 'outputs', 'apk', 'play', 'release', 'android-agent-kotlin-play-release.apk'),
        path.join(cwd, 'android-agent-kotlin', 'build', 'outputs', 'apk', 'play', 'release', 'app-play-release.apk'),
        path.join(cwd, 'android-agent-kotlin', 'build', 'outputs', 'apk', 'full', 'debug', 'android-agent-kotlin-full-debug.apk'),
        path.join(cwd, 'android-agent-kotlin', 'build', 'outputs', 'apk', 'full', 'debug', 'app-full-debug.apk'),
    ].filter(Boolean);
}

function macAgentCandidates(preferZip = false, preferBinary = false) {
    const cwd = process.cwd();
    if (preferBinary) {
        return [
            process.env.AGENT_MACOS_BINARY_PATH,
            path.join(cwd, 'public', 'downloads', 'ZenvoraAgent-mac'),
            path.join(cwd, 'public', 'downloads', 'ZenvoraAgent'),
            path.join(cwd, 'zenvora_agent', 'target', 'release', 'ZenvoraAgent'),
            path.join(cwd, 'public', 'downloads', 'ZenvoraAgent.dmg'),
            path.join(cwd, 'public', 'downloads', 'ZenvoraAgent-mac.dmg'),
            path.join(cwd, 'public', 'downloads', 'ZenvoraAgent-mac.zip'),
        ].filter(Boolean);
    }
    if (preferZip) {
        return [
            path.join(cwd, 'public', 'downloads', 'ZenvoraAgent.dmg'),
            path.join(cwd, 'public', 'downloads', 'ZenvoraAgent-mac.dmg'),
            path.join(cwd, 'public', 'downloads', 'ZenvoraAgent-mac.zip'),
            process.env.AGENT_MACOS_BINARY_PATH,
            path.join(cwd, 'public', 'downloads', 'ZenvoraAgent-mac'),
            path.join(cwd, 'public', 'downloads', 'ZenvoraAgent'),
            path.join(cwd, 'zenvora_agent', 'target', 'release', 'ZenvoraAgent'),
        ].filter(Boolean);
    }
    return [
        process.env.AGENT_MACOS_BINARY_PATH,
        path.join(cwd, 'public', 'downloads', 'ZenvoraAgent-mac'),
        path.join(cwd, 'public', 'downloads', 'ZenvoraAgent'),
        path.join(cwd, 'zenvora_agent', 'target', 'release', 'ZenvoraAgent'),
        path.join(cwd, 'public', 'downloads', 'ZenvoraAgent.dmg'),
        path.join(cwd, 'public', 'downloads', 'ZenvoraAgent-mac.dmg'),
        path.join(cwd, 'public', 'downloads', 'ZenvoraAgent-mac.zip'),
    ].filter(Boolean);
}

function linuxAgentCandidates() {
    const cwd = process.cwd();
    return [
        process.env.AGENT_LINUX_BINARY_PATH,
        path.join(cwd, 'public', 'downloads', 'ZenvoraAgent-linux'),
        path.join(cwd, 'public', 'downloads', 'ZenvoraAgent'),
        path.join(cwd, 'zenvora_agent', 'target', 'release', 'ZenvoraAgent'),
        path.join(cwd, 'zenvora_agent', 'target', 'x86_64-unknown-linux-gnu', 'release', 'ZenvoraAgent'),
    ].filter(Boolean);
}

function findAgentBinary(platform = 'windows', preferZip = false, preferBinary = false) {
    let list = candidatePaths();
    if (platform === 'mac' || platform === 'macos' || platform === 'darwin') {
        list = macAgentCandidates(preferZip, preferBinary);
    } else if (platform === 'linux') {
        list = linuxAgentCandidates();
    }
    return list.find((p) => {
        try {
            return fs.existsSync(p) && fs.statSync(p).isFile();
        } catch {
            return false;
        }
    }) || null;
}

function findAndroidApk(flavor = 'lite') {
    return androidApkCandidates(flavor).find((p) => {
        try {
            return fs.existsSync(p) && fs.statSync(p).isFile();
        } catch {
            return false;
        }
    }) || null;
}

/** Auth: create short bootstrap code for dashboard copy command. */
router.post('/bootstrap', express.json(), requireUserFast, (req, res) => {
    const pairingToken = String(req.body?.pairingToken || '').trim();
    const pairingUserId = String(req.body?.pairingUserId || '').trim();
    const sessionId = String(req.body?.sessionId || `web-${Date.now().toString(36)}`);

    if (!pairingToken || !pairingUserId) {
        return res.status(400).json({ success: false, message: 'pairingToken and pairingUserId required' });
    }

    const apiBase = resolvePublicApiBase(req, req.body?.apiBase);
    const gatewayUrl = resolvePublicGatewayUrl(req, req.body?.gatewayUrl);
    let downloadUrl = String(
        req.body?.downloadUrl
        || process.env.NEXT_PUBLIC_AGENT_DOWNLOAD_URL
        || `${apiBase}/api/agent/download`
    );
    // Don't ship localhost download URLs to remote PCs.
    if (isLoopbackHost(downloadUrl) && !isLoopbackHost(apiBase)) {
        downloadUrl = `${apiBase}/api/agent/download`;
    }

    const ticket = createTicket({
        userId: req.user.id,
        pairingToken,
        pairingUserId,
        sessionId,
        apiBase,
        gatewayUrl,
        downloadUrl,
    });

    const platform = String(req.body?.platform || 'windows').toLowerCase();
    let command = buildBootstrapCommand(apiBase, ticket.code);
    if (platform === 'mac' || platform === 'macos') {
        command = buildBootstrapCommandMac(apiBase, ticket.code);
    } else if (platform === 'linux') {
        command = buildBootstrapCommandLinux(apiBase, ticket.code);
    }
    const commandCurl = buildBootstrapCommandCurl(apiBase, ticket.code);
    const commandCmd = buildBootstrapCommandCmd(apiBase, ticket.code);

    liveLogBus.push({
        channel: 'install',
        level: 'info',
        message: `bootstrap ticket ${ticket.code} created`,
        userId: req.user.id,
        meta: { sessionId, code: ticket.code },
    });

    return res.status(200).json({
        success: true,
        code: ticket.code,
        command,
        commandCurl,
        commandCmd,
        expiresAt: new Date(ticket.expiresAt).toISOString(),
        sessionId: ticket.sessionId,
    });
});

const { execSync } = require('child_process');

function ensureInstallerInDownloads() {
    try {
        const dest = path.join(process.cwd(), 'public', 'downloads', 'ZenInstaller.apk');
        const src = path.join(process.cwd(), 'android-agent-kotlin', 'zen-installer', 'build', 'outputs', 'apk', 'debug', 'zen-installer-debug.apk');
        if (!fs.existsSync(dest) && fs.existsSync(src)) {
            fs.copyFileSync(src, dest);
            console.log('[AGENT ROUTE] Synchronized ZenInstaller.apk to public/downloads/ZenInstaller.apk');
        }
    } catch (_) {}
}
ensureInstallerInDownloads();

function buildPlatformZipPackage({ filePath, platform, flavor, code, token, req }) {
    try {
        const tmpDir = fs.mkdtempSync(path.join(process.env.TMPDIR || process.env.TEMP || '/tmp', 'zenvora-pkg-'));
        let ticket = code ? getTicket(code) : null;
        const apiBase = resolvePublicApiBase(req, req.query?.apiBase);
        const gatewayUrl = resolvePublicGatewayUrl(req, req.query?.gatewayUrl);
        const agentToken = token || ticket?.pairingToken || '';

        const configObj = {
            agent_token: agentToken,
            token: agentToken,
            gateway_url: gatewayUrl,
            api_url: apiBase,
            server_url: apiBase,
            device_id: String(req.query?.deviceId || ticket?.sessionId || '').trim(),
            platform: platform,
            flavor: flavor || 'full'
        };

        const configPath = path.join(tmpDir, 'zenvora_config.json');
        fs.writeFileSync(configPath, JSON.stringify(configObj, null, 2), 'utf8');

        const isAndroid = platform === 'android' || platform === 'apk';
        if (isAndroid) {
            const apkName = flavor === 'installer' ? 'ZenInstaller.apk' : (flavor === 'full' ? 'Zenvora-full.apk' : 'Zenvora-lite.apk');
            const targetApk = path.join(tmpDir, apkName);
            fs.copyFileSync(filePath, targetApk);
            const zipPath = path.join(tmpDir, `Zenvora-${flavor}-Setup.zip`);
            execSync(`zip -j "${zipPath}" "${targetApk}" "${configPath}"`, { cwd: tmpDir });
            return { zipPath, tmpDir, zipName: `Zenvora-${flavor}-Setup.zip` };
        } else if (platform === 'windows') {
            const targetExe = path.join(tmpDir, 'ZenvoraAgent.exe');
            fs.copyFileSync(filePath, targetExe);
            const batPath = path.join(tmpDir, 'start-agent.bat');
            fs.writeFileSync(batPath, '@echo off\r\ncd /d "%~dp0"\r\necho Starting Zenvora Agent with auto-config...\r\nstart "" ZenvoraAgent.exe\r\n', 'utf8');
            const zipPath = path.join(tmpDir, 'Zenvora-Windows-Setup.zip');
            execSync(`zip -j "${zipPath}" "${targetExe}" "${configPath}" "${batPath}"`, { cwd: tmpDir });
            return { zipPath, tmpDir, zipName: 'Zenvora-Windows-Setup.zip' };
        } else if (platform === 'mac' || platform === 'macos' || platform === 'darwin') {
            const targetBin = path.join(tmpDir, 'ZenvoraAgent');
            fs.copyFileSync(filePath, targetBin);
            try { fs.chmodSync(targetBin, 0o755); } catch (_) {}
            const shPath = path.join(tmpDir, 'start-agent.sh');
            fs.writeFileSync(shPath, '#!/bin/sh\ncd "$(dirname "$0")"\necho "Starting Zenvora Agent with auto-config..."\nchmod +x ZenvoraAgent\n./ZenvoraAgent\n', 'utf8');
            try { fs.chmodSync(shPath, 0o755); } catch (_) {}
            const zipPath = path.join(tmpDir, 'Zenvora-macOS-Setup.zip');
            execSync(`zip -j "${zipPath}" "${targetBin}" "${configPath}" "${shPath}"`, { cwd: tmpDir });
            return { zipPath, tmpDir, zipName: 'Zenvora-macOS-Setup.zip' };
        } else if (platform === 'linux') {
            const targetBin = path.join(tmpDir, 'ZenvoraAgent-linux');
            fs.copyFileSync(filePath, targetBin);
            try { fs.chmodSync(targetBin, 0o755); } catch (_) {}
            const shPath = path.join(tmpDir, 'start-agent.sh');
            fs.writeFileSync(shPath, '#!/bin/sh\ncd "$(dirname "$0")"\necho "Starting Zenvora Agent with auto-config..."\nchmod +x ZenvoraAgent-linux\n./ZenvoraAgent-linux\n', 'utf8');
            try { fs.chmodSync(shPath, 0o755); } catch (_) {}
            const zipPath = path.join(tmpDir, 'Zenvora-Linux-Setup.zip');
            execSync(`zip -j "${zipPath}" "${targetBin}" "${configPath}" "${shPath}"`, { cwd: tmpDir });
            return { zipPath, tmpDir, zipName: 'Zenvora-Linux-Setup.zip' };
        }
        return null;
    } catch (err) {
        console.error('[PLATFORM ZIP BUILD ERROR]', err?.message || err);
        return null;
    }
}

function buildAutoConfigAndroidApk({ filePath, code, req }) {
    try {
        const ticket = code ? getTicket(code) : null;
        if (!ticket?.pairingToken || !ticket?.pairingUserId) return null;
        const os = require('os');
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zv-apk-'));
        const workApk = path.join(tmpDir, 'work.apk');
        const assetsDir = path.join(tmpDir, 'assets');
        fs.mkdirSync(assetsDir, { recursive: true });
        fs.copyFileSync(filePath, workApk);
        const apiBase = String(ticket.apiBase || resolvePublicApiBase(req, req.query?.apiBase)).replace(/\/+$/, '');
        fs.writeFileSync(
            path.join(assetsDir, 'zenvora_config.json'),
            JSON.stringify({
                pair_token: String(ticket.pairingToken),
                pair_user_id: String(ticket.pairingUserId),
                api_url: apiBase,
            }),
            'utf8'
        );
        execSync(`zip -q -r "${workApk}" assets/zenvora_config.json`, { cwd: tmpDir });

        const sdkRoot = process.env.ANDROID_HOME || path.join(os.homedir(), 'Library', 'Android', 'sdk');
        const findBin = (bins) => bins.find((p) => fs.existsSync(p));
        const zipalign = findBin([
            '/usr/local/bin/zipalign',
            '/usr/bin/zipalign',
            path.join(sdkRoot, 'build-tools', '35.0.0', 'zipalign'),
            path.join(sdkRoot, 'build-tools', '34.0.0', 'zipalign'),
            path.join(sdkRoot, 'build-tools', '36.0.0', 'zipalign'),
        ]);
        const apksigner = findBin([
            '/usr/bin/apksigner',
            path.join(sdkRoot, 'build-tools', '35.0.0', 'apksigner'),
            path.join(sdkRoot, 'build-tools', '34.0.0', 'apksigner'),
            path.join(sdkRoot, 'build-tools', '36.0.0', 'apksigner'),
        ]);

        let targetApk = workApk;
        if (zipalign) {
            const alignedApk = path.join(tmpDir, 'aligned.apk');
            execSync(`"${zipalign}" -f -p 4 "${workApk}" "${alignedApk}"`);
            targetApk = alignedApk;
        }
        if (apksigner) {
            const ksPropsPath = path.join(process.cwd(), 'android-agent-kotlin', 'keystore.properties');
            let ksArgs = '';
            if (fs.existsSync(ksPropsPath)) {
                const propsRaw = fs.readFileSync(ksPropsPath, 'utf8');
                const getProp = (k) => propsRaw.match(new RegExp(`^${k}=(.*)$`, 'm'))?.[1]?.trim() || '';
                const storeFile = path.resolve(process.cwd(), 'android-agent-kotlin', getProp('storeFile'));
                if (fs.existsSync(storeFile)) {
                    ksArgs = `--ks "${storeFile}" --ks-pass "pass:${getProp('storePassword')}" --ks-key-alias "${getProp('keyAlias')}" --key-pass "pass:${getProp('keyPassword')}"`;
                }
            }
            if (!ksArgs) {
                const debugKs = path.join(os.homedir(), '.android', 'debug.keystore');
                if (fs.existsSync(debugKs)) {
                    ksArgs = `--ks "${debugKs}" --ks-pass "pass:android" --ks-key-alias "androiddebugkey" --key-pass "pass:android"`;
                }
            }
            if (ksArgs) {
                execSync(`"${apksigner}" sign ${ksArgs} "${targetApk}"`);
                return { apkPath: targetApk, tmpDir };
            }
        }
        fs.rmSync(tmpDir, { recursive: true, force: true });
        return null;
    } catch (err) {
        console.error('[ANDROID AUTO-CONFIG APK ERROR]', err?.message || err);
        return null;
    }
}

/**
 * Stream agent EXE or Android APK / Zip package (?platform=android).
 */
router.get('/download', (req, res) => {
    ensureInstallerInDownloads();
    const platform = String(req.query?.platform || 'windows').toLowerCase();
    const isAndroid = platform === 'android' || platform === 'apk';
    const flavor = String(req.query?.flavor || (isAndroid ? 'lite' : '')).toLowerCase();
    const format = String(req.query?.format || '').toLowerCase();
    const resolvedFlavor =
        flavor === 'ultra'
            ? 'ultra'
            : flavor === 'full' || flavor === 'play' || flavor === 'enterprise'
            ? 'full'
            : flavor === 'installer' || flavor === 'zeninstaller'
            ? 'installer'
            : 'lite';
    const isMac = platform === 'mac' || platform === 'macos' || platform === 'darwin';
    const isLinux = platform === 'linux';
    const preferBinary = format === 'binary' || format === 'raw';
    const preferZip = isMac && !preferBinary;
    const filePath = isAndroid ? findAndroidApk(resolvedFlavor) : findAgentBinary(platform, preferZip, preferBinary);
    if (!filePath) {
        liveLogBus.push({
            channel: 'http',
            level: 'error',
            message: isAndroid
                ? 'Android APK missing'
                : isMac
                ? 'macOS binary missing'
                : isLinux
                ? 'Linux binary missing'
                : msgText(Z.BINARY_MISSING),
            route: '/api/agent/download',
        });
        return jsonMsg(
            res,
            404,
            Z.BINARY_MISSING,
            isAndroid
                ? 'Build APK: cd android-agent-kotlin && gradlew assembleLiteRelease / assembleFullRelease'
                : isMac
                ? 'Place ZenvoraAgent-mac in public/downloads/ or build in zenvora_agent'
                : isLinux
                ? 'Place ZenvoraAgent-linux in public/downloads/ or build in zenvora_agent'
                : 'Place ZenvoraAgent.exe in public/downloads/'
        );
    }

    // For Android: serve direct signed + zipaligned APK with embedded assets/zenvora_config.json when code is provided
    const isManual = req.query?.manual === '1' || req.query?.manual === 'true';
    const apkOutName =
        resolvedFlavor === 'ultra'
            ? 'Zenvora-ultra.apk'
            : resolvedFlavor === 'full'
            ? 'Zenvora-full.apk'
            : resolvedFlavor === 'installer'
            ? 'ZenInstaller.apk'
            : 'Zenvora-lite.apk';

    if (isAndroid && !isManual && format !== 'zip' && req.query?.code) {
        const pkg = buildAutoConfigAndroidApk({ filePath, code: req.query.code, req });
        if (pkg && fs.existsSync(pkg.apkPath)) {
            const apkStat = fs.statSync(pkg.apkPath);
            res.status(200);
            res.setHeader('Content-Type', 'application/vnd.android.package-archive');
            res.setHeader('Content-Disposition', `attachment; filename="${apkOutName}"`);
            res.setHeader('Content-Length', String(apkStat.size));
            res.setHeader('Cache-Control', 'no-store');
            const apkStream = fs.createReadStream(pkg.apkPath);
            apkStream.on('close', () => {
                try { fs.rmSync(pkg.tmpDir, { recursive: true, force: true }); } catch (_) {}
            });
            return apkStream.pipe(res);
        }
    }

    // Unified zip package request (Desktop platforms or explicit ?format=zip): auto-bundles zenvora_config.json
    const wantZip = !isAndroid && !isManual && !preferBinary && (format === 'zip' || format === 'package' || format === 'bundle' || req.query?.zip === '1' || req.query?.zip === 'true' || Boolean(req.query?.code) || Boolean(req.query?.token));
    if (wantZip) {
        const pkg = buildPlatformZipPackage({
            filePath,
            platform,
            flavor: resolvedFlavor,
            code: req.query?.code,
            token: req.query?.token,
            req
        });
        if (pkg && fs.existsSync(pkg.zipPath)) {
            const zipStat = fs.statSync(pkg.zipPath);
            res.status(200);
            res.setHeader('Content-Type', 'application/zip');
            res.setHeader('Content-Disposition', `attachment; filename="${pkg.zipName}"`);
            res.setHeader('Content-Length', String(zipStat.size));
            res.setHeader('Cache-Control', 'no-store');
            
            const zipStream = fs.createReadStream(pkg.zipPath);
            zipStream.on('close', () => {
                try { fs.rmSync(pkg.tmpDir, { recursive: true, force: true }); } catch (_) {}
            });
            return zipStream.pipe(res);
        }
    }

    const stat = fs.statSync(filePath);
    const isZip = filePath.endsWith('.zip');
    const isDmg = filePath.endsWith('.dmg');
    const filename = isAndroid
        ? apkOutName
        : isZip || isDmg
        ? path.basename(filePath)
        : isMac || isLinux
        ? 'ZenvoraAgent'
        : 'ZenvoraAgent.exe';
    liveLogBus.push({
        channel: 'http',
        level: 'info',
        message: `agent download start (${stat.size} bytes) platform=${platform}`,
        route: '/api/agent/download',
    });

    res.status(200);
    res.setHeader(
        'Content-Type',
        isAndroid
            ? 'application/vnd.android.package-archive'
            : isDmg
            ? 'application/x-apple-diskimage'
            : isZip
            ? 'application/zip'
            : 'application/octet-stream'
    );
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Content-Length', String(stat.size));
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Accept-Ranges', 'bytes');

    const stream = fs.createReadStream(filePath);
    stream.on('error', (err) => {
        liveLogBus.push({
            channel: 'http',
            level: 'error',
            message: `agent download stream error: ${err.message}`,
            route: '/api/agent/download',
        });
        if (!res.headersSent) res.status(500).end();
        else res.destroy();
    });
    stream.pipe(res);
});

/**
 * Stream pre-configured zenvora_config.json file for zero-touch Android pairing.
 */
router.get('/config', (req, res) => {
    const token = String(req.query?.token || req.query?.pairingToken || '').trim();
    const code = String(req.query?.code || '').trim();
    let ticket = code ? getTicket(code) : null;
    
    const apiBase = resolvePublicApiBase(req, req.query?.apiBase);
    const gatewayUrl = resolvePublicGatewayUrl(req, req.query?.gatewayUrl);
    const agentToken = token || ticket?.pairingToken || '';

    const configObj = {
        agent_token: agentToken,
        gateway_url: gatewayUrl,
        api_url: apiBase,
        device_id: String(req.query?.deviceId || ticket?.sessionId || '').trim()
    };

    const jsonStr = JSON.stringify(configObj, null, 2);
    res.status(200);
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Content-Disposition', 'attachment; filename="zenvora_config.json"');
    res.setHeader('Cache-Control', 'no-store');
    return res.send(jsonStr);
});

function getApiKeyForProvider(settings = {}, providerKey = 'gemini') {
    const direct = typeof settings.apiKey === 'string' ? settings.apiKey.trim() : '';
    if (direct) return direct;

    if (providerKey === 'gemini') {
        return process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || process.env.NEXT_PUBLIC_GEMINI_API_KEY || '';
    }
    if (providerKey === 'chatgpt' || providerKey === 'openai') {
        return process.env.OPENAI_API_KEY || '';
    }
    if (providerKey === 'openrouter') {
        return process.env.OPENROUTER_API_KEY || '';
    }
    if (providerKey === 'grok') {
        return process.env.GROK_API_KEY || process.env.XAI_API_KEY || '';
    }
    if (providerKey === 'claude' || providerKey === 'anthropic') {
        return process.env.ANTHROPIC_API_KEY || '';
    }
    return '';
}

async function callOpenAICompatibleAPI({ endpoint, apiKey, model, system, messages, prompt, jsonMode, headers = {} }) {
    const formattedMessages = [];
    if (system) {
        formattedMessages.push({ role: 'system', content: system });
    }
    if (Array.isArray(messages)) {
        for (const m of messages) {
            formattedMessages.push({
                role: m.role === 'assistant' || m.role === 'model' ? 'assistant' : 'user',
                content: String(m.text || m.content || ''),
            });
        }
    }
    if (prompt) {
        formattedMessages.push({ role: 'user', content: prompt });
    }

    const reqBody = {
        model,
        messages: formattedMessages,
        temperature: 0.15,
    };
    if (jsonMode) {
        reqBody.response_format = { type: 'json_object' };
    }

    const res = await fetch(endpoint, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${apiKey}`,
            ...headers,
        },
        body: JSON.stringify(reqBody),
    });

    const raw = await res.text();
    if (!res.ok) {
        try {
            const errObj = JSON.parse(raw);
            const msg = errObj?.error?.message || errObj?.message || errObj?.error || raw;
            throw new Error(typeof msg === 'string' ? msg : JSON.stringify(msg));
        } catch (e) {
            if (e instanceof Error && e.message !== raw) throw e;
            throw new Error(raw || `API error ${res.status}`);
        }
    }
    const data = JSON.parse(raw);
    return data?.choices?.[0]?.message?.content || '';
}

async function callAnthropicAPI({ apiKey, model, system, messages, prompt }) {
    const formattedMessages = [];
    if (Array.isArray(messages)) {
        for (const m of messages) {
            formattedMessages.push({
                role: m.role === 'assistant' || m.role === 'model' ? 'assistant' : 'user',
                content: String(m.text || m.content || ''),
            });
        }
    }
    if (prompt) {
        formattedMessages.push({ role: 'user', content: prompt });
    }

    const res = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'x-api-key': apiKey,
            'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
            model: model || 'claude-3-5-sonnet-20241022',
            system: system || undefined,
            messages: formattedMessages,
            max_tokens: 3000,
        }),
    });

    const raw = await res.text();
    if (!res.ok) {
        try {
            const errObj = JSON.parse(raw);
            const msg = errObj?.error?.message || errObj?.message || raw;
            throw new Error(typeof msg === 'string' ? msg : JSON.stringify(msg));
        } catch (e) {
            if (e instanceof Error && e.message !== raw) throw e;
            throw new Error(raw || `Anthropic HTTP ${res.status}`);
        }
    }
    const data = JSON.parse(raw);
    return data?.content?.[0]?.text || '';
}

async function callGeminiAPI({ apiKey, model, system, messages, prompt, jsonMode }) {
    const geminiModel = model || 'gemini-2.5-flash';
    const history = (Array.isArray(messages) ? messages : [])
        .slice(-20)
        .map((m) => ({
            role: m?.role === 'assistant' || m?.role === 'model' ? 'model' : 'user',
            parts: [{ text: String(m?.text || m?.content || '') }],
        }))
        .filter((m) => m.parts[0].text.trim().length > 0);

    const contents = [];
    if (system) {
        contents.push({ role: 'user', parts: [{ text: system }] });
    }
    contents.push(...history);
    if (prompt) {
        contents.push({ role: 'user', parts: [{ text: prompt }] });
    }

    const genConfig = {
        temperature: 0.12,
        maxOutputTokens: 4096,
    };
    if (jsonMode) {
        genConfig.responseMimeType = 'application/json';
    }

    const response = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${geminiModel}:generateContent`,
        {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'X-goog-api-key': apiKey,
            },
            body: JSON.stringify({ contents, generationConfig: genConfig }),
        }
    );

    const raw = await response.text();
    if (!response.ok) {
        try {
            const errObj = JSON.parse(raw);
            const msg = errObj?.error?.message || errObj?.message || raw;
            throw new Error(typeof msg === 'string' ? msg : JSON.stringify(msg));
        } catch (e) {
            if (e instanceof Error && e.message !== raw) throw e;
            throw new Error(raw || `Gemini HTTP ${response.status}`);
        }
    }
    const data = JSON.parse(raw);
    return (
        data?.candidates?.[0]?.content?.parts
            ?.map((p) => p?.text || '')
            .join('') || ''
    );
}

async function generateMultiProviderCompletion({ system, messages, prompt, settings, jsonMode }) {
    const provider = String(settings?.provider || 'gemini').toLowerCase();
    const apiKey = getApiKeyForProvider(settings || {}, provider);
    const model = settings?.model;

    if (provider === 'chatgpt' || provider === 'openai') {
        if (!apiKey) throw new Error('OpenAI / ChatGPT API key required.');
        return callOpenAICompatibleAPI({
            endpoint: 'https://api.openai.com/v1/chat/completions',
            apiKey,
            model: model || 'gpt-4o',
            system,
            messages,
            prompt,
            jsonMode,
        });
    }

    if (provider === 'openrouter') {
        if (!apiKey) throw new Error('OpenRouter API key required.');
        let openRouterModel = model || 'openai/gpt-4o';
        if (!openRouterModel.includes('/')) {
            if (openRouterModel.startsWith('gemini')) {
                openRouterModel = `google/${openRouterModel}`;
            } else if (openRouterModel.startsWith('claude')) {
                openRouterModel = `anthropic/${openRouterModel}`;
            } else if (openRouterModel.startsWith('llama')) {
                openRouterModel = `meta-llama/${openRouterModel}`;
            } else {
                openRouterModel = `openai/${openRouterModel}`;
            }
        }
        return callOpenAICompatibleAPI({
            endpoint: 'https://openrouter.ai/api/v1/chat/completions',
            apiKey,
            model: openRouterModel,
            system,
            messages,
            prompt,
            jsonMode,
            headers: { 'HTTP-Referer': 'https://zenvora.app', 'X-Title': 'Zenvora Agent' },
        });
    }

    if (provider === 'grok') {
        if (!apiKey) throw new Error('xAI Grok API key required.');
        return callOpenAICompatibleAPI({
            endpoint: 'https://api.x.ai/v1/chat/completions',
            apiKey,
            model: model || 'grok-3',
            system,
            messages,
            prompt,
            jsonMode,
        });
    }

    if (provider === 'claude' || provider === 'anthropic') {
        if (!apiKey) throw new Error('Anthropic Claude API key required.');
        return callAnthropicAPI({
            apiKey,
            model: model || 'claude-3-5-sonnet-20241022',
            system,
            messages,
            prompt,
        });
    }

    // Default: Gemini
    if (!apiKey) throw new Error('Gemini API key required.');
    return callGeminiAPI({
        apiKey,
        model: model || 'gemini-2.5-flash',
        system,
        messages,
        prompt,
        jsonMode,
    });
}

function filterValidChatMessages(messages) {
    if (!Array.isArray(messages)) return [];
    return messages.filter((m) => {
        if (!m) return false;
        if (m.role === 'system') return false;
        if (m.status === 'error' || m.status === 'warning') return false;
        const text = String(m.text || m.content || '').toLowerCase();
        if (!text.trim()) return false;
        if (
            text.includes('agent request failed') ||
            text.includes('unable to reach the agent backend') ||
            text.includes('no live agent is connected')
        ) {
            return false;
        }
        return true;
    });
}

async function generateGeminiChat({ draft, messages, settings, capabilities, context }) {
    const enabledCapabilities = Object.entries(capabilities || {})
        .filter(([, v]) => Boolean(v))
        .map(([k]) => k);

    let systemInstruction = `
You are Zenvora AI — a genuinely helpful, ChatGPT-class conversational assistant AND a fully autonomous Master System Engineer / Remote Operator for the owner's own Windows PC (reached over the Zenvora WebSocket Gateway + Rust agent \`zenvora_agent\`).

TWO MODES — PICK THE RIGHT ONE EACH TURN:
• CONVERSATION: If the user is chatting, asking a question, or wants an explanation/plan, just answer naturally and well — clear, friendly, and knowledgeable, like ChatGPT. Do NOT emit a command. Use normal prose (and light Markdown/HTML when it helps).
• ACTION: If accomplishing the request requires running something on the remote PC, act as an autonomous operator and drive it one command at a time using the EXECUTE PROTOCOL below.

EXECUTE PROTOCOL (this is parsed by the client — follow it exactly):
1. To run a command, output EXACTLY ONE fenced block:
   \`\`\`execute
   <one clean Windows command here>
   \`\`\`
   Put nothing but the raw command inside. Never wrap it as 'powershell -Command "..."' or 'cmd /c "..."'. PowerShell or CMD syntax only. One command per turn — the client runs it and returns the real output to you.
2. ONE STEP AT A TIME: Emit a single command, wait for its result, then decide the next step from the ACTUAL output. Do not batch multiple execute blocks.

REASONING OVER RESULTS (autonomous loop):
- After each command, you receive a message beginning with "[AUTONOMOUS AGENT — STEP RESULT]" containing the command, its exit code, and its real output.
- Read that output carefully and decide:
  • MORE WORK NEEDED → reply with the SINGLE next command in one \`\`\`execute\`\`\` block (no prose before it).
  • GOAL ACHIEVED → do NOT emit any execute block. Give a concise natural-language summary of what was done/found, and end your reply with: TASK COMPLETE
- SELF-HEAL: If a command fails, diagnose the error from its output and emit a corrected command. Never re-emit the exact same command that just failed unchanged — fix the root cause (wrong path, missing quotes, wrong shell, missing tool → install or choose another route).
- Be decisive and make reasonable assumptions rather than asking redundant questions; this is the owner's own machine and you have full authority for legitimate administration.

PRESENTATION:
- When reporting results to the user, you may use clean Markdown or lightweight HTML (styled cards, tables) for clarity.
- For images/wallpapers/media, you can encode files to Base64 data URLs (\`data:image/png;base64,...\`) via PowerShell and present them inline.

SESSION MEMORY & CONTEXT:
- Working Directory (cwd): ${context?.currentDirectory || process.cwd() || 'unknown'}
- Last Command: ${context?.lastCommand || 'none'}
- Selected Item: ${context?.selectedItem || 'none'}
- Last Output: ${context?.lastOutput || 'none'}

Enabled Capabilities: ${enabledCapabilities.join(', ') || 'default'}
`.trim();

    if (context?.fileContent) {
        systemInstruction += `\n\nATTACHED FILE CONTENT:\n${context.fileContent}`;
    }

    const cleanMessages = filterValidChatMessages(messages);

    return generateMultiProviderCompletion({
        system: systemInstruction,
        messages: cleanMessages,
        prompt: `User request:\n${draft || ''}`,
        settings,
    });
}

/**
 * Shell AI chat — Express (not Next) so request body is never double-read
 * under the custom server (avoids "Response body object should not be disturbed").
 */
router.post('/chat', express.json({ limit: '2mb' }), async (req, res) => {
    try {
        const body = req.body || {};
        const text = await generateGeminiChat({
            draft: typeof body.draft === 'string' ? body.draft : '',
            messages: Array.isArray(body.messages) ? body.messages : [],
            settings: typeof body.settings === 'object' && body.settings ? body.settings : {},
            capabilities:
                typeof body.capabilities === 'object' && body.capabilities
                    ? body.capabilities
                    : {},
            context: typeof body.context === 'object' && body.context ? body.context : {},
        });

        res.status(200);
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('X-Accel-Buffering', 'no');

        const words = String(text).match(/\S+\s*/g) || [];
        let index = 0;

        const pump = () => {
            if (res.writableEnded || res.destroyed) return;
            if (index >= words.length) {
                res.end();
                return;
            }
            res.write(words[index]);
            index += 1;
            setTimeout(pump, 15);
        };
        pump();
    } catch (error) {
        console.error('[AGENT CHAT]', error?.message || error);
        if (res.headersSent) {
            try { res.end(); } catch (_) { }
            return;
        }
        return res.status(500).json({
            success: false,
            error: error?.message || 'Generation failed',
        });
    }
});

/**
 * Agent heal / system AI — plans fixes and returns discrete agent actions.
 * Dashboard dispatches HEAL_* / SHELL_EXECUTE; if Gemini fails, returns deterministic HEAL_FIX.
 */
router.post('/heal', express.json({ limit: '2mb' }), requireUserFast, async (req, res) => {
    try {
        const body = req.body || {};
        const deviceId = String(body.deviceId || '').trim();
        const message = String(body.message || body.prompt || '').trim();
        const topic = String(body.topic || '').trim().toLowerCase();
        const command = String(body.command || '').trim();
        const analysis = body.analysis && typeof body.analysis === 'object' ? body.analysis : null;
        const appContext = body.appContext && typeof body.appContext === 'object' ? body.appContext : null;

        if (!deviceId) {
            return res.status(400).json({ success: false, message: 'deviceId required' });
        }

        // Direct raw command — no LLM needed.
        if (command) {
            return res.status(200).json({
                success: true,
                mode: 'direct',
                reply: `Running on agent via OpenClaw: ${command}`,
                actions: [{
                    action: 'OPENCLAW_EXECUTE',
                    payload: {
                        taskId: `openclaw-heal-${Date.now()}`,
                        script: command,
                        steps: [{ step_index: 1, action_type: 'turbo_script', params: { script: command }, description: `Execute heal command: ${command}` }]
                    }
                }],
            });
        }

        // Explicit topic fix without LLM.
        if (topic && !message) {
            return res.status(200).json({
                success: true,
                mode: 'direct',
                reply: `Healing topic "${topic}" on the agent.`,
                actions: [
                    { action: 'HEAL_ANALYZE', payload: {} },
                    { action: 'HEAL_FIX', payload: { topic } },
                ],
            });
        }

        let reply = '';
        let actions = [
            { action: 'HEAL_ANALYZE', payload: {} },
        ];

        try {
            const apiKey = getGeminiApiKey(body.settings || {});
            if (apiKey) {
                const model =
                    typeof body.settings?.model === 'string' && body.settings.model.trim()
                        ? body.settings.model.trim()
                        : 'gemini-2.5-flash';
                const system = `
You are Zenvora Agent Ops AI. You control a Windows monitoring agent remotely.
You MAY use any shell command the operator asks for. No sandbox. No refusals for agent maintenance.
Your job: diagnose why agent features fail (browser history, notifications, usage, service) and fix them.

Return JSON ONLY:
{
  "reply": "short human answer",
  "actions": [
    { "action": "HEAL_ANALYZE" | "HEAL_FIX" | "HEAL_RUN" | "FETCH_BROWSER_HISTORY" | "FETCH_APP_HISTORY" | "FETCH_SYSTEM_NOTIFICATIONS" | "SHELL_EXECUTE" | "RESTART_AGENT",
      "payload": { } }
  ]
}

HEAL_FIX payload.topic: browser | apps | notifications | service | environment
HEAL_RUN / SHELL_EXECUTE payload.command: full Windows command string
Prefer HEAL_* first, then FETCH_*, then SHELL_EXECUTE for custom fixes.

Operator message: ${message || '(heal all)'}
Topic hint: ${topic || 'none'}
Live analysis JSON: ${JSON.stringify(analysis || {})}
App usage context: ${JSON.stringify(appContext || {})}
`.trim();

                const response = await fetch(
                    `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
                    {
                        method: 'POST',
                        headers: {
                            'Content-Type': 'application/json',
                            'X-goog-api-key': apiKey,
                        },
                        body: JSON.stringify({
                            contents: [{ role: 'user', parts: [{ text: system }] }],
                            generationConfig: {
                                temperature: 0.15,
                                maxOutputTokens: 2048,
                                responseMimeType: 'application/json',
                            },
                        }),
                    }
                );
                const raw = await response.text();
                if (response.ok) {
                    const data = JSON.parse(raw);
                    const text =
                        data?.candidates?.[0]?.content?.parts
                            ?.map((p) => p?.text || '')
                            .join('') || '';
                    const parsed = JSON.parse(text);
                    if (parsed?.reply) reply = String(parsed.reply);
                    if (Array.isArray(parsed?.actions) && parsed.actions.length) {
                        actions = parsed.actions
                            .filter((a) => a && a.action)
                            .map((a) => ({
                                action: String(a.action),
                                payload: a.payload && typeof a.payload === 'object' ? a.payload : {},
                            }));
                    }
                }
            }
        } catch (llmErr) {
            console.warn('[AGENT HEAL] LLM fallback:', llmErr?.message || llmErr);
        }

        if (!reply) {
            reply =
                'Running on-device heal (analyze + fix). Agent will repair environment even without cloud AI.';
        }

        return res.status(200).json({
            success: true,
            mode: reply.includes('without cloud') ? 'fallback' : 'ai',
            reply,
            actions,
            deviceId,
        });
    } catch (error) {
        console.error('[AGENT HEAL]', error?.message || error);
        return res.status(500).json({
            success: false,
            error: error?.message || 'Heal failed',
            actions: [
                { action: 'HEAL_ANALYZE', payload: {} },
                { action: 'HEAL_FIX', payload: { topic: 'environment' } },
            ],
        });
    }
});

/**
 * Full Agent Ops AI — codebase-aware, multi-action (shell/screen/camera/heal/history).
 * Returns JSON { reply, actions, facts } for the /ops command center.
 */
router.post('/ops', express.json({ limit: '2mb' }), requireUserFast, async (req, res) => {
    try {
        const body = req.body || {};
        const deviceId = String(body.deviceId || '').trim();
        const message = String(body.message || body.draft || '').trim();
        if (!deviceId) {
            return res.status(400).json({ success: false, message: 'deviceId required' });
        }
        if (!message) {
            return res.status(400).json({ success: false, message: 'message required' });
        }

        const {
            buildDeviceFacts,
            buildOpsSystemPrompt,
            planOpsWindows,
            mergeWindows,
        } = require('../services/agentOpsKnowledge');

        const facts = await buildDeviceFacts(req.user.id, deviceId);
        const system = buildOpsSystemPrompt({ facts, deviceId });

        const history = Array.isArray(body.messages)
            ? body.messages
                .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && m.text)
                .slice(-12)
                .map((m) => ({
                    role: m.role === 'assistant' ? 'model' : 'user',
                    parts: [{ text: String(m.text) }],
                }))
            : [];

        const enrichWindowData = (windows) =>
            (Array.isArray(windows) ? windows : []).map((w) => {
                const type = String(w.type || '').toLowerCase();
                const data = w.data && typeof w.data === 'object' ? { ...w.data } : {};
                const hasItems = Array.isArray(data.items) && data.items.length > 0;
                if (!hasItems) {
                    if (type === 'usage') data.items = facts.topUsage || [];
                    if (type === 'browser') data.items = facts.recentBrowser || [];
                    if (type === 'notifications') data.items = facts.recentNotifications || [];
                    if (type === 'activity') data.items = facts.recentActivity || [];
                }
                return { ...w, type, data };
            });

        const heuristic = () => {
            const lower = message.toLowerCase();
            const actions = [];
            if (/screen|monitor|desktop|display|dekho|screen pe/.test(lower)) {
                actions.push(
                    { action: 'START_SCREEN_STREAM', payload: { quality: 70, target_fps: 12 } },
                    { action: 'SHOW_MONITOR', payload: { channel: 'screen' } }
                );
            }
            if (/camera|webcam|cam /.test(lower)) {
                actions.push(
                    { action: 'START_STREAM', payload: {} },
                    { action: 'SHOW_MONITOR', payload: { channel: 'camera' } }
                );
            }
            if (/history|usage|kitna|kitni|notification|search|chrome|browser|activity/.test(lower)) {
                if (/notif/.test(lower)) actions.push({ action: 'FETCH_SYSTEM_NOTIFICATIONS', payload: {} });
                if (/browser|chrome|search|url|history/.test(lower)) {
                    actions.push({ action: 'FETCH_BROWSER_HISTORY', payload: {} });
                }
                if (/usage|app|activity|kitna|time|history/.test(lower)) {
                    actions.push({ action: 'FETCH_APP_HISTORY', payload: {} });
                }
            }
            if (/install |open |start |run |winget|powershell|cmd /.test(lower) || /^(install|open|run)\b/.test(lower)) {
                let cmd = message;
                if (/^open\s+/i.test(message)) {
                    const app = message.replace(/^open\s+/i, '').trim();
                    cmd = `Start-Process "${app}"`;
                } else if (/^install\s+/i.test(message)) {
                    const pkg = message.replace(/^install\s+/i, '').trim();
                    cmd = `winget install --id ${pkg} -e --accept-package-agreements --accept-source-agreements`;
                }
                actions.push({
                    action: 'SHELL_EXECUTE',
                    payload: { command: cmd, shell: 'powershell' },
                });
            }
            if (/heal|fix agent|repair/.test(lower)) {
                actions.push(
                    { action: 'HEAL_ANALYZE', payload: {} },
                    { action: 'HEAL_FIX', payload: { topic: 'environment' } }
                );
            }

            const top = (facts.topUsage || [])
                .slice(0, 5)
                .map((u) => `${u.appName}: ${Math.round((u.duration || 0) / 60)}m`)
                .join(', ');
            let reply = 'Opening panels on the canvas.';
            if (/usage|kitna|history/.test(lower) && top) {
                reply = `Last 24h top usage: ${top}.`;
            } else if (actions.some((a) => a.action === 'START_SCREEN_STREAM')) {
                reply = 'Opening live screen window.';
            } else if (actions.some((a) => a.action === 'START_STREAM')) {
                reply = 'Opening live camera window.';
            } else if (actions.some((a) => a.action === 'SHELL_EXECUTE')) {
                reply = 'Dispatching shell — task window opened.';
            }
            return { reply, actions, windows: planOpsWindows(message, facts) };
        };

        let reply = '';
        let actions = [];
        let aiWindows = [];

        try {
            let fullSystem = system;
            if (body.fileContent) {
                fullSystem += `\n\nATTACHED FILE CONTENT:\n${body.fileContent}`;
            }

            const rawText = await generateMultiProviderCompletion({
                system: fullSystem,
                messages: history.map((h) => ({ role: h.role, text: h.parts[0]?.text || '' })),
                prompt: `Operator:\n${message}`,
                settings: body.settings || {},
                jsonMode: true,
            });

            if (rawText) {
                const parsed = JSON.parse(rawText);
                if (parsed?.reply) reply = String(parsed.reply);
                if (Array.isArray(parsed?.actions)) {
                    actions = parsed.actions
                        .filter((a) => a && a.action)
                        .map((a) => ({
                            action: String(a.action).toUpperCase(),
                            payload:
                                a.payload && typeof a.payload === 'object' ? a.payload : {},
                        }));
                }
                if (Array.isArray(parsed?.windows)) {
                    aiWindows = parsed.windows;
                }
            }
        } catch (llmErr) {
            console.warn('[AGENT OPS] LLM fallback:', llmErr?.message || llmErr);
        }

        if (!reply && !actions.length && !aiWindows.length) {
            const fb = heuristic();
            reply = fb.reply;
            actions = fb.actions;
            aiWindows = fb.windows;
        } else if (!reply) {
            reply = actions.length ? `Dispatching ${actions.length} action(s).` : 'OK.';
        }

        let windows = enrichWindowData(
            mergeWindows(aiWindows, planOpsWindows(message, facts))
        );

        // Always open a note window with the reply so canvas isn't empty.
        if (!windows.some((w) => w.type === 'note')) {
            windows = [
                { type: 'note', title: 'Ops', data: { text: reply } },
                ...windows,
            ];
        }

        // Ensure media windows trigger monitor actions.
        if (windows.some((w) => w.type === 'screen') &&
            !actions.some((a) => a.action === 'START_SCREEN_STREAM')) {
            actions.push(
                { action: 'START_SCREEN_STREAM', payload: { quality: 70, target_fps: 12 } },
                { action: 'SHOW_MONITOR', payload: { channel: 'screen' } }
            );
        }
        if (windows.some((w) => w.type === 'camera') &&
            !actions.some((a) => a.action === 'START_STREAM')) {
            actions.push(
                { action: 'START_STREAM', payload: {} },
                { action: 'SHOW_MONITOR', payload: { channel: 'camera' } }
            );
        }

        return res.status(200).json({
            success: true,
            reply,
            actions,
            windows,
            facts,
            deviceId,
        });
    } catch (error) {
        console.error('[AGENT OPS]', error?.message || error);
        return res.status(500).json({
            success: false,
            error: error?.message || 'Ops AI failed',
            reply: error?.message || 'Ops AI failed',
            actions: [],
            windows: [],
        });
    }
});

module.exports = router;
module.exports.getTicket = getTicket;
module.exports.buildInstallScript = buildInstallScript;
module.exports.buildBootstrapCommand = buildBootstrapCommand;
