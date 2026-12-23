-- A previously typed identity is not proof of a live login.
ALTER TABLE browser_binding ADD COLUMN health TEXT NOT NULL DEFAULT 'unknown';
ALTER TABLE browser_binding ADD COLUMN detail TEXT NOT NULL DEFAULT '';
ALTER TABLE browser_binding ADD COLUMN interval_min INTEGER NOT NULL DEFAULT 0;
ALTER TABLE browser_binding ADD COLUMN next_check INTEGER NOT NULL DEFAULT 0;
ALTER TABLE browser_binding ADD COLUMN alert TEXT;
ALTER TABLE browser_binding ADD COLUMN last_sample INTEGER;
ALTER TABLE browser_binding ADD COLUMN sample_note TEXT NOT NULL DEFAULT '';
-- Preserve results on unbind. A replacement binding must not gain access to old tasks.
ALTER TABLE browser_post ADD COLUMN platform TEXT;
ALTER TABLE browser_post ADD COLUMN handle TEXT;
UPDATE browser_post SET (platform,handle)=(SELECT platform,handle FROM browser_binding WHERE id=browser_post.binding);
ALTER TABLE browser_post ADD COLUMN link TEXT;
ALTER TABLE browser_post ADD COLUMN candidate TEXT;
ALTER TABLE browser_post ADD COLUMN link_checked INTEGER;
ALTER TABLE browser_sample ADD COLUMN automatic INTEGER NOT NULL DEFAULT 0;
CREATE UNIQUE INDEX browser_result_url ON browser_post(owner,link) WHERE link IS NOT NULL;
