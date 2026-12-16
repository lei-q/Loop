//! 「这一步不对？」(DEV_DOC §5.4): the user flags a step in a run's trace. Each reason turns
//! into something that changes the next run:
//!
//! | reason | becomes |
//! |---|---|
//! | `wrong_place` 点错了位置 | a skill patch to review (selector at that step) |
//! | `misread` 理解错了内容 | a lesson for the account |
//! | `not_like_me` 回复不像这个人 | a lesson + the reply job drops back to 每条先给我看 |
//! | `should_not` 不该做这一步 | a rule for the account + trust drops back |

use crate::Store;
use crate::runlog::new_id;
use anyhow::{Context, Result, bail};
use rusqlite::{OptionalExtension, params};
use serde_json::json;

#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FlagResult {
    pub memory_id: Option<String>,
    pub patch_id: Option<String>,
    pub trust_lowered: bool,
}

pub fn flag_step(
    store: &Store,
    run_id: &str,
    seq: u32,
    reason: &str,
    note: &str,
) -> Result<FlagResult> {
    let (step_path, intent, action, step_reason): (String, String, String, String) = store
        .conn()
        .query_row(
            "SELECT step_path, intent, action, reason FROM run_step WHERE run_id=?1 AND seq=?2",
            params![run_id, seq],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .optional()?
        .with_context(|| format!("no step {seq} in run {run_id}"))?;
    let (account_id, skill_id, version, job_id): (Option<String>, String, u32, Option<String>) =
        store.conn().query_row(
            "SELECT account_id, skill_id, skill_version, job_id FROM run WHERE id=?1",
            params![run_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )?;
    let label = match reason {
        "wrong_place" => "点错了位置",
        "misread" => "理解错了内容",
        "not_like_me" => "回复不像这个人",
        "should_not" => "不该做这一步",
        other => bail!("unknown reason {other} (wrong_place | misread | not_like_me | should_not)"),
    };
    store.conn().execute(
        "UPDATE run_step SET flagged=?3 WHERE run_id=?1 AND seq=?2",
        params![
            run_id,
            seq,
            format!(
                "{label}{}",
                if note.is_empty() {
                    String::new()
                } else {
                    format!("：{note}")
                }
            )
        ],
    )?;
    let mut out = FlagResult {
        memory_id: None,
        patch_id: None,
        trust_lowered: false,
    };
    let what = if intent.is_empty() {
        step_reason.clone()
    } else {
        intent.clone()
    };
    match reason {
        "wrong_place" => {
            let id = new_id("sp");
            store.conn().execute(
                "INSERT OR IGNORE INTO skill(id, app, current) VALUES (?1, '', ?2)",
                params![skill_id, version],
            )?;
            store.conn().execute(
                "INSERT INTO skill_patch(id, skill_id, base_version, step_path, patch, evidence_run) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                params![id, skill_id, version, step_path, json!({ "flag": label, "note": note, "intent": intent, "action": action }).to_string(), run_id],
            )?;
            out.patch_id = Some(id);
        }
        _ => {
            let acc = account_id.context("this run has no account to remember it for")?;
            let (kind, text) = match reason {
                "should_not" => (
                    "rule",
                    if note.is_empty() {
                        format!("不要{what}")
                    } else {
                        note.to_string()
                    },
                ),
                _ => (
                    "lesson",
                    format!(
                        "{label}：{what}{}",
                        if note.is_empty() {
                            String::new()
                        } else {
                            format!("。{note}")
                        }
                    ),
                ),
            };
            out.memory_id = Some(crate::memory::add(
                store,
                &acc,
                kind,
                "you",
                &text,
                json!({ "run": run_id, "seq": seq, "step": step_path }),
            )?);
            if matches!(reason, "not_like_me" | "should_not") {
                let job = job_id.or_else(|| {
                    store
                        .conn()
                        .query_row(
                            "SELECT id FROM job WHERE account_id=?1 AND skill_id=?2",
                            params![acc, skill_id],
                            |r| r.get(0),
                        )
                        .ok()
                });
                if let Some(j) = job {
                    // 出错一次降一级 (sample → confirm, auto → sample).
                    let n = store.conn().execute(
                        "UPDATE job SET trust = CASE trust WHEN 'auto' THEN 'sample' ELSE 'confirm' END, agree_streak=0 WHERE id=?1 AND trust != 'confirm'",
                        params![j],
                    )?;
                    out.trust_lowered = n > 0;
                }
            }
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn setup() -> Store {
        let s = Store::memory().unwrap();
        s.conn()
            .execute_batch(
                "INSERT INTO persona(id, name) VALUES ('p', 'p');
                 INSERT INTO phone(id, name, region, endpoint) VALUES ('B', 'B', 'cn', 'adb:x');
                 INSERT INTO account(id, phone_id, persona_id, platform, handle) VALUES ('a1', 'B', 'p', 'xhs', '@a1');
                 INSERT INTO skill(id, app) VALUES ('xhs.reply_comments', 'x');
                 INSERT INTO job(id, account_id, skill_id, schedule, priority, trust) VALUES ('j', 'a1', 'xhs.reply_comments', 'every 2h', 20, 'auto');
                 INSERT INTO run(id, job_id, account_id, phone_id, skill_id, skill_version, priority, status) VALUES ('r', 'j', 'a1', 'B', 'xhs.reply_comments', 2, 20, 'done');
                 INSERT INTO run_step(run_id, seq, at, step_path, intent, method, result, reason) VALUES ('r', 1, 0, 'steps[4]', '回复「阿花」', 'ai', 'ok', 'reply：哈哈对呀');
                 INSERT INTO run_step(run_id, seq, at, step_path, intent, method, result, reason) VALUES ('r', 2, 0, 'steps[5]', '回复框右边的「发送」', 'auto', 'ok', 'submitted');",
            )
            .unwrap();
        s
    }

    #[test]
    fn not_like_me_teaches_and_lowers_trust() {
        let s = setup();
        let r = flag_step(&s, "r", 1, "not_like_me", "太油了，她说话很平实").unwrap();
        assert!(r.memory_id.is_some() && r.trust_lowered);
        let (kind, text): (String, String) = s
            .conn()
            .query_row("SELECT kind, text FROM memory", [], |r| {
                Ok((r.get(0)?, r.get(1)?))
            })
            .unwrap();
        assert_eq!(kind, "lesson");
        assert!(text.contains("太油了"));
        let trust: String = s
            .conn()
            .query_row("SELECT trust FROM job WHERE id='j'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(trust, "sample");
        let flagged: String = s
            .conn()
            .query_row("SELECT flagged FROM run_step WHERE seq=1", [], |r| r.get(0))
            .unwrap();
        assert!(flagged.starts_with("回复不像这个人"));
        // The lesson is now in the reply context.
        let ctx = crate::memory::reply_context(&s, "a1", "太油了吧").unwrap();
        assert!(ctx.memories.iter().any(|m| m.contains("太油了")));
    }

    #[test]
    fn wrong_place_becomes_a_patch_and_should_not_a_rule() {
        let s = setup();
        let r = flag_step(&s, "r", 2, "wrong_place", "点到了表情").unwrap();
        assert!(r.patch_id.is_some() && r.memory_id.is_none());
        let r = flag_step(&s, "r", 1, "should_not", "熟人的评论不用回").unwrap();
        let rule: String = s
            .conn()
            .query_row("SELECT text FROM memory WHERE kind='rule'", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(rule, "熟人的评论不用回");
        assert!(r.trust_lowered);
        assert!(flag_step(&s, "r", 9, "misread", "").is_err());
        assert!(flag_step(&s, "r", 1, "meh", "").is_err());
    }
}
