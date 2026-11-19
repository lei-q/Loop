-- 互传 can copy whole folders: one row per folder, with how many files it holds.
ALTER TABLE transfer ADD COLUMN folder INTEGER NOT NULL DEFAULT 0;
ALTER TABLE transfer ADD COLUMN files INTEGER NOT NULL DEFAULT 0;
CREATE INDEX transfer_phone ON transfer(phone_id, created_at);
