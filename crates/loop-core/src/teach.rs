//! 示范给它看: what the user does on a taken-over phone becomes a skill.
//!
//! While recording, the app keeps a fresh uiautomator dump of the phone. Each gesture the user
//! makes on the mirrored screen (tap, long press, swipe, typed text, 返回 / 主页) is matched
//! against the dump taken *before* it — the screen the user was looking at — and turned into a
//! step with a selector, the same kind a person writes by hand (`text` / `desc` / `id`, an
//! `index` when the label repeats). Every step also gets an `intent` sentence, so when the app
//! changes and the selector no longer matches, the runtime's vision fallback can still find it.
//!
//! `compile` writes the steps as a skill YAML (`mine.<name>`), which is saved in the user's
//! own skills folder (not the app bundle, so updates never overwrite it).

use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use anyhow::{Context, Result, bail};
use loop_device::uitree::{Node, UiTree};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::selector::{Selector, node_at, tap_target};
use crate::skill::Skill;

/// A gesture on the mirrored screen. Coordinates are 0..1 of the screen (as the UI sends them).
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(tag = "t", rename_all = "snake_case")]
pub enum TeachEvent {
    Tap {
        x: f64,
        y: f64,
        #[serde(default)]
        long: bool,
    },
    Swipe {
        x1: f64,
        y1: f64,
        x2: f64,
        y2: f64,
    },
    Text {
        text: String,
    },
    /// `back` / `home` / `recents` / `enter`.
    Key {
        key: String,
    },
}

/// One recorded step, as shown in the 示范 panel and compiled into YAML.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TaughtStep {
    /// `tap` / `long` / `swipe` / `input` / `back` / `home` / `note`.
    pub kind: String,
    /// What the user did, in a few words: 点「发布」, 输入「周末去哪儿」, 往上滑.
    pub label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sel: Option<Selector>,
    pub intent: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    /// Swipe: `up` / `down` / `left` / `right` and how far (0..1).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dir: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ratio: Option<f64>,
    /// App on screen when the step was made.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub package: Option<String>,
    /// `false`: the element had no stable label (or the screen had not been read yet since the
    /// last gesture), so at run time this step leans on the vision fallback.
    pub sure: bool,
}

#[derive(Debug, Default)]
pub struct Recording {
    /// App on screen when recording started.
    pub start_package: Option<String>,
    pub steps: Vec<TaughtStep>,
    /// App on screen at the latest read: where the last step led (a tap on a home-screen icon
    /// opens an app only the next screen shows).
    pub last_package: Option<String>,
}

impl Recording {
    pub fn new(start: Option<&UiTree>) -> Recording {
        let p = start.and_then(|t| t.package()).map(String::from);
        Recording {
            start_package: p.clone(),
            steps: vec![],
            last_package: p,
        }
    }

    /// A newer screen was read (the recorder does this after every gesture).
    pub fn seen(&mut self, tree: &UiTree) {
        if let Some(p) = tree.package() {
            self.last_package = Some(p.to_string());
        }
    }

    /// Record one gesture. `tree`: the latest dump; `fresh`: it was taken after the previous
    /// gesture settled (else the screen may have moved on and the step is marked unsure).
    pub fn push(
        &mut self,
        ev: &TeachEvent,
        tree: Option<&UiTree>,
        fresh: bool,
    ) -> Option<&TaughtStep> {
        let package = tree.and_then(|t| t.package()).map(String::from);
        let step = match ev {
            TeachEvent::Text { text } => {
                if text.is_empty() {
                    return None;
                }
                // Typing arrives in pieces (each IME commit): one input step per field.
                if let Some(last) = self.steps.last_mut().filter(|s| s.kind == "input") {
                    let t = format!("{}{}", last.text.as_deref().unwrap_or_default(), text);
                    last.label = format!("输入「{}」", clip(&t, 16));
                    last.text = Some(t);
                    return self.steps.last();
                }
                // The field being typed into: replay waits for it and taps it first (typing right
                // after the tap that opened a page gets lost while the page is still starting).
                let field = tree.and_then(input_target);
                TaughtStep {
                    kind: "input".into(),
                    label: format!("输入「{}」", clip(text, 16)),
                    sure: field.is_some(),
                    sel: field,
                    intent: "正在输入的输入框".into(),
                    text: Some(text.clone()),
                    dir: None,
                    ratio: None,
                    package,
                }
            }
            TeachEvent::Key { key } if key == "backspace" => {
                // Fixing a typo: take it out of what was typed.
                let last = self.steps.last_mut().filter(|s| s.kind == "input")?;
                let mut t = last.text.take().unwrap_or_default();
                t.pop();
                if t.is_empty() {
                    self.steps.pop();
                    return None;
                }
                last.label = format!("输入「{}」", clip(&t, 16));
                last.text = Some(t);
                return self.steps.last();
            }
            TeachEvent::Key { key } => {
                let (kind, label) = match key.as_str() {
                    "back" => ("back", "返回".to_string()),
                    "home" => ("home", "回到桌面".to_string()),
                    "enter" => (
                        "note",
                        "按了回车（脚本暂不支持按键，运行时会跳过）".to_string(),
                    ),
                    other => (
                        "note",
                        format!("按了「{other}」（脚本暂不支持，运行时会跳过）"),
                    ),
                };
                TaughtStep {
                    kind: kind.into(),
                    label,
                    sel: None,
                    intent: String::new(),
                    text: None,
                    dir: None,
                    ratio: None,
                    package,
                    sure: kind != "note",
                }
            }
            TeachEvent::Swipe { x1, y1, x2, y2 } => {
                let (dx, dy) = (x2 - x1, y2 - y1);
                let (dir, ratio) = if dy.abs() >= dx.abs() {
                    (if dy < 0.0 { "up" } else { "down" }, dy.abs())
                } else {
                    (if dx < 0.0 { "left" } else { "right" }, dx.abs())
                };
                let ratio = (ratio.clamp(0.2, 0.8) * 10.0).round() / 10.0;
                let label = match dir {
                    "up" => "往上滑（看更多）",
                    "down" => "往下滑",
                    "left" => "往左滑",
                    _ => "往右滑",
                };
                TaughtStep {
                    kind: "swipe".into(),
                    label: label.into(),
                    sel: None,
                    intent: String::new(),
                    text: None,
                    dir: Some(dir.into()),
                    ratio: Some(ratio),
                    package,
                    sure: true,
                }
            }
            TeachEvent::Tap { x, y, long } => {
                let kind = if *long { "long" } else { "tap" };
                let verb = if *long { "长按" } else { "点" };
                match tree.and_then(|t| resolve_tap(t, *x, *y)) {
                    Some((sel, name, unique)) => TaughtStep {
                        kind: kind.into(),
                        label: format!("{verb}「{}」", clip(&name, 14)),
                        intent: format!("「{name}」"),
                        sel: Some(sel),
                        text: None,
                        dir: None,
                        ratio: None,
                        package,
                        sure: fresh && unique,
                    },
                    None => {
                        // Nothing labelled there: keep where it was, the vision fallback finds it.
                        let place = format!("屏幕{}{}的位置", horiz(*x), vert(*y));
                        TaughtStep {
                            kind: kind.into(),
                            label: format!("{verb}{place}"),
                            intent: format!(
                                "示范时{verb}的{place}（横 {}%，竖 {}%）",
                                (x * 100.0).round(),
                                (y * 100.0).round()
                            ),
                            sel: None,
                            text: None,
                            dir: None,
                            ratio: None,
                            package,
                            sure: false,
                        }
                    }
                }
            }
        };
        self.steps.push(step);
        self.steps.last()
    }

    pub fn undo(&mut self) -> Option<TaughtStep> {
        self.steps.pop()
    }

    /// The skill YAML for these steps. `name`: the file / id part (`mine.<name>`).
    pub fn compile(&self, name: &str, title: &str) -> String {
        let launcher = |p: &Option<String>| p.as_deref().is_some_and(is_launcher);
        // The app this skill is about: where it started, or the first app reached from the home
        // screen.
        // Not the home screen, and not a system dialog met on the way (a permission prompt is
        // nobody's app). Started on the home screen: the app most of the steps happened in.
        let real = |p: &String| !is_launcher(p) && !crate::popups::is_system_package(p);
        let app = self.start_package.clone().filter(real).or_else(|| {
            let mut counts: Vec<(String, usize)> = vec![];
            for p in self
                .steps
                .iter()
                .filter_map(|s| s.package.clone())
                .chain(self.last_package.clone())
                .filter(real)
            {
                match counts.iter_mut().find(|(q, _)| *q == p) {
                    Some((_, n)) => *n += 1,
                    None => counts.push((p, 1)),
                }
            }
            // Most steps wins; on a tie, the one reached first.
            counts
                .iter()
                .enumerate()
                .max_by_key(|(i, (_, n))| (*n, std::cmp::Reverse(*i)))
                .map(|(_, (p, _))| p.clone())
        });
        let app = app.unwrap_or_else(|| self.start_package.clone().unwrap_or_default());
        let mut out = vec![];
        let mut lines = |s: String| out.push(s);
        lines(format!(
            "# {}：你示范的，{} 步。",
            title.trim(),
            self.steps.len()
        ));
        lines(
            "# 每一步的 intent 给视觉兜底用：界面变了、选择器找不到时，Loop 按这句话在屏幕上找。"
                .into(),
        );
        lines(
            "# 标了「不确定」的步骤，建议改成更稳的选择器（text / desc），或者再示范一次。".into(),
        );
        lines(format!("id: mine.{name}"));
        lines(format!("title: {}", scalar(title.trim())));
        lines(format!("app: {}", scalar(&app)));
        lines("version: 1".into());
        lines(format!(
            "budget: {{ steps: {}, vision_calls: {} }}",
            (self.steps.len() * 4).max(40),
            5.max(self.steps.iter().filter(|s| !s.sure).count().min(10))
        ));
        lines("steps:".into());
        // Started inside the app: open it fresh, like every skill. Started on the home screen
        // with a tap on the app's icon: that tap becomes the launch.
        let mut skip_first = false;
        // Where the first step led: the next step's screen, or the latest read.
        let after_first = self
            .steps
            .get(1)
            .and_then(|s| s.package.clone())
            .or_else(|| self.last_package.clone());
        if self
            .start_package
            .as_deref()
            .is_some_and(|p| !is_launcher(p))
        {
            lines("  - launch: { fresh: true }".into());
        } else if let Some(first) = self.steps.first().filter(|f| {
            f.kind == "tap"
                && launcher(&f.package)
                && after_first.as_deref().is_some_and(|p| !is_launcher(p))
        }) {
            lines(format!(
                "  - launch: {{ package: {}, fresh: true }}  # 示范时从桌面{}",
                scalar(after_first.as_deref().unwrap_or_default()),
                first.label
            ));
            skip_first = true;
        } else {
            lines("  - home".into());
        }
        for (i, s) in self.steps.iter().enumerate() {
            if skip_first && i == 0 {
                continue;
            }
            let unsure = if s.sure {
                ""
            } else {
                "  # 不确定：运行时可能要靠视觉兜底"
            };
            match s.kind.as_str() {
                "tap" | "long" => {
                    let long = if s.kind == "long" { ", long: true" } else { "" };
                    // A system dialog or a popup's close button: it showed up while showing,
                    // it may not next time. Tap it when it is there, else move on.
                    let label = s
                        .sel
                        .as_ref()
                        .and_then(|x| x.text.clone().or_else(|| x.desc.clone()))
                        .unwrap_or_default();
                    let system = s
                        .package
                        .as_deref()
                        .is_some_and(crate::popups::is_system_package)
                        && s.package.as_deref() != Some(app.as_str());
                    if s.kind == "tap" && (system || crate::popups::is_popup_button(&label)) {
                        if let Some(sel) = &s.sel {
                            lines(format!(
                                "  - tap: {{ sel: {}, intent: {}, optional: true, timeout: 3s }}  # 示范时出现的弹窗：有就点，没有就跳过",
                                flow(&json!(sel)),
                                scalar(&s.intent)
                            ));
                            continue;
                        }
                    }
                    match &s.sel {
                        Some(sel) => lines(format!(
                            "  - tap: {{ sel: {}, intent: {}, timeout: 10s{long} }}{unsure}",
                            flow(&json!(sel)),
                            scalar(&s.intent)
                        )),
                        // No selector: a selector that matches nothing sends it straight to
                        // the vision fallback, which looks for the intent.
                        None => lines(format!(
                            "  - tap: {{ sel: {{ text: \"__示范时没有文字__\" }}, intent: {}, timeout: 2s{long} }}{unsure}",
                            scalar(&s.intent)
                        )),
                    }
                }
                "input" => {
                    let text = scalar(s.text.as_deref().unwrap_or_default());
                    match &s.sel {
                        Some(sel) => lines(format!(
                            "  - input: {{ text: {text}, sel: {}, intent: {} }}",
                            flow(&json!(sel)),
                            scalar(&s.intent)
                        )),
                        None => {
                            // Field unknown: give the page time to take the keyboard.
                            lines("  - sleep: { time: 1500ms }".into());
                            lines(format!(
                                "  - input: {{ text: {text}, intent: {} }}{unsure}",
                                scalar(&s.intent)
                            ));
                        }
                    }
                }
                "swipe" => {
                    lines(format!(
                        "  - swipe: {{ dir: {}, ratio: {} }}",
                        s.dir.as_deref().unwrap_or("up"),
                        s.ratio.unwrap_or(0.5)
                    ));
                    lines("  - sleep: { time: 1s, jitter: 1s }".into());
                }
                "back" => lines("  - back".into()),
                "home" => lines("  - home".into()),
                _ => lines(format!("  # {}", s.label)),
            }
        }
        lines("  - finish: {}".into());
        out.join("\n") + "\n"
    }
}

/// The selector for a tap at (x, y) (0..1), the element's name, and whether the selector picks
/// exactly that element.
pub fn resolve_tap(tree: &UiTree, x: f64, y: f64) -> Option<(Selector, String, bool)> {
    let r = tree.root_bounds();
    if r.is_empty() {
        return None;
    }
    let (px, py) = (
        r.left + (x * r.width() as f64) as i32,
        r.top + (y * r.height() as f64) as i32,
    );
    let hit = node_at(tree, px, py)?;
    let target = tap_target(tree, hit.idx).unwrap_or(hit);
    let mut sel = Selector::suggest_in(tree, target).or_else(|| Selector::suggest_in(tree, hit))?;
    // What a person would call it: its text / description, or the label inside it (an id like
    // `search_action_bar` means nothing to the user, nor to the vision fallback).
    let name = sel
        .text
        .clone()
        .or_else(|| sel.desc.clone())
        .or_else(|| visible_label(tree, target))
        .or_else(|| sel.id.clone())
        .unwrap_or_default();
    // The label may repeat (two「关注」on one screen): pick the one under the finger.
    let all = sel.find_all(tree);
    let inside = |n: &Node| {
        let b = n.bounds;
        (px >= b.left && px < b.right && py >= b.top && py < b.bottom)
            || is_within(tree, n.idx, target.idx)
    };
    let pos = all.iter().position(|n| inside(n));
    if let Some(i) = pos.filter(|&i| i > 0) {
        sel.index = Some(i);
    }
    Some((sel, name, pos.is_some()))
}

/// First short text / description on the node or inside it.
pub(crate) fn visible_label(tree: &UiTree, node: &Node) -> Option<String> {
    tree.nodes
        .iter()
        .filter(|n| is_within(tree, n.idx, node.idx))
        .flat_map(|n| [n.text.trim(), n.desc.trim()])
        .find(|t| !t.is_empty() && t.chars().count() <= 20)
        .map(String::from)
}

/// The text field being typed into: the focused editable one, else the only one on screen.
/// Its id when it has a readable one, else its class (+ index); never its text, which is what
/// is being typed.
pub fn input_target(tree: &UiTree) -> Option<Selector> {
    let editable = |n: &&Node| {
        let c = n.short_class();
        c.contains("EditText") || c.contains("AutoCompleteTextView")
    };
    let fields: Vec<&Node> = tree
        .nodes
        .iter()
        .filter(editable)
        .filter(|n| !n.bounds.is_empty())
        .collect();
    let n = fields.iter().find(|n| n.focused).or(if fields.len() == 1 {
        fields.first()
    } else {
        None
    })?;
    if !n.id.is_empty() && !n.id.contains("obfuscated") {
        return Some(Selector {
            id: Some(n.short_id().into()),
            ..Default::default()
        });
    }
    let class = n.short_class().to_string();
    let same: Vec<&&Node> = fields.iter().filter(|m| m.short_class() == class).collect();
    let i = same.iter().position(|m| m.idx == n.idx).unwrap_or(0);
    Some(Selector {
        class: Some(class),
        index: (i > 0).then_some(i),
        ..Default::default()
    })
}

pub(crate) fn is_within(tree: &UiTree, mut idx: usize, ancestor: usize) -> bool {
    if idx == ancestor {
        return true;
    }
    while let Some(p) = tree.nodes.get(idx).and_then(|n| n.parent) {
        if p == ancestor {
            return true;
        }
        idx = p;
    }
    false
}

pub fn is_launcher(pkg: &str) -> bool {
    pkg.contains("launcher")
        || pkg == "com.miui.home"
        || pkg == "com.android.systemui"
        || pkg.ends_with(".home")
}

fn horiz(x: f64) -> &'static str {
    if x < 0.33 {
        "左"
    } else if x > 0.67 {
        "右"
    } else {
        "中"
    }
}
fn vert(y: f64) -> &'static str {
    if y < 0.2 {
        "上方"
    } else if y > 0.8 {
        "下方"
    } else {
        "中部"
    }
}

fn clip(s: &str, n: usize) -> String {
    if s.chars().count() <= n {
        s.to_string()
    } else {
        format!("{}…", s.chars().take(n).collect::<String>())
    }
}

/// A YAML scalar: bare when that reads back as the same string, else JSON-quoted (valid YAML).
pub(crate) fn scalar(s: &str) -> String {
    let plain = !s.is_empty()
        && s.trim() == s
        && !s.chars().any(|c| ":#,[]{}&*!|>'\"%@`\\\n\t".contains(c))
        && !s.starts_with(['-', '?', '~'])
        && s.parse::<f64>().is_err()
        && !matches!(
            s.to_ascii_lowercase().as_str(),
            "true" | "false" | "yes" | "no" | "on" | "off" | "null"
        );
    if plain {
        s.to_string()
    } else {
        serde_json::to_string(s).unwrap_or_default()
    }
}

/// A JSON value as a one-line YAML flow mapping, in the style of the hand-written skills.
fn flow(v: &Value) -> String {
    match v {
        Value::Object(m) => format!(
            "{{ {} }}",
            m.iter()
                .map(|(k, v)| format!("{k}: {}", flow(v)))
                .collect::<Vec<_>>()
                .join(", ")
        ),
        Value::Array(a) => format!("[{}]", a.iter().map(flow).collect::<Vec<_>>().join(", ")),
        Value::String(s) => scalar(s),
        other => other.to_string(),
    }
}

static USER_DIR: OnceLock<PathBuf> = OnceLock::new();

/// Where the user's own skills live (`<app data>/skills`), set once at startup.
pub fn set_user_dir(dir: PathBuf) {
    let _ = USER_DIR.set(dir);
}

pub fn user_dir() -> Option<&'static Path> {
    USER_DIR.get().map(PathBuf::as_path)
}

/// File for a user skill id (`mine.x` → `<user dir>/mine/x.yaml`).
pub fn user_skill_path(id: &str) -> Option<PathBuf> {
    let (app, name) = id.split_once('.')?;
    if app != "mine"
        || name.is_empty()
        || !name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
    {
        return None;
    }
    Some(user_dir()?.join(app).join(format!("{name}.yaml")))
}

/// Where a deleted skill's file is kept (`<user dir>/mine/.removed/x.yaml`): out of every list,
/// but the runs it left still know its name.
fn removed_path(id: &str) -> Option<PathBuf> {
    let live = user_skill_path(id)?;
    Some(live.parent()?.join(".removed").join(live.file_name()?))
}

/// The name of a user skill, live or deleted.
pub fn title_of(id: &str) -> Option<String> {
    [user_skill_path(id)?, removed_path(id)?]
        .iter()
        .filter_map(|p| std::fs::read_to_string(p).ok())
        .find_map(|t| {
            Skill::parse(&t)
                .ok()
                .map(|k| k.title)
                .filter(|t| !t.trim().is_empty())
        })
}

/// Every user skill with its name, deleted ones too (`removed`): the page uses this to call runs
/// by name.
pub fn all_titles() -> Vec<(String, String, bool)> {
    let Some(dir) = user_dir().map(|d| d.join("mine")) else {
        return vec![];
    };
    let mut out = vec![];
    for (d, removed) in [(dir.clone(), false), (dir.join(".removed"), true)] {
        let Ok(rd) = std::fs::read_dir(&d) else {
            continue;
        };
        for f in rd.flatten() {
            let p = f.path();
            if p.extension().is_none_or(|x| x != "yaml") {
                continue;
            }
            let Some(name) = p.file_stem().and_then(|n| n.to_str()) else {
                continue;
            };
            let id = format!("mine.{name}");
            if let Some(t) = std::fs::read_to_string(&p)
                .ok()
                .and_then(|t| Skill::parse(&t).ok())
                .map(|k| k.title)
            {
                out.push((
                    id,
                    if t.trim().is_empty() {
                        "我存的流程".into()
                    } else {
                        t
                    },
                    removed,
                ));
            }
        }
    }
    out
}

/// Take a user skill out of use (the file moves to `.removed`). `Err` when it isn't one.
pub fn remove(id: &str) -> Result<()> {
    let from = user_skill_path(id)
        .filter(|p| p.is_file())
        .ok_or_else(|| anyhow::anyhow!("没有这个流程：{id}（只能删自己存的、示范的）"))?;
    let to = removed_path(id).ok_or_else(|| anyhow::anyhow!("没有这个流程：{id}"))?;
    std::fs::create_dir_all(to.parent().unwrap())?;
    std::fs::rename(&from, &to)
        .with_context(|| format!("move {} to {}", from.display(), to.display()))?;
    Ok(())
}

/// Check and save a taught skill (the YAML may have been edited by hand). Returns its id.
pub fn save(yaml: &str) -> Result<Skill> {
    let skill = Skill::parse(yaml)?;
    let Some(path) = user_skill_path(&skill.id) else {
        bail!("示范的流程 id 要是 mine.<字母数字>，现在是 {}", skill.id)
    };
    std::fs::create_dir_all(path.parent().unwrap())
        .with_context(|| format!("create {}", path.display()))?;
    std::fs::write(&path, yaml).with_context(|| format!("write {}", path.display()))?;
    Ok(skill)
}

/// A new skill name: `t` + base-36 time, short; with a letter added when two are made in the same
/// second (or the name was used by a skill deleted since), so a new skill never overwrites one.
pub fn new_name() -> String {
    let mut n = crate::runlog::now_ms() as u64 / 1000;
    let mut s = String::new();
    while n > 0 {
        let d = (n % 36) as u32;
        s.insert(0, std::char::from_digit(d, 36).unwrap());
        n /= 36;
    }
    let base = format!("t{s}");
    let taken = |name: &str| {
        let id = format!("mine.{name}");
        user_skill_path(&id).is_some_and(|p| p.is_file())
            || removed_path(&id).is_some_and(|p| p.is_file())
    };
    if !taken(&base) {
        return base;
    }
    ('a'..='z')
        .map(|c| format!("{base}{c}"))
        .find(|n| !taken(n))
        .unwrap_or_else(|| format!("{base}{}", rand::random::<u32>() % 100_000))
}

#[cfg(test)]
mod tests {
    use super::*;

    const XML: &str = r#"<?xml version="1.0"?><hierarchy rotation="0">
<node class="android.widget.FrameLayout" package="com.xingin.xhs" bounds="[0,0][1000,2000]" clickable="false">
  <node class="android.widget.LinearLayout" package="com.xingin.xhs" bounds="[0,1800][250,2000]" clickable="true" content-desc="首页">
    <node class="android.widget.TextView" package="com.xingin.xhs" text="首页" bounds="[50,1850][200,1950]" clickable="false"/>
  </node>
  <node class="android.widget.Button" package="com.xingin.xhs" text="关注" bounds="[700,300][900,380]" clickable="true"/>
  <node class="android.widget.Button" package="com.xingin.xhs" text="关注" bounds="[700,600][900,680]" clickable="true"/>
  <node class="android.widget.ImageView" package="com.xingin.xhs" bounds="[900,50][1000,150]" clickable="true"/>
  <node class="android.widget.LinearLayout" package="com.xingin.xhs" resource-id="com.xingin.xhs:id/search_bar" bounds="[0,1000][1000,1100]" clickable="true">
    <node class="android.widget.TextView" package="com.xingin.xhs" text="搜索笔记" bounds="[100,1020][400,1080]"/>
  </node>
  <node class="android.widget.EditText" package="com.xingin.xhs" resource-id="com.xingin.xhs:id/q" text="" bounds="[0,1200][1000,1300]" focusable="true" focused="true"/>
</node></hierarchy>"#;

    fn tree() -> UiTree {
        UiTree::parse(XML).unwrap()
    }

    #[test]
    fn taps_become_selectors_with_index_for_repeats() {
        let t = tree();
        let (sel, name, unique) = resolve_tap(&t, 0.1, 0.95).unwrap();
        assert_eq!(sel.desc.as_deref(), Some("首页"));
        assert_eq!(name, "首页");
        assert!(unique);
        let (sel, _, _) = resolve_tap(&t, 0.8, 0.32).unwrap();
        assert_eq!((sel.text.as_deref(), sel.index), (Some("关注"), Some(1)));
        // A row known by its id is still named by what it shows.
        let (sel, name, _) = resolve_tap(&t, 0.05, 0.505).unwrap();
        assert_eq!(
            (sel.id.as_deref(), name.as_str()),
            (Some("search_bar"), "搜索笔记")
        );
        assert_eq!(input_target(&t).and_then(|s| s.id), Some("q".into()));
        // An unlabelled icon has no selector.
        assert!(resolve_tap(&t, 0.95, 0.05).is_none());
    }

    #[test]
    fn recording_compiles_to_a_valid_skill() {
        let t = tree();
        let mut r = Recording::new(Some(&t));
        r.push(
            &TeachEvent::Tap {
                x: 0.8,
                y: 0.17,
                long: false,
            },
            Some(&t),
            true,
        );
        r.push(
            &TeachEvent::Text {
                text: "周末".into(),
            },
            Some(&t),
            true,
        );
        r.push(
            &TeachEvent::Text {
                text: "去哪儿: 山里x".into(),
            },
            Some(&t),
            true,
        );
        r.push(
            &TeachEvent::Key {
                key: "backspace".into(),
            },
            Some(&t),
            true,
        );
        r.push(
            &TeachEvent::Swipe {
                x1: 0.5,
                y1: 0.8,
                x2: 0.5,
                y2: 0.3,
            },
            Some(&t),
            true,
        );
        r.push(
            &TeachEvent::Tap {
                x: 0.95,
                y: 0.05,
                long: false,
            },
            Some(&t),
            true,
        );
        r.push(
            &TeachEvent::Key {
                key: "enter".into(),
            },
            Some(&t),
            true,
        );
        r.push(&TeachEvent::Key { key: "back".into() }, Some(&t), true);
        assert_eq!(r.steps.len(), 6, "typing merges into one input");
        assert_eq!(r.steps[1].text.as_deref(), Some("周末去哪儿: 山里"));
        let y = r.compile("t1", "关注第一个人");
        let s = Skill::parse(&y).unwrap_or_else(|e| panic!("{e:#}\n{y}"));
        assert_eq!(
            (s.id.as_str(), s.app.as_str(), s.title.as_str()),
            ("mine.t1", "com.xingin.xhs", "关注第一个人")
        );
        // launch + tap + input + swipe + sleep + tap + back + finish (the note is a comment)
        assert_eq!(s.steps.len(), 8, "{y}");
        assert!(
            y.contains("sel: { id: q }"),
            "input targets the focused field: {y}"
        );
    }

    #[test]
    fn a_tap_on_the_home_screen_icon_becomes_the_launch() {
        let home = UiTree::parse(r#"<hierarchy rotation="0"><node class="android.widget.FrameLayout" package="com.miui.home" bounds="[0,0][1000,2000]"><node class="android.widget.TextView" package="com.miui.home" text="小红书" bounds="[100,100][300,300]" clickable="true"/></node></hierarchy>"#).unwrap();
        let app = tree();
        let mut r = Recording::new(Some(&home));
        r.push(
            &TeachEvent::Tap {
                x: 0.2,
                y: 0.1,
                long: false,
            },
            Some(&home),
            true,
        );
        r.push(
            &TeachEvent::Tap {
                x: 0.1,
                y: 0.95,
                long: false,
            },
            Some(&app),
            true,
        );
        let y = r.compile("t2", "看首页");
        let s = Skill::parse(&y).unwrap();
        assert_eq!(s.app, "com.xingin.xhs");
        assert!(
            y.contains("launch: { package: com.xingin.xhs, fresh: true }"),
            "{y}"
        );
        assert_eq!(s.steps.len(), 3);
        // Only the icon tap: the screen read after it says which app opened.
        let mut r = Recording::new(Some(&home));
        r.push(
            &TeachEvent::Tap {
                x: 0.2,
                y: 0.1,
                long: false,
            },
            Some(&home),
            true,
        );
        r.seen(&app);
        let s = Skill::parse(&r.compile("t3", "打开")).unwrap();
        assert_eq!((s.app.as_str(), s.steps.len()), ("com.xingin.xhs", 2));
    }

    #[test]
    fn popups_met_while_showing_become_optional_taps() {
        let app = tree();
        let perm = UiTree::parse(r#"<hierarchy rotation="0"><node class="android.widget.FrameLayout" package="com.google.android.permissioncontroller" bounds="[0,0][1000,2000]"><node class="android.widget.TextView" package="com.google.android.permissioncontroller" text="允许“全局搜索”向你发送通知?" bounds="[100,800][900,900]"/><node class="android.widget.Button" package="com.google.android.permissioncontroller" text="允许" bounds="[100,1000][900,1100]" clickable="true"/></node></hierarchy>"#).unwrap();
        let guide = UiTree::parse(r#"<hierarchy rotation="0"><node class="android.widget.FrameLayout" package="com.xingin.xhs" bounds="[0,0][1000,2000]"><node class="android.widget.Button" package="com.xingin.xhs" text="我知道了" bounds="[300,1500][700,1600]" clickable="true"/></node></hierarchy>"#).unwrap();
        let mut r = Recording::new(Some(&app));
        r.push(
            &TeachEvent::Tap {
                x: 0.5,
                y: 0.525,
                long: false,
            },
            Some(&perm),
            true,
        );
        r.push(
            &TeachEvent::Tap {
                x: 0.5,
                y: 0.775,
                long: false,
            },
            Some(&guide),
            true,
        );
        r.push(
            &TeachEvent::Tap {
                x: 0.1,
                y: 0.95,
                long: false,
            },
            Some(&app),
            true,
        );
        let y = r.compile("t4", "看首页");
        let s = Skill::parse(&y).unwrap_or_else(|e| panic!("{e:#}\n{y}"));
        let taps: Vec<&crate::skill::TapStep> = s
            .steps
            .iter()
            .filter_map(|st| {
                if let crate::skill::Step::Tap(t) = st {
                    Some(t)
                } else {
                    None
                }
            })
            .collect();
        assert_eq!(taps.len(), 3, "{y}");
        assert!(
            taps[0].optional && taps[1].optional,
            "permission and guide taps are optional: {y}"
        );
        assert!(!taps[2].optional, "the real step stays required");
    }

    #[test]
    fn app_is_where_most_steps_happened_not_a_permission_dialog() {
        let at = |pkg: &str| {
            UiTree::parse(&format!(r#"<hierarchy rotation="0"><node class="android.widget.FrameLayout" package="{pkg}" bounds="[0,0][1000,2000]"><node class="android.widget.Button" package="{pkg}" text="按钮" bounds="[300,900][700,1100]" clickable="true"/></node></hierarchy>"#)).unwrap()
        };
        let (home, perm, search, dy) = (
            at("com.miui.home"),
            at("com.android.permissioncontroller"),
            at("com.android.quicksearchbox"),
            at("com.ss.android.ugc.aweme"),
        );
        let mut r = Recording::new(Some(&home));
        for t in [&home, &perm, &search, &dy, &dy, &dy] {
            r.push(
                &TeachEvent::Tap {
                    x: 0.5,
                    y: 0.5,
                    long: false,
                },
                Some(t),
                true,
            );
        }
        let s = Skill::parse(&r.compile("t5", "抖音")).unwrap();
        assert_eq!(s.app, "com.ss.android.ugc.aweme");
    }

    #[test]
    fn scalars_quote_only_when_needed() {
        assert_eq!(scalar("发布"), "发布");
        assert_eq!(scalar("a: b"), "\"a: b\"");
        assert_eq!(scalar("123"), "\"123\"");
        assert_eq!(scalar("true"), "\"true\"");
    }
}
