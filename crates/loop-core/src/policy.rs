//! Fixed safety rules and trust levels.
//!
//! The "only you" (只能由你) rules here are constants: no skill, setting or UI can turn them
//! off. A skill may add more screens via `human_only`, never remove these.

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
        matches!(self, AskKind::Verify | AskKind::Pay | AskKind::Face | AskKind::Login)
    }
}

/// Built-in "only you" screens. Matched against visible text and content-desc.
const HUMAN_ONLY: &[(AskKind, &[&str])] = &[
    (AskKind::Verify, &["验证码", "滑块", "拖动滑块", "安全验证", "人机验证", "请完成验证", "向右滑动", "点击按顺序"]),
    (AskKind::Pay, &["支付密码", "确认支付", "立即支付", "收银台", "输入密码完成支付"]),
    (AskKind::Face, &["人脸识别", "人脸验证", "刷脸", "活体检测"]),
    (AskKind::Login, &["重新登录", "登录已失效", "登录过期", "账号已在其他设备登录"]),
];

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HumanOnlyHit {
    pub kind: AskKind,
    pub word: String,
}

/// Does the screen show something only the user may handle? Built-in rules first, then the
/// skill's extra rules. Password fields count as login.
pub fn detect_human_only(tree: &UiTree, extra: &[(AskKind, Vec<String>)]) -> Option<HumanOnlyHit> {
    let visible = || tree.nodes.iter().filter(|n| !n.bounds.is_empty());
    let has = |w: &str| visible().any(|n| n.text.contains(w) || n.desc.contains(w));
    for (kind, words) in HUMAN_ONLY {
        if let Some(w) = words.iter().find(|w| has(w)) {
            return Some(HumanOnlyHit { kind: *kind, word: (*w).into() });
        }
    }
    for (kind, words) in extra {
        if let Some(w) = words.iter().find(|w| has(w)) {
            return Some(HumanOnlyHit { kind: *kind, word: w.clone() });
        }
    }
    if visible().any(|n| n.password) {
        return Some(HumanOnlyHit { kind: AskKind::Login, word: "<password field>".into() });
    }
    None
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

    #[test]
    fn detects_builtin_and_extra_rules() {
        assert_eq!(detect_human_only(&tree("请输入验证码", false), &[]).unwrap().kind, AskKind::Verify);
        assert_eq!(detect_human_only(&tree("确认支付 ¥12", false), &[]).unwrap().kind, AskKind::Pay);
        assert_eq!(detect_human_only(&tree("登录已失效，请重新登录", false), &[]).unwrap().kind, AskKind::Login);
        assert_eq!(detect_human_only(&tree("", true), &[]).unwrap().kind, AskKind::Login);
        assert!(detect_human_only(&tree("首页", false), &[]).is_none());
        let extra = vec![(AskKind::Verify, vec!["账号异常".to_string()])];
        assert_eq!(detect_human_only(&tree("账号异常", false), &extra).unwrap().word, "账号异常");
    }

    #[test]
    fn commit_decisions_follow_trust() {
        assert_eq!(decide_commit(Trust::Confirm, false, 0.99), CommitDecision::QueuedConfirm);
        assert_eq!(decide_commit(Trust::Confirm, true, 0.0), CommitDecision::Allowed);
        assert_eq!(decide_commit(Trust::Sample, false, 0.1), CommitDecision::Sampled);
        assert_eq!(decide_commit(Trust::Sample, false, 0.5), CommitDecision::Allowed);
        assert_eq!(decide_commit(Trust::Auto, false, 0.0), CommitDecision::Allowed);
        assert!(AskKind::Pay.is_human_only() && !AskKind::Decide.is_human_only());
    }
}
