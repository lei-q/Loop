-- Steps written before 0011 never got their model: the 操作轨迹 showed a reply step's cost but
-- not which model answered or how long it took, though `ledger` had a row for that call.
-- Pair them up: within one run, the n-th AI step of a kind with the n-th model call of that kind
-- (回复 by the same cost too, so a failed call with no ledger row can't shift the rest).
-- Old ledger rows have no duration, so the step's own time stands in (it also covers reading the
-- persona and memories, a few ms).
CREATE TEMP TABLE _ai_pair AS
WITH s AS (
  SELECT rowid AS rid, run_id, seq, ms,
         CASE method WHEN 'vision' THEN 'locate' ELSE json_extract(action, '$.cap') END
           || '|' || CASE method WHEN 'ai' THEN printf('%.7f', cost_cny) ELSE '' END AS k
  FROM run_step
  WHERE method IN ('ai', 'vision') AND ai_calls = 0 AND json_valid(action)
), sn AS (
  SELECT *, row_number() OVER (PARTITION BY run_id, k ORDER BY seq) AS n FROM s
), l AS (
  SELECT rowid AS lid, run_id, model,
         cap || '|' || CASE cap WHEN 'locate' THEN '' ELSE printf('%.7f', cost_cny) END AS k,
         row_number() OVER (PARTITION BY run_id, cap || '|' || CASE cap WHEN 'locate' THEN '' ELSE printf('%.7f', cost_cny) END ORDER BY at, rowid) AS n
  FROM ledger
  WHERE run_id IS NOT NULL AND step_seq IS NULL
)
SELECT sn.rid, sn.seq, sn.ms, l.lid, l.model
FROM sn JOIN l ON l.run_id = sn.run_id AND l.k = sn.k AND l.n = sn.n;

UPDATE run_step SET ai_model = p.model, ai_ms = p.ms, ai_calls = 1
FROM _ai_pair p WHERE run_step.rowid = p.rid AND p.model <> '';

UPDATE ledger SET step_seq = p.seq, ms = CASE WHEN ledger.ms = 0 THEN p.ms ELSE ledger.ms END
FROM _ai_pair p WHERE ledger.rowid = p.lid;

DROP TABLE _ai_pair;
