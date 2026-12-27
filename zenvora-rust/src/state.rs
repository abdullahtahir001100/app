use crate::config::AppConfig;
use axum::extract::ws::Message;
use dashmap::DashMap;
use deadpool_redis::Pool as RedisPool;
use serde_json::Value;
use sqlx::PgPool;
use std::sync::Arc;
use tokio::sync::{broadcast, mpsc, oneshot};
use uuid::Uuid;

#[derive(Clone)]
pub struct AgentConn {
    pub conn_id: Uuid,
    pub user_id: Uuid,
    pub device_id: String,
    pub hostname: String,
    pub platform: String,
    pub tx: mpsc::Sender<Message>,
}

#[derive(Clone)]
pub struct DashboardConn {
    pub conn_id: Uuid,
    pub user_id: Uuid,
    pub role: String,
    pub tx: mpsc::Sender<Message>,
}

pub struct GatewayHub {
    /// device_id -> active agent WebSocket sender
    pub agents: DashMap<String, AgentConn>,
    /// user_id -> (conn_id -> dashboard WebSocket sender)
    pub dashboards: DashMap<Uuid, DashMap<Uuid, DashboardConn>>,
    /// request_id -> pending HTTP /api/files/exec response waiter
    pub file_waiters: DashMap<String, oneshot::Sender<Value>>,
    /// real-time agent JSON events for MCP dynamic replies
    pub agent_event_tx: broadcast::Sender<(String, Value)>,
    /// real-time agent JPEG frames (screen/camera) for MCP capture
    pub media_capture_tx: broadcast::Sender<(String, Vec<u8>)>,
}

impl Default for GatewayHub {
    fn default() -> Self {
        let (agent_event_tx, _) = broadcast::channel(256);
        let (media_capture_tx, _) = broadcast::channel(128);
        Self {
            agents: DashMap::new(),
            dashboards: DashMap::new(),
            file_waiters: DashMap::new(),
            agent_event_tx,
            media_capture_tx,
        }
    }
}

#[derive(Clone)]
pub struct AppState {
    pub config: AppConfig,
    pub db: PgPool,
    pub redis: RedisPool,
    pub hub: Arc<GatewayHub>,
}
