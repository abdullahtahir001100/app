use axum::{
    extract::{ConnectInfo, Path, State},
    http::{HeaderMap, StatusCode},
    response::IntoResponse,
    routing::{get, post},
    Json, Router,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{collections::HashMap, net::SocketAddr};
use uuid::Uuid;

use crate::{auth::AuthUser, state::AppState};

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/devices", get(list_devices))
        .route("/devices/:deviceId", get(get_device))
        .route("/live-agents", get(live_agents))
        .route("/android-beat", post(android_beat))
        .route("/bump-version", post(bump_version))
        .route("/my-ip", get(my_ip))
}

#[derive(Deserialize)]
struct AndroidBeatReq {
    #[serde(rename = "deviceId")]
    device_id: String,
    #[serde(rename = "pairingToken")]
    pairing_token: Option<String>,
    hostname: Option<String>,
    platform: Option<String>,
    battery: Option<i16>,
    storage: Option<i16>,
    #[serde(rename = "localIp")]
    local_ip: Option<String>,
    network: Option<String>,
}

async fn read_redis_live_map(state: &AppState, device_id: &str) -> HashMap<String, String> {
    let key = format!("zenvora:live:{}", device_id);
    if let Ok(mut conn) = state.redis.get().await {
        if let Ok(map) = deadpool_redis::redis::cmd("HGETALL")
            .arg(&key)
            .query_async::<HashMap<String, String>>(&mut conn)
            .await
        {
            return map;
        }
    }
    HashMap::new()
}

async fn list_devices(State(state): State<AppState>, auth: AuthUser) -> impl IntoResponse {
    let see_all = auth.role == "admin" && auth.admin_unlocked;

    let rows = if see_all {
        sqlx::query_as::<_, (String, Option<Uuid>, String, String, String, String, String, String, String, Option<i16>, Option<i16>, Value, chrono::DateTime<chrono::Utc>)>(
            "SELECT device_id, user_id, hostname, platform, role, app_version, local_ip, public_ip, network, battery, storage, hardware_meta, last_seen
             FROM devices ORDER BY last_seen DESC LIMIT 1000",
        )
        .fetch_all(&state.db)
        .await
    } else {
        sqlx::query_as::<_, (String, Option<Uuid>, String, String, String, String, String, String, String, Option<i16>, Option<i16>, Value, chrono::DateTime<chrono::Utc>)>(
            "SELECT device_id, user_id, hostname, platform, role, app_version, local_ip, public_ip, network, battery, storage, hardware_meta, last_seen
             FROM devices WHERE user_id = $1 ORDER BY last_seen DESC LIMIT 1000",
        )
        .bind(auth.id)
        .fetch_all(&state.db)
        .await
    };

    let rows = match rows {
        Ok(r) => r,
        Err(e) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "success": false, "error": e.to_string() })),
            );
        }
    };

    let mut devices: Vec<Value> = Vec::with_capacity(rows.len());
    for (device_id, user_id, hostname, platform, role, app_version, local_ip, public_ip, network, battery, storage, hardware_meta, last_seen) in rows {
        let is_ws_live = state.hub.agents.contains_key(&device_id);
        let redis_live = read_redis_live_map(&state, &device_id).await;
        let is_redis_online = redis_live.get("status").map(|s| s == "online").unwrap_or(false);
        let status = if is_ws_live || is_redis_online { "online" } else { "offline" };

        let live_battery = redis_live
            .get("battery")
            .and_then(|s| s.parse::<i16>().ok())
            .or(battery);
        let live_storage = redis_live
            .get("storage")
            .and_then(|s| s.parse::<i16>().ok())
            .or(storage);
        let live_ip = redis_live
            .get("local_ip")
            .filter(|s| !s.is_empty())
            .cloned()
            .unwrap_or(local_ip);
        let live_pub_ip = redis_live
            .get("public_ip")
            .filter(|s| !s.is_empty())
            .cloned()
            .unwrap_or(public_ip);
        let live_platform = redis_live
            .get("platform")
            .filter(|s| !s.is_empty() && *s != "unknown")
            .cloned()
            .unwrap_or(platform);
        let live_net = redis_live
            .get("network")
            .filter(|s| !s.is_empty())
            .cloned()
            .unwrap_or(network);

        let meta: Value = redis_live
            .get("meta_json")
            .and_then(|s| serde_json::from_str::<Value>(s).ok())
            .filter(|v| v.is_object())
            .unwrap_or(hardware_meta);

        let lat = meta
            .pointer("/geolocation/latitude")
            .or_else(|| meta.get("latitude"))
            .and_then(|v| v.as_f64());
        let lon = meta
            .pointer("/geolocation/longitude")
            .or_else(|| meta.get("longitude"))
            .and_then(|v| v.as_f64());

        devices.push(json!({
            "deviceId": device_id,
            "userId": user_id,
            "hostname": hostname,
            "label": if hostname.is_empty() { device_id.clone() } else { hostname.clone() },
            "value": device_id,
            "platform": live_platform,
            "role": role,
            "agentVersion": if app_version.trim().is_empty() { "1".to_string() } else { app_version },
            "localIp": live_ip,
            "publicIp": live_pub_ip,
            "network": live_net,
            "battery": live_battery,
            "storage": live_storage,
            "cpu": meta.get("cpu").cloned().unwrap_or(Value::Null),
            "ram": meta.get("ram").cloned().unwrap_or(Value::Null),
            "architecture": meta.get("architecture").cloned().unwrap_or(Value::Null),
            "username": meta.get("username").cloned().unwrap_or(Value::Null),
            "osVersion": meta.get("osVersion").cloned().unwrap_or(Value::Null),
            "isp": meta.get("isp").cloned().unwrap_or(Value::Null),
            "timezone": meta.get("timezone").cloned().unwrap_or(Value::Null),
            "country": meta.get("country").cloned().unwrap_or(Value::Null),
            "region": meta.get("region").cloned().unwrap_or(Value::Null),
            "city": meta.get("city").cloned().unwrap_or(Value::Null),
            "latitude": lat,
            "longitude": lon,
            "geolocation": meta.get("geolocation").cloned().unwrap_or(Value::Null),
            "status": status,
            "commandReady": is_ws_live,
            "lastSeen": last_seen.to_rfc3339(),
        }));
    }

    (StatusCode::OK, Json(json!({ "success": true, "devices": devices })))
}

async fn get_device(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(device_id): Path<String>,
) -> impl IntoResponse {
    let see_all = auth.role == "admin" && auth.admin_unlocked;
    let row = sqlx::query_as::<_, (String, Option<Uuid>, String, String, String, String, String, String, Option<i16>, Option<i16>, chrono::DateTime<chrono::Utc>)>(
        "SELECT device_id, user_id, hostname, platform, role, local_ip, public_ip, network, battery, storage, last_seen
         FROM devices WHERE device_id = $1",
    )
    .bind(&device_id)
    .fetch_optional(&state.db)
    .await
    .ok()
    .flatten();

    let Some((id, uid, hostname, platform, role, local_ip, public_ip, network, battery, storage, last_seen)) = row else {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "success": false, "message": "Device not found" })),
        );
    };

    if !see_all && uid != Some(auth.id) {
        return (
            StatusCode::FORBIDDEN,
            Json(json!({ "success": false, "message": "Access denied" })),
        );
    }

    let is_ws_live = state.hub.agents.contains_key(&id);
    let redis_live = read_redis_live_map(&state, &id).await;
    let status = if is_ws_live || redis_live.get("status").map(|s| s == "online").unwrap_or(false) {
        "online"
    } else {
        "offline"
    };

    (
        StatusCode::OK,
        Json(json!({
            "success": true,
            "device": {
                "deviceId": id,
                "userId": uid,
                "hostname": hostname,
                "platform": platform,
                "role": role,
                "localIp": local_ip,
                "publicIp": public_ip,
                "network": network,
                "battery": battery,
                "storage": storage,
                "status": status,
                "commandReady": is_ws_live,
                "lastSeen": last_seen.to_rfc3339(),
            }
        })),
    )
}

async fn live_agents(State(state): State<AppState>, auth: AuthUser) -> impl IntoResponse {
    list_devices(State(state), auth).await
}

async fn android_beat(
    State(state): State<AppState>,
    Json(body): Json<AndroidBeatReq>,
) -> impl IntoResponse {
    let device_id = body.device_id.trim().to_string();
    if device_id.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "success": false, "message": "deviceId required" })),
        );
    }

    let user_id: Option<Uuid> = if let Some(ref pt) = body.pairing_token {
        sqlx::query_scalar::<_, Uuid>("SELECT id FROM users WHERE pairing_token = $1")
            .bind(pt.trim())
            .fetch_optional(&state.db)
            .await
            .ok()
            .flatten()
    } else {
        sqlx::query_scalar::<_, Uuid>("SELECT user_id FROM devices WHERE device_id = $1")
            .bind(&device_id)
            .fetch_optional(&state.db)
            .await
            .ok()
            .flatten()
    };

    // Write hot heartbeat into Redis in ~0.2ms
    let key = format!("zenvora:live:{}", device_id);
    if let Ok(mut conn) = state.redis.get().await {
        let now_ms = chrono::Utc::now().timestamp_millis();
        let mut cmd = deadpool_redis::redis::cmd("HSET");
        cmd.arg(&key)
            .arg("status")
            .arg("online")
            .arg("last_seen_ms")
            .arg(now_ms);
        if let Some(b) = body.battery {
            cmd.arg("battery").arg(b);
        }
        if let Some(s) = body.storage {
            cmd.arg("storage").arg(s);
        }
        if let Some(ref ip) = body.local_ip {
            cmd.arg("local_ip").arg(ip);
        }
        if let Some(ref net) = body.network {
            cmd.arg("network").arg(net);
        }
        let _: Result<(), _> = cmd.query_async(&mut conn).await;
        let _: Result<(), _> = deadpool_redis::redis::cmd("EXPIRE")
            .arg(&key)
            .arg(120)
            .query_async(&mut conn)
            .await;
    }

    // Upsert metadata in PostgreSQL
    let _ = sqlx::query(
        "INSERT INTO devices (device_id, user_id, hostname, platform, battery, storage, local_ip, network, last_seen, updated_at)
         VALUES ($1, $2, COALESCE($3, $1), COALESCE($4, 'android'), $5, $6, COALESCE($7, ''), COALESCE($8, ''), NOW(), NOW())
         ON CONFLICT (device_id) DO UPDATE SET
           user_id = COALESCE(EXCLUDED.user_id, devices.user_id),
           battery = COALESCE(EXCLUDED.battery, devices.battery),
           storage = COALESCE(EXCLUDED.storage, devices.storage),
           local_ip = COALESCE(NULLIF(EXCLUDED.local_ip, ''), devices.local_ip),
           network = COALESCE(NULLIF(EXCLUDED.network, ''), devices.network),
           last_seen = NOW(),
           updated_at = NOW()",
    )
    .bind(&device_id)
    .bind(user_id)
    .bind(body.hostname)
    .bind(body.platform)
    .bind(body.battery)
    .bind(body.storage)
    .bind(body.local_ip)
    .bind(body.network)
    .execute(&state.db)
    .await;

    (StatusCode::OK, Json(json!({ "success": true })))
}

#[derive(Deserialize)]
struct BumpVersionReq {
    #[serde(rename = "deviceId")]
    device_id: String,
}

fn next_agent_version(cur: &str) -> String {
    let trimmed = cur.trim();
    if trimmed.is_empty() {
        return "2".to_string();
    }
    if let Ok(n) = trimmed.parse::<u64>() {
        return (n + 1).to_string();
    }
    if let Some((major, minor)) = trimmed.rsplit_once('.') {
        if let Ok(m) = minor.parse::<u64>() {
            return format!("{}.{}", major, m + 1);
        }
    }
    "2".to_string()
}

async fn bump_version(
    State(state): State<AppState>,
    auth: AuthUser,
    Json(body): Json<BumpVersionReq>,
) -> impl IntoResponse {
    let device_id = body.device_id.trim();
    if device_id.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "success": false, "message": "deviceId is required" })),
        );
    }
    let see_all = auth.role == "admin" && auth.admin_unlocked;
    let row = sqlx::query_as::<_, (Option<Uuid>, String)>(
        "SELECT user_id, app_version FROM devices WHERE device_id = $1",
    )
    .bind(device_id)
    .fetch_optional(&state.db)
    .await
    .ok()
    .flatten();

    let Some((uid, cur_ver)) = row else {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "success": false, "message": "Device not found" })),
        );
    };
    if !see_all && uid != Some(auth.id) {
        return (
            StatusCode::FORBIDDEN,
            Json(json!({ "success": false, "message": "Access denied" })),
        );
    }

    let next_ver = next_agent_version(&cur_ver);
    let _ = sqlx::query("UPDATE devices SET app_version = $1, updated_at = NOW() WHERE device_id = $2")
        .bind(&next_ver)
        .bind(device_id)
        .execute(&state.db)
        .await;

    (
        StatusCode::OK,
        Json(json!({ "success": true, "deviceId": device_id, "agentVersion": next_ver })),
    )
}

async fn my_ip(headers: HeaderMap) -> impl IntoResponse {
    let forwarded = headers
        .get("x-forwarded-for")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.split(',').next())
        .map(|s| s.trim().to_string());
    let real_ip = headers
        .get("x-real-ip")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.trim().to_string());
    let ip = forwarded.or(real_ip).unwrap_or_else(|| "127.0.0.1".to_string());
    Json(json!({ "success": true, "ip": ip }))
}
