-- Durable link from an observation to a review, a specific execution and its evidence.
CREATE TABLE cycle_work (
    id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL REFERENCES account(id) ON DELETE CASCADE,
    source TEXT NOT NULL,
    state TEXT NOT NULL,
    revision INTEGER NOT NULL,
    content_id TEXT UNIQUE REFERENCES content(id) ON DELETE SET NULL,
    task_id TEXT UNIQUE,
    data TEXT NOT NULL CHECK(json_valid(data)),
    updated_at INTEGER NOT NULL,
    UNIQUE(account_id,source)
);
CREATE INDEX cycle_open ON cycle_work(state,updated_at);
CREATE TABLE cycle_plan (
    account_id TEXT PRIMARY KEY REFERENCES account(id) ON DELETE CASCADE,
    data TEXT NOT NULL CHECK(json_valid(data))
);
CREATE TABLE cycle_review (
    id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL REFERENCES account(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    data TEXT NOT NULL CHECK(json_valid(data))
);
CREATE INDEX cycle_reviews ON cycle_review(account_id,created_at DESC);
CREATE TABLE cycle_upload (
    token TEXT PRIMARY KEY,
    work_id TEXT NOT NULL REFERENCES cycle_work(id) ON DELETE CASCADE,
    revision INTEGER NOT NULL,
    name TEXT NOT NULL,
    size INTEGER NOT NULL,
    bytes BLOB NOT NULL,
    created_at INTEGER NOT NULL
);
