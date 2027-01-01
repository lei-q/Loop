//! Scoped long-term memory, version history and retrieval.
use anyhow::Result;
use loop_storage::{Store, new_id, now_ms};
use rusqlite::{OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::json;
pub mod retrieval;
// ---- 分层记忆：关于用户、Loop 自己、账号、手机、App；每次改动都留版本 ----

/// Whom a memory is about.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Scope {
    #[default]
    Account,
    Persona,
    /// The person using Loop: preferences, facts.
    User,
    /// What Loop learned about doing things.
    Loop,
    Phone,
    App,
}

impl Scope {
    pub fn as_str(&self) -> &'static str {
        match self {
            Scope::Account => "account",
            Scope::Persona => "persona",
            Scope::User => "user",
            Scope::Loop => "loop",
            Scope::Phone => "phone",
            Scope::App => "app",
        }
    }
    pub fn parse(s: &str) -> Option<Scope> {
        Some(match s {
            "account" => Scope::Account,
            "persona" => Scope::Persona,
            "user" => Scope::User,
            "loop" => Scope::Loop,
            "phone" => Scope::Phone,
            "app" => Scope::App,
            _ => return None,
        })
    }
}

/// A memory to write. `status` is `active`, or `pending` for what Loop guessed.
#[derive(Debug, Clone)]
pub struct NewMemory<'a> {
    pub scope: Scope,
    pub subject: Option<&'a str>,
    pub account_id: Option<&'a str>,
    pub kind: &'a str,
    pub source: &'a str,
    pub status: &'a str,
    pub text: &'a str,
    pub meta: serde_json::Value,
    pub valid_until: Option<i64>,
}

impl Default for NewMemory<'_> {
    fn default() -> Self {
        NewMemory {
            scope: Scope::Account,
            subject: None,
            account_id: None,
            kind: "rule",
            source: "you",
            status: "active",
            text: "",
            meta: json!({}),
            valid_until: None,
        }
    }
}

/// One memory as stored.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Mem {
    pub id: String,
    pub scope: String,
    pub subject: Option<String>,
    pub account_id: Option<String>,
    pub persona_id: Option<String>,
    pub kind: String,
    pub source: String,
    pub status: String,
    pub text: String,
    pub meta: serde_json::Value,
    pub valid_until: Option<i64>,
    pub hits: i64,
    pub used_at: Option<i64>,
    pub created_at: i64,
    pub updated_at: i64,
}

const MEM_COLS: &str = "id, scope, subject, account_id, persona_id, kind, source, status, text, meta, valid_until, hits, used_at, created_at, updated_at";

fn mem_row(r: &rusqlite::Row) -> rusqlite::Result<Mem> {
    Ok(Mem {
        id: r.get(0)?,
        scope: r.get(1)?,
        subject: r.get(2)?,
        account_id: r.get(3)?,
        persona_id: r.get(4)?,
        kind: r.get(5)?,
        source: r.get(6)?,
        status: r.get(7)?,
        text: r.get(8)?,
        meta: serde_json::from_str(&r.get::<_, String>(9)?).unwrap_or(json!({})),
        valid_until: r.get(10)?,
        hits: r.get(11)?,
        used_at: r.get(12)?,
        created_at: r.get(13)?,
        updated_at: r.get(14)?,
    })
}

pub fn account_lessons(c: &rusqlite::Connection, account_id: &str) -> Result<Vec<Mem>> {
    let mut stmt = c.prepare(&format!("SELECT {MEM_COLS} FROM memory WHERE account_id=?1 AND status='active' AND (valid_until IS NULL OR valid_until > unixepoch('subsec')*1000) AND kind IN ('lesson','pattern','audience') ORDER BY created_at DESC LIMIT 500"))?;
    Ok(stmt
        .query_map([account_id], mem_row)?
        .collect::<rusqlite::Result<_>>()?)
}

/// Read the account partition before building a planner or maintenance request.
pub fn account_rows(store: &Store, account: &str) -> Result<Vec<Mem>> {
    let c = store.conn();
    let mut st = c.prepare(&format!(
        "SELECT {MEM_COLS} FROM memory WHERE account_id=?1
        AND kind!='example' AND status='active' AND (valid_until IS NULL OR valid_until>?2)
        ORDER BY updated_at DESC"
    ))?;
    Ok(st
        .query_map(params![account, now_ms()], mem_row)?
        .collect::<rusqlite::Result<_>>()?)
}

pub fn get(store: &Store, id: &str) -> Result<Option<Mem>> {
    get_conn(&store.conn(), id)
}

fn get_conn(c: &rusqlite::Connection, id: &str) -> Result<Option<Mem>> {
    Ok(c.query_row(
        &format!("SELECT {MEM_COLS} FROM memory WHERE id=?1"),
        params![id],
        mem_row,
    )
    .optional()?)
}

/// Memories of a scope (any account for `Account`), newest change first. `statuses` empty = all.
pub fn list(store: &Store, scope: Scope, statuses: &[&str]) -> Result<Vec<Mem>> {
    let c = store.conn();
    let mut st = c.prepare(&format!("SELECT {MEM_COLS} FROM memory WHERE scope=?1 AND kind != 'example' ORDER BY updated_at DESC"))?;
    let rows: Vec<Mem> = st
        .query_map(params![scope.as_str()], mem_row)?
        .collect::<Result<_, _>>()?;
    Ok(rows
        .into_iter()
        .filter(|m| statuses.is_empty() || statuses.contains(&m.status.as_str()))
        .collect())
}

/// Text compared for duplicates: no spaces or punctuation, lower case.
pub fn norm(t: &str) -> String {
    t.chars()
        .filter(|c| c.is_alphanumeric())
        .flat_map(char::to_lowercase)
        .collect()
}

/// What `add_new` did.
#[derive(Debug, Clone, PartialEq)]
pub struct Added {
    pub id: String,
    /// Already there (same or containing text): nothing written. Its status says how it stands
    /// (`rejected`: the user said no before — don't suggest it again).
    pub existing: Option<String>,
}

/// Write a memory, unless the same thing is already remembered for the same scope / account /
/// subject (texts equal or one containing the other, ignoring spaces and punctuation; archived
/// ones don't count). Recorded as a version by `by` (you / chat / dream / rule / loop).
pub fn add_new(store: &Store, m: &NewMemory, by: &str, reason: &str) -> Result<Added> {
    let mut conn = store.conn();
    let tx = conn.transaction()?;
    let added = add_new_conn(&tx, m, by, reason)?;
    tx.commit()?;
    Ok(added)
}

pub fn add_new_conn(
    c: &rusqlite::Connection,
    m: &NewMemory,
    by: &str,
    reason: &str,
) -> Result<Added> {
    let text = m.text.trim();
    anyhow::ensure!(!text.is_empty(), "记忆不能是空的");
    if m.kind != "example" {
        let n = norm(text);
        let mut st = c.prepare(
            "SELECT id, status, text FROM memory WHERE scope=?1 AND kind != 'example' AND status != 'archived'
               AND coalesce(account_id,'')=coalesce(?2,'') AND coalesce(subject,'')=coalesce(?3,'')",
        )?;
        let rows: Vec<(String, String, String)> = st
            .query_map(params![m.scope.as_str(), m.account_id, m.subject], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?))
            })?
            .collect::<Result<_, _>>()?;
        if !n.is_empty()
            && let Some((id, status, _)) = rows.into_iter().find(|(_, _, t)| {
                let o = norm(t);
                // A more specific instruction (even a negation) must not reactivate
                // a different, shorter guess just because the words overlap.
                let explicit = m.scope == Scope::User && m.source == "you";
                !o.is_empty() && (o == n || (!explicit && (o.contains(&n) || n.contains(&o))))
            })
        {
            return Ok(Added {
                id,
                existing: Some(status),
            });
        }
    }
    let id = new_id("mem");
    let now = now_ms();
    c.execute(
        "INSERT INTO memory(id, scope, subject, account_id, kind, source, status, text, meta, valid_until, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?11)",
        params![id, m.scope.as_str(), m.subject, m.account_id, m.kind, m.source, m.status, text, m.meta.to_string(), m.valid_until, now],
    )?;
    let after = get_conn(c, &id)?;
    version_conn(c, &id, by, "add", None, after.as_ref(), reason, None)?;
    Ok(Added { id, existing: None })
}

/// Record a change (`before` / `after`: the row; None = not there).
#[allow(clippy::too_many_arguments)]
pub fn version(
    store: &Store,
    id: &str,
    by: &str,
    op: &str,
    before: Option<&Mem>,
    after: Option<&Mem>,
    reason: &str,
    batch: Option<&str>,
) -> Result<()> {
    version_conn(&store.conn(), id, by, op, before, after, reason, batch)
}

#[allow(clippy::too_many_arguments)]
fn version_conn(
    c: &rusqlite::Connection,
    id: &str,
    by: &str,
    op: &str,
    before: Option<&Mem>,
    after: Option<&Mem>,
    reason: &str,
    batch: Option<&str>,
) -> Result<()> {
    let j = |m: Option<&Mem>| m.map(|m| serde_json::to_string(m).unwrap_or_default());
    c.execute(
        "INSERT INTO memory_version(memory_id, at, by, op, before, after, reason, batch) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
        params![id, now_ms(), by, op, j(before), j(after), reason, batch],
    )?;
    Ok(())
}

/// Change the text (and optionally the expiry) of a memory. Returns the row before.
pub fn update_text(
    store: &Store,
    id: &str,
    text: &str,
    valid_until: Option<Option<i64>>,
    by: &str,
    reason: &str,
    batch: Option<&str>,
) -> Result<Mem> {
    let before = get(store, id)?.ok_or_else(|| anyhow::anyhow!("没有这条记忆：{id}"))?;
    let text = text.trim();
    anyhow::ensure!(!text.is_empty(), "记忆不能是空的");
    let until = valid_until.unwrap_or(before.valid_until);
    // The aliases were written for the old text: they are asked for again (the tidy-up does).
    store.conn().execute("UPDATE memory SET text=?2, valid_until=?3, updated_at=?4,
        source=CASE WHEN ?5='you' THEN 'you' ELSE source END,
        meta=CASE WHEN ?5='you' THEN json_set(json_remove(meta,'$.aliases'),'$.corrected',json('true'))
            ELSE json_remove(meta, '$.aliases') END WHERE id=?1", params![id, text, until, now_ms(),by])?;
    if by == "you" {
        close_asks_about(store, id, "dismissed")?;
    }
    version(
        store,
        id,
        by,
        "update",
        Some(&before),
        get(store, id)?.as_ref(),
        reason,
        batch,
    )?;
    Ok(before)
}

/// A direct correction supersedes a pending guess, including its source and expiry.
pub fn state_explicitly(
    store: &Store,
    before: &Mem,
    kind: &str,
    text: &str,
    until: Option<i64>,
    mut meta: serde_json::Value,
) -> Result<()> {
    anyhow::ensure!(!text.trim().is_empty(), "记忆不能是空的");
    if meta["topic"].is_null() {
        meta["topic"] = before.meta["topic"].clone();
    }
    store.conn().execute(
        "UPDATE memory SET status='active',source='you',kind=?2,text=?3,valid_until=?4,
         meta=?5,updated_at=?6 WHERE id=?1",
        params![
            before.id,
            kind,
            text.trim(),
            until,
            meta.to_string(),
            now_ms()
        ],
    )?;
    close_asks_about(store, &before.id, "done")?;
    version(
        store,
        &before.id,
        "chat",
        "update",
        Some(before),
        get(store, &before.id)?.as_ref(),
        "用户明确要求",
        None,
    )
}

/// active / pending / rejected / archived. Returns the row before.
pub fn set_status(
    store: &Store,
    id: &str,
    status: &str,
    by: &str,
    reason: &str,
    batch: Option<&str>,
) -> Result<Mem> {
    anyhow::ensure!(
        ["active", "pending", "rejected", "archived"].contains(&status),
        "不认识的状态：{status}"
    );
    let before = get(store, id)?.ok_or_else(|| anyhow::anyhow!("没有这条记忆：{id}"))?;
    store.conn().execute(
        "UPDATE memory SET status=?2, updated_at=?3 WHERE id=?1",
        params![id, status, now_ms()],
    )?;
    version(
        store,
        id,
        by,
        "status",
        Some(&before),
        get(store, id)?.as_ref(),
        reason,
        batch,
    )?;
    Ok(before)
}

/// Delete for good (kept in its versions, so it can be put back with [`restore`]).
pub fn delete_logged(store: &Store, id: &str, by: &str, reason: &str) -> Result<()> {
    let before = get(store, id)?;
    if matches!(by, "you" | "chat") {
        close_asks_about(store, id, "dismissed")?;
        // Both the UI and a conversational "forget" must suppress a learned default,
        // even if the summary sees all its original evidence again.
        if before
            .as_ref()
            .is_some_and(|m| m.meta["via"] == "observation")
        {
            set_status(store, id, "rejected", by, "不再使用这个偏好", None)?;
            return Ok(());
        }
    }
    store
        .conn()
        .execute("DELETE FROM memory WHERE id=?1", params![id])?;
    if before.is_some() {
        version(store, id, by, "delete", before.as_ref(), None, reason, None)?;
    }
    Ok(())
}

/// Put a row back as it was (same id, meta, times): undoing a delete or a change.
pub fn restore(store: &Store, m: &Mem, by: &str, reason: &str) -> Result<()> {
    let before = get(store, &m.id)?;
    store.conn().execute(
        "INSERT OR REPLACE INTO memory(id, scope, subject, account_id, persona_id, kind, source, status, text, meta, valid_until, hits, used_at, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)",
        params![m.id, m.scope, m.subject, m.account_id, m.persona_id, m.kind, m.source, m.status, m.text, m.meta.to_string(), m.valid_until, m.hits, m.used_at, m.created_at, m.updated_at],
    )?;
    version(
        store,
        &m.id,
        by,
        "restore",
        before.as_ref(),
        Some(m),
        reason,
        None,
    )?;
    Ok(())
}

/// Questions a memory is written with at most (`meta.aliases`).
pub const MAX_ALIASES: usize = 3;

/// The other ways a memory may be asked after, as the model gave them, kept: trimmed, short, once each, [`MAX_ALIASES`] at most.
pub fn clean_aliases(raw: &[String]) -> Vec<String> {
    let mut out: Vec<String> = vec![];
    for a in raw.iter().map(|a| a.trim()) {
        if !a.is_empty() && a.chars().count() <= 20 && !out.iter().any(|o| o == a) {
            out.push(String::from(a));
        }
    }
    out.truncate(MAX_ALIASES);
    out
}

/// Keep how a memory may be asked after (`meta.aliases`, see `retrieval`). Derived from its text: no new version, and
/// `updated_at` stays. An empty list says it was asked and nothing was worth adding.
pub fn set_aliases(store: &Store, id: &str, aliases: &[String]) -> Result<()> {
    store.conn().execute(
        "UPDATE memory SET meta = json_set(meta, '$.aliases', json(?2)) WHERE id=?1",
        params![id, serde_json::to_string(&clean_aliases(aliases))?],
    )?;
    Ok(())
}

/// Active memories without aliases (excluding examples), the most used first.
pub fn needing_aliases(store: &Store, limit: usize) -> Result<Vec<Mem>> {
    let c = store.conn();
    let mut st = c.prepare(&format!(
        "SELECT {MEM_COLS} FROM memory WHERE kind != 'example' AND status='active' AND json_extract(meta, '$.aliases') IS NULL ORDER BY hits DESC, updated_at DESC LIMIT ?1"
    ))?;
    Ok(st
        .query_map(params![limit as i64], mem_row)?
        .collect::<Result<_, _>>()?)
}

/// Memories that were looked up and handed to the model: counted, so the tidy-up knows what is used.
pub fn touch(store: &Store, ids: &[String]) -> Result<()> {
    let now = now_ms();
    for id in ids {
        store.conn().execute(
            "UPDATE memory SET hits = hits + 1, used_at = ?2 WHERE id=?1",
            params![id, now],
        )?;
    }
    Ok(())
}

/// Changes to a memory, oldest first: (at, by, op, reason).
pub fn history(store: &Store, id: &str) -> Result<Vec<(i64, String, String, String)>> {
    let c = store.conn();
    let mut st =
        c.prepare("SELECT at, by, op, reason FROM memory_version WHERE memory_id=?1 ORDER BY id")?;
    let v = st
        .query_map(params![id], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))
        })?
        .collect::<Result<_, _>>()?;
    Ok(v)
}

/// Search only the selected account or unowned global memories, best match first (`retrieval::rank`: what the memory says, its
/// topic and the questions it was written to answer). A query with nothing to match by but one character is a plain
/// substring match, newest first.
pub fn search(
    store: &Store,
    query: &str,
    account_id: Option<&str>,
    limit: usize,
) -> Result<Vec<Mem>> {
    let q = query.trim();
    anyhow::ensure!(!q.is_empty(), "query 不能为空");
    let c = store.conn();
    let cols = MEM_COLS
        .split(", ")
        .map(|x| format!("m.{x}"))
        .collect::<Vec<_>>()
        .join(", ");
    let filter = "m.status='active' AND m.kind != 'example' AND (m.valid_until IS NULL OR m.valid_until > unixepoch('subsec')*1000)
        AND m.account_id IS ?1 AND (?1 IS NOT NULL OR (m.persona_id IS NULL AND m.scope NOT IN ('account','persona')))";
    if !retrieval::has_terms(q) {
        let mut st = c.prepare(&format!("SELECT {cols} FROM memory m WHERE m.text LIKE '%' || ?2 || '%' AND {filter} ORDER BY m.updated_at DESC LIMIT ?3"))?;
        return Ok(st
            .query_map(params![account_id, q, limit as i64], mem_row)?
            .collect::<Result<_, _>>()?);
    }
    let mut st = c.prepare(&format!(
        "SELECT {cols} FROM memory m WHERE {filter} ORDER BY m.updated_at DESC"
    ))?;
    let all: Vec<Mem> = st
        .query_map(params![account_id], mem_row)?
        .collect::<Result<_, _>>()?;
    let order: Vec<usize> = retrieval::rank(q, &all, now_ms())
        .into_iter()
        .filter(|(_, rel)| *rel > 0.0)
        .take(limit)
        .map(|(i, _)| i)
        .collect();
    let mut slots: Vec<Option<Mem>> = all.into_iter().map(Some).collect();
    Ok(order.into_iter().filter_map(|i| slots[i].take()).collect())
}

// ---- 日期：记忆里的时效用绝对日期（中国时间） ----

/// Days since 1970-01-01 → (year, month, day).
fn civil(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (yoe + era * 400 + if m <= 2 { 1 } else { 0 }, m, d)
}

fn days_from_civil(y: i64, m: u32, d: u32) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y.rem_euclid(400);
    let mp = if m > 2 { m - 3 } else { m + 9 } as i64;
    let doy = (153 * mp + 2) / 5 + d as i64 - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

const DAY_MS: i64 = 86_400_000;

/// `2026-11-25` for a moment, in a time zone (minutes east of UTC; China = 480).
pub fn date_text(ms: i64, offset_min: i64) -> String {
    let (y, m, d) = civil((ms + offset_min * 60_000).div_euclid(DAY_MS));
    format!("{y:04}-{m:02}-{d:02}")
}

/// The weekday of a moment: 一 … 日.
pub fn weekday(ms: i64, offset_min: i64) -> &'static str {
    // 1970-01-01 was a Thursday.
    ["四", "五", "六", "日", "一", "二", "三"]
        [(ms + offset_min * 60_000).div_euclid(DAY_MS).rem_euclid(7) as usize]
}

/// `2026-12-02` → the end of that day (the moment a fact valid "until" it stops being true).
pub fn date_end(s: &str, offset_min: i64) -> Option<i64> {
    let mut it = s.trim().split('-');
    let (y, m, d): (i64, u32, u32) = (
        it.next()?.parse().ok()?,
        it.next()?.parse().ok()?,
        it.next()?.parse().ok()?,
    );
    if !(1..=12).contains(&m) || !(1..=31).contains(&d) || it.next().is_some() {
        return None;
    }
    Some((days_from_civil(y, m, d) + 1) * DAY_MS - offset_min * 60_000 - 1)
}

// ---- 待确认：Loop 猜的，用户说「对」才用 ----

/// Ask the user about a guessed memory (an ask on 今天, kind `suggest`, payload `{memoryId}`).
pub fn ask_to_confirm(store: &Store, memory_id: &str) -> Result<String> {
    let m = get(store, memory_id)?.ok_or_else(|| anyhow::anyhow!("没有这条记忆：{memory_id}"))?;
    let id = new_id("ask");
    let replaces = m
        .meta
        .get("replaces")
        .and_then(|v| v.as_str())
        .and_then(|r| get(store, r).ok().flatten());
    let text = m.text.trim_end_matches(['。', '.']);
    let lesson = m.scope == "loop";
    // An account's memory says whose it is: the card is not about the user.
    let handle: Option<String> = m.account_id.as_deref().and_then(|a| {
        store
            .conn()
            .query_row("SELECT handle FROM account WHERE id=?1", params![a], |r| {
                r.get(0)
            })
            .optional()
            .ok()
            .flatten()
    });
    let repeated = m.meta.get("decisions").and_then(|v| v.as_u64());
    let title = match (&handle, lesson) {
        (Some(h), _) => format!("Loop 想给 {h} 记一条：{text}。记下来吗？"),
        (None, true) => format!("Loop 学到一条做法：{text}。记下这条经验吗？"),
        (None, false) if repeated.is_some() => format!("以后{text}吗？"),
        (None, false) => format!("把「{text}」记为你的要求吗？"),
    };
    let why = m
        .meta
        .get("why")
        .and_then(|v| v.as_str())
        .filter(|w| !w.is_empty())
        .map(|w| format!("（{w}）"))
        .unwrap_or_default();
    let body = match (&replaces, lesson) {
        (Some(old), _) => format!("同意后，这条将替换原来的「{}」。", old.text),
        (None, true) => format!("同意后，Loop 在手机上遇到相同情况时会参考这条做法{why}。"),
        (None, false) => match repeated {
            Some(n) => {
                format!("最近 {n} 次你都这样选。同意后，没特别说明时就按这个做。拒绝后不再提这条。")
            }
            None => "同意后，Loop 会在相关对话中参考这条要求。".to_string(),
        },
    };
    let body = if m.meta["review"] == true {
        "请核对这条重要信息。确认仅允许在对应范围参考这条记忆，不会授予操作权限。".to_owned()
    } else {
        body
    };
    // Written after reading a page, a screen or a document: say so, so the user decides with that in mind.
    let body = if m
        .meta
        .get("tainted")
        .and_then(|v| v.as_bool())
        .unwrap_or(false)
    {
        "本轮读过别人写的内容（网页、屏幕或附件）。请核对这条是否符合你的意思，同意后才会使用。"
            .to_string()
    } else {
        body
    };
    store.conn().execute(
        "INSERT INTO ask(id, kind, title, body, payload) VALUES (?1, 'suggest', ?2, ?3, ?4)",
        params![
            id,
            title,
            body,
            json!({ "memoryId": memory_id }).to_string()
        ],
    )?;
    if let Some(a) = &m.account_id {
        store
            .conn()
            .execute("UPDATE ask SET account_id=?2 WHERE id=?1", params![id, a])?;
    }
    Ok(id)
}

pub fn close_asks_about(store: &Store, memory_id: &str, status: &str) -> Result<()> {
    store.conn().execute(
        "UPDATE ask SET status=?2, resolved_at=?3 WHERE status='open' AND kind='suggest' AND json_extract(payload, '$.memoryId')=?1",
        params![memory_id, status, now_ms()],
    )?;
    Ok(())
}

/// The user said yes to a guess: it is used from now on (and what it replaces is archived).
pub fn confirm_pending(store: &Store, memory_id: &str) -> Result<Mem> {
    let m = get(store, memory_id)?.ok_or_else(|| anyhow::anyhow!("没有这条记忆：{memory_id}"))?;
    set_status(store, memory_id, "active", "you", "你确认了", None)?;
    if let Some(old) = m.meta.get("replaces").and_then(|v| v.as_str())
        && get(store, old)?.is_some()
    {
        set_status(store, old, "archived", "you", "被新的一条替换", None)?;
    }
    close_asks_about(store, memory_id, "done")?;
    Ok(get(store, memory_id)?.unwrap_or(m))
}

/// The user said no: never used, never suggested again (kept as rejected for that).
pub fn reject_pending(store: &Store, memory_id: &str) -> Result<()> {
    set_status(store, memory_id, "rejected", "you", "你说不对", None)?;
    close_asks_about(store, memory_id, "dismissed")
}

/// 「关于用户」 and 「Loop 自己的经验」 for the 对话: one line each, with kind, source and age, so the
/// model can weigh an old guess against what the user says now.
pub fn context_lines(store: &Store, now: i64) -> Result<Vec<String>> {
    let tag = |m: &Mem| {
        let kind = match m.kind.as_str() {
            "preference" => "偏好",
            "fact" => "关于你",
            "lesson" => "经验",
            "rule" => "规矩",
            _ => "记忆",
        };
        let from = match m.source.as_str() {
            "you" => "你说的",
            "data" => "数据",
            _ => "Loop 学的",
        };
        let until = m
            .valid_until
            .map(|t| format!("·到 {} 为止", date_text(t, 480)))
            .unwrap_or_default();
        format!(
            "[{kind}·{from}·{}{until}] {}（id {}）",
            age(now, m.updated_at),
            m.text,
            m.id
        )
    };
    let fresh = |m: &&Mem| {
        m.account_id.is_none() && m.persona_id.is_none() && m.valid_until.is_none_or(|t| t > now)
    };
    let user = list(store, Scope::User, &["active"])?;
    let lessons = list(store, Scope::Loop, &["active"])?;
    let mut out = vec![];
    let shown_user: Vec<&Mem> = user.iter().filter(fresh).take(20).collect();
    let shown_lessons: Vec<&Mem> = lessons.iter().filter(fresh).take(8).collect();
    // They go to the model with this turn: counted, or the tidy-up takes what is read every day for something nobody uses.
    touch(
        store,
        &shown_user
            .iter()
            .chain(&shown_lessons)
            .map(|m| m.id.clone())
            .collect::<Vec<_>>(),
    )?;
    let u: Vec<String> = shown_user.into_iter().map(tag).collect();
    if !u.is_empty() {
        out.push(
            "关于用户（Loop 记得的；是记下时的情况，和用户现在说的冲突时以现在为准）：".to_string(),
        );
        out.extend(u.into_iter().map(|l| format!("  · {l}")));
    }
    let l: Vec<String> = shown_lessons.into_iter().map(tag).collect();
    if !l.is_empty() {
        out.push("Loop 自己的经验：".to_string());
        out.extend(l.into_iter().map(|x| format!("  · {x}")));
    }
    Ok(out)
}

/// 「今天」「3 天前」「2 个月前」.
fn age(now: i64, t: i64) -> String {
    let d = (now - t) / DAY_MS;
    match d {
        i64::MIN..=0 => "今天".into(),
        1..=29 => format!("{d} 天前"),
        30..=364 => format!("{} 个月前", d / 30),
        _ => format!("{} 年前", d / 365),
    }
}

#[cfg(test)]
mod scoped_tests {
    use super::*;

    fn user(text: &str, status: &str, source: &str) -> NewMemory<'static> {
        NewMemory {
            scope: Scope::User,
            kind: "preference",
            source: if source == "you" { "you" } else { "loop" },
            status: if status == "pending" {
                "pending"
            } else {
                "active"
            },
            text: Box::leak(text.to_string().into_boxed_str()),
            ..Default::default()
        }
    }

    #[test]
    fn same_thing_is_not_written_twice_and_a_no_is_remembered() {
        let s = Store::memory().unwrap();
        let a = add_new(&s, &user("回答简短一点", "active", "you"), "chat", "").unwrap();
        assert!(a.existing.is_none());
        let b = add_new(&s, &user("回答简短一点。", "active", "you"), "chat", "").unwrap();
        assert_eq!(
            (b.id.as_str(), b.existing.as_deref()),
            (a.id.as_str(), Some("active")),
            "punctuation does not make it new"
        );
        let g = add_new(&s, &user("喜欢早上发笔记", "pending", "loop"), "chat", "").unwrap();
        reject_pending(&s, &g.id).unwrap();
        let again = add_new(&s, &user("喜欢早上发笔记", "pending", "loop"), "chat", "").unwrap();
        assert_eq!(
            again.existing.as_deref(),
            Some("rejected"),
            "a guess the user said no to stays no"
        );
    }

    #[test]
    fn a_confirmed_guess_takes_the_place_of_the_old_one_and_every_step_is_kept() {
        let s = Store::memory().unwrap();
        let old = add_new(&s, &user("回答简短一点", "active", "you"), "chat", "")
            .unwrap()
            .id;
        let mut guess = user("现在喜欢详细的回答", "pending", "loop");
        guess.meta = json!({ "replaces": old });
        let g = add_new(&s, &guess, "chat", "").unwrap().id;
        let ask = ask_to_confirm(&s, &g).unwrap();
        let (title, body): (String, String) = s
            .conn()
            .query_row(
                "SELECT title, body FROM ask WHERE id=?1",
                params![ask],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert!(
            title.contains("现在喜欢详细的回答") && body.contains("回答简短一点"),
            "{title} / {body}"
        );
        confirm_pending(&s, &g).unwrap();
        assert_eq!(get(&s, &g).unwrap().unwrap().status, "active");
        assert_eq!(get(&s, &old).unwrap().unwrap().status, "archived");
        let st: String = s
            .conn()
            .query_row("SELECT status FROM ask WHERE id=?1", params![ask], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(st, "done");
        let ops: Vec<String> = history(&s, &g)
            .unwrap()
            .into_iter()
            .map(|h| format!("{}:{}", h.1, h.2))
            .collect();
        assert_eq!(ops, ["chat:add", "you:status"]);
    }

    #[test]
    fn a_deleted_memory_comes_back_as_it_was() {
        let s = Store::memory().unwrap();
        let mut m = user("周末不要发东西", "active", "you");
        m.meta = json!({ "evidence": { "quote": "周末别发" } });
        let id = add_new(&s, &m, "chat", "").unwrap().id;
        let row = get(&s, &id).unwrap().unwrap();
        delete_logged(&s, &id, "chat", "").unwrap();
        assert!(get(&s, &id).unwrap().is_none());
        restore(&s, &row, "you", "撤销").unwrap();
        assert_eq!(
            get(&s, &id).unwrap().unwrap(),
            row,
            "same id, meta and times"
        );
    }

    #[test]
    fn context_shows_kind_source_age_and_leaves_out_what_expired() {
        let s = Store::memory().unwrap();
        let now = now_ms();
        add_new(&s, &user("称呼我老板", "active", "you"), "chat", "").unwrap();
        let mut trip = user("下周去日本出差，别安排直播", "active", "you");
        trip.valid_until = Some(now - 1);
        add_new(&s, &trip, "chat", "").unwrap();
        add_new(&s, &user("猜的还没确认", "pending", "loop"), "chat", "").unwrap();
        let lines = context_lines(&s, now).unwrap().join("\n");
        assert!(lines.contains("[偏好·你说的·今天] 称呼我老板"), "{lines}");
        assert!(!lines.contains("日本"), "expired");
        assert!(!lines.contains("猜的"), "pending is not used");
    }

    #[test]
    fn search_finds_short_and_long_words_in_every_scope() {
        let s = Store::memory().unwrap();
        add_new(&s, &user("不喜欢 emoji", "active", "you"), "chat", "").unwrap();
        add_new(
            &s,
            &NewMemory {
                scope: Scope::Loop,
                kind: "lesson",
                source: "loop",
                text: "抖音首次打开会弹定位权限",
                ..Default::default()
            },
            "loop",
            "",
        )
        .unwrap();
        assert_eq!(search(&s, "emoji", None, 10).unwrap().len(), 1);
        assert_eq!(
            search(&s, "定位", None, 10).unwrap().len(),
            1,
            "two characters: plain match"
        );
        assert_eq!(search(&s, "定位权限", None, 10).unwrap()[0].scope, "loop");
    }

    #[test]
    fn dates() {
        // 2026-11-25 12:00 in China.
        let t = 1_795_579_200_000;
        assert_eq!(date_text(t, 480), "2026-11-25");
        assert_eq!(weekday(t, 480), "三");
        let end = date_end("2026-11-25", 480).unwrap();
        assert!(end > t && end - t < 12 * 3_600_000);
        assert_eq!(date_text(end, 480), "2026-11-25");
        assert_eq!(date_text(end + 1, 480), "2026-11-26");
        assert!(date_end("2026-13-01", 480).is_none());
        assert!(date_end("下周", 480).is_none());
    }
}
