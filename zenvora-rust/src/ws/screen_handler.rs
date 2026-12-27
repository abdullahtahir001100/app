use axum::extract::ws::Message;
use serde_json::{json, Value};
use tokio::sync::mpsc;
use uuid::Uuid;

use crate::{state::AppState, ws::fanout::dispatch_to_agent};

pub const SCREEN_ACTIONS: &[&str] = &[
    "START_SCREEN",
    "STOP_SCREEN",
    "START_SCREEN_STREAM",
    "STOP_SCREEN_STREAM",
    "HARD_STOP_SCREEN_STREAM",
    "CAPTURE_SCREENSHOT",
    "INPUT_TAP",
    "INPUT_SWIPE",
    "INPUT_TEXT",
    "INPUT_KEY",
    "REMOTE_MOUSE",
    "REMOTE_KEY",
];

pub fn is_screen_action(action: &str) -> bool {
    SCREEN_ACTIONS.contains(&action)
}

pub fn handle_screen_control(
    state: &AppState,
    uid: Uuid,
    role: &str,
    target: &str,
    raw_text: &str,
    pkt: &Value,
    tx: &mpsc::Sender<Message>,
) {
    let action = pkt.get("action").and_then(|v| v.as_str()).unwrap_or("");
    let is_input_event = matches!(
        action,
        "INPUT_TAP" | "INPUT_SWIPE" | "INPUT_TEXT" | "INPUT_KEY" | "REMOTE_MOUSE" | "REMOTE_KEY"
    );

    if dispatch_to_agent(state, uid, role, target, Message::Text(raw_text.to_string())).is_some() {
        if !is_input_event {
            let _ = tx.try_send(Message::Text(
                json!({ "type": "sys_ack", "status": "dispatched", "targetDeviceId": target }).to_string(),
            ));
        }
    } else if !is_input_event {
        let _ = tx.try_send(Message::Text(
            json!({ "type": "sys_error", "message": "Target agent is offline." }).to_string(),
        ));
    }
}
