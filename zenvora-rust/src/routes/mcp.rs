use axum::{
    extract::{Path, Query, State},
    http::StatusCode,
    response::IntoResponse,
    routing::{delete, get, patch, post},
    Json, Router,
};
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
        .route("/", post(mcp_rpc))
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
    let rows = sqlx::query_as::<_, (i64, String, Option<String>, String, i32, chrono::DateTime<chrono::Utc>)>(
        "SELECT id, method, tool_name, status, duration_ms, created_at FROM mcp_logs
         WHERE ($1 OR user_id = $2) ORDER BY created_at DESC LIMIT 100",
    )
    .bind(see_all)
    .bind(auth.id)
    .fetch_all(&state.db)
    .await
    .unwrap_or_default();

    let logs: Vec<Value> = rows
        .into_iter()
        .map(|(id, method, tool, status, dur, at)| {
            json!({ "id": id, "method": method, "toolName": tool, "status": status, "durationMs": dur, "createdAt": at.to_rfc3339() })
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

fn resolve_agent(state: &AppState, auth: &AuthUser, requested: &str) -> Result<AgentConn, Value> {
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

async fn exec_file_action(
    state: &AppState,
    agent: &AgentConn,
    op: &str,
    path: &str,
    extra: Value,
) -> Value {
    let req_id = format!("mcp-file-{}", Uuid::new_v4().simple());
    let (tx, rx) = oneshot::channel::<Value>();
    state.hub.file_waiters.insert(req_id.clone(), tx);

    let mut payload = json!({
        "request_id": req_id,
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
        "action": "FILE_EXEC",
        "request_id": req_id,
        "payload": payload,
    });
    if agent
        .tx
        .try_send(axum::extract::ws::Message::Text(pkt.to_string()))
        .is_err()
    {
        state.hub.file_waiters.remove(&req_id);
        return json!({ "isError": true, "content": [{ "type": "text", "text": "Failed to send FILE_EXEC to agent" }] });
    }

    match tokio::time::timeout(Duration::from_secs(12), rx).await {
        Ok(Ok(res)) => json!({ "content": [{ "type": "text", "text": res.to_string() }] }),
        _ => {
            state.hub.file_waiters.remove(&req_id);
            json!({ "isError": true, "content": [{ "type": "text", "text": format!("Timed out waiting for {} on '{}'", op, path) }] })
        }
    }
}

async fn dispatch_and_wait_event(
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
    json!([
        { "name": "who_am_i", "description": "Get authenticated MCP user and permissions", "inputSchema": { "type": "object", "properties": {} } },
        { "name": "list_devices", "description": "List all paired devices with live online/offline status, IP, OS, battery, and hardware info", "inputSchema": { "type": "object", "properties": {} } },
        { "name": "get_device_details", "description": "Get detailed hardware, geo, network, and presence info for a device", "inputSchema": { "type": "object", "properties": { "deviceId": { "type": "string" } } } },
        { "name": "lock_device", "description": "Lock a connected device screen immediately", "inputSchema": { "type": "object", "properties": { "deviceId": { "type": "string" } } } },
        { "name": "control_agent_lifecycle", "description": "Restart, update, or check status of a connected agent", "inputSchema": { "type": "object", "properties": { "deviceId": { "type": "string" }, "action": { "type": "string" } } } },
        { "name": "run_shell_command", "description": "Execute a shell/terminal command on a device and return live output", "inputSchema": { "type": "object", "properties": { "deviceId": { "type": "string" }, "command": { "type": "string" } }, "required": ["command"] } },
        { "name": "dispatch_shell", "description": "Alias for run_shell_command", "inputSchema": { "type": "object", "properties": { "deviceId": { "type": "string" }, "command": { "type": "string" } }, "required": ["command"] } },
        { "name": "send_agent_command", "description": "Send any raw action + payload to an agent and wait dynamically for its response", "inputSchema": { "type": "object", "properties": { "deviceId": { "type": "string" }, "action": { "type": "string" }, "payload": { "type": "object" } }, "required": ["action"] } },
        { "name": "take_screenshot", "description": "Capture a live screenshot from the device screen and return it as an image", "inputSchema": { "type": "object", "properties": { "deviceId": { "type": "string" }, "maxWidth": { "type": "number" }, "quality": { "type": "number" } } } },
        { "name": "capture_camera", "description": "Capture a live photo frame from the device camera and return it as an image", "inputSchema": { "type": "object", "properties": { "deviceId": { "type": "string" }, "camera": { "type": "string" }, "cameraIndex": { "type": "number" } } } },
        { "name": "gui_interact", "description": "Control screen motion and input: mouse move, click, double_click, right_click, drag, scroll, tap, swipe, type text, or key press", "inputSchema": { "type": "object", "properties": { "deviceId": { "type": "string" }, "mode": { "type": "string", "description": "click | double_click | right_click | move | drag | scroll | tap | swipe | type | key" }, "x": { "type": "number" }, "y": { "type": "number" }, "x2": { "type": "number" }, "y2": { "type": "number" }, "dx": { "type": "number" }, "dy": { "type": "number" }, "text": { "type": "string" }, "key": { "type": "string" }, "button": { "type": "string" } }, "required": ["mode"] } },
        { "name": "get_ui_elements", "description": "Inspect live UI/accessibility tree elements on the device screen", "inputSchema": { "type": "object", "properties": { "deviceId": { "type": "string" } } } },
        { "name": "launch_app", "description": "Launch an application by name or package on the device", "inputSchema": { "type": "object", "properties": { "deviceId": { "type": "string" }, "appName": { "type": "string" }, "packageName": { "type": "string" } } } },
        { "name": "list_files", "description": "List directory contents on a connected device", "inputSchema": { "type": "object", "properties": { "deviceId": { "type": "string" }, "path": { "type": "string" } } } },
        { "name": "read_file", "description": "Read file contents from a connected device", "inputSchema": { "type": "object", "properties": { "deviceId": { "type": "string" }, "path": { "type": "string" } }, "required": ["path"] } },
        { "name": "write_file", "description": "Write or update a file on a connected device", "inputSchema": { "type": "object", "properties": { "deviceId": { "type": "string" }, "path": { "type": "string" }, "content": { "type": "string" } }, "required": ["path", "content"] } },
        { "name": "search_files", "description": "Search for files by name/pattern on a connected device", "inputSchema": { "type": "object", "properties": { "deviceId": { "type": "string" }, "path": { "type": "string" }, "query": { "type": "string" } }, "required": ["query"] } },
        { "name": "create_directory", "description": "Create a directory on a connected device", "inputSchema": { "type": "object", "properties": { "deviceId": { "type": "string" }, "path": { "type": "string" } }, "required": ["path"] } },
        { "name": "delete_file", "description": "Delete a file or directory on a connected device", "inputSchema": { "type": "object", "properties": { "deviceId": { "type": "string" }, "path": { "type": "string" } }, "required": ["path"] } },
        { "name": "get_activity_logs", "description": "Fetch recent device activity logs (apps, windows, events)", "inputSchema": { "type": "object", "properties": { "deviceId": { "type": "string" }, "limit": { "type": "number" } } } },
        { "name": "get_browser_history", "description": "Fetch browser URL history for a device", "inputSchema": { "type": "object", "properties": { "deviceId": { "type": "string" }, "limit": { "type": "number" } } } },
        { "name": "get_app_history", "description": "Fetch application launch & usage history for a device", "inputSchema": { "type": "object", "properties": { "deviceId": { "type": "string" }, "limit": { "type": "number" } } } },
        { "name": "get_notifications", "description": "Read recent notifications captured from a device", "inputSchema": { "type": "object", "properties": { "deviceId": { "type": "string" }, "limit": { "type": "number" } } } },
        { "name": "get_phone_calls_sms", "description": "Fetch call logs and SMS messages for an Android device", "inputSchema": { "type": "object", "properties": { "deviceId": { "type": "string" }, "limit": { "type": "number" } } } },
        { "name": "get_contacts", "description": "Fetch contacts synced from a device", "inputSchema": { "type": "object", "properties": { "deviceId": { "type": "string" }, "limit": { "type": "number" } } } },
        { "name": "admin_list_users", "description": "Admin only: list registered Zenvora users", "inputSchema": { "type": "object", "properties": {} } },
        { "name": "admin_security_overview", "description": "Admin only: get security & audit overview", "inputSchema": { "type": "object", "properties": {} } }
    ])
}

async fn mcp_rpc(
    State(state): State<AppState>,
    auth: AuthUser,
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
                "capabilities": { "tools": { "listChanged": false } }
            })
        }
        "notifications/initialized" | "ping" => {
            logged_tool = Some(req.method.clone());
            json!({})
        }
        "tools/list" => {
            logged_tool = Some("tools/list".to_string());
            json!({ "tools": tool_definitions() })
        }
        "tools/call" => {
            let params = req.params.unwrap_or_else(|| json!({}));
            let tool_name = params.get("name").and_then(|v| v.as_str()).unwrap_or("");
            let args = params.get("arguments").cloned().unwrap_or_else(|| json!({}));
            logged_tool = Some(tool_name.to_string());
            req_args_for_log = args.clone();
            let dev_arg = args.get("deviceId").and_then(|v| v.as_str()).unwrap_or("");
            if !dev_arg.is_empty() {
                dev_for_log = Some(dev_arg.to_string());
            }
            let see_all = auth.role == "admin";

            let out = match tool_name {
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
                            "EXEC_SHELL",
                            json!({ "command": cmd }),
                            &["shell_result", "terminal_output", "command_result", "sys_error"],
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
                            "targetDeviceId": a.device_id,
                            "action": act,
                            "payload": payload,
                        });
                        let ok = a.tx.try_send(axum::extract::ws::Message::Text(pkt.to_string())).is_ok();
                        json!({ "content": [{ "type": "text", "text": json!({ "dispatched": ok, "deviceId": a.device_id, "action": act, "payload": payload }).to_string() }] })
                    }
                    Err(e) => e,
                },
                "get_ui_elements" => match resolve_agent(&state, &auth, dev_arg) {
                    Ok(a) => dispatch_and_wait_event(&state, &a, "GET_UI_ELEMENTS", json!({}), &["ui_tree", "ui_elements", "sys_error"], 6).await,
                    Err(e) => e,
                },
                "launch_app" => match resolve_agent(&state, &auth, dev_arg) {
                    Ok(a) => dispatch_and_wait_event(&state, &a, "LAUNCH_APP", args.clone(), &["sys_ack", "sys_error", "command_result"], 5).await,
                    Err(e) => e,
                },
                "list_files" => match resolve_agent(&state, &auth, dev_arg) {
                    Ok(a) => {
                        let p = args.get("path").and_then(|v| v.as_str()).unwrap_or("/");
                        exec_file_action(&state, &a, "LIST_DIR", p, json!({})).await
                    }
                    Err(e) => e,
                },
                "read_file" => match resolve_agent(&state, &auth, dev_arg) {
                    Ok(a) => {
                        let p = args.get("path").and_then(|v| v.as_str()).unwrap_or("");
                        exec_file_action(&state, &a, "READ_FILE", p, json!({})).await
                    }
                    Err(e) => e,
                },
                "write_file" => match resolve_agent(&state, &auth, dev_arg) {
                    Ok(a) => {
                        let p = args.get("path").and_then(|v| v.as_str()).unwrap_or("");
                        let c = args.get("content").and_then(|v| v.as_str()).unwrap_or("");
                        exec_file_action(&state, &a, "WRITE_FILE", p, json!({ "content": c })).await
                    }
                    Err(e) => e,
                },
                "search_files" => match resolve_agent(&state, &auth, dev_arg) {
                    Ok(a) => {
                        let p = args.get("path").and_then(|v| v.as_str()).unwrap_or("/");
                        let q = args.get("query").and_then(|v| v.as_str()).unwrap_or("");
                        exec_file_action(&state, &a, "SEARCH_FILES", p, json!({ "query": q })).await
                    }
                    Err(e) => e,
                },
                "create_directory" => match resolve_agent(&state, &auth, dev_arg) {
                    Ok(a) => {
                        let p = args.get("path").and_then(|v| v.as_str()).unwrap_or("");
                        exec_file_action(&state, &a, "MKDIR", p, json!({})).await
                    }
                    Err(e) => e,
                },
                "delete_file" => match resolve_agent(&state, &auth, dev_arg) {
                    Ok(a) => {
                        let p = args.get("path").and_then(|v| v.as_str()).unwrap_or("");
                        exec_file_action(&state, &a, "DELETE_FILE", p, json!({})).await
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
                    logged_status = "error";
                    json!({ "isError": true, "content": [{ "type": "text", "text": format!("Unknown tool: {}", tool_name) }] })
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
