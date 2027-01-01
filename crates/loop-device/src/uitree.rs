//! Parse `uiautomator dump` XML into a flat, index-addressable node list.
//!
//! Skills match selectors against these nodes, and the vision fallback / explore prompts use
//! [`UiTree::to_lines`], a compact text form that is far cheaper for a model than raw XML.

use anyhow::{Context, Result, bail};
use quick_xml::XmlVersion;
use quick_xml::events::{BytesStart, Event};
use quick_xml::reader::Reader;
use serde::Serialize;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
pub struct Rect {
    pub left: i32,
    pub top: i32,
    pub right: i32,
    pub bottom: i32,
}

impl Rect {
    pub fn width(&self) -> i32 {
        self.right - self.left
    }
    pub fn height(&self) -> i32 {
        self.bottom - self.top
    }
    pub fn center(&self) -> (i32, i32) {
        ((self.left + self.right) / 2, (self.top + self.bottom) / 2)
    }
    pub fn is_empty(&self) -> bool {
        self.width() <= 0 || self.height() <= 0
    }

    /// Parse uiautomator's `[l,t][r,b]` format.
    pub fn parse(s: &str) -> Option<Rect> {
        let nums: Vec<i32> = s
            .split(|c: char| !(c.is_ascii_digit() || c == '-'))
            .filter(|p| !p.is_empty())
            .map(|p| p.parse().ok())
            .collect::<Option<_>>()?;
        match nums.as_slice() {
            [l, t, r, b] => Some(Rect {
                left: *l,
                top: *t,
                right: *r,
                bottom: *b,
            }),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Node {
    /// Position in [`UiTree::nodes`] (document order). Stable within one dump only.
    pub idx: usize,
    pub parent: Option<usize>,
    pub depth: u16,
    /// `resource-id`, e.g. `com.xingin.xhs:id/tab_msg`.
    pub id: String,
    pub text: String,
    /// `content-desc`
    pub desc: String,
    pub class: String,
    pub package: String,
    pub bounds: Rect,
    pub clickable: bool,
    pub long_clickable: bool,
    pub scrollable: bool,
    pub focusable: bool,
    pub focused: bool,
    pub enabled: bool,
    pub checked: bool,
    pub selected: bool,
    pub password: bool,
}

impl Node {
    /// Short class name (`android.widget.TextView` -> `TextView`).
    pub fn short_class(&self) -> &str {
        self.class.rsplit('.').next().unwrap_or(&self.class)
    }
    /// Resource id without the package prefix (`com.x:id/tab_msg` -> `tab_msg`).
    pub fn short_id(&self) -> &str {
        self.id
            .rsplit_once(":id/")
            .map(|(_, s)| s)
            .unwrap_or(&self.id)
    }
    pub fn has_label(&self) -> bool {
        !self.text.is_empty() || !self.desc.is_empty()
    }
}

#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiTree {
    pub rotation: u8,
    /// Accessibility window identity is local to a device session, not a page fingerprint.
    #[serde(skip)]
    pub window_id: Option<u32>,
    /// Logical display from the on-device reader, including in split screen and dialogs.
    #[serde(skip)]
    pub display_size: Option<(u32, u32)>,
    /// Device monotonic clock, in the same units as Android encoder presentation timestamps.
    #[serde(skip)]
    pub observed_us: Option<u64>,
    pub nodes: Vec<Node>,
    // 同一次读屏的原始数据，仅供进程内桥接读取，不改变产品 JSON。
    #[serde(skip)]
    raw_xml: Option<std::sync::Arc<str>>,
}

impl std::fmt::Debug for UiTree {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("UiTree")
            .field("rotation", &self.rotation)
            .field("nodes", &self.nodes)
            .finish()
    }
}

impl UiTree {
    pub fn raw_xml(&self) -> Option<&str> {
        self.raw_xml.as_deref()
    }

    pub fn parse(xml: &str) -> Result<UiTree> {
        let mut reader = Reader::from_str(xml);
        let mut tree = UiTree::default();
        let mut stack: Vec<usize> = Vec::new();
        let mut saw_root = false;
        loop {
            match reader.read_event().context("parse ui dump xml")? {
                Event::Start(e) if e.name().as_ref() == "node" => {
                    let idx = tree.push(&e, stack.last().copied(), stack.len())?;
                    stack.push(idx);
                }
                Event::Empty(e) if e.name().as_ref() == "node" => {
                    tree.push(&e, stack.last().copied(), stack.len())?;
                }
                Event::End(e) if e.name().as_ref() == "node" => {
                    stack.pop();
                }
                Event::Start(e) | Event::Empty(e) if e.name().as_ref() == "hierarchy" => {
                    saw_root = true;
                    if let Some(r) = attr(&e, "rotation")? {
                        tree.rotation = r.parse().unwrap_or(0);
                    }
                    let dimension = |name| -> Result<Option<u32>> {
                        Ok(attr(&e, name)?
                            .and_then(|s| s.parse().ok())
                            .filter(|n| (1..=65535).contains(n)))
                    };
                    tree.display_size =
                        dimension("display-width")?.zip(dimension("display-height")?);
                    tree.window_id = attr(&e, "window-id")?.and_then(|s| s.parse().ok());
                    tree.observed_us = attr(&e, "observed-us")?.and_then(|s| s.parse().ok());
                }
                Event::Eof => break,
                _ => {}
            }
        }
        if !saw_root {
            bail!("not a uiautomator dump (no <hierarchy>)");
        }
        tree.raw_xml = Some(xml.into());
        Ok(tree)
    }

    fn push(&mut self, e: &BytesStart, parent: Option<usize>, depth: usize) -> Result<usize> {
        let idx = self.nodes.len();
        let mut n = Node {
            idx,
            parent,
            depth: depth as u16,
            enabled: true,
            ..Default::default()
        };
        for a in e.attributes() {
            let a = a?;
            let v = a.normalized_value(XmlVersion::Implicit1_0)?;
            let flag = v == "true";
            match a.key.as_ref() {
                "resource-id" => n.id = v.into_owned(),
                "text" => n.text = v.into_owned(),
                "content-desc" => n.desc = v.into_owned(),
                "class" => n.class = v.into_owned(),
                "package" => n.package = v.into_owned(),
                "bounds" => n.bounds = Rect::parse(&v).unwrap_or_default(),
                "clickable" => n.clickable = flag,
                "long-clickable" => n.long_clickable = flag,
                "scrollable" => n.scrollable = flag,
                "focusable" => n.focusable = flag,
                "focused" => n.focused = flag,
                "enabled" => n.enabled = flag,
                "checked" => n.checked = flag,
                "selected" => n.selected = flag,
                "password" => n.password = flag,
                _ => {}
            }
        }
        self.nodes.push(n);
        Ok(idx)
    }

    /// Package of the outermost node, i.e. the app owning the window that was dumped.
    pub fn package(&self) -> Option<&str> {
        self.nodes
            .iter()
            .map(|n| n.package.as_str())
            .find(|p| !p.is_empty())
    }

    /// Bounds of the dumped window's root. This is the full screen for normal activities but only
    /// the dialog for dialog windows, so use the screenshot or `wm size` for the real screen size.
    pub fn root_bounds(&self) -> Rect {
        self.nodes.first().map(|n| n.bounds).unwrap_or_default()
    }

    /// Nodes worth showing to a model or a human: labelled, interactive or identified, and visible.
    pub fn interesting(&self) -> impl Iterator<Item = &Node> {
        self.nodes.iter().filter(|n| {
            !n.bounds.is_empty()
                && (n.has_label() || n.clickable || n.scrollable || n.focused || !n.id.is_empty())
        })
    }

    /// Compact one-line-per-node text, e.g.
    /// `[12] Button #send "发送" (980,2210) click`. Passwords are never included.
    pub fn to_lines(&self) -> String {
        let mut out = String::new();
        for n in self.interesting() {
            let (x, y) = n.bounds.center();
            out.push_str(&format!("[{}] {}", n.idx, n.short_class()));
            if !n.id.is_empty() {
                out.push_str(&format!(" #{}", n.short_id()));
            }
            if n.password {
                out.push_str(" <password>");
            } else if !n.text.is_empty() {
                out.push_str(&format!(" \"{}\"", clip(&n.text, 40)));
            }
            if !n.desc.is_empty() && n.desc != n.text {
                out.push_str(&format!(" desc=\"{}\"", clip(&n.desc, 40)));
            }
            out.push_str(&format!(" ({x},{y})"));
            for (on, tag) in [
                (n.clickable, "click"),
                (n.scrollable, "scroll"),
                (n.focused, "focused"),
                (n.checked, "checked"),
                (n.selected, "selected"),
                (!n.enabled, "disabled"),
            ] {
                if on {
                    out.push(' ');
                    out.push_str(tag);
                }
            }
            out.push('\n');
        }
        out
    }
}

fn attr(e: &BytesStart, key: &str) -> Result<Option<String>> {
    for a in e.attributes() {
        let a = a?;
        if a.key.as_ref() == key {
            return Ok(Some(
                a.normalized_value(XmlVersion::Implicit1_0)?.into_owned(),
            ));
        }
    }
    Ok(None)
}

fn clip(s: &str, max: usize) -> String {
    let one_line = s.replace(['\n', '\r'], " ");
    if one_line.chars().count() <= max {
        one_line
    } else {
        format!("{}…", one_line.chars().take(max).collect::<String>())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const XML: &str = r#"<?xml version='1.0' encoding='UTF-8' standalone='yes' ?><hierarchy rotation="0"><node index="0" text="" resource-id="" class="android.widget.FrameLayout" package="com.xingin.xhs" content-desc="" checkable="false" checked="false" clickable="false" enabled="true" focusable="false" focused="false" scrollable="false" long-clickable="false" password="false" selected="false" bounds="[0,0][1080,2400]"><node index="0" text="消息" resource-id="com.xingin.xhs:id/tab_msg" class="android.widget.TextView" package="com.xingin.xhs" content-desc="" checkable="false" checked="false" clickable="true" enabled="true" focusable="true" focused="false" scrollable="false" long-clickable="false" password="false" selected="true" bounds="[648,2250][864,2400]" /><node index="1" text="" resource-id="" class="androidx.recyclerview.widget.RecyclerView" package="com.xingin.xhs" content-desc="评论列表" checkable="false" checked="false" clickable="false" enabled="true" focusable="true" focused="false" scrollable="true" long-clickable="false" password="false" selected="false" bounds="[0,200][1080,2250]"><node index="0" text="好看！&amp;想学&#10;第二行" resource-id="com.xingin.xhs:id/comment" class="android.widget.TextView" package="com.xingin.xhs" content-desc="" checkable="false" checked="false" clickable="false" enabled="true" focusable="false" focused="false" scrollable="false" long-clickable="false" password="false" selected="false" bounds="[40,300][1040,420]" /></node><node index="2" text="secret" resource-id="" class="android.widget.EditText" package="com.xingin.xhs" content-desc="" checkable="false" checked="false" clickable="true" enabled="true" focusable="true" focused="true" scrollable="false" long-clickable="false" password="true" selected="false" bounds="[0,0][0,0]" /></node></hierarchy>"#;

    #[test]
    fn parses_nodes_and_hierarchy() {
        let t = UiTree::parse(XML).unwrap();
        assert_eq!(t.nodes.len(), 5);
        assert_eq!(t.package(), Some("com.xingin.xhs"));
        assert_eq!(
            t.root_bounds(),
            Rect {
                left: 0,
                top: 0,
                right: 1080,
                bottom: 2400
            }
        );
        let tab = &t.nodes[1];
        assert_eq!(tab.short_id(), "tab_msg");
        assert_eq!(tab.text, "消息");
        assert!(tab.clickable && tab.selected);
        assert_eq!(tab.bounds.center(), (756, 2325));
        assert_eq!(tab.parent, Some(0));
        let comment = &t.nodes[3];
        assert_eq!(comment.parent, Some(2));
        assert_eq!(comment.depth, 2);
        assert_eq!(comment.text, "好看！&想学\n第二行");
        assert_eq!(t.nodes[4].parent, Some(0));
    }

    #[test]
    fn compact_lines_skip_empty_and_hide_passwords() {
        let t = UiTree::parse(XML).unwrap();
        let lines = t.to_lines();
        assert!(lines.contains("[1] TextView #tab_msg \"消息\" (756,2325) click selected"));
        assert!(lines.contains("desc=\"评论列表\""));
        assert!(lines.contains("\"好看！&想学 第二行\""));
        assert!(
            !lines.contains("secret"),
            "zero-size password field must not leak"
        );
        assert!(!lines.contains("FrameLayout"));
    }

    #[test]
    fn rejects_garbage() {
        assert!(UiTree::parse("ERROR: could not get idle state.").is_err());
        assert_eq!(
            Rect::parse("[1,2][3,4]"),
            Some(Rect {
                left: 1,
                top: 2,
                right: 3,
                bottom: 4
            })
        );
        assert_eq!(Rect::parse("[1,2]"), None);
    }
}
