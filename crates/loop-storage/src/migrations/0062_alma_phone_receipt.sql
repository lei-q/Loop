CREATE TABLE alma_phone_receipt (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL REFERENCES thread(id) ON DELETE CASCADE,
    tool TEXT NOT NULL,
    operation TEXT NOT NULL,
    evidence TEXT NOT NULL,
    created_at INTEGER NOT NULL
);
CREATE INDEX alma_phone_receipt_thread ON alma_phone_receipt(thread_id, created_at);
