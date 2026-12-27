mod auth;
mod config;
mod db;
mod routes;
mod state;
mod ws;

use axum::{
    extract::{OriginalUri, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Redirect},
    routing::get,
    Json, Router,
};
use serde_json::{json, Value};
use std::{net::SocketAddr, sync::{Arc, OnceLock}, time::Instant};
use tower_http::{
    compression::CompressionLayer,
    cors::CorsLayer,
    trace::TraceLayer,
};
use tracing_subscriber::{layer::SubscriberExt, util::SubscriberInitExt};

use crate::{
    config::AppConfig,
    state::{AppState, GatewayHub},
};

async fn ui_redirect_fallback(
    State(state): State<AppState>,
    headers: HeaderMap,
    OriginalUri(uri): OriginalUri,
) -> impl IntoResponse {
    let pq = uri.path_and_query().map(|v| v.as_str()).unwrap_or("/");
    let base = headers
        .get(axum::http::header::HOST)
        .and_then(|v| v.to_str().ok())
        .map(|h| {
            let host_only = h.split(':').next().unwrap_or(h);
            format!("http://{}:3000", host_only)
        })
        .unwrap_or_else(|| state.config.app_url.trim_end_matches('/').to_string());
    Redirect::temporary(&format!("{}{}", base, pq))
}

static START_TIME: OnceLock<Instant> = OnceLock::new();

async fn health(State(state): State<AppState>) -> (StatusCode, Json<Value>) {
    let pg_ok = sqlx::query_scalar::<_, i32>("SELECT 1")
        .fetch_one(&state.db)
        .await
        .is_ok();

    let redis_ok = match state.redis.get().await {
        Ok(mut conn) => deadpool_redis::redis::cmd("PING")
            .query_async::<String>(&mut conn)
            .await
            .map(|res| res == "PONG")
            .unwrap_or(false),
        Err(_) => false,
    };

    let ok = pg_ok && redis_ok;
    let status = if ok {
        StatusCode::OK
    } else {
        StatusCode::SERVICE_UNAVAILABLE
    };
    let agents = state.hub.agents.len();
    let dashboards: usize = state.hub.dashboards.iter().map(|e| e.value().len()).sum();
    let uptime = START_TIME.get_or_init(Instant::now).elapsed().as_secs();

    (
        status,
        Json(json!({
            "ok": ok,
            "success": ok,
            "engine": "zenvora-rust",
            "version": env!("CARGO_PKG_VERSION"),
            "postgres": pg_ok,
            "redis": redis_ok,
            "agents": agents,
            "dashboards": dashboards,
            "controlTcp": 0,
            "uptime": uptime
        })),
    )
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let _ = START_TIME.get_or_init(Instant::now);
    dotenvy::dotenv().ok();

    tracing_subscriber::registry()
        .with(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "info,zenvora_server=debug".into()),
        )
        .with(tracing_subscriber::fmt::layer())
        .init();

    let config = AppConfig::from_env()?;
    let db = db::postgres::connect_postgres(&config.database_url).await?;
    let redis = db::redis::connect_redis(&config.redis_url)?;

    // Verify Redis on boot
    {
        let mut conn = redis.get().await?;
        let pong: String = deadpool_redis::redis::cmd("PING")
            .query_async(&mut conn)
            .await?;
        tracing::info!("Redis connected: {}", pong);
    }

    let state = AppState {
        config: config.clone(),
        db,
        redis,
        hub: Arc::new(GatewayHub::default()),
    };

    let app = Router::new()
        .route("/api/health", get(health))
        .route("/ws/gateway", get(ws::ws_gateway_handler))
        .route("/ws/media", get(ws::ws_media_handler))
        .nest("/api/auth", routes::auth::router())
        .nest("/api/network", routes::network::router())
        .nest("/api/logs", routes::logs::router())
        .nest("/api/install-logs", routes::install_logs::router())
        .nest("/api/live-logs", routes::live_logs::router())
        .nest("/api/notifications", routes::notifications::router())
        .nest("/api/security", routes::security::router())
        .nest("/api/integrations", routes::integrations::router())
        .nest("/api/diagnostics", routes::diagnostics::router())
        .nest("/api/ai", routes::ai::router())
        .nest("/api/ai-pilot", routes::ai::router())
        .nest("/api/admin", routes::admin::router())
        .nest("/api/virtual-files", routes::files::router())
        .nest("/api/files", routes::files::router())
        .nest("/api/media", routes::media::router())
        .nest("/api/agent", routes::agent::router())
        .route("/r/:code", get(routes::agent::resolve_bootstrap_script))
        .nest("/api/mcp", routes::mcp::router())
        .nest("/mcp", routes::mcp::router())
        .fallback(ui_redirect_fallback)
        .layer(CompressionLayer::new())
        .layer(TraceLayer::new_for_http())
        .layer(CorsLayer::permissive())
        .with_state(state);

    let addr: SocketAddr = format!("{}:{}", config.host, config.port).parse()?;
    tracing::info!("Zenvora Rust server listening on http://{}", addr);

    let listener = tokio::net::TcpListener::bind(addr).await?;
    axum::serve(listener, app).await?;
    Ok(())
}
