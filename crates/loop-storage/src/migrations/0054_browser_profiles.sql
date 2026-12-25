-- Profile zero keeps the original region directory. Preserve binding IDs, samples and publication generations.
CREATE TABLE new_browser_binding (
  id TEXT PRIMARY KEY,
  owner TEXT NOT NULL,
  platform TEXT NOT NULL,
  account_id TEXT REFERENCES account(id) ON DELETE CASCADE,
  handle TEXT NOT NULL,
  identity TEXT NOT NULL,
  checked_at INTEGER NOT NULL,
  health TEXT NOT NULL DEFAULT 'unknown',
  detail TEXT NOT NULL DEFAULT '',
  interval_min INTEGER NOT NULL DEFAULT 0,
  next_check INTEGER NOT NULL DEFAULT 0,
  alert TEXT,
  last_sample INTEGER,
  sample_note TEXT NOT NULL DEFAULT '',
  profile INTEGER NOT NULL DEFAULT 0 CHECK(profile >= 0),
  UNIQUE(owner, platform, profile),
  UNIQUE(owner, platform, identity),
  UNIQUE(owner, account_id)
);
INSERT INTO new_browser_binding SELECT id,owner,platform,account_id,handle,identity,checked_at,
  health,detail,interval_min,next_check,alert,last_sample,sample_note,0 FROM browser_binding;
CREATE TEMP TABLE saved_browser_samples AS SELECT id,binding,captured_at,scope,metrics,automatic FROM browser_sample;
DROP TABLE browser_sample;
DROP TABLE browser_binding;
ALTER TABLE new_browser_binding RENAME TO browser_binding;
CREATE TABLE browser_sample (
  id TEXT PRIMARY KEY,
  binding TEXT NOT NULL REFERENCES browser_binding(id) ON DELETE CASCADE,
  captured_at INTEGER NOT NULL,
  scope TEXT NOT NULL,
  metrics TEXT NOT NULL,
  automatic INTEGER NOT NULL DEFAULT 0
);
INSERT INTO browser_sample SELECT * FROM saved_browser_samples;
DROP TABLE saved_browser_samples;
CREATE INDEX browser_sample_latest ON browser_sample(binding,captured_at);
