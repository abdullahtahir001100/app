use axum::extract::ws::Message;
use serde_json::{json, Value};
use tokio::sync::mpsc;
use uuid::Uuid;

use crate::{state::AppState, ws::fanout::dispatch_to_agent};

pub const CAMERA_ACTIONS: &[&str] = &[
    "START_CAMERA",
    "STOP_CAMERA",
    "START_STREAM",
    "STOP_STREAM",
    "SWITCH_CAMERA",
    "CAPTURE_PHOTO",
    "CAPTURE_SNAPSHOT",
    "LIST_CAMERAS",
    "PROBE_HARDWARE",
    "SET_FLASH_STATE",
    "SET_HARDWARE_PARAMETER",
    "START_RECORDING",
    "STOP_RECORDING",
    "START_AUDIO",
    "STOP_AUDIO",
    "LIST_AUDIO_DEVICES",
];

pub fn is_camera_action(action: &str) -> bool {
    CAMERA_ACTIONS.contains(&action)
}

pub fn handle_camera_control(
    state: &AppState,
    uid: Uuid,
    role: &str,
    target: &str,
    raw_text: &str,
    _pkt: &Value,
    tx: &mpsc::Sender<Message>,
) {
    if dispatch_to_agent(state, uid, role, target, Message::Text(raw_text.to_string())).is_some() {
        let _ = tx.try_send(Message::Text(
            json!({ "type": "sys_ack", "status": "dispatched", "targetDeviceId": target }).to_string(),
        ));
    } else {
        let _ = tx.try_send(Message::Text(
            json!({ "type": "sys_error", "message": "Target agent is offline." }).to_string(),
        ));
    }
}
