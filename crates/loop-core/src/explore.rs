//! Skill exploration (TECH_DESIGN §3.4): the model drives the phone step by step toward a goal
//! and finally drafts a skill YAML from what worked. A developer reviews the draft.
//!
//! Exploration is read-only. Besides the instruction in the prompt, it is enforced here: the
//! gateway is built with a list of "never tap" labels (send / publish / follow / like / pay /
//! delete ...) that act as commit buttons for which no token is ever granted, and typing is
//! limited to search boxes.

use crate::agent::sidecar::Sidecar;
use crate::agent::{Usage, model_image};
use crate::gateway::{GateError, Gateway, Takeover};
use crate::phone::Phone;
use crate::runlog::{Method, RunLog, StepRecord, StepResult};
use crate::runtime::png_size;
use crate::selector::Selector;
use crate::skill::Skill;
use anyhow::{Context, Result, anyhow};
use base64::Engine;
use loop_device::device::{Action, ObserveMode};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::time::Instant;

/// 探索和手机办事使用同一套动作标签，探索不授予提交许可。
pub fn never_tap_buttons() -> Vec<(String, Selector)> {
    crate::phone_task::commit_buttons()
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelAction {
    pub kind: String,
    pub node: Option<usize>,
    pub dir: Option<String>,
    pub text: Option<String>,
    pub reason: String,
    pub observation: String,
    pub skill_yaml: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StepReply {
    action: ModelAction,
    cost_cny: f64,
    model: String,
    usage: Option<Usage>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExploreOutcome {
    pub status: String,
    pub steps: u32,
    pub cost_cny: f64,
    pub reason: String,
    pub skill_yaml: Option<String>,
    /// Validation error of the draft, if it does not parse as a skill.
    pub draft_error: Option<String>,
}

pub struct ExploreOptions {
    pub goal: String,
    pub app: String,
    pub max_steps: u32,
    /// Send a screenshot every step (more tokens) instead of only when the tree is thin.
    pub always_screenshot: bool,
}

pub async fn explore<P: Phone>(
    phone: P,
    agent: &Sidecar,
    mut log: RunLog<'_>,
    opts: &ExploreOptions,
) -> Result<ExploreOutcome> {
    let gw = Gateway::read_only(phone, Takeover::default());
    let mut history: Vec<serde_json::Value> = vec![];
    let mut total = 0.0;
    gw.act(&Action::Stop {
        package: opts.app.clone(),
    })
    .await
    .map_err(|e| anyhow!("{e}"))?;
    gw.act(&Action::Launch {
        package: opts.app.clone(),
    })
    .await
    .map_err(|e| anyhow!("{e}"))?;
    history.push(json!({ "action": { "kind": "launch", "fresh": true }, "result": "ok" }));
    tokio::time::sleep(std::time::Duration::from_secs(4)).await;

    let mut stall = Stall::default();
    for step in 1..=opts.max_steps {
        let obs = match gw.observe(ObserveMode::Both).await {
            Ok(o) => o,
            Err(GateError::HumanOnly(h)) => {
                return finish(
                    &log,
                    "waiting",
                    step,
                    total,
                    format!("遇到只能由你处理的页面：{}", h.word),
                    None,
                );
            }
            Err(e) => return finish(&log, "failed", step, total, e.to_string(), None),
        };
        let Some(tree) = obs.tree.clone() else {
            history.push(json!({ "action": { "kind": "observe" }, "result": "界面结构读取失败" }));
            continue;
        };
        let lines = tree.to_lines();
        if stall.see(&lines, &mut history) {
            gw.act(&Action::Back).await.map_err(|e| anyhow!("{e}"))?;
            tokio::time::sleep(std::time::Duration::from_millis(1200)).await;
            continue;
        }
        let (w, h) = png_size(obs.screenshot.as_deref()).unwrap_or((1080, 1920));
        let thin = tree.interesting().count() < 6;
        let image = if opts.always_screenshot || thin {
            obs.screenshot.as_deref().and_then(|p| model_image(p).ok())
        } else {
            None
        };
        let scale = image.as_ref().map(|(_, s)| *s).unwrap_or(1.0);
        let req = json!({
            "goal": opts.goal,
            "app": opts.app,
            "history": history,
            "tree": lines,
            "screenshotB64": image.as_ref().map(|(j, _)| base64::engine::general_purpose::STANDARD.encode(j)),
            "screenshotMime": image.as_ref().map(|_| "image/jpeg"),
            "screenW": (w as f64 / scale).round() as u32,
            "screenH": (h as f64 / scale).round() as u32,
            "stepsLeft": opts.max_steps - step + 1,
        });
        let t0 = Instant::now();
        let reply: StepReply = serde_json::from_value(agent.call("explore_step", req).await?)
            .context("bad explore_step reply")?;
        total += reply.cost_cny;
        let model_ms = t0.elapsed().as_millis() as u64;
        log.ledger(
            "explore",
            &reply.model,
            reply.usage.as_ref(),
            reply.cost_cny,
            model_ms,
        )?;
        let a = reply.action;

        let picked = a
            .node
            .and_then(|i| tree.nodes.get(i))
            .filter(|n| !n.bounds.is_empty());
        let selector = picked.and_then(|n| Selector::suggest_in(&tree, n));
        // Tap the clickable row around a picked label, not the label itself.
        let node = a.node.and_then(|i| crate::selector::tap_target(&tree, i));
        let action = match a.kind.as_str() {
            "done" => {
                record(
                    &mut log,
                    step,
                    &a,
                    json!({ "kind": "done" }),
                    StepResult::Ok,
                    model_ms,
                    reply.cost_cny,
                );
                let (yaml, err) = check_draft(a.skill_yaml.as_deref());
                return finish(&log, "done", step, total, a.reason, Some((yaml, err)));
            }
            "give_up" => {
                record(
                    &mut log,
                    step,
                    &a,
                    json!({ "kind": "give_up" }),
                    StepResult::Fail,
                    model_ms,
                    reply.cost_cny,
                );
                return finish(&log, "gave_up", step, total, a.reason, None);
            }
            "tap" | "long_press" => match node {
                Some(n) => {
                    let (x, y) = n.bounds.center();
                    if a.kind == "tap" {
                        Action::Tap { x, y }
                    } else {
                        Action::LongPress { x, y, ms: None }
                    }
                }
                None => {
                    history.push(json!({ "action": a_json(&a), "result": "编号不存在或不可见，请从当前界面结构里选" }));
                    continue;
                }
            },
            "swipe" => swipe_for(a.dir.as_deref(), w, h),
            "input" => {
                let node = picked;
                let is_search = node.is_some_and(|n| {
                    let label = format!("{} {} {}", n.text, n.desc, n.id).to_lowercase();
                    label.contains("搜索") || label.contains("search")
                });
                if !is_search {
                    history.push(
                        json!({ "action": a_json(&a), "result": "拒绝：探索时只能在搜索框里输入" }),
                    );
                    record(
                        &mut log,
                        step,
                        &a,
                        a_json(&a),
                        StepResult::Blocked,
                        model_ms,
                        reply.cost_cny,
                    );
                    continue;
                }
                let (x, y) = node.unwrap().bounds.center();
                gw.act(&Action::Tap { x, y })
                    .await
                    .map_err(|e| anyhow!("{e}"))?;
                Action::Text {
                    text: a.text.clone().unwrap_or_default(),
                }
            }
            "back" => Action::Back,
            "launch" => Action::Launch {
                package: opts.app.clone(),
            },
            "wait" => {
                tokio::time::sleep(std::time::Duration::from_secs(2)).await;
                history.push(
                    json!({ "action": a_json(&a), "result": "ok", "screenSummary": a.observation }),
                );
                continue;
            }
            other => {
                history.push(
                    json!({ "action": a_json(&a), "result": format!("不认识的动作 {other}") }),
                );
                continue;
            }
        };
        let result = match gw.act(&action).await {
            Ok(_) => "ok".to_string(),
            Err(GateError::CommitDenied { .. }) => {
                "拒绝：探索只读，不能点发送 / 关注 / 点赞 / 删除 / 付款这类按钮".into()
            }
            Err(GateError::HumanOnly(h)) => {
                return finish(
                    &log,
                    "waiting",
                    step,
                    total,
                    format!("遇到只能由你处理的页面：{}", h.word),
                    None,
                );
            }
            Err(e) => format!("失败：{e}"),
        };
        let res = if result == "ok" {
            StepResult::Ok
        } else {
            StepResult::Blocked
        };
        record(
            &mut log,
            step,
            &a,
            serde_json::to_value(&action).unwrap_or_default(),
            res,
            model_ms,
            reply.cost_cny,
        );
        history.push(json!({ "action": a_json(&a), "selector": selector, "result": result, "screenSummary": a.observation }));
        tokio::time::sleep(std::time::Duration::from_millis(1200)).await;
    }
    finish(
        &log,
        "out_of_steps",
        opts.max_steps,
        total,
        "步数用完，没有达成目标".into(),
        None,
    )
}

/// A swipe in the finger direction `dir` (default up: scroll the list on) across the middle of
/// a `w`×`h` screen.
pub(crate) fn swipe_for(dir: Option<&str>, w: u32, h: u32) -> Action {
    let (cx, cy, dy, dx) = (w as i32 / 2, h as i32 / 2, h as i32 / 4, w as i32 / 4);
    match dir {
        Some("down") => Action::Swipe {
            x1: cx,
            y1: cy - dy,
            x2: cx,
            y2: cy + dy,
            ms: Some(350),
        },
        Some("left") => Action::Swipe {
            x1: cx + dx,
            y1: cy,
            x2: cx - dx,
            y2: cy,
            ms: Some(300),
        },
        Some("right") => Action::Swipe {
            x1: cx - dx,
            y1: cy,
            x2: cx + dx,
            y2: cy,
            ms: Some(300),
        },
        _ => Action::Swipe {
            x1: cx,
            y1: cy + dy,
            x2: cx,
            y2: cy - dy,
            ms: Some(350),
        },
    }
}

/// Notices when the model's actions stop changing the screen.
#[derive(Default)]
pub(crate) struct Stall {
    last: String,
    n: u32,
}

impl Stall {
    /// A new screen was read. Tells the model (in the last history entry) when its action
    /// changed nothing, e.g. scrolling a list that ended. Models tend to repeat a dead end: after
    /// 3 no-change actions in a row this returns true and notes in the history that the caller
    /// goes back one level, which it then does before looking again.
    /// Only an action done to the screen that went through can have changed nothing. The user's answer, a note the system
    /// added, a web search or a refused action did not touch it: they are not counted, and nothing is said under them
    /// (saying 「屏幕没有变化」 under the user's answer told the model its answer had done nothing).
    pub(crate) fn see(&mut self, lines: &str, history: &mut Vec<serde_json::Value>) -> bool {
        let now = mask_clock(lines);
        if !self.last.is_empty() && now == self.last {
            if let Some(last) = history.last_mut().filter(|h| {
                touches_screen(&h["action"]["kind"])
                    && h["result"].as_str().is_some_and(|r| r.starts_with("ok"))
            }) {
                self.n += 1;
                last["result"] = json!(format!(
                    "{}，但屏幕没有变化（列表可能已到底，换个做法）",
                    last["result"].as_str().unwrap_or("ok")
                ));
            }
        } else {
            self.n = 0;
        }
        self.last = now;
        if self.n >= 3 {
            self.n = 0;
            self.last.clear();
            history.push(json!({ "action": { "kind": "back" }, "result": "系统自动返回上一级：前 3 步屏幕都没变化，这条路走不通，请在上一级找别的入口" }));
            return true;
        }
        false
    }
}

/// Whether an action of this kind is done to the screen (and so may have left it as it was).
fn touches_screen(kind: &serde_json::Value) -> bool {
    matches!(
        kind.as_str(),
        Some(
            "tap"
                | "tap_at"
                | "long_press"
                | "swipe"
                | "drag"
                | "input"
                | "back"
                | "home"
                | "launch"
        )
    )
}

/// The screen's text with clock-like times (`00:12`, `1:02:33`) blanked: a playing video or a timer changes them every
/// second, and a screen that differs only by them has not moved.
pub(crate) fn mask_clock(lines: &str) -> String {
    let b = lines.as_bytes();
    let mut out = String::with_capacity(lines.len());
    let mut i = 0;
    while i < b.len() {
        if b[i].is_ascii_digit() {
            let mut j = i;
            while j < b.len() && b[j].is_ascii_digit() {
                j += 1;
            }
            let mut end = j;
            while end + 1 < b.len() && b[end] == b':' && b[end + 1].is_ascii_digit() {
                end += 1;
                while end < b.len() && b[end].is_ascii_digit() {
                    end += 1;
                }
            }
            if end > j {
                out.push('#');
            } else {
                out.push_str(&lines[i..j]);
            }
            i = end;
        } else {
            let ch = lines[i..].chars().next().unwrap_or(' ');
            out.push(ch);
            i += ch.len_utf8();
        }
    }
    out
}

fn a_json(a: &ModelAction) -> serde_json::Value {
    json!({ "kind": a.kind, "node": a.node, "dir": a.dir, "text": a.text })
}

fn record(
    log: &mut RunLog<'_>,
    step: u32,
    a: &ModelAction,
    action: serde_json::Value,
    result: StepResult,
    ms: u64,
    cost: f64,
) {
    let rec = StepRecord {
        step_path: format!("explore[{step}]"),
        intent: a.observation.clone(),
        method: Method::Ai,
        action,
        result,
        reason: a.reason.clone(),
        confidence: None,
        screenshot: None,
        ms,
        cost_cny: cost,
    };
    if let Err(e) = log.step(&rec) {
        log::warn!("explore log: {e:#}");
    }
}

/// Strip code fences and check that the draft parses as a skill.
fn check_draft(yaml: Option<&str>) -> (Option<String>, Option<String>) {
    let Some(y) = yaml else {
        return (None, Some("模型没有给出脚本".into()));
    };
    let y = y
        .trim()
        .trim_start_matches("```yaml")
        .trim_start_matches("```")
        .trim_end_matches("```")
        .trim()
        .to_string();
    let err = Skill::parse(&y).err().map(|e| format!("{e:#}"));
    (Some(y), err)
}

fn finish(
    log: &RunLog<'_>,
    status: &str,
    steps: u32,
    cost: f64,
    reason: String,
    draft: Option<(Option<String>, Option<String>)>,
) -> Result<ExploreOutcome> {
    let run_status = if status == "done" { "done" } else { "failed" };
    log.end(run_status, (status != "done").then_some(reason.as_str()))?;
    let (skill_yaml, draft_error) = draft.unwrap_or((None, None));
    Ok(ExploreOutcome {
        status: status.into(),
        steps,
        cost_cny: cost,
        reason,
        skill_yaml,
        draft_error,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::gateway::tests::{FakePhone, screen};

    #[tokio::test]
    async fn exploration_cannot_tap_social_buttons() {
        let s = screen(&[
            ("关注", "", [900, 100, 1060, 180], true),
            ("", "点赞 52790", [800, 1800, 950, 1900], true),
            ("笔记", "", [0, 1000, 200, 1100], true),
        ]);
        let gw = Gateway::new(
            FakePhone::new(&[s.clone(), s.clone(), s]),
            Takeover::default(),
            never_tap_buttons(),
            vec![],
        );
        gw.observe(ObserveMode::Tree).await.unwrap();
        assert!(matches!(
            gw.act(&Action::Tap { x: 980, y: 140 }).await,
            Err(GateError::CommitDenied { .. })
        ));
        assert!(matches!(
            gw.act(&Action::Tap { x: 870, y: 1850 }).await,
            Err(GateError::CommitDenied { .. })
        ));
        gw.act(&Action::Tap { x: 100, y: 1050 }).await.unwrap();
    }

    #[test]
    fn drafts_are_checked() {
        let (y, e) = check_draft(Some(
            "```yaml\nid: xhs.x\napp: com.xingin.xhs\nversion: 1\nsteps:\n  - launch: {}\n```",
        ));
        assert!(y.unwrap().starts_with("id: xhs.x"));
        assert!(e.is_none());
        let (_, e) = check_draft(Some("id: x\napp: y\nversion: 1\nsteps:\n  - fly: {}"));
        assert!(e.is_some());
    }
}
