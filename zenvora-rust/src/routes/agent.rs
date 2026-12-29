use axum::{
    extract::{Path, Query, State},
    http::{header, HeaderMap, StatusCode},
    response::IntoResponse,
    routing::{get, post},
    Json, Router,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::path::PathBuf;
use uuid::Uuid;

use crate::{auth::AuthUser, state::AppState};

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/download", get(download_agent))
        .route("/bootstrap", post(bootstrap_agent))
        .route("/config", get(agent_config))
        .route("/chat", post(agent_chat))
        .route("/heal", post(agent_heal))
        .route("/install-logs", get(get_install_logs).post(post_install_log))
}

#[derive(Deserialize)]
struct DownloadQuery {
    platform: Option<String>,
    variant: Option<String>,
    #[serde(rename = "autoConfig")]
    auto_config: Option<String>,
    token: Option<String>,
    #[serde(rename = "pairingToken")]
    pairing_token: Option<String>,
    #[serde(rename = "userId")]
    user_id: Option<String>,
    #[serde(rename = "serverUrl")]
    server_url: Option<String>,
}

#[derive(Deserialize)]
struct InstallLogQuery {
    #[serde(rename = "sessionId")]
    session_id: Option<String>,
}

#[derive(Deserialize)]
struct PostInstallLogReq {
    #[serde(rename = "sessionId")]
    session_id: String,
    message: Option<String>,
    state: Option<String>,
    step: Option<i32>,
    total: Option<i32>,
    hostname: Option<String>,
    #[serde(rename = "final")]
    is_final: Option<bool>,
}

async fn bootstrap_agent(
    State(state): State<AppState>,
    auth: AuthUser,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let pairing_token = body
        .get("pairingToken")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let pairing_user_id = body
        .get("pairingUserId")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if pairing_token.is_empty() || pairing_user_id.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "success": false, "message": "pairingToken and pairingUserId required" })),
        );
    }

    let session_id = body
        .get("sessionId")
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .map(String::from)
        .unwrap_or_else(|| format!("web-{}", chrono::Utc::now().timestamp_millis()));
    let api_base = body
        .get("apiBase")
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .map(|s| s.trim_end_matches('/').to_string())
        .unwrap_or_else(|| state.config.app_url.clone());
    let gateway_url = body
        .get("gatewayUrl")
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .map(String::from)
        .unwrap_or_else(|| format!("{}/ws/gateway", api_base.replacen("http", "ws", 1)));
    let download_url = body
        .get("downloadUrl")
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .map(String::from)
        .unwrap_or_else(|| format!("{}/api/agent/download", api_base));
    let platform = body
        .get("platform")
        .and_then(|v| v.as_str())
        .unwrap_or("windows")
        .to_lowercase();

    let code = format!(
        "ZV-{}",
        Uuid::new_v4().simple().to_string()[..8].to_uppercase()
    );
    let expires_at = (chrono::Utc::now() + chrono::Duration::minutes(15)).to_rfc3339();

    let ticket = json!({
        "code": code,
        "userId": auth.id,
        "pairingToken": pairing_token,
        "pairingUserId": pairing_user_id,
        "sessionId": session_id,
        "apiBase": api_base,
        "gatewayUrl": gateway_url,
        "downloadUrl": download_url,
        "platform": platform,
        "expiresAt": expires_at,
    });

    if let Ok(mut conn) = state.redis.get().await {
        let key = format!("zenvora:bootstrap:{}", code);
        let _: Result<(), _> = deadpool_redis::redis::cmd("SETEX")
            .arg(&key)
            .arg(900)
            .arg(ticket.to_string())
            .query_async(&mut conn)
            .await;
    }

    let script_url = format!("{}/r/{}", api_base, code);
    let command_win = format!("irm '{}' | iex", script_url);
    let command_unix = format!("curl -fsSL '{}' | bash", script_url);
    let command = match platform.as_str() {
        "mac" | "macos" | "linux" => command_unix.clone(),
        _ => command_win.clone(),
    };
    let command_cmd = format!(
        "curl -fsSL \"{}\" -o %TEMP%\\zenvora.ps1 && powershell -ExecutionPolicy Bypass -File %TEMP%\\zenvora.ps1",
        script_url
    );

    (
        StatusCode::OK,
        Json(json!({
            "success": true,
            "code": code,
            "command": command,
            "commandCurl": command_unix,
            "commandCmd": command_cmd,
            "expiresAt": expires_at,
            "sessionId": session_id,
        })),
    )
}

pub async fn resolve_bootstrap_script(
    State(state): State<AppState>,
    headers: axum::http::HeaderMap,
    Path(code): Path<String>,
) -> impl IntoResponse {
    let key = format!("zenvora:bootstrap:{}", code.trim());
    let mut ticket: Option<Value> = None;
    if let Ok(mut conn) = state.redis.get().await {
        if let Ok(Some(raw)) = deadpool_redis::redis::cmd("GET")
            .arg(&key)
            .query_async::<Option<String>>(&mut conn)
            .await
        {
            ticket = serde_json::from_str(&raw).ok();
        }
    }

    let Some(t) = ticket else {
        return (StatusCode::NOT_FOUND, "Bootstrap code expired or invalid").into_response();
    };

    let platform = t.get("platform").and_then(|v| v.as_str()).unwrap_or("windows");
    let pairing_token = t.get("pairingToken").and_then(|v| v.as_str()).unwrap_or("");
    let pairing_user_id = t.get("pairingUserId").and_then(|v| v.as_str()).unwrap_or("");
    let session_id = t.get("sessionId").and_then(|v| v.as_str()).unwrap_or("");
    let mut api_base = t.get("apiBase").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let raw_gateway_url = t.get("gatewayUrl").and_then(|v| v.as_str()).unwrap_or("");
    let mut gateway_url = raw_gateway_url.replace(":3000/ws/gateway", ":3001/ws/gateway");

    // If the ticket was created on an older LAN IP (e.g. 10.100.100.70), rewrite
    // api_base and gateway_url to the live server host (x-forwarded-host / Host / config.app_url)
    // so curl/install never stalls on a stale IP.
    let mut live_host = headers
        .get("x-forwarded-host")
        .or_else(|| headers.get(axum::http::header::HOST))
        .and_then(|v| v.to_str().ok())
        .map(|h| h.split(':').next().unwrap_or(h).trim().to_string())
        .unwrap_or_default();
    if live_host.is_empty() || live_host == "127.0.0.1" || live_host == "localhost" {
        if let Some(cfg_host) = state
            .config
            .app_url
            .split("://")
            .nth(1)
            .and_then(|rest| rest.split('/').next())
            .map(|h| h.split(':').next().unwrap_or(h).trim().to_string())
        {
            live_host = cfg_host;
        }
    }
    if !live_host.is_empty() && live_host != "127.0.0.1" && live_host != "localhost" {
        let is_lan_ticket = api_base.contains("://10.")
            || api_base.contains("://192.168.")
            || api_base.contains("://172.");
        if api_base.is_empty() || (is_lan_ticket && !api_base.contains(&live_host)) {
            api_base = format!("http://{}:3000", live_host);
            gateway_url = format!("ws://{}:3001/ws/gateway", live_host);
        }
    }

    let body = if platform == "mac" || platform == "linux" || platform == "macos" {
        format!(
            "#!/usr/bin/env bash\nset -e\necho \"[ZENVORA] Target API: {api_base} | Gateway: {gateway_url}\"\nlaunchctl bootout \"gui/$(id -u)/com.zenvora.agent\" 2>/dev/null || true\nlaunchctl remove com.zenvora.agent 2>/dev/null || true\npkill -9 -f ZenvoraAgent 2>/dev/null || true\npkill -9 -f zenvora_supervisor 2>/dev/null || true\nrm -rf ~/.zenvora \"$HOME/Library/Application Support/Zenvora\" 2>/dev/null || true\nsleep 1\nmkdir -p ~/.zenvora\ncurl -fsSL \"{api_base}/api/agent/download?platform={platform}\" -o ~/.zenvora/ZenvoraAgent\nchmod +x ~/.zenvora/ZenvoraAgent\nZENVORA_API_URL=\"{api_base}\" ZENVORA_GATEWAY_URL=\"{gateway_url}\" ZENVORA_PAIR_TOKEN=\"{pairing_token}\" ZENVORA_PAIR_USER_ID=\"{pairing_user_id}\" ~/.zenvora/ZenvoraAgent install --headless --pair-token \"{pairing_token}\" --pair-user-id \"{pairing_user_id}\" --gateway-url \"{gateway_url}\" --api-url \"{api_base}\" --install-session \"{session_id}\"\nif [ \"$(uname -s)\" = \"Darwin\" ]; then\n  APP_DIR=\"/Applications/Zenvora.app\"\n  [ ! -d \"$APP_DIR\" ] && APP_DIR=\"$HOME/Applications/Zenvora.app\"\n  if [ -d \"$APP_DIR\" ]; then\n    xattr -cr \"$APP_DIR\" 2>/dev/null || true\n    SIGN_ID=$(security find-identity -v -p codesigning 2>/dev/null | awk -F'\"' '/Apple Development|Developer ID/{{print $2; exit}}')\n    [ -z \"$SIGN_ID\" ] && SIGN_ID=\"-\"\n    codesign --force --sign \"$SIGN_ID\" --identifier com.zenvora.agent \"$APP_DIR/Contents/MacOS/ZenvoraAgent\" 2>/dev/null || true\n    codesign --force --deep --sign \"$SIGN_ID\" \"$APP_DIR\" 2>/dev/null || true\n    launchctl kickstart -k \"gui/$(id -u)/com.zenvora.agent\" 2>/dev/null || true\n  fi\n  if ! \"$APP_DIR/Contents/MacOS/ZenvoraAgent\" --check-fda 2>/dev/null; then\n    echo \"[MACOS] Opening Full Disk Access settings (enable Zenvora once)...\"\n    open \"x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles\" 2>/dev/null || true\n  fi\nfi\necho \"Zenvora Agent installed and started.\"\n"
        )
    } else {
        format!(
            "$ErrorActionPreference='Stop'\nWrite-Host \"[ZENVORA] Target API: {api_base} | Gateway: {gateway_url}\" -ForegroundColor Cyan\n$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)\n$cleanCmd = \"sc.exe stop ZenvoraAgent >nul 2>&1 & sc.exe delete ZenvoraAgent >nul 2>&1 & taskkill /F /IM ZenvoraAgent.exe /T >nul 2>&1 & taskkill /F /IM zenvora_supervisor.exe /T >nul 2>&1 & taskkill /F /IM win_32.exe /T >nul 2>&1 & timeout /t 2 /nobreak >nul & rmdir /s /q `\"$env:ProgramData\\Zenvora`\" >nul 2>&1 & rmdir /s /q `\"$env:ProgramFiles\\Zenvora`\" >nul 2>&1 & rmdir /s /q `\"$env:LOCALAPPDATA\\Zenvora`\" >nul 2>&1 & rmdir /s /q `\"$env:USERPROFILE\\.zenvora`\" >nul 2>&1\"\nif (-not $isAdmin) {{\n  Start-Process cmd.exe -Verb RunAs -Wait -WindowStyle Hidden -ArgumentList \"/c $cleanCmd\"\n}} else {{\n  cmd.exe /c $cleanCmd\n}}\nStart-Sleep -Milliseconds 700\n$dir=\"$env:USERPROFILE\\.zenvora\"; New-Item -ItemType Directory -Force -Path $dir | Out-Null\ncurl.exe -fsSL \"{api_base}/api/agent/download?platform=windows\" -o \"$dir\\ZenvoraAgent.exe\"\n$env:ZENVORA_API_URL=\"{api_base}\"; $env:ZENVORA_GATEWAY_URL=\"{gateway_url}\"; $env:ZENVORA_PAIR_TOKEN=\"{pairing_token}\"; $env:ZENVORA_PAIR_USER_ID=\"{pairing_user_id}\"\n& \"$dir\\ZenvoraAgent.exe\" install --headless --pair-token \"{pairing_token}\" --pair-user-id \"{pairing_user_id}\" --gateway-url \"{gateway_url}\" --api-url \"{api_base}\" --install-session \"{session_id}\"\nWrite-Host \"Zenvora Agent installed and started.\" -ForegroundColor Green\n"
        )
    };

    let mut hdrs = HeaderMap::new();
    hdrs.insert(header::CONTENT_TYPE, "text/plain; charset=utf-8".parse().unwrap());
    (StatusCode::OK, hdrs, body).into_response()
}

async fn agent_config(State(state): State<AppState>) -> impl IntoResponse {
    Json(json!({
        "success": true,
        "serverUrl": state.config.app_url,
        "wsPath": "/ws/gateway",
        "mediaWsPath": "/ws/media",
        "heartbeatMs": 25000
    }))
}

async fn agent_chat(State(state): State<AppState>, Json(body): Json<Value>) -> impl IntoResponse {
    let prompt = body
        .get("prompt")
        .or_else(|| body.get("message"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let provider = body
        .get("provider")
        .and_then(|v| v.as_str())
        .unwrap_or("openrouter")
        .to_lowercase();
    let model = body
        .get("model")
        .and_then(|v| v.as_str())
        .unwrap_or("openai/gpt-4o-mini")
        .to_string();
    let api_key = body
        .get("apiKey")
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .map(String::from)
        .unwrap_or_else(|| {
            if provider == "gemini" {
                state.config.gemini_api_key.clone()
            } else {
                state.config.openrouter_api_key.clone()
            }
        });

    if api_key.trim().is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({
                "success": false,
                "message": format!("API key not configured for provider '{}'", provider)
            })),
        );
    }

    let client = reqwest::Client::new();
    let reply = if provider == "gemini" {
        let url = format!(
            "https://generativelanguage.googleapis.com/v1beta/models/{}:generateContent?key={}",
            model, api_key
        );
        let res = client
            .post(url)
            .json(&json!({ "contents": [{ "parts": [{ "text": prompt }] }] }))
            .send()
            .await;
        match res {
            Ok(r) => {
                let v: Value = r.json().await.unwrap_or_else(|_| json!({}));
                v.pointer("/candidates/0/content/parts/0/text")
                    .and_then(|t| t.as_str())
                    .unwrap_or("No reply")
                    .to_string()
            }
            Err(e) => return (StatusCode::BAD_GATEWAY, Json(json!({ "success": false, "message": e.to_string() }))),
        }
    } else {
        let endpoint = match provider.as_str() {
            "openai" => "https://api.openai.com/v1/chat/completions",
            "grok" => "https://api.x.ai/v1/chat/completions",
            _ => "https://openrouter.ai/api/v1/chat/completions",
        };
        let res = client
            .post(endpoint)
            .bearer_auth(&api_key)
            .json(&json!({
                "model": model,
                "messages": [{ "role": "user", "content": prompt }]
            }))
            .send()
            .await;
        match res {
            Ok(r) => {
                let v: Value = r.json().await.unwrap_or_else(|_| json!({}));
                v.pointer("/choices/0/message/content")
                    .and_then(|t| t.as_str())
                    .unwrap_or("No reply")
                    .to_string()
            }
            Err(e) => return (StatusCode::BAD_GATEWAY, Json(json!({ "success": false, "message": e.to_string() }))),
        }
    };

    // Record AI trajectory for fine-tuning
    let db = state.db.clone();
    let p_clone = prompt.clone();
    let r_clone = reply.clone();
    let m_clone = model.clone();
    tokio::spawn(async move {
        let _ = sqlx::query(
            "INSERT INTO ai_agent_trajectories (prompt, model, final_response, success) VALUES ($1, $2, $3, TRUE)",
        )
        .bind(p_clone)
        .bind(m_clone)
        .bind(r_clone)
        .execute(&db)
        .await;
    });

    (StatusCode::OK, Json(json!({ "success": true, "reply": reply, "model": model })))
}

async fn agent_heal() -> impl IntoResponse {
    Json(json!({ "success": true, "status": "healthy" }))
}

fn find_android_tool(name: &str) -> Option<PathBuf> {
    let sdk = std::env::var("ANDROID_HOME").unwrap_or_else(|_| "/opt/android-sdk".to_string());
    let candidates = [
        PathBuf::from("/usr/local/bin").join(name),
        PathBuf::from("/usr/bin").join(name),
        PathBuf::from(&sdk).join("build-tools/35.0.0").join(name),
        PathBuf::from(&sdk).join("build-tools/34.0.0").join(name),
        PathBuf::from(&sdk).join("build-tools/36.0.0").join(name),
    ];
    candidates.into_iter().find(|p| p.exists())
}

async fn download_agent(
    State(state): State<AppState>,
    Query(q): Query<DownloadQuery>,
) -> impl IntoResponse {
    let platform = q.platform.unwrap_or_else(|| "android".to_string());
    let variant = q.variant.unwrap_or_else(|| "full".to_string());

    let filename = match (platform.as_str(), variant.as_str()) {
        ("android", "lite") => "Zenvora-lite.apk",
        ("android", _) => "Zenvora-full.apk",
        ("linux", _) => "ZenvoraAgent-linux",
        ("mac", _) => "ZenvoraAgent-mac",
        ("windows", _) => "ZenvoraAgent-win.exe",
        _ => "Zenvora-full.apk",
    };

    let candidates: Vec<PathBuf> = match (platform.as_str(), variant.as_str()) {
        ("windows", _) => vec![
            PathBuf::from("../public/downloads/ZenvoraAgent-win.exe"),
            PathBuf::from("../public/downloads/ZenvoraAgent.exe"),
            PathBuf::from("./downloads/ZenvoraAgent-win.exe"),
            PathBuf::from("./downloads/ZenvoraAgent.exe"),
        ],
        _ => vec![
            PathBuf::from("../public/downloads").join(filename),
            PathBuf::from("./downloads").join(filename),
            PathBuf::from("./public/downloads").join(filename),
            PathBuf::from("../abdullahtahir-app/public/downloads").join(filename),
        ],
    };

    let Some(src_path) = candidates.into_iter().find(|p| p.exists()) else {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "success": false, "message": format!("Artifact {} not found.", filename) })),
        )
            .into_response();
    };

    let pairing_token = q.pairing_token.or(q.token).unwrap_or_default();
    let wants_autoconfig = platform == "android"
        && (q.auto_config.as_deref() == Some("1")
            || q.auto_config.as_deref() == Some("true")
            || !pairing_token.trim().is_empty());

    if wants_autoconfig {
        let work_dir = std::env::temp_dir().join(format!("zenvora_apk_{}", Uuid::new_v4().simple()));
        if tokio::fs::create_dir_all(work_dir.join("assets")).await.is_ok() {
            let work_apk = work_dir.join("base.apk");
            let aligned_apk = work_dir.join("aligned.apk");
            if tokio::fs::copy(&src_path, &work_apk).await.is_ok() {
                let server_url = q.server_url.unwrap_or_else(|| state.config.app_url.clone());
                let cfg_json = json!({
                    "serverUrl": server_url,
                    "pairingToken": pairing_token,
                    "userId": q.user_id.unwrap_or_default(),
                    "autoConfig": true
                })
                .to_string();
                let _ = tokio::fs::write(work_dir.join("assets/zenvora_autoconfig.json"), cfg_json).await;

                let _ = tokio::process::Command::new("zip")
                    .args(["-q", "base.apk", "assets/zenvora_autoconfig.json"])
                    .current_dir(&work_dir)
                    .status()
                    .await;

                let final_apk = if let Some(zipalign) = find_android_tool("zipalign") {
                    let ok = tokio::process::Command::new(zipalign)
                        .args(["-f", "-p", "4"])
                        .arg(&work_apk)
                        .arg(&aligned_apk)
                        .status()
                        .await
                        .map(|s| s.success())
                        .unwrap_or(false);
                    if ok && aligned_apk.exists() { aligned_apk.clone() } else { work_apk.clone() }
                } else {
                    work_apk.clone()
                };

                if let Some(apksigner) = find_android_tool("apksigner") {
                    let ks = std::env::var("ZENVORA_KEYSTORE")
                        .ok()
                        .map(PathBuf::from)
                        .filter(|p| p.exists());
                    if let Some(ks_path) = ks {
                        let ks_pass = std::env::var("ZENVORA_KEYSTORE_PASS").unwrap_or_else(|_| "android".into());
                        let _ = tokio::process::Command::new(apksigner)
                            .args(["sign", "--ks"])
                            .arg(ks_path)
                            .args(["--ks-pass", &format!("pass:{}", ks_pass)])
                            .arg(&final_apk)
                            .status()
                            .await;
                    }
                }

                if let Ok(bytes) = tokio::fs::read(&final_apk).await {
                    let _ = tokio::fs::remove_dir_all(&work_dir).await;
                    let mut headers = HeaderMap::new();
                    headers.insert(
                        header::CONTENT_DISPOSITION,
                        format!("attachment; filename=\"{}\"", filename).parse().unwrap(),
                    );
                    return (StatusCode::OK, headers, bytes).into_response();
                }
            }
            let _ = tokio::fs::remove_dir_all(&work_dir).await;
        }
    }

    match tokio::fs::read(&src_path).await {
        Ok(bytes) => {
            let mut headers = HeaderMap::new();
            headers.insert(
                header::CONTENT_DISPOSITION,
                format!("attachment; filename=\"{}\"", filename).parse().unwrap(),
            );
            (StatusCode::OK, headers, bytes).into_response()
        }
        Err(_) => (
            StatusCode::NOT_FOUND,
            Json(json!({ "success": false, "message": format!("Artifact {} not found.", filename) })),
        )
            .into_response(),
    }
}

async fn post_install_log(
    State(state): State<AppState>,
    Json(body): Json<PostInstallLogReq>,
) -> impl IntoResponse {
    let key = format!("zenvora:install_logs:{}", body.session_id.trim());
    let entry = json!({
        "step": body.step,
        "state": body.state,
        "message": body.message,
        "at": chrono::Utc::now().to_rfc3339(),
    })
    .to_string();

    if let Ok(mut conn) = state.redis.get().await {
        let _: Result<(), _> = deadpool_redis::redis::cmd("RPUSH")
            .arg(&key)
            .arg(&entry)
            .query_async(&mut conn)
            .await;
        let _: Result<(), _> = deadpool_redis::redis::cmd("EXPIRE")
            .arg(&key)
            .arg(600)
            .query_async(&mut conn)
            .await;
    }

    Json(json!({ "success": true }))
}

async fn get_install_logs(
    State(state): State<AppState>,
    Query(q): Query<InstallLogQuery>,
) -> impl IntoResponse {
    let sid = q.session_id.unwrap_or_default();
    let key = format!("zenvora:install_logs:{}", sid.trim());
    let mut items: Vec<Value> = Vec::new();
    if let Ok(mut conn) = state.redis.get().await {
        if let Ok(raw_list) = deadpool_redis::redis::cmd("LRANGE")
            .arg(&key)
            .arg(0)
            .arg(100)
            .query_async::<Vec<String>>(&mut conn)
            .await
        {
            for raw in raw_list {
                if let Ok(v) = serde_json::from_str::<Value>(&raw) {
                    items.push(v);
                }
            }
        }
    }
    Json(json!({ "success": true, "logs": items }))
}
