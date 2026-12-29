use serde_json::Value;
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::state::AppState;

pub async fn update_redis_presence(
    state: &AppState,
    device_id: &str,
    user_id: Uuid,
    hostname: &str,
    platform: &str,
    online: bool,
    metrics: Option<&Value>,
) {
    let key = format!("zenvora:live:{}", device_id);
    if let Ok(mut conn) = state.redis.get().await {
        let now_ms = chrono::Utc::now().timestamp_millis();
        let resolved_platform = metrics
            .and_then(|m| m.get("platform"))
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty() && *s != "unknown")
            .unwrap_or(platform);
        let resolved_hostname = metrics
            .and_then(|m| m.get("hostname"))
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .unwrap_or(hostname);
        let battery = metrics
            .and_then(|m| m.get("battery"))
            .and_then(|v| v.as_i64())
            .map(|v| v.to_string())
            .unwrap_or_default();
        let storage = metrics
            .and_then(|m| m.get("storage"))
            .and_then(|v| v.as_i64())
            .map(|v| v.to_string())
            .unwrap_or_default();
        let local_ip = metrics
            .and_then(|m| m.get("localIp"))
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let public_ip = metrics
            .and_then(|m| m.get("publicIp"))
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let network = metrics
            .and_then(|m| m.get("network"))
            .and_then(|v| v.as_str())
            .unwrap_or("");

        let mut cmd = deadpool_redis::redis::cmd("HSET");
        cmd.arg(&key)
            .arg("user_id")
            .arg(user_id.to_string())
            .arg("hostname")
            .arg(resolved_hostname)
            .arg("platform")
            .arg(resolved_platform)
            .arg("status")
            .arg(if online { "online" } else { "offline" })
            .arg("last_seen_ms")
            .arg(now_ms);
        if !battery.is_empty() {
            cmd.arg("battery").arg(&battery);
        }
        if !storage.is_empty() {
            cmd.arg("storage").arg(&storage);
        }
        if !local_ip.is_empty() {
            cmd.arg("local_ip").arg(local_ip);
        }
        if !public_ip.is_empty() {
            cmd.arg("public_ip").arg(public_ip);
        }
        if !network.is_empty() {
            cmd.arg("network").arg(network);
        }
        if let Some(m) = metrics {
            if let Ok(raw_json) = serde_json::to_string(m) {
                cmd.arg("meta_json").arg(raw_json);
            }
        }
        let _: Result<(), _> = cmd.query_async(&mut conn).await;
        let _: Result<(), _> = deadpool_redis::redis::cmd("EXPIRE")
            .arg(&key)
            .arg(if online { 120 } else { 300 })
            .query_async(&mut conn)
            .await;
    }
}

pub async fn resolve_agent_owner(
    state: &AppState,
    device_id: &str,
    pairing_token: &str,
    pairing_user_id: &str,
    user_id_str: &str,
    auth_token: &str,
) -> Option<Uuid> {
    if !auth_token.is_empty() {
        let digest = format!("sha256:{}", hex::encode(Sha256::digest(auth_token.as_bytes())));
        if let Ok(Some(uid)) = sqlx::query_scalar::<_, Uuid>(
            "SELECT user_id FROM agent_credentials WHERE (token_hash = $1 OR token_hash = $2) AND revoked = FALSE",
        )
        .bind(&digest)
        .bind(auth_token)
        .fetch_optional(&state.db)
        .await
        {
            return Some(uid);
        }
        if let Ok(Some(uid)) =
            sqlx::query_scalar::<_, Uuid>("SELECT id FROM users WHERE pairing_token = $1")
                .bind(auth_token)
                .fetch_optional(&state.db)
                .await
        {
            return Some(uid);
        }
    }
    if !pairing_token.is_empty() {
        if let Ok(Some(uid)) =
            sqlx::query_scalar::<_, Uuid>("SELECT id FROM users WHERE pairing_token = $1")
                .bind(pairing_token)
                .fetch_optional(&state.db)
                .await
        {
            return Some(uid);
        }
    }

    if !pairing_user_id.is_empty() {
        if let Ok(Some(uid)) =
            sqlx::query_scalar::<_, Uuid>("SELECT id FROM users WHERE pairing_user_id = $1")
                .bind(pairing_user_id)
                .fetch_optional(&state.db)
                .await
        {
            return Some(uid);
        }
    }

    if let Ok(uid) = Uuid::parse_str(user_id_str) {
        return Some(uid);
    }

    if let Ok(Some(uid)) = sqlx::query_scalar::<_, Uuid>(
        "SELECT user_id FROM agent_credentials WHERE device_id = $1 AND revoked = FALSE",
    )
    .bind(device_id)
    .fetch_optional(&state.db)
    .await
    {
        return Some(uid);
    }

    sqlx::query_scalar::<_, Uuid>("SELECT user_id FROM devices WHERE device_id = $1")
        .bind(device_id)
        .fetch_optional(&state.db)
        .await
        .ok()
        .flatten()
}
