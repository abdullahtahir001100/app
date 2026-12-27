use axum::{
    async_trait,
    extract::FromRequestParts,
    http::{header, request::Parts, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use jsonwebtoken::{decode, encode, DecodingKey, EncodingKey, Header, Validation};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::state::AppState;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct JwtClaims {
    pub sub: String,
    pub email: String,
    pub name: String,
    pub role: String,
    #[serde(default)]
    pub admin_unlocked: bool,
    pub exp: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AuthUser {
    pub id: Uuid,
    pub email: String,
    pub name: String,
    pub role: String,
    pub pages: Vec<String>,
    pub admin_unlocked: bool,
    pub token_hash: String,
}

pub fn hash_sha256_prefixed(input: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(input.as_bytes());
    format!("sha256:{}", hex::encode(hasher.finalize()))
}

pub fn hash_sha256_hex(input: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(input.as_bytes());
    hex::encode(hasher.finalize())
}

pub fn default_pages_for_role(role: &str) -> Vec<String> {
    if role == "admin" {
        vec![
            "dashboard",
            "devices",
            "devices.any",
            "screen",
            "camera",
            "files",
            "shell",
            "notifications",
            "logs",
            "settings",
            "fleet",
            "ops",
            "apps",
            "usage",
            "phone",
            "mcp",
            "admin",
            "console",
            "architecture",
        ]
        .into_iter()
        .map(String::from)
        .collect()
    } else {
        vec!["dashboard", "devices", "settings"]
            .into_iter()
            .map(String::from)
            .collect()
    }
}

pub fn sign_user_jwt(
    secret: &str,
    user_id: Uuid,
    email: &str,
    name: &str,
    role: &str,
    admin_unlocked: bool,
) -> anyhow::Result<String> {
    let exp = (chrono::Utc::now() + chrono::Duration::days(7)).timestamp() as usize;
    let claims = JwtClaims {
        sub: user_id.to_string(),
        email: email.to_string(),
        name: name.to_string(),
        role: role.to_string(),
        admin_unlocked,
        exp,
    };
    let token = encode(
        &Header::default(),
        &claims,
        &EncodingKey::from_secret(secret.as_bytes()),
    )?;
    Ok(token)
}

pub fn extract_token_from_parts(parts: &Parts, cookie_name: &str) -> Option<String> {
    if let Some(auth_hdr) = parts.headers.get(header::AUTHORIZATION) {
        if let Ok(val) = auth_hdr.to_str() {
            if let Some(bearer) = val.strip_prefix("Bearer ") {
                let trimmed = bearer.trim();
                if !trimmed.is_empty() {
                    return Some(trimmed.to_string());
                }
            }
        }
    }

    if let Some(mcp_hdr) = parts.headers.get("x-mcp-token") {
        if let Ok(val) = mcp_hdr.to_str() {
            let trimmed = val.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }

    if let Some(query) = parts.uri.query() {
        for pair in query.split('&') {
            let mut kv = pair.splitn(2, '=');
            if let (Some(k), Some(v)) = (kv.next(), kv.next()) {
                if k == "token" && !v.trim().is_empty() {
                    return Some(v.trim().to_string());
                }
            }
        }
    }

    if let Some(cookie_hdr) = parts.headers.get(header::COOKIE) {
        if let Ok(cookie_str) = cookie_hdr.to_str() {
            for pair in cookie_str.split(';') {
                let mut kv = pair.trim().splitn(2, '=');
                if let (Some(k), Some(v)) = (kv.next(), kv.next()) {
                    if k.trim() == cookie_name && !v.trim().is_empty() {
                        return Some(v.trim().to_string());
                    }
                }
            }
        }
    }
    None
}

pub struct AuthRejection {
    pub status: StatusCode,
    pub message: String,
    pub reason: &'static str,
}

impl IntoResponse for AuthRejection {
    fn into_response(self) -> Response {
        (
            self.status,
            Json(json!({
                "success": false,
                "authenticated": false,
                "code": 310,
                "reason": self.reason,
                "message": self.message
            })),
        )
            .into_response()
    }
}

#[async_trait]
impl FromRequestParts<AppState> for AuthUser {
    type Rejection = AuthRejection;

    async fn from_request_parts(
        parts: &mut Parts,
        state: &AppState,
    ) -> Result<Self, Self::Rejection> {
        let token = extract_token_from_parts(parts, &state.config.auth_cookie).ok_or_else(|| {
            AuthRejection {
                status: StatusCode::UNAUTHORIZED,
                message: "Authentication required.".to_string(),
                reason: "missing_token",
            }
        })?;

        if token.starts_with("zmcp_") || token.starts_with("zv_mcp_") {
            let token_hash = hash_sha256_prefixed(&token);
            let row = sqlx::query_as::<_, (Uuid, Uuid, String, String, String, bool)>(
                "SELECT m.id, u.id, u.email, u.name, u.role, u.is_blocked
                 FROM mcp_tokens m
                 JOIN users u ON u.id = m.user_id
                 WHERE m.token_hash = $1
                   AND m.revoked_at IS NULL
                   AND (m.expires_at IS NULL OR m.expires_at > NOW())
                 LIMIT 1",
            )
            .bind(&token_hash)
            .fetch_optional(&state.db)
            .await
            .map_err(|_| AuthRejection {
                status: StatusCode::INTERNAL_SERVER_ERROR,
                message: "Database error.".to_string(),
                reason: "db_error",
            })?
            .ok_or_else(|| AuthRejection {
                status: StatusCode::UNAUTHORIZED,
                message: "Invalid or revoked MCP token.".to_string(),
                reason: "mcp_token_invalid",
            })?;

            let (tok_id, uid, email, name, role, is_blocked) = row;
            if is_blocked {
                return Err(AuthRejection {
                    status: StatusCode::FORBIDDEN,
                    message: "Account is blocked.".to_string(),
                    reason: "account_blocked",
                });
            }
            let db_clone = state.db.clone();
            tokio::spawn(async move {
                let _ = sqlx::query("UPDATE mcp_tokens SET last_used_at = NOW() WHERE id = $1")
                    .bind(tok_id)
                    .execute(&db_clone)
                    .await;
            });
            let is_admin = role == "admin";
            return Ok(AuthUser {
                id: uid,
                email,
                name,
                role,
                pages: Vec::new(),
                admin_unlocked: is_admin,
                token_hash,
            });
        }

        let claims = decode::<JwtClaims>(
            &token,
            &DecodingKey::from_secret(state.config.jwt_secret.as_bytes()),
            &Validation::default(),
        )
        .map_err(|_| AuthRejection {
            status: StatusCode::UNAUTHORIZED,
            message: "Invalid or expired session.".to_string(),
            reason: "session_invalid",
        })?
        .claims;

        let token_hash = hash_sha256_prefixed(&token);
        let redis_key = format!("zenvora:sess:{}", hash_sha256_hex(&token));

        // 1. Fast path: check Redis session cache (~0.2ms)
        if let Ok(mut conn) = state.redis.get().await {
            if let Ok(Some(cached_json)) = deadpool_redis::redis::cmd("GET")
                .arg(&redis_key)
                .query_async::<Option<String>>(&mut conn)
                .await
            {
                if let Ok(cached_user) = serde_json::from_str::<AuthUser>(&cached_json) {
                    if cached_user.token_hash == token_hash {
                        let block_key = format!("zenvora:blocked:{}", cached_user.id);
                        let is_blk: Option<String> = deadpool_redis::redis::cmd("GET")
                            .arg(&block_key)
                            .query_async(&mut conn)
                            .await
                            .ok()
                            .flatten();
                        if is_blk.is_some() {
                            return Err(AuthRejection {
                                status: StatusCode::FORBIDDEN,
                                message: "Account is blocked.".to_string(),
                                reason: "account_blocked",
                            });
                        }
                        return Ok(cached_user);
                    }
                }
            }
        }

        // 2. Fallback: verify against PostgreSQL and populate Redis cache
        let user_id = Uuid::parse_str(&claims.sub).map_err(|_| AuthRejection {
            status: StatusCode::UNAUTHORIZED,
            message: "Invalid user ID.".to_string(),
            reason: "session_invalid",
        })?;

        let row = sqlx::query_as::<_, (Uuid, String, String, String, bool, String)>(
            "SELECT id, email, name, role, is_blocked, auth_token_hash FROM users WHERE id = $1",
        )
        .bind(user_id)
        .fetch_optional(&state.db)
        .await
        .map_err(|_| AuthRejection {
            status: StatusCode::INTERNAL_SERVER_ERROR,
            message: "Database error.".to_string(),
            reason: "db_error",
        })?
        .ok_or_else(|| AuthRejection {
            status: StatusCode::UNAUTHORIZED,
            message: "Account not found.".to_string(),
            reason: "session_invalid",
        })?;

        let (id, email, name, role, is_blocked, db_token_hash) = row;
        if is_blocked || (!db_token_hash.is_empty() && db_token_hash != token_hash) {
            return Err(AuthRejection {
                status: StatusCode::UNAUTHORIZED,
                message: "Signed in elsewhere — this session was closed.".to_string(),
                reason: "session_invalid",
            });
        }

        let pages = if role == "admin" {
            default_pages_for_role("admin")
        } else {
            let perm_row = sqlx::query_scalar::<_, serde_json::Value>(
                "SELECT pages FROM user_permissions WHERE user_id = $1",
            )
            .bind(id)
            .fetch_optional(&state.db)
            .await
            .ok()
            .flatten();

            perm_row
                .and_then(|v| serde_json::from_value::<Vec<String>>(v).ok())
                .unwrap_or_else(|| default_pages_for_role(&role))
        };

        let admin_unlocked = if role == "admin" {
            claims.admin_unlocked
        } else {
            false
        };

        let auth_user = AuthUser {
            id,
            email,
            name,
            role,
            pages,
            admin_unlocked,
            token_hash,
        };

        if let Ok(mut conn) = state.redis.get().await {
            if let Ok(serialized) = serde_json::to_string(&auth_user) {
                let _: Result<(), _> = deadpool_redis::redis::cmd("SETEX")
                    .arg(&redis_key)
                    .arg(300) // 5-minute hot session cache
                    .arg(serialized)
                    .query_async(&mut conn)
                    .await;
            }
        }

        Ok(auth_user)
    }
}
