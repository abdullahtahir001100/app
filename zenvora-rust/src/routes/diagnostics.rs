use axum::{extract::State, response::IntoResponse, routing::get, Json, Router};
use serde_json::json;

use crate::{auth::AuthUser, state::AppState};

pub fn router() -> Router<AppState> {
    Router::new().route("/api-test", get(api_test).post(api_test))
}

async fn api_test(State(state): State<AppState>, auth: AuthUser) -> impl IntoResponse {
    let pg_ok = sqlx::query_scalar::<_, i32>("SELECT 1")
        .fetch_one(&state.db)
        .await
        .is_ok();
    Json(json!({
        "success": true,
        "engine": "zenvora-rust",
        "postgres": pg_ok,
        "userId": auth.id,
        "liveAgents": state.hub.agents.len(),
    }))
}
