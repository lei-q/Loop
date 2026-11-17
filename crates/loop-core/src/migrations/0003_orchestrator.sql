-- W3 orchestrator: retry attempts per run.
ALTER TABLE run ADD COLUMN attempt INTEGER NOT NULL DEFAULT 1;
CREATE INDEX run_queue ON run(phone_id, status, priority, planned_at);
CREATE INDEX job_due ON job(enabled, next_at);
