-- A stable comparison label for content or market series.
-- It is account-scoped because the same persona may have different topics on
-- different platforms, while the same topic may belong to different personas.
ALTER TABLE account ADD COLUMN topic TEXT NOT NULL DEFAULT '';
CREATE INDEX account_topic ON account(topic) WHERE removed_at IS NULL;
