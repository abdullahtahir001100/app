use axum::extract::ws::Message;
use serde_json::{json, Value};
use tokio::sync::mpsc;
use uuid::Uuid;

use crate::{state::AppState, ws::fanout::dispatch_to_agent};

pub const SHELL_ACTIONS: &[&str] = &["SHELL_EXECUTE", "SHELL_EXECUTE_RAW", "EXEC_SHELL"];

pub fn is_shell_action(action: &str) -> bool {
    SHELL_ACTIONS.contains(&action)
}

pub fn handle_shell_control(
    state: &AppState,
    uid: Uuid,
    role: &str,
    target: &str,
    raw_text: &str,
    pkt: &Value,
    tx: &mpsc::Sender<Message>,
) {
    if let Some(platform_for_trace) =
        dispatch_to_agent(state, uid, role, target, Message::Text(raw_text.to_string()))
    {
        let _ = tx.try_send(Message::Text(
            json!({
                "type": "sys_ack",
                "status": "dispatched",
                "message": format!("Shell command queued for {}", target),
                "transport": "ws-rust"
            })
            .to_string(),
        ));

        if let Some(cmd) = pkt
            .get("payload")
            .and_then(|p| p.get("command"))
            .and_then(|v| v.as_str())
        {
            let db = state.db.clone();
            let target_owned = target.to_string();
            let cmd_owned = cmd.to_string();
            let shell_owned = pkt
                .get("payload")
                .and_then(|p| p.get("shell"))
                .and_then(|v| v.as_str())
                .unwrap_or("sh")
                .to_string();
            tokio::spawn(async move {
                let _ = sqlx::query(
                    "INSERT INTO shell_command_traces (user_id, device_id, shell, platform, command)
                     VALUES ($1, $2, $3, $4, $5)",
                )
                .bind(uid)
                .bind(target_owned)
                .bind(shell_owned)
                .bind(platform_for_trace)
                .bind(cmd_owned)
                .execute(&db)
                .await;
            });
        }
    } else {
        let _ = tx.try_send(Message::Text(
            json!({ "type": "sys_error", "message": "Target agent is offline." }).to_string(),
        ));
    }
}
