//! Desktop only. Read the visible conversation, never the app's private storage.
use crate::{commands::AppState, takeover::Client};
use loop_core::business::{Conversation, inspect, same_chat, send_button};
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
    let tree = dev
        .ui_dump_full()
        .await
        .map_err(|e| {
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

#[tauri::command]
pub async fn loop_business_read(
    state: State<'_, AppState>,
    phone_id: String,
) -> R<Option<Conversation>> {
    let dev = device(&state, &phone_id)?;
    let tree = screen(&dev).await?;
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
    let session = state
        .mgr
        .ensure(&dev.serial)
        .await
        .map_err(|e| e.to_string())?;
    let tree = screen(&dev).await?;
    let (observed, input) = inspect(&tree, id)?;
    access.check()?;
    if !same_chat(&observed, &expected) {
        return Err("手机上的会话或最新消息已变化，未发送。请核对投屏和草稿后再次确认".into());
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
            let focused_tree = screen(&dev).await?;
            let (focused, field) = inspect(&focused_tree, id)?;
            if !same_chat(&observed, &focused) || field.text != input.text {
                return Err("聚焦后会话或输入框已变化，未写入，请核对投屏".into());
            }
            if focused.focused {
                ready = Some(focused);
                break;
            }
        }
        ready.ok_or("未能聚焦聊天输入框，请在投屏中接管并点击输入框后再试")?
    };
    access.check()?;
    if !already_placed {
        session
            .paste_text(&text)
            .await
            .map_err(|_| "粘贴结果未知，请核对手机")?;
    }
    // Retry reads only. The paste and send tap must each occur at most once.
    for delay in [250, 400, 600] {
        tokio::time::sleep(std::time::Duration::from_millis(delay)).await;
        let tree = screen(&dev)
            .await
            .map_err(|_| "已尝试粘贴，未点击发送，请核对手机输入框")?;
        let (after, input) = inspect(&tree, id)?;
        access.check()?;
        if !same_chat(&before, &after) || (!after.empty && input.text != text) {
            return Err("粘贴后内容或收件人已变化，未点击发送，请核对手机".into());
        }
        if after.empty || !input.focused {
            continue;
        }
        if !send {
            return Ok("placed".into());
        }
        let Ok((x, y)) = send_button(&tree, input) else {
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
