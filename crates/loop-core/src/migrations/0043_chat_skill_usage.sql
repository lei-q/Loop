-- Catalog sightings establish an observation window even for never-used skills.
CREATE TABLE chat_skill_usage (
    skill_id TEXT PRIMARY KEY,
    first_seen_at INTEGER NOT NULL,
    last_used_at INTEGER,
    total INTEGER NOT NULL DEFAULT 0
);

-- Only the rolling windows need individual timestamps.
CREATE TABLE chat_skill_call (
    skill_id TEXT NOT NULL REFERENCES chat_skill_usage(skill_id) ON DELETE CASCADE,
    at INTEGER NOT NULL
);
CREATE INDEX chat_skill_call_at ON chat_skill_call(at);
