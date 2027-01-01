//! Local, opt-in dictation for the desktop canvas. The recognizer receives no
//! application data and returns only the sound level and text. A dropped request kills its process.
use std::sync::Mutex;
use tauri::{State, WebviewWindow};
use tokio::sync::oneshot;

#[derive(Default)]
pub struct Dictation(Mutex<Option<(String, oneshot::Sender<()>)>>);

impl Dictation {
    pub fn cancel(&self, id: Option<&str>) {
        let mut active = self.0.lock().unwrap();
        if active
            .as_ref()
            .is_some_and(|(key, _)| id.is_none_or(|id| key == id))
        {
            active.take();
        }
    }
}

#[tauri::command]
pub async fn desktop_prepare_phone(
    window: WebviewWindow,
    state: State<'_, crate::commands::AppState>,
    phone_id: String,
) -> Result<(), String> {
    if window.label() != "main" {
        return Err("请从工作台发起语音输入".into());
    }
    prepare_phone(&state, &phone_id)
        .await
        .map_err(|e| e.to_string())
}

pub(crate) async fn prepare_phone(
    state: &crate::commands::AppState,
    id: &str,
) -> anyhow::Result<()> {
    let engine = &state.engine;
    if crate::phone_engine_settings::explicitly_disabled(&engine.settings()) {
        return Ok(());
    }
    if engine.orch.is_reserved(id) || engine.orch.takeover(id).is_held() {
        return Ok(());
    }
    loop_core::device_events::allowed(&engine.store, id)?;
    let phone = loop_core::assistant::resolve_phone(&engine.store, id)?;
    anyhow::ensure!(phone.id == id, "手机已变化");
    let root = crate::phone_engine_settings::local_engine(
        &engine.settings(),
        &crate::phone_engine_settings::default_root(),
    )
    .map_err(anyhow::Error::msg)?;
    loop_core::engine_host::prewarm(&root, &phone.serial)?;
    // Do not wake, launch or issue any input during speech. The actual task must
    // acquire the reservation and read its own post-submission observation.
    if loop_device::reader::enabled() && state.mgr.get(&phone.serial).is_some() {
        let _ = tokio::time::timeout(
            std::time::Duration::from_secs(2),
            loop_device::reader::dump(&phone.serial),
        )
        .await;
    }
    Ok(())
}

#[tauri::command]
pub fn desktop_stop_listening(window: WebviewWindow, state: State<'_, Dictation>, id: String) {
    if window.label() == "main" {
        state.cancel(Some(&id));
    }
}

#[tauri::command]
pub async fn desktop_listen(
    window: WebviewWindow,
    state: State<'_, Dictation>,
    id: String,
    level: tauri::ipc::Channel<u8>,
) -> Result<String, String> {
    if window.label() != "main" {
        return Err("请从工作台发起语音输入".into());
    }
    let (cancel, cancelled) = oneshot::channel();
    *state.0.lock().unwrap() = Some((id.clone(), cancel));
    let result = tokio::select! {
        _ = cancelled => Ok(String::new()),
        _ = tokio::time::sleep(std::time::Duration::from_secs(30)) => Err("本次听写已超时，请重试".into()),
        text = recognize(level) => text,
    };
    state.cancel(Some(&id));
    result
}

#[cfg(windows)]
async fn recognize(level: tauri::ipc::Channel<u8>) -> Result<String, String> {
    use tokio::io::{AsyncBufReadExt, BufReader};
    // Use Windows PowerShell (the system .NET Framework carries System.Speech).
    // Only this static script runs. Neither the transcript nor any user strings
    // are interpolated into commands, arguments or files.
    let system = std::env::var_os("SystemRoot").ok_or("无法定位 Windows 语音服务")?;
    let exe =
        std::path::PathBuf::from(system).join(r"System32\WindowsPowerShell\v1.0\powershell.exe");
    let mut child = tokio::process::Command::new(exe)
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            include_str!("dictate.ps1"),
        ])
        .creation_flags(0x0800_0000)
        .kill_on_drop(true)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .spawn()
        .map_err(|e| format!("无法启动 Windows 本地听写：{e}"))?;
    let mut lines = BufReader::new(child.stdout.take().ok_or("听写服务未就绪")?).lines();
    let mut text = String::new();
    while let Some(line) = lines.next_line().await.map_err(|e| e.to_string())? {
        if let Some(value) = line
            .strip_prefix("level:")
            .and_then(|s| s.parse::<u8>().ok())
        {
            let _ = level.send(value.min(100));
        } else if let Some(value) = line.strip_prefix("text:") {
            text = value.trim().to_owned();
        }
    }
    match child.wait().await.map_err(|e| e.to_string())?.code() {
        Some(0) => Ok(text),
        Some(2) => Err("请在 Windows 语言设置中安装中文语音识别组件".into()),
        Some(3) => Err("麦克风不可用，请检查 Windows 麦克风权限和输入设备".into()),
        _ => Err("本地听写暂不可用，请检查 Windows 语音识别设置".into()),
    }
}

#[cfg(not(windows))]
async fn recognize(_level: tauri::ipc::Channel<u8>) -> Result<String, String> {
    Err("请使用系统听写输入".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn late_cancel_does_not_interrupt_a_new_session() {
        let state = Dictation::default();
        let (cancel, mut rx) = oneshot::channel();
        *state.0.lock().unwrap() = Some(("new".into(), cancel));
        state.cancel(Some("old"));
        assert!(matches!(
            rx.try_recv(),
            Err(oneshot::error::TryRecvError::Empty)
        ));
        state.cancel(None);
        assert!(matches!(
            rx.try_recv(),
            Err(oneshot::error::TryRecvError::Closed)
        ));
    }
}
