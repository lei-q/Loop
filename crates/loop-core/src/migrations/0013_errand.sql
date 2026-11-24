-- 交代一件事: a one-off task the user started from a task card in 对话. Loop does it on the
-- phone step by step (model-driven), asking in the thread when it needs the user.
CREATE TABLE errand (
  id          TEXT PRIMARY KEY,
  thread_id   TEXT NOT NULL REFERENCES thread(id) ON DELETE CASCADE,
  message_id  TEXT NOT NULL,                          -- the task card it was started from
  phone_id    TEXT NOT NULL,
  goal        TEXT NOT NULL,
  app         TEXT,
  allow       TEXT NOT NULL DEFAULT '[]',             -- submit words the user allowed (JSON)
  status      TEXT NOT NULL DEFAULT 'running'
              CHECK (status IN ('running','asking','need_you','paused','done','failed','stopped')),
  history     TEXT NOT NULL DEFAULT '[]',             -- what the model did and saw (JSON)
  steps       TEXT NOT NULL DEFAULT '[]',             -- one short label per step (JSON)
  question    TEXT,                                   -- what it waits for: {kind, text, options, word?, askId?}
  answer      TEXT,                                   -- an answer not yet picked up (it was not running)
  result      TEXT,
  error       TEXT,
  run_id      TEXT,
  cost_cny    REAL NOT NULL DEFAULT 0,
  skill_id    TEXT,
  skill_title TEXT,
  created_at  INTEGER NOT NULL,
  ended_at    INTEGER
);
CREATE INDEX errand_thread ON errand(thread_id, created_at);
