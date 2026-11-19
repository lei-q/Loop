-- 暂停 a queued run by hand: it stays in the queue, the scheduler skips it until resumed.
ALTER TABLE run ADD COLUMN held INTEGER NOT NULL DEFAULT 0;
