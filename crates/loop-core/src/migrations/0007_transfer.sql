-- 电脑 ↔ 手机 file transfers: one row per file, kept as the 互传记录 until the user clears it.
CREATE TABLE transfer (
  id          TEXT PRIMARY KEY,
  batch       TEXT NOT NULL,                                      -- files sent / pulled together
  phone_id    TEXT NOT NULL,                                      -- no FK: the record outlives a removed phone
  phone_name  TEXT NOT NULL DEFAULT '',
  direction   TEXT NOT NULL CHECK (direction IN ('up','down')),  -- up = computer → phone
  name        TEXT NOT NULL,
  local_path  TEXT NOT NULL,
  remote_path TEXT NOT NULL,
  size        INTEGER NOT NULL DEFAULT 0,
  status      TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','done','failed','cancelled')),
  error       TEXT NOT NULL DEFAULT '',
  created_at  INTEGER NOT NULL,
  started_at  INTEGER,
  ended_at    INTEGER
);
CREATE INDEX transfer_time ON transfer(created_at);
