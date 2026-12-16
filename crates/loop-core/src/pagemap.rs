//! 界面状态图: the pages a task saw in an app, and which action led from one to the next.
//!
//! Exploring ([`crate::phone_task`] with mode `explore`) builds it as it goes. It does two things: it tells the model when it
//! walks back into a page it has already seen (a feed that pulls it round and round is the usual way exploring wastes its
//! steps), and at the end it is what the model writes the playbook from ([`crate::playbook`]): the pages with what is on
//! them, the actions between, and the buttons that stopped it.
//!
//! A page is told apart by the layout, not the content: the same screen with other cards in its list is the same page.

use loop_device::uitree::{Node, UiTree};
use serde_json::{Value, json};

/// Pages kept at most: a task with a budget of a few dozen steps cannot see more, and a feed that never repeats must not grow it.
const PAGES_MAX: usize = 60;
/// Labels listed for a page.
const KEYS_MAX: usize = 8;
/// A label longer than this is content (a title, a sentence), not part of what makes the page that page.
const NAV_LABEL: usize = 6;

fn fnv(parts: &[&str]) -> u32 {
    let mut h = 0x811c9dc5u32;
    for p in parts {
        for b in p.bytes().chain(std::iter::once(0u8)) {
            h = (h ^ b as u32).wrapping_mul(0x0100_0193);
        }
    }
    h
}

fn label(n: &Node) -> &str {
    if n.text.trim().is_empty() {
        n.desc.trim()
    } else {
        n.text.trim()
    }
}

/// What the page is, as a short key: the package and a hash of its layout (the ids of the views on it; where the app gives
/// none, the short labels of what can be tapped).
pub fn page_sig(tree: &UiTree) -> String {
    let package = tree.package().unwrap_or("?");
    let mut ids: Vec<&str> = tree
        .interesting()
        .filter(|n| !n.id.is_empty())
        .map(|n| n.short_id())
        .collect();
    ids.sort_unstable();
    ids.dedup();
    let parts: Vec<&str> = if ids.len() >= 3 {
        ids
    } else {
        let mut labels: Vec<&str> = tree
            .interesting()
            .filter(|n| n.clickable)
            .map(label)
            .filter(|l| !l.is_empty() && l.chars().count() <= NAV_LABEL)
            .collect();
        labels.sort_unstable();
        labels.dedup();
        labels
    };
    format!("{package}#{:08x}", fnv(&parts))
}

fn keys(tree: &UiTree) -> Vec<String> {
    let mut out: Vec<String> = vec![];
    for n in tree.interesting().filter(|n| n.clickable) {
        let l = label(n);
        if !l.is_empty() && l.chars().count() <= 12 && !out.iter().any(|k| k == l) {
            out.push(String::from(l));
            if out.len() >= KEYS_MAX {
                break;
            }
        }
    }
    out
}

#[derive(Debug, Clone)]
pub struct Page {
    pub sig: String,
    pub package: String,
    /// What the page is, in the model's words (from what it noted about the screen when it acted on it).
    pub title: String,
    /// What can be tapped on it.
    pub keys: Vec<String>,
    pub visits: u32,
}

#[derive(Debug, Clone)]
pub struct Edge {
    pub from: usize,
    pub to: usize,
    pub action: String,
    pub count: u32,
}

/// What a look at the screen found.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Seen {
    /// First time this page is seen.
    pub new: bool,
    /// Times it has been reached (arriving from another page); the same screen looked at again does not count.
    pub visits: u32,
    /// Still the page the last look found: whatever was done changed nothing that matters.
    pub unchanged: bool,
}

#[derive(Debug, Default)]
pub struct PageMap {
    pages: Vec<Page>,
    edges: Vec<Edge>,
    gates: Vec<(usize, String)>,
    at: Option<usize>,
}

impl PageMap {
    /// The screen the task is looking at now. `via`: the action that was done since the last look, when it went through.
    pub fn see(&mut self, tree: &UiTree, via: Option<&str>) -> Seen {
        let sig = page_sig(tree);
        let found = self.pages.iter().position(|p| p.sig == sig);
        if found.is_some() && found == self.at {
            return Seen {
                new: false,
                visits: self.pages[found.unwrap_or(0)].visits,
                unchanged: true,
            };
        }
        let new = found.is_none();
        let to = match found {
            Some(i) => i,
            None if self.pages.len() >= PAGES_MAX => {
                // No room: it counts as the last page, not as a page of its own.
                self.at = Some(self.pages.len() - 1);
                return Seen {
                    new: false,
                    visits: self.pages[self.pages.len() - 1].visits,
                    unchanged: false,
                };
            }
            None => {
                self.pages.push(Page {
                    sig,
                    package: String::from(tree.package().unwrap_or("")),
                    title: String::new(),
                    keys: keys(tree),
                    visits: 0,
                });
                self.pages.len() - 1
            }
        };
        self.pages[to].visits += 1;
        if let (Some(from), Some(action)) = (self.at, via) {
            match self
                .edges
                .iter_mut()
                .find(|e| e.from == from && e.to == to && e.action == action)
            {
                Some(e) => e.count += 1,
                None => self.edges.push(Edge {
                    from,
                    to,
                    action: String::from(action),
                    count: 1,
                }),
            }
        }
        self.at = Some(to);
        Seen {
            new,
            visits: self.pages[to].visits,
            unchanged: false,
        }
    }

    /// What the model said the page it just acted on was (the first thing said counts: later words describe what it did).
    pub fn describe_current(&mut self, title: &str) {
        let title = title.trim();
        if let Some(p) = self.at.and_then(|i| self.pages.get_mut(i)) {
            if p.title.is_empty() && !title.is_empty() {
                p.title = String::from(title);
            }
        }
    }

    /// A button that cannot be taken back was met on the current page and not pressed.
    pub fn gate(&mut self, word: &str) {
        if let Some(i) = self.at {
            if !self.gates.iter().any(|(p, w)| *p == i && w == word) {
                self.gates.push((i, String::from(word)));
            }
        }
    }

    pub fn len(&self) -> usize {
        self.pages.len()
    }

    pub fn is_empty(&self) -> bool {
        self.pages.is_empty()
    }

    /// For the model that writes the playbook.
    pub fn to_json(&self) -> Value {
        let id = |i: usize| format!("p{}", i + 1);
        json!({
            "pages": self.pages.iter().enumerate().map(|(i, p)| json!({ "id": id(i), "package": p.package, "title": p.title, "keys": p.keys, "visits": p.visits })).collect::<Vec<_>>(),
            "edges": self.edges.iter().map(|e| json!({ "from": id(e.from), "to": id(e.to), "action": e.action, "count": e.count })).collect::<Vec<_>>(),
            "gates": self.gates.iter().map(|(p, w)| json!({ "page": id(*p), "word": w })).collect::<Vec<_>>(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::gateway::tests::screen;

    fn tree(nodes: &[(&str, &str, [i32; 4], bool)]) -> UiTree {
        UiTree::parse(&screen(nodes)).unwrap()
    }

    fn home(card: &str) -> UiTree {
        tree(&[
            ("搜索", "", [800, 100, 1000, 200], true),
            ("首页", "", [0, 1800, 200, 1900], true),
            (card, "", [0, 300, 1000, 500], false),
        ])
    }

    fn results() -> UiTree {
        tree(&[
            ("综合", "", [0, 100, 200, 200], true),
            ("商家", "", [200, 100, 400, 200], true),
            ("返回", "", [0, 0, 100, 100], true),
        ])
    }

    #[test]
    fn the_same_screen_with_other_content_is_the_same_page_and_another_layout_is_another() {
        assert_eq!(
            page_sig(&home("一篇笔记")),
            page_sig(&home("完全不同的另一篇"))
        );
        assert_ne!(page_sig(&home("x")), page_sig(&results()));
    }

    #[test]
    fn it_follows_the_actions_between_pages_and_counts_arrivals_not_looks() {
        let mut m = PageMap::default();
        assert!(m.see(&home("a"), None).new);
        m.describe_current("首页");
        m.describe_current("被后来的话盖掉的");
        // An action that changed nothing: still the same page, no arrival, no edge.
        let again = m.see(&home("b"), Some("点「首页」"));
        assert!(again.unchanged && !again.new && again.visits == 1);
        let r = m.see(&results(), Some("点「搜索」"));
        assert!(r.new && r.visits == 1);
        // Back and forth: the home page is reached again, and the third arrival is the one the model is told about.
        assert_eq!(m.see(&home("c"), Some("返回")).visits, 2);
        m.see(&results(), Some("点「搜索」"));
        assert_eq!(m.see(&home("d"), Some("返回")).visits, 3);
        m.gate("提交订单");
        m.gate("提交订单");
        let j = m.to_json();
        assert_eq!(j["pages"].as_array().unwrap().len(), 2);
        assert_eq!(j["pages"][0]["title"], "首页");
        assert_eq!(j["pages"][0]["keys"], json!(["搜索", "首页"]));
        // Two different edges out of home/results, the repeated one counted.
        let search = j["edges"]
            .as_array()
            .unwrap()
            .iter()
            .find(|e| e["action"] == "点「搜索」")
            .unwrap();
        assert_eq!(
            (
                search["from"].as_str(),
                search["to"].as_str(),
                search["count"].as_u64()
            ),
            (Some("p1"), Some("p2"), Some(2))
        );
        assert_eq!(j["gates"], json!([{ "page": "p1", "word": "提交订单" }]));
    }

    #[test]
    fn a_feed_that_never_repeats_does_not_grow_the_map_without_end() {
        let mut m = PageMap::default();
        for i in 0..(PAGES_MAX + 20) {
            // Every screen has labels of its own: a new page each time, until there is no room.
            let l = format!("页{i}");
            m.see(&tree(&[(&l, "", [0, 0, 100, 100], true)]), Some("下滑"));
        }
        assert_eq!(m.len(), PAGES_MAX);
    }
}
