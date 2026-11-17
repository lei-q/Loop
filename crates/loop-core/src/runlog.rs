//! Append-only run log (tables `run`, `run_step`, `progress`, `commit_log`, `ask`, `draft`,
//! `skill_patch`). The trace UI and crash recovery both read from here.

use crate::Store;
use crate::policy::AskKind;
use anyhow::Result;
use rusqlite::{OptionalExtension, params};
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

pub fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

pub fn new_id(prefix: &str) -> String {
    format!("{prefix}_{:x}{:06x}", now_ms(), rand::random::<u32>() & 0xff_ffff)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Method {
    Auto,
    Vision,
    Ai,
    Human,
}

impl Method {
    fn as_str(&self) -> &'static str {
        match self {
            Method::Auto => "auto",
            Method::Vision => "vision",
            Method::Ai => "ai",
            Method::Human => "human",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum StepResult {
    Ok,
    Retry,
    Fail,
    Skip,
    Blocked,
}

impl StepResult {
    fn as_str(&self) -> &'static str {
        match self {
            StepResult::Ok => "ok",
            StepResult::Retry => "retry",
            StepResult::Fail => "fail",
            StepResult::Skip => "skip",
            StepResult::Blocked => "blocked",
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct StepRecord {
    pub step_path: String,
    pub intent: String,
    pub method: Method,
    pub action: serde_json::Value,
    pub result: StepResult,
    pub reason: String,
    pub confidence: Option<f64>,
    pub screenshot: Option<String>,
    pub ms: u64,
    pub cost_cny: f64,
}

/// Writes one run's records. Screenshots go to `<runs_dir>/<run_id>/<seq>.png`.
pub struct RunLog<'s> {
    store: &'s Store,
    pub run_id: String,
    pub account_id: Option<String>,
    pub skill_id: String,
    runs_dir: Option<PathBuf>,
    seq: u32,
}

pub struct NewRun<'a> {
    pub phone_id: &'a str,
    pub account_id: Option<&'a str>,
    pub job_id: Option<&'a str>,
    pub skill_id: &'a str,
    pub skill_version: u32,
    pub priority: i64,
}

impl<'s> RunLog<'s> {
    pub fn start(store: &'s Store, run: NewRun<'_>, runs_dir: Option<&Path>) -> Result<Self> {
        let id = new_id("run");
        store.conn().execute(
            "INSERT INTO run(id, job_id, account_id, phone_id, skill_id, skill_version, priority, status, started_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'running', ?8)",
            params![id, run.job_id, run.account_id, run.phone_id, run.skill_id, run.skill_version, run.priority, now_ms()],
        )?;
        Ok(RunLog {
            store,
            run_id: id,
            account_id: run.account_id.map(String::from),
            skill_id: run.skill_id.to_string(),
            runs_dir: runs_dir.map(Path::to_path_buf),
            seq: 0,
        })
    }

    /// Attach to a run row created by the orchestrator (status `queued` / `yielded`) and mark it
    /// running. Step numbering continues after the steps of earlier attempts.
    pub fn resume(store: &'s Store, run_id: &str, runs_dir: Option<&Path>) -> Result<Self> {
        let (account_id, skill_id, seq): (Option<String>, String, u32) = store.conn().query_row(
            "SELECT account_id, skill_id, (SELECT coalesce(max(seq), 0) FROM run_step WHERE run_id = run.id) FROM run WHERE id=?1",
            params![run_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )?;
        store.conn().execute(
            "UPDATE run SET status='running', started_at=coalesce(started_at, ?2), ended_at=NULL, error=NULL WHERE id=?1",
            params![run_id, now_ms()],
        )?;
        Ok(RunLog { store, run_id: run_id.into(), account_id, skill_id, runs_dir: runs_dir.map(Path::to_path_buf), seq })
    }

    pub fn save_screenshot(&self, png: &[u8]) -> Option<String> {
        let dir = self.runs_dir.as_ref()?.join(&self.run_id);
        std::fs::create_dir_all(&dir).ok()?;
        let path = dir.join(format!("{:04}.png", self.seq + 1));
        std::fs::write(&path, png).ok()?;
        Some(path.to_string_lossy().into_owned())
    }

    pub fn step(&mut self, r: &StepRecord) -> Result<()> {
        self.seq += 1;
        self.store.conn().execute(
            "INSERT INTO run_step(run_id, seq, at, step_path, intent, method, action, result, reason, confidence, screenshot, ms, cost_cny)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)",
            params![
                self.run_id, self.seq, now_ms(), r.step_path, r.intent, r.method.as_str(), r.action.to_string(),
                r.result.as_str(), r.reason, r.confidence, r.screenshot, r.ms as i64, r.cost_cny
            ],
        )?;
        if r.cost_cny > 0.0 {
            self.store.conn().execute("UPDATE run SET cost_cny = cost_cny + ?2 WHERE id=?1", params![self.run_id, r.cost_cny])?;
        }
        Ok(())
    }

    /// One row per model call (table `ledger`), the source for budgets and the usage page.
    pub fn ledger(&self, cap: &str, model: &str, usage: Option<&crate::agent::Usage>, cost_cny: f64) -> Result<()> {
        let u = usage.cloned().unwrap_or_default();
        self.store.conn().execute(
            "INSERT INTO ledger(account_id, run_id, cap, model, tokens_in, tokens_out, tokens_cached, cost_cny)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![
                self.account_id, self.run_id, cap, model,
                u.input_tokens.unwrap_or(0), u.output_tokens.unwrap_or(0), u.cached_tokens.unwrap_or(0), cost_cny
            ],
        )?;
        Ok(())
    }

    /// Count one model call made by the vision fallback.
    pub fn vision_call(&self) -> Result<()> {
        self.store.conn().execute("UPDATE run SET vision_calls = vision_calls + 1 WHERE id=?1", params![self.run_id])?;
        Ok(())
    }

    pub fn store(&self) -> &'s Store {
        self.store
    }

    pub fn steps_logged(&self) -> u32 {
        self.seq
    }

    pub fn checkpoint(&self, cp: &serde_json::Value) -> Result<()> {
        self.store.conn().execute("UPDATE run SET checkpoint=?2 WHERE id=?1", params![self.run_id, cp.to_string()])?;
        Ok(())
    }

    /// `status`: done | failed | waiting | cancelled
    pub fn end(&self, status: &str, error: Option<&str>) -> Result<()> {
        self.store.conn().execute(
            "UPDATE run SET status=?2, error=?3, ended_at=?4 WHERE id=?1",
            params![self.run_id, status, error, now_ms()],
        )?;
        Ok(())
    }

    pub fn is_done(&self, key: &str) -> Result<bool> {
        let Some(acc) = &self.account_id else { return Ok(false) };
        Ok(self
            .store
            .conn()
            .query_row(
                "SELECT 1 FROM progress WHERE account_id=?1 AND skill_id=?2 AND key=?3",
                params![acc, self.skill_id, key],
                |_| Ok(()),
            )
            .optional()?
            .is_some())
    }

    /// A draft for this target is still waiting for the user (don't draft it twice).
    pub fn is_pending(&self, target: &str) -> Result<bool> {
        let Some(acc) = &self.account_id else { return Ok(false) };
        Ok(self.store.conn().query_row(
            "SELECT EXISTS(SELECT 1 FROM commit_log c JOIN draft d ON d.commit_id = c.id
             WHERE c.account_id=?1 AND c.target=?2 AND d.status='pending')",
            params![acc, target],
            |r| r.get(0),
        )?)
    }

    pub fn mark_done(&self, key: &str, data: &serde_json::Value) -> Result<()> {
        let Some(acc) = &self.account_id else { return Ok(()) };
        self.store.conn().execute(
            "INSERT OR IGNORE INTO progress(account_id, skill_id, key, run_id, data) VALUES (?1, ?2, ?3, ?4, ?5)",
            params![acc, self.skill_id, key, self.run_id, data.to_string()],
        )?;
        Ok(())
    }

    pub fn commit(&self, kind: &str, target: &str, payload: &serde_json::Value, decision: &str) -> Result<String> {
        let id = new_id("cm");
        let Some(acc) = &self.account_id else { return Ok(id) };
        self.store.conn().execute(
            "INSERT INTO commit_log(id, run_id, account_id, kind, target, payload, decision) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![id, self.run_id, acc, kind, target, payload.to_string(), decision],
        )?;
        Ok(id)
    }

    pub fn commit_status(&self, id: &str, status: &str) -> Result<()> {
        self.store.conn().execute("UPDATE commit_log SET status=?2 WHERE id=?1", params![id, status])?;
        Ok(())
    }

    pub fn draft(&self, commit_id: &str, kind: &str, payload: &serde_json::Value) -> Result<String> {
        let id = new_id("dr");
        let Some(acc) = &self.account_id else { return Ok(id) };
        let text = payload.get("text").and_then(|t| t.as_str()).unwrap_or_default();
        self.store.conn().execute(
            "INSERT INTO draft(id, account_id, commit_id, kind, context, text) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![id, acc, commit_id, kind, payload.to_string(), text],
        )?;
        Ok(id)
    }

    pub fn ask(&self, phone_id: &str, kind: AskKind, title: &str, body: &str) -> Result<String> {
        let id = new_id("ask");
        self.store.conn().execute(
            "INSERT INTO ask(id, kind, account_id, phone_id, run_id, title, body) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![id, kind.as_str(), self.account_id, phone_id, self.run_id, title, body],
        )?;
        Ok(id)
    }

    pub fn patch(&self, skill_version: u32, step_path: &str, patch: &serde_json::Value) -> Result<String> {
        let id = new_id("sp");
        let c = self.store.conn();
        // A patch needs a skill row; create it lazily for scripts run from files.
        c.execute(
            "INSERT OR IGNORE INTO skill(id, app, current) VALUES (?1, '', ?2)",
            params![self.skill_id, skill_version],
        )?;
        c.execute(
            "INSERT INTO skill_patch(id, skill_id, base_version, step_path, patch, evidence_run) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![id, self.skill_id, skill_version, step_path, patch.to_string(), self.run_id],
        )?;
        Ok(id)
    }
}

/// Read side for the trace UI and CLI.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TraceStep {
    pub seq: u32,
    pub step_path: String,
    pub intent: String,
    pub method: String,
    pub action: String,
    pub result: String,
    pub reason: String,
    pub screenshot: Option<String>,
    pub ms: i64,
}

pub fn trace(store: &Store, run_id: &str) -> Result<Vec<TraceStep>> {
    let c = store.conn();
    let mut stmt = c.prepare(
        "SELECT seq, step_path, intent, method, action, result, reason, screenshot, ms FROM run_step WHERE run_id=?1 ORDER BY seq",
    )?;
    let rows = stmt.query_map(params![run_id], |r| {
        Ok(TraceStep {
            seq: r.get(0)?,
            step_path: r.get(1)?,
            intent: r.get(2)?,
            method: r.get(3)?,
            action: r.get(4)?,
            result: r.get(5)?,
            reason: r.get(6)?,
            screenshot: r.get(7)?,
            ms: r.get(8)?,
        })
    })?;
    Ok(rows.collect::<Result<_, _>>()?)
}

#[derive(Debug, Clone, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UsageSummary {
    pub calls: i64,
    pub tokens_in: i64,
    pub tokens_out: i64,
    pub cost_cny: f64,
}

/// Model spend since `since_ms`, optionally for one account. Budgets read this.
pub fn usage_since(store: &Store, account_id: Option<&str>, since_ms: i64) -> Result<UsageSummary> {
    Ok(store.conn().query_row(
        "SELECT count(*), coalesce(sum(tokens_in),0), coalesce(sum(tokens_out),0), coalesce(sum(cost_cny),0)
         FROM ledger WHERE at >= ?1 AND (?2 IS NULL OR account_id = ?2)",
        params![since_ms, account_id],
        |r| Ok(UsageSummary { calls: r.get(0)?, tokens_in: r.get(1)?, tokens_out: r.get(2)?, cost_cny: r.get(3)? }),
    )?)
}
