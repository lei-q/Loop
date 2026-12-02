-- 对话 starts phone tasks itself (`phone_task`) and is woken when one ends.
--  errand.origin  'card' (the user pressed 开始) | 'chat' (the 对话 started it)
--  errand.brief   what the 对话 handed over with it: background, what is known about the user, skills
--  thread.wake_*  how far the 对话 has gone on by itself since the user last spoke (see `wake.rs`)
ALTER TABLE errand ADD COLUMN origin TEXT NOT NULL DEFAULT 'card';
ALTER TABLE errand ADD COLUMN brief TEXT;
ALTER TABLE thread ADD COLUMN wake_depth INTEGER NOT NULL DEFAULT 0;
ALTER TABLE thread ADD COLUMN wake_cost REAL NOT NULL DEFAULT 0;
