CREATE TABLE alma_phone_task_runtime (
    phone_task_id TEXT PRIMARY KEY REFERENCES errand(id) ON DELETE CASCADE,
    runtime TEXT NOT NULL CHECK (runtime IN ('alma-mcp','legacy-engine')),
    created_at INTEGER NOT NULL
);
