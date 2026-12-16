//! Stability report against the MVP acceptance (MVP.md §5):
//! success ≥ 95 %, vision < 15 % of steps, ≤ ¥0.8 per account per day.

use crate::Store;
use crate::runlog::now_ms;
use anyhow::Result;
use rusqlite::params;
use serde::Serialize;

#[derive(Debug, Clone, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SkillHealth {
    pub skill_id: String,
    pub runs: i64,
    pub done: i64,
    pub failed: i64,
    pub waiting: i64,
    pub success_rate: Option<f64>,
    pub steps: i64,
    pub vision_steps: i64,
    pub vision_share: Option<f64>,
    pub avg_seconds: Option<f64>,
    pub top_errors: Vec<(String, i64)>,
}

#[derive(Debug, Clone, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    pub since: i64,
    pub days: f64,
    pub skills: Vec<SkillHealth>,
    pub success_rate: Option<f64>,
    pub vision_share: Option<f64>,
    pub cost_cny: f64,
    pub accounts: i64,
    pub cost_per_account_day: Option<f64>,
    pub asks: i64,
    pub verdict: Vec<(String, bool)>,
}

/// `waiting` runs (stopped for a human) are not failures: the skill did the right thing.
pub fn report(store: &Store, days: f64) -> Result<Report> {
    let since = now_ms() - (days * 86_400_000.0) as i64;
    let c = store.conn();
    let ids: Vec<String> = {
        let mut st = c.prepare("SELECT DISTINCT skill_id FROM run WHERE coalesce(started_at, planned_at) >= ?1 AND skill_id != 'explore' ORDER BY skill_id")?;
        st.query_map(params![since], |r| r.get(0))?
            .collect::<Result<_, _>>()?
    };
    let mut skills = vec![];
    for id in ids {
        let (runs, done, failed, waiting, avg): (i64, i64, i64, i64, Option<f64>) = c.query_row(
            "SELECT count(*), sum(status='done'), sum(status='failed'), sum(status='waiting'),
                    avg(CASE WHEN ended_at IS NOT NULL AND started_at IS NOT NULL THEN (ended_at - started_at) / 1000.0 END)
             FROM run WHERE skill_id=?1 AND started_at >= ?2 AND status IN ('done','failed','waiting')",
            params![id, since],
            |r| Ok((r.get(0)?, r.get::<_, Option<i64>>(1)?.unwrap_or(0), r.get::<_, Option<i64>>(2)?.unwrap_or(0), r.get::<_, Option<i64>>(3)?.unwrap_or(0), r.get(4)?)),
        )?;
        let (steps, vision): (i64, i64) = c.query_row(
            "SELECT count(*), sum(s.method='vision') FROM run_step s JOIN run r ON r.id = s.run_id WHERE r.skill_id=?1 AND r.started_at >= ?2",
            params![id, since],
            |r| Ok((r.get(0)?, r.get::<_, Option<i64>>(1)?.unwrap_or(0))),
        )?;
        let mut st = c.prepare(
            "SELECT substr(coalesce(error,''), 1, 60) e, count(*) n FROM run WHERE skill_id=?1 AND started_at >= ?2 AND status='failed' GROUP BY e ORDER BY n DESC LIMIT 3",
        )?;
        let top_errors = st
            .query_map(params![id, since], |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect::<Result<_, _>>()?;
        let judged = done + failed;
        skills.push(SkillHealth {
            skill_id: id,
            runs,
            done,
            failed,
            waiting,
            success_rate: (judged > 0).then(|| done as f64 / judged as f64),
            steps,
            vision_steps: vision,
            vision_share: (steps > 0).then(|| vision as f64 / steps as f64),
            avg_seconds: avg,
            top_errors,
        });
    }
    let done: i64 = skills.iter().map(|s| s.done).sum();
    let failed: i64 = skills.iter().map(|s| s.failed).sum();
    let steps: i64 = skills.iter().map(|s| s.steps).sum();
    let vision: i64 = skills.iter().map(|s| s.vision_steps).sum();
    let cost: f64 = c.query_row(
        "SELECT coalesce(sum(cost_cny), 0) FROM ledger WHERE at >= ?1",
        params![since],
        |r| r.get(0),
    )?;
    let accounts: i64 = c.query_row(
        "SELECT count(*) FROM account WHERE removed_at IS NULL",
        [],
        |r| r.get(0),
    )?;
    let asks: i64 = c.query_row(
        "SELECT count(*) FROM ask WHERE created_at >= ?1",
        params![since],
        |r| r.get(0),
    )?;
    let success = (done + failed > 0).then(|| done as f64 / (done + failed) as f64);
    let vshare = (steps > 0).then(|| vision as f64 / steps as f64);
    let per = (accounts > 0 && days > 0.0).then(|| cost / accounts as f64 / days);
    let verdict = vec![
        (
            "技能成功率 ≥ 95%".to_string(),
            success.is_some_and(|s| s >= 0.95),
        ),
        (
            "看屏幕 < 15% 的步骤".to_string(),
            vshare.is_none_or(|v| v < 0.15),
        ),
        (
            "每号每天模型费 ≤ ¥0.8".to_string(),
            per.is_none_or(|p| p <= 0.8),
        ),
    ];
    Ok(Report {
        since,
        days,
        skills,
        success_rate: success,
        vision_share: vshare,
        cost_cny: cost,
        accounts,
        cost_per_account_day: per,
        asks,
        verdict,
    })
}

pub fn to_text(r: &Report) -> String {
    let pct = |v: Option<f64>| {
        v.map(|x| format!("{:.1}%", x * 100.0))
            .unwrap_or_else(|| "—".into())
    };
    let mut out = format!(
        "近 {:.1} 天 · {} 个号 · 需要你 {} 次\n",
        r.days, r.accounts, r.asks
    );
    out += &format!(
        "{:<20} {:>5} {:>5} {:>5} {:>5} {:>8} {:>8} {:>7}\n",
        "技能", "次数", "成功", "失败", "等你", "成功率", "看屏幕", "平均秒"
    );
    for s in &r.skills {
        out += &format!(
            "{:<20} {:>5} {:>5} {:>5} {:>5} {:>8} {:>8} {:>7}\n",
            s.skill_id,
            s.runs,
            s.done,
            s.failed,
            s.waiting,
            pct(s.success_rate),
            pct(s.vision_share),
            s.avg_seconds
                .map(|a| format!("{a:.0}"))
                .unwrap_or_else(|| "—".into())
        );
        for (e, n) in &s.top_errors {
            out += &format!("    失败 ×{n}: {e}\n");
        }
    }
    out += &format!(
        "合计：成功率 {}，看屏幕 {}，模型费 ¥{:.4}（每号每天 {}）\n",
        pct(r.success_rate),
        pct(r.vision_share),
        r.cost_cny,
        r.cost_per_account_day
            .map(|p| format!("¥{p:.3}"))
            .unwrap_or_else(|| "—".into())
    );
    for (k, ok) in &r.verdict {
        out += &format!("{} {k}\n", if *ok { "✅" } else { "❌" });
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn report_counts_waiting_as_not_failed() {
        let s = Store::memory().unwrap();
        let t = now_ms() - 1000;
        s.conn()
            .execute_batch(&format!(
                "INSERT INTO persona(id, name) VALUES ('p', 'p');
                 INSERT INTO phone(id, name, region, endpoint) VALUES ('B', 'B', 'cn', 'adb:x');
                 INSERT INTO account(id, phone_id, persona_id, platform, handle) VALUES ('a', 'B', 'p', 'xhs', '@a');
                 INSERT INTO run(id, phone_id, account_id, skill_id, skill_version, priority, status, started_at, ended_at) VALUES
                   ('r1','B','a','xhs.read_stats',1,30,'done',{t},{t}+60000), ('r2','B','a','xhs.read_stats',1,30,'done',{t},{t}+30000),
                   ('r3','B','a','xhs.read_stats',1,30,'failed',{t},{t}), ('r4','B','a','xhs.read_stats',1,30,'waiting',{t},{t});
                 UPDATE run SET error='找不到 粉丝' WHERE id='r3';
                 INSERT INTO run_step(run_id, seq, at, step_path, method, result) VALUES ('r1',1,{t},'s','auto','ok'),('r1',2,{t},'s','vision','ok'),('r2',1,{t},'s','auto','ok'),('r2',2,{t},'s','auto','ok');
                 INSERT INTO ledger(account_id, cap, model, cost_cny, at) VALUES ('a', 'locate', 'm', 0.3, {t});"
            ))
            .unwrap();
        let r = report(&s, 1.0).unwrap();
        let rs = &r.skills[0];
        assert_eq!((rs.runs, rs.done, rs.failed, rs.waiting), (4, 2, 1, 1));
        assert!((rs.success_rate.unwrap() - 2.0 / 3.0).abs() < 1e-9);
        assert!((rs.vision_share.unwrap() - 0.25).abs() < 1e-9);
        assert_eq!(rs.avg_seconds.map(|a| a.round()), Some(23.0)); // (60 + 30 + 0 + 0) / 4
        assert_eq!(rs.top_errors[0].0, "找不到 粉丝");
        assert!((r.cost_per_account_day.unwrap() - 0.3).abs() < 1e-9);
        assert_eq!(
            r.verdict.iter().filter(|(_, ok)| *ok).count(),
            1,
            "only cost passes"
        );
        assert!(to_text(&r).contains("❌ 技能成功率"));
    }
}
