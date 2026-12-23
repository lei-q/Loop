CREATE TABLE broadcast_queue (
    id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL,
    post TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    origin TEXT,
    planned_at INTEGER NOT NULL,
    error TEXT
);
CREATE INDEX broadcast_due ON broadcast_queue(planned_at) WHERE error IS NULL;
CREATE UNIQUE INDEX broadcast_version ON broadcast_queue(account_id, fingerprint) WHERE error IS NULL;
