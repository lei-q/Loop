-- 空闲复验（P1）：宿主在手机空闲时跑的流程复验记录，也是「今天学了什么」的数据源与预算依据。
CREATE TABLE learned (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  at          INTEGER NOT NULL,                         -- 复验开始时间（ms）
  phone_id    TEXT NOT NULL,
  app         TEXT NOT NULL,
  playbook_id TEXT NOT NULL,
  task_text   TEXT NOT NULL,
  reasons     TEXT NOT NULL DEFAULT '[]',               -- suspect / stale（JSON 数组）
  outcome     TEXT NOT NULL,                            -- 引擎 run.finished 的 outcome
  change      TEXT NOT NULL DEFAULT '',                 -- 一句话说明这次复验带来了什么
  cost_cny    REAL NOT NULL DEFAULT 0,
  duration_ms INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX learned_at ON learned(at);
