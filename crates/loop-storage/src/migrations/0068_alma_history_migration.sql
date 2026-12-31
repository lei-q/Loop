CREATE TABLE alma_history_migration (
    batch_id TEXT NOT NULL,
    thread_id TEXT NOT NULL REFERENCES thread(id) ON DELETE CASCADE,
    status TEXT NOT NULL CHECK (status IN ('pending','imported','skipped','error')),
    error TEXT,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY(batch_id, thread_id)
);
CREATE INDEX alma_history_migration_batch ON alma_history_migration(batch_id, status, updated_at);
