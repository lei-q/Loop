-- Durable orchestration records. An intent exists independently of chat replies.
CREATE TABLE task_intent (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL REFERENCES thread(id) ON DELETE CASCADE,
    goal TEXT NOT NULL,
    account_id TEXT REFERENCES account(id) ON DELETE SET NULL,
    phone_id TEXT REFERENCES phone(id) ON DELETE SET NULL,
    app TEXT,
    status TEXT NOT NULL DEFAULT 'queued' CHECK(status IN ('queued','planning','running','waiting','completed','failed','cancelled')),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    result TEXT,
    error TEXT
);
CREATE INDEX task_intent_queue ON task_intent(status, created_at);
CREATE TABLE task_plan_step (
    id TEXT PRIMARY KEY,
    intent_id TEXT NOT NULL REFERENCES task_intent(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    description TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'todo' CHECK(status IN ('todo','running','completed','failed','blocked')),
    evidence TEXT,
    updated_at INTEGER NOT NULL,
    UNIQUE(intent_id, seq)
);
ALTER TABLE errand ADD COLUMN intent_id TEXT REFERENCES task_intent(id) ON DELETE SET NULL;
CREATE INDEX errand_intent ON errand(intent_id);
