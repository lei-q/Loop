-- 工作单: the steps the 对话 broke a bigger job into, kept per topic so they survive the 16 messages the model sees,
-- the summary of a long topic, a restart and the turns Loop takes by itself when a phone task ends (`plan.rs`).
--  plan_step.status   todo | doing | done | failed | skipped
--  plan_step.errand_id the phone task working on it (its end moves the step on, see `plan::sync_errand`)
CREATE TABLE plan_step (
  thread_id  TEXT NOT NULL REFERENCES thread(id) ON DELETE CASCADE,
  seq        INTEGER NOT NULL,
  text       TEXT NOT NULL,
  status     TEXT NOT NULL DEFAULT 'todo' CHECK (status IN ('todo','doing','done','failed','skipped')),
  note       TEXT NOT NULL DEFAULT '',
  errand_id  TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (thread_id, seq)
);
