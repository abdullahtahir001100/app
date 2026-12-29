use axum::{
    extract::{Query, State},
    http::StatusCode,
    response::IntoResponse,
    routing::get,
    Json, Router,
};
use serde::Deserialize;
use serde_json::{json, Value};
use uuid::Uuid;

use crate::{auth::AuthUser, state::AppState};

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/activity", get(get_activity).post(post_activity))
        .route("/browser-history", get(get_browser_history).post(post_browser_history))
        .route("/app-history", get(get_app_history).post(post_app_history))
        .route("/activity-stats", get(activity_stats))
        .route("/browser-stats", get(browser_stats))
        .route("/top-domains", get(top_domains))
        .route("/top-apps", get(top_apps))
        .route("/call-logs", get(get_call_logs))
        .route("/sms", get(get_sms))
        .route("/contacts", get(get_contacts))
        .route("/usage", get(get_usage))
        .route("/usage/detail", get(get_usage_detail))
}

#[derive(Deserialize)]
struct LogQuery {
    #[serde(rename = "deviceId")]
    device_id: Option<String>,
    limit: Option<i64>,
    #[serde(rename = "eventType")]
    event_type: Option<String>,
    #[serde(rename = "appName")]
    app_name: Option<String>,
    search: Option<String>,
    order: Option<String>,
}

#[derive(Deserialize)]
struct PostLogReq {
    #[serde(rename = "deviceId")]
    device_id: String,
    #[serde(rename = "eventType")]
    event_type: Option<String>,
    #[serde(rename = "appName")]
    app_name: Option<String>,
    #[serde(rename = "packageName")]
    package_name: Option<String>,
    title: Option<String>,
    url: Option<String>,
    payload: Option<Value>,
}

async fn query_logs(
    state: &AppState,
    auth: &AuthUser,
    q: &LogQuery,
    forced_type: Option<&str>,
) -> Result<Vec<Value>, sqlx::Error> {
    let see_all = auth.role == "admin" && auth.admin_unlocked;
    let limit = q.limit.unwrap_or(100).clamp(1, 500);
    let device_filter = q.device_id.as_deref().filter(|s| !s.trim().is_empty());
    let type_filter = forced_type.or_else(|| q.event_type.as_deref().filter(|s| !s.trim().is_empty()));

    let rows = sqlx::query_as::<_, (i64, Option<Uuid>, String, String, Option<String>, Option<String>, Option<String>, Option<String>, Value, chrono::DateTime<chrono::Utc>)>(
        "SELECT id, user_id, device_id, event_type, app_name, package_name, title, url, payload, recorded_at
         FROM device_activity_logs
         WHERE ($1 OR user_id = $2)
           AND ($3::text IS NULL OR device_id = $3)
           AND ($4::text IS NULL OR event_type = $4)
           AND ($4::text IS NOT NULL OR event_type NOT IN ('app_session', 'browser_session', 'call', 'sms', 'contact'))
         ORDER BY recorded_at DESC
         LIMIT $5",
    )
    .bind(see_all)
    .bind(auth.id)
    .bind(device_filter)
    .bind(type_filter)
    .bind(limit)
    .fetch_all(&state.db)
    .await?;

    Ok(rows
        .into_iter()
        .map(
            |(id, user_id, device_id, event_type, app_name, package_name, title, url, payload, recorded_at)| {
                let live = payload.get("liveLog");
                let l_str = |k: &str| -> Option<String> {
                    live.and_then(|v| v.get(k))
                        .and_then(|v| v.as_str())
                        .filter(|s| !s.is_empty())
                        .map(String::from)
                };
                let action = l_str("action").unwrap_or_else(|| event_type.clone());
                let app_out = l_str("appName").or_else(|| app_name.clone());
                let win_out = l_str("windowTitle").or_else(|| title.clone());
                let proc_out = l_str("processName");
                let exec_out = l_str("executablePath").or_else(|| package_name.clone());
                let details_out = l_str("details")
                    .or_else(|| url.clone())
                    .or_else(|| win_out.clone())
                    .unwrap_or_default();
                let entry = payload.get("entry");
                let e_str = |k: &str| -> Option<String> {
                    l_str(k).or_else(|| {
                        entry
                            .and_then(|v| v.get(k))
                            .and_then(|v| v.as_str())
                            .filter(|s| !s.is_empty())
                            .map(String::from)
                    })
                };
                let ts = recorded_at.to_rfc3339();
                json!({
                    "id": id,
                    "_id": id.to_string(),
                    "userId": user_id,
                    "deviceId": device_id,
                    "device": l_str("device").unwrap_or_else(|| device_id.clone()),
                    "eventType": event_type,
                    "action": action,
                    "category": l_str("category").unwrap_or_else(|| event_type.clone()),
                    "status": l_str("status").unwrap_or_else(|| "success".to_string()),
                    "appName": app_out,
                    "processName": proc_out,
                    "windowTitle": win_out,
                    "executablePath": exec_out,
                    "packageName": package_name,
                    "title": title,
                    "url": url,
                    "details": details_out,
                    "number": e_str("number").or_else(|| e_str("phoneNumber")),
                    "phone": e_str("phone").or_else(|| e_str("number")),
                    "contactName": e_str("contactName").or_else(|| e_str("name")),
                    "callType": e_str("callType").or_else(|| e_str("type")),
                    "duration": live.and_then(|v| v.get("duration")).cloned().or_else(|| entry.and_then(|v| v.get("duration")).cloned()),
                    "sender": e_str("sender").or_else(|| e_str("address")),
                    "body": e_str("body").or_else(|| e_str("message")),
                    "metadata": payload.get("metadata").cloned().unwrap_or_else(|| json!({})),
                    "payload": payload,
                    "timestamp": ts,
                    "recordedAt": ts,
                    "createdAt": ts,
                })
            },
        )
        .collect())
}

async fn insert_log(
    state: &AppState,
    auth: &AuthUser,
    body: PostLogReq,
    default_type: &str,
) -> Result<i64, sqlx::Error> {
    let event_type = body.event_type.unwrap_or_else(|| default_type.to_string());
    let payload = body.payload.unwrap_or_else(|| json!({}));
    sqlx::query_scalar::<_, i64>(
        "INSERT INTO device_activity_logs (user_id, device_id, event_type, app_name, package_name, title, url, payload)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         RETURNING id",
    )
    .bind(auth.id)
    .bind(body.device_id.trim())
    .bind(event_type)
    .bind(body.app_name)
    .bind(body.package_name)
    .bind(body.title)
    .bind(body.url)
    .bind(payload)
    .fetch_one(&state.db)
    .await
}

async fn get_activity(
    State(state): State<AppState>,
    auth: AuthUser,
    Query(q): Query<LogQuery>,
) -> impl IntoResponse {
    match query_logs(&state, &auth, &q, None).await {
        Ok(logs) => (StatusCode::OK, Json(json!({ "success": true, "logs": logs, "activities": logs }))),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "success": false, "error": e.to_string() }))),
    }
}

async fn post_activity(
    State(state): State<AppState>,
    auth: AuthUser,
    Json(body): Json<PostLogReq>,
) -> impl IntoResponse {
    match insert_log(&state, &auth, body, "activity").await {
        Ok(id) => (StatusCode::CREATED, Json(json!({ "success": true, "id": id }))),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "success": false, "error": e.to_string() }))),
    }
}

async fn get_browser_history(
    State(state): State<AppState>,
    auth: AuthUser,
    Query(q): Query<LogQuery>,
) -> impl IntoResponse {
    let see_all = auth.role == "admin" && auth.admin_unlocked;
    let limit = q.limit.unwrap_or(100).clamp(1, 500);
    let device_filter = q.device_id.as_deref().filter(|s| !s.trim().is_empty());
    let search_filter = q.search.as_deref().map(str::trim).filter(|s| !s.is_empty());
    let asc = q.order.as_deref().map(|s| s.eq_ignore_ascii_case("asc")).unwrap_or(false);

    let sql = if asc {
        "SELECT id, app_name, title, url, payload, recorded_at FROM (
            SELECT DISTINCT ON (url) id, app_name, title, url, payload, recorded_at
            FROM device_activity_logs
            WHERE ($1 OR user_id = $2)
              AND ($3::text IS NULL OR device_id = $3)
              AND (event_type IN ('browser', 'website', 'search') OR (url IS NOT NULL AND url <> ''))
              AND ($4::text IS NULL OR url ILIKE '%' || $4 || '%' OR COALESCE(title, '') ILIKE '%' || $4 || '%' OR COALESCE(app_name, '') ILIKE '%' || $4 || '%')
            ORDER BY url, recorded_at DESC
         ) sub
         ORDER BY recorded_at ASC
         LIMIT $5"
    } else {
        "SELECT id, app_name, title, url, payload, recorded_at FROM (
            SELECT DISTINCT ON (url) id, app_name, title, url, payload, recorded_at
            FROM device_activity_logs
            WHERE ($1 OR user_id = $2)
              AND ($3::text IS NULL OR device_id = $3)
              AND (event_type IN ('browser', 'website', 'search') OR (url IS NOT NULL AND url <> ''))
              AND ($4::text IS NULL OR url ILIKE '%' || $4 || '%' OR COALESCE(title, '') ILIKE '%' || $4 || '%' OR COALESCE(app_name, '') ILIKE '%' || $4 || '%')
            ORDER BY url, recorded_at DESC
         ) sub
         ORDER BY recorded_at DESC
         LIMIT $5"
    };

    let rows = sqlx::query_as::<_, (i64, Option<String>, Option<String>, Option<String>, Value, chrono::DateTime<chrono::Utc>)>(sql)
        .bind(see_all)
        .bind(auth.id)
        .bind(device_filter)
        .bind(search_filter)
        .bind(limit)
        .fetch_all(&state.db)
        .await;

    match rows {
        Ok(list) => {
            let history: Vec<Value> = list
                .into_iter()
                .map(|(id, app_name, title, url, payload, recorded_at)| {
                    let browser = payload
                        .get("metadata")
                        .and_then(|m| m.get("browser"))
                        .and_then(|v| v.as_str())
                        .filter(|s| !s.is_empty())
                        .map(String::from)
                        .or(app_name)
                        .unwrap_or_else(|| "Browser".to_string());
                    let url_str = url.unwrap_or_default();
                    let title_str = title.unwrap_or_else(|| url_str.clone());
                    json!({
                        "_id": id.to_string(),
                        "browser": browser,
                        "url": url_str,
                        "title": title_str,
                        "visitTime": recorded_at.to_rfc3339(),
                        "visitCount": 1,
                    })
                })
                .collect();
            (StatusCode::OK, Json(json!({ "success": true, "history": history, "logs": history })))
        }
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "success": false, "error": e.to_string() }))),
    }
}

async fn post_browser_history(
    State(state): State<AppState>,
    auth: AuthUser,
    Json(body): Json<PostLogReq>,
) -> impl IntoResponse {
    match insert_log(&state, &auth, body, "browser").await {
        Ok(id) => (StatusCode::CREATED, Json(json!({ "success": true, "id": id }))),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "success": false, "error": e.to_string() }))),
    }
}

async fn get_app_history(
    State(state): State<AppState>,
    auth: AuthUser,
    Query(q): Query<LogQuery>,
) -> impl IntoResponse {
    let see_all = auth.role == "admin" && auth.admin_unlocked;
    let limit = q.limit.unwrap_or(100).clamp(1, 500);
    let device_filter = q.device_id.as_deref().filter(|s| !s.trim().is_empty());

    let rows = sqlx::query_as::<_, (i64, Option<String>, Option<String>, chrono::DateTime<chrono::Utc>)>(
        "SELECT id, app_name, package_name, recorded_at FROM (
            SELECT DISTINCT ON (LOWER(app_name)) id, app_name, package_name, recorded_at
            FROM device_activity_logs
            WHERE ($1 OR user_id = $2)
              AND ($3::text IS NULL OR device_id = $3)
              AND event_type IN ('app_open', 'app_opened', 'app_closed', 'window_changed')
              AND app_name IS NOT NULL AND app_name <> ''
            ORDER BY LOWER(app_name), recorded_at DESC
         ) sub
         ORDER BY recorded_at DESC
         LIMIT $4",
    )
    .bind(see_all)
    .bind(auth.id)
    .bind(device_filter)
    .bind(limit)
    .fetch_all(&state.db)
    .await;

    match rows {
        Ok(list) => {
            let history: Vec<Value> = list
                .into_iter()
                .map(|(id, app_name, package_name, recorded_at)| {
                    json!({
                        "_id": id.to_string(),
                        "appName": app_name.unwrap_or_else(|| "Unknown".to_string()),
                        "lastOpened": recorded_at.to_rfc3339(),
                        "appType": "app",
                        "executablePath": package_name,
                    })
                })
                .collect();
            (StatusCode::OK, Json(json!({ "success": true, "history": history, "logs": history })))
        }
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "success": false, "error": e.to_string() }))),
    }
}

async fn post_app_history(
    State(state): State<AppState>,
    auth: AuthUser,
    Json(body): Json<PostLogReq>,
) -> impl IntoResponse {
    match insert_log(&state, &auth, body, "app_open").await {
        Ok(id) => (StatusCode::CREATED, Json(json!({ "success": true, "id": id }))),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "success": false, "error": e.to_string() }))),
    }
}

async fn activity_stats(
    State(state): State<AppState>,
    auth: AuthUser,
    Query(q): Query<LogQuery>,
) -> impl IntoResponse {
    let see_all = auth.role == "admin" && auth.admin_unlocked;
    let device_filter = q.device_id.as_deref().filter(|s| !s.trim().is_empty());
    let rows = sqlx::query_as::<_, (String, i64)>(
        "SELECT event_type, COUNT(*) FROM device_activity_logs
         WHERE ($1 OR user_id = $2) AND ($3::text IS NULL OR device_id = $3)
         GROUP BY event_type ORDER BY COUNT(*) DESC",
    )
    .bind(see_all)
    .bind(auth.id)
    .bind(device_filter)
    .fetch_all(&state.db)
    .await
    .unwrap_or_default();

    let stats: Vec<Value> = rows
        .into_iter()
        .map(|(event_type, count)| json!({ "eventType": event_type, "count": count }))
        .collect();
    Json(json!({ "success": true, "stats": stats }))
}

async fn browser_stats(
    State(state): State<AppState>,
    auth: AuthUser,
    Query(q): Query<LogQuery>,
) -> impl IntoResponse {
    let see_all = auth.role == "admin" && auth.admin_unlocked;
    let device_filter = q.device_id.as_deref().filter(|s| !s.trim().is_empty());
    let total = sqlx::query_scalar::<_, i64>(
        "SELECT COUNT(*) FROM device_activity_logs
         WHERE event_type = 'browser' AND ($1 OR user_id = $2) AND ($3::text IS NULL OR device_id = $3)",
    )
    .bind(see_all)
    .bind(auth.id)
    .bind(device_filter)
    .fetch_one(&state.db)
    .await
    .unwrap_or(0);
    Json(json!({ "success": true, "total": total }))
}

async fn top_domains(
    State(state): State<AppState>,
    auth: AuthUser,
    Query(q): Query<LogQuery>,
) -> impl IntoResponse {
    let see_all = auth.role == "admin" && auth.admin_unlocked;
    let device_filter = q.device_id.as_deref().filter(|s| !s.trim().is_empty());
    let rows = sqlx::query_as::<_, (String, i64)>(
        "SELECT COALESCE(url, ''), COUNT(*) FROM device_activity_logs
         WHERE event_type = 'browser' AND url IS NOT NULL AND ($1 OR user_id = $2) AND ($3::text IS NULL OR device_id = $3)
         GROUP BY url ORDER BY COUNT(*) DESC LIMIT 20",
    )
    .bind(see_all)
    .bind(auth.id)
    .bind(device_filter)
    .fetch_all(&state.db)
    .await
    .unwrap_or_default();
    let domains: Vec<Value> = rows
        .into_iter()
        .map(|(domain, count)| json!({ "_id": domain, "domain": domain, "count": count, "lastVisit": chrono::Utc::now().to_rfc3339() }))
        .collect();
    Json(json!({ "success": true, "domains": domains }))
}

async fn top_apps(
    State(state): State<AppState>,
    auth: AuthUser,
    Query(q): Query<LogQuery>,
) -> impl IntoResponse {
    let see_all = auth.role == "admin" && auth.admin_unlocked;
    let device_filter = q.device_id.as_deref().filter(|s| !s.trim().is_empty());
    let rows = sqlx::query_as::<_, (String, i64)>(
        "SELECT COALESCE(app_name, package_name, 'unknown'), COUNT(*) FROM device_activity_logs
         WHERE event_type IN ('app_open', 'app_close') AND ($1 OR user_id = $2) AND ($3::text IS NULL OR device_id = $3)
         GROUP BY 1 ORDER BY COUNT(*) DESC LIMIT 20",
    )
    .bind(see_all)
    .bind(auth.id)
    .bind(device_filter)
    .fetch_all(&state.db)
    .await
    .unwrap_or_default();
    let apps: Vec<Value> = rows
        .into_iter()
        .map(|(app, count)| json!({ "_id": app, "app": app, "count": count, "lastOpened": chrono::Utc::now().to_rfc3339() }))
        .collect();
    Json(json!({ "success": true, "apps": apps }))
}

async fn get_call_logs(
    State(state): State<AppState>,
    auth: AuthUser,
    Query(q): Query<LogQuery>,
) -> impl IntoResponse {
    let logs = query_logs(&state, &auth, &q, Some("call")).await.unwrap_or_default();
    Json(json!({ "success": true, "logs": logs }))
}

async fn get_sms(
    State(state): State<AppState>,
    auth: AuthUser,
    Query(q): Query<LogQuery>,
) -> impl IntoResponse {
    let logs = query_logs(&state, &auth, &q, Some("sms")).await.unwrap_or_default();
    Json(json!({ "success": true, "messages": logs, "logs": logs }))
}

async fn get_contacts(
    State(state): State<AppState>,
    auth: AuthUser,
    Query(q): Query<LogQuery>,
) -> impl IntoResponse {
    let logs = query_logs(&state, &auth, &q, Some("contact")).await.unwrap_or_default();
    Json(json!({ "success": true, "contacts": logs }))
}

async fn get_usage(
    State(state): State<AppState>,
    auth: AuthUser,
    Query(q): Query<LogQuery>,
) -> impl IntoResponse {
    let see_all = auth.role == "admin" && auth.admin_unlocked;
    let device_filter = q.device_id.as_deref().filter(|s| !s.trim().is_empty());

    let app_rows = sqlx::query_as::<_, (String, i64, i64, chrono::DateTime<chrono::Utc>)>(
        "SELECT app_name,
                SUM(GREATEST(COALESCE(NULLIF(payload->>'duration','')::bigint, NULLIF(payload->'metadata'->>'duration','')::bigint, 0), 10))::bigint AS dur,
                COUNT(*)::bigint AS sess,
                MAX(recorded_at) AS last_opened
         FROM device_activity_logs
         WHERE ($1 OR user_id = $2)
           AND ($3::text IS NULL OR device_id = $3)
           AND app_name IS NOT NULL AND app_name <> ''
         GROUP BY app_name
         ORDER BY dur DESC, sess DESC
         LIMIT 30",
    )
    .bind(see_all)
    .bind(auth.id)
    .bind(device_filter)
    .fetch_all(&state.db)
    .await
    .unwrap_or_default();

    let hourly_rows = sqlx::query_as::<_, (i32, i64, i64)>(
        "SELECT EXTRACT(HOUR FROM recorded_at)::int AS hr,
                SUM(GREATEST(COALESCE(NULLIF(payload->>'duration','')::bigint, NULLIF(payload->'metadata'->>'duration','')::bigint, 0), 10))::bigint AS dur,
                COUNT(*)::bigint AS sess
         FROM device_activity_logs
         WHERE ($1 OR user_id = $2)
           AND ($3::text IS NULL OR device_id = $3)
           AND recorded_at >= NOW() - INTERVAL '24 hours'
         GROUP BY hr
         ORDER BY hr ASC",
    )
    .bind(see_all)
    .bind(auth.id)
    .bind(device_filter)
    .fetch_all(&state.db)
    .await
    .unwrap_or_default();

    let timeline_rows = sqlx::query_as::<_, (String, i64, chrono::DateTime<chrono::Utc>)>(
        "SELECT app_name,
                GREATEST(COALESCE(NULLIF(payload->>'duration','')::bigint, NULLIF(payload->'metadata'->>'duration','')::bigint, 0), 10)::bigint AS dur,
                recorded_at
         FROM device_activity_logs
         WHERE ($1 OR user_id = $2)
           AND ($3::text IS NULL OR device_id = $3)
           AND app_name IS NOT NULL AND app_name <> ''
         ORDER BY recorded_at DESC
         LIMIT 40",
    )
    .bind(see_all)
    .bind(auth.id)
    .bind(device_filter)
    .fetch_all(&state.db)
    .await
    .unwrap_or_default();

    let apps: Vec<Value> = app_rows
        .into_iter()
        .map(|(app_name, duration, sessions, last_opened)| {
            json!({
                "appName": app_name,
                "duration": duration,
                "sessions": sessions,
                "lastOpened": last_opened.to_rfc3339(),
            })
        })
        .collect();

    let mut hour_map: std::collections::HashMap<i32, (i64, i64)> = std::collections::HashMap::new();
    for (hr, dur, sess) in hourly_rows {
        hour_map.insert(hr, (dur, sess));
    }
    let hourly: Vec<Value> = (0..24)
        .map(|hr| {
            let (dur, sess) = hour_map.get(&hr).copied().unwrap_or((0, 0));
            json!({ "hour": hr, "duration": dur, "sessions": sess })
        })
        .collect();

    let timeline: Vec<Value> = timeline_rows
        .into_iter()
        .map(|(app_name, duration, last_opened)| {
            json!({
                "appName": app_name,
                "duration": duration,
                "lastOpened": last_opened.to_rfc3339(),
            })
        })
        .collect();

    Json(json!({
        "success": true,
        "apps": apps,
        "hourly": hourly,
        "timeline": timeline,
    }))
}

async fn get_usage_detail(
    State(state): State<AppState>,
    auth: AuthUser,
    Query(q): Query<LogQuery>,
) -> impl IntoResponse {
    let see_all = auth.role == "admin" && auth.admin_unlocked;
    let device_filter = q.device_id.as_deref().filter(|s| !s.trim().is_empty());
    let app_name = q.app_name.as_deref().unwrap_or("").trim().to_string();
    let lower_app = app_name.to_lowercase();
    let is_browser = ["safari", "chrome", "google chrome", "firefox", "edge", "brave", "arc", "opera"]
        .iter()
        .any(|b| lower_app.contains(b));

    let rows = sqlx::query_as::<_, (i64, String, Option<String>, Option<String>, Option<String>, Option<String>, Value, chrono::DateTime<chrono::Utc>)>(
        "SELECT id, event_type, app_name, package_name, title, url, payload, recorded_at
         FROM device_activity_logs
         WHERE ($1 OR user_id = $2)
           AND ($3::text IS NULL OR device_id = $3)
           AND ($4 = '' OR LOWER(COALESCE(app_name, '')) = LOWER($4))
         ORDER BY recorded_at DESC
         LIMIT 100",
    )
    .bind(see_all)
    .bind(auth.id)
    .bind(device_filter)
    .bind(&app_name)
    .fetch_all(&state.db)
    .await
    .unwrap_or_default();

    let mut activity = Vec::new();
    let mut app_sessions = Vec::new();
    let mut browser_history = Vec::new();
    let mut domain_map: std::collections::HashMap<String, (i64, String, Vec<String>)> = std::collections::HashMap::new();

    for (id, ev, app, pkg, title, url, payload, recorded_at) in rows {
        let ts = recorded_at.to_rfc3339();
        let dur = payload
            .get("duration")
            .or_else(|| payload.pointer("/metadata/duration"))
            .and_then(|v| v.as_i64())
            .unwrap_or(10)
            .max(1);
        let live = payload.get("liveLog");
        let win = live
            .and_then(|v| v.get("windowTitle"))
            .and_then(|v| v.as_str())
            .map(String::from)
            .or(title.clone());
        let details = live
            .and_then(|v| v.get("details"))
            .and_then(|v| v.as_str())
            .map(String::from)
            .or(url.clone())
            .or(win.clone());

        activity.push(json!({
            "_id": id.to_string(),
            "action": ev,
            "appName": app.clone().unwrap_or_else(|| app_name.clone()),
            "details": details,
            "windowTitle": win,
            "url": url,
            "duration": dur,
            "createdAt": ts,
        }));

        if ev == "app_session" || ev == "app_opened" || ev == "app_open" || ev == "app_closed" {
            app_sessions.push(json!({
                "_id": format!("sess-{}", id),
                "appName": app.clone().unwrap_or_else(|| app_name.clone()),
                "duration": dur,
                "lastOpened": ts,
                "executablePath": pkg,
            }));
        }

        if let Some(u) = url.as_deref().filter(|s| !s.is_empty()) {
            let domain = u
                .split("://")
                .nth(1)
                .unwrap_or(u)
                .split('/')
                .next()
                .unwrap_or(u)
                .to_string();
            browser_history.push(json!({
                "_id": format!("br-{}", id),
                "url": u,
                "title": win.clone().unwrap_or_else(|| u.to_string()),
                "domain": domain,
                "browser": app.clone().unwrap_or_else(|| app_name.clone()),
                "visitTime": ts,
            }));
            let entry = domain_map.entry(domain).or_insert((0, ts.clone(), Vec::new()));
            entry.0 += 1;
            if let Some(t) = win {
                if !entry.2.contains(&t) && entry.2.len() < 5 {
                    entry.2.push(t);
                }
            }
        }
    }

    let domain_breakdown: Vec<Value> = domain_map
        .into_iter()
        .map(|(domain, (visits, last_visit, titles))| {
            json!({
                "domain": domain,
                "visits": visits,
                "lastVisit": last_visit,
                "titles": titles,
            })
        })
        .collect();

    let notif_rows = sqlx::query_as::<_, (i64, String, String, String, chrono::DateTime<chrono::Utc>)>(
        "SELECT id, app_name, title, body, recorded_at
         FROM notifications
         WHERE ($1 OR user_id = $2)
           AND ($3::text IS NULL OR device_id = $3)
           AND ($4 = '' OR LOWER(app_name) = LOWER($4))
         ORDER BY recorded_at DESC
         LIMIT 30",
    )
    .bind(see_all)
    .bind(auth.id)
    .bind(device_filter)
    .bind(&app_name)
    .fetch_all(&state.db)
    .await
    .unwrap_or_default();

    let notifications: Vec<Value> = notif_rows
        .into_iter()
        .map(|(id, app, title, body, recorded_at)| {
            json!({
                "_id": id.to_string(),
                "app": app,
                "title": title,
                "message": body,
                "createdAt": recorded_at.to_rfc3339(),
            })
        })
        .collect();

    Json(json!({
        "success": true,
        "appName": app_name,
        "isBrowser": is_browser || !browser_history.is_empty(),
        "activity": activity,
        "appSessions": app_sessions,
        "browserHistory": browser_history,
        "notifications": notifications,
        "domainBreakdown": domain_breakdown,
    }))
}
