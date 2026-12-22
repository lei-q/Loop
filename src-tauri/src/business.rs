//! Desktop only. Read the visible conversation, never the app's private storage.
use crate::{commands::AppState, takeover::Client};
use loop_core::business::{Conversation, inspect, same_recipient, send_button};
use loop_device::{
    device::{Action, Device},
    uitree::UiTree,
};
use tauri::State;
type R<T> = Result<T, String>;
fn device(state: &AppState, id: &str) -> R<Device> {
    if !loop_core::spaces::available(&state.engine.store, "business", "conversation")
        .map_err(|e| e.to_string())?
    {
        return Err("商务空间未启用".into());
    }
    let p = loop_core::view::phones(&state.engine.store)
        .map_err(|e| e.to_string())?
        .into_iter()
        .find(|p| p.id == id)
        .ok_or("没有这部手机")?;
    if p.cloud.is_some() || p.serial.is_empty() {
        return Err("请直接接管云手机操作，读屏需要 USB 或无线 ADB 连接".into());
    }
    Ok(Device::new(p.serial, state.mgr.clone()))
}
// A confirmed reply can borrow a free phone. Never steal a phone or release
// an existing desktop takeover, even on cancellation or errors.
struct WriteAccess<'a> {
    state: &'a AppState,
    id: &'a str,
    holder: crate::takeover::Holder,
}
impl<'a> WriteAccess<'a> {
    fn acquire(state: &'a AppState, id: &'a str) -> R<Self> {
        let engine = &state.engine;
        if let Some(holder) = engine.holders.holder(id) {
            if holder.client != Client::desktop() {
                return Err(format!(
                    "{}正在接管这部手机，请等对方交还后再发送",
                    holder.client.name
                ));
            }
            return Ok(Self { state, id, holder });
        }
        let client = Client {
            id: "business-write".into(),
            name: "商务回复".into(),
        };
        crate::takeover::set(engine, id, &client, true, false)?;
        let holder = engine
            .holders
            .holder(id)
            .filter(|h| h.client == client)
            .ok_or("手机已被其他设备接管")?;
        Ok(Self { state, id, holder })
    }
    fn check(&self) -> R<()> {
        if self.state.engine.holders.holder(self.id).as_ref() != Some(&self.holder) {
            return Err("手机接管状态发生变化，已停止操作，请核对投屏".into());
        }
        Ok(())
    }
}
impl Drop for WriteAccess<'_> {
    fn drop(&mut self) {
        if self.holder.client != Client::desktop() {
            let _ =
                crate::takeover::end_temporary(&self.state.engine, self.id, &self.holder.client);
        }
    }
}

async fn screen(dev: &Device) -> R<UiTree> {
    let tree = dev.ui_dump_full().await.map_err(|e| {
        log::debug!("business screen read: {e:#}");
        if e.to_string().contains("SMA") {
            "手机正在执行任务，结束后会自动同步".to_owned()
        } else {
            "暂时读不到手机画面，请检查连接。Loop 会自动重试".to_owned()
        }
    })?;
    if tree.package().is_none()
        || tree.package()
            != dev
                .foreground()
                .await
                .map_err(|e| e.to_string())?
                .as_deref()
                .and_then(|activity| activity.split('/').next())
    {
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

fn opened_conversation(tree: &UiTree, expected: &Conversation) -> bool {
    if tree.package().as_deref() != Some(expected.package.as_str()) {
        return false;
    }
    if let Ok((current, _)) = inspect(tree, &expected.phone_id)
        && current.title == expected.title
    {
        return true;
    }
    if !matches!(
        expected.package.as_str(),
        "com.tencent.mobileqq" | "com.tencent.tim"
    ) {
        return false;
    }
    let root = tree.root_bounds();
    let title = tree.nodes.iter().any(|node| {
        node.package == expected.package
            && node_label(node) == expected.title
            && node.bounds.top < root.top + root.height() / 5
    });
    let input = tree.nodes.iter().any(|node| {
        node.package == expected.package
            && node.enabled
            && node.class.ends_with("EditText")
            && node.bounds.bottom > root.top + root.height() * 3 / 4
    });
    title && input
}

async fn open_visible_conversation(dev: &Device, expected: &Conversation) -> R<()> {
    // Business space owns the live phone surface. Wake it before launching the
    // target app so conversation switching does not depend on a manual tap.
    let _ = dev.act(&Action::Key { code: 224 }).await;
    let foreground = dev.foreground().await.ok().flatten().unwrap_or_default();
    if !foreground.starts_with(&format!("{}/", expected.package)) {
        dev.act(&Action::Launch {
            package: expected.package.clone(),
        })
        .await
        .map_err(|e| format!("无法打开{}：{e}", expected.package))?;
    }

    // QQ and TIM render the search page in a custom view. On this phone their
    // accessibility dump can remain attached to SplashActivity even while the
    // real list is visible, so a tree-only flow never reaches the conversation.
    // Use the app's stable search and first-result positions after an exact
    // query, then require the chat activity to be foreground before returning.
    if matches!(
        expected.package.as_str(),
        "com.tencent.mobileqq" | "com.tencent.tim"
    ) {
        let info = dev.info().await.unwrap_or_default();
        let width = if info.width > 0 { info.width } else { 1260 };
        let height = if info.height > 0 { info.height } else { 2590 };
        let activity = dev.foreground().await.ok().flatten().unwrap_or_default();
        if activity.contains("ChatActivity") || activity.contains("UniteSearchActivity") {
            let _ = dev.act(&Action::Back).await;
            tokio::time::sleep(std::time::Duration::from_millis(450)).await;
        }
        dev.act(&Action::Tap {
            x: (width / 2) as i32,
            y: (height * 15 / 100) as i32,
        })
        .await
        .map_err(|e| format!("无法打开{}的搜索框：{e}", expected.package))?;
        tokio::time::sleep(std::time::Duration::from_millis(350)).await;
        for _ in 0..64 {
            let _ = dev.act(&Action::Key { code: 67 }).await;
        }
        dev.act(&Action::Text {
            text: expected.title.clone(),
        })
        .await
        .map_err(|e| format!("无法搜索「{}」：{e}", expected.title))?;
        tokio::time::sleep(std::time::Duration::from_millis(900)).await;
        dev.act(&Action::Tap {
            x: (width / 3) as i32,
            y: (height * 21 / 100) as i32,
        })
        .await
        .map_err(|e| format!("无法进入「{}」的搜索结果：{e}", expected.title))?;
        for _ in 0..12 {
            tokio::time::sleep(std::time::Duration::from_millis(300)).await;
            if dev
                .foreground()
                .await
                .ok()
                .flatten()
                .is_some_and(|activity| {
                    activity.starts_with(&format!("{}/", expected.package))
                        && activity.contains("ChatActivity")
                })
            {
                return Ok(());
            }
        }
        return Err(format!(
            "已搜索「{}」，但没有进入聊天窗口，请确认联系人搜索结果仍可点击",
            expected.title
        ));
    }

    let mut searched = false;
    for attempt in 0..14 {
        tokio::time::sleep(std::time::Duration::from_millis(if attempt == 0 {
            700
        } else {
            350
        }))
        .await;
        let tree = match dev.ui_dump_full().await {
            Ok(tree) => tree,
            Err(_) => continue,
        };
        if tree.package().as_deref() != Some(expected.package.as_str()) {
            continue;
        }
        // QQ may restore the last profile page instead of its conversation list. Leave that
        // page first so the app-specific contact entry below can be used on the next pass.
        if tree.nodes.iter().any(|node| {
            node.package == expected.package
                && matches!(
                    node_label(node),
                    "个人资料" | "Profile" | "加好友" | "申请加群" | "成员情况" | "建群时间"
                )
        }) {
            let _ = dev.act(&Action::Back).await;
            continue;
        }
        // QQ's global search landing page has a people/groups shortcut and a
        // content-search entry. It is one navigation level above the message
        // list, so leave it before looking for the exact conversation title.
        if matches!(
            expected.package.as_str(),
            "com.tencent.mobileqq" | "com.tencent.tim"
        ) && tree
            .nodes
            .iter()
            .any(|node| node.package == expected.package && node_label(node) == "找人/群")
            && tree
                .nodes
                .iter()
                .any(|node| node.package == expected.package && node_label(node) == "搜索指定内容")
        {
            let _ = dev.act(&Action::Back).await;
            continue;
        }
        if opened_conversation(&tree, expected) {
            return Ok(());
        }
        let root = tree.root_bounds();
        let targets: Vec<_> = tree
            .nodes
            .iter()
            .filter(|node| {
                node.package == expected.package
                    && node.enabled
                    && !node.bounds.is_empty()
                    && node_label(node) == expected.title
                    && node.bounds.top >= root.top + root.height() / 8
            })
            .flat_map(|node| {
                // Tap the exact matching label first. QQ result cards can contain a large
                // clickable avatar or container whose center opens a different result.
                let top = node.bounds.top;
                let exact = node.bounds.center();
                let parent = node
                    .parent
                    .and_then(|i| tree.nodes.get(i))
                    .filter(|p| p.clickable)
                    .map(|p| p.bounds.center());
                let mut centers = vec![exact];
                if let Some(center) = parent.filter(|center| *center != exact) {
                    centers.push(center);
                }
                centers.into_iter().map(move |center| (top, center))
            })
            .collect();
        if !targets.is_empty() {
            let mut entered = false;
            for (_, (x, y)) in targets {
                dev.act(&Action::Tap { x, y })
                    .await
                    .map_err(|e| format!("无法进入会话：{e}"))?;
                for _ in 0..8 {
                    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
                    if let Ok(tree) = dev.ui_dump_full().await
                        && opened_conversation(&tree, expected)
                    {
                        entered = true;
                        break;
                    }
                }
                if entered {
                    return Ok(());
                }
            }
        }
        // A conversation may not be visible in the first list viewport. Use
        // the app's own search field when one is present near the top, then
        // select the exact result on the next pass.
        if !searched {
            let search = if matches!(
                expected.package.as_str(),
                "com.tencent.mobileqq" | "com.tencent.tim"
            ) {
                tree.nodes.iter().find(|node| {
                    node.package == expected.package
                        && node.enabled
                        && !node.bounds.is_empty()
                        && node_label(node) == "找人/群"
                })
            } else {
                None
            }
            .or_else(|| {
                tree.nodes.iter().find(|node| {
                    node.package == expected.package
                        && node.enabled
                        && !node.bounds.is_empty()
                        && node.bounds.center().1 < root.top + root.height() / 3
                        && (node.class.ends_with("EditText")
                            || matches!(node_label(node), "搜索" | "Search")
                            || (node.desc.contains("搜索") && !node.desc.contains("指定内容"))
                            || (node.desc.contains("Search") && !node.desc.contains("content")))
                })
            });
            if let Some(search) = search {
                searched = true;
                let (search_x, search_y) = if matches!(
                    expected.package.as_str(),
                    "com.tencent.mobileqq" | "com.tencent.tim"
                ) {
                    // QQ draws the top search bar outside the accessibility
                    // tree. Its stable location is the center of the bar on
                    // the 1260x2590 phone surface.
                    (
                        root.left + root.width() / 2,
                        root.top + root.height() * 15 / 100,
                    )
                } else {
                    search.bounds.center()
                };
                dev.act(&Action::Tap {
                    x: search_x,
                    y: search_y,
                })
                .await
                .map_err(|e| format!("无法打开{}的搜索框：{e}", expected.package))?;
                tokio::time::sleep(std::time::Duration::from_millis(300)).await;
                let mut field_ready = false;
                for _ in 0..5 {
                    if let Ok(search_tree) = dev.ui_dump_full().await {
                        if let Some(field) = search_tree.nodes.iter().find(|node| {
                            node.package == expected.package
                                && node.enabled
                                && node.class.ends_with("EditText")
                                && !node.bounds.is_empty()
                                && node.bounds.center().1
                                    < search_tree.root_bounds().top
                                        + search_tree.root_bounds().height() / 2
                        }) {
                            if !field.focused {
                                dev.act(&Action::Tap {
                                    x: field.bounds.center().0,
                                    y: field.bounds.center().1,
                                })
                                .await
                                .map_err(|e| {
                                    format!("无法聚焦{}的搜索框：{e}", expected.package)
                                })?;
                            } else {
                                field_ready = true;
                                break;
                            }
                        } else if matches!(
                            expected.package.as_str(),
                            "com.tencent.mobileqq" | "com.tencent.tim"
                        ) && search_tree.nodes.iter().any(|node| {
                            node.package == expected.package && node_label(node) == "搜索指定内容"
                        }) {
                            // QQ's search box is a custom-drawn field and is
                            // omitted from the accessibility tree. The tap
                            // above still focuses it, so continue with the
                            // clipboard-backed text action.
                            field_ready = true;
                            break;
                        }
                    }
                    tokio::time::sleep(std::time::Duration::from_millis(250)).await;
                }
                if !field_ready {
                    return Err(format!(
                        "{}没有可用的联系人搜索输入框，请在手机上打开联系人搜索",
                        expected.package
                    ));
                }
                // QQ keeps the last query in its custom search field. Clear
                // it before typing so a repeated conversation switch does not
                // concatenate two titles.
                for _ in 0..64 {
                    let _ = dev.act(&Action::Key { code: 67 }).await;
                }
                dev.act(&Action::Text {
                    text: expected.title.clone(),
                })
                .await
                .map_err(|e| format!("无法搜索「{}」：{e}", expected.title))?;
                let mut typed = false;
                for _ in 0..6 {
                    if let Ok(search_tree) = dev.ui_dump_full().await
                        && search_tree.nodes.iter().any(|node| {
                            node.package == expected.package
                                && node.class.ends_with("EditText")
                                && node.text == expected.title
                        })
                    {
                        typed = true;
                        break;
                    }
                    if matches!(
                        expected.package.as_str(),
                        "com.tencent.mobileqq" | "com.tencent.tim"
                    ) {
                        // The QQ custom field does not expose its value through
                        // UiAutomator. The write path has already verified the
                        // foreground app and the clipboard paste operation.
                        typed = true;
                        break;
                    }
                    tokio::time::sleep(std::time::Duration::from_millis(250)).await;
                }
                if !typed {
                    return Err(format!(
                        "{}的联系人搜索框没有收到「{}」",
                        expected.package, expected.title
                    ));
                }
                let _ = dev.act(&Action::Key { code: 66 }).await;
                let _ = dev.act(&Action::Key { code: 84 }).await;
                if matches!(
                    expected.package.as_str(),
                    "com.tencent.mobileqq" | "com.tencent.tim"
                ) {
                    // QQ search results are rendered by a custom view. When
                    // their text is absent from the UI tree, the first result
                    // row is still the exact match because the query is the
                    // complete conversation title. Verify the chat title
                    // after tapping before accepting it.
                    tokio::time::sleep(std::time::Duration::from_millis(700)).await;
                    let result_root = dev
                        .ui_dump_full()
                        .await
                        .map(|result_tree| result_tree.root_bounds())
                        .unwrap_or(root);
                    let _ = dev
                        .act(&Action::Tap {
                            x: result_root.left + result_root.width() / 3,
                            y: result_root.top + result_root.height() / 5,
                        })
                        .await;
                    for _ in 0..12 {
                        tokio::time::sleep(std::time::Duration::from_millis(300)).await;
                        if let Ok(result_tree) = dev.ui_dump_full().await
                            && opened_conversation(&result_tree, expected)
                        {
                            return Ok(());
                        }
                    }
                }
                continue;
            }
        }
        if attempt == 4
            && dev
                .foreground()
                .await
                .ok()
                .flatten()
                .is_some_and(|activity| activity.contains("Splash"))
        {
            let _ = dev
                .act(&Action::Stop {
                    package: expected.package.clone(),
                })
                .await;
            let _ = dev
                .act(&Action::Launch {
                    package: expected.package.clone(),
                })
                .await;
            continue;
        }
        // Launching an app often restores its last chat. Return to its
        // conversation list before trying the target again.
        let qq_chat_surface = matches!(
            expected.package.as_str(),
            "com.tencent.mobileqq" | "com.tencent.tim"
        ) && tree.nodes.iter().any(|node| {
            node.package == expected.package
                && node.enabled
                && node.class.ends_with("EditText")
                && node.bounds.bottom > tree.root_bounds().top + tree.root_bounds().height() * 3 / 4
        }) && tree.nodes.iter().any(|node| {
            node.package == expected.package
                && !node_label(node).is_empty()
                && node.bounds.top < tree.root_bounds().top + tree.root_bounds().height() / 5
        });
        if (qq_chat_surface && !opened_conversation(&tree, expected))
            || (inspect(&tree, &expected.phone_id)
                .is_ok_and(|(current, _)| current.title != expected.title))
        {
            let _ = dev.act(&Action::Back).await;
        }
    }
    Err(format!(
        "已打开{}，但没有找到「{}」的会话入口，请确认该应用已登录且联系人可搜索",
        expected.package, expected.title
    ))
}

#[tauri::command]
pub async fn loop_business_open(state: State<'_, AppState>, screen: Conversation) -> R<()> {
    let dev = device(&state, &screen.phone_id)?;
    open_visible_conversation(&dev, &screen).await
}

#[tauri::command]
pub async fn loop_business_read(
    state: State<'_, AppState>,
    phone_id: String,
) -> R<Option<Conversation>> {
    let dev = device(&state, &phone_id)?;
    let tree = tokio::time::timeout(std::time::Duration::from_secs(5), screen(&dev))
        .await
        .map_err(|_| "读取手机会话超时，请确认投屏仍在线".to_owned())??;
    if !tree
        .nodes
        .iter()
        .any(|n| n.enabled && n.class.ends_with("EditText"))
    {
        return Ok(None);
    }
    Ok(Some(inspect(&tree, &phone_id)?.0))
}

#[tauri::command]
pub async fn loop_business_draft(
    state: State<'_, AppState>,
    screen: Conversation,
    previous: Option<String>,
) -> R<String> {
    use loop_core::agent::Agent as _;
    device(&state, &screen.phone_id)?;
    let engine = &state.engine;
    let start = std::time::Instant::now();
    let request = serde_json::json!({ "screen": screen, "previous": previous });
    let result = engine
        .agent
        .call("business_draft", request)
        .await
        .map_err(|e| e.to_string())?;
    if let Some(model) = result["model"].as_str() {
        let usage: Option<loop_core::agent::Usage> =
            serde_json::from_value(result["usage"].clone()).ok();
        let _ = loop_core::runlog::record_call(
            &engine.store,
            None,
            None,
            None,
            result["cap"].as_str().unwrap_or("reply"),
            model,
            usage.as_ref(),
            result["costCny"].as_f64().unwrap_or(0.0),
            start.elapsed().as_millis() as u64,
        );
    }
    result["text"]
        .as_str()
        .map(str::to_owned)
        .ok_or_else(|| "模型未返回草稿".into())
}

// Serialize the compare / paste / verify sequence. No retries on an uncertain result.
static WRITE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
#[tauri::command]
pub async fn loop_business_write(
    state: State<'_, AppState>,
    expected: Conversation,
    text: String,
    send: bool,
) -> R<String> {
    let _guard = WRITE.try_lock().map_err(|_| "正在处理上一条回复")?;
    if text.trim().is_empty() || text.len() > 8192 || text.contains(['\r', '\n', '\0']) {
        return Err("请使用非空单行文字，长消息请在手机上编辑".into());
    }
    let id = &expected.phone_id;
    let dev = device(&state, id)?;
    let access = WriteAccess::acquire(&state, id)?;
    let _ = dev.act(&Action::Key { code: 224 }).await;
    let session = state
        .mgr
        .ensure(&dev.serial)
        .await
        .map_err(|e| e.to_string())?;
    let tree = tokio::time::timeout(std::time::Duration::from_secs(5), screen(&dev))
        .await
        .map_err(|_| "读取手机会话超时，请确认投屏仍在线".to_owned())??;
    let (observed, input) = inspect(&tree, id)?;
    access.check()?;
    if !same_recipient(&observed, &expected) {
        return Err("手机上的联系人或聊天应用已变化，未发送。请切回原会话后再试".into());
    }
    // A previous attempt may have pasted successfully before the button was
    // available. On a fresh confirmation, reuse only the exact same draft.
    let already_placed = !observed.empty && input.text == text;
    if !observed.empty && !already_placed {
        return Err("手机输入框已有其他文字，未覆盖。请在手机上处理后再试".into());
    }
    // The read step may happen before the user has focused the input box. Once the
    // user confirms this exact draft, focus the one uniquely identified input and
    // read again before pasting. The second read keeps the recipient check intact.
    let before = if observed.focused {
        observed
    } else {
        let (x, y) = input.bounds.center();
        dev.act(&Action::Tap { x, y })
            .await
            .map_err(|_| "无法聚焦聊天输入框，请在投屏中点一下输入框")?;
        let mut ready = None;
        for delay in [250, 400, 600] {
            tokio::time::sleep(std::time::Duration::from_millis(delay)).await;
            let focused_tree =
                tokio::time::timeout(std::time::Duration::from_secs(5), screen(&dev))
                    .await
                    .map_err(|_| "读取输入框超时，请重新点一下手机输入框".to_owned())??;
            let (focused, field) = inspect(&focused_tree, id)?;
            if !same_recipient(&observed, &focused) || field.text != input.text {
                return Err("聚焦后联系人或输入框已变化，未写入，请核对投屏".into());
            }
            if focused.focused {
                ready = Some(focused);
                break;
            }
        }
        ready.ok_or("未能聚焦聊天输入框，请在投屏中接管并点击输入框后再试")?
    };
    access.check()?;
    let custom_input = matches!(
        expected.package.as_str(),
        "com.tencent.mobileqq" | "com.tencent.tim"
    );
    if !already_placed {
        if custom_input {
            // QQ/TIM's custom editor accepts the scrcpy clipboard command but
            // may hide the resulting value from the reader. Use one paste path
            // only so a successful paste is never followed by a duplicate.
            session
                .paste_text(&text)
                .await
                .map_err(|e| format!("手机输入失败：{e}"))?;
        } else {
            tokio::time::timeout(std::time::Duration::from_secs(5), session.paste_text(&text))
                .await
                .map_err(|_| "手机输入超时，未写入内容，请重新点一下输入框后再试")?
                .map_err(|e| format!("手机输入失败：{e}"))?;
        }
    }
    let mut injected = false;
    // Retry reads only. The paste and send tap must each occur at most once.
    for delay in [250, 400, 600] {
        tokio::time::sleep(std::time::Duration::from_millis(delay)).await;
        let tree = tokio::time::timeout(std::time::Duration::from_secs(5), screen(&dev))
            .await
            .map_err(|_| "手机输入校验超时，未点击发送，请重新点一下输入框")??;
        let (after, input) = inspect(&tree, id)?;
        access.check()?;
        if !same_recipient(&before, &after) {
            return Err("粘贴后联系人或聊天应用已变化，未点击发送，请核对手机".into());
        }
        if !already_placed && (after.empty || input.text != text) && !custom_input {
            if !injected {
                session
                    .inject_text(&text)
                    .await
                    .map_err(|e| format!("手机输入失败：{e}"))?;
                injected = true;
                continue;
            }
            return Err("输入框没有出现草稿内容，未点击发送，请核对手机".into());
        }
        // QQ/TIM can keep the custom editor's text out of the accessibility
        // tree even after the injected text is visible. Focus remains the
        // reliable readiness signal for that path.
        if (!custom_input && after.empty) || !input.focused {
            continue;
        }
        if !send {
            return Ok("placed".into());
        }
        let send_position = match send_button(&tree, input) {
            Ok(position) => Some(position),
            Err(_) if custom_input => {
                let info = dev.info().await.ok();
                info.map(|info| {
                    let width = if info.width > 0 { info.width } else { 1260 };
                    let height = if info.height > 0 { info.height } else { 2590 };
                    ((width * 92 / 100) as i32, (height * 93 / 100) as i32)
                })
            }
            Err(_) => None,
        };
        let Some((x, y)) = send_position else {
            if delay == 600 {
                return Err("已写入输入框，但未找到唯一的发送按钮，请核对后手动发送".into());
            }
            continue;
        };
        dev.act(&Action::Tap { x, y })
            .await
            .map_err(|_| "发送结果未知，请在手机上核实，不要重复发送")?;
        return Ok("tapped".into());
    }
    Err("无法确认输入框已粘贴草稿，未点击发送，请核对投屏".into())
}
