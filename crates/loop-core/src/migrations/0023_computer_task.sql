-- P1 computer tasks: one durable task and its event stream per Loop conversation.
CREATE TABLE computer_task (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES thread(id) ON DELETE CASCADE,
  message_id TEXT NOT NULL DEFAULT '',
  goal TEXT NOT NULL,
  workdir TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','waiting','done','failed','stopped')),
  codex_thread_id TEXT,
  model TEXT,
  sandbox TEXT NOT NULL DEFAULT 'workspace-write',
  network INTEGER NOT NULL DEFAULT 0,
  steps TEXT NOT NULL DEFAULT '[]',
  result TEXT,
  error TEXT,
  cost_cny REAL NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  started_at INTEGER,
  ended_at INTEGER
);
CREATE INDEX computer_task_thread ON computer_task(thread_id, created_at);
CREATE TABLE computer_task_event (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL REFERENCES computer_task(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  kind TEXT NOT NULL,
  payload TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE(task_id, seq)
);
