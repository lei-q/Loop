-- Runs the user starts by hand (「现在跑一次」/ 交代一件事 · 只这一次) run right away, even
-- during the phone's night rest; scheduled runs still wait for the morning.
ALTER TABLE run ADD COLUMN manual INTEGER NOT NULL DEFAULT 0;
