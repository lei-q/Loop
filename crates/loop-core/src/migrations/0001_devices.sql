-- echo-hand prototype table, kept for the developer device page.
CREATE TABLE IF NOT EXISTS devices (
  serial      TEXT PRIMARY KEY,
  alias       TEXT NOT NULL DEFAULT '',
  group_name  TEXT NOT NULL DEFAULT '',
  tags        TEXT NOT NULL DEFAULT '[]',
  note        TEXT NOT NULL DEFAULT '',
  remote_addr TEXT,
  updated_at  INTEGER NOT NULL DEFAULT (strftime('%s','now'))
);
