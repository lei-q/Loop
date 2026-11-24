-- Memory beyond accounts, kept accurate (doc/AGENT_ROADMAP.md, 第 1 阶段):
-- * scope: whom a memory is about. account / persona (as before), user (the person using Loop:
--   preferences, facts), loop (what Loop learned about doing things), phone / app (subject = phone
--   id / package; filled from 第 2 阶段).
-- * status: active (used), pending (Loop guessed it; waits for the user), rejected (the user said
--   no: never suggested again), archived (expired or long unused; kept, not used).
-- * valid_until: a fact that stops being true (「下周出差」); hits / used_at: how often it was
--   looked up; updated_at: when it last changed (shown to the model as its age).
-- SQLite can't change CHECK constraints: the table is rebuilt, rowids kept for the FTS index.
DROP TRIGGER IF EXISTS memory_ai;
DROP TRIGGER IF EXISTS memory_ad;
DROP TRIGGER IF EXISTS memory_au;

CREATE TABLE memory_new (
  id          TEXT PRIMARY KEY,
  scope       TEXT NOT NULL DEFAULT 'account' CHECK (scope IN ('account','persona','user','loop','phone','app')),
  subject     TEXT,
  account_id  TEXT REFERENCES account(id) ON DELETE CASCADE,
  persona_id  TEXT REFERENCES persona(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL CHECK (kind IN ('rule','audience','pattern','lesson','example','preference','fact')),
  source      TEXT NOT NULL CHECK (source IN ('you','data','loop')),
  status      TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','pending','rejected','archived')),
  text        TEXT NOT NULL,
  meta        TEXT NOT NULL DEFAULT '{}',                         -- JSON: examples' before/after; evidence {thread, message, run, quote}
  valid_until INTEGER,
  hits        INTEGER NOT NULL DEFAULT 0,
  used_at     INTEGER,
  created_at  INTEGER NOT NULL DEFAULT (unixepoch('subsec')*1000),
  updated_at  INTEGER NOT NULL DEFAULT (unixepoch('subsec')*1000)
);
INSERT INTO memory_new(rowid, id, scope, account_id, persona_id, kind, source, text, meta, created_at, updated_at)
  SELECT rowid, id, CASE WHEN account_id IS NULL AND persona_id IS NOT NULL THEN 'persona' ELSE 'account' END,
         account_id, persona_id, kind, source, text, meta, created_at, created_at
  FROM memory;
DROP TABLE memory;
ALTER TABLE memory_new RENAME TO memory;
CREATE INDEX memory_account ON memory(account_id, kind);
CREATE INDEX memory_scope ON memory(scope, status, updated_at);

CREATE TRIGGER memory_ai AFTER INSERT ON memory BEGIN
  INSERT INTO memory_fts(rowid, text) VALUES (new.rowid, new.text);
END;
CREATE TRIGGER memory_ad AFTER DELETE ON memory BEGIN
  INSERT INTO memory_fts(memory_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
END;
CREATE TRIGGER memory_au AFTER UPDATE OF text ON memory BEGIN
  INSERT INTO memory_fts(memory_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
  INSERT INTO memory_fts(rowid, text) VALUES (new.rowid, new.text);
END;
INSERT INTO memory_fts(memory_fts) VALUES ('rebuild');

-- Every change to a memory, so it can be traced and undone. by: you (the user, in the app),
-- chat (the 对话 model with its tools), dream (the nightly tidy-up), rule (expiry and the like).
-- before / after: the row as JSON (NULL = did not exist / is gone). batch: one tidy-up's id.
CREATE TABLE memory_version (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  memory_id   TEXT NOT NULL,
  at          INTEGER NOT NULL,
  by          TEXT NOT NULL CHECK (by IN ('you','chat','dream','rule','loop')),
  op          TEXT NOT NULL,                                      -- add / update / status / delete / merge
  before      TEXT,
  after       TEXT,
  reason      TEXT NOT NULL DEFAULT '',
  batch       TEXT
);
CREATE INDEX memory_version_memory ON memory_version(memory_id, at);
CREATE INDEX memory_version_batch ON memory_version(batch);

-- The nightly tidy-up of memory (Loop's「做梦」): when it ran and what it did.
CREATE TABLE dream (
  id          TEXT PRIMARY KEY,
  at          INTEGER NOT NULL,
  ended_at    INTEGER,
  status      TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running','done','failed')),
  stats       TEXT NOT NULL DEFAULT '{}',                         -- JSON: {merged, updated, retired, added, asked, expired}
  cost_cny    REAL NOT NULL DEFAULT 0,
  error       TEXT
);

-- What each 对话 topic was about (rolling summary), for long topics and recalling other topics.
ALTER TABLE thread ADD COLUMN summary TEXT;
ALTER TABLE thread ADD COLUMN summary_at INTEGER;
ALTER TABLE thread ADD COLUMN summary_upto INTEGER NOT NULL DEFAULT 0;   -- messages covered
