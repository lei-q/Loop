//! 对话 (prototype `#v-chat`): threads with Loop, stored in `thread` / `message`.
//!
//! The pinned「今日」thread is not stored: it is built from today's facts each time. Other
//! threads are the user's topics; each user message gets an answer from the `chat` model
//! capability, which sees the app's real state (accounts, numbers, what ran, what waits).

use crate::Store;
use crate::runlog::{new_id, now_ms};
use anyhow::Result;
use rusqlite::{OptionalExtension, params};
use serde::Serialize;
use serde_json::{Value, json};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadView {
    pub id: String,
    pub title: String,
    pub sub: String,
    pub created_at: i64,
    pub last_at: i64,
    /// Account ids this thread is about (from「在对话里聊它」/ actions).
    pub refs: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageView {
    pub id: String,
    pub role: String,
    pub text: String,
    /// Optional action Loop proposed: { kind, skillId, accountId, schedule, page, label, done }.
    pub action: Value,
    pub at: i64,
}

pub fn threads(store: &Store) -> Result<Vec<ThreadView>> {
    let c = store.conn();
    let mut st = c.prepare(
        "SELECT t.id, t.title, t.refs, t.created_at,
           coalesce((SELECT max(at) FROM message m WHERE m.thread_id = t.id), t.created_at),
           coalesce((SELECT text FROM message m WHERE m.thread_id = t.id ORDER BY at DESC, rowid DESC LIMIT 1), '')
         FROM thread t ORDER BY 5 DESC",
    )?;
    let rows = st.query_map([], |r| {
        let last: String = r.get(5)?;
        Ok(ThreadView {
            id: r.get(0)?,
            title: r.get(1)?,
            refs: serde_json::from_str(&r.get::<_, String>(2)?).unwrap_or_default(),
            created_at: r.get(3)?,
            last_at: r.get(4)?,
            sub: last.chars().take(24).collect(),
        })
    })?;
    Ok(rows.collect::<Result<_, _>>()?)
}

pub fn messages(store: &Store, thread_id: &str) -> Result<Vec<MessageView>> {
    let c = store.conn();
    let mut st = c.prepare("SELECT id, role, text, refs, at FROM message WHERE thread_id=?1 ORDER BY at, rowid")?;
    let rows = st.query_map(params![thread_id], |r| {
        Ok(MessageView {
            id: r.get(0)?,
            role: r.get(1)?,
            text: r.get(2)?,
            action: serde_json::from_str(&r.get::<_, String>(3)?).unwrap_or(Value::Null),
            at: r.get(4)?,
        })
    })?;
    Ok(rows.collect::<Result<_, _>>()?)
}

pub fn new_thread(store: &Store, title: &str, refs: &[String]) -> Result<String> {
    let id = new_id("thr");
    store.conn().execute(
        "INSERT INTO thread(id, title, refs, created_at) VALUES (?1, ?2, ?3, ?4)",
        params![id, if title.trim().is_empty() { "新话题" } else { title.trim() }, serde_json::to_string(refs)?, now_ms()],
    )?;
    Ok(id)
}

pub fn rename(store: &Store, thread_id: &str, title: &str) -> Result<()> {
    store.conn().execute("UPDATE thread SET title=?2 WHERE id=?1", params![thread_id, title])?;
    Ok(())
}

pub fn delete(store: &Store, thread_id: &str) -> Result<()> {
    store.conn().execute("DELETE FROM thread WHERE id=?1", params![thread_id])?;
    Ok(())
}

pub fn add_message(store: &Store, thread_id: &str, role: &str, text: &str, action: &Value) -> Result<String> {
    let id = new_id("msg");
    store.conn().execute(
        "INSERT INTO message(id, thread_id, role, text, refs, at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![id, thread_id, role, text, action.to_string(), now_ms()],
    )?;
    Ok(id)
}

/// Mark a proposed action as done (the button turns into「已交给 Loop」).
pub fn action_done(store: &Store, message_id: &str) -> Result<()> {
    let cur: Option<String> = store.conn().query_row("SELECT refs FROM message WHERE id=?1", params![message_id], |r| r.get(0)).optional()?;
    let mut v: Value = cur.and_then(|s| serde_json::from_str(&s).ok()).unwrap_or(Value::Null);
    if v.is_object() {
        v["done"] = json!(true);
        store.conn().execute("UPDATE message SET refs=?2 WHERE id=?1", params![message_id, v.to_string()])?;
    }
    Ok(())
}

/// The app's state as plain text for the chat model (what Loop may talk about).
pub fn context(store: &Store) -> Result<String> {
    let facts = crate::summary::facts(store, 24)?;
    let mut out = vec![format!("今天一句话：{}", crate::summary::one_line(&facts))];
    let accounts = crate::view::accounts(store)?;
    let phones = crate::view::phones(store)?;
    for a in &accounts {
        let phone = phones.iter().find(|p| p.id == a.phone_id);
        out.push(format!(
            "账号 {}（id {}）：人设「{}」，手机 {}，粉丝 {}，较前一次 {}，状态 {}{}；回评论：{}",
            a.handle,
            a.id,
            a.persona_name,
            phone.map(|p| p.name.as_str()).unwrap_or("?"),
            a.followers.map(|f| f.to_string()).unwrap_or_else(|| "未读".into()),
            a.delta.map(|d| format!("{d:+}")).unwrap_or_else(|| "—".into()),
            a.status,
            if a.status_note.is_empty() { String::new() } else { format!("（{}）", a.status_note) },
            a.reply_trust.as_deref().unwrap_or("未开启"),
        ));
        for j in crate::view::jobs(store, &a.id)? {
            out.push(format!(
                "  · 在做：{}，节奏 {}，近 30 天 {} 次成功 {} 次",
                crate::view::skill_title(&j.skill_id),
                j.schedule,
                j.runs_30d,
                j.ok_30d
            ));
        }
        if let Some(s) = crate::stats::latest(store, &a.id)? {
            let vs = crate::stats::vs_usual(&s.posts);
            let top: Vec<String> = s
                .posts
                .iter()
                .zip(vs.iter())
                .take(5)
                .map(|(p, v)| format!("「{}」赞{} 藏{} 评{}{}", p.title, p.likes.unwrap_or(0), p.saves.unwrap_or(0), p.comments.unwrap_or(0), v.ratio.map(|r| format!(" 比平时×{r}")).unwrap_or_default()))
                .collect();
            if !top.is_empty() {
                out.push(format!("  · 最近笔记：{}", top.join("；")));
            }
        }
    }
    for p in &phones {
        out.push(format!(
            "手机 {}：{}{}，休息 {}–{}",
            p.name,
            if p.region == "cn" { "国内" } else { "海外" },
            p.running.as_deref().map(|r| format!("，正在{r}")).unwrap_or_default(),
            p.quiet_from,
            p.quiet_to
        ));
    }
    let asks = crate::view::asks(store)?;
    let drafts = crate::view::drafts(store)?;
    if !asks.is_empty() || !drafts.is_empty() {
        out.push(format!("等用户处理：{} 件需要你，{} 条回复草稿等确认", asks.len(), drafts.len()));
        for a in asks.iter().take(5) {
            out.push(format!("  · {}：{}", a.title, a.body));
        }
    }
    let since = now_ms() - 24 * 3_600_000;
    let runs = crate::view::runs(store, None, None, since)?;
    let done = runs.iter().filter(|r| r.status == "done").count();
    let failed: Vec<String> = runs.iter().filter(|r| r.status == "failed").map(|r| format!("{} {}", crate::view::skill_title(&r.skill_id), r.error.clone().unwrap_or_default())).collect();
    out.push(format!("24 小时内运行 {} 次，失败 {} 次{}", done + failed.len(), failed.len(), if failed.is_empty() { String::new() } else { format!("：{}", failed.join("；")) }));
    Ok(out.join("\n"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn threads_and_messages() {
        let dir = std::env::temp_dir().join(format!("loop-chat-{}-{}", std::process::id(), rand::random::<u32>()));
        std::fs::create_dir_all(&dir).unwrap();
        let s = Store::open(&dir.join("t.db")).unwrap();
        let t = new_thread(&s, "回评论节奏", &[]).unwrap();
        add_message(&s, &t, "user", "每 2 小时回一次", &Value::Null).unwrap();
        let m = add_message(&s, &t, "loop", "好", &json!({"kind":"assign","label":"交给 Loop"})).unwrap();
        action_done(&s, &m).unwrap();
        let ms = messages(&s, &t).unwrap();
        assert_eq!(ms.len(), 2);
        assert_eq!(ms[1].action["done"], true);
        let ts = threads(&s).unwrap();
        assert_eq!(ts[0].sub, "好");
        assert!(context(&s).unwrap().contains("今天一句话"));
        delete(&s, &t).unwrap();
        assert!(threads(&s).unwrap().is_empty());
    }
}
