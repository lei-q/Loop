-- 对话项目：多个话题共享一组项目背景和记忆。
CREATE TABLE chat_project (
    id          TEXT PRIMARY KEY,
    name        TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    created_at  INTEGER NOT NULL,
    updated_at  INTEGER NOT NULL
);

ALTER TABLE thread ADD COLUMN project_id TEXT REFERENCES chat_project(id) ON DELETE SET NULL;
CREATE INDEX thread_project ON thread(project_id, created_at DESC);
