-- 对话 trace: one row per answered message — which tools the model called and how long each took,
-- and which of its outputs Loop had to repair afterwards (a button added or dropped, a sentence
-- cut). Read by `loopd chat-stats`; without it nobody can tell whether the repairs are still needed.
CREATE TABLE chat_trace (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  at         INTEGER NOT NULL DEFAULT (unixepoch('subsec') * 1000),
  thread_id  TEXT NOT NULL REFERENCES thread(id) ON DELETE CASCADE,
  message_id TEXT NOT NULL,
  model      TEXT NOT NULL DEFAULT '',
  harness    TEXT NOT NULL DEFAULT '',
  ms         INTEGER NOT NULL DEFAULT 0,
  turns      INTEGER NOT NULL DEFAULT 0,        -- model requests in the answer
  cost_cny   REAL NOT NULL DEFAULT 0,
  tools      TEXT NOT NULL DEFAULT '[]',        -- [{name, ms, isError}] in the order they ran
  patches    TEXT NOT NULL DEFAULT '{}'         -- {actionAdded, actionDropped, textRewritten, promisesCut, kindFixed}: true when it happened
);
CREATE INDEX chat_trace_at ON chat_trace(at);
