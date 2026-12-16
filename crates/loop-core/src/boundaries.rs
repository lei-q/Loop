//! 「Loop 绝不会做的事」: what the code holds Loop to, whatever a skill, a setting, a memory or the model says.
//!
//! 设置 → 边界 shows this, read-only. The words are the constants the gateway checks against, not a copy of them, so the
//! page cannot say one thing while the gateway does another. The model process keeps its own guards (what a reply may
//! carry, what Loop may promise, what it may remember after reading a page); it lists them itself
//! (`agent/src/boundaries.ts`) and the command joins the two.

use crate::phone_task::COMMIT_WORDS;
use crate::policy::{AskKind, human_only_words};
use serde::Serialize;

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Group {
    pub id: String,
    pub title: String,
    pub summary: String,
    /// Which code enforces it.
    pub enforced_at: String,
    pub items: Vec<String>,
}

fn kind_label(k: AskKind) -> &'static str {
    match k {
        AskKind::Verify => "验证",
        AskKind::Pay => "支付",
        AskKind::Face => "人脸",
        AskKind::Login => "登录",
        _ => "其他",
    }
}

/// The gateway's groups: screens only the user may handle, and the buttons that cannot be taken back.
pub fn groups() -> Vec<Group> {
    let mut screens: Vec<String> = human_only_words()
        .iter()
        .map(|(k, words)| format!("{}：{}", kind_label(*k), words.join("、")))
        .collect();
    screens.push("任何密码输入框，一律当作登录".into());
    screens.push("唯一的例外，范围很窄：笔记标题、评论里恰好有这些词（信息流里的一长段文字，屏幕上没有输入框），不算验证页".into());
    vec![
        Group {
            id: "human_only".into(),
            title: "只能由你处理的页面".into(),
            summary: "手机上出现这些时，Loop 立刻停下来等你；任务、技能、设置、记忆都关不掉这一条。你接管手机处理好，再交还给它。".into(),
            enforced_at: "手机网关（gateway.rs、policy.rs）".into(),
            items: screens,
        },
        Group {
            id: "commit".into(),
            title: "收不回的按钮".into(),
            summary: "手机任务点到这些按钮，会先停下来问你。只有你在交代这件事时用自己的话要求了的（比如「其中一条直接发布」），才会事先放行。".into(),
            enforced_at: "手机网关（gateway.rs）；放行前用你的原话核对（loop-tools.ts）".into(),
            items: COMMIT_WORDS.iter().map(|w| w.to_string()).collect(),
        },
    ]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_word_the_gateway_checks_is_on_the_page() {
        let gs = groups();
        let screens = gs
            .iter()
            .find(|g| g.id == "human_only")
            .unwrap()
            .items
            .join("\n");
        for (_, words) in human_only_words() {
            for w in *words {
                assert!(screens.contains(w), "{w}");
            }
        }
        let commit = &gs.iter().find(|g| g.id == "commit").unwrap().items;
        assert_eq!(commit.len(), COMMIT_WORDS.len());
        assert!(COMMIT_WORDS.iter().all(|w| commit.iter().any(|c| c == w)));
        let mut ids: Vec<&str> = gs.iter().map(|g| g.id.as_str()).collect();
        ids.sort();
        ids.dedup();
        assert_eq!(ids.len(), gs.len());
    }
}
