use axum::{
    extract::{Query, State},
    response::IntoResponse,
    routing::get,
    Json, Router,
};
use serde::Deserialize;
use serde_json::{json, Value};

use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new().route("/", get(get_install_logs).post(post_install_log))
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

async fn post_install_log(
    State(state): State<AppState>,
    Json(body): Json<PostInstallLogReq>,
) -> impl IntoResponse {
    let key = format!("zenvora:install_logs:{}", body.session_id.trim());
    let entry = json!({
        "sessionId": body.session_id,
        "step": body.step,
        "total": body.total,
        "state": body.state,
        "message": body.message,
        "hostname": body.hostname,
        "final": body.is_final.unwrap_or(false),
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
            .arg(200)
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
