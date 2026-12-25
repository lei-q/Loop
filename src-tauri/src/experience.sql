-- Desktop-only optional counters. Never copy messages, identifiers, arguments,
-- error payloads, tool names or custom skill names to the reporting queue.
CREATE TABLE IF NOT EXISTS experience_control (
 id INTEGER PRIMARY KEY CHECK(id=1), enabled INTEGER NOT NULL DEFAULT 1,
 destination TEXT NOT NULL DEFAULT '', release TEXT NOT NULL DEFAULT '',
 sent INTEGER, failed INTEGER NOT NULL DEFAULT 0
);
INSERT OR IGNORE INTO experience_control(id) VALUES (1);
CREATE TABLE IF NOT EXISTS experience_count (
 day INTEGER NOT NULL DEFAULT (unixepoch()/86400),
 version TEXT NOT NULL DEFAULT '', metric TEXT NOT NULL,
 n INTEGER NOT NULL DEFAULT 1, ms INTEGER NOT NULL DEFAULT 0, cents INTEGER NOT NULL DEFAULT 0,
 PRIMARY KEY(day,version,metric)
);
CREATE TABLE IF NOT EXISTS experience_batch(
 id TEXT PRIMARY KEY, day INTEGER NOT NULL, body TEXT NOT NULL
);
DROP TRIGGER IF EXISTS experience_chat;
DROP TRIGGER IF EXISTS experience_feedback;
DROP TRIGGER IF EXISTS experience_phone;
DROP TRIGGER IF EXISTS experience_pc;
DROP TRIGGER IF EXISTS experience_flow;
DROP TRIGGER IF EXISTS experience_trial;
DROP TRIGGER IF EXISTS experience_video;

CREATE TRIGGER experience_chat AFTER INSERT ON chat_trace
WHEN (SELECT enabled AND destination<>'' FROM experience_control)
BEGIN
 INSERT INTO experience_count(version,metric,ms,cents)
 VALUES ((SELECT release FROM experience_control),'chat',max(0,min(86400000,CAST(NEW.ms AS INTEGER))),max(0,min(1000000,CAST(round(NEW.cost_cny*100) AS INTEGER))))
 ON CONFLICT DO UPDATE SET n=n+1, ms=ms+excluded.ms,cents=cents+excluded.cents;
 INSERT INTO experience_count(version,metric)
 SELECT (SELECT release FROM experience_control),
    CASE WHEN json_extract(value,'$.kind')='skill' THEN 'skill'
      WHEN json_extract(value,'$.id') IN ('computer_task','phone_task','run_sma','run_skill','publish_post','save_research','use_skill','web_search','fetch_page') THEN json_extract(value,'$.id')
      ELSE 'tool' END ||
    CASE WHEN json_extract(value,'$.status')='failed' THEN '.failed' ELSE '.ok' END
 FROM json_each(CASE WHEN json_valid(NEW.patches) THEN NEW.patches ELSE '{}' END,'$.flow.steps')
 WHERE CASE WHEN type='object' THEN json_extract(value,'$.kind') IN ('tool','skill')
    AND json_extract(value,'$.status') IN ('called','loaded','failed') ELSE 0 END
 ON CONFLICT DO UPDATE SET n=n+1;
END;
CREATE TRIGGER experience_feedback AFTER INSERT ON message
WHEN (SELECT enabled AND destination<>'' FROM experience_control)
 AND NEW.role='user' AND NEW.text NOT LIKE '（系统通知%'
BEGIN
 INSERT INTO experience_count(version,metric)
 VALUES ((SELECT release FROM experience_control),CASE
    WHEN trim(NEW.text) LIKE '不用再问%' OR trim(NEW.text) LIKE '别再问%' OR trim(NEW.text) LIKE '不要再问%' OR trim(NEW.text) LIKE '怎么还要确认%' THEN 'clarify'
    WHEN trim(NEW.text) LIKE '不对%' OR trim(NEW.text) LIKE '不是让你%' OR trim(NEW.text) LIKE '我说的是%' OR trim(NEW.text) LIKE '你理解错%' THEN 'correction'
    WHEN trim(NEW.text) LIKE '怎么又%' OR trim(NEW.text) LIKE '又错了%' THEN 'repeat'
    ELSE 'request' END)
 ON CONFLICT DO UPDATE SET n=n+1;
END;
CREATE TRIGGER experience_trial AFTER INSERT ON experiment_event
WHEN (SELECT enabled AND destination<>'' FROM experience_control) AND NEW.verdict IN ('keep','stop','extend','test')
BEGIN
 INSERT INTO experience_count(version,metric) VALUES ((SELECT release FROM experience_control),'trial.'||NEW.verdict)
 ON CONFLICT DO UPDATE SET n=n+1;
END;
CREATE TRIGGER experience_video AFTER INSERT ON computer_task_event
WHEN NEW.kind='finished' AND (SELECT enabled AND destination<>'' FROM experience_control)
 AND CASE WHEN json_valid(NEW.payload) THEN json_extract(NEW.payload,'$.status')='done' AND json_type(NEW.payload,'$.video')='object' ELSE 0 END
BEGIN
 INSERT INTO experience_count(version,metric) VALUES ((SELECT release FROM experience_control),'video.verified')
 ON CONFLICT DO UPDATE SET n=n+1;
END;

CREATE TRIGGER experience_phone AFTER UPDATE OF status ON errand
WHEN (SELECT enabled AND destination<>'' FROM experience_control)
 AND OLD.status NOT IN ('done','failed','stopped','cancelled') AND NEW.status IN ('done','failed','stopped','cancelled')
BEGIN
 INSERT INTO experience_count(version,metric,ms,cents)
 VALUES ((SELECT release FROM experience_control),'phone.'||CASE NEW.status WHEN 'done' THEN 'done' WHEN 'failed' THEN 'failed' ELSE 'stopped' END,
    max(0,min(86400000,coalesce(NEW.ended_at-NEW.created_at,0))),max(0,min(1000000,CAST(round(coalesce(NEW.cost_cny,0)*100) AS INTEGER))))
 ON CONFLICT DO UPDATE SET n=n+1,ms=ms+excluded.ms,cents=cents+excluded.cents;
END;

CREATE TRIGGER experience_pc AFTER UPDATE OF status ON computer_task
WHEN (SELECT enabled AND destination<>'' FROM experience_control)
 AND OLD.status NOT IN ('done','failed','stopped','cancelled') AND NEW.status IN ('done','failed','stopped','cancelled')
BEGIN
 INSERT INTO experience_count(version,metric,ms,cents)
 VALUES ((SELECT release FROM experience_control),'pc.'||CASE NEW.status WHEN 'done' THEN 'done' WHEN 'failed' THEN 'failed' ELSE 'stopped' END,
    max(0,min(86400000,coalesce(NEW.ended_at-NEW.created_at,0))),max(0,min(1000000,CAST(round(coalesce(NEW.cost_cny,0)*100) AS INTEGER))))
 ON CONFLICT DO UPDATE SET n=n+1,ms=ms+excluded.ms,cents=cents+excluded.cents;
END;

CREATE TRIGGER experience_flow AFTER UPDATE OF status ON run
WHEN (SELECT enabled AND destination<>'' FROM experience_control)
 AND OLD.status NOT IN ('done','failed','stopped','cancelled') AND NEW.status IN ('done','failed','stopped','cancelled')
BEGIN
 INSERT INTO experience_count(version,metric,ms,cents)
 VALUES ((SELECT release FROM experience_control),'flow.'||CASE NEW.status WHEN 'done' THEN 'done' WHEN 'failed' THEN 'failed' ELSE 'stopped' END,
    max(0,min(86400000,coalesce(NEW.ended_at-NEW.started_at,0))),max(0,min(1000000,CAST(round(coalesce(NEW.cost_cny,0)*100) AS INTEGER))))
 ON CONFLICT DO UPDATE SET n=n+1,ms=ms+excluded.ms,cents=cents+excluded.cents;
END;
