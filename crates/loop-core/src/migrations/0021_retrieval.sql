-- 取用记忆：相关度在 Rust 里按字对算（retrieval.rs），候选由 SQL 按范围、对象、状态筛出，不再用 FTS 索引
-- （3 字切词匹配不了「奶茶」这样的 2 字词，整句查询还要求连续出现）。索引和维护它的触发器一起去掉。
DROP TRIGGER IF EXISTS memory_ai;
DROP TRIGGER IF EXISTS memory_ad;
DROP TRIGGER IF EXISTS memory_au;
DROP TABLE IF EXISTS memory_fts;

-- 办成过的事的做法：办成时留下目标和每一步的标签，下次办类似的事时按目标找最像的一两次放进任务背景。
-- 跟着任务一起删（删话题、删手机时），不单独留。
CREATE TABLE errand_trace (
  errand_id   TEXT PRIMARY KEY REFERENCES errand(id) ON DELETE CASCADE,
  goal        TEXT NOT NULL,
  apps        TEXT NOT NULL DEFAULT '[]',                         -- JSON: 办这件事进过的 App 包名
  steps       TEXT NOT NULL DEFAULT '[]',                         -- JSON: 每一步一句短标签
  created_at  INTEGER NOT NULL
);
CREATE INDEX errand_trace_at ON errand_trace(created_at);
