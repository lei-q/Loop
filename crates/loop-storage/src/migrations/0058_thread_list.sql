-- Filing a conversation leaves its history, tasks and project intact.
ALTER TABLE thread ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0;
ALTER TABLE thread ADD COLUMN archived INTEGER NOT NULL DEFAULT 0;
-- Most scheduled runs have no conversation. Keep them out of the list scan.
CREATE INDEX run_in_thread ON run(thread_id) WHERE thread_id IS NOT NULL;
