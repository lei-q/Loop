-- Decisions are append-only. A proposed change never alters an account or schedules a run.
CREATE TABLE experiment_event (
    id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL REFERENCES account(id) ON DELETE CASCADE,
    trial TEXT NOT NULL,
    title TEXT NOT NULL,
    hypothesis TEXT NOT NULL,
    verdict TEXT NOT NULL CHECK(verdict IN ('test','keep','stop','extend')),
    note TEXT NOT NULL,
    at INTEGER NOT NULL
);
CREATE INDEX experiment_account ON experiment_event(account_id, at);
