ALTER TABLE task_intent ADD COLUMN summary TEXT;
CREATE INDEX task_intent_summary ON task_intent(updated_at);
