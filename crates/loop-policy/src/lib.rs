//! Fixed safety rules and trust levels.
//!
//! The "only you" (只能由你) rules here are constants: no skill, setting or UI can turn them
//! off. A skill may add more screens via `human_only`, never remove these.

pub mod billing;

use loop_device::uitree::UiTree;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AskKind {
    Verify,
    Pay,
    Face,
    Login,
    Decide,
    Confirm,
    Suggest,
}

impl AskKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            AskKind::Verify => "verify",
            AskKind::Pay => "pay",
            AskKind::Face => "face",
            AskKind::Login => "login",
            AskKind::Decide => "decide",
            AskKind::Confirm => "confirm",
            AskKind::Suggest => "suggest",
        }
    }

    /// Kinds that only a human may resolve; automation must stop.
    pub fn is_human_only(&self) -> bool {
        matches!(
            self,
            AskKind::Verify | AskKind::Pay | AskKind::Face | AskKind::Login
        )
    }
}

/// Built-in "only you" screens. Matched against visible text and content-desc.
const HUMAN_ONLY: &[(AskKind, &[&str])] = &[
    (
        AskKind::Verify,
        &[
            "验证码",
            "滑块",
            "拖动滑块",
            "安全验证",
            "人机验证",
            "请完成验证",
            "向右滑动",
            "点击按顺序",
        ],
    ),
    (
        AskKind::Pay,
        &[
            "支付密码",
            "确认支付",
            "立即支付",
            "收银台",
            "输入密码完成支付",
        ],
    ),
    (AskKind::Face, &["人脸识别", "人脸验证", "刷脸", "活体检测"]),
    (
        AskKind::Login,
        &[
            "重新登录",
            "登录已失效",
            "登录过期",
            "账号已在其他设备登录",
            "账号下线通知",
            "在线设备数量已达上限",
            "自动退出登录",
        ],
    ),
];

/// The built-in "only you" words by kind, for the page that lists what Loop never does (`boundaries.rs`).
pub fn human_only_words() -> &'static [(AskKind, &'static [&'static str])] {
    HUMAN_ONLY
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HumanOnlyHit {
    pub kind: AskKind,
    pub word: String,
}

/// Does the screen show something only the user may handle? Built-in rules first, then the
/// skill's extra rules. Password fields count as login.
///
/// A word inside feed content (a note title or comment such as「验证码收不到怎么办？教你三招」
/// in a scrolling list with many items) is not a verification screen. That is the only
/// exception, and it is narrow on purpose: the text must be clearly longer than the word, sit
/// in a list that looks like a feed, and no input box may be on screen. Anything else still
/// freezes the phone.
pub fn detect_human_only(tree: &UiTree, extra: &[(AskKind, Vec<String>)]) -> Option<HumanOnlyHit> {
    let visible = || tree.nodes.iter().filter(|n| !n.bounds.is_empty());
    let input_on_screen = visible().any(|n| n.password || n.class.ends_with("EditText"));
    let mut feeds: std::collections::HashMap<usize, bool> = Default::default();
    let mut is_feed = |idx: usize| {
        *feeds
            .entry(idx)
            .or_insert_with(|| looks_like_feed(tree, idx))
    };
    let mut has = |w: &str| {
        visible().any(|n| {
            let hit_text = [&n.text, &n.desc].into_iter().find(|t| t.contains(w));
            let Some(t) = hit_text else { return false };
            let long = t.trim().chars().count() > w.chars().count() + 6;
            if input_on_screen || !long {
                return true;
            }
            !scrollable_ancestors(tree, n.idx)
                .into_iter()
                .any(&mut is_feed)
        })
    };
    for (kind, words) in HUMAN_ONLY {
        if let Some(w) = words.iter().find(|w| has(w)) {
            return Some(HumanOnlyHit {
                kind: *kind,
                word: (*w).into(),
            });
        }
    }
    for (kind, words) in extra {
        if let Some(w) = words.iter().find(|w| has(w)) {
            return Some(HumanOnlyHit {
                kind: *kind,
                word: w.clone(),
            });
        }
    }
    if visible().any(|n| n.password) {
        return Some(HumanOnlyHit {
            kind: AskKind::Login,
            word: "<password field>".into(),
        });
    }
    None
}

fn scrollable_ancestors(tree: &UiTree, idx: usize) -> Vec<usize> {
    let mut out = vec![];
    let mut cur = tree.nodes.get(idx).and_then(|n| n.parent);
    while let Some(p) = cur {
        let Some(node) = tree.nodes.get(p) else { break };
        if node.scrollable {
            out.push(p);
        }
        cur = node.parent;
    }
    out
}

/// A scrolling list with many labelled items (a feed / comment list), not a dialog's scroll box.
fn looks_like_feed(tree: &UiTree, list: usize) -> bool {
    let under = |mut i: usize| loop {
        match tree.nodes.get(i).and_then(|n| n.parent) {
            Some(p) if p == list => return true,
            Some(p) => i = p,
            None => return false,
        }
    };
    tree.nodes
        .iter()
        .filter(|n| !n.bounds.is_empty() && n.has_label() && under(n.idx))
        .take(6)
        .count()
        >= 6
}

/// 交给它到什么程度.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Trust {
    /// 每条先给我看
    #[default]
    Confirm,
    /// 抽查 20%
    Sample,
    /// 放心交给它
    Auto,
}

pub const SAMPLE_RATE: f64 = 0.2;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum CommitDecision {
    /// Create a draft for the user; skip the submit now.
    QueuedConfirm,
    /// Sampled for review; same as QueuedConfirm.
    Sampled,
    Allowed,
}

impl CommitDecision {
    pub fn as_str(&self) -> &'static str {
        match self {
            CommitDecision::QueuedConfirm => "queued_confirm",
            CommitDecision::Sampled => "sampled",
            CommitDecision::Allowed => "allowed",
        }
    }
    pub fn allowed(&self) -> bool {
        *self == CommitDecision::Allowed
    }
}

/// `roll` is a uniform random number in [0, 1); passed in so tests are deterministic.
/// `confirmed` means the user already approved this exact item (the send run after confirm).
pub fn decide_commit(trust: Trust, confirmed: bool, roll: f64) -> CommitDecision {
    if confirmed {
        return CommitDecision::Allowed;
    }
    match trust {
        Trust::Confirm => CommitDecision::QueuedConfirm,
        Trust::Sample if roll < SAMPLE_RATE => CommitDecision::Sampled,
        Trust::Sample | Trust::Auto => CommitDecision::Allowed,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tree(text: &str, password: bool) -> UiTree {
        UiTree::parse(&format!(
            r#"<?xml version='1.0' ?><hierarchy rotation="0"><node text="{text}" class="android.widget.TextView" package="p" content-desc="" password="{password}" bounds="[0,0][100,100]" /></hierarchy>"#
        ))
        .unwrap()
    }

    /// A scrolling list holding `items` text nodes, optionally with an input box on screen.
    fn feed(items: &[&str], input: bool) -> UiTree {
        let mut s = String::from(
            r#"<?xml version='1.0' ?><hierarchy rotation="0"><node class="android.widget.FrameLayout" package="p" bounds="[0,0][1080,1920]"><node class="androidx.recyclerview.widget.RecyclerView" scrollable="true" package="p" bounds="[0,200][1080,1700]">"#,
        );
        for (i, t) in items.iter().enumerate() {
            let top = 200 + i as i32 * 100;
            s.push_str(&format!(r#"<node text="{t}" class="android.widget.TextView" package="p" bounds="[0,{top}][1080,{}]" />"#, top + 90));
        }
        s.push_str("</node>");
        if input {
            s.push_str(r#"<node text="" class="android.widget.EditText" package="p" bounds="[0,1750][1080,1850]" />"#);
        }
        s.push_str("</node></hierarchy>");
        UiTree::parse(&s).unwrap()
    }

    #[test]
    fn being_signed_out_by_another_device_is_a_login_screen() {
        // 小红书's kicked-offline dialog: a run must stop here, not carry on and report 完成.
        let t = tree(
            "账号下线通知 你的小红书账号于2026-11-24 01:16:17在其他设备登录，该账号的在线设备数量已达上限，本设备将自动退出登录",
            false,
        );
        assert_eq!(detect_human_only(&t, &[]).unwrap().kind, AskKind::Login);
        assert_eq!(
            detect_human_only(&tree("账号下线通知", false), &[])
                .unwrap()
                .kind,
            AskKind::Login
        );
    }

    #[test]
    fn feed_content_mentioning_a_word_does_not_freeze() {
        let posts = [
            "验证码收不到怎么办？教你三招搞定",
            "周末去哪儿",
            "夏天穿搭",
            "咖啡店推荐",
            "猫咪日常",
            "读书笔记",
        ];
        assert_eq!(detect_human_only(&feed(&posts, false), &[]), None);
        // An input box on screen: could be a code prompt after all.
        assert_eq!(
            detect_human_only(&feed(&posts, true), &[]).unwrap().kind,
            AskKind::Verify
        );
        // Short text in the list: treat as a real prompt.
        let short = [
            "请输入验证码",
            "周末去哪儿",
            "夏天穿搭",
            "咖啡店推荐",
            "猫咪日常",
            "读书笔记",
        ];
        assert_eq!(
            detect_human_only(&feed(&short, false), &[]).unwrap().kind,
            AskKind::Verify
        );
        // A dialog's scroll box with few items is not a feed.
        assert_eq!(
            detect_human_only(
                &feed(&["为了账号安全，请完成下方的安全验证后继续"], false),
                &[]
            )
            .unwrap()
            .kind,
            AskKind::Verify
        );
        // Skill words follow the same rule.
        let extra = vec![(AskKind::Verify, vec!["操作频繁".to_string()])];
        let titles = [
            "操作频繁被限流了？分享我的恢复经验",
            "周末去哪儿",
            "夏天穿搭",
            "咖啡店推荐",
            "猫咪日常",
            "读书笔记",
        ];
        assert_eq!(detect_human_only(&feed(&titles, false), &extra), None);
    }

    #[test]
    fn detects_builtin_and_extra_rules() {
        assert_eq!(
            detect_human_only(&tree("请输入验证码", false), &[])
                .unwrap()
                .kind,
            AskKind::Verify
        );
        assert_eq!(
            detect_human_only(&tree("确认支付 ¥12", false), &[])
                .unwrap()
                .kind,
            AskKind::Pay
        );
        assert_eq!(
            detect_human_only(&tree("登录已失效，请重新登录", false), &[])
                .unwrap()
                .kind,
            AskKind::Login
        );
        assert_eq!(
            detect_human_only(&tree("", true), &[]).unwrap().kind,
            AskKind::Login
        );
        assert!(detect_human_only(&tree("首页", false), &[]).is_none());
        let extra = vec![(AskKind::Verify, vec!["账号异常".to_string()])];
        assert_eq!(
            detect_human_only(&tree("账号异常", false), &extra)
                .unwrap()
                .word,
            "账号异常"
        );
    }

    #[test]
    fn commit_decisions_follow_trust() {
        assert_eq!(
            decide_commit(Trust::Confirm, false, 0.99),
            CommitDecision::QueuedConfirm
        );
        assert_eq!(
            decide_commit(Trust::Confirm, true, 0.0),
            CommitDecision::Allowed
        );
        assert_eq!(
            decide_commit(Trust::Sample, false, 0.1),
            CommitDecision::Sampled
        );
        assert_eq!(
            decide_commit(Trust::Sample, false, 0.5),
            CommitDecision::Allowed
        );
        assert_eq!(
            decide_commit(Trust::Auto, false, 0.0),
            CommitDecision::Allowed
        );
        assert!(AskKind::Pay.is_human_only() && !AskKind::Decide.is_human_only());
    }
}
