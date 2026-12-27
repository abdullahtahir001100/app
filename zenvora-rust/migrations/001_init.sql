-- Zenvora Rust Server v2 — PostgreSQL + pgvector + Redis (AI-Training Ready)

CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- 1. Users & Auth
CREATE TABLE IF NOT EXISTS users (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name TEXT NOT NULL,
    email TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL DEFAULT '',
    role TEXT NOT NULL DEFAULT 'user', -- 'admin' | 'user'
    provider TEXT NOT NULL DEFAULT 'local', -- 'local' | 'google'
    google_id TEXT,
    avatar_url TEXT,
    email_verified BOOLEAN NOT NULL DEFAULT FALSE,
    is_blocked BOOLEAN NOT NULL DEFAULT FALSE,
    auth_token_hash TEXT NOT NULL DEFAULT '',
    pairing_token TEXT UNIQUE,
    pairing_user_id TEXT UNIQUE,
    last_login_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_users_email ON users (email);
CREATE INDEX IF NOT EXISTS idx_users_pairing_token ON users (pairing_token);

-- 2. Granular RBAC Permissions
CREATE TABLE IF NOT EXISTS user_permissions (
    user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    pages JSONB NOT NULL DEFAULT '["dashboard","devices","settings"]'::jsonb,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 3. Devices Registry (static/slow-changing metadata; live beats live in Redis & sync periodically)
CREATE TABLE IF NOT EXISTS devices (
    device_id TEXT PRIMARY KEY,
    user_id UUID REFERENCES users(id) ON DELETE SET NULL,
    hostname TEXT NOT NULL DEFAULT '',
    platform TEXT NOT NULL DEFAULT 'unknown',
    os_version TEXT NOT NULL DEFAULT '',
    app_version TEXT NOT NULL DEFAULT '',
    role TEXT NOT NULL DEFAULT 'AGENT',
    local_ip TEXT NOT NULL DEFAULT '',
    public_ip TEXT NOT NULL DEFAULT '',
    network TEXT NOT NULL DEFAULT '',
    battery SMALLINT,
    storage SMALLINT,
    capabilities JSONB NOT NULL DEFAULT '{}'::jsonb,
    lock_supported BOOLEAN NOT NULL DEFAULT FALSE,
    last_seen TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_devices_user_id ON devices (user_id);
CREATE INDEX IF NOT EXISTS idx_devices_last_seen ON devices (last_seen DESC);

-- 4. Agent Credentials (pairing & token auth)
CREATE TABLE IF NOT EXISTS agent_credentials (
    device_id TEXT PRIMARY KEY,
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    label TEXT NOT NULL DEFAULT '',
    token_hash TEXT NOT NULL,
    platform TEXT NOT NULL DEFAULT 'unknown',
    revoked BOOLEAN NOT NULL DEFAULT FALSE,
    last_used_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_agent_credentials_user_id ON agent_credentials (user_id);

-- 5. High-Volume Telemetry / Activity Logs (Time-series + AI feature extraction)
CREATE TABLE IF NOT EXISTS device_activity_logs (
    id BIGSERIAL PRIMARY KEY,
    user_id UUID REFERENCES users(id) ON DELETE SET NULL,
    device_id TEXT NOT NULL,
    event_type TEXT NOT NULL, -- 'app_open' | 'app_close' | 'charging' | 'screen' | 'browser' | 'call' | 'sms' | 'location'
    app_name TEXT,
    package_name TEXT,
    title TEXT,
    url TEXT,
    payload JSONB NOT NULL DEFAULT '{}'::jsonb,
    recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_activity_device_time ON device_activity_logs (device_id, recorded_at DESC);
CREATE INDEX IF NOT EXISTS idx_activity_user_time ON device_activity_logs (user_id, recorded_at DESC);
CREATE INDEX IF NOT EXISTS idx_activity_type_time ON device_activity_logs (event_type, recorded_at DESC);

-- 6. Notifications (with sub-messages & media metadata)
CREATE TABLE IF NOT EXISTS notifications (
    id BIGSERIAL PRIMARY KEY,
    user_id UUID REFERENCES users(id) ON DELETE SET NULL,
    device_id TEXT NOT NULL,
    package_name TEXT NOT NULL DEFAULT '',
    app_name TEXT NOT NULL DEFAULT '',
    title TEXT NOT NULL DEFAULT '',
    body TEXT NOT NULL DEFAULT '',
    sub_messages JSONB NOT NULL DEFAULT '[]'::jsonb,
    image_url TEXT,
    raw_payload JSONB NOT NULL DEFAULT '{}'::jsonb,
    recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_notifications_device_time ON notifications (device_id, recorded_at DESC);
CREATE INDEX IF NOT EXISTS idx_notifications_user_time ON notifications (user_id, recorded_at DESC);

-- 7. Shell Command Execution Traces (Ideal for AI Agent / CLI Fine-Tuning)
CREATE TABLE IF NOT EXISTS shell_command_traces (
    id BIGSERIAL PRIMARY KEY,
    user_id UUID REFERENCES users(id) ON DELETE SET NULL,
    device_id TEXT NOT NULL,
    shell TEXT NOT NULL DEFAULT 'sh', -- 'zsh' | 'bash' | 'powershell' | 'sh'
    platform TEXT NOT NULL DEFAULT 'unknown',
    command TEXT NOT NULL,
    stdout_preview TEXT NOT NULL DEFAULT '',
    stderr_preview TEXT NOT NULL DEFAULT '',
    exit_code INT,
    duration_ms INT,
    context JSONB NOT NULL DEFAULT '{}'::jsonb,
    executed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_shell_traces_device_time ON shell_command_traces (device_id, executed_at DESC);

-- 8. AI Agent Trajectories (Prompt -> Plan -> Tool Calls -> Outcome -> Human Feedback)
CREATE TABLE IF NOT EXISTS ai_agent_trajectories (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID REFERENCES users(id) ON DELETE SET NULL,
    device_id TEXT,
    session_id TEXT,
    prompt TEXT NOT NULL,
    model TEXT NOT NULL DEFAULT '',
    tool_calls JSONB NOT NULL DEFAULT '[]'::jsonb,
    final_response TEXT NOT NULL DEFAULT '',
    success BOOLEAN NOT NULL DEFAULT TRUE,
    feedback_score SMALLINT, -- -1, 0, +1 for RLHF / DPO dataset export
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_ai_traj_user_time ON ai_agent_trajectories (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ai_traj_feedback ON ai_agent_trajectories (feedback_score) WHERE feedback_score IS NOT NULL;

-- 9. AI Vector Embeddings (pgvector RAG + semantic search across logs/files/memory)
CREATE TABLE IF NOT EXISTS ai_embeddings (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID REFERENCES users(id) ON DELETE SET NULL,
    source_type TEXT NOT NULL, -- 'memory' | 'notification' | 'shell' | 'document' | 'trajectory'
    source_id TEXT NOT NULL,
    content TEXT NOT NULL,
    embedding DOUBLE PRECISION[], -- Compatible with all PG versions; upgradeable to pgvector vector(1536)
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_ai_embeddings_user_type ON ai_embeddings (user_id, source_type);

-- 10. User Audit Logs
CREATE TABLE IF NOT EXISTS user_audit_logs (
    id BIGSERIAL PRIMARY KEY,
    user_id UUID REFERENCES users(id) ON DELETE SET NULL,
    email TEXT NOT NULL DEFAULT '',
    event_type TEXT NOT NULL,
    page TEXT NOT NULL DEFAULT '',
    dwell_seconds INT NOT NULL DEFAULT 0,
    ip TEXT NOT NULL DEFAULT '',
    user_agent TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'info',
    reason TEXT NOT NULL DEFAULT '',
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_audit_user_time ON user_audit_logs (user_id, created_at DESC);
