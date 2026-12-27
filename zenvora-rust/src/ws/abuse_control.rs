use crate::state::AppState;

/// Redis-backed sliding rate limiter for WebSocket connections and commands
pub async fn check_ws_rate_limit(state: &AppState, key_id: &str, max_per_min: i64) -> bool {
    let key = format!("zenvora:rl:ws:{}", key_id);
    if let Ok(mut conn) = state.redis.get().await {
        let count: i64 = deadpool_redis::redis::cmd("INCR")
            .arg(&key)
            .query_async(&mut conn)
            .await
            .unwrap_or(1);
        if count == 1 {
            let _: Result<(), _> = deadpool_redis::redis::cmd("EXPIRE")
                .arg(&key)
                .arg(60)
                .query_async(&mut conn)
                .await;
        }
        return count <= max_per_min;
    }
    true
}
