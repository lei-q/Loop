//! Desktop only. Read the visible conversation, never the app's private storage.
use crate::{commands::AppState, takeover::Client};
use loop_core::business::{
    Conversation, inspect_editor,
    phone::{Prepared, open_visible_conversation, prepare_reply, screen},
};
use loop_device::device::{Action, Device};
use std::sync::atomic::{AtomicU64, Ordering};
use tauri::State;
use tokio::time::Duration;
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
        let client = Client::business();
        crate::takeover::set(engine, id, &client, true, false)?;
        let holder = engine
            .holders
            .holder(id)
            .filter(|h| h.client == client)
            .ok_or("手机已被其他设备接管")?;
        Ok(Self { state, id, holder })
    }
    fn check(&self) -> R<()> {
        let current = self.state.engine.holders.holder(self.id);
        if current.as_ref() == Some(&self.holder) {
            return Ok(());
        }
        let reason = match current {
            None => "手机控制权已释放",
            Some(h) if h.client == self.holder.client => "手机控制权已重新分配",
            Some(_) => "手机已被其他操作接管",
        };
        log::warn!("business operation interrupted: {reason}");
        Err(format!("{reason}，已停止操作，请核对投屏。"))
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

// Only navigation supersedes navigation. A later click never cancels a write
// or acquires a second phone before the first temporary takeover is released.
static OPEN_SEQUENCE: AtomicU64 = AtomicU64::new(0);
static OPEN_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

#[tauri::command]
pub async fn loop_business_open(
    state: State<'_, AppState>,
    screen: Conversation,
) -> R<Conversation> {
    let dev = device(&state, &screen.phone_id)?;
    let seq = OPEN_SEQUENCE.fetch_add(1, Ordering::SeqCst) + 1;
    let current = || {
        if OPEN_SEQUENCE.load(Ordering::SeqCst) == seq {
            Ok(())
        } else {
            Err("已切换到其他会话".to_string())
        }
    };
    tokio::time::timeout(Duration::from_secs(30), async {
        let _open = OPEN_LOCK.lock().await;
        current()?;
        let _guard = WRITE.try_lock().map_err(|_| "正在操作手机，请稍候")?;
        let access = WriteAccess::acquire(&state, &screen.phone_id)?;
        open_visible_conversation(&dev, &state.mgr, &screen, || {
            current()?;
            access.check()
        })
        .await
    })
    .await
    .map_err(|_| "切换会话超时，已停止操作。".to_string())?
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
    let (chat, _) = inspect_editor(&tree, &phone_id)?;
    Ok(Some(chat))
}

#[tauri::command]
pub async fn loop_business_draft(
    state: State<'_, AppState>,
    screen: Conversation,
    previous: Option<String>,
    managed: Option<bool>,
    kind: Option<String>,
    stage: Option<String>,
    goal: Option<String>,
    personal: Option<bool>,
    session_id: Option<String>,
) -> R<serde_json::Value> {
    use loop_core::agent::Agent as _;
    device(&state, &screen.phone_id)?;
    let engine = &state.engine;
    let start = std::time::Instant::now();
    // No guessing by display name or by phone alone. Ambiguous apps get screen-only drafts.
    let matching: Vec<_> = loop_core::view::accounts(&engine.store)
        .map_err(|e| e.to_string())?
        .into_iter()
        .filter(|a| {
            a.phone_id == screen.phone_id
                && loop_core::social::platform(&a.platform)
                    .is_ok_and(|p| p.package == screen.package)
        })
        .collect();
    let account = if let [a] = matching.as_slice() {
        Some(
            loop_core::memory::reply_context(
                &engine.store,
                &a.id,
                &serde_json::to_string(&screen).unwrap_or_default(),
            )
            .map_err(|e| e.to_string())?,
        )
    } else {
        None
    };
    let style = if personal.unwrap_or(false) {
        loop_core::business::style::personal_style(&engine.store).map_err(|e| e.to_string())?
    } else {
        None
    };
    let account_id = matching
        .first()
        .filter(|_| account.is_some())
        .map(|a| &a.id);
    let request = serde_json::json!({
        "account":account, "accountId":account_id, "sessionId":session_id, "screen": screen, "previous": previous,
        "managed": managed.unwrap_or(false), "kind":kind, "stage":stage, "goal":goal, "style":style
    });
    let result = engine
        .agent
        .call("business_draft", request)
        .await
        .map_err(|e| e.to_string())?;
    if result["cacheHit"] != true
        && let Some(model) = result["model"].as_str()
    {
        let usage: Option<loop_core::agent::Usage> =
            serde_json::from_value(result["usage"].clone()).ok();
        let _ = loop_core::runlog::record_call(
            &engine.store,
            account_id.map(String::as_str),
            None,
            None,
            result["cap"].as_str().unwrap_or("reply"),
            model,
            usage.as_ref(),
            result["costCny"].as_f64().unwrap_or(0.0),
            start.elapsed().as_millis() as u64,
        );
    }
    let text = result["text"].as_str().ok_or("模型未返回草稿")?;
    Ok(serde_json::json!({
        "text": text, "ideas": result["ideas"], "profile": result["profile"], "model": result["model"], "cacheHit": result["cacheHit"] == true,
        "cachedTokens": result["usage"]["cachedTokens"].as_u64().unwrap_or(0),
        "style": style
    }))
}

// One foreground handoff at a time. Never persist the authority to send.
struct Hosting {
    token: String,
    remaining: Option<u8>,
    previous: Conversation,
}
static HOSTING: std::sync::Mutex<Option<Hosting>> = std::sync::Mutex::new(None);

#[tauri::command]
pub async fn loop_business_host(
    state: State<'_, AppState>,
    screen: Conversation,
    limit: u8,
) -> R<String> {
    let _guard = WRITE.try_lock().map_err(|_| "正在操作手机，请稍候")?;
    if !matches!(limit, 0 | 3 | 5 | 10) || !screen.can_host() {
        return Err("请先确认轮数、最新消息的来源和手机草稿".into());
    }
    let dev = device(&state, &screen.phone_id)?;
    if state.engine.holders.holder(&screen.phone_id).is_some() {
        return Err("请先交还手机再开启托管".into());
    }
    let tree = tokio::time::timeout(
        Duration::from_secs(5),
        loop_core::business::phone::screen(&dev),
    )
    .await
    .map_err(|_| "核对会话超时")??;
    let (current, _) = inspect_editor(&tree, &screen.phone_id)?;
    if !current.can_host() || !loop_core::business::same_chat(&screen, &current) {
        return Err("手机会话有变化，请核对后重新开启".into());
    }
    let token = format!("{:032x}", rand::random::<u128>());
    *HOSTING.lock().unwrap() = Some(Hosting {
        token: token.clone(),
        remaining: (limit != 0).then_some(limit),
        previous: current,
    });
    Ok(token)
}

#[tauri::command]
pub fn loop_business_stop_hosting(session: String) {
    let mut hosting = HOSTING.lock().unwrap();
    if hosting.as_ref().is_some_and(|h| h.token == session) {
        *hosting = None
    }
}

fn with_hosting<T>(
    token: &str,
    expected: &Conversation,
    action: impl FnOnce(&mut Hosting) -> T,
) -> R<T> {
    let mut hosting = HOSTING.lock().unwrap();
    let session = hosting
        .as_mut()
        .filter(|h| {
            h.token == token
                && h.remaining != Some(0)
                && loop_core::business::new_incoming(&h.previous, expected)
        })
        .ok_or("托管已结束或本轮没有可回复的新消息")?;
    Ok(action(session))
}

// Serialize the compare / paste / verify sequence. No retries on an uncertain result.
static WRITE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
#[tauri::command]
pub async fn loop_business_write(
    state: State<'_, AppState>,
    expected: Conversation,
    text: String,
    send: bool,
    replace: Option<String>,
    session: Option<String>,
) -> R<String> {
    let _guard = WRITE.try_lock().map_err(|_| "正在处理上一条回复")?;
    if text.trim().is_empty() || text.len() > 8192 || text.contains(['\r', '\n', '\0']) {
        return Err("请使用非空单行文字，长消息请在手机上编辑".into());
    }
    let hosting_token = session;
    if let Some(token) = &hosting_token {
        if !send || replace.is_some() || state.engine.holders.holder(&expected.phone_id).is_some() {
            return Err("手机正在被接管或有旧稿，托管已停止。".into());
        }
        with_hosting(token, &expected, |_| ())?;
    }
    let id = &expected.phone_id;
    let dev = device(&state, id)?;
    let access = WriteAccess::acquire(&state, id)?;
    dev.act(&Action::Key { code: 224 })
        .await
        .map_err(|e| format!("无法唤醒手机：{e}"))?;
    let session = tokio::time::timeout(Duration::from_secs(12), state.mgr.ensure(&dev.serial))
        .await
        .map_err(|_| "连接投屏超时，未发送")?
        .map_err(|e| format!("无法连接投屏：{e}"))?;
    let (x, y) = match prepare_reply(
        &dev,
        &session,
        &expected,
        &text,
        send,
        replace.as_deref(),
        hosting_token.is_some(),
        || {
            access.check()?;
            if let Some(token) = &hosting_token {
                with_hosting(token, &expected, |_| ())?;
            }
            Ok(())
        },
    )
    .await?
    {
        Prepared::Placed => return Ok("placed".into()),
        Prepared::Conflict(token) => return Ok(format!("conflict:{token}")),
        Prepared::Send(x, y) => (x, y),
    };
    access.check()?;
    if let Some(token) = &hosting_token {
        with_hosting(token, &expected, |h| {
            if let Some(left) = &mut h.remaining {
                *left -= 1;
            }
            h.previous = expected.clone().expect_reply(&text);
        })?;
    }
    // Once the tap is attempted its outcome must be verified from new bubbles,
    // even if the transport disconnects before returning.
    if let Err(e) = dev.act(&Action::Tap { x, y }).await {
        log::warn!("business send tap unconfirmed: {e}");
    }
    Ok("tapped".into())
}
