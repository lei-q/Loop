ALTER TABLE creative_items ADD COLUMN preview TEXT;
ALTER TABLE creative_items ADD COLUMN preview_at INTEGER;
CREATE INDEX creative_missing_preview ON creative_items(created_at DESC, id DESC)
WHERE removed=0 AND links!='[]' AND cover IS NULL AND preview_at IS NULL;
