-- Loop domain schema (doc/TECH_DESIGN.md §3.9). Times are unix milliseconds.
-- JSON columns hold serde_json text. IDs are opaque text chosen by the application.

CREATE TABLE phone (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  region      TEXT NOT NULL CHECK (region IN ('cn','gl')),       -- fixed at creation
  endpoint    TEXT NOT NULL,                                      -- usb:<serial> | tcp:<host:port> | cloud:<provider>:<id>
  provider    TEXT,                                               -- cloud phone adapter, NULL for own devices
  persona_id  TEXT REFERENCES persona(id) ON DELETE SET NULL,     -- one phone, one persona
  timezone    TEXT NOT NULL DEFAULT 'Asia/Shanghai',
  quiet_from  TEXT NOT NULL DEFAULT '00:30',                      -- night rest window, local time
  quiet_to    TEXT NOT NULL DEFAULT '07:00',
  model       TEXT,
  city        TEXT,
  exit_ip     TEXT,
  env         TEXT NOT NULL DEFAULT '{}',                         -- JSON: app versions, checks
  status      TEXT NOT NULL DEFAULT 'offline',
  created_at  INTEGER NOT NULL DEFAULT (unixepoch('subsec')*1000)
);

CREATE TABLE persona (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  voice       TEXT NOT NULL DEFAULT '',                           -- one-line personality
  rules       TEXT NOT NULL DEFAULT '[]',                         -- JSON array of bottom lines
  created_at  INTEGER NOT NULL DEFAULT (unixepoch('subsec')*1000)
);

CREATE TABLE account (
  id          TEXT PRIMARY KEY,
  phone_id    TEXT NOT NULL REFERENCES phone(id),
  persona_id  TEXT NOT NULL REFERENCES persona(id),
  space       TEXT NOT NULL DEFAULT 'social',
  platform    TEXT NOT NULL,                                      -- xhs
  handle      TEXT NOT NULL,
  goal        TEXT NOT NULL DEFAULT '',
  status      TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('hot','bad','need','ok','new','paused')),
  status_note TEXT NOT NULL DEFAULT '',
  kpis        TEXT NOT NULL DEFAULT '{}',                         -- JSON: latest key numbers
  created_at  INTEGER NOT NULL DEFAULT (unixepoch('subsec')*1000)
);
CREATE INDEX account_phone ON account(phone_id);

CREATE TABLE memory (
  id          TEXT PRIMARY KEY,
  account_id  TEXT REFERENCES account(id) ON DELETE CASCADE,      -- NULL with persona_id = shared persona rule
  persona_id  TEXT REFERENCES persona(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL CHECK (kind IN ('rule','audience','pattern','lesson','example')),
  source      TEXT NOT NULL CHECK (source IN ('you','data','loop')),
  text        TEXT NOT NULL,
  meta        TEXT NOT NULL DEFAULT '{}',                         -- JSON: e.g. before/after for examples
  created_at  INTEGER NOT NULL DEFAULT (unixepoch('subsec')*1000)
);
CREATE INDEX memory_account ON memory(account_id, kind);

CREATE VIRTUAL TABLE memory_fts USING fts5(text, content='memory', content_rowid='rowid', tokenize='trigram');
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

CREATE TABLE skill (
  id          TEXT PRIMARY KEY,                                   -- xhs.reply_comments
  app         TEXT NOT NULL,
  current     INTEGER NOT NULL DEFAULT 1,                         -- active skill_version.version
  success_30d REAL,
  cost_avg    REAL
);

CREATE TABLE skill_version (
  skill_id    TEXT NOT NULL REFERENCES skill(id),
  version     INTEGER NOT NULL,
  app_versions TEXT NOT NULL DEFAULT '*',
  source      TEXT NOT NULL,                                      -- YAML
  note        TEXT NOT NULL DEFAULT '',
  created_at  INTEGER NOT NULL DEFAULT (unixepoch('subsec')*1000),
  PRIMARY KEY (skill_id, version)
);

-- Selector fixes found by the vision fallback or "this step is wrong"; applied only after review.
CREATE TABLE skill_patch (
  id          TEXT PRIMARY KEY,
  skill_id    TEXT NOT NULL REFERENCES skill(id),
  base_version INTEGER NOT NULL,
  step_path   TEXT NOT NULL,                                      -- e.g. steps[4].foreach.do[5]
  patch       TEXT NOT NULL,                                      -- JSON: proposed selector / change
  evidence_run TEXT REFERENCES run(id),
  status      TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','merged','rejected')),
  created_at  INTEGER NOT NULL DEFAULT (unixepoch('subsec')*1000)
);

-- "它在做的事": recurring work of an account.
CREATE TABLE job (
  id          TEXT PRIMARY KEY,
  account_id  TEXT NOT NULL REFERENCES account(id) ON DELETE CASCADE,
  skill_id    TEXT NOT NULL REFERENCES skill(id),
  schedule    TEXT NOT NULL,                                      -- cron / interval / event spec
  priority    INTEGER NOT NULL,                                   -- lower runs first
  trust       TEXT NOT NULL DEFAULT 'confirm' CHECK (trust IN ('confirm','sample','auto')),
  agree_streak INTEGER NOT NULL DEFAULT 0,                        -- consecutive drafts sent unchanged
  enabled     INTEGER NOT NULL DEFAULT 1,
  params      TEXT NOT NULL DEFAULT '{}',
  next_at     INTEGER
);

CREATE TABLE run (
  id          TEXT PRIMARY KEY,
  job_id      TEXT REFERENCES job(id) ON DELETE SET NULL,
  account_id  TEXT REFERENCES account(id) ON DELETE SET NULL,
  phone_id    TEXT NOT NULL REFERENCES phone(id),
  skill_id    TEXT NOT NULL,
  skill_version INTEGER NOT NULL,
  priority    INTEGER NOT NULL,
  status      TEXT NOT NULL DEFAULT 'queued'
              CHECK (status IN ('queued','running','yielded','waiting','done','failed','cancelled')),
  planned_at  INTEGER,
  started_at  INTEGER,
  ended_at    INTEGER,
  checkpoint  TEXT,                                               -- JSON: last safe point
  error       TEXT,
  vision_calls INTEGER NOT NULL DEFAULT 0,
  cost_cny    REAL NOT NULL DEFAULT 0
);
CREATE INDEX run_phone_time ON run(phone_id, planned_at);
CREATE INDEX run_account ON run(account_id, started_at);

-- Append-only step log: the single source of truth for traces and recovery.
CREATE TABLE run_step (
  run_id      TEXT NOT NULL REFERENCES run(id) ON DELETE CASCADE,
  seq         INTEGER NOT NULL,
  at          INTEGER NOT NULL,
  step_path   TEXT NOT NULL,
  intent      TEXT NOT NULL DEFAULT '',
  method      TEXT NOT NULL CHECK (method IN ('auto','vision','ai','human')),
  action      TEXT NOT NULL DEFAULT '{}',                         -- JSON Action
  result      TEXT NOT NULL CHECK (result IN ('ok','retry','fail','skip','blocked')),
  reason      TEXT NOT NULL DEFAULT '',
  confidence  REAL,
  screenshot  TEXT,                                               -- path under app_data/runs/<run>/
  memory_refs TEXT NOT NULL DEFAULT '[]',
  ms          INTEGER NOT NULL DEFAULT 0,
  cost_cny    REAL NOT NULL DEFAULT 0,
  flagged     TEXT,                                               -- user's "这一步不对" reason
  PRIMARY KEY (run_id, seq)
);

-- Idempotency marks: an item (comment, post, follow) handled once per account+skill.
CREATE TABLE progress (
  account_id  TEXT NOT NULL REFERENCES account(id) ON DELETE CASCADE,
  skill_id    TEXT NOT NULL,
  key         TEXT NOT NULL,
  run_id      TEXT,
  data        TEXT NOT NULL DEFAULT '{}',
  at          INTEGER NOT NULL DEFAULT (unixepoch('subsec')*1000),
  PRIMARY KEY (account_id, skill_id, key)
);

-- Every irreversible submit (reply, publish, follow) and how the gateway decided.
CREATE TABLE commit_log (
  id          TEXT PRIMARY KEY,
  run_id      TEXT REFERENCES run(id) ON DELETE SET NULL,
  account_id  TEXT NOT NULL REFERENCES account(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL,                                      -- reply | publish | follow | like
  target      TEXT NOT NULL DEFAULT '',
  payload     TEXT NOT NULL DEFAULT '{}',
  decision    TEXT NOT NULL CHECK (decision IN ('queued_confirm','sampled','allowed','denied')),
  status      TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','done','failed','dropped')),
  at          INTEGER NOT NULL DEFAULT (unixepoch('subsec')*1000)
);

-- "需要你"
CREATE TABLE ask (
  id          TEXT PRIMARY KEY,
  kind        TEXT NOT NULL CHECK (kind IN ('verify','pay','face','login','decide','confirm','suggest')),
  account_id  TEXT REFERENCES account(id) ON DELETE CASCADE,
  phone_id    TEXT REFERENCES phone(id),
  run_id      TEXT REFERENCES run(id) ON DELETE SET NULL,
  title       TEXT NOT NULL,
  body        TEXT NOT NULL DEFAULT '',
  payload     TEXT NOT NULL DEFAULT '{}',
  status      TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','done','dismissed')),
  created_at  INTEGER NOT NULL DEFAULT (unixepoch('subsec')*1000),
  resolved_at INTEGER
);
CREATE INDEX ask_open ON ask(status, created_at);

-- Reply / caption drafts waiting in the confirm stream.
CREATE TABLE draft (
  id          TEXT PRIMARY KEY,
  account_id  TEXT NOT NULL REFERENCES account(id) ON DELETE CASCADE,
  commit_id   TEXT REFERENCES commit_log(id),
  kind        TEXT NOT NULL,                                      -- reply | caption
  context     TEXT NOT NULL DEFAULT '{}',                         -- JSON: original comment, note
  text        TEXT NOT NULL,
  final_text  TEXT,
  status      TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sent','edited','dropped')),
  drop_reason TEXT,
  created_at  INTEGER NOT NULL DEFAULT (unixepoch('subsec')*1000)
);

CREATE TABLE content (
  id          TEXT PRIMARY KEY,
  account_id  TEXT NOT NULL REFERENCES account(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL CHECK (kind IN ('image','video')),
  title       TEXT NOT NULL DEFAULT '',
  body        TEXT NOT NULL DEFAULT '',
  media       TEXT NOT NULL DEFAULT '[]',                         -- JSON: local file paths
  status      TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','scheduled','published','failed')),
  planned_at  INTEGER,
  published_at INTEGER,
  platform_ref TEXT
);

-- Key numbers read from the screen.
CREATE TABLE snapshot (
  account_id  TEXT NOT NULL REFERENCES account(id) ON DELETE CASCADE,
  at          INTEGER NOT NULL,
  followers   INTEGER,
  posts       TEXT NOT NULL DEFAULT '[]',                         -- JSON [{ref,title,likes,comments,saves}]
  PRIMARY KEY (account_id, at)
);

CREATE TABLE thread (
  id          TEXT PRIMARY KEY,
  title       TEXT NOT NULL,
  refs        TEXT NOT NULL DEFAULT '[]',
  created_at  INTEGER NOT NULL DEFAULT (unixepoch('subsec')*1000)
);

CREATE TABLE message (
  id          TEXT PRIMARY KEY,
  thread_id   TEXT NOT NULL REFERENCES thread(id) ON DELETE CASCADE,
  role        TEXT NOT NULL CHECK (role IN ('user','loop')),
  text        TEXT NOT NULL,
  refs        TEXT NOT NULL DEFAULT '[]',
  at          INTEGER NOT NULL DEFAULT (unixepoch('subsec')*1000)
);

-- One row per model call, for budgets and the usage page.
CREATE TABLE ledger (
  id          INTEGER PRIMARY KEY,
  at          INTEGER NOT NULL DEFAULT (unixepoch('subsec')*1000),
  account_id  TEXT,
  run_id      TEXT,
  cap         TEXT NOT NULL,                                      -- locate | extract | reply | caption | ...
  model       TEXT NOT NULL,
  tokens_in   INTEGER NOT NULL DEFAULT 0,
  tokens_out  INTEGER NOT NULL DEFAULT 0,
  tokens_cached INTEGER NOT NULL DEFAULT 0,
  cost_cny    REAL NOT NULL DEFAULT 0
);
CREATE INDEX ledger_account_day ON ledger(account_id, at);

CREATE TABLE setting (
  key         TEXT PRIMARY KEY,
  value       TEXT NOT NULL                                       -- JSON
);
