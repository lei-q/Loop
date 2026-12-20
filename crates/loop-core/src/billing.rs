//! 账单与用量: what the models cost, from the local `ledger` (one row per model call), and the
//! budgets that stop model calls when they are used up.
//!
//! Loop official credits (积分) live in fast-sso and are only read there; this is what this
//! computer spent, in ¥ at the prices set in 设置, whichever provider served it.

use crate::Store;
use crate::runlog::now_ms;
use anyhow::Result;
use rusqlite::{OptionalExtension, params};
use serde::{Deserialize, Serialize};

/// Budgets (¥). 0 = no limit.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Budget {
    /// Per calendar month, all accounts and 对话 together.
    #[serde(default)]
    pub monthly_cny: f64,
    /// Per account per day.
    #[serde(default)]
    pub account_daily_cny: f64,
    /// Warn when a day costs this many times the 7-day average (e.g. 1.5); 0 = never.
    #[serde(default)]
    pub alert_ratio: f64,
}

pub fn budget(store: &Store) -> Result<Budget> {
    let v: Option<String> = store
        .conn()
        .query_row("SELECT value FROM setting WHERE key='budget'", [], |r| {
            r.get(0)
        })
        .optional()?;
    Ok(v.and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or(Budget {
            monthly_cny: 0.0,
            account_daily_cny: 0.0,
            alert_ratio: 1.5,
        }))
}

pub fn set_budget(store: &Store, b: &Budget) -> Result<()> {
    anyhow::ensure!(
        b.monthly_cny >= 0.0 && b.account_daily_cny >= 0.0 && b.alert_ratio >= 0.0,
        "预算不能是负数"
    );
    store.conn().execute(
        "INSERT INTO setting(key, value) VALUES ('budget', ?1) ON CONFLICT(key) DO UPDATE SET value=?1",
        params![serde_json::to_string(b)?],
    )?;
    Ok(())
}

/// Start of the day / month (ms) for `now` in a fixed UTC offset (minutes; China = 480).
pub fn day_start(now: i64, offset_min: i64) -> i64 {
    let off = offset_min * 60_000;
    now - (now + off).rem_euclid(86_400_000)
}

pub fn month_start(now: i64, offset_min: i64) -> i64 {
    // Walk back day by day to the 1st (at most 30 steps; no calendar crate needed).
    let mut d = day_start(now, offset_min);
    loop {
        let local_day = civil_day(d + offset_min * 60_000);
        if local_day == 1 {
            return d;
        }
        d -= 86_400_000;
    }
}

/// Day of month (1..=31) of a UTC ms timestamp.
fn civil_day(ms: i64) -> u32 {
    let days = ms.div_euclid(86_400_000);
    // Howard Hinnant's civil_from_days.
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    (doy - (153 * mp + 2) / 5 + 1) as u32
}

/// Days in the month that starts at `start` (local midnight of the 1st).
fn month_days(start: i64, offset_min: i64) -> u32 {
    let mut n = 28;
    while civil_day(start + offset_min * 60_000 + n as i64 * 86_400_000) != 1 {
        n += 1;
    }
    n
}

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Row {
    pub key: String,
    pub label: String,
    pub calls: i64,
    pub tokens_in: i64,
    pub tokens_out: i64,
    pub cost_cny: f64,
    /// Model time, ms.
    pub ms: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Day {
    pub start: i64,
    pub cost_cny: f64,
    pub calls: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BillingView {
    /// Completed runs by workflow. Manual time saved is a user-provided estimate.
    pub completed: std::collections::BTreeMap<String, i64>,
    pub month_start: i64,
    pub month_days: u32,
    pub month: Row,
    pub today: Row,
    pub last_month: Row,
    /// This month's cost at the current pace, to the end of the month.
    pub projected_cny: f64,
    /// By what the model was for (看屏幕, 回评论, 写文案, 对话…).
    pub by_cap: Vec<Row>,
    pub by_account: Vec<Row>,
    pub by_model: Vec<Row>,
    /// The last 30 days, oldest first.
    pub daily: Vec<Day>,
    pub budget: Budget,
    /// Today vs the 7 days before (×), when it crosses `budget.alert_ratio`.
    pub anomaly: Option<f64>,
    /// Accounts at or over their daily cap today.
    pub capped_accounts: Vec<String>,
}

/// What a model capability is for, in the user's words.
pub fn cap_label(cap: &str) -> &'static str {
    match cap {
        "phone" => "手机操作",
        "locate" => "看懂屏幕 · 找按钮、App 改版后自动适应",
        "triage" => "看懂屏幕 · 弹窗、走错页时自己恢复",
        "extract" => "读出内容",
        "reply" => "写回复 · 回评论",
        "caption" => "写文案 · 发布",
        "classify_sensitive" => "判断敏感评论",
        "summary" => "每日总结",
        "chat" => "对话",
        "explore" => "探索新流程",
        "errand" => "在手机上办交代的事",
        "errand_skill" => "把做法存成流程",
        "evolution_research" => "失败研究",
        _ => "其他",
    }
}

fn sum(store: &Store, since: i64, until: i64) -> Result<Row> {
    Ok(store.conn().query_row(
        "SELECT count(*), coalesce(sum(tokens_in),0), coalesce(sum(tokens_out),0), coalesce(sum(cost_cny),0), coalesce(sum(ms),0)
         FROM ledger WHERE at >= ?1 AND at < ?2",
        params![since, until],
        |r| Ok(Row { key: String::new(), label: String::new(), calls: r.get(0)?, tokens_in: r.get(1)?, tokens_out: r.get(2)?, cost_cny: r.get(3)?, ms: r.get(4)? }),
    )?)
}

fn grouped(store: &Store, col: &str, since: i64) -> Result<Vec<Row>> {
    let c = store.conn();
    let mut st = c.prepare(&format!(
        "SELECT coalesce({col}, ''), count(*), coalesce(sum(tokens_in),0), coalesce(sum(tokens_out),0), coalesce(sum(cost_cny),0), coalesce(sum(ms),0)
         FROM ledger WHERE at >= ?1 GROUP BY 1 ORDER BY 5 DESC, 2 DESC"
    ))?;
    let rows = st.query_map(params![since], |r| {
        Ok(Row {
            key: r.get(0)?,
            label: String::new(),
            calls: r.get(1)?,
            tokens_in: r.get(2)?,
            tokens_out: r.get(3)?,
            cost_cny: r.get(4)?,
            ms: r.get(5)?,
        })
    })?;
    Ok(rows.collect::<Result<_, _>>()?)
}

/// Spend of one account today (for its daily cap).
pub fn account_today(store: &Store, account_id: &str, offset_min: i64) -> Result<f64> {
    let since = day_start(now_ms(), offset_min);
    Ok(store.conn().query_row(
        "SELECT coalesce(sum(cost_cny),0) FROM ledger WHERE account_id=?1 AND at >= ?2",
        params![account_id, since],
        |r| r.get(0),
    )?)
}

pub fn view(store: &Store, offset_min: i64) -> Result<BillingView> {
    let now = now_ms();
    let ms = month_start(now, offset_min);
    let days = month_days(ms, offset_min);
    let today0 = day_start(now, offset_min);
    let last_ms = month_start(ms - 1, offset_min);
    let month = sum(store, ms, i64::MAX)?;
    let elapsed_days = ((now - ms) as f64 / 86_400_000.0).max(0.5);
    let mut by_cap = grouped(store, "cap", ms)?;
    for r in &mut by_cap {
        r.label = cap_label(&r.key).to_string();
    }
    let handles: std::collections::HashMap<String, String> = crate::view::accounts(store)?
        .into_iter()
        .map(|a| (a.id, a.handle))
        .collect();
    let mut by_account = grouped(store, "account_id", ms)?;
    for r in &mut by_account {
        r.label = if r.key.is_empty() {
            "对话和其他（不属于某个号）".into()
        } else {
            handles
                .get(&r.key)
                .cloned()
                .unwrap_or_else(|| "已移除的号".into())
        };
    }
    let mut by_model = grouped(store, "model", ms)?;
    for r in &mut by_model {
        r.label = r.key.clone();
    }
    let mut daily = vec![];
    for i in (0..30).rev() {
        let start = today0 - i * 86_400_000;
        let r = sum(store, start, start + 86_400_000)?;
        daily.push(Day {
            start,
            cost_cny: r.cost_cny,
            calls: r.calls,
        });
    }
    let budget = budget(store)?;
    let before: f64 = daily[22..29].iter().map(|d| d.cost_cny).sum::<f64>() / 7.0;
    let today_cost = daily[29].cost_cny;
    let anomaly =
        (budget.alert_ratio > 0.0 && before > 0.0 && today_cost > before * budget.alert_ratio)
            .then(|| (today_cost / before * 10.0).round() / 10.0);
    let capped_accounts = if budget.account_daily_cny > 0.0 {
        handles
            .iter()
            .filter(|(id, _)| {
                account_today(store, id, offset_min)
                    .map(|c| c >= budget.account_daily_cny)
                    .unwrap_or(false)
            })
            .map(|(_, h)| h.clone())
            .collect()
    } else {
        vec![]
    };
    let completed = {
        let c = store.conn();
        let mut stmt = c.prepare(
            "SELECT skill_id, count(*) FROM run WHERE status='done' AND ended_at BETWEEN ?1 AND ?2 GROUP BY skill_id",
        )?;
        stmt.query_map(params![ms, now], |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect::<Result<_, _>>()?
    };
    Ok(BillingView {
        completed,
        month_start: ms,
        month_days: days,
        projected_cny: month.cost_cny / elapsed_days * days as f64,
        today: sum(store, today0, i64::MAX)?,
        last_month: sum(store, last_ms, ms)?,
        month,
        by_cap,
        by_account,
        by_model,
        daily,
        budget,
        anomaly,
        capped_accounts,
    })
}

/// Before a model call: `Err` with what to tell the user when a budget is used up.
pub fn check(store: &Store, account_id: Option<&str>, offset_min: i64) -> Result<()> {
    let b = budget(store)?;
    if b.monthly_cny > 0.0 {
        let spent = sum(store, month_start(now_ms(), offset_min), i64::MAX)?.cost_cny;
        anyhow::ensure!(
            spent < b.monthly_cny,
            "本月模型预算 ¥{:.2} 已用完（已花 ¥{spent:.2}）：不用模型的步骤照常做；要继续，在「账单与用量」里调高预算",
            b.monthly_cny
        );
    }
    if let (Some(acc), true) = (account_id, b.account_daily_cny > 0.0) {
        let spent = account_today(store, acc, offset_min)?;
        anyhow::ensure!(
            spent < b.account_daily_cny,
            "这个号今天的模型预算 ¥{:.2} 已用完：明天自动恢复，或在「账单与用量」里调高",
            b.account_daily_cny
        );
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::runlog::record_call;

    #[test]
    fn calendar() {
        // 2026-11-20 08:30 in China = 2026-11-20T00:30Z.
        let t = 1_795_134_600_000; // 2026-11-20T00:30:00Z
        assert_eq!(civil_day(t + 480 * 60_000), 20);
        let d = day_start(t, 480);
        assert_eq!((t - d) / 60_000, 30 + 8 * 60, "local midnight");
        let m = month_start(t, 480);
        assert_eq!(civil_day(m + 480 * 60_000), 1);
        assert_eq!((d - m) / 86_400_000, 19);
        assert_eq!(month_days(m, 480), 30);
        assert_eq!(month_days(month_start(m - 1, 480), 480), 31, "October");
    }

    #[test]
    fn view_and_budget() {
        let s = Store::memory().unwrap();
        s.conn()
            .execute_batch(
                "INSERT INTO persona(id, name) VALUES ('p', 'p');
                 INSERT INTO phone(id, name, region, endpoint) VALUES ('B', 'B', 'cn', 'adb:x');
                 INSERT INTO account(id, phone_id, persona_id, platform, handle) VALUES ('a1', 'B', 'p', 'xhs', '@树语');",
            )
            .unwrap();
        record_call(
            &s,
            Some("a1"),
            Some("r1"),
            Some(1),
            "locate",
            "qwen-vl",
            None,
            0.02,
            1500,
        )
        .unwrap();
        record_call(
            &s,
            Some("a1"),
            Some("r1"),
            Some(2),
            "reply",
            "deepseek",
            None,
            0.01,
            800,
        )
        .unwrap();
        record_call(&s, None, None, None, "chat", "claude", None, 0.30, 9000).unwrap();
        s.conn().execute(
            "INSERT INTO run(id,account_id,phone_id,skill_id,skill_version,priority,status,ended_at)
             VALUES ('ok','a1','B','xhs.read_stats',1,1,'done',?1),
                    ('fail','a1','B','xhs.read_stats',1,1,'failed',?1)",
            params![now_ms()],
        ).unwrap();
        let v = view(&s, 480).unwrap();
        assert_eq!(v.completed.get("xhs.read_stats"), Some(&1));
        assert!((v.month.cost_cny - 0.33).abs() < 1e-9 && v.month.calls == 3);
        assert_eq!(v.by_cap[0].key, "chat");
        assert_eq!(v.by_cap[0].label, "对话");
        assert_eq!(
            v.by_account.iter().find(|r| r.key == "a1").unwrap().label,
            "@树语"
        );
        assert_eq!(
            v.by_account
                .iter()
                .find(|r| r.key.is_empty())
                .unwrap()
                .calls,
            1
        );
        assert_eq!(v.daily.len(), 30);
        assert!((v.daily[29].cost_cny - 0.33).abs() < 1e-9);
        assert!(check(&s, Some("a1"), 480).is_ok(), "no budget = no limit");
        set_budget(
            &s,
            &Budget {
                monthly_cny: 1.0,
                account_daily_cny: 0.03,
                alert_ratio: 1.5,
            },
        )
        .unwrap();
        assert!(check(&s, None, 480).is_ok());
        assert!(
            check(&s, Some("a1"), 480)
                .unwrap_err()
                .to_string()
                .contains("今天的模型预算")
        );
        assert_eq!(view(&s, 480).unwrap().capped_accounts, vec!["@树语"]);
        set_budget(
            &s,
            &Budget {
                monthly_cny: 0.3,
                account_daily_cny: 0.0,
                alert_ratio: 0.0,
            },
        )
        .unwrap();
        assert!(
            check(&s, None, 480)
                .unwrap_err()
                .to_string()
                .contains("本月模型预算")
        );
        assert!(
            set_budget(
                &s,
                &Budget {
                    monthly_cny: -1.0,
                    ..Default::default()
                }
            )
            .is_err()
        );
    }
}
