pub mod abuse_control;
pub mod camera_handler;
pub mod fanout;
pub mod file_handler;
pub mod history_handler;
pub mod registry;
pub mod screen_handler;
pub mod shell_handler;
pub mod zvframe;

use axum::{
    extract::{
        ws::{Message, WebSocket, WebSocketUpgrade},
        Query, State,
    },
    http::HeaderMap,
    response::IntoResponse,
};
use futures_util::{SinkExt, StreamExt};
use jsonwebtoken::{decode, DecodingKey, Validation};
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::sync::mpsc;
use uuid::Uuid;

use crate::{
    auth::JwtClaims,
    state::{AgentConn, AppState, DashboardConn},
};

#[derive(Deserialize)]
pub struct WsQuery {
    pub token: Option<String>,
    pub ticket: Option<String>,
}

fn decode_user_token(state: &AppState, token: &str) -> Option<(Uuid, String)> {
    let claims = decode::<JwtClaims>(
        token,
        &DecodingKey::from_secret(state.config.jwt_secret.as_bytes()),
        &Validation::default(),
    )
    .ok()?
    .claims;
    let uid = Uuid::parse_str(&claims.sub).ok()?;
    Some((uid, claims.role))
}

fn extract_ws_token(state: &AppState, headers: &HeaderMap, query: &WsQuery) -> Option<String> {
    if let Some(t) = query.token.as_ref().or(query.ticket.as_ref()) {
        if !t.trim().is_empty() {
            return Some(t.trim().to_string());
        }
    }
    if let Some(auth) = headers.get(axum::http::header::AUTHORIZATION) {
        if let Ok(s) = auth.to_str() {
            if let Some(b) = s.strip_prefix("Bearer ") {
                if !b.trim().is_empty() {
                    return Some(b.trim().to_string());
                }
            }
        }
    }
    if let Some(cookie) = headers.get(axum::http::header::COOKIE) {
        if let Ok(cs) = cookie.to_str() {
            for pair in cs.split(';') {
                let mut kv = pair.trim().splitn(2, '=');
                if let (Some(k), Some(v)) = (kv.next(), kv.next()) {
                    if k.trim() == state.config.auth_cookie && !v.trim().is_empty() {
                        return Some(v.trim().to_string());
                    }
                }
            }
        }
    }
    None
}

pub async fn ws_gateway_handler(
    ws: WebSocketUpgrade,
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<WsQuery>,
) -> impl IntoResponse {
    let user_auth = extract_ws_token(&state, &headers, &query)
        .and_then(|t| decode_user_token(&state, &t));

    ws.on_upgrade(move |socket| handle_socket(socket, state, user_auth, false))
}

pub async fn ws_media_handler(
    ws: WebSocketUpgrade,
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<WsQuery>,
) -> impl IntoResponse {
    let user_auth = extract_ws_token(&state, &headers, &query)
        .and_then(|t| decode_user_token(&state, &t));

    ws.on_upgrade(move |socket| handle_socket(socket, state, user_auth, true))
}

fn is_droppable_video_binary(bin: &[u8]) -> bool {
    if bin.is_empty() {
        return false;
    }
    let tag = if bin[0] == 0xfe && bin.len() >= 3 {
        let id_len = bin[1] as usize;
        bin.get(2 + id_len).copied()
    } else if zvframe::is_zv_frame(bin) {
        if let Some((zv_type, _, payload)) = zvframe::decode_zv_frame(bin) {
            if zv_type == zvframe::MSG_MEDIA_FRAME {
                payload.first().copied()
            } else {
                None
            }
        } else {
            None
        }
    } else {
        Some(bin[0])
    };
    // Only live video frames (0x01 camera stream, 0x03 raw rgb, 0x04 screen stream)
    // use latest-frame-wins. Audio (0x0A/0x0B), files (0x06), and snapshots (0x02/0x05)
    // must NEVER be dropped.
    matches!(tag, Some(0x01 | 0x03 | 0x04))
}

async fn handle_socket(
    socket: WebSocket,
    state: AppState,
    user_auth: Option<(Uuid, String)>,
    is_media: bool,
) {
    let (mut ws_tx, mut ws_rx) = socket.split();
    let (tx, mut rx) = mpsc::channel::<Message>(1024);
    let conn_id = Uuid::new_v4();

    let writer_task = tokio::spawn(async move {
        while let Some(mut msg) = rx.recv().await {
            // Latest-frame-wins ONLY for live video frames; never drop audio (0x0A/0x0B),
            // file transfers (0x06), snapshots, or control/JSON messages.
            if let Message::Binary(ref bin) = msg {
                if is_droppable_video_binary(bin) {
                    while let Ok(next_msg) = rx.try_recv() {
                        match next_msg {
                            Message::Binary(ref next_bin) if is_droppable_video_binary(next_bin) => {
                                msg = next_msg;
                            }
                            other => {
                                if ws_tx.send(msg).await.is_err() {
                                    return;
                                }
                                msg = other;
                                break;
                            }
                        }
                    }
                }
            }
            if ws_tx.send(msg).await.is_err() {
                break;
            }
        }
    });

    let mut authed_agent: Option<(String, Uuid, String, String)> = None;
    let mut authed_dashboard: Option<(Uuid, String)> = None;

    if let Some((uid, role)) = user_auth {
        state
            .hub
            .dashboards
            .entry(uid)
            .or_default()
            .insert(
                conn_id,
                DashboardConn {
                    conn_id,
                    user_id: uid,
                    role: role.clone(),
                    tx: tx.clone(),
                },
            );
        authed_dashboard = Some((uid, role));
        let _ = tx.try_send(Message::Text(
            json!({ "type": "connected", "engine": "zenvora-rust" }).to_string(),
        ));
    }

    while let Some(Ok(msg)) = ws_rx.next().await {
        match msg {
            Message::Text(text) => {
                let Ok(pkt) = serde_json::from_str::<Value>(&text) else {
                    continue;
                };
                let msg_type = pkt.get("type").and_then(|v| v.as_str()).unwrap_or("");

                // 1. Agent / Channel registration handshake
                if authed_agent.is_none()
                    && (msg_type == "auth" || msg_type == "register_channel")
                {
                    let role_str = pkt
                        .get("role")
                        .and_then(|v| v.as_str())
                        .unwrap_or("AGENT")
                        .to_uppercase();
                    if role_str == "DASHBOARD" || msg_type == "register_dashboard" {
                        if authed_dashboard.is_some() {
                            let _ = tx.try_send(Message::Text(
                                json!({ "type": "sys_ack", "status": "registered", "role": "DASHBOARD" }).to_string(),
                            ));
                        }
                        continue;
                    }

                    let device_id = pkt
                        .get("deviceId")
                        .or_else(|| pkt.get("device_id"))
                        .or_else(|| pkt.get("id"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .trim()
                        .to_string();
                    if device_id.is_empty() {
                        let _ = tx.try_send(Message::Text(
                            json!({ "type": "auth_error", "message": "deviceId required" }).to_string(),
                        ));
                        continue;
                    }

                    if !abuse_control::check_ws_rate_limit(&state, &device_id, 120).await {
                        let _ = tx.try_send(Message::Text(
                            json!({ "type": "auth_error", "message": "Rate limit exceeded" }).to_string(),
                        ));
                        continue;
                    }

                    let pairing_token = pkt
                        .get("pairingToken")
                        .or_else(|| pkt.get("pairing_token"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .trim()
                        .to_string();
                    let pairing_user_id = pkt
                        .get("pairingUserId")
                        .or_else(|| pkt.get("pairing_user_id"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .trim()
                        .to_string();
                    let user_id_str = pkt
                        .get("userId")
                        .or_else(|| pkt.get("user_id"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .trim()
                        .to_string();
                    let auth_token = pkt
                        .get("authToken")
                        .or_else(|| pkt.get("token"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .trim()
                        .to_string();
                    let resolved_uid_str = if user_id_str.is_empty() && !auth_token.is_empty() {
                        decode_user_token(&state, &auth_token)
                            .map(|(uid, _)| uid.to_string())
                            .unwrap_or_default()
                    } else {
                        user_id_str
                    };
                    let hostname = pkt
                        .get("hostname")
                        .and_then(|v| v.as_str())
                        .unwrap_or(&device_id)
                        .to_string();
                    let platform = pkt
                        .get("platform")
                        .and_then(|v| v.as_str())
                        .unwrap_or("unknown")
                        .to_string();

                    if let Some(uid) = registry::resolve_agent_owner(
                        &state,
                        &device_id,
                        &pairing_token,
                        &pairing_user_id,
                        &resolved_uid_str,
                        &auth_token,
                    )
                    .await
                    {
                        let _ = sqlx::query(
                            "INSERT INTO devices (device_id, user_id, hostname, platform, last_seen, updated_at)
                             VALUES ($1, $2, $3, $4, NOW(), NOW())
                             ON CONFLICT (device_id) DO UPDATE SET
                               user_id = EXCLUDED.user_id,
                               hostname = COALESCE(NULLIF(EXCLUDED.hostname, ''), devices.hostname),
                               platform = COALESCE(NULLIF(EXCLUDED.platform, 'unknown'), devices.platform),
                               last_seen = NOW(),
                               updated_at = NOW()",
                        )
                        .bind(&device_id)
                        .bind(uid)
                        .bind(&hostname)
                        .bind(&platform)
                        .execute(&state.db)
                        .await;

                        if !is_media {
                            state.hub.agents.insert(
                                device_id.clone(),
                                AgentConn {
                                    conn_id,
                                    user_id: uid,
                                    device_id: device_id.clone(),
                                    hostname: hostname.clone(),
                                    platform: platform.clone(),
                                    tx: tx.clone(),
                                },
                            );
                            registry::update_redis_presence(&state, &device_id, uid, &hostname, &platform, true, None).await;

                            // Auto-flush offline command queue from Redis
                            let st_q = state.clone();
                            let dev_q = device_id.clone();
                            let tx_q = tx.clone();
                            tokio::spawn(async move {
                                tokio::time::sleep(std::time::Duration::from_millis(350)).await;
                                let q_key = format!("zenvora:cmd_queue:{}", dev_q);
                                if let Ok(mut conn) = st_q.redis.get().await {
                                    let items: Vec<String> = deadpool_redis::redis::cmd("LRANGE")
                                        .arg(&q_key)
                                        .arg(0)
                                        .arg(-1)
                                        .query_async(&mut conn)
                                        .await
                                        .unwrap_or_default();
                                    if !items.is_empty() {
                                        let _: Result<(), _> = deadpool_redis::redis::cmd("DEL")
                                            .arg(&q_key)
                                            .query_async(&mut conn)
                                            .await;
                                        for raw in items {
                                            if let Ok(mut pkt) = serde_json::from_str::<Value>(&raw) {
                                                pkt["targetDeviceId"] = json!(dev_q);
                                                let _ = tx_q.try_send(Message::Text(pkt.to_string()));
                                            }
                                        }
                                    }
                                }
                            });
                        }
                        authed_agent = Some((device_id.clone(), uid, hostname.clone(), platform.clone()));
                        tracing::info!("Agent WS authed device={} platform={} is_media={}", device_id, platform, is_media);

                        let _ = tx.try_send(Message::Text(
                            json!({
                                "type": if msg_type == "register_channel" { "sys_ack" } else { "auth_ok" },
                                "status": "ready",
                                "deviceId": device_id
                            })
                            .to_string(),
                        ));
                        if !is_media {
                            fanout::broadcast_to_user_dashboards(
                                &state,
                                uid,
                                Message::Text(
                                    json!({
                                        "type": "device_status_update",
                                        "deviceId": device_id,
                                        "hostname": hostname,
                                        "platform": platform,
                                        "status": "online",
                                        "commandReady": true
                                    })
                                    .to_string(),
                                ),
                            );
                        }
                    } else {
                        tracing::warn!("Agent WS auth_error device={} pkt={}", device_id, text);
                        let _ = tx.try_send(Message::Text(
                            json!({ "type": "auth_error", "message": "Invalid pairing token or device" }).to_string(),
                        ));
                    }
                    continue;
                }

                // 2. Dashboard -> Agent control dispatch routed to specialized handlers
                if let Some((uid, ref role)) = authed_dashboard {
                    if msg_type == "dispatch_control" {
                        let target = pkt
                            .get("targetDeviceId")
                            .and_then(|v| v.as_str())
                            .unwrap_or("");
                        let action = pkt
                            .get("action")
                            .and_then(|v| v.as_str())
                            .unwrap_or("");

                        if shell_handler::is_shell_action(action) {
                            shell_handler::handle_shell_control(&state, uid, role, target, &text, &pkt, &tx);
                        } else if camera_handler::is_camera_action(action) {
                            camera_handler::handle_camera_control(&state, uid, role, target, &text, &pkt, &tx);
                        } else if screen_handler::is_screen_action(action) {
                            screen_handler::handle_screen_control(&state, uid, role, target, &text, &pkt, &tx);
                        } else {
                            let _ = fanout::dispatch_to_agent(&state, uid, role, target, Message::Text(text.clone()));
                        }
                    } else if msg_type == "ping" {
                        let _ = tx.try_send(Message::Text(json!({ "type": "pong" }).to_string()));
                    } else if msg_type == "media_ping" {
                        let _ = tx.try_send(Message::Text(json!({ "type": "media_pong" }).to_string()));
                    }
                    continue;
                }

                // 3. Agent -> Dashboard telemetry / file_result / notification / activity / shell response
                if let Some((ref device_id, uid, ref hostname, ref platform)) = authed_agent {
                    if msg_type == "ping" {
                        let _ = tx.try_send(Message::Text(json!({ "type": "pong" }).to_string()));
                        continue;
                    }

                    file_handler::try_resolve_file_waiter(&state, &pkt);

                    if msg_type == "heartbeat" || msg_type == "telemetry" || msg_type == "device_status_update" {
                        let metrics = pkt.get("metrics").or_else(|| Some(&pkt));
                        registry::update_redis_presence(&state, device_id, uid, hostname, platform, true, metrics).await;

                        // Persist live status + hardware/geo fields to PostgreSQL asynchronously
                        if msg_type == "device_status_update" {
                            let db = state.db.clone();
                            let dev_id = device_id.clone();
                            let plat = pkt.get("platform").and_then(|v| v.as_str()).map(String::from);
                            let lip = pkt.get("localIp").and_then(|v| v.as_str()).map(String::from);
                            let pip = pkt.get("publicIp").and_then(|v| v.as_str()).map(String::from);
                            let net = pkt.get("network").and_then(|v| v.as_str()).map(String::from);
                            let os_ver = pkt.get("osVersion").and_then(|v| v.as_str()).map(String::from);
                            let bat = pkt.get("battery").and_then(|v| v.as_i64()).map(|v| v as i16);
                            let sto = pkt.get("storage").and_then(|v| v.as_i64()).map(|v| v as i16);
                            let host_opt = pkt.get("hostname").and_then(|v| v.as_str()).map(String::from);
                            let meta = pkt.clone();
                            tokio::spawn(async move {
                                let _ = sqlx::query(
                                    "UPDATE devices SET
                                       hostname = COALESCE(NULLIF(NULLIF($10, ''), $1), hostname),
                                       platform = COALESCE(NULLIF($2, 'unknown'), platform),
                                       local_ip = COALESCE(NULLIF($3, ''), local_ip),
                                       public_ip = COALESCE(NULLIF($4, ''), public_ip),
                                       network = COALESCE(NULLIF($5, ''), network),
                                       os_version = COALESCE(NULLIF($6, ''), os_version),
                                       battery = COALESCE($7, battery),
                                       storage = COALESCE($8, storage),
                                       hardware_meta = $9,
                                       last_seen = NOW(),
                                       updated_at = NOW()
                                     WHERE device_id = $1",
                                )
                                .bind(dev_id)
                                .bind(plat)
                                .bind(lip)
                                .bind(pip)
                                .bind(net)
                                .bind(os_ver)
                                .bind(bat)
                                .bind(sto)
                                .bind(meta)
                                .bind(host_opt)
                                .execute(&db)
                                .await;
                            });
                        }
                    }

                    history_handler::handle_agent_activity_and_history(&state, uid, device_id, msg_type, &pkt);

                    let is_status_update = msg_type == "device_status_update";
                    let mut out = pkt;
                    if let Some(obj) = out.as_object_mut() {
                        obj.entry("deviceId").or_insert_with(|| Value::String(device_id.clone()));
                        obj.entry("senderAgentId").or_insert_with(|| Value::String(device_id.clone()));
                        if is_status_update {
                            obj.insert(
                                "commandReady".to_string(),
                                Value::Bool(state.hub.agents.contains_key(device_id)),
                            );
                        }
                    }
                    if state.hub.agent_event_tx.receiver_count() > 0 {
                        let _ = state.hub.agent_event_tx.send((device_id.clone(), out.clone()));
                    }
                    fanout::broadcast_to_user_dashboards(&state, uid, Message::Text(out.to_string()));
                }
            }
            Message::Binary(bin) => {
                if zvframe::is_zv_frame(&bin) {
                    if let Some((zv_type, seq, payload)) = zvframe::decode_zv_frame(&bin) {
                        match zv_type {
                            zvframe::MSG_AUTH => {
                                let auth_json: Value =
                                    serde_json::from_slice(payload).unwrap_or_else(|_| json!({}));
                                let dev_id = auth_json
                                    .get("deviceId")
                                    .or_else(|| auth_json.get("id"))
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("")
                                    .trim()
                                    .to_string();
                                if !dev_id.is_empty() {
                                    if let Some(uid) = registry::resolve_agent_owner(
                                        &state,
                                        &dev_id,
                                        "",
                                        "",
                                        "",
                                        "",
                                    )
                                    .await
                                    {
                                        authed_agent = Some((
                                            dev_id.clone(),
                                            uid,
                                            dev_id.clone(),
                                            "unknown".to_string(),
                                        ));
                                        let ack = zvframe::encode_zv_frame(
                                            zvframe::MSG_AUTH_OK,
                                            seq,
                                            br#"{"ok":true}"#,
                                        );
                                        let _ = tx.try_send(Message::Binary(ack));
                                        continue;
                                    }
                                }
                                let fail = zvframe::encode_zv_frame(
                                    zvframe::MSG_AUTH_FAIL,
                                    seq,
                                    br#"{"ok":false}"#,
                                );
                                let _ = tx.try_send(Message::Binary(fail));
                            }
                            zvframe::MSG_HEARTBEAT => {
                                let ack = zvframe::encode_zv_frame(
                                    zvframe::MSG_HEARTBEAT_ACK,
                                    seq,
                                    &[],
                                );
                                let _ = tx.try_send(Message::Binary(ack));
                            }
                            zvframe::MSG_MEDIA_FRAME => {
                                if let Some((ref device_id, uid, _, _)) = authed_agent {
                                    if state.hub.media_capture_tx.receiver_count() > 0 {
                                        let _ = state.hub.media_capture_tx.send((device_id.clone(), payload.to_vec()));
                                    }
                                    let wrapped = fanout::wrap_device_binary(device_id, payload);
                                    fanout::broadcast_to_user_dashboards(
                                        &state,
                                        uid,
                                        Message::Binary(wrapped),
                                    );
                                }
                            }
                            _ => {}
                        }
                    }
                } else if let Some((ref device_id, uid, _, _)) = authed_agent {
                    if state.hub.media_capture_tx.receiver_count() > 0 {
                        let _ = state.hub.media_capture_tx.send((device_id.clone(), bin.clone()));
                    }
                    let wrapped = fanout::wrap_device_binary(device_id, &bin);
                    fanout::broadcast_to_user_dashboards(&state, uid, Message::Binary(wrapped));
                } else if let Some((uid, ref role)) = authed_dashboard {
                    if bin.len() >= 3 && bin[0] == 0xFD {
                        let id_len = bin[1] as usize;
                        if bin.len() >= 2 + id_len + 1 {
                            let target_id = std::str::from_utf8(&bin[2..2 + id_len]).unwrap_or("");
                            let inner = bin[2 + id_len..].to_vec();
                            let _ = fanout::dispatch_to_agent(
                                &state,
                                uid,
                                role,
                                target_id,
                                Message::Binary(inner),
                            );
                            continue;
                        }
                    }
                    for agent in state.hub.agents.iter() {
                        if role == "admin" || agent.user_id == uid {
                            let _ = agent.tx.try_send(Message::Binary(bin.clone()));
                            break;
                        }
                    }
                }
            }
            Message::Ping(p) => {
                let _ = tx.try_send(Message::Pong(p));
            }
            Message::Close(_) => break,
            _ => {}
        }
    }

    if let Some((device_id, uid, hostname, platform)) = authed_agent {
        if !is_media {
            if let Some(existing) = state.hub.agents.get(&device_id) {
                if existing.conn_id == conn_id {
                    drop(existing);
                    state.hub.agents.remove(&device_id);
                    registry::update_redis_presence(&state, &device_id, uid, &hostname, &platform, false, None).await;
                    fanout::broadcast_to_user_dashboards(
                        &state,
                        uid,
                        Message::Text(
                            json!({
                                "type": "device_status_update",
                                "deviceId": device_id,
                                "status": "offline",
                                "commandReady": false
                            })
                            .to_string(),
                        ),
                    );
                }
            }
        }
    }
    if let Some((uid, _)) = authed_dashboard {
        if let Some(conns) = state.hub.dashboards.get(&uid) {
            conns.remove(&conn_id);
        }
    }
    writer_task.abort();
}
