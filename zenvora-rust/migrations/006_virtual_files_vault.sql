ALTER TABLE virtual_files ADD COLUMN IF NOT EXISTS device_id TEXT NOT NULL DEFAULT '';
ALTER TABLE virtual_files ADD COLUMN IF NOT EXISTS is_trashed BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE virtual_files ADD COLUMN IF NOT EXISTS shared_token TEXT;
CREATE INDEX IF NOT EXISTS idx_vfiles_user_device_trash ON virtual_files (user_id, device_id, is_trashed);
