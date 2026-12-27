use std::env;

#[derive(Clone, Debug)]
pub struct AppConfig {
    pub host: String,
    pub port: u16,
    pub database_url: String,
    pub redis_url: String,
    pub jwt_secret: String,
    pub auth_cookie: String,
    pub admin_pin: String,
    pub google_client_id: String,
    pub google_client_secret: String,
    pub google_redirect_uri: String,
    pub app_url: String,
    pub openrouter_api_key: String,
    pub gemini_api_key: String,
}

impl AppConfig {
    pub fn from_env() -> anyhow::Result<Self> {
        let host = env::var("HOST").unwrap_or_else(|_| "0.0.0.0".to_string());
        let port = env::var("PORT")
            .unwrap_or_else(|_| "3001".to_string())
            .parse::<u16>()
            .unwrap_or(3001);
        let database_url = env::var("DATABASE_URL")
            .unwrap_or_else(|_| "postgres://localhost:5432/zenvora".to_string());
        let redis_url = env::var("REDIS_URL")
            .unwrap_or_else(|_| "redis://127.0.0.1:6379".to_string());
        let jwt_secret = env::var("JWT_SECRET")
            .unwrap_or_else(|_| "zenvora-rust-dev-secret-change-in-prod".to_string());
        let auth_cookie = env::var("AUTH_COOKIE").unwrap_or_else(|_| "auth_token".to_string());
        let admin_pin = env::var("ADMIN_PIN").unwrap_or_else(|_| "123456".to_string());
        let google_client_id = env::var("GOOGLE_CLIENT_ID").unwrap_or_default();
        let google_client_secret = env::var("GOOGLE_CLIENT_SECRET").unwrap_or_default();
        let app_url = env::var("NEXT_PUBLIC_APP_URL")
            .unwrap_or_else(|_| format!("http://127.0.0.1:{}", port))
            .trim_end_matches('/')
            .to_string();
        let google_redirect_uri = env::var("GOOGLE_REDIRECT_URI")
            .unwrap_or_else(|_| format!("{}/api/auth/google", app_url));
        let openrouter_api_key = env::var("OPENROUTER_API_KEY").unwrap_or_default();
        let gemini_api_key = env::var("GEMINI_API_KEY").unwrap_or_default();

        Ok(Self {
            host,
            port,
            database_url,
            redis_url,
            jwt_secret,
            auth_cookie,
            admin_pin,
            google_client_id,
            google_client_secret,
            google_redirect_uri,
            app_url,
            openrouter_api_key,
            gemini_api_key,
        })
    }
}
