//! Popups that get in a skill's way: system permission dialogs, ads, update prompts, guides.
//!
//! When a step can't find what it expects, the runtime asks this module whether something is
//! covering the screen and which button clears it. No model involved: a fixed table plus the
//! skill's own `popups:` rules.
//!
//! Policy:
//! - System permission dialogs (permission controller, vendor security centres) are allowed:
//!   「始终允许 / 允许 / 仅在使用中允许 / 仅限这一次 / 确定」.
//! - Ads, update prompts, in-app guides are dismissed:「跳过 / 关闭 / 以后再说 / 我知道了 …」.
//!
//! To avoid tapping a word that merely appears in a feed, a generic button must match its whole
//! text (or desc), be small (under a fifth of the screen), and not be a commit button.

use crate::selector::{Selector, tap_target};
use loop_device::uitree::{Node, UiTree};
use serde::{Deserialize, Serialize};

/// A skill's own popup: when any of `when` shows on screen, tap the first of `tap` present.
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct PopupRule {
    /// Texts (substring of any node's text / desc) that identify the popup. Empty: always.
    #[serde(default)]
    pub when: Vec<String>,
    /// Buttons to tap, in order of preference (exact text / desc, then prefix).
    pub tap: Vec<String>,
    /// Shown in the trace.
    #[serde(default)]
    pub name: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct PopupHit {
    pub x: i32,
    pub y: i32,
    pub button: String,
    /// Why it was judged a popup, for the trace.
    pub why: String,
}

/// Packages whose windows are system dialogs (permissions, installers, vendor security centres).
pub const SYSTEM_PACKAGES: &[&str] = &[
    "android",
    "com.android.permissioncontroller",
    "com.google.android.permissioncontroller",
    "com.android.packageinstaller",
    "com.google.android.packageinstaller",
    "com.samsung.android.permissioncontroller",
    "com.android.systemui",
    "com.miui.securitycenter",
    "com.lbe.security.miui",
    "com.huawei.systemmanager",
    "com.hihonor.systemmanager",
    "com.coloros.safecenter",
    "com.oplus.safecenter",
    "com.vivo.permissionmanager",
    "com.iqoo.secure",
    "com.meizu.safe",
];

/// Buttons on a system dialog, most permissive first. 「等待」 keeps an "app isn't responding"
/// dialog from killing the app.
const SYSTEM_ALLOW: &[&str] = &[
    "始终允许",
    "允许",
    "仅在使用中允许",
    "仅在使用该应用时允许",
    "使用应用时允许",
    "使用时允许",
    // 一次性授权排最后：下次还会再弹，能持久就持久（真机 Android 15 录音框的文案是「仅在使用该应用时允许」）
    "仅限这一次",
    "本次运行允许",
    "等待",
    "确定",
    "Allow",
    "While using the app",
    "Only this time",
    "Wait",
    "OK",
];

/// Buttons that close an ad / update prompt / guide inside an app.
const DISMISS: &[&str] = &[
    "跳过",
    "跳过广告",
    "关闭",
    "以后再说",
    "下次再说",
    "稍后再说",
    "稍后",
    "暂不更新",
    "暂不",
    "暂不开启",
    "我知道了",
    "知道了",
    "不再提醒",
    "残忍拒绝",
    "取消更新",
    "Skip",
    "Close",
    "Not now",
    "Later",
];

pub fn is_system_package(pkg: &str) -> bool {
    SYSTEM_PACKAGES.contains(&pkg)
}

/// A button that closes a popup or allows a permission (「跳过」「我知道了」「允许」…).
pub fn is_popup_button(label: &str) -> bool {
    let l = label.trim();
    DISMISS.contains(&l)
        || SYSTEM_ALLOW.contains(&l)
        || (l.starts_with("跳过") && l.chars().count() <= 8)
}

fn label(n: &Node) -> (&str, &str) {
    (n.text.trim(), n.desc.trim())
}

fn screen_area(tree: &UiTree) -> i64 {
    tree.nodes
        .iter()
        .map(|n| n.bounds.width() as i64 * n.bounds.height() as i64)
        .max()
        .unwrap_or(0)
}

fn small(n: &Node, screen: i64) -> bool {
    let a = n.bounds.width() as i64 * n.bounds.height() as i64;
    !n.bounds.is_empty() && a * 5 < screen.max(1)
}

/// The first node whose text or desc is exactly `word`, or (for an ad countdown like「跳过 5」)
/// starts with it. Returns the point to tap.
fn button<'t>(
    tree: &'t UiTree,
    word: &str,
    screen: i64,
    exact_only: bool,
    commits: &[Selector],
) -> Option<(&'t Node, (i32, i32))> {
    let panel_close = if !exact_only && word == "关闭" {
        comment_panel(tree).map(|(_, close)| close.idx)
    } else {
        None
    };
    let hit = |n: &&Node| {
        if panel_close == Some(n.idx) {
            return false;
        }
        let (t, d) = label(n);
        let exact = t == word || d == word;
        let countdown = !exact_only
            && word.starts_with("跳过")
            && (t.starts_with(word) || d.starts_with(word))
            && t.chars().count().max(d.chars().count()) <= 8;
        exact || countdown
    };
    let node = tree
        .nodes
        .iter()
        .filter(|n| n.enabled && small(n, screen))
        .find(hit)?;
    let target = tap_target(tree, node.idx).unwrap_or(node);
    let p = target.bounds.center();
    // Never let a popup rule press a submit: the gateway would refuse it anyway.
    let is_commit = commits.iter().any(|s| {
        s.find_all(tree)
            .iter()
            .any(|c| c.bounds == target.bounds || c.bounds == node.bounds)
    });
    (!is_commit).then_some((node, p))
}

/// 抖音评论抽屉的返回键属于当前面板。列表加载后部分版本仍报告 scrollable=false。
pub fn comment_panel(tree: &UiTree) -> Option<(&Node, &Node)> {
    const APP: &str = "com.ss.android.ugc.aweme";
    if tree.package() != Some(APP)
        || tree
            .nodes
            .iter()
            .any(|n| n.password || (!n.package.is_empty() && n.package != APP))
    {
        return None;
    }
    let screen = tree.root_bounds();
    let mut lists = tree.interesting().filter(|n| {
        n.package == APP
            && n.enabled
            && !n.id.is_empty()
            && n.short_class() == "RecyclerView"
            && n.bounds.width() > screen.width() * 3 / 4
            && n.bounds.top > screen.height() / 5
            && n.bounds.height() > screen.height() / 4
    });
    let list = lists.next()?;
    if lists.next().is_some() {
        return None;
    }
    let mut inputs = tree
        .nodes
        .iter()
        .filter(|n| n.short_class() == "EditText" && !n.bounds.is_empty());
    let input = inputs.next()?;
    if input.package != APP
        || !input.enabled
        || input.focused
        || !input.text.is_empty()
        || input.bounds.top < list.bounds.bottom
        || inputs.next().is_some()
    {
        return None;
    }
    let title = tree.interesting().find(|n| {
        n.package == APP
            && n.bounds.bottom <= list.bounds.top
            && n.text.strip_prefix("评论").is_some_and(|count| {
                let count = count.trim();
                count.starts_with(|c: char| c.is_ascii_digit())
                    && count
                        .chars()
                        .all(|c| c.is_ascii_digit() || matches!(c, '.' | '万'))
            })
    })?;
    let mut buttons = tree.interesting().filter(|n| {
        n.package == APP
            && n.enabled
            && n.clickable
            && n.short_id() == "back_btn"
            && n.desc == "关闭"
            && n.bounds.bottom <= title.bounds.top
            && n.bounds.left > screen.width() * 3 / 4
    });
    let close = buttons.next()?;
    buttons.next().is_none().then_some((list, close))
}

/// Something covering the screen and the button that clears it, if any.
/// `foreground` is the focused window's package (may be unknown). `generic: false` checks only
/// the skill's rules and system dialogs (safe to run any time); `true` also closes ads / update
/// prompts / guides by their buttons (run once a step could not find what it expected).
pub fn find(
    tree: &UiTree,
    foreground: Option<&str>,
    extra: &[PopupRule],
    commits: &[Selector],
    generic: bool,
) -> Option<PopupHit> {
    let screen = screen_area(tree);
    // 1. The skill's own rules: it knows its app best.
    for r in extra {
        let present = r.when.is_empty()
            || r.when.iter().any(|w| {
                tree.nodes.iter().any(|n| {
                    !n.bounds.is_empty()
                        && (n.text.contains(w.as_str()) || n.desc.contains(w.as_str()))
                })
            });
        if !present {
            continue;
        }
        for word in &r.tap {
            let found = button(tree, word, screen, true, commits).or_else(|| {
                // Prefix, not substring:「同意」must not match「不同意」.
                let n = tree.nodes.iter().find(|n| {
                    n.enabled
                        && small(n, screen)
                        && (n.text.trim().starts_with(word.as_str())
                            || n.desc.trim().starts_with(word.as_str()))
                })?;
                let t = tap_target(tree, n.idx).unwrap_or(n);
                Some((n, t.bounds.center()))
            });
            if let Some((_, (x, y))) = found {
                let name = if r.name.is_empty() {
                    r.when.first().cloned().unwrap_or_default()
                } else {
                    r.name.clone()
                };
                return Some(PopupHit {
                    x,
                    y,
                    button: word.clone(),
                    why: format!("流程规则「{name}」"),
                });
            }
        }
    }
    // 2. System dialogs: allow.
    let pkg = foreground.filter(|p| is_system_package(p)).or_else(|| {
        tree.nodes
            .iter()
            .map(|n| n.package.as_str())
            .find(|p| is_system_package(p))
    });
    if let Some(pkg) = pkg {
        for word in SYSTEM_ALLOW {
            // Only buttons that belong to the system window.
            if let Some((n, (x, y))) = button(tree, word, screen, true, commits)
                && (is_system_package(&n.package) || foreground == Some(pkg))
            {
                return Some(PopupHit {
                    x,
                    y,
                    button: (*word).into(),
                    why: format!("系统弹窗（{pkg}）"),
                });
            }
        }
    }
    // 3. Ads / update prompts / guides: dismiss.
    if !generic {
        return None;
    }
    for word in DISMISS {
        if let Some((_, (x, y))) = button(tree, word, screen, false, commits) {
            return Some(PopupHit {
                x,
                y,
                button: (*word).into(),
                why: "弹窗 / 广告".into(),
            });
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dump(pkg: &str, nodes: &[(&str, &str, [i32; 4], bool)]) -> UiTree {
        let mut s = format!(
            r#"<?xml version='1.0' ?><hierarchy rotation="0"><node text="" class="android.widget.FrameLayout" package="{pkg}" content-desc="" bounds="[0,0][1080,1920]">"#
        );
        for (text, desc, b, click) in nodes {
            s.push_str(&format!(
                r#"<node text="{text}" class="android.widget.Button" package="{pkg}" content-desc="{desc}" clickable="{click}" enabled="true" bounds="[{},{}][{},{}]" />"#,
                b[0], b[1], b[2], b[3]
            ));
        }
        s.push_str("</node></hierarchy>");
        UiTree::parse(&s).unwrap()
    }

    #[test]
    fn allows_system_permission_dialog() {
        let t = dump(
            "com.google.android.permissioncontroller",
            &[
                ("允许“小红书”发送通知吗？", "", [100, 800, 980, 900], false),
                ("允许", "", [100, 1000, 980, 1100], true),
                ("不允许", "", [100, 1120, 980, 1220], true),
            ],
        );
        let hit = find(&t, None, &[], &[], true).unwrap();
        assert_eq!(hit.button, "允许");
        assert_eq!((hit.x, hit.y), (540, 1050));
    }

    #[test]
    fn prefers_while_using_over_deny() {
        let t = dump(
            "com.android.permissioncontroller",
            &[
                ("仅在使用中允许", "", [100, 1000, 980, 1100], true),
                ("拒绝", "", [100, 1120, 980, 1220], true),
            ],
        );
        assert_eq!(
            find(&t, Some("com.android.permissioncontroller"), &[], &[], true)
                .unwrap()
                .button,
            "仅在使用中允许"
        );
    }

    #[test]
    fn skips_ad_countdown_and_closes_update_prompt() {
        let ad = dump(
            "com.xingin.xhs",
            &[("跳过 3", "", [900, 80, 1040, 140], true)],
        );
        assert_eq!(find(&ad, None, &[], &[], true).unwrap().button, "跳过");
        let upd = dump(
            "com.xingin.xhs",
            &[
                ("发现新版本", "", [100, 700, 980, 800], false),
                ("立即更新", "", [560, 1100, 980, 1200], true),
                ("以后再说", "", [100, 1100, 520, 1200], true),
            ],
        );
        assert_eq!(find(&upd, None, &[], &[], true).unwrap().button, "以后再说");
        // Generic dismiss words only once a step is stuck.
        assert_eq!(find(&upd, None, &[], &[], false), None);
    }

    #[test]
    fn ignores_words_inside_feed_text_and_big_nodes() {
        // A note title containing 关闭 is not a close button.
        let feed = dump(
            "com.xingin.xhs",
            &[
                ("如何关闭推送通知", "", [0, 400, 540, 700], true),
                ("首页", "", [0, 1800, 200, 1900], true),
            ],
        );
        assert_eq!(find(&feed, None, &[], &[], true), None);
        // Allow-buttons outside a system window are not pressed.
        let inapp = dump(
            "com.xingin.xhs",
            &[("允许", "", [100, 1000, 980, 1100], true)],
        );
        assert_eq!(find(&inapp, None, &[], &[], true), None);
    }

    #[test]
    fn comment_panel_excludes_its_own_close_control_only() {
        let app = "com.ss.android.ugc.aweme";
        let list = r#"<node class="androidx.recyclerview.widget.RecyclerView" package="com.ss.android.ugc.aweme" resource-id="com.ss.android.ugc.aweme:id/list" bounds="[0,500][720,1120]"/>"#;
        let xml = format!(
            r#"<hierarchy><node package="{app}" bounds="[0,0][720,1280]">
            <node package="{app}" content-desc="关闭" clickable="true" resource-id="{app}:id/back_btn" bounds="[640,300][700,370]"/>
            <node package="{app}" text="评论 12" bounds="[20,380][120,460]"/>{list}
            <node package="{app}" class="android.widget.EditText" focused="false" bounds="[20,1150][610,1260]"/>
        </node></hierarchy>"#
        );
        let tree = UiTree::parse(&xml).unwrap();
        assert!(comment_panel(&tree).is_some());
        assert!(find(&tree, Some(app), &[], &[], true).is_none());
        for other in [
            xml.replace("评论 12", "评论设置"),
            xml.replace("false", "true"),
            xml.replace(list, &list.repeat(2)),
        ] {
            assert!(comment_panel(&UiTree::parse(&other).unwrap()).is_none());
        }
        let overlay = xml.replace(list, &format!(r#"{list}<node package="{app}" text="关闭" clickable="true" bounds="[400,500][500,600]"/>"#));
        let hit = find(&UiTree::parse(&overlay).unwrap(), Some(app), &[], &[], true).unwrap();
        assert_eq!((hit.x, hit.y), (450, 550));
    }

    #[test]
    fn skill_rules_first_and_never_a_commit_button() {
        let t = dump(
            "com.xingin.xhs",
            &[
                ("青少年模式", "", [100, 700, 980, 800], false),
                ("我知道了", "", [100, 1100, 980, 1200], true),
            ],
        );
        let rule = PopupRule {
            when: vec!["青少年模式".into()],
            tap: vec!["我知道了".into()],
            name: "青少年模式".into(),
        };
        let hit = find(&t, None, &[rule], &[], true).unwrap();
        assert!(hit.why.contains("青少年模式"));
        let privacy = dump(
            "com.xingin.xhs",
            &[
                ("个人信息保护指引", "", [100, 700, 980, 800], false),
                ("不同意", "", [100, 1100, 520, 1200], true),
                ("同意并继续", "", [560, 1100, 980, 1200], true),
            ],
        );
        let rule = PopupRule {
            when: vec!["个人信息保护".into()],
            tap: vec!["同意".into()],
            name: String::new(),
        };
        assert_eq!(
            find(&privacy, None, &[rule], &[], false).map(|h| (h.x, h.y)),
            Some((770, 1150))
        );
        let commit = Selector {
            text: Some("我知道了".into()),
            ..Default::default()
        };
        assert_eq!(find(&t, None, &[], &[commit], true), None);
    }
}
