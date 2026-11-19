-- 人物背景: a longer description of who the persona is (age, city, life, story), next to the
-- one-line voice and the bottom lines. Replies and captions read it.
ALTER TABLE persona ADD COLUMN bio TEXT NOT NULL DEFAULT '';
