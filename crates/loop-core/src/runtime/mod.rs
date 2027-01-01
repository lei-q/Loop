//! Skill runtime: runs a [`Skill`] step by step through the [`Gateway`].
//!
//! For each element-finding step: observe → match selector → act → (for input/commit) verify.
//! When a selector stops matching, the vision fallback asks the agent to locate the step's
//! `intent`; on success the action runs and a reviewable selector patch is recorded.

mod comments;
mod prompt;

use crate::agent::{Agent, LocateRequest};
use crate::gateway::{GateError, Gateway};
use crate::phone::Phone;
use crate::policy::{AskKind, Trust, decide_commit};
use crate::runlog::{Method, RunLog, StepRecord, StepResult};
use crate::selector::{Near, Selector, parse_count};
use crate::skill::*;
use anyhow::{Result, anyhow};
use base64::Engine;
use loop_device::device::{Action, Observation, ObserveMode};
use loop_device::uitree::{Node, UiTree};
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::time::{Duration, Instant};

const DEFAULT_TIMEOUT: Duration = Duration::from_secs(8);
const POLL: Duration = Duration::from_millis(400);
/// Below this, a vision answer is not trusted enough to act on.
const MIN_CONFIDENCE: f64 = 0.6;

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum Outcome {
    Done {
        result: Value,
    },
    /// Stopped for the user ("需要你").
    Waiting {
        ask_id: String,
        kind: AskKind,
        reason: String,
    },
    /// The user took the phone over.
    Interrupted,
    /// Gave the phone to higher-priority work at a safe point; resume later.
    Yielded {
        checkpoint: Value,
    },
    Failed {
        step: String,
        reason: String,
    },
}

pub struct RunOptions {
    pub phone_id: String,
    pub trust: Trust,
    /// A direct or recurring delegation from the conversation.
    pub chat_task: bool,
    /// Commit targets the user already confirmed (the send run after 确认).
    pub confirmed: Vec<String>,
    /// Variables available to templates, e.g. a draft text.
    pub vars: BTreeMap<String, Value>,
    /// Save a screenshot per step for the trace (costs ~0.3–0.5 s each).
    pub screenshots: bool,
    /// Set by the orchestrator when higher-priority work waits for this phone. Checked at
    /// safe points (after each `foreach` element marked `checkpoint`).
    pub yield_flag: Option<std::sync::Arc<std::sync::atomic::AtomicBool>>,
    /// Checkpoint of a previous yielded run: `foreach` keys already done are skipped.
    pub resume: Option<Value>,
}

impl Default for RunOptions {
    fn default() -> Self {
        Self {
            phone_id: String::new(),
            trust: Trust::Confirm,
            chat_task: false,
            confirmed: vec![],
            vars: BTreeMap::new(),
            screenshots: false,
            yield_flag: None,
            resume: None,
        }
    }
}

enum Flow {
    Next,
    /// `next`: leave the current foreach element.
    SkipItem,
    Stop(Outcome),
}

fn step_record(
    path: &str,
    intent: &str,
    method: Method,
    action: Value,
    result: StepResult,
    reason: &str,
    ms: u64,
) -> StepRecord {
    StepRecord {
        step_path: path.into(),
        intent: intent.into(),
        method,
        action,
        result,
        reason: reason.into(),
        confidence: None,
        screenshot: None,
        ms,
        cost_cny: 0.0,
    }
}

pub struct Runtime<'a, P: Phone, A: Agent> {
    gw: &'a Gateway<P>,
    agent: &'a A,
    log: RunLog<'a>,
    skill: &'a Skill,
    opts: RunOptions,
    vars: BTreeMap<String, Value>,
    vision_used: u32,
    obs: Option<Observation>,
    comment_frame: Option<image::DynamicImage>,
    /// Current `foreach` element (innermost loop) and collected outputs per loop.
    item: Option<Node>,
    /// Text labels just above the current element (closest first), as `item.above1..`,
    /// and the clickable one farthest up (`item.author`).
    item_above: Vec<String>,
    /// First text inside the current `foreach` element (a card's title): `{item.inner}`.
    item_inner: Option<String>,
    item_author: Option<String>,
    emits: Vec<Vec<Value>>,
    /// The skill switched to ADBKeyboard; switch back when the run ends.
    keyboard_switched: bool,
    started: Instant,
    /// True while `obs` still reflects the screen (no action since it was taken). Read / if
    /// steps reuse it instead of paying ~2 s for another UI dump.
    fresh: bool,
    /// Self-healing rounds spent (popups closed, back / relaunch), against `budget.recover_rounds`.
    recover_used: u32,
    triage_used: u32,
    /// Selectors the vision fallback found in earlier runs (normalized step path -> old, new).
    learned: std::collections::HashMap<String, Vec<(Selector, Selector)>>,
    /// How the last `locate` found its element, when not by the step's own selector.
    last_how: Option<String>,
    /// Running the skill's `recover` steps: don't heal recursively.
    recovering: bool,
    /// Attach a screenshot to the next recorded step even when `opts.screenshots` is off
    /// (failures, self-healing, vision).
    shot_next: bool,
}

impl<'a, P: Phone, A: Agent> Runtime<'a, P, A> {
    pub fn new(
        gw: &'a Gateway<P>,
        agent: &'a A,
        log: RunLog<'a>,
        skill: &'a Skill,
        opts: RunOptions,
    ) -> Self {
        let mut vars = opts.vars.clone();
        // A publish run's post (title, body, media count) as `{post.*}`.
        if let Some(content) = opts
            .resume
            .as_ref()
            .and_then(|r| r.get("send"))
            .and_then(|s| s.get("content"))
        {
            vars.insert("post".into(), content.clone());
        }
        let learned = crate::runlog::learned_selectors(log.store(), &skill.id, skill.version)
            .unwrap_or_else(|e| {
                log::warn!("learned selectors: {e:#}");
                Default::default()
            });
        Self {
            learned,
            last_how: None,
            gw,
            agent,
            log,
            skill,
            opts,
            vars,
            vision_used: 0,
            obs: None,
            comment_frame: None,
            item: None,
            item_above: vec![],
            item_inner: None,
            item_author: None,
            emits: vec![],
            keyboard_switched: false,
            started: Instant::now(),
            fresh: false,
            recover_used: 0,
            triage_used: 0,
            recovering: false,
            shot_next: false,
        }
    }

    pub fn run_id(&self) -> &str {
        &self.log.run_id
    }

    pub async fn run(mut self) -> Outcome {
        let flow = if self.log.unresolved_submit().unwrap_or(true) {
            Ok(Flow::Stop(Outcome::Failed {
                step: "提交".into(),
                reason: "上次提交结果未知，请先核对记录".into(),
            }))
        } else if let Some(path) = &self.skill.prompt {
            match self.run_prompt(path).await {
                Ok(outcome) => Ok(Flow::Stop(outcome)),
                Err(error) => Ok(self.on_gate_error(error, "skill").await),
            }
        } else {
            let steps = self.skill.steps.clone();
            self.run_steps(&steps, "steps").await
        };
        let outcome = match flow {
            Ok(Flow::Next | Flow::SkipItem) => Outcome::Done {
                result: Value::Null,
            },
            Ok(Flow::Stop(o)) => o,
            Err(e) => Outcome::Failed {
                step: "?".into(),
                reason: format!("{e:#}"),
            },
        };
        let outcome = if self.log.unresolved_submit().unwrap_or(true) {
            Outcome::Failed {
                step: "核实提交".into(),
                reason: "提交结果未知，请核对原会话或已发布作品。未自动重试".into(),
            }
        } else {
            outcome
        };
        if self.keyboard_switched {
            // Bypass the takeover check: giving the user their keyboard back is always fine.
            if let Err(e) = self
                .gw
                .phone_ref()
                .act(&Action::Keyboard {
                    ime: "restore".into(),
                })
                .await
            {
                log::warn!("could not restore keyboard: {e:#}");
            }
        }
        let (status, err) = match &outcome {
            Outcome::Done { .. } => ("done", None),
            Outcome::Waiting { reason, .. } => ("waiting", Some(reason.clone())),
            Outcome::Interrupted => ("yielded", Some("taken over".to_string())),
            Outcome::Yielded { .. } => ("yielded", Some("preempted".to_string())),
            Outcome::Failed { step, reason } => ("failed", Some(format!("{step}: {reason}"))),
        };
        if let Err(e) = self.log.end(status, err.as_deref()) {
            log::error!("could not close run {}: {e:#}", self.log.run_id);
        }
        outcome
    }

    fn run_steps<'s>(
        &'s mut self,
        steps: &'s [Step],
        path: &'s str,
    ) -> crate::phone::BoxFut<'s, Result<Flow>>
    where
        P: 's,
        A: 's,
    {
        Box::pin(async move {
            for (i, step) in steps.iter().enumerate() {
                let p = format!("{path}[{i}]");
                if self.log.steps_logged() >= self.skill.budget.steps {
                    return Ok(Flow::Stop(Outcome::Failed {
                        step: p,
                        reason: "step budget exhausted".into(),
                    }));
                }
                // Steps that don't touch the phone (sleep, reads from the last screen) never reach
                // the gateway, so check the takeover here too: the user must get the phone at once.
                if self.gw.takeover().is_held() {
                    return Ok(self
                        .on_gate_error(StepError::Gate(GateError::TakenOver), &p)
                        .await);
                }
                let flow = match self.step(step, &p).await {
                    Ok(f) => f,
                    Err(e) => self.on_gate_error(e, &p).await,
                };
                match flow {
                    Flow::Next => {}
                    other => return Ok(other),
                }
            }
            Ok(Flow::Next)
        })
    }

    async fn on_gate_error(&mut self, e: StepError, path: &str) -> Flow {
        match e {
            StepError::Gate(GateError::TakenOver) => {
                self.record(step_record(
                    path,
                    "",
                    Method::Human,
                    json!(null),
                    StepResult::Blocked,
                    "user took over",
                    0,
                ));
                Flow::Stop(Outcome::Interrupted)
            }
            StepError::Gate(GateError::HumanOnly(hit)) => {
                let reason = format!("屏幕出现「{}」", hit.word);
                // The gateway is frozen now; take the evidence straight from the phone.
                self.obs = Some(self.gw.phone_ref().observe(ObserveMode::Both).await);
                self.shot_next = true;
                self.record(step_record(
                    path,
                    "",
                    Method::Auto,
                    json!(null),
                    StepResult::Blocked,
                    &reason,
                    0,
                ));
                let title = match hit.kind {
                    AskKind::Verify => "需要你完成验证",
                    AskKind::Pay => "需要你付款",
                    AskKind::Face => "需要你本人验证",
                    _ => "需要你重新登录",
                };
                let shot = self.obs.as_ref().and_then(|o| o.screenshot.clone());
                match self.log.ask(
                    &self.opts.phone_id,
                    hit.kind,
                    title,
                    &reason,
                    shot.as_deref(),
                ) {
                    Ok(id) => Flow::Stop(Outcome::Waiting {
                        ask_id: id,
                        kind: hit.kind,
                        reason,
                    }),
                    Err(e) => Flow::Stop(Outcome::Failed {
                        step: path.into(),
                        reason: format!("{e:#}"),
                    }),
                }
            }
            StepError::Gate(GateError::CommitDenied { kind, button }) => {
                let reason = format!("网关拒绝了未获放行的「{kind}」提交（{button}）");
                self.record(step_record(
                    path,
                    "",
                    Method::Auto,
                    json!(null),
                    StepResult::Blocked,
                    &reason,
                    0,
                ));
                Flow::Stop(Outcome::Failed {
                    step: path.into(),
                    reason,
                })
            }
            StepError::Gate(GateError::Device(e)) | StepError::Other(e) => {
                let reason = format!("{e:#}");
                // What the phone showed when it went wrong (the gateway may be the problem, so
                // ask the phone directly).
                let obs = self.gw.phone_ref().observe(ObserveMode::Both).await;
                if obs.screenshot.is_some() {
                    self.obs = Some(obs);
                    self.shot_next = true;
                }
                self.record(step_record(
                    path,
                    "",
                    Method::Auto,
                    json!(null),
                    StepResult::Fail,
                    &reason,
                    0,
                ));
                Flow::Stop(Outcome::Failed {
                    step: path.into(),
                    reason,
                })
            }
        }
    }

    fn record(&mut self, mut rec: StepRecord) {
        let want_shot = std::mem::take(&mut self.shot_next);
        if self.opts.screenshots || want_shot {
            rec.screenshot = self
                .obs
                .as_ref()
                .and_then(|o| o.screenshot.as_deref())
                .and_then(|png| self.log.save_screenshot(png));
        }
        if let Err(e) = self.log.step(&rec) {
            log::error!("run log write failed: {e:#}");
        }
    }

    async fn look(&mut self) -> Result<&UiTree, StepError> {
        self.comment_frame = None;
        let mode = if self.opts.screenshots
            || self.skill.prompt.is_some()
            || self.skill.id == "xhs.reply_comments"
        {
            ObserveMode::Both
        } else {
            ObserveMode::Tree
        };
        let obs = self.gw.observe(mode).await?;
        if obs.tree.is_none() {
            let err = obs.tree_error.clone().unwrap_or_default();
            self.obs = Some(obs);
            return Err(StepError::Other(anyhow!("ui dump failed: {err}")));
        }
        self.obs = Some(obs);
        self.fresh = true;
        Ok(self.obs.as_ref().unwrap().tree.as_ref().unwrap())
    }

    /// Poll until any selector matches. Returns (selector index, node) or None on timeout.
    /// A failed UI dump while polling just retries.
    /// The skill's `max_minutes` has passed: loops wind down.
    fn out_of_time(&self) -> bool {
        self.skill
            .budget
            .max_minutes
            .is_some_and(|m| self.started.elapsed().as_secs_f64() >= m * 60.0)
    }

    async fn wait_for(
        &mut self,
        sels: &[&Selector],
        timeout: Duration,
    ) -> Result<Option<(usize, Node)>, StepError> {
        let deadline = Instant::now() + timeout;
        loop {
            match self.look().await {
                Ok(tree) => {
                    for (i, s) in sels.iter().enumerate() {
                        if let Some(n) = s.find(tree) {
                            return Ok(Some((i, n.clone())));
                        }
                    }
                }
                Err(StepError::Other(e)) => log::debug!("wait: {e:#}"),
                Err(e) => return Err(e),
            }
            if Instant::now() >= deadline {
                return Ok(None);
            }
            tokio::time::sleep(POLL).await;
        }
    }

    async fn wait_gone(&mut self, sel: &Selector, timeout: Duration) -> Result<bool, StepError> {
        let deadline = Instant::now() + timeout;
        loop {
            if let Ok(tree) = self.look().await
                && sel.find(tree).is_none()
            {
                return Ok(true);
            }
            if Instant::now() >= deadline {
                return Ok(false);
            }
            tokio::time::sleep(POLL).await;
        }
    }

    /// Learned replacements for `sels` at this step: (index of the selector replaced, new one).
    fn learned_for(&self, path: &str, sels: &[&Selector]) -> Vec<(usize, Selector)> {
        let Some(list) = self.learned.get(&crate::runlog::normalize_path(path)) else {
            return vec![];
        };
        let mut out = vec![];
        for (old, new) in list {
            if let Some(i) = sels.iter().position(|s| *s == old)
                && !sels.contains(&new)
                && !out.iter().any(|(_, n)| n == new)
            {
                out.push((i, new.clone()));
            }
        }
        out
    }

    /// Close a popup covering the screen, if there is one: the skill's `popups` rules and system
    /// dialogs always; ads / update prompts / guides only when `generic` (a step is stuck).
    /// Returns true when it tapped something.
    async fn dismiss_popup(&mut self, path: &str, generic: bool) -> Result<bool, StepError> {
        if self.recover_used >= self.skill.budget.recover_rounds {
            return Ok(false);
        }
        let tree = match self.look_retry().await {
            Ok(t) => t,
            Err(StepError::Other(_)) => return Ok(false),
            Err(e) => return Err(e),
        };
        let fg = self
            .obs
            .as_ref()
            .and_then(|o| o.foreground_package().map(String::from));
        let commits: Vec<Selector> = self
            .skill
            .commit_buttons()
            .into_iter()
            .map(|(_, s)| s)
            .collect();
        let Some(hit) =
            crate::popups::find(&tree, fg.as_deref(), &self.skill.popups, &commits, generic)
        else {
            return Ok(false);
        };
        self.recover_used += 1;
        let t0 = Instant::now();
        // Evidence for the trace: what covered the screen.
        self.ensure_screenshot().await;
        let ms = self.act(&Action::Tap { x: hit.x, y: hit.y }).await?;
        self.shot_next = true;
        self.record(step_record(
            &format!("{path}.recover"),
            "",
            Method::Auto,
            json!({ "type": "recover", "how": "popup", "button": hit.button, "x": hit.x, "y": hit.y }),
            StepResult::Ok,
            &format!("自愈：{}，点了「{}」", hit.why, hit.button),
            (t0.elapsed().as_millis() as u64).max(ms),
        ));
        tokio::time::sleep(Duration::from_millis(800)).await;
        Ok(true)
    }

    /// The expected element is not on screen. Try to heal and look again (3 s each round):
    /// close a popup; with `deep`, also get back into the app when the phone is somewhere else
    /// (back once, then relaunch and run the skill's `recover` steps). `deep: false` is for
    /// optional steps, where the element may simply not exist.
    async fn recover(
        &mut self,
        path: &str,
        intent: &str,
        sels: &[&Selector],
        deep: bool,
    ) -> Result<Option<(usize, Node)>, StepError> {
        if self.recovering || sels.is_empty() {
            return Ok(None);
        }
        let (mut backed, mut relaunched) = (false, false);
        for _ in 0..3 {
            if self.recover_used >= self.skill.budget.recover_rounds {
                break;
            }
            // Optional steps: the element may just not be there, so never press a page's own
            // 「关闭」/「跳过」; only the skill's rules and system dialogs.
            let mut acted = self.dismiss_popup(path, deep).await?;
            if !acted && deep {
                let pkg = self.obs.as_ref().and_then(|o| {
                    o.foreground_package()
                        .map(String::from)
                        .or_else(|| o.tree.as_ref().and_then(|t| t.package().map(String::from)))
                });
                let off = pkg
                    .as_deref()
                    .is_some_and(|p| p != self.skill.app && !crate::popups::is_system_package(p));
                if off && !(backed && relaunched) {
                    self.recover_used += 1;
                    let t0 = Instant::now();
                    let app = self.skill.app.clone();
                    let (action, how) = if !backed {
                        backed = true;
                        (Action::Back, "back")
                    } else {
                        relaunched = true;
                        (
                            Action::Launch {
                                package: app.clone(),
                            },
                            "relaunch",
                        )
                    };
                    self.ensure_screenshot().await;
                    self.act(&action).await?;
                    self.shot_next = true;
                    let what = if how == "back" {
                        "按了返回"
                    } else {
                        "重新打开了 App"
                    };
                    let reason = format!(
                        "自愈：手机停在 {}，不是 {app}，{what}",
                        pkg.unwrap_or_default()
                    );
                    self.record(step_record(
                        &format!("{path}.recover"),
                        "",
                        Method::Auto,
                        json!({ "type": "recover", "how": how }),
                        StepResult::Ok,
                        &reason,
                        t0.elapsed().as_millis() as u64,
                    ));
                    if how == "relaunch" {
                        tokio::time::sleep(Duration::from_secs(3)).await;
                        let skill = self.skill;
                        if !skill.recover.is_empty() {
                            self.recovering = true;
                            let r = self.run_steps(&skill.recover, "recover").await;
                            self.recovering = false;
                            if let Err(e) = r {
                                log::debug!("recover steps: {e:#}");
                            }
                        }
                    } else {
                        tokio::time::sleep(Duration::from_millis(800)).await;
                    }
                    acted = true;
                }
            }
            if !acted && deep {
                acted = self.triage(path, intent, sels).await?;
            }
            if !acted {
                break;
            }
            if let Some(hit) = self.wait_for(sels, Duration::from_secs(3)).await? {
                return Ok(Some(hit));
            }
        }
        Ok(None)
    }

    /// Last resort while healing: ask the model what is in the way and do the one action it
    /// suggests (tap / back / wait). Never taps a commit button or anything on the never-tap
    /// list. Returns true when it did something.
    async fn triage(
        &mut self,
        path: &str,
        intent: &str,
        sels: &[&Selector],
    ) -> Result<bool, StepError> {
        if self.triage_used >= self.skill.budget.triage_calls
            || self.recover_used >= self.skill.budget.recover_rounds
        {
            return Ok(false);
        }
        let obs = self.gw.observe(ObserveMode::Both).await?;
        let tree = obs.tree.clone().unwrap_or_default();
        if obs.tree.is_none() && obs.screenshot.is_none() {
            return Ok(false);
        }
        let (w, h) = png_size(obs.screenshot.as_deref()).unwrap_or((
            tree.root_bounds().right.max(0) as u32,
            tree.root_bounds().bottom.max(0) as u32,
        ));
        let image = obs
            .screenshot
            .as_deref()
            .and_then(|png| crate::agent::model_image(png).ok());
        let scale = image.as_ref().map(|(_, s)| *s).unwrap_or(1.0);
        let foreground = obs.foreground_package().map(String::from);
        self.obs = Some(obs);
        self.fresh = true;
        let goal = intent.to_string();
        let req = crate::agent::TriageRequest {
            goal,
            expect: sels
                .iter()
                .map(|s| s.describe())
                .collect::<Vec<_>>()
                .join(" | "),
            app: self.skill.app.clone(),
            foreground,
            tree: tree.to_lines(),
            screenshot_b64: image
                .as_ref()
                .map(|(jpg, _)| base64::engine::general_purpose::STANDARD.encode(jpg)),
            screenshot_mime: image.as_ref().map(|_| "image/jpeg".to_string()),
            screen_w: (w as f64 / scale).round() as u32,
            screen_h: (h as f64 / scale).round() as u32,
            account_id: self.log.account_id.clone(),
            run_id: self.log.run_id.clone(),
        };
        self.triage_used += 1;
        let rpath = format!("{path}.recover");
        let start = Instant::now();
        let res = match self.agent.triage(&req).await {
            Ok(r) => r,
            Err(e) => {
                let ms = start.elapsed().as_millis() as u64;
                self.log.ai_failed(ms);
                self.shot_next = true;
                self.record(step_record(
                    &rpath,
                    &req.goal,
                    Method::Vision,
                    json!({ "type": "triage" }),
                    StepResult::Fail,
                    &clip(&format!("看屏幕不可用：{e:#}"), 160),
                    ms,
                ));
                return Ok(false);
            }
        };
        let ms = start.elapsed().as_millis() as u64;
        match &res.model {
            Some(model) => {
                if let Err(e) =
                    self.log
                        .ledger("triage", model, res.usage.as_ref(), res.cost_cny, ms)
                {
                    log::warn!("ledger write failed: {e:#}");
                }
            }
            None => self.log.ai_failed(ms),
        }
        let point = match (
            res.node.and_then(|i| crate::selector::tap_target(&tree, i)),
            res.x,
            res.y,
        ) {
            (Some(n), _, _) => Some(n.bounds.center()),
            (None, Some(x), Some(y)) => {
                let (dx, dy) = (
                    (x as f64 * scale).round() as i32,
                    (y as f64 * scale).round() as i32,
                );
                (dx >= 0 && dy >= 0 && (dx as u32) < w && (dy as u32) < h).then_some((dx, dy))
            }
            _ => None,
        };
        let sure = res.confidence >= MIN_CONFIDENCE;
        let mut why = format!(
            "判断卡住原因：{}（{}，置信度 {:.2}）",
            res.reason, res.state, res.confidence
        );
        let action = match (res.action.as_str(), point) {
            _ if !sure => None,
            ("tap", Some((x, y))) => match self.forbidden_at(&tree, x, y) {
                Some(label) => {
                    why.push_str(&format!("；不点「{label}」"));
                    None
                }
                None => Some(Action::Tap { x, y }),
            },
            ("back", _) => Some(Action::Back),
            ("wait", _) => {
                tokio::time::sleep(Duration::from_secs(2)).await;
                why.push_str("；等了 2 秒");
                self.shot_next = true;
                self.record(StepRecord {
                    confidence: Some(res.confidence),
                    cost_cny: res.cost_cny,
                    ..step_record(
                        &rpath,
                        &req.goal,
                        Method::Vision,
                        json!({ "type": "triage", "state": res.state, "action": "wait" }),
                        StepResult::Ok,
                        &why,
                        ms,
                    )
                });
                self.recover_used += 1;
                return Ok(true);
            }
            _ => None,
        };
        self.shot_next = true;
        let Some(action) = action else {
            self.record(StepRecord {
                confidence: Some(res.confidence),
                cost_cny: res.cost_cny,
                ..step_record(
                    &rpath,
                    &req.goal,
                    Method::Vision,
                    json!({ "type": "triage", "state": res.state, "action": res.action }),
                    StepResult::Skip,
                    &why,
                    ms,
                )
            });
            return Ok(false);
        };
        self.record(StepRecord {
            confidence: Some(res.confidence),
            cost_cny: res.cost_cny,
            ..step_record(
                &rpath,
                &req.goal,
                Method::Vision,
                json!({ "type": "triage", "state": res.state, "do": action }),
                StepResult::Ok,
                &why,
                ms,
            )
        });
        self.recover_used += 1;
        self.act(&action).await?;
        tokio::time::sleep(Duration::from_millis(800)).await;
        Ok(true)
    }

    /// Label of a commit / never-tap button under (x, y), if any.
    fn forbidden_at(&self, tree: &UiTree, x: i32, y: i32) -> Option<String> {
        let inside = |n: &Node| {
            n.bounds.left <= x && x < n.bounds.right && n.bounds.top <= y && y < n.bounds.bottom
        };
        let guards = self
            .skill
            .commit_buttons()
            .into_iter()
            .chain(crate::explore::never_tap_buttons());
        for (_, sel) in guards {
            if let Some(n) = sel.find_all(tree).into_iter().find(|n| inside(n)) {
                return Some(if n.text.trim().is_empty() {
                    n.desc.clone()
                } else {
                    n.text.clone()
                });
            }
        }
        None
    }

    /// Ask the model where `intent` is on the current screen: first from the UI tree text only
    /// (cheap, ~800 tokens), then with a downscaled screenshot if that fails. Each model call
    /// counts against the skill's vision budget. Records a selector patch on success.
    async fn vision_locate(
        &mut self,
        intent: &str,
        path: &str,
        failed_sel: Option<&Selector>,
    ) -> Result<Option<(i32, i32)>, StepError> {
        if intent.is_empty() {
            return Ok(None);
        }
        if self.vision_used >= self.skill.budget.vision_calls {
            let reason = format!(
                "看屏幕不可用：这次运行的看屏幕次数（{}）已用完",
                self.skill.budget.vision_calls
            );
            self.record(step_record(
                path,
                intent,
                Method::Vision,
                json!(null),
                StepResult::Skip,
                &reason,
                0,
            ));
            return Ok(None);
        }
        let obs = self.gw.observe(ObserveMode::Both).await?;
        // No UI tree (video / animated pages often fail to dump): the screenshot alone still works.
        let tree = obs.tree.clone().unwrap_or_default();
        let has_tree = obs.tree.is_some();
        if !has_tree && obs.screenshot.is_none() {
            return Ok(None);
        }
        let (w, h) = png_size(obs.screenshot.as_deref()).unwrap_or((
            tree.root_bounds().right.max(0) as u32,
            tree.root_bounds().bottom.max(0) as u32,
        ));
        let png = obs.screenshot.clone();
        self.obs = Some(obs);

        for with_image in [false, true] {
            if self.vision_used >= self.skill.budget.vision_calls {
                break;
            }
            if !with_image && !has_tree {
                continue;
            }
            // Send a small JPEG; the model answers in its pixel space, which we scale back.
            let image = if with_image {
                match png.as_deref().map(crate::agent::model_image) {
                    Some(Ok(v)) => Some(v),
                    Some(Err(e)) => {
                        log::warn!("screenshot not sent to model: {e:#}");
                        break;
                    }
                    None => break,
                }
            } else {
                None
            };
            let scale = image.as_ref().map(|(_, s)| *s).unwrap_or(1.0);
            let req = LocateRequest {
                intent: intent.into(),
                tree: tree.to_lines(),
                screenshot_b64: image
                    .as_ref()
                    .map(|(jpg, _)| base64::engine::general_purpose::STANDARD.encode(jpg)),
                screenshot_mime: image.as_ref().map(|_| "image/jpeg".to_string()),
                screen_w: (w as f64 / scale).round() as u32,
                screen_h: (h as f64 / scale).round() as u32,
                account_id: self.log.account_id.clone(),
                run_id: self.log.run_id.clone(),
            };
            self.vision_used += 1;
            if let Err(e) = self.log.vision_call() {
                log::warn!("could not count vision call: {e:#}");
            }
            let start = Instant::now();
            let res = match self.agent.locate(&req).await {
                Ok(r) => r,
                Err(e) => {
                    let ms = start.elapsed().as_millis() as u64;
                    self.log.ai_failed(ms);
                    self.record(step_record(
                        path,
                        intent,
                        Method::Vision,
                        json!({ "image": with_image }),
                        StepResult::Fail,
                        &format!("看屏幕失败：{e:#}"),
                        ms,
                    ));
                    continue;
                }
            };
            let ms = start.elapsed().as_millis() as u64;
            match &res.model {
                Some(model) => {
                    if let Err(e) =
                        self.log
                            .ledger("locate", model, res.usage.as_ref(), res.cost_cny, ms)
                    {
                        log::warn!("ledger write failed: {e:#}");
                    }
                }
                None => {
                    self.log.ai_failed(ms);
                    if !res.found {
                        // No model answered (none configured, no key, budget used up): say so
                        // instead of passing it off as "not found", and don't spend another try.
                        self.shot_next = true;
                        self.record(step_record(
                            path,
                            intent,
                            Method::Vision,
                            json!({ "image": with_image }),
                            StepResult::Fail,
                            &format!("看屏幕不可用：{}", res.reason),
                            ms,
                        ));
                        break;
                    }
                }
            }
            let node = res
                .node
                .and_then(|i| tree.nodes.get(i))
                .filter(|n| !n.bounds.is_empty());
            let target = res.node.and_then(|i| crate::selector::tap_target(&tree, i));
            let point = match (target, res.x, res.y) {
                (Some(n), _, _) => Some(n.bounds.center()),
                (None, Some(x), Some(y)) => {
                    let (dx, dy) = (
                        (x as f64 * scale).round() as i32,
                        (y as f64 * scale).round() as i32,
                    );
                    (dx >= 0 && dy >= 0 && (dx as u32) < w && (dy as u32) < h).then_some((dx, dy))
                }
                _ => None,
            };
            let ok = res.found && res.confidence >= MIN_CONFIDENCE && point.is_some();
            let how = if with_image { "截图" } else { "界面结构" };
            self.shot_next = true;
            let reason = format!(
                "看屏幕（{how}）：{}（置信度 {:.2}）",
                res.reason, res.confidence
            );
            self.record(StepRecord {
                confidence: Some(res.confidence),
                cost_cny: res.cost_cny,
                ..step_record(
                    path,
                    intent,
                    Method::Vision,
                    json!({
                        "image": with_image,
                        "node": res.node,
                        "x": point.map(|p| p.0),
                        "y": point.map(|p| p.1)
                    }),
                    if ok { StepResult::Ok } else { StepResult::Fail },
                    &reason,
                    ms,
                )
            });
            if !ok {
                continue;
            }
            if let (Some(n), Some(old)) = (node, failed_sel)
                && let Some(new_sel) = Selector::suggest_in(&tree, n)
            {
                let patch = json!({ "old": old, "new": new_sel, "intent": intent });
                if let Err(e) = self.log.patch(self.skill.version, path, &patch) {
                    log::warn!("could not record patch: {e:#}");
                }
            }
            return Ok(point);
        }
        Ok(None)
    }

    /// Find `sel` (waiting up to `timeout`), falling back to vision. Returns the tap point.
    async fn locate(
        &mut self,
        sel: &Selector,
        intent: &str,
        timeout: Duration,
        path: &str,
    ) -> Result<Option<(i32, i32, Method)>, StepError> {
        self.last_how = None;
        let extra = self.learned_for(path, &[sel]);
        let mut all: Vec<&Selector> = vec![sel];
        all.extend(extra.iter().map(|(_, s)| s));
        if let Some((i, n)) = self.wait_for(&all, timeout).await? {
            if i > 0 {
                self.last_how = Some(format!("{}（上次看屏幕学到的）", all[i].describe()));
            }
            let (x, y) = n.bounds.center();
            return Ok(Some((x, y, Method::Auto)));
        }
        if let Some((_, n)) = self.recover(path, intent, &[sel], true).await? {
            let (x, y) = n.bounds.center();
            return Ok(Some((x, y, Method::Auto)));
        }
        Ok(self
            .vision_locate(intent, path, Some(sel))
            .await?
            .map(|(x, y)| (x, y, Method::Vision)))
    }

    async fn act(&mut self, a: &Action) -> Result<u64, StepError> {
        self.fresh = false;
        Ok(self.gw.act(a).await?.ms)
    }

    async fn step(&mut self, step: &Step, path: &str) -> Result<Flow, StepError> {
        let t0 = Instant::now();
        let el = |t0: Instant| t0.elapsed().as_millis() as u64;
        match step {
            Step::Launch(l) | Step::Stop(l) => {
                let pkg = l.package.clone().unwrap_or_else(|| self.skill.app.clone());
                let is_launch = matches!(step, Step::Launch(_));
                // 人已经停在这个 App 里：启动是空操作，force-stop 更会把他正看的页面拆掉。
                // 接管交还后运行重新开始，第一步会重跑——它就是在这里把 App 退了重开的。
                if is_launch {
                    // 运行的第一步还没有观察过：先看一眼前台，不动页面。
                    if self.obs.is_none() {
                        self.obs = Some(self.gw.observe(ObserveMode::Tree).await?);
                    }
                    if self.obs.as_ref().and_then(|o| o.foreground_package()) == Some(pkg.as_str())
                    {
                        self.record(step_record(
                            path,
                            "",
                            Method::Auto,
                            json!({ "type": "launch", "package": pkg, "skipped": "already_open" }),
                            StepResult::Ok,
                            "",
                            el(t0),
                        ));
                        return Ok(Flow::Next);
                    }
                }
                if l.fresh || !is_launch {
                    self.act(&Action::Stop {
                        package: pkg.clone(),
                    })
                    .await?;
                }
                if is_launch {
                    self.act(&Action::Launch {
                        package: pkg.clone(),
                    })
                    .await?;
                }
                let verb = if is_launch { "launch" } else { "stop" };
                self.record(step_record(
                    path,
                    "",
                    Method::Auto,
                    json!({ "type": verb, "package": pkg }),
                    StepResult::Ok,
                    "",
                    el(t0),
                ));
            }
            Step::Tap(t) => {
                let sel = self.render_sel(&t.sel);
                let timeout = t.timeout.unwrap_or(DEFAULT_TIMEOUT);
                let found = if t.optional {
                    let hit = match self.wait_for(&[&sel], timeout).await? {
                        Some(h) => Some(h),
                        // Absence may be normal here: only close a popup that may hide it.
                        None => self.recover(path, &t.intent, &[&sel], false).await?,
                    };
                    hit.map(|(_, n)| {
                        let (x, y) = n.bounds.center();
                        (x, y, Method::Auto)
                    })
                } else {
                    self.locate(&sel, &t.intent, timeout, path).await?
                };
                match found {
                    Some((x, y, method)) => {
                        let action = if t.long {
                            Action::LongPress { x, y, ms: None }
                        } else {
                            Action::Tap { x, y }
                        };
                        let ms = self.act(&action).await?;
                        let how = self.last_how.take().unwrap_or_else(|| sel.describe());
                        self.record(step_record(
                            path,
                            &t.intent,
                            method,
                            serde_json::to_value(&action).unwrap_or_default(),
                            StepResult::Ok,
                            &how,
                            el(t0).max(ms),
                        ));
                    }
                    None if t.optional => {
                        self.record(step_record(
                            path,
                            &t.intent,
                            Method::Auto,
                            json!(null),
                            StepResult::Skip,
                            "optional element not present",
                            el(t0),
                        ));
                    }
                    None => {
                        return Ok(self
                            .fail(
                                path,
                                &t.intent,
                                &format!("找不到 {}", sel.describe()),
                                el(t0),
                            )
                            .await);
                    }
                }
            }
            Step::Wait(w) => {
                let timeout = w.timeout.unwrap_or(DEFAULT_TIMEOUT);
                if let Some(gone) = &w.gone {
                    let gone = self.render_sel(gone);
                    if !self.wait_gone(&gone, timeout).await? {
                        return Ok(self
                            .fail(
                                path,
                                &w.intent,
                                &format!("{} 一直没消失", gone.describe()),
                                el(t0),
                            )
                            .await);
                    }
                    self.record(step_record(
                        path,
                        &w.intent,
                        Method::Auto,
                        json!(null),
                        StepResult::Ok,
                        "gone",
                        el(t0),
                    ));
                } else {
                    let sels: Vec<Selector> = w
                        .sel
                        .iter()
                        .chain(w.any.iter().flatten())
                        .map(|s| self.render_sel(s))
                        .collect();
                    let refs: Vec<&Selector> = sels.iter().collect();
                    // Learned alternatives count as the selector they replace.
                    let extra = self.learned_for(path, &refs);
                    let mut all = refs.clone();
                    all.extend(extra.iter().map(|(_, s)| s));
                    let mut learned_hit = None;
                    let mut found = self.wait_for(&all, timeout).await?.map(|(i, _)| {
                        if i >= refs.len() {
                            learned_hit = Some(extra[i - refs.len()].1.describe());
                            (Some(extra[i - refs.len()].0), Method::Auto)
                        } else {
                            (Some(i), Method::Auto)
                        }
                    });
                    if found.is_none() {
                        found = self
                            .recover(path, &w.intent, &refs, !w.optional)
                            .await?
                            .map(|(i, _)| (Some(i), Method::Auto));
                    }
                    if found.is_none() && !w.optional {
                        // Maybe the page is there but looks different (app update): ask the model.
                        let failed = (refs.len() == 1).then(|| refs[0]);
                        if self.vision_locate(&w.intent, path, failed).await?.is_some() {
                            found = Some((failed.map(|_| 0), Method::Vision));
                        }
                    }
                    match found {
                        Some((i, method)) => {
                            self.vars.insert(
                                "_matched".into(),
                                i.map(|i| json!(i)).unwrap_or(Value::Null),
                            );
                            let how = match (i, learned_hit) {
                                (_, Some(l)) => format!("matched {l}（上次看屏幕学到的）"),
                                (Some(i), None) => format!("matched {}", sels[i].describe()),
                                (None, None) => "看屏幕确认已到".into(),
                            };
                            self.record(step_record(
                                path,
                                &w.intent,
                                method,
                                json!(null),
                                StepResult::Ok,
                                &how,
                                el(t0),
                            ));
                        }
                        None if w.optional => {
                            self.vars.insert("_matched".into(), Value::Null);
                            self.record(step_record(
                                path,
                                &w.intent,
                                Method::Auto,
                                json!(null),
                                StepResult::Skip,
                                "没等到，继续",
                                el(t0),
                            ));
                        }
                        None => {
                            let list: Vec<String> = sels.iter().map(|s| s.describe()).collect();
                            return Ok(self
                                .fail(
                                    path,
                                    &w.intent,
                                    &format!("等待超时：{}", list.join(" | ")),
                                    el(t0),
                                )
                                .await);
                        }
                    }
                }
            }
            Step::Input(s) => {
                let text = self.render(&s.text);
                if let Some(sel) = &s.sel {
                    let sel = self.render_sel(sel);
                    let Some((x, y, _)) =
                        self.locate(&sel, &s.intent, DEFAULT_TIMEOUT, path).await?
                    else {
                        return Ok(self
                            .fail(
                                path,
                                &s.intent,
                                &format!("找不到输入框 {}", sel.describe()),
                                el(t0),
                            )
                            .await);
                    };
                    self.act(&Action::Tap { x, y }).await?;
                    tokio::time::sleep(Duration::from_millis(500)).await;
                }
                self.act(&Action::Text { text: text.clone() }).await?;
                if s.verify {
                    let probe: String = text.chars().take(8).collect();
                    let want = Selector {
                        text_contains: Some(probe.clone()),
                        ..Default::default()
                    };
                    if self
                        .wait_for(&[&want], Duration::from_secs(3))
                        .await?
                        .is_none()
                    {
                        return Ok(self
                            .fail(
                                path,
                                &s.intent,
                                &format!("输入后屏幕上看不到「{probe}」"),
                                el(t0),
                            )
                            .await);
                    }
                }
                self.record(step_record(
                    path,
                    &s.intent,
                    Method::Auto,
                    json!({ "type": "text", "chars": text.chars().count() }),
                    StepResult::Ok,
                    "",
                    el(t0),
                ));
            }
            Step::Swipe(s) => self.swipe(s.dir, s.ratio, s.duration, path).await?,
            Step::Back | Step::Home => {
                let action = if matches!(step, Step::Back) {
                    Action::Back
                } else {
                    Action::Home
                };
                self.act(&action).await?;
                self.record(step_record(
                    path,
                    "",
                    Method::Auto,
                    serde_json::to_value(&action).unwrap_or_default(),
                    StepResult::Ok,
                    "",
                    el(t0),
                ));
            }
            Step::Sleep(s) => {
                let extra = s
                    .jitter
                    .map(|j| rand::random::<f64>() * j.as_millis() as f64)
                    .unwrap_or(0.0);
                let d = s.time + Duration::from_millis(extra as u64);
                tokio::time::sleep(d).await;
                self.record(step_record(
                    path,
                    "",
                    Method::Auto,
                    json!({ "type": "sleep", "ms": d.as_millis() as u64 }),
                    StepResult::Ok,
                    "",
                    el(t0),
                ));
            }
            Step::Read(r) => {
                let tree = self.look_retry().await?;
                let mut value = self.read_value(r, &tree);
                if value.is_none() {
                    // Something may cover the page (popup, ad): heal, then read again.
                    let probe = match (&r.sel, &r.near) {
                        (Some(sel), _) => Some(self.render_sel(sel)),
                        (None, Some(near)) => {
                            let label = regex::escape(&self.render(&near.label));
                            Some(Selector {
                                label_regex: Some(format!("^\\s*{label}\\s*$")),
                                ..Default::default()
                            })
                        }
                        _ => None,
                    };
                    if let Some(probe) = probe
                        && self
                            .recover(path, &r.intent, &[&probe], !r.optional)
                            .await?
                            .is_some()
                    {
                        let tree = self.look_retry().await?;
                        value = self.read_value(r, &tree);
                    }
                }
                match value {
                    Some(v) => {
                        let reason = format!("{} = {v}", r.into);
                        self.vars.insert(r.into.clone(), v);
                        self.record(step_record(
                            path,
                            &r.intent,
                            Method::Auto,
                            json!(null),
                            StepResult::Ok,
                            &reason,
                            el(t0),
                        ));
                    }
                    None if r.optional => {
                        self.vars.insert(r.into.clone(), Value::Null);
                        self.record(step_record(
                            path,
                            &r.intent,
                            Method::Auto,
                            json!(null),
                            StepResult::Skip,
                            &format!("{} 读不到", r.into),
                            el(t0),
                        ));
                    }
                    None => {
                        return Ok(self
                            .fail(path, &r.intent, &format!("读不到 {}", r.into), el(t0))
                            .await);
                    }
                }
            }
            Step::If(s) => {
                let hit = if let Some(c) = s.chance {
                    rand::random::<f64>() < c
                } else if let Some(var) = &s.var {
                    let v = self.render_value(&Value::String(format!("{{{var}}}")));
                    match (&s.equals, s.set) {
                        (Some(want), _) => {
                            &v == want || v.as_str().is_some_and(|x| Some(x) == want.as_str())
                        }
                        (None, Some(want)) => {
                            let is_set = !(v.is_null() || v.as_str().is_some_and(str::is_empty));
                            is_set == want
                        }
                        _ => false,
                    }
                } else {
                    // A permission dialog over the page would send the check down the wrong branch.
                    self.dismiss_popup(path, false).await?;
                    let tree = self.look_retry().await?;
                    match (&s.exists, &s.any) {
                        (Some(sel), _) => self.render_sel(sel).find(&tree).is_some(),
                        (None, Some(list)) => list
                            .iter()
                            .any(|sel| self.render_sel(sel).find(&tree).is_some()),
                        _ => false,
                    }
                };
                self.record(step_record(
                    path,
                    "",
                    Method::Auto,
                    json!(null),
                    StepResult::Ok,
                    if hit { "then" } else { "else" },
                    el(t0),
                ));
                let (branch, sub) = if hit {
                    (&s.then, format!("{path}.then"))
                } else {
                    (&s.otherwise, format!("{path}.else"))
                };
                match self
                    .run_steps(branch, &sub)
                    .await
                    .map_err(StepError::Other)?
                {
                    Flow::Next => {}
                    other => return Ok(other),
                }
            }
            Step::Foreach(f) => return self.foreach(f, path).await,
            Step::TapItem(t) => {
                let Some(item) = self.item.clone() else {
                    return Ok(self
                        .fail(path, "", "tap_item 只能用在 foreach 里", el(t0))
                        .await);
                };
                if self.skill.id == "xhs.reply_comments" && self.vars.contains_key("notification") {
                    // The list can move during generation or while switching keyboards.
                    let expected = self.lookup("notification.target");
                    let tree = self.look().await?.clone();
                    let frame = self
                        .obs
                        .as_ref()
                        .and_then(|o| o.screenshot.as_deref())
                        .and_then(|png| image::load_from_memory(png).ok());
                    let matches = tree
                        .nodes
                        .iter()
                        .filter(|n| n.text == "回复" && !n.clickable)
                        .filter(|n| {
                            comments::notification(&tree, n, frame.as_ref())
                                .is_some_and(|c| c["target"] == expected)
                        })
                        .collect::<Vec<_>>();
                    if matches.len() != 1 || matches[0].bounds != item.bounds {
                        self.restore_unsent().map_err(StepError::Other)?;
                        return Ok(self
                            .fail(path, "核对评论", "原笔记或评论位置已变化，未发送", el(t0))
                            .await);
                    }
                }
                let (x, y) = item.bounds.center();
                let action = if t.long {
                    Action::LongPress { x, y, ms: None }
                } else {
                    Action::Tap { x, y }
                };
                match self.act(&action).await {
                    Err(StepError::Gate(GateError::CommitDenied { .. }))
                        if self.skill.id == "xhs.warmup" =>
                    {
                        self.record(step_record(
                            path,
                            "",
                            Method::Auto,
                            Value::Null,
                            StepResult::Skip,
                            "卡片位置是互动按钮，跳过",
                            el(t0),
                        ));
                        return Ok(Flow::SkipItem);
                    }
                    result => {
                        result?;
                    }
                }
                self.record(step_record(
                    path,
                    "",
                    Method::Auto,
                    serde_json::to_value(&action).unwrap_or_default(),
                    StepResult::Ok,
                    &clip(&item_label(&item), 40),
                    el(t0),
                ));
            }
            Step::Parse(ps) => {
                let from = self.render(&ps.from);
                let re = regex::Regex::new(&ps.regex).map_err(|e| StepError::Other(e.into()))?;
                match re.captures(&from) {
                    Some(caps) => {
                        let mut obj = serde_json::Map::new();
                        for name in re.capture_names().flatten() {
                            let v = caps.name(name).map(|m| m.as_str().trim().to_string());
                            let v = match v {
                                Some(t) if ps.counts.iter().any(|c| c == name) => {
                                    parse_count(&t).map(|n| json!(n)).unwrap_or(Value::Null)
                                }
                                Some(t) => json!(t),
                                None => Value::Null,
                            };
                            obj.insert(name.to_string(), v);
                        }
                        let reason = format!("{} = {}", ps.into, Value::Object(obj.clone()));
                        self.vars.insert(ps.into.clone(), Value::Object(obj));
                        self.record(step_record(
                            path,
                            "",
                            Method::Auto,
                            json!(null),
                            StepResult::Ok,
                            &clip(&reason, 120),
                            el(t0),
                        ));
                    }
                    None if ps.optional => {
                        self.vars.insert(ps.into.clone(), Value::Null);
                        self.record(step_record(
                            path,
                            "",
                            Method::Auto,
                            json!(null),
                            StepResult::Skip,
                            &format!("{} 解析不到：{}", ps.into, clip(&from, 40)),
                            el(t0),
                        ));
                    }
                    None => {
                        return Ok(self
                            .fail(
                                path,
                                "",
                                &format!("{} 解析不到：{}", ps.into, clip(&from, 60)),
                                el(t0),
                            )
                            .await);
                    }
                }
            }
            Step::Emit(v) => {
                let v = self.render_value(v);
                match self.emits.last_mut() {
                    Some(list) => list.push(v),
                    None => {
                        return Ok(self
                            .fail(path, "", "emit 只能用在带 into 的 foreach 里", el(t0))
                            .await);
                    }
                }
                self.record(step_record(
                    path,
                    "",
                    Method::Auto,
                    json!(null),
                    StepResult::Ok,
                    "emit",
                    el(t0),
                ));
            }
            Step::Ask(a) => {
                let title = self.render(&a.title);
                let body = self.render(&a.body);
                let shot = self.obs.as_ref().and_then(|o| o.screenshot.clone());
                let id = self
                    .log
                    .ask(&self.opts.phone_id, a.kind, &title, &body, shot.as_deref())
                    .map_err(StepError::Other)?;
                if a.keep_going && !a.kind.is_human_only() {
                    self.record(step_record(
                        path,
                        "",
                        Method::Auto,
                        json!({ "type": "ask", "kind": a.kind }),
                        StepResult::Skip,
                        &format!("需要你：{title}"),
                        el(t0),
                    ));
                    return Ok(Flow::Next);
                }
                self.record(step_record(
                    path,
                    "",
                    Method::Auto,
                    json!({ "type": "ask", "kind": a.kind }),
                    StepResult::Blocked,
                    &title,
                    el(t0),
                ));
                return Ok(Flow::Stop(Outcome::Waiting {
                    ask_id: id,
                    kind: a.kind,
                    reason: title,
                }));
            }
            Step::Commit(c) => return self.commit(c, path, t0).await,
            Step::Pick(pk) => {
                // 可选参数未填写的槽位不是候选；只有一个话题时不能有 2/3 概率抽空。
                let choices: Vec<_> = pk
                    .from
                    .iter()
                    .map(|v| self.render_value(v))
                    .filter(|v| !v.is_null() && !v.as_str().is_some_and(|s| s.trim().is_empty()))
                    .collect();
                let i = (rand::random::<f64>() * choices.len() as f64) as usize;
                let v = choices.into_iter().nth(i).unwrap_or(Value::Null);
                self.record(step_record(
                    path,
                    "",
                    Method::Auto,
                    json!(null),
                    StepResult::Ok,
                    &format!("{} = {}", pk.into, clip(&v.to_string(), 40)),
                    el(t0),
                ));
                self.vars.insert(pk.into.clone(), v);
            }
            Step::Keyboard(k) => {
                let action = Action::Keyboard { ime: k.clone() };
                self.act(&action).await?;
                self.keyboard_switched = k == "adb";
                self.record(step_record(
                    path,
                    "",
                    Method::Auto,
                    serde_json::to_value(&action).unwrap_or_default(),
                    StepResult::Ok,
                    "",
                    el(t0),
                ));
            }
            Step::Next => {
                self.record(step_record(
                    path,
                    "",
                    Method::Auto,
                    json!(null),
                    StepResult::Skip,
                    "跳过这一条",
                    el(t0),
                ));
                return Ok(Flow::SkipItem);
            }
            Step::Llm(l) => {
                let input = self.render_value(&l.input);
                let target = self.render(&l.target);
                // A send run after the user confirmed: use exactly what the user approved.
                if let Some(send) = self.confirmed_send(&target) {
                    self.vars.insert(
                        l.into.clone(),
                        json!({ "action": "reply", "text": send, "confirmed": true }),
                    );
                    self.record(step_record(
                        path,
                        "",
                        Method::Auto,
                        json!(null),
                        StepResult::Ok,
                        "用你确认过的文字",
                        el(t0),
                    ));
                    return Ok(Flow::Next);
                }
                // A send run only handles the item the user confirmed; leave the rest alone.
                if self
                    .opts
                    .resume
                    .as_ref()
                    .is_some_and(|r| r.get("send").is_some())
                {
                    self.vars.insert(
                        l.into.clone(),
                        json!({ "action": "skip", "reason": "发送任务只处理你确认的那条" }),
                    );
                    self.record(step_record(
                        path,
                        "",
                        Method::Auto,
                        json!(null),
                        StepResult::Skip,
                        "不是这次要发的那条",
                        el(t0),
                    ));
                    return Ok(Flow::Next);
                }
                if !target.is_empty()
                    && ((self.skill.id == "xhs.reply_comments"
                        && self.vars.contains_key("notification")
                        && self
                            .prior_reply(&target, &input)
                            .map_err(StepError::Other)?)
                        || self.log.is_done(&target).map_err(StepError::Other)?
                        || self.log.is_pending(&target).map_err(StepError::Other)?)
                {
                    self.vars.insert(
                        l.into.clone(),
                        json!({ "action": "skip", "reason": "已处理过" }),
                    );
                    self.record(step_record(
                        path,
                        "",
                        Method::Auto,
                        json!(null),
                        StepResult::Skip,
                        &format!("{target} 已处理过"),
                        el(t0),
                    ));
                    return Ok(Flow::Next);
                }
                let params = match l.cap.as_str() {
                    "reply" => {
                        let acc =
                            self.log.account_id.clone().ok_or_else(|| {
                                StepError::Other(anyhow!("reply needs an account"))
                            })?;
                        let comment = input
                            .get("text")
                            .and_then(|v| v.as_str())
                            .unwrap_or_default()
                            .to_string();
                        let ctx = crate::memory::reply_context(self.log.store(), &acc, &comment)
                            .map_err(StepError::Other)?;
                        let approved = if self.skill.id == "xhs.reply_comments"
                            && comments::eligible(&input)
                        {
                            crate::tasks::reply_answer(
                                self.log.store(),
                                self.run_id(),
                                &comment,
                                self.opts.trust,
                            )
                            .map_err(StepError::Other)?
                        } else {
                            None
                        };
                        json!({
                            "approvedReply": approved,
                            "persona": ctx.persona,
                            "account": { "handle": ctx.handle, "goal": ctx.goal },
                            "rules": ctx.rules,
                            "memories": ctx.memories, "references": ctx.references,
                            "examples": ctx.examples.iter().map(|e| json!({ "comment": e.comment, "draft": e.draft, "final": e.final_text, "dropReason": e.drop_reason })).collect::<Vec<_>>(),
                            "comment": input,
                            "accountId": acc,
                        })
                    }
                    other => return Err(StepError::Other(anyhow!("unknown llm cap {other}"))),
                };
                let reviewed_answer = params["approvedReply"].clone();
                let t_ai = Instant::now();
                let mut res = match self.agent.call(&l.cap, params).await {
                    Ok(r) => r,
                    Err(e) => {
                        // Still an AI step in the trace: the call, how long it waited, why it failed.
                        let reason = format!("{e:#}");
                        self.log.ai_failed(t_ai.elapsed().as_millis() as u64);
                        self.record(step_record(
                            path,
                            "",
                            Method::Ai,
                            json!({ "cap": l.cap }),
                            StepResult::Fail,
                            &clip(&format!("模型没有回答：{reason}"), 120),
                            el(t0),
                        ));
                        return Ok(Flow::Stop(Outcome::Failed {
                            step: path.into(),
                            reason,
                        }));
                    }
                };
                let ai_ms = t_ai.elapsed().as_millis() as u64;
                let cost = res.get("costCny").and_then(|c| c.as_f64()).unwrap_or(0.0);
                match res.get("model").and_then(|m| m.as_str()) {
                    Some(model) => {
                        let usage: Option<crate::agent::Usage> = res
                            .get("usage")
                            .and_then(|u| serde_json::from_value(u.clone()).ok());
                        let _ = self.log.ledger(&l.cap, model, usage.as_ref(), cost, ai_ms);
                    }
                    None => self.log.ai_failed(ai_ms),
                }
                if self.skill.id == "xhs.reply_comments" && res.is_object() {
                    // A rule added while the model was working was not checked by this call.
                    res["ruleChecked"] =
                        json!(reviewed_answer.is_string() && reviewed_answer == res["text"]);
                    if res["action"] == "skip" && input["hasPost"] == true && !target.is_empty() {
                        self.log
                            .mark_done(
                                &target,
                                &json!({"comment":input,"action":"skip","reason":res["reason"]}),
                            )
                            .map_err(StepError::Other)?;
                    }
                }
                let summary = format!(
                    "{}：{}",
                    res.get("action").and_then(|a| a.as_str()).unwrap_or("?"),
                    res.get("text")
                        .and_then(|t| t.as_str())
                        .or_else(|| res.get("reason").and_then(|t| t.as_str()))
                        .unwrap_or_default()
                );
                self.vars.insert(l.into.clone(), res);
                self.record(StepRecord {
                    confidence: None,
                    cost_cny: cost,
                    ..step_record(
                        path,
                        "",
                        Method::Ai,
                        json!({ "cap": l.cap }),
                        StepResult::Ok,
                        &clip(&summary, 80),
                        el(t0),
                    )
                });
            }
            Step::Finish(f) => {
                if self.skill.id == "xhs.reply_comments"
                    && self
                        .opts
                        .resume
                        .as_ref()
                        .is_some_and(|r| r.get("send").is_some())
                {
                    self.restore_unsent().map_err(StepError::Other)?;
                    return Ok(self
                        .fail(
                            path,
                            "核对评论",
                            "没找到与审核记录一致的原评论，未发送",
                            el(t0),
                        )
                        .await);
                }
                let result = self.render_value(&f.result);
                self.record(step_record(
                    path,
                    "",
                    Method::Auto,
                    json!(null),
                    StepResult::Ok,
                    "finish",
                    el(t0),
                ));
                return Ok(Flow::Stop(Outcome::Done { result }));
            }
            Step::Fail(f) => {
                let reason = self.render(&f.reason);
                return Ok(self.fail(path, "", &reason, el(t0)).await);
            }
        }
        Ok(Flow::Next)
    }

    /// The value a `read` step would take from `tree`, if it is there.
    fn read_value(&self, r: &ReadStep, tree: &UiTree) -> Option<Value> {
        let node = match (&r.sel, &r.near, r.above_item) {
            (Some(sel), _, _) => self.render_sel(sel).find(tree).cloned(),
            (None, Some(near), _) => Near {
                label: self.render(&near.label),
                dir: near.dir,
            }
            .find(tree)
            .cloned(),
            (None, None, Some(n)) => match self
                .item
                .as_ref()
                .and_then(|it| tree.nodes.iter().find(|x| x.bounds == it.bounds))
            {
                Some(it) => crate::selector::labels_above(tree, it, r.max_dy.unwrap_or(300))
                    .into_iter()
                    .nth(n.saturating_sub(1) as usize)
                    .cloned(),
                None => None,
            },
            _ => None,
        };
        if r.read_as == ReadAs::Bounds {
            return node.map(|n| {
                json!(format!(
                    "[{},{}][{},{}]",
                    n.bounds.left, n.bounds.top, n.bounds.right, n.bounds.bottom
                ))
            });
        }
        let mut text = node.map(|n| {
            if n.text.trim().is_empty() {
                n.desc
            } else {
                n.text
            }
        });
        if let (Some(t), Some(re)) = (&text, &r.regex) {
            text = regex::Regex::new(re).ok().and_then(|re| {
                re.captures(t).map(|c| {
                    c.get(1)
                        .or_else(|| c.get(0))
                        .map(|m| m.as_str().to_string())
                        .unwrap_or_default()
                })
            });
        }
        match (text, r.read_as) {
            (Some(t), ReadAs::Text) => Some(json!(t.trim())),
            (Some(t), ReadAs::Count) => parse_count(&t)
                .or_else(|| crate::selector::count_in(&t))
                .map(|v| json!(v)),
            (Some(_), ReadAs::Bounds) => None,
            (None, _) => None,
        }
    }

    fn item_json(&self, n: &Node) -> Value {
        let mut v = item_value(n);
        for (i, t) in self.item_above.iter().take(6).enumerate() {
            v[format!("above{}", i + 1)] = json!(t);
        }
        // The farthest label in the card (top-most), e.g. the author's name.
        if let Some(t) = self.item_above.last() {
            v["top"] = json!(t);
        }
        if let Some(a) = &self.item_author {
            v["author"] = json!(a);
        }
        v["inner"] = json!(self.item_inner.clone().unwrap_or_default());
        v["above"] = json!(self.item_above);
        v
    }

    /// Text the user confirmed for `target`, when this run is the send run after 确认.
    /// For a publish run (whose payload is a content object, not text) this is the title.
    fn confirmed_send(&self, target: &str) -> Option<String> {
        let send = self.opts.resume.as_ref()?.get("send")?;
        if target.is_empty() || send.get("target")?.as_str()? != target {
            return None;
        }
        send.get("text")
            .and_then(|t| t.as_str())
            .or_else(|| send.get("content")?.get("title")?.as_str())
            .map(String::from)
    }

    async fn swipe(
        &mut self,
        dir: SwipeDir,
        ratio: Option<f32>,
        duration: Option<Duration>,
        path: &str,
    ) -> Result<(), StepError> {
        let t0 = Instant::now();
        let (w, h) = self.screen_size().await?;
        let r = ratio.unwrap_or(0.5);
        let (cx, cy) = (w / 2, h / 2);
        let (dx, dy) = ((w as f32 * r / 2.0) as i32, (h as f32 * r / 2.0) as i32);
        let (x1, y1, x2, y2) = match dir {
            SwipeDir::Up => (cx, cy + dy, cx, cy - dy),
            SwipeDir::Down => (cx, cy - dy, cx, cy + dy),
            SwipeDir::Left => (cx + dx, cy, cx - dx, cy),
            SwipeDir::Right => (cx - dx, cy, cx + dx, cy),
        };
        let ms = duration.map(|d| d.as_millis() as u32);
        let action = Action::Swipe { x1, y1, x2, y2, ms };
        self.act(&action).await?;
        self.record(step_record(
            path,
            "",
            Method::Auto,
            serde_json::to_value(&action).unwrap_or_default(),
            StepResult::Ok,
            "",
            t0.elapsed().as_millis() as u64,
        ));
        Ok(())
    }

    /// Visit up to `max` elements matching `items`, top to bottom, scrolling for more. Elements
    /// are identified by `key` so each is handled once. Before each element the screen is
    /// re-read, so `do` may navigate away and back.
    async fn foreach(&mut self, f: &ForeachStep, path: &str) -> Result<Flow, StepError> {
        let t0 = Instant::now();
        let items_sel = self.render_sel(&f.items);
        let max = f
            .count
            .as_ref()
            .and_then(|c| self.render(c).trim().parse::<u32>().ok())
            .filter(|n| *n > 0)
            .unwrap_or(f.max);
        let mut seen: std::collections::HashSet<String> = Default::default();
        // Keys finished by a previous (yielded) run of this foreach.
        let mut done_keys: Vec<String> = self
            .opts
            .resume
            .as_ref()
            .and_then(|r| r.get("foreach").and_then(|f| f.get(path)))
            .and_then(|k| k.as_array())
            .map(|a| {
                a.iter()
                    .filter_map(|v| v.as_str().map(String::from))
                    .collect()
            })
            .unwrap_or_default();
        seen.extend(done_keys.iter().cloned());
        // Values `emit`ted by earlier attempts, so the final list is complete.
        let prior_emits: Vec<Value> = self
            .opts
            .resume
            .as_ref()
            .and_then(|r| r.get("emits").and_then(|e| e.get(path)))
            .and_then(|v| v.as_array().cloned())
            .unwrap_or_default();
        let mut done = done_keys.len() as u32;
        let mut swipes = 0u32;
        let outer_item = self.item.take();
        if f.into.is_some() {
            self.emits.push(prior_emits);
        }
        let result: Result<Option<Outcome>, StepError> = async {
            'outer: loop {
                if self.out_of_time() {
                    self.record(step_record(
                        path,
                        &f.intent,
                        Method::Auto,
                        json!(null),
                        StepResult::Skip,
                        &format!("到时间了（已处理 {done} 个）"),
                        0,
                    ));
                    break 'outer;
                }
                self.dismiss_popup(path, false).await?;
                let tree = self.look_retry().await?;
                let notifications =
                    self.skill.id == "xhs.reply_comments" && f.key == "{notification.target}";
                if notifications && self.comment_frame.is_none() {
                    self.comment_frame = self
                        .obs
                        .as_ref()
                        .and_then(|o| o.screenshot.as_deref())
                        .and_then(|png| image::load_from_memory(png).ok());
                }
                let mut next = None;
                for n in items_sel.find_all(&tree) {
                    if notifications {
                        let Some(card) =
                            comments::notification(&tree, n, self.comment_frame.as_ref())
                        else {
                            continue;
                        };
                        self.vars.insert("notification".into(), card);
                    }
                    // 直播弹幕、长按钮描述不是笔记。搜索结果才允许用长标题兜底。
                    if self.skill.id == "xhs.warmup" {
                        let card = [&n.text, &n.desc]
                            .iter()
                            .any(|s| s.starts_with("笔记 ") || s.starts_with("视频 "));
                        let search = self
                            .obs
                            .as_ref()
                            .and_then(|o| o.foreground.as_deref())
                            .is_some_and(|fg| fg.ends_with(".GlobalSearchActivity"));
                        let (x, y) = n.bounds.center();
                        if (!card && !search) || self.gw.commit_hit(&tree, x, y).is_some() {
                            continue;
                        }
                    }
                    let above: Vec<String> = crate::selector::labels_above(&tree, n, 300)
                        .iter()
                        .map(|x| x.text.trim().to_string())
                        .collect();
                    let author = crate::selector::author_above(&tree, n, 300)
                        .map(|x| x.text.trim().to_string());
                    let inner = crate::selector::inner_text(&tree, n);
                    let prev = self.item.replace(n.clone());
                    let prev_above = std::mem::replace(&mut self.item_above, above.clone());
                    let prev_author = std::mem::replace(&mut self.item_author, author.clone());
                    let prev_inner = std::mem::replace(&mut self.item_inner, inner.clone());
                    let key = self.render(&f.key);
                    self.item = prev;
                    self.item_above = prev_above;
                    self.item_author = prev_author;
                    self.item_inner = prev_inner;
                    if !seen.contains(&key) {
                        next = Some((key, n.clone(), above, author, inner));
                        break;
                    }
                }
                let Some((key, node, above, author, inner)) = next else {
                    let Some(scroll) = &f.scroll else { break };
                    if swipes >= scroll.max_swipes {
                        break;
                    }
                    swipes += 1;
                    self.swipe(scroll.dir, scroll.ratio, None, &format!("{path}.scroll"))
                        .await?;
                    tokio::time::sleep(Duration::from_millis(600)).await;
                    continue;
                };
                seen.insert(key.clone());
                swipes = 0;
                self.item = Some(node.clone());
                self.item_above = above;
                self.item_author = author;
                self.item_inner = inner;
                self.record(step_record(
                    &format!("{path}#{done}"),
                    &f.intent,
                    Method::Auto,
                    json!(null),
                    StepResult::Ok,
                    &clip(&item_label(&node), 60),
                    0,
                ));
                let body_path = format!("{path}.do#{done}");
                match self
                    .run_steps(&f.body, &body_path)
                    .await
                    .map_err(StepError::Other)?
                {
                    Flow::Next | Flow::SkipItem => {}
                    Flow::Stop(o) => return Ok(Some(o)),
                }
                done += 1;
                done_keys.push(key.clone());
                if f.checkpoint {
                    let emitted = if f.into.is_some() {
                        self.emits.last().cloned().unwrap_or_default()
                    } else {
                        vec![]
                    };
                    let mut cp =
                        json!({ "foreach": { path: done_keys }, "emits": { path: emitted } });
                    // Keep the send instruction of a send run across yields.
                    if let Some(send) = self.opts.resume.as_ref().and_then(|r| r.get("send")) {
                        cp["send"] = send.clone();
                    }
                    let _ = self.log.checkpoint(&cp);
                    if done < max
                        && self
                            .opts
                            .yield_flag
                            .as_ref()
                            .is_some_and(|y| y.load(std::sync::atomic::Ordering::SeqCst))
                    {
                        self.record(step_record(
                            path,
                            &f.intent,
                            Method::Auto,
                            json!(null),
                            StepResult::Skip,
                            &format!("让出手机（已处理 {done} 个）"),
                            0,
                        ));
                        return Ok(Some(Outcome::Yielded { checkpoint: cp }));
                    }
                }
                if done >= max {
                    break 'outer;
                }
            }
            Ok(None)
        }
        .await;
        self.item = outer_item;
        let collected = if f.into.is_some() {
            self.emits.pop()
        } else {
            None
        };
        match result? {
            Some(o) => Ok(Flow::Stop(o)),
            None if done < f.min => Ok(self
                .fail(
                    path,
                    &f.intent,
                    &format!(
                        "只找到 {done} 个，至少要 {} 个：列表里的元素没认出来",
                        f.min
                    ),
                    t0.elapsed().as_millis() as u64,
                )
                .await),
            None => {
                if let (Some(name), Some(list)) = (&f.into, collected) {
                    self.vars.insert(name.clone(), Value::Array(list));
                }
                self.record(step_record(
                    path,
                    &f.intent,
                    Method::Auto,
                    json!(null),
                    StepResult::Ok,
                    &format!("处理了 {done} 个"),
                    t0.elapsed().as_millis() as u64,
                ));
                Ok(Flow::Next)
            }
        }
    }

    async fn commit(&mut self, c: &CommitStep, path: &str, t0: Instant) -> Result<Flow, StepError> {
        let target = self.render(&c.target);
        let mut payload = self.render_value(&c.payload);
        let el = || t0.elapsed().as_millis() as u64;
        if !target.is_empty() && self.log.is_done(&target).map_err(StepError::Other)? {
            self.record(step_record(
                path,
                &c.intent,
                Method::Auto,
                json!(null),
                StepResult::Skip,
                &format!("{target} 已处理过"),
                el(),
            ));
            return Ok(Flow::Next);
        }
        let warmup = self.skill.id == "xhs.warmup" && !c.confirmable;
        let confirmed =
            (warmup && c.kind == "like" && self.vars.get("like") == Some(&Value::Bool(true)))
                || (!target.is_empty()
                    && (self.opts.confirmed.contains(&target)
                        || self.confirmed_send(&target).is_some()));
        let xhs_reply = self.skill.id == "xhs.reply_comments" && c.kind == "reply";
        let delegated = self.opts.chat_task;
        let mut trust = if delegated {
            Trust::Auto
        } else {
            self.opts.trust
        };
        let delegated_reply = delegated
            && payload["action"] == "reply"
            && payload["sensitive"].is_null()
            && payload["text"]
                .as_str()
                .is_some_and(|text| !text.trim().is_empty());
        if xhs_reply && !confirmed && !delegated_reply {
            let approved = crate::tasks::reply_answer(
                self.log.store(),
                self.run_id(),
                payload["comment"]["text"].as_str().unwrap_or_default(),
                self.opts.trust,
            )
            .map_err(StepError::Other)?;
            if let Some(reason) = comments::review(&payload, approved.as_deref()) {
                trust = Trust::Confirm;
                payload["reviewReason"] = json!(reason);
                if payload["action"] != "reply" || !payload["sensitive"].is_null() {
                    payload["text"] = json!("");
                }
            } else {
                payload["reviewReason"] = json!(if trust == Trust::Sample {
                    "已匹配问答 · 抽查"
                } else {
                    "已匹配问答 · 逐条确认"
                });
            }
        }
        let decision = decide_commit(trust, confirmed, rand::random::<f64>());
        if xhs_reply && !decision.allowed() {
            self.attach_card(&mut payload);
        }
        let commit_id = self
            .log
            .commit(&c.kind, &target, &payload, decision.as_str())
            .map_err(StepError::Other)?;
        if !decision.allowed() && !c.confirmable {
            // Small social actions (like / follow) are not worth a confirmation: when the trust
            // level doesn't allow them, they just don't happen.
            let _ = self.log.commit_status(&commit_id, "dropped");
            self.record(step_record(
                path,
                &c.intent,
                Method::Auto,
                json!({ "commit": c.kind, "decision": decision.as_str() }),
                StepResult::Skip,
                "没有放行，跳过",
                el(),
            ));
            return Ok(Flow::Next);
        }
        if !decision.allowed() {
            self.log
                .draft(&commit_id, &c.kind, &payload)
                .map_err(StepError::Other)?;
            self.record(step_record(
                path,
                &c.intent,
                Method::Auto,
                json!({ "commit": c.kind, "decision": decision.as_str() }),
                StepResult::Skip,
                "等你确认",
                el(),
            ));
            return Ok(Flow::Next);
        }
        // Set the submit up (open the box, type) only now that it is allowed.
        match self
            .run_steps(&c.prepare, &format!("{path}.prepare"))
            .await
            .map_err(StepError::Other)?
        {
            Flow::Next => {}
            Flow::SkipItem => {
                let _ = self.log.commit_status(&commit_id, "dropped");
                return Ok(Flow::SkipItem);
            }
            Flow::Stop(o) => {
                let _ = self.log.commit_status(&commit_id, "failed");
                return Ok(Flow::Stop(o));
            }
        }
        let button = self
            .skill
            .commits
            .get(&c.kind)
            .ok_or_else(|| anyhow!("未声明提交类型"))?
            .button
            .clone();
        // 可选互动只认当前页面可核对的小按钮，找不到就继续，不用视觉猜坐标。
        let located = if warmup {
            let tree = self.look().await?.clone();
            let hit = button.find_all(&tree).into_iter().find(|n| {
                let (x, y) = n.bounds.center();
                n.enabled
                    && !n.selected
                    && !n.checked
                    && n.bounds.height() < tree.root_bounds().height() / 2
                    && self
                        .gw
                        .commit_hit(&tree, x, y)
                        .is_some_and(|(kind, _)| kind == c.kind)
            });
            let Some(n) = hit else {
                let _ = self.log.commit_status(&commit_id, "dropped");
                self.record(step_record(
                    path,
                    &c.intent,
                    Method::Auto,
                    Value::Null,
                    StepResult::Skip,
                    "没有可核对的互动按钮，跳过",
                    el(),
                ));
                return Ok(Flow::Next);
            };
            let (x, y) = n.bounds.center();
            Some((x, y, Method::Auto))
        } else if self.skill.prompt.is_some() {
            self.wait_for(&[&button], DEFAULT_TIMEOUT)
                .await?
                .map(|(_, n)| {
                    let (x, y) = n.bounds.center();
                    (x, y, Method::Auto)
                })
        } else {
            self.locate(&button, &c.intent, DEFAULT_TIMEOUT, path)
                .await?
        };
        let Some((x, y, method)) = located else {
            let _ = self.log.commit_status(&commit_id, "failed");
            return Ok(self
                .fail(
                    path,
                    &c.intent,
                    &format!("找不到提交按钮 {}", button.describe()),
                    el(),
                )
                .await);
        };
        // Re-observe right before tapping so the gateway judges the tap against fresh state,
        // then grant exactly one submit of this kind.
        if !warmup {
            self.look().await?;
        }
        if self.skill.prompt.is_some() {
            let tree = self.obs.as_ref().and_then(|o| o.tree.as_ref());
            let hit = tree.and_then(|t| self.gw.commit_hit(t, x, y));
            if !hit.is_some_and(|(kind, _)| kind == c.kind)
                || !self
                    .obs
                    .as_ref()
                    .is_some_and(|o| o.is_in_foreground(&self.skill.app))
            {
                self.log.commit_status(&commit_id, "failed")?;
                return Ok(self.fail(path, &c.intent, "提交控件已变化", el()).await);
            }
        }
        self.log.begin_submit(&commit_id, &c.kind, &target)?;
        self.gw.grant(&c.kind);
        self.fresh = false;
        let tapped = self.gw.act(&Action::Tap { x, y }).await;
        self.gw.revoke();
        tapped?;
        if let Some(assert) = &c.assert {
            let sels: Vec<Selector> = assert
                .sel
                .iter()
                .chain(assert.any.iter().flatten())
                .map(|s| self.render_sel(s))
                .collect();
            let refs: Vec<&Selector> = sels.iter().collect();
            let timeout = assert.timeout.unwrap_or(DEFAULT_TIMEOUT);
            let ok = if let Some(gone) = &assert.gone {
                let gone = self.render_sel(gone);
                self.wait_gone(&gone, timeout).await?
            } else {
                // Once dispatched, a missing receipt is ambiguous. Only observe here.
                self.wait_for(&refs, timeout).await?.is_some()
            };
            if !ok {
                let _ = self.log.commit_status(&commit_id, "failed");
                return Ok(self
                    .fail(path, &c.intent, "提交后没看到成功标志", el())
                    .await);
            }
        }
        self.log.finish_submit(&commit_id, &target, &payload)?;
        self.record(step_record(
            path,
            &c.intent,
            method,
            json!({ "type": "tap", "x": x, "y": y, "commit": c.kind }),
            StepResult::Ok,
            "submitted",
            el(),
        ));
        // A send run is finished once its one confirmed item is sent.
        if self.confirmed_send(&target).is_some() {
            let key = if c.kind == "publish" {
                "published"
            } else {
                "sent"
            };
            return Ok(Flow::Stop(Outcome::Done {
                result: json!({ key: target }),
            }));
        }
        Ok(Flow::Next)
    }

    /// Current UI tree: the last observation if nothing was done since, otherwise a new one
    /// (retrying a failed UI dump a couple of times).
    async fn look_retry(&mut self) -> Result<UiTree, StepError> {
        if self.fresh
            && let Some(t) = self.obs.as_ref().and_then(|o| o.tree.clone())
        {
            return Ok(t);
        }
        let mut last = None;
        for _ in 0..3 {
            match self.look().await {
                Ok(t) => return Ok(t.clone()),
                Err(StepError::Other(e)) => {
                    last = Some(e);
                    tokio::time::sleep(POLL).await;
                }
                Err(e) => return Err(e),
            }
        }
        Err(StepError::Other(
            last.unwrap_or_else(|| anyhow!("ui dump failed")),
        ))
    }

    async fn screen_size(&mut self) -> Result<(i32, i32), StepError> {
        if let Some((w, h)) = png_size(self.obs.as_ref().and_then(|o| o.screenshot.as_deref())) {
            return Ok((w as i32, h as i32));
        }
        let tree = self.look_retry().await?;
        // The largest node approximates the screen (the root can be a dialog).
        let b = tree
            .nodes
            .iter()
            .map(|n| n.bounds)
            .max_by_key(|b| b.width() * b.height())
            .unwrap_or_default();
        Ok((b.right.max(720), b.bottom.max(1280)))
    }

    async fn ensure_screenshot(&mut self) {
        if !self.obs.as_ref().is_some_and(|o| o.screenshot.is_some())
            && let Ok(o) = self.gw.observe(ObserveMode::Both).await
        {
            self.obs = Some(o);
        }
    }

    async fn fail(&mut self, path: &str, intent: &str, reason: &str, ms: u64) -> Flow {
        // Keep what the screen looked like: that is what the user needs to see why it stopped.
        self.ensure_screenshot().await;
        self.shot_next = true;
        self.record(step_record(
            path,
            intent,
            Method::Auto,
            json!(null),
            StepResult::Fail,
            reason,
            ms,
        ));
        Flow::Stop(Outcome::Failed {
            step: path.into(),
            reason: reason.into(),
        })
    }

    // ---- templates: "{var}", "{a.b}", "{var|head:8}" ------------------------------------

    fn lookup(&self, expr: &str) -> String {
        let (name, filter) = match expr.split_once('|') {
            Some((n, f)) => (n.trim(), Some(f.trim())),
            None => (expr.trim(), None),
        };
        let item_val;
        let mut parts = name.split('.');
        let mut v = match parts.next() {
            Some("item") => {
                item_val = self.item.as_ref().map(|n| self.item_json(n));
                item_val.as_ref()
            }
            Some(k) => self.vars.get(k),
            None => None,
        };
        for p in parts {
            v = v.and_then(|x| match p.parse::<usize>() {
                Ok(i) if x.is_array() => x.get(i),
                _ => x.get(p),
            });
        }
        let s = match v {
            Some(Value::String(s)) => s.clone(),
            Some(Value::Null) | None => String::new(),
            Some(other) => other.to_string(),
        };
        apply_filter(s, filter)
    }

    pub fn render(&self, s: &str) -> String {
        let mut out = String::new();
        let mut rest = s;
        while let Some(start) = rest.find('{') {
            match rest[start..].find('}') {
                Some(end) => {
                    out.push_str(&rest[..start]);
                    out.push_str(&self.lookup(&rest[start + 1..start + end]));
                    rest = &rest[start + end + 1..];
                }
                None => break,
            }
        }
        out.push_str(rest);
        out
    }

    /// Render strings inside a JSON value. A string that is exactly one `{var}` keeps the
    /// variable's JSON type (so `"{followers}"` stays a number).
    fn render_value(&self, v: &Value) -> Value {
        match v {
            Value::String(s) => {
                let t = s.trim();
                if t.starts_with('{')
                    && t.ends_with('}')
                    && t.matches('{').count() == 1
                    && !t.contains('|')
                {
                    let name = &t[1..t.len() - 1];
                    let mut parts = name.split('.');
                    let mut cur = match parts.next() {
                        Some("item") => self.item.as_ref().map(|n| self.item_json(n)),
                        Some(k) => self.vars.get(k).cloned(),
                        None => None,
                    };
                    for p in parts {
                        cur = cur.and_then(|x| match p.parse::<usize>() {
                            Ok(i) if x.is_array() => x.get(i).cloned(),
                            _ => x.get(p).cloned(),
                        });
                    }
                    cur.unwrap_or(Value::Null)
                } else {
                    Value::String(self.render(s))
                }
            }
            Value::Array(a) => Value::Array(a.iter().map(|x| self.render_value(x)).collect()),
            Value::Object(m) => Value::Object(
                m.iter()
                    .map(|(k, x)| (k.clone(), self.render_value(x)))
                    .collect(),
            ),
            other => other.clone(),
        }
    }

    fn render_sel(&self, s: &Selector) -> Selector {
        let r = |o: &Option<String>| o.as_ref().map(|x| self.render(x));
        Selector {
            id: r(&s.id),
            text: r(&s.text),
            text_contains: r(&s.text_contains),
            text_any: s
                .text_any
                .as_ref()
                .map(|l| l.iter().map(|x| self.render(x)).collect()),
            text_regex: s.text_regex.clone(),
            desc: r(&s.desc),
            desc_contains: r(&s.desc_contains),
            desc_regex: s.desc_regex.clone(),
            label_regex: s.label_regex.clone(),
            class: s.class.clone(),
            clickable: s.clickable,
            scrollable: s.scrollable,
            max_w: s.max_w,
            max_h: s.max_h,
            min_w: s.min_w,
            min_h: s.min_h,
            min_y: s.min_y,
            index: s.index,
            within: s.within.as_ref().map(|w| Box::new(self.render_sel(w))),
        }
    }
}

#[derive(Debug)]
enum StepError {
    Gate(GateError),
    Other(anyhow::Error),
}

impl From<GateError> for StepError {
    fn from(e: GateError) -> Self {
        StepError::Gate(e)
    }
}

impl From<anyhow::Error> for StepError {
    fn from(e: anyhow::Error) -> Self {
        StepError::Other(e)
    }
}

/// Template filters: `head:N` (first N chars), `before:X` (text before the first X, after
/// dropping a trailing number run, e.g. "…,来自树语,12赞" with before:赞 -> "…,来自树语"),
/// `after:X` (text after the first X).
fn apply_filter(s: String, filter: Option<&str>) -> String {
    let Some(f) = filter else { return s };
    // `{c.user|default:有位用户}`: what to say when the value is empty (an unread nickname, a missing field).
    if let Some(x) = f.strip_prefix("default:") {
        return if s.trim().is_empty() {
            x.to_string()
        } else {
            s
        };
    }
    if let Some(n) = f
        .strip_prefix("head:")
        .and_then(|n| n.parse::<usize>().ok())
    {
        return s.chars().take(n).collect();
    }
    if let Some(x) = f.strip_prefix("before:") {
        return match s.find(x) {
            Some(i) => s[..i]
                .trim_end_matches(|c: char| {
                    c.is_ascii_digit()
                        || matches!(c, '.' | '万' | 'w' | 'W' | 'k' | 'K' | ',' | '，')
                })
                .to_string(),
            None => s,
        };
    }
    if let Some(x) = f.strip_prefix("after:") {
        return match s.find(x) {
            Some(i) => s[i + x.len()..].to_string(),
            None => s,
        };
    }
    s
}

fn item_value(n: &Node) -> Value {
    let (x, y) = n.bounds.center();
    json!({ "text": n.text, "desc": n.desc, "x": x, "y": y, "idx": n.idx })
}

fn item_label(n: &Node) -> String {
    if n.text.trim().is_empty() {
        n.desc.clone()
    } else {
        n.text.clone()
    }
}

fn clip(s: &str, max: usize) -> String {
    if s.chars().count() <= max {
        s.to_string()
    } else {
        format!("{}…", s.chars().take(max).collect::<String>())
    }
}

/// Width and height from a PNG header.
pub fn png_size(png: Option<&[u8]>) -> Option<(u32, u32)> {
    let p = png?;
    if p.len() < 24 || !p.starts_with(b"\x89PNG") {
        return None;
    }
    Some((
        u32::from_be_bytes(p[16..20].try_into().ok()?),
        u32::from_be_bytes(p[20..24].try_into().ok()?),
    ))
}

/// Convenience: build gateway inputs from a skill.
pub fn extra_human_only(skill: &Skill) -> Vec<(AskKind, Vec<String>)> {
    skill
        .human_only
        .iter()
        .map(|r| (r.kind, r.text_any.clone()))
        .collect()
}

#[cfg(test)]
mod tests;
