-- 参数化技能: a run carries its own values for the skill's params (over the job's), and the
-- 对话 topic that started it, where the result is told when it ends.
ALTER TABLE run ADD COLUMN params TEXT;
ALTER TABLE run ADD COLUMN thread_id TEXT;
