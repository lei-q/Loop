//! Disposable, bounded cache beside this workspace. No credentials or executable HTML.
use super::*;
use rusqlite::{Connection, params};
use sha2::{Digest, Sha256};

#[derive(Clone)]
pub(super) struct Cache(Arc<Mutex<Connection>>);

pub(super) fn key(input: &str) -> String {
    format!("{:x}", Sha256::digest(input.as_bytes()))
}

impl Cache {
    pub fn open(path: &std::path::Path) -> Self {
        let init = |db: Connection| -> rusqlite::Result<Self> {
            db.execute_batch(
                "CREATE TABLE IF NOT EXISTS entry(
                idea INTEGER, name TEXT, content TEXT NOT NULL, touched INTEGER NOT NULL,
                PRIMARY KEY(idea,name));",
            )?;
            Ok(Self(Arc::new(Mutex::new(db))))
        };
        Connection::open(path)
            .and_then(init)
            .unwrap_or_else(|_| init(Connection::open_in_memory().unwrap()).unwrap())
    }
    pub fn get(&self, id: i64, name: &str) -> Option<String> {
        let db = self.0.lock().ok()?;
        let result = db
            .query_row(
                "SELECT content FROM entry WHERE idea=? AND name=?",
                params![id, name],
                |row| row.get(0),
            )
            .ok()?;
        let _ = db.execute(
            "UPDATE entry SET touched=? WHERE idea=? AND name=?",
            params![now(), id, name],
        );
        Some(result)
    }
    pub fn put(&self, id: i64, name: &str, data: &str) {
        if data.len() > 3_000_000 {
            return;
        }
        let Ok(db) = self.0.lock() else { return };
        let _ = db.execute(
            "INSERT OR REPLACE INTO entry VALUES(?,?,?,?)",
            params![id, name, data, now()],
        );
        // Keep recent documents, translations and pictures within 128 MiB.
        let _=db.execute_batch("DELETE FROM entry WHERE rowid IN (SELECT rid FROM (
            SELECT rowid AS rid,sum(octet_length(content)) OVER (ORDER BY touched DESC,rowid DESC) AS bytes FROM entry
        ) WHERE bytes>134217728)");
    }
    pub fn remove(&self, id: i64) {
        if let Ok(db) = self.0.lock() {
            let _ = db.execute("DELETE FROM entry WHERE idea=?", [id]);
        }
    }
}

#[test]
fn creative_cache_reopen_and_remove() {
    let path = std::env::temp_dir().join(format!("creative-{}.sqlite", rand::random::<u64>()));
    Cache::open(&path).put(5, "doc", "hello");
    let c = Cache::open(&path);
    assert_eq!(c.get(5, "doc").as_deref(), Some("hello"));
    assert!(c.get(6, "doc").is_none());
    c.remove(5);
    assert!(c.get(5, "doc").is_none());
    drop(c);
    std::fs::remove_file(path).unwrap();
}
