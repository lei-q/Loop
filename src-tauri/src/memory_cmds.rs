//! 「Loop 记得的」: memories about the user and Loop's own, the guesses waiting for a yes, the
//! nightly tidy-up and its undo. Account memories stay on the account page (loop_cmds).

use crate::commands::AppState;
use loop_core::agent::Agent;
use loop_core::memory::{self, Mem, NewMemory, Scope};
use serde_json::{Value, json};
use tauri::State;

type R<T> = Result<T, String>;
fn e(err: anyhow::Error) -> String {
    format!("{err:#}")
}

fn scope_of(s: &str) -> R<Scope> {
    Scope::parse(s).ok_or_else(|| format!("不认识的范围：{s}"))
}

/// Memories of some scopes (user / loop / phone / app) with some statuses; empty = all.
#[tauri::command]
pub fn loop_memories(
    state: State<'_, AppState>,
    scopes: Vec<String>,
    statuses: Vec<String>,
) -> R<Vec<Mem>> {
    memories_impl(&state, scopes, statuses)
}

/// `loop_memories` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn memories_impl(state: &AppState, scopes: Vec<String>, statuses: Vec<String>) -> R<Vec<Mem>> {
    let st: Vec<&str> = statuses.iter().map(String::as_str).collect();
    let mut out = vec![];
    for s in &scopes {
        out.extend(memory::list(&state.engine.store, scope_of(s)?, &st).map_err(e)?);
    }
    out.sort_by_key(|m| std::cmp::Reverse(m.updated_at));
    Ok(out)
}

/// The user writes one down themself (active, theirs). `valid_until`: YYYY-MM-DD.
#[tauri::command]
pub fn loop_memory_add(
    state: State<'_, AppState>,
    scope: String,
    kind: String,
    text: String,
    valid_until: Option<String>,
) -> R<String> {
    memory_add_impl(&state, scope, kind, text, valid_until)
}

/// `loop_memory_add` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn memory_add_impl(
    state: &AppState,
    scope: String,
    kind: String,
    text: String,
    valid_until: Option<String>,
) -> R<String> {
    let until = match valid_until.filter(|d| !d.trim().is_empty()) {
        Some(d) => Some(memory::date_end(&d, 480).ok_or("日期要写成 YYYY-MM-DD")?),
        None => None,
    };
    let m = NewMemory {
        scope: scope_of(&scope)?,
        kind: &kind,
        source: "you",
        text: &text,
        meta: json!({ "via": "app" }),
        valid_until: until,
        ..Default::default()
    };
    let a = memory::add_new(&state.engine.store, &m, "you", "").map_err(e)?;
    if a.existing.as_deref().is_some_and(|s| s != "active") {
        memory::set_status(
            &state.engine.store,
            &a.id,
            "active",
            "you",
            "你又写了一遍",
            None,
        )
        .map_err(e)?;
    }
    Ok(a.id)
}

#[tauri::command]
pub fn loop_memory_update(state: State<'_, AppState>, id: String, text: String) -> R<()> {
    memory_update_impl(&state, id, text)
}

/// `loop_memory_update` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn memory_update_impl(state: &AppState, id: String, text: String) -> R<()> {
    if memory::get(&state.engine.store, &id)
        .map_err(e)?
        .is_some_and(|m| loop_core::charter::is_charter(&m))
    {
        return Err(
            "这是一条公约：它的字和实际拦的是一回事，要改请在「设置 → 边界」里停用后重新写一条"
                .into(),
        );
    }
    memory::update_text(&state.engine.store, &id, &text, None, "you", "你改的", None)
        .map(|_| ())
        .map_err(e)
}

/// Yes: a guess becomes used; a proposed change to what the user said is made.
#[tauri::command]
pub fn loop_memory_confirm(state: State<'_, AppState>, id: String) -> R<()> {
    memory_confirm_impl(&state, id)
}

/// `loop_memory_confirm` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn memory_confirm_impl(state: &AppState, id: String) -> R<()> {
    let s = &state.engine.store;
    let m = memory::get(s, &id)
        .map_err(e)?
        .ok_or("这条记忆已经不在了")?;
    if m.status == "pending" {
        memory::confirm_pending(s, &id).map(|_| ()).map_err(e)
    } else {
        loop_core::dream::accept_proposal(s, &id).map_err(e)
    }
}

/// No: a guess is never used nor suggested again; a proposed change is dropped (the memory stays).
#[tauri::command]
pub fn loop_memory_reject(state: State<'_, AppState>, id: String) -> R<()> {
    memory_reject_impl(&state, id)
}

/// `loop_memory_reject` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn memory_reject_impl(state: &AppState, id: String) -> R<()> {
    let s = &state.engine.store;
    let m = memory::get(s, &id)
        .map_err(e)?
        .ok_or("这条记忆已经不在了")?;
    if m.status == "pending" {
        return memory::reject_pending(s, &id).map_err(e);
    }
    if let Some((ask, _)) = loop_core::dream::proposal(s, &id).map_err(e)? {
        loop_core::view::close_ask(s, &ask, false).map_err(e)?;
    }
    Ok(())
}

/// How a memory came to be what it is: (at, by, op, reason), oldest first.
#[tauri::command]
pub fn loop_memory_history(state: State<'_, AppState>, id: String) -> R<Vec<Value>> {
    memory_history_impl(&state, id)
}

/// `loop_memory_history` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn memory_history_impl(state: &AppState, id: String) -> R<Vec<Value>> {
    Ok(memory::history(&state.engine.store, &id)
        .map_err(e)?
        .into_iter()
        .map(|(at, by, op, reason)| json!({ "at": at, "by": by, "op": op, "reason": reason }))
        .collect())
}

/// The latest tidy-up: when, what it did, each change.
#[tauri::command]
pub fn loop_dream_latest(state: State<'_, AppState>) -> R<Option<Value>> {
    dream_latest_impl(&state)
}

/// `loop_dream_latest` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn dream_latest_impl(state: &AppState) -> R<Option<Value>> {
    loop_core::dream::latest(&state.engine.store).map_err(e)
}

/// Put back everything one tidy-up changed.
#[tauri::command]
pub fn loop_dream_undo(state: State<'_, AppState>, id: String) -> R<usize> {
    dream_undo_impl(&state, id)
}

/// `loop_dream_undo` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn dream_undo_impl(state: &AppState, id: String) -> R<usize> {
    loop_core::dream::undo_batch(&state.engine.store, &id).map_err(e)
}

/// Tidy up now (instead of waiting for the night).
#[tauri::command]
pub async fn loop_dream_now(state: State<'_, AppState>) -> R<Value> {
    dream_now_impl(&state).await
}

/// `loop_dream_now` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub async fn dream_now_impl(state: &AppState) -> R<Value> {
    let engine = state.engine.clone();
    let (id, st) = loop_core::dream::run(&engine.store, engine.agent.as_ref())
        .await
        .map_err(e)?;
    Ok(json!({ "id": id, "stats": st }))
}

/// 「Loop 绝不会做的事」for 设置 → 边界: the gateway's words from `loop_core::boundaries`, and the model process's own guards from
/// it (`agent/src/boundaries.ts`). Without the model process that half is missing, and `modelSide` says so.
#[tauri::command]
pub async fn loop_boundaries(state: State<'_, AppState>) -> R<Value> {
    boundaries_impl(&state).await
}

/// `loop_boundaries` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub async fn boundaries_impl(state: &AppState) -> R<Value> {
    let engine = state.engine.clone();
    let mut groups = loop_core::boundaries::groups()
        .into_iter()
        .map(|g| serde_json::to_value(g).map_err(|x| x.to_string()))
        .collect::<R<Vec<Value>>>()?;
    let model = match engine.agent.call("boundaries", json!({})).await {
        Ok(v) => v["groups"].as_array().cloned(),
        Err(x) => {
            log::warn!("boundaries: {x:#}");
            None
        }
    };
    if let Some(m) = &model {
        groups.extend(m.iter().cloned());
    }
    Ok(json!({ "groups": groups, "modelSide": model.is_some() }))
}

/// 设置 → 边界 → 我的公约: what is in force and what is off, and which buttons can be forbidden.
#[tauri::command]
pub fn loop_charters(state: State<'_, AppState>) -> R<Value> {
    charters_impl(&state)
}

/// `loop_charters` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn charters_impl(state: &AppState) -> R<Value> {
    let s = &state.engine.store;
    let accounts: Vec<Value> = loop_core::view::accounts(s)
        .map_err(e)?
        .into_iter()
        .map(|a| json!({ "id": a.id, "handle": a.handle }))
        .collect();
    Ok(
        json!({ "list": loop_core::charter::views(s).map_err(e)?, "choices": loop_core::charter::choices(), "accounts": accounts }),
    )
}

/// Write one (the user's own, from the page). Returns its id.
#[tauri::command]
pub fn loop_charter_add(
    state: State<'_, AppState>,
    charter: loop_core::charter::Charter,
) -> R<String> {
    charter_add_impl(&state, charter)
}

/// `loop_charter_add` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn charter_add_impl(state: &AppState, charter: loop_core::charter::Charter) -> R<String> {
    loop_core::charter::add(&state.engine.store, &charter).map_err(e)
}

/// Switch one off or on (kept either way, with its versions).
#[tauri::command]
pub fn loop_charter_set(state: State<'_, AppState>, id: String, on: bool) -> R<()> {
    charter_set_impl(&state, id, on)
}

/// `loop_charter_set` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn charter_set_impl(state: &AppState, id: String, on: bool) -> R<()> {
    loop_core::charter::set_on(&state.engine.store, &id, on).map_err(e)
}

// File bytes come from an explicit desktop file selection. Never accept a model-provided path.
use base64::{Engine as _, engine::general_purpose::STANDARD};
use loop_core::references::{self, Reference};

#[tauri::command]
pub fn loop_references(state: State<'_, AppState>) -> R<Vec<Reference>> {
    references::list(&state.engine.store).map_err(e)
}

fn decode_file(data: &str) -> R<Vec<u8>> {
    if data.len() > 28_000_000 {
        return Err("文件不能超过 20 MB".into());
    }
    STANDARD.decode(data).map_err(|_| "无法读取原文件".into())
}

#[tauri::command]
pub fn loop_reference_save(
    state: State<'_, AppState>,
    doc: Reference,
    original: Option<String>,
) -> R<String> {
    let bytes = original.as_deref().map(decode_file).transpose()?;
    references::save(&state.engine.store, doc, bytes).map_err(e)
}

#[tauri::command]
pub fn loop_reference_remove(state: State<'_, AppState>, id: String, revision: i64) -> R<()> {
    references::remove(&state.engine.store, &id, revision).map_err(e)
}

#[tauri::command]
pub fn loop_reference_original(state: State<'_, AppState>, id: String) -> R<String> {
    references::original(&state.engine.store, &id)
        .map(|b| STANDARD.encode(b))
        .map_err(e)
}

#[tauri::command]
pub async fn loop_reference_extract(
    state: State<'_, AppState>,
    media_type: String,
    data: String,
) -> R<String> {
    if !matches!(
        media_type.as_str(),
        "application/pdf" | "image/jpeg" | "image/png" | "image/webp"
    ) || decode_file(&data)?.is_empty()
    {
        return Err("请选择 PDF、PNG、JPG 或 WebP 文件".into());
    }
    let start = std::time::Instant::now();
    let engine = &state.engine;
    let response = engine
        .agent
        .call(
            "reference_extract",
            json!({"mediaType":media_type,"data":data}),
        )
        .await
        .map_err(e)?;
    if let Some(model) = response["model"].as_str() {
        let usage: Option<loop_core::agent::Usage> =
            serde_json::from_value(response["usage"].clone()).ok();
        let _ = loop_core::runlog::record_call(
            &engine.store,
            None,
            None,
            None,
            "chat",
            model,
            usage.as_ref(),
            response["costCny"].as_f64().unwrap_or_default(),
            start.elapsed().as_millis() as u64,
        );
    }
    response["text"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .map(str::to_owned)
        .ok_or_else(|| "未提取到有效内容，请手动粘贴".into())
}
