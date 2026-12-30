-- Versioned record of the LOOP history snapshot injected into a fresh Alma thread.
CREATE TABLE alma_history_sync (
    thread_id TEXT PRIMARY KEY REFERENCES thread(id) ON DELETE CASCADE,
    alma_id TEXT NOT NULL UNIQUE,
    message_count INTEGER NOT NULL,
    history_digest TEXT NOT NULL,
    synced_at INTEGER NOT NULL
);
