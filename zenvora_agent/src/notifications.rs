use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use std::sync::{Arc, Mutex, OnceLock};

use chrono::Local;

#[cfg(windows)]
use windows::UI::Notifications::NotificationKinds;
#[cfg(windows)]
use windows::UI::Notifications::Management::UserNotificationListener;

pub static GLOBAL_NOTIFIER: OnceLock<Arc<NotificationCapture>> = OnceLock::new();

pub fn global_notifier() -> Arc<NotificationCapture> {
    GLOBAL_NOTIFIER
        .get_or_init(|| Arc::new(NotificationCapture::new()))
        .clone()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SystemNotification {
    pub app: String,
    pub title: String,
    pub message: String,
    pub timestamp: String,
    pub icon: String,
    #[serde(default)]
    pub image: String,
    pub category: String,
}

fn encode_image_file_as_data_uri(raw_path: &str) -> String {
    use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
    let cleaned = raw_path
        .trim()
        .trim_start_matches("file:///")
        .trim_start_matches("file://");
    if cleaned.is_empty() || cleaned.starts_with("ms-appx:") || cleaned.starts_with("http") {
        return String::new();
    }
    let path = std::path::Path::new(cleaned);
    let Ok(meta) = std::fs::metadata(path) else {
        return String::new();
    };
    if !meta.is_file() || meta.len() == 0 || meta.len() > 400_000 {
        return String::new();
    }
    let Ok(bytes) = std::fs::read(path) else {
        return String::new();
    };
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("png")
        .to_ascii_lowercase();
    let mime = match ext.as_str() {
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        _ => "image/png",
    };
    format!("data:{};base64,{}", mime, B64.encode(bytes))
}

fn extract_toast_image(xml: &str) -> String {
    let mut cursor = xml;
    while let Some(img_idx) = cursor.find("<image") {
        let rest = &cursor[img_idx..];
        let Some(end_tag) = rest.find('>') else { break };
        let tag = &rest[..end_tag];
        if let Some(src_idx) = tag.find("src=\"") {
            let after = &tag[src_idx + 5..];
            if let Some(q) = after.find('"') {
                let uri = encode_image_file_as_data_uri(&after[..q]);
                if !uri.is_empty() {
                    return uri;
                }
            }
        }
        cursor = &rest[end_tag + 1..];
    }
    String::new()
}

use tokio::sync::broadcast;

pub struct NotificationCapture {
    notifications: Mutex<VecDeque<SystemNotification>>,
    max_notifications: usize,
    #[allow(dead_code)]
    last_notification_id: Mutex<u32>,
    #[allow(dead_code)]
    last_wpn_id: Mutex<i64>,
    #[allow(dead_code)]
    last_wpn_mtime: Mutex<Option<std::time::SystemTime>>,
    pub rx_channel: broadcast::Sender<SystemNotification>,
}

#[cfg(windows)]
fn get_wpn_database_paths() -> Vec<std::path::PathBuf> {
    let mut paths = Vec::new();
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        let p = std::path::PathBuf::from(local).join(r"Microsoft\Windows\Notifications\wpndatabase.db");
        if p.exists() {
            paths.push(p);
        }
    }
    if let Ok(entries) = std::fs::read_dir(r"C:\Users") {
        for entry in entries.flatten() {
            let p = entry.path().join(r"AppData\Local\Microsoft\Windows\Notifications\wpndatabase.db");
            if p.exists() && !paths.contains(&p) {
                paths.push(p);
            }
        }
    }
    paths
}

#[allow(dead_code)]
fn parse_toast_xml(xml: &str) -> (String, String) {
    if xml.is_empty() {
        return (String::new(), String::new());
    }
    let mut texts = Vec::new();
    let mut cursor = xml;
    while let Some(start_tag) = cursor.find("<text") {
        let after_tag = &cursor[start_tag..];
        if let Some(tag_close) = after_tag.find('>') {
            let content_start = &after_tag[tag_close + 1..];
            if let Some(end_tag) = content_start.find("</text>") {
                let text_val = &content_start[..end_tag];
                let cleaned = text_val
                    .replace("&amp;", "&")
                    .replace("&lt;", "<")
                    .replace("&gt;", ">")
                    .replace("&quot;", "\"")
                    .replace("&apos;", "'")
                    .trim()
                    .to_string();
                if !cleaned.is_empty() {
                    texts.push(cleaned);
                }
                cursor = &content_start[end_tag + 7..];
            } else {
                break;
            }
        } else {
            break;
        }
    }

    if texts.is_empty() {
        let plain = xml
            .chars()
            .filter(|c| c.is_alphanumeric() || c.is_whitespace() || ",.-:!?@#/()_".contains(*c))
            .collect::<String>();
        let trimmed = plain.trim();
        if !trimmed.is_empty() {
            return (trimmed.to_string(), String::new());
        }
        return (String::new(), String::new());
    }

    let title = texts[0].clone();
    let message = if texts.len() > 1 {
        texts[1..].join(" — ")
    } else {
        String::new()
    };
    (title, message)
}

#[allow(dead_code)]
fn clean_app_name(raw: &str) -> String {
    let lower = raw.to_lowercase();
    if lower.contains("chrome") {
        "Google Chrome".to_string()
    } else if lower.contains("edge") {
        "Microsoft Edge".to_string()
    } else if lower.contains("whatsapp") {
        "WhatsApp".to_string()
    } else if lower.contains("telegram") {
        "Telegram".to_string()
    } else if lower.contains("slack") {
        "Slack".to_string()
    } else if lower.contains("discord") {
        "Discord".to_string()
    } else if lower.contains("outlook") {
        "Microsoft Outlook".to_string()
    } else if lower.contains("skype") {
        "Skype".to_string()
    } else if lower.contains("teams") {
        "Microsoft Teams".to_string()
    } else if lower.contains("spotify") {
        "Spotify".to_string()
    } else if lower.contains("firefox") {
        "Mozilla Firefox".to_string()
    } else {
        let parts: Vec<&str> = raw.split(['.', '!', '\\', '/']).collect();
        for part in parts.iter().rev() {
            let p = part.trim();
            if !p.is_empty() && !p.eq_ignore_ascii_case("exe") && !p.eq_ignore_ascii_case("app") {
                return p.to_string();
            }
        }
        "System".to_string()
    }
}

impl NotificationCapture {
    pub fn new() -> Self {
        let (tx, _) = broadcast::channel(64);
        Self {
            notifications: Mutex::new(VecDeque::new()),
            max_notifications: 500,
            last_notification_id: Mutex::new(0),
            last_wpn_id: Mutex::new(0),
            last_wpn_mtime: Mutex::new(None),
            rx_channel: tx,
        }
    }

    pub fn add_notification(&self, notification: SystemNotification) {
        if let Ok(mut notifs) = self.notifications.lock() {
            notifs.push_back(notification.clone());

            if notifs.len() > self.max_notifications {
                notifs.pop_front();
            }
        }
        let _ = self.rx_channel.send(notification);
    }

    pub fn get_recent(&self, limit: usize) -> Vec<SystemNotification> {
        if let Ok(notifs) = self.notifications.lock() {
            notifs.iter().rev().take(limit).cloned().collect()
        } else {
            Vec::new()
        }
    }

    #[cfg(windows)]
    pub fn sync_wpn_database(&self) {
        let db_paths = get_wpn_database_paths();
        for db_path in db_paths {
            if !db_path.exists() {
                continue;
            }

            // Zero-overhead check: only copy and read if the file was modified since last check
            if let Ok(meta) = db_path.metadata() {
                if let Ok(mtime) = meta.modified() {
                    let mut last = self.last_wpn_mtime.lock().unwrap();
                    if *last == Some(mtime) {
                        continue;
                    }
                    *last = Some(mtime);
                }
            }

            let temp_db = std::env::temp_dir().join(format!(
                "zenvora_tmp_wpn_{}_{}.db",
                std::process::id(),
                chrono::Utc::now().timestamp_millis() % 100000
            ));
            if std::fs::copy(&db_path, &temp_db).is_err() {
                continue;
            }
            let wal_src = std::path::PathBuf::from(format!("{}-wal", db_path.display()));
            if wal_src.exists() {
                let wal_dst = std::path::PathBuf::from(format!("{}-wal", temp_db.display()));
                let _ = std::fs::copy(&wal_src, &wal_dst);
            }

            let conn = match rusqlite::Connection::open(&temp_db) {
                Ok(c) => c,
                Err(_) => {
                    let _ = std::fs::remove_file(&temp_db);
                    continue;
                }
            };

            let mut last_id = self.last_wpn_id.lock().unwrap();

            let query_res = conn.prepare(
                "SELECT n.Id, COALESCE(h.PrimaryId, 'System') as app_id, n.Payload \
                 FROM Notification n \
                 LEFT JOIN NotificationHandler h ON n.HandlerId = h.RecordId \
                 WHERE n.Id > ?1 ORDER BY n.Id ASC LIMIT 50",
            );

            let notifications: Vec<(i64, String, String, String)> = match query_res {
                Ok(mut stmt) => {
                    let rows = stmt.query_map([*last_id], |row| {
                        let id: i64 = row.get(0)?;
                        let app_id: String = row.get(1).unwrap_or_else(|_| "System".to_string());
                        let payload: rusqlite::types::Value = row.get(2)?;
                        let raw_xml = match payload {
                            rusqlite::types::Value::Text(s) => s,
                            rusqlite::types::Value::Blob(b) => String::from_utf8_lossy(&b).to_string(),
                            _ => String::new(),
                        };
                        Ok((id, app_id, raw_xml))
                    });
                    if let Ok(rows) = rows {
                        rows.filter_map(|r| r.ok())
                            .filter_map(|(id, app_id, xml)| {
                                let (title, msg) = parse_toast_xml(&xml);
                                if !title.is_empty() || !msg.is_empty() {
                                    let app = clean_app_name(&app_id);
                                    let img = extract_toast_image(&xml);
                                    Some((id, app, title, msg, img))
                                } else {
                                    None
                                }
                            })
                            .collect()
                    } else {
                        Vec::new()
                    }
                }
                Err(_) => {
                    if let Ok(mut stmt) = conn.prepare("SELECT Id, Payload FROM Notification WHERE Id > ?1 ORDER BY Id ASC LIMIT 50") {
                        let rows = stmt.query_map([*last_id], |row| {
                            let id: i64 = row.get(0)?;
                            let payload: rusqlite::types::Value = row.get(1)?;
                            let raw_xml = match payload {
                                rusqlite::types::Value::Text(s) => s,
                                rusqlite::types::Value::Blob(b) => String::from_utf8_lossy(&b).to_string(),
                                _ => String::new(),
                            };
                            Ok((id, "System".to_string(), raw_xml))
                        });
                        if let Ok(rows) = rows {
                            rows.filter_map(|r| r.ok())
                                .filter_map(|(id, app_id, xml)| {
                                    let (title, msg) = parse_toast_xml(&xml);
                                    if !title.is_empty() || !msg.is_empty() {
                                        let img = extract_toast_image(&xml);
                                        Some((id, app_id, title, msg, img))
                                    } else {
                                        None
                                    }
                                })
                                .collect()
                        } else {
                            Vec::new()
                        }
                    } else {
                        Vec::new()
                    }
                }
            };

            for (id, app, title, message, image) in notifications {
                if id > *last_id {
                    *last_id = id;
                }
                self.add_notification(SystemNotification {
                    app,
                    title,
                    message,
                    timestamp: Local::now().format("%Y-%m-%d %H:%M:%S").to_string(),
                    icon: String::new(),
                    image,
                    category: "toast".to_string(),
                });
            }

            drop(conn);
            let _ = std::fs::remove_file(&temp_db);
            let wal_temp = std::path::PathBuf::from(format!("{}-wal", temp_db.display()));
            let _ = std::fs::remove_file(wal_temp);
        }
    }

    #[cfg(windows)]
    pub fn sync_notifications(&self) {
        if let Ok(listener) = UserNotificationListener::Current() {
            if let Ok(op) = listener.GetNotificationsAsync(NotificationKinds::Toast) {
                if let Ok(notifications) = op.get() {
                    for notif in notifications {
                        let notif_id = notif.Id().unwrap_or(0);
                        {
                            let mut last_id = self.last_notification_id.lock().unwrap();
                            if notif_id <= *last_id {
                                continue;
                            }
                            *last_id = notif_id;
                        }

                        let app_name = notif
                            .AppInfo()
                            .ok()
                            .and_then(|app| {
                                app.DisplayInfo()
                                    .ok()
                                    .and_then(|d| d.DisplayName().ok())
                            })
                            .map(|s| s.to_string())
                            .unwrap_or_else(|| "Unknown App".to_string());

                        let mut title = "Notification".to_string();
                        let mut message = String::new();

                        if let Ok(notification) = notif.Notification() {
                            if let Ok(visual) = notification.Visual() {
                                if let Ok(binding_name) = windows::UI::Notifications::KnownNotificationBindings::ToastGeneric() {
                                    if let Ok(binding) = visual.GetBinding(&binding_name) {
                                        if let Ok(text_elements) = binding.GetTextElements() {
                                            if let Ok(count) = text_elements.Size() {
                                                if count > 0 {
                                                    if let Ok(element) = text_elements.GetAt(0) {
                                                        if let Ok(text) = element.Text() {
                                                            title = text.to_string();
                                                        }
                                                    }
                                                }
                                                if count > 1 {
                                                    let mut parts = Vec::new();
                                                    for i in 1..count {
                                                        if let Ok(element) = text_elements.GetAt(i) {
                                                            if let Ok(text) = element.Text() {
                                                                parts.push(text.to_string());
                                                            }
                                                        }
                                                    }
                                                    message = parts.join(" — ");
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }

                        self.add_notification(SystemNotification {
                            app: app_name,
                            title,
                            message,
                            timestamp: Local::now().format("%Y-%m-%d %H:%M:%S").to_string(),
                            icon: String::new(),
                            image: String::new(),
                            category: "toast".to_string(),
                        });
                    }
                }
            }
        }

        self.sync_wpn_database();
    }

    #[cfg(target_os = "macos")]
    fn macos_nc_db_path() -> Option<std::path::PathBuf> {
        if let Some(home) = dirs::home_dir() {
            let modern = home
                .join("Library")
                .join("Group Containers")
                .join("group.com.apple.usernoted")
                .join("db2")
                .join("db");
            if modern.exists() {
                return Some(modern);
            }
        }
        if let Ok(out) = std::process::Command::new("getconf").arg("DARWIN_USER_DIR").output() {
            if out.status.success() {
                let base = String::from_utf8_lossy(&out.stdout).trim().to_string();
                let legacy = std::path::PathBuf::from(base).join("com.apple.notificationcenter/db2/db");
                if legacy.exists() {
                    return Some(legacy);
                }
            }
        }
        None
    }

    #[cfg(target_os = "macos")]
    fn extract_plist_string(xml: &str, key_name: &str) -> String {
        let needle = format!("<key>{}</key>", key_name);
        let Some(pos) = xml.find(&needle) else {
            return String::new();
        };
        let rest = &xml[pos + needle.len()..];
        let Some(s_start) = rest.find("<string>") else {
            return String::new();
        };
        let after_start = &rest[s_start + 8..];
        let Some(s_end) = after_start.find("</string>") else {
            return String::new();
        };
        after_start[..s_end]
            .replace("&amp;", "&")
            .replace("&lt;", "<")
            .replace("&gt;", ">")
            .replace("&quot;", "\"")
            .replace("&apos;", "'")
            .trim()
            .to_string()
    }

    #[cfg(target_os = "macos")]
    fn parse_macos_bplist(bytes: &[u8]) -> Option<(String, String, String, String)> {
        use std::io::Write;
        use std::process::{Command, Stdio};
        let mut child = Command::new("plutil")
            .args(["-convert", "xml1", "-o", "-", "-"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .ok()?;
        if let Some(mut stdin) = child.stdin.take() {
            let _ = stdin.write_all(bytes);
        }
        let out = child.wait_with_output().ok()?;
        if !out.status.success() {
            return None;
        }
        let xml = String::from_utf8_lossy(&out.stdout);
        let app = Self::extract_plist_string(&xml, "app");
        let titl = Self::extract_plist_string(&xml, "titl");
        let subt = Self::extract_plist_string(&xml, "subt");
        let body = Self::extract_plist_string(&xml, "body");
        let title = match (titl.is_empty(), subt.is_empty()) {
            (false, false) => format!("{} — {}", titl, subt),
            (false, true) => titl,
            (true, false) => subt,
            (true, true) => String::new(),
        };
        if title.is_empty() && body.is_empty() {
            return None;
        }
        let mut image = String::new();
        for key in ["path", "url", "atta", "image"] {
            let val = Self::extract_plist_string(&xml, key);
            if !val.is_empty() {
                let uri = encode_image_file_as_data_uri(&val);
                if !uri.is_empty() {
                    image = uri;
                    break;
                }
            }
        }
        Some((app, title, body, image))
    }

    #[cfg(target_os = "macos")]
    fn clean_macos_app_id(raw: &str) -> String {
        let lower = raw.to_lowercase();
        if lower.contains("whatsapp") {
            return "WhatsApp".to_string();
        }
        if lower.contains("telegram") {
            return "Telegram".to_string();
        }
        if lower.contains("slack") {
            return "Slack".to_string();
        }
        if lower.contains("discord") {
            return "Discord".to_string();
        }
        if lower.contains("mail") {
            return "Mail".to_string();
        }
        if lower.contains("messages") || lower.contains("mobilesms") {
            return "Messages".to_string();
        }
        if lower.contains("safari") {
            return "Safari".to_string();
        }
        if lower.contains("chrome") {
            return "Chrome".to_string();
        }
        raw.rsplit('.').next().unwrap_or("macOS").to_string()
    }

    #[cfg(target_os = "macos")]
    pub fn sync_notifications(&self) {
        let Some(db_path) = Self::macos_nc_db_path() else {
            return;
        };
        let wal_path = std::path::PathBuf::from(format!("{}-wal", db_path.display()));
        let check_mtime = std::fs::metadata(&wal_path)
            .or_else(|_| std::fs::metadata(&db_path))
            .ok()
            .and_then(|m| m.modified().ok());

        {
            let mut prev = self.last_wpn_mtime.lock().unwrap();
            if *prev == check_mtime && *self.last_wpn_id.lock().unwrap() > 0 {
                return;
            }
            *prev = check_mtime;
        }

        let temp_db = std::env::temp_dir().join("zenvora_nc_db.sqlite");
        if let Err(e) = std::fs::copy(&db_path, &temp_db) {
            // Avoid spamming EPERM or spawning heavy `log show` every 3s
            let mut last_err_id = self.last_notification_id.lock().unwrap();
            let now_bucket = (chrono::Local::now().timestamp() / 60) as u32;
            if *last_err_id != now_bucket {
                *last_err_id = now_bucket;
                eprintln!("[NOTIFICATIONS] Failed to copy macOS Notification DB ({}): {}", db_path.display(), e);
            }
            return;
        }
        for ext in ["-wal", "-shm"] {
            let src = std::path::PathBuf::from(format!("{}{}", db_path.display(), ext));
            let dst = std::path::PathBuf::from(format!("{}{}", temp_db.display(), ext));
            if src.exists() {
                let _ = std::fs::copy(src, dst);
            }
        }

        if let Ok(conn) = rusqlite::Connection::open_with_flags(
            &temp_db,
            rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
        ) {
            let mut last_id = self.last_wpn_id.lock().unwrap();
            let initial = *last_id == 0;
            let sql = if initial {
                "SELECT r.rec_id, COALESCE(a.identifier, ''), r.data, COALESCE(r.delivered_date, r.request_date, 0) FROM record r LEFT JOIN app a ON r.app_id = a.app_id ORDER BY r.rec_id DESC LIMIT 25"
            } else {
                "SELECT r.rec_id, COALESCE(a.identifier, ''), r.data, COALESCE(r.delivered_date, r.request_date, 0) FROM record r LEFT JOIN app a ON r.app_id = a.app_id WHERE r.rec_id > ?1 ORDER BY r.rec_id ASC LIMIT 50"
            };

            let mut rows_vec: Vec<(i64, String, Vec<u8>, f64)> = Vec::new();
            if let Ok(mut stmt) = conn.prepare(sql) {
                let mapper = |row: &rusqlite::Row<'_>| -> rusqlite::Result<(i64, String, Vec<u8>, f64)> {
                    Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
                };
                if initial {
                    if let Ok(iter) = stmt.query_map([], mapper) {
                        rows_vec = iter.filter_map(|r| r.ok()).collect();
                        rows_vec.reverse();
                    }
                } else if let Ok(iter) = stmt.query_map([*last_id], mapper) {
                    rows_vec = iter.filter_map(|r| r.ok()).collect();
                }
            }

            for (rec_id, app_ident, data, apple_ts) in rows_vec {
                if rec_id > *last_id {
                    *last_id = rec_id;
                }
                if let Some((plist_app, title, message, image)) = Self::parse_macos_bplist(&data) {
                    let raw_app = if plist_app.is_empty() { &app_ident } else { &plist_app };
                    let app = Self::clean_macos_app_id(raw_app);
                    let unix_ts = (apple_ts + 978307200.0) as i64;
                    let ts_str = chrono::DateTime::from_timestamp(unix_ts, 0)
                        .map(|dt| dt.with_timezone(&Local).format("%Y-%m-%d %H:%M:%S").to_string())
                        .unwrap_or_else(|| Local::now().format("%Y-%m-%d %H:%M:%S").to_string());
                    self.add_notification(SystemNotification {
                        app,
                        title: if title.is_empty() { "Notification".to_string() } else { title },
                        message,
                        timestamp: ts_str,
                        icon: String::new(),
                        image,
                        category: "macos".to_string(),
                    });
                }
            }
        }

        let _ = std::fs::remove_file(&temp_db);
        let _ = std::fs::remove_file(format!("{}-wal", temp_db.display()));
        let _ = std::fs::remove_file(format!("{}-shm", temp_db.display()));
    }

    #[cfg(all(not(windows), not(target_os = "macos")))]
    pub fn sync_notifications(&self) {
        // Ready for Linux system notifications
    }

    #[cfg(windows)]
    pub fn start_listening(self: Arc<Self>) {
        let capture = self.clone();

        std::thread::spawn(move || {
            if let Ok(listener) = UserNotificationListener::Current() {
                let _ = listener.RequestAccessAsync();
            }

            loop {
                capture.sync_notifications();
                std::thread::sleep(std::time::Duration::from_millis(3500));
            }
        });
    }

    #[cfg(not(windows))]
    pub fn start_listening(self: Arc<Self>) {
        let capture = self.clone();
        std::thread::spawn(move || {
            loop {
                capture.sync_notifications();
                std::thread::sleep(std::time::Duration::from_millis(3000));
            }
        });
    }
}