-- W5 publishing: content gets its phone-side media paths, caption source and the run that posts it.
ALTER TABLE content ADD COLUMN device_media TEXT NOT NULL DEFAULT '[]';   -- JSON: paths on the phone
ALTER TABLE content ADD COLUMN brief TEXT NOT NULL DEFAULT '';            -- what the user asked for
ALTER TABLE content ADD COLUMN run_id TEXT;
ALTER TABLE content ADD COLUMN created_at INTEGER NOT NULL DEFAULT 0;
-- Fast-read schedule after publishing ("爆了" detection): until when, and how often.
ALTER TABLE content ADD COLUMN watch_until INTEGER;
CREATE INDEX content_account ON content(account_id, status, planned_at);
