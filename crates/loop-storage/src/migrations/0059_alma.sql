-- LOOP IDs remain stable in existing links, task cards and mobile caches.
CREATE TABLE alma_thread (
    thread_id TEXT PRIMARY KEY REFERENCES thread(id) ON DELETE CASCADE,
    alma_id TEXT NOT NULL UNIQUE,
    scope TEXT NOT NULL,
    created_at INTEGER NOT NULL
);

CREATE TABLE alma_turn (
    request_id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL REFERENCES thread(id) ON DELETE CASCADE,
    alma_id TEXT NOT NULL,
    reply_id TEXT,
    status TEXT NOT NULL CHECK (status IN ('sending','done','stopped','unknown')),
    updated_at INTEGER NOT NULL
);
CREATE INDEX alma_turn_thread ON alma_turn(thread_id, updated_at);
CREATE UNIQUE INDEX alma_turn_active ON alma_turn(thread_id) WHERE status='sending';

-- Queue the corresponding Alma deletion in the same transaction as a delete or merge.
CREATE TABLE alma_retired (alma_id TEXT PRIMARY KEY);
CREATE TRIGGER alma_thread_removed AFTER DELETE ON alma_thread BEGIN
    INSERT OR IGNORE INTO alma_retired(alma_id) VALUES (OLD.alma_id);
END;
