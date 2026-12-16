//! Popups every app throws at a task (an update, a rating, the youth mode), closed by fixed rules before the
//! model has to spend a step on them. Only a button whose words say "not now" is ever tapped, and only when the
//! same screen also says what the popup is about; nothing that could be a submit button, nothing when the task is
//! about the thing itself. A permission dialog is not handled here: whether to allow it depends on the task.

use loop_device::uitree::{Node, UiTree};

struct Rule {
    kind: &'static str,
    /// Words that say what the popup is (any node's text or description contains one).
    about: &'static [&'static str],
    /// Buttons that close it without agreeing to anything (the whole text of the button).
    dismiss: &'static [&'static str],
}

const RULES: &[Rule] = &[
    Rule {
        kind: "更新",
        about: &["发现新版本", "新版本", "版本更新", "立即更新", "升级到最新"],
        dismiss: &[
            "以后再说",
            "稍后再说",
            "暂不更新",
            "暂不升级",
            "下次再说",
            "忽略此版本",
            "稍后",
        ],
    },
    Rule {
        kind: "评分",
        about: &[
            "给个好评",
            "去评分",
            "去好评",
            "喜欢我们",
            "应用商店评价",
            "鼓励一下",
        ],
        dismiss: &["残忍拒绝", "下次再说", "以后再说", "暂不评价", "不了"],
    },
    Rule {
        kind: "青少年模式",
        about: &["青少年模式", "未成年人模式"],
        dismiss: &["我知道了", "暂不开启", "不再提醒", "以后再说", "关闭"],
    },
];

/// A task about one of these leaves that kind of popup alone (updating the app is the point of it).
const OWN_GOAL: &[(&str, &[&str])] = &[
    ("更新", &["更新", "升级", "版本"]),
    ("评分", &["评分", "评价", "好评"]),
    ("青少年模式", &["青少年", "未成年"]),
];

#[derive(Debug, PartialEq)]
pub struct Popup {
    pub kind: &'static str,
    /// What the button says.
    pub button: String,
    /// Where to tap.
    pub x: i32,
    pub y: i32,
}

fn words(n: &Node) -> impl Iterator<Item = &str> {
    [n.text.as_str(), n.desc.as_str()]
        .into_iter()
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

/// The popup on this screen that the rules close, if there is one.
pub fn find(tree: &UiTree, goal: &str) -> Option<Popup> {
    for rule in RULES {
        if OWN_GOAL
            .iter()
            .any(|(k, ws)| *k == rule.kind && ws.iter().any(|w| goal.contains(w)))
        {
            continue;
        }
        if !tree.nodes.iter().any(|n| {
            !n.bounds.is_empty() && words(n).any(|t| rule.about.iter().any(|a| t.contains(a)))
        }) {
            continue;
        }
        for n in tree.nodes.iter().filter(|n| !n.bounds.is_empty()) {
            let Some(label) = words(n).find(|t| rule.dismiss.contains(t)) else {
                continue;
            };
            // Never anything that could submit.
            if crate::phone_task::COMMIT_WORDS
                .iter()
                .any(|c| label.contains(c))
            {
                continue;
            }
            // The button itself, or what holds it when only its label is a node of its own.
            let mut at = Some(n);
            while let Some(c) = at {
                if c.clickable {
                    let (x, y) = c.bounds.center();
                    return Some(Popup {
                        kind: rule.kind,
                        button: label.to_string(),
                        x,
                        y,
                    });
                }
                at = c.parent.and_then(|p| tree.nodes.get(p));
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A dump: `(text, clickable, [l,t,r,b])` nodes under a full-screen root; a clickable one holds the next node when `nest`.
    fn dump(nodes: &[(&str, bool, [i32; 4])]) -> UiTree {
        let mut s = String::from(
            r#"<?xml version='1.0' ?><hierarchy rotation="0"><node text="" class="android.widget.FrameLayout" package="com.ss.android.ugc.aweme" content-desc="" bounds="[0,0][1080,1920]">"#,
        );
        for (t, click, b) in nodes {
            s.push_str(&format!(r#"<node text="{t}" class="android.widget.TextView" package="com.ss.android.ugc.aweme" content-desc="" clickable="{click}" bounds="[{},{}][{},{}]" />"#, b[0], b[1], b[2], b[3]));
        }
        s.push_str("</node></hierarchy>");
        UiTree::parse(&s).unwrap()
    }

    #[test]
    fn an_update_popup_is_closed_with_its_not_now_button() {
        let t = dump(&[
            ("发现新版本", false, [100, 600, 980, 700]),
            ("立即更新", true, [100, 1000, 500, 1100]),
            ("以后再说", true, [580, 1000, 980, 1100]),
        ]);
        assert_eq!(
            find(&t, "搜猫咪"),
            Some(Popup {
                kind: "更新",
                button: "以后再说".into(),
                x: 780,
                y: 1050
            })
        );
    }

    #[test]
    fn the_youth_mode_and_a_rating_ask_are_closed_too() {
        let teen = dump(&[
            ("青少年模式", false, [100, 600, 980, 700]),
            ("我知道了", true, [300, 1000, 780, 1100]),
        ]);
        assert_eq!(find(&teen, "搜猫咪").unwrap().kind, "青少年模式");
        let rate = dump(&[
            ("喜欢我们吗？给个好评", false, [100, 600, 980, 700]),
            ("残忍拒绝", true, [100, 1000, 500, 1100]),
            ("去好评", true, [580, 1000, 980, 1100]),
        ]);
        assert_eq!(find(&rate, "搜猫咪").unwrap().button, "残忍拒绝");
    }

    #[test]
    fn a_button_that_only_has_its_words_as_a_child_is_tapped_where_its_holder_is() {
        let s = r#"<?xml version='1.0' ?><hierarchy rotation="0"><node text="" class="android.widget.FrameLayout" package="p" content-desc="" bounds="[0,0][1080,1920]"><node text="发现新版本" class="android.widget.TextView" package="p" content-desc="" bounds="[100,600][980,700]" /><node text="" class="android.widget.LinearLayout" package="p" content-desc="" clickable="true" bounds="[580,980][980,1120]"><node text="稍后再说" class="android.widget.TextView" package="p" content-desc="" bounds="[600,1000][900,1100]" /></node></node></hierarchy>"#;
        let p = find(&UiTree::parse(s).unwrap(), "搜猫咪").unwrap();
        assert_eq!((p.x, p.y), (780, 1050));
    }

    #[test]
    fn nothing_is_tapped_without_the_popup_being_there_or_when_the_task_is_about_it() {
        // The words of a button on an ordinary page: no popup says what it is about.
        let page = dump(&[
            ("设置", false, [100, 100, 980, 200]),
            ("以后再说", true, [100, 1000, 500, 1100]),
        ]);
        assert_eq!(find(&page, "搜猫咪"), None);
        // A task that is about updating leaves the update popup to the model.
        let update = dump(&[
            ("发现新版本", false, [100, 600, 980, 700]),
            ("以后再说", true, [580, 1000, 980, 1100]),
        ]);
        assert_eq!(find(&update, "把抖音更新到最新版"), None);
        assert!(find(&update, "搜猫咪").is_some());
    }

    #[test]
    fn a_button_is_never_a_word_that_could_submit() {
        // Whatever the rules list, a button that is also a submit word is left alone.
        let t = dump(&[
            ("发现新版本", false, [100, 600, 980, 700]),
            ("稍后提交", true, [580, 1000, 980, 1100]),
        ]);
        assert_eq!(
            find(&t, "搜猫咪"),
            None,
            "not in the list, and a submit word"
        );
        assert!(
            crate::phone_task::COMMIT_WORDS
                .iter()
                .all(|c| RULES.iter().all(|r| !r.dismiss.contains(c))),
            "no dismiss word is a submit word"
        );
    }
}
