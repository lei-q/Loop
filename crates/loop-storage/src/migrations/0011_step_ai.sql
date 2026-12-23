-- Which steps used a model: each model call knows the step it ran in and how long it took, and
-- each step keeps the models it used (操作轨迹 shows "AI · 模型 · 时长" on the step).
ALTER TABLE ledger ADD COLUMN step_seq INTEGER;
ALTER TABLE ledger ADD COLUMN ms INTEGER NOT NULL DEFAULT 0;
ALTER TABLE run_step ADD COLUMN ai_model TEXT;
ALTER TABLE run_step ADD COLUMN ai_ms INTEGER NOT NULL DEFAULT 0;
ALTER TABLE run_step ADD COLUMN ai_calls INTEGER NOT NULL DEFAULT 0;
