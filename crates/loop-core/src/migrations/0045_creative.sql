CREATE TABLE creative_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    message_key TEXT UNIQUE,
    created_at INTEGER NOT NULL,
    links TEXT NOT NULL,
    note TEXT NOT NULL,
    favorite INTEGER NOT NULL DEFAULT 0,
    cover TEXT,
    removed INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX creative_recent ON creative_items(removed, created_at DESC, id DESC);
