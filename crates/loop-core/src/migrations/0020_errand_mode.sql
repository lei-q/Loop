-- 摸索 (exploring): a phone task that only reads. It touches nothing that cannot be taken back, stays within a smaller
-- budget, keeps a map of the pages it saw, and ends by writing down how the task is done (`playbook.rs`).
--  errand.mode  'do' (办事) | 'explore' (摸索)
ALTER TABLE errand ADD COLUMN mode TEXT NOT NULL DEFAULT 'do';
