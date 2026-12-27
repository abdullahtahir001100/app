use axum::extract::ws::Message;
use bytes::{BufMut, BytesMut};
use uuid::Uuid;

use crate::state::AppState;

/// Wrap binary frame with `[0xFE][idLen (1 byte)][deviceId][payload]` matching `lib/binary-frame.ts`
pub fn wrap_device_binary(device_id: &str, payload: &[u8]) -> Vec<u8> {
    if payload.first() == Some(&0xfe) {
        return payload.to_vec();
    }
    let id_bytes = device_id.as_bytes();
    let id_len = id_bytes.len().min(255);
    let mut buf = BytesMut::with_capacity(2 + id_len + payload.len());
    buf.put_u8(0xfe);
    buf.put_u8(id_len as u8);
    buf.put_slice(&id_bytes[..id_len]);
    buf.put_slice(payload);
    buf.to_vec()
}

pub fn broadcast_to_user_dashboards(state: &AppState, user_id: Uuid, msg: Message) {
    if let Some(conns) = state.hub.dashboards.get(&user_id) {
        for entry in conns.iter() {
            let _ = entry.value().tx.try_send(msg.clone());
        }
    }
}

pub fn dispatch_to_agent(
    state: &AppState,
    uid: Uuid,
    role: &str,
    target_device_id: &str,
    msg: Message,
) -> Option<String> {
    if let Some(agent) = state.hub.agents.get(target_device_id) {
        if role == "admin" || agent.user_id == uid {
            if agent.tx.try_send(msg).is_ok() {
                return Some(agent.platform.clone());
            }
        }
    }
    None
}
