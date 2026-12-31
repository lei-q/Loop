CREATE TABLE alma_attachment_sync (
    thread_id TEXT NOT NULL REFERENCES thread(id) ON DELETE CASCADE,
    message_id TEXT NOT NULL,
    local_path TEXT NOT NULL,
    alma_filename TEXT,
    alma_file_path TEXT,
    size INTEGER,
    status TEXT NOT NULL CHECK (status IN ('imported','error')),
    error TEXT,
    synced_at INTEGER NOT NULL,
    PRIMARY KEY(thread_id, message_id, local_path)
);
CREATE INDEX alma_attachment_sync_thread ON alma_attachment_sync(thread_id, status, synced_at);
