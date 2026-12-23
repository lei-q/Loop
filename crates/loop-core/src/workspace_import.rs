//! Read the browser rebuild's SQLite snapshot once. Its history subtree mirrors
//! the desktop database, so only newly authored records belong in the import.
use crate::Store;
use anyhow::{Context, Result, ensure};
use rusqlite::{Connection, OpenFlags, OptionalExtension, TransactionBehavior, params};
use serde_json::{Value, json};
use std::path::Path;

const IMPORT: &str = "workspace.native.v2";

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

fn phone_id(id: &str) -> Result<String> {
    if let Some(code) = id.strip_prefix("adb-cloud-") {
        return Ok(format!("vmaos:{code}"));
    }
    Ok(urlencoding::decode(id.strip_prefix("adb-").unwrap_or(id))?.into_owned())
}

fn assets(tx: &Connection, state: &Value) -> Result<()> {
    let mut phones = std::collections::HashMap::new();
    // Wi-Fi can change the ADB endpoint. Existing account bindings are a
    // stronger identity than the last observed endpoint.
    for account in rows(&state["history"], "accounts")? {
        let bound = tx
            .query_row(
                "SELECT phone_id FROM account WHERE id=?1",
                [text(account, "id")?],
                |r| r.get::<_, String>(0),
            )
            .optional()?;
        if let Some(bound) = bound {
            phones.insert(text(account, "phoneId")?, bound);
        }
    }
    for phone in rows(state, "phones")? {
        let key = text(phone, "id")?;
        if phones.contains_key(key) {
            continue;
        }
        let id = phone_id(key)?;
        let cloud = phone["cloud"].as_str();
        let endpoint = match cloud {
            Some(code) => format!("cloud:vmaos:{code}"),
            None => format!("adb:{id}"),
        };
        let existing = tx
            .query_row(
                "SELECT id FROM phone WHERE id=?1 OR endpoint=?2 ORDER BY id=?1 DESC LIMIT 1",
                params![id, endpoint],
                |r| r.get::<_, String>(0),
            )
            .optional()?;
        if let Some(existing) = existing {
            phones.insert(key, existing);
            continue;
        }
        let region = phone["region"].as_str().unwrap_or("cn");
        let zone = if region == "gl" {
            "America/Los_Angeles"
        } else {
            "Asia/Shanghai"
        };
        let env = json!({"quality":phone["quality"],"phoneCode":cloud});
        tx.execute("INSERT INTO phone(id,name,region,endpoint,timezone,provider,model,env) VALUES(?1,?2,?3,?4,?5,?6,?7,?8)",
            params![id,text(phone,"name")?,region,endpoint,zone,cloud.map(|_|"vmaos"),phone["model"].as_str(),env.to_string()])?;
        phones.insert(key, id);
    }
    for a in rows(state, "accounts")? {
        let id = text(a, "id")?;
        let exists: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM account WHERE id=?1)",
            [id],
            |r| r.get(0),
        )?;
        if !exists {
            let phone = phones.get(text(a, "phoneId")?).context("账号未关联手机")?;
            let persona = a["personaId"].as_str().unwrap_or(id);
            let platform = crate::social::platform_by_name(text(a, "platform")?)?;
            let handle = text(a, "name")?;
            let rules = rows(a, "rules")?;
            tx.execute("INSERT INTO persona(id,name,voice,rules,bio) VALUES(?1,?2,?3,?4,?5) ON CONFLICT(id) DO NOTHING",
                params![persona,a["persona"].as_str().unwrap_or(handle),a["voice"].as_str().unwrap_or_default(),serde_json::to_string(rules)?,a["note"].as_str().unwrap_or_default()])?;
            let status = if a["paused"] == true {
                "paused"
            } else if a["loginRequired"] == true {
                "bad"
            } else {
                "new"
            };
            tx.execute("INSERT INTO account(id,phone_id,persona_id,platform,handle,goal,status,topic,profile_bio,avatar_data) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)",
                params![id,phone,persona,platform.id,handle,a["goal"].as_str().unwrap_or_default(),status,a["topic"].as_str().unwrap_or_default(),a["profileBio"].as_str().unwrap_or_default(),a["avatarData"].as_str()])?;
        }
        for point in rows(a, "profileHistory")? {
            let at = timestamp(tx, &point["observedAt"])?;
            let mut posts = rows(point, "posts")?.to_vec();
            for post in &mut posts {
                if let Some(obj) = post.as_object_mut()
                    && let Some(time) = obj.remove("readAt")
                {
                    obj.insert("read_at".into(), time);
                }
            }
            tx.execute("INSERT INTO snapshot(account_id,at,followers,posts) VALUES(?1,?2,?3,?4) ON CONFLICT(account_id,at) DO NOTHING",
                params![id,at,point["followers"].as_i64(),serde_json::to_string(&posts)?])?;
        }
    }
    Ok(())
}

fn activity(tx: &Connection, source: &Connection) -> Result<()> {
    if !source.table_exists(None, "activity")? {
        return Ok(());
    }
    let mut stmt = source.prepare("SELECT kind,body FROM activity ORDER BY at,rowid")?;
    let mut cursor = stmt.query([])?;
    while let Some(row) = cursor.next()? {
        let body: String = row.get(1)?;
        let item: Value = serde_json::from_str(&body)?;
        match row.get::<_, String>(0)?.as_str() {
            "usage" => {
                tx.execute(
                    "INSERT INTO ledger(at,account_id,cap,model,tokens_in,tokens_out,cost_cny,ms)
                    VALUES(?1,?2,?3,?4,?5,?6,?7,?8)",
                    params![
                        item["at"].as_i64(),
                        item["accountId"].as_str(),
                        text(&item, "cap")?,
                        text(&item, "model")?,
                        item["tokensIn"].as_i64(),
                        item["tokensOut"].as_i64(),
                        item["costCny"].as_f64(),
                        item["ms"].as_i64()
                    ],
                )?;
            }
            "transfer" => {
                // Legacy transfer rows already have native IDs. Import only UUIDs
                // generated by the browser so clearing native history stays final.
                let id = text(&item, "id")?;
                if id.len() != 36 {
                    continue;
                }
                let status = match item["status"].as_str() {
                    Some("done") => "done",
                    Some("cancelled") => "cancelled",
                    _ => "failed",
                };
                let local = item["savedPath"].as_str().unwrap_or_default();
                tx.execute("INSERT INTO transfer(id,batch,phone_id,phone_name,direction,name,local_path,remote_path,size,status,error,created_at,started_at,ended_at,files,folder)
                    VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16) ON CONFLICT(id) DO NOTHING",
                    params![id,text(&item,"batch")?,phone_id(text(&item,"phoneId")?)?,text(&item,"phoneName")?,text(&item,"direction")?,text(&item,"name")?,local,text(&item,"remotePath")?,item["size"].as_i64(),status,item["error"].as_str().unwrap_or_default(),item["createdAt"].as_i64(),item["startedAt"].as_i64(),item["endedAt"].as_i64(),item["files"].as_i64().unwrap_or(1),item["folder"].as_bool().unwrap_or(false)])?;
            }
            _ => {}
        }
    }
    Ok(())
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
    let mut browser = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    let source = browser.transaction()?;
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
    assets(&tx, &state)?;
    activity(&tx, &source)?;
    if let Some(budget) = state.get("budget").filter(|v| v.is_object()) {
        let value: crate::billing::Budget = serde_json::from_value(budget.clone())?;
        tx.execute(
            "INSERT INTO setting(key,value) VALUES('budget',?1) ON CONFLICT(key) DO NOTHING",
            [serde_json::to_string(&value)?],
        )?;
    }
    if source.table_exists(None, "drafts")? {
        let drafts: Option<String> = source
            .query_row("SELECT body FROM drafts WHERE id=1", [], |r| r.get(0))
            .optional()?;
        if let Some(drafts) = drafts {
            crate::broadcast_drafts::save_conn(&tx, 0, &drafts)?;
        }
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
        tx.execute("INSERT INTO thread(id,title,refs,created_at,project_id,memory_account) VALUES(?1,?2,?3,?4,(SELECT id FROM chat_project WHERE id=?5),CASE WHEN json_array_length(?3)=1 THEN json_extract(?3,'$[0]') END) ON CONFLICT(id) DO NOTHING",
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
    fn native_asset_binding_and_activity_are_imported_once() -> Result<()> {
        let store = Store::memory()?;
        let path = std::env::temp_dir().join(crate::runlog::new_id("assets-test"));
        let source = Connection::open(&path)?;
        source.execute_batch(
            "CREATE TABLE workspace(id INTEGER PRIMARY KEY,body TEXT);
            CREATE TABLE activity(kind TEXT, at INTEGER, body TEXT);
            CREATE TABLE drafts(id INTEGER PRIMARY KEY,body TEXT);",
        )?;
        let state = json!({"phones":[{"id":"adb-usb%3A123","name":"手机"}],
            "accounts":[{"id":"acct","name":"账号","phoneId":"adb-usb%3A123","platform":"小红书","profileHistory":[{"observedAt":"2026-12-21T06:00:00.000Z","followers":321}]}],
            "budget":{"monthlyCny":40},
            "memories":[{"id":"note","scope":"account","accountId":"acct","title":"rule","content":"简洁","updatedAt":"2026-12-21T06:00:00Z"}]});
        source.execute("INSERT INTO workspace VALUES(1,?1)", [state.to_string()])?;
        source.execute(
            "INSERT INTO drafts VALUES(1,?1)",
            [json!({"group":{"source":{"title":"草稿"}}}).to_string()],
        )?;
        source.execute("INSERT INTO activity VALUES('usage',1,?1)",[json!({"cap":"chat","model":"model","at":1,"accountId":"acct","tokensIn":5,"tokensOut":7,"costCny":2.5,"ms":30}).to_string()])?;
        source.execute("INSERT INTO activity VALUES('transfer',2,?1)",[json!({"id":"aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa","batch":"batch","phoneId":"adb-usb%3A123","phoneName":"手机","direction":"up","name":"demo","remotePath":"demo","size":1,"status":"done","createdAt":2}).to_string()])?;
        import(&store, &path)?;
        import(&store, &path)?;
        let account = crate::view::accounts(&store)?.pop().unwrap();
        assert_eq!(account.phone_id, "usb:123");
        assert_eq!(account.followers, Some(321));
        assert_eq!(
            crate::memory::get(&store, "note")?
                .unwrap()
                .account_id
                .as_deref(),
            Some("acct")
        );
        assert_eq!(crate::billing::budget(&store)?.monthly_cny, 40.0);
        assert_eq!(crate::transfer::list(&store, Some("usb:123"), 10)?.len(), 1);
        assert_eq!(
            store
                .conn()
                .query_row("SELECT sum(cost_cny) FROM ledger", [], |r| r
                    .get::<_, f64>(0))?,
            2.5
        );
        assert_eq!(crate::broadcast_drafts::read(&store, -1)?.revision, 1);
        drop(source);
        std::fs::remove_file(path)?;
        Ok(())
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
        let counts = store.conn().query_row("SELECT (SELECT count(*) FROM phone WHERE removed_at IS NULL), (SELECT count(*) FROM account WHERE removed_at IS NULL), (SELECT count(*) FROM transfer), (SELECT count(*) FROM ledger), (SELECT count(*) FROM snapshot)", [], |r|Ok((r.get::<_,i64>(0)?,r.get::<_,i64>(1)?,r.get::<_,i64>(2)?,r.get::<_,i64>(3)?,r.get::<_,i64>(4)?)))?;
        let drafts: Value =
            serde_json::from_str(&crate::broadcast_drafts::read(&store, -1)?.body.unwrap())?;
        println!(
            "phones/accounts/transfers/ledger/snapshots {counts:?}, drafts {}",
            drafts.as_object().unwrap().len()
        );
        println!("threads/messages/memories {before:?} -> {after:?}");
        Ok(())
    }
}
