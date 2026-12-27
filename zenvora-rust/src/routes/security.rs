use axum::{
    extract::{Path, State},
    http::StatusCode,
    response::IntoResponse,
    routing::{delete, get, post},
    Json, Router,
};
use serde::Deserialize;
use serde_json::{json, Value};
use uuid::Uuid;

use crate::{auth::AuthUser, state::AppState};

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/audit", get(list_audit).post(record_audit))
        .route("/blocked-ips", get(list_blocked_ips).post(block_ip))
        .route("/blocked-ips/:id", delete(unblock_ip))
        .route("/alerts", get(list_alerts))
}

#[derive(Deserialize)]
struct AuditReq {
    #[serde(rename = "eventType")]
    event_type: String,
    page: Option<String>,
    #[serde(rename = "dwellSeconds")]
    dwell_seconds: Option<i32>,
    status: Option<String>,
    reason: Option<String>,
}

#[derive(Deserialize)]
struct BlockIpReq {
    ip: String,
    reason: Option<String>,
}

async fn list_audit(State(state): State<AppState>, auth: AuthUser) -> impl IntoResponse {
    let see_all = auth.role == "admin" && auth.admin_unlocked;
    let rows = sqlx::query_as::<_, (i64, Option<Uuid>, String, String, String, i32, String, chrono::DateTime<chrono::Utc>)>(
        "SELECT id, user_id, email, event_type, page, dwell_seconds, status, created_at
         FROM user_audit_logs WHERE ($1 OR user_id = $2) ORDER BY created_at DESC LIMIT 200",
    )
    .bind(see_all)
    .bind(auth.id)
    .fetch_all(&state.db)
    .await
    .unwrap_or_default();

    let logs: Vec<Value> = rows
        .into_iter()
        .map(|(id, user_id, email, event_type, page, dwell, status, created_at)| {
            json!({
                "id": id,
                "userId": user_id,
                "email": email,
                "eventType": event_type,
                "page": page,
                "dwellSeconds": dwell,
                "status": status,
                "createdAt": created_at.to_rfc3339(),
            })
        })
        .collect();
    Json(json!({ "success": true, "logs": logs }))
}

async fn record_audit(
    State(state): State<AppState>,
    auth: AuthUser,
    Json(body): Json<AuditReq>,
) -> impl IntoResponse {
    let page = body.page.unwrap_or_default();
    let _ = sqlx::query(
        "UPDATE users SET current_page = CASE WHEN $2 <> '' THEN $2 ELSE current_page END, last_active_at = NOW() WHERE id = $1",
    )
    .bind(auth.id)
    .bind(&page)
    .execute(&state.db)
    .await;
    let _ = sqlx::query(
        "INSERT INTO user_audit_logs (user_id, email, event_type, page, dwell_seconds, status, reason)
         VALUES ($1, $2, $3, $4, $5, $6, $7)",
    )
    .bind(auth.id)
    .bind(&auth.email)
    .bind(body.event_type)
    .bind(page)
    .bind(body.dwell_seconds.unwrap_or(0))
    .bind(body.status.unwrap_or_else(|| "info".to_string()))
    .bind(body.reason.unwrap_or_default())
    .execute(&state.db)
    .await;
    (StatusCode::CREATED, Json(json!({ "success": true })))
}

async fn list_blocked_ips(State(state): State<AppState>, auth: AuthUser) -> impl IntoResponse {
    if auth.role != "admin" {
        return (StatusCode::FORBIDDEN, Json(json!({ "success": false })));
    }
    let rows = sqlx::query_as::<_, (Uuid, String, String, chrono::DateTime<chrono::Utc>)>(
        "SELECT id, ip, reason, created_at FROM blocked_ips ORDER BY created_at DESC",
    )
    .fetch_all(&state.db)
    .await
    .unwrap_or_default();
    let list: Vec<Value> = rows
        .into_iter()
        .map(|(id, ip, reason, created_at)| {
            json!({ "id": id, "ip": ip, "reason": reason, "createdAt": created_at.to_rfc3339() })
        })
        .collect();
    (StatusCode::OK, Json(json!({ "success": true, "ips": list })))
}

async fn block_ip(
    State(state): State<AppState>,
    auth: AuthUser,
    Json(body): Json<BlockIpReq>,
) -> impl IntoResponse {
    if auth.role != "admin" {
        return (StatusCode::FORBIDDEN, Json(json!({ "success": false })));
    }
    let _ = sqlx::query(
        "INSERT INTO blocked_ips (ip, reason, blocked_by) VALUES ($1, $2, $3) ON CONFLICT (ip) DO NOTHING",
    )
    .bind(body.ip.trim())
    .bind(body.reason.unwrap_or_default())
    .bind(auth.id)
    .execute(&state.db)
    .await;
    (StatusCode::CREATED, Json(json!({ "success": true })))
}

async fn unblock_ip(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<Uuid>,
) -> impl IntoResponse {
    if auth.role != "admin" {
        return (StatusCode::FORBIDDEN, Json(json!({ "success": false })));
    }
    let _ = sqlx::query("DELETE FROM blocked_ips WHERE id = $1")
        .bind(id)
        .execute(&state.db)
        .await;
    (StatusCode::OK, Json(json!({ "success": true })))
}

async fn list_alerts(State(state): State<AppState>, auth: AuthUser) -> impl IntoResponse {
    list_audit(State(state), auth).await
}
