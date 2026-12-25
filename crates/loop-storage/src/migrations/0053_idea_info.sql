ALTER TABLE creative_items ADD COLUMN preview_info TEXT;
-- Refresh existing link-only cards and project previews once. Keep their old artwork until success.
UPDATE creative_items SET preview_at=NULL
WHERE removed=0 AND links!='[]' AND cover IS NULL AND (
    trim(note)='' OR links LIKE '%github.com/%' OR links LIKE '%skills.sh/%'
    OR links LIKE '%clawhub.ai/%' OR links LIKE '%/status/%'
);
