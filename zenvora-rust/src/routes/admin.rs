use axum::{
    extract::{Path, State},
    http::StatusCode,
    response::IntoResponse,
    routing::{delete, get, post, put},
    Json, Router,
};
use serde::Deserialize;
use serde_json::{json, Value};
use uuid::Uuid;

use crate::{auth::AuthUser, state::AppState};

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/overview", get(overview))
        .route("/stats", get(overview))
        .route("/users", get(list_users))
        .route("/users/:id", delete(delete_user))
        .route("/users/:id/audit", get(user_audit))
        .route("/users/:id/config", get(get_user_config))
        .route("/users/:id/role", put(update_role))
        .route("/users/:id/block", put(toggle_block).post(block_user_post))
        .route("/users/:id/unblock", post(unblock_user_post))
        .route("/users/:id/permissions", put(update_permissions))
        .route("/permissions/:id", get(get_user_permissions).put(update_permissions))
        .route("/permissions/bulk-grant", post(bulk_grant_permissions))
        .route("/permissions/bulk-reset", post(bulk_reset_permissions))
        .route("/devices", get(list_all_devices))
        .route("/online-users", get(online_users))
        .route("/security", get(security_audit))
        .route("/security/database-sync", get(get_db_sync).post(save_db_sync))
        .route("/security/alerts", get(get_security_alerts))
        .route("/security/blocked-ips", get(get_admin_blocked_ips).post(add_admin_blocked_ip))
        .route("/security/blocked-ips/:id/unblock", post(unblock_admin_ip))
        .route("/security/api-users", get(get_security_api_users))
        .route("/security/test-admin-db", post(test_admin_db))
        .route("/security/device-cloudinary", post(toggle_device_cloudinary))
        .route("/storage-analytics", get(storage_analytics))
}

fn require_admin(auth: &AuthUser) -> Result<(), (StatusCode, Json<Value>)> {
    if auth.role != "admin" || !auth.admin_unlocked {
        return Err((
            StatusCode::FORBIDDEN,
            Json(json!({ "success": false, "message": "Admin access required." })),
        ));
    }
    Ok(())
}

#[derive(Deserialize)]
struct RoleReq {
    role: String,
}

#[derive(Deserialize)]
struct BlockReq {
    #[serde(rename = "isBlocked")]
    is_blocked: bool,
}

#[derive(Deserialize)]
struct PermsReq {
    pages: Option<Vec<String>>,
    tier: Option<String>,
}

async fn overview(State(state): State<AppState>, auth: AuthUser) -> impl IntoResponse {
    if let Err(e) = require_admin(&auth) {
        return e;
    }

    let users_count = sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM users")
        .fetch_one(&state.db)
        .await
        .unwrap_or(0);
    let devices_count = sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM devices")
        .fetch_one(&state.db)
        .await
        .unwrap_or(0);
    let logs_count = sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM device_activity_logs")
        .fetch_one(&state.db)
        .await
        .unwrap_or(0);
    let notifs_count = sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM notifications")
        .fetch_one(&state.db)
        .await
        .unwrap_or(0);

    (
        StatusCode::OK,
        Json(json!({
            "success": true,
            "stats": {
                "users": users_count,
                "devices": devices_count,
                "liveAgents": state.hub.agents.len(),
                "liveDashboards": state.hub.dashboards.len(),
                "activityLogs": logs_count,
                "notifications": notifs_count
            }
        })),
    )
}

async fn list_users(State(state): State<AppState>, auth: AuthUser) -> impl IntoResponse {
    if let Err(e) = require_admin(&auth) {
        return e;
    }

    let rows = sqlx::query_as::<_, (Uuid, String, String, String, bool, Option<chrono::DateTime<chrono::Utc>>, chrono::DateTime<chrono::Utc>, Option<Value>)>(
        "SELECT u.id, u.name, u.email, u.role, u.is_blocked, u.last_login_at, u.created_at, up.pages
         FROM users u
         LEFT JOIN user_permissions up ON up.user_id = u.id
         ORDER BY u.created_at DESC LIMIT 500",
    )
    .fetch_all(&state.db)
    .await
    .unwrap_or_default();

    let users: Vec<Value> = rows
        .into_iter()
        .map(|(id, name, email, role, is_blocked, last_login, created_at, pages_opt)| {
            let pages_val = pages_opt.unwrap_or_else(|| json!(["dashboard", "devices", "settings"]));
            json!({
                "id": id,
                "name": name,
                "email": email,
                "role": role,
                "isBlocked": is_blocked,
                "pages": pages_val,
                "lastLoginAt": last_login.map(|d| d.to_rfc3339()),
                "createdAt": created_at.to_rfc3339(),
            })
        })
        .collect();

    (
        StatusCode::OK,
        Json(json!({
            "success": true,
            "users": users,
            "pageKeys": [
                "dashboard", "devices", "settings",
                "camera", "screen", "files", "shell", "ops", "apps", "fleet", "cockpit",
                "notifications", "console", "architecture", "usage", "mcp",
                "logs", "logs.browser", "logs.activity", "logs.apps", "logs.usage",
                "phone", "phone.calls", "phone.sms", "phone.contacts", "phone.lock",
                "settings.custom_db", "settings.cloudinary", "settings.ai", "settings.security",
                "usage.charts", "usage.3d",
                "apps.installer", "apps.screen",
                "admin", "devices.any"
            ],
            "pageLabels": {
                "dashboard": "Dashboard (Free)",
                "devices": "Devices (Free)",
                "settings": "Settings (Free)",
                "camera": "Camera Access (Premium)",
                "screen": "Screen Monitor (Premium)",
                "files": "File Manager (Premium)",
                "shell": "Shell Control (Premium)",
                "ops": "Agent Ops (Premium)",
                "apps": "Install Apps Suite (All Tabs)",
                "fleet": "Fleet Grid (Premium)",
                "cockpit": "Cockpit Control (Premium)",
                "notifications": "Notifications (Premium)",
                "console": "Live Console (Premium)",
                "architecture": "Architecture & Diagrams (Premium)",
                "usage": "Usage Metrics Suite (All Tabs)",
                "mcp": "MCP AI Access (Premium)",
                "logs": "Activity Logs Suite (All Tabs)",
                "logs.browser": "Browser History Tab (Add-on)",
                "logs.activity": "Activity Logs Tab (Add-on)",
                "logs.apps": "App Usage Tab (Add-on)",
                "logs.usage": "Usage Telemetry Tab (Add-on)",
                "phone": "Phone Suite (All Tabs)",
                "phone.calls": "Call Logs Tab",
                "phone.sms": "SMS Messages Tab",
                "phone.contacts": "Contacts Tab",
                "phone.lock": "Remote Lock Control",
                "settings.custom_db": "Custom Database Tab",
                "settings.cloudinary": "Cloudinary Media Tab",
                "settings.ai": "AI Engine Tab",
                "settings.security": "Security Settings Tab",
                "usage.charts": "Usage Charts Tab",
                "usage.3d": "3D Usage Analytics Tab",
                "apps.installer": "App Installer Tab",
                "apps.screen": "App Screen Tab",
                "admin": "System Administrator",
                "devices.any": "Access Any Device"
            },
            "proNormalPages": [
                "dashboard", "devices", "settings", "camera", "screen", "files", "shell",
                "notifications", "logs", "logs.activity", "logs.browser", "logs.apps",
                "usage", "usage.charts", "mcp"
            ]
        })),
    )
}

async fn update_role(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<Uuid>,
    Json(body): Json<RoleReq>,
) -> impl IntoResponse {
    if let Err(e) = require_admin(&auth) {
        return e;
    }
    let role = if body.role == "admin" { "admin" } else { "user" };
    let _ = sqlx::query("UPDATE users SET role = $1, updated_at = NOW() WHERE id = $2")
        .bind(role)
        .bind(id)
        .execute(&state.db)
        .await;
    (StatusCode::OK, Json(json!({ "success": true, "id": id, "role": role })))
}

async fn set_user_block_state(
    state: &AppState,
    admin: &AuthUser,
    id: Uuid,
    is_blocked: bool,
    reason: &str,
) {
    let _ = sqlx::query(
        "UPDATE users
         SET is_blocked = $1,
             blocked_reason = $2,
             blocked_at = CASE WHEN $1 THEN NOW() ELSE NULL END,
             auth_token_hash = CASE WHEN $1 THEN '' ELSE auth_token_hash END,
             current_page = CASE WHEN $1 THEN '' ELSE current_page END,
             updated_at = NOW()
         WHERE id = $3",
    )
    .bind(is_blocked)
    .bind(reason)
    .bind(id)
    .execute(&state.db)
    .await;

    if let Ok(mut conn) = state.redis.get().await {
        let block_key = format!("zenvora:blocked:{}", id);
        if is_blocked {
            let _: Result<(), _> = deadpool_redis::redis::cmd("SETEX")
                .arg(&block_key)
                .arg(604800)
                .arg("1")
                .query_async(&mut conn)
                .await;
        } else {
            let _: Result<(), _> = deadpool_redis::redis::cmd("DEL")
                .arg(&block_key)
                .query_async(&mut conn)
                .await;
        }
    }

    let target_email = sqlx::query_scalar::<_, String>("SELECT email FROM users WHERE id = $1")
        .bind(id)
        .fetch_optional(&state.db)
        .await
        .ok()
        .flatten()
        .unwrap_or_default();

    let _ = sqlx::query(
        "INSERT INTO user_audit_logs (user_id, email, event_type, page, status, reason)
         VALUES ($1, $2, $3, '/admin/online-users', $4, $5)",
    )
    .bind(id)
    .bind(target_email)
    .bind(if is_blocked { "user_blocked" } else { "user_unblocked" })
    .bind(if is_blocked { "blocked" } else { "ok" })
    .bind(if reason.is_empty() {
        format!("Updated by {}", admin.email)
    } else {
        reason.to_string()
    })
    .execute(&state.db)
    .await;
}

async fn toggle_block(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<Uuid>,
    Json(body): Json<BlockReq>,
) -> impl IntoResponse {
    if let Err(e) = require_admin(&auth) {
        return e;
    }
    set_user_block_state(&state, &auth, id, body.is_blocked, "").await;
    (StatusCode::OK, Json(json!({ "success": true, "id": id, "isBlocked": body.is_blocked })))
}

async fn block_user_post(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<Uuid>,
    body: Option<Json<Value>>,
) -> impl IntoResponse {
    if let Err(e) = require_admin(&auth) {
        return e;
    }
    let reason = body
        .as_ref()
        .and_then(|b| b.get("reason"))
        .and_then(|v| v.as_str())
        .unwrap_or("Blocked by administrator")
        .to_string();
    set_user_block_state(&state, &auth, id, true, &reason).await;
    (StatusCode::OK, Json(json!({ "success": true, "id": id, "isBlocked": true })))
}

async fn unblock_user_post(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<Uuid>,
) -> impl IntoResponse {
    if let Err(e) = require_admin(&auth) {
        return e;
    }
    set_user_block_state(&state, &auth, id, false, "").await;
    (StatusCode::OK, Json(json!({ "success": true, "id": id, "isBlocked": false })))
}

async fn delete_user(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<Uuid>,
) -> impl IntoResponse {
    if let Err(e) = require_admin(&auth) {
        return e;
    }
    let _ = sqlx::query("DELETE FROM users WHERE id = $1 AND id != $2")
        .bind(id)
        .bind(auth.id)
        .execute(&state.db)
        .await;
    (StatusCode::OK, Json(json!({ "success": true, "id": id })))
}

async fn get_user_permissions(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<Uuid>,
) -> impl IntoResponse {
    if let Err(e) = require_admin(&auth) {
        return e;
    }
    let pages = sqlx::query_scalar::<_, Value>("SELECT pages FROM user_permissions WHERE user_id = $1")
        .bind(id)
        .fetch_optional(&state.db)
        .await
        .ok()
        .flatten()
        .unwrap_or_else(|| json!(["dashboard", "devices", "settings"]));
    (StatusCode::OK, Json(json!({ "success": true, "userId": id, "pages": pages })))
}

fn pages_for_tier(tier: &str) -> Vec<String> {
    let base = vec![
        "dashboard", "devices", "screen", "screen.control", "camera", "camera.record",
        "files", "files.download", "files.upload", "shell", "notifications",
        "logs", "logs.activity", "logs.browser", "logs.apps", "usage", "usage.charts",
        "mcp", "settings",
    ];
    let mut out: Vec<String> = base.into_iter().map(String::from).collect();
    if tier.eq_ignore_ascii_case("ultimate") || tier.eq_ignore_ascii_case("all") {
        for extra in ["usage.3d", "console", "settings.network", "settings.db", "settings.ai", "apps", "phone"] {
            out.push(extra.to_string());
        }
    }
    out
}

async fn bulk_grant_permissions(
    State(state): State<AppState>,
    auth: AuthUser,
    Json(body): Json<PermsReq>,
) -> impl IntoResponse {
    if let Err(e) = require_admin(&auth) {
        return e;
    }
    let resolved_pages = match body.pages {
        Some(p) if !p.is_empty() => p,
        _ => pages_for_tier(body.tier.as_deref().unwrap_or("pro")),
    };
    let pages_val = serde_json::to_value(&resolved_pages).unwrap_or_else(|_| json!([]));
    let _ = sqlx::query(
        "INSERT INTO user_permissions (user_id, pages, updated_at)
         SELECT id, $1, NOW() FROM users
         ON CONFLICT (user_id) DO UPDATE SET pages = EXCLUDED.pages, updated_at = NOW()",
    )
    .bind(&pages_val)
    .execute(&state.db)
    .await;
    (StatusCode::OK, Json(json!({ "success": true, "pages": resolved_pages })))
}

async fn bulk_reset_permissions(State(state): State<AppState>, auth: AuthUser) -> impl IntoResponse {
    if let Err(e) = require_admin(&auth) {
        return e;
    }
    let def = json!(["dashboard", "devices", "settings"]);
    let _ = sqlx::query(
        "INSERT INTO user_permissions (user_id, pages, updated_at)
         SELECT id, $1, NOW() FROM users
         ON CONFLICT (user_id) DO UPDATE SET pages = EXCLUDED.pages, updated_at = NOW()",
    )
    .bind(&def)
    .execute(&state.db)
    .await;
    (StatusCode::OK, Json(json!({ "success": true })))
}

async fn storage_analytics(State(state): State<AppState>, auth: AuthUser) -> impl IntoResponse {
    if let Err(e) = require_admin(&auth) {
        return e;
    }
    let media_bytes = sqlx::query_scalar::<_, i64>("SELECT COALESCE(SUM(size_bytes), 0)::bigint FROM media_assets")
        .fetch_one(&state.db)
        .await
        .unwrap_or(0);
    let media_count = sqlx::query_scalar::<_, i64>("SELECT COUNT(*)::bigint FROM media_assets")
        .fetch_one(&state.db)
        .await
        .unwrap_or(0);
    let vfiles_bytes = sqlx::query_scalar::<_, i64>("SELECT COALESCE(SUM(size_bytes), 0)::bigint FROM virtual_files")
        .fetch_one(&state.db)
        .await
        .unwrap_or(0);
    let vfiles_count = sqlx::query_scalar::<_, i64>("SELECT COUNT(*)::bigint FROM virtual_files")
        .fetch_one(&state.db)
        .await
        .unwrap_or(0);
    let total_users = sqlx::query_scalar::<_, i64>("SELECT COUNT(*)::bigint FROM users")
        .fetch_one(&state.db)
        .await
        .unwrap_or(0);
    let total_devices = sqlx::query_scalar::<_, i64>("SELECT COUNT(*)::bigint FROM devices")
        .fetch_one(&state.db)
        .await
        .unwrap_or(0);
    let total_logs = sqlx::query_scalar::<_, i64>("SELECT COUNT(*)::bigint FROM device_activity_logs")
        .fetch_one(&state.db)
        .await
        .unwrap_or(0);

    let user_rows = sqlx::query_as::<_, (Uuid, String, String, i64, i64)>(
        "SELECT u.id, u.name, u.email,
                (SELECT COUNT(*)::bigint FROM devices d WHERE d.user_id = u.id),
                (SELECT COUNT(*)::bigint FROM device_activity_logs l WHERE l.user_id = u.id)
         FROM users u
         ORDER BY u.created_at DESC
         LIMIT 50",
    )
    .fetch_all(&state.db)
    .await
    .unwrap_or_default();
    let user_storage: Vec<Value> = user_rows
        .into_iter()
        .map(|(uid, uname, uemail, dcnt, lcnt)| {
            json!({
                "userId": uid,
                "name": uname,
                "email": uemail,
                "deviceCount": dcnt,
                "cloudinaryFiles": 0,
                "cloudinaryBytes": 0,
                "dbRecords": lcnt,
            })
        })
        .collect();

    let dev_rows = sqlx::query_as::<_, (String, String, Option<Uuid>, String, String, String, bool, i64, i64, i64)>(
        "SELECT d.device_id, d.hostname, d.user_id, COALESCE(u.name, 'User'), COALESCE(u.email, ''), d.platform, d.cloudinary_enabled,
                (SELECT COUNT(*)::bigint FROM media_assets m WHERE m.device_id = d.device_id),
                (SELECT COALESCE(SUM(m.size_bytes), 0)::bigint FROM media_assets m WHERE m.device_id = d.device_id),
                (SELECT COUNT(*)::bigint FROM device_activity_logs l WHERE l.device_id = d.device_id)
         FROM devices d LEFT JOIN users u ON u.id = d.user_id
         ORDER BY d.last_seen DESC LIMIT 50",
    )
    .fetch_all(&state.db)
    .await
    .unwrap_or_default();
    let device_storage: Vec<Value> = dev_rows
        .into_iter()
        .map(|(did, host, uid, uname, uemail, plat, cld_on, mcnt, mbytes, lcnt)| {
            json!({
                "deviceId": did,
                "hostname": host,
                "userId": uid,
                "userName": uname,
                "userEmail": uemail,
                "platform": plat,
                "cloudinaryEnabled": cld_on,
                "cloudinaryFiles": mcnt,
                "cloudinaryBytes": mbytes,
                "dbRecords": lcnt,
            })
        })
        .collect();

    let recent_rows = sqlx::query_as::<_, (String, String, String, i64, String, String, chrono::DateTime<chrono::Utc>)>(
        "SELECT id, name, device_id, size_bytes, mime_type, resource_type, created_at FROM (
            SELECT id::text AS id, filename AS name, device_id, size_bytes, mime_type, 'media'::text AS resource_type, created_at
            FROM media_assets
            UNION ALL
            SELECT id::text AS id, name, 'VIRTUAL-VAULT'::text AS device_id, size_bytes, mime_type, 'vault'::text AS resource_type, created_at
            FROM virtual_files
            UNION ALL
            SELECT ('act-' || id::text) AS id,
                   COALESCE(NULLIF(title, ''), NULLIF(app_name, ''), event_type) AS name,
                   device_id,
                   octet_length(payload::text)::bigint AS size_bytes,
                   event_type AS mime_type,
                   'db-record'::text AS resource_type,
                   recorded_at AS created_at
            FROM device_activity_logs
        ) combined
        ORDER BY created_at DESC
        LIMIT 30",
    )
    .fetch_all(&state.db)
    .await
    .unwrap_or_default();
    let recent_logs: Vec<Value> = recent_rows
        .into_iter()
        .map(|(id, name, did, sz, mime, rtype, ts)| {
            json!({
                "id": id,
                "name": name,
                "deviceId": did,
                "size": sz,
                "mimeType": mime,
                "resourceType": rtype,
                "createdAt": ts.to_rfc3339(),
            })
        })
        .collect();

    (
        StatusCode::OK,
        Json(json!({
            "success": true,
            "engine": {
                "backend": "zenvora-rust",
                "primaryDb": "PostgreSQL 17",
                "cache": "Redis",
            },
            "mediaBytes": media_bytes,
            "virtualFileBytes": vfiles_bytes,
            "totalBytes": media_bytes + vfiles_bytes,
            "summary": {
                "totalCloudinaryBytes": media_bytes + vfiles_bytes,
                "totalCloudinaryFiles": media_count + vfiles_count,
                "totalDbRecords": total_logs + media_count + vfiles_count,
                "totalUsers": total_users,
                "totalDevices": total_devices,
            },
            "userStorage": user_storage,
            "deviceStorage": device_storage,
            "recentLogs": recent_logs,
        })),
    )
}

async fn update_permissions(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<Uuid>,
    Json(body): Json<PermsReq>,
) -> impl IntoResponse {
    if let Err(e) = require_admin(&auth) {
        return e;
    }
    let resolved_pages = body.pages.unwrap_or_default();
    let pages_val = serde_json::to_value(&resolved_pages).unwrap_or_else(|_| json!([]));
    let _ = sqlx::query(
        "INSERT INTO user_permissions (user_id, pages, updated_at) VALUES ($1, $2, NOW())
         ON CONFLICT (user_id) DO UPDATE SET pages = EXCLUDED.pages, updated_at = NOW()",
    )
    .bind(id)
    .bind(&pages_val)
    .execute(&state.db)
    .await;
    (StatusCode::OK, Json(json!({ "success": true, "id": id, "pages": resolved_pages })))
}

async fn get_db_sync(State(_state): State<AppState>, auth: AuthUser) -> impl IntoResponse {
    if let Err(e) = require_admin(&auth) {
        return e;
    }
    let cloud_name = std::env::var("CLOUDINARY_CLOUD_NAME").unwrap_or_default();
    let api_key = std::env::var("CLOUDINARY_API_KEY").unwrap_or_default();
    let api_secret = std::env::var("CLOUDINARY_API_SECRET").unwrap_or_default();
    let has_cloud = !cloud_name.trim().is_empty() && !api_key.trim().is_empty();
    (
        StatusCode::OK,
        Json(json!({
            "success": true,
            "settings": {
                "syncToAdminDbEnabled": true,
                "excludedDeviceIds": [],
                "adminDbProvider": "postgres",
                "adminDbConfig": {
                    "provider": "postgres",
                    "mongodbUri": "",
                    "mysqlHost": "127.0.0.1",
                    "mysqlPort": "3306",
                    "mysqlDatabase": "zenvora",
                    "mysqlUser": "postgres",
                    "mysqlPassword": "",
                    "mysqlUri": ""
                },
                "adminCloudinaryConfig": {
                    "cloudName": cloud_name,
                    "apiKey": api_key,
                    "apiSecret": api_secret
                },
                "globalCloudinaryEnabled": has_cloud
            }
        })),
    )
}

async fn save_db_sync(State(_state): State<AppState>, auth: AuthUser, Json(body): Json<Value>) -> impl IntoResponse {
    if let Err(e) = require_admin(&auth) {
        return e;
    }
    (StatusCode::OK, Json(json!({ "success": true, "settings": body })))
}

async fn get_security_alerts(State(state): State<AppState>, auth: AuthUser) -> impl IntoResponse {
    if let Err(e) = require_admin(&auth) {
        return e;
    }
    let rows = sqlx::query_as::<_, (i64, String, String, String, String, String, chrono::DateTime<chrono::Utc>)>(
        "SELECT id, email, event_type, page, status, reason, created_at FROM user_audit_logs ORDER BY created_at DESC LIMIT 100",
    )
    .fetch_all(&state.db)
    .await
    .unwrap_or_default();
    let alerts: Vec<Value> = rows
        .into_iter()
        .map(|(id, email, ev, page, status, reason, ts)| {
            let level = if status == "error" || status == "blocked" || ev.contains("failed") || ev.contains("blocked") {
                "critical"
            } else if ev.contains("logout") {
                "warning"
            } else {
                "info"
            };
            json!({
                "id": id.to_string(),
                "level": level,
                "title": format!("{} ({})", ev, email),
                "description": if reason.is_empty() { format!("Page: {}", page) } else { format!("{} • Page: {}", reason, page) },
                "eventType": ev,
                "email": email,
                "ip": "",
                "timestamp": ts.to_rfc3339(),
            })
        })
        .collect();
    (StatusCode::OK, Json(json!({ "success": true, "alerts": alerts })))
}

async fn get_admin_blocked_ips(State(state): State<AppState>, auth: AuthUser) -> impl IntoResponse {
    if let Err(e) = require_admin(&auth) {
        return e;
    }
    let rows = sqlx::query_as::<_, (Uuid, String, String, chrono::DateTime<chrono::Utc>)>(
        "SELECT id, ip, reason, created_at FROM blocked_ips ORDER BY created_at DESC",
    )
    .fetch_all(&state.db)
    .await
    .unwrap_or_default();
    let list: Vec<Value> = rows
        .into_iter()
        .map(|(id, ip, reason, ts)| {
            json!({
                "id": id,
                "_id": id,
                "ip": ip,
                "reason": reason,
                "blockedBy": "admin",
                "attempts": 1,
                "date": ts.to_rfc3339(),
                "createdAt": ts.to_rfc3339(),
            })
        })
        .collect();
    (StatusCode::OK, Json(json!({ "success": true, "blockedIPs": list })))
}

async fn add_admin_blocked_ip(
    State(state): State<AppState>,
    auth: AuthUser,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    if let Err(e) = require_admin(&auth) {
        return e;
    }
    let ip = body.get("ip").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    let reason = body.get("reason").and_then(|v| v.as_str()).unwrap_or("Blocked by admin").to_string();
    if ip.is_empty() {
        return (StatusCode::BAD_REQUEST, Json(json!({ "success": false, "message": "IP required" })));
    }
    let id = sqlx::query_scalar::<_, Uuid>(
        "INSERT INTO blocked_ips (ip, reason, blocked_by) VALUES ($1, $2, $3) RETURNING id",
    )
    .bind(&ip)
    .bind(&reason)
    .bind(auth.id)
    .fetch_one(&state.db)
    .await
    .unwrap_or_else(|_| Uuid::new_v4());
    (StatusCode::CREATED, Json(json!({ "success": true, "id": id, "ip": ip })))
}

async fn unblock_admin_ip(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<Uuid>,
) -> impl IntoResponse {
    if let Err(e) = require_admin(&auth) {
        return e;
    }
    let _ = sqlx::query("DELETE FROM blocked_ips WHERE id = $1").bind(id).execute(&state.db).await;
    (StatusCode::OK, Json(json!({ "success": true })))
}

async fn get_security_api_users(State(state): State<AppState>, auth: AuthUser) -> impl IntoResponse {
    if let Err(e) = require_admin(&auth) {
        return e;
    }
    let rows = sqlx::query_as::<_, (
        Uuid,
        String,
        String,
        String,
        Option<chrono::DateTime<chrono::Utc>>,
        Option<chrono::DateTime<chrono::Utc>>,
        Option<Value>,
        Option<Value>,
        Option<Value>,
        i64,
        i64,
    )>(
        "SELECT u.id, u.name, u.email, u.role, u.last_active_at, u.last_login_at,
                ui.db_config, ui.cloudinary_config, ui.ai_config,
                (SELECT COUNT(*)::bigint FROM mcp_tokens m WHERE m.user_id = u.id AND m.revoked_at IS NULL),
                (SELECT COUNT(*)::bigint FROM devices d WHERE d.user_id = u.id)
         FROM users u
         LEFT JOIN user_integrations ui ON ui.user_id = u.id
         ORDER BY u.created_at DESC LIMIT 200",
    )
    .fetch_all(&state.db)
    .await
    .unwrap_or_default();

    let users: Vec<Value> = rows
        .into_iter()
        .map(|(id, name, email, role, last_active, last_login, db_cfg, cld_cfg, ai_cfg, mcp_cnt, dev_cnt)| {
            let mut apis = vec![
                json!({ "name": "PostgreSQL 17", "type": "database", "status": "connected" }),
                json!({ "name": "Redis Cache", "type": "cache", "status": "connected" }),
            ];

            if let Some(ref d) = db_cfg {
                let prov = d.get("provider").or_else(|| d.get("activeDbProvider")).and_then(|v| v.as_str()).unwrap_or("");
                let has_uri = d.get("mongodbUri").or_else(|| d.get("mysqlUri")).or_else(|| d.get("mysqlHost"))
                    .and_then(|v| v.as_str()).map(|s| !s.trim().is_empty()).unwrap_or(false);
                if !prov.is_empty() || has_uri {
                    apis.push(json!({
                        "name": if prov.is_empty() { "Custom DB".to_string() } else { format!("Custom DB ({})", prov.to_uppercase()) },
                        "type": "database",
                        "status": "configured",
                    }));
                }
            }

            if let Some(ref c) = cld_cfg {
                let cname = c.get("cloudName").or_else(|| c.get("cloud_name")).and_then(|v| v.as_str()).unwrap_or("").trim();
                let ckey = c.get("apiKey").or_else(|| c.get("api_key")).and_then(|v| v.as_str()).unwrap_or("").trim();
                if !cname.is_empty() || !ckey.is_empty() {
                    apis.push(json!({
                        "name": if cname.is_empty() { "Cloudinary".to_string() } else { format!("Cloudinary ({})", cname) },
                        "type": "storage",
                        "status": "connected",
                    }));
                }
            }

            if mcp_cnt > 0 {
                apis.push(json!({
                    "name": "MCP Server API",
                    "type": "mcp",
                    "count": mcp_cnt,
                    "status": "active",
                }));
            }

            if let Some(ref a) = ai_cfg {
                if a.as_object().map(|m| !m.is_empty()).unwrap_or(false) {
                    apis.push(json!({
                        "name": "AI Engine",
                        "type": "ai",
                        "status": "configured",
                    }));
                }
            }

            json!({
                "id": id,
                "name": name,
                "email": email,
                "role": role,
                "avatarUrl": "",
                "apis": apis,
                "agentKeysCount": dev_cnt,
                "lastActiveAt": last_active.or(last_login).map(|d| d.to_rfc3339()),
            })
        })
        .collect();

    (
        StatusCode::OK,
        Json(json!({
            "success": true,
            "users": users,
        })),
    )
}

async fn test_admin_db(State(state): State<AppState>, auth: AuthUser) -> impl IntoResponse {
    if let Err(e) = require_admin(&auth) {
        return e;
    }
    let pg_ok = sqlx::query_scalar::<_, i32>("SELECT 1").fetch_one(&state.db).await.is_ok();
    (StatusCode::OK, Json(json!({ "success": pg_ok, "message": if pg_ok { "PostgreSQL 17 connected" } else { "PostgreSQL error" } })))
}

async fn toggle_device_cloudinary(
    State(state): State<AppState>,
    auth: AuthUser,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    if let Err(e) = require_admin(&auth) {
        return e;
    }
    let device_id = body.get("deviceId").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    let enabled = body.get("enabled").and_then(|v| v.as_bool()).unwrap_or(true);
    if device_id.is_empty() {
        return (StatusCode::BAD_REQUEST, Json(json!({ "success": false, "message": "deviceId required" })));
    }
    let _ = sqlx::query("UPDATE devices SET cloudinary_enabled = $2, updated_at = NOW() WHERE device_id = $1")
        .bind(&device_id)
        .bind(enabled)
        .execute(&state.db)
        .await;
    (StatusCode::OK, Json(json!({ "success": true, "deviceId": device_id, "enabled": enabled })))
}

async fn get_user_config(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<Uuid>,
) -> impl IntoResponse {
    if let Err(e) = require_admin(&auth) {
        return e;
    }
    let row = sqlx::query_as::<_, (Value, Value, Value, chrono::DateTime<chrono::Utc>)>(
        "SELECT db_config, cloudinary_config, ai_config, updated_at FROM user_integrations WHERE user_id = $1 LIMIT 1",
    )
    .bind(id)
    .fetch_optional(&state.db)
    .await
    .ok()
    .flatten();

    match row {
        Some((db_cfg, cld_cfg, ai_cfg, updated_at)) => (
            StatusCode::OK,
            Json(json!({
                "success": true,
                "userId": id,
                "dbConfig": db_cfg,
                "cloudinaryConfig": cld_cfg,
                "aiConfig": ai_cfg,
                "updatedAt": updated_at.to_rfc3339(),
            })),
        ),
        None => (
            StatusCode::OK,
            Json(json!({
                "success": true,
                "userId": id,
                "dbConfig": {},
                "cloudinaryConfig": {},
                "aiConfig": {},
                "updatedAt": Value::Null,
            })),
        ),
    }
}

async fn list_all_devices(State(state): State<AppState>, auth: AuthUser) -> impl IntoResponse {
    if let Err(e) = require_admin(&auth) {
        return e;
    }
    let rows = sqlx::query_as::<_, (String, Option<Uuid>, String, String, String, chrono::DateTime<chrono::Utc>)>(
        "SELECT device_id, user_id, hostname, platform, local_ip, last_seen FROM devices ORDER BY last_seen DESC LIMIT 1000",
    )
    .fetch_all(&state.db)
    .await
    .unwrap_or_default();

    let devices: Vec<Value> = rows
        .into_iter()
        .map(|(device_id, user_id, hostname, platform, local_ip, last_seen)| {
            let online = state.hub.agents.contains_key(&device_id);
            json!({
                "deviceId": device_id,
                "userId": user_id,
                "hostname": hostname,
                "platform": platform,
                "localIp": local_ip,
                "status": if online { "online" } else { "offline" },
                "lastSeen": last_seen.to_rfc3339(),
            })
        })
        .collect();
    (StatusCode::OK, Json(json!({ "success": true, "devices": devices })))
}

async fn online_users(State(state): State<AppState>, auth: AuthUser) -> impl IntoResponse {
    if let Err(e) = require_admin(&auth) {
        return e;
    }

    let user_rows = sqlx::query_as::<_, (
        Uuid,
        String,
        String,
        String,
        bool,
        String,
        Option<chrono::DateTime<chrono::Utc>>,
        String,
        Option<chrono::DateTime<chrono::Utc>>,
        Option<chrono::DateTime<chrono::Utc>>,
        i32,
        i32,
        chrono::DateTime<chrono::Utc>,
    )>(
        "SELECT id, name, email, role, is_blocked, blocked_reason, blocked_at, current_page,
                last_active_at, last_login_at, login_count, failed_login_count, created_at
         FROM users
         ORDER BY COALESCE(last_active_at, last_login_at, created_at) DESC
         LIMIT 500",
    )
    .fetch_all(&state.db)
    .await
    .unwrap_or_default();

    let dev_counts = sqlx::query_as::<_, (Uuid, i64)>(
        "SELECT user_id, COUNT(*)::bigint FROM devices WHERE user_id IS NOT NULL GROUP BY user_id",
    )
    .fetch_all(&state.db)
    .await
    .unwrap_or_default();
    let count_map: std::collections::HashMap<Uuid, i64> = dev_counts.into_iter().collect();

    let now = chrono::Utc::now();
    let mut online_count: i64 = 0;
    let mut blocked_count: i64 = 0;
    let total_users = user_rows.len() as i64;

    let users: Vec<Value> = user_rows
        .into_iter()
        .map(|(uid, name, email, role, is_blocked, blocked_reason, blocked_at, current_page, last_active_opt, last_login, login_count, failed_count, created_at)| {
            let ws_online = state
                .hub
                .dashboards
                .get(&uid)
                .map(|m| !m.is_empty())
                .unwrap_or(false);
            let effective_active = last_active_opt.or(last_login).unwrap_or(created_at);
            let recent_active = (now - effective_active).num_seconds() < 180;
            let is_online = !is_blocked && (ws_online || recent_active);
            if is_online {
                online_count += 1;
            }
            if is_blocked {
                blocked_count += 1;
            }
            let cur_page = if !current_page.is_empty() {
                current_page
            } else if ws_online {
                "/dashboard".to_string()
            } else {
                String::new()
            };
            json!({
                "id": uid,
                "name": name,
                "email": email,
                "role": role,
                "provider": "local",
                "isOnline": is_online,
                "isBlocked": is_blocked,
                "blockedReason": blocked_reason,
                "blockedAt": blocked_at.map(|d| d.to_rfc3339()),
                "blockedBy": if is_blocked { "admin" } else { "" },
                "currentPage": cur_page,
                "lastActiveAt": effective_active.to_rfc3339(),
                "lastLoginIp": "",
                "loginCount": login_count,
                "failedLoginCount": failed_count,
                "lastFailedLoginAt": Value::Null,
                "devicesCount": count_map.get(&uid).copied().unwrap_or(0),
                "avatarUrl": "",
                "createdAt": created_at.to_rfc3339(),
            })
        })
        .collect();

    (
        StatusCode::OK,
        Json(json!({
            "success": true,
            "totalUsers": total_users,
            "onlineCount": online_count,
            "blockedCount": blocked_count,
            "users": users,
        })),
    )
}

async fn user_audit(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(uid): Path<Uuid>,
) -> impl IntoResponse {
    if let Err(e) = require_admin(&auth) {
        return e;
    }

    let u_row = sqlx::query_as::<_, (
        Uuid,
        String,
        String,
        String,
        bool,
        Option<chrono::DateTime<chrono::Utc>>,
        chrono::DateTime<chrono::Utc>,
    )>(
        "SELECT id, name, email, role, is_blocked, last_login_at, created_at FROM users WHERE id = $1 LIMIT 1",
    )
    .bind(uid)
    .fetch_optional(&state.db)
    .await
    .ok()
    .flatten();

    let Some((id, name, email, role, is_blocked, last_login, created_at)) = u_row else {
        return (StatusCode::NOT_FOUND, Json(json!({ "success": false, "message": "User not found." })));
    };

    let dev_rows = sqlx::query_as::<_, (String, String, String, Option<String>, Option<String>, Option<i16>, Option<i16>, Option<String>, chrono::DateTime<chrono::Utc>)>(
        "SELECT device_id, hostname, platform, public_ip, local_ip, battery, storage, os_version, last_seen
         FROM devices WHERE user_id = $1 ORDER BY last_seen DESC",
    )
    .bind(id)
    .fetch_all(&state.db)
    .await
    .unwrap_or_default();

    let devices: Vec<Value> = dev_rows
        .iter()
        .map(|(did, host, plat, pip, lip, bat, sto, osv, ls)| {
            let online = state.hub.agents.contains_key(did);
            json!({
                "deviceId": did,
                "hostname": host,
                "platform": plat,
                "status": if online { "online" } else { "offline" },
                "lastSeen": ls.to_rfc3339(),
                "publicIp": pip,
                "localIp": lip,
                "battery": bat,
                "storage": sto,
                "osVersion": osv,
            })
        })
        .collect();

    let audit_rows = sqlx::query_as::<_, (i64, String, String, String, chrono::DateTime<chrono::Utc>)>(
        "SELECT id, event_type, page, status, created_at
         FROM user_audit_logs WHERE user_id = $1 ORDER BY created_at DESC LIMIT 100",
    )
    .bind(id)
    .fetch_all(&state.db)
    .await
    .unwrap_or_default();

    let logs: Vec<Value> = audit_rows
        .into_iter()
        .map(|(lid, ev, page, status, ts)| {
            json!({
                "id": lid.to_string(),
                "eventType": ev,
                "page": page,
                "pageTitle": page,
                "dwellSeconds": 0,
                "ip": "",
                "userAgent": "",
                "status": status,
                "reason": "",
                "timestamp": ts.to_rfc3339(),
            })
        })
        .collect();

    let ws_online = state.hub.dashboards.get(&id).map(|m| !m.is_empty()).unwrap_or(false);
    let user_obj = json!({
        "id": id,
        "name": name,
        "email": email,
        "role": role,
        "provider": "local",
        "isOnline": ws_online,
        "isBlocked": is_blocked,
        "blockedReason": "",
        "blockedAt": Value::Null,
        "blockedBy": "",
        "currentPage": if ws_online { "/dashboard" } else { "" },
        "lastActiveAt": last_login.unwrap_or(created_at).to_rfc3339(),
        "lastLoginIp": "",
        "loginCount": if last_login.is_some() { 1 } else { 0 },
        "failedLoginCount": 0,
        "devicesCount": devices.len(),
        "loginSuccessCount": if last_login.is_some() { 1 } else { 0 },
        "loginFailureCount": 0,
        "totalDwellSeconds": 0,
        "createdAt": created_at.to_rfc3339(),
    });

    (
        StatusCode::OK,
        Json(json!({
            "success": true,
            "user": user_obj,
            "logs": logs,
            "devices": devices,
        })),
    )
}

async fn security_audit(State(state): State<AppState>, auth: AuthUser) -> impl IntoResponse {
    if let Err(e) = require_admin(&auth) {
        return e;
    }
    let rows = sqlx::query_as::<_, (i64, Option<Uuid>, String, String, String, String, chrono::DateTime<chrono::Utc>)>(
        "SELECT id, user_id, email, event_type, page, status, created_at FROM user_audit_logs ORDER BY created_at DESC LIMIT 200",
    )
    .fetch_all(&state.db)
    .await
    .unwrap_or_default();

    let logs: Vec<Value> = rows
        .into_iter()
        .map(|(id, user_id, email, event_type, page, status, created_at)| {
            json!({
                "id": id,
                "userId": user_id,
                "email": email,
                "eventType": event_type,
                "page": page,
                "status": status,
                "createdAt": created_at.to_rfc3339(),
            })
        })
        .collect();
    (StatusCode::OK, Json(json!({ "success": true, "logs": logs })))
}
