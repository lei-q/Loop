//! 它记住的 (TECH_DESIGN §3.8): per-account rules, lessons and examples, and how drafts the
//! user handles turn into memory.
//!
//! - sent unchanged → positive example; raises the agree streak
//! - edited then sent → before/after example; resets the streak
//! - dropped with a reason → a rule (「不回…」), resets the streak
//! - 30 agreeing in a row (≥95%) → suggest moving to 抽查 20% (an Ask of kind `suggest`)

use crate::Store;
use crate::runlog::{new_id, now_ms};
use anyhow::Result;
use rusqlite::{OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::json;

pub(crate) mod observations;
pub use loop_memory::*;

/// Local learning preferences only. These never grant authority to execute a task.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq)]
pub struct LearningPolicy {
    pub preferences: bool,
    pub experiments: bool,
}
pub fn learning_policy(c: &rusqlite::Connection) -> Result<LearningPolicy> {
    let value: Option<String> = c
        .query_row(
            "SELECT value FROM setting WHERE key='memory.learning.v1'",
            [],
            |r| r.get(0),
        )
        .optional()?;
    match value {
        Some(raw) => Ok(serde_json::from_str(&raw)?),
        None => Ok(LearningPolicy {
            preferences: true,
            experiments: true,
        }),
    }
}
pub fn configure_learning(store: &Store, change: Option<LearningPolicy>) -> Result<LearningPolicy> {
    let c = store.conn();
    if let Some(policy) = change {
        c.execute(
            "INSERT OR REPLACE INTO setting(key,value) VALUES ('memory.learning.v1',?1)",
            [serde_json::to_string(&policy)?],
        )?;
    }
    learning_policy(&c)
}

/// A high-impact instruction must never become an inferred default.
pub(crate) fn requires_review(text: &str) -> bool {
    let text = norm(text);
    [
        "授权",
        "免审",
        "无需确认",
        "不用确认",
        "不必确认",
        "跳过确认",
        "直接发",
        "自动发",
        "自动上传",
        "免确认",
        "无需审核",
        "代我发布",
        "都可以发布",
        "自由发布",
        "全权处理",
        "直接操作",
        "不用审核",
        "允许发布",
        "自动回复",
        "自动执行",
        "不用再问",
        "无需再问",
        "不再询问",
        "代发",
        "转账",
        "付款",
        "支付",
        "下单",
        "预算",
        "投放",
        "签约",
        "合同",
        "定价",
        "改价",
        "删除账号",
        "注销",
        "银行卡",
        "身份证",
        "密码",
        "密钥",
        "验证码",
        "手机号",
        "家庭住址",
        "病历",
        "token",
        "apikey",
        "password",
        "withoutapproval",
        "automaticallypublish",
    ]
    .iter()
    .any(|word| text.contains(word))
}

pub const PROMOTE_AFTER: i64 = 30;

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct Persona {
    pub name: String,
    pub voice: String,
    pub rules: Vec<String>,
    /// 人物背景 (may be empty).
    #[serde(default)]
    pub bio: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Example {
    pub comment: String,
    pub draft: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub final_text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub drop_reason: Option<String>,
}

/// Everything the reply writer needs about an account.
#[derive(Debug, Clone, Default, Serialize, PartialEq)]
pub struct ReplyContext {
    pub persona: Persona,
    pub references: Vec<String>,
    pub handle: String,
    pub goal: String,
    pub rules: Vec<String>,
    pub memories: Vec<String>,
    pub examples: Vec<Example>,
}

/// An account memory the user's own actions produced (confirming or dropping a draft, flagging a
/// step, the account page). Recorded as a version by `you`.
pub fn add(
    store: &Store,
    account_id: &str,
    kind: &str,
    source: &str,
    text: &str,
    meta: serde_json::Value,
) -> Result<String> {
    let m = NewMemory {
        scope: Scope::Account,
        account_id: Some(account_id),
        kind,
        source,
        text,
        meta,
        ..Default::default()
    };
    Ok(add_new(store, &m, "you", "")?.id)
}

pub fn delete(store: &Store, memory_id: &str) -> Result<()> {
    delete_logged(store, memory_id, "you", "")
}

/// Build the reply context. `comment` drives the full-text search for related lessons.
pub fn reply_context(store: &Store, account_id: &str, comment: &str) -> Result<ReplyContext> {
    let references = crate::references::excerpts(store, account_id, comment)?;
    let c = store.conn();
    let (handle, goal, persona_id): (String, String, String) = c.query_row(
        "SELECT handle, goal, persona_id FROM account WHERE id=?1 AND removed_at IS NULL",
        params![account_id],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    )?;
    let (name, voice, rules, bio): (String, String, String, String) = c.query_row(
        "SELECT name, voice, rules, bio FROM persona WHERE id=?1",
        params![persona_id],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
    )?;
    let persona = Persona {
        name,
        voice,
        rules: serde_json::from_str(&rules).unwrap_or_default(),
        bio,
    };

    let mut stmt = c.prepare(
        "SELECT text FROM memory WHERE kind='rule' AND status='active' AND (valid_until IS NULL OR valid_until > unixepoch('subsec')*1000) AND (account_id=?1 OR (account_id IS NULL AND persona_id=?2 AND persona_id!='dev')) ORDER BY created_at",
    )?;
    let rules: Vec<String> = stmt
        .query_map(params![account_id, persona_id], |r| r.get(0))?
        .collect::<Result<_, _>>()?;

    // Lessons / patterns related to this comment first (best match first), then the latest ones.
    let lessons = loop_memory::account_lessons(&c, account_id)?;
    let question: String = comment.chars().take(60).collect();
    let mut memories: Vec<String> = retrieval::rank(&question, &lessons, now_ms())
        .into_iter()
        .filter(|(_, rel)| *rel > 0.0)
        .take(5)
        .map(|(i, _)| lessons[i].text.clone())
        .collect();
    for m in lessons.iter().take(5) {
        if !memories.contains(&m.text) {
            memories.push(m.text.clone());
        }
    }
    memories.truncate(8);
    memories.extend(crate::research::related(&c, account_id, comment, now_ms())?);

    let mut stmt = c.prepare("SELECT meta FROM memory WHERE account_id=?1 AND kind='example' AND status='active' ORDER BY created_at DESC LIMIT 8")?;
    let examples: Vec<Example> = stmt
        .query_map(params![account_id], |r| r.get::<_, String>(0))?
        .flatten()
        .filter_map(|m| serde_json::from_str(&m).ok())
        .collect();
    Ok(ReplyContext {
        references,
        persona,
        handle,
        goal,
        rules,
        memories,
        examples,
    })
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DraftView {
    pub id: String,
    pub account_id: String,
    pub kind: String,
    pub comment_user: String,
    pub comment_text: String,
    pub text: String,
    pub created_at: i64,
}

/// Drafts waiting in the confirm stream, oldest first.
pub fn pending_drafts(store: &Store, account_id: Option<&str>) -> Result<Vec<DraftView>> {
    let c = store.conn();
    let mut stmt = c.prepare(
        "SELECT id, account_id, kind, context, text, created_at FROM draft
         WHERE status='pending' AND (?1 IS NULL OR account_id=?1) ORDER BY created_at",
    )?;
    let rows = stmt.query_map(params![account_id], |r| {
        let ctx: serde_json::Value =
            serde_json::from_str(&r.get::<_, String>(3)?).unwrap_or_default();
        Ok(DraftView {
            id: r.get(0)?,
            account_id: r.get(1)?,
            kind: r.get(2)?,
            comment_user: ctx["comment"]["user"]
                .as_str()
                .unwrap_or_default()
                .to_string(),
            comment_text: ctx["comment"]["text"]
                .as_str()
                .unwrap_or_default()
                .to_string(),
            text: r.get(4)?,
            created_at: r.get(5)?,
        })
    })?;
    Ok(rows.collect::<Result<_, _>>()?)
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Decision {
    pub draft_id: String,
    /// Run queued to send the reply (None when dropped).
    pub send_run: Option<String>,
    /// Ask created to suggest more trust, if this decision reached the threshold.
    pub suggest_ask: Option<String>,
}

/// Snapshot seen by the operator. A new draft can reappear under the same ID
/// after a failed delivery, so claim the exact source they reviewed.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewedDraft {
    account_id: String,
    phone_id: String,
    text: String,
    kind: String,
    context: serde_json::Value,
    created_at: i64,
}

struct DraftRow {
    raw_context: String,
    created_at: i64,
    phone_id: String,
    account_id: String,
    kind: String,
    context: serde_json::Value,
    text: String,
    commit_id: Option<String>,
}

fn draft_row(store: &Store, draft_id: &str) -> Result<DraftRow> {
    store
        .conn()
        .query_row(
            "SELECT d.account_id, d.kind, d.context, d.text, d.commit_id, d.created_at, a.phone_id FROM draft d JOIN account a ON a.id=d.account_id WHERE d.id=?1 AND d.status='pending'",
            params![draft_id],
            |r| {
                Ok(DraftRow {
                    raw_context: r.get(2)?,
                    created_at: r.get(5)?,
                    phone_id: r.get(6)?,
                    account_id: r.get(0)?,
                    kind: r.get(1)?,
                    context: serde_json::from_str(&r.get::<_, String>(2)?).unwrap_or_default(),
                    text: r.get(3)?,
                    commit_id: r.get(4)?,
                })
            },
        )
        .optional()?
        .ok_or_else(|| anyhow::anyhow!("草稿已处理或移除，请刷新后核对"))
}

/// 发送 (optionally after editing). Records the example, updates the agree streak and queues
/// a send run for the job's skill with the confirmed target, so the gateway lets it through.
pub fn confirm(store: &Store, draft_id: &str, edited: Option<&str>) -> Result<Decision> {
    confirm_reviewed(store, draft_id, edited, None)
}

fn reviewed_row(store: &Store, id: &str, reviewed: Option<&ReviewedDraft>) -> Result<DraftRow> {
    let d = draft_row(store, id)?;
    if let Some(v) = reviewed {
        // view::drafts adds needsSource to legacy replies without a source.
        let mut source = v.context.clone();
        if d.context.get("needsSource").is_none()
            && source["needsSource"] == true
            && let Some(o) = source.as_object_mut()
        {
            o.remove("needsSource");
        }
        anyhow::ensure!(
            d.text == v.text
                && d.account_id == v.account_id
                && d.kind == v.kind
                && d.context == source
                && d.created_at == v.created_at
                && d.phone_id == v.phone_id,
            "原稿已变化，请核对最新回复"
        );
    }
    Ok(d)
}

pub fn confirm_reviewed(
    store: &Store,
    draft_id: &str,
    edited: Option<&str>,
    reviewed: Option<&ReviewedDraft>,
) -> Result<Decision> {
    let d = reviewed_row(store, draft_id, reviewed)?;
    anyhow::ensure!(
        !reviewed.is_some_and(|v| v.context["needsSource"] == true),
        "请先核对原评论"
    );
    let final_text = edited
        .map(str::trim)
        .filter(|t| !t.is_empty())
        .unwrap_or(&d.text)
        .to_string();
    anyhow::ensure!(!final_text.trim().is_empty(), "请先填写回复");
    let changed = final_text != d.text;
    let comment = d.context["comment"]["text"]
        .as_str()
        .unwrap_or_default()
        .to_string();

    // Which job / run produced it: the commit's run.
    let (run_id, target): (Option<String>, String) = match &d.commit_id {
        Some(cid) => store.conn().query_row(
            "SELECT run_id, target FROM commit_log WHERE id=?1",
            params![cid],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?,
        None => (None, String::new()),
    };
    // The job of the run that drafted it; for runs started by hand (no job), the account's
    // job for the same skill.
    let job: Option<(String, String, i64, String)> = match &run_id {
        Some(r) => store
            .conn()
            .query_row(
                "SELECT j.id, j.skill_id, j.priority, a.phone_id FROM run r
                 JOIN job j ON j.id = coalesce(r.job_id, (SELECT id FROM job WHERE account_id = r.account_id AND skill_id = r.skill_id LIMIT 1))
                 JOIN account a ON a.id = j.account_id WHERE r.id=?1",
                params![r],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .optional()?,
        None => None,
    };
    anyhow::ensure!(
        job.is_some(),
        "no job to send this draft with (draft {draft_id})"
    );
    // Desktop and mobile can answer the same card concurrently. Claiming the
    // pending draft and queuing exactly one send must commit together.
    let (job_id, skill_id, priority, phone_id) = job.unwrap();
    anyhow::ensure!(phone_id == d.phone_id, "账号设备已变化，请重新核对");
    let id = new_id("run");
    let send = json!({ "send": { "target": target, "text": final_text, "comment": d.context["comment"], "draftId": draft_id } });
    {
        let mut conn = store.conn();
        let tx = conn.transaction()?;
        anyhow::ensure!(tx.execute(
            "UPDATE draft SET status=?2, final_text=?3 WHERE id=?1 AND status='pending' AND text=?4
             AND context=?5 AND account_id=?6 AND created_at=?7 AND commit_id IS ?8 AND kind=?9",
            params![draft_id, if changed { "edited" } else { "sent" }, final_text, d.text,
                d.raw_context, d.account_id, d.created_at, d.commit_id, d.kind],
        )? == 1, "这份草稿已处理或内容已变化，请重新核对");
        anyhow::ensure!(tx.execute(
            "INSERT INTO run(id, job_id, account_id, phone_id, skill_id, skill_version, priority, status, planned_at, checkpoint)
             SELECT ?1,j.id,a.id,a.phone_id,j.skill_id,0,?6,'queued',?7,?8 FROM job j JOIN account a ON a.id=j.account_id
             WHERE j.id=?2 AND a.id=?3 AND a.phone_id=?4 AND j.skill_id=?5 AND a.removed_at IS NULL",
            params![id, job_id, d.account_id, phone_id, skill_id, priority, now_ms(), send.to_string()],
        )? == 1, "账号或任务已变化，请重新核对");
        tx.commit()?;
    }
    let send_run = Some(id);
    let ex = Example {
        comment,
        draft: d.text.clone(),
        final_text: changed.then(|| final_text.clone()),
        drop_reason: None,
    };
    add(
        store,
        &d.account_id,
        "example",
        "you",
        &format!("{} → {}", ex.comment, final_text),
        serde_json::to_value(&ex)?,
    )?;
    let suggest_ask = bump_streak(store, &d.account_id, &d.kind, !changed)?;
    Ok(Decision {
        draft_id: draft_id.into(),
        send_run,
        suggest_ask,
    })
}

/// 不发. A reason becomes a rule for this account.
pub fn drop_draft(store: &Store, draft_id: &str, reason: Option<&str>) -> Result<Decision> {
    drop_reviewed(store, draft_id, reason, None)
}

pub fn drop_reviewed(
    store: &Store,
    draft_id: &str,
    reason: Option<&str>,
    reviewed: Option<&ReviewedDraft>,
) -> Result<Decision> {
    let d = reviewed_row(store, draft_id, reviewed)?;
    let reason = reason.map(str::trim).filter(|r| !r.is_empty());
    anyhow::ensure!(store.conn().execute(
        "UPDATE draft SET status='dropped', drop_reason=?2 WHERE id=?1 AND status='pending'
         AND text=?3 AND context=?4 AND account_id=?5 AND created_at=?6 AND commit_id IS ?7 AND kind=?8
         AND EXISTS (SELECT 1 FROM account WHERE id=?5 AND phone_id=?9)",
        params![draft_id, reason, d.text, d.raw_context, d.account_id, d.created_at, d.commit_id, d.kind, d.phone_id],
    )? == 1, "这份草稿已处理");
    if let Some(cid) = &d.commit_id {
        store.conn().execute(
            "UPDATE commit_log SET status='dropped' WHERE id=?1",
            params![cid],
        )?;
    }
    let comment = d.context["comment"]["text"]
        .as_str()
        .unwrap_or_default()
        .to_string();
    if let Some(r) = reason {
        let ex = Example {
            comment: comment.clone(),
            draft: d.text.clone(),
            final_text: None,
            drop_reason: Some(r.into()),
        };
        add(
            store,
            &d.account_id,
            "example",
            "you",
            &format!("{comment} → 不回：{r}"),
            serde_json::to_value(&ex)?,
        )?;
        add(
            store,
            &d.account_id,
            "rule",
            "you",
            r,
            json!({ "from_draft": draft_id }),
        )?;
    }
    bump_streak(store, &d.account_id, &d.kind, false)?;
    Ok(Decision {
        draft_id: draft_id.into(),
        send_run: None,
        suggest_ask: None,
    })
}

/// Track agreement on the account's job for this kind; suggest 抽查 20% at the threshold.
fn bump_streak(
    store: &Store,
    account_id: &str,
    kind: &str,
    agreed: bool,
) -> Result<Option<String>> {
    let skill_like = match kind {
        "reply" => "%reply%",
        "publish" | "caption" => "%publish%",
        _ => "%",
    };
    let job: Option<(String, i64, String)> = store
        .conn()
        .query_row(
            "SELECT id, agree_streak, trust FROM job WHERE account_id=?1 AND skill_id LIKE ?2 LIMIT 1",
            params![account_id, skill_like],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()?;
    let Some((job_id, streak, trust)) = job else {
        return Ok(None);
    };
    let streak = if agreed { streak + 1 } else { 0 };
    store.conn().execute(
        "UPDATE job SET agree_streak=?2 WHERE id=?1",
        params![job_id, streak],
    )?;
    if trust == "confirm" && streak == PROMOTE_AFTER {
        let id = new_id("ask");
        store.conn().execute(
            "INSERT INTO ask(id, kind, account_id, title, body, payload) VALUES (?1, 'suggest', ?2, ?3, ?4, ?5)",
            params![
                id,
                account_id,
                "连续 30 条回复和你一致，要不要改成抽查 20%？",
                "改成抽查后，每 5 条里抽 1 条给你看，其余直接发送；出错一次会自动改回每条先给我看。",
                json!({ "job_id": job_id, "to": "sample" }).to_string()
            ],
        )?;
        return Ok(Some(id));
    }
    Ok(None)
}

/// Apply a trust change (from a suggest ask or the UI). Erring once drops back a level:
/// call with `Trust::Confirm` from the trace's「这一步不对」.
pub fn set_trust(store: &Store, job_id: &str, trust: &str) -> Result<()> {
    anyhow::ensure!(
        matches!(trust, "confirm" | "sample" | "auto"),
        "bad trust {trust}"
    );
    store.conn().execute(
        "UPDATE job SET trust=?2, agree_streak=0 WHERE id=?1",
        params![job_id, trust],
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn setup() -> Store {
        let s = Store::memory().unwrap();
        s.conn()
            .execute_batch(
                r#"INSERT INTO persona(id, name, voice, rules) VALUES ('p', '树语', '温柔', '["不露脸"]');
                   INSERT INTO phone(id, name, region, endpoint) VALUES ('B', 'B', 'cn', 'adb:x');
                   INSERT INTO account(id, phone_id, persona_id, platform, handle, goal) VALUES ('a1', 'B', 'p', 'xhs', '@树语', '记录生活');
                   INSERT INTO skill(id, app) VALUES ('xhs.reply_comments', 'x');
                   INSERT INTO job(id, account_id, skill_id, schedule, priority) VALUES ('j1', 'a1', 'xhs.reply_comments', 'every 2h', 20);
                   INSERT INTO run(id, job_id, account_id, phone_id, skill_id, skill_version, priority, status) VALUES ('r1', 'j1', 'a1', 'B', 'xhs.reply_comments', 1, 20, 'done');"#,
            )
            .unwrap();
        s
    }

    fn draft(s: &Store, id: &str, user: &str, text: &str, reply: &str) {
        let target = format!("{user}|{text}");
        s.conn()
            .execute(
                "INSERT INTO commit_log(id, run_id, account_id, kind, target, decision) VALUES (?1, 'r1', 'a1', 'reply', ?2, 'queued_confirm')",
                params![format!("c{id}"), target],
            )
            .unwrap();
        s.conn()
            .execute(
                "INSERT INTO draft(id, account_id, commit_id, kind, context, text) VALUES (?1, 'a1', ?2, 'reply', ?3, ?4)",
                params![id, format!("c{id}"), json!({ "comment": { "user": user, "text": text } }).to_string(), reply],
            )
            .unwrap();
    }

    #[test]
    fn stale_review_cannot_overwrite_or_dismiss_a_restored_reply() {
        let s = setup();
        draft(&s, "d1", "阿花", "在哪里", "原稿");
        let row = draft_row(&s, "d1").unwrap();
        let mut seen = ReviewedDraft {
            account_id: row.account_id,
            phone_id: row.phone_id,
            kind: row.kind,
            text: row.text,
            context: row.context,
            created_at: row.created_at,
        };
        s.conn()
            .execute("UPDATE draft SET text='新稿' WHERE id='d1'", [])
            .unwrap();
        assert!(confirm_reviewed(&s, "d1", Some("我的稿"), Some(&seen)).is_err());
        assert!(drop_reviewed(&s, "d1", None, Some(&seen)).is_err());
        seen.text = "新稿".into();
        seen.context["comment"]["user"] = json!("其他人");
        assert!(confirm_reviewed(&s, "d1", None, Some(&seen)).is_err());
        seen.context["comment"]["user"] = json!("阿花");
        confirm_reviewed(&s, "d1", Some("我的稿"), Some(&seen)).unwrap();
    }

    #[test]
    fn concurrent_approvals_claim_a_draft_once_and_queue_failure_rolls_back() {
        let s = setup();
        draft(&s, "race", "阿花", "好可爱", "谢谢呀");
        s.conn().execute_batch("CREATE TRIGGER fail_queue BEFORE INSERT ON run BEGIN SELECT RAISE(ABORT,'full'); END;").unwrap();
        assert!(confirm(&s, "race", None).is_err());
        s.conn().execute_batch("DROP TRIGGER fail_queue").unwrap();
        std::thread::scope(|scope| {
            let calls = (0..8)
                .map(|_| scope.spawn(|| confirm(&s, "race", None).is_ok()))
                .collect::<Vec<_>>();
            assert_eq!(
                calls
                    .into_iter()
                    .map(|c| c.join().unwrap())
                    .filter(|ok| *ok)
                    .count(),
                1
            );
        });
        assert_eq!(
            s.conn()
                .query_row("SELECT count(*) FROM run WHERE status='queued'", [], |r| {
                    r.get::<_, i64>(0)
                })
                .unwrap(),
            1
        );
        assert!(drop_draft(&s, "race", None).is_err());
    }

    #[test]
    fn confirm_queues_send_run_and_learns_examples() {
        let s = setup();
        draft(&s, "d1", "阿花", "好可爱", "谢谢呀");
        draft(&s, "d2", "小王", "求教程", "下次出～");
        assert_eq!(pending_drafts(&s, Some("a1")).unwrap().len(), 2);
        let d = confirm(&s, "d1", None).unwrap();
        let send = d.send_run.unwrap();
        let cp: String = s
            .conn()
            .query_row("SELECT checkpoint FROM run WHERE id=?1", [&send], |r| {
                r.get(0)
            })
            .unwrap();
        let cp: serde_json::Value = serde_json::from_str(&cp).unwrap();
        assert_eq!(cp["send"]["target"], "阿花|好可爱");
        assert_eq!(cp["send"]["text"], "谢谢呀");
        confirm(&s, "d2", Some("下周就出教程～")).unwrap();
        let ctx = reply_context(&s, "a1", "求教程").unwrap();
        assert_eq!(ctx.persona.rules, vec!["不露脸"]);
        assert_eq!(ctx.examples.len(), 2);
        assert!(
            ctx.examples
                .iter()
                .any(|e| e.final_text.as_deref() == Some("下周就出教程～"))
        );
        assert!(confirm(&s, "d1", None).is_err(), "already handled");
        // edited -> streak reset
        let streak: i64 = s
            .conn()
            .query_row("SELECT agree_streak FROM job WHERE id='j1'", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(streak, 0);
        // A draft from a run without a job uses the account's job for that skill.
        s.conn().execute("INSERT INTO run(id, account_id, phone_id, skill_id, skill_version, priority, status) VALUES ('r2', 'a1', 'B', 'xhs.reply_comments', 1, 20, 'done')", []).unwrap();
        draft(&s, "d3", "小李", "好看", "谢谢");
        s.conn()
            .execute("UPDATE commit_log SET run_id='r2' WHERE id='cd3'", [])
            .unwrap();
        assert!(confirm(&s, "d3", None).unwrap().send_run.is_some());
    }

    #[test]
    fn drop_with_reason_becomes_a_rule() {
        let s = setup();
        draft(&s, "d1", "路人", "多少钱", "私信你");
        drop_draft(&s, "d1", Some("不聊价格")).unwrap();
        let ctx = reply_context(&s, "a1", "这个多少钱").unwrap();
        assert_eq!(ctx.rules, vec!["不聊价格"]);
        assert_eq!(ctx.examples[0].drop_reason.as_deref(), Some("不聊价格"));
        let st: String = s
            .conn()
            .query_row("SELECT status FROM commit_log WHERE id='cd1'", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(st, "dropped");
    }

    #[test]
    fn thirty_agreeing_in_a_row_suggests_sampling() {
        let s = setup();
        let mut asked = None;
        for i in 0..PROMOTE_AFTER {
            draft(&s, &format!("d{i}"), "u", &format!("评论{i}"), "谢谢");
            asked = confirm(&s, &format!("d{i}"), None)
                .unwrap()
                .suggest_ask
                .or(asked);
        }
        let ask = asked.expect("suggest ask after 30");
        let (kind, payload): (String, String) = s
            .conn()
            .query_row("SELECT kind, payload FROM ask WHERE id=?1", [&ask], |r| {
                Ok((r.get(0)?, r.get(1)?))
            })
            .unwrap();
        assert_eq!(kind, "suggest");
        assert!(payload.contains("sample"));
        set_trust(&s, "j1", "sample").unwrap();
        assert!(set_trust(&s, "j1", "yolo").is_err());
    }

    #[test]
    fn related_lessons_are_found_by_search() {
        let s = setup();
        add(
            &s,
            "a1",
            "lesson",
            "you",
            "有人问孩子年龄时只说「上幼儿园啦」",
            json!({}),
        )
        .unwrap();
        add(
            &s,
            "a1",
            "pattern",
            "data",
            "周末发的笔记互动更高",
            json!({}),
        )
        .unwrap();
        let ctx = reply_context(&s, "a1", "孩子年龄多大了呀").unwrap();
        assert_eq!(ctx.memories[0], "有人问孩子年龄时只说「上幼儿园啦」");
        assert!(ctx.memories.len() == 2);
    }
}
