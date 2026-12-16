//! What an action did to the screen, in a few words for the model: a switch that went from on to
//! off, what an input box holds now, a dialog that came up, another app. Models acting on a phone
//! often can't tell whether their tap took (the eval: toggling the same switch over and over);
//! this compares the screen before and after, so the step's result says it plainly.

use loop_device::uitree::{Node, UiTree};
use std::collections::HashSet;

/// The same element in two dumps: same kind, id and place (indices change between dumps).
fn key(n: &Node) -> (String, String, i32, i32, i32, i32) {
    (
        n.class.clone(),
        n.id.clone(),
        n.bounds.left,
        n.bounds.top,
        n.bounds.right,
        n.bounds.bottom,
    )
}

fn clip(s: &str, n: usize) -> String {
    let s = s.trim().replace('\n', " ");
    if s.chars().count() <= n {
        s
    } else {
        format!("{}…", s.chars().take(n).collect::<String>())
    }
}

/// What the user would call an element: its own text, else the first text of the row it sits in
/// (a switch has no label of its own; its title is a sibling).
fn name(tree: &UiTree, n: &Node) -> Option<String> {
    let own = if n.text.trim().is_empty() {
        n.desc.trim()
    } else {
        n.text.trim()
    };
    if !own.is_empty() && !n.class.ends_with("EditText") {
        return Some(clip(own, 24));
    }
    let mut at = n.parent;
    for _ in 0..3 {
        let p = tree.nodes.get(at?)?;
        if let Some(t) = crate::selector::inner_text(tree, p)
            .filter(|t| !t.trim().is_empty() && t.trim() != n.text.trim())
        {
            return Some(clip(&t, 24));
        }
        at = p.parent;
    }
    None
}

/// Labels on the screen (text and descriptions of visible elements), passwords left out.
fn labels(t: &UiTree) -> Vec<String> {
    let mut seen = HashSet::new();
    t.nodes
        .iter()
        .filter(|n| !n.bounds.is_empty() && !n.password)
        .flat_map(|n| [n.text.trim().to_string(), n.desc.trim().to_string()])
        .filter(|s| !s.is_empty() && s.chars().count() <= 40)
        .filter(|s| seen.insert(s.clone()))
        .collect()
}

fn on_off(b: bool) -> &'static str {
    if b { "开" } else { "关" }
}

/// What changed from `before` to `after`, or `None` when nothing a user would notice did.
pub fn effect(before: &UiTree, after: &UiTree) -> Option<String> {
    let mut out: Vec<String> = vec![];
    if let (Some(a), Some(b)) = (before.package(), after.package()) {
        if a != b {
            out.push(format!("换到了 {b}"));
        }
    }
    let old: std::collections::HashMap<_, &Node> = before
        .nodes
        .iter()
        .filter(|n| !n.bounds.is_empty())
        .map(|n| (key(n), n))
        .collect();
    for n in after.nodes.iter().filter(|n| !n.bounds.is_empty()) {
        let Some(o) = old.get(&key(n)) else { continue };
        if o.checked != n.checked {
            let who = name(after, n)
                .map(|s| format!("「{s}」"))
                .unwrap_or_else(|| "一个开关".into());
            out.push(format!(
                "{who}：{} → {}",
                on_off(o.checked),
                on_off(n.checked)
            ));
        }
        if n.class.ends_with("EditText") && o.text != n.text {
            let who = name(after, n)
                .map(|s| format!("「{s}」"))
                .unwrap_or_default();
            if n.password {
                out.push(format!("密码框{who}填好了"));
            } else {
                out.push(format!("输入框{who}现在是「{}」", clip(&n.text, 30)));
            }
        }
        if o.selected != n.selected && n.selected {
            if let Some(s) = name(after, n) {
                out.push(format!("选中了「{s}」"));
            }
        }
    }
    let (a, b) = (labels(before), labels(after));
    let (sa, sb): (HashSet<&String>, HashSet<&String>) = (a.iter().collect(), b.iter().collect());
    let kept = sa.intersection(&sb).count();
    let union = sa.union(&sb).count().max(1);
    let came: Vec<&String> = b.iter().filter(|s| !sa.contains(s)).collect();
    let went: Vec<&String> = a.iter().filter(|s| !sb.contains(s)).collect();
    if (kept as f64) / (union as f64) < 0.3 && !b.is_empty() {
        // Mostly a different screen: say where it is, not every word that changed.
        out.push(format!(
            "到了新页面：{}",
            b.iter()
                .take(5)
                .map(|s| clip(s, 14))
                .collect::<Vec<_>>()
                .join("、")
        ));
    } else {
        if !came.is_empty() {
            let more = if came.len() > 5 {
                format!(" 等 {} 处", came.len())
            } else {
                String::new()
            };
            out.push(format!(
                "新出现：{}{more}",
                came.iter()
                    .take(5)
                    .map(|s| clip(s, 24))
                    .collect::<Vec<_>>()
                    .join("、")
            ));
        }
        if !went.is_empty() && went.len() <= 6 {
            out.push(format!(
                "不见了：{}",
                went.iter()
                    .take(4)
                    .map(|s| clip(s, 24))
                    .collect::<Vec<_>>()
                    .join("、")
            ));
        }
    }
    // Typed text also shows up as a new label; once is enough.
    let typed: Vec<String> = out
        .iter()
        .filter_map(|s| {
            s.split_once("现在是「")
                .map(|(_, t)| t.trim_end_matches('」').to_string())
        })
        .collect();
    out.retain(|s| {
        !(s.starts_with("新出现：") && typed.iter().any(|t| s == &format!("新出现：{t}")))
    });
    if out.is_empty() {
        None
    } else {
        Some(clip(&out.join("；"), 220))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(title: &str, checked: bool) -> String {
        format!(
            r#"<node class="android.widget.LinearLayout" text="" content-desc="" clickable="true" bounds="[0,300][720,420]"><node class="android.widget.TextView" text="{title}" content-desc="" bounds="[40,320][500,360]" /><node class="android.widget.LinearLayout" text="" content-desc="" bounds="[600,320][700,400]"><node class="android.widget.Switch" text="" content-desc="" checked="{checked}" bounds="[610,330][690,390]" /></node></node>"#
        )
    }

    fn tree(pkg: &str, inner: &str) -> UiTree {
        UiTree::parse(&format!(r#"<?xml version='1.0' ?><hierarchy rotation="0"><node class="android.widget.FrameLayout" package="{pkg}" text="" content-desc="" bounds="[0,0][720,1280]">{inner}</node></hierarchy>"#)).unwrap()
    }

    #[test]
    fn a_switch_is_named_by_its_row() {
        let a = tree(
            "com.android.settings",
            &format!(
                r#"<node class="android.widget.TextView" text="Display" bounds="[0,100][720,200]" />{}"#,
                row("Auto-rotate screen", true)
            ),
        );
        let b = tree(
            "com.android.settings",
            &format!(
                r#"<node class="android.widget.TextView" text="Display" bounds="[0,100][720,200]" />{}"#,
                row("Auto-rotate screen", false)
            ),
        );
        assert_eq!(
            effect(&a, &b).as_deref(),
            Some("「Auto-rotate screen」：开 → 关")
        );
        assert_eq!(effect(&b, &b), None, "nothing changed");
    }

    #[test]
    fn says_what_an_input_box_holds_now_once() {
        let field = |t: &str| {
            format!(
                r#"<node class="android.widget.LinearLayout" text="" bounds="[0,300][720,420]"><node class="android.widget.TextView" text="Email" bounds="[0,300][200,420]" /><node class="android.widget.EditText" text="{t}" bounds="[200,300][720,420]" /></node>"#
            )
        };
        let a = tree("com.android.contacts", &field(""));
        let b = tree("com.android.contacts", &field("王五by王五"));
        assert_eq!(
            effect(&a, &b).as_deref(),
            Some("输入框「Email」现在是「王五by王五」")
        );
    }

    #[test]
    fn a_dialog_that_came_up_and_a_new_app() {
        let base = r#"<node class="android.widget.TextView" text="张三" bounds="[0,100][720,200]" /><node class="android.widget.TextView" text="李四" bounds="[0,200][720,300]" /><node class="android.widget.TextView" text="王五" bounds="[0,300][720,400]" />"#;
        let a = tree("com.android.contacts", base);
        let b = tree(
            "com.android.contacts",
            &format!(
                r#"{base}<node class="android.widget.TextView" text="Delete this contact?" bounds="[50,500][670,600]" /><node class="android.widget.Button" text="Delete" bounds="[400,700][600,780]" />"#
            ),
        );
        assert_eq!(
            effect(&a, &b).as_deref(),
            Some("新出现：Delete this contact?、Delete")
        );
        let c = tree(
            "com.android.deskclock",
            r#"<node class="android.widget.TextView" text="Alarm" bounds="[0,100][720,200]" /><node class="android.widget.TextView" text="7:30 AM" bounds="[0,200][720,300]" />"#,
        );
        let e = effect(&a, &c).unwrap();
        assert!(
            e.starts_with("换到了 com.android.deskclock；到了新页面：Alarm、7:30 AM"),
            "{e}"
        );
    }

    #[test]
    fn passwords_never_show() {
        let f = |t: &str| {
            format!(
                r#"<node class="android.widget.EditText" text="{t}" password="true" bounds="[0,300][720,420]" />"#
            )
        };
        let e = effect(&tree("p", &f("")), &tree("p", &f("hunter2"))).unwrap();
        assert!(!e.contains("hunter2"), "{e}");
        assert!(e.contains("密码框"), "{e}");
    }
}
