use serde_json::{json, Value};
use uuid::Uuid;

use crate::{state::AppState, ws::fanout};

fn str_field<'a>(pkt: &'a Value, keys: &[&str]) -> String {
    let meta = pkt.get("metadata");
    for k in keys {
        if let Some(m) = meta.and_then(|v| v.get(*k)).and_then(|v| v.as_str()) {
            let t = m.trim();
            if !t.is_empty() {
                return t.to_string();
            }
        }
        if let Some(p) = pkt.get(*k).and_then(|v| v.as_str()) {
            let t = p.trim();
            if !t.is_empty() {
                return t.to_string();
            }
        }
    }
    String::new()
}

fn clean_app_name(raw: &str) -> String {
    let base = raw
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(raw)
        .trim();
    base.strip_suffix(".app")
        .or_else(|| base.strip_suffix(".exe"))
        .or_else(|| base.strip_suffix(".EXE"))
        .unwrap_or(base)
        .trim()
        .to_string()
}

pub fn handle_agent_activity_and_history(
    state: &AppState,
    uid: Uuid,
    device_id: &str,
    msg_type: &str,
    pkt: &Value,
) {
    let action_str = pkt.get("action").and_then(|v| v.as_str()).unwrap_or("");

    if msg_type == "event" && action_str == "SYSTEM_NOTIFICATION" {
        let pl = pkt.get("payload").unwrap_or(pkt);
        let pick = |keys: &[&str]| -> String {
            for k in keys {
                if let Some(s) = pl.get(*k).and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty()) {
                    return s.trim().to_string();
                }
                if let Some(s) = pkt.get(*k).and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty()) {
                    return s.trim().to_string();
                }
            }
            String::new()
        };

        let title = pick(&["title"]);
        let body = pick(&["body", "message", "text"]);
        let app = pick(&["appName", "app"]);
        let pkg = pick(&["packageName", "package", "app"]);
        let img = pick(&["imageUrl", "image", "icon"]);
        let cat = {
            let c = pick(&["category"]);
            if c.is_empty() { "system".to_string() } else { c }
        };

        let live_notif = json!({
            "deviceId": device_id,
            "packageName": pkg,
            "appName": app,
            "title": title,
            "body": body,
            "imageUrl": if img.is_empty() { Value::Null } else { Value::String(img.clone()) },
            "category": cat,
            "isRead": false,
            "recordedAt": chrono::Utc::now().to_rfc3339(),
        });
        fanout::broadcast_to_user_dashboards(
            state,
            uid,
            axum::extract::ws::Message::Text(
                json!({
                    "type": "notification_telemetry",
                    "deviceId": device_id,
                    "notification": live_notif,
                })
                .to_string(),
            ),
        );

        let db = state.db.clone();
        let dev_owned = device_id.to_string();
        let p_clone = pkt.clone();
        let img_opt = if img.is_empty() { None } else { Some(img) };
        tokio::spawn(async move {
            let _ = sqlx::query(
                "INSERT INTO notifications (user_id, device_id, package_name, app_name, title, body, image_url, category, raw_payload)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)",
            )
            .bind(uid)
            .bind(dev_owned)
            .bind(pkg)
            .bind(app)
            .bind(title)
            .bind(body)
            .bind(img_opt)
            .bind(cat)
            .bind(p_clone)
            .execute(&db)
            .await;
        });
        return;
    }

    let cmd_str = pkt
        .get("command")
        .or_else(|| pkt.get("action"))
        .and_then(|v| v.as_str())
        .unwrap_or("");
    if msg_type == "history_telemetry"
        || cmd_str == "SEARCH_BROWSER_HISTORY"
        || cmd_str == "FETCH_BROWSER_HISTORY"
        || cmd_str == "FETCH_APP_HISTORY"
        || cmd_str == "FETCH_CALL_LOGS"
        || cmd_str == "FETCH_SMS_MESSAGES"
        || cmd_str == "FETCH_CONTACTS"
    {
        let entries = pkt
            .get("data")
            .and_then(|v| v.as_array())
            .or_else(|| pkt.get("entries").and_then(|v| v.as_array()))
            .cloned()
            .unwrap_or_default();

        if !entries.is_empty() {
            // 0ms push to all connected dashboards (Next.js + Flutter)
            let forward_cmd = if cmd_str.is_empty() { "FETCH_BROWSER_HISTORY" } else { cmd_str };
            let live_pkt = json!({
                "type": "history_telemetry",
                "command": forward_cmd,
                "incremental": pkt.get("incremental").and_then(|v| v.as_bool()).unwrap_or(true),
                "deviceId": device_id,
                "data": entries,
            });
            fanout::broadcast_to_user_dashboards(
                state,
                uid,
                axum::extract::ws::Message::Text(live_pkt.to_string()),
            );
        }

        if cmd_str == "FETCH_CALL_LOGS" && !entries.is_empty() {
            let db = state.db.clone();
            let dev_owned = device_id.to_string();
            tokio::spawn(async move {
                for entry in entries.into_iter().take(200) {
                    let number = entry.get("number").or_else(|| entry.get("phoneNumber")).and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
                    let name = entry.get("contactName").or_else(|| entry.get("name")).and_then(|v| v.as_str()).map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
                    let call_type = entry.get("callType").or_else(|| entry.get("type")).and_then(|v| v.as_str()).unwrap_or("call").to_string();
                    if number.is_empty() && name.is_none() { continue; }
                    let ts_ms = entry.get("timestamp").or_else(|| entry.get("date")).and_then(|v| v.as_i64());
                    let recorded_at = ts_ms
                        .and_then(|ms| chrono::DateTime::from_timestamp_millis(if ms > 9_999_999_999 { ms } else { ms * 1000 }))
                        .unwrap_or_else(chrono::Utc::now);
                    let title = name.clone().unwrap_or_else(|| number.clone());
                    let exists = sqlx::query_scalar::<_, i64>(
                        "SELECT id FROM device_activity_logs WHERE device_id = $1 AND event_type = 'call' AND title = $2 AND recorded_at = $3 LIMIT 1",
                    )
                    .bind(&dev_owned)
                    .bind(&title)
                    .bind(recorded_at)
                    .fetch_optional(&db)
                    .await
                    .ok()
                    .flatten();
                    if exists.is_none() {
                        let _ = sqlx::query(
                            "INSERT INTO device_activity_logs (user_id, device_id, event_type, app_name, title, payload, recorded_at)
                             VALUES ($1, $2, 'call', $3, $4, $5, $6)",
                        )
                        .bind(uid)
                        .bind(&dev_owned)
                        .bind(&call_type)
                        .bind(&title)
                        .bind(json!({ "liveLog": { "number": number, "contactName": name, "callType": call_type, "duration": entry.get("duration") }, "entry": entry }))
                        .bind(recorded_at)
                        .execute(&db)
                        .await;
                    }
                }
            });
            return;
        }

        if cmd_str == "FETCH_SMS_MESSAGES" && !entries.is_empty() {
            let db = state.db.clone();
            let dev_owned = device_id.to_string();
            tokio::spawn(async move {
                for entry in entries.into_iter().take(200) {
                    let sender = entry.get("contactName").or_else(|| entry.get("sender")).or_else(|| entry.get("address")).and_then(|v| v.as_str()).unwrap_or("Message").trim().to_string();
                    let body = entry.get("body").or_else(|| entry.get("message")).and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
                    if body.is_empty() { continue; }
                    let ts_ms = entry.get("timestamp").or_else(|| entry.get("date")).and_then(|v| v.as_i64());
                    let recorded_at = ts_ms
                        .and_then(|ms| chrono::DateTime::from_timestamp_millis(if ms > 9_999_999_999 { ms } else { ms * 1000 }))
                        .unwrap_or_else(chrono::Utc::now);
                    let exists = sqlx::query_scalar::<_, i64>(
                        "SELECT id FROM device_activity_logs WHERE device_id = $1 AND event_type = 'sms' AND title = $2 AND recorded_at = $3 LIMIT 1",
                    )
                    .bind(&dev_owned)
                    .bind(&sender)
                    .bind(recorded_at)
                    .fetch_optional(&db)
                    .await
                    .ok()
                    .flatten();
                    if exists.is_none() {
                        let _ = sqlx::query(
                            "INSERT INTO device_activity_logs (user_id, device_id, event_type, app_name, title, payload, recorded_at)
                             VALUES ($1, $2, 'sms', 'SMS', $3, $4, $5)",
                        )
                        .bind(uid)
                        .bind(&dev_owned)
                        .bind(&sender)
                        .bind(json!({ "liveLog": { "sender": sender, "body": body, "details": body }, "entry": entry }))
                        .bind(recorded_at)
                        .execute(&db)
                        .await;
                    }
                }
            });
            return;
        }

        if cmd_str == "FETCH_CONTACTS" && !entries.is_empty() {
            let db = state.db.clone();
            let dev_owned = device_id.to_string();
            tokio::spawn(async move {
                for entry in entries.into_iter().take(300) {
                    let name = entry.get("name").or_else(|| entry.get("displayName")).and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
                    let phone = entry.get("phone").or_else(|| entry.get("number")).or_else(|| entry.get("phoneNumber")).and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
                    if name.is_empty() && phone.is_empty() { continue; }
                    let title = if !name.is_empty() { name.clone() } else { phone.clone() };
                    let exists = sqlx::query_scalar::<_, i64>(
                        "SELECT id FROM device_activity_logs WHERE device_id = $1 AND event_type = 'contact' AND title = $2 LIMIT 1",
                    )
                    .bind(&dev_owned)
                    .bind(&title)
                    .fetch_optional(&db)
                    .await
                    .ok()
                    .flatten();
                    if exists.is_none() {
                        let _ = sqlx::query(
                            "INSERT INTO device_activity_logs (user_id, device_id, event_type, app_name, title, payload)
                             VALUES ($1, $2, 'contact', 'Contacts', $3, $4)",
                        )
                        .bind(uid)
                        .bind(&dev_owned)
                        .bind(&title)
                        .bind(json!({ "liveLog": { "name": title, "phone": phone, "details": phone }, "entry": entry }))
                        .execute(&db)
                        .await;
                    }
                }
            });
            return;
        }

        if cmd_str != "FETCH_APP_HISTORY" {
            if !entries.is_empty() {
                let db = state.db.clone();
                let dev_owned = device_id.to_string();
                tokio::spawn(async move {
                    for entry in entries.into_iter().take(500) {
                        let url = entry
                            .get("url")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .trim()
                            .to_string();
                        if url.is_empty() {
                            continue;
                        }
                        let title = entry
                            .get("title")
                            .and_then(|v| v.as_str())
                            .map(|s| s.trim().to_string())
                            .filter(|s| !s.is_empty());
                        let browser = entry
                            .get("browser")
                            .and_then(|v| v.as_str())
                            .map(|s| s.trim().to_string())
                            .filter(|s| !s.is_empty())
                            .unwrap_or_else(|| "Browser".to_string());
                        let visit_raw = entry
                            .get("visitTime")
                            .or_else(|| entry.get("visit_time"))
                            .and_then(|v| v.as_str())
                            .unwrap_or("");
                        let recorded_at = chrono::DateTime::parse_from_rfc3339(visit_raw)
                            .map(|dt| dt.with_timezone(&chrono::Utc))
                            .unwrap_or_else(|_| chrono::Utc::now());

                        let exists = sqlx::query_scalar::<_, i64>(
                            "SELECT id FROM device_activity_logs
                             WHERE device_id = $1 AND url = $2 AND event_type = 'browser'
                             LIMIT 1",
                        )
                        .bind(&dev_owned)
                        .bind(&url)
                        .fetch_optional(&db)
                        .await
                        .ok()
                        .flatten();

                        if let Some(existing_id) = exists {
                            let _ = sqlx::query(
                                "UPDATE device_activity_logs
                                 SET title = COALESCE($2, title),
                                     app_name = COALESCE($3, app_name),
                                     recorded_at = GREATEST(recorded_at, $4)
                                 WHERE id = $1",
                            )
                            .bind(existing_id)
                            .bind(&title)
                            .bind(&browser)
                            .bind(recorded_at)
                            .execute(&db)
                            .await;
                        } else {
                            let _ = sqlx::query(
                                "INSERT INTO device_activity_logs (user_id, device_id, event_type, app_name, title, url, payload, recorded_at)
                                 VALUES ($1, $2, 'browser', $3, $4, $5, $6, $7)",
                            )
                            .bind(uid)
                            .bind(&dev_owned)
                            .bind(&browser)
                            .bind(&title)
                            .bind(&url)
                            .bind(json!({ "metadata": { "browser": browser, "url": url }, "entry": entry }))
                            .bind(recorded_at)
                            .execute(&db)
                            .await;
                        }
                    }
                });
            }
        }
        return;
    }

    if msg_type != "activity_log" {
        return;
    }

    let action = {
        let a = str_field(pkt, &["action", "eventType"]);
        if a.is_empty() { "unknown".to_string() } else { a }
    };
    let details = str_field(pkt, &["details", "description"]);
    let mut window_title = str_field(pkt, &["windowTitle", "window_title", "title"]);
    let mut process_name = str_field(pkt, &["process", "processName", "process_name"]);
    let mut app_name = str_field(pkt, &["app", "appName", "app_name"]);
    let mut executable_path = str_field(pkt, &["executablePath", "executable_path", "path"]);

    if action == "window_changed" {
        if window_title.is_empty() && !details.is_empty() {
            window_title = details.clone();
        }
        if app_name.is_empty() && !process_name.is_empty() {
            app_name = clean_app_name(&process_name);
        }
        if app_name.is_empty() && !window_title.is_empty() {
            app_name = window_title
                .split(&['—', '-', '|'][..])
                .next()
                .unwrap_or("")
                .trim()
                .to_string();
        }
    } else if action == "app_opened" || action == "app_closed" || action == "app_session" || action == "app_open" {
        if process_name.is_empty() && !details.is_empty() {
            process_name = details.clone();
        }
        if app_name.is_empty() {
            let raw = if !process_name.is_empty() { &process_name } else { &details };
            app_name = clean_app_name(raw);
        }
        if executable_path.is_empty() {
            executable_path = if !process_name.is_empty() {
                process_name.clone()
            } else {
                details.clone()
            };
        }
    }

    let created_at = pkt
        .get("createdAt")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(String::from)
        .unwrap_or_else(|| chrono::Utc::now().to_rfc3339());

    let category = {
        let c = str_field(pkt, &["category"]);
        if c.is_empty() { "system".to_string() } else { c }
    };
    let status = {
        let s = str_field(pkt, &["status"]);
        if s.is_empty() { "success".to_string() } else { s }
    };
    let device_label = str_field(pkt, &["device"]);
    let metadata = pkt.get("metadata").cloned().unwrap_or_else(|| json!({}));
    let live_id = format!("live-{}", Uuid::new_v4().simple());

    let live_log = json!({
        "_id": live_id,
        "action": action,
        "category": category,
        "device": device_label,
        "details": details,
        "status": status,
        "metadata": metadata,
        "appName": app_name,
        "processName": process_name,
        "windowTitle": window_title,
        "executablePath": if executable_path.is_empty() { process_name.clone() } else { executable_path.clone() },
        "createdAt": created_at,
    });

    let is_session_tick = matches!(action.as_str(), "app_session" | "browser_session");

    // 0ms push to all owner dashboards (skip 10s background session heartbeat ticks)
    if !is_session_tick {
        let telemetry_pkt = json!({
            "type": "activity_telemetry",
            "deviceId": device_id,
            "log": live_log,
        });
        fanout::broadcast_to_user_dashboards(
            state,
            uid,
            axum::extract::ws::Message::Text(telemetry_pkt.to_string()),
        );
    }

    // Only push live app delta when an app is actually opened (not on 10s session ticks or window_changed)
    let is_app_opened = matches!(action.as_str(), "app_opened" | "app_open");

    if is_app_opened && (!app_name.is_empty() || !process_name.is_empty()) {
        let resolved_app = if !app_name.is_empty() {
            app_name.clone()
        } else {
            clean_app_name(&process_name)
        };
        let app_delta = json!({
            "type": "history_telemetry",
            "command": "FETCH_APP_HISTORY",
            "incremental": true,
            "deviceId": device_id,
            "data": [{
                "_id": format!("app-{}", Uuid::new_v4().simple()),
                "appName": resolved_app,
                "lastOpened": created_at,
                "appType": "app",
                "executablePath": executable_path,
            }]
        });
        fanout::broadcast_to_user_dashboards(
            state,
            uid,
            axum::extract::ws::Message::Text(app_delta.to_string()),
        );
    }

    let raw_url = str_field(pkt, &["url"]);
    let url_val = if !raw_url.is_empty() {
        raw_url
    } else if details.starts_with("http://") || details.starts_with("https://") {
        details.clone()
    } else {
        String::new()
    };
    let is_browser_event = matches!(
        action.as_str(),
        "website" | "search" | "browser"
    ) || (!is_session_tick && !url_val.is_empty());

    if is_browser_event && !url_val.is_empty() {
        let browser_name = {
            let b = str_field(pkt, &["browser"]);
            if b.is_empty() {
                if !app_name.is_empty() { app_name.clone() } else { "Browser".to_string() }
            } else {
                b
            }
        };
        let page_title = if !window_title.is_empty() {
            window_title.clone()
        } else {
            url_val.clone()
        };
        let browser_delta = json!({
            "type": "history_telemetry",
            "command": "FETCH_BROWSER_HISTORY",
            "incremental": true,
            "deviceId": device_id,
            "data": [{
                "_id": format!("br-{}", Uuid::new_v4().simple()),
                "browser": browser_name,
                "url": url_val,
                "title": page_title,
                "visitTime": created_at,
                "visitCount": 1,
            }]
        });
        fanout::broadcast_to_user_dashboards(
            state,
            uid,
            axum::extract::ws::Message::Text(browser_delta.to_string()),
        );
    }

    // Async DB persist (never blocks WS fanout)
    let db = state.db.clone();
    let dev_owned = device_id.to_string();
    let mut p_clone = pkt.clone();
    if let Some(obj) = p_clone.as_object_mut() {
        obj.insert("liveLog".to_string(), live_log);
    }
    let db_event_type = if is_browser_event && !url_val.is_empty() {
        "browser".to_string()
    } else {
        action.clone()
    };
    let db_app = if !app_name.is_empty() {
        Some(app_name)
    } else if !process_name.is_empty() {
        Some(process_name)
    } else {
        None
    };
    let db_pkg = if !executable_path.is_empty() {
        Some(executable_path)
    } else {
        None
    };
    let db_title = if !window_title.is_empty() {
        Some(window_title)
    } else if !details.is_empty() {
        Some(details)
    } else {
        None
    };
    let db_url = if !url_val.is_empty() { Some(url_val) } else { None };

    tokio::spawn(async move {
        let _ = sqlx::query(
            "INSERT INTO device_activity_logs (user_id, device_id, event_type, app_name, package_name, title, url, payload)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
        )
        .bind(uid)
        .bind(dev_owned)
        .bind(db_event_type)
        .bind(db_app)
        .bind(db_pkg)
        .bind(db_title)
        .bind(db_url)
        .bind(p_clone)
        .execute(&db)
        .await;
    });
}
