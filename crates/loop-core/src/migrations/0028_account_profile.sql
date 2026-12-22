-- Platform-owned profile data collected from the logged-in app.
ALTER TABLE account ADD COLUMN profile_bio TEXT NOT NULL DEFAULT '';
ALTER TABLE account ADD COLUMN avatar_data TEXT;
ALTER TABLE account ADD COLUMN profile_updated_at INTEGER;
ALTER TABLE account ADD COLUMN profile_status TEXT NOT NULL DEFAULT 'pending';
ALTER TABLE account ADD COLUMN profile_error TEXT;
