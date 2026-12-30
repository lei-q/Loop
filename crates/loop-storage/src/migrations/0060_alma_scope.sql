-- Alma workspaces provide the hard memory boundary for each LOOP scope.
CREATE TABLE alma_scope (
    scope TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL
);
