//! Desktop and paired screens use the same revision-checked operations.
use crate::commands::AppState;
use loop_core::{
    cycle::{self, Work},
    publish,
};
use serde_json::{Value, json};
use tauri::State;
type R<T> = Result<T, String>;
fn e(error: anyhow::Error) -> String {
    format!("{error:#}")
}
#[tauri::command]
pub async fn loop_broadcast_drafts(
    state: State<'_, AppState>,
    revision: i64,
) -> R<loop_core::broadcast_drafts::Snapshot> {
    state
        .engine
        .request(loop_core::ipc::Command::Drafts { revision })
        .await
}

#[tauri::command]
pub async fn loop_save_broadcast_drafts(
    state: State<'_, AppState>,
    revision: i64,
    body: String,
) -> R<bool> {
    state
        .engine
        .request(loop_core::ipc::Command::SaveDrafts { revision, body })
        .await
}

/// Text-only suggestion. No upload, draft mutation, scheduling or publish authority.
#[tauri::command]
pub async fn loop_broadcast_rewrite(state: State<'_, AppState>, input: Value) -> R<Value> {
    use loop_core::agent::Agent as _;
    let text = |key: &str| input[key].as_str().unwrap_or("").trim();
    if text("platform").is_empty() || text("body").is_empty() {
        return Err("请选择平台并填写正文".into());
    }
    let request = json!({
        "platform": text("platform"), "title": text("title"),
        "body": text("body"), "tags": text("tags"),
    });
    let engine = state.engine.clone();
    let start = std::time::Instant::now();
    let reply = engine
        .agent
        .call("broadcast_rewrite", request)
        .await
        .map_err(e)?;
    if let Some(model) = reply["model"].as_str() {
        let usage: Option<loop_core::agent::Usage> =
            serde_json::from_value(reply["usage"].clone()).ok();
        let _ = loop_core::runlog::record_call(
            &engine.store,
            None,
            None,
            None,
            "caption",
            model,
            usage.as_ref(),
            reply["costCny"].as_f64().unwrap_or(0.0),
            start.elapsed().as_millis() as u64,
        );
    }
    Ok(reply)
}

pub use loop_core::ipc::MonitorPlan as Settings;

pub async fn plan(h: &AppState, settings: Settings) -> R<cycle::Plan> {
    h.engine
        .request(loop_core::ipc::Command::Monitor { settings })
        .await
}
#[tauri::command]
pub async fn loop_cycle_plan(state: State<'_, AppState>, settings: Settings) -> R<cycle::Plan> {
    plan(&state, settings).await
}
pub fn act(h: &AppState, change: cycle::Change) -> R<Work> {
    cycle::act(&h.engine.store, change)
        .map(|w| w.visible())
        .map_err(e)
}
#[tauri::command]
pub fn loop_cycle_act(state: State<'_, AppState>, change: cycle::Change) -> R<Work> {
    act(&state, change)
}
#[tauri::command]
pub fn loop_cycle_signal(
    state: State<'_, AppState>,
    space: String,
    account_id: String,
    key: String,
    kind: String,
    title: String,
    evidence: String,
) -> R<Work> {
    cycle::submit_signal(
        &state.engine.store,
        &space,
        &account_id,
        &key,
        &kind,
        &title,
        &evidence,
    )
    .map(|w| w.visible())
    .map_err(e)
}
#[tauri::command]
pub fn loop_cycle_history(state: State<'_, AppState>, account_id: String) -> R<Value> {
    cycle::history(&state.engine.store, &account_id).map_err(e)
}
#[tauri::command]
pub fn loop_cycle_seed(state: State<'_, AppState>, id: String, revision: i64) -> R<Work> {
    let s = &state.engine.store;
    let w = cycle::get(s, &id).map_err(e)?;
    if w.revision != revision
        || w.state != "approved"
        || !loop_core::spaces::available(s, "broadcast", "adapt").map_err(e)?
    {
        return Err("请安装全平台发帖空间，并先确认当前版本的内容".into());
    }
    w.check_files().map_err(e)?;
    Ok(w)
}
pub async fn upload(h: &AppState, part: cycle::media::Chunk) -> R<Value> {
    let host = h.engine.clone();
    tokio::task::spawn_blocking(move || {
        cycle::media::upload(
            &host.store,
            &host.paths.runs.with_file_name("cycle-media"),
            part,
        )
        .map_err(e)
    })
    .await
    .map_err(|x| x.to_string())?
}
#[tauri::command]
pub async fn loop_cycle_upload(state: State<'_, AppState>, part: cycle::media::Chunk) -> R<Value> {
    upload(&state, part).await
}
// Not registered in dispatch: remote clients may only preview a material by work ID.
#[tauri::command]
pub async fn loop_local_media_preview(path: std::path::PathBuf) -> R<String> {
    if !path.is_absolute() {
        return Err("请重新选择图片".into());
    }
    tokio::task::spawn_blocking(move || cycle::media::preview_file_fast(&path).map_err(e))
        .await
        .map_err(|e| e.to_string())?
}
// Only a recorded desktop output may be read. Message text, imports and
// browser-side bookmarks do not give the preview permission to read a path.
#[tauri::command]
pub async fn loop_output_text(
    state: State<'_, AppState>,
    thread_id: String,
    path: String,
    task_id: Option<String>,
) -> R<String> {
    use std::io::Read;
    let store = state.engine.store.clone();
    tokio::task::spawn_blocking(move || {
        let recorded = if let Some(id) = task_id {
            let task = loop_core::computer_task::get(&store, &id).map_err(e)?;
            task.thread_id == thread_id && task.output_files.contains(&path)
        } else {
            loop_core::chat::desktop_messages(&store, &thread_id)
                .map_err(e)?
                .iter()
                .any(|m| {
                    m.role == "loop"
                        && m.meta["localFiles"]
                            .as_array()
                            .is_some_and(|files| files.iter().any(|p| p == &path))
                })
        };
        let file = std::path::Path::new(&path);
        let ext = file
            .extension()
            .and_then(|s| s.to_str())
            .unwrap_or_default()
            .to_ascii_lowercase();
        if !recorded
            || !matches!(ext.as_str(), "md" | "txt")
            || !file.is_absolute()
            || file.is_symlink()
            || !file.is_file()
        {
            return Err("找不到可预览的文档".to_owned());
        }
        let mut text = String::new();
        let limit = 2 * 1024 * 1024;
        std::fs::File::open(file)
            .map_err(|_| "无法打开文档")?
            .take(limit + 1)
            .read_to_string(&mut text)
            .map_err(|_| "无法读取正文")?;
        if text.len() as u64 > limit {
            return Err("文件过大，请在电脑上查看".to_owned());
        }
        Ok(text)
    })
    .await
    .map_err(|err| err.to_string())?
}

// Desktop only. Let the webview request video ranges instead of copying the
// entire recording through IPC. Never grant a directory or an arbitrary file.
#[tauri::command]
pub fn loop_workspace_media(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    path: Option<std::path::PathBuf>,
    work: Option<(String, usize)>,
) -> R<std::path::PathBuf> {
    use tauri::Manager;
    let file = match (path, work) {
        (Some(path), None) if path.is_absolute() => path,
        (None, Some((id, index))) => {
            let w = cycle::get(&state.engine.store, &id).map_err(e)?;
            w.material(index).map_err(e)?.into()
        }
        _ => return Err("请重新选择素材".into()),
    };
    let source = file.canonicalize().map_err(|_| "找不到原文件")?;
    let ext = source
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    if !source.is_file()
        || !matches!(
            ext.as_str(),
            "mp4"
                | "mov"
                | "webm"
                | "m4v"
                | "mkv"
                | "3gp"
                | "mp3"
                | "m4a"
                | "wav"
                | "ogg"
                | "aac"
                | "flac"
                | "opus"
                | "png"
                | "jpg"
                | "jpeg"
                | "webp"
                | "gif"
                | "bmp"
                | "avif"
                | "heic"
                | "heif"
        )
    {
        return Err("无法预览这种素材".into());
    }
    app.asset_protocol_scope()
        .allow_file(&source)
        .map_err(|e| e.to_string())?;
    Ok(source)
}

pub async fn preview(h: &AppState, id: String, index: usize) -> R<String> {
    let host = h.engine.clone();
    tokio::task::spawn_blocking(move || cycle::media::preview(&host.store, &id, index).map_err(e))
        .await
        .map_err(|x| x.to_string())?
}
#[tauri::command]
pub async fn loop_cycle_preview(state: State<'_, AppState>, id: String, index: usize) -> R<String> {
    preview(&state, id, index).await
}
pub async fn generate(h: &AppState, id: String, revision: i64) -> R<Work> {
    let s = &h.engine.store;
    let w = cycle::begin_generation(s, &id, revision).map_err(e)?;
    let draft = crate::loop_cmds::write_caption(h, &w.account_id, &w.prompt(), &w.files, "image")
        .await
        .and_then(|v| {
            let flags = v["flags"]
                .as_array()
                .map(|l| {
                    l.iter()
                        .filter_map(Value::as_str)
                        .collect::<Vec<_>>()
                        .join(" · ")
                })
                .unwrap_or_default();
            cycle::finish_generation(
                s,
                &id,
                w.revision,
                v["title"].as_str().unwrap_or(""),
                v["body"].as_str().unwrap_or(""),
                &flags,
            )
            .map_err(e)
        });
    draft
        .or_else(|error| cycle::generation_error(s, &id, w.revision, &error).map_err(e))
        .map(|w| w.visible())
}
#[tauri::command]
pub async fn loop_cycle_generate(state: State<'_, AppState>, id: String, revision: i64) -> R<Work> {
    generate(&state, id, revision).await
}

pub async fn schedule(h: &AppState, id: String, revision: i64, at: Option<i64>) -> R<Value> {
    let s = &h.engine.store;
    let w = cycle::reserve(s, &id, revision, at).map_err(e)?;
    let result: R<publish::Scheduled> = async {
        let serial = s.phone_serial_of(&w.account_id).map_err(e)?;
        let device = loop_device::device::Device::new(serial.clone(), h.mgr.clone());
        let files: Vec<std::path::PathBuf> = w.files.iter().map(Into::into).collect();
        let paths = device
            .push_media(
                &format!(
                    "/sdcard/Pictures/LoopPost-{}",
                    w.content_id.as_deref().ok_or("缺少内容")?
                ),
                &files,
            )
            .await
            .map_err(e)?;
        if paths.len() != files.len() || s.phone_serial_of(&w.account_id).map_err(e)? != serial {
            return Err("手机或素材已变化，未发布".into());
        }
        cycle::validate_prepared(s, &w).map_err(e)?;
        publish::set_device_media(s, w.content_id.as_deref().ok_or("缺少内容")?, &paths)
            .map_err(e)?;
        publish::confirm(
            s,
            w.draft_id.as_deref().ok_or("缺少审核单")?,
            None,
            None,
            at,
        )
        .map_err(e)
    }
    .await;
    cycle::after_schedule(s, &w, result.as_ref().map_err(Clone::clone)).map_err(e)?;
    result.map(|v| json!(v))
}
#[tauri::command]
pub async fn loop_cycle_schedule(
    state: State<'_, AppState>,
    id: String,
    revision: i64,
    at: Option<i64>,
) -> R<Value> {
    schedule(&state, id, revision, at).await
}
