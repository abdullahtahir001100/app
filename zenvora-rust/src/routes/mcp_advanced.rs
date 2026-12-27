use futures_util::future::join_all;
use rand::Rng;
use serde_json::{json, Value};
use std::net::UdpSocket;
use std::time::Duration;
use uuid::Uuid;

use crate::{
    auth::{hash_sha256_prefixed, AuthUser},
    state::AppState,
};

use super::mcp::{build_gui_packet, dispatch_and_wait_event, exec_file_action, resolve_agent};

pub fn extra_tool_definitions() -> Vec<Value> {
    vec![
        json!({ "name": "pty_session_exec", "description": "Execute a command inside a persistent shell session (remembers cwd across calls)", "inputSchema": { "type": "object", "properties": { "deviceId": { "type": "string" }, "sessionId": { "type": "string" }, "command": { "type": "string" } }, "required": ["command"] } }),
        json!({ "name": "list_displays", "description": "List connected monitors/displays and resolutions on the remote machine", "inputSchema": { "type": "object", "properties": { "deviceId": { "type": "string" } } } }),
        json!({ "name": "inspect_ports", "description": "List listening TCP/UDP ports and bound services on the remote machine", "inputSchema": { "type": "object", "properties": { "deviceId": { "type": "string" } } } }),
        json!({ "name": "http_request_on_device", "description": "Perform an HTTP request from inside the remote machine (e.g. to localhost:3000 or internal LAN)", "inputSchema": { "type": "object", "properties": { "deviceId": { "type": "string" }, "url": { "type": "string" }, "method": { "type": "string" }, "body": { "type": "string" } }, "required": ["url"] } }),
        json!({ "name": "transfer_file_between_devices", "description": "Read a file from sourceDeviceId and write it directly to targetDeviceId", "inputSchema": { "type": "object", "properties": { "sourceDeviceId": { "type": "string" }, "sourcePath": { "type": "string" }, "targetDeviceId": { "type": "string" }, "targetPath": { "type": "string" } }, "required": ["sourceDeviceId", "sourcePath", "targetDeviceId", "targetPath"] } }),
        json!({ "name": "ocr_screen_text", "description": "Extract visible text from the remote machine screen using OCR / Accessibility", "inputSchema": { "type": "object", "properties": { "deviceId": { "type": "string" } } } }),
        json!({ "name": "save_macro", "description": "Save a reusable multi-step GUI/shell macro workflow", "inputSchema": { "type": "object", "properties": { "name": { "type": "string" }, "steps": { "type": "array", "items": { "type": "object" } } }, "required": ["name", "steps"] } }),
        json!({ "name": "list_macros", "description": "List all saved automation macros", "inputSchema": { "type": "object", "properties": {} } }),
        json!({ "name": "run_macro", "description": "Replay a saved macro on a target device", "inputSchema": { "type": "object", "properties": { "deviceId": { "type": "string" }, "name": { "type": "string" } }, "required": ["name"] } }),
        json!({ "name": "list_services", "description": "List OS background services / daemons on the remote machine", "inputSchema": { "type": "object", "properties": { "deviceId": { "type": "string" }, "filter": { "type": "string" } } } }),
        json!({ "name": "control_service", "description": "Start, stop, or restart an OS service on the remote machine", "inputSchema": { "type": "object", "properties": { "deviceId": { "type": "string" }, "serviceName": { "type": "string" }, "action": { "type": "string", "description": "start | stop | restart" } }, "required": ["serviceName", "action"] } }),
        json!({ "name": "browser_list_tabs", "description": "List open browser tabs/URLs on the remote machine (Chrome/Safari/Edge)", "inputSchema": { "type": "object", "properties": { "deviceId": { "type": "string" } } } }),
        json!({ "name": "sync_clipboard_between_devices", "description": "Copy clipboard from sourceDeviceId and set it on targetDeviceId", "inputSchema": { "type": "object", "properties": { "sourceDeviceId": { "type": "string" }, "targetDeviceId": { "type": "string" } }, "required": ["sourceDeviceId", "targetDeviceId"] } }),
        json!({ "name": "list_peripherals", "description": "List connected USB, Bluetooth, Wi-Fi, and printer hardware on the remote machine", "inputSchema": { "type": "object", "properties": { "deviceId": { "type": "string" } } } }),
        json!({ "name": "privacy_curtain", "description": "Blank/lock the remote screen for privacy during sensitive operations", "inputSchema": { "type": "object", "properties": { "deviceId": { "type": "string" }, "enabled": { "type": "boolean" } } } }),
        json!({ "name": "queue_offline_command", "description": "Queue a command for an offline device; auto-executes the instant it reconnects", "inputSchema": { "type": "object", "properties": { "deviceId": { "type": "string" }, "action": { "type": "string" }, "payload": { "type": "object" } }, "required": ["deviceId", "action"] } }),
        json!({ "name": "list_queued_commands", "description": "Inspect pending offline queued commands for a device", "inputSchema": { "type": "object", "properties": { "deviceId": { "type": "string" } }, "required": ["deviceId"] } }),
        json!({ "name": "wake_on_lan", "description": "Send a Wake-on-LAN magic packet to wake an offline machine by MAC address", "inputSchema": { "type": "object", "properties": { "macAddress": { "type": "string" }, "broadcastIp": { "type": "string" } }, "required": ["macAddress"] } }),
        json!({ "name": "swarm_execute", "description": "Execute a shell command or agent action across multiple devices in parallel", "inputSchema": { "type": "object", "properties": { "deviceIds": { "type": "array", "items": { "type": "string" } }, "command": { "type": "string" }, "action": { "type": "string" }, "payload": { "type": "object" } } } }),
        json!({ "name": "tail_device_logs", "description": "Read the last N lines of a log file on the remote machine", "inputSchema": { "type": "object", "properties": { "deviceId": { "type": "string" }, "path": { "type": "string" }, "lines": { "type": "number" } }, "required": ["path"] } }),
        json!({ "name": "create_guest_token", "description": "Create a time-limited, read-only guest MCP token", "inputSchema": { "type": "object", "properties": { "label": { "type": "string" }, "ttlMinutes": { "type": "number" } } } }),
        json!({ "name": "agent_health_watchdog", "description": "Run a full health, disk, memory, and agent diagnostics check on a remote machine", "inputSchema": { "type": "object", "properties": { "deviceId": { "type": "string" } } } }),
    ]
}

pub fn is_extra_destructive(tool_name: &str) -> bool {
    matches!(
        tool_name,
        "pty_session_exec"
            | "transfer_file_between_devices"
            | "control_service"
            | "swarm_execute"
            | "queue_offline_command"
            | "create_guest_token"
    )
}

pub async fn handle_extra_tool(
    state: &AppState,
    auth: &AuthUser,
    tool_name: &str,
    args: &Value,
    dev_arg: &str,
) -> Option<Value> {
    let out = match tool_name {
        "pty_session_exec" => match resolve_agent(state, auth, dev_arg) {
            Ok(a) => {
                let sid = args.get("sessionId").and_then(|v| v.as_str()).unwrap_or("default");
                let raw_cmd = args.get("command").and_then(|v| v.as_str()).unwrap_or("");
                let cwd_key = format!("zenvora:pty_cwd:{}:{}:{}", auth.id, a.device_id, sid);
                let prev_cwd: String = if let Ok(mut conn) = state.redis.get().await {
                    deadpool_redis::redis::cmd("GET")
                        .arg(&cwd_key)
                        .query_async(&mut conn)
                        .await
                        .ok()
                        .flatten()
                        .unwrap_or_default()
                } else {
                    String::new()
                };
                let wrapped = if a.platform.to_lowercase().contains("win") {
                    if prev_cwd.is_empty() {
                        format!("{} & echo __ZENVORA_CWD__ & cd", raw_cmd)
                    } else {
                        format!("cd /d \"{}\" && {} & echo __ZENVORA_CWD__ & cd", prev_cwd.replace('"', ""), raw_cmd)
                    }
                } else if prev_cwd.is_empty() {
                    format!("{} ; printf '\\n__ZENVORA_CWD__\\n'; pwd", raw_cmd)
                } else {
                    format!("cd '{}' && {} ; printf '\\n__ZENVORA_CWD__\\n'; pwd", prev_cwd.replace('\'', "'\"'\"'"), raw_cmd)
                };
                let res = dispatch_and_wait_event(state, &a, "SHELL_EXECUTE", json!({ "command": wrapped }), &["shell_output", "command_result", "sys_error"], 12).await;
                let text = res.pointer("/content/0/text").and_then(|v| v.as_str()).unwrap_or("");
                if let Some((_before, after)) = text.split_once("__ZENVORA_CWD__") {
                    let new_cwd = after.lines().map(str::trim).find(|l| !l.is_empty() && !l.starts_with('"') && !l.starts_with('}')).unwrap_or("");
                    if !new_cwd.is_empty() {
                        if let Ok(mut conn) = state.redis.get().await {
                            let _: Result<(), _> = deadpool_redis::redis::cmd("SETEX")
                                .arg(&cwd_key)
                                .arg(86400)
                                .arg(new_cwd)
                                .query_async(&mut conn)
                                .await;
                        }
                    }
                }
                res
            }
            Err(e) => e,
        },
        "list_displays" => match resolve_agent(state, auth, dev_arg) {
            Ok(a) => {
                let cmd = if a.platform.to_lowercase().contains("win") {
                    "powershell -Command \"Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.Screen]::AllScreens | Select-Object DeviceName,Bounds,Primary\""
                } else if a.platform.to_lowercase().contains("mac") || a.platform.to_lowercase().contains("darwin") {
                    "system_profiler SPDisplaysDataType | grep -E 'Resolution|Display Type|Main Display|Online'"
                } else {
                    "xrandr --listmonitors 2>/dev/null || echo 'headless'"
                };
                dispatch_and_wait_event(state, &a, "SHELL_EXECUTE", json!({ "command": cmd }), &["shell_output", "command_result", "sys_error"], 8).await
            }
            Err(e) => e,
        },
        "inspect_ports" => match resolve_agent(state, auth, dev_arg) {
            Ok(a) => {
                let cmd = if a.platform.to_lowercase().contains("win") {
                    "netstat -ano | findstr LISTENING"
                } else if a.platform.to_lowercase().contains("mac") || a.platform.to_lowercase().contains("darwin") {
                    "lsof -iTCP -sTCP:LISTEN -P -n | head -n 45"
                } else {
                    "ss -tulnp 2>/dev/null || netstat -tulnp 2>/dev/null | head -n 45"
                };
                dispatch_and_wait_event(state, &a, "SHELL_EXECUTE", json!({ "command": cmd }), &["shell_output", "command_result", "sys_error"], 8).await
            }
            Err(e) => e,
        },
        "http_request_on_device" => match resolve_agent(state, auth, dev_arg) {
            Ok(a) => {
                let url = args.get("url").and_then(|v| v.as_str()).unwrap_or("");
                let method = args.get("method").and_then(|v| v.as_str()).unwrap_or("GET").to_uppercase();
                let body = args.get("body").and_then(|v| v.as_str()).unwrap_or("");
                let cmd = if a.platform.to_lowercase().contains("win") {
                    format!("powershell -Command \"Invoke-RestMethod -Method {} -Uri '{}'\"", method, url.replace('\'', "''"))
                } else if body.is_empty() {
                    format!("curl -sS -X {} '{}' | head -c 8000", method, url.replace('\'', "'\"'\"'"))
                } else {
                    format!("curl -sS -X {} -H 'Content-Type: application/json' -d '{}' '{}' | head -c 8000", method, body.replace('\'', "'\"'\"'"), url.replace('\'', "'\"'\"'"))
                };
                dispatch_and_wait_event(state, &a, "SHELL_EXECUTE", json!({ "command": cmd }), &["shell_output", "command_result", "sys_error"], 12).await
            }
            Err(e) => e,
        },
        "transfer_file_between_devices" => {
            let src_id = args.get("sourceDeviceId").and_then(|v| v.as_str()).unwrap_or("");
            let src_path = args.get("sourcePath").and_then(|v| v.as_str()).unwrap_or("");
            let dst_id = args.get("targetDeviceId").and_then(|v| v.as_str()).unwrap_or("");
            let dst_path = args.get("targetPath").and_then(|v| v.as_str()).unwrap_or("");
            match (resolve_agent(state, auth, src_id), resolve_agent(state, auth, dst_id)) {
                (Ok(src), Ok(dst)) => {
                    let read_res = exec_file_action(state, &src, "FILE_READ_TEXT", src_path, json!({})).await;
                    let raw = read_res.pointer("/content/0/text").and_then(|v| v.as_str()).unwrap_or("");
                    let content = serde_json::from_str::<Value>(raw)
                        .ok()
                        .and_then(|v| v.get("content").and_then(|c| c.as_str()).map(String::from))
                        .unwrap_or_else(|| raw.to_string());
                    exec_file_action(state, &dst, "FILE_WRITE_TEXT", dst_path, json!({ "content": content })).await
                }
                (Err(e), _) | (_, Err(e)) => e,
            }
        }
        "ocr_screen_text" => match resolve_agent(state, auth, dev_arg) {
            Ok(a) => {
                if a.platform.eq_ignore_ascii_case("android") {
                    dispatch_and_wait_event(state, &a, "GET_UI_ELEMENTS", json!({}), &["ui_tree", "ui_elements", "sys_error"], 6).await
                } else {
                    let cmd = if a.platform.to_lowercase().contains("mac") || a.platform.to_lowercase().contains("darwin") {
                        "screencapture -x /tmp/zv_ocr.png && swift -e 'import Vision, AppKit; let img = NSImage(contentsOfFile: \"/tmp/zv_ocr.png\")!.cgImage(forProposedRect: nil, context: nil, hints: nil)!; let req = VNRecognizeTextRequest(); let h = VNImageRequestHandler(cgImage: img); try? h.perform([req]); print((req.results ?? []).compactMap { $0.topCandidates(1).first?.string }.joined(separator: \"\\n\"))'"
                    } else if a.platform.to_lowercase().contains("win") {
                        "powershell -Command \"Get-Process | Where-Object {$_.MainWindowTitle -ne ''} | Select-Object ProcessName,MainWindowTitle\""
                    } else {
                        "which tesseract >/dev/null 2>&1 && (import -window root /tmp/zv_ocr.png && tesseract /tmp/zv_ocr.png stdout 2>/dev/null) || echo 'Install tesseract for Linux OCR'"
                    };
                    dispatch_and_wait_event(state, &a, "SHELL_EXECUTE", json!({ "command": cmd }), &["shell_output", "command_result", "sys_error"], 12).await
                }
            }
            Err(e) => e,
        },
        "save_macro" => {
            let name = args.get("name").and_then(|v| v.as_str()).unwrap_or("").trim();
            let steps = args.get("steps").cloned().unwrap_or_else(|| json!([]));
            let key = format!("zenvora:macros:{}", auth.id);
            if let Ok(mut conn) = state.redis.get().await {
                let _: Result<(), _> = deadpool_redis::redis::cmd("HSET")
                    .arg(&key)
                    .arg(name)
                    .arg(steps.to_string())
                    .query_async(&mut conn)
                    .await;
            }
            json!({ "content": [{ "type": "text", "text": json!({ "saved": true, "name": name, "stepsCount": steps.as_array().map(|a| a.len()).unwrap_or(0) }).to_string() }] })
        }
        "list_macros" => {
            let key = format!("zenvora:macros:{}", auth.id);
            let mut items: Vec<Value> = Vec::new();
            if let Ok(mut conn) = state.redis.get().await {
                let map: std::collections::HashMap<String, String> = deadpool_redis::redis::cmd("HGETALL")
                    .arg(&key)
                    .query_async(&mut conn)
                    .await
                    .unwrap_or_default();
                for (name, raw) in map {
                    let parsed: Value = serde_json::from_str(&raw).unwrap_or_else(|_| json!([]));
                    items.push(json!({ "name": name, "steps": parsed }));
                }
            }
            json!({ "content": [{ "type": "text", "text": json!({ "macros": items }).to_string() }] })
        }
        "run_macro" => match resolve_agent(state, auth, dev_arg) {
            Ok(a) => {
                let name = args.get("name").and_then(|v| v.as_str()).unwrap_or("").trim();
                let key = format!("zenvora:macros:{}", auth.id);
                let raw: Option<String> = if let Ok(mut conn) = state.redis.get().await {
                    deadpool_redis::redis::cmd("HGET").arg(&key).arg(name).query_async(&mut conn).await.ok().flatten()
                } else {
                    None
                };
                let steps = raw.and_then(|r| serde_json::from_str::<Vec<Value>>(&r).ok()).unwrap_or_default();
                let mut ran = 0usize;
                for step in &steps {
                    if let Some(cmd) = step.get("command").and_then(|v| v.as_str()) {
                        let _ = dispatch_and_wait_event(state, &a, "SHELL_EXECUTE", json!({ "command": cmd }), &["shell_output", "command_result"], 8).await;
                    } else {
                        let (_act, _pl, pkt) = build_gui_packet(&a.device_id, step);
                        let _ = a.tx.try_send(axum::extract::ws::Message::Text(pkt.to_string()));
                        tokio::time::sleep(Duration::from_millis(120)).await;
                    }
                    ran += 1;
                }
                json!({ "content": [{ "type": "text", "text": json!({ "macro": name, "deviceId": a.device_id, "executedSteps": ran }).to_string() }] })
            }
            Err(e) => e,
        },
        "list_services" => match resolve_agent(state, auth, dev_arg) {
            Ok(a) => {
                let filter = args.get("filter").and_then(|v| v.as_str()).unwrap_or("").trim().replace('\'', "");
                let cmd = if a.platform.to_lowercase().contains("win") {
                    if filter.is_empty() {
                        "powershell -Command \"Get-Service | Select-Object -First 50 Name,Status,DisplayName\"".to_string()
                    } else {
                        format!("powershell -Command \"Get-Service | Where-Object {{ $_.Name -like '*{}*' }} | Select-Object -First 40 Name,Status,DisplayName\"", filter)
                    }
                } else if a.platform.to_lowercase().contains("mac") || a.platform.to_lowercase().contains("darwin") {
                    if filter.is_empty() { "launchctl list | head -n 50".to_string() } else { format!("launchctl list | grep -i '{}' | head -n 40", filter) }
                } else if filter.is_empty() {
                    "systemctl list-units --type=service --state=running --no-pager | head -n 50".to_string()
                } else {
                    format!("systemctl list-units --type=service --no-pager | grep -i '{}' | head -n 40", filter)
                };
                dispatch_and_wait_event(state, &a, "SHELL_EXECUTE", json!({ "command": cmd }), &["shell_output", "command_result", "sys_error"], 8).await
            }
            Err(e) => e,
        },
        "control_service" => match resolve_agent(state, auth, dev_arg) {
            Ok(a) => {
                let svc = args.get("serviceName").and_then(|v| v.as_str()).unwrap_or("").replace(['\'', '"', ';', '&'], "");
                let act = args.get("action").and_then(|v| v.as_str()).unwrap_or("restart").to_lowercase();
                let cmd = if a.platform.to_lowercase().contains("win") {
                    match act.as_str() {
                        "start" => format!("powershell -Command \"Start-Service -Name '{}'\"", svc),
                        "stop" => format!("powershell -Command \"Stop-Service -Name '{}'\"", svc),
                        _ => format!("powershell -Command \"Restart-Service -Name '{}'\"", svc),
                    }
                } else if a.platform.to_lowercase().contains("mac") || a.platform.to_lowercase().contains("darwin") {
                    format!("launchctl {} {}", if act == "stop" { "stop" } else { "start" }, svc)
                } else {
                    format!("systemctl {} {}", act, svc)
                };
                dispatch_and_wait_event(state, &a, "SHELL_EXECUTE", json!({ "command": cmd }), &["shell_output", "command_result", "sys_error"], 10).await
            }
            Err(e) => e,
        },
        "browser_list_tabs" => match resolve_agent(state, auth, dev_arg) {
            Ok(a) => {
                let cmd = if a.platform.to_lowercase().contains("mac") || a.platform.to_lowercase().contains("darwin") {
                    "osascript -e 'tell application \"Google Chrome\" to get URL of tabs of windows' 2>/dev/null; osascript -e 'tell application \"Safari\" to get URL of tabs of windows' 2>/dev/null"
                } else if a.platform.to_lowercase().contains("win") {
                    "powershell -Command \"Get-Process | Where-Object { $_.ProcessName -match 'chrome|msedge|firefox' -and $_.MainWindowTitle -ne '' } | Select-Object ProcessName,MainWindowTitle\""
                } else {
                    "wmctrl -l | grep -iE 'chrome|firefox|brave' || true"
                };
                dispatch_and_wait_event(state, &a, "SHELL_EXECUTE", json!({ "command": cmd }), &["shell_output", "command_result", "sys_error"], 8).await
            }
            Err(e) => e,
        },
        "sync_clipboard_between_devices" => {
            let src_id = args.get("sourceDeviceId").and_then(|v| v.as_str()).unwrap_or("");
            let dst_id = args.get("targetDeviceId").and_then(|v| v.as_str()).unwrap_or("");
            match (resolve_agent(state, auth, src_id), resolve_agent(state, auth, dst_id)) {
                (Ok(src), Ok(dst)) => {
                    let read_cmd = if src.platform.to_lowercase().contains("win") { "powershell -Command \"Get-Clipboard\"" } else if src.platform.to_lowercase().contains("mac") || src.platform.to_lowercase().contains("darwin") { "pbpaste" } else { "xclip -o -selection clipboard" };
                    let read_res = dispatch_and_wait_event(state, &src, "SHELL_EXECUTE", json!({ "command": read_cmd }), &["shell_output", "command_result"], 6).await;
                    let text = read_res.pointer("/content/0/text").and_then(|v| v.as_str()).unwrap_or("");
                    let write_cmd = if dst.platform.to_lowercase().contains("win") {
                        format!("powershell -Command \"Set-Clipboard -Value '{}'\"", text.replace('\'', "''"))
                    } else if dst.platform.to_lowercase().contains("mac") || dst.platform.to_lowercase().contains("darwin") {
                        format!("printf '%s' '{}' | pbcopy", text.replace('\'', "'\"'\"'"))
                    } else {
                        format!("printf '%s' '{}' | xclip -i -selection clipboard", text.replace('\'', "'\"'\"'"))
                    };
                    dispatch_and_wait_event(state, &dst, "SHELL_EXECUTE", json!({ "command": write_cmd }), &["shell_output", "command_result"], 6).await
                }
                (Err(e), _) | (_, Err(e)) => e,
            }
        }
        "list_peripherals" => match resolve_agent(state, auth, dev_arg) {
            Ok(a) => {
                let cmd = if a.platform.to_lowercase().contains("win") {
                    "powershell -Command \"Get-PnpDevice -PresentOnly | Select-Object -First 40 Class,FriendlyName,Status\""
                } else if a.platform.to_lowercase().contains("mac") || a.platform.to_lowercase().contains("darwin") {
                    "system_profiler SPUSBDataType SPBluetoothDataType | head -n 60"
                } else {
                    "lsusb 2>/dev/null; bluetoothctl devices 2>/dev/null || true"
                };
                dispatch_and_wait_event(state, &a, "SHELL_EXECUTE", json!({ "command": cmd }), &["shell_output", "command_result", "sys_error"], 10).await
            }
            Err(e) => e,
        },
        "privacy_curtain" => match resolve_agent(state, auth, dev_arg) {
            Ok(a) => {
                let enabled = args.get("enabled").and_then(|v| v.as_bool()).unwrap_or(true);
                let cmd = if a.platform.to_lowercase().contains("win") {
                    if enabled { "rundll32.exe user32.dll,LockWorkStation" } else { "echo unlocked" }
                } else if a.platform.to_lowercase().contains("mac") || a.platform.to_lowercase().contains("darwin") {
                    if enabled { "pmset displaysleepnow" } else { "caffeinate -u -t 2" }
                } else if enabled { "xset dpms force off" } else { "xset dpms force on" };
                dispatch_and_wait_event(state, &a, "SHELL_EXECUTE", json!({ "command": cmd }), &["shell_output", "command_result", "sys_error"], 6).await
            }
            Err(e) => e,
        },
        "queue_offline_command" => {
            let did = args.get("deviceId").and_then(|v| v.as_str()).unwrap_or("").trim();
            let action = args.get("action").and_then(|v| v.as_str()).unwrap_or("SHELL_EXECUTE");
            let payload = args.get("payload").cloned().unwrap_or_else(|| json!({}));
            if let Some(a) = state.hub.agents.get(did) {
                let pkt = json!({ "type": "dispatch_control", "targetDeviceId": did, "action": action, "payload": payload });
                let ok = a.tx.try_send(axum::extract::ws::Message::Text(pkt.to_string())).is_ok();
                json!({ "content": [{ "type": "text", "text": json!({ "deviceId": did, "status": "dispatched_immediately", "ok": ok }).to_string() }] })
            } else {
                let q_key = format!("zenvora:cmd_queue:{}", did);
                let item = json!({ "type": "dispatch_control", "targetDeviceId": did, "action": action, "payload": payload, "queuedAt": chrono::Utc::now().to_rfc3339() }).to_string();
                let mut qlen = 0i64;
                if let Ok(mut conn) = state.redis.get().await {
                    qlen = deadpool_redis::redis::cmd("RPUSH").arg(&q_key).arg(&item).query_async(&mut conn).await.unwrap_or(1);
                    let _: Result<(), _> = deadpool_redis::redis::cmd("EXPIRE").arg(&q_key).arg(604800).query_async(&mut conn).await;
                }
                json!({ "content": [{ "type": "text", "text": json!({ "deviceId": did, "status": "queued_for_reconnect", "queueLength": qlen }).to_string() }] })
            }
        }
        "list_queued_commands" => {
            let did = args.get("deviceId").and_then(|v| v.as_str()).unwrap_or("").trim();
            let q_key = format!("zenvora:cmd_queue:{}", did);
            let items: Vec<String> = if let Ok(mut conn) = state.redis.get().await {
                deadpool_redis::redis::cmd("LRANGE").arg(&q_key).arg(0).arg(-1).query_async(&mut conn).await.unwrap_or_default()
            } else {
                Vec::new()
            };
            let parsed: Vec<Value> = items.iter().filter_map(|s| serde_json::from_str(s).ok()).collect();
            json!({ "content": [{ "type": "text", "text": json!({ "deviceId": did, "count": parsed.len(), "queued": parsed }).to_string() }] })
        }
        "wake_on_lan" => {
            let mac = args.get("macAddress").and_then(|v| v.as_str()).unwrap_or("");
            let bcast = args.get("broadcastIp").and_then(|v| v.as_str()).unwrap_or("255.255.255.255");
            let hex: String = mac.chars().filter(|c| c.is_ascii_hexdigit()).collect();
            if hex.len() != 12 {
                json!({ "isError": true, "content": [{ "type": "text", "text": "Invalid MAC address" }] })
            } else {
                let mut mac_bytes = [0u8; 6];
                for i in 0..6 {
                    mac_bytes[i] = u8::from_str_radix(&hex[i * 2..i * 2 + 2], 16).unwrap_or(0);
                }
                let mut packet = vec![0xFFu8; 6];
                for _ in 0..16 {
                    packet.extend_from_slice(&mac_bytes);
                }
                let sent = UdpSocket::bind("0.0.0.0:0")
                    .and_then(|s| {
                        s.set_broadcast(true)?;
                        s.send_to(&packet, format!("{}:9", bcast))
                    })
                    .is_ok();
                json!({ "content": [{ "type": "text", "text": json!({ "sent": sent, "macAddress": mac, "broadcastIp": bcast }).to_string() }] })
            }
        }
        "swarm_execute" => {
            let req_ids: Vec<String> = args
                .get("deviceIds")
                .and_then(|v| v.as_array())
                .map(|arr| arr.iter().filter_map(|x| x.as_str().map(String::from)).collect())
                .unwrap_or_default();
            let cmd = args.get("command").and_then(|v| v.as_str()).map(String::from);
            let act = args.get("action").and_then(|v| v.as_str()).unwrap_or("SHELL_EXECUTE").to_string();
            let payload = args.get("payload").cloned().unwrap_or_else(|| {
                cmd.as_ref().map(|c| json!({ "command": c })).unwrap_or_else(|| json!({}))
            });
            let see_all = auth.role == "admin";
            let targets: Vec<_> = state
                .hub
                .agents
                .iter()
                .filter(|e| (see_all || e.value().user_id == auth.id) && (req_ids.is_empty() || req_ids.iter().any(|id| id == e.key())))
                .map(|e| e.value().clone())
                .collect();

            let futs = targets.into_iter().map(|agent| {
                let st = state.clone();
                let a_str = act.clone();
                let pl = payload.clone();
                async move {
                    let res = dispatch_and_wait_event(&st, &agent, &a_str, pl, &["shell_output", "command_result", "sys_ack", "sys_error"], 10).await;
                    json!({ "deviceId": agent.device_id, "platform": agent.platform, "result": res })
                }
            });
            let results = join_all(futs).await;
            json!({ "content": [{ "type": "text", "text": json!({ "count": results.len(), "results": results }).to_string() }] })
        }
        "tail_device_logs" => match resolve_agent(state, auth, dev_arg) {
            Ok(a) => {
                let path = args.get("path").and_then(|v| v.as_str()).unwrap_or("");
                let lines = args.get("lines").and_then(|v| v.as_u64()).unwrap_or(100).clamp(1, 1000);
                let cmd = if a.platform.to_lowercase().contains("win") {
                    format!("powershell -Command \"Get-Content -Path '{}' -Tail {}\"", path.replace('\'', "''"), lines)
                } else {
                    format!("tail -n {} '{}'", lines, path.replace('\'', "'\"'\"'"))
                };
                dispatch_and_wait_event(state, &a, "SHELL_EXECUTE", json!({ "command": cmd }), &["shell_output", "command_result", "sys_error"], 8).await
            }
            Err(e) => e,
        },
        "create_guest_token" => {
            let label = args.get("label").and_then(|v| v.as_str()).unwrap_or("Guest Read-Only Token");
            let ttl_min = args.get("ttlMinutes").and_then(|v| v.as_i64()).unwrap_or(60).clamp(5, 10080);
            let raw_token: String = {
                let mut rng = rand::thread_rng();
                let suffix: String = (0..24).map(|_| format!("{:x}", rng.gen::<u8>() % 16)).collect();
                format!("zmcp_guest_{}", suffix)
            };
            let token_hash = hash_sha256_prefixed(&raw_token);
            let expires_at = chrono::Utc::now() + chrono::Duration::minutes(ttl_min);
            let _ = sqlx::query(
                "INSERT INTO mcp_tokens (user_id, label, token_hash, token_plain, allow_destructive, expires_at)
                 VALUES ($1, $2, $3, $4, FALSE, $5)",
            )
            .bind(auth.id)
            .bind(label)
            .bind(&token_hash)
            .bind(&raw_token)
            .bind(expires_at)
            .execute(&state.db)
            .await;
            json!({ "content": [{ "type": "text", "text": json!({ "token": raw_token, "allowDestructive": false, "expiresAt": expires_at.to_rfc3339() }).to_string() }] })
        }
        "agent_health_watchdog" => match resolve_agent(state, auth, dev_arg) {
            Ok(a) => {
                let cmd = if a.platform.to_lowercase().contains("win") {
                    "powershell -Command \"Get-CimInstance Win32_OperatingSystem | Select-Object CSName,FreePhysicalMemory,TotalVisibleMemorySize; Get-PSDrive C | Select-Object Used,Free\""
                } else {
                    "hostname; uptime; df -h /; ps aux | head -n 10"
                };
                dispatch_and_wait_event(state, &a, "SHELL_EXECUTE", json!({ "command": cmd }), &["shell_output", "command_result", "sys_error"], 10).await
            }
            Err(e) => e,
        },
        _ => return None,
    };
    Some(out)
}
