use axum::{
    extract::State,
    response::{
        sse::{Event, KeepAlive, Sse},
        IntoResponse,
    },
    routing::get,
    Json, Router,
};
use futures_util::stream;
use serde_json::{json, Value};
use std::{convert::Infallible, time::Duration};

use crate::{auth::AuthUser, state::AppState};

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/", get(get_recent_logs))
        .route("/stream", get(stream_logs))
}

async fn get_recent_logs(State(state): State<AppState>, _auth: AuthUser) -> impl IntoResponse {
    let mut items: Vec<Value> = Vec::new();
    if let Ok(mut conn) = state.redis.get().await {
        if let Ok(raw_list) = deadpool_redis::redis::cmd("LRANGE")
            .arg("zenvora:live_logs")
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

async fn stream_logs(_auth: AuthUser) -> Sse<impl futures_util::Stream<Item = Result<Event, Infallible>>> {
    let s = stream::unfold(0u64, |tick| async move {
        tokio::time::sleep(Duration::from_secs(10)).await;
        let ev = Event::default().data(json!({ "type": "heartbeat", "tick": tick }).to_string());
        Some((Ok(ev), tick + 1))
    });
    Sse::new(s).keep_alive(KeepAlive::default())
}
