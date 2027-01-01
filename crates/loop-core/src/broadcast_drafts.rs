//! One revision per desktop draft collection. The editor resolves conflicts by group.
use crate::Store;
use anyhow::{Result, ensure};
use rusqlite::{Connection, OptionalExtension, params};
use serde::Serialize;
use serde_json::Value;

const KEY: &str = "broadcast.drafts.v1";

#[derive(Serialize, serde::Deserialize)]
pub struct Snapshot {
    pub revision: i64,
    pub body: Option<String>,
}

pub fn read(store: &Store, known: i64) -> Result<Snapshot> {
    let snapshot = store.conn().query_row(
        "SELECT json_extract(value,'$.revision'), CASE WHEN json_extract(value,'$.revision')<>?2 THEN json_extract(value,'$.body') END FROM setting WHERE key=?1",
        params![KEY,known], |row| Ok(Snapshot { revision: row.get(0)?, body: row.get(1)? })
    ).optional()?;
    Ok(snapshot.unwrap_or_else(|| Snapshot {
        revision: 0,
        body: (known != 0).then(|| "{}".into()),
    }))
}

pub fn save(store: &Store, revision: i64, body: &str) -> Result<bool> {
    save_conn(&store.conn(), revision, body)
}

pub(crate) fn save_conn(c: &Connection, revision: i64, body: &str) -> Result<bool> {
    let groups: Value = serde_json::from_str(body)?;
    ensure!(groups.is_object(), "分发草稿格式错误");
    let changed = if revision == 0 {
        c.execute("INSERT INTO setting(key,value) VALUES(?1,json_object('revision',1,'body',?2)) ON CONFLICT(key) DO NOTHING", params![KEY,body])?
    } else {
        c.execute("UPDATE setting SET value=json_object('revision',?3+1,'body',?2) WHERE key=?1 AND json_extract(value,'$.revision')=?3", params![KEY,body,revision])?
    };
    Ok(changed == 1)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn stale_window_cannot_replace_a_newer_draft() {
        let store = Store::memory().unwrap();
        assert_eq!(read(&store, -1).unwrap().revision, 0);
        let draft = r#"{"group":{"source":{"title":"测试"}}}"#;
        assert!(save(&store, 0, draft).unwrap());
        assert!(!save(&store, 0, "{}").unwrap());
        assert_eq!(read(&store, 0).unwrap().body.as_deref(), Some(draft));
        assert!(read(&store, 1).unwrap().body.is_none());
        assert!(save(&store, 1, "{}").unwrap());
        assert!(!save(&store, 1, draft).unwrap());
        assert!(save(&store, 2, "[]").is_err());
        assert_eq!(read(&store, 1).unwrap().revision, 2);
    }
}
