//! 整理记忆（Loop 的「做梦」）: once a day, while nothing else needs the computer, Loop tidies
//! what it remembers so it stays right rather than only growing.
//!
//! 1. Rules, no model: what expired (`valid_until`) is archived; a guess nobody confirmed in
//!    14 days is dropped; something Loop learned that nothing used in 90 days is archived.
//! 2. The model reads the memories (with id, source, age, how often used) and what was talked
//!    about since the last tidy-up, and proposes operations: merge, update, retire, add, fix_date.
//! 3. Loop checks each one. What the user said (`source = you`) is never changed here: the
//!    change becomes a question on 今天 instead. Only new procedural lessons of
//!    Loop's own wait for the user's yes too. The rest is applied, each change a version in
//!    this tidy-up's batch, so one tidy-up (or one change) can be undone.
//! 4. Apart from that, the model writes for memories that have none the other ways they may be asked after (`meta.aliases`,
//!    what `retrieval` finds a memory by when the words differ: 「点奶茶」 for a note about 喜茶). Derived from the text, so
//!    not a version and nothing to undo; a failure here changes nothing above.
//!
//! The idea follows Anthropic's Managed Agents "dreams": incremental writes pile up duplicates,
//! contradictions and stale entries; a pass over memory and recent sessions reorganizes them,
//! and nothing it does is final until reviewed.

use crate::Store;
use crate::agent::{Agent, Usage};
use crate::memory::{self, Mem, NewMemory, Scope};
use crate::runlog::{new_id, now_ms};
use anyhow::{Result, anyhow};
use rusqlite::{OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

const DAY: i64 = 86_400_000;
/// A guess nobody answered for this long is dropped.
pub const PENDING_DAYS: i64 = 14;
/// Something Loop learned that nothing used for this long is archived.
pub const UNUSED_DAYS: i64 = 90;
/// Memories handed to the model at most (newest changes first).
const MAX_MEMORIES: usize = 200;

/// What one tidy-up did.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Stats {
    pub expired: usize,
    pub dropped: usize,
    pub archived: usize,
    pub merged: usize,
    pub updated: usize,
    pub retired: usize,
    pub added: usize,
    /// Changes to what the user said, asked on 今天 instead of made.
    pub asked: usize,
    /// Proposals that were not applied (unknown id, not allowed, empty).
    pub skipped: usize,
    /// One line from the model about the tidy-up, for the user.
    #[serde(default)]
    pub note: String,
}

/// One operation the model proposed.
#[derive(Debug, Clone, Default, Deserialize, Serialize, PartialEq)]
#[serde(default)]
pub struct Op {
    /// merge / update / retire / add / fix_date
    pub op: String,
    pub id: Option<String>,
    pub ids: Vec<String>,
    pub text: Option<String>,
    pub scope: Option<String>,
    pub kind: Option<String>,
    pub valid_until: Option<String>,
    pub reason: String,
}

/// When the last tidy-up ended, if one did.
pub fn last_done(store: &Store) -> Result<Option<i64>> {
    Ok(store
        .conn()
        .query_row(
            "SELECT max(ended_at) FROM dream WHERE status='done'",
            [],
            |r| r.get(0),
        )
        .optional()?
        .flatten())
}

/// Whether to tidy up now: once a day, at night (local hour 2–6), or when it hasn't run for a
/// day and a half (the computer was off at night).
pub fn due(store: &Store, now: i64, offset_min: i64) -> Result<bool> {
    let hour = ((now + offset_min * 60_000).rem_euclid(DAY)) / 3_600_000;
    Ok(match last_done(store)? {
        None => true,
        Some(t) => {
            (now - t >= 20 * 3_600_000 && (2..=6).contains(&hour)) || now - t >= 36 * 3_600_000
        }
    })
}

/// Step 1: the rules. Returns (expired, dropped, archived).
pub fn rules(store: &Store, now: i64, batch: &str) -> Result<(usize, usize, usize)> {
    let ids = |sql: &str, p: i64| -> Result<Vec<String>> {
        let c = store.conn();
        let mut st = c.prepare(sql)?;
        let v = st
            .query_map(params![p], |r| r.get(0))?
            .collect::<Result<_, _>>()?;
        Ok(v)
    };
    let expired = ids(
        "SELECT id FROM memory WHERE status='active' AND valid_until IS NOT NULL AND valid_until < ?1",
        now,
    )?;
    for id in &expired {
        memory::set_status(store, id, "archived", "rule", "过了时效", Some(batch))?;
    }
    let stale = ids(
        "SELECT id FROM memory WHERE status='pending' AND updated_at < ?1",
        now - PENDING_DAYS * DAY,
    )?;
    for id in &stale {
        memory::set_status(
            store,
            id,
            "rejected",
            "rule",
            "等了两周没人确认",
            Some(batch),
        )?;
        store.conn().execute(
            "UPDATE ask SET status='dismissed', resolved_at=?2 WHERE status='open' AND json_extract(payload, '$.memoryId')=?1",
            params![id, now],
        )?;
    }
    let unused = ids(
        "SELECT id FROM memory WHERE status='active' AND scope='loop' AND source != 'you' AND hits = 0 AND coalesce(used_at, updated_at) < ?1",
        now - UNUSED_DAYS * DAY,
    )?;
    for id in &unused {
        memory::set_status(store, id, "archived", "rule", "很久没用到", Some(batch))?;
    }
    Ok((expired.len(), stale.len(), unused.len()))
}

/// What the model reads: memories (newest change first) and the topics talked about since `since`.
pub fn input(store: &Store, since: i64, now: i64) -> Result<Value> {
    scoped_input(store, since, now, None)
}

fn scoped_input(store: &Store, since: i64, now: i64, account: Option<&str>) -> Result<Value> {
    let (handle, mut mems) = if let Some(id) = account {
        let handle: String =
            store
                .conn()
                .query_row("SELECT handle FROM account WHERE id=?1", [id], |r| r.get(0))?;
        (Some(handle), memory::account_rows(store, id)?)
    } else {
        let mut global = vec![];
        for sc in [Scope::User, Scope::Loop, Scope::App] {
            global.extend(
                memory::list(store, sc, &["active"])?
                    .into_iter()
                    .filter(|m| m.account_id.is_none()),
            );
        }
        (None, global)
    };
    mems.retain(|m| !crate::charter::is_charter(m) && m.persona_id.is_none());
    mems.sort_by_key(|m| std::cmp::Reverse(m.updated_at));
    mems.truncate(MAX_MEMORIES);
    let memories: Vec<Value> = mems
        .iter()
        .map(|m| {
            json!({
                "id": m.id, "scope": m.scope, "subject": m.subject, "account": handle,
                "kind": m.kind, "source": m.source, "status": m.status, "text": m.text,
                "changed": memory::date_text(m.updated_at, crate::assistant::CN_TZ), "hits": m.hits,
                "validUntil": m.valid_until.map(|t| memory::date_text(t, crate::assistant::CN_TZ)),
            })
        })
        .collect();
    // Topics with something new since the last tidy-up: their summary, else the user's last words.
    let c = store.conn();
    let mut st = c.prepare(
        "SELECT t.id, t.title, t.summary, max(m.at) FROM thread t JOIN message m ON m.thread_id = t.id WHERE t.memory_account IS ?2 GROUP BY t.id HAVING max(m.at) > ?1 ORDER BY max(m.at) DESC LIMIT 20",
    )?;
    let threads: Vec<(String, String, Option<String>, i64)> = st
        .query_map(params![since, account], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))
        })?
        .collect::<Result<_, _>>()?;
    drop(st);
    let mut talks = vec![];
    for (id, title, summary, at) in threads {
        let said = match summary.filter(|s| !s.trim().is_empty()) {
            Some(s) => s,
            None => {
                let mut st = c.prepare("SELECT text FROM message WHERE thread_id=?1 AND role='user' ORDER BY at DESC LIMIT 8")?;
                let v: Vec<String> = st
                    .query_map(params![id], |r| r.get::<_, String>(0))?
                    .flatten()
                    .map(|t| t.chars().take(200).collect())
                    .collect();
                v.into_iter().rev().collect::<Vec<_>>().join(" / ")
            }
        };
        talks.push(json!({ "title": title, "when": memory::date_text(at, crate::assistant::CN_TZ), "said": said }));
    }
    Ok(
        json!({ "today": memory::date_text(now, crate::assistant::CN_TZ), "memories": memories, "conversations": talks }),
    )
}

fn text_of(op: &Op) -> Option<String> {
    op.text
        .as_ref()
        .map(|t| t.trim().to_string())
        .filter(|t| !t.is_empty())
}

/// Ask the user about changing something they said (they decide; nothing changes until then).
fn ask_change(store: &Store, m: &Mem, op: &Op) -> Result<()> {
    let open: i64 = store.conn().query_row(
        "SELECT count(*) FROM ask WHERE status='open' AND json_extract(payload, '$.memoryId')=?1",
        params![m.id],
        |r| r.get(0),
    )?;
    if open > 0 {
        return Ok(());
    }
    let (title, proposal) = match op.op.as_str() {
        "retire" => (
            format!("这条好像过时了：「{}」。不再用它吗？", m.text),
            json!({ "op": "retire" }),
        ),
        _ => {
            let t = text_of(op).unwrap_or_default();
            (
                format!("要把「{}」改成「{}」吗？", m.text, t),
                json!({ "op": "update", "text": t, "validUntil": op.valid_until }),
            )
        }
    };
    let body = if op.reason.is_empty() {
        "Loop 整理记忆时看出来的。".to_string()
    } else {
        format!("Loop 整理记忆时看出来的：{}", op.reason)
    };
    store.conn().execute(
        "INSERT INTO ask(id, kind, account_id, title, body, payload) VALUES (?1, 'suggest', ?2, ?3, ?4, ?5)",
        params![new_id("ask"), m.account_id, title, body, json!({ "memoryId": m.id, "proposal": proposal }).to_string()],
    )?;
    Ok(())
}

/// Step 3: check and apply what the model proposed.
pub fn apply(store: &Store, ops: &[Op], batch: &str) -> Result<Stats> {
    let mut st = Stats::default();
    let mine = |m: &Mem| m.source == "you" || m.scope == "user";
    for op in ops {
        let reason = op.reason.trim();
        match op.op.as_str() {
            "merge" => {
                let rows: Vec<Mem> = op
                    .ids
                    .iter()
                    .filter_map(|id| memory::get(store, id).ok().flatten())
                    .filter(|m| m.status == "active" && !crate::charter::is_charter(m))
                    .collect();
                let Some(text) = text_of(op) else {
                    st.skipped += 1;
                    continue;
                };
                // Same scope and account only; at least two real rows.
                if rows.len() < 2
                    || rows.iter().any(|m| {
                        m.scope != rows[0].scope
                            || m.subject != rows[0].subject
                            || m.account_id != rows[0].account_id
                            || m.persona_id != rows[0].persona_id
                            || m.kind == "example"
                    })
                {
                    st.skipped += 1;
                    continue;
                }
                if rows.iter().any(mine) {
                    // The user's words are theirs: ask to merge into the first.
                    ask_change(
                        store,
                        &rows[0],
                        &Op {
                            op: "update".into(),
                            text: Some(text),
                            reason: format!("和另外 {} 条说的是一回事。{reason}", rows.len() - 1),
                            ..Default::default()
                        },
                    )?;
                    st.asked += 1;
                    continue;
                }
                memory::update_text(
                    store,
                    &rows[0].id,
                    &text,
                    None,
                    "dream",
                    reason,
                    Some(batch),
                )?;
                for m in &rows[1..] {
                    memory::set_status(
                        store,
                        &m.id,
                        "archived",
                        "dream",
                        &format!("合并进 {}", rows[0].id),
                        Some(batch),
                    )?;
                }
                st.merged += 1;
            }
            "update" | "fix_date" | "retire" => {
                let Some(m) = op
                    .id
                    .as_deref()
                    .and_then(|id| memory::get(store, id).ok().flatten())
                    .filter(|m| !crate::charter::is_charter(m))
                else {
                    st.skipped += 1;
                    continue;
                };
                if m.kind == "example"
                    || m.status != "active"
                    || (op.op != "retire" && text_of(op).is_none())
                {
                    st.skipped += 1;
                    continue;
                }
                if mine(&m) {
                    ask_change(store, &m, op)?;
                    st.asked += 1;
                    continue;
                }
                if op.op == "retire" {
                    memory::set_status(store, &m.id, "archived", "dream", reason, Some(batch))?;
                    st.retired += 1;
                } else {
                    let until = op
                        .valid_until
                        .as_deref()
                        .and_then(|d| memory::date_end(d, crate::assistant::CN_TZ));
                    memory::update_text(
                        store,
                        &m.id,
                        &text_of(op).unwrap_or_default(),
                        until.map(Some),
                        "dream",
                        reason,
                        Some(batch),
                    )?;
                    st.updated += 1;
                }
            }
            "add" => {
                let Some(text) = text_of(op) else {
                    st.skipped += 1;
                    continue;
                };
                let scope = op
                    .scope
                    .as_deref()
                    .and_then(Scope::parse)
                    .unwrap_or(Scope::User);
                let until = op
                    .valid_until
                    .as_deref()
                    .and_then(|d| memory::date_end(d, crate::assistant::CN_TZ));
                let meta = json!({ "via": "dream", "batch": batch, "why": reason });
                match scope {
                    // Summaries are not independent decisions. Never add user guesses here.
                    // What Loop learned about doing things: also waits for the user's yes, until
                    // the tidy-up has shown it generalizes well (a first real one over-generalized
                    // one 刷抖音 errand into「养号就是装抖音再刷」).
                    Scope::Loop
                        if matches!(op.kind.as_deref(), None | Some("lesson"))
                            && !text.starts_with("用户") =>
                    {
                        if memory::list(store, Scope::Loop, &["pending"])?.len()
                            >= crate::assistant::PENDING_MAX
                        {
                            st.skipped += 1;
                            continue;
                        }
                        let m = NewMemory {
                            scope,
                            kind: "lesson",
                            source: "loop",
                            status: "pending",
                            text: &text,
                            meta,
                            valid_until: until,
                            ..Default::default()
                        };
                        let a = memory::add_new(store, &m, "dream", reason)?;
                        if a.existing.is_some() {
                            st.skipped += 1;
                            continue;
                        }
                        store.conn().execute("UPDATE memory_version SET batch=?2 WHERE memory_id=?1 AND batch IS NULL", params![a.id, batch])?;
                        memory::ask_to_confirm(store, &a.id)?;
                        st.added += 1;
                    }
                    _ => st.skipped += 1,
                }
            }
            _ => st.skipped += 1,
        }
    }
    Ok(st)
}

/// The proposal waiting on 今天 for a memory the user said (from [`apply`]), if any.
pub fn proposal(store: &Store, memory_id: &str) -> Result<Option<(String, Value)>> {
    Ok(store
        .conn()
        .query_row(
            "SELECT id, payload FROM ask WHERE status='open' AND json_extract(payload, '$.memoryId')=?1 AND json_extract(payload, '$.proposal') IS NOT NULL",
            params![memory_id],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
        )
        .optional()?
        .map(|(id, p)| (id, serde_json::from_str::<Value>(&p).unwrap_or(Value::Null)["proposal"].clone())))
}

/// The user said yes to a proposed change of something they said.
pub fn accept_proposal(store: &Store, memory_id: &str) -> Result<()> {
    let Some((ask, p)) = proposal(store, memory_id)? else {
        // The Today view can briefly outlive the ask row after another client
        // (or a refresh) has already resolved it. Treat an already-finalized
        // memory as an idempotent confirmation instead of surfacing a stale
        // card error. Pending memories still need their own confirmation path.
        if memory::get(store, memory_id)?
            .is_some_and(|m| matches!(m.status.as_str(), "active" | "archived" | "rejected"))
        {
            return Ok(());
        }
        return Err(anyhow!("没有等着确认的改动"));
    };
    match p["op"].as_str() {
        Some("retire") => {
            memory::set_status(store, memory_id, "archived", "you", "你同意不再用", None)?;
        }
        _ => {
            let text = p["text"].as_str().unwrap_or_default();
            let until = p["validUntil"]
                .as_str()
                .and_then(|d| memory::date_end(d, crate::assistant::CN_TZ));
            memory::update_text(
                store,
                memory_id,
                text,
                until.map(Some),
                "you",
                "你同意改",
                None,
            )?;
        }
    }
    store.conn().execute(
        "UPDATE ask SET status='done', resolved_at=?2 WHERE id=?1",
        params![ask, now_ms()],
    )?;
    Ok(())
}

/// Put back everything one tidy-up changed (newest change first).
pub fn undo_batch(store: &Store, batch: &str) -> Result<usize> {
    let rows: Vec<(String, Option<String>)> = {
        let c = store.conn();
        let mut st = c.prepare(
            "SELECT memory_id, before FROM memory_version WHERE batch=?1 ORDER BY id DESC",
        )?;
        st.query_map(params![batch], |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect::<Result<_, _>>()?
    };
    for (id, before) in &rows {
        match before
            .as_deref()
            .and_then(|b| serde_json::from_str::<Mem>(b).ok())
        {
            Some(m) => memory::restore(store, &m, "you", "撤销整理")?,
            // It did not exist before: it was added by the tidy-up.
            None => {
                memory::delete_logged(store, id, "you", "撤销整理")?;
                store.conn().execute(
                    "UPDATE ask SET status='dismissed', resolved_at=?2 WHERE status='open' AND json_extract(payload, '$.memoryId')=?1",
                    params![id, now_ms()],
                )?;
            }
        }
    }
    Ok(rows.len())
}

/// Memories given aliases per tidy-up at most.
const ALIAS_BATCH: usize = 40;

#[derive(Debug, Deserialize)]
struct AliasReply {
    id: String,
    #[serde(default)]
    aliases: Vec<String>,
}

/// Step 4: aliases for memories that have none. Returns how many got them and what it cost.
pub async fn backfill_aliases<A: Agent>(store: &Store, agent: &A) -> Result<(usize, f64)> {
    let todo = memory::needing_aliases(store, ALIAS_BATCH)?;
    let mut groups = std::collections::BTreeMap::new();
    for m in todo {
        groups
            .entry((m.account_id.clone(), m.persona_id.clone()))
            .or_insert_with(Vec::new)
            .push(m);
    }
    let mut totals = (0, 0.0);
    for todo in groups.values() {
        let (count, cost) = alias_group(store, agent, todo).await?;
        totals.0 += count;
        totals.1 += cost;
    }
    Ok(totals)
}

async fn alias_group<A: Agent>(store: &Store, agent: &A, todo: &[Mem]) -> Result<(usize, f64)> {
    let memories: Vec<Value> = todo.iter().map(|m| json!({ "id": m.id, "scope": m.scope, "subject": m.subject, "kind": m.kind, "text": m.text })).collect();
    let t0 = std::time::Instant::now();
    let r = agent
        .call("aliases", json!({ "memories": memories }))
        .await?;
    let mut cost = 0.0;
    if let Some(model) = r["model"].as_str() {
        let usage: Option<Usage> = serde_json::from_value(r["usage"].clone()).ok();
        cost = r["costCny"].as_f64().unwrap_or(0.0);
        crate::runlog::record_call(
            store,
            None,
            None,
            None,
            "summary",
            model,
            usage.as_ref(),
            cost,
            t0.elapsed().as_millis() as u64,
        )?;
    }
    let got: Vec<AliasReply> = serde_json::from_value(r["aliases"].clone()).unwrap_or_default();
    let mut written = 0;
    for g in got.iter().filter(|g| todo.iter().any(|m| m.id == g.id)) {
        memory::set_aliases(store, &g.id, &g.aliases)?;
        written += 1;
    }
    Ok((written, cost))
}

/// One tidy-up: the rules, then the model (when there is anything to look at), then the checks.
pub async fn run<A: Agent>(store: &Store, agent: &A) -> Result<(String, Stats)> {
    let now = now_ms();
    let id = new_id("drm");
    store.conn().execute(
        "INSERT INTO dream(id, at) VALUES (?1, ?2)",
        params![id, now],
    )?;
    let result = async {
        let since = last_done(store)?.unwrap_or(0);
        let (expired, dropped, archived) = rules(store, now, &id)?;
        let mut stats = Stats {
            expired,
            dropped,
            archived,
            ..Default::default()
        };
        let mut total_cost = 0.0;
        let mut owners = vec![None];
        owners.extend(
            crate::view::accounts(store)?
                .into_iter()
                .map(|a| Some(a.id)),
        );
        for owner in owners {
            let req = scoped_input(store, since, now, owner.as_deref())?;
            let allowed: std::collections::HashSet<String> = req["memories"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|v| v["id"].as_str().map(str::to_owned))
                .collect();
            let nothing = req["memories"].as_array().is_none_or(|v| v.is_empty())
                && req["conversations"].as_array().is_none_or(|v| v.is_empty());
            let mut cost = 0.0;
            if !nothing {
                let t0 = std::time::Instant::now();
                let r = agent.call("dream", req).await?;
                if let Some(model) = r["model"].as_str() {
                    let usage: Option<Usage> = serde_json::from_value(r["usage"].clone()).ok();
                    cost = r["costCny"].as_f64().unwrap_or(0.0);
                    crate::runlog::record_call(
                        store,
                        None,
                        None,
                        None,
                        "summary",
                        model,
                        usage.as_ref(),
                        cost,
                        t0.elapsed().as_millis() as u64,
                    )?;
                }
                let ops: Vec<Op> = serde_json::from_value(r["ops"].clone()).unwrap_or_default();
                // Reject out-of-partition IDs even when a model fabricates an operation.
                let count = ops.len();
                let safe: Vec<_> = ops
                    .into_iter()
                    .filter(|op| match op.op.as_str() {
                        "add" => owner.is_none(),
                        "merge" => op.ids.iter().all(|id| allowed.contains(id)),
                        _ => op.id.as_ref().is_some_and(|id| allowed.contains(id)),
                    })
                    .collect();
                let applied = apply(store, &safe, &id)?;
                stats.merged += applied.merged;
                stats.updated += applied.updated;
                stats.retired += applied.retired;
                stats.added += applied.added;
                stats.asked += applied.asked;
                stats.skipped += applied.skipped + count - safe.len();
                if owner.is_none() {
                    stats.note = r["note"].as_str().unwrap_or_default().to_string();
                }
            }
            total_cost += cost;
        }
        let mut cost = total_cost;
        match backfill_aliases(store, agent).await {
            Ok((n, c)) => {
                cost += c;
                if n > 0 {
                    log::info!("dream {id}: wrote aliases for {n} memories");
                }
            }
            Err(x) => log::warn!("dream aliases: {x:#}"),
        }
        Ok::<_, anyhow::Error>((stats, cost))
    }
    .await;
    match result {
        Ok((stats, cost)) => {
            store.conn().execute(
                "UPDATE dream SET status='done', ended_at=?2, stats=?3, cost_cny=?4 WHERE id=?1",
                params![id, now_ms(), serde_json::to_string(&stats)?, cost],
            )?;
            Ok((id, stats))
        }
        Err(e) => {
            store.conn().execute(
                "UPDATE dream SET status='failed', ended_at=?2, error=?3 WHERE id=?1",
                params![id, now_ms(), format!("{e:#}")],
            )?;
            Err(e)
        }
    }
}

/// The latest tidy-up and what each of its changes was (for 「昨晚整理」).
pub fn latest(store: &Store) -> Result<Option<Value>> {
    let row: Option<(String, i64, String, String, f64)> = store
        .conn()
        .query_row(
            "SELECT id, at, status, stats, cost_cny FROM dream ORDER BY at DESC LIMIT 1",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
        )
        .optional()?;
    let Some((id, at, status, stats, cost)) = row else {
        return Ok(None);
    };
    let c = store.conn();
    let mut st = c.prepare("SELECT memory_id, by, op, before, after, reason FROM memory_version WHERE batch=?1 ORDER BY id")?;
    let changes: Vec<Value> = st
        .query_map(params![id], |r| {
            let text = |s: Option<String>| s.and_then(|j| serde_json::from_str::<Value>(&j).ok()).and_then(|v| v["text"].as_str().map(String::from));
            Ok(json!({
                "memoryId": r.get::<_, String>(0)?, "by": r.get::<_, String>(1)?, "op": r.get::<_, String>(2)?,
                "before": text(r.get(3)?), "after": text(r.get(4)?), "reason": r.get::<_, String>(5)?,
            }))
        })?
        .collect::<Result<_, _>>()?;
    Ok(Some(
        json!({ "id": id, "at": at, "status": status, "stats": serde_json::from_str::<Value>(&stats).unwrap_or(json!({})), "costCny": cost, "changes": changes }),
    ))
}

#[cfg(test)]
mod tests;
