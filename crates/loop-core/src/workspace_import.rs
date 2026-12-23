//! Read the browser rebuild's SQLite snapshot once. Its history subtree mirrors
//! the desktop database, so only newly authored records belong in the import.
use crate::Store;
use anyhow::{Context, Result, ensure};
use rusqlite::{Connection, OpenFlags, OptionalExtension, TransactionBehavior, params};
use serde_json::{Value, json};
use std::path::Path;

const IMPORT: &str = "workspace.chat-memory.v1";

fn rows<'a>(state: &'a Value, key: &str) -> Result<&'a [Value]> {
    match state.get(key) {
        None => Ok(&[]),
        Some(value) => Ok(value.as_array().context("工作台列表格式错误")?),
    }
}

fn text<'a>(row: &'a Value, key: &str) -> Result<&'a str> {
    row[key]
        .as_str()
        .with_context(|| format!("工作台缺少字段 {key}"))
}

fn timestamp(c: &Connection, value: &Value) -> Result<i64> {
    if let Some(ms) = value.as_i64() {
        return Ok(ms);
    }
    let raw = value.as_str().context("缺少记录时间")?;
    if let Some((date, clock)) = raw.split_once(' ')
        && date.contains('/')
    {
        // Early builds stored zh-CN local time truncated to 16 characters.
        let mut parts = date.split('/');
        let year: u16 = parts.next().context("缺少年份")?.parse()?;
        let month: u8 = parts.next().context("缺少月份")?.parse()?;
        let day: u8 = parts.next().context("缺少日期")?.parse()?;
        let local = format!(
            "{year:04}-{month:02}-{day:02} {}",
            clock.get(..5).context("缺少时间")?
        );
        return Ok(c.query_row("SELECT unixepoch(?1,'utc')*1000", [local], |r| r.get(0))?);
    }
    Ok(c.query_row(
        "SELECT CAST(round(unixepoch(?1,'subsec')*1000) AS INTEGER)",
        [raw],
        |r| r.get(0),
    )?)
}

fn message_refs(row: &Value) -> Value {
    if row["role"] == "user" {
        let mut meta = row["meta"].clone();
        // A browser path cannot confer desktop file access. Keep display names.
        if let Some(fields) = meta.as_object_mut() {
            fields.remove("localFiles");
        }
        return json!({"meta":meta});
    }
    // Browser actions and widgets belong to a retired executor. Import the
    // conversation as a transcript, never as fresh authorizations or jobs.
    json!({"action":null,"thinking":row["thinking"],"steps":row["steps"]})
}

pub fn import(store: &Store, path: &Path) -> Result<usize> {
    if !path.try_exists()? {
        return Ok(0);
    }
    let imported = |c: &Connection| {
        c.query_row(
            "SELECT EXISTS(SELECT 1 FROM setting WHERE key=?1)",
            [IMPORT],
            |r| r.get::<_, bool>(0),
        )
    };
    if imported(&store.conn())? {
        return Ok(0);
    }
    let source = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    let body: Option<String> =
        source.query_row("SELECT body FROM workspace WHERE id=1", [], |r| r.get(0))?;
    let Some(body) = body else {
        return Ok(0);
    };
    let state: Value = serde_json::from_str(&body)?;
    ensure!(state.is_object(), "工作台数据格式错误");
    let mut conn = store.conn();
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    if imported(&tx)? {
        return Ok(0);
    }
    let mut count = 0;
    for project in rows(&state, "projects")? {
        let created = timestamp(&tx, &project["createdAt"])?;
        tx.execute("INSERT INTO chat_project(id,name,description,created_at,updated_at) VALUES(?1,?2,?3,?4,?5) ON CONFLICT(id) DO NOTHING",
            params![text(project,"id")?,text(project,"name")?,project["description"].as_str().unwrap_or_default(),created,project["updatedAt"].as_i64().unwrap_or(created)])?;
    }
    let threads = rows(&state, "threads")?;
    for message in rows(&state, "conversations")? {
        let tid = message["threadId"].as_str().unwrap_or("local-history");
        let thread = threads.iter().find(|t| t["id"] == tid);
        let at = match message["at"].as_i64() {
            Some(ms) => ms,
            None => timestamp(&tx, &message["createdAt"])?,
        };
        let title = thread
            .and_then(|t| t["title"].as_str())
            .unwrap_or("之前的对话");
        let refs = thread
            .and_then(|t| t["refs"].as_array())
            .cloned()
            .unwrap_or_default();
        tx.execute("INSERT INTO thread(id,title,refs,created_at,project_id) VALUES(?1,?2,?3,?4,(SELECT id FROM chat_project WHERE id=?5)) ON CONFLICT(id) DO NOTHING",
            params![tid,title,serde_json::to_string(&refs)?,thread.and_then(|t|t["createdAt"].as_i64()).unwrap_or(at),thread.and_then(|t|t["projectId"].as_str())])?;
        count += tx.execute("INSERT INTO message(id,thread_id,role,text,refs,at) VALUES(?1,?2,?3,?4,?5,?6) ON CONFLICT(id) DO NOTHING",
            params![text(message,"id")?,tid,text(message,"role")?,text(message,"content")?,message_refs(message).to_string(),at])?;
    }
    for memory in rows(&state, "memories")? {
        let scope = text(memory, "scope")?;
        let account = memory["accountId"].as_str();
        if scope == "account" {
            let exists = tx
                .query_row("SELECT id FROM account WHERE id=?1", [account], |r| {
                    r.get::<_, String>(0)
                })
                .optional()?;
            if exists.is_none() {
                continue;
            }
        }
        let native_scope = match scope {
            "user" | "account" => scope,
            _ => "loop",
        };
        let kind = match memory["title"].as_str() {
            Some(k @ ("rule" | "audience" | "pattern" | "lesson" | "preference" | "fact")) => k,
            _ => "lesson",
        };
        let source = if memory["source"] == "用户编辑" {
            "you"
        } else {
            "data"
        };
        let status = if memory["archived"] == true {
            "archived"
        } else {
            "active"
        };
        let updated = timestamp(&tx, &memory["updatedAt"])?;
        let meta = json!({"scope":scope,"source":memory["source"],"title":memory["title"],"confidence":memory["confidence"]});
        tx.execute("INSERT INTO memory(id,scope,subject,account_id,kind,source,status,text,meta,valid_until,created_at,updated_at)
            VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12) ON CONFLICT(id) DO NOTHING",
            params![text(memory,"id")?,native_scope,memory["agentId"].as_str(),account,kind,source,status,text(memory,"content")?,meta.to_string(),memory["validUntil"].as_i64(),memory["createdAt"].as_i64().unwrap_or(updated),updated])?;
    }
    tx.execute("INSERT INTO setting(key,value) VALUES(?1,'true')", [IMPORT])?;
    tx.commit()?;
    Ok(count)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn imports_only_new_messages_preserves_native_edits_and_never_replays_actions() {
        let store = Store::memory().unwrap();
        let thread = crate::chat::new_thread(&store, "正式版标题", &[]).unwrap();
        let path = std::env::temp_dir().join(crate::runlog::new_id("workspace-test"));
        let source = Connection::open(&path).unwrap();
        source
            .execute_batch("CREATE TABLE workspace(id INTEGER PRIMARY KEY,body TEXT)")
            .unwrap();
        let mut state = json!({"threads":[{"id":thread,"title":"旧版标题"}],
            "history":{"messages":[{"id":"old"}]},
            "conversations":[{"id":"user","threadId":thread,"role":"user","content":"请求","at":1,"meta":{"localFiles":["private"],"files":["test.txt"]}},
                {"id":"answer","threadId":thread,"role":"invalid","content":"已完成","at":2,"action":{"kind":"do"}}],
            "memories":[{"id":"note","scope":"user","title":"preference","content":"简洁","updatedAt":"2026/1/1 09:18:3"}]});
        source
            .execute("INSERT INTO workspace VALUES(1,?1)", [state.to_string()])
            .unwrap();
        assert!(import(&store, &path).is_err());
        assert!(crate::chat::messages(&store, &thread).unwrap().is_empty());
        state["conversations"][1]["role"] = json!("loop");
        source
            .execute("UPDATE workspace SET body=?1", [state.to_string()])
            .unwrap();
        assert_eq!(import(&store, &path).unwrap(), 2);
        let messages = crate::chat::desktop_messages(&store, &thread).unwrap();
        assert!(messages[0].meta["localFiles"].is_null());
        assert!(messages[1].action.is_null());
        assert_eq!(crate::chat::threads(&store).unwrap()[0].title, "正式版标题");
        assert!(crate::memory::get(&store, "note").unwrap().is_some());
        crate::chat::delete(&store, &thread).unwrap();
        assert_eq!(import(&store, &path).unwrap(), 0);
        assert!(crate::chat::threads(&store).unwrap().is_empty());
        drop(source);
        std::fs::remove_file(path).unwrap();
    }
    #[test]
    #[ignore = "requires a desktop snapshot and browser workspace"]
    fn migrate_copy_twice() -> Result<()> {
        let path = std::env::var("LOOP_IMPORT_TEST_DIR")?;
        let dir = Path::new(&path);
        let store = Store::open(&dir.join("desktop-copy.db"))?;
        let totals = || -> rusqlite::Result<(i64, i64, i64)> {
            store.conn().query_row("SELECT (SELECT count(*) FROM thread),(SELECT count(*) FROM message),(SELECT count(*) FROM memory)", [], |r|Ok((r.get(0)?,r.get(1)?,r.get(2)?)))
        };
        let before = totals()?;
        let added = import(&store, &dir.join("workspace.db"))?;
        let after = totals()?;
        assert_eq!(after.1 - before.1, added as i64);
        assert_eq!(import(&store, &dir.join("workspace.db"))?, 0);
        assert_eq!(after, totals()?);
        let threads = crate::chat::threads(&store)?;
        let mut messages = 0;
        for thread in &threads {
            messages += crate::chat::desktop_messages(&store, &thread.id)?.len();
        }
        assert_eq!(messages as i64, after.1);
        println!("threads/messages/memories {before:?} -> {after:?}");
        Ok(())
    }
}
