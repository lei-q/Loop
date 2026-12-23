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
pub fn loop_broadcast_drafts(state: State<'_, AppState>, revision: i64) -> R<loop_core::broadcast_drafts::Snapshot> {
    loop_core::broadcast_drafts::read(&state.store, revision).map_err(e)
}

#[tauri::command]
pub fn loop_save_broadcast_drafts(state: State<'_, AppState>, revision: i64, body: String) -> R<bool> {
    loop_core::broadcast_drafts::save(&state.store, revision, &body).map_err(e)
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Settings {
    account_id: String,
    revision: i64,
    goal: String,
    focus: String,
    hours: i64,
    collect: bool,
    enabled: bool,
    target: Option<i64>,
}

pub fn plan(h: &AppState, p: Settings) -> R<cycle::Plan> {
    cycle::configure(
        &h.engine.store,
        &p.account_id,
        p.revision,
        &p.goal,
        &p.focus,
        p.hours,
        p.collect,
        p.enabled,
        p.target,
    )
    .map_err(e)
}
#[tauri::command]
pub fn loop_cycle_plan(state: State<'_, AppState>, settings: Settings) -> R<cycle::Plan> {
    plan(&state, settings)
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
