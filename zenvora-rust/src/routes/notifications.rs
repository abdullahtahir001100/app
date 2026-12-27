use axum::{
    extract::{Path, Query, State},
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
        .route("/", get(list_notifications).post(create_notification))
        .route("/bulk", post(bulk_create_notifications))
        .route("/categories", get(list_categories))
        .route("/mark-all-read", put(mark_all_read))
        .route("/:id/read", put(mark_one_read))
        .route("/:id", delete(delete_one))
        .route("/clear/all", post(clear_all))
}

#[derive(Deserialize)]
struct NotifQuery {
    #[serde(rename = "deviceId")]
    device_id: Option<String>,
    limit: Option<i64>,
    #[serde(rename = "unreadOnly")]
    unread_only: Option<bool>,
}

#[derive(Deserialize)]
struct CreateNotifReq {
    #[serde(rename = "deviceId")]
    device_id: String,
    #[serde(rename = "packageName")]
    package_name: Option<String>,
    #[serde(rename = "appName")]
    app_name: Option<String>,
    title: Option<String>,
    body: Option<String>,
    #[serde(rename = "subMessages")]
    sub_messages: Option<Value>,
    #[serde(rename = "imageUrl")]
    image_url: Option<String>,
    category: Option<String>,
    #[serde(rename = "rawPayload")]
    raw_payload: Option<Value>,
}

#[derive(Deserialize)]
struct BulkNotifReq {
    notifications: Vec<CreateNotifReq>,
}

async fn list_notifications(
    State(state): State<AppState>,
    auth: AuthUser,
    Query(q): Query<NotifQuery>,
) -> impl IntoResponse {
    let see_all = auth.role == "admin" && auth.admin_unlocked;
    let limit = q.limit.unwrap_or(100).clamp(1, 500);
    let device_filter = q.device_id.as_deref().filter(|s| !s.trim().is_empty());
    let unread_only = q.unread_only.unwrap_or(false);

    let rows = sqlx::query_as::<_, (i64, Option<Uuid>, String, String, String, String, String, Value, Option<String>, String, bool, chrono::DateTime<chrono::Utc>)>(
        "SELECT id, user_id, device_id, package_name, app_name, title, body, sub_messages, image_url, category, is_read, recorded_at
         FROM notifications
         WHERE ($1 OR user_id = $2)
           AND ($3::text IS NULL OR device_id = $3)
           AND (NOT $4 OR is_read = FALSE)
         ORDER BY recorded_at DESC
         LIMIT $5",
    )
    .bind(see_all)
    .bind(auth.id)
    .bind(device_filter)
    .bind(unread_only)
    .bind(limit)
    .fetch_all(&state.db)
    .await;

    match rows {
        Ok(list) => {
            let items: Vec<Value> = list
                .into_iter()
                .map(
                    |(id, user_id, device_id, package_name, app_name, title, body, sub_messages, image_url, category, is_read, recorded_at)| {
                        json!({
                            "id": id,
                            "_id": id.to_string(),
                            "userId": user_id,
                            "deviceId": device_id,
                            "packageName": package_name,
                            "appName": app_name,
                            "app": if app_name.is_empty() { package_name.clone() } else { app_name.clone() },
                            "title": title,
                            "body": body,
                            "message": body,
                            "subMessages": sub_messages,
                            "imageUrl": image_url,
                            "category": category,
                            "isRead": is_read,
                            "read": is_read,
                            "timestamp": recorded_at.to_rfc3339(),
                            "createdAt": recorded_at.to_rfc3339(),
                        })
                    },
                )
                .collect();
            (StatusCode::OK, Json(json!({ "success": true, "notifications": items })))
        }
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "success": false, "error": e.to_string() })),
        ),
    }
}

async fn create_notification(
    State(state): State<AppState>,
    auth: AuthUser,
    Json(body): Json<CreateNotifReq>,
) -> impl IntoResponse {
    let res = sqlx::query_scalar::<_, i64>(
        "INSERT INTO notifications (user_id, device_id, package_name, app_name, title, body, sub_messages, image_url, category, raw_payload)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         RETURNING id",
    )
    .bind(auth.id)
    .bind(body.device_id.trim())
    .bind(body.package_name.unwrap_or_default())
    .bind(body.app_name.unwrap_or_default())
    .bind(body.title.unwrap_or_default())
    .bind(body.body.unwrap_or_default())
    .bind(body.sub_messages.unwrap_or_else(|| json!([])))
    .bind(body.image_url)
    .bind(body.category.unwrap_or_else(|| "general".to_string()))
    .bind(body.raw_payload.unwrap_or_else(|| json!({})))
    .fetch_one(&state.db)
    .await;

    match res {
        Ok(id) => (StatusCode::CREATED, Json(json!({ "success": true, "id": id }))),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "success": false, "error": e.to_string() })),
        ),
    }
}

async fn bulk_create_notifications(
    State(state): State<AppState>,
    auth: AuthUser,
    Json(body): Json<BulkNotifReq>,
) -> impl IntoResponse {
    let mut inserted = 0usize;
    for n in body.notifications {
        let ok = sqlx::query(
            "INSERT INTO notifications (user_id, device_id, package_name, app_name, title, body, sub_messages, image_url, category, raw_payload)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)",
        )
        .bind(auth.id)
        .bind(n.device_id.trim())
        .bind(n.package_name.unwrap_or_default())
        .bind(n.app_name.unwrap_or_default())
        .bind(n.title.unwrap_or_default())
        .bind(n.body.unwrap_or_default())
        .bind(n.sub_messages.unwrap_or_else(|| json!([])))
        .bind(n.image_url)
        .bind(n.category.unwrap_or_else(|| "general".to_string()))
        .bind(n.raw_payload.unwrap_or_else(|| json!({})))
        .execute(&state.db)
        .await
        .is_ok();
        if ok {
            inserted += 1;
        }
    }
    (StatusCode::CREATED, Json(json!({ "success": true, "inserted": inserted })))
}

async fn list_categories(State(state): State<AppState>, auth: AuthUser) -> impl IntoResponse {
    let see_all = auth.role == "admin" && auth.admin_unlocked;
    let rows = sqlx::query_as::<_, (String, i64)>(
        "SELECT category, COUNT(*) FROM notifications WHERE ($1 OR user_id = $2) GROUP BY category ORDER BY COUNT(*) DESC",
    )
    .bind(see_all)
    .bind(auth.id)
    .fetch_all(&state.db)
    .await
    .unwrap_or_default();

    let cats: Vec<Value> = rows
        .into_iter()
        .map(|(cat, count)| json!({ "category": cat, "count": count }))
        .collect();
    Json(json!({ "success": true, "categories": cats }))
}

async fn mark_all_read(State(state): State<AppState>, auth: AuthUser) -> impl IntoResponse {
    let see_all = auth.role == "admin" && auth.admin_unlocked;
    let _ = sqlx::query("UPDATE notifications SET is_read = TRUE WHERE ($1 OR user_id = $2) AND is_read = FALSE")
        .bind(see_all)
        .bind(auth.id)
        .execute(&state.db)
        .await;
    Json(json!({ "success": true }))
}

async fn mark_one_read(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<i64>,
) -> impl IntoResponse {
    let see_all = auth.role == "admin" && auth.admin_unlocked;
    let _ = sqlx::query("UPDATE notifications SET is_read = TRUE WHERE id = $1 AND ($2 OR user_id = $3)")
        .bind(id)
        .bind(see_all)
        .bind(auth.id)
        .execute(&state.db)
        .await;
    Json(json!({ "success": true }))
}

async fn delete_one(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<i64>,
) -> impl IntoResponse {
    let see_all = auth.role == "admin" && auth.admin_unlocked;
    let _ = sqlx::query("DELETE FROM notifications WHERE id = $1 AND ($2 OR user_id = $3)")
        .bind(id)
        .bind(see_all)
        .bind(auth.id)
        .execute(&state.db)
        .await;
    Json(json!({ "success": true }))
}

async fn clear_all(State(state): State<AppState>, auth: AuthUser) -> impl IntoResponse {
    let see_all = auth.role == "admin" && auth.admin_unlocked;
    let _ = sqlx::query("DELETE FROM notifications WHERE ($1 OR user_id = $2)")
        .bind(see_all)
        .bind(auth.id)
        .execute(&state.db)
        .await;
    Json(json!({ "success": true }))
}
