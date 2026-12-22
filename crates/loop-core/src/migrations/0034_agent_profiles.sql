CREATE TABLE IF NOT EXISTS agent_profile (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    role TEXT NOT NULL,
    backend TEXT NOT NULL,
    model TEXT,
    skills TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(skills)),
    plugins TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(plugins)),
    memory_scopes TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(memory_scopes)),
    permissions TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(permissions)),
    output_schema TEXT NOT NULL DEFAULT '{}',
    can_delegate INTEGER NOT NULL DEFAULT 0,
    enabled INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS agent_run (
    id TEXT PRIMARY KEY,
    intent_id TEXT NOT NULL REFERENCES task_intent(id) ON DELETE CASCADE,
    agent_id TEXT NOT NULL REFERENCES agent_profile(id),
    parent_agent_id TEXT,
    status TEXT NOT NULL DEFAULT 'queued' CHECK(status IN ('queued','running','completed','failed','cancelled')),
    input TEXT NOT NULL CHECK(json_valid(input)),
    output TEXT CHECK(output IS NULL OR json_valid(output)),
    error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS agent_run_intent ON agent_run(intent_id, created_at);
