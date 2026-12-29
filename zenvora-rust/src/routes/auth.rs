use axum::{
    extract::{Query, State},
    http::{header, HeaderMap, HeaderValue, StatusCode},
    response::{IntoResponse, Redirect},
    routing::{get, post, put},
    Json, Router,
};
use rand::Rng;
use serde::Deserialize;
use serde_json::json;
use uuid::Uuid;

use crate::{
    auth::{
        default_pages_for_role, extract_token_from_parts, hash_sha256_hex, hash_sha256_prefixed,
        sign_user_jwt, AuthUser,
    },
    state::AppState,
};

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/register", post(register))
        .route("/login", post(login))
        .route("/forgot-password", post(forgot_password))
        .route("/verify-otp", post(verify_otp))
        .route("/reset-password", post(reset_password))
        .route("/google", get(google_oauth))
        .route("/session", get(session))
        .route("/me", get(me))
        .route("/logout", post(logout))
        .route("/admin-pin", post(verify_admin_pin))
        .route("/ws-ticket", get(ws_ticket))
        .route("/pairing/rotate", post(rotate_pairing))
        .route("/pairing", put(update_pairing))
        .route("/agents", post(register_agent))
        .route("/agent/pair", post(pair_agent))
        .route("/agent/pair-admin", post(pair_agent_admin))
}

#[derive(Deserialize)]
struct RegisterReq {
    name: String,
    email: String,
    password: String,
}

#[derive(Deserialize)]
struct LoginReq {
    email: String,
    password: String,
}

#[derive(Deserialize)]
struct AdminPinReq {
    pin: String,
}

#[derive(Deserialize)]
struct PairingUpdateReq {
    #[serde(rename = "pairingToken")]
    pairing_token: Option<String>,
    #[serde(rename = "pairingUserId")]
    pairing_user_id: Option<String>,
}

fn random_pairing_token() -> String {
    let mut rng = rand::thread_rng();
    let num: u32 = rng.gen_range(100_000..999_999);
    format!("ZV-{}", num)
}

fn random_pairing_user_id() -> String {
    let mut rng = rand::thread_rng();
    let num: u32 = rng.gen_range(10_000_000..99_999_999);
    format!("USR-{}", num)
}

fn build_auth_cookie(cookie_name: &str, token: &str, max_age_secs: i64) -> HeaderValue {
    let val = format!(
        "{}={}; Path=/; HttpOnly; SameSite=Lax; Max-Age={}",
        cookie_name, token, max_age_secs
    );
    HeaderValue::from_str(&val).unwrap_or_else(|_| HeaderValue::from_static(""))
}

async fn cache_session_redis(state: &AppState, token: &str, user: &AuthUser) {
    let redis_key = format!("zenvora:sess:{}", hash_sha256_hex(token));
    if let Ok(mut conn) = state.redis.get().await {
        if let Ok(serialized) = serde_json::to_string(user) {
            let _: Result<(), _> = deadpool_redis::redis::cmd("SETEX")
                .arg(&redis_key)
                .arg(300)
                .arg(serialized)
                .query_async(&mut conn)
                .await;
        }
    }
}

#[derive(Deserialize)]
struct GoogleQuery {
    code: Option<String>,
    state: Option<String>,
    error: Option<String>,
}

fn extract_cookie_value(headers: &HeaderMap, name: &str) -> Option<String> {
    let cookie_str = headers.get(header::COOKIE)?.to_str().ok()?;
    for pair in cookie_str.split(';') {
        let mut kv = pair.trim().splitn(2, '=');
        if let (Some(k), Some(v)) = (kv.next(), kv.next()) {
            if k.trim() == name {
                return Some(v.trim().to_string());
            }
        }
    }
    None
}

async fn google_oauth(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<GoogleQuery>,
) -> impl IntoResponse {
    let redirect_err = |code: &str| {
        let url = format!("{}/login?error={}", state.config.app_url, code);
        let mut hdrs = HeaderMap::new();
        hdrs.insert(
            header::SET_COOKIE,
            HeaderValue::from_static("google_oauth_state=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0"),
        );
        (hdrs, Redirect::temporary(&url)).into_response()
    };

    if let Some(err) = q.error {
        return redirect_err(&err);
    }

    if state.config.google_client_id.is_empty() {
        return redirect_err("google-not-configured");
    }

    let Some(code) = q.code else {
        let oauth_state = Uuid::new_v4().simple().to_string();
        let auth_url = format!(
            "https://accounts.google.com/o/oauth2/v2/auth?client_id={}&redirect_uri={}&response_type=code&scope=openid%20email%20profile&state={}&access_type=offline&prompt=consent",
            state.config.google_client_id,
            state.config.google_redirect_uri,
            oauth_state
        );
        let mut hdrs = HeaderMap::new();
        if let Ok(v) = format!(
            "google_oauth_state={}; Path=/; HttpOnly; SameSite=Lax; Max-Age=600",
            oauth_state
        )
        .parse()
        {
            hdrs.insert(header::SET_COOKIE, v);
        }
        return (hdrs, Redirect::temporary(&auth_url)).into_response();
    };

    if state.config.google_client_secret.is_empty() {
        return redirect_err("google-not-configured");
    }

    let cookie_state = extract_cookie_value(&headers, "google_oauth_state").unwrap_or_default();
    if q.state.as_deref().unwrap_or("") != cookie_state || cookie_state.is_empty() {
        return redirect_err("google-state-mismatch");
    }

    let client = reqwest::Client::new();
    let token_res = client
        .post("https://oauth2.googleapis.com/token")
        .form(&[
            ("code", code.as_str()),
            ("client_id", state.config.google_client_id.as_str()),
            ("client_secret", state.config.google_client_secret.as_str()),
            ("redirect_uri", state.config.google_redirect_uri.as_str()),
            ("grant_type", "authorization_code"),
        ])
        .send()
        .await;

    let Ok(tr) = token_res else {
        return redirect_err("google-token-failed");
    };
    let token_json: serde_json::Value = tr.json().await.unwrap_or_else(|_| json!({}));
    let Some(access_token) = token_json.get("access_token").and_then(|v| v.as_str()) else {
        return redirect_err("google-token-failed");
    };

    let info_res = client
        .get("https://www.googleapis.com/oauth2/v2/userinfo")
        .bearer_auth(access_token)
        .send()
        .await;
    let Ok(ir) = info_res else {
        return redirect_err("google-userinfo-failed");
    };
    let info: serde_json::Value = ir.json().await.unwrap_or_else(|_| json!({}));
    let email = info
        .get("email")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_lowercase();
    if email.is_empty() {
        return redirect_err("google-no-email");
    }
    let name = info
        .get("name")
        .and_then(|v| v.as_str())
        .unwrap_or("User")
        .to_string();
    let google_id = info.get("id").and_then(|v| v.as_str()).map(String::from);
    let avatar_url = info.get("picture").and_then(|v| v.as_str()).map(String::from);

    let existing = sqlx::query_as::<_, (Uuid, String)>(
        "SELECT id, role FROM users WHERE email = $1",
    )
    .bind(&email)
    .fetch_optional(&state.db)
    .await
    .ok()
    .flatten();

    let (user_id, role) = if let Some((id, role)) = existing {
        let _ = sqlx::query(
            "UPDATE users SET provider = 'google', google_id = COALESCE($1, google_id), avatar_url = COALESCE($2, avatar_url), email_verified = TRUE, last_login_at = NOW() WHERE id = $3",
        )
        .bind(&google_id)
        .bind(&avatar_url)
        .bind(id)
        .execute(&state.db)
        .await;
        (id, role)
    } else {
        let id = Uuid::new_v4();
        let pt = random_pairing_token();
        let puid = random_pairing_user_id();
        let _ = sqlx::query(
            "INSERT INTO users (id, name, email, role, provider, google_id, avatar_url, email_verified, pairing_token, pairing_user_id, last_login_at)
             VALUES ($1, $2, $3, 'user', 'google', $4, $5, TRUE, $6, $7, NOW())",
        )
        .bind(id)
        .bind(&name)
        .bind(&email)
        .bind(&google_id)
        .bind(&avatar_url)
        .bind(&pt)
        .bind(&puid)
        .execute(&state.db)
        .await;
        let pages = default_pages_for_role("user");
        let _ = sqlx::query(
            "INSERT INTO user_permissions (user_id, pages) VALUES ($1, $2) ON CONFLICT (user_id) DO NOTHING",
        )
        .bind(id)
        .bind(serde_json::to_value(&pages).unwrap_or_else(|_| json!([])))
        .execute(&state.db)
        .await;
        (id, "user".to_string())
    };

    let admin_unlocked = false;
    let Ok(jwt) = sign_user_jwt(
        &state.config.jwt_secret,
        user_id,
        &email,
        &name,
        &role,
        admin_unlocked,
    ) else {
        return redirect_err("token-failed");
    };
    let token_hash = hash_sha256_prefixed(&jwt);
    let _ = sqlx::query("UPDATE users SET auth_token_hash = $1 WHERE id = $2")
        .bind(&token_hash)
        .bind(user_id)
        .execute(&state.db)
        .await;

    let pages = default_pages_for_role(&role);
    let auth_user = AuthUser {
        id: user_id,
        email,
        name,
        role: role.clone(),
        pages,
        admin_unlocked,
        token_hash,
    };
    cache_session_redis(&state, &jwt, &auth_user).await;

    let dest = if role == "admin" {
        format!("{}/admin-pin?next=%2Fdashboard", state.config.app_url)
    } else {
        format!("{}/dashboard", state.config.app_url)
    };
    let mut hdrs = HeaderMap::new();
    hdrs.insert(
        header::SET_COOKIE,
        build_auth_cookie(&state.config.auth_cookie, &jwt, 7 * 86400),
    );
    (hdrs, Redirect::temporary(&dest)).into_response()
}

async fn register(
    State(state): State<AppState>,
    Json(body): Json<RegisterReq>,
) -> impl IntoResponse {
    let email = body.email.trim().to_lowercase();
    let name = body.name.trim().to_string();
    if name.is_empty() || email.is_empty() || body.password.len() < 6 {
        return (
            StatusCode::BAD_REQUEST,
            HeaderMap::new(),
            Json(json!({ "success": false, "message": "Name, valid email, and password (6+ chars) are required." })),
        );
    }

    let exists = sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM users WHERE email = $1")
        .bind(&email)
        .fetch_one(&state.db)
        .await
        .unwrap_or(0);
    if exists > 0 {
        return (
            StatusCode::CONFLICT,
            HeaderMap::new(),
            Json(json!({ "success": false, "message": "Email already registered." })),
        );
    }

    // First user in fresh DB becomes admin
    let total_users = sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM users")
        .fetch_one(&state.db)
        .await
        .unwrap_or(1);
    let role = if total_users == 0 { "admin" } else { "user" };
    let admin_unlocked = role == "admin";

    let pw_hash = match bcrypt::hash(&body.password, 10) {
        Ok(h) => h,
        Err(_) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                HeaderMap::new(),
                Json(json!({ "success": false, "message": "Password hash failed." })),
            );
        }
    };

    let user_id = Uuid::new_v4();
    let pairing_token = random_pairing_token();
    let pairing_user_id = random_pairing_user_id();

    let token = match sign_user_jwt(
        &state.config.jwt_secret,
        user_id,
        &email,
        &name,
        role,
        admin_unlocked,
    ) {
        Ok(t) => t,
        Err(_) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                HeaderMap::new(),
                Json(json!({ "success": false, "message": "Token generation failed." })),
            );
        }
    };
    let token_hash = hash_sha256_prefixed(&token);

    let res = sqlx::query(
        "INSERT INTO users (id, name, email, password_hash, role, auth_token_hash, pairing_token, pairing_user_id, email_verified, last_login_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, TRUE, NOW())",
    )
    .bind(user_id)
    .bind(&name)
    .bind(&email)
    .bind(&pw_hash)
    .bind(role)
    .bind(&token_hash)
    .bind(&pairing_token)
    .bind(&pairing_user_id)
    .execute(&state.db)
    .await;

    if let Err(e) = res {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            HeaderMap::new(),
            Json(json!({ "success": false, "message": format!("Database error: {}", e) })),
        );
    }

    let pages = default_pages_for_role(role);
    let _ = sqlx::query(
        "INSERT INTO user_permissions (user_id, pages) VALUES ($1, $2) ON CONFLICT (user_id) DO NOTHING",
    )
    .bind(user_id)
    .bind(serde_json::to_value(&pages).unwrap_or_else(|_| json!([])))
    .execute(&state.db)
    .await;

    let auth_user = AuthUser {
        id: user_id,
        email: email.clone(),
        name: name.clone(),
        role: role.to_string(),
        pages: pages.clone(),
        admin_unlocked,
        token_hash,
    };
    cache_session_redis(&state, &token, &auth_user).await;

    let mut headers = HeaderMap::new();
    headers.insert(
        header::SET_COOKIE,
        build_auth_cookie(&state.config.auth_cookie, &token, 7 * 86400),
    );

    (
        StatusCode::CREATED,
        headers,
        Json(json!({
            "success": true,
            "token": token,
            "user": {
                "id": user_id,
                "name": name,
                "email": email,
                "role": role,
                "pages": pages,
                "pairingToken": pairing_token,
                "pairingUserId": pairing_user_id,
                "adminUnlocked": admin_unlocked,
            }
        })),
    )
}

async fn login(
    State(state): State<AppState>,
    req_headers: HeaderMap,
    Json(body): Json<LoginReq>,
) -> impl IntoResponse {
    let client_ip = req_headers
        .get("x-forwarded-for")
        .or_else(|| req_headers.get("x-real-ip"))
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.split(',').next())
        .map(|s| s.trim().to_string())
        .unwrap_or_default();

    if !client_ip.is_empty() {
        let ip_blocked = sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM blocked_ips WHERE ip = $1")
            .bind(&client_ip)
            .fetch_one(&state.db)
            .await
            .unwrap_or(0)
            > 0;
        if ip_blocked {
            return (
                StatusCode::FORBIDDEN,
                HeaderMap::new(),
                Json(json!({ "success": false, "message": "Access denied: IP address is blocked." })),
            );
        }
    }

    let email = body.email.trim().to_lowercase();
    let row = sqlx::query_as::<_, (Uuid, String, String, String, String, bool, Option<String>, Option<String>, Option<String>)>(
        "SELECT id, name, email, password_hash, role, is_blocked, avatar_url, pairing_token, pairing_user_id
         FROM users WHERE email = $1",
    )
    .bind(&email)
    .fetch_optional(&state.db)
    .await;

    let row = match row {
        Ok(Some(r)) => r,
        Ok(None) => {
            return (
                StatusCode::UNAUTHORIZED,
                HeaderMap::new(),
                Json(json!({ "success": false, "message": "Invalid email or password." })),
            );
        }
        Err(_) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                HeaderMap::new(),
                Json(json!({ "success": false, "message": "Database error." })),
            );
        }
    };

    let (user_id, name, email, pw_hash, role, is_blocked, avatar_url, pairing_token, pairing_user_id) = row;
    if is_blocked {
        let _ = sqlx::query(
            "INSERT INTO user_audit_logs (user_id, email, event_type, page, status, reason) VALUES ($1, $2, 'login_blocked', '/login', 'blocked', 'Account blocked')",
        )
        .bind(user_id)
        .bind(&email)
        .execute(&state.db)
        .await;
        return (
            StatusCode::FORBIDDEN,
            HeaderMap::new(),
            Json(json!({ "success": false, "message": "Account is blocked by administrator." })),
        );
    }

    if !bcrypt::verify(&body.password, &pw_hash).unwrap_or(false) {
        let _ = sqlx::query("UPDATE users SET failed_login_count = failed_login_count + 1 WHERE id = $1")
            .bind(user_id)
            .execute(&state.db)
            .await;
        let _ = sqlx::query(
            "INSERT INTO user_audit_logs (user_id, email, event_type, page, status, reason) VALUES ($1, $2, 'login_failed', '/login', 'error', 'Invalid password')",
        )
        .bind(user_id)
        .bind(&email)
        .execute(&state.db)
        .await;
        return (
            StatusCode::UNAUTHORIZED,
            HeaderMap::new(),
            Json(json!({ "success": false, "message": "Invalid email or password." })),
        );
    }

    let admin_unlocked = role == "admin";
    let token = match sign_user_jwt(
        &state.config.jwt_secret,
        user_id,
        &email,
        &name,
        &role,
        admin_unlocked,
    ) {
        Ok(t) => t,
        Err(_) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                HeaderMap::new(),
                Json(json!({ "success": false, "message": "Token generation failed." })),
            );
        }
    };
    let token_hash = hash_sha256_prefixed(&token);

    let _ = sqlx::query(
        "UPDATE users SET auth_token_hash = $1, last_login_at = NOW(), last_active_at = NOW(), login_count = login_count + 1, updated_at = NOW() WHERE id = $2",
    )
    .bind(&token_hash)
    .bind(user_id)
    .execute(&state.db)
    .await;

    let _ = sqlx::query(
        "INSERT INTO user_audit_logs (user_id, email, event_type, page, status, reason) VALUES ($1, $2, 'login_success', '/dashboard', 'ok', $3)",
    )
    .bind(user_id)
    .bind(&email)
    .bind(if client_ip.is_empty() { "Session started".to_string() } else { format!("IP: {}", client_ip) })
    .execute(&state.db)
    .await;

    let pages = if role == "admin" {
        default_pages_for_role("admin")
    } else {
        sqlx::query_scalar::<_, serde_json::Value>(
            "SELECT pages FROM user_permissions WHERE user_id = $1",
        )
        .bind(user_id)
        .fetch_optional(&state.db)
        .await
        .ok()
        .flatten()
        .and_then(|v| serde_json::from_value::<Vec<String>>(v).ok())
        .unwrap_or_else(|| default_pages_for_role(&role))
    };

    let auth_user = AuthUser {
        id: user_id,
        email: email.clone(),
        name: name.clone(),
        role: role.clone(),
        pages: pages.clone(),
        admin_unlocked,
        token_hash,
    };
    cache_session_redis(&state, &token, &auth_user).await;

    let mut headers = HeaderMap::new();
    headers.insert(
        header::SET_COOKIE,
        build_auth_cookie(&state.config.auth_cookie, &token, 7 * 86400),
    );

    (
        StatusCode::OK,
        headers,
        Json(json!({
            "success": true,
            "token": token,
            "user": {
                "id": user_id,
                "name": name,
                "email": email,
                "role": role,
                "pages": pages,
                "avatarUrl": avatar_url,
                "pairingToken": pairing_token,
                "pairingUserId": pairing_user_id,
                "adminUnlocked": admin_unlocked,
            }
        })),
    )
}

async fn session(State(state): State<AppState>, auth: AuthUser) -> impl IntoResponse {
    let extra = sqlx::query_as::<_, (Option<String>, Option<String>, Option<String>)>(
        "SELECT avatar_url, pairing_token, pairing_user_id FROM users WHERE id = $1",
    )
    .bind(auth.id)
    .fetch_optional(&state.db)
    .await
    .ok()
    .flatten()
    .unwrap_or((None, None, None));

    (
        StatusCode::OK,
        Json(json!({
            "success": true,
            "authenticated": true,
            "adminUnlocked": auth.admin_unlocked,
            "user": {
                "id": auth.id,
                "email": auth.email,
                "name": auth.name,
                "role": auth.role,
                "pages": auth.pages,
                "avatarUrl": extra.0,
                "pairingToken": extra.1,
                "pairingUserId": extra.2,
                "adminUnlocked": auth.admin_unlocked,
            }
        })),
    )
}

async fn me(State(state): State<AppState>, auth: AuthUser) -> impl IntoResponse {
    session(State(state), auth).await
}

async fn logout(
    State(state): State<AppState>,
    req_parts: axum::http::request::Parts,
) -> impl IntoResponse {
    if let Some(token) = extract_token_from_parts(&req_parts, &state.config.auth_cookie) {
        let token_hash = hash_sha256_prefixed(&token);
        let _ = sqlx::query(
            "UPDATE users SET current_page = '', auth_token_hash = '' WHERE auth_token_hash = $1",
        )
        .bind(&token_hash)
        .execute(&state.db)
        .await;
        let redis_key = format!("zenvora:sess:{}", hash_sha256_hex(&token));
        if let Ok(mut conn) = state.redis.get().await {
            if let Ok(Some(cached)) = deadpool_redis::redis::cmd("GET")
                .arg(&redis_key)
                .query_async::<Option<String>>(&mut conn)
                .await
            {
                if let Ok(u) = serde_json::from_str::<AuthUser>(&cached) {
                    let _ = sqlx::query(
                        "INSERT INTO user_audit_logs (user_id, email, event_type, page, status, reason) VALUES ($1, $2, 'logout', '/', 'ok', 'User logged out')",
                    )
                    .bind(u.id)
                    .bind(&u.email)
                    .execute(&state.db)
                    .await;
                }
            }
            let _: Result<(), _> = deadpool_redis::redis::cmd("DEL")
                .arg(&redis_key)
                .query_async(&mut conn)
                .await;
        }
    }

    let mut headers = HeaderMap::new();
    headers.insert(
        header::SET_COOKIE,
        build_auth_cookie(&state.config.auth_cookie, "", 0),
    );
    (StatusCode::OK, headers, Json(json!({ "success": true })))
}

async fn verify_admin_pin(
    State(state): State<AppState>,
    auth: AuthUser,
    Json(body): Json<AdminPinReq>,
) -> impl IntoResponse {
    if auth.role != "admin" {
        return (
            StatusCode::FORBIDDEN,
            HeaderMap::new(),
            Json(json!({ "success": false, "message": "Admin access required." })),
        );
    }

    if body.pin.trim() != state.config.admin_pin {
        return (
            StatusCode::UNAUTHORIZED,
            HeaderMap::new(),
            Json(json!({ "success": false, "message": "Invalid admin PIN." })),
        );
    }

    let token = match sign_user_jwt(
        &state.config.jwt_secret,
        auth.id,
        &auth.email,
        &auth.name,
        &auth.role,
        true,
    ) {
        Ok(t) => t,
        Err(_) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                HeaderMap::new(),
                Json(json!({ "success": false, "message": "Token generation failed." })),
            );
        }
    };
    let token_hash = hash_sha256_prefixed(&token);
    let _ = sqlx::query("UPDATE users SET auth_token_hash = $1 WHERE id = $2")
        .bind(&token_hash)
        .bind(auth.id)
        .execute(&state.db)
        .await;

    let mut updated = auth.clone();
    updated.admin_unlocked = true;
    updated.token_hash = token_hash;
    cache_session_redis(&state, &token, &updated).await;

    let mut headers = HeaderMap::new();
    headers.insert(
        header::SET_COOKIE,
        build_auth_cookie(&state.config.auth_cookie, &token, 7 * 86400),
    );
    (
        StatusCode::OK,
        headers,
        Json(json!({ "success": true, "adminUnlocked": true })),
    )
}

async fn ws_ticket(State(state): State<AppState>, auth: AuthUser) -> impl IntoResponse {
    match sign_user_jwt(
        &state.config.jwt_secret,
        auth.id,
        &auth.email,
        &auth.name,
        &auth.role,
        auth.admin_unlocked,
    ) {
        Ok(ticket) => (
            StatusCode::OK,
            Json(json!({ "success": true, "ticket": ticket, "token": ticket })),
        ),
        Err(_) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "success": false, "message": "Failed to mint ws ticket" })),
        ),
    }
}

#[derive(Deserialize)]
struct RegisterAgentReq {
    #[serde(rename = "deviceId")]
    device_id: String,
    label: Option<String>,
    platform: Option<String>,
}

async fn pair_agent(
    State(state): State<AppState>,
    Json(body): Json<serde_json::Value>,
) -> impl IntoResponse {
    let pairing_token = body
        .get("pairingToken")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let pairing_user_id = body
        .get("pairingUserId")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let device_id = body
        .get("deviceId")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let hostname = body
        .get("hostname")
        .or_else(|| body.get("label"))
        .and_then(|v| v.as_str())
        .unwrap_or(&device_id)
        .to_string();
    let platform = body
        .get("platform")
        .and_then(|v| v.as_str())
        .unwrap_or("unknown")
        .to_string();

    if pairing_token.is_empty() || device_id.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "success": false, "message": "pairingToken and deviceId are required" })),
        );
    }

    let user_row = if pairing_user_id.is_empty() {
        sqlx::query_scalar::<_, Uuid>("SELECT id FROM users WHERE pairing_token = $1")
            .bind(&pairing_token)
            .fetch_optional(&state.db)
            .await
            .ok()
            .flatten()
    } else {
        sqlx::query_scalar::<_, Uuid>(
            "SELECT id FROM users WHERE pairing_token = $1 AND pairing_user_id = $2",
        )
        .bind(&pairing_token)
        .bind(&pairing_user_id)
        .fetch_optional(&state.db)
        .await
        .ok()
        .flatten()
    };

    let Some(user_id) = user_row else {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "success": false, "message": "Invalid pairingToken or pairingUserId" })),
        );
    };

    let agent_token = format!("zva_{}", Uuid::new_v4().simple());
    let token_hash = hash_sha256_prefixed(&agent_token);

    let _ = sqlx::query(
        "INSERT INTO agent_credentials (device_id, user_id, label, token_hash, platform, revoked)
         VALUES ($1, $2, $3, $4, $5, FALSE)
         ON CONFLICT (device_id) DO UPDATE SET
           user_id = EXCLUDED.user_id,
           label = EXCLUDED.label,
           token_hash = EXCLUDED.token_hash,
           platform = EXCLUDED.platform,
           revoked = FALSE",
    )
    .bind(&device_id)
    .bind(user_id)
    .bind(&hostname)
    .bind(&token_hash)
    .bind(&platform)
    .execute(&state.db)
    .await;

    let _ = sqlx::query(
        "INSERT INTO devices (device_id, user_id, hostname, platform, last_seen, updated_at)
         VALUES ($1, $2, $3, $4, NOW(), NOW())
         ON CONFLICT (device_id) DO UPDATE SET
           user_id = EXCLUDED.user_id,
           hostname = EXCLUDED.hostname,
           platform = EXCLUDED.platform,
           last_seen = NOW(),
           updated_at = NOW()",
    )
    .bind(&device_id)
    .bind(user_id)
    .bind(&hostname)
    .bind(&platform)
    .execute(&state.db)
    .await;

    let gw_url = format!("{}/ws/gateway", state.config.app_url.replacen("http", "ws", 1));
    (
        StatusCode::OK,
        Json(json!({
            "success": true,
            "agentToken": agent_token,
            "gatewayUrl": gw_url
        })),
    )
}

async fn pair_agent_admin(
    State(state): State<AppState>,
    Json(body): Json<serde_json::Value>,
) -> impl IntoResponse {
    let device_id = body
        .get("deviceId")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if device_id.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "success": false, "message": "deviceId is required" })),
        );
    }
    let hostname = body
        .get("hostname")
        .or_else(|| body.get("label"))
        .and_then(|v| v.as_str())
        .unwrap_or(&device_id)
        .to_string();
    let platform = body
        .get("platform")
        .and_then(|v| v.as_str())
        .unwrap_or("android")
        .to_string();

    let admin_id = sqlx::query_scalar::<_, Uuid>(
        "SELECT id FROM users WHERE role = 'admin' AND is_blocked = FALSE ORDER BY created_at ASC LIMIT 1",
    )
    .fetch_optional(&state.db)
    .await
    .ok()
    .flatten();

    let Some(user_id) = admin_id else {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "success": false, "message": "No active admin user found" })),
        );
    };

    let agent_token = format!("zva_{}", Uuid::new_v4().simple());
    let token_hash = hash_sha256_prefixed(&agent_token);

    let _ = sqlx::query(
        "INSERT INTO agent_credentials (device_id, user_id, label, token_hash, platform, revoked)
         VALUES ($1, $2, $3, $4, $5, FALSE)
         ON CONFLICT (device_id) DO UPDATE SET
           user_id = EXCLUDED.user_id,
           label = EXCLUDED.label,
           token_hash = EXCLUDED.token_hash,
           platform = EXCLUDED.platform,
           revoked = FALSE",
    )
    .bind(&device_id)
    .bind(user_id)
    .bind(&hostname)
    .bind(&token_hash)
    .bind(&platform)
    .execute(&state.db)
    .await;

    let _ = sqlx::query(
        "INSERT INTO devices (device_id, user_id, hostname, platform, last_seen, updated_at)
         VALUES ($1, $2, $3, $4, NOW(), NOW())
         ON CONFLICT (device_id) DO UPDATE SET
           user_id = EXCLUDED.user_id,
           hostname = EXCLUDED.hostname,
           platform = EXCLUDED.platform,
           last_seen = NOW(),
           updated_at = NOW()",
    )
    .bind(&device_id)
    .bind(user_id)
    .bind(&hostname)
    .bind(&platform)
    .execute(&state.db)
    .await;

    let gw_url = format!("{}/ws/gateway", state.config.app_url.replacen("http", "ws", 1));
    (
        StatusCode::OK,
        Json(json!({
            "success": true,
            "agentToken": agent_token,
            "deviceId": device_id,
            "gatewayUrl": gw_url
        })),
    )
}

async fn register_agent(
    State(state): State<AppState>,
    auth: AuthUser,
    Json(body): Json<RegisterAgentReq>,
) -> impl IntoResponse {
    let device_id = body.device_id.trim().to_string();
    if device_id.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "success": false, "message": "deviceId is required" })),
        );
    }
    let raw_token = format!("zva_{}", Uuid::new_v4().simple());
    let token_hash = hash_sha256_prefixed(&raw_token);
    let label = body.label.unwrap_or_else(|| device_id.clone());
    let platform = body.platform.unwrap_or_else(|| "unknown".to_string());

    let _ = sqlx::query(
        "INSERT INTO agent_credentials (device_id, user_id, label, token_hash, platform, revoked)
         VALUES ($1, $2, $3, $4, $5, FALSE)
         ON CONFLICT (device_id) DO UPDATE SET
           user_id = EXCLUDED.user_id,
           label = EXCLUDED.label,
           token_hash = EXCLUDED.token_hash,
           platform = EXCLUDED.platform,
           revoked = FALSE",
    )
    .bind(&device_id)
    .bind(auth.id)
    .bind(&label)
    .bind(&token_hash)
    .bind(&platform)
    .execute(&state.db)
    .await;

    (
        StatusCode::CREATED,
        Json(json!({
            "success": true,
            "deviceId": device_id,
            "token": raw_token,
            "label": label,
            "platform": platform
        })),
    )
}

async fn rotate_pairing(State(state): State<AppState>, auth: AuthUser) -> impl IntoResponse {
    let pt = random_pairing_token();
    let puid = random_pairing_user_id();
    let _ = sqlx::query(
        "UPDATE users SET pairing_token = $1, pairing_user_id = $2, updated_at = NOW() WHERE id = $3",
    )
    .bind(&pt)
    .bind(&puid)
    .bind(auth.id)
    .execute(&state.db)
    .await;

    Json(json!({
        "success": true,
        "code": 206,
        "pairingToken": pt,
        "pairingUserId": puid,
        "user": {
            "id": auth.id,
            "pairingToken": pt,
            "pairingUserId": puid
        }
    }))
}

async fn update_pairing(
    State(state): State<AppState>,
    auth: AuthUser,
    Json(body): Json<PairingUpdateReq>,
) -> impl IntoResponse {
    let pt = body
        .pairing_token
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(random_pairing_token);
    let puid = body
        .pairing_user_id
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(random_pairing_user_id);

    let taken: Option<(Uuid,)> = sqlx::query_as(
        "SELECT id FROM users WHERE id <> $1 AND (pairing_token = $2 OR pairing_user_id = $3) LIMIT 1",
    )
    .bind(auth.id)
    .bind(&pt)
    .bind(&puid)
    .fetch_optional(&state.db)
    .await
    .ok()
    .flatten();

    if taken.is_some() {
        return (
            StatusCode::CONFLICT,
            Json(json!({
                "success": false,
                "message": "Already taken by another user. Please choose different pairing tokens."
            })),
        );
    }

    let res = sqlx::query(
        "UPDATE users SET pairing_token = $1, pairing_user_id = $2, updated_at = NOW() WHERE id = $3",
    )
    .bind(&pt)
    .bind(&puid)
    .bind(auth.id)
    .execute(&state.db)
    .await;

    match res {
        Ok(_) => (
            StatusCode::OK,
            Json(json!({
                "success": true,
                "code": 207,
                "pairingToken": pt,
                "pairingUserId": puid,
                "user": { "id": auth.id, "pairingToken": pt, "pairingUserId": puid }
            })),
        ),
        Err(e) => (
            StatusCode::CONFLICT,
            Json(json!({ "success": false, "message": format!("Pairing update failed: {}", e) })),
        ),
    }
}

async fn forgot_password(
    State(state): State<AppState>,
    Json(body): Json<serde_json::Value>,
) -> impl IntoResponse {
    let email = body
        .get("email")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_lowercase();
    if email.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "success": false, "message": "Email is required." })),
        );
    }

    let user_row = sqlx::query_as::<_, (Uuid, Option<String>)>(
        "SELECT id, name FROM users WHERE email = $1 LIMIT 1",
    )
    .bind(&email)
    .fetch_optional(&state.db)
    .await
    .ok()
    .flatten();
    let Some((_uid, user_name_opt)) = user_row else {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "success": false, "message": "No account found with that email." })),
        );
    };
    let user_name = user_name_opt
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "there".to_string());

    let otp: String = {
        use rand::Rng;
        let n: u32 = rand::thread_rng().gen_range(100000..=999999);
        n.to_string()
    };

    let otp_key = format!("zenvora:otp:{}", email);
    if let Ok(mut conn) = state.redis.get().await {
        let _: Result<(), _> = deadpool_redis::redis::cmd("SETEX")
            .arg(&otp_key)
            .arg(600)
            .arg(&otp)
            .query_async(&mut conn)
            .await;
    }

    tracing::info!("Password reset OTP for {}: {}", email, otp);

    let smtp_host = std::env::var("SMTP_HOST").unwrap_or_default();
    let smtp_port = std::env::var("SMTP_PORT").unwrap_or_else(|_| "587".to_string());
    let smtp_user = std::env::var("SMTP_USER").unwrap_or_default();
    let smtp_pass = std::env::var("SMTP_PASS").unwrap_or_default();
    if !smtp_host.is_empty() && !smtp_user.is_empty() && !smtp_pass.is_empty() {
        let to_email = email.clone();
        let app_url = std::env::var("NEXT_PUBLIC_APP_URL")
            .or_else(|_| std::env::var("ZENVORA_API_URL"))
            .unwrap_or_else(|_| "http://10.100.100.70:3000".to_string())
            .trim_end_matches('/')
            .to_string();
        let from_name = std::env::var("SMTP_FROM_NAME").unwrap_or_else(|_| "Zenvora".to_string());
        let from_email = std::env::var("SMTP_FROM")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| smtp_user.clone());
        let text_body = build_password_reset_email_text(&user_name, &otp, &app_url);
        let html_body = build_password_reset_email_html(&user_name, &otp, &app_url, &email);
        tokio::spawn(async move {
            let py = "import os,smtplib;from email.message import EmailMessage;m=EmailMessage();m['Subject']='Your Zenvora password reset code';m['From']=f\"{os.environ['FN']} <{os.environ['FE']}>\";m['To']=os.environ['T'];m.set_content(os.environ['TXT']);m.add_alternative(os.environ['HTML'],subtype='html');s=smtplib.SMTP(os.environ['H'],int(os.environ['P']),timeout=10);s.starttls();s.login(os.environ['U'],os.environ['K']);s.send_message(m);s.quit()";
            let _ = tokio::process::Command::new("python3")
                .arg("-c")
                .arg(py)
                .env("H", smtp_host)
                .env("P", smtp_port)
                .env("U", smtp_user)
                .env("K", smtp_pass)
                .env("FN", from_name)
                .env("FE", from_email)
                .env("T", to_email)
                .env("TXT", text_body)
                .env("HTML", html_body)
                .output()
                .await;
        });
    }

    (
        StatusCode::OK,
        Json(json!({
            "success": true,
            "code": 308,
            "message": "Recovery OTP sent to your email."
        })),
    )
}

async fn verify_otp(
    State(state): State<AppState>,
    Json(body): Json<serde_json::Value>,
) -> impl IntoResponse {
    let email = body
        .get("email")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_lowercase();
    let otp = body
        .get("otp")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();

    if email.is_empty() || otp.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "success": false, "message": "Email and OTP are required." })),
        );
    }

    let otp_key = format!("zenvora:otp:{}", email);
    let stored: Option<String> = if let Ok(mut conn) = state.redis.get().await {
        deadpool_redis::redis::cmd("GET")
            .arg(&otp_key)
            .query_async(&mut conn)
            .await
            .ok()
            .flatten()
    } else {
        None
    };

    if stored.as_deref() != Some(otp.as_str()) {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "success": false, "message": "Invalid or expired OTP code." })),
        );
    }

    (
        StatusCode::OK,
        Json(json!({
            "success": true,
            "code": 203,
            "message": "OTP verified."
        })),
    )
}

async fn reset_password(
    State(state): State<AppState>,
    Json(body): Json<serde_json::Value>,
) -> impl IntoResponse {
    let email = body
        .get("email")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_lowercase();
    let otp = body
        .get("otp")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let new_pw = body
        .get("newPassword")
        .or_else(|| body.get("password"))
        .and_then(|v| v.as_str())
        .unwrap_or("");

    if email.is_empty() || otp.is_empty() || new_pw.len() < 6 {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "success": false, "message": "Email, 6-digit OTP, and password (min 6 chars) are required." })),
        );
    }

    let otp_key = format!("zenvora:otp:{}", email);
    let stored: Option<String> = if let Ok(mut conn) = state.redis.get().await {
        deadpool_redis::redis::cmd("GET")
            .arg(&otp_key)
            .query_async(&mut conn)
            .await
            .ok()
            .flatten()
    } else {
        None
    };

    if stored.as_deref() != Some(otp.as_str()) {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "success": false, "message": "Invalid or expired OTP code." })),
        );
    }

    let Ok(pw_hash) = bcrypt::hash(new_pw, bcrypt::DEFAULT_COST) else {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "success": false, "message": "Password hashing failed." })),
        );
    };

    let _ = sqlx::query("UPDATE users SET password_hash = $1, auth_token_hash = '', updated_at = NOW() WHERE email = $2")
        .bind(&pw_hash)
        .bind(&email)
        .execute(&state.db)
        .await;

    if let Ok(mut conn) = state.redis.get().await {
        let _: Result<(), _> = deadpool_redis::redis::cmd("DEL")
            .arg(&otp_key)
            .query_async(&mut conn)
            .await;
    }

    (
        StatusCode::OK,
        Json(json!({
            "success": true,
            "code": 203,
            "message": "Password reset successfully."
        })),
    )
}

fn escape_html_email(input: &str) -> String {
    input
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&#39;")
}

fn zenvora_logo_html(size: u32) -> String {
    let cx = size as f64 / 2.0;
    let r1 = size as f64 * 0.45;
    let r2 = size as f64 * 0.35;
    let r3 = size as f64 * 0.25;
    let dot_r = size as f64 * 0.08;
    format!(
        r##"<table role="presentation" cellpadding="0" cellspacing="0" border="0">
      <tr>
        <td align="center" valign="middle" width="{size}" height="{size}">
          <svg xmlns="http://www.w3.org/2000/svg" width="{size}" height="{size}" viewBox="0 0 {size} {size}" aria-hidden="true">
            <circle cx="{cx}" cy="{cx}" r="{r1}" fill="none" stroke="#52525b" stroke-width="1.5" opacity="0.4"/>
            <circle cx="{cx}" cy="{cx}" r="{r2}" fill="none" stroke="#52525b" stroke-width="1.75" opacity="0.65"/>
            <circle cx="{cx}" cy="{cx}" r="{r3}" fill="none" stroke="#52525b" stroke-width="2" opacity="0.85"/>
            <circle cx="{cx}" cy="{cx}" r="{dot_r}" fill="#27272a"/>
          </svg>
        </td>
      </tr>
    </table>"##
    )
}

fn build_password_reset_email_html(name: &str, otp: &str, app_url: &str, email: &str) -> String {
    let safe_name = escape_html_email(name);
    let safe_otp = escape_html_email(otp);
    let safe_app_url = escape_html_email(app_url);
    let safe_verify_url = escape_html_email(&format!("{}/verify-otp?email={}", app_url, email));
    let year = chrono::Utc::now().format("%Y").to_string();
    let logo = zenvora_logo_html(56);

    let digits = safe_otp
        .chars()
        .map(|d| {
            format!(
                r##"<td align="center" valign="middle" style="width:44px;height:52px;border:1px solid #dcdbd7;font-family:'Courier New',Courier,monospace;font-size:26px;font-weight:700;color:#27272a;letter-spacing:0;">{d}</td>"##
            )
        })
        .collect::<Vec<_>>()
        .join(r#"<td width="6"></td>"#);

    format!(
        r##"<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<meta name="color-scheme" content="light"/>
<meta name="supported-color-schemes" content="light"/>
<title>Zenvora Password Reset</title>
</head>
<body style="margin:0;padding:0;-webkit-text-size-adjust:100%;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="padding:40px 16px;">
  <tr>
    <td align="center">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:520px;">
        
        <!-- Header -->
        <tr>
          <td style="padding:36px 32px;text-align:center;border-bottom:1px solid #dcdbd7;">
            <table role="presentation" cellpadding="0" cellspacing="0" border="0" align="center" style="margin:0 auto 16px;">
              <tr>
                <td align="center">{logo}</td>
              </tr>
            </table>
            <p style="margin:0;font-family:'Helvetica Neue',Helvetica,Arial,sans-serif;font-size:24px;font-weight:700;color:#27272a;letter-spacing:0.05em;text-transform:uppercase;">Zenvora</p>
            <p style="margin:6px 0 0;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif;font-size:11px;color:#71717a;letter-spacing:0.2em;text-transform:uppercase;">Remote Device Control</p>
          </td>
        </tr>

        <!-- Body -->
        <tr>
          <td style="padding:36px 32px 16px;">
            <p style="margin:0 0 10px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif;font-size:12px;font-weight:700;color:#71717a;text-transform:uppercase;letter-spacing:0.15em;">Password Reset</p>
            <h1 style="margin:0 0 16px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif;font-size:22px;line-height:1.3;color:#27272a;font-weight:600;">Hi {safe_name},</h1>
            <p style="margin:0 0 28px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif;font-size:15px;line-height:1.6;color:#52525b;">
              Use the verification code below to reset your Zenvora account password. This code expires in <strong style="color:#27272a;">10 minutes</strong>.
            </p>

            <!-- OTP Code Display -->
            <table role="presentation" cellpadding="0" cellspacing="0" border="0" align="center" style="margin:0 auto 20px;">
              <tr>{digits}</tr>
            </table>

            <!-- Single-Click Copy Code Strip with SVG Icon -->
            <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border:1px solid #dcdbd7;margin-bottom:20px;">
              <tr>
                <td style="padding:10px 14px;">
                  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
                    <tr>
                      <td valign="middle" align="left">
                        <span style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif;font-size:11px;color:#71717a;text-transform:uppercase;letter-spacing:0.08em;font-weight:600;">Copy Code</span>
                      </td>
                      <td valign="middle" align="right">
                        <table role="presentation" cellpadding="0" cellspacing="0" border="0">
                          <tr>
                            <td valign="middle" style="padding-right:6px;">
                              <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#52525b" stroke-width="2" stroke-linecap="square" stroke-linejoin="miter" style="display:block;">
                                <rect x="9" y="9" width="13" height="13" fill="none"></rect>
                                <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path>
                              </svg>
                            </td>
                            <td valign="middle">
                              <span style="font-family:'Courier New',Courier,monospace;font-size:15px;font-weight:700;color:#27272a;letter-spacing:2px;-webkit-user-select:all;user-select:all;cursor:pointer;">{safe_otp}</span>
                            </td>
                          </tr>
                        </table>
                      </td>
                    </tr>
                  </table>
                </td>
              </tr>
            </table>

            <!-- Notice Box -->
            <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border:1px solid #dcdbd7;margin-bottom:8px;">
              <tr>
                <td style="padding:14px 16px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif;font-size:13px;line-height:1.5;color:#52525b;">
                  Enter this code on the verification screen. Never share this code with anyone — Zenvora support will never ask for it.
                </td>
              </tr>
            </table>
          </td>
        </tr>

        <!-- CTA Button -->
        <tr>
          <td align="center" style="padding:12px 32px 32px;">
            <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
              <tr>
                <td align="center" style="border:1px solid #dcdbd7;">
                  <a href="{safe_verify_url}" style="display:block;color:#27272a;text-decoration:none;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif;font-size:14px;font-weight:700;padding:14px 32px;border:1px solid #dcdbd7;box-sizing:border-box;">Continue to Verification &rarr;</a>
                </td>
              </tr>
            </table>
          </td>
        </tr>

        <!-- Footer -->
        <tr>
          <td style="padding:24px 32px;border-top:1px solid #dcdbd7;text-align:center;">
            <p style="margin:0 0 8px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif;font-size:12px;line-height:1.5;color:#71717a;">
              If you did not request a password reset, you can safely ignore this email.
            </p>
            <p style="margin:0;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif;font-size:11px;color:#71717a;">
              &copy; {year} Zenvora &middot; <a href="{safe_app_url}" style="color:#52525b;text-decoration:underline;">{safe_app_url}</a>
            </p>
          </td>
        </tr>

      </table>
    </td>
  </tr>
</table>
</body>
</html>"##
    )
}

fn build_password_reset_email_text(name: &str, otp: &str, app_url: &str) -> String {
    format!(
        "Zenvora — Password Reset\n\nHi {name},\n\nYour verification code: {otp}\n\nThis code expires in 10 minutes.\n\nContinue at: {app_url}/verify-otp\n\nIf you did not request this, ignore this email."
    )
}
