-- Account-scoped evidence revisions. A goal or identity change permanently retires the old context.
ALTER TABLE account ADD COLUMN research_epoch INTEGER NOT NULL DEFAULT 0;
CREATE TRIGGER research_identity AFTER UPDATE OF goal,handle,platform,phone_id,removed_at ON account
WHEN OLD.goal IS NOT NEW.goal OR OLD.handle IS NOT NEW.handle OR OLD.platform IS NOT NEW.platform
  OR OLD.phone_id IS NOT NEW.phone_id OR OLD.removed_at IS NOT NEW.removed_at
BEGIN
  UPDATE account SET research_epoch=research_epoch+1 WHERE id=NEW.id;
END;
CREATE TABLE account_research (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES account(id) ON DELETE CASCADE,
  epoch INTEGER NOT NULL,
  topic TEXT NOT NULL,
  previous TEXT UNIQUE REFERENCES account_research(id),
  at INTEGER NOT NULL,
  review_at INTEGER NOT NULL,
  origin TEXT NOT NULL,
  data TEXT NOT NULL CHECK(json_valid(data))
);
CREATE INDEX research_by_account ON account_research(account_id,at DESC);
CREATE TABLE research_job (
  account_id TEXT PRIMARY KEY REFERENCES account(id) ON DELETE CASCADE,
  batch TEXT NOT NULL,
  due INTEGER NOT NULL,
  lease TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  error TEXT
);
-- Old automated task summaries remain in the task timeline. Preserve user edits and confirmations.
UPDATE memory SET status='archived' WHERE source='loop' AND kind='lesson' AND status='active'
  AND json_valid(meta) AND json_extract(meta,'$.intentId') IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM memory_version v WHERE v.memory_id=memory.id AND v.by='you');
