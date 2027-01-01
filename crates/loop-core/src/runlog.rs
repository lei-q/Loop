//! Append-only run log (tables `run`, `run_step`, `progress`, `commit_log`, `ask`, `draft`,
//! `skill_patch`). The trace UI and crash recovery both read from here.

use crate::Store;
use crate::policy::AskKind;
use anyhow::Result;
pub use loop_storage::{new_id, now_ms};
use rusqlite::{OptionalExtension, params};
use serde::Serialize;
use std::path::{Path, PathBuf};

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
    /// Model calls made during the step being executed: (model, ms). Written onto that step.
    ai: Vec<(String, u64)>,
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
            ai: vec![],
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
        Ok(RunLog {
            store,
            run_id: run_id.into(),
            account_id,
            skill_id,
            runs_dir: runs_dir.map(Path::to_path_buf),
            seq,
            ai: vec![],
        })
    }

    pub fn save_screenshot(&self, png: &[u8]) -> Option<String> {
        self.save_named(&format!("{:04}.png", self.seq + 1), png)
    }

    pub(crate) fn save_comment(&self, png: &[u8]) -> Option<String> {
        self.save_named(&format!("comment-{:04}.png", self.seq + 1), png)
    }

    fn save_named(&self, name: &str, png: &[u8]) -> Option<String> {
        let dir = self.runs_dir.as_ref()?.join(&self.run_id);
        std::fs::create_dir_all(&dir).ok()?;
        let path = dir.join(name);
        std::fs::write(&path, png).ok()?;
        Some(path.to_string_lossy().into_owned())
    }

    pub fn step(&mut self, r: &StepRecord) -> Result<()> {
        self.seq += 1;
        // The model calls made while this step ran (none for a plain tap / wait).
        let ai = std::mem::take(&mut self.ai);
        let mut models: Vec<&str> = vec![];
        for (m, _) in &ai {
            if !m.is_empty() && !models.contains(&m.as_str()) {
                models.push(m);
            }
        }
        let ai_ms: u64 = ai.iter().map(|(_, ms)| ms).sum();
        self.store.conn().execute(
            "INSERT INTO run_step(run_id, seq, at, step_path, intent, method, action, result, reason, confidence, screenshot, ms, cost_cny, ai_model, ai_ms, ai_calls)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16)",
            params![
                self.run_id, self.seq, now_ms(), r.step_path, r.intent, r.method.as_str(), r.action.to_string(),
                r.result.as_str(), r.reason, r.confidence, r.screenshot, r.ms as i64, r.cost_cny,
                (!models.is_empty()).then(|| models.join("、")), ai_ms as i64, ai.len() as i64
            ],
        )?;
        if r.cost_cny > 0.0 {
            self.store.conn().execute(
                "UPDATE run SET cost_cny = cost_cny + ?2 WHERE id=?1",
                params![self.run_id, r.cost_cny],
            )?;
        }
        Ok(())
    }

    /// One row per model call (table `ledger`), the source for budgets and the usage page.
    /// `ms`: how long the call took. It belongs to the step being executed (the next `step`).
    pub fn ledger(
        &mut self,
        cap: &str,
        model: &str,
        usage: Option<&crate::agent::Usage>,
        cost_cny: f64,
        ms: u64,
    ) -> Result<()> {
        self.ai.push((model.to_string(), ms));
        record_call(
            self.store,
            self.account_id.as_deref(),
            Some(&self.run_id),
            Some(self.seq + 1),
            cap,
            model,
            usage,
            cost_cny,
            ms,
        )
    }

    /// A model call that failed (no answer, nothing billed): still shown on its step.
    pub fn ai_failed(&mut self, ms: u64) {
        self.ai.push((String::new(), ms));
    }

    /// Count one model call made by the vision fallback.
    pub fn vision_call(&self) -> Result<()> {
        self.store.conn().execute(
            "UPDATE run SET vision_calls = vision_calls + 1 WHERE id=?1",
            params![self.run_id],
        )?;
        Ok(())
    }

    pub fn store(&self) -> &'s Store {
        self.store
    }

    pub fn steps_logged(&self) -> u32 {
        self.seq
    }

    /// Persist the dispatch boundary before handing the tap to Android. Preserve
    /// the existing checkpoint (including the approved draft and loop cursor).
    pub fn begin_submit(&self, id: &str, kind: &str, target: &str) -> Result<()> {
        let marker = serde_json::json!({"id":id,"kind":kind,"target":target});
        anyhow::ensure!(self.store.conn().execute(
            "UPDATE run SET checkpoint=json_set(coalesce(checkpoint,'{}'),'$.inFlight',json(?2))
             WHERE id=?1 AND status='running' AND json_extract(checkpoint,'$.inFlight') IS NULL
             AND NOT EXISTS (SELECT 1 FROM run prev WHERE prev.account_id IS run.account_id
                AND (run.account_id IS NOT NULL OR prev.phone_id=run.phone_id)
                AND prev.skill_id=run.skill_id
                AND (?3='' OR json_extract(prev.checkpoint,'$.inFlight.target') IN ('',?3))
                AND json_extract(prev.checkpoint,'$.inFlight.kind')=?4)",
            params![self.run_id,marker.to_string(),target,kind],
        )? == 1, "提交结果未知或任务已停止，请先核对原记录");
        Ok(())
    }

    pub fn finish_submit(&self, id: &str, target: &str, payload: &serde_json::Value) -> Result<()> {
        let mut conn = self.store.conn();
        let tx = conn.transaction()?;
        anyhow::ensure!(
            tx.execute(
                "UPDATE run SET checkpoint=json_remove(checkpoint,'$.inFlight')
             WHERE id=?1 AND json_extract(checkpoint,'$.inFlight.id')=?2
               AND json_extract(checkpoint,'$.inFlight.target')=?3",
                params![self.run_id, id, target],
            )? == 1,
            "提交回执不匹配，结果未知"
        );
        tx.execute(
            "UPDATE commit_log SET status='done' WHERE id=?1 AND run_id=?2",
            params![id, self.run_id],
        )?;
        if let Some(acc) = &self.account_id
            && !target.is_empty()
        {
            tx.execute(
                "INSERT OR IGNORE INTO progress(account_id, skill_id, key, run_id, data) VALUES (?1, ?2, ?3, ?4, ?5)",
                params![acc, self.skill_id, target, self.run_id, payload.to_string()],
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    pub fn unresolved_submit(&self) -> Result<bool> {
        Ok(self.store.conn().query_row(
            "SELECT json_extract(checkpoint,'$.inFlight') IS NOT NULL FROM run WHERE id=?1",
            [&self.run_id],
            |r| r.get(0),
        )?)
    }

    pub fn checkpoint(&self, cp: &serde_json::Value) -> Result<()> {
        self.store.conn().execute(
            "UPDATE run SET checkpoint=?2 WHERE id=?1",
            params![self.run_id, cp.to_string()],
        )?;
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
        let Some(acc) = &self.account_id else {
            return Ok(false);
        };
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
        let Some(acc) = &self.account_id else {
            return Ok(false);
        };
        Ok(self.store.conn().query_row(
            "SELECT EXISTS(SELECT 1 FROM commit_log c JOIN draft d ON d.commit_id = c.id
             WHERE c.account_id=?1 AND c.target=?2 AND d.status='pending')",
            params![acc, target],
            |r| r.get(0),
        )?)
    }

    pub fn mark_done(&self, key: &str, data: &serde_json::Value) -> Result<()> {
        let Some(acc) = &self.account_id else {
            return Ok(());
        };
        self.store.conn().execute(
            "INSERT OR IGNORE INTO progress(account_id, skill_id, key, run_id, data) VALUES (?1, ?2, ?3, ?4, ?5)",
            params![acc, self.skill_id, key, self.run_id, data.to_string()],
        )?;
        Ok(())
    }

    pub fn commit(
        &self,
        kind: &str,
        target: &str,
        payload: &serde_json::Value,
        decision: &str,
    ) -> Result<String> {
        let id = new_id("cm");
        let Some(acc) = &self.account_id else {
            return Ok(id);
        };
        self.store.conn().execute(
            "INSERT INTO commit_log(id, run_id, account_id, kind, target, payload, decision) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![id, self.run_id, acc, kind, target, payload.to_string(), decision],
        )?;
        Ok(id)
    }

    pub fn commit_status(&self, id: &str, status: &str) -> Result<()> {
        self.store.conn().execute(
            "UPDATE commit_log SET status=?2 WHERE id=?1",
            params![id, status],
        )?;
        Ok(())
    }

    pub fn draft(
        &self,
        commit_id: &str,
        kind: &str,
        payload: &serde_json::Value,
    ) -> Result<String> {
        let id = new_id("dr");
        let Some(acc) = &self.account_id else {
            return Ok(id);
        };
        let text = payload
            .get("text")
            .and_then(|t| t.as_str())
            .unwrap_or_default();
        self.store.conn().execute(
            "INSERT INTO draft(id, account_id, commit_id, kind, context, text) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![id, acc, commit_id, kind, payload.to_string(), text],
        )?;
        Ok(id)
    }

    /// Opens a「需要你」. `shot`: what the phone showed at that moment (a PNG), kept with the ask so the card can show it
    /// later, when the user comes back and the phone is showing something else (or is dark). It is saved beside the run's
    /// step screenshots as `ask-<id>.png` and its path goes into the ask's `payload.shot`.
    pub fn ask(
        &self,
        phone_id: &str,
        kind: AskKind,
        title: &str,
        body: &str,
        shot: Option<&[u8]>,
    ) -> Result<String> {
        self.ask_with_details(phone_id, kind, title, body, shot, &serde_json::json!({}))
    }

    /// Open one durable human request. Details are also used to collapse repeated
    /// requests for the same blocked condition, while keeping the first request ID
    /// stable for all surfaces.
    pub fn ask_with_details(
        &self,
        phone_id: &str,
        kind: AskKind,
        title: &str,
        body: &str,
        shot: Option<&[u8]>,
        details: &serde_json::Value,
    ) -> Result<String> {
        let existing: Option<String> = if details.get("issue").and_then(|v| v.as_str())
            == Some("identity_mismatch")
        {
            self.store.conn().query_row(
                "SELECT id FROM ask WHERE status='open' AND phone_id=?1 AND account_id IS ?2
                 AND kind=?3 AND (json_extract(payload,'$.issue')='identity_mismatch' OR body LIKE '%身份不符%' OR body LIKE '%不一致%')
                 ORDER BY created_at LIMIT 1",
                params![phone_id, self.account_id, kind.as_str()],
                |r| r.get(0),
            ).optional()?
        } else {
            self.store
                .conn()
                .query_row(
                    "SELECT id FROM ask WHERE status='open' AND run_id=?1 AND kind=?2 AND title=?3
                 ORDER BY created_at LIMIT 1",
                    params![self.run_id, kind.as_str(), title],
                    |r| r.get(0),
                )
                .optional()?
        };
        if let Some(id) = existing {
            let mut payload = details.clone();
            if !payload.is_object() {
                payload = serde_json::json!({});
            }
            if let Some(path) = shot.and_then(|png| self.save_named(&format!("ask-{id}.png"), png))
            {
                payload["shot"] = serde_json::json!(path);
                payload["shotAt"] = serde_json::json!(now_ms());
            }
            self.store.conn().execute(
                "UPDATE ask SET body=?2, payload=json_patch(payload, ?3) WHERE id=?1 AND status='open'",
                params![id, body, payload.to_string()],
            )?;
            return Ok(id);
        }
        let id = new_id("ask");
        let mut payload = serde_json::json!({});
        if let Some(obj) = details.as_object() {
            for (key, value) in obj {
                payload[key] = value.clone();
            }
        }
        if let Some(path) = shot.and_then(|png| self.save_named(&format!("ask-{id}.png"), png)) {
            payload["shot"] = serde_json::json!(path);
            payload["shotAt"] = serde_json::json!(now_ms());
        }
        self.store.conn().execute(
            "INSERT INTO ask(id, kind, account_id, phone_id, run_id, title, body, payload) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![id, kind.as_str(), self.account_id, phone_id, self.run_id, title, body, payload.to_string()],
        )?;
        Ok(id)
    }

    pub fn patch(
        &self,
        skill_version: u32,
        step_path: &str,
        patch: &serde_json::Value,
    ) -> Result<String> {
        let id = new_id("sp");
        let c = self.store.conn();
        // A patch needs a skill row; create it lazily for scripts run from files.
        c.execute(
            "INSERT OR IGNORE INTO skill(id, app, current) VALUES (?1, '', ?2)",
            params![self.skill_id, skill_version],
        )?;
        c.execute(
            "INSERT INTO skill_patch(id, skill_id, base_version, step_path, patch, evidence_run) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![id, self.skill_id, skill_version, normalize_path(step_path), patch.to_string(), self.run_id],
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
    /// A model took part (looked at the screen, wrote a reply…).
    pub used_ai: bool,
    /// The model(s), how long they took, how many calls, what it cost.
    pub ai_model: Option<String>,
    pub ai_ms: i64,
    pub ai_calls: i64,
    pub cost_cny: f64,
    pub confidence: Option<f64>,
    /// One sentence: what the step did and how.
    pub summary: String,
    /// The selector the vision fallback learned at this step, if any.
    pub patch: Option<PatchView>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PatchView {
    pub id: String,
    /// pending (used, not reviewed) / merged (kept) / rejected (not used)
    pub status: String,
    /// The new selector, in words.
    pub selector: String,
}

/// A step path without `foreach` iteration numbers (`steps[5].do#2[1]` -> `steps[5].do[1]`),
/// so what was learned on one element applies to all of them.
pub fn normalize_path(p: &str) -> String {
    let mut out = String::with_capacity(p.len());
    let mut chars = p.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '#' && chars.peek().is_some_and(|d| d.is_ascii_digit()) {
            while chars.peek().is_some_and(|d| d.is_ascii_digit()) {
                chars.next();
            }
            continue;
        }
        out.push(c);
    }
    out
}

/// Selectors the vision fallback found for this skill version and the user didn't reject:
/// step path -> (old selector, new selector), newest first. The runtime tries the new one
/// together with the old, so the next run doesn't pay to look at the screen again.
pub fn learned_selectors(
    store: &Store,
    skill_id: &str,
    version: u32,
) -> Result<
    std::collections::HashMap<String, Vec<(crate::selector::Selector, crate::selector::Selector)>>,
> {
    let c = store.conn();
    let mut stmt = c.prepare(
        "SELECT step_path, patch FROM skill_patch WHERE skill_id=?1 AND base_version=?2 AND status IN ('pending','merged') ORDER BY status='merged' DESC, created_at DESC",
    )?;
    let rows = stmt.query_map(params![skill_id, version], |r| {
        Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
    })?;
    let mut out: std::collections::HashMap<String, Vec<_>> = Default::default();
    for row in rows {
        let (path, patch) = row?;
        let Ok(v) = serde_json::from_str::<serde_json::Value>(&patch) else {
            continue;
        };
        let (Some(old), Some(new)) = (v.get("old"), v.get("new")) else {
            continue;
        };
        let (Ok(old), Ok(new)) = (
            serde_json::from_value(old.clone()),
            serde_json::from_value(new.clone()),
        ) else {
            continue;
        };
        let list = out.entry(normalize_path(&path)).or_default();
        if !list.iter().any(|(o, n)| o == &old && n == &new) {
            list.push((old, new));
        }
    }
    Ok(out)
}

/// Keep (`merged`) or drop (`rejected`) a learned selector.
pub fn set_patch_status(store: &Store, id: &str, status: &str) -> Result<()> {
    anyhow::ensure!(
        matches!(status, "merged" | "rejected" | "pending"),
        "unknown patch status {status}"
    );
    let n = store.conn().execute(
        "UPDATE skill_patch SET status=?2 WHERE id=?1",
        params![id, status],
    )?;
    anyhow::ensure!(n == 1, "no patch {id}");
    Ok(())
}

pub fn trace(store: &Store, run_id: &str) -> Result<Vec<TraceStep>> {
    let c = store.conn();
    let mut stmt = c.prepare(
        "SELECT seq, step_path, intent, method, action, result, reason, screenshot, ms, ai_model, ai_ms, ai_calls, cost_cny, confidence
         FROM run_step WHERE run_id=?1 ORDER BY seq",
    )?;
    let rows = stmt.query_map(params![run_id], |r| {
        let (method, action, result, reason, intent): (String, String, String, String, String) =
            (r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?, r.get(2)?);
        let ai_model: Option<String> = r.get(9)?;
        let ai_calls: i64 = r.get(11)?;
        Ok(TraceStep {
            seq: r.get(0)?,
            step_path: r.get(1)?,
            summary: summarize(
                &method,
                &action,
                &result,
                &reason,
                &intent,
                ai_model.as_deref(),
            ),
            used_ai: ai_calls > 0 || method == "vision" || method == "ai",
            intent,
            method,
            action,
            result,
            reason,
            screenshot: r.get(7)?,
            ms: r.get(8)?,
            ai_model,
            ai_ms: r.get(10)?,
            ai_calls,
            cost_cny: r.get(12)?,
            confidence: r.get(13)?,
            patch: None,
        })
    })?;
    let mut steps: Vec<TraceStep> = rows.collect::<Result<_, _>>()?;
    // Each learned selector goes on the successful vision step that found it.
    let mut stmt = c.prepare("SELECT id, step_path, status, patch FROM skill_patch WHERE evidence_run=?1 ORDER BY created_at")?;
    let patches = stmt.query_map(params![run_id], |r| {
        Ok((
            r.get::<_, String>(0)?,
            r.get::<_, String>(1)?,
            r.get::<_, String>(2)?,
            r.get::<_, String>(3)?,
        ))
    })?;
    for p in patches {
        let (id, path, status, patch) = p?;
        let Some(new) = serde_json::from_str::<serde_json::Value>(&patch)
            .ok()
            .and_then(|v| v.get("new").cloned())
        else {
            continue;
        };
        let Ok(sel) = serde_json::from_value::<crate::selector::Selector>(new) else {
            continue;
        };
        if let Some(st) = steps.iter_mut().find(|s| {
            s.patch.is_none()
                && s.method == "vision"
                && s.result == "ok"
                && normalize_path(&s.step_path) == path
        }) {
            st.patch = Some(PatchView {
                id,
                status,
                selector: sel.describe(),
            });
        }
    }
    Ok(steps)
}

/// One model call into `ledger`, from anywhere (a run step, 对话, a dev tool).
#[allow(clippy::too_many_arguments)]
pub fn record_call(
    store: &Store,
    account_id: Option<&str>,
    run_id: Option<&str>,
    step_seq: Option<u32>,
    cap: &str,
    model: &str,
    usage: Option<&crate::agent::Usage>,
    cost_cny: f64,
    ms: u64,
) -> Result<()> {
    let u = usage.cloned().unwrap_or_default();
    // SQLite serializes this check and insert in one write statement. Replaying an
    // unacknowledged background receipt must not charge the account twice.
    let receipt = run_id.filter(|id| {
        id.starts_with("learning-receipt-")
            && matches!(cap, "phone_reflection" | "evolution_research")
    });
    store.conn().execute(
        "INSERT INTO ledger(account_id, run_id, step_seq, cap, model, tokens_in, tokens_out, tokens_cached, cost_cny, ms)
         SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10
         WHERE ?11 IS NULL OR NOT EXISTS (SELECT 1 FROM ledger WHERE account_id IS ?1 AND run_id=?11 AND cap=?4)",
        params![
            account_id, run_id, step_seq, cap, model,
            u.input_tokens.unwrap_or(0), u.output_tokens.unwrap_or(0), u.cached_tokens.unwrap_or(0), cost_cny, ms as i64, receipt
        ],
    )?;
    Ok(())
}

/// What happened in a step, in one sentence for the 操作轨迹.
pub fn summarize(
    method: &str,
    action: &str,
    result: &str,
    reason: &str,
    intent: &str,
    ai_model: Option<&str>,
) -> String {
    let a: serde_json::Value = serde_json::from_str(action).unwrap_or(serde_json::Value::Null);
    let what = if intent.is_empty() {
        String::new()
    } else if intent.contains('「') {
        intent.to_string()
    } else {
        format!("「{intent}」")
    };
    let pos = |a: &serde_json::Value| match (a["x"].as_i64(), a["y"].as_i64()) {
        (Some(x), Some(y)) => format!("（{x}, {y}）"),
        _ => String::new(),
    };
    let did = match a["type"].as_str() {
        Some("tap") => format!("点了{what}{}", pos(&a)),
        Some("longPress") => format!("长按{what}{}", pos(&a)),
        Some("swipe") => "滑动屏幕".to_string(),
        Some("text") => match a["chars"].as_i64() {
            Some(n) => format!("在{what}输入了 {n} 个字"),
            None => format!(
                "输入「{}」",
                a["text"]
                    .as_str()
                    .unwrap_or("")
                    .chars()
                    .take(20)
                    .collect::<String>()
            ),
        },
        Some("key") => format!("按键 {}", a["code"]),
        Some("back") => "按返回".to_string(),
        Some("home") => "回到桌面".to_string(),
        Some("launch") => format!("打开 App（{}）", a["package"].as_str().unwrap_or("")),
        Some("stop") => format!("关掉 App（{}）", a["package"].as_str().unwrap_or("")),
        Some("keyboard") => "切换输入法".to_string(),
        Some("sleep") => format!("等 {:.1} 秒", a["ms"].as_f64().unwrap_or(0.0) / 1000.0),
        Some("ask") => "停下来请你处理".to_string(),
        _ => String::new(),
    };
    let model = ai_model
        .filter(|m| !m.is_empty())
        .map(|m| format!("（{m}）"))
        .unwrap_or_default();
    let s = match method {
        "vision" => {
            let how = if a["image"] == true {
                "看截图"
            } else {
                "读界面结构"
            };
            match result {
                "ok" => format!(
                    "按选择器没找到{what}，交给模型{model}{how}找到了{}",
                    pos(&a)
                ),
                _ => format!("按选择器没找到{what}，模型{model}{how}也没找到"),
            }
        }
        "ai" => {
            let cap = match a["cap"].as_str() {
                Some("reply") => "写回复",
                Some("caption") => "写文案",
                Some("extract") => "读出内容",
                Some(c) => c,
                None => "处理",
            };
            format!("模型{model}{cap}")
        }
        "human" => "你接管了手机，Loop 暂停".to_string(),
        _ if !did.is_empty() => format!("按脚本{did}"),
        _ => match result {
            "skip" => "跳过".to_string(),
            "blocked" => "停下等待".to_string(),
            "fail" => "没做成".to_string(),
            _ => {
                if what.is_empty() {
                    "按脚本执行".to_string()
                } else {
                    format!("按脚本处理{what}")
                }
            }
        },
    };
    let mut reason = reason.trim();
    if method == "vision" {
        // "看屏幕（截图）：编号 60 是「我」（置信度 1.00）" → just what the model said.
        if let Some(i) = reason
            .find("）：")
            .filter(|_| reason.starts_with("看屏幕（"))
        {
            reason = &reason[i + "）：".len()..];
        }
        if let Some(i) = reason.rfind("（置信度") {
            reason = reason[..i].trim_end();
        }
    }
    if reason.is_empty() || matches!(reason, "then" | "else" | "emit" | "finish" | "submitted") {
        s
    } else {
        format!("{s}：{}", reason.chars().take(120).collect::<String>())
    }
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

/// One answered 对话 message, as worked out (`agent/planner/chat.ts` `trace`): the tools that ran and
/// how long each took, and which of the model's outputs Loop repaired afterwards.
pub fn record_chat_trace(
    store: &Store,
    thread_id: &str,
    message_id: &str,
    model: &str,
    cost_cny: f64,
    trace: &serde_json::Value,
) -> Result<()> {
    let or =
        |k: &str, d: serde_json::Value| trace.get(k).filter(|v| !v.is_null()).cloned().unwrap_or(d);
    store.conn().execute(
        "INSERT INTO chat_trace(thread_id, message_id, model, harness, ms, turns, cost_cny, tools, patches) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
        params![
            thread_id,
            message_id,
            model,
            trace["harness"].as_str().unwrap_or(""),
            trace["ms"].as_i64().unwrap_or(0),
            trace["turns"].as_i64().unwrap_or(0),
            cost_cny,
            or("tools", serde_json::json!([])).to_string(),
            or("patches", serde_json::json!({})).to_string()
        ],
    )?;
    Ok(())
}

/// What the 对话 traces since `since_ms` add up to.
#[derive(Debug, Default, Serialize)]
pub struct ChatTraceReport {
    pub turns: i64,
    pub with_tools: i64,
    pub tool_calls: i64,
    pub tool_errors: i64,
    pub avg_ms: i64,
    pub cost_cny: f64,
    /// Aggregate provider usage separately from initial request character counts.
    pub measured_turns: i64,
    pub context_totals: std::collections::BTreeMap<String, i64>,
    pub modes: std::collections::BTreeMap<String, i64>,
    /// Repair → how many answers it touched.
    pub patches: std::collections::BTreeMap<String, i64>,
    /// Tool → (calls, errors), most used first.
    pub tools: Vec<(String, i64, i64)>,
}

pub fn chat_trace_report(store: &Store, since_ms: i64) -> Result<ChatTraceReport> {
    let conn = store.conn();
    let mut st =
        conn.prepare("SELECT ms, cost_cny, tools, patches FROM chat_trace WHERE at >= ?1")?;
    let rows = st.query_map(params![since_ms], |r| {
        Ok((
            r.get::<_, i64>(0)?,
            r.get::<_, f64>(1)?,
            r.get::<_, String>(2)?,
            r.get::<_, String>(3)?,
        ))
    })?;
    let mut rep = ChatTraceReport::default();
    let mut by_tool: std::collections::BTreeMap<String, (i64, i64)> = Default::default();
    let mut total_ms = 0;
    for row in rows {
        let (ms, cost, tools, patches) = row?;
        rep.turns += 1;
        total_ms += ms;
        rep.cost_cny += cost;
        let tools: Vec<serde_json::Value> = serde_json::from_str(&tools).unwrap_or_default();
        if !tools.is_empty() {
            rep.with_tools += 1;
        }
        for t in &tools {
            let e = by_tool
                .entry(t["name"].as_str().unwrap_or("?").to_string())
                .or_default();
            e.0 += 1;
            rep.tool_calls += 1;
            if t["isError"].as_bool() == Some(true) {
                e.1 += 1;
                rep.tool_errors += 1;
            }
        }
        if let Ok(serde_json::Value::Object(p)) = serde_json::from_str(&patches) {
            if let Some(ctx) = p.get("context").filter(|v| v.is_object()) {
                rep.measured_turns += 1;
                *rep.modes
                    .entry(ctx["mode"].as_str().unwrap_or("unknown").to_owned())
                    .or_default() += 1;
                for key in [
                    "systemChars",
                    "promptChars",
                    "historyChars",
                    "toolCount",
                    "toolChars",
                    "inputTokens",
                    "cachedTokens",
                    "outputTokens",
                ] {
                    *rep.context_totals.entry(key.to_owned()).or_default() +=
                        ctx[key].as_i64().unwrap_or_default();
                }
                if ctx["expanded"] == true {
                    *rep.context_totals.entry("expanded".into()).or_default() += 1;
                }
            }
            for (k, v) in p {
                if v.as_bool() == Some(true) {
                    *rep.patches.entry(k).or_default() += 1;
                }
            }
        }
    }
    rep.avg_ms = if rep.turns > 0 {
        total_ms / rep.turns
    } else {
        0
    };
    rep.tools = by_tool.into_iter().map(|(k, (c, e))| (k, c, e)).collect();
    rep.tools.sort_by(|a, b| b.1.cmp(&a.1).then(a.0.cmp(&b.0)));
    Ok(rep)
}

impl ChatTraceReport {
    pub fn to_text(&self) -> String {
        let pct = |n: i64| {
            if self.turns > 0 {
                n * 100 / self.turns
            } else {
                0
            }
        };
        let mut s = format!(
            "对话 {} 轮（用了工具的 {}），工具调用 {} 次、出错 {} 次，平均 {} ms，花费 ¥{:.4}\n",
            self.turns,
            self.with_tools,
            self.tool_calls,
            self.tool_errors,
            self.avg_ms,
            self.cost_cny
        );
        if self.measured_turns > 0 {
            let total = |key: &str| self.context_totals.get(key).copied().unwrap_or_default();
            let avg = |key: &str| total(key) / self.measured_turns;
            s += &format!(
                "上下文采样 {} 轮 {:?}，补载 {} 轮。首请求平均字符：系统 {}，本轮 {}，历史 {}，工具 {}（平均 {} 个）。累计输入 {} token，其中缓存 {}，输出 {}。\n",
                self.measured_turns,
                self.modes,
                total("expanded"),
                avg("systemChars"),
                avg("promptChars"),
                avg("historyChars"),
                avg("toolChars"),
                avg("toolCount"),
                total("inputTokens"),
                total("cachedTokens"),
                total("outputTokens")
            );
        }
        if self.patches.is_empty() {
            s += "后处理修补：没有触发\n";
        } else {
            s += "后处理修补（触发的轮数，占比）：\n";
            for (k, n) in &self.patches {
                s += &format!("  {k:<16} {n:>4}  {}%\n", pct(*n));
            }
        }
        for (name, calls, errors) in &self.tools {
            s += &format!("  工具 {name:<28} {calls:>4} 次，出错 {errors}\n");
        }
        s
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rec(method: Method, action: serde_json::Value, reason: &str) -> StepRecord {
        StepRecord {
            step_path: "steps[0]".into(),
            intent: "发送按钮".into(),
            method,
            action,
            result: StepResult::Ok,
            reason: reason.into(),
            confidence: None,
            screenshot: None,
            ms: 900,
            cost_cny: 0.0,
        }
    }

    #[test]
    fn an_ask_keeps_what_the_phone_showed_and_says_where() {
        let s = Store::memory().unwrap();
        s.conn()
            .execute_batch(
                "INSERT INTO phone(id, name, region, endpoint) VALUES ('B', 'B', 'cn', 'adb:x');",
            )
            .unwrap();
        let dir = std::env::temp_dir().join(format!("loop-ask-shot-{}", new_id("t")));
        let log = RunLog::start(
            &s,
            NewRun {
                phone_id: "B",
                account_id: None,
                job_id: None,
                skill_id: "errand",
                skill_version: 0,
                priority: 0,
            },
            Some(&dir),
        )
        .unwrap();
        let png = [0x89, b'P', b'N', b'G', 1, 2, 3];
        let id = log
            .ask("B", AskKind::Login, "要重新登录", "x", Some(&png))
            .unwrap();
        let payload: String = s
            .conn()
            .query_row("SELECT payload FROM ask WHERE id=?1", [&id], |r| r.get(0))
            .unwrap();
        let p: serde_json::Value = serde_json::from_str(&payload).unwrap();
        let path = p["shot"].as_str().expect("payload.shot");
        assert!(
            path.starts_with(dir.to_str().unwrap()) && path.ends_with(&format!("ask-{id}.png")),
            "{path}"
        );
        assert_eq!(
            std::fs::read(path).unwrap(),
            png,
            "the file is what the phone showed"
        );
        // No picture (the phone gave none) or nowhere to keep it: the ask is still opened, with nothing in the payload.
        let id2 = log.ask("B", AskKind::Login, "t", "x", None).unwrap();
        let none: String = s
            .conn()
            .query_row("SELECT payload FROM ask WHERE id=?1", [&id2], |r| r.get(0))
            .unwrap();
        assert_eq!(none, "{}");
        let same = log.ask("B", AskKind::Login, "same", "first", None).unwrap();
        let same_again = log
            .ask("B", AskKind::Login, "same", "updated", None)
            .unwrap();
        assert_eq!(same, same_again);
        let body: String = s
            .conn()
            .query_row("SELECT body FROM ask WHERE id=?1", [&same], |r| r.get(0))
            .unwrap();
        assert_eq!(body, "updated");
        let log2 = RunLog::start(
            &s,
            NewRun {
                phone_id: "B",
                account_id: None,
                job_id: None,
                skill_id: "errand",
                skill_version: 0,
                priority: 0,
            },
            None,
        )
        .unwrap();
        let id3 = log2.ask("B", AskKind::Login, "t", "x", Some(&png)).unwrap();
        let none: String = s
            .conn()
            .query_row("SELECT payload FROM ask WHERE id=?1", [&id3], |r| r.get(0))
            .unwrap();
        assert_eq!(none, "{}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn model_calls_land_on_their_step() {
        let s = Store::memory().unwrap();
        s.conn()
            .execute_batch(
                "INSERT INTO phone(id, name, region, endpoint) VALUES ('B', 'B', 'cn', 'adb:x');",
            )
            .unwrap();
        let mut log = RunLog::start(
            &s,
            NewRun {
                phone_id: "B",
                account_id: None,
                job_id: None,
                skill_id: "xhs.reply_comments",
                skill_version: 1,
                priority: 0,
            },
            None,
        )
        .unwrap();
        log.step(&rec(
            Method::Auto,
            serde_json::json!({ "type": "tap", "x": 10, "y": 20 }),
            "",
        ))
        .unwrap();
        log.ai_failed(300);
        log.ledger("locate", "qwen-vl", None, 0.01, 1200).unwrap();
        log.step(&rec(
            Method::Vision,
            serde_json::json!({ "image": true, "x": 5, "y": 6 }),
            "看屏幕（截图）：右下角的发送（置信度 0.93）",
        ))
        .unwrap();
        let t = trace(&s, &log.run_id).unwrap();
        assert!(!t[0].used_ai && t[0].ai_calls == 0);
        assert_eq!(t[0].summary, "按脚本点了「发送按钮」（10, 20）");
        assert!(t[1].used_ai);
        assert_eq!(
            (t[1].ai_model.as_deref(), t[1].ai_ms, t[1].ai_calls),
            (Some("qwen-vl"), 1500, 2)
        );
        assert_eq!(
            t[1].summary,
            "按选择器没找到「发送按钮」，交给模型（qwen-vl）看截图找到了（5, 6）：右下角的发送"
        );
        let step: i64 = s
            .conn()
            .query_row("SELECT step_seq FROM ledger", [], |r| r.get(0))
            .unwrap();
        assert_eq!(step, 2, "the call belongs to the step it ran in");
    }

    #[test]
    fn summaries_read_like_sentences() {
        assert_eq!(
            summarize(
                "ai",
                r#"{"cap":"reply"}"#,
                "ok",
                "reply：谢谢喜欢",
                "",
                Some("deepseek")
            ),
            "模型（deepseek）写回复：reply：谢谢喜欢"
        );
        assert_eq!(
            summarize(
                "auto",
                r#"{"type":"text","chars":12}"#,
                "ok",
                "",
                "评论框",
                None
            ),
            "按脚本在「评论框」输入了 12 个字"
        );
        assert_eq!(
            summarize("auto", "null", "skip", "已处理过", "", None),
            "跳过：已处理过"
        );
        assert_eq!(
            summarize("auto", "null", "ok", "then", "", None),
            "按脚本执行"
        );
        assert_eq!(
            summarize(
                "auto",
                r#"{"type":"tap","x":1,"y":2}"#,
                "ok",
                "",
                "底部的「我」",
                None
            ),
            "按脚本点了底部的「我」（1, 2）"
        );
    }
}

#[cfg(test)]
mod chat_trace_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn chat_traces_add_up_to_tool_errors_and_repair_rates() {
        let s = Store::memory().unwrap();
        let t = crate::chat::new_thread(&s, "t", &[]).unwrap();
        let trace = |tools: serde_json::Value, patches: serde_json::Value| json!({ "harness": "pi", "ms": 1000, "turns": 2, "tools": tools, "patches": patches });
        record_chat_trace(&s, &t, "m1", "m", 0.01, &trace(json!([{ "name": "get_phone", "ms": 5, "isError": false }, { "name": "run_skill", "ms": 9, "isError": true }]), json!({ "actionAdded": true, "promisesCut": false,"context":{"mode":"account","inputTokens":800,"cachedTokens":250,"toolCount":7,"expanded":true} }))).unwrap();
        record_chat_trace(
            &s,
            &t,
            "m2",
            "m",
            0.02,
            &trace(
                json!([{ "name": "get_phone", "ms": 4, "isError": false }]),
                json!({}),
            ),
        )
        .unwrap();
        // A turn without tools, and a trace missing its fields, still count as turns.
        record_chat_trace(&s, &t, "m3", "m", 0.0, &json!({})).unwrap();
        let r = chat_trace_report(&s, 0).unwrap();
        assert_eq!(
            (r.turns, r.with_tools, r.tool_calls, r.tool_errors),
            (3, 2, 3, 1)
        );
        assert_eq!(r.measured_turns, 1);
        assert_eq!(r.context_totals["inputTokens"], 800);
        assert_eq!(r.context_totals["expanded"], 1);
        assert!(r.to_text().contains("缓存 250"));
        assert_eq!(r.patches.get("actionAdded"), Some(&1));
        assert!(
            !r.patches.contains_key("promisesCut"),
            "a repair that did not happen is not counted"
        );
        assert_eq!(r.tools[0], ("get_phone".to_string(), 2, 0));
        assert!(r.to_text().contains("actionAdded"));
        // Deleting the thread takes its traces with it.
        s.conn()
            .execute("DELETE FROM thread WHERE id = ?1", params![t])
            .unwrap();
        assert_eq!(chat_trace_report(&s, 0).unwrap().turns, 0);
    }
}
