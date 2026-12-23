-- Decisions belong to their source message. Never include them in memory search or prompts.
CREATE TABLE preference_observation (
  message_id TEXT PRIMARY KEY REFERENCES message(id) ON DELETE CASCADE,
  topic TEXT NOT NULL,
  choice TEXT NOT NULL
);
CREATE INDEX preference_observation_topic ON preference_observation(topic);

-- Withdraw legacy, unverified guesses only. Keep external-content review and explicit edits.
UPDATE ask SET status='dismissed', resolved_at=unixepoch('subsec')*1000
WHERE status='open' AND kind='suggest' AND json_extract(payload,'$.proposal') IS NULL
  AND json_extract(payload,'$.memoryId') IN (
    SELECT id FROM memory WHERE scope='user' AND source='loop' AND status='pending'
      AND json_extract(meta,'$.via') IN ('summary','chat','dream')
      AND NOT coalesce(json_extract(meta,'$.tainted'),0)
  );
UPDATE memory SET status='archived'
WHERE scope='user' AND source='loop' AND status='pending'
  AND json_extract(meta,'$.via') IN ('summary','chat','dream')
  AND NOT coalesce(json_extract(meta,'$.tainted'),0);
