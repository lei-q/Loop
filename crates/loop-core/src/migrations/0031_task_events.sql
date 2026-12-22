CREATE TABLE task_event (
    id TEXT PRIMARY KEY,
    intent_id TEXT NOT NULL REFERENCES task_intent(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK(kind IN ('planned','started','verified','summarized','replanned')),
    payload TEXT NOT NULL CHECK(json_valid(payload)),
    created_at INTEGER NOT NULL
);
CREATE INDEX task_event_intent ON task_event(intent_id, created_at);
