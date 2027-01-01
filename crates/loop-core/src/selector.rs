//! Selectors: how a skill step names an element on screen, and helpers to read numbers off it.
//!
//! Note: Xiaohongshu obfuscates resource ids (`0_resource_name_obfuscated`), so its skills rely
//! on text / content-desc / position relative to a label rather than ids.

use anyhow::{Result, bail};
use loop_device::uitree::{Node, UiTree};
use regex::Regex;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Selector {
    /// Full resource id or the part after `:id/`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text_contains: Option<String>,
    /// Exact text equal to any of these.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text_any: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text_regex: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub desc: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub desc_contains: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub desc_regex: Option<String>,
    /// Matches text OR content-desc (feeds put the card title in either, depending on page).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label_regex: Option<String>,
    /// Short (`TextView`) or full class name.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub class: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub clickable: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scrollable: Option<bool>,
    /// Only nodes at most this wide / tall (px), e.g. a grid cell's small checkbox.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_w: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_h: Option<i32>,
    /// Only nodes at least this wide / tall (px), e.g. a feed's cards and not the small rows above.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub min_w: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub min_h: Option<i32>,
    /// Only nodes at least this far down the screen (px).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub min_y: Option<i32>,
    /// Pick the n-th match in document order (default 0).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub index: Option<usize>,
    /// Only match descendants of the first node matching this selector.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub within: Option<Box<Selector>>,
}

impl Selector {
    pub fn text(t: &str) -> Self {
        Selector {
            text: Some(t.into()),
            ..Default::default()
        }
    }

    /// Reject selectors that would match everything, and bad regexes.
    pub fn validate(&self) -> Result<()> {
        let has_criterion = self.id.is_some()
            || self.text.is_some()
            || self.text_contains.is_some()
            || self.text_any.is_some()
            || self.text_regex.is_some()
            || self.desc.is_some()
            || self.desc_contains.is_some()
            || self.desc_regex.is_some()
            || self.label_regex.is_some()
            || self.class.is_some()
            || self.clickable.is_some()
            || self.scrollable == Some(true);
        if !has_criterion {
            bail!(
                "selector needs at least one of id/text/text_contains/text_any/text_regex/desc/desc_contains/class"
            );
        }
        for r in self
            .text_regex
            .iter()
            .chain(self.desc_regex.iter())
            .chain(self.label_regex.iter())
        {
            Regex::new(r)?;
        }
        if let Some(w) = &self.within {
            w.validate()?;
        }
        Ok(())
    }

    fn matches_node(
        &self,
        n: &Node,
        re: Option<&Regex>,
        dre: Option<&Regex>,
        lre: Option<&Regex>,
    ) -> bool {
        if n.bounds.is_empty() {
            return false;
        }
        if let Some(id) = &self.id
            && n.id != *id
            && n.short_id() != id
        {
            return false;
        }
        if let Some(t) = &self.text
            && n.text.trim() != t
        {
            return false;
        }
        if let Some(t) = &self.text_contains
            && !n.text.contains(t.as_str())
        {
            return false;
        }
        if let Some(list) = &self.text_any
            && !list.iter().any(|t| n.text.trim() == t)
        {
            return false;
        }
        if let Some(re) = re
            && !re.is_match(&n.text)
        {
            return false;
        }
        if let Some(d) = &self.desc
            && n.desc.trim() != d
        {
            return false;
        }
        if let Some(d) = &self.desc_contains
            && !n.desc.contains(d.as_str())
        {
            return false;
        }
        if let Some(re) = dre
            && !re.is_match(&n.desc)
        {
            return false;
        }
        if let Some(re) = lre
            && !(re.is_match(&n.text) || re.is_match(&n.desc))
        {
            return false;
        }
        if let Some(c) = &self.class
            && n.class != *c
            && n.short_class() != c
        {
            return false;
        }
        if self.clickable.is_some_and(|c| c != n.clickable) {
            return false;
        }
        if self.scrollable.is_some_and(|s| s != n.scrollable) {
            return false;
        }
        if self.max_w.is_some_and(|w| n.bounds.width() > w)
            || self.max_h.is_some_and(|h| n.bounds.height() > h)
        {
            return false;
        }
        if self.min_w.is_some_and(|w| n.bounds.width() < w)
            || self.min_h.is_some_and(|h| n.bounds.height() < h)
        {
            return false;
        }
        if self.min_y.is_some_and(|y| n.bounds.top < y) {
            return false;
        }
        true
    }

    pub fn find_all<'t>(&self, tree: &'t UiTree) -> Vec<&'t Node> {
        let re = self.text_regex.as_deref().and_then(|r| Regex::new(r).ok());
        let dre = self.desc_regex.as_deref().and_then(|r| Regex::new(r).ok());
        let lre = self.label_regex.as_deref().and_then(|r| Regex::new(r).ok());
        let scope = match &self.within {
            Some(w) => match w.find(tree) {
                Some(anchor) => Some(anchor.idx),
                None => return vec![],
            },
            None => None,
        };
        tree.nodes
            .iter()
            .filter(|n| scope.is_none_or(|a| is_descendant(tree, n.idx, a)))
            .filter(|n| self.matches_node(n, re.as_ref(), dre.as_ref(), lre.as_ref()))
            .collect()
    }

    pub fn find<'t>(&self, tree: &'t UiTree) -> Option<&'t Node> {
        self.find_all(tree).into_iter().nth(self.index.unwrap_or(0))
    }

    /// Selector for a node picked by the vision fallback. Clickable rows are often containers
    /// whose label sits on a child, so fall back to the first labelled descendant: tapping the
    /// label's centre lands inside the row.
    pub fn suggest_in(tree: &UiTree, node: &Node) -> Option<Selector> {
        Selector::suggest(node).or_else(|| {
            tree.nodes
                .iter()
                .filter(|n| is_descendant(tree, n.idx, node.idx))
                .find_map(Selector::suggest)
        })
    }

    /// Selector a human would write for this node, used for "待审补丁" after the vision fallback.
    pub fn suggest(node: &Node) -> Option<Selector> {
        let text = node.text.trim();
        if !text.is_empty() && text.chars().count() <= 20 {
            return Some(Selector::text(text));
        }
        let desc = node.desc.trim();
        if !desc.is_empty() && desc.chars().count() <= 30 {
            return Some(Selector {
                desc: Some(desc.into()),
                ..Default::default()
            });
        }
        if !node.id.is_empty() && !node.id.contains("obfuscated") {
            return Some(Selector {
                id: Some(node.short_id().into()),
                ..Default::default()
            });
        }
        None
    }

    /// Short human-readable form for logs and traces.
    pub fn describe(&self) -> String {
        serde_json::to_string(self).unwrap_or_default()
    }
}

fn is_descendant(tree: &UiTree, mut idx: usize, ancestor: usize) -> bool {
    while let Some(p) = tree.nodes.get(idx).and_then(|n| n.parent) {
        if p == ancestor {
            return true;
        }
        idx = p;
    }
    false
}

/// The node a tap should target when the model (or a human) points at `idx`: the node itself
/// if clickable, else its nearest clickable ancestor (labels usually sit inside a clickable
/// row, and tapping the label's centre can miss the row's touch target).
/// For an element with no usable label or id (a feed card whose title is inside it): a selector
/// by kind and size that matches it and the cards like it, and how many it matches on this
/// screen. None if such a selector does not pick it out.
pub fn suggest_like(tree: &UiTree, node: &Node) -> Option<(Selector, usize)> {
    let (w, h) = (node.bounds.width(), node.bounds.height());
    if w <= 0 || h <= 0 {
        return None;
    }
    let sel = Selector {
        class: Some(node.short_class().to_string()),
        clickable: node.clickable.then_some(true),
        min_w: Some(w * 4 / 5),
        max_w: Some(w * 6 / 5),
        min_h: Some(h * 3 / 5),
        max_h: Some(h * 8 / 5),
        ..Default::default()
    };
    let all = sel.find_all(tree);
    all.iter()
        .any(|n| n.idx == node.idx)
        .then_some((sel, all.len()))
}

pub fn tap_target(tree: &UiTree, idx: usize) -> Option<&Node> {
    let mut cur = tree.nodes.get(idx)?;
    let start = cur;
    let screen = tree
        .nodes
        .iter()
        .map(|n| n.bounds.width() as i64 * n.bounds.height() as i64)
        .max()
        .unwrap_or(0);
    loop {
        if cur.clickable && !cur.bounds.is_empty() {
            return Some(cur);
        }
        match cur.parent.and_then(|p| tree.nodes.get(p)) {
            // Don't climb to a near-full-screen container: that tap would hit something random.
            Some(p) if (p.bounds.width() as i64 * p.bounds.height() as i64) * 10 < screen * 6 => {
                cur = p
            }
            _ => return (!start.bounds.is_empty()).then_some(start),
        }
    }
}

/// Labelled nodes above `item` (closest first) whose top is within `max_dy` px of the item's
/// top. Used to read the text of the card a button belongs to.
pub fn labels_above<'t>(tree: &'t UiTree, item: &Node, max_dy: i32) -> Vec<&'t Node> {
    let top = item.bounds.top;
    let mut v: Vec<&Node> = tree
        .nodes
        .iter()
        .filter(|n| {
            !n.bounds.is_empty()
                && !n.text.trim().is_empty()
                && n.bounds.bottom <= top + 4
                && top - n.bounds.top <= max_dy
        })
        .collect();
    v.sort_by_key(|n| (top - n.bounds.bottom, n.bounds.left));
    v
}

/// The clickable label farthest above `item` within the card: on comment / notification
/// cards that is the author's nickname (tags like「你的粉丝」on the same line are not clickable).
pub fn author_above<'t>(tree: &'t UiTree, item: &Node, max_dy: i32) -> Option<&'t Node> {
    labels_above(tree, item, max_dy)
        .into_iter()
        .rfind(|n| n.clickable)
}

/// Deepest visible node containing the point, preferring clickable ones. Used by the gateway to
/// know what a tap at (x, y) will hit.
pub fn node_at(tree: &UiTree, x: i32, y: i32) -> Option<&Node> {
    let hits: Vec<&Node> = tree
        .nodes
        .iter()
        .filter(|n| {
            let b = n.bounds;
            !b.is_empty() && x >= b.left && x < b.right && y >= b.top && y < b.bottom
        })
        .collect();
    hits.iter()
        .rev()
        .find(|n| n.clickable)
        .or(hits.last())
        .copied()
}

/// All nodes under the point (outermost first). A tap lands on the deepest one, but a submit
/// button is often a clickable container whose label is a child, so the gateway checks them all.
pub fn nodes_at(tree: &UiTree, x: i32, y: i32) -> Vec<&Node> {
    tree.nodes
        .iter()
        .filter(|n| {
            let b = n.bounds;
            !b.is_empty() && x >= b.left && x < b.right && y >= b.top && y < b.bottom
        })
        .collect()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Dir {
    Above,
    Below,
    Left,
    Right,
}

/// "The number next to the label": e.g. followers is the count shown above the text「粉丝」.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Near {
    pub label: String,
    #[serde(default = "default_dir")]
    pub dir: Dir,
}

fn default_dir() -> Dir {
    Dir::Above
}

impl Near {
    /// The closest node in `dir` from the label whose text parses as a count and which
    /// overlaps the label on the cross axis.
    pub fn find<'t>(&self, tree: &'t UiTree) -> Option<&'t Node> {
        let label = tree.nodes.iter().find(|n| {
            !n.bounds.is_empty() && (n.text.trim() == self.label || n.desc.trim() == self.label)
        })?;
        let lb = label.bounds;
        let (lx, ly) = lb.center();
        tree.nodes
            .iter()
            .filter(|n| {
                n.idx != label.idx && !n.bounds.is_empty() && parse_count(&n.text).is_some()
            })
            .filter(|n| {
                let b = n.bounds;
                let (x, y) = b.center();
                let x_overlap = b.left < lb.right && b.right > lb.left;
                let y_overlap = b.top < lb.bottom && b.bottom > lb.top;
                match self.dir {
                    Dir::Above => x_overlap && y < ly,
                    Dir::Below => x_overlap && y > ly,
                    Dir::Left => y_overlap && x < lx,
                    Dir::Right => y_overlap && x > lx,
                }
            })
            .min_by_key(|n| {
                let (x, y) = n.bounds.center();
                (x - lx).abs() + (y - ly).abs()
            })
    }
}

/// Parse counts as apps display them: `9,820`, `1.2万`, `3.4w`, `1.1k`, `10万+`, `999+`.
pub fn parse_count(s: &str) -> Option<i64> {
    let t: String = s
        .trim()
        .chars()
        .filter(|c| !matches!(c, ',' | ' ' | '+'))
        .collect();
    if t.is_empty() {
        return None;
    }
    let (num, mul) = if let Some(n) = t.strip_suffix('万').or_else(|| t.strip_suffix(['w', 'W'])) {
        (n, 10_000.0)
    } else if let Some(n) = t.strip_suffix('亿') {
        (n, 100_000_000.0)
    } else if let Some(n) = t.strip_suffix(['k', 'K', '千']) {
        (n, 1_000.0)
    } else {
        (t.as_str(), 1.0)
    };
    if num.is_empty()
        || !num.chars().all(|c| c.is_ascii_digit() || c == '.')
        || num.matches('.').count() > 1
    {
        return None;
    }
    let v: f64 = num.parse().ok()?;
    Some((v * mul).round() as i64)
}

/// The first text or description inside a node (a card's title), however long.
pub fn inner_text(tree: &UiTree, node: &Node) -> Option<String> {
    tree.nodes
        .iter()
        .filter(|n| !n.bounds.is_empty() && crate::teach::is_within(tree, n.idx, node.idx))
        .flat_map(|n| [n.text.trim(), n.desc.trim()])
        .find(|t| !t.is_empty())
        .map(String::from)
}

/// The count inside a label like「点赞 225」or「1.2万 收藏」(the first number in it), for reading a
/// value that shares its node with its name.
pub fn count_in(s: &str) -> Option<i64> {
    static RE: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    let re = RE.get_or_init(|| Regex::new(r"\d[\d,]*(\.\d+)?\s*[万亿千kKwW]?\+?").unwrap());
    re.find(s).and_then(|m| parse_count(m.as_str()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn counts_inside_labels() {
        assert_eq!(count_in("点赞 225"), Some(225));
        assert_eq!(count_in("1.2万 收藏"), Some(12000));
        assert_eq!(count_in("评论 10万+"), Some(100000));
        assert_eq!(count_in("点赞"), None);
    }

    fn node(
        idx: usize,
        parent: Option<usize>,
        text: &str,
        b: (i32, i32, i32, i32),
        clickable: bool,
    ) -> String {
        let _ = (idx, parent);
        format!(
            r#"<node text="{text}" resource-id="com.xingin.xhs:id/0_resource_name_obfuscated" class="android.widget.TextView" package="com.xingin.xhs" content-desc="" clickable="{clickable}" enabled="true" bounds="[{},{}][{},{}]""#,
            b.0, b.1, b.2, b.3
        )
    }

    /// Profile header: three count/label columns, plus a bottom tab bar.
    fn profile() -> UiTree {
        let xml = format!(
            r#"<?xml version='1.0' ?><hierarchy rotation="0"><node text="" resource-id="" class="android.widget.FrameLayout" package="com.xingin.xhs" content-desc="" clickable="false" enabled="true" bounds="[0,0][1440,2560]">{} />{} />{} />{} />{} />{} />{} /><node text="" resource-id="" class="android.widget.LinearLayout" package="com.xingin.xhs" content-desc="我" clickable="true" enabled="true" bounds="[1152,2400][1440,2560]">{} /></node></node></hierarchy>"#,
            node(1, Some(0), "128", (60, 700, 200, 760), false),
            node(2, Some(0), "关注", (60, 770, 200, 820), false),
            node(3, Some(0), "1.2万", (260, 700, 420, 760), false),
            node(4, Some(0), "粉丝", (260, 770, 420, 820), false),
            node(5, Some(0), "3,456", (480, 700, 640, 760), false),
            node(6, Some(0), "获赞与收藏", (480, 770, 640, 820), false),
            node(7, Some(0), "首页", (0, 2400, 288, 2560), true),
            node(9, Some(8), "我", (1200, 2420, 1400, 2540), false),
        );
        UiTree::parse(&xml).unwrap()
    }

    fn matched_indices(tree: &UiTree, selector: &Selector) -> Vec<usize> {
        selector.find_all(tree).iter().map(|n| n.idx).collect()
    }

    #[test]
    fn matches_full_and_short_names() {
        let tree = UiTree::parse(
            r#"<hierarchy>
                <node resource-id="app:id/send" class="android.widget.Button" bounds="[0,0][1,1]"/>
                <node resource-id="app:id/edit" class="android.widget.Button" bounds="[0,0][1,1]"/>
                <node resource-id="app:id/send" class="android.widget.TextView" bounds="[0,0][1,1]"/>
                <node resource-id="app:id/send" class="android.widget.Button" bounds="[0,0][0,0]"/>
            </hierarchy>"#,
        )
        .unwrap();
        assert_eq!(matched_indices(&tree, &Selector::default()), [0, 1, 2]);
        for (id, class) in [("app:id/send", "android.widget.Button"), ("send", "Button")] {
            let selector = Selector {
                id: Some(id.into()),
                class: Some(class.into()),
                ..Default::default()
            };
            assert_eq!(matched_indices(&tree, &selector), [0]);
        }
    }

    #[test]
    fn combines_text_and_description_filters() {
        let tree = UiTree::parse(
            r#"<hierarchy><node text=" 发送 " content-desc=" 提交 " bounds="[0,0][1,1]"/></hierarchy>"#,
        )
        .unwrap();
        let selector = Selector {
            text: Some("发送".into()),
            text_contains: Some(" 发".into()),
            text_any: Some(vec!["取消".into(), "发送".into()]),
            text_regex: Some("^ 发送 $".into()),
            desc: Some("提交".into()),
            desc_contains: Some("交 ".into()),
            desc_regex: Some("^ 提交 $".into()),
            ..Default::default()
        };
        assert_eq!(matched_indices(&tree, &selector), [0]);

        let mismatches: [fn(&mut Selector); 8] = [
            |s| s.text = Some("取消".into()),
            |s| s.text_contains = Some("撤".into()),
            |s| s.text_any = Some(vec!["取消".into()]),
            |s| s.text_any = Some(vec![]),
            |s| s.text_regex = Some("^发送$".into()),
            |s| s.desc = Some("取消".into()),
            |s| s.desc_contains = Some("撤".into()),
            |s| s.desc_regex = Some("^提交$".into()),
        ];
        for mismatch in mismatches {
            let mut changed = selector.clone();
            mismatch(&mut changed);
            assert!(matched_indices(&tree, &changed).is_empty(), "{changed:?}");
        }
    }

    #[test]
    fn matches_label_on_either_field() {
        let tree = UiTree::parse(
            r#"<hierarchy>
                <node text="提交" bounds="[0,0][1,1]"/>
                <node content-desc="提交" bounds="[0,0][1,1]"/>
                <node text="取消" bounds="[0,0][1,1]"/>
                <node text="提交" content-desc="提交" bounds="[0,0][1,1]"/>
            </hierarchy>"#,
        )
        .unwrap();
        let mut selector = Selector {
            label_regex: Some("^提交$".into()),
            ..Default::default()
        };
        assert_eq!(matched_indices(&tree, &selector), [0, 1, 3]);
        selector.text = Some("提交".into());
        assert_eq!(matched_indices(&tree, &selector), [0, 3]);
    }

    #[test]
    fn finds_by_text_and_index_and_within() {
        let t = profile();
        assert_eq!(Selector::text("粉丝").find(&t).unwrap().text, "粉丝");
        let any = Selector {
            text_any: Some(vec!["关注".into(), "粉丝".into()]),
            index: Some(1),
            ..Default::default()
        };
        assert_eq!(any.find(&t).unwrap().text, "粉丝");
        let tab = Selector {
            desc: Some("我".into()),
            ..Default::default()
        };
        let me = Selector {
            text: Some("我".into()),
            within: Some(Box::new(tab)),
            ..Default::default()
        };
        assert_eq!(me.find(&t).unwrap().text, "我");
        let id = Selector {
            id: Some("0_resource_name_obfuscated".into()),
            ..Default::default()
        };
        assert_eq!(id.find_all(&t).len(), 8);
        assert!(Selector::text("不存在").find(&t).is_none());
        let re = Selector {
            text_regex: Some(r"^\d+$".into()),
            ..Default::default()
        };
        assert_eq!(re.find(&t).unwrap().text, "128");
    }

    #[test]
    fn reads_count_next_to_label() {
        let t = profile();
        let near = |label: &str| {
            Near {
                label: label.into(),
                dir: Dir::Above,
            }
            .find(&t)
            .map(|n| n.text.clone())
        };
        assert_eq!(near("粉丝").as_deref(), Some("1.2万"));
        assert_eq!(near("关注").as_deref(), Some("128"));
        assert_eq!(near("获赞与收藏").as_deref(), Some("3,456"));
        assert_eq!(near("没有"), None);
    }

    #[test]
    fn tap_target_climbs_to_clickable_row() {
        let t = profile();
        // "我" label (idx 9) sits inside the clickable tab container (idx 8)
        assert_eq!(tap_target(&t, 9).unwrap().idx, 8);
        // a clickable node is its own target
        assert_eq!(tap_target(&t, 8).unwrap().idx, 8);
        // a label whose only ancestor is the full-screen root stays itself
        assert_eq!(tap_target(&t, 4).unwrap().idx, 4);
    }

    #[test]
    fn node_at_prefers_clickable_container() {
        let t = profile();
        let n = node_at(&t, 1300, 2480).unwrap();
        assert_eq!(n.desc, "我");
        assert_eq!(nodes_at(&t, 1300, 2480).len(), 3);
    }

    #[test]
    fn parses_counts() {
        assert_eq!(parse_count("9,820"), Some(9820));
        assert_eq!(parse_count("1.2万"), Some(12000));
        assert_eq!(parse_count("3.4w"), Some(34000));
        assert_eq!(parse_count("1.1k"), Some(1100));
        assert_eq!(parse_count("10万+"), Some(100000));
        assert_eq!(parse_count("999+"), Some(999));
        assert_eq!(parse_count("2亿"), Some(200_000_000));
        assert_eq!(parse_count("粉丝"), None);
        assert_eq!(parse_count(""), None);
        assert_eq!(parse_count("1.2.3"), None);
    }

    #[test]
    fn validates_and_suggests() {
        assert!(Selector::default().validate().is_err());
        assert!(
            Selector {
                text_regex: Some("(".into()),
                ..Default::default()
            }
            .validate()
            .is_err()
        );
        let t = profile();
        assert_eq!(Selector::suggest(&t.nodes[4]), Some(Selector::text("粉丝")));
        // obfuscated id and no label -> nothing to suggest
        assert_eq!(Selector::suggest(&t.nodes[0]), None);
        // the "我" tab container has desc; a labelless container falls back to its child
        assert_eq!(
            Selector::suggest_in(&t, &t.nodes[8]),
            Some(Selector {
                desc: Some("我".into()),
                ..Default::default()
            })
        );
        let row = UiTree::parse(r#"<?xml version='1.0' ?><hierarchy rotation="0"><node text="" class="android.widget.LinearLayout" package="p" content-desc="" clickable="true" bounds="[0,1400][1080,1550]"><node text="应用" class="android.widget.TextView" package="p" content-desc="" bounds="[200,1420][500,1480]" /></node></hierarchy>"#).unwrap();
        assert_eq!(Selector::suggest(&row.nodes[0]), None);
        assert_eq!(
            Selector::suggest_in(&row, &row.nodes[0]),
            Some(Selector::text("应用"))
        );
    }

    #[test]
    fn desc_contains_matches_xhs_home_variants() {
        let tree = UiTree::parse(
            r#"<hierarchy><node text="" content-desc="首页，按钮" clickable="true" selected="true" bounds="[0,1800][200,1900]"/></hierarchy>"#,
        )
        .unwrap();
        assert!(
            Selector {
                desc_contains: Some("首页".into()),
                ..Default::default()
            }
            .find(&tree)
            .is_some()
        );
    }
}

#[cfg(test)]
mod xhs_comments {
    use super::*;

    #[test]
    fn author_is_the_farthest_clickable_label_in_range() {
        let tree = UiTree::parse(
            r#"<hierarchy>
            <node text="标签" bounds="[0,0][20,10]"/>
            <node text="作者" clickable="true" bounds="[0,20][20,30]"/>
            <node text="链接" clickable="true" bounds="[0,40][20,50]"/>
            <node text="回复" bounds="[0,60][20,70]"/>
        </hierarchy>"#,
        )
        .unwrap();
        let item = &tree.nodes[3];
        assert_eq!(author_above(&tree, item, 60).unwrap().text, "作者");
        assert_eq!(author_above(&tree, item, 20).unwrap().text, "链接");
        assert!(author_above(&tree, item, 19).is_none());
    }

    /// Shape of Xiaohongshu's「收到的评论和@」card, from the real dump (2026-11-17).
    #[test]
    fn labels_above_reply_button() {
        let xml = r#"<?xml version='1.0' ?><hierarchy rotation="0"><node text="" class="android.widget.FrameLayout" package="com.xingin.xhs" content-desc="" bounds="[0,0][1440,2560]">
<node text="薯条🍟" class="android.widget.TextView" package="p" content-desc="" clickable="true" bounds="[200,270][346,332]" />
<node text="你的粉丝" class="android.widget.TextView" package="p" content-desc="" bounds="[380,280][502,322]" />
<node text="评论了你的笔记" class="android.widget.TextView" package="p" content-desc="" bounds="[200,355][442,401]" />
<node text="4分钟前" class="android.widget.TextView" package="p" content-desc="" bounds="[470,355][598,401]" />
<node text="这么近那么美" class="android.widget.TextView" package="p" content-desc="" bounds="[200,410][442,460]" />
<node text="回复" class="android.widget.TextView" package="p" content-desc="" bounds="[280,525][350,573]" />
<node text="赞" class="android.widget.TextView" package="p" content-desc="" bounds="[490,525][536,573]" />
</node></hierarchy>"#;
        let t = UiTree::parse(xml).unwrap();
        let reply = Selector::text("回复").find(&t).unwrap();
        let above: Vec<&str> = labels_above(&t, reply, 300)
            .iter()
            .map(|n| n.text.as_str())
            .collect();
        assert_eq!(above[0], "这么近那么美");
        assert_eq!(&above[1..3], &["评论了你的笔记", "4分钟前"]);
        assert!(above.contains(&"薯条🍟"));
        // The nickname is clickable; the「你的粉丝」tag next to it is not.
        assert_eq!(author_above(&t, reply, 300).unwrap().text, "薯条🍟");
    }
}
