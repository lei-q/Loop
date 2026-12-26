//! 空闲学习（P1）：宿主在手机空闲时向引擎要复验队列，以只读方式跑流程复验，结果记入「今天学了什么」。
//!
//! 这一层只放可单元测试的规则：设置的读法、每日预算、复验记录、分区清单
//! （`phone-engine/<scope>/scope.json`）。设备与引擎的实际调度在宿主里接上。

use crate::Store;
use crate::settings::Settings;
use anyhow::{Context, Result};
use rusqlite::params;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};

/// 设置键（`settings.extra.idleLearning`）。
pub const SETTING_KEY: &str = "idleLearning";
/// 分区清单文件名：记录 `phone-engine/<scope>` 对应的手机与 App。
pub const MANIFEST: &str = "scope.json";

/// 空闲学习的设置。未配置时用默认值；`daily_limit`、`daily_cost_cny`、`daily_minutes` 为 0 表示不限。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct IdleLearning {
    pub enabled: bool,
    /// 一个空闲窗口最多跑几条（默认 3，与引擎侧 IdleRevalidation 的上限一致）。
    pub max_per_window: u32,
    /// 每天最多跑几条；0 = 不限。
    pub daily_limit: u32,
    /// 每天花费上限（元）；0 = 不限。
    pub daily_cost_cny: f64,
    /// 每天占用手机时长上限（分钟）；0 = 不限。
    pub daily_minutes: u32,
    /// 传给引擎的过期天数；不填用引擎默认（7 天）。
    pub stale_days: Option<u32>,
}

impl Default for IdleLearning {
    fn default() -> Self {
        Self {
            enabled: true,
            max_per_window: 3,
            daily_limit: 0,
            daily_cost_cny: 0.0,
            daily_minutes: 0,
            stale_days: None,
        }
    }
}

impl IdleLearning {
    pub fn from_settings(s: &Settings) -> Self {
        s.extra
            .get(SETTING_KEY)
            .and_then(|v| serde_json::from_value(v.clone()).ok())
            .unwrap_or_default()
    }

    /// 今天还能再跑几条：所有设了上限的项一起取最小值；没设上限返回 `u32::MAX`。
    /// 费用按「已经花到上限就停」判断，不预估下一条会花多少。
    pub fn remaining_today(&self, usage: &Usage) -> u32 {
        let mut left = u32::MAX;
        if self.daily_limit > 0 {
            left = left.min(self.daily_limit.saturating_sub(usage.count));
        }
        if self.daily_cost_cny > 0.0 && usage.cost_cny >= self.daily_cost_cny {
            left = 0;
        }
        if self.daily_minutes > 0 && usage.minutes >= f64::from(self.daily_minutes) {
            left = 0;
        }
        left
    }

    /// 这一轮空闲窗口最多跑几条：不超过 `max_per_window`，也不超过今天剩余额度。
    pub fn batch_limit(&self, usage: &Usage) -> usize {
        usize::try_from(self.remaining_today(usage).min(self.max_per_window)).unwrap_or(usize::MAX)
    }
}

/// 今天已经用掉的预算。
#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Usage {
    pub count: u32,
    pub cost_cny: f64,
    pub minutes: f64,
}

/// 一次复验的记录（「今天学了什么」一行）。
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Learned {
    pub id: i64,
    pub at: i64,
    pub phone_id: String,
    pub app: String,
    pub playbook_id: String,
    pub task_text: String,
    pub reasons: Vec<String>,
    pub outcome: String,
    pub change: String,
    pub cost_cny: f64,
    pub duration_ms: i64,
}

/// 写入一条复验记录需要的内容。
#[derive(Debug, Clone, PartialEq)]
pub struct NewLearned {
    pub at: i64,
    pub phone_id: String,
    pub app: String,
    pub playbook_id: String,
    pub task_text: String,
    pub reasons: Vec<String>,
    pub outcome: String,
    pub change: String,
    pub cost_cny: f64,
    pub duration_ms: i64,
}

pub fn record_learned(store: &Store, r: &NewLearned) -> Result<i64> {
    let c = store.conn();
    c.execute(
        "INSERT INTO learned (at, phone_id, app, playbook_id, task_text, reasons, outcome, change, cost_cny, duration_ms)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
        params![
            r.at,
            r.phone_id,
            r.app,
            r.playbook_id,
            r.task_text,
            serde_json::to_string(&r.reasons)?,
            r.outcome,
            r.change,
            r.cost_cny,
            r.duration_ms
        ],
    )?;
    Ok(c.last_insert_rowid())
}

/// 每次申请绑定同一个手机、应用和账号分区。领取时先持久化中止状态，崩溃后不能自动重试点击。
pub const EXPLORATION_WINDOW: i64 = 15 * 60_000;

pub fn queue_exploration(store: &Store, part: &Partition, request: &str, now: i64) -> Result<()> {
    anyhow::ensure!(
        part.app == "com.xingin.xhs"
            && request.len() == 36
            && request.bytes().all(|c| c.is_ascii_hexdigit() || c == b'-'),
        "无效的探索申请"
    );
    let id = format!("explore:{}:{request}", part.scope);
    let mut conn = store.conn();
    let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let exists: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM learned WHERE playbook_id=?1)",
        [&id],
        |r| r.get(0),
    )?;
    if exists {
        return Ok(());
    }
    let pending: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM learned WHERE outcome='queued' AND at>?1)",
        [now - EXPLORATION_WINDOW],
        |r| r.get(0),
    )?;
    anyhow::ensure!(!pending, "已有待执行的探索，请先刷新");
    tx.execute(
        r#"INSERT INTO learned (at,phone_id,app,playbook_id,task_text,reasons,outcome,change)
        VALUES (?1,?2,?3,?4,'探索搜索入口','["exploration"]','queued','等待手机空闲')"#,
        params![now, part.phone_id, part.app, id],
    )?;
    tx.commit()?;
    Ok(())
}

pub fn pending_exploration(store: &Store, now: i64) -> Result<Option<Learned>> {
    store.conn().execute("UPDATE learned SET outcome='expired',change='探索已过期' WHERE outcome='queued' AND at<=?1",
        [now - EXPLORATION_WINDOW])?;
    Ok(learned_since(store, now - EXPLORATION_WINDOW)?
        .into_iter()
        .find(|row| row.outcome == "queued"))
}

pub fn cancel_exploration(store: &Store, id: Option<i64>) -> Result<()> {
    store.conn().execute(
        "UPDATE learned SET outcome='cancelled',change='已取消探索'
        WHERE outcome='queued' AND (?1 IS NULL OR id=?1)",
        [id],
    )?;
    Ok(())
}

pub fn claim_exploration(store: &Store, part: &Partition, row: &Learned, now: i64) -> Result<bool> {
    if part.app != row.app
        || part.phone_id != row.phone_id
        || part.app != "com.xingin.xhs"
        || !row
            .playbook_id
            .starts_with(&format!("explore:{}:", part.scope))
    {
        return Ok(false);
    }
    Ok(store.conn().execute("UPDATE learned SET outcome='aborted',change='探索中断，请核对手机',at=?1
        WHERE id=?2 AND outcome='queued' AND at>?3 AND at<=?1 AND playbook_id=?4 AND phone_id=?5 AND app=?6",
        params![now,row.id,now-EXPLORATION_WINDOW,row.playbook_id,part.phone_id,part.app])? == 1)
}

pub fn finish_exploration(
    store: &Store,
    id: i64,
    outcome: &str,
    change: &str,
    duration_ms: i64,
) -> Result<()> {
    store.conn().execute(
        "UPDATE learned SET outcome=?1,change=?2,duration_ms=?3
        WHERE id=?4 AND outcome='aborted' AND playbook_id LIKE 'explore:%'",
        params![outcome, change, duration_ms.max(0), id],
    )?;
    Ok(())
}

/// 某个时刻之后的复验记录（旧的在前）。
pub fn learned_since(store: &Store, since_ms: i64) -> Result<Vec<Learned>> {
    let c = store.conn();
    let mut st = c.prepare(
        "SELECT id, at, phone_id, app, playbook_id, task_text, reasons, outcome, change, cost_cny, duration_ms
         FROM learned WHERE at >= ?1 ORDER BY at, id",
    )?;
    let rows = st.query_map(params![since_ms], |r| {
        let reasons: String = r.get(6)?;
        Ok(Learned {
            id: r.get(0)?,
            at: r.get(1)?,
            phone_id: r.get(2)?,
            app: r.get(3)?,
            playbook_id: r.get(4)?,
            task_text: r.get(5)?,
            reasons: serde_json::from_str(&reasons).unwrap_or_default(),
            outcome: r.get(7)?,
            change: r.get(8)?,
            cost_cny: r.get(9)?,
            duration_ms: r.get(10)?,
        })
    })?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row?);
    }
    Ok(out)
}

/// 某个时刻之后已经用掉的预算。
pub fn usage_since(store: &Store, since_ms: i64) -> Result<Usage> {
    let mut rows = learned_since(store, since_ms)?;
    rows.retain(|r| !matches!(r.outcome.as_str(), "queued" | "expired" | "cancelled"));
    let mut usage = Usage {
        count: u32::try_from(rows.len()).unwrap_or(u32::MAX),
        ..Default::default()
    };
    for r in &rows {
        usage.cost_cny += r.cost_cny;
        usage.minutes += r.duration_ms as f64 / 60_000.0;
    }
    Ok(usage)
}

/// 分区清单：`phone-engine/<scope>/scope.json`，由宿主在算出分区目录时写入。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScopeManifest {
    pub phone_id: String,
    pub app: String,
    #[serde(default)]
    pub accounts: Vec<String>,
}

/// 一个手机操作分区：同一台手机、同一个 App、同一组关联账号共用一个知识库目录。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Partition {
    /// 分区名（宿主算出的 scope 哈希），也是 run.start 里的 account_id。
    pub scope: String,
    pub phone_id: String,
    pub app: String,
    pub dir: PathBuf,
}

pub fn write_scope_manifest(
    dir: &Path,
    phone_id: &str,
    app: &str,
    accounts: &[String],
) -> Result<()> {
    let manifest = ScopeManifest {
        phone_id: phone_id.into(),
        app: app.into(),
        accounts: accounts.to_vec(),
    };
    let path = dir.join(MANIFEST);
    fs::write(&path, serde_json::to_vec(&manifest)?)
        .with_context(|| format!("写 {}", path.display()))
}

/// 列出 `phone-engine/` 下所有带清单的分区；读不了或格式不对的目录跳过。
pub fn list_partitions(phone_engine_root: &Path) -> Vec<Partition> {
    let Ok(entries) = fs::read_dir(phone_engine_root) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for e in entries.flatten() {
        let dir = e.path();
        let Some(scope) = dir.file_name().and_then(|n| n.to_str()).map(str::to_owned) else {
            continue;
        };
        let Ok(raw) = fs::read(dir.join(MANIFEST)) else {
            continue;
        };
        let Ok(m) = serde_json::from_slice::<ScopeManifest>(&raw) else {
            continue;
        };
        if m.phone_id.trim().is_empty() || m.app.trim().is_empty() {
            continue;
        }
        out.push(Partition {
            scope,
            phone_id: m.phone_id,
            app: m.app,
            dir,
        });
    }
    out.sort_by(|a, b| a.scope.cmp(&b.scope));
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct TempDir(PathBuf);

    impl TempDir {
        fn new() -> Self {
            static NEXT: AtomicUsize = AtomicUsize::new(0);
            let path = std::env::temp_dir().join(format!(
                "loop-idle-{}-{}-{}",
                std::process::id(),
                crate::runlog::now_ms(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
            fs::create_dir(&path).unwrap();
            Self(path)
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn entry(playbook_id: &str, at: i64, outcome: &str, cost: f64, ms: i64) -> NewLearned {
        NewLearned {
            at,
            phone_id: "phone-1".into(),
            app: "com.x.example".into(),
            playbook_id: playbook_id.into(),
            task_text: "搜索“测试”".into(),
            reasons: vec!["stale".into()],
            outcome: outcome.into(),
            change: "复验通过".into(),
            cost_cny: cost,
            duration_ms: ms,
        }
    }

    #[test]
    fn settings_defaults_and_partial_override() {
        let mut s = Settings::default();
        assert_eq!(IdleLearning::from_settings(&s), IdleLearning::default());
        assert!(IdleLearning::default().enabled);
        assert_eq!(IdleLearning::default().max_per_window, 3);
        s.extra.insert(
            SETTING_KEY.into(),
            serde_json::json!({"enabled": false, "maxPerWindow": 2, "dailyLimit": 5}),
        );
        let got = IdleLearning::from_settings(&s);
        assert!(!got.enabled);
        assert_eq!(got.max_per_window, 2);
        assert_eq!(got.daily_limit, 5);
        assert_eq!(got.daily_cost_cny, 0.0, "没写的项沿用默认");
    }

    #[test]
    fn budget_stops_at_the_daily_limit_cost_time_or_window_size() {
        let cfg = IdleLearning::default();
        assert_eq!(cfg.batch_limit(&Usage::default()), 3, "默认一个窗口 3 条");

        let capped = IdleLearning {
            daily_limit: 5,
            ..IdleLearning::default()
        };
        assert_eq!(
            capped.remaining_today(&Usage {
                count: 2,
                ..Usage::default()
            }),
            3
        );
        assert_eq!(
            capped.remaining_today(&Usage {
                count: 5,
                ..Usage::default()
            }),
            0
        );
        assert_eq!(
            capped.remaining_today(&Usage {
                count: 9,
                ..Usage::default()
            }),
            0
        );

        let costly = IdleLearning {
            daily_cost_cny: 1.0,
            ..IdleLearning::default()
        };
        assert!(
            costly.remaining_today(&Usage {
                cost_cny: 0.4,
                ..Usage::default()
            }) > 0
        );
        assert_eq!(
            costly.remaining_today(&Usage {
                cost_cny: 1.0,
                ..Usage::default()
            }),
            0
        );

        let timed = IdleLearning {
            daily_minutes: 10,
            ..IdleLearning::default()
        };
        assert_eq!(
            timed.remaining_today(&Usage {
                minutes: 10.0,
                ..Usage::default()
            }),
            0
        );
        assert!(
            timed.remaining_today(&Usage {
                minutes: 9.5,
                ..Usage::default()
            }) > 0
        );
    }

    #[test]
    fn learned_records_roundtrip_and_feed_today_usage() {
        let store = Store::memory().unwrap();
        assert!(learned_since(&store, 0).unwrap().is_empty());
        let id = record_learned(&store, &entry("pb-1", 1_000, "success", 0.25, 60_000)).unwrap();
        record_learned(&store, &entry("pb-2", 2_000, "fail", 0.5, 120_000)).unwrap();
        record_learned(&store, &entry("pb-0", 500, "success", 0.1, 30_000)).unwrap();
        let all = learned_since(&store, 0).unwrap();
        assert_eq!(all.len(), 3);
        assert_eq!(all[0].playbook_id, "pb-0", "旧的在前");
        assert_eq!(all[1].id, id);
        assert_eq!(all[1].reasons, vec![String::from("stale")]);
        let today = learned_since(&store, 1_000).unwrap();
        assert_eq!(today.len(), 2);
        let usage = usage_since(&store, 1_000).unwrap();
        assert_eq!(usage.count, 2);
        assert!((usage.cost_cny - 0.75).abs() < 1e-9);
        assert!((usage.minutes - 3.0).abs() < 1e-9);
    }

    #[test]
    fn exploration_is_bound_to_one_scope_and_claimed_once_across_restart() -> Result<()> {
        let dir = TempDir::new();
        let db = dir.0.join("test.db");
        let store = Store::open(&db)?;
        let part = Partition {
            scope: "selected".into(),
            phone_id: "phone".into(),
            app: "com.xingin.xhs".into(),
            dir: dir.0.clone(),
        };
        let now = 5_000_000;
        queue_exploration(&store, &part, &"0".repeat(36), now)?;
        let first = pending_exploration(&store, now)?.unwrap();
        cancel_exploration(&store, Some(first.id))?;
        assert!(!claim_exploration(&store, &part, &first, now)?);
        queue_exploration(&store, &part, &"1".repeat(36), now)?;
        assert!(pending_exploration(&store, now + EXPLORATION_WINDOW)?.is_none());
        queue_exploration(&store, &part, &"2".repeat(36), now + EXPLORATION_WINDOW)?;
        let now = now + EXPLORATION_WINDOW;
        assert_eq!(usage_since(&store, 0)?.count, 0);
        let row = pending_exploration(&store, now)?.unwrap();
        let other = Partition {
            scope: "other".into(),
            ..part.clone()
        };
        assert!(!claim_exploration(&store, &other, &row, now)?);
        assert!(claim_exploration(&store, &part, &row, now)?);
        drop(store);
        let store = Store::open(&db)?;
        queue_exploration(&store, &part, &"2".repeat(36), now)?;
        assert!(pending_exploration(&store, now)?.is_none());
        assert!(!claim_exploration(&store, &part, &row, now)?);
        finish_exploration(&store, row.id, "success", "待复验", 30_000)?;
        assert_eq!(usage_since(&store, 0)?.count, 1);
        assert_eq!(usage_since(&store, 0)?.minutes, 0.5);
        Ok(())
    }

    #[test]
    fn partitions_are_found_by_their_manifest_and_broken_dirs_are_skipped() {
        let root = TempDir::new();
        let a = root.0.join("scope-a");
        let b = root.0.join("scope-b");
        let broken = root.0.join("scope-broken");
        let empty = root.0.join("scope-empty");
        for d in [&a, &b, &broken, &empty] {
            fs::create_dir(d).unwrap();
        }
        write_scope_manifest(&a, "phone-1", "com.x.example", &["acc-1".into()]).unwrap();
        write_scope_manifest(&b, "phone-2", "com.y.example", &[]).unwrap();
        fs::write(broken.join(MANIFEST), b"{not json").unwrap();
        fs::write(empty.join(MANIFEST), br#"{"phoneId":"phone-1","app":"  "}"#).unwrap();
        let got = list_partitions(&root.0);
        assert_eq!(got.len(), 2);
        assert_eq!(got[0].scope, "scope-a");
        assert_eq!(got[0].phone_id, "phone-1");
        assert_eq!(got[0].app, "com.x.example");
        assert_eq!(got[1].phone_id, "phone-2");
        assert!(list_partitions(&root.0.join("missing")).is_empty());
    }
}
