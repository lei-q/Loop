//! Android navigation and draft placement. Only the desktop host can dispatch a send.
use super::{Conversation, R, inspect_editor, same_recipient, send_button};
use loop_device::{
    device::{Action, Device},
    reader::{self, RecentOpen},
    scrcpy::{Session, SessionManager},
    uitree::{Node, UiTree},
};
use tokio::time::{Duration, sleep};

#[cfg(any(windows, target_os = "macos"))]
fn wechat_needs_ocr(tree: &UiTree) -> bool {
    // Some builds leave only a full-screen container in the accessibility tree.
    // Don't use OCR over a different app, a password field or a readable list.
    tree.package().is_none_or(|p| p == "com.tencent.mm")
        && !tree.nodes.iter().any(|n| {
            n.password || !n.bounds.is_empty() && (n.has_label() || n.class.ends_with("EditText"))
        })
}

pub async fn screen(dev: &Device) -> R<UiTree> {
    let (tree, activity) = tokio::join!(dev.ui_dump_full(), dev.foreground());
    let tree = tree.map_err(|e| {
        log::debug!("business screen read: {e:#}");
        if e.to_string().contains("SMA") {
            "手机正在执行任务，结束后会自动同步".to_owned()
        } else {
            "暂时读不到手机画面，请检查连接。Loop 会自动重试".to_owned()
        }
    })?;
    let activity = activity.map_err(|e| e.to_string())?.unwrap_or_default();
    #[cfg(any(windows, target_os = "macos"))]
    if activity.starts_with("com.tencent.mm/") && wechat_needs_ocr(&tree) {
        return super::wechat::read(dev, &activity).await;
    }
    if tree.package().is_none() || tree.package() != activity.split('/').next() {
        return Err("前台应用已变化，正在等待自动同步".into());
    }
    Ok(tree)
}

fn node_label(node: &loop_device::uitree::Node) -> &str {
    if node.text.trim().is_empty() {
        node.desc.trim()
    } else {
        node.text.trim()
    }
}

fn is_qq(expected: &Conversation) -> bool {
    matches!(
        expected.package.as_str(),
        "com.tencent.mobileqq" | "com.tencent.tim"
    )
}

fn target_on_screen(
    tree: &UiTree,
    expected: &Conversation,
    searching: bool,
) -> R<Option<(i32, i32)>> {
    let root = tree.root_bounds();
    let mut positions = Vec::new();
    let cutoff = searching
        .then(|| {
            tree.nodes
                .iter()
                .filter(|n| {
                    n.package == expected.package
                        && !n.bounds.is_empty()
                        && matches!(
                            node_label(n),
                            "搜索综合结果（人/群/频道等更多内容）"
                                | "更多搜索结果"
                                | "聊天记录"
                                | "文件"
                        )
                })
                .map(|n| n.bounds.top)
                .min()
        })
        .flatten();
    for node in &tree.nodes {
        if node.package != expected.package
            || !node.enabled
            || node.bounds.is_empty()
            || node.bounds.top < root.top + root.height() / 10
        {
            continue;
        }
        if node.class.ends_with("EditText") || cutoff.is_some_and(|y| node.bounds.bottom > y) {
            continue;
        }
        let matches = if is_qq(expected) {
            if searching {
                node.short_id() == "title"
                    && node.text.trim() == expected.title
                    && node.bounds.left > root.left + root.width() / 10
            } else {
                node.short_id() == "aua"
                    && node.desc.split(',').next().map(str::trim) == Some(expected.title.as_str())
            }
        } else {
            node_label(node) == expected.title
        };
        if matches {
            positions.push(node.bounds.center());
        }
    }
    if !is_qq(expected) {
        positions.dedup();
    }
    match positions.as_slice() {
        [] => Ok(None),
        [pos] => Ok(Some(*pos)),
        _ => Err("找到多个同名会话，已停止自动选择。".into()),
    }
}

pub async fn open_visible_conversation(
    dev: &Device,
    mirrors: &std::sync::Arc<SessionManager>,
    expected: &Conversation,
    check: impl Fn() -> R<()>,
) -> R<Conversation> {
    let act = |action: Action| async move {
        dev.act_awake(&action)
            .await
            .map(|_| ())
            .map_err(|e| e.to_string())
    };
    check()?;
    act(Action::Key { code: 224 }).await?;
    let prefix = format!("{}/", expected.package);
    if !dev
        .foreground()
        .await
        .ok()
        .flatten()
        .is_some_and(|a| a.starts_with(&prefix))
    {
        check()?;
        act(Action::Launch {
            package: expected.package.clone(),
        })
        .await?;
        sleep(Duration::from_millis(250)).await;
    }
    let qq = is_qq(expected);
    let mut searching = false;
    let mut typed = false;
    let mut selected = false;
    let mut previous_tap = None;
    let mut mismatch = false;
    let mut use_search = false;
    for attempt in 0..16 {
        let prior = previous_tap.take();
        if attempt > 0 && prior.is_none() {
            sleep(Duration::from_millis(180)).await;
        }
        check()?;
        let tree = match snapshot(dev).await {
            Ok(tree) => tree,
            Err(e) if expected.package == "com.tencent.mm" && e.contains("打开聊天会话") => {
                return Err(
                    "微信未提供可识别的列表，请接管手机打开该会话，Loop 会自动核对。".into(),
                );
            }
            Err(_) => continue,
        };
        if tree.package() != Some(expected.package.as_str()) {
            continue;
        }
        check()?;
        let wrong_chat = match inspect_editor(&tree, &expected.phone_id) {
            Ok((current, _)) if same_recipient(&current, expected) => return Ok(current),
            Ok(_) => true,
            Err(_) => false,
        };
        let activity = dev.foreground().await.ok().flatten().unwrap_or_default();
        if !activity.starts_with(&prefix) {
            continue;
        }
        check()?;
        if wrong_chat {
            if selected || searching {
                // A transition can still expose the prior chat for one frame.
                // Observe only. Never click or type in the unexpected chat.
                if qq && !mismatch {
                    mismatch = true;
                    continue;
                }
                return Err("进入的会话与所选对象不一致，已停止操作。".into());
            }
            act(Action::Back).await?;
            continue;
        }
        if selected {
            continue;
        }
        mismatch = false;
        // Back may only dismiss the keyboard or return to an old results page.
        // Never type unless a newly opened search surface is positively identified.
        let qq_search = qq && activity.ends_with("UniteSearchActivity");
        if !searching && (qq_search || qq && activity.ends_with("ChatActivity")) {
            act(Action::Back).await?;
            continue;
        }
        if qq && !searching && !activity.ends_with("SplashActivity") {
            continue;
        }
        let root = tree.root_bounds();
        if qq
            && tree.nodes.iter().any(|n| {
                n.password
                    || n.short_id() == "input"
                    || n.class.ends_with("EditText")
                        && n.bounds.center().1 >= root.top + root.height() / 3
            })
        {
            continue;
        }
        let top_field = tree.nodes.iter().find(|n| {
            n.package == expected.package
                && n.enabled
                && n.class.ends_with("EditText")
                && !n.bounds.is_empty()
                && n.bounds.center().1 < root.top + root.height() / 3
        });
        if searching && !typed {
            // A cold mirror start can take seconds. Re-read the search field
            // after it finishes rather than pasting into an outdated screen.
            let Some(session) = mirrors.get(&dev.serial) else {
                mirrors
                    .ensure(&dev.serial)
                    .await
                    .map_err(|e| e.to_string())?;
                continue;
            };
            if qq {
                if !qq_search || !tree.nodes.iter().any(|n| node_label(n) == "搜索指定内容") {
                    continue;
                }
                // QQ can hide the custom field. If exposed, respect its contents and focus.
                if let Some(field) = top_field {
                    if !field.focused {
                        continue;
                    }
                    if !matches!(field.text.trim(), "" | "搜索" | "Search") {
                        return Err("搜索框中已有文字，已停止输入。".into());
                    }
                }
            } else {
                let Some(field) = top_field else { continue };
                if !field.focused {
                    let (x, y) = field.bounds.center();
                    act(Action::Tap { x, y }).await?;
                    continue;
                }
                if field.text == expected.title {
                    typed = true;
                    continue;
                }
                if !field.text.is_empty() && !matches!(field.text.as_str(), "搜索" | "Search") {
                    return Err("搜索框中已有文字，已停止输入。".into());
                }
            }
            check()?;
            session
                .paste_text(&expected.title)
                .await
                .map_err(|e| format!("搜索输入未确认：{e}"))?;
            typed = true;
            continue;
        }
        if typed && qq && !qq_search {
            continue;
        }
        if let Some((x, y)) = target_on_screen(&tree, expected, typed)? {
            if qq && !typed {
                if !use_search {
                    match reader::open_qq_recent(
                        &dev.serial,
                        &expected.package,
                        &expected.title,
                        &check,
                    )
                    .await
                    .map_err(|e| e.to_string())?
                    {
                        RecentOpen::Opened => {
                            selected = true;
                            continue;
                        }
                        RecentOpen::Stale => continue,
                        RecentOpen::Ambiguous => {
                            return Err("找到多个同名会话，已停止自动选择。".into());
                        }
                        RecentOpen::Unavailable => use_search = true,
                    }
                }
            } else {
                if qq && prior != Some((true, x, y)) {
                    previous_tap = Some((true, x, y));
                    continue;
                }
                act(Action::Tap { x, y }).await?;
                selected = true;
                continue;
            }
        }
        if !searching {
            let search = tree
                .nodes
                .iter()
                .find(|n| {
                    n.package == expected.package
                        && n.enabled
                        && !n.bounds.is_empty()
                        && n.bounds.center().1 < root.top + root.height() / 3
                        && (!qq || n.clickable && n.bounds.width() > root.width() / 2)
                        && matches!(node_label(n), "搜索" | "Search")
                })
                .or(if qq { None } else { top_field });
            if let Some(search) = search {
                let (x, y) = search.bounds.center();
                if qq && prior != Some((false, x, y)) {
                    previous_tap = Some((false, x, y));
                    continue;
                }
                act(Action::Tap { x, y }).await?;
                searching = true;
            }
        }
    }
    Err(format!("没有找到「{}」的聊天窗口。", expected.title))
}

async fn snapshot(dev: &Device) -> R<UiTree> {
    tokio::time::timeout(Duration::from_secs(6), screen(dev))
        .await
        .map_err(|_| "读取手机画面超时".to_string())?
}

fn editor<'a>(tree: &'a UiTree, expected: &Conversation) -> R<&'a Node> {
    let (current, input) = inspect_editor(tree, &expected.phone_id)?;
    if !same_recipient(&current, expected) {
        return Err("手机上的聊天对象已变化，未发送。请重新选择会话。".into());
    }
    Ok(input)
}

#[derive(Debug, PartialEq)]
pub enum Prepared {
    Placed,
    Send(i32, i32),
    Conflict(String),
}

// Keep the old phone draft off the frontend and out of the model. A change
// in either text or recipient invalidates a replacement confirmation.
fn revision(chat: &Conversation, old: &str, new: &str, send: bool) -> String {
    use std::hash::{DefaultHasher, Hash, Hasher};
    let mut h = DefaultHasher::new();
    (&chat.phone_id, &chat.package, &chat.title, old, new, send).hash(&mut h);
    format!("{:016x}", h.finish())
}

fn fully_selected(ime: &str, package: &str, text: &str) -> bool {
    let length = text.encode_utf16().count();
    let mut owner = None;
    for line in ime.lines() {
        let mut parts = line.split_whitespace();
        let Some(first) = parts.next() else { continue };
        if let Some(name) = first.strip_prefix("packageName=") {
            owner = Some(name);
        }
        if first.starts_with("mCursorSelStart=") {
            return owner == Some(package)
                && length > 0
                && first == "mCursorSelStart=0"
                && parts
                    .next()
                    .and_then(|s| s.strip_prefix("mCursorSelEnd="))
                    .and_then(|n| n.parse::<usize>().ok())
                    == Some(length);
        }
    }
    false
}

async fn select_qq_draft(
    dev: &Device,
    session: &Session,
    expected: &Conversation,
    field: &Node,
    check: &impl Fn() -> R<()>,
) -> R<()> {
    check()?;
    session.select_all().await.map_err(|_| "无法选择 QQ 草稿")?;
    sleep(Duration::from_millis(250)).await;
    let tree = snapshot(dev).await?;
    let current = editor(&tree, expected)?;
    if !current.focused || current.text != field.text || current.id != field.id {
        return Err("QQ 输入框已变化，未替换。".into());
    }
    let ime = loop_device::adb::run_serial(
        &dev.serial,
        &[
            "shell",
            "dumpsys input_method | grep -E 'packageName=|mCursorSelStart='",
        ],
    )
    .await
    .unwrap_or_default();
    check()?;
    if !fully_selected(&ime, &expected.package, &field.text) {
        return Err("未确认 QQ 已全选旧稿，没有写入。请在投屏中检查草稿。".into());
    }
    Ok(())
}

async fn select_wechat_draft(
    dev: &Device,
    expected: &Conversation,
    field: &Node,
    check: &impl Fn() -> R<()>,
) -> R<()> {
    let bounds = field.bounds;
    let start = bounds.height().min(bounds.width() / 6) / 2;
    check()?;
    dev.act(&Action::LongPress {
        x: bounds.left + start,
        y: bounds.top + start,
        ms: Some(620),
    })
    .await
    .map_err(|_| "无法选择手机草稿")?;
    for attempt in 0..2 {
        sleep(Duration::from_millis(350)).await;
        let tree = snapshot(dev).await?;
        let now = editor(&tree, expected)?;
        check()?;
        if now.bounds != bounds || !now.focused {
            break;
        }
        if now.selected {
            return Ok(());
        }
        if attempt == 0
            && let Some(select) = tree
                .nodes
                .iter()
                .find(|n| n.class == "Button" && n.text == "全选" && n.bounds.bottom <= bounds.top)
        {
            let (x, y) = select.bounds.center();
            dev.act(&Action::Tap { x, y })
                .await
                .map_err(|_| "无法全选手机草稿")?;
        } else {
            break;
        }
    }
    Err("无法确认已选中完整的手机草稿，未替换。请在投屏中检查。".into())
}

fn validate_turn(
    expected: &Conversation,
    current: &Conversation,
    managed: bool,
    before_paste: bool,
) -> R<()> {
    if managed {
        if !super::same_chat(expected, current) || before_paste && !current.empty {
            return Err("托管已停止，最新消息或输入框有变化，请核对手机。".into());
        }
    } else if !super::same_chat(expected, current)
        && !(expected.lines.is_empty()
            && current.lines.is_empty()
            && same_recipient(expected, current))
    {
        return Err("最新消息已变化或不可见，未发送。请同步会话后核对草稿。".into());
    }
    Ok(())
}

// Only a read may be retried after dispatching a paste. A lost clipboard
// acknowledgement does not imply the app rejected the input.
pub async fn prepare_reply(
    dev: &Device,
    session: &Session,
    expected: &Conversation,
    text: &str,
    send: bool,
    replace: Option<&str>,
    managed: bool,
    check: impl Fn() -> R<()>,
) -> R<Prepared> {
    let validated = |tree: &UiTree, before_paste: bool| -> R<()> {
        if managed || send {
            let (current, _) = inspect_editor(tree, &expected.phone_id)?;
            validate_turn(expected, &current, managed, before_paste)?;
        }
        Ok(())
    };
    let mut ready = false;
    let mut tapped_field = false;
    for attempt in 0..4 {
        if attempt > 0 {
            sleep(Duration::from_millis(300)).await;
        }
        check()?;
        let tree = match snapshot(dev).await {
            Ok(tree) => tree,
            Err(_) if attempt < 3 => continue,
            Err(e) => return Err(format!("未写入 · {e}")),
        };
        let field = editor(&tree, expected)?;
        validated(&tree, true)?;
        let different = !field.text.is_empty() && field.text != text;
        if different {
            if !(is_qq(expected) && field.short_id() == "input"
                || field.id == "wechat-visual-editor" && expected.package == "com.tencent.mm")
            {
                return Err("手机里已有不同的草稿，已保留原文。请先在手机上处理这段文字。".into());
            }
            let token = revision(expected, &field.text, text, send);
            if replace != Some(token.as_str()) {
                return Ok(Prepared::Conflict(token));
            }
        } else if replace.is_some() && field.text.is_empty() {
            return Err("手机草稿已变化，请重新核对后发送。".into());
        }
        check()?;
        if !field.focused {
            if !tapped_field {
                tapped_field = true;
                let (x, y) = field.bounds.center();
                dev.act(&Action::Tap { x, y })
                    .await
                    .map_err(|e| format!("无法聚焦输入框：{e}"))?;
            }
            continue;
        }
        if different {
            if is_qq(expected) {
                select_qq_draft(dev, session, expected, field, &check).await?;
            } else {
                select_wechat_draft(dev, expected, field, &check).await?;
            }
            check()?;
        }
        if field.text.is_empty() || different {
            if !different && send_button(&tree, field).is_ok() {
                return Err("手机输入框已有内容但无法读取，已停止写入。".into());
            }
            if let Err(e) = tokio::time::timeout(Duration::from_secs(5), session.paste_text(text))
                .await
                .map_err(|_| "等待输入超时".to_owned())
                .and_then(|result| result.map_err(|e| e.to_string()))
            {
                log::warn!("business paste acknowledgement unavailable: {e}");
            }
        }
        ready = true;
        break;
    }
    if !ready {
        return Err("未能聚焦手机输入框，草稿已保留。".into());
    }
    let mut reason = "手机输入框未显示回复，未发送。".to_owned();
    for delay in [180, 300, 500, 750] {
        sleep(Duration::from_millis(delay)).await;
        check()?;
        let tree = match snapshot(dev).await {
            Ok(tree) => tree,
            Err(e) => {
                reason = format!("无法校验输入，未发送 · {e}");
                continue;
            }
        };
        let field = editor(&tree, expected)?;
        validated(&tree, false)?;
        if field.text.is_empty() {
            continue;
        }
        if field.text != text {
            reason = "无法确认手机正文与草稿完全一致，已停止发送。请核对投屏。".into();
            continue;
        }
        if !send {
            return Ok(Prepared::Placed);
        }
        match send_button(&tree, field) {
            Ok((x, y)) => return Ok(Prepared::Send(x, y)),
            Err(e) => reason = format!("正文已写入，未点击发送 · {e}"),
        }
    }
    Err(reason)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::business::inspect;

    #[cfg(any(windows, target_os = "macos"))]
    #[test]
    fn wechat_container_without_accessible_text_needs_visual_read() {
        let mut tree = UiTree::parse(
            r#"<hierarchy><node package="com.tencent.mm" bounds="[0,0][1080,2200]"/></hierarchy>"#,
        )
        .unwrap();
        assert!(wechat_needs_ocr(&tree));
        tree.nodes[0].password = true;
        assert!(!wechat_needs_ocr(&tree));
        tree.nodes[0].password = false;
        tree.nodes[0].text = "微信（2）".into();
        assert!(!wechat_needs_ocr(&tree));
    }

    #[test]
    fn manual_and_managed_send_recheck_the_latest_turn() {
        let mut expected = inspect(&super::super::tests::chat(), "p").unwrap().0;
        expected.empty = true;
        let mut empty = expected.clone();
        empty.lines.clear();
        assert!(!empty.can_host());
        assert!(validate_turn(&empty, &empty, false, true).is_ok());
        assert!(validate_turn(&empty, &expected, false, true).is_err());
        let changed = expected.clone().expect_reply("已处理");
        for managed in [true, false] {
            for before in [true, false] {
                assert!(validate_turn(&expected, &expected, managed, before).is_ok());
                assert!(validate_turn(&expected, &changed, managed, before).is_err());
                assert!(validate_turn(&expected, &empty, managed, before).is_err());
            }
        }
    }

    #[test]
    fn qq_selection_requires_the_foreground_editor_and_all_utf16_units() {
        let ime =
            "packageName=qq autofillId=1\n mCursorSelStart=0 mCursorSelEnd=3 mCursorCandStart=-1";
        assert!(fully_selected(ime, "qq", "好😊"));
        assert!(!fully_selected(ime, "qq", "好😊啊"));
        assert!(!fully_selected(ime, "other", "好😊"));
        assert!(!fully_selected(
            &ime.replace("Start=0", "Start=1"),
            "qq",
            "好😊"
        ));
    }

    #[test]
    fn replacement_is_bound_to_both_drafts_recipient_and_action() {
        let mut c = Conversation {
            phone_id: "A".into(),
            package: "com.tencent.mm".into(),
            title: "联系人".into(),
            lines: vec![],
            focused: true,
            empty: false,
        };
        let token = revision(&c, "旧", "新", true);
        assert_ne!(token, revision(&c, "改过", "新", true));
        assert_ne!(token, revision(&c, "旧", "新稿", true));
        assert_ne!(token, revision(&c, "旧", "新", false));
        c.title = "其他联系人".into();
        assert_ne!(token, revision(&c, "旧", "新", true));
    }

    #[test]
    fn qq_navigation_requires_a_unique_contact_and_ignores_message_matches() {
        let target = Conversation {
            phone_id: "p".into(),
            package: "com.tencent.mobileqq".into(),
            title: "客户".into(),
            lines: vec![],
            focused: false,
            empty: true,
        };
        let mut tree=UiTree::parse(r#"<hierarchy><node package="com.tencent.mobileqq" bounds="[0,0][1260,2720]">
          <node package="com.tencent.mobileqq" text="客户" bounds="[230,601][740,653]"/>
          <node package="com.tencent.mobileqq" resource-id="com.tencent.mobileqq:id/aua" content-desc="客户, 昨天" bounds="[0,704][1260,930]"/>
          <node package="com.tencent.mobileqq" resource-id="com.tencent.mobileqq:id/title" text="客户" bounds="[214,505][792,578]"/>
          <node package="com.tencent.mobileqq" text="聊天记录" bounds="[47,698][1059,757]"/>
          <node package="com.tencent.mobileqq" resource-id="com.tencent.mobileqq:id/title" text="客户" bounds="[214,800][792,850]"/>
        </node></hierarchy>"#).unwrap();
        assert_eq!(
            target_on_screen(&tree, &target, false).unwrap(),
            Some((630, 817))
        );
        assert_eq!(
            target_on_screen(&tree, &target, true).unwrap(),
            Some((503, 541))
        );
        tree.nodes[4].text = "联系人".into();
        assert!(target_on_screen(&tree, &target, true).is_err());
        tree.nodes[2].desc = "客户经理, 昨天".into();
        assert_eq!(target_on_screen(&tree, &target, false).unwrap(), None);
    }

    #[tokio::test]
    #[ignore = "opens one explicitly authorized visible QQ conversation, may mark it read"]
    async fn phone_open_qq_recent_only() {
        let serial = std::env::var("LOOP_TEST_SERIAL").unwrap();
        let expected = Conversation {
            phone_id: "test".into(),
            package: "com.tencent.mobileqq".into(),
            title: std::env::var("LOOP_TEST_TITLE").unwrap(),
            lines: vec![],
            focused: false,
            empty: true,
        };
        let dev = Device::new(&serial, SessionManager::new("no-mirror-server".into()));
        let inbox = snapshot(&dev).await.unwrap();
        assert!(
            target_on_screen(&inbox, &expected, false)
                .unwrap()
                .is_some()
        );
        assert!(!inbox.nodes.iter().any(|n| n.class.ends_with("EditText")));
        let start = std::time::Instant::now();
        let result =
            reader::open_qq_recent(&serial, &expected.package, &expected.title, || Ok(())).await;
        assert_eq!(result.unwrap(), RecentOpen::Opened);
        for _ in 0..10 {
            sleep(Duration::from_millis(180)).await;
            if let Ok(tree) = snapshot(&dev).await
                && let Ok((current, _)) = inspect_editor(&tree, &expected.phone_id)
            {
                reader::stop(&serial).await;
                assert!(same_recipient(&current, &expected));
                eprintln!("QQ target verified after {:?}", start.elapsed());
                return;
            }
        }
        panic!("No QQ chat to verify");
    }

    #[tokio::test]
    #[ignore = "requires an explicitly selected, connected Android chat with an empty editor"]
    async fn phone_prepare_without_sending() {
        let serial = std::env::var("LOOP_TEST_SERIAL").unwrap();
        let title = std::env::var("LOOP_TEST_TITLE").unwrap();
        let mgr = loop_device::scrcpy::SessionManager::new(
            std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                .join("../../src-tauri/resources/scrcpy-server"),
        );
        let dev = Device::new(&serial, mgr.clone());
        dev.act(&Action::Key { code: 224 }).await.unwrap();
        sleep(Duration::from_millis(600)).await;
        let session = mgr.ensure(&serial).await.unwrap();
        if let Ok(pkg) = std::env::var("LOOP_TEST_OPEN_PACKAGE") {
            let target = Conversation {
                phone_id: "test".into(),
                package: pkg,
                title: title.clone(),
                lines: vec![],
                focused: false,
                empty: true,
            };
            open_visible_conversation(&dev, &mgr, &target, || Ok(()))
                .await
                .unwrap();
        }
        let tree = snapshot(&dev).await.unwrap();
        let (chat, input) = inspect(&tree, "test").unwrap();
        assert!(
            chat.title == title && input.text.is_empty(),
            "test chat not ready"
        );
        let text = "LOOP输入检查";
        let result = prepare_reply(&dev, &session, &chat, text, true, None, false, || Ok(())).await;
        let tree = snapshot(&dev).await.unwrap();
        let field = editor(&tree, &chat).unwrap();
        let exact = field.text == text;
        let button = send_button(&tree, field);
        eprintln!(
            "editor focused={} exact={} action={button:?} result={result:?}",
            field.focused, exact
        );
        if exact && field.focused {
            for _ in text.chars() {
                session.key(None, 67).await.unwrap();
            }
            sleep(Duration::from_millis(500)).await;
            assert!(
                editor(&snapshot(&dev).await.unwrap(), &chat)
                    .unwrap()
                    .text
                    .is_empty()
            );
        }
        assert!(exact);
        let (x, y) = button.unwrap();
        assert_eq!(result.unwrap(), Prepared::Send(x, y));
    }
}
