#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DEFAULT_IP="$(ipconfig getifaddr en0 2>/dev/null || ifconfig | awk '/inet / && $2!="127.0.0.1"{print $2; exit}')"
[ -z "${DEFAULT_IP}" ] && DEFAULT_IP="192.168.100.32"

read -rp "Enter Server IP [${DEFAULT_IP}]: " INPUT_IP
NEW_IP="${INPUT_IP:-$DEFAULT_IP}"

read -rp "Enter Rust Backend Port [3001]: " INPUT_RUST_PORT
RUST_PORT="${INPUT_RUST_PORT:-3001}"

read -rp "Enter Next.js Web Port [3000]: " INPUT_WEB_PORT
WEB_PORT="${INPUT_WEB_PORT:-3000}"

echo ""
echo "==> Applying IP=${NEW_IP}, RustPort=${RUST_PORT}, WebPort=${WEB_PORT}"

# 1. Update .env
ENV_FILE="${ROOT_DIR}/.env"
if [ -f "${ENV_FILE}" ]; then
  python3 - "$ENV_FILE" "$NEW_IP" "$RUST_PORT" "$WEB_PORT" <<'PY'
import re, sys
path, ip, rport, wport = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4]
txt = open(path, 'r', encoding='utf-8').read()
repls = {
    'PORT': wport,
    'RUST_BACKEND_URL': f'http://127.0.0.1:{rport}',
    'NEXTAUTH_URL': f'http://{ip}:{wport}/',
    'NEXT_PUBLIC_APP_URL': f'http://{ip}:{wport}/',
    'NEXT_PUBLIC_API_URL': f'http://{ip}:{wport}/',
    'ZENVORA_API_URL': f'http://{ip}:{wport}/',
    'NEXT_PUBLIC_GATEWAY_URL': f'ws://{ip}:{rport}/ws/gateway',
    'ZENVORA_GATEWAY_URL': f'ws://{ip}:{rport}/ws/gateway',
    'NEXT_PUBLIC_MEDIA_URL': f'ws://{ip}:{rport}/ws/media',
    'ZENVORA_AGENT_DOWNLOAD_URL': f'http://{ip}:{wport}/api/agent/download',
}
for k, v in repls.items():
    if re.search(rf'^{k}=.*$', txt, flags=re.M):
        txt = re.sub(rf'^{k}=.*$', f'{k}={v}', txt, flags=re.M)
    else:
        txt += f'\n{k}={v}'
open(path, 'w', encoding='utf-8').write(txt)
print('[OK] Updated .env')
PY
fi

# 2. Update Flutter ServerConfig
FLUTTER_CFG="${ROOT_DIR}/zenvora-flutter/lib/services/server_config.dart"
if [ -f "${FLUTTER_CFG}" ]; then
  python3 - "$FLUTTER_CFG" "$NEW_IP" "$RUST_PORT" <<'PY'
import re, sys
p, ip, port = sys.argv[1], sys.argv[2], sys.argv[3]
s = open(p, 'r', encoding='utf-8').read()
s = re.sub(r"defaultServerUrl\s*=\s*'[^']*'", f"defaultServerUrl = 'http://{ip}:{port}'", s)
open(p, 'w', encoding='utf-8').write(s)
print('[OK] Updated Flutter server_config.dart')
PY
fi

# 3. Update Android Agent configs
AGENT_APP_CFG="${ROOT_DIR}/android-agent-kotlin/src/main/java/com/zenvora/agent/AppConfig.kt"
AGENT_JSON="${ROOT_DIR}/android-agent-kotlin/src/main/assets/zenvora_config.json"
AGENT_MAIN="${ROOT_DIR}/android-agent-kotlin/src/main/java/com/zenvora/agent/activity/MainActivity.kt"
if [ -f "${AGENT_APP_CFG}" ]; then
  python3 - "$AGENT_APP_CFG" "$AGENT_JSON" "$AGENT_MAIN" "$NEW_IP" "$RUST_PORT" <<'PY'
import re, sys, json
cfg_p, json_p, main_p, ip, port = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4], sys.argv[5]
s = open(cfg_p, 'r', encoding='utf-8').read()
s = re.sub(r'const val SERVER_URL = "[^"]*"', f'const val SERVER_URL = "http://{ip}:{port}"', s)
open(cfg_p, 'w', encoding='utf-8').write(s)

d = json.load(open(json_p, 'r', encoding='utf-8'))
d['gateway_url'] = f'ws://{ip}:{port}/ws/gateway'
d['api_url'] = f'http://{ip}:{port}'
json.dump(d, open(json_p, 'w', encoding='utf-8'), indent=2)

m = open(main_p, 'r', encoding='utf-8').read()
m = re.sub(r'hint = "http://[^"]*"', f'hint = "http://{ip}:{port}"', m)
open(main_p, 'w', encoding='utf-8').write(m)
print('[OK] Updated Android Agent configs')
PY
fi

# 4. Rebuild & restart Rust backend
echo "==> Building zenvora-rust..."
(cd "${ROOT_DIR}/zenvora-rust" && cargo build --release)
pkill -9 -f zenvora-server 2>/dev/null || true
sleep 1
nohup "${ROOT_DIR}/zenvora-rust/target/release/zenvora-server" > /tmp/zenvora-rust.log 2>&1 &
echo "[OK] zenvora-rust restarted on port ${RUST_PORT}"

# 5. Rebuild & restart Next.js web
echo "==> Building Next.js..."
(cd "${ROOT_DIR}" && npm run build)
pkill -9 -f "server.js" 2>/dev/null || true
sleep 1
nohup bash -c "cd '${ROOT_DIR}' && npm run start" > /tmp/zenvora-web.log 2>&1 &
echo "[OK] Next.js restarted on port ${WEB_PORT}"

# 5b. Rebuild zenvora_agent binaries (Mac, Windows .exe, Linux) into public/downloads/
DL_DIR="${ROOT_DIR}/public/downloads"
mkdir -p "${DL_DIR}"
echo "==> Building zenvora_agent (macOS)..."
(cd "${ROOT_DIR}/zenvora_agent" && cargo build --release)
cp -f "${ROOT_DIR}/zenvora_agent/target/release/zenvora_agent" "${DL_DIR}/ZenvoraAgent-mac" 2>/dev/null || true
if rustup target list --installed 2>/dev/null | grep -q "x86_64-pc-windows-gnu"; then
  echo "==> Building zenvora_agent (Windows .exe)..."
  (cd "${ROOT_DIR}/zenvora_agent" && cargo build --release --target x86_64-pc-windows-gnu) && \
    cp -f "${ROOT_DIR}/zenvora_agent/target/x86_64-pc-windows-gnu/release/zenvora_agent.exe" "${DL_DIR}/ZenvoraAgent-win.exe" || true
fi
if rustup target list --installed 2>/dev/null | grep -q "x86_64-unknown-linux-musl"; then
  echo "==> Building zenvora_agent (Linux)..."
  (cd "${ROOT_DIR}/zenvora_agent" && cargo build --release --target x86_64-unknown-linux-musl) && \
    cp -f "${ROOT_DIR}/zenvora_agent/target/x86_64-unknown-linux-musl/release/zenvora_agent" "${DL_DIR}/ZenvoraAgent-linux" || true
fi

# 6. Rebuild & install Android Agent + Flutter App if ADB device connected
ADB_DEV="$(adb devices | awk 'NR>1 && $2=="device"{print $1; exit}')"
echo "==> Building Android Agent APK..."
(cd "${ROOT_DIR}/android-agent-kotlin" && ./gradlew assembleFullRelease)
if [ -n "${ADB_DEV}" ]; then
  adb -s "${ADB_DEV}" install -r "${ROOT_DIR}/android-agent-kotlin/build/outputs/apk/full/release/android-agent-kotlin-full-release.apk"
  adb -s "${ADB_DEV}" shell monkey -p com.zv.app -c android.intent.category.LAUNCHER 1 >/dev/null 2>&1 || true
  echo "[OK] Installed Android Agent on ${ADB_DEV}"
fi

echo "==> Building Flutter App APK..."
(cd "${ROOT_DIR}/zenvora-flutter" && flutter build apk --release)
if [ -n "${ADB_DEV}" ]; then
  adb -s "${ADB_DEV}" install -r "${ROOT_DIR}/zenvora-flutter/build/app/outputs/flutter-apk/app-release.apk"
  adb -s "${ADB_DEV}" shell monkey -p com.zenvora.app.zenvora_app -c android.intent.category.LAUNCHER 1 >/dev/null 2>&1 || true
  echo "[OK] Installed Flutter App on ${ADB_DEV}"
fi

echo ""
echo "==> All done! Web: http://${NEW_IP}:${WEB_PORT} | Rust: http://${NEW_IP}:${RUST_PORT}"
