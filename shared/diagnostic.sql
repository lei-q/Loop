-- Only closed categories leave SQLite. No raw goal, error, step payload or identity.
-- ?1 and ?2 are epoch ms, ?3 the permitted modules, ?4 include non-errors.
WITH traces AS (
 SELECT id,at,ms,CASE WHEN json_valid(patches) THEN patches ELSE '{}' END AS j
 FROM chat_trace WHERE at BETWEEN ?1 AND ?2
), events(at,area,kind,state,ms,ref,reason) AS (
 SELECT at,'model','chat','step',ms,id,NULL FROM traces
 UNION ALL
 SELECT s.at,'model',s.method,'step',s.ai_ms,r.rowid,NULL FROM run_step s JOIN run r ON r.id=s.run_id
 WHERE s.ai_calls>0 AND s.at BETWEEN ?1 AND ?2
 UNION ALL
 SELECT ended_at,'plugin','other','failed',NULL,rowid,error FROM computer_task WHERE status='failed' AND (error LIKE '%plugin%' OR error LIKE '%插件%' OR error LIKE '%motionharness%') AND ended_at BETWEEN ?1 AND ?2
 UNION ALL
 SELECT at,'agent','chat','done',ms,id,NULL FROM traces
 UNION ALL
 SELECT t.at,CASE json_extract(s.value,'$.kind') WHEN 'skill' THEN 'skill' ELSE 'tool' END,
 CASE WHEN json_extract(s.value,'$.id') IN ('phone_task','computer_task','run_skill','run_sma','publish_post','read_skill','use_skill','web_search','fetch_page','xhs.read_stats','xhs.publish','xhs.review')
 THEN json_extract(s.value,'$.id') ELSE 'other' END,
 CASE WHEN json_extract(s.value,'$.status')='failed' THEN 'failed' ELSE 'done' END,
 NULL,t.id,NULL FROM traces t,json_each(t.j,'$.flow.steps') s
 WHERE CASE WHEN s.type='object' THEN json_extract(s.value,'$.kind') IN ('tool','skill')
 AND json_extract(s.value,'$.status') IN ('failed','called','loaded') ELSE 0 END
 UNION ALL
 SELECT t.at,'tool',CASE WHEN json_extract(s.value,'$.name') IN ('phone_task','computer_task','run_skill','run_sma','publish_post','read_skill','use_skill','web_search','fetch_page')
 THEN json_extract(s.value,'$.name') ELSE 'other' END,
 CASE WHEN json_extract(s.value,'$.isError') THEN 'failed' ELSE 'done' END,
 json_extract(s.value,'$.ms'),t.id,NULL
 FROM chat_trace t,json_each(CASE WHEN json_valid(t.tools) THEN t.tools ELSE '[]' END) s
 WHERE t.at BETWEEN ?1 AND ?2 AND s.type='object'
 AND coalesce(json_array_length(CASE WHEN json_valid(t.patches) THEN t.patches ELSE '{}' END,'$.flow.steps'),0)=0
 UNION ALL
 SELECT created_at,'pc',CASE WHEN codex_thread_id IS NULL THEN 'computer' ELSE 'codex' END,'start',NULL,rowid,NULL FROM computer_task WHERE created_at BETWEEN ?1 AND ?2
 UNION ALL
 SELECT ended_at,'pc',CASE WHEN codex_thread_id IS NULL THEN 'computer' ELSE 'codex' END,status,ended_at-created_at,rowid,error FROM computer_task WHERE ended_at BETWEEN ?1 AND ?2
 UNION ALL
 SELECT e.created_at,'pc',CASE WHEN e.kind IN ('started','progress','finished','error','tool','video') THEN e.kind ELSE 'other' END,
 CASE WHEN e.kind='error' THEN 'failed' ELSE 'step' END,NULL,t.rowid,NULL
 FROM computer_task_event e JOIN computer_task t ON e.task_id=t.id WHERE e.created_at BETWEEN ?1 AND ?2
 UNION ALL
 SELECT created_at,'phone','errand','start',NULL,rowid,NULL FROM errand WHERE created_at BETWEEN ?1 AND ?2
 UNION ALL
 SELECT ended_at,'phone','errand',status,ended_at-created_at,rowid,error FROM errand WHERE ended_at BETWEEN ?1 AND ?2
 UNION ALL
 SELECT ended_at,'phone',CASE WHEN skill_id IN ('xhs.read_stats','xhs.publish','xhs.review') THEN skill_id ELSE 'flow' END,status,ended_at-started_at,rowid,error FROM run WHERE ended_at BETWEEN ?1 AND ?2
 UNION ALL
 SELECT s.at,'phone',s.method,CASE s.result WHEN 'ok' THEN 'done' WHEN 'retry' THEN 'retry' WHEN 'skip' THEN 'stopped' ELSE 'failed' END,
 s.ms,r.rowid,s.reason FROM run_step s JOIN run r ON r.id=s.run_id WHERE s.at BETWEEN ?1 AND ?2
)
SELECT at,area,kind,CASE WHEN state IN ('start','step','retry','done','failed') THEN state ELSE 'stopped' END AS outcome,
 CASE WHEN ms IS NOT NULL THEN max(0,min(604800000,CAST(ms AS INTEGER))) END AS duration,ref,
 CASE WHEN state NOT IN ('failed','retry') THEN 'none'
 WHEN reason LIKE '%motionharness%' THEN 'motion'
 WHEN reason LIKE '%timeout%' OR reason LIKE '%超时%' OR reason LIKE '%timed out%' THEN 'timeout'
 WHEN reason LIKE '%permission%' OR reason LIKE '%权限%' THEN 'permission'
 WHEN reason LIKE '%429%' OR reason LIKE '%限流%' THEN 'quota'
 WHEN reason LIKE '%offline%' OR reason LIKE '%断开%' OR reason LIKE '%离线%' THEN 'offline'
 WHEN reason LIKE '%not found%' OR reason LIKE '%找不到%' OR reason LIKE '%未找到%' THEN 'missing'
 WHEN reason LIKE '%network%' OR reason LIKE '%网络%' THEN 'network'
 WHEN reason LIKE '%plugin%' OR reason LIKE '%插件%' THEN 'plugin'
 ELSE 'unknown' END AS cause, row_number() OVER (PARTITION BY at,area,ref,kind,state) AS seq
FROM events WHERE area IN (SELECT value FROM json_each(?3)) AND (?4 OR state IN ('failed','retry'))
ORDER BY at DESC,ref DESC LIMIT 501
