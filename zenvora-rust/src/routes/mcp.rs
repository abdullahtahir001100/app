use axum::{
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode},
    response::{
        sse::{Event, KeepAlive, Sse},
        IntoResponse,
    },
    routing::{delete, get, patch},
    Json, Router,
};
use futures_util::stream::{self, Stream, StreamExt};
use std::convert::Infallible;
use rand::Rng;
use serde::Deserialize;
use serde_json::{json, Value};
use std::time::{Duration, Instant};
use tokio::sync::oneshot;
use uuid::Uuid;

use crate::{
    auth::{hash_sha256_prefixed, AuthUser},
    state::{AgentConn, AppState},
};

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/", get(mcp_sse).post(mcp_rpc))
        .route("/tokens", get(list_tokens).post(create_token))
        .route("/tokens/:id", delete(delete_token))
        .route("/logs", get(list_mcp_logs))
        .route("/admin/overview", get(mcp_admin_overview))
        .route("/admin/tokens/:id", patch(patch_admin_token))
        .route("/admin/logs", delete(clear_mcp_logs))
}

#[derive(Deserialize)]
struct McpRpcReq {
    jsonrpc: Option<String>,
    id: Option<Value>,
    method: String,
    params: Option<Value>,
}

#[derive(Deserialize)]
struct CreateTokenReq {
    label: Option<String>,
    #[serde(rename = "expiresInDays")]
    expires_in_days: Option<i64>,
}

fn encode_base64(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(((input.len() + 2) / 3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((n >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((n >> 12) & 0x3f) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[((n >> 6) & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[(n & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

async fn list_tokens(State(state): State<AppState>, auth: AuthUser) -> impl IntoResponse {
    let rows = sqlx::query_as::<_, (Uuid, String, Option<String>, Option<chrono::DateTime<chrono::Utc>>, Option<chrono::DateTime<chrono::Utc>>, chrono::DateTime<chrono::Utc>)>(
        "SELECT id, label, token_plain, expires_at, last_used_at, created_at FROM mcp_tokens WHERE user_id = $1 ORDER BY created_at DESC",
    )
    .bind(auth.id)
    .fetch_all(&state.db)
    .await
    .unwrap_or_default();

    let tokens: Vec<Value> = rows
        .into_iter()
        .map(|(id, label, token_plain, expires_at, last_used, created_at)| {
            let short_id: String = id.to_string().chars().take(8).collect();
            let prefix = token_plain
                .as_deref()
                .map(|t| t.chars().take(12).collect::<String>())
                .unwrap_or_else(|| format!("zmcp_{}", short_id));
            json!({
                "id": id,
                "label": label,
                "prefix": prefix,
                "token": token_plain,
                "expiresAt": expires_at.map(|d| d.to_rfc3339()),
                "lastUsedAt": last_used.map(|d| d.to_rfc3339()),
                "createdAt": created_at.to_rfc3339(),
            })
        })
        .collect();
    Json(json!({ "success": true, "tokens": tokens }))
}

async fn create_token(
    State(state): State<AppState>,
    auth: AuthUser,
    Json(body): Json<CreateTokenReq>,
) -> impl IntoResponse {
    let raw_token = {
        let mut rng = rand::thread_rng();
        let suffix: u64 = rng.gen();
        format!("zmcp_{}_{:016x}", Uuid::new_v4().simple(), suffix)
    };
    let token_hash = hash_sha256_prefixed(&raw_token);
    let label = body.label.unwrap_or_else(|| "MCP Client Token".to_string());
    let expires_at = body
        .expires_in_days
        .filter(|d| *d > 0)
        .map(|d| chrono::Utc::now() + chrono::Duration::days(d));

    let res = sqlx::query_scalar::<_, Uuid>(
        "INSERT INTO mcp_tokens (user_id, label, token_hash, token_plain, expires_at) VALUES ($1, $2, $3, $4, $5) RETURNING id",
    )
    .bind(auth.id)
    .bind(&label)
    .bind(&token_hash)
    .bind(&raw_token)
    .bind(expires_at)
    .fetch_one(&state.db)
    .await;

    match res {
        Ok(id) => {
            let prefix: String = raw_token.chars().take(12).collect();
            let exp_iso = expires_at.map(|d| d.to_rfc3339());
            (
                StatusCode::CREATED,
                Json(json!({
                    "success": true,
                    "id": id,
                    "label": label,
                    "prefix": prefix,
                    "token": raw_token,
                    "expiresAt": exp_iso,
                    "record": {
                        "id": id,
                        "label": label,
                        "prefix": prefix,
                        "token": raw_token,
                        "expiresAt": exp_iso,
                    }
                })),
            )
        }
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "success": false, "error": e.to_string() })),
        ),
    }
}

async fn delete_token(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<Uuid>,
) -> impl IntoResponse {
    let _ = sqlx::query("DELETE FROM mcp_tokens WHERE id = $1 AND user_id = $2")
        .bind(id)
        .bind(auth.id)
        .execute(&state.db)
        .await;
    Json(json!({ "success": true }))
}

async fn list_mcp_logs(State(state): State<AppState>, auth: AuthUser) -> impl IntoResponse {
    let see_all = auth.role == "admin" && auth.admin_unlocked;
    let rows = sqlx::query_as::<_, (i64, String, Option<String>, String, i32, Value, chrono::DateTime<chrono::Utc>)>(
        "SELECT id, method, tool_name, status, duration_ms, COALESCE(payload, '{}'::jsonb), created_at FROM mcp_logs
         WHERE ($1 OR user_id = $2) ORDER BY created_at DESC LIMIT 200",
    )
    .bind(see_all)
    .bind(auth.id)
    .fetch_all(&state.db)
    .await
    .unwrap_or_default();

    let logs: Vec<Value> = rows
        .into_iter()
        .map(|(id, method, tool, status, dur, payload, at)| {
            let dev_id = payload
                .get("deviceId")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            json!({
                "id": id,
                "method": method,
                "toolName": tool,
                "status": status,
                "success": status != "error",
                "durationMs": dur,
                "deviceId": dev_id,
                "createdAt": at.to_rfc3339()
            })
        })
        .collect();
    Json(json!({ "success": true, "logs": logs }))
}

#[derive(Deserialize)]
struct AdminOverviewQuery {
    limit: Option<i64>,
    status: Option<String>,
    q: Option<String>,
    from: Option<String>,
    to: Option<String>,
}

async fn mcp_admin_overview(
    State(state): State<AppState>,
    auth: AuthUser,
    Query(q): Query<AdminOverviewQuery>,
) -> impl IntoResponse {
    if auth.role != "admin" {
        return (StatusCode::FORBIDDEN, Json(json!({ "success": false })));
    }
    let limit = q.limit.unwrap_or(200).clamp(1, 300);
    let status_filter = q.status.as_deref().filter(|s| *s == "ok" || *s == "error");
    let search_filter = q.q.as_deref().map(str::trim).filter(|s| !s.is_empty());

    let token_rows = sqlx::query_as::<_, (
        Uuid,
        Uuid,
        String,
        String,
        String,
        String,
        Option<String>,
        bool,
        Option<chrono::DateTime<chrono::Utc>>,
        Option<chrono::DateTime<chrono::Utc>>,
        Option<chrono::DateTime<chrono::Utc>>,
        chrono::DateTime<chrono::Utc>,
    )>(
        "SELECT m.id, m.user_id, u.name, u.email, u.role, m.label, m.token_plain,
                m.allow_destructive, m.last_used_at, m.revoked_at, m.expires_at, m.created_at
         FROM mcp_tokens m
         JOIN users u ON u.id = m.user_id
         ORDER BY m.created_at DESC",
    )
    .fetch_all(&state.db)
    .await
    .unwrap_or_default();

    let total_tokens = token_rows.len() as i64;
    let active_tokens = token_rows.iter().filter(|r| r.9.is_none()).count() as i64;
    let tokens: Vec<Value> = token_rows
        .into_iter()
        .map(|(id, uid, uname, uemail, urole, label, token_plain, allow_destructive, last_used, revoked_at, expires_at, created_at)| {
            let short_id: String = id.to_string().chars().take(8).collect();
            let prefix = token_plain
                .as_deref()
                .map(|t| t.chars().take(12).collect::<String>())
                .unwrap_or_else(|| format!("zmcp_{}", short_id));
            json!({
                "id": id,
                "userId": uid,
                "userName": uname,
                "userEmail": uemail,
                "userRole": urole,
                "label": label,
                "prefix": prefix,
                "scopes": ["devices:read", "devices:control", "files:rw", "media:capture"],
                "allowDestructive": allow_destructive,
                "lastUsedAt": last_used.map(|d| d.to_rfc3339()),
                "revokedAt": revoked_at.map(|d| d.to_rfc3339()),
                "expiresAt": expires_at.map(|d| d.to_rfc3339()),
                "createdAt": created_at.to_rfc3339(),
            })
        })
        .collect();

    let log_rows = sqlx::query_as::<_, (
        i64,
        Option<Uuid>,
        Option<String>,
        String,
        Option<String>,
        String,
        i32,
        Value,
        chrono::DateTime<chrono::Utc>,
    )>(
        "SELECT l.id, l.user_id, u.email, l.method, l.tool_name, l.status, l.duration_ms, l.payload, l.created_at
         FROM mcp_logs l
         LEFT JOIN users u ON u.id = l.user_id
         WHERE ($1::text IS NULL OR l.status = $1)
           AND ($2::text IS NULL OR COALESCE(l.tool_name, '') ILIKE '%' || $2 || '%'
                OR COALESCE(u.email, '') ILIKE '%' || $2 || '%'
                OR COALESCE(l.payload->>'deviceId', '') ILIKE '%' || $2 || '%')
         ORDER BY l.created_at DESC
         LIMIT $3",
    )
    .bind(status_filter)
    .bind(search_filter)
    .bind(limit)
    .fetch_all(&state.db)
    .await
    .unwrap_or_default();

    let logs: Vec<Value> = log_rows
        .into_iter()
        .map(|(id, uid, uemail, method, tool_name, status, duration_ms, payload, created_at)| {
            json!({
                "_id": id.to_string(),
                "userId": uid,
                "userEmail": uemail.unwrap_or_default(),
                "method": method,
                "toolName": tool_name.unwrap_or_else(|| method.clone()),
                "deviceId": payload.get("deviceId").and_then(|v| v.as_str()),
                "requestArgs": payload.get("requestArgs"),
                "responsePayload": payload.get("responsePayload"),
                "errorMessage": payload.get("errorMessage").and_then(|v| v.as_str()),
                "status": status,
                "durationMs": duration_ms,
                "transport": payload.get("transport").and_then(|v| v.as_str()).unwrap_or("http"),
                "createdAt": created_at.to_rfc3339(),
            })
        })
        .collect();

    let total_calls = sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM mcp_logs")
        .fetch_one(&state.db)
        .await
        .unwrap_or(0);
    let error_calls = sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM mcp_logs WHERE status = 'error'")
        .fetch_one(&state.db)
        .await
        .unwrap_or(0);
    let calls_24h = sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM mcp_logs WHERE created_at >= NOW() - INTERVAL '24 hours'")
        .fetch_one(&state.db)
        .await
        .unwrap_or(0);

    (
        StatusCode::OK,
        Json(json!({
            "success": true,
            "stats": {
                "totalTokens": total_tokens,
                "activeTokens": active_tokens,
                "totalCalls": total_calls,
                "errorCalls": error_calls,
                "calls24h": calls_24h,
            },
            "tokens": tokens,
            "logs": logs,
        })),
    )
}

async fn patch_admin_token(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<Uuid>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    if auth.role != "admin" {
        return (StatusCode::FORBIDDEN, Json(json!({ "success": false })));
    }
    if let Some(allow) = body.get("allowDestructive").and_then(|v| v.as_bool()) {
        let _ = sqlx::query("UPDATE mcp_tokens SET allow_destructive = $2 WHERE id = $1")
            .bind(id)
            .bind(allow)
            .execute(&state.db)
            .await;
    }
    if let Some(active) = body.get("active").and_then(|v| v.as_bool()) {
        let _ = if active {
            sqlx::query("UPDATE mcp_tokens SET revoked_at = NULL WHERE id = $1")
                .bind(id)
                .execute(&state.db)
                .await
        } else {
            sqlx::query("UPDATE mcp_tokens SET revoked_at = NOW() WHERE id = $1")
                .bind(id)
                .execute(&state.db)
                .await
        };
    }
    (StatusCode::OK, Json(json!({ "success": true })))
}

async fn clear_mcp_logs(State(state): State<AppState>, auth: AuthUser) -> impl IntoResponse {
    if auth.role != "admin" {
        return (StatusCode::FORBIDDEN, Json(json!({ "success": false })));
    }
    let _ = sqlx::query("DELETE FROM mcp_logs").execute(&state.db).await;
    (StatusCode::OK, Json(json!({ "success": true })))
}

pub(super) fn resolve_agent(state: &AppState, auth: &AuthUser, requested: &str) -> Result<AgentConn, Value> {
    let req = requested.trim();
    let is_auto = req.is_empty() || req.eq_ignore_ascii_case("auto") || req.eq_ignore_ascii_case("first");
    if !is_auto {
        if let Some(a) = state.hub.agents.get(req) {
            if auth.role == "admin" || a.user_id == auth.id {
                return Ok(a.value().clone());
            }
            return Err(json!({ "isError": true, "content": [{ "type": "text", "text": format!("Access denied for device '{}'", req) }] }));
        }
    } else if let Some(first) = state
        .hub
        .agents
        .iter()
        .find(|e| auth.role == "admin" || e.value().user_id == auth.id)
    {
        return Ok(first.value().clone());
    }

    let online: Vec<String> = state
        .hub
        .agents
        .iter()
        .filter(|e| auth.role == "admin" || e.value().user_id == auth.id)
        .map(|e| e.key().clone())
        .collect();
    Err(json!({
        "isError": true,
        "content": [{
            "type": "text",
            "text": json!({
                "error": format!("Device '{}' is offline or not found.", if req.is_empty() { "default" } else { req }),
                "onlineDevices": online
            }).to_string()
        }]
    }))
}

pub(super) async fn exec_file_action(
    state: &AppState,
    agent: &AgentConn,
    op: &str,
    path: &str,
    extra: Value,
) -> Value {
    let req_id = format!("mcp-file-{}", Uuid::new_v4().simple());
    let (tx, mut rx) = oneshot::channel::<Value>();
    state.hub.file_waiters.insert(req_id.clone(), tx);
    let mut ev_rx = state.hub.agent_event_tx.subscribe();

    let mut payload = json!({
        "request_id": req_id,
        "_requestId": req_id,
        "op": op,
        "action": op,
        "path": path,
    });
    if let (Some(dst), Some(src)) = (payload.as_object_mut(), extra.as_object()) {
        for (k, v) in src {
            dst.insert(k.clone(), v.clone());
        }
    }
    let pkt = json!({
        "type": "dispatch_control",
        "targetDeviceId": agent.device_id,
        "action": op,
        "request_id": req_id,
        "payload": payload,
    });
    if agent
        .tx
        .try_send(axum::extract::ws::Message::Text(pkt.to_string()))
        .is_err()
    {
        state.hub.file_waiters.remove(&req_id);
        return json!({ "isError": true, "content": [{ "type": "text", "text": "Failed to send file action to agent" }] });
    }

    let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
    loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            state.hub.file_waiters.remove(&req_id);
            return json!({ "isError": true, "content": [{ "type": "text", "text": format!("Timed out waiting for {} on '{}'", op, path) }] });
        }
        tokio::select! {
            res = &mut rx => {
                if let Ok(v) = res {
                    return json!({ "content": [{ "type": "text", "text": v.to_string() }] });
                }
            }
            ev = tokio::time::timeout(remaining, ev_rx.recv()) => {
                match ev {
                    Ok(Ok((dev, v))) if dev == agent.device_id => {
                        let ch = v.get("channel").and_then(|c| c.as_str()).unwrap_or("");
                        let has_fr = v.get("file_result").is_some();
                        let la = v.get("last_action").and_then(|c| c.as_str()).unwrap_or("");
                        if (ch == "files" || has_fr) && (la.is_empty() || la == op) {
                            state.hub.file_waiters.remove(&req_id);
                            return json!({ "content": [{ "type": "text", "text": v.to_string() }] });
                        }
                    }
                    Ok(Ok(_)) => continue,
                    _ => break,
                }
            }
        }
    }
    state.hub.file_waiters.remove(&req_id);
    json!({ "isError": true, "content": [{ "type": "text", "text": format!("Timed out waiting for {} on '{}'", op, path) }] })
}

pub(super) async fn dispatch_and_wait_event(
    state: &AppState,
    agent: &AgentConn,
    action: &str,
    payload: Value,
    match_types: &[&str],
    timeout_secs: u64,
) -> Value {
    let mut rx = state.hub.agent_event_tx.subscribe();
    let pkt = json!({
        "type": "dispatch_control",
        "targetDeviceId": agent.device_id,
        "action": action,
        "payload": payload,
    });
    if agent
        .tx
        .try_send(axum::extract::ws::Message::Text(pkt.to_string()))
        .is_err()
    {
        return json!({ "isError": true, "content": [{ "type": "text", "text": format!("Failed to dispatch {}", action) }] });
    }

    let deadline = tokio::time::Instant::now() + Duration::from_secs(timeout_secs);
    loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            break;
        }
        match tokio::time::timeout(remaining, rx.recv()).await {
            Ok(Ok((dev, ev))) if dev == agent.device_id => {
                let t = ev.get("type").and_then(|v| v.as_str()).unwrap_or("");
                let act = ev.get("action").and_then(|v| v.as_str()).unwrap_or("");
                if match_types.iter().any(|m| *m == t || *m == act) {
                    return json!({
                        "content": [{
                            "type": "text",
                            "text": json!({
                                "deviceId": agent.device_id,
                                "action": action,
                                "response": ev
                            }).to_string()
                        }]
                    });
                }
            }
            Ok(Ok(_)) => continue,
            _ => break,
        }
    }

    json!({
        "content": [{
            "type": "text",
            "text": json!({
                "dispatched": true,
                "deviceId": agent.device_id,
                "action": action,
                "note": "Command delivered to agent (no synchronous reply within timeout)."
            }).to_string()
        }]
    })
}

async fn capture_live_frame(
    state: &AppState,
    agent: &AgentConn,
    start_action: &str,
    stop_action: &str,
    start_payload: Value,
    timeout_secs: u64,
) -> Value {
    let mut rx = state.hub.media_capture_tx.subscribe();
    let start_pkt = json!({
        "type": "dispatch_control",
        "targetDeviceId": agent.device_id,
        "action": start_action,
        "payload": start_payload,
    });
    if agent
        .tx
        .try_send(axum::extract::ws::Message::Text(start_pkt.to_string()))
        .is_err()
    {
        return json!({ "isError": true, "content": [{ "type": "text", "text": format!("Failed to start {}", start_action) }] });
    }

    let deadline = tokio::time::Instant::now() + Duration::from_secs(timeout_secs);
    let mut captured: Option<Vec<u8>> = None;
    loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            break;
        }
        match tokio::time::timeout(remaining, rx.recv()).await {
            Ok(Ok((dev, bytes))) if dev == agent.device_id && bytes.len() > 100 => {
                captured = Some(bytes);
                break;
            }
            Ok(Ok(_)) => continue,
            _ => break,
        }
    }

    let stop_pkt = json!({
        "type": "dispatch_control",
        "targetDeviceId": agent.device_id,
        "action": stop_action,
        "payload": {},
    });
    let _ = agent
        .tx
        .try_send(axum::extract::ws::Message::Text(stop_pkt.to_string()));

    match captured {
        Some(bytes) => {
            let b64 = encode_base64(&bytes);
            json!({
                "content": [
                    { "type": "image", "data": b64, "mimeType": "image/jpeg" },
                    { "type": "text", "text": json!({ "deviceId": agent.device_id, "bytes": bytes.len(), "format": "image/jpeg" }).to_string() }
                ]
            })
        }
        None => json!({
            "isError": true,
            "content": [{ "type": "text", "text": format!("Timed out waiting for live {} frame from '{}'", start_action, agent.device_id) }]
        }),
    }
}

fn tool_definitions() -> Value {
    let mut tools = vec![
        json!({ "name": "get_zenvora_guide", "description": "Get complete Zenvora instructions, architecture overview, pairing steps, CLI/GUI/APK install guides, and troubleshooting help", "inputSchema": { "type": "object", "properties": { "topic": { "type": "string", "description": "overview | pairing | windows | mac | linux | android | troubleshooting | all" } } } }),
        json!({ "name": "get_pairing_info", "description": "Get the authenticated user's live pairingToken, pairingUserId, API URL, Gateway WebSocket URL, and step-by-step instructions to pair any device", "inputSchema": { "type": "object", "properties": {} } }),
        json!({ "name": "generate_install_cli", "description": "Generate a live 15-minute one-line CLI installer command (PowerShell 'irm | iex' for Windows, 'curl -fsSL | bash' for macOS/Linux) pre-configured with the user's pairing credentials", "inputSchema": { "type": "object", "properties": { "platform": { "type": "string", "description": "windows | mac | linux (default: windows)" } } } }),
        json!({ "name": "get_gui_download_links", "description": "Get direct download links for Zenvora GUI installers (Windows .exe, Android Full APK, Android Auto-Config APK with embedded pairing, macOS, Linux)", "inputSchema": { "type": "object", "properties": { "platform": { "type": "string", "description": "windows | android | mac | linux | all (default: all)" }, "autoConfig": { "type": "boolean", "description": "Include auto-config pairing parameters in download URL (default: true)" } } } }),
        json!({ "name": "who_am_i", "description": "Get authenticated MCP user and permissions", "inputSchema": { "type": "object", "properties": {} } }),
        json!({ "name": "list_devices", "description": "List all paired devices with live online/offline status, IP, OS, battery, and hardware info", "inputSchema": { "type": "object", "properties": {} } }),
        json!({ "name": "get_device_details", "description": "Get detailed hardware, geo, network, and presence info for a device", "inputSchema": { "type": "object", "properties": { "deviceId": { "type": "string" } } } }),
        json!({ "name": "lock_device", "description": "Lock a connected device screen immediately", "inputSchema": { "type": "object", "properties": { "deviceId": { "type": "string" } } } }),
        json!({ "name": "control_agent_lifecycle", "description": "Restart, update, or check status of a connected agent", "inputSchema": { "type": "object", "properties": { "deviceId": { "type": "string" }, "action": { "type": "string" } } } }),
        json!({ "name": "run_shell_command", "description": "Execute a shell/terminal command on a device and return live output", "inputSchema": { "type": "object", "properties": { "deviceId": { "type": "string" }, "command": { "type": "string" } }, "required": ["command"] } }),
        json!({ "name": "dispatch_shell", "description": "Alias for run_shell_command", "inputSchema": { "type": "object", "properties": { "deviceId": { "type": "string" }, "command": { "type": "string" } }, "required": ["command"] } }),
        json!({ "name": "send_agent_command", "description": "Send any raw action + payload to an agent and wait dynamically for its response", "inputSchema": { "type": "object", "properties": { "deviceId": { "type": "string" }, "action": { "type": "string" }, "payload": { "type": "object" } }, "required": ["action"] } }),
        json!({ "name": "take_screenshot", "description": "Capture a live screenshot from the device screen and return it as an image", "inputSchema": { "type": "object", "properties": { "deviceId": { "type": "string" }, "maxWidth": { "type": "number" }, "quality": { "type": "number" } } } }),
        json!({ "name": "capture_camera", "description": "Capture a live photo frame from the device camera and return it as an image", "inputSchema": { "type": "object", "properties": { "deviceId": { "type": "string" }, "camera": { "type": "string" }, "cameraIndex": { "type": "number" } } } }),
        json!({ "name": "gui_interact", "description": "Control screen motion and input: mouse move, click, double_click, right_click, drag, scroll, tap, swipe, type text, or key press. Optionally set returnScreenshot=true or returnUiTree=true to verify immediately.", "inputSchema": { "type": "object", "properties": { "deviceId": { "type": "string" }, "mode": { "type": "string", "description": "click | double_click | right_click | move | drag | scroll | tap | swipe | type | key" }, "x": { "type": "number" }, "y": { "type": "number" }, "x2": { "type": "number" }, "y2": { "type": "number" }, "dx": { "type": "number" }, "dy": { "type": "number" }, "text": { "type": "string" }, "key": { "type": "string" }, "button": { "type": "string" }, "returnScreenshot": { "type": "boolean" }, "returnUiTree": { "type": "boolean" } }, "required": ["mode"] } }),
        json!({ "name": "batch_gui_actions", "description": "Execute a multi-step sequence of GUI actions (move, click, double_click, right_click, drag, scroll, tap, swipe, type, key, wait) in a single call, optionally returning a final screenshot", "inputSchema": { "type": "object", "properties": { "deviceId": { "type": "string" }, "actions": { "type": "array", "items": { "type": "object" } }, "delayMs": { "type": "number" }, "returnScreenshot": { "type": "boolean" } }, "required": ["actions"] } }),
        json!({ "name": "get_ui_elements", "description": "Inspect live UI/accessibility tree elements on the device screen", "inputSchema": { "type": "object", "properties": { "deviceId": { "type": "string" } } } }),
        json!({ "name": "launch_app", "description": "Launch an application by name or package on the device", "inputSchema": { "type": "object", "properties": { "deviceId": { "type": "string" }, "appName": { "type": "string" }, "packageName": { "type": "string" } } } }),
        json!({ "name": "open_url", "description": "Open a URL in the default browser on the remote machine", "inputSchema": { "type": "object", "properties": { "deviceId": { "type": "string" }, "url": { "type": "string" } }, "required": ["url"] } }),
        json!({ "name": "get_clipboard", "description": "Read current clipboard text from the remote machine", "inputSchema": { "type": "object", "properties": { "deviceId": { "type": "string" } } } }),
        json!({ "name": "set_clipboard", "description": "Set clipboard text on the remote machine", "inputSchema": { "type": "object", "properties": { "deviceId": { "type": "string" }, "text": { "type": "string" } }, "required": ["text"] } }),
        json!({ "name": "get_system_metrics", "description": "Get live CPU, memory, disk usage, and OS uptime from the remote machine", "inputSchema": { "type": "object", "properties": { "deviceId": { "type": "string" } } } }),
        json!({ "name": "list_processes", "description": "List running processes on the remote machine", "inputSchema": { "type": "object", "properties": { "deviceId": { "type": "string" }, "filter": { "type": "string" } } } }),
        json!({ "name": "kill_process", "description": "Terminate a process by PID or name on the remote machine", "inputSchema": { "type": "object", "properties": { "deviceId": { "type": "string" }, "pid": { "type": "number" }, "name": { "type": "string" } } } }),
        json!({ "name": "list_windows", "description": "List open GUI windows and active foreground applications on the remote machine", "inputSchema": { "type": "object", "properties": { "deviceId": { "type": "string" } } } }),
        json!({ "name": "focus_window", "description": "Bring a specific application or window title to the foreground on the remote machine", "inputSchema": { "type": "object", "properties": { "deviceId": { "type": "string" }, "appName": { "type": "string" }, "title": { "type": "string" } } } }),
        json!({ "name": "wait_for_ui_text", "description": "Poll the live UI tree every 400ms until specific text appears on screen or timeout is reached", "inputSchema": { "type": "object", "properties": { "deviceId": { "type": "string" }, "text": { "type": "string" }, "timeoutMs": { "type": "number" } }, "required": ["text"] } }),
        json!({ "name": "download_url_to_device", "description": "Download a file from any HTTP/HTTPS URL directly onto the remote machine", "inputSchema": { "type": "object", "properties": { "deviceId": { "type": "string" }, "url": { "type": "string" }, "destPath": { "type": "string" } }, "required": ["url", "destPath"] } }),
        json!({ "name": "set_volume", "description": "Set audio output volume (0-100) or mute/unmute the remote machine", "inputSchema": { "type": "object", "properties": { "deviceId": { "type": "string" }, "level": { "type": "number" }, "mute": { "type": "boolean" } } } }),
        json!({ "name": "power_control", "description": "Sleep, restart, or shut down the remote machine (requires allowDestructive)", "inputSchema": { "type": "object", "properties": { "deviceId": { "type": "string" }, "action": { "type": "string", "description": "sleep | restart | shutdown" } }, "required": ["action"] } }),
        json!({ "name": "vault_list_files", "description": "List files and folders stored in the Zenvora Cloud/Virtual Vault", "inputSchema": { "type": "object", "properties": { "parentPath": { "type": "string" } } } }),
        json!({ "name": "vault_read_file", "description": "Read a text file from the Zenvora Cloud/Virtual Vault", "inputSchema": { "type": "object", "properties": { "id": { "type": "string" }, "path": { "type": "string" } } } }),
        json!({ "name": "vault_write_file", "description": "Save a text file into the Zenvora Cloud/Virtual Vault", "inputSchema": { "type": "object", "properties": { "parentPath": { "type": "string" }, "name": { "type": "string" }, "content": { "type": "string" } }, "required": ["name", "content"] } }),
        json!({ "name": "list_files", "description": "List directory contents on a connected device", "inputSchema": { "type": "object", "properties": { "deviceId": { "type": "string" }, "path": { "type": "string" } } } }),
        json!({ "name": "read_file", "description": "Read text file contents from a connected device", "inputSchema": { "type": "object", "properties": { "deviceId": { "type": "string" }, "path": { "type": "string" } }, "required": ["path"] } }),
        json!({ "name": "download_file_chunked", "description": "Download any file (binary, video, image, zip, apk, pdf, text) from a connected device in byte-range chunks (same chunked engine as File Manager). Call repeatedly with nextOffset until hasMore is false.", "inputSchema": { "type": "object", "properties": { "deviceId": { "type": "string" }, "path": { "type": "string", "description": "Absolute path of the file on the remote device" }, "offset": { "type": "number", "description": "Byte offset to start reading from (default: 0)" }, "chunkSize": { "type": "number", "description": "Chunk size in bytes (default: 524288 = 512KB, max: 2097152 = 2MB)" } }, "required": ["path"] } }),
        json!({ "name": "write_file", "description": "Write or update a file on a connected device", "inputSchema": { "type": "object", "properties": { "deviceId": { "type": "string" }, "path": { "type": "string" }, "content": { "type": "string" } }, "required": ["path", "content"] } }),
        json!({ "name": "search_files", "description": "Search for files by name/pattern on a connected device", "inputSchema": { "type": "object", "properties": { "deviceId": { "type": "string" }, "path": { "type": "string" }, "query": { "type": "string" } }, "required": ["query"] } }),
        json!({ "name": "create_directory", "description": "Create a directory on a connected device", "inputSchema": { "type": "object", "properties": { "deviceId": { "type": "string" }, "path": { "type": "string" } }, "required": ["path"] } }),
        json!({ "name": "delete_file", "description": "Delete a file or directory on a connected device", "inputSchema": { "type": "object", "properties": { "deviceId": { "type": "string" }, "path": { "type": "string" } }, "required": ["path"] } }),
        json!({ "name": "get_activity_logs", "description": "Fetch recent device activity logs (apps, windows, events)", "inputSchema": { "type": "object", "properties": { "deviceId": { "type": "string" }, "limit": { "type": "number" } } } }),
        json!({ "name": "get_browser_history", "description": "Fetch browser URL history for a device", "inputSchema": { "type": "object", "properties": { "deviceId": { "type": "string" }, "limit": { "type": "number" } } } }),
        json!({ "name": "get_app_history", "description": "Fetch application launch & usage history for a device", "inputSchema": { "type": "object", "properties": { "deviceId": { "type": "string" }, "limit": { "type": "number" } } } }),
        json!({ "name": "get_notifications", "description": "Read recent notifications captured from a device", "inputSchema": { "type": "object", "properties": { "deviceId": { "type": "string" }, "limit": { "type": "number" } } } }),
        json!({ "name": "get_phone_calls_sms", "description": "Fetch call logs and SMS messages for an Android device", "inputSchema": { "type": "object", "properties": { "deviceId": { "type": "string" }, "limit": { "type": "number" } } } }),
        json!({ "name": "get_contacts", "description": "Fetch contacts synced from a device", "inputSchema": { "type": "object", "properties": { "deviceId": { "type": "string" }, "limit": { "type": "number" } } } }),
        json!({ "name": "admin_list_users", "description": "Admin only: list registered Zenvora users", "inputSchema": { "type": "object", "properties": {} } }),
        json!({ "name": "admin_security_overview", "description": "Admin only: get security & audit overview", "inputSchema": { "type": "object", "properties": {} } }),
    ];
    tools.extend(super::mcp_advanced::extra_tool_definitions());
    Value::Array(tools)
}

async fn check_mcp_rate_limit(state: &AppState, user_id: Uuid) -> bool {
    let key = format!("zenvora:mcp_rl:{}", user_id);
    if let Ok(mut conn) = state.redis.get().await {
        let count: i64 = deadpool_redis::redis::cmd("INCR")
            .arg(&key)
            .query_async(&mut conn)
            .await
            .unwrap_or(1);
        if count == 1 {
            let _: Result<(), _> = deadpool_redis::redis::cmd("EXPIRE")
                .arg(&key)
                .arg(60)
                .query_async(&mut conn)
                .await;
        }
        return count <= 120;
    }
    true
}

async fn resolve_mcp_allow_destructive(state: &AppState, headers: &HeaderMap) -> bool {
    let auth_header = headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let token = auth_header
        .strip_prefix("Bearer ")
        .or_else(|| auth_header.strip_prefix("bearer "))
        .unwrap_or("")
        .trim();
    if token.starts_with("zmcp_") || token.starts_with("zv_mcp_") {
        let token_hash = hash_sha256_prefixed(token);
        return sqlx::query_scalar::<_, bool>(
            "SELECT allow_destructive FROM mcp_tokens WHERE token_hash = $1 AND revoked_at IS NULL LIMIT 1",
        )
        .bind(token_hash)
        .fetch_optional(&state.db)
        .await
        .ok()
        .flatten()
        .unwrap_or(true);
    }
    true
}

fn is_destructive_tool(tool_name: &str) -> bool {
    super::mcp_advanced::is_extra_destructive(tool_name)
        || matches!(
        tool_name,
        "delete_file"
            | "lock_device"
            | "run_shell_command"
            | "dispatch_shell"
            | "control_agent_lifecycle"
            | "kill_process"
            | "vault_write_file"
            | "power_control"
            | "download_url_to_device"
    )
}

async fn mcp_sse(_auth: AuthUser) -> Sse<impl Stream<Item = Result<Event, Infallible>>> {
    let initial = stream::once(async {
        Ok::<Event, Infallible>(Event::default().event("endpoint").data("/mcp"))
    });
    let ticks = stream::unfold((), |_| async {
        tokio::time::sleep(Duration::from_secs(15)).await;
        Some((Ok::<Event, Infallible>(Event::default().comment("keepalive")), ()))
    });
    let combined = initial.chain(ticks);
    Sse::new(combined).keep_alive(KeepAlive::default())
}

pub(super) fn build_gui_packet(device_id: &str, args: &Value) -> (String, Value, Value) {
    let mode = args.get("mode").and_then(|v| v.as_str()).unwrap_or("click").to_lowercase();
    let (act, payload) = match mode.as_str() {
        "tap" => ("INPUT_TAP", json!({ "x": args.get("x"), "y": args.get("y") })),
        "swipe" => ("INPUT_SWIPE", json!({ "x1": args.get("x"), "y1": args.get("y"), "x2": args.get("x2"), "y2": args.get("y2") })),
        "type" => ("INPUT_TEXT", json!({ "text": args.get("text") })),
        "key" | "press_key" | "hotkey" => ("REMOTE_KEY", json!({ "key": args.get("key"), "action": "press" })),
        "move" | "mouse_move" => ("REMOTE_MOUSE", json!({ "type": "move", "x": args.get("x"), "y": args.get("y") })),
        "scroll" => ("REMOTE_MOUSE", json!({ "type": "scroll", "x": args.get("x"), "y": args.get("y"), "dx": args.get("dx"), "dy": args.get("dy") })),
        "right_click" => ("REMOTE_MOUSE", json!({ "type": "click", "button": "right", "x": args.get("x"), "y": args.get("y") })),
        "double_click" => ("REMOTE_MOUSE", json!({ "type": "double_click", "button": "left", "x": args.get("x"), "y": args.get("y") })),
        _ => ("REMOTE_MOUSE", json!({ "type": mode, "button": args.get("button").cloned().unwrap_or_else(|| json!("left")), "x": args.get("x"), "y": args.get("y") })),
    };
    let pkt = json!({
        "type": "dispatch_control",
        "targetDeviceId": device_id,
        "action": act,
        "payload": payload,
    });
    (act.to_string(), payload, pkt)
}

async fn mcp_rpc(
    State(state): State<AppState>,
    auth: AuthUser,
    headers: HeaderMap,
    Json(req): Json<McpRpcReq>,
) -> impl IntoResponse {
    let started = Instant::now();
    let id = req.id.unwrap_or(json!(1));
    let _ = req.jsonrpc;

    let mut logged_tool: Option<String> = None;
    let mut logged_status = "ok";
    let mut req_args_for_log = req.params.clone().unwrap_or_else(|| json!({}));
    let mut dev_for_log: Option<String> = None;

    let result = match req.method.as_str() {
        "initialize" => {
            logged_tool = Some("initialize".to_string());
            json!({
                "protocolVersion": "2024-11-05",
                "serverInfo": { "name": "zenvora-rust-mcp", "version": env!("CARGO_PKG_VERSION") },
                "instructions": "You are connected to Zenvora — a unified remote device control, monitoring, and automation platform for Windows, macOS, Linux, and Android.\n\nCore workflows:\n1. Onboarding, Pairing & Installation: Call `get_zenvora_guide` for full instructions, `get_pairing_info` for live pairingToken/pairingUserId/server URLs, `generate_install_cli` (platform: windows|mac|linux) for one-line CLI install commands (`irm | iex` on Windows, `curl | bash` on macOS/Linux), and `get_gui_download_links` for Windows GUI (.exe) and Android Full/Auto-Config APK direct downloads.\n2. Fleet Inspection: Call `list_devices` first to get exact `deviceId` and live online/offline status, then `get_device_details`, `get_system_metrics`, `agent_health_watchdog`, `get_activity_logs`, `get_browser_history`, `get_app_history`, `get_notifications`, `get_phone_calls_sms`, or `get_contacts`.\n3. Live Control: Use `run_shell_command`, `list_files`, `read_file`, `write_file`, `search_files`, `take_screenshot`, `capture_camera`, `gui_interact`, `batch_gui_actions`, `launch_app`, `open_url`, `get_clipboard`, `set_clipboard`, and `swarm_execute` across multiple devices.\n4. Offline Devices: Use `queue_offline_command` or `wake_on_lan` when a device is offline.\nAlways give clear, actionable responses and provide exact CLI commands or clickable GUI download links whenever the user asks how to connect or install an agent.",
                "capabilities": {
                    "tools": { "listChanged": false },
                    "resources": { "subscribe": false, "listChanged": false },
                    "prompts": { "listChanged": false }
                }
            })
        }
        "notifications/initialized" | "ping" => {
            logged_tool = Some(req.method.clone());
            json!({})
        }
        "resources/list" => {
            logged_tool = Some("resources/list".to_string());
            json!({
                "resources": [
                    {
                        "uri": "zenvora://devices/online",
                        "name": "Online Devices",
                        "description": "Live list of online Zenvora devices and hardware metadata",
                        "mimeType": "application/json"
                    },
                    {
                        "uri": "zenvora://system/overview",
                        "name": "Fleet Overview",
                        "description": "Summary of registered devices, online agents, and recent activity",
                        "mimeType": "application/json"
                    }
                ]
            })
        }
        "resources/read" => {
            let uri = req.params.as_ref().and_then(|p| p.get("uri")).and_then(|v| v.as_str()).unwrap_or("");
            logged_tool = Some(format!("resources/read:{}", uri));
            let see_all = auth.role == "admin";
            let body_json = match uri {
                "zenvora://devices/online" => {
                    let list: Vec<Value> = state
                        .hub
                        .agents
                        .iter()
                        .filter(|e| see_all || e.value().user_id == auth.id)
                        .map(|e| json!({
                            "deviceId": e.key(),
                            "hostname": e.value().hostname,
                            "platform": e.value().platform,
                            "status": "online"
                        }))
                        .collect();
                    json!({ "onlineCount": list.len(), "devices": list })
                }
                "zenvora://system/overview" => {
                    let total_devices = sqlx::query_scalar::<_, i64>(
                        "SELECT COUNT(*) FROM devices WHERE ($1 OR user_id = $2)",
                    )
                    .bind(see_all)
                    .bind(auth.id)
                    .fetch_one(&state.db)
                    .await
                    .unwrap_or(0);
                    let online_count = state
                        .hub
                        .agents
                        .iter()
                        .filter(|e| see_all || e.value().user_id == auth.id)
                        .count();
                    json!({ "totalDevices": total_devices, "onlineAgents": online_count, "engine": "zenvora-rust" })
                }
                _ => json!({ "error": format!("Unknown resource URI: {}", uri) }),
            };
            json!({
                "contents": [{
                    "uri": uri,
                    "mimeType": "application/json",
                    "text": body_json.to_string()
                }]
            })
        }
        "prompts/list" => {
            logged_tool = Some("prompts/list".to_string());
            json!({
                "prompts": [
                    {
                        "name": "remote_desktop_session",
                        "description": "Operate a remote machine interactively like sitting in front of it",
                        "arguments": [{ "name": "deviceId", "required": false }]
                    },
                    {
                        "name": "diagnose_and_fix",
                        "description": "Inspect CPU, RAM, disk, and processes on a remote machine",
                        "arguments": [{ "name": "deviceId", "required": false }]
                    }
                ]
            })
        }
        "prompts/get" => {
            let pname = req.params.as_ref().and_then(|p| p.get("name")).and_then(|v| v.as_str()).unwrap_or("");
            logged_tool = Some(format!("prompts/get:{}", pname));
            let text = match pname {
                "remote_desktop_session" => "1. Call list_devices to find the target deviceId. 2. Call take_screenshot or get_ui_elements to see the screen. 3. Use batch_gui_actions or gui_interact (with returnScreenshot=true) and run_shell_command / open_url / set_clipboard to operate the machine directly.",
                "diagnose_and_fix" => "1. Call get_system_metrics for CPU/RAM/disk/uptime. 2. Call list_processes to spot heavy processes. 3. Use run_shell_command or kill_process if remediation is needed.",
                _ => "Use list_devices, take_screenshot, gui_interact, batch_gui_actions, and run_shell_command to control any connected machine.",
            };
            json!({
                "description": pname,
                "messages": [{ "role": "user", "content": { "type": "text", "text": text } }]
            })
        }
        "tools/list" => {
            logged_tool = Some("tools/list".to_string());
            json!({ "tools": tool_definitions() })
        }
        "tools/call" => {
            let params = req.params.unwrap_or_else(|| json!({}));
            let raw_tool_name = params.get("name").and_then(|v| v.as_str()).unwrap_or("");
            let tool_name = match raw_tool_name {
                "list_directory" | "ls" | "dir" | "browse_files" => "list_files",
                "download_file" | "read_file_chunked" | "get_file_chunk" | "fetch_file" => "download_file_chunked",
                "get_device_telemetry" | "get_device_info" | "device_info" | "device_details" => "get_device_details",
                "shell" | "exec_command" | "execute_command" | "run_command" => "run_shell_command",
                "screenshot" | "capture_screen" => "take_screenshot",
                "camera" | "take_photo" => "capture_camera",
                "install_cli" | "get_cli" | "bootstrap_agent" | "cli_command" => "generate_install_cli",
                "download_agent" | "get_gui" | "get_apk" | "download_links" => "get_gui_download_links",
                "pair_device" | "how_to_pair" | "pairing_info" => "get_pairing_info",
                "help" | "guide" | "docs" | "instructions" => "get_zenvora_guide",
                other => other,
            };
            let args = params.get("arguments").cloned().unwrap_or_else(|| json!({}));
            logged_tool = Some(tool_name.to_string());
            req_args_for_log = args.clone();
            let dev_arg = args.get("deviceId").and_then(|v| v.as_str()).unwrap_or("");
            if !dev_arg.is_empty() {
                dev_for_log = Some(dev_arg.to_string());
            }
            let see_all = auth.role == "admin";

            let rate_ok = check_mcp_rate_limit(&state, auth.id).await;
            let allow_destr = if is_destructive_tool(tool_name) {
                resolve_mcp_allow_destructive(&state, &headers).await
            } else {
                true
            };

            let out = if !rate_ok {
                json!({ "isError": true, "content": [{ "type": "text", "text": "MCP rate limit exceeded (max 120 requests/min). Please retry shortly." }] })
            } else if !allow_destr {
                json!({ "isError": true, "content": [{ "type": "text", "text": format!("Permission denied: this MCP token has allowDestructive=false and cannot run '{}'.", tool_name) }] })
            } else {
                match tool_name {
                "get_zenvora_guide" => {
                    let topic = args.get("topic").and_then(|v| v.as_str()).unwrap_or("all").to_lowercase();
                    let api_base = state.config.app_url.trim_end_matches('/').to_string();
                    let gw_url = format!("{}/ws/gateway", api_base.replacen("http", "ws", 1).replace(":3000", ":3001"));
                    let guide = json!({
                        "platform": "Zenvora Remote Device Control & MCP Core",
                        "topic": topic,
                        "server": { "apiUrl": api_base, "gatewayUrl": gw_url },
                        "overview": "Zenvora connects Windows, macOS, Linux, and Android devices to your dashboard and AI agents via a high-speed WebSocket gateway and MCP server.",
                        "howToPair": [
                            "1. Call `get_pairing_info` to fetch your 6-digit Pairing Token and Pairing User ID.",
                            "2. For desktop (Windows / macOS / Linux): call `generate_install_cli` with platform='windows'|'mac'|'linux' and run the returned command in PowerShell or Terminal. It auto-cleans old agents, downloads the latest binary, pairs automatically, and installs auto-start service.",
                            "3. For Windows GUI or Android APK: call `get_gui_download_links` to get direct Full or Auto-Config download links (Auto-Config embeds your server URL & pairing token so zero manual typing is needed).",
                            "4. Verify connection by calling `list_devices`."
                        ],
                        "platforms": {
                            "windows": {
                                "cli": "Run `irm '<apiBase>/r/<CODE>' | iex` in PowerShell (generate fresh code via `generate_install_cli`).",
                                "gui": "Download ZenvoraAgent-win.exe via `get_gui_download_links` (Full GUI or Auto-Config)."
                            },
                            "mac": {
                                "cli": "Run `curl -fsSL '<apiBase>/r/<CODE>' | bash` in Terminal (generate fresh code via `generate_install_cli`). Enable Full Disk Access & Screen Recording once if prompted."
                            },
                            "linux": {
                                "cli": "Run `curl -fsSL '<apiBase>/r/<CODE>' | bash` in Bash (generate fresh code via `generate_install_cli`)."
                            },
                            "android": {
                                "apk": "Download Full APK or Auto-Config APK via `get_gui_download_links(platform='android', autoConfig=true)`. Install APK, grant Accessibility/Notification/Storage permissions once."
                            }
                        },
                        "troubleshooting": [
                            "If a device shows offline, run `list_devices` to check lastSeen, or `queue_offline_command` to execute automatically when it reconnects.",
                            "If LAN IP changed, run `scripts/switch-ip.sh` on the host machine and re-run the CLI installer on agents.",
                            "On macOS, ensure Full Disk Access and Screen Recording are enabled for Zenvora.app in System Settings -> Privacy & Security."
                        ]
                    });
                    json!({ "content": [{ "type": "text", "text": guide.to_string() }] })
                }
                "get_pairing_info" => {
                    let row = sqlx::query_as::<_, (Option<String>, Option<String>, String)>(
                        "SELECT pairing_token, pairing_user_id, email FROM users WHERE id = $1 LIMIT 1",
                    )
                    .bind(auth.id)
                    .fetch_optional(&state.db)
                    .await
                    .ok()
                    .flatten();
                    let (ptok, puid, email) = row.unwrap_or((None, None, auth.email.clone()));
                    let api_base = state.config.app_url.trim_end_matches('/').to_string();
                    let gw_url = format!("{}/ws/gateway", api_base.replacen("http", "ws", 1).replace(":3000", ":3001"));
                    json!({
                        "content": [{
                            "type": "text",
                            "text": json!({
                                "email": email,
                                "pairingToken": ptok.unwrap_or_default(),
                                "pairingUserId": puid.unwrap_or_else(|| auth.id.to_string()),
                                "apiUrl": api_base,
                                "gatewayUrl": gw_url,
                                "nextSteps": [
                                    "Call `generate_install_cli` with platform='windows'|'mac'|'linux' for a 1-line CLI installer.",
                                    "Call `get_gui_download_links` for Windows GUI (.exe) and Android Full / Auto-Config APK links."
                                ]
                            }).to_string()
                        }]
                    })
                }
                "generate_install_cli" => {
                    let platform = args.get("platform").and_then(|v| v.as_str()).unwrap_or("windows").to_lowercase();
                    let row = sqlx::query_as::<_, (Option<String>, Option<String>)>(
                        "SELECT pairing_token, pairing_user_id FROM users WHERE id = $1 LIMIT 1",
                    )
                    .bind(auth.id)
                    .fetch_optional(&state.db)
                    .await
                    .ok()
                    .flatten();
                    let (ptok, puid) = row.unwrap_or((None, None));
                    let pairing_token = ptok.unwrap_or_default();
                    let pairing_user_id = puid.unwrap_or_else(|| auth.id.to_string());
                    if pairing_token.trim().is_empty() {
                        json!({ "isError": true, "content": [{ "type": "text", "text": "Pairing token not configured for this account. Set a 6-digit pairing token in Settings first." }] })
                    } else {
                        let api_base = state.config.app_url.trim_end_matches('/').to_string();
                        let gateway_url = format!("{}/ws/gateway", api_base.replacen("http", "ws", 1).replace(":3000", ":3001"));
                        let code = format!("ZV-{}", Uuid::new_v4().simple().to_string()[..8].to_uppercase());
                        let session_id = format!("mcp-{}", chrono::Utc::now().timestamp_millis());
                        let expires_at = (chrono::Utc::now() + chrono::Duration::minutes(15)).to_rfc3339();
                        let ticket = json!({
                            "code": code,
                            "userId": auth.id,
                            "pairingToken": pairing_token,
                            "pairingUserId": pairing_user_id,
                            "sessionId": session_id,
                            "apiBase": api_base,
                            "gatewayUrl": gateway_url,
                            "downloadUrl": format!("{}/api/agent/download", api_base),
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
                        let command = match platform.as_str() {
                            "mac" | "macos" | "linux" => format!("curl -fsSL '{}' | bash", script_url),
                            _ => format!("irm '{}' | iex", script_url),
                        };
                        json!({
                            "content": [{
                                "type": "text",
                                "text": json!({
                                    "platform": platform,
                                    "code": code,
                                    "command": command,
                                    "scriptUrl": script_url,
                                    "expiresAt": expires_at,
                                    "instructions": if platform == "windows" {
                                        "Open Windows PowerShell, paste the command, and press Enter. Old agent versions are automatically cleaned and replaced."
                                    } else {
                                        "Open Terminal, paste the command, and press Enter. Old agent versions are automatically cleaned and replaced."
                                    }
                                }).to_string()
                            }]
                        })
                    }
                }
                "get_gui_download_links" => {
                    let platform = args.get("platform").and_then(|v| v.as_str()).unwrap_or("all").to_lowercase();
                    let auto_cfg = args.get("autoConfig").and_then(|v| v.as_bool()).unwrap_or(true);
                    let row = sqlx::query_as::<_, (Option<String>, Option<String>)>(
                        "SELECT pairing_token, pairing_user_id FROM users WHERE id = $1 LIMIT 1",
                    )
                    .bind(auth.id)
                    .fetch_optional(&state.db)
                    .await
                    .ok()
                    .flatten();
                    let (ptok, puid) = row.unwrap_or((None, None));
                    let pairing_token = ptok.unwrap_or_default();
                    let pairing_user_id = puid.unwrap_or_else(|| auth.id.to_string());
                    let api_base = state.config.app_url.trim_end_matches('/').to_string();
                    let ac_qs = if auto_cfg && !pairing_token.is_empty() {
                        format!("&autoConfig=1&pairingToken={}&userId={}&serverUrl={}", pairing_token, pairing_user_id, api_base)
                    } else {
                        String::new()
                    };
                    let links = json!({
                        "windows": {
                            "fullGui": format!("{}/api/agent/download?platform=windows&variant=full", api_base),
                            "autoConfigGui": format!("{}/api/agent/download?platform=windows&variant=full{}", api_base, ac_qs)
                        },
                        "android": {
                            "fullApk": format!("{}/api/agent/download?platform=android&variant=full", api_base),
                            "autoConfigApk": format!("{}/api/agent/download?platform=android&variant=full{}", api_base, ac_qs),
                            "liteApk": format!("{}/api/agent/download?platform=android&variant=lite", api_base)
                        },
                        "mac": {
                            "binary": format!("{}/api/agent/download?platform=mac", api_base)
                        },
                        "linux": {
                            "binary": format!("{}/api/agent/download?platform=linux", api_base)
                        }
                    });
                    let selected = match platform.as_str() {
                        "windows" | "android" | "mac" | "linux" => json!({ "platform": platform, "links": links[&platform] }),
                        _ => json!({ "platform": "all", "links": links }),
                    };
                    json!({ "content": [{ "type": "text", "text": selected.to_string() }] })
                }
                "who_am_i" => json!({
                    "content": [{ "type": "text", "text": json!({ "id": auth.id, "email": auth.email, "role": auth.role, "engine": "zenvora-rust" }).to_string() }]
                }),
                "list_devices" => {
                    let rows = sqlx::query_as::<_, (String, String, String, Option<String>, Option<String>, Option<i16>, Option<i16>, Option<chrono::DateTime<chrono::Utc>>)>(
                        "SELECT device_id, hostname, platform, local_ip, public_ip, battery, storage, last_seen
                         FROM devices WHERE ($1 OR user_id = $2) ORDER BY last_seen DESC NULLS LAST LIMIT 100",
                    )
                    .bind(see_all)
                    .bind(auth.id)
                    .fetch_all(&state.db)
                    .await
                    .unwrap_or_default();

                    let list: Vec<Value> = rows
                        .into_iter()
                        .map(|(did, host, plat, lip, pip, bat, sto, ls)| {
                            let online = state.hub.agents.contains_key(&did);
                            json!({
                                "deviceId": did,
                                "hostname": host,
                                "platform": plat,
                                "status": if online { "online" } else { "offline" },
                                "localIp": lip,
                                "publicIp": pip,
                                "battery": bat,
                                "storage": sto,
                                "lastSeen": ls.map(|d| d.to_rfc3339()),
                            })
                        })
                        .collect();
                    json!({ "content": [{ "type": "text", "text": json!({ "devices": list }).to_string() }] })
                }
                "get_device_details" => {
                    let target = if dev_arg.is_empty() {
                        resolve_agent(&state, &auth, "").map(|a| a.device_id).unwrap_or_default()
                    } else {
                        dev_arg.to_string()
                    };
                    let row = sqlx::query_as::<_, (String, String, String, Option<String>, Option<String>, Option<String>, Value)>(
                        "SELECT device_id, hostname, platform, local_ip, public_ip, os_version, hardware_meta
                         FROM devices WHERE device_id = $1 AND ($2 OR user_id = $3) LIMIT 1",
                    )
                    .bind(&target)
                    .bind(see_all)
                    .bind(auth.id)
                    .fetch_optional(&state.db)
                    .await
                    .ok()
                    .flatten();
                    match row {
                        Some((did, host, plat, lip, pip, os_v, meta)) => json!({
                            "content": [{ "type": "text", "text": json!({
                                "deviceId": did, "hostname": host, "platform": plat,
                                "online": state.hub.agents.contains_key(&did),
                                "localIp": lip, "publicIp": pip, "osVersion": os_v, "hardwareMeta": meta
                            }).to_string() }]
                        }),
                        None => json!({ "isError": true, "content": [{ "type": "text", "text": "Device not found" }] }),
                    }
                }
                "lock_device" => match resolve_agent(&state, &auth, dev_arg) {
                    Ok(a) => dispatch_and_wait_event(&state, &a, "LOCK_SCREEN", json!({}), &["sys_ack", "sys_error"], 4).await,
                    Err(e) => e,
                },
                "control_agent_lifecycle" => match resolve_agent(&state, &auth, dev_arg) {
                    Ok(a) => {
                        let act = args.get("action").and_then(|v| v.as_str()).unwrap_or("PING_AGENT");
                        dispatch_and_wait_event(&state, &a, act, args.clone(), &["sys_ack", "sys_error", "pong"], 5).await
                    }
                    Err(e) => e,
                },
                "run_shell_command" | "dispatch_shell" => match resolve_agent(&state, &auth, dev_arg) {
                    Ok(a) => {
                        let cmd = args.get("command").and_then(|v| v.as_str()).unwrap_or("");
                        dispatch_and_wait_event(
                            &state,
                            &a,
                            "SHELL_EXECUTE",
                            json!({ "command": cmd }),
                            &["shell_output", "shell_result", "terminal_output", "command_result", "sys_error"],
                            12,
                        )
                        .await
                    }
                    Err(e) => e,
                },
                "send_agent_command" => match resolve_agent(&state, &auth, dev_arg) {
                    Ok(a) => {
                        let act = args.get("action").and_then(|v| v.as_str()).unwrap_or("");
                        let p = args.get("payload").cloned().unwrap_or_else(|| json!({}));
                        dispatch_and_wait_event(
                            &state,
                            &a,
                            act,
                            p,
                            &["command_result", "sys_ack", "sys_error", "shell_result", "ui_tree", "history_telemetry"],
                            8,
                        )
                        .await
                    }
                    Err(e) => e,
                },
                "take_screenshot" => match resolve_agent(&state, &auth, dev_arg) {
                    Ok(a) => {
                        let max_w = args.get("maxWidth").and_then(|v| v.as_u64()).unwrap_or(1600);
                        let q = args.get("quality").and_then(|v| v.as_u64()).unwrap_or(75);
                        capture_live_frame(
                            &state,
                            &a,
                            "START_SCREEN_STREAM",
                            "STOP_SCREEN_STREAM",
                            json!({ "quality": "high", "max_width": max_w, "jpeg_quality": q, "target_fps": 15 }),
                            5,
                        )
                        .await
                    }
                    Err(e) => e,
                },
                "capture_camera" => match resolve_agent(&state, &auth, dev_arg) {
                    Ok(a) => {
                        capture_live_frame(
                            &state,
                            &a,
                            "START_STREAM",
                            "STOP_STREAM",
                            json!({
                                "target_fps": 15,
                                "jpeg_quality": 70,
                                "width": 640,
                                "height": 480,
                                "camera": args.get("camera").cloned().unwrap_or_else(|| json!("front")),
                                "camera_index": args.get("cameraIndex").cloned().unwrap_or_else(|| json!(0))
                            }),
                            6,
                        )
                        .await
                    }
                    Err(e) => e,
                },
                "gui_interact" => match resolve_agent(&state, &auth, dev_arg) {
                    Ok(a) => {
                        let (act, payload, pkt) = build_gui_packet(&a.device_id, &args);
                        let ok = a.tx.try_send(axum::extract::ws::Message::Text(pkt.to_string())).is_ok();
                        let want_shot = args.get("returnScreenshot").and_then(|v| v.as_bool()).unwrap_or(false);
                        let want_tree = args.get("returnUiTree").and_then(|v| v.as_bool()).unwrap_or(false);
                        if want_shot {
                            tokio::time::sleep(Duration::from_millis(250)).await;
                            capture_live_frame(&state, &a, "START_SCREEN_STREAM", "STOP_SCREEN_STREAM", json!({ "quality": "high", "max_width": 1440, "jpeg_quality": 70, "target_fps": 15 }), 4).await
                        } else if want_tree {
                            tokio::time::sleep(Duration::from_millis(200)).await;
                            dispatch_and_wait_event(&state, &a, "GET_UI_ELEMENTS", json!({}), &["ui_tree", "ui_elements", "sys_error"], 5).await
                        } else {
                            json!({ "content": [{ "type": "text", "text": json!({ "dispatched": ok, "deviceId": a.device_id, "action": act, "payload": payload }).to_string() }] })
                        }
                    }
                    Err(e) => e,
                },
                "batch_gui_actions" => match resolve_agent(&state, &auth, dev_arg) {
                    Ok(a) => {
                        let actions = args.get("actions").and_then(|v| v.as_array()).cloned().unwrap_or_default();
                        let delay_ms = args.get("delayMs").and_then(|v| v.as_u64()).unwrap_or(120).min(2000);
                        let mut executed = 0usize;
                        for step in &actions {
                            let mode = step.get("mode").and_then(|v| v.as_str()).unwrap_or("");
                            if mode == "wait" {
                                let ms = step.get("ms").and_then(|v| v.as_u64()).unwrap_or(300).min(5000);
                                tokio::time::sleep(Duration::from_millis(ms)).await;
                                executed += 1;
                                continue;
                            }
                            let (_act, _pl, pkt) = build_gui_packet(&a.device_id, step);
                            if a.tx.try_send(axum::extract::ws::Message::Text(pkt.to_string())).is_ok() {
                                executed += 1;
                            }
                            if delay_ms > 0 {
                                tokio::time::sleep(Duration::from_millis(delay_ms)).await;
                            }
                        }
                        let want_shot = args.get("returnScreenshot").and_then(|v| v.as_bool()).unwrap_or(false);
                        if want_shot {
                            capture_live_frame(&state, &a, "START_SCREEN_STREAM", "STOP_SCREEN_STREAM", json!({ "quality": "high", "max_width": 1440, "jpeg_quality": 70, "target_fps": 15 }), 4).await
                        } else {
                            json!({ "content": [{ "type": "text", "text": json!({ "deviceId": a.device_id, "executed": executed, "total": actions.len() }).to_string() }] })
                        }
                    }
                    Err(e) => e,
                },
                "open_url" => match resolve_agent(&state, &auth, dev_arg) {
                    Ok(a) => {
                        let url = args.get("url").and_then(|v| v.as_str()).unwrap_or("").trim();
                        if url.is_empty() {
                            json!({ "isError": true, "content": [{ "type": "text", "text": "url is required" }] })
                        } else if a.platform.eq_ignore_ascii_case("android") {
                            dispatch_and_wait_event(&state, &a, "OPEN_URL", json!({ "url": url }), &["sys_ack", "sys_error", "command_result"], 6).await
                        } else {
                            let safe = url.replace('\'', "'\"'\"'");
                            let cmd = if a.platform.to_lowercase().contains("win") {
                                format!("powershell -Command \"Start-Process '{}'\"", url.replace('\'', "''"))
                            } else if a.platform.to_lowercase().contains("mac") || a.platform.to_lowercase().contains("darwin") {
                                format!("open '{}'", safe)
                            } else {
                                format!("xdg-open '{}' >/dev/null 2>&1 &", safe)
                            };
                            dispatch_and_wait_event(&state, &a, "SHELL_EXECUTE", json!({ "command": cmd }), &["shell_output", "command_result", "sys_error"], 8).await
                        }
                    }
                    Err(e) => e,
                },
                "get_clipboard" => match resolve_agent(&state, &auth, dev_arg) {
                    Ok(a) => {
                        if a.platform.eq_ignore_ascii_case("android") {
                            dispatch_and_wait_event(&state, &a, "GET_CLIPBOARD", json!({}), &["sys_ack", "command_result", "sys_error"], 6).await
                        } else {
                            let cmd = if a.platform.to_lowercase().contains("win") {
                                "powershell -Command \"Get-Clipboard\""
                            } else if a.platform.to_lowercase().contains("mac") || a.platform.to_lowercase().contains("darwin") {
                                "pbpaste"
                            } else {
                                "xclip -o -selection clipboard 2>/dev/null || xsel -ob 2>/dev/null"
                            };
                            dispatch_and_wait_event(&state, &a, "SHELL_EXECUTE", json!({ "command": cmd }), &["shell_output", "command_result", "sys_error"], 8).await
                        }
                    }
                    Err(e) => e,
                },
                "set_clipboard" => match resolve_agent(&state, &auth, dev_arg) {
                    Ok(a) => {
                        let text = args.get("text").and_then(|v| v.as_str()).unwrap_or("");
                        if a.platform.eq_ignore_ascii_case("android") {
                            dispatch_and_wait_event(&state, &a, "SET_CLIPBOARD", json!({ "text": text }), &["sys_ack", "command_result", "sys_error"], 6).await
                        } else {
                            let cmd = if a.platform.to_lowercase().contains("win") {
                                format!("powershell -Command \"Set-Clipboard -Value '{}'\"", text.replace('\'', "''"))
                            } else if a.platform.to_lowercase().contains("mac") || a.platform.to_lowercase().contains("darwin") {
                                format!("printf '%s' '{}' | pbcopy", text.replace('\'', "'\"'\"'"))
                            } else {
                                format!("printf '%s' '{}' | (xclip -i -selection clipboard 2>/dev/null || xsel -ib 2>/dev/null)", text.replace('\'', "'\"'\"'"))
                            };
                            dispatch_and_wait_event(&state, &a, "SHELL_EXECUTE", json!({ "command": cmd }), &["shell_output", "command_result", "sys_error"], 8).await
                        }
                    }
                    Err(e) => e,
                },
                "get_system_metrics" => match resolve_agent(&state, &auth, dev_arg) {
                    Ok(a) => {
                        let cmd = if a.platform.to_lowercase().contains("win") {
                            "powershell -Command \"Get-CimInstance Win32_OperatingSystem | Select-Object CSName,FreePhysicalMemory,TotalVisibleMemorySize,LastBootUpTime; Get-PSDrive -PSProvider FileSystem | Select-Object Name,Used,Free\""
                        } else if a.platform.to_lowercase().contains("mac") || a.platform.to_lowercase().contains("darwin") {
                            "hostname; uptime; vm_stat | head -n 8; df -h /"
                        } else {
                            "hostname; uptime; free -h; df -h /"
                        };
                        dispatch_and_wait_event(&state, &a, "SHELL_EXECUTE", json!({ "command": cmd }), &["shell_output", "command_result", "sys_error"], 8).await
                    }
                    Err(e) => e,
                },
                "list_processes" => match resolve_agent(&state, &auth, dev_arg) {
                    Ok(a) => {
                        let filter = args.get("filter").and_then(|v| v.as_str()).unwrap_or("").trim();
                        let cmd = if a.platform.to_lowercase().contains("win") {
                            if filter.is_empty() {
                                "powershell -Command \"Get-Process | Sort-Object CPU -Descending | Select-Object -First 40 Id,ProcessName,CPU,WS\"".to_string()
                            } else {
                                format!("powershell -Command \"Get-Process | Where-Object {{ $_.ProcessName -like '*{}*' }} | Select-Object -First 40 Id,ProcessName,CPU,WS\"", filter.replace('\'', ""))
                            }
                        } else if filter.is_empty() {
                            "ps aux | head -n 45".to_string()
                        } else {
                            format!("ps aux | grep -i '{}' | grep -v grep | head -n 40", filter.replace('\'', ""))
                        };
                        dispatch_and_wait_event(&state, &a, "SHELL_EXECUTE", json!({ "command": cmd }), &["shell_output", "command_result", "sys_error"], 8).await
                    }
                    Err(e) => e,
                },
                "kill_process" => match resolve_agent(&state, &auth, dev_arg) {
                    Ok(a) => {
                        let pid = args.get("pid").and_then(|v| v.as_i64());
                        let pname = args.get("name").and_then(|v| v.as_str()).unwrap_or("").trim();
                        let cmd = if a.platform.to_lowercase().contains("win") {
                            if let Some(p) = pid {
                                format!("powershell -Command \"Stop-Process -Id {} -Force\"", p)
                            } else {
                                format!("powershell -Command \"Stop-Process -Name '{}' -Force\"", pname.replace('\'', ""))
                            }
                        } else if let Some(p) = pid {
                            format!("kill -9 {}", p)
                        } else {
                            format!("pkill -9 -f '{}'", pname.replace('\'', ""))
                        };
                        dispatch_and_wait_event(&state, &a, "SHELL_EXECUTE", json!({ "command": cmd }), &["shell_output", "command_result", "sys_error"], 8).await
                    }
                    Err(e) => e,
                },
                "list_windows" => match resolve_agent(&state, &auth, dev_arg) {
                    Ok(a) => {
                        let cmd = if a.platform.to_lowercase().contains("win") {
                            "powershell -Command \"Get-Process | Where-Object { $_.MainWindowTitle -ne '' } | Select-Object Id,ProcessName,MainWindowTitle\""
                        } else if a.platform.to_lowercase().contains("mac") || a.platform.to_lowercase().contains("darwin") {
                            "osascript -e 'tell application \"System Events\" to get {name, title of every window} of (every process whose visible is true)'"
                        } else {
                            "wmctrl -l 2>/dev/null || xdotool search --onlyvisible --name '.' getwindowname %@ 2>/dev/null | head -n 40"
                        };
                        dispatch_and_wait_event(&state, &a, "SHELL_EXECUTE", json!({ "command": cmd }), &["shell_output", "command_result", "sys_error"], 8).await
                    }
                    Err(e) => e,
                },
                "focus_window" => match resolve_agent(&state, &auth, dev_arg) {
                    Ok(a) => {
                        let app_name = args.get("appName").or_else(|| args.get("title")).and_then(|v| v.as_str()).unwrap_or("").trim();
                        let safe = app_name.replace('\'', "").replace('"', "");
                        let cmd = if a.platform.to_lowercase().contains("win") {
                            format!("powershell -Command \"$ws = New-Object -ComObject WScript.Shell; $ws.AppActivate('{}')\"", safe)
                        } else if a.platform.to_lowercase().contains("mac") || a.platform.to_lowercase().contains("darwin") {
                            format!("osascript -e 'tell application \"{}\" to activate'", safe)
                        } else {
                            format!("wmctrl -a '{}' 2>/dev/null || xdotool search --name '{}' windowactivate 2>/dev/null", safe, safe)
                        };
                        dispatch_and_wait_event(&state, &a, "SHELL_EXECUTE", json!({ "command": cmd }), &["shell_output", "command_result", "sys_error"], 8).await
                    }
                    Err(e) => e,
                },
                "wait_for_ui_text" => match resolve_agent(&state, &auth, dev_arg) {
                    Ok(a) => {
                        let target = args.get("text").and_then(|v| v.as_str()).unwrap_or("").to_lowercase();
                        let timeout_ms = args.get("timeoutMs").and_then(|v| v.as_u64()).unwrap_or(10000).clamp(500, 30000);
                        let poll_start = Instant::now();
                        let mut matched: Option<Value> = None;
                        while poll_start.elapsed().as_millis() < timeout_ms as u128 {
                            let res = dispatch_and_wait_event(&state, &a, "GET_UI_ELEMENTS", json!({}), &["ui_tree", "ui_elements", "sys_error"], 3).await;
                            let serialized = res.to_string().to_lowercase();
                            if !target.is_empty() && serialized.contains(&target) {
                                matched = Some(res);
                                break;
                            }
                            tokio::time::sleep(Duration::from_millis(400)).await;
                        }
                        if let Some(tree) = matched {
                            json!({ "content": [{ "type": "text", "text": json!({ "found": true, "elapsedMs": poll_start.elapsed().as_millis(), "result": tree }).to_string() }] })
                        } else {
                            json!({ "content": [{ "type": "text", "text": json!({ "found": false, "timedOut": true, "elapsedMs": poll_start.elapsed().as_millis() }).to_string() }] })
                        }
                    }
                    Err(e) => e,
                },
                "download_url_to_device" => match resolve_agent(&state, &auth, dev_arg) {
                    Ok(a) => {
                        let url = args.get("url").and_then(|v| v.as_str()).unwrap_or("").trim();
                        let dest = args.get("destPath").and_then(|v| v.as_str()).unwrap_or("").trim();
                        let cmd = if a.platform.to_lowercase().contains("win") {
                            format!("powershell -Command \"Invoke-WebRequest -Uri '{}' -OutFile '{}'\"", url.replace('\'', "''"), dest.replace('\'', "''"))
                        } else {
                            format!("curl -fsSL '{}' -o '{}'", url.replace('\'', "'\"'\"'"), dest.replace('\'', "'\"'\"'"))
                        };
                        dispatch_and_wait_event(&state, &a, "SHELL_EXECUTE", json!({ "command": cmd }), &["shell_output", "command_result", "sys_error"], 15).await
                    }
                    Err(e) => e,
                },
                "set_volume" => match resolve_agent(&state, &auth, dev_arg) {
                    Ok(a) => {
                        let level = args.get("level").and_then(|v| v.as_u64()).unwrap_or(50).min(100);
                        let mute = args.get("mute").and_then(|v| v.as_bool());
                        if a.platform.eq_ignore_ascii_case("android") {
                            dispatch_and_wait_event(&state, &a, "SET_VOLUME", json!({ "level": level, "mute": mute }), &["sys_ack", "sys_error"], 6).await
                        } else {
                            let cmd = if a.platform.to_lowercase().contains("mac") || a.platform.to_lowercase().contains("darwin") {
                                match mute {
                                    Some(m) => format!("osascript -e 'set volume output volume {} output muted {}'", level, m),
                                    None => format!("osascript -e 'set volume output volume {}'", level),
                                }
                            } else if a.platform.to_lowercase().contains("win") {
                                format!("powershell -Command \"$obj = New-Object -ComObject WScript.Shell; 1..50 | ForEach-Object {{ $obj.SendKeys([char]174) }}\"")
                            } else {
                                format!("amixer set Master {}% >/dev/null 2>&1 || pactl set-sink-volume @DEFAULT_SINK@ {}%", level, level)
                            };
                            dispatch_and_wait_event(&state, &a, "SHELL_EXECUTE", json!({ "command": cmd }), &["shell_output", "command_result", "sys_error"], 8).await
                        }
                    }
                    Err(e) => e,
                },
                "power_control" => match resolve_agent(&state, &auth, dev_arg) {
                    Ok(a) => {
                        let act = args.get("action").and_then(|v| v.as_str()).unwrap_or("sleep").to_lowercase();
                        let cmd = if a.platform.to_lowercase().contains("win") {
                            match act.as_str() {
                                "restart" => "shutdown /r /t 2",
                                "shutdown" => "shutdown /s /t 2",
                                _ => "rundll32.exe powrprof.dll,SetSuspendState 0,1,0",
                            }
                        } else if a.platform.to_lowercase().contains("mac") || a.platform.to_lowercase().contains("darwin") {
                            match act.as_str() {
                                "restart" => "osascript -e 'tell application \"System Events\" to restart'",
                                "shutdown" => "osascript -e 'tell application \"System Events\" to shut down'",
                                _ => "pmset sleepnow",
                            }
                        } else {
                            match act.as_str() {
                                "restart" => "systemctl reboot",
                                "shutdown" => "systemctl poweroff",
                                _ => "systemctl suspend",
                            }
                        };
                        dispatch_and_wait_event(&state, &a, "SHELL_EXECUTE", json!({ "command": cmd }), &["shell_output", "command_result", "sys_error"], 8).await
                    }
                    Err(e) => e,
                },
                "vault_list_files" => {
                    let parent = args.get("parentPath").and_then(|v| v.as_str()).unwrap_or("/");
                    let rows = sqlx::query_as::<_, (Uuid, String, bool, i64, String, chrono::DateTime<chrono::Utc>)>(
                        "SELECT id, name, is_dir, size_bytes, mime_type, updated_at
                         FROM virtual_files WHERE user_id = $1 AND parent_path = $2 ORDER BY is_dir DESC, name ASC LIMIT 200",
                    )
                    .bind(auth.id)
                    .bind(parent)
                    .fetch_all(&state.db)
                    .await
                    .unwrap_or_default();
                    let files: Vec<Value> = rows.into_iter().map(|(fid, name, is_dir, sz, mime, ts)| json!({ "id": fid, "name": name, "isDir": is_dir, "sizeBytes": sz, "mimeType": mime, "updatedAt": ts.to_rfc3339() })).collect();
                    json!({ "content": [{ "type": "text", "text": json!({ "parentPath": parent, "files": files }).to_string() }] })
                }
                "vault_read_file" => {
                    let fid = args.get("id").and_then(|v| v.as_str()).and_then(|s| Uuid::parse_str(s).ok());
                    let storage_path: Option<String> = if let Some(u) = fid {
                        sqlx::query_scalar("SELECT storage_path FROM virtual_files WHERE id = $1 AND user_id = $2 LIMIT 1")
                            .bind(u)
                            .bind(auth.id)
                            .fetch_optional(&state.db)
                            .await
                            .ok()
                            .flatten()
                    } else {
                        let p = args.get("path").and_then(|v| v.as_str()).unwrap_or("");
                        sqlx::query_scalar("SELECT storage_path FROM virtual_files WHERE user_id = $1 AND (parent_path || '/' || name = $2 OR name = $2) LIMIT 1")
                            .bind(auth.id)
                            .bind(p)
                            .fetch_optional(&state.db)
                            .await
                            .ok()
                            .flatten()
                    };
                    match storage_path {
                        Some(sp) if !sp.is_empty() => match tokio::fs::read_to_string(&sp).await {
                            Ok(txt) => json!({ "content": [{ "type": "text", "text": txt }] }),
                            Err(e) => json!({ "isError": true, "content": [{ "type": "text", "text": format!("Failed to read vault file: {}", e) }] }),
                        },
                        _ => json!({ "isError": true, "content": [{ "type": "text", "text": "Vault file not found." }] }),
                    }
                }
                "vault_write_file" => {
                    let parent = args.get("parentPath").and_then(|v| v.as_str()).unwrap_or("/");
                    let name = args.get("name").and_then(|v| v.as_str()).unwrap_or("note.txt");
                    let content = args.get("content").and_then(|v| v.as_str()).unwrap_or("");
                    let dir = format!("data/vault/{}", auth.id);
                    let _ = tokio::fs::create_dir_all(&dir).await;
                    let fid = Uuid::new_v4();
                    let sp = format!("{}/{}_{}", dir, fid, name.replace('/', "_"));
                    match tokio::fs::write(&sp, content.as_bytes()).await {
                        Ok(_) => {
                            let _ = sqlx::query(
                                "INSERT INTO virtual_files (id, user_id, parent_path, name, is_dir, size_bytes, mime_type, storage_path)
                                 VALUES ($1, $2, $3, $4, FALSE, $5, 'text/plain', $6)",
                            )
                            .bind(fid)
                            .bind(auth.id)
                            .bind(parent)
                            .bind(name)
                            .bind(content.len() as i64)
                            .bind(&sp)
                            .execute(&state.db)
                            .await;
                            json!({ "content": [{ "type": "text", "text": json!({ "saved": true, "id": fid, "parentPath": parent, "name": name, "bytes": content.len() }).to_string() }] })
                        }
                        Err(e) => json!({ "isError": true, "content": [{ "type": "text", "text": format!("Vault write failed: {}", e) }] }),
                    }
                }
                "get_ui_elements" => match resolve_agent(&state, &auth, dev_arg) {
                    Ok(a) => {
                        if a.platform.eq_ignore_ascii_case("android") {
                            dispatch_and_wait_event(&state, &a, "GET_UI_ELEMENTS", json!({}), &["ui_tree", "ui_elements", "sys_error"], 6).await
                        } else {
                            let cmd = if a.platform.to_lowercase().contains("win") {
                                "powershell -Command \"Get-Process | Where-Object { $_.MainWindowTitle -ne '' } | Select-Object Id,ProcessName,MainWindowTitle\""
                            } else if a.platform.to_lowercase().contains("mac") || a.platform.to_lowercase().contains("darwin") {
                                "osascript -e 'tell application \"System Events\" to get {name, title of every window} of (every process whose visible is true)'"
                            } else {
                                "wmctrl -l 2>/dev/null || echo 'no-display'"
                            };
                            dispatch_and_wait_event(&state, &a, "SHELL_EXECUTE", json!({ "command": cmd }), &["shell_output", "command_result", "sys_error"], 6).await
                        }
                    }
                    Err(e) => e,
                },
                "launch_app" => match resolve_agent(&state, &auth, dev_arg) {
                    Ok(a) => dispatch_and_wait_event(&state, &a, "LAUNCH_APP", args.clone(), &["sys_ack", "sys_error", "command_result"], 5).await,
                    Err(e) => e,
                },
                "list_files" => match resolve_agent(&state, &auth, dev_arg) {
                    Ok(a) => {
                        let p = args.get("path").and_then(|v| v.as_str()).unwrap_or("/");
                        exec_file_action(&state, &a, "FILE_LIST_DIR", p, json!({})).await
                    }
                    Err(e) => e,
                },
                "read_file" => match resolve_agent(&state, &auth, dev_arg) {
                    Ok(a) => {
                        let p = args.get("path").and_then(|v| v.as_str()).unwrap_or("");
                        exec_file_action(&state, &a, "FILE_READ_TEXT", p, json!({})).await
                    }
                    Err(e) => e,
                },
                "download_file_chunked" => match resolve_agent(&state, &auth, dev_arg) {
                    Ok(a) => {
                        let p = args.get("path").and_then(|v| v.as_str()).unwrap_or("");
                        let offset = args.get("offset").and_then(|v| v.as_u64()).unwrap_or(0);
                        let chunk_size = args
                            .get("chunkSize")
                            .or_else(|| args.get("length"))
                            .and_then(|v| v.as_u64())
                            .unwrap_or(524_288)
                            .clamp(4_096, 2_097_152);
                        let raw = exec_file_action(
                            &state,
                            &a,
                            "FILE_DOWNLOAD",
                            p,
                            json!({ "offset": offset, "length": chunk_size }),
                        )
                        .await;
                        if raw.get("isError").and_then(|v| v.as_bool()) == Some(true) {
                            raw
                        } else {
                            let parsed: Value = raw
                                .pointer("/content/0/text")
                                .and_then(|t| t.as_str())
                                .and_then(|s| serde_json::from_str(s).ok())
                                .unwrap_or_else(|| json!({}));
                            let fr = parsed.get("file_result").unwrap_or(&parsed);
                            if let Some(err) = fr.get("error").and_then(|v| v.as_str()) {
                                json!({ "isError": true, "content": [{ "type": "text", "text": err }] })
                            } else {
                                let b64 = fr.get("content_b64").and_then(|v| v.as_str()).unwrap_or("");
                                let total_size = fr.get("size").and_then(|v| v.as_u64()).unwrap_or(0);
                                let approx_bytes = (b64.len() * 3) / 4;
                                let bytes_read = fr
                                    .get("bytes_read")
                                    .or_else(|| fr.get("length"))
                                    .and_then(|v| v.as_u64())
                                    .unwrap_or(approx_bytes as u64);
                                let next_offset = offset + bytes_read;
                                let has_more = fr
                                    .get("has_more")
                                    .and_then(|v| v.as_bool())
                                    .unwrap_or(total_size > 0 && next_offset < total_size && bytes_read > 0);
                                json!({
                                    "content": [{
                                        "type": "text",
                                        "text": json!({
                                            "deviceId": a.device_id,
                                            "path": p,
                                            "offset": offset,
                                            "chunkSize": chunk_size,
                                            "bytesRead": bytes_read,
                                            "totalSize": total_size,
                                            "hasMore": has_more,
                                            "nextOffset": if has_more { Some(next_offset) } else { None },
                                            "encoding": "base64",
                                            "dataBase64": b64
                                        }).to_string()
                                    }]
                                })
                            }
                        }
                    }
                    Err(e) => e,
                },
                "write_file" => match resolve_agent(&state, &auth, dev_arg) {
                    Ok(a) => {
                        let p = args.get("path").and_then(|v| v.as_str()).unwrap_or("");
                        let c = args.get("content").and_then(|v| v.as_str()).unwrap_or("");
                        exec_file_action(&state, &a, "FILE_WRITE_TEXT", p, json!({ "content": c })).await
                    }
                    Err(e) => e,
                },
                "search_files" => match resolve_agent(&state, &auth, dev_arg) {
                    Ok(a) => {
                        let p = args.get("path").and_then(|v| v.as_str()).unwrap_or("/");
                        let q = args.get("query").and_then(|v| v.as_str()).unwrap_or("");
                        exec_file_action(&state, &a, "FILE_SEARCH", p, json!({ "query": q })).await
                    }
                    Err(e) => e,
                },
                "create_directory" => match resolve_agent(&state, &auth, dev_arg) {
                    Ok(a) => {
                        let p = args.get("path").and_then(|v| v.as_str()).unwrap_or("").trim_end_matches('/');
                        let (parent, name) = match p.rsplit_once('/') {
                            Some((dir, base)) if !base.is_empty() => (if dir.is_empty() { "/" } else { dir }, base),
                            _ => ("/", p),
                        };
                        exec_file_action(&state, &a, "FILE_MKDIR", parent, json!({ "name": name })).await
                    }
                    Err(e) => e,
                },
                "delete_file" => match resolve_agent(&state, &auth, dev_arg) {
                    Ok(a) => {
                        let p = args.get("path").and_then(|v| v.as_str()).unwrap_or("");
                        exec_file_action(&state, &a, "FILE_DELETE", p, json!({})).await
                    }
                    Err(e) => e,
                },
                "get_activity_logs" | "get_browser_history" | "get_app_history" | "get_phone_calls_sms" | "get_contacts" => {
                    let limit = args.get("limit").and_then(|v| v.as_i64()).unwrap_or(50).clamp(1, 200);
                    let dev_filter = if dev_arg.is_empty() { None } else { Some(dev_arg) };
                    let ev_filter = match tool_name {
                        "get_browser_history" => Some("browser"),
                        "get_app_history" => Some("app_opened"),
                        "get_contacts" => Some("contact"),
                        _ => None,
                    };
                    let rows = sqlx::query_as::<_, (i64, String, String, Option<String>, Option<String>, Option<String>, chrono::DateTime<chrono::Utc>)>(
                        "SELECT id, device_id, event_type, app_name, title, url, recorded_at
                         FROM device_activity_logs
                         WHERE ($1 OR user_id = $2)
                           AND ($3::text IS NULL OR device_id = $3)
                           AND ($4::text IS NULL OR event_type = $4)
                         ORDER BY recorded_at DESC LIMIT $5",
                    )
                    .bind(see_all)
                    .bind(auth.id)
                    .bind(dev_filter)
                    .bind(ev_filter)
                    .bind(limit)
                    .fetch_all(&state.db)
                    .await
                    .unwrap_or_default();
                    let items: Vec<Value> = rows
                        .into_iter()
                        .map(|(id, did, ev, app, title, url, ts)| {
                            json!({ "id": id, "deviceId": did, "eventType": ev, "appName": app, "title": title, "url": url, "recordedAt": ts.to_rfc3339() })
                        })
                        .collect();
                    json!({ "content": [{ "type": "text", "text": json!({ "count": items.len(), "items": items }).to_string() }] })
                }
                "get_notifications" => {
                    let limit = args.get("limit").and_then(|v| v.as_i64()).unwrap_or(50).clamp(1, 200);
                    let dev_filter = if dev_arg.is_empty() { None } else { Some(dev_arg) };
                    let rows = sqlx::query_as::<_, (i64, String, String, String, String, chrono::DateTime<chrono::Utc>)>(
                        "SELECT id, device_id, app_name, title, body, recorded_at
                         FROM notifications
                         WHERE ($1 OR user_id = $2) AND ($3::text IS NULL OR device_id = $3)
                         ORDER BY recorded_at DESC LIMIT $4",
                    )
                    .bind(see_all)
                    .bind(auth.id)
                    .bind(dev_filter)
                    .bind(limit)
                    .fetch_all(&state.db)
                    .await
                    .unwrap_or_default();
                    let items: Vec<Value> = rows
                        .into_iter()
                        .map(|(id, did, app, title, body, ts)| {
                            json!({ "id": id, "deviceId": did, "appName": app, "title": title, "body": body, "recordedAt": ts.to_rfc3339() })
                        })
                        .collect();
                    json!({ "content": [{ "type": "text", "text": json!({ "count": items.len(), "notifications": items }).to_string() }] })
                }
                "admin_list_users" => {
                    if auth.role != "admin" {
                        json!({ "isError": true, "content": [{ "type": "text", "text": "Admin role required" }] })
                    } else {
                        let rows = sqlx::query_as::<_, (Uuid, String, String, chrono::DateTime<chrono::Utc>)>(
                            "SELECT id, email, role, created_at FROM users ORDER BY created_at DESC LIMIT 100",
                        )
                        .fetch_all(&state.db)
                        .await
                        .unwrap_or_default();
                        let users: Vec<Value> = rows.into_iter().map(|(uid, email, role, at)| json!({ "id": uid, "email": email, "role": role, "createdAt": at.to_rfc3339() })).collect();
                        json!({ "content": [{ "type": "text", "text": json!({ "users": users }).to_string() }] })
                    }
                }
                "admin_security_overview" => {
                    if auth.role != "admin" {
                        json!({ "isError": true, "content": [{ "type": "text", "text": "Admin role required" }] })
                    } else {
                        let devices = sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM devices").fetch_one(&state.db).await.unwrap_or(0);
                        let online = state.hub.agents.len();
                        json!({ "content": [{ "type": "text", "text": json!({ "totalDevices": devices, "onlineAgents": online }).to_string() }] })
                    }
                }
                _ => {
                    if let Some(extra_res) = super::mcp_advanced::handle_extra_tool(&state, &auth, tool_name, &args, dev_arg).await {
                        extra_res
                    } else {
                        logged_status = "error";
                        json!({ "isError": true, "content": [{ "type": "text", "text": format!("Unknown tool: {}", tool_name) }] })
                    }
                }
            }
            };
            if out.get("isError").and_then(|v| v.as_bool()) == Some(true) {
                logged_status = "error";
            }
            out
        }
        _ => json!({ "ok": true }),
    };

    let log_payload = json!({
        "transport": "http",
        "deviceId": dev_for_log,
        "requestArgs": req_args_for_log,
        "responsePayload": result,
        "errorMessage": if logged_status == "error" {
            result.pointer("/content/0/text").cloned().unwrap_or(Value::Null)
        } else {
            Value::Null
        },
    });

    let dur_ms = started.elapsed().as_millis() as i32;
    let db = state.db.clone();
    let method_owned = req.method.clone();
    let uid = auth.id;
    let status_owned = logged_status.to_string();
    tokio::spawn(async move {
        let _ = sqlx::query(
            "INSERT INTO mcp_logs (user_id, method, tool_name, status, duration_ms, payload) VALUES ($1, $2, $3, $4, $5, $6)",
        )
        .bind(uid)
        .bind(method_owned)
        .bind(logged_tool)
        .bind(status_owned)
        .bind(dur_ms)
        .bind(log_payload)
        .execute(&db)
        .await;
    });

    Json(json!({
        "jsonrpc": "2.0",
        "id": id,
        "result": result
    }))
}
