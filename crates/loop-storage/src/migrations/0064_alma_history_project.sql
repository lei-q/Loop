ALTER TABLE alma_history_sync ADD COLUMN project_id TEXT;
ALTER TABLE alma_history_sync ADD COLUMN project_digest TEXT NOT NULL DEFAULT '';
