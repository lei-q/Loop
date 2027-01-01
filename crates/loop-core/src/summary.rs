//! 每天早上一句话 (MVP «Loop»): built from facts in the store, not invented by a model, e.g.
//! 「3 个号，2 个照常。@树语 互动增长较快，建议关注评论。2 件事需要你，其余夜里都处理好了。」
//! A model can later rephrase it (cap `summary`), but the numbers always come from here.

use crate::Store;
use crate::runlog::now_ms;
use anyhow::Result;
use rusqlite::params;
use serde::Serialize;

#[derive(Debug, Clone, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DayFacts {
    pub accounts: i64,
    pub normal: i64,
    pub hot: Vec<String>,
    pub bad: Vec<String>,
    pub asks_open: i64,
    pub drafts_pending: i64,
    pub replies_sent: i64,
    pub posts_published: i64,
    pub runs_done: i64,
    pub runs_failed: i64,
    pub followers_delta: i64,
    pub cost_cny: f64,
}

/// Rolling seven days, queried only when the user opens the review.
/// Requests count runs with evidence of a prompt, not claimed hours saved.
pub fn weekly_review(store: &Store) -> Result<serde_json::Value> {
    let since = now_ms() - 7 * 24 * 3_600_000;
    let c = store.conn();
    let (completed, prompted, failures): (i64, i64, i64) = c.query_row(
        "WITH asked AS (SELECT DISTINCT run_id FROM ask WHERE run_id IS NOT NULL)
         SELECT count(*) FILTER(WHERE r.status='done'),
           count(*) FILTER(WHERE r.status='done' AND a.run_id IS NOT NULL),
           count(*) FILTER(WHERE r.status='failed')
         FROM run r LEFT JOIN asked a ON r.id=a.run_id WHERE r.ended_at>=?1",
        [since],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    )?;
    let cost: f64 = c.query_row(
        "SELECT coalesce(sum(cost_cny),0) FROM ledger WHERE at>=?1",
        [since],
        |r| r.get(0),
    )?;
    let replies: i64 = c.query_row(
        "SELECT count(*) FROM commit_log WHERE kind='reply' AND status='done' AND at>=?1",
        [since],
        |r| r.get(0),
    )?;
    let mut repeated = c.prepare(
        "SELECT r.account_id,a.handle,r.skill_id,count(*) FROM run r
         LEFT JOIN account a ON r.account_id=a.id WHERE r.status='failed' AND r.ended_at>=?1
         GROUP BY r.account_id,a.handle,r.skill_id HAVING count(*)>=2 ORDER BY count(*) DESC LIMIT 5")?;
    let repeated = repeated
        .query_map([since], |r| {
            Ok(serde_json::json!({
                "accountId":r.get::<_,Option<String>>(0)?, "handle":r.get::<_,Option<String>>(1)?,
                "skill":r.get::<_,String>(2)?, "count":r.get::<_,i64>(3)?
            }))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(
        serde_json::json!({"since":since, "completed":completed, "prompted":prompted, "failures":failures,
        "replies":replies, "cost":cost,"repeated":repeated}),
    )
}

/// Facts for the last `hours` hours.
pub fn facts(store: &Store, hours: i64) -> Result<DayFacts> {
    let since = now_ms() - hours * 3_600_000;
    let c = store.conn();
    let one =
        |sql: &str| -> rusqlite::Result<i64> { c.query_row(sql, params![since], |r| r.get(0)) };
    let names = |sql: &str| -> rusqlite::Result<Vec<String>> {
        let mut st = c.prepare(sql)?;
        st.query_map([], |r| r.get(0))?.collect()
    };
    let mut f = DayFacts {
        accounts: c.query_row(
            "SELECT count(*) FROM account WHERE removed_at IS NULL",
            [],
            |r| r.get(0),
        )?,
        normal: c.query_row(
            "SELECT count(*) FROM account WHERE status IN ('ok','new') AND removed_at IS NULL",
            [],
            |r| r.get(0),
        )?,
        hot: names(
            "SELECT handle FROM account WHERE status='hot' AND removed_at IS NULL ORDER BY handle",
        )?,
        bad: names(
            "SELECT handle FROM account WHERE status IN ('bad','paused') AND removed_at IS NULL ORDER BY handle",
        )?,
        asks_open: c.query_row("SELECT count(*) FROM ask WHERE status='open'", [], |r| {
            r.get(0)
        })?,
        drafts_pending: c.query_row(
            "SELECT count(*) FROM draft WHERE status='pending'",
            [],
            |r| r.get(0),
        )?,
        replies_sent: one(
            "SELECT count(*) FROM commit_log WHERE kind='reply' AND status='done' AND at >= ?1",
        )?,
        posts_published: one(
            "SELECT count(*) FROM content WHERE status='published' AND published_at >= ?1",
        )?,
        runs_done: one("SELECT count(*) FROM run WHERE status='done' AND ended_at >= ?1")?,
        // A phone errand can need a bounded retry after an uncertain action.
        // Keep the failed attempt in the run log for review, while excluding
        // it from today's unresolved failure count once the same errand later
        // reaches a verified successful run.
        runs_failed: c.query_row(
            "SELECT count(*) FROM run r
             WHERE r.status='failed' AND r.ended_at >= ?1
               AND NOT EXISTS (
                 SELECT 1 FROM run newer
                 LEFT JOIN errand newer_task ON newer_task.run_id = newer.id
                 LEFT JOIN errand failed_task ON failed_task.run_id = r.id
                    OR (failed_task.phone_id = r.phone_id
                        AND failed_task.created_at <= r.ended_at
                        AND failed_task.ended_at >= r.ended_at)
                 WHERE newer.status='done'
                   AND newer.ended_at > r.ended_at
                   AND newer.ended_at <= r.ended_at + 1800000
                   AND newer.phone_id = r.phone_id
                   AND (
                     (json_valid(r.params)
                      AND json_valid(newer.params)
                      AND json_extract(r.params, '$.errandId') IS NOT NULL
                      AND json_extract(newer.params, '$.errandId') = json_extract(r.params, '$.errandId'))
                     OR (
                       coalesce(nullif(r.origin_thread,''),nullif(r.thread_id,''),failed_task.thread_id) IS NOT NULL
                       AND coalesce(nullif(newer.origin_thread,''),nullif(newer.thread_id,''),newer_task.thread_id) = coalesce(nullif(r.origin_thread,''),nullif(r.thread_id,''),failed_task.thread_id)
                       AND (r.error LIKE '%结果未知%' OR r.error LIKE '%结果未确认%' OR r.error LIKE '%未核实%'
                            OR r.error LIKE '%核验未通过%' OR r.error LIKE '%换一种方法%')
                     )
                   )
               )",
            params![since],
            |r| r.get(0),
        )?,
        cost_cny: c.query_row(
            "SELECT coalesce(sum(cost_cny),0) FROM ledger WHERE at >= ?1",
            params![since],
            |r| r.get(0),
        )?,
        ..Default::default()
    };
    // Net follower change: latest snapshot vs. the latest one before the window, per account.
    let mut st = c.prepare(
        "SELECT
           (SELECT followers FROM snapshot s WHERE s.account_id=a.id AND followers IS NOT NULL ORDER BY at DESC LIMIT 1),
           (SELECT followers FROM snapshot s WHERE s.account_id=a.id AND followers IS NOT NULL AND at < ?1 ORDER BY at DESC LIMIT 1)
         FROM account a WHERE a.removed_at IS NULL",
    )?;
    for row in st.query_map(params![since], |r| {
        Ok((r.get::<_, Option<i64>>(0)?, r.get::<_, Option<i64>>(1)?))
    })? {
        if let (Some(now), Some(before)) = row? {
            f.followers_delta += now - before;
        }
    }
    Ok(f)
}

/// The one sentence, in UI_SPEC voice: numbers first, short, nothing to do → say so.
pub fn one_line(f: &DayFacts) -> String {
    let mut parts = vec![];
    if f.accounts == 0 {
        return "还没有账号。添加一部手机、登录一个号，Loop 就开始干活。".into();
    }
    parts.push(format!("{} 个号，{} 个照常。", f.accounts, f.normal));
    for h in &f.hot {
        parts.push(format!("{h} 互动增长较快，建议关注评论。"));
    }
    if !f.bad.is_empty() {
        parts.push(format!("{} 需要看一下。", f.bad.join("、")));
    }
    let need = f.asks_open + f.drafts_pending;
    let mut done = vec![];
    if f.replies_sent > 0 {
        done.push(format!("回了 {} 条评论", f.replies_sent));
    }
    if f.posts_published > 0 {
        done.push(format!(
            "提交了 {} 篇，公开状态请看工作记录",
            f.posts_published
        ));
    }
    if f.followers_delta != 0 {
        let sign = if f.followers_delta > 0 { "+" } else { "−" };
        done.push(format!("粉丝 {sign}{}", f.followers_delta.abs()));
    }
    if need > 0 {
        parts.push(format!("{need} 件事需要你，"));
        parts.push(if done.is_empty() {
            "其余都处理好了。".into()
        } else {
            format!("其余都处理好了：{}。", done.join("，"))
        });
    } else {
        parts.push(if done.is_empty() {
            "都处理好了。".into()
        } else {
            format!("都处理好了：{}。", done.join("，"))
        });
    }
    parts.concat()
}

#[cfg(test)]
mod tests {
    #[test]
    fn weekly_review_empty_store() {
        let store = crate::Store::memory().unwrap();
        let review = super::weekly_review(&store).unwrap();
        assert_eq!(review["completed"], 0);
        assert_eq!(review["cost"], 0.0);
        assert_eq!(review["repeated"], serde_json::json!([]));
    }
    use super::*;

    #[test]
    fn review_counts_attempts_and_distinct_prompted_runs() {
        let s = Store::memory().unwrap();
        s.conn().execute_batch(
            "INSERT INTO persona(id,name,voice,rules) VALUES ('p','P','v','[]');
             INSERT INTO phone(id,name,region,endpoint) VALUES ('B','B','cn','adb:x');
             INSERT INTO account(id,phone_id,persona_id,platform,handle) VALUES ('a','B','p','xhs','@A');
             INSERT INTO run(id,account_id,phone_id,skill_id,skill_version,priority,status,ended_at)
                SELECT value,'a','B','xhs.reply_comments',1,20,
                    CASE WHEN value IN ('f','g') THEN 'failed' ELSE 'done' END,
                    CASE WHEN value='old' THEN 1 ELSE unixepoch('subsec')*1000 END
                FROM json_each('[\"r\",\"s\",\"f\",\"g\",\"old\"]');
             INSERT INTO ask(id,kind,run_id,title) VALUES ('1','login','r',''),('2','verify','r','');
             INSERT INTO ledger(cap,model,cost_cny) VALUES ('reply','m',1.25);
             INSERT INTO commit_log(id,account_id,kind,decision,status) VALUES
                ('sent','a','reply','allowed','done'),('unknown','a','reply','allowed','pending');"
        ).unwrap();
        let week = weekly_review(&s).unwrap();
        assert_eq!(week["completed"], 2);
        assert_eq!(week["prompted"], 1);
        assert_eq!(week["failures"], 2);
        assert_eq!(week["repeated"][0]["count"], 2);
        assert_eq!(week["replies"], 1);
        assert_eq!(week["cost"], 1.25);
    }

    #[test]
    fn sentence_reads_like_the_spec() {
        let f = DayFacts {
            accounts: 16,
            normal: 10,
            hot: vec!["@小鹿的厨房".into()],
            asks_open: 3,
            drafts_pending: 2,
            replies_sent: 41,
            ..Default::default()
        };
        assert_eq!(
            one_line(&f),
            "16 个号，10 个照常。@小鹿的厨房 互动增长较快，建议关注评论。5 件事需要你，其余都处理好了：回了 41 条评论。"
        );
        let calm = DayFacts {
            accounts: 3,
            normal: 3,
            followers_delta: -2,
            ..Default::default()
        };
        assert_eq!(one_line(&calm), "3 个号，3 个照常。都处理好了：粉丝 −2。");
        assert!(one_line(&DayFacts::default()).starts_with("还没有账号"));
    }

    #[test]
    fn facts_from_store() {
        let s = Store::memory().unwrap();
        s.conn()
            .execute_batch(&format!(
                "INSERT INTO persona(id, name) VALUES ('p', 'p');
                 INSERT INTO phone(id, name, region, endpoint) VALUES ('B', 'B', 'cn', 'adb:x');
                 INSERT INTO account(id, phone_id, persona_id, platform, handle, status) VALUES ('a1', 'B', 'p', 'xhs', '@a1', 'hot');
                 INSERT INTO account(id, phone_id, persona_id, platform, handle, status) VALUES ('a2', 'B', 'p', 'xhs', '@a2', 'ok');
                 INSERT INTO snapshot(account_id, at, followers) VALUES ('a1', {old}, 100), ('a1', {new}, 112);
                 INSERT INTO ask(id, kind, title) VALUES ('k', 'verify', 'x');
                 INSERT INTO commit_log(id, account_id, kind, decision, status, at) VALUES ('c1', 'a1', 'reply', 'allowed', 'done', {new});",
                old = now_ms() - 30 * 3_600_000,
                new = now_ms() - 1000
            ))
            .unwrap();
        let f = facts(&s, 24).unwrap();
        assert_eq!(
            (
                f.accounts,
                f.normal,
                f.asks_open,
                f.replies_sent,
                f.followers_delta
            ),
            (2, 1, 1, 1, 12)
        );
        assert_eq!(f.hot, vec!["@a1"]);
        assert_eq!(
            one_line(&f),
            "2 个号，1 个照常。@a1 互动增长较快，建议关注评论。1 件事需要你，其余都处理好了：回了 1 条评论，粉丝 +12。"
        );
    }

    #[test]
    fn recovered_errand_attempt_is_kept_out_of_unresolved_failures() {
        let s = Store::memory().unwrap();
        let now = now_ms();
        s.conn()
            .execute_batch(&format!(
                "INSERT INTO phone(id, name, region, endpoint) VALUES ('p', '手机', 'cn', 'adb:test');
                 INSERT INTO run(id, phone_id, skill_id, skill_version, priority, status, started_at, ended_at, params)
                   VALUES ('failed-retry', 'p', 'errand', 0, 0, 'failed', {old}, {old}, '{{\"errandId\":\"e1\"}}');
                 INSERT INTO run(id, phone_id, skill_id, skill_version, priority, status, started_at, ended_at, params)
                   VALUES ('done-retry', 'p', 'errand', 0, 0, 'done', {new}, {new}, '{{\"errandId\":\"e1\"}}');
                 INSERT INTO run(id, phone_id, skill_id, skill_version, priority, status, started_at, ended_at, params)
                   VALUES ('failed-open', 'p', 'errand', 0, 0, 'failed', {old}, {old}, '{{\"errandId\":\"e2\"}}');",
                old = now - 2_000,
                new = now - 1_000,
            ))
            .unwrap();
        s.conn()
            .execute(
                "INSERT INTO run(id, phone_id, skill_id, skill_version, priority, status, started_at, ended_at, params) VALUES ('failed-legacy', 'p', 'errand', 0, 0, 'failed', ?1, ?1, '')",
                [now - 500],
            )
            .unwrap();
        let f = facts(&s, 24).unwrap();
        assert_eq!(f.runs_done, 1);
        assert_eq!(
            f.runs_failed, 2,
            "已恢复尝试保留在审计中，但不计为未解决失败"
        );
    }
}
