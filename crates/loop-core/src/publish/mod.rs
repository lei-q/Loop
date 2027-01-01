//! Publishing (MVP「发一条内容」): content items, their schedule on the phone, and the
//! after-publish watch that detects「爆了」.
//!
//! Flow: the user gives media + a brief → Loop writes a title/body (draft, kind `caption`) →
//! the user confirms (可改字) → the content is scheduled on its phone, at least 20 minutes
//! from any other publish on that phone (a slip over 30 minutes is reported) → a publish run
//! posts it (the submit is a commit, so the gateway only lets it through with the token) →
//! already authorized reads can flag unusual engagement for two hours. This does not
//! change collection or comment schedules.

use crate::Store;
use crate::orchestrator::PRIO_PUBLISH;
use crate::runlog::{new_id, now_ms};
use anyhow::{Context, Result, bail, ensure};
use rusqlite::{OptionalExtension, params};
use serde::Serialize;
use serde_json::{Value, json};

pub const MIN_GAP_MS: i64 = 20 * 60_000;
pub const SLIP_NOTICE_MS: i64 = 30 * 60_000;
pub const WATCH_MS: i64 = 2 * 3_600_000;

/// Engagement pace over this multiple of usual → 爆了.
pub const HOT_RATIO: f64 = 3.0;
/// Where media goes on the phone (shows up in the gallery after a media scan).
pub const DEVICE_DIR: &str = "/sdcard/Pictures/Loop";

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Content {
    pub id: String,
    pub account_id: String,
    pub kind: String,
    pub title: String,
    pub body: String,
    pub media: Vec<String>,
    pub device_media: Vec<String>,
    pub brief: String,
    pub status: String,
    pub planned_at: Option<i64>,
}

pub fn get(store: &Store, id: &str) -> Result<Content> {
    read_content(&store.conn(), id)
}
fn read_content(db: &rusqlite::Connection, id: &str) -> Result<Content> {
    db
        .query_row(
            "SELECT id, account_id, kind, title, body, media, device_media, brief, status, planned_at FROM content WHERE id=?1",
            params![id],
            |r| {
                Ok(Content {
                    id: r.get(0)?,
                    account_id: r.get(1)?,
                    kind: r.get(2)?,
                    title: r.get(3)?,
                    body: r.get(4)?,
                    media: serde_json::from_str(&r.get::<_, String>(5)?).unwrap_or_default(),
                    device_media: serde_json::from_str(&r.get::<_, String>(6)?).unwrap_or_default(),
                    brief: r.get(7)?,
                    status: r.get(8)?,
                    planned_at: r.get(9)?,
                })
            },
        )
        .optional()?
        .with_context(|| format!("no content {id}"))
}

/// A new content item in `draft` status. `media` are local file paths (images; one video).
pub fn create(store: &Store, account_id: &str, media: &[String], brief: &str) -> Result<String> {
    crate::social::check_skill(store, account_id, "xhs.publish")?;
    ensure!(!media.is_empty(), "发布需要至少一张图片或一个视频");
    ensure!(media.len() <= 18, "小红书一篇最多 18 张图");
    let video = media.iter().any(|m| is_video(m));
    ensure!(!video || media.len() == 1, "视频笔记只能有一个视频");
    for m in media {
        ensure!(std::path::Path::new(m).is_file(), "找不到文件 {m}");
    }
    let id = new_id("ct");
    store.conn().execute(
        "INSERT INTO content(id, account_id, kind, media, brief, status, created_at) VALUES (?1, ?2, ?3, ?4, ?5, 'draft', ?6)",
        params![id, account_id, if video { "video" } else { "image" }, serde_json::to_string(media)?, brief, now_ms()],
    )?;
    Ok(id)
}

fn is_video(p: &str) -> bool {
    let l = p.to_lowercase();
    [".mp4", ".mov", ".m4v", ".3gp", ".webm"]
        .iter()
        .any(|e| l.ends_with(e))
}

/// Put the model's caption up for confirmation (a `caption` draft in the confirm stream).
pub fn propose_caption(store: &Store, content_id: &str, title: &str, body: &str) -> Result<String> {
    let c = get(store, content_id)?;
    ensure!(
        c.status == "draft",
        "content {content_id} is {}, not draft",
        c.status
    );
    let title: String = title.trim().chars().take(20).collect();
    store.conn().execute(
        "UPDATE content SET title=?2, body=?3 WHERE id=?1",
        params![content_id, title, body.trim()],
    )?;
    let id = new_id("dr");
    store.conn().execute(
        "INSERT INTO draft(id, account_id, kind, context, text) VALUES (?1, ?2, 'caption', ?3, ?4)",
        params![
            id,
            c.account_id,
            json!({ "content_id": content_id, "title": title, "brief": c.brief }).to_string(),
            body.trim()
        ],
    )?;
    Ok(id)
}

/// The phone an account lives on, with its time zone offset.
fn phone_of(db: &rusqlite::Connection, account_id: &str) -> Result<String> {
    Ok(db.query_row(
        "SELECT phone_id FROM account WHERE id=?1",
        params![account_id],
        |r| r.get(0),
    )?)
}

/// Earliest slot ≥ `want` that keeps MIN_GAP from every other scheduled / published post on
/// the same phone (any account: same phone = same IP and device).
pub fn slot(store: &Store, phone_id: &str, want: i64, exclude: &str) -> Result<i64> {
    next_slot(&store.conn(), phone_id, want, exclude)
}
fn next_slot(c: &rusqlite::Connection, phone_id: &str, want: i64, exclude: &str) -> Result<i64> {
    let taken: Vec<i64> = {
        let mut st = c.prepare(
            "SELECT coalesce(ct.published_at, ct.planned_at) FROM content ct JOIN account a ON a.id = ct.account_id
             WHERE a.phone_id = ?1 AND ct.id != ?2 AND ct.status IN ('scheduled','published') AND coalesce(ct.published_at, ct.planned_at) IS NOT NULL",
        )?;
        st.query_map(params![phone_id, exclude], |r| r.get(0))?
            .collect::<Result<_, _>>()?
    };
    let mut t = want;
    // Move forward past any post within the gap; repeat until clear.
    loop {
        match taken.iter().filter(|&&x| (x - t).abs() < MIN_GAP_MS).max() {
            Some(&x) => t = x + MIN_GAP_MS,
            None => return Ok(t),
        }
    }
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Scheduled {
    pub content_id: String,
    pub planned_at: i64,
    /// How far the slot moved from what was asked (ms).
    pub slipped_ms: i64,
    pub run_id: String,
    /// A「需要你」(kind `decide`) when the slip is over 30 minutes.
    pub notice: Option<String>,
}

/// Confirm the caption (optionally edited) and schedule the post. `body_edit` / `title_edit`
/// replace the model's text; the difference is kept as an example like for replies.
pub fn confirm(
    store: &Store,
    draft_id: &str,
    title_edit: Option<&str>,
    body_edit: Option<&str>,
    want_at: Option<i64>,
) -> Result<Scheduled> {
    let mut db = store.conn();
    let tx = db.transaction()?;
    let (account_id, context, text): (String, String, String) = tx
        .query_row(
            "SELECT account_id, context, text FROM draft WHERE id=?1 AND kind='caption' AND status='pending'",
            params![draft_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()?
        .with_context(|| format!("caption draft {draft_id} not found or already handled"))?;
    let ctx: Value = serde_json::from_str(&context)?;
    let content_id = ctx["content_id"]
        .as_str()
        .context("draft without content_id")?
        .to_string();
    let title = title_edit
        .map(str::trim)
        .filter(|t| !t.is_empty())
        .map(String::from)
        .unwrap_or_else(|| ctx["title"].as_str().unwrap_or_default().to_string());
    let body = body_edit
        .map(str::trim)
        .filter(|t| !t.is_empty())
        .map(String::from)
        .unwrap_or(text.clone());
    ensure!(title.chars().count() <= 20, "标题最多 20 个字");
    ensure!(body.chars().count() <= 1000, "正文最多 1000 个字");
    let changed = body != text || title != ctx["title"].as_str().unwrap_or_default();
    // Older entry points cannot edit or submit a draft managed by the review flow.
    let tracked: Option<String> = tx
        .query_row(
            "SELECT data FROM cycle_work WHERE content_id=?1",
            [&content_id],
            |r| r.get(0),
        )
        .optional()?;
    if let Some(data) = tracked {
        let w: crate::cycle::Work = serde_json::from_str(&data)?;
        ensure!(w.state=="preparing" && !changed && w.planned_at==want_at && w.draft_id.as_deref()==Some(draft_id) &&
            w.account_id==account_id && w.title==title && tx.query_row("SELECT EXISTS(SELECT 1 FROM account WHERE id=?1 AND phone_id=?2 AND handle=?3 AND platform=?4 AND removed_at IS NULL AND status NOT IN ('paused','bad'))",params![account_id,w.phone_id,w.handle,w.platform],|r|r.get::<_,bool>(0))?,
            "请在「今天」确认当前内容和发布计划");
        w.check_files()?;
    }
    let claimed = tx.execute(
        "UPDATE draft SET status=?2, final_text=?3 WHERE id=?1 AND status='pending'",
        params![draft_id, if changed { "edited" } else { "sent" }, body],
    )?;
    ensure!(claimed == 1, "这份文案已处理，请刷新后查看");
    let phone = phone_of(&tx, &account_id)?;
    let want = want_at.unwrap_or_else(now_ms);
    let at = next_slot(&tx, &phone, want, &content_id)?;
    tx.execute(
        "UPDATE content SET title=?2, body=?3, status='scheduled', planned_at=?4 WHERE id=?1",
        params![content_id, title, body, at],
    )?;
    let run_id = queue_publish(&tx, &content_id, &account_id, &phone, at)?;
    let slipped = at - want;
    let notice = if slipped > SLIP_NOTICE_MS {
        let id = new_id("ask");
        let (before, after): (String, String) = tx.query_row(
            "SELECT strftime('%Y-%m-%d %H:%M', ?1/1000, 'unixepoch', '+8 hours'),
                    strftime('%Y-%m-%d %H:%M', ?2/1000, 'unixepoch', '+8 hours')",
            params![want, at],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        tx.execute(
            "INSERT INTO ask(id, kind, account_id, phone_id, title, body, payload) VALUES (?1, 'decide', ?2, ?3, ?4, ?5, ?6)",
            params![
                id,
                account_id,
                phone,
                format!("「{title}」排期已顺延"),
                format!("原定 {before}，顺延至 {after}（UTC+8）。同一部手机上的发布至少错开 20 分钟。"),
                json!({ "content_id": content_id, "requestedAt": want, "plannedAt": at }).to_string()
            ],
        )?;
        Some(id)
    } else {
        None
    };
    tx.commit()?;
    drop(db);
    if changed {
        let ex = json!({ "comment": format!("（文案）{}", ctx["brief"].as_str().unwrap_or_default()), "draft": text, "finalText": body });
        if let Err(err) = crate::memory::add(
            store,
            &account_id,
            "example",
            "you",
            &format!("文案：{title}"),
            ex,
        ) {
            log::warn!("could not record edit: {err}");
        }
    }
    Ok(Scheduled {
        content_id,
        planned_at: at,
        slipped_ms: slipped,
        run_id,
        notice,
    })
}

pub(crate) fn checked_post(
    store: &Store,
    id: &str,
    account: &str,
    checkpoint: Option<&Value>,
) -> Result<Content> {
    let send = &checkpoint.context("缺少已确认发布内容")?["send"];
    let post = &send["content"];
    let content_id = post["id"].as_str().context("缺少发布内容编号")?;
    let content = get(store, content_id)?;
    let linked: bool = store.conn().query_row(
        "SELECT EXISTS(SELECT 1 FROM content WHERE id=?1 AND run_id=?2 AND status='scheduled')",
        params![content_id, id],
        |row| row.get(0),
    )?;
    anyhow::ensure!(
        linked
            && content.account_id == account
            && post["kind"] == content.kind
            && post["title"] == content.title
            && post["body"] == content.body
            && post["count"] == content.media.len()
            && !content.media.is_empty()
            && content.device_media.len() == content.media.len()
            && post["device_media"] == json!(content.device_media),
        "发布授权、素材或内容已变化，请重新确认"
    );
    let folder = format!("LoopPost-{content_id}");
    let prefix = format!("/sdcard/Pictures/{folder}/");
    anyhow::ensure!(
        content.device_media.iter().all(|f| f.starts_with(&prefix)),
        "旧排期未隔离素材，请重新确认素材"
    );
    ensure!(send["target"] == content_id, "发布目标已变化");
    Ok(content)
}

fn queue_publish(
    tx: &rusqlite::Connection,
    content_id: &str,
    account_id: &str,
    phone_id: &str,
    at: i64,
) -> Result<String> {
    let c = read_content(tx, content_id)?;
    let id = new_id("run");
    let call =
        crate::sma::schedule::confirmed_post(&c).context("没有适配该素材类型的 SMA 发布脚本")?;
    // The publish run reads its post from the checkpoint (like a confirmed reply).
    let send = json!({ "send": { "target": content_id, "content": {
        "id": c.id, "title": c.title, "body": c.body, "kind": c.kind, "count": c.media.len(), "device_media": c.device_media,
    } } });
    tx.execute(
        "INSERT INTO run(id, account_id, phone_id, skill_id, skill_version, priority, status, planned_at, checkpoint,mcp_call)
         VALUES (?1, ?2, ?3, 'xhs.publish', 0, ?4, 'queued', ?5, ?6, ?7)",
        params![id, account_id, phone_id, PRIO_PUBLISH, at, send.to_string(), serde_json::to_string(&call)?],
    )?;
    tx.execute(
        "UPDATE content SET run_id=?2 WHERE id=?1",
        params![content_id, id],
    )?;
    Ok(id)
}

/// Device paths after pushing media (set by whoever pushes; see `loopd`).
pub fn set_device_media(store: &Store, content_id: &str, paths: &[String]) -> Result<()> {
    store.conn().execute(
        "UPDATE content SET device_media=?2 WHERE id=?1",
        params![content_id, serde_json::to_string(paths)?],
    )?;
    // Keep the queued run's copy in sync.
    // Bind first: a `store.conn()` guard inside an `if let` scrutinee lives until the end of the
    // block, and the inner `store.conn()` would wait on it forever.
    let run: Option<String> = store.conn().query_row(
        "SELECT run_id FROM content WHERE id=?1",
        params![content_id],
        |r| r.get(0),
    )?;
    if let Some(run) = run {
        store.conn().execute(
            "UPDATE run SET checkpoint = json_set(checkpoint, '$.send.content.device_media', json(?2)) WHERE id=?1 AND status IN ('queued','yielded')",
            params![run, serde_json::to_string(paths)?],
        )?;
    }
    Ok(())
}

/// Called when a publish run finished: mark published and start the after-publish watch.
pub fn published(store: &Store, content_id: &str) -> Result<()> {
    let c = get(store, content_id)?;
    if c.status == "published" {
        return Ok(());
    }
    let now = now_ms();
    store.conn().execute(
        "UPDATE content SET status='published', published_at=?2, watch_until=?3 WHERE id=?1",
        params![content_id, now, now + WATCH_MS],
    )?;
    // Observe already authorized reads only. Publishing does not grant recurring access.
    Ok(())
}

/// Called after each read during the watch: compare the new post's pace with the account's
/// usual and flip the account to「爆了」if it is over HOT_RATIO; ends the watch after 2 h.
pub fn check_hot(store: &Store, account_id: &str) -> Result<Option<f64>> {
    let now = now_ms();
    let watching: Option<(String, String, i64, i64)> = store
        .conn()
        .query_row(
            "SELECT id, title, published_at, watch_until FROM content WHERE account_id=?1 AND status='published' AND watch_until IS NOT NULL
             ORDER BY published_at DESC LIMIT 1",
            params![account_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .optional()?;
    let Some((content_id, title, published_at, until)) = watching else {
        return Ok(None);
    };
    if now > until {
        store.conn().execute(
            "UPDATE content SET watch_until=NULL WHERE id=?1",
            params![content_id],
        )?;
        let st: String = store.conn().query_row(
            "SELECT status FROM account WHERE id=?1",
            params![account_id],
            |r| r.get(0),
        )?;
        if st == "hot" {
            store.conn().execute(
                "UPDATE account SET status='ok', status_note='' WHERE id=?1",
                params![account_id],
            )?;
        }
        return Ok(None);
    }
    let Some(snap) = crate::stats::latest(store, account_id)? else {
        return Ok(None);
    };
    if snap.at < published_at
        || snap
            .posts
            .iter()
            .filter(|p| p.title.trim() == title.trim())
            .count()
            != 1
    {
        return Ok(None);
    }
    let Some(post) = snap.posts.iter().find(|p| p.title.trim() == title.trim()) else {
        return Ok(None);
    };
    let Some(e) = post.engagement() else {
        return Ok(None);
    };
    let others: Vec<i64> = snap
        .posts
        .iter()
        .filter(|p| p.title.trim() != title.trim())
        .filter_map(|p| p.engagement())
        .collect();
    let Some(base) = crate::stats::median(others) else {
        return Ok(None);
    };
    // Pace: engagement per hour so far vs. the usual post's total spread over its first day.
    let hours = ((now - published_at) as f64 / 3_600_000.0).max(0.25);
    let usual_per_hour = (base / 24.0).max(1.0 / 24.0);
    let ratio = (e as f64 / hours) / usual_per_hour;
    if ratio >= HOT_RATIO {
        let st: String = store.conn().query_row(
            "SELECT status FROM account WHERE id=?1",
            params![account_id],
            |r| r.get(0),
        )?;
        if st == "ok" {
            store.conn().execute(
                "UPDATE account SET status='hot', status_note=?2 WHERE id=?1",
                params![
                    account_id,
                    format!(
                        "「{title}」互动速度约为日常均速的 {:.1} 倍，建议关注评论",
                        ratio
                    )
                ],
            )?;
        }
    }
    Ok(Some(ratio))
}

pub fn list(store: &Store, account_id: Option<&str>) -> Result<Vec<Content>> {
    let ids: Vec<String> = {
        let c = store.conn();
        let mut st = c.prepare("SELECT id FROM content WHERE (?1 IS NULL OR account_id=?1) ORDER BY coalesce(planned_at, created_at)")?;
        st.query_map(params![account_id], |r| r.get(0))?
            .collect::<Result<_, _>>()?
    };
    ids.iter().map(|i| get(store, i)).collect()
}

pub fn cancel(store: &Store, content_id: &str) -> Result<()> {
    let c = get(store, content_id)?;
    if c.status == "published" {
        bail!("已经发布，不能取消（请在小红书里删除）");
    }
    let run: Option<String> = store
        .conn()
        .query_row(
            "SELECT run_id FROM content WHERE id=?1 AND status='scheduled'",
            [content_id],
            |row| row.get(0),
        )
        .optional()?
        .flatten();
    crate::tasks::cancel_run(store, &run.context("这篇内容没有待执行的排期")?)
}

/// Both the schedule and content views cancel through tasks::cancel_run. Keep the
/// original approval as history and create a fresh review with the final edits.
pub(crate) fn restore_after_cancel(
    tx: &rusqlite::Transaction<'_>,
    run: &str,
    now: i64,
) -> Result<()> {
    let content: Option<String> = tx
        .query_row(
            "SELECT id FROM content WHERE run_id=?1 AND status='scheduled'",
            [run],
            |row| row.get(0),
        )
        .optional()?;
    let Some(id) = content else { return Ok(()) };
    tx.execute(
        "UPDATE ask SET status='dismissed',resolved_at=?2 WHERE status='open' AND json_extract(payload,'$.content_id')=?1",
        params![id, now],
    )?;
    tx.execute(
        "INSERT INTO draft(id, account_id, kind, context, text)
         SELECT ?2, account_id, 'caption', json_object('content_id',id,'title',title,'brief',brief), body
         FROM content WHERE id=?1 AND NOT EXISTS (
            SELECT 1 FROM draft WHERE kind='caption' AND status='pending' AND json_extract(context,'$.content_id')=?1
         )",
        params![id, new_id("dr")],
    )?;
    tx.execute(
        "UPDATE content SET status='draft', planned_at=NULL, run_id=NULL WHERE id=?1",
        [id],
    )?;
    Ok(())
}

/// What a post the 对话 wrote came to: a caption draft waiting for the user's yes.
#[derive(Debug, Clone)]
pub struct ChatPost {
    pub content_id: String,
    pub draft_id: String,
}

/// A post the 对话 wrote itself: the title and body are the model's, the media what the user attached. It waits as a
/// caption draft for the user's yes (`confirm`, from the 「今天」 page, or from the 对话 when the user's own words asked to
/// publish). The limits are checked before anything is stored.
pub fn post_from_chat(
    store: &Store,
    account_id: &str,
    media: &[String],
    brief: &str,
    title: &str,
    body: &str,
) -> Result<ChatPost> {
    let (title, body) = (title.trim(), body.trim());
    ensure!(!title.is_empty(), "标题不能为空");
    ensure!(
        title.chars().count() <= 20,
        "标题最多 20 个字（现在 {} 个）",
        title.chars().count()
    );
    ensure!(!body.is_empty(), "正文不能为空");
    ensure!(
        body.chars().count() <= 1000,
        "正文最多 1000 个字（现在 {} 个）",
        body.chars().count()
    );
    let content_id = create(store, account_id, media, brief)?;
    let draft_id = propose_caption(store, &content_id, title, body)?;
    Ok(ChatPost {
        content_id,
        draft_id,
    })
}

#[cfg(test)]
mod tests;
