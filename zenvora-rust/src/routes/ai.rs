use axum::{
    extract::{Path, Query, State},
    http::StatusCode,
    response::IntoResponse,
    routing::{get, post},
    Json, Router,
};
use serde::Deserialize;
use serde_json::{json, Value};
use uuid::Uuid;

use crate::{auth::AuthUser, state::AppState};

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/trajectories", get(list_trajectories).post(record_trajectory))
        .route("/trajectories/:id/feedback", post(rate_trajectory))
        .route("/shell-traces", get(list_shell_traces).post(record_shell_trace))
        .route("/embeddings", post(store_embedding))
        .route("/embeddings/search", post(search_embeddings))
}

#[derive(Deserialize)]
struct RecordTrajectoryReq {
    #[serde(rename = "deviceId")]
    device_id: Option<String>,
    #[serde(rename = "sessionId")]
    session_id: Option<String>,
    prompt: String,
    model: Option<String>,
    #[serde(rename = "toolCalls")]
    tool_calls: Option<Value>,
    #[serde(rename = "finalResponse")]
    final_response: Option<String>,
    success: Option<bool>,
    metadata: Option<Value>,
}

#[derive(Deserialize)]
struct FeedbackReq {
    score: i16,
}

#[derive(Deserialize)]
struct RecordShellTraceReq {
    #[serde(rename = "deviceId")]
    device_id: String,
    shell: Option<String>,
    platform: Option<String>,
    command: String,
    #[serde(rename = "stdoutPreview")]
    stdout_preview: Option<String>,
    #[serde(rename = "stderrPreview")]
    stderr_preview: Option<String>,
    #[serde(rename = "exitCode")]
    exit_code: Option<i32>,
    #[serde(rename = "durationMs")]
    duration_ms: Option<i32>,
}

#[derive(Deserialize)]
struct StoreEmbeddingReq {
    #[serde(rename = "sourceType")]
    source_type: String,
    #[serde(rename = "sourceId")]
    source_id: String,
    content: String,
    embedding: Vec<f64>,
    metadata: Option<Value>,
}

#[derive(Deserialize)]
struct SearchEmbeddingReq {
    query_embedding: Vec<f64>,
    #[serde(rename = "sourceType")]
    source_type: Option<String>,
    limit: Option<usize>,
}

#[derive(Deserialize)]
struct LimitQuery {
    limit: Option<i64>,
}

fn cosine_similarity(a: &[f64], b: &[f64]) -> f64 {
    if a.len() != b.len() || a.is_empty() {
        return 0.0;
    }
    let mut dot = 0.0;
    let mut na = 0.0;
    let mut nb = 0.0;
    for i in 0..a.len() {
        dot += a[i] * b[i];
        na += a[i] * a[i];
        nb += b[i] * b[i];
    }
    let denom = na.sqrt() * nb.sqrt();
    if denom == 0.0 { 0.0 } else { dot / denom }
}

async fn record_trajectory(
    State(state): State<AppState>,
    auth: AuthUser,
    Json(body): Json<RecordTrajectoryReq>,
) -> impl IntoResponse {
    let id = sqlx::query_scalar::<_, Uuid>(
        "INSERT INTO ai_agent_trajectories (user_id, device_id, session_id, prompt, model, tool_calls, final_response, success, metadata)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         RETURNING id",
    )
    .bind(auth.id)
    .bind(body.device_id)
    .bind(body.session_id)
    .bind(body.prompt)
    .bind(body.model.unwrap_or_default())
    .bind(body.tool_calls.unwrap_or_else(|| json!([])))
    .bind(body.final_response.unwrap_or_default())
    .bind(body.success.unwrap_or(true))
    .bind(body.metadata.unwrap_or_else(|| json!({})))
    .fetch_one(&state.db)
    .await;

    match id {
        Ok(id) => (StatusCode::CREATED, Json(json!({ "success": true, "id": id }))),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "success": false, "error": e.to_string() }))),
    }
}

async fn list_trajectories(
    State(state): State<AppState>,
    auth: AuthUser,
    Query(q): Query<LimitQuery>,
) -> impl IntoResponse {
    let see_all = auth.role == "admin" && auth.admin_unlocked;
    let limit = q.limit.unwrap_or(100).clamp(1, 1000);
    let rows = sqlx::query_as::<_, (Uuid, Option<String>, String, String, Value, String, bool, Option<i16>, chrono::DateTime<chrono::Utc>)>(
        "SELECT id, device_id, prompt, model, tool_calls, final_response, success, feedback_score, created_at
         FROM ai_agent_trajectories
         WHERE ($1 OR user_id = $2)
         ORDER BY created_at DESC
         LIMIT $3",
    )
    .bind(see_all)
    .bind(auth.id)
    .bind(limit)
    .fetch_all(&state.db)
    .await
    .unwrap_or_default();

    let items: Vec<Value> = rows
        .into_iter()
        .map(|(id, device_id, prompt, model, tool_calls, final_response, success, feedback_score, created_at)| {
            json!({
                "id": id,
                "deviceId": device_id,
                "prompt": prompt,
                "model": model,
                "toolCalls": tool_calls,
                "finalResponse": final_response,
                "success": success,
                "feedbackScore": feedback_score,
                "createdAt": created_at.to_rfc3339(),
            })
        })
        .collect();
    Json(json!({ "success": true, "trajectories": items }))
}

async fn rate_trajectory(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<Uuid>,
    Json(body): Json<FeedbackReq>,
) -> impl IntoResponse {
    let score = body.score.clamp(-1, 1);
    let see_all = auth.role == "admin" && auth.admin_unlocked;
    let _ = sqlx::query(
        "UPDATE ai_agent_trajectories SET feedback_score = $1 WHERE id = $2 AND ($3 OR user_id = $4)",
    )
    .bind(score)
    .bind(id)
    .bind(see_all)
    .bind(auth.id)
    .execute(&state.db)
    .await;
    Json(json!({ "success": true, "id": id, "feedbackScore": score }))
}

async fn record_shell_trace(
    State(state): State<AppState>,
    auth: AuthUser,
    Json(body): Json<RecordShellTraceReq>,
) -> impl IntoResponse {
    let id = sqlx::query_scalar::<_, i64>(
        "INSERT INTO shell_command_traces (user_id, device_id, shell, platform, command, stdout_preview, stderr_preview, exit_code, duration_ms)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         RETURNING id",
    )
    .bind(auth.id)
    .bind(body.device_id.trim())
    .bind(body.shell.unwrap_or_else(|| "sh".to_string()))
    .bind(body.platform.unwrap_or_else(|| "unknown".to_string()))
    .bind(body.command)
    .bind(body.stdout_preview.unwrap_or_default())
    .bind(body.stderr_preview.unwrap_or_default())
    .bind(body.exit_code)
    .bind(body.duration_ms)
    .fetch_one(&state.db)
    .await;

    match id {
        Ok(id) => (StatusCode::CREATED, Json(json!({ "success": true, "id": id }))),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "success": false, "error": e.to_string() }))),
    }
}

async fn list_shell_traces(
    State(state): State<AppState>,
    auth: AuthUser,
    Query(q): Query<LimitQuery>,
) -> impl IntoResponse {
    let see_all = auth.role == "admin" && auth.admin_unlocked;
    let limit = q.limit.unwrap_or(100).clamp(1, 1000);
    let rows = sqlx::query_as::<_, (i64, String, String, String, String, Option<i32>, Option<i32>, chrono::DateTime<chrono::Utc>)>(
        "SELECT id, device_id, shell, platform, command, exit_code, duration_ms, executed_at
         FROM shell_command_traces WHERE ($1 OR user_id = $2) ORDER BY executed_at DESC LIMIT $3",
    )
    .bind(see_all)
    .bind(auth.id)
    .bind(limit)
    .fetch_all(&state.db)
    .await
    .unwrap_or_default();

    let traces: Vec<Value> = rows
        .into_iter()
        .map(|(id, device_id, shell, platform, command, exit_code, duration_ms, executed_at)| {
            json!({
                "id": id,
                "deviceId": device_id,
                "shell": shell,
                "platform": platform,
                "command": command,
                "exitCode": exit_code,
                "durationMs": duration_ms,
                "executedAt": executed_at.to_rfc3339(),
            })
        })
        .collect();
    Json(json!({ "success": true, "traces": traces }))
}

async fn store_embedding(
    State(state): State<AppState>,
    auth: AuthUser,
    Json(body): Json<StoreEmbeddingReq>,
) -> impl IntoResponse {
    let id = sqlx::query_scalar::<_, Uuid>(
        "INSERT INTO ai_embeddings (user_id, source_type, source_id, content, embedding, metadata)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING id",
    )
    .bind(auth.id)
    .bind(body.source_type)
    .bind(body.source_id)
    .bind(body.content)
    .bind(body.embedding)
    .bind(body.metadata.unwrap_or_else(|| json!({})))
    .fetch_one(&state.db)
    .await;

    match id {
        Ok(id) => (StatusCode::CREATED, Json(json!({ "success": true, "id": id }))),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "success": false, "error": e.to_string() }))),
    }
}

async fn search_embeddings(
    State(state): State<AppState>,
    auth: AuthUser,
    Json(body): Json<SearchEmbeddingReq>,
) -> impl IntoResponse {
    let see_all = auth.role == "admin" && auth.admin_unlocked;
    let limit = body.limit.unwrap_or(5).clamp(1, 50);
    let source_filter = body.source_type.as_deref().filter(|s| !s.is_empty());

    let rows = sqlx::query_as::<_, (Uuid, String, String, String, Option<Vec<f64>>, Value)>(
        "SELECT id, source_type, source_id, content, embedding, metadata
         FROM ai_embeddings
         WHERE ($1 OR user_id = $2) AND ($3::text IS NULL OR source_type = $3)
         ORDER BY created_at DESC LIMIT 1000",
    )
    .bind(see_all)
    .bind(auth.id)
    .bind(source_filter)
    .fetch_all(&state.db)
    .await
    .unwrap_or_default();

    let mut scored: Vec<(f64, Value)> = rows
        .into_iter()
        .filter_map(|(id, st, sid, content, emb, metadata)| {
            let emb = emb?;
            let score = cosine_similarity(&body.query_embedding, &emb);
            Some((
                score,
                json!({
                    "id": id,
                    "sourceType": st,
                    "sourceId": sid,
                    "content": content,
                    "metadata": metadata,
                    "score": score,
                }),
            ))
        })
        .collect();

    scored.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap_or(std::cmp::Ordering::Equal));
    let results: Vec<Value> = scored.into_iter().take(limit).map(|(_, v)| v).collect();
    Json(json!({ "success": true, "results": results }))
}
