//! Extract only the visible conversation from a device snapshot.
pub mod phone;
pub mod style;
#[cfg(any(windows, target_os = "macos"))]
mod wechat;
use loop_device::uitree::{Node, UiTree};
use serde::{Deserialize, Serialize};
type R<T> = Result<T, String>;
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Conversation {
    pub phone_id: String,
    pub package: String,
    pub title: String,
    lines: Vec<Line>,
    pub focused: bool,
    pub empty: bool,
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
struct Line {
    text: String,
    side: String,
}

fn label(n: &Node) -> &str {
    if n.text.trim().is_empty() {
        n.desc.trim()
    } else {
        n.text.trim()
    }
}

fn avatar(n: &Node) -> bool {
    let desc = n.desc.trim();
    n.text.trim().is_empty() && (desc.ends_with("的资料卡") || desc.ends_with("的头像"))
}

fn in_list(tree: &UiTree, n: &Node) -> bool {
    let mut parent = n.parent;
    while let Some(p) = parent.and_then(|i| tree.nodes.get(i)) {
        if matches!(p.short_class(), "RecyclerView" | "ListView") {
            return true;
        }
        parent = p.parent;
    }
    false
}

fn wechat_inbox(title: &str) -> bool {
    static HEADER: std::sync::LazyLock<regex::Regex> =
        std::sync::LazyLock::new(|| regex::Regex::new(r"^微信(?:[（(][0-9]+\+?[）)])?$").unwrap());
    HEADER.is_match(&title.split_whitespace().collect::<String>())
}

fn message_label(n: &Node) -> bool {
    static CLOCK: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r"^(?:(?:昨天|今天|前天|星期[一二三四五六日]|周[一二三四五六日]|\d{1,2}月\d{1,2}日)\s*)?(?:上午|下午|中午|晚上|凌晨|早上)?\s*\d{1,2}[:：]\d{2}(?:\s*[AP]M)?$").unwrap()
    });
    let text = label(n);
    // QQ can expose a malformed UTF-8-to-UTF-16 conversion as strings such as
    // `<%ĀĀÕ><$ÿĀ>...`. They are visible accessibility artifacts, not message
    // content. Keep normal accented words in both incoming and outgoing text.
    let mojibake = text.contains("<%Ā") || text.contains("<$ÿ");
    !avatar(n) && !CLOCK.is_match(text) && !mojibake
}

fn chat_title(n: &Node) -> bool {
    let text = n.text.trim();
    !text.is_empty()
        && text.chars().count() <= 80
        && message_label(n)
        && !(text.chars().all(|c| c.is_ascii_digit() || c == '+')
            && (n.package == "com.tencent.mm" || text.len() <= 3 || text.contains('+')))
}

// Never include editable field contents in a returned snapshot.
pub fn inspect<'a>(tree: &'a UiTree, id: &str) -> R<(Conversation, &'a Node)> {
    let (chat, input) = inspect_editor(tree, id)?;
    if chat.lines.is_empty() {
        return Err("当前会话暂无可读消息，暂时无法生成上下文回复".into());
    }
    Ok((chat, input))
}

/// Focusing an editor can push every readable bubble off-screen. The title
/// and unique editor are still required throughout the write.
pub fn inspect_editor<'a>(tree: &'a UiTree, id: &str) -> R<(Conversation, &'a Node)> {
    let package = tree.package().ok_or("读不到前台应用")?;
    if tree.nodes.iter().any(|n| n.password) {
        return Err("当前页面包含密码框，无法读取".into());
    }
    let root = tree.root_bounds();
    let visible = |n: &&Node| {
        n.package == package
            && !n.bounds.is_empty()
            && n.bounds.top >= root.top
            && n.bounds.bottom <= root.bottom
    };
    let mut inputs = tree
        .nodes
        .iter()
        .filter(visible)
        .filter(|n| n.class.ends_with("EditText") && n.enabled);
    let input = inputs
        .next()
        .ok_or("请在手机上打开文字聊天，Loop 会自动同步")?;
    if inputs.next().is_some()
        || input.bounds.center().1 < root.top + root.height() / 3
        || input.short_id().to_ascii_lowercase().contains("search")
        || matches!(input.desc.trim(), "搜索" | "Search" | "搜索框")
    {
        return Err("无法确定唯一的聊天输入框，请接管操作".into());
    }
    let mut texts: Vec<_> = tree
        .nodes
        .iter()
        .filter(visible)
        .filter(|n| {
            n.has_label()
                && n.bounds.bottom <= input.bounds.top
                && !n.class.ends_with("EditText")
                && !n.class.ends_with("Button")
                && !n.class.ends_with("ImageView")
                && !matches!(
                    label(n),
                    "返回"
                        | "更多"
                        | "Back"
                        | "More"
                        | "搜索"
                        | "Search"
                        | "我的资料卡"
                        | "查看资料卡"
                        | "对方资料卡"
                        | "聊天设置"
                )
        })
        .collect();
    texts.sort_by_key(|n| n.bounds.top);
    let qq = matches!(package, "com.tencent.mobileqq" | "com.tencent.tim");
    let title = texts
        .iter()
        .find(|n| n.bounds.top < root.top + root.height() / 5 && chat_title(n) && !in_list(tree, n))
        .ok_or("读不到会话标题，请在投屏中核对")?;
    if matches!(
        label(title),
        "聊天信息" | "聊天记录" | "聊天详情" | "通讯录" | "朋友圈" | "搜索结果"
    ) {
        return Err("请打开具体的聊天窗口，无法确认当前收件人。".into());
    }
    if package == "com.tencent.mm" && wechat_inbox(label(title)) {
        return Err("当前是微信会话列表，请打开具体的聊天。".into());
    }
    let avatars: Vec<_> = tree
        .nodes
        .iter()
        .filter(visible)
        .filter(|n| avatar(n))
        .collect();
    let mut lines = Vec::new();
    for n in texts.iter().filter(|n| {
        n.bounds.top >= title.bounds.bottom
            && message_label(n)
            && (!qq || (in_list(tree, n) && !n.text.trim().is_empty()))
    }) {
        let left = n.bounds.left - root.left;
        let right = root.right - n.bounds.right;
        let margin = root.width() / 20;
        // A long bubble can span the whole row. Its adjacent avatar is a
        // better indication of the author than the two nearly equal margins.
        let adjacent = avatars.iter().find(|a| {
            (n.bounds.top..n.bounds.bottom).contains(&a.bounds.center().1)
                && (a.bounds.right <= n.bounds.left || a.bounds.left >= n.bounds.right)
        });
        let side = if package == "com.tencent.mm" && n.id == "wechat-outgoing" {
            "me"
        } else if package == "com.tencent.mm" && n.id == "wechat-incoming" {
            "other"
        } else if let Some(a) = adjacent {
            if a.bounds.left >= n.bounds.right {
                "me"
            } else {
                "other"
            }
        } else if left > right + margin {
            "me"
        } else if right > left + margin {
            "other"
        } else {
            "unknown"
        };
        let text = label(n);
        if !text.is_empty() && text.len() <= 8192 {
            lines.push(Line {
                text: text.to_owned(),
                side: side.into(),
            });
        }
    }
    Ok((
        Conversation {
            phone_id: id.into(),
            package: package.into(),
            title: label(title).into(),
            lines,
            focused: input.focused,
            empty: input.text.is_empty(),
        },
        input,
    ))
}

impl Conversation {
    pub fn can_host(&self) -> bool {
        self.empty
            && self
                .lines
                .last()
                .is_some_and(|l| matches!(l.side.as_str(), "me" | "other"))
    }

    // The following turn must still show the previous dispatch, even when the
    // keyboard has cropped away the message that prompted it.
    pub fn expect_reply(mut self, text: &str) -> Self {
        self.lines.push(Line {
            text: text.into(),
            side: "me".into(),
        });
        self
    }
}

/// Require a new incoming bubble anchored in the last confirmed viewport.
/// Scrolling or re-reading an old snapshot must not trigger automatic replies.
pub fn new_incoming(before: &Conversation, after: &Conversation) -> bool {
    if !same_recipient(before, after)
        || !after.empty
        || !after.lines.last().is_some_and(|line| line.side == "other")
    {
        return false;
    }
    if !before.can_host() {
        return false;
    }
    let common = before.lines.len().min(after.lines.len());
    let overlap = (1..=common)
        .rev()
        .find(|&n| before.lines[before.lines.len() - n..] == after.lines[..n]);
    overlap.is_some_and(|n| {
        n < after.lines.len() && after.lines[n..].iter().all(|l| l.side == "other")
    })
}

pub fn same_chat(before: &Conversation, after: &Conversation) -> bool {
    // The keyboard may hide older lines. Require every message still visible
    // in both snapshots to agree, including the latest message and its side.
    let overlap = before.lines.len().min(after.lines.len());
    same_recipient(before, after)
        && overlap > 0
        && before.lines[before.lines.len() - overlap..]
            == after.lines[after.lines.len() - overlap..]
}

/// A new incoming message is a valid update to the same conversation. Writes
/// protect the recipient identity without requiring the message tail to remain
/// byte-for-byte unchanged since the draft was generated.
pub fn same_recipient(before: &Conversation, after: &Conversation) -> bool {
    before.phone_id == after.phone_id
        && before.package == after.package
        && before.title == after.title
}

pub fn send_button(tree: &UiTree, input: &Node) -> R<(i32, i32)> {
    let mut found = None;
    for node in &tree.nodes {
        let id = node.short_id().to_ascii_lowercase();
        let known_send_id = matches!(
            id.as_str(),
            "send" | "send_btn" | "btn_send" | "message_send"
        );

        let send_label = label(node).eq_ignore_ascii_case("send") || label(node) == "发送";
        if node.package != input.package
            || !node.enabled
            || node.bounds.is_empty()
            || !(send_label || known_send_id)
        {
            continue;
        }
        // Some apps put the accessible label inside a clickable container.
        let button = if node.clickable {
            node
        } else if let Some(parent) = node.parent.and_then(|i| tree.nodes.get(i)) {
            parent
        } else {
            continue;
        };
        let b = &button.bounds;
        if !button.enabled
            || !button.clickable
            || button.package != input.package
            || b.is_empty()
            || b.left < input.bounds.right
            || !(input.bounds.top..=input.bounds.bottom).contains(&b.center().1)
        {
            continue;
        }
        if found.is_some() {
            return Err("发送按钮不唯一".into());
        }
        found = Some(b.center());
    }
    found.ok_or_else(|| "未找到发送按钮".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn inbox_counts_are_not_chat_recipients() {
        for title in ["微信", "微信（1 5）", "微信(99+)", "微信 （ 12 ）"] {
            assert!(wechat_inbox(title));
        }
        for title in ["微信团队", "微信支付", "客户群（15）", "坤、"] {
            assert!(!wechat_inbox(title));
        }
    }
    pub(super) fn chat() -> UiTree {
        UiTree::parse(r#"<hierarchy><node package="chat.app" bounds="[0,0][1000,2000]">
        <node package="chat.app" text="王总" bounds="[300,50][600,120]"/>
        <node package="chat.app" text="交期？" bounds="[30,300][300,400]"/>
        <node package="chat.app" class="android.widget.EditText" text="私人草稿" focused="true" bounds="[30,1500][800,1600]"/>
        <node package="chat.app" text="发送" clickable="true" bounds="[810,1500][980,1600]"/>
        </node></hierarchy>"#).unwrap()
    }
    #[test]
    fn ignores_clock_and_rejects_search_fields_and_empty_hosting_baselines() {
        let mut tree = chat();
        let mut clock = tree.nodes[1].clone();
        clock.text = "09:41".into();
        clock.bounds.top = 0;
        tree.nodes.push(clock);
        let mut chat = inspect(&tree, "p").unwrap().0;
        assert_eq!(chat.title, "王总");
        chat.empty = true;
        let mut baseline = chat.clone();
        baseline.lines.clear();
        assert!(!new_incoming(&baseline, &chat));
        baseline = chat.clone();
        baseline.lines[0].side = "unknown".into();
        assert!(!baseline.can_host());
        tree.nodes[1].text = "聊天记录".into();
        assert!(inspect_editor(&tree, "p").is_err());
        tree.nodes[1].text = "王总".into();
        tree.nodes[3].id = "app:id/search_box".into();
        assert!(inspect_editor(&tree, "p").is_err());
    }

    #[test]
    fn hosting_needs_a_new_incoming_turn_after_the_last_confirmed_reply() {
        let mut before = inspect(&chat(), "p").unwrap().0;
        before.empty = true;
        assert!(!new_incoming(&before, &before));
        let mut next = before.clone();
        next.lines.push(Line {
            text: "蓝色".into(),
            side: "other".into(),
        });
        assert!(new_incoming(&before, &next));
        next.empty = false;
        assert!(!new_incoming(&before, &next));
        next.empty = true;
        next.title.push('乙');
        assert!(!new_incoming(&before, &next));
        next.title = before.title.clone();
        for side in ["unknown", "me"] {
            let mut interrupted = next.clone();
            interrupted.lines.insert(
                before.lines.len(),
                Line {
                    text: "中途插入".into(),
                    side: side.into(),
                },
            );
            assert!(!new_incoming(&before, &interrupted));
        }
        let dispatched = next.clone().expect_reply("请问尺寸呢？");
        assert!(!new_incoming(&dispatched, &next));
        let mut cropped = dispatched.clone();
        cropped.lines = cropped.lines.split_off(next.lines.len());
        assert!(!new_incoming(&dispatched, &cropped));
        cropped.lines.push(Line {
            text: "大号".into(),
            side: "other".into(),
        });
        assert!(new_incoming(&dispatched, &cropped));
        cropped.lines.remove(0);
        assert!(!new_incoming(&dispatched, &cropped));
    }
    #[test]
    fn qq_uses_bubbles_and_avatar_positions_not_profile_labels_or_presence() {
        let tree = UiTree::parse(&r#"<hierarchy><node package="qq" bounds="[0,0][1260,2590]">
          <node package="qq" text="6" bounds="[40,152][110,206]"/>
          <node package="qq" text="客户" bounds="[241,154][541,222]"/>
          <node package="qq" text="在线" bounds="[241,228][385,266]"/>
          <node package="qq" class="androidx.recyclerview.widget.RecyclerView" bounds="[0,287][1260,1625]">
            <node package="qq" text="下午2:15" bounds="[482,294][778,370]"/>
            <node package="qq" content-desc="客户的资料卡" bounds="[37,600][163,726]"/>
            <node package="qq" text="请看这份报价" bounds="[163,575][1083,768]"/>
            <node package="qq" text="我来确认" bounds="[177,768][1097,1150]"/>
            <node package="qq" content-desc="我的资料卡" bounds="[1097,793][1223,919]"/>
          </node>
          <node package="qq" class="android.widget.EditText" bounds="[182,1644][959,1776]"/>
        </node></hierarchy>"#.replace("qq", "com.tencent.mobileqq")).unwrap();
        let (s, _) = inspect(&tree, "a").unwrap();
        assert_eq!(s.title, "客户");
        assert_eq!(s.lines.len(), 2);
        assert_eq!(s.lines[0].side, "other");
        assert_eq!(s.lines[1].side, "me");
        assert_eq!(s.lines[1].text, "我来确认");
    }

    #[test]
    fn keyboard_changes_may_crop_history_but_never_change_recipient_or_tail() {
        let mut tree = chat();
        let mut full = inspect(&tree, "a").unwrap().0;
        full.lines.insert(
            0,
            Line {
                text: "旧消息".into(),
                side: "me".into(),
            },
        );
        tree.nodes[3].focused = false;
        let cropped = inspect(&tree, "a").unwrap().0;
        assert!(same_chat(&full, &cropped));
        assert!(!same_chat(&full, &inspect(&tree, "b").unwrap().0));
        tree.nodes[2].text = "新消息".into();
        let updated = inspect(&tree, "a").unwrap().0;
        assert!(!same_chat(&full, &updated));
        assert!(same_recipient(&full, &updated));
        full.lines[0].text = "不同的历史".into();
        let mut other = inspect(&chat(), "a").unwrap().0;
        other.lines.insert(
            0,
            Line {
                text: "旧消息".into(),
                side: "me".into(),
            },
        );
        assert!(!same_chat(&full, &other));
    }
    #[test]
    fn ignores_profile_controls_and_accepts_a_nested_send_label() {
        let tree = UiTree::parse(
            r#"<hierarchy><node package="chat.app" bounds="[0,0][1000,2000]">
        <node package="chat.app" text="王总" bounds="[300,50][600,120]"/>
        <node package="chat.app" text="交期？" bounds="[30,300][300,400]"/>
        <node package="chat.app" content-desc="我的资料卡" bounds="[800,500][900,600]"/>
        <node package="chat.app" class="android.widget.EditText" bounds="[30,1300][800,1600]"/>
        <node package="chat.app" clickable="true" bounds="[810,1500][980,1600]">
        <node package="chat.app" text="Send" bounds="[830,1520][960,1580]"/>
        </node></node></hierarchy>"#,
        )
        .unwrap();
        let (s, i) = inspect(&tree, "a").unwrap();
        assert_eq!(s.lines.len(), 1);
        assert_eq!(send_button(&tree, i).unwrap(), (895, 1550));
    }

    #[test]
    fn accepts_send_button_resource_ids_when_the_app_hides_the_label() {
        let tree = UiTree::parse(
            r#"<hierarchy><node package="chat.app" bounds="[0,0][1000,2000]">
        <node package="chat.app" text="王总" bounds="[300,50][600,120]"/>
        <node package="chat.app" text="交期？" bounds="[30,300][300,400]"/>
        <node package="chat.app" class="android.widget.EditText" bounds="[30,1500][800,1600]"/>
        <node package="chat.app" resource-id="chat.app:id/send_btn" class="android.widget.ImageButton"
          clickable="true" bounds="[810,1500][980,1600]"/>
        </node></hierarchy>"#,
        )
        .unwrap();
        let (_, input) = inspect(&tree, "a").unwrap();
        assert_eq!(send_button(&tree, input).unwrap(), (895, 1550));
    }
    #[test]
    fn keyboard_can_hide_messages_but_the_editor_and_action_are_still_identifiable() {
        let mut tree = chat();
        let before = inspect(&tree, "a").unwrap().0;
        tree.nodes[2].text.clear();
        assert!(inspect(&tree, "a").is_err());
        let (after, field) = inspect_editor(&tree, "a").unwrap();
        assert!(same_recipient(&before, &after));
        assert_eq!(send_button(&tree, field).unwrap(), (895, 1550));
        tree.nodes[4].id = "app:id/resend".into();
        tree.nodes[4].text.clear();
        assert!(send_button(&tree, &tree.nodes[3]).is_err());
    }

    #[test]
    fn restricts_to_conversation_and_unique_action() {
        let mut tree = chat();
        let (s, i) = inspect(&tree, "a").unwrap();
        assert_eq!(s.lines.len(), 1);
        assert_eq!(s.lines[0].text, "交期？");
        assert!(!s.empty);
        assert_eq!(send_button(&tree, i).unwrap(), (895, 1550));
        tree.nodes.push(tree.nodes[4].clone());
        assert!(send_button(&tree, &tree.nodes[3]).is_err());
        tree.nodes[1].text = "李总".into();
        assert!(!same_chat(&s, &inspect(&tree, "a").unwrap().0));
        tree.nodes[3].password = true;
        assert!(inspect(&tree, "a").is_err());
    }
}
