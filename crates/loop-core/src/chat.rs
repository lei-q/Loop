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
    /// On the user's messages: what came with it, { skills: [name], files: [name], mentions: [label] }.
    pub meta: Value,
    /// On Loop's: what it changed by itself ([`crate::assistant::Change`]), each undoable.
    pub changes: Value,
    /// On Loop's: what it looked up / did on the way, one short label each (查看 @树语 的人设…).
    pub steps: Value,
    pub at: i64,
}

/// Loop's message column: `{action, changes, steps}`, or (older rows) the action itself.
fn split_loop_refs(refs: Value) -> (Value, Value, Value) {
    let new_form = refs.is_object() && refs.get("kind").is_none() && (refs.get("changes").is_some() || refs.get("steps").is_some() || refs.get("action").is_some());
    if new_form {
        let g = |k: &str| refs.get(k).cloned().unwrap_or(Value::Null);
        (g("action"), g("changes"), g("steps"))
    } else {
        (refs, Value::Null, Value::Null)
    }
}

/// What Loop's answer carries besides its text.
pub fn loop_refs(action: &Value, changes: &[crate::assistant::Change], steps: &[String]) -> Value {
    if changes.is_empty() && steps.is_empty() {
        return action.clone();
    }
    json!({ "action": action, "changes": changes, "steps": steps })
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
        let role: String = r.get(1)?;
        let refs: Value = serde_json::from_str(&r.get::<_, String>(3)?).unwrap_or(Value::Null);
        // The same column holds Loop's proposed action, or the user's attachments ({"meta": …}).
        let (action, meta, changes, steps) = if role == "user" {
            (Value::Null, refs.get("meta").cloned().unwrap_or(Value::Null), Value::Null, Value::Null)
        } else {
            let (a, c, st) = split_loop_refs(refs);
            (a, Value::Null, c, st)
        };
        Ok(MessageView { id: r.get(0)?, role, text: r.get(2)?, action, meta, changes, steps, at: r.get(4)? })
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

/// A skill for the chat model (not an operations skill): `skills/ai/<id>.md`, Markdown with a
/// small front matter (`name`, `description`, `icon`, `tools: web_search, fetch_page`). Its body
/// is added to the model's instructions for the turn it is picked in.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AiSkill {
    pub id: String,
    pub name: String,
    pub description: String,
    pub icon: String,
    pub tools: Vec<String>,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub instructions: String,
}

pub fn parse_ai_skill(id: &str, src: &str) -> Option<AiSkill> {
    let rest = src.trim_start().strip_prefix("---")?;
    let (head, body) = rest.split_once("\n---")?;
    let mut k = AiSkill { id: id.into(), name: id.into(), description: String::new(), icon: "◇".into(), tools: vec![], instructions: body.trim_start_matches('-').trim().to_string() };
    for line in head.lines() {
        let Some((key, v)) = line.split_once(':') else { continue };
        let v = v.trim().trim_matches('"').to_string();
        match key.trim() {
            "name" => k.name = v,
            "description" => k.description = v,
            "icon" => k.icon = v,
            "tools" => k.tools = v.split(',').map(|t| t.trim().to_string()).filter(|t| !t.is_empty()).collect(),
            _ => {}
        }
    }
    Some(k)
}

/// The chat skills in `<skills>/ai`, by name. `with_body` false for the picker.
pub fn ai_skills(skills_dir: &std::path::Path, with_body: bool) -> Vec<AiSkill> {
    let mut v: Vec<AiSkill> = std::fs::read_dir(skills_dir.join("ai"))
        .map(|rd| {
            rd.flatten()
                .filter(|e| e.path().extension().is_some_and(|x| x == "md"))
                .filter_map(|e| {
                    let id = e.path().file_stem()?.to_string_lossy().into_owned();
                    let mut k = parse_ai_skill(&id, &std::fs::read_to_string(e.path()).ok()?)?;
                    if !with_body {
                        k.instructions.clear();
                    }
                    Some(k)
                })
                .collect()
        })
        .unwrap_or_default();
    // Fixed order for the bundled ones, then the rest by name.
    let rank = |id: &str| ["write-doc", "web-search", "xhs-copy", "review"].iter().position(|x| *x == id).unwrap_or(99);
    v.sort_by(|a, b| rank(&a.id).cmp(&rank(&b.id)).then(a.name.cmp(&b.name)));
    v
}

/// A local file for the chat model: images and PDFs as base64, videos as base64 (only some
/// models take them), text-like files as text. Size limits keep one message reasonable.
pub fn attachment(path: &std::path::Path) -> Result<Value> {
    use base64::Engine as _;
    let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let ext = path.extension().map(|x| x.to_string_lossy().to_lowercase()).unwrap_or_default();
    let meta = std::fs::metadata(path).map_err(|e| anyhow::anyhow!("读不到「{name}」：{e}"))?;
    let size = meta.len();
    let (kind, media, limit_mb): (&str, &str, u64) = match ext.as_str() {
        "png" => ("image", "image/png", 8),
        "jpg" | "jpeg" => ("image", "image/jpeg", 8),
        "webp" => ("image", "image/webp", 8),
        "gif" => ("image", "image/gif", 8),
        "pdf" => ("pdf", "application/pdf", 20),
        "mp4" | "m4v" => ("video", "video/mp4", 30),
        "mov" => ("video", "video/quicktime", 30),
        "webm" => ("video", "video/webm", 30),
        "txt" | "md" | "markdown" | "csv" | "tsv" | "json" | "yaml" | "yml" | "xml" | "html" | "htm" | "log" | "js" | "ts" | "tsx" | "py" | "rs" | "go" | "java" | "sql" | "sh" | "css" => {
            ("text", "text/plain", 1)
        }
        _ => anyhow::bail!("「{name}」这种文件还不能发给模型（支持图片、PDF、视频和文本类文件）"),
    };
    anyhow::ensure!(size <= limit_mb * 1024 * 1024, "「{name}」太大了（{:.1} MB），这类文件最多 {limit_mb} MB", size as f64 / 1048576.0);
    let bytes = std::fs::read(path)?;
    if kind == "text" {
        let text = String::from_utf8_lossy(&bytes).into_owned();
        return Ok(json!({ "name": name, "kind": kind, "mediaType": media, "text": text }));
    }
    Ok(json!({ "name": name, "kind": kind, "mediaType": media, "data": base64::engine::general_purpose::STANDARD.encode(bytes) }))
}

/// Mark a proposed action as done (the button turns into「已交给 Loop」).
pub fn action_done(store: &Store, message_id: &str) -> Result<()> {
    action_set(store, message_id, "done", json!(true))
}

/// Set one field of the action on Loop's message (e.g. the errand a task card started).
pub fn action_set(store: &Store, message_id: &str, key: &str, value: Value) -> Result<()> {
    let cur: Option<String> = store.conn().query_row("SELECT refs FROM message WHERE id=?1", params![message_id], |r| r.get(0)).optional()?;
    let mut v: Value = cur.and_then(|s| serde_json::from_str(&s).ok()).unwrap_or(Value::Null);
    let (action, ..) = split_loop_refs(v.clone());
    if action.is_object() {
        if v.get("action").is_some() && v.get("kind").is_none() {
            v["action"][key] = value;
        } else {
            v[key] = value;
        }
        store.conn().execute("UPDATE message SET refs=?2 WHERE id=?1", params![message_id, v.to_string()])?;
    }
    Ok(())
}

/// The thread of a message and the action Loop proposed in it (Null when none).
pub fn message_action(store: &Store, message_id: &str) -> Result<(String, Value)> {
    let (thread, role, refs): (String, String, String) = store
        .conn()
        .query_row("SELECT thread_id, role, refs FROM message WHERE id=?1", params![message_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
        .optional()?
        .ok_or_else(|| anyhow::anyhow!("没有这条消息"))?;
    if role != "loop" {
        return Ok((thread, Value::Null));
    }
    let (action, ..) = split_loop_refs(serde_json::from_str(&refs).unwrap_or(Value::Null));
    Ok((thread, action))
}

/// Undo change `index` of Loop's message (put back the persona / memory it replaced).
pub fn undo_change(store: &Store, message_id: &str, index: usize) -> Result<crate::assistant::Change> {
    let cur: String = store.conn().query_row("SELECT refs FROM message WHERE id=?1 AND role='loop'", params![message_id], |r| r.get(0))?;
    let mut v: Value = serde_json::from_str(&cur)?;
    let c: crate::assistant::Change = serde_json::from_value(v["changes"].get(index).cloned().ok_or_else(|| anyhow::anyhow!("没有这个改动"))?)?;
    anyhow::ensure!(!c.undone, "已经撤销过了");
    crate::assistant::undo(store, &c)?;
    v["changes"][index]["undone"] = json!(true);
    store.conn().execute("UPDATE message SET refs=?2 WHERE id=?1", params![message_id, v.to_string()])?;
    Ok(c)
}

/// The app's state as plain text for the chat model (what Loop may talk about).
pub fn context(store: &Store) -> Result<String> {
    let facts = crate::summary::facts(store, 24)?;
    let now = now_ms();
    let mut out = vec![
        format!("今天是 {}（周{}）", crate::memory::date_text(now, crate::assistant::CN_TZ), crate::memory::weekday(now, crate::assistant::CN_TZ)),
        format!("今天一句话：{}", crate::summary::one_line(&facts)),
    ];
    out.extend(crate::memory::context_lines(store, now)?);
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
        let state = match crate::devinfo::latest(store, &p.id)? {
            Some(st) if now_ms() - st.at <= crate::assistant::STATE_FRESH_MS => format!("；{}（{}测的）", crate::devinfo::summary_line(&st.info), crate::assistant::ago_text(st.at)),
            Some(st) => format!("；现在连不上，最后在线 {}", crate::assistant::ago_text(st.at)),
            None => String::new(),
        };
        out.push(format!(
            "手机 {}：{}{}，休息 {}–{}{}",
            p.name,
            if p.region == "cn" { "国内" } else { "海外" },
            p.running.as_deref().map(|r| format!("，正在{r}")).unwrap_or_default(),
            p.quiet_from,
            p.quiet_to,
            state
        ));
    }
    // A memory waiting for a yes is not a fact yet: left out (the model would read its title as one).
    let asks: Vec<_> = crate::view::asks(store)?.into_iter().filter(|a| a.payload.get("memoryId").is_none()).collect();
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

    #[test]
    fn changes_are_kept_and_undone() {
        let s = Store::memory().unwrap();
        s.conn()
            .execute_batch(
                "INSERT INTO persona(id, name, voice) VALUES ('p', '树语', '温柔');
                 INSERT INTO phone(id, name, region, endpoint) VALUES ('B', 'B', 'cn', 'adb:x');
                 INSERT INTO account(id, phone_id, persona_id, platform, handle) VALUES ('a1', 'B', 'p', 'xhs', '@树语');",
            )
            .unwrap();
        let r = crate::assistant::tool(&s, std::path::Path::new("/x"), "update_persona", &json!({ "account": "树语", "bio": "杭州的幼师" })).unwrap();
        let c: crate::assistant::Change = serde_json::from_value(r["change"].clone()).unwrap();
        let t = new_thread(&s, "x", &[]).unwrap();
        let action = json!({"kind":"assign","label":"交给 Loop","skillId":"xhs.warmup","accountId":"a1"});
        let m = add_message(&s, &t, "loop", "改好了", &loop_refs(&action, &[c], &["查看 @树语 的人设".into()])).unwrap();
        let v = &messages(&s, &t).unwrap()[0];
        assert_eq!(v.action["kind"], "assign");
        assert_eq!(v.changes[0]["label"], "更新了 @树语 的人物背景");
        assert_eq!(v.steps[0], "查看 @树语 的人设");
        action_done(&s, &m).unwrap();
        assert_eq!(messages(&s, &t).unwrap()[0].action["done"], true);
        undo_change(&s, &m, 0).unwrap();
        assert_eq!(s.persona_json("p_a1").unwrap()["bio"], "");
        assert_eq!(messages(&s, &t).unwrap()[0].changes[0]["undone"], true);
        assert!(undo_change(&s, &m, 0).is_err(), "only once");
        // Without changes or steps the column stays the plain action (older rows look the same).
        assert_eq!(loop_refs(&action, &[], &[]), action);
    }

    #[test]
    fn user_meta_is_not_an_action() {
        let s = Store::memory().unwrap();
        let t = new_thread(&s, "x", &[]).unwrap();
        add_message(&s, &t, "user", "看看这张图", &json!({"meta": {"files": ["a.png"], "skills": ["写文档"]}})).unwrap();
        let m = &messages(&s, &t).unwrap()[0];
        assert!(m.action.is_null());
        assert_eq!(m.meta["files"][0], "a.png");
    }

    #[test]
    fn bundled_ai_skills_parse() {
        let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../skills");
        let ks = ai_skills(&dir, true);
        let ids: Vec<_> = ks.iter().map(|k| k.id.as_str()).collect();
        assert_eq!(&ids[..4], ["write-doc", "web-search", "xhs-copy", "review"]);
        let web = &ks[1];
        assert_eq!(web.name, "网页搜索");
        assert_eq!(web.tools, ["web_search", "fetch_page"]);
        assert!(web.instructions.contains("web_search") && !web.instructions.starts_with("---"));
        assert!(ai_skills(&dir, false).iter().all(|k| k.instructions.is_empty()));
    }

    #[test]
    fn attachments_by_kind() {
        let dir = std::env::temp_dir().join(format!("loop-att-{}", rand::random::<u32>()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("a.md"), "# 标题").unwrap();
        std::fs::write(dir.join("b.png"), [0x89, b'P', b'N', b'G']).unwrap();
        std::fs::write(dir.join("c.exe"), b"x").unwrap();
        assert_eq!(attachment(&dir.join("a.md")).unwrap()["text"], "# 标题");
        let img = attachment(&dir.join("b.png")).unwrap();
        assert_eq!((img["kind"].as_str(), img["mediaType"].as_str()), (Some("image"), Some("image/png")));
        assert!(attachment(&dir.join("c.exe")).is_err());
        let _ = std::fs::remove_dir_all(dir);
    }
}
