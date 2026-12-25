//! Account skills use Markdown instructions. Saved scripts use the legacy YAML format.
//!
//! ```yaml
//! id: mine.example
//! app: com.xingin.xhs
//! version: 1
//! steps:
//!   - launch: {}
//!   - wait: { any: [{text: 首页}, {text: 登录}], timeout: 15s }
//!   - if: { exists: {text: 登录}, then: [{ ask: { kind: login, title: 需要重新登录 } }] }
//!   - tap: { sel: {desc: 我}, intent: 底部导航「我」 }
//!   - read: { into: followers, near: {label: 粉丝}, as: count }
//!   - finish: { result: { followers: "{followers}" } }
//! ```
//! Every element-finding step carries an `intent`: plain words the vision fallback uses when
//! the selector stops matching (e.g. after an app update).

use crate::policy::AskKind;
use crate::popups::PopupRule;
use crate::selector::{Near, Selector};
use anyhow::{Context, Result, bail};
use serde::{Deserialize, Deserializer, Serialize};
use std::collections::BTreeMap;
use std::time::Duration;

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Skill {
    /// Only an installed Markdown file can opt into model-directed execution.
    #[serde(skip)]
    pub prompt: Option<std::path::PathBuf>,
    pub id: String,
    pub app: String,
    #[serde(default = "any_version")]
    pub app_versions: String,
    pub version: u32,
    #[serde(default, alias = "name")]
    pub title: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub budget: Budget,
    /// Irreversible submits this skill may perform, and the button that performs each one.
    /// The gateway refuses taps on these buttons unless the runtime holds a commit token.
    #[serde(default)]
    pub commits: BTreeMap<String, CommitDef>,
    /// Extra "only you" screens for this app, on top of the built-in constant rules.
    #[serde(default)]
    pub human_only: Vec<HumanOnlyRule>,
    /// Popups this app shows (teen mode, notification prompts, campaigns) and how to close them,
    /// on top of the built-in table in `popups.rs`.
    #[serde(default)]
    pub popups: Vec<PopupRule>,
    /// Steps that bring the app back to a known page (e.g. tap the bottom tab 「我」). Run after
    /// the runtime had to relaunch the app because it ended up somewhere else.
    #[serde(default)]
    pub recover: Vec<Step>,
    /// What changes from one run to the next (「给 {who} 发 {text}」): filled in when the skill is
    /// started (from 对话, a job, or the defaults here) and used as `{name}` in the steps.
    #[serde(default)]
    pub params: Vec<Param>,
    /// 能力账本：这条流程能做什么，一项一句，写成用户能懂的话（对话和用户都会看到）。
    #[serde(default)]
    pub can: Vec<String>,
    /// 能力账本：这条流程做不到什么 / 已知限制。对话据此说清缺口、找替代，不能替它许诺。
    #[serde(default)]
    pub cannot: Vec<String>,
    pub steps: Vec<Step>,
}

/// One input of a skill.
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Param {
    /// Used in the steps as `{name}`: letters, digits and `_`.
    pub name: String,
    /// What it is, in the user's words (「搜什么」「发给谁」).
    #[serde(default)]
    pub title: String,
    /// A value it had once (the run the skill was learned from): shown to the model and used for
    /// the trial run, never filled in by itself.
    #[serde(default)]
    pub example: Option<String>,
    /// Used when the run gives no value. A param with a default is never missing.
    #[serde(default)]
    pub default: Option<String>,
    #[serde(default = "yes")]
    pub required: bool,
    /// What kind of value it is: text (the default), a `list` (a few things, 「美食、旅行」), a
    /// `bool` (on / off) or a `number`. Whatever form it arrives in (a model's words, a job's
    /// JSON) it is turned into this before the steps see it.
    #[serde(default, rename = "type")]
    pub kind: ParamKind,
}

#[derive(Debug, Clone, Copy, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ParamKind {
    #[default]
    Text,
    List,
    Bool,
    Number,
}

impl ParamKind {
    /// A given value as this kind, or why it can't be.
    fn coerce(
        self,
        v: &serde_json::Value,
    ) -> std::result::Result<Option<serde_json::Value>, String> {
        use serde_json::Value;
        let text = |v: &Value| match v {
            Value::String(s) => s.trim().to_string(),
            Value::Null => String::new(),
            other => other.to_string(),
        };
        Ok(match self {
            ParamKind::Text => {
                let t = text(v);
                (!t.is_empty()).then_some(Value::String(t))
            }
            ParamKind::List => {
                let items: Vec<Value> = match v {
                    Value::Array(a) => a
                        .iter()
                        .map(text)
                        .filter(|x| !x.is_empty())
                        .map(Value::String)
                        .collect(),
                    other => text(other)
                        .split([',', '，', '、', ';', '；', '\n'])
                        .map(str::trim)
                        .filter(|x| !x.is_empty())
                        .map(|x| Value::String(x.to_string()))
                        .collect(),
                };
                (!items.is_empty()).then_some(Value::Array(items))
            }
            ParamKind::Bool => match v {
                Value::Bool(b) => Some(Value::Bool(*b)),
                Value::Null => None,
                other => match text(other).to_lowercase().as_str() {
                    "" => None,
                    "true" | "yes" | "y" | "on" | "1" | "是" | "要" | "开" | "开启" | "好" => {
                        Some(Value::Bool(true))
                    }
                    "false" | "no" | "n" | "off" | "0" | "否" | "不" | "不要" | "关" | "关闭" => {
                        Some(Value::Bool(false))
                    }
                    t => return Err(format!("「{t}」不是是或否")),
                },
            },
            ParamKind::Number => match v {
                Value::Number(n) => Some(Value::Number(n.clone())),
                Value::Null => None,
                other => {
                    let t = text(other);
                    if t.is_empty() {
                        None
                    } else {
                        Some(
                            t.parse::<f64>()
                                .ok()
                                .filter(|f| f.is_finite())
                                .map(|f| {
                                    if f.fract() == 0.0 {
                                        Value::from(f as i64)
                                    } else {
                                        Value::from(f)
                                    }
                                })
                                .ok_or_else(|| format!("「{t}」不是数字"))?,
                        )
                    }
                }
            },
        })
    }

    /// A default written in the skill, as this kind.
    fn default_value(self, d: &str) -> serde_json::Value {
        self.coerce(&serde_json::Value::String(d.to_string()))
            .ok()
            .flatten()
            .unwrap_or_else(|| serde_json::Value::String(d.to_string()))
    }
}

fn any_version() -> String {
    "*".into()
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Budget {
    #[serde(default = "default_steps")]
    pub steps: u32,
    #[serde(default = "default_vision")]
    pub vision_calls: u32,
    /// Wall-clock limit for one run. When reached, `foreach` loops stop at their next element
    /// and the run finishes normally (it is not a failure).
    #[serde(default)]
    pub max_minutes: Option<f64>,
    /// Rounds of self-healing (close a popup, go back to the app) allowed in one run.
    #[serde(default = "default_recover")]
    pub recover_rounds: u32,
    /// Times one run may ask the model why a step is stuck (see `agent::TriageRequest`).
    #[serde(default = "default_triage")]
    pub triage_calls: u32,
}

fn default_steps() -> u32 {
    200
}
fn default_vision() -> u32 {
    5
}
fn default_recover() -> u32 {
    8
}
fn default_triage() -> u32 {
    3
}

impl Default for Budget {
    fn default() -> Self {
        Budget {
            steps: default_steps(),
            vision_calls: default_vision(),
            max_minutes: None,
            recover_rounds: default_recover(),
            triage_calls: default_triage(),
        }
    }
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct CommitDef {
    pub button: Selector,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct HumanOnlyRule {
    pub text_any: Vec<String>,
    pub kind: AskKind,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
pub enum Step {
    /// Start the app (`package` defaults to the skill's app). `fresh: true` force-stops it first.
    Launch(LaunchStep),
    Stop(LaunchStep),
    Tap(TapStep),
    /// Wait until an element appears (`sel` / `any`) or disappears (`gone`). Fails on timeout.
    Wait(WaitStep),
    /// Type text into the focused field, optionally tapping `sel` first. Verifies by default.
    Input(InputStep),
    Swipe(SwipeStep),
    Back,
    Home,
    Sleep(SleepStep),
    /// Read text or a number off the screen into a variable.
    Read(ReadStep),
    If(IfStep),
    /// Repeat `do` for each element matching `items`, scrolling for more. Inside, `{item.text}`,
    /// `{item.desc}`, `{item.x}`, `{item.y}` describe the current element.
    Foreach(ForeachStep),
    /// Tap the current `foreach` element.
    TapItem(TapItemStep),
    /// Regex named groups from a string into an object variable.
    Parse(ParseStep),
    /// Append a value to the enclosing `foreach`'s `into` list.
    Emit(serde_json::Value),
    /// Ask the model (reply writer etc.); the JSON answer goes into a variable.
    Llm(LlmStep),
    /// Skip the rest of this `foreach` element and go to the next one.
    Next,
    /// `keyboard: adb` / `keyboard: restore` (see Action::Keyboard). The runtime restores the
    /// keyboard when the run ends, whatever happened.
    Keyboard(String),
    /// Pick one value at random into a variable (e.g. a search keyword for this session).
    Pick(PickStep),
    /// Hand over to the user ("需要你") and stop the run.
    Ask(AskStep),
    /// Irreversible submit, decided by trust level and enforced by the gateway.
    Commit(CommitStep),
    Finish(FinishStep),
    Fail(FailStep),
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct LaunchStep {
    #[serde(default)]
    pub package: Option<String>,
    #[serde(default)]
    pub fresh: bool,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct TapStep {
    pub sel: Selector,
    #[serde(default)]
    pub intent: String,
    /// Skip silently when the element is missing (no fallback, no failure).
    #[serde(default)]
    pub optional: bool,
    #[serde(default, deserialize_with = "de_dur_opt")]
    pub timeout: Option<Duration>,
    #[serde(default)]
    pub long: bool,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct WaitStep {
    #[serde(default)]
    pub sel: Option<Selector>,
    #[serde(default)]
    pub any: Option<Vec<Selector>>,
    #[serde(default)]
    pub gone: Option<Selector>,
    #[serde(default, deserialize_with = "de_dur_opt")]
    pub timeout: Option<Duration>,
    #[serde(default)]
    pub intent: String,
    /// On timeout, carry on instead of failing.
    #[serde(default)]
    pub optional: bool,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct InputStep {
    pub text: String,
    #[serde(default)]
    pub sel: Option<Selector>,
    #[serde(default)]
    pub intent: String,
    #[serde(default = "yes")]
    pub verify: bool,
}

fn yes() -> bool {
    true
}

#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum SwipeDir {
    /// Finger moves up: scrolls a list down to show more.
    Up,
    Down,
    Left,
    Right,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct SwipeStep {
    pub dir: SwipeDir,
    /// Fraction of the screen to travel (default 0.5).
    #[serde(default)]
    pub ratio: Option<f32>,
    #[serde(default, deserialize_with = "de_dur_opt")]
    pub duration: Option<Duration>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct SleepStep {
    #[serde(deserialize_with = "de_dur")]
    pub time: Duration,
    /// Random extra time up to this much, to avoid machine-like rhythm.
    #[serde(default, deserialize_with = "de_dur_opt")]
    pub jitter: Option<Duration>,
}

#[derive(Debug, Clone, Copy, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ReadAs {
    #[default]
    Text,
    Count,
    Bounds,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ReadStep {
    pub into: String,
    #[serde(default)]
    pub sel: Option<Selector>,
    #[serde(default)]
    pub near: Option<Near>,
    #[serde(default, rename = "as")]
    pub read_as: ReadAs,
    /// Inside `foreach`: read the n-th labelled node above the current item (1 = closest),
    /// within the same card (`max_dy` px, default 300). Lets a skill iterate over buttons
    /// (e.g. 「回复」) and read the text that belongs to each.
    #[serde(default)]
    pub above_item: Option<u32>,
    #[serde(default)]
    pub max_dy: Option<i32>,
    /// Take the first capture group (or the whole match) of this regex before converting.
    #[serde(default)]
    pub regex: Option<String>,
    #[serde(default)]
    pub optional: bool,
    #[serde(default)]
    pub intent: String,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct IfStep {
    #[serde(default)]
    pub exists: Option<Selector>,
    #[serde(default)]
    pub any: Option<Vec<Selector>>,
    /// Variable condition, e.g. `{ var: r.action, equals: reply }`.
    #[serde(default)]
    pub var: Option<String>,
    #[serde(default)]
    pub equals: Option<serde_json::Value>,
    /// With `var` only: true when the variable is set and not empty / null.
    #[serde(default)]
    pub set: Option<bool>,
    /// Random condition: true with this probability (0..1), e.g. like ~1 in 6 notes.
    #[serde(default)]
    pub chance: Option<f64>,
    #[serde(default)]
    pub then: Vec<Step>,
    #[serde(default, rename = "else")]
    pub otherwise: Vec<Step>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ForeachStep {
    pub items: Selector,
    #[serde(default = "default_max_items")]
    pub max: u32,
    /// Fewer elements handled than this fails the step (a selector that matches nothing must not
    /// pass as "done"). Default 0: none is fine (e.g. no new comments).
    #[serde(default)]
    pub min: u32,
    /// Template for the number of items to handle (overrides `max` when it renders to a number).
    #[serde(default)]
    pub count: Option<String>,
    /// Identity of an element, so it is handled once even after scrolling.
    #[serde(default = "default_item_key")]
    pub key: String,
    #[serde(default)]
    pub scroll: Option<ScrollSpec>,
    /// Collect `emit`ted values into this variable (a list).
    #[serde(default)]
    pub into: Option<String>,
    /// Each finished element is a safe point (recorded in the run's checkpoint).
    #[serde(default)]
    pub checkpoint: bool,
    #[serde(default)]
    pub intent: String,
    #[serde(rename = "do")]
    pub body: Vec<Step>,
}

fn default_max_items() -> u32 {
    10
}
fn default_item_key() -> String {
    "{item.text}|{item.desc}".into()
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ScrollSpec {
    #[serde(default = "default_scroll_dir")]
    pub dir: SwipeDir,
    #[serde(default = "default_max_swipes")]
    pub max_swipes: u32,
    #[serde(default)]
    pub ratio: Option<f32>,
}

fn default_scroll_dir() -> SwipeDir {
    SwipeDir::Up
}
fn default_max_swipes() -> u32 {
    3
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct TapItemStep {
    #[serde(default)]
    pub long: bool,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ParseStep {
    /// Template, e.g. "{item.desc}".
    pub from: String,
    /// Regex with named groups; each group becomes a field.
    pub regex: String,
    pub into: String,
    /// Groups to parse as counts (`1.2万` -> 12000).
    #[serde(default)]
    pub counts: Vec<String>,
    #[serde(default)]
    pub optional: bool,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct AskStep {
    pub kind: AskKind,
    pub title: String,
    #[serde(default)]
    pub body: String,
    /// Create the「需要你」and keep going instead of stopping the run (for decisions that
    /// don't block the phone, e.g. a sensitive comment). Never allowed for human-only kinds.
    #[serde(default, rename = "continue")]
    pub keep_going: bool,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct PickStep {
    pub into: String,
    pub from: Vec<serde_json::Value>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct LlmStep {
    /// Capability: `reply`.
    pub cap: String,
    /// Input; for `reply`, the comment object `{user, text, note}`.
    pub input: serde_json::Value,
    pub into: String,
    /// Identity of the item, so a confirmed send run uses the user's text instead of asking again.
    #[serde(default)]
    pub target: String,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct CommitStep {
    /// Must be declared under the skill's `commits`.
    pub kind: String,
    /// Idempotency key, e.g. "{comment.user}|{comment.text|head:20}". Done keys are skipped.
    #[serde(default)]
    pub target: String,
    #[serde(default)]
    pub payload: serde_json::Value,
    #[serde(default)]
    pub intent: String,
    /// Steps that set the submit up (open the reply box, type). They run only after the
    /// decision allows the submit, so a draft waiting for confirmation never types anything.
    #[serde(default)]
    pub prepare: Vec<Step>,
    /// Proof that the submit worked.
    #[serde(default)]
    pub assert: Option<WaitStep>,
    /// When the trust level doesn't allow it, put it in the confirm stream (true, default) or
    /// just skip it (false; for likes / follows).
    #[serde(default = "yes")]
    pub confirmable: bool,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct FinishStep {
    #[serde(default)]
    pub result: serde_json::Value,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct FailStep {
    pub reason: String,
}

pub fn prompt_files(dir: &std::path::Path) -> impl Iterator<Item = std::path::PathBuf> {
    crate::social::platform_ids()
        .flat_map(move |platform| std::fs::read_dir(dir.join(platform)).into_iter().flatten())
        .flatten()
        .map(|entry| entry.path().join("SKILL.md"))
        .filter(|path| path.is_file())
}

impl Skill {
    pub fn parse(yaml: &str) -> Result<Skill> {
        // Go through JSON: serde_norway maps enums to YAML tags (`!launch`), while skills are
        // written as plain single-key maps (`- launch: {}`), which serde_json understands.
        let value: serde_json::Value = serde_norway::from_str(yaml).context("parse skill yaml")?;
        let skill: Skill = serde_json::from_value(value).context("invalid skill")?;
        skill.validate()?;
        Ok(skill)
    }

    pub fn load(path: &std::path::Path) -> Result<Skill> {
        if path.ends_with("SKILL.md") {
            let header = crate::chat::skill_header(path)?;
            let mut meta: serde_json::Value = serde_norway::from_str(&header)?;
            let fields = meta.as_object_mut().context("技能元数据无效")?;
            let runs = fields.remove("runs");
            anyhow::ensure!(
                runs.is_none_or(|id| Some(&id) == fields.get("id")),
                "技能标识不一致"
            );
            anyhow::ensure!(
                !fields.contains_key("steps") && !fields.contains_key("recover"),
                "提示词技能不能包含脚本步骤"
            );
            fields.insert("steps".into(), serde_json::json!([]));
            let mut skill: Skill = serde_json::from_value(meta)?;
            let (platform, name) = skill.id.split_once('.').context("技能缺少平台标识")?;
            anyhow::ensure!(
                path.ends_with(std::path::Path::new(platform).join(name).join("SKILL.md"))
                    && crate::social::platform(platform)?.package == skill.app,
                "技能目录、平台或应用包名不匹配"
            );
            skill.prompt = Some(path.to_owned());
            skill.validate()?;
            return Ok(skill);
        }
        let text =
            std::fs::read_to_string(path).with_context(|| format!("read {}", path.display()))?;
        Skill::parse(&text).with_context(|| format!("skill {}", path.display()))
    }

    pub fn validate(&self) -> Result<()> {
        if self.id.trim().is_empty() || self.app.trim().is_empty() {
            bail!("skill needs id and app");
        }
        for (kind, def) in &self.commits {
            def.button
                .validate()
                .with_context(|| format!("commits.{kind}.button"))?;
        }
        for (i, r) in self.human_only.iter().enumerate() {
            if r.text_any.is_empty() {
                bail!("human_only[{i}] has no text_any");
            }
        }
        for (i, r) in self.popups.iter().enumerate() {
            if r.tap.is_empty() {
                bail!("popups[{i}] has no tap");
            }
        }
        let mut names = std::collections::HashSet::new();
        for (i, p) in self.params.iter().enumerate() {
            if p.name.is_empty()
                || !p
                    .name
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || c == '_')
                || p.name.starts_with(|c: char| c.is_ascii_digit())
            {
                bail!(
                    "params[{i}]: name「{}」只能用字母、数字和 _，且不能以数字开头",
                    p.name
                );
            }
            if !names.insert(p.name.as_str()) {
                bail!("params[{i}]: 参数 {} 写了两次", p.name);
            }
        }
        validate_steps(&self.recover, "recover", self)?;
        validate_steps(&self.steps, "steps", self)?;
        // Things only a run would tell, found without one (a skill is no longer tried on the
        // phone before it is saved).
        stray_emit(&self.steps, false, "steps")?;
        stray_emit(&self.recover, false, "recover")
    }

    /// The values for one run: `given` (from 对话 or a job) over the defaults, each as its param's
    /// kind. Missing required ones, names the skill doesn't have and values of the wrong kind are
    /// errors that say which, in the user's words.
    pub fn bind(&self, given: &serde_json::Value) -> Result<BTreeMap<String, serde_json::Value>> {
        let mut out = BTreeMap::new();
        if let Some(m) = given.as_object() {
            for (k, v) in m {
                let Some(p) = self.params.iter().find(|p| &p.name == k) else {
                    let known: Vec<&str> = self.params.iter().map(|p| p.name.as_str()).collect();
                    bail!(
                        "「{}」没有参数 {k}（它的参数：{}）",
                        self.display_title(),
                        if known.is_empty() {
                            "无".into()
                        } else {
                            known.join("、")
                        }
                    );
                };
                match p.kind.coerce(v) {
                    Ok(Some(v)) => {
                        out.insert(k.clone(), v);
                    }
                    Ok(None) => {}
                    Err(why) => bail!(
                        "参数{}：{why}",
                        if p.title.is_empty() {
                            p.name.clone()
                        } else {
                            format!("「{}」", p.title)
                        }
                    ),
                }
            }
        }
        let mut missing = vec![];
        for p in &self.params {
            if out.contains_key(&p.name) {
                continue;
            }
            match (&p.default, p.required) {
                (Some(d), _) => {
                    out.insert(p.name.clone(), p.kind.default_value(d));
                }
                (None, true) => missing.push(if p.title.is_empty() {
                    p.name.clone()
                } else {
                    format!("{}（{}）", p.title, p.name)
                }),
                // Nothing given and nothing to fall back on: text reads as empty, the rest is
                // simply not set (a step that needs it sees it as not there).
                (None, false) if p.kind == ParamKind::Text => {
                    out.insert(p.name.clone(), serde_json::Value::String(String::new()));
                }
                (None, false) => {}
            }
        }
        if !missing.is_empty() {
            bail!(
                "「{}」还缺参数：{}",
                self.display_title(),
                missing.join("、")
            );
        }
        Ok(out)
    }

    /// The values a trial run uses: each param's example (or default).
    pub fn examples(&self) -> serde_json::Value {
        let m: serde_json::Map<String, serde_json::Value> = self
            .params
            .iter()
            .filter_map(|p| {
                p.example
                    .clone()
                    .or_else(|| p.default.clone())
                    .map(|v| (p.name.clone(), serde_json::Value::String(v)))
            })
            .collect();
        serde_json::Value::Object(m)
    }

    fn display_title(&self) -> &str {
        if self.title.is_empty() {
            &self.id
        } else {
            &self.title
        }
    }

    /// Selectors of every commit button: the gateway blocks taps on these without a token.
    pub fn commit_buttons(&self) -> Vec<(String, Selector)> {
        let mut buttons: Vec<_> = self
            .commits
            .iter()
            .map(|(k, d)| (k.clone(), d.button.clone()))
            .collect();
        if self.prompt.is_some() {
            // Keep the more specific selectors first so their one-shot tokens win ties.
            buttons.extend(crate::phone_task::commit_buttons());
        }
        buttons
    }
}

/// `emit` adds a row to the list of the `foreach … into:` it sits in; anywhere else it fails when
/// the skill runs. (Outputs of a plain skill go in `finish: { result: … }`.)
fn stray_emit(steps: &[Step], in_collecting_loop: bool, path: &str) -> Result<()> {
    for (i, step) in steps.iter().enumerate() {
        let p = format!("{path}[{i}]");
        match step {
            Step::Emit(_) if !in_collecting_loop => bail!(
                "{p}: emit 只能放在带 into 的 foreach 里；要给出结果，把值写进 finish 的 result"
            ),
            Step::Foreach(f) => stray_emit(&f.body, f.into.is_some(), &format!("{p}.do"))?,
            Step::If(s) => {
                stray_emit(&s.then, in_collecting_loop, &format!("{p}.then"))?;
                stray_emit(&s.otherwise, in_collecting_loop, &format!("{p}.else"))?;
            }
            Step::Commit(c) => stray_emit(&c.prepare, in_collecting_loop, &format!("{p}.prepare"))?,
            _ => {}
        }
    }
    Ok(())
}

fn validate_steps(steps: &[Step], path: &str, skill: &Skill) -> Result<()> {
    for (i, step) in steps.iter().enumerate() {
        let p = format!("{path}[{i}]");
        let check = |s: &Selector, what: &str| s.validate().with_context(|| format!("{p}.{what}"));
        match step {
            Step::Tap(t) => check(&t.sel, "sel")?,
            Step::Wait(w) => validate_wait(w, &p)?,
            Step::Input(s) => {
                if let Some(sel) = &s.sel {
                    check(sel, "sel")?;
                }
            }
            Step::Read(r) => {
                match (&r.sel, &r.near, r.above_item) {
                    (Some(s), None, None) => check(s, "sel")?,
                    (None, Some(_), None) | (None, None, Some(_)) => {}
                    _ => bail!("{p}: read needs exactly one of sel / near / above_item"),
                }
                if r.into.trim().is_empty() {
                    bail!("{p}: read needs `into`");
                }
                if let Some(re) = &r.regex {
                    regex::Regex::new(re).with_context(|| format!("{p}.regex"))?;
                }
            }
            Step::If(s) => {
                if let Some(c) = s.chance {
                    if !(0.0..=1.0).contains(&c)
                        || s.exists.is_some()
                        || s.any.is_some()
                        || s.var.is_some()
                    {
                        bail!("{p}: if chance must be within 0..1 and used alone");
                    }
                    validate_steps(&s.then, &format!("{p}.then"), skill)?;
                    validate_steps(&s.otherwise, &format!("{p}.else"), skill)?;
                    continue;
                }
                match (&s.exists, &s.any, &s.var) {
                    (Some(e), None, None) => check(e, "exists")?,
                    (None, Some(list), None) if !list.is_empty() => {
                        for sel in list {
                            check(sel, "any")?;
                        }
                    }
                    (None, None, Some(_)) => {
                        if s.equals.is_none() == s.set.is_none() {
                            bail!("{p}: if var needs exactly one of equals / set");
                        }
                    }
                    _ => bail!("{p}: if needs exactly one of exists / any / var"),
                }
                validate_steps(&s.then, &format!("{p}.then"), skill)?;
                validate_steps(&s.otherwise, &format!("{p}.else"), skill)?;
            }
            Step::Ask(a) => {
                if a.keep_going && a.kind.is_human_only() {
                    bail!(
                        "{p}: ask of kind {:?} must stop the run (continue: true is not allowed)",
                        a.kind
                    );
                }
            }
            Step::Pick(pk) => {
                if pk.from.is_empty() {
                    bail!("{p}: pick needs a non-empty `from`");
                }
            }
            Step::Keyboard(k) => {
                if k != "adb" && k != "restore" {
                    bail!("{p}: keyboard must be `adb` or `restore`");
                }
            }
            Step::Llm(l) => {
                if l.cap != "reply" {
                    bail!("{p}: unknown llm cap `{}` (supported: reply)", l.cap);
                }
            }
            Step::Commit(c) => {
                if !skill.commits.contains_key(&c.kind) {
                    bail!(
                        "{p}: commit kind `{}` is not declared under `commits`",
                        c.kind
                    );
                }
                if c.prepare.iter().any(|s| matches!(s, Step::Commit(_))) {
                    bail!("{p}: commit.prepare cannot contain another commit");
                }
                validate_steps(&c.prepare, &format!("{p}.prepare"), skill)?;
                if let Some(a) = &c.assert {
                    validate_wait(a, &format!("{p}.assert"))?;
                }
            }
            Step::Foreach(f) => {
                check(&f.items, "items")?;
                if f.max == 0 {
                    bail!("{p}: foreach max must be at least 1");
                }
                validate_steps(&f.body, &format!("{p}.do"), skill)?;
            }
            Step::Parse(ps) => {
                let re = regex::Regex::new(&ps.regex).with_context(|| format!("{p}.regex"))?;
                if re.capture_names().flatten().next().is_none() {
                    bail!("{p}: parse regex needs at least one named group, e.g. (?P<likes>...)");
                }
                for c in &ps.counts {
                    if !re.capture_names().flatten().any(|n| n == c) {
                        bail!("{p}: counts names unknown group `{c}`");
                    }
                }
            }
            Step::Swipe(s) if s.ratio.is_some_and(|r| !(0.05..=0.95).contains(&r)) => {
                bail!("{p}: swipe ratio must be within 0.05..0.95");
            }
            _ => {}
        }
    }
    Ok(())
}

fn validate_wait(w: &WaitStep, p: &str) -> Result<()> {
    let n = w.sel.is_some() as u8 + w.any.is_some() as u8 + w.gone.is_some() as u8;
    if n != 1 {
        bail!("{p}: wait needs exactly one of sel / any / gone");
    }
    for s in w
        .sel
        .iter()
        .chain(w.gone.iter())
        .chain(w.any.iter().flatten())
    {
        s.validate().with_context(|| p.to_string())?;
    }
    Ok(())
}

pub use loop_scheduler::parse_duration;

#[derive(Deserialize)]
#[serde(untagged)]
enum DurRepr {
    Ms(u64),
    Text(String),
}

fn de_dur<'de, D: Deserializer<'de>>(d: D) -> Result<Duration, D::Error> {
    match DurRepr::deserialize(d)? {
        DurRepr::Ms(ms) => Ok(Duration::from_millis(ms)),
        DurRepr::Text(s) => parse_duration(&s).map_err(serde::de::Error::custom),
    }
}

fn de_dur_opt<'de, D: Deserializer<'de>>(d: D) -> Result<Option<Duration>, D::Error> {
    de_dur(d).map(Some)
}

#[cfg(test)]
mod tests {
    use super::*;

    const YAML: &str = r#"
id: test.reply
app: com.xingin.xhs
version: 2
budget: { steps: 50 }
commits:
  reply: { button: { text_any: [发送] } }
human_only:
  - { text_any: [账号异常], kind: verify }
steps:
  - launch: { fresh: true }
  - wait: { any: [{text: 首页}, {text: 登录}], timeout: 15s }
  - if:
      exists: { text: 登录 }
      then:
        - ask: { kind: login, title: 需要重新登录 }
      else:
        - tap: { sel: { desc: 我 }, intent: 底部「我」, timeout: 3s }
  - back
  - sleep: { time: 1s, jitter: 500ms }
  - swipe: { dir: up, ratio: 0.6 }
  - read: { into: followers, near: { label: 粉丝 }, as: count }
  - input: { text: "{draft.text}", sel: { class: EditText } }
  - commit: { kind: reply, target: "{c}", payload: { text: hi }, assert: { sel: { text_contains: hi } } }
  - finish: { result: { followers: "{followers}" } }
"#;

    #[test]
    fn parses_full_example() {
        let s = Skill::parse(YAML).unwrap();
        assert_eq!(s.id, "test.reply");
        assert_eq!(s.budget.steps, 50);
        assert_eq!(s.budget.vision_calls, 5);
        assert_eq!(s.steps.len(), 10);
        assert!(matches!(
            s.steps[0],
            Step::Launch(LaunchStep { fresh: true, .. })
        ));
        assert!(matches!(s.steps[3], Step::Back));
        match &s.steps[1] {
            Step::Wait(w) => assert_eq!(w.timeout, Some(Duration::from_secs(15))),
            _ => panic!(),
        }
        match &s.steps[2] {
            Step::If(i) => {
                assert_eq!(i.then.len(), 1);
                assert!(
                    matches!(&i.otherwise[0], Step::Tap(t) if t.timeout == Some(Duration::from_secs(3)))
                );
            }
            _ => panic!(),
        }
        assert_eq!(s.commit_buttons()[0].0, "reply");
    }

    #[test]
    fn rejects_bad_skills() {
        let bad_commit = YAML.replace("commit: { kind: reply", "commit: { kind: publish");
        assert!(format!("{:#}", Skill::parse(&bad_commit).unwrap_err()).contains("not declared"));
        let unknown_step = YAML.replace("  - back\n", "  - jump: {}\n");
        assert!(Skill::parse(&unknown_step).is_err());
        let typo_field = YAML.replace("intent: 底部「我」", "intnet: 底部「我」");
        assert!(Skill::parse(&typo_field).is_err());
        let empty_sel = YAML.replace("sel: { desc: 我 }", "sel: {}");
        assert!(Skill::parse(&empty_sel).is_err());
        let two_waits = YAML.replace("wait: { any:", "wait: { sel: {text: x}, any:");
        assert!(Skill::parse(&two_waits).is_err());
    }

    #[test]
    fn parses_durations() {
        assert_eq!(parse_duration("1500").unwrap(), Duration::from_millis(1500));
        assert_eq!(parse_duration("2s").unwrap(), Duration::from_secs(2));
        assert_eq!(parse_duration("1.5s").unwrap(), Duration::from_millis(1500));
        assert_eq!(parse_duration("3m").unwrap(), Duration::from_secs(180));
        assert_eq!(parse_duration("2h").unwrap(), Duration::from_secs(7200));
        assert!(parse_duration("2d").is_err());
        assert!(parse_duration("abc").is_err());
    }

    const PARAM_SKILL: &str = r#"
id: mine.search
title: 抖音搜视频
app: com.ss.android.ugc.aweme
version: 1
params:
  - { name: keyword, title: 搜什么, example: 猫咪 }
  - { name: count, title: 看几个, default: "3", required: false }
  - { name: note, title: 备注, required: false }
steps:
  - input: { text: "{keyword}" }
  - finish: { result: { keyword: "{keyword}" } }
"#;

    #[test]
    fn params_bind_with_defaults_and_say_what_is_missing() {
        let k = Skill::parse(PARAM_SKILL).unwrap();
        assert_eq!(k.params.len(), 3);
        assert!(k.params[0].required && !k.params[1].required);
        let v = k.bind(&serde_json::json!({ "keyword": " 狗狗 " })).unwrap();
        assert_eq!(v["keyword"], "狗狗", "trimmed");
        assert_eq!(v["count"], "3", "default filled in");
        assert_eq!(v["note"], "", "optional without a default is empty");
        let e = k.bind(&serde_json::json!({})).unwrap_err().to_string();
        assert!(e.contains("还缺参数：搜什么（keyword）"), "{e}");
        let e = k
            .bind(&serde_json::json!({ "keyword": "猫", "who": "x" }))
            .unwrap_err()
            .to_string();
        assert!(
            e.contains("没有参数 who") && e.contains("keyword、count、note"),
            "{e}"
        );
        // A number is fine (the model may send one), and an empty string counts as missing.
        assert_eq!(
            k.bind(&serde_json::json!({ "keyword": "猫", "count": 5 }))
                .unwrap()["count"],
            "5"
        );
        assert!(k.bind(&serde_json::json!({ "keyword": "  " })).is_err());
        assert_eq!(
            k.examples(),
            serde_json::json!({ "keyword": "猫咪", "count": "3" })
        );
    }

    #[test]
    fn param_names_are_checked() {
        let bad = PARAM_SKILL.replace("name: keyword", "name: key word");
        assert!(Skill::parse(&bad).is_err());
        let twice = PARAM_SKILL.replace("name: note", "name: keyword");
        assert!(
            Skill::parse(&twice)
                .unwrap_err()
                .to_string()
                .contains("写了两次")
                || format!("{:#}", Skill::parse(&twice).unwrap_err()).contains("写了两次")
        );
        // A skill without params binds to nothing, and refuses any.
        let plain = Skill::parse(YAML).unwrap();
        assert!(plain.bind(&serde_json::json!({})).unwrap().is_empty());
        assert!(plain.bind(&serde_json::json!({ "x": "1" })).is_err());
    }
}

#[cfg(test)]
mod param_kind_tests {
    use super::*;
    use serde_json::json;

    const Y: &str = r#"
id: t.kinds
app: a
version: 1
params:
  - { name: topics, title: 话题, type: list, required: false }
  - { name: like, type: bool, required: false, default: "否" }
  - { name: n, title: 几条, type: number, required: false, default: "10" }
steps:
  - finish: {}
"#;

    #[test]
    fn params_arrive_as_their_kind_whatever_form_they_came_in() {
        let k = Skill::parse(Y).unwrap();
        // A model's words.
        let v = k
            .bind(&json!({ "topics": "美食、旅行，露营", "like": "是", "n": "5" }))
            .unwrap();
        assert_eq!(v["topics"], json!(["美食", "旅行", "露营"]));
        assert_eq!(v["like"], json!(true));
        assert_eq!(v["n"], json!(5));
        // A job's JSON.
        let v = k
            .bind(&json!({ "topics": ["a", " b ", ""], "like": true, "n": 12 }))
            .unwrap();
        assert_eq!(
            (v["topics"].clone(), v["like"].clone(), v["n"].clone()),
            (json!(["a", "b"]), json!(true), json!(12))
        );
        // Nothing given: defaults, typed; a list with no default is just not set.
        let v = k.bind(&json!({})).unwrap();
        assert_eq!(
            v["like"],
            json!(false),
            "the default 否 is false, which `equals: true` needs"
        );
        assert_eq!(v["n"], json!(10));
        assert!(!v.contains_key("topics"));
        // Wrong kind says which param.
        let e = k.bind(&json!({ "n": "很多" })).unwrap_err().to_string();
        assert!(e.contains("「几条」") && e.contains("不是数字"), "{e}");
        assert!(
            k.bind(&json!({ "like": "也许" }))
                .unwrap_err()
                .to_string()
                .contains("不是是或否")
        );
    }

    #[test]
    fn the_bundled_ops_skills_declare_their_params_and_keep_old_job_params_working() {
        let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../skills/xhs");
        let load = |n: &str| Skill::load(&dir.join(n)).unwrap();
        let warm = load("warmup/SKILL.md");
        assert_eq!(
            warm.params
                .iter()
                .map(|p| p.name.as_str())
                .collect::<Vec<_>>(),
            ["topics", "like", "follow"]
        );
        // What a job of today holds still binds: topics as a list, like as a real bool.
        let v = warm
            .bind(&json!({ "topics": ["美食", "旅行"], "like": true }))
            .unwrap();
        assert_eq!(
            (v["topics"].clone(), v["like"].clone(), v["follow"].clone()),
            (json!(["美食", "旅行"]), json!(true), json!(false))
        );
        // None of the bundled skills needs a value to start: a job with no params must still run.
        for f in [
            "warmup/SKILL.md",
            "read_stats/SKILL.md",
            "reply_comments/SKILL.md",
            "morning_check/SKILL.md",
            "publish/SKILL.md",
        ] {
            let k = load(f);
            assert!(
                k.bind(&json!({})).is_ok(),
                "{f} starts with no params given"
            );
        }
        assert_eq!(
            load("read_stats/SKILL.md").bind(&json!({})).unwrap()["notes"],
            json!(10)
        );
        assert_eq!(
            load("reply_comments/SKILL.md")
                .bind(&json!({ "limit": "5" }))
                .unwrap()["limit"],
            json!(5)
        );
    }
}

#[cfg(test)]
mod emit_tests {
    use super::*;

    const HEAD: &str = "id: t.e\napp: a\nversion: 1\nsteps:\n";

    #[test]
    fn an_emit_outside_a_collecting_loop_is_found_without_running_the_skill() {
        let e = Skill::parse(&format!("{HEAD}  - tap: {{ sel: {{ text: 好 }}, timeout: 1s }}\n  - emit: {{ a: \"1\" }}\n  - finish: {{}}\n")).unwrap_err();
        let msg = format!("{e:#}");
        assert!(
            msg.contains("steps[1]")
                && msg.contains("emit 只能放在带 into 的 foreach 里")
                && msg.contains("finish 的 result"),
            "{msg}"
        );
        // In a loop that does not collect: still wrong.
        let e = Skill::parse(&format!(
            "{HEAD}  - foreach: {{ items: {{ text: 条目 }}, do: [ {{ emit: {{ a: \"1\" }} }} ] }}\n"
        ))
        .unwrap_err();
        assert!(format!("{e:#}").contains("steps[0].do[0]"), "{e:#}");
        // In the loop that collects, also under an if: fine.
        Skill::parse(&format!("{HEAD}  - foreach: {{ items: {{ text: 条目 }}, into: rows, do: [ {{ emit: {{ a: \"1\" }} }}, {{ if: {{ chance: 0.5, then: [ {{ emit: {{ b: \"2\" }} }} ] }} }} ] }}\n  - finish: {{}}\n")).unwrap();
    }

    #[test]
    fn every_bundled_skill_still_parses() {
        let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../skills");
        let files = super::prompt_files(&dir).collect::<Vec<_>>();
        let catalog = crate::chat::ai_skills_from(&dir, None, false);
        assert_eq!(files.len(), 10);
        for file in files {
            let skill = Skill::load(&file).unwrap();
            assert!(skill.steps.is_empty() && skill.prompt.is_some());
            assert_eq!(file, crate::orchestrator::skill_path(&dir, &skill.id));
            let entry = catalog.iter().find(|entry| entry.id == skill.id).unwrap();
            assert!(entry.instructions.is_empty());
            assert!(!entry.clone().load_instructions().unwrap().instructions.is_empty());
        }
    }
}
