CREATE TABLE browser_network (
  owner TEXT PRIMARY KEY,
  proxy TEXT NOT NULL
);
CREATE TABLE browser_binding (
  id TEXT PRIMARY KEY,
  owner TEXT NOT NULL,
  platform TEXT NOT NULL,
  account_id TEXT NOT NULL REFERENCES account(id) ON DELETE CASCADE,
  handle TEXT NOT NULL,
  identity TEXT NOT NULL,
  checked_at INTEGER NOT NULL,
  UNIQUE(owner, platform)
);
CREATE TABLE browser_post (
  task TEXT PRIMARY KEY REFERENCES errand(id) ON DELETE CASCADE,
  owner TEXT NOT NULL,
  binding TEXT NOT NULL,
  post TEXT NOT NULL,
  attempted INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE browser_sample (
  id TEXT PRIMARY KEY,
  binding TEXT NOT NULL REFERENCES browser_binding(id) ON DELETE CASCADE,
  captured_at INTEGER NOT NULL,
  scope TEXT NOT NULL,
  metrics TEXT NOT NULL
);
CREATE INDEX browser_sample_latest ON browser_sample(binding, captured_at);
