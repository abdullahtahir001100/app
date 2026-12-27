use axum::{
    extract::State,
    http::StatusCode,
    response::IntoResponse,
    routing::{get, post},
    Json, Router,
};
use serde_json::{json, Value};
use std::time::Duration;

use crate::{auth::AuthUser, state::AppState};

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/db-config", get(get_db_config).post(save_db_config))
        .route("/cloudinary-config", get(get_cloudinary_config).post(save_cloudinary_config))
        .route("/ai-config", get(get_ai_config).post(save_ai_config))
        .route("/test-ai", post(test_ai))
        .route("/test-mongo", post(test_mongo))
        .route("/test-mysql", post(test_mysql))
        .route("/test-cloudinary", post(test_cloudinary))
}

async fn get_db_config(State(state): State<AppState>, auth: AuthUser) -> impl IntoResponse {
    let cfg = sqlx::query_scalar::<_, Value>(
        "SELECT db_config FROM user_integrations WHERE user_id = $1",
    )
    .bind(auth.id)
    .fetch_optional(&state.db)
    .await
    .ok()
    .flatten()
    .unwrap_or_else(|| json!({ "provider": "postgres" }));
    Json(json!({ "success": true, "config": cfg }))
}

async fn save_db_config(
    State(state): State<AppState>,
    auth: AuthUser,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let _ = sqlx::query(
        "INSERT INTO user_integrations (user_id, db_config, updated_at) VALUES ($1, $2, NOW())
         ON CONFLICT (user_id) DO UPDATE SET db_config = EXCLUDED.db_config, updated_at = NOW()",
    )
    .bind(auth.id)
    .bind(&body)
    .execute(&state.db)
    .await;
    (StatusCode::OK, Json(json!({ "success": true })))
}

async fn get_cloudinary_config(State(state): State<AppState>, auth: AuthUser) -> impl IntoResponse {
    let cfg = sqlx::query_scalar::<_, Value>(
        "SELECT cloudinary_config FROM user_integrations WHERE user_id = $1",
    )
    .bind(auth.id)
    .fetch_optional(&state.db)
    .await
    .ok()
    .flatten()
    .unwrap_or_else(|| json!({}));
    Json(json!({ "success": true, "config": cfg }))
}

async fn save_cloudinary_config(
    State(state): State<AppState>,
    auth: AuthUser,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let _ = sqlx::query(
        "INSERT INTO user_integrations (user_id, cloudinary_config, updated_at) VALUES ($1, $2, NOW())
         ON CONFLICT (user_id) DO UPDATE SET cloudinary_config = EXCLUDED.cloudinary_config, updated_at = NOW()",
    )
    .bind(auth.id)
    .bind(&body)
    .execute(&state.db)
    .await;
    (StatusCode::OK, Json(json!({ "success": true })))
}

async fn get_ai_config(State(state): State<AppState>, auth: AuthUser) -> impl IntoResponse {
    let cfg = sqlx::query_scalar::<_, Value>(
        "SELECT ai_config FROM user_integrations WHERE user_id = $1",
    )
    .bind(auth.id)
    .fetch_optional(&state.db)
    .await
    .ok()
    .flatten()
    .unwrap_or_else(|| json!({}));
    Json(json!({ "success": true, "config": cfg }))
}

async fn save_ai_config(
    State(state): State<AppState>,
    auth: AuthUser,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let _ = sqlx::query(
        "INSERT INTO user_integrations (user_id, ai_config, updated_at) VALUES ($1, $2, NOW())
         ON CONFLICT (user_id) DO UPDATE SET ai_config = EXCLUDED.ai_config, updated_at = NOW()",
    )
    .bind(auth.id)
    .bind(&body)
    .execute(&state.db)
    .await;
    (StatusCode::OK, Json(json!({ "success": true })))
}

async fn test_ai(_auth: AuthUser, Json(body): Json<Value>) -> impl IntoResponse {
    let provider = body
        .get("provider")
        .and_then(|v| v.as_str())
        .unwrap_or("openrouter")
        .to_lowercase();
    let api_key = body.get("apiKey").and_then(|v| v.as_str()).unwrap_or("").trim();
    if api_key.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "success": false, "message": "apiKey is required" })),
        );
    }

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(10))
        .build()
        .unwrap();

    let ok = match provider.as_str() {
        "gemini" => client
            .get(format!(
                "https://generativelanguage.googleapis.com/v1beta/models?key={}",
                api_key
            ))
            .send()
            .await
            .map(|r| r.status().is_success())
            .unwrap_or(false),
        "openai" => client
            .get("https://api.openai.com/v1/models")
            .bearer_auth(api_key)
            .send()
            .await
            .map(|r| r.status().is_success())
            .unwrap_or(false),
        _ => client
            .get("https://openrouter.ai/api/v1/models")
            .bearer_auth(api_key)
            .send()
            .await
            .map(|r| r.status().is_success())
            .unwrap_or(false),
    };

    if ok {
        (StatusCode::OK, Json(json!({ "success": true, "message": format!("{} API key verified", provider) })))
    } else {
        (StatusCode::BAD_GATEWAY, Json(json!({ "success": false, "message": format!("{} API check failed", provider) })))
    }
}

async fn test_cloudinary(_auth: AuthUser, Json(body): Json<Value>) -> impl IntoResponse {
    let cloud = body.get("cloudName").and_then(|v| v.as_str()).unwrap_or("").trim();
    let key = body.get("apiKey").and_then(|v| v.as_str()).unwrap_or("").trim();
    let secret = body.get("apiSecret").and_then(|v| v.as_str()).unwrap_or("").trim();
    if cloud.is_empty() || key.is_empty() || secret.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "success": false, "message": "cloudName, apiKey, and apiSecret are required" })),
        );
    }

    let url = format!("https://api.cloudinary.com/v1_1/{}/resources/image?max_results=1", cloud);
    let ok = reqwest::Client::new()
        .get(url)
        .basic_auth(key, Some(secret))
        .send()
        .await
        .map(|r| r.status().is_success())
        .unwrap_or(false);

    if ok {
        (StatusCode::OK, Json(json!({ "success": true, "message": "Cloudinary credentials verified" })))
    } else {
        (StatusCode::BAD_GATEWAY, Json(json!({ "success": false, "message": "Cloudinary auth failed" })))
    }
}

async fn tcp_probe(host_port: &str) -> bool {
    tokio::time::timeout(
        Duration::from_secs(4),
        tokio::net::TcpStream::connect(host_port),
    )
    .await
    .map(|r| r.is_ok())
    .unwrap_or(false)
}

async fn test_mongo(_auth: AuthUser, Json(body): Json<Value>) -> impl IntoResponse {
    let uri = body
        .get("uri")
        .or_else(|| body.get("mongoUri"))
        .and_then(|v| v.as_str())
        .unwrap_or("mongodb://127.0.0.1:27017");
    let host_port = uri
        .trim_start_matches("mongodb://")
        .split('/')
        .next()
        .unwrap_or("127.0.0.1:27017")
        .split('@')
        .last()
        .unwrap_or("127.0.0.1:27017");
    let target = if host_port.contains(':') {
        host_port.to_string()
    } else {
        format!("{}:27017", host_port)
    };

    if tcp_probe(&target).await {
        (StatusCode::OK, Json(json!({ "success": true, "message": format!("MongoDB reachable at {}", target) })))
    } else {
        (StatusCode::BAD_GATEWAY, Json(json!({ "success": false, "message": format!("MongoDB unreachable at {}", target) })))
    }
}

async fn test_mysql(_auth: AuthUser, Json(body): Json<Value>) -> impl IntoResponse {
    let host = body.get("host").and_then(|v| v.as_str()).unwrap_or("127.0.0.1");
    let port = body.get("port").and_then(|v| v.as_u64()).unwrap_or(3306);
    let target = format!("{}:{}", host.trim(), port);

    if tcp_probe(&target).await {
        (StatusCode::OK, Json(json!({ "success": true, "message": format!("MySQL reachable at {}", target) })))
    } else {
        (StatusCode::BAD_GATEWAY, Json(json!({ "success": false, "message": format!("MySQL unreachable at {}", target) })))
    }
}
