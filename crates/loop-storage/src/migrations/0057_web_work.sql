-- A work item is tied to an immutable binding generation. Target IDs and
-- live element handles deliberately never survive the browser process.
CREATE TABLE web_work (
    id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    account TEXT NOT NULL,
    binding TEXT REFERENCES browser_binding(id) ON DELETE CASCADE,
    source TEXT,
    overseas INTEGER NOT NULL DEFAULT 0,
    thread TEXT REFERENCES thread(id) ON DELETE CASCADE,
    goal TEXT NOT NULL,
    purpose TEXT NOT NULL,
    route_reason TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('queued','running','paused','held','waiting','done','failed','stopped')),
    revision INTEGER NOT NULL DEFAULT 0,
    created INTEGER NOT NULL,
    updated INTEGER NOT NULL,
    active_ms INTEGER NOT NULL DEFAULT 0,
    cost REAL NOT NULL DEFAULT 0,
    summary TEXT NOT NULL DEFAULT '',
    observations TEXT NOT NULL DEFAULT '[]',
    start_cost REAL NOT NULL DEFAULT 0,
    CHECK ((binding IS NULL) = (source IS NOT NULL))
);
CREATE UNIQUE INDEX web_one_active ON web_work(owner,account)
    WHERE state IN ('queued','running','paused','held','waiting');
CREATE INDEX web_history ON web_work(owner,binding,purpose,updated DESC);
-- Compare only like-for-like work. A manual stop isn't an execution failure.
CREATE TABLE phone_route (
    errand TEXT PRIMARY KEY REFERENCES errand(id) ON DELETE CASCADE,
    owner TEXT NOT NULL,
    purpose TEXT NOT NULL,
    reason TEXT NOT NULL
);
-- Prevent split/relink/clear from moving a live task to a different identity.
CREATE TRIGGER web_work_keep_binding BEFORE UPDATE OF account_id,identity,profile ON browser_binding
WHEN EXISTS(SELECT 1 FROM web_work WHERE binding=OLD.id AND state IN ('queued','running','paused','waiting','held'))
BEGIN SELECT RAISE(ABORT,'请先完成或停止此账号的网页任务'); END;
CREATE TRIGGER web_work_keep_account BEFORE DELETE ON browser_binding
WHEN EXISTS(SELECT 1 FROM web_work WHERE binding=OLD.id AND state IN ('queued','running','paused','waiting','held'))
BEGIN SELECT RAISE(ABORT,'请先完成或停止此账号的网页任务'); END;
CREATE TABLE web_step (
    work TEXT NOT NULL REFERENCES web_work(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    at INTEGER NOT NULL,
    label TEXT NOT NULL,
    detail TEXT NOT NULL,
    completed INTEGER,
    elapsed_ms INTEGER,
    cost REAL,
    PRIMARY KEY(work,seq)
);
CREATE TABLE web_playbook (
    binding TEXT NOT NULL REFERENCES browser_binding(id) ON DELETE CASCADE,
    account TEXT NOT NULL,
    goal_key TEXT NOT NULL,
    actions TEXT NOT NULL,
    successes INTEGER NOT NULL DEFAULT 1,
    misses INTEGER NOT NULL DEFAULT 0,
    updated INTEGER NOT NULL,
    PRIMARY KEY(binding,account,goal_key)
);
