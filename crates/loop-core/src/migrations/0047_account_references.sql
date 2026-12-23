-- Keep the original owner even after removal; an orphan is never a general topic.
ALTER TABLE thread ADD COLUMN memory_account TEXT;
UPDATE thread SET memory_account=json_extract(refs,'$[0]')
 WHERE CASE WHEN json_valid(refs) THEN json_array_length(refs)=1 END
 AND EXISTS(SELECT 1 FROM account WHERE id=json_extract(thread.refs,'$[0]'));
CREATE INDEX thread_memory_account ON thread(memory_account);
CREATE TABLE business_reference(
 id TEXT PRIMARY KEY, title TEXT NOT NULL, body TEXT NOT NULL, source TEXT NOT NULL,
 original BLOB, updated_at INTEGER NOT NULL, revision INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE reference_access(
 reference_id TEXT NOT NULL REFERENCES business_reference(id) ON DELETE CASCADE,
 account_id TEXT NOT NULL REFERENCES account(id) ON DELETE CASCADE,
 PRIMARY KEY(reference_id,account_id)
);
CREATE INDEX reference_by_account ON reference_access(account_id);
